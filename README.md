# OCR for Drive

A Google Drive add-on that makes scanned PDFs searchable. Select a PDF in Drive and click **Start OCR**: the add-on straightens sideways pages, runs OCR on each intact spread, splits double-page scans down the middle, and **replaces the file** with the searchable version. The result keeps the original images and adds an invisible text layer, so it stays about 1% larger than the source instead of re-encoding every page. A **Revert OCR** button takes the place of Start OCR afterwards and restores the original byte for byte. **Flatten and re-OCR** writes a separate `<name> (flatten).pdf` so an existing OCR can be compared with ours.

**Status: testing phase.** The add-on has not been through Google's OAuth verification, so Google shows an "unverified app" screen. It works for the developer's own account; it is not published on the Marketplace.

## How it works

```
Drive card (Apps Script)        OCR server (Oracle Always Free VM)
  "Start OCR"  ── file id + action + user's OAuth token ──►  POST /jobs   (202, returns at once)
                                                      │ validate token (aud + drive.file), identify user
                                                      │ download the PDF from Drive with the user's token
                                                      │ straighten sideways pages
                                                      │ per spread: pdftoppm → tesseract (text layer only)
                                                      │ qpdf --overlay, then split image and text layer together
                                                      └ pin the original revision, then replace the file
  "Revert OCR" ── action revert ──────────────────►  restore the pinned revision (only if the file is still our result)
  "View OCR status" ──────────────────────────────►  GET /jobs/<id>   (only the owner can see a job)
```

- The card callback never carries the PDF: Apps Script card callbacks stop at 30 s, so it only sends the file id and returns in about one second.
- One button does everything. If the add-on has no access to the file yet, Start OCR opens Drive's permission dialog and the OCR starts by itself once you allow it.
- Order of the steps, chosen to do the cheap checks first: (1) refuse a PDF that already has text on every page; (2) straighten sideways pages (Tesseract orientation detection on up to 5 sampled pages, majority vote); (3) find double-page gutters (a dark binding shadow or a low-ink gap of at least 3% of the width, relative to the page's text density, found on a 60 DPI render); (4) OCR each intact spread; (5) overlay its text layer with `qpdf` (no re-encoding); (6) split the image and text layer together; (7) replace the file.
- Split detection tolerates grain and fold shadows. When at least three and at least half of the landscape pages have a detected gutter, missing and outlying cuts use the median; the others keep their detected position. This assumes a uniform book scan: mixed-layout documents can be split incorrectly. Otherwise, only pages with a detected gutter are split.
- **Replace is reversible.** Before replacing, the server pins the original revision (`keepForever`) and stores its id, the md5 of the result and the date in the file's `appProperties`. **Revert OCR** restores that revision, but only while the file is still exactly our result: an edit made after the OCR is never thrown away. If the original cannot be pinned, nothing is replaced.
- Safety stops: the file changed while it was processed (`file_changed`), no permission to edit it (`drive_forbidden`), and a PDF whose text layer cannot be overlaid without re-encoding its pages (a CropBox different from the MediaBox) is left alone (`overlay_unavailable`); use Flatten for those.
- **Flatten and re-OCR** ignores any text the PDF already has, rasterizes every page, runs OCR again and writes a new file next to the original, only when Drive confirms the original's folder (`no_parents` otherwise).

## Privacy

Document content is never stored by the server: the PDF and rendered pages live in a temporary directory for the duration of the job and are removed afterwards (a plain delete, not a secure wipe). The user's token is kept only in memory during the job. In the user's own Drive, replacing a file keeps the original as a pinned earlier version (it counts toward the user's storage until reverted) and adds three small private properties to the file (`ocrPrevRev`, `ocrMd5`, `ocrAt`). Logs hold sizes, page counts, timings and error codes, never file names, ids, e-mail addresses or text. See [the privacy policy](docs/privacy.html).

## Limits

Per user: 2 active jobs and 30 jobs per 24 hours. Per file: 50 MB and **60 pages** on the default deployed configuration (`deploy/setup.sh` sets `OCR_MAX_PAGES=60` in the systemd unit to keep memory and runtime predictable on small VMs; running `server/ocr_server.py` directly defaults `OCR_MAX_PAGES` to **100** pages). A single job runs at a time and up to 5 wait in the queue. Measured on the smallest Oracle Always Free VM (1/8 OCPU, 1 GB): about 15 s per page, 51 pages in 12.6 minutes, around 550 MB of RAM in use.

## Repository layout

| Path | Contents |
|---|---|
| `addon/` | Apps Script add-on (`Code.gs`, `appsscript.json`) and offline Node tests (`test_addon.js`). `__OCR_URL__` is substituted automatically by `deploy/push-addon.sh` (or manually if pasting into the Apps Script editor) |
| `deploy/` | Interactive setup wizard (`init-self-host.sh`), server provisioning (`setup.sh`), server updates (`update.sh`), Apps Script push (`push-addon.sh`), and offline contract tests |
| `server/` | The OCR service (`ocr_server.py`, standard library only) and its tests |
| `scripts/` | Local pipeline, synthetic sample generators, version checks, and accuracy tooling (CER and WER) |
| `web/` | An in-browser OCR experiment (PDF.js, Tesseract.js, pdf-lib) kept as a measured alternative |
| `samples/` | Synthetic sample PDFs |
| `docs/` | Self-hosting setup runbook ([`docs/SETUP.md`](docs/SETUP.md)) and public pages (home and privacy policy) |
| `LICENSE` | MIT license |

## Running the tests

All test suites run offline and need no network and no Google account. GitHub Actions (`.github/workflows/ci.yml`) runs six parallel checks on every pull request and push to `main`: server tests, web tests, deploy contract tests, syntax checks, add-on tests, and script tests.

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

The hook (and CI) runs the following strict static checks:

```bash
ruff check .
python3 -m py_compile server/*.py scripts/*.py
python3 scripts/bump_version.py --check
for f in deploy/*.sh scripts/*.sh .githooks/pre-commit; do bash -n "$f"; done
python3 -m json.tool addon/appsscript.json > /dev/null
for f in web/*.mjs addon/test_addon.js; do node --check "$f"; done
```

You can also run all static checks at once with `./.githooks/pre-commit`. `addon/Code.gs` is excluded from `node --check` because Node rejects the `.gs` file extension.

## Self-hosted setup (guided wizard & runbook)

For a complete, step-by-step walkthrough covering Google Cloud project creation, Drive API enablement, OAuth consent screen configuration, `clasp` login, `OCR_ALLOWED_AUD` discovery, and troubleshooting, read **[`docs/SETUP.md`](docs/SETUP.md)**.

### Quick start with the interactive wizard

Run the idempotent setup wizard from the repository root:

```bash
./deploy/init-self-host.sh
```

The wizard checks prerequisites, detects existing configuration in `/etc/ocr/env`, `~/.cache/ocr_host`, `~/.cache/ocr_micro_ip`, and `.clasp.json`, helps extract `OCR_ALLOWED_AUD` from server `auth_rejected` logs, writes local deploy config, invokes `deploy/setup.sh`, and pushes the Apps Script add-on via `deploy/push-addon.sh`. Re-running it later preserves your existing `OCR_TOKEN` and updates only the settings you change.

### Setting up the server directly

On a fresh Ubuntu 24.04 VM (with TCP 80 and 443 allowed in your cloud firewall):

```bash
# Interactive (prompts for OCR_ALLOWED_AUD if unset)
sudo ./deploy/setup.sh

# Non-interactive (automation / CI / container testing)
sudo OCR_ALLOWED_AUD=<oauth-client-id> ./deploy/setup.sh
```

`deploy/setup.sh` installs all four Tesseract language packs (`por`, `eng`, `ara`, `heb`) plus `osd`, Poppler, `qpdf`, `python3-pypdf`, a 2 GB swap file, the systemd unit (`OCR_MAX_PAGES=60` by default), 14-day journal retention, and Caddy with automatic HTTPS (`OCR_HOST` overrides the default `<ip-with-dashes>.nip.io`). It is safe to run again: it preserves an existing `OCR_TOKEN`. For container or offline tests, `SETUP_SKIP_SYSTEMD=1` and `SETUP_SKIP_CADDY=1` are supported.

## Updating the deployed server and add-on

Copy `.env.example` to `.env` (`chmod 600 .env`) and fill in `OCR_PUBLIC_IP`, `OCR_HOST`, and `OCR_SSH_KEY` (or export them in the environment). Run from a checked-out release:

```bash
./deploy/update.sh --check          # health and version only
./deploy/update.sh                  # deploy only if the service is idle
./deploy/update.sh --wait 600       # wait up to 10 minutes for jobs to finish
./deploy/push-addon.sh              # stage Code.gs (with __OCR_URL__ substituted) + appsscript.json and push via clasp
```

`deploy/update.sh` resolves configuration from environment variables first, then `.env`, then explicit `OCR_IP_FILE` / `OCR_HOST_FILE` overrides. In an interactive terminal it prompts for any missing required values and offers to save them idempotently to `.env` (mode `600`); in non-interactive shells it exits immediately with an actionable error. It refuses to restart while an OCR is running or queued, compiles the new Python file before installation, restores the previous file if systemd cannot start, and pins the public health check to the server IP. `--dry-run` checks the three version constants without using the network. Run `./deploy/test_update.sh` to exercise the script with simulated network and SSH commands.

Server and add-on deployments are separate steps: after updating the server, run `./deploy/push-addon.sh` (using `clasp` with your `.clasp.json` or `CLASP_SCRIPT_ID` and `OCR_HOST`, or `--dry-run` to preview without pushing). If you prefer not to use `clasp`, you can manually copy `addon/Code.gs` (replacing `__OCR_URL__` with `https://<your-host>`) and `addon/appsscript.json` into the Apps Script editor as a fallback.

## Running the server by hand

```bash
cp .env.example .env
chmod 600 .env
# Edit .env with your OCR_TOKEN, OCR_ALLOWED_AUD, and any optional overrides, or export them directly:
OCR_TOKEN=<24+ random chars, protects /process only> \
OCR_ALLOWED_AUD=<OAuth client id of your add-on's Cloud project> \
python3 server/ocr_server.py
```

Put an HTTPS reverse proxy in front of it. When run directly, `OCR_MAX_PAGES` defaults to `100` (whereas `deploy/setup.sh` configures `60` in systemd). Rejected tokens are logged as `auth_rejected` with the public `aud` and scope names (never the token); extract candidates with `sudo journalctl -u ocr | ./deploy/init-self-host.sh --extract-aud -`.

### Server environment variables

All 35 `OCR_*` variables read by `server/ocr_server.py` are also listed with defaults in `.env.example`:

| Variable | Default | Description |
|---|---|---|
| `OCR_TOKEN` | `""` | Shared bearer token protecting synchronous `POST /process` (required for `/process`). |
| `OCR_ALLOWED_AUD` | `""` | Comma-separated Google OAuth client IDs allowed to call `/jobs` endpoints (required for add-on jobs). |
| `OCR_REQUIRED_SCOPE` | `https://www.googleapis.com/auth/drive.file` | Required OAuth scope verified on Google access tokens. |
| `OCR_TOKENINFO_URL` | `https://oauth2.googleapis.com/tokeninfo` | Google OAuth tokeninfo endpoint URL. |
| `OCR_DRIVE_API` | `https://www.googleapis.com/drive/v3` | Google Drive API base URL. |
| `OCR_DRIVE_UPLOAD` | `https://www.googleapis.com/upload/drive/v3` | Google Drive upload API base URL. |
| `OCR_HOST` | `127.0.0.1` | Local bind address for `server/ocr_server.py` (note: deploy scripts use `OCR_HOST` for the public HTTPS hostname). |
| `OCR_PORT` | `8080` | Local TCP listen port. |
| `OCR_MAX_WORKERS` | `16` | Maximum HTTP request handler worker threads. |
| `OCR_SOCKET_TIMEOUT` | `30` | Per-request socket timeout in seconds. |
| `OCR_MAX_MB` | `50` | Maximum PDF size in MiB. |
| `OCR_MAX_PAGES` | `100` | Maximum pages per PDF (`deploy/setup.sh` sets `60` on small VMs). |
| `OCR_MAX_PAGE_PT` | `2400` | Maximum PDF page width or height in points (~33.3 in). |
| `OCR_MAX_PIXELS` | `40000000` | Maximum rendered pixels per page at `OCR_DPI` (~40 MP). |
| `OCR_CMD_TIMEOUT` | `120` | Timeout in seconds for external CLI tools (`pdftoppm`, `tesseract`, `qpdf`, etc.). |
| `OCR_DPI` | `300` | Rasterization DPI for OCR. |
| `OCR_BATCH_SIZE` | `8` | Pages processed per `pdftoppm`/`tesseract` chunk. |
| `OCR_GUTTER_BATCH_SIZE` | `16` | Landscape pages processed per 60 DPI gutter-detection chunk. |
| `OCR_THRESHOLDING_METHOD` | `2` | Tesseract thresholding method (`0`=Otsu, `1`=LeptonicaOtsu, `2`=Sauvola). |
| `OCR_WORKERS` | `2` | Parallel Tesseract page workers per job (clamped to `1..4`). |
| `OCR_TEXT_MIN_CHARS` | `25` | Minimum extractable characters on a page to treat it as already searchable. |
| `OCR_OSD_MIN_CONF` | `3` | Minimum Tesseract OSD confidence for a sampled page to vote on orientation. |
| `OCR_SPREAD_MIN_ASPECT` | `1.2` | Minimum width/height ratio for a page to be considered a two-page spread. |
| `OCR_QUEUE_MAX` | `5` | Maximum queued jobs waiting behind the active job. |
| `OCR_USER_ACTIVE_MAX` | `2` | Maximum concurrent active jobs per user. |
| `OCR_USER_DAILY_MAX` | `30` | Maximum jobs per user in a rolling 24-hour window. |
| `OCR_IDENT_CACHE_MAX` | `1024` | Maximum entries in the positive token-identity cache. |
| `OCR_IDENT_NEG_TTL` | `30` | Negative token-identity cache TTL in seconds. |
| `OCR_IDENT_NEG_CACHE_MAX` | `1024` | Maximum entries in the negative token-identity cache. |
| `OCR_TOKENINFO_CONCURRENCY` | `4` | Maximum concurrent outbound calls to `OCR_TOKENINFO_URL`. |
| `OCR_TOKENINFO_WAIT` | `0.5` | Seconds to wait for a tokeninfo concurrency slot before failing. |
| `OCR_IDENT_INFLIGHT_WAIT` | `25` | Seconds to wait for an in-flight verification of the same token. |
| `OCR_IP_RATE_BURST` | `10` | Per-IP token-bucket rate limiter burst capacity. |
| `OCR_IP_RATE_PER_SEC` | `0.5` | Per-IP token-bucket refill rate (requests per second). |
| `OCR_IP_RATE_MAX_ENTRIES` | `4096` | Maximum tracked IPs in the in-memory rate limiter. |

## Setting up the add-on

See [`docs/SETUP.md`](docs/SETUP.md) for the detailed walkthrough. In summary:

1. Create a Google Cloud project, enable the **Google Drive API**, and configure the **OAuth consent screen** (External / Testing, adding your account as a test user and the three scopes from `addon/appsscript.json`).
2. Create an Apps Script project, configure its **Script ID** by copying `.clasp.json.example` to `.clasp.json` (or setting `CLASP_SCRIPT_ID` in `.env` / environment), set `OCR_HOST` in `.env` / environment, and link it to your Google Cloud **Project Number** in Project Settings.
3. Push `addon/Code.gs` and `addon/appsscript.json` using `./deploy/push-addon.sh` (which stages `addon/Code.gs` with `__OCR_URL__` replaced by `https://$OCR_HOST` without modifying your working tree; requires `npm install -g @google/clasp && clasp login`), or manually paste them into the editor with `__OCR_URL__` replaced by `https://<your-host>`.
4. Run `authorize()` once from the Apps Script editor to grant every scope, then deploy as a test add-on (**Deploy -> Test deployments -> Install**) and open Drive.
5. If `OCR_ALLOWED_AUD` is not set yet, trigger **Start OCR** once, extract the `aud` from `auth_rejected` server logs with `./deploy/init-self-host.sh --extract-aud -`, and re-run `./deploy/init-self-host.sh` (or `sudo OCR_ALLOWED_AUD=<aud> ./deploy/setup.sh`).

The installed add-on version appears below the title on the home, selected-file and job-status cards. Reopen the panel or refresh Drive after updating the script if an old card is still displayed. This label identifies the installed add-on code; the server reports its own version at `/health`. When preparing a release, keep `OCR_VERSION` in `addon/Code.gs`, `VERSION`, and the server's `VERSION` aligned.

Languages: choose one or more installed OCR languages in the Drive sidebar (Portuguese and English by default, plus Arabic and Hebrew). Your selection is saved per user and validated against the languages reported by the server at `/health`.

## License

[MIT](LICENSE). Note that Tesseract (Apache-2.0), Poppler (GPL) and qpdf (Apache-2.0) are separate programs the server calls; they are not bundled in this repository.
