# AGENTS.md

Instructions and guidelines for contributors and coding agents working in `drive-ocr-addon`.

## Repository layout

- `server/`: Python standard-library OCR HTTP server (`ocr_server.py`) and offline unit/integration suite (`test_server.py`).
- `web/`: In-browser searchable-PDF module (`searchable-pdf.mjs`) and Bun test suite (`searchable-pdf.test.mjs`).
- `deploy/`: Server provisioning (`setup.sh`), self-host setup wizard and helpers (`init-self-host.sh`, `dotenv-helpers.sh`), release update (`update.sh`), Apps Script push (`push-addon.sh`), and offline deploy contract tests (`test_update.sh`, `test_push_addon.sh`, `test_setup_wizard.sh`).
- `addon/`: Google Workspace Apps Script source (`Code.gs`), manifest (`appsscript.json`), and offline Node unit test suite (`test_addon.js`).
- `scripts/`: Local OCR pipeline, synthetic sample generators, version bumping (`bump_version.py`, `test_bump_version.py`), accuracy tooling (`accuracy.py`, `test_accuracy.py`), docs accessibility tests (`test_docs_a11y.py`), and Stitch metrics aggregation (`stitch_ocr_metrics.py`, `test_stitch_ocr_metrics.py`).

## Architecture constraints

- `server/ocr_server.py` must stay **Python standard library only** — do not add third-party production dependencies.
- Keep `VERSION`, `VERSION` in `server/ocr_server.py`, `OCR_VERSION` in `addon/Code.gs`, and `CHANGELOG.md` aligned when cutting a release (`server/test_server.py`, `scripts/bump_version.py --check`, and `deploy/update.sh --dry-run` verify version alignment).
- Pushes to `main` touching runtime or deploy files trigger `.github/workflows/bump-version.yml`, which first runs reusable CI (`.github/workflows/ci.yml`) and lint (`.github/workflows/lint.yml`) verification under `contents: read`, then runs `scripts/bump_version.py --if-unchanged-since` to automatically bump the patch version across all four files unless the version was already changed in that push, and finally invokes `.github/workflows/release.yml` (when `v<VERSION>` does not yet exist on `origin`) to tag and publish the GitHub Release and `.github/workflows/deploy.yml` to deploy the OCR server (`deploy/update.sh` over Tailscale SSH) and push the Apps Script add-on (`deploy/push-addon.sh` via `clasp`). It passes `verified: true` only when `origin/main` (`FETCH_HEAD`) did not advance past the verified commit (`github.sha`), skipping redundant CI and lint; if concurrent merges advanced `origin/main`, it passes `verified: false` so `release.yml` and `deploy.yml` re-run CI and lint against `target_sha` before releasing or deploying. It also supports `workflow_dispatch` for an on-demand patch bump, release, and deploy through the same verification gate.
- Direct `workflow_dispatch` runs (and `workflow_call` invocations that omit `verified` or pass `verified: false`) of `.github/workflows/deploy.yml` run reusable `.github/workflows/ci.yml` and `.github/workflows/lint.yml` gates against `inputs.ref || github.sha` before `deploy-server` and `deploy-addon`, blocking deployment if either check fails or is cancelled.
- Tag pushes (`v*.*.*`) and `workflow_call` invocations from `.github/workflows/bump-version.yml` trigger `.github/workflows/release.yml`, which verifies version alignment, gates `publish` on `verify`, `.github/workflows/ci.yml`, and `.github/workflows/lint.yml` (skipping redundant CI/lint only when `inputs.verified == true`) under a non-canceling per-release concurrency group, idempotently creates and pushes the annotated `v<VERSION>` tag if missing remotely, attests build provenance, and creates or updates the GitHub Release.
- Required GitHub Actions secrets for automated deployment:
  - Add-on (`deploy-addon`): `CLASP_RC_JSON`, `CLASP_SCRIPT_ID`, `OCR_HOST`.
  - Server (`deploy-server`): `OCR_SSH_KEY`, `OCR_PUBLIC_IP`, `OCR_HOST`, optional `OCR_SSH_HOST` / `OCR_SSH_JUMP` (for private VCN jump routing), and either `TS_AUTHKEY` or `TS_OAUTH_CLIENT_ID` + `TS_OAUTH_SECRET` (optional `TS_TAGS` repository variable, defaulting to `tag:ci`).
  - Jobs skip cleanly with a summary listing any missing secrets instead of failing when credentials are not configured.
- Never commit real user documents; `samples/*` is ignored except `samples/synthetic/` and `samples/README.md`.
- Private local notes and agent scratch files stay untracked (`.context/`, `GEMINI.md`, `CLAUDE.md`).

## Git hook activation

Enable the tracked pre-commit hook once per clone:

```bash
git config core.hooksPath .githooks
```

## Static lint and syntax checks (CI parity)

Required tools in `PATH`: `ruff` (for `.githooks/pre-commit`), `python3`, `bash`, `shellcheck`, and `node`.

Run the exact same strict checks enforced by `.githooks/pre-commit` and `.github/workflows/lint.yml` (runs `ruff check .` plus `./scripts/check_static.sh`):

```bash
./.githooks/pre-commit
```

Or run the shared static checks invoked by `.githooks/pre-commit`, `.github/workflows/lint.yml`, and the `syntax-checks` job in `.github/workflows/ci.yml` directly (does not require `ruff`):

```bash
./scripts/check_static.sh
```

Or run each check individually:

```bash
ruff check .
python3 -m py_compile server/*.py scripts/*.py
python3 scripts/bump_version.py --check
python3 -m json.tool addon/appsscript.json > /dev/null
for f in deploy/*.sh scripts/*.sh .githooks/pre-commit; do bash -n "$f"; done
shellcheck -S style deploy/*.sh scripts/*.sh .githooks/pre-commit
for f in web/*.mjs addon/test_addon.js; do node --check "$f"; done
node -e "const fs = require('node:fs'); const vm = require('node:vm'); new vm.Script(fs.readFileSync('addon/Code.gs', 'utf8'), { filename: 'addon/Code.gs' });"
```

Notes:
- Ruff rules are configured strictly in `pyproject.toml`. Do not disable or ignore rules to silence violations.
- `shellcheck` runs in strict mode (`-S style`); do not add global rule exclusions or ignore non-zero exit codes.
- `addon/Code.gs` is syntax-checked using Node.js `node:vm` (`new vm.Script(..., { filename: 'addon/Code.gs' })`) because `node --check` rejects the `.gs` extension.

## Local verification (CI parity)

All test suites are strictly offline and require no network access or Google credentials. Run all checks locally before pushing changes.

### 1. Python server tests (`server-tests`)

Install the required Ubuntu 24.04 system packages (matching `deploy/setup.sh` and `.github/workflows/ci.yml`):

```bash
sudo apt-get update -qq
sudo apt-get install -y \
  tesseract-ocr tesseract-ocr-por tesseract-ocr-eng tesseract-ocr-osd \
  poppler-utils qpdf python3-pypdf imagemagick
```

If ImageMagick's `/etc/ImageMagick-6/policy.xml` restricts PDF creation, permit it for `synthetic_pdf`:

```bash
if [ -f /etc/ImageMagick-6/policy.xml ]; then
  sudo sed -i 's/rights="none" pattern="PDF"/rights="read|write" pattern="PDF"/' /etc/ImageMagick-6/policy.xml
fi
```

Run the full server test suite with the same fail-on-skip guard used in CI (note: if using a non-system Python such as `pyenv`, either use `/usr/bin/python3` or install `pypdf` into that environment so zero tests skip):

```bash
python3 - <<'PY'
import importlib.util  # noqa: F401
import sys
import unittest

program = unittest.main(
    module=None,
    argv=["unittest", "server.test_server", "-v"],
    exit=False,
)
result = program.result
if not result.wasSuccessful() or result.skipped or result.testsRun == 0:
    sys.exit(1)
PY
```

For quick local runs without the fail-on-skip wrapper:

```bash
python3 -m unittest server.test_server -v
```

### 2. Bun web tests (`web-tests`)

```bash
bun test web/searchable-pdf.test.mjs
```

### 3. Deploy contract tests (`deploy-tests`)

```bash
bash deploy/test_update.sh
bash deploy/test_push_addon.sh
bash deploy/test_setup_wizard.sh
```

### 4. Apps Script add-on tests (`addon-tests`)

```bash
node addon/test_addon.js
```

### 5. Python script tests (`script-tests`)

Run the accuracy, docs accessibility, and Stitch metrics script test suites with the same fail-on-skip guard used in CI:

```bash
python3 - <<'PY'
import sys
import unittest

program = unittest.main(
    module=None,
    argv=[
        "unittest",
        "scripts.test_accuracy",
        "scripts.test_docs_a11y",
        "scripts.test_stitch_ocr_metrics",
        "-v",
    ],
    exit=False,
)
result = program.result
if not result.wasSuccessful() or result.skipped or result.testsRun == 0:
    sys.exit(1)
PY
```

For quick local runs without the fail-on-skip wrapper:

```bash
python3 -m unittest scripts.test_accuracy scripts.test_docs_a11y scripts.test_stitch_ocr_metrics -v
```

### 6. Version bump tests (`syntax-checks`)

```bash
python3 scripts/bump_version.py --check
python3 -m unittest scripts.test_bump_version -v
```
