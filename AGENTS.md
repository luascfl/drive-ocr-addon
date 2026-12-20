# AGENTS.md

Guidelines and local verification commands for contributors and coding agents working in `drive-ocr-addon`.

## Repository layout

- `server/`: Python standard-library OCR HTTP server (`ocr_server.py`) and offline unit/integration suite (`test_server.py`).
- `web/`: In-browser searchable-PDF module (`searchable-pdf.mjs`) and Bun test suite (`searchable-pdf.test.mjs`).
- `deploy/`: Server provisioning (`setup.sh`), release update (`update.sh`), and offline deploy contract tests (`test_update.sh`).
- `addon/`: Google Workspace Apps Script source (`Code.gs`), manifest (`appsscript.json`), and Node tests (`test_addon.js`).
- `scripts/`: Local OCR pipeline, synthetic sample generators, accuracy tooling, and tests (`test_accuracy.py`, `test_addon.js`).

## Architecture constraints

- `server/ocr_server.py` must stay **Python standard library only** — do not add third-party production dependencies.
- Keep `VERSION`, `VERSION` in `server/ocr_server.py`, `OCR_VERSION` in `addon/Code.gs`, and `CHANGELOG.md` aligned when cutting a release (`server/test_server.py` and `deploy/update.sh --dry-run` verify this).
- Never commit real user documents; `samples/*` is ignored except `samples/synthetic/` and `samples/README.md`.
- Private local notes and agent scratch files stay untracked (`.context/`, `GEMINI.md`, `CLAUDE.md`).

## Git hook activation

Enable the tracked pre-commit hook once per clone:

```bash
git config core.hooksPath .githooks
```

## Local verification (CI parity)

All test suites are strictly offline and require no network access or Google credentials. Run all CI checks locally before pushing or opening a pull request.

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
```

### 4. Static lint and syntax checks (`syntax-checks` & `lint`)

Run the exact same strict checks enforced by `.githooks/pre-commit` and `.github/workflows/lint.yml`:

```bash
./.githooks/pre-commit
```

Or run each check individually (including the manifest JSON check from `.github/workflows/ci.yml`):

```bash
ruff check .
python3 -m py_compile server/*.py scripts/*.py
for f in deploy/*.sh scripts/*.sh .githooks/pre-commit; do bash -n "$f"; done
python3 -m json.tool addon/appsscript.json > /dev/null
for f in web/*.mjs; do node --check "$f"; done
```

Notes:
- Ruff rules are configured strictly in `pyproject.toml`. Do not disable or ignore rules to silence violations.
- `addon/Code.gs` is intentionally excluded from `node --check` because Node rejects the `.gs` extension.
