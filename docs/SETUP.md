# Self-Hosting Setup Guide

This guide walks you through provisioning your own **OCR for Drive** server, configuring a Google Cloud project and OAuth consent screen, pushing the Google Apps Script add-on via `clasp` (or manually), discovering `OCR_ALLOWED_AUD`, and verifying everything end to end.

## Prerequisites

- **Server**: A fresh Ubuntu 24.04 VM (for example, an Oracle Cloud Always Free VM or any VPS) with inbound **TCP 80** and **TCP 443** allowed in your cloud firewall / security list.
- **Google account**: Access to [Google Cloud Console](https://console.cloud.google.com/) and [Google Apps Script](https://script.google.com/).
- **Workstation tools** (for local management and add-on deployment): `git`, `python3`, `curl`, `ssh`, and Node.js (`npm install -g @google/clasp`) if you want automated Apps Script pushes.

> **Why Google Cloud OAuth consent is manual:** Google restricts programmatic creation of OAuth brands and consent screens in many accounts, so those steps are completed once in the Google Cloud Console rather than via `gcloud`.

---

## Quick Start: Interactive Setup Wizard

From the repository root, run the idempotent setup wizard:

```bash
./deploy/init-self-host.sh
```

The wizard will:

1. Check required and optional local prerequisites (`python3`, `curl`, `clasp`, `ssh`).
2. Detect any existing values in `.env`, `/etc/ocr/env`, legacy cache files (`~/.cache/ocr_host`, `~/.cache/ocr_micro_ip`), and `.clasp.json` and offer them as defaults.
3. Prompt for your server IP, public HTTPS hostname, `OCR_MAX_PAGES`, `OCR_ALLOWED_AUD` (offering `placeholder.apps.googleusercontent.com` for initial server bootstrap or discovering it from `auth_rejected` logs), and Apps Script ID (`CLASP_SCRIPT_ID`).
4. Validate all inputs before writing files.
5. Write local deploy config to `.env` (mode `600`, gitignored — saving `OCR_HOST` and optional `OCR_PUBLIC_IP` / `CLASP_SCRIPT_ID`, never server secrets), keep legacy `~/.cache/*` files and `.clasp.json` in sync, invoke `deploy/setup.sh`, and push the add-on via `deploy/push-addon.sh`.

Re-running `./deploy/init-self-host.sh` later (for example, to update `OCR_HOST`, `OCR_ALLOWED_AUD`, or `CLASP_SCRIPT_ID`) is safe and idempotent: it **preserves your existing `OCR_TOKEN`** in `/etc/ocr/env` and updates only the values you change.

Useful flags:

```bash
./deploy/init-self-host.sh --dry-run            # validate and preview without changing files
./deploy/init-self-host.sh --skip-server        # configure local cache and push add-on only
./deploy/init-self-host.sh --skip-addon         # provision/update server only
./deploy/init-self-host.sh --non-interactive    # use environment variables and existing defaults
./deploy/init-self-host.sh --extract-aud FILE   # extract OCR_ALLOWED_AUD candidates from logs (or '-' for stdin)
./deploy/init-self-host.sh --lang pt-BR         # set UI language (en or pt-BR; or set OCR_UI_LANG in env or .env)
```

---

## Step 1: Provision the OCR Server

If you are provisioning the server directly on the Ubuntu 24.04 VM (without the wizard):

1. Open **TCP 80** and **TCP 443** in your cloud provider's security list / firewall (required for Caddy's automatic Let's Encrypt certificate and HTTPS traffic).
2. Clone this repository on the VM and run `deploy/setup.sh`:

   **Interactive** (prompts for `OCR_ALLOWED_AUD` with instructions if unset):
   ```bash
   sudo ./deploy/setup.sh
   ```

   **Non-interactive** (for automation or when you already know `OCR_ALLOWED_AUD`):
   ```bash
   sudo OCR_ALLOWED_AUD=<oauth-client-id> ./deploy/setup.sh
   ```

   If you have not discovered `OCR_ALLOWED_AUD` yet, you can pass a temporary placeholder such as `placeholder.apps.googleusercontent.com` to start the server, then update it in [Step 5](#step-5-authorize-and-discover-ocr_allowed_aud) without rotating `OCR_TOKEN`.

### What `deploy/setup.sh` configures

- Installs Tesseract (`por`, `eng`, `ara`, `heb`, `osd`), `poppler-utils`, `qpdf`, `python3-pypdf`, and Caddy.
- Creates a 2 GB swap file if no swap is active (important on 1 GB RAM VMs).
- Installs `server/ocr_server.py` to `/usr/local/bin/ocr_server.py` and writes `/etc/ocr/env` (`chmod 600`) with `OCR_TOKEN` (generated once and preserved on re-runs) and `OCR_ALLOWED_AUD`.
- Configures `/etc/systemd/system/ocr.service` by auto-tuning `OCR_MAX_PAGES`, `OCR_PARALLEL_BATCHES`, and `OCR_QUEUE_MAX` from the OCI host's detected CPU count and RAM (for example, `60` / `1` / `5` on a 1 GB Always Free VM, scaling up to `300` / `4` / `20` on 16+ GB / 4+ CPU shapes; running `server/ocr_server.py` directly defaults `OCR_MAX_PAGES` to `100`). Override any limit explicitly via environment variables (`OCR_MAX_PAGES=<N>`, `OCR_PARALLEL_BATCHES=<N>`, `OCR_QUEUE_MAX=<N>`).
- Configures 14-day systemd journal retention and Caddy reverse proxy for `OCR_HOST` (defaults to `<public-ip-with-dashes>.nip.io`).

Verify the server responds locally and over HTTPS:

```bash
curl -fsS http://127.0.0.1:8080/health
curl -fsS https://<your-host>/health
```

---

## Step 2: Create and Configure the Google Cloud Project

1. Open [Google Cloud Console](https://console.cloud.google.com/) and create a new project (for example, `ocr-for-drive`).
2. Note the **Project Number** from the project dashboard (you will need it to link Apps Script in Step 3).
3. Enable the **Google Drive API**:
   - Go to **APIs & Services -> Library**.
   - Search for **Google Drive API** and click **Enable**.
4. Configure the **OAuth consent screen**:
   - Go to **Google Auth Platform -> Branding / Audience** (or **APIs & Services -> OAuth consent screen**).
   - Choose **External** user type and keep publishing status in **Testing**.
   - Fill in the app name (for example, `OCR for Drive`), user support email, and developer contact email.
   - Under **Scopes**, add:
     - `https://www.googleapis.com/auth/drive.addons.metadata.readonly`
     - `https://www.googleapis.com/auth/drive.file`
     - `https://www.googleapis.com/auth/script.external_request`
   - Under **Test users**, add your own Google account email address (and any other test users).

> **Note:** While the app is in Testing mode (unverified), Google displays an "Unverified app" warning during authorization. Click **Advanced -> Go to OCR for Drive (unsafe)** to proceed for your own account.

---

## Step 3: Create and Link the Apps Script Project

1. Open [Google Apps Script](https://script.google.com/) and click **New project**.
2. Open **Project Settings** (gear icon on the left):
   - Copy the **Script ID** under **IDs** (used as `CLASP_SCRIPT_ID` in `.clasp.json`).
   - Check **Show "appsscript.json" manifest file in editor** (helpful for inspection and manual fallback).
   - Under **Google Cloud Platform (GCP) Project**, click **Change project**, paste your **Project Number** from Step 2, and click **Set project**.

---

## Step 4: Push the Add-on with `clasp` (or Manual Fallback)

### Automated push via `deploy/push-addon.sh` (recommended)

1. Enable the Apps Script API for your account at [script.google.com/home/usersettings](https://script.google.com/home/usersettings).
2. Install and authenticate `clasp`:
   ```bash
   npm install -g @google/clasp
   clasp login
   ```
3. Configure your host and Script ID in `.env` (mode `600`, gitignored; see `.env.example`) either with `./deploy/init-self-host.sh --skip-server` or manually:
   ```bash
   install -m 600 /dev/null .env
   printf 'OCR_HOST=%s\nCLASP_SCRIPT_ID=%s\n' '<your-host>' '<your-script-id>' > .env
   ```
   Both `.env` and `.clasp.json` are listed in `.gitignore` and stay local. `deploy/push-addon.sh` reads `OCR_HOST` and `CLASP_SCRIPT_ID` from `.env` automatically (falling back to `.clasp.json` for the Script ID).
4. Preview and push the add-on:
   ```bash
   ./deploy/push-addon.sh --dry-run
   ./deploy/push-addon.sh
   ```
   `deploy/push-addon.sh` stages a temporary copy of `addon/Code.gs` with `__OCR_URL__` replaced by `https://<your-host>` alongside `addon/appsscript.json`, pushes only those files via `clasp push --force`, and leaves `addon/Code.gs` untouched in your working tree.

### Manual copy-paste fallback

If you prefer not to install `clasp`:

1. In the Apps Script editor, replace `Code.gs` with the contents of `addon/Code.gs` and replace `__OCR_URL__` with `https://<your-host>`.
2. Replace `appsscript.json` with the contents of `addon/appsscript.json`.
3. Save the project.

---

## Step 5: Authorize and Discover `OCR_ALLOWED_AUD`

1. In the Apps Script editor, select the `authorize` function in the toolbar and click **Run**.
2. Complete the OAuth consent prompt to grant all manifest scopes (`drive.addons.metadata.readonly`, `drive.file`, `script.external_request`). The execution log should print `authorized, drive.file ok: yes`.
3. Deploy the add-on for testing:
   - Click **Deploy -> Test deployments**.
   - Click **Install**, then **Done**.
4. Open [Google Drive](https://drive.google.com/), open the **OCR for Drive** sidebar, select a scanned PDF, and click **Start OCR**.
5. If `OCR_ALLOWED_AUD` is not configured yet, the server rejects the token and logs an `auth_rejected` JSON entry containing the public `aud` (OAuth client ID) — never the token or user email. Extract it on the server with:
   ```bash
   sudo journalctl -u ocr -n 200 --no-pager | ./deploy/init-self-host.sh --extract-aud -
   ```
   Or inspect directly:
   ```bash
   sudo journalctl -u ocr -n 100 --no-pager | grep auth_rejected
   ```
6. Save the discovered `aud` without rotating `OCR_TOKEN`:
   ```bash
   ./deploy/init-self-host.sh --skip-addon
   # or directly on the VM:
   sudo OCR_ALLOWED_AUD=<discovered-client-id> ./deploy/setup.sh
   ```

---

## Step 6: Verify End-to-End and Ongoing Updates

1. Check server health:
   ```bash
   curl -fsS https://<your-host>/health
   ```
   Confirm `ok: true`, the expected `version`, and installed languages (`por`, `eng`, `ara`, `heb`).
2. In Google Drive, select a scanned PDF and click **Start OCR**.
3. Wait for completion, verify text is selectable in the PDF, and confirm **Revert OCR** restores the original revision.

### Updating a deployed instance

`deploy/update.sh` and `deploy/push-addon.sh` automatically load `OCR_HOST`, `OCR_PUBLIC_IP`, and `CLASP_SCRIPT_ID` from the local `.env` file written by `./deploy/init-self-host.sh` (if `OCR_SSH_KEY` is not yet set in `.env` or the environment, `deploy/update.sh` prompts once and offers to save it to `.env`).

```bash
# 1. Update the server (waits until idle if --wait is passed)
./deploy/update.sh --check
./deploy/update.sh --wait 600

# 2. Push updated Apps Script add-on code
./deploy/push-addon.sh
```

---

## Troubleshooting

| Symptom | Likely Cause | Fix |
|---|---|---|
| `401` / `auth_rejected` in `journalctl -u ocr` | `OCR_ALLOWED_AUD` does not match the Apps Script GCP project's OAuth client ID, or `drive.file` scope was not granted. | Extract `aud` with `sudo journalctl -u ocr \| ./deploy/init-self-host.sh --extract-aud -`, update `OCR_ALLOWED_AUD` via `deploy/setup.sh`, and run `authorize()` once in Apps Script. |
| Caddy fails to obtain a TLS certificate / HTTPS timeout | Cloud firewall blocks TCP 80 or 443, or `OCR_HOST` DNS does not point to the VM's public IP. | Allow inbound TCP 80 and 443 in your cloud security list, verify `dig +short <host>`, and restart Caddy (`sudo systemctl restart caddy`). |
| `clasp push` fails with Apps Script API error | Apps Script API is disabled or `clasp` is not logged in. | Enable the API at `https://script.google.com/home/usersettings` and run `clasp login`. |
| `deploy/push-addon.sh` says `git working tree is dirty` | Uncommitted local changes exist in the repo. | Commit/stash your changes or run `./deploy/push-addon.sh --allow-dirty`. |
| `overlay_unavailable` error on a PDF | The PDF has a CropBox different from its MediaBox or `qpdf` is missing on the server. | Use **Create searchable copy** in the Drive sidebar, and verify `qpdf` is installed on the server. |
| `too_many_pages` error | The PDF exceeds `OCR_MAX_PAGES` (auto-tuned from host RAM in `deploy/setup.sh` starting at `60` on 1 GB VMs; `100` when running `server/ocr_server.py` directly). | Re-run `sudo OCR_MAX_PAGES=100 OCR_ALLOWED_AUD=<aud> ./deploy/setup.sh` if your VM has sufficient RAM/CPU. |
| Server fails to start | Syntax error or missing env file. | Inspect `sudo systemctl status ocr` and `sudo journalctl -u ocr -n 100 --no-pager`. |
