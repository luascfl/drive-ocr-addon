# Development and Testing Guide

This document is the single-source reference for running offline test suites, syntax checks, and the pre-commit hook locally with CI parity.

See [`docs/SETUP.md`](SETUP.md) for self-hosted deployment and [`docs/CONFIGURATION.md`](CONFIGURATION.md) for server environment variables. Back to [README (English)](../README.md) | [README (Português - Brasil)](../README.pt-BR.md).

## Running the tests

All test suites run offline and need no network and no Google account. GitHub Actions ([`.github/workflows/ci.yml`](../.github/workflows/ci.yml)) runs six parallel checks on every pull request and push to `main`: server tests, web tests, deploy contract tests, syntax checks, add-on tests, and script tests.

### Server tests

Install all system packages (matching `deploy/setup.sh`, including all four Tesseract language packs) and run the server test suite against the built-in fake Google endpoints:

```bash
sudo apt-get update -qq
sudo apt-get install -y \
  tesseract-ocr tesseract-ocr-por tesseract-ocr-eng tesseract-ocr-ara tesseract-ocr-heb \
  tesseract-ocr-osd poppler-utils qpdf python3-pypdf imagemagick
python3 -m unittest server.test_server -v
```

If `/etc/ImageMagick-6/policy.xml` restricts PDF writes on your machine, allow `PDF` read/write so `synthetic_pdf` can generate test fixtures. Tests that depend on `qpdf` or `pypdf` are skipped locally when they are missing (CI treats any skipped server test as a failure). Without `qpdf` the server cannot add a text layer to the original, so Start OCR is refused (`overlay_unavailable`) and only Flatten works; without `pypdf` double-page spreads are not split.

### Web tests

```bash
bun test web/searchable-pdf.test.mjs
```

### Add-on tests

```bash
node addon/test_addon.js
```

### Deploy contract tests

```bash
bash deploy/test_update.sh
bash deploy/test_push_addon.sh
bash deploy/test_setup_wizard.sh
```

### Script and version tests

```bash
python3 -m unittest scripts.test_accuracy -v
python3 scripts/bump_version.py --check
python3 -m unittest scripts.test_bump_version -v
```

### Syntax checks

```bash
python3 -m py_compile server/*.py scripts/*.py
bash -n deploy/*.sh scripts/*.sh
python3 -m json.tool addon/appsscript.json > /dev/null
for file in web/*.mjs addon/test_addon.js; do node --check "$file"; done
```

### Pre-commit hook and static checks

Enable the tracked Git pre-commit hook once per clone:

```bash
git config core.hooksPath .githooks
```

The hook ([`.githooks/pre-commit`](../.githooks/pre-commit)) and CI run the following strict static checks:

```bash
ruff check .
python3 -m py_compile server/*.py scripts/*.py
python3 scripts/bump_version.py --check
for f in deploy/*.sh scripts/*.sh .githooks/pre-commit; do bash -n "$f"; done
python3 -m json.tool addon/appsscript.json > /dev/null
for f in web/*.mjs addon/test_addon.js; do node --check "$f"; done
```

You can also run all static checks at once with `./.githooks/pre-commit`. `addon/Code.gs` is excluded from `node --check` because Node rejects the `.gs` file extension.
