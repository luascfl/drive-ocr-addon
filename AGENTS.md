# AGENTS.md

Instructions for contributors and coding agents working in `drive-ocr-addon`.

## Repository layout

- `server/`: Python standard-library OCR HTTP server (`ocr_server.py`) and offline unit/integration suite (`test_server.py`).
- `web/`: In-browser searchable-PDF module (`searchable-pdf.mjs`) and Bun test suite (`searchable-pdf.test.mjs`).
- `deploy/`: Server provisioning (`setup.sh`), release update (`update.sh`), and offline deploy contract tests (`test_update.sh`).
- `addon/`: Google Workspace Apps Script source (`Code.gs`) and manifest (`appsscript.json`).
- `scripts/`: Local OCR pipeline, synthetic sample generators, and accuracy tooling.

## Local verification (CI parity)

All test suites are strictly offline and require no network access or Google credentials. Run all four CI checks locally before pushing changes.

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

### 4. Static syntax checks (`syntax-checks`)

```bash
python3 -m py_compile server/*.py scripts/*.py
bash -n deploy/*.sh scripts/*.sh
python3 -m json.tool addon/appsscript.json > /dev/null
for file in web/*.mjs; do node --check "$file"; done
```

## Release version alignment

When bumping versions, keep `VERSION`, `VERSION` in `server/ocr_server.py`, and `OCR_VERSION` in `addon/Code.gs` aligned (`server/test_server.py` and `deploy/update.sh --dry-run` verify this).
