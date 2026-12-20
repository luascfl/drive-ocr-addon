# AGENTS.md

Guidelines and local verification commands for contributors and coding agents working in `drive-ocr-addon`.

## Architecture constraints

- `server/ocr_server.py` must stay **Python standard library only** — do not add third-party production dependencies.
- Keep `VERSION`, `VERSION` in `server/ocr_server.py`, `OCR_VERSION` in `addon/Code.gs`, and `CHANGELOG.md` aligned when cutting a release.
- Never commit real user documents; `samples/*` is ignored except `samples/synthetic/` and `samples/README.md`.
- Private local notes and agent scratch files stay untracked (`.context/`, `GEMINI.md`, `CLAUDE.md`).

## Git hook activation

Enable the tracked pre-commit hook once per clone:

```bash
git config core.hooksPath .githooks
```

## Static lint and syntax checks (CI parity)

Run the exact same strict checks enforced by `.githooks/pre-commit` and `.github/workflows/lint.yml`:

```bash
./.githooks/pre-commit
```

Or run each check individually:

```bash
ruff check .
python3 -m py_compile server/*.py scripts/*.py
for f in deploy/*.sh scripts/*.sh .githooks/pre-commit; do bash -n "$f"; done
for f in web/*.mjs; do node --check "$f"; done
```

Notes:
- Ruff rules are configured strictly in `pyproject.toml`. Do not disable or ignore rules to silence violations.
- `addon/Code.gs` is intentionally excluded from `node --check` because Node rejects the `.gs` extension.

## Test suites

Run all test suites before pushing or opening a pull request:

```bash
# Python server tests (requires tesseract, poppler-utils, qpdf, python3-pypdf, imagemagick)
python3 -m unittest server.test_server -v

# Web module unit tests
bun test web/

# Deployment update script contract tests
./deploy/test_update.sh
```
