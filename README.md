**English** | [Português (Brasil)](README.pt-BR.md)

# OCR for Drive

[![CI](https://img.shields.io/github/actions/workflow/status/luascfl/drive-ocr-addon/ci.yml?branch=main&label=CI)](https://github.com/luascfl/drive-ocr-addon/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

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
- **Unlimited batch selection & background queue.** You can select any number of PDFs (10, 50, 100+) in Drive. The add-on submits the first batch immediately and stores any remaining items (or items deferred by server queue backpressure) in a chunked persistent queue in your Apps Script user properties, then registers a 1-minute time-driven trigger to keep feeding batches automatically — even after you close Drive. The trigger removes itself when the queue empties, and the Status card shows aggregated queued, running, done, and failed counts with a button to cancel remaining queued items.
- Order of the steps, chosen to do the cheap checks first: (1) refuse a PDF that already has text on every page; (2) straighten sideways pages (Tesseract orientation detection on up to 5 sampled pages, majority vote); (3) find double-page gutters (a dark binding shadow or a low-ink gap of at least 3% of the width, relative to the page's text density, found on a 60 DPI render); (4) OCR each intact spread; (5) overlay its text layer with `qpdf` (no re-encoding); (6) split the image and text layer together; (7) replace the file.
- Split detection tolerates grain and fold shadows. When at least three and at least half of the landscape pages have a detected gutter, missing and outlying cuts use the median; the others keep their detected position. This assumes a uniform book scan: mixed-layout documents can be split incorrectly. Otherwise, only pages with a detected gutter are split.
- **Replace is reversible.** Before replacing, the server pins the original revision (`keepForever`) and stores its id, the md5 of the result and the date in the file's `appProperties`. **Revert OCR** restores that revision, but only while the file is still exactly our result: an edit made after the OCR is never thrown away. If the original cannot be pinned, nothing is replaced.
- Safety stops: the file changed while it was processed (`file_changed`), no permission to edit it (`drive_forbidden`), and a PDF whose text layer cannot be overlaid without re-encoding its pages (a CropBox different from the MediaBox) is left alone (`overlay_unavailable`); use Flatten for those.
- **Flatten and re-OCR** ignores any text the PDF already has, rasterizes every page, runs OCR again and writes a new file next to the original, only when Drive confirms the original's folder (`no_parents` otherwise).

## Privacy

Document content is never stored by the server: the PDF and rendered pages live in a temporary directory for the duration of the job and are removed afterwards (a plain delete, not a secure wipe). The user's token is kept only in memory during the job. In the user's own Drive, replacing a file keeps the original as a pinned earlier version (it counts toward the user's storage until reverted) and adds three small private properties to the file (`ocrPrevRev`, `ocrMd5`, `ocrAt`). Logs hold sizes, page counts, timings and error codes, never file names, ids, e-mail addresses or text. See [the privacy policy](docs/privacy.html).

## Limits

Each self-hosted instance is designed for a single user, so there are no per-user active or daily quotas — limits reflect the instance's own hardware capacity. Per file: 50 MB and an auto-tuned page limit (`deploy/setup.sh` detects the OCI VM's CPU count and RAM and tunes `OCR_MAX_PAGES` from **60 pages** on 1 GB Always Free VMs up to **300 pages** on 16+ GB VMs, `OCR_PARALLEL_BATCHES` from `1` to `4`, and `OCR_QUEUE_MAX` from `5` to `20`; all can be overridden via environment variables; running `server/ocr_server.py` directly defaults `OCR_MAX_PAGES` to **100** pages and `OCR_QUEUE_MAX` to **5**). A single OCR job runs at a time while queued jobs wait behind it. Measured on the smallest Oracle Always Free VM (1/8 OCPU, 1 GB): about 15 s per page, 51 pages in 12.6 minutes, around 550 MB of RAM in use.

## Repository layout

| Path | Contents |
|---|---|
| `addon/` | Apps Script add-on (`Code.gs`, `appsscript.json`) and offline Node tests (`test_addon.js`). `__OCR_URL__` is substituted automatically by `deploy/push-addon.sh` (or manually if pasting into the Apps Script editor) |
| `deploy/` | Interactive setup wizard (`init-self-host.sh`), server provisioning (`setup.sh`), server updates (`update.sh`), Apps Script push (`push-addon.sh`), and offline contract tests |
| `server/` | The OCR service (`ocr_server.py`, standard library only) and its tests |
| `scripts/` | Local pipeline, synthetic sample generators, version checks, and accuracy tooling (CER and WER) |
| `web/` | An in-browser OCR experiment (PDF.js, Tesseract.js, pdf-lib) kept as a measured alternative |
| `samples/` | Synthetic sample PDFs |
| `docs/` | Self-hosting setup runbook ([`docs/SETUP.md`](docs/SETUP.md)), server configuration reference ([`docs/CONFIGURATION.md`](docs/CONFIGURATION.md)), development & testing guide ([`docs/DEVELOPMENT.md`](docs/DEVELOPMENT.md)), and public HTML pages ([`docs/index.html`](docs/index.html), [`docs/privacy.html`](docs/privacy.html)) |
| `LICENSE` | MIT license |

## Stitch Loop Context

Requires Node.js 20+ and `@google/stitch` (`npm install -g @google/stitch`). Enable Loop with `stitch enable loop`; configure the project workspace with `stitch config set workspace <workspace-id>`. The local `.stitch.json` binding is ignored by Git.

The uploader accepts a JSON payload on standard input, validates it with Stitch's dry-run mode first, and sends nothing unless `--send` is specified.

```bash
cat <<'JSON' | scripts/stitch-context.sh create
{"dataSource":"drive-ocr-addon","description":"Factual description of the selected records","data":{"records":[]}}
JSON
```

To send after reviewing the preview, add `--send` after `create`. To refresh an existing context, use `scripts/stitch-context.sh edit <context-id> [--send]`. For local files, validate with `stitch upload file <path> --dry-run` before uploading. Do not send OCR document contents, credentials, access tokens, or personally identifying data without explicit selection and privacy review.

For Drive OCR metrics, `scripts/stitch-ocr-metrics.sh` reads only the server journal over read-only SSH and sends daily aggregates, never raw events. Configure `OCR_SSH_KEY`, `OCR_SSH_HOST`, and optionally `OCR_SSH_JUMP` in the ignored `.env`. Preview with `scripts/stitch-ocr-metrics.sh`; after reviewing the payload, use `scripts/stitch-ocr-metrics.sh --send` to create or refresh one rolling 30-day context. The server retains up to 14 days of journal data, so the first context starts with that available window and grows to 30 days through daily refreshes. After the first successful context creation, install the daily 03:30 local timer with `scripts/install-stitch-ocr-metrics-timer.sh --install`. The local state contains only daily aggregates and the Stitch context ID.

## Testing and development

All test suites run offline without network access or a Google account, matching the six parallel jobs in [`.github/workflows/ci.yml`](.github/workflows/ci.yml).

For a quick local static check, enable the tracked pre-commit hook and run it:

```bash
git config core.hooksPath .githooks
./.githooks/pre-commit
```

For full server, web, add-on, deploy contract, script, syntax, and pre-commit commands, see **[`docs/DEVELOPMENT.md`](docs/DEVELOPMENT.md)**.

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

`deploy/setup.sh` installs all four Tesseract language packs (`por`, `eng`, `ara`, `heb`) plus `osd`, Poppler, `qpdf`, `python3-pypdf`, a 2 GB swap file, the systemd unit (auto-tuning `OCR_MAX_PAGES`, `OCR_PARALLEL_BATCHES`, and `OCR_QUEUE_MAX` from detected OCI host CPU/RAM unless explicitly overridden), 14-day journal retention, and Caddy with automatic HTTPS (`OCR_HOST` overrides the default `<ip-with-dashes>.nip.io`). It is safe to run again: it preserves an existing `OCR_TOKEN`. For container or offline tests, `SETUP_SKIP_SYSTEMD=1` and `SETUP_SKIP_CADDY=1` are supported.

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

Put an HTTPS reverse proxy in front of it. When run directly, `OCR_MAX_PAGES` defaults to `100` (whereas `deploy/setup.sh` auto-tunes it from OCI host RAM, starting at `60` on 1 GB VMs). Rejected tokens are logged as `auth_rejected` with the public `aud` and scope names (never the token); extract candidates with `sudo journalctl -u ocr | ./deploy/init-self-host.sh --extract-aud -`.

For the complete reference of all 34 `OCR_*` server environment variables and their defaults, see **[`docs/CONFIGURATION.md`](docs/CONFIGURATION.md)** (also mirrored in [`.env.example`](.env.example)).

## Setting up the add-on

See [`docs/SETUP.md`](docs/SETUP.md) for the detailed walkthrough. In summary:

1. Create a Google Cloud project, enable the **Google Drive API**, and configure the **OAuth consent screen** (External / Testing, adding your account as a test user and the four scopes from `addon/appsscript.json`).
2. Create an Apps Script project, configure its **Script ID** by copying `.clasp.json.example` to `.clasp.json` (or setting `CLASP_SCRIPT_ID` in `.env` / environment), set `OCR_HOST` in `.env` / environment, and link it to your Google Cloud **Project Number** in Project Settings.
3. Push `addon/Code.gs` and `addon/appsscript.json` using `./deploy/push-addon.sh` (which stages `addon/Code.gs` with `__OCR_URL__` replaced by `https://$OCR_HOST` without modifying your working tree; requires `npm install -g @google/clasp && clasp login`), or manually paste them into the editor with `__OCR_URL__` replaced by `https://<your-host>`.
4. Run `authorize()` once from the Apps Script editor to grant every scope, then deploy as a test add-on (**Deploy -> Test deployments -> Install**) and open Drive.
5. If `OCR_ALLOWED_AUD` is not set yet, trigger **Start OCR** once, extract the `aud` from `auth_rejected` server logs with `./deploy/init-self-host.sh --extract-aud -`, and re-run `./deploy/init-self-host.sh` (or `sudo OCR_ALLOWED_AUD=<aud> ./deploy/setup.sh`).

The installed add-on version appears below the title on the home, selected-file and job-status cards. Reopen the panel or refresh Drive after updating the script if an old card is still displayed. This label identifies the installed add-on code; the server reports its own version at `/health`. When preparing a release, keep `OCR_VERSION` in `addon/Code.gs`, `VERSION`, and the server's `VERSION` aligned.

Languages: choose one or more installed OCR languages in the Drive sidebar (Portuguese and English by default, plus Arabic and Hebrew). Your selection is saved per user and validated against the languages reported by the server at `/health`.

Drive shortcuts: in **Language and settings**, you can optionally enable **Move shortcut to trash after OCR** (off by default). When enabled and you run OCR (`Start OCR` or `Create searchable copy`) on a PDF opened through a Google Drive shortcut, the shortcut is moved to the trash after OCR succeeds while the target PDF remains untouched.

## How to Contribute

Contributions are welcome! To propose a fix or improvement:

1. **Fork and branch**: Fork the repository and create a feature or fix branch from `main`.
2. **Enable the pre-commit hook**: Configure Git once per clone so [`.githooks/pre-commit`](.githooks/pre-commit) runs automatically before each commit:
   ```bash
   git config core.hooksPath .githooks
   ```
3. **Run the offline test suites**: Follow **[`docs/DEVELOPMENT.md`](docs/DEVELOPMENT.md)** to run the server, web, add-on, deploy contract, script, and static checks locally (CI requires zero skipped tests).
4. **Open a pull request**: Push your branch and open a pull request against `main` with a clear summary of your changes and how you verified them. Keep `server/ocr_server.py` Python standard-library only and never commit real user documents.

## License

[MIT](LICENSE). Note that Tesseract (Apache-2.0), Poppler (GPL) and qpdf (Apache-2.0) are separate programs the server calls; they are not bundled in this repository.
