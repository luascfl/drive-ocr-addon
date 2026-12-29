#!/usr/bin/env bash
# Offline contract tests for deploy/init-self-host.sh and interactive/non-interactive deploy/setup.sh.
# Uses temporary directories, a fake clasp binary, and Python pty for real interactive TTY testing.
# Requires no root, no network, and no Google credentials.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

BIN="$TMP/bin"
MINI="$TMP/repo"
CAPTURE="$TMP/captured"
ETC_DIR="$TMP/etc/ocr"
CACHE_DIR="$TMP/cache"
SYSTEMD_DIR="$TMP/etc/systemd/system"
JOURNALD_DIR="$TMP/etc/systemd/journald.conf.d"
USR_BIN="$TMP/usr/local/bin"

mkdir -p "$BIN" "$MINI/deploy" "$MINI/addon" "$MINI/server" "$CAPTURE" \
         "$ETC_DIR" "$CACHE_DIR" "$SYSTEMD_DIR" "$JOURNALD_DIR" "$USR_BIN"

cp "$ROOT/deploy/i18n.sh" "$MINI/deploy/i18n.sh"
cp "$ROOT/deploy/setup.sh" "$MINI/deploy/setup.sh"
cp "$ROOT/deploy/init-self-host.sh" "$MINI/deploy/init-self-host.sh"
cp "$ROOT/deploy/push-addon.sh" "$MINI/deploy/push-addon.sh"
cp "$ROOT/deploy/update.sh" "$MINI/deploy/update.sh"
cp "$ROOT/deploy/dotenv-helpers.sh" "$MINI/deploy/dotenv-helpers.sh"
chmod +x "$MINI/deploy/setup.sh" "$MINI/deploy/init-self-host.sh" "$MINI/deploy/push-addon.sh" "$MINI/deploy/update.sh"

printf '0.1.22\n' > "$MINI/VERSION"
printf '#!/usr/bin/env python3\nVERSION = "0.1.22"\n' > "$MINI/server/ocr_server.py"
printf "var OCR_URL = '__OCR_URL__';\nvar OCR_DOCS_URL = '__OCR_DOCS_URL__';\nvar OCR_VERSION = '0.1.22';\n" > "$MINI/addon/Code.gs"
printf '{"timeZone":"America/Bahia","runtimeVersion":"V8"}\n' > "$MINI/addon/appsscript.json"
printf '.env\n.clasp.json\n' > "$MINI/.gitignore"

git -C "$MINI" init -q
git -C "$MINI" config user.email "test@example.test"
git -C "$MINI" config user.name "Test"
git -C "$MINI" add VERSION server/ocr_server.py addon/Code.gs addon/appsscript.json deploy/i18n.sh deploy/setup.sh deploy/init-self-host.sh deploy/push-addon.sh deploy/update.sh deploy/dotenv-helpers.sh .gitignore
git -C "$MINI" commit -q -m "initial"

cat > "$BIN/clasp" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
printf '%s\n' "$*" > "$CAPTURE_DIR/args"
cp Code.gs "$CAPTURE_DIR/Code.gs"
cp .clasp.json "$CAPTURE_DIR/.clasp.json"
EOF
chmod +x "$BIN/clasp"

# Helper to run a command attached to a real PTY and send scripted lines.
run_pty() {
  python3 - "$@" <<'PY'
import os
import pty
import select
import subprocess
import sys
import time

# Args: <timeout_sec> <inputs_joined_by_newline> -- <cmd...>
timeout = float(sys.argv[1])
raw_inputs = sys.argv[2]
sep = sys.argv.index("--")
cmd = sys.argv[sep + 1:]

inputs = raw_inputs.split("\\n")

master, slave = pty.openpty()
proc = subprocess.Popen(
    cmd,
    stdin=slave,
    stdout=slave,
    stderr=slave,
    close_fds=True,
)
os.close(slave)

buf = bytearray()
input_idx = 0
deadline = time.monotonic() + timeout
last_read = time.monotonic()

try:
    while True:
        if time.monotonic() > deadline:
            proc.kill()
            raise SystemExit(f"PTY timeout after {timeout}s. Output so far:\n{buf.decode('utf-8', 'replace')}")
        rlist, _, _ = select.select([master], [], [], 0.05)
        if rlist:
            try:
                chunk = os.read(master, 4096)
            except OSError:
                break
            if not chunk:
                break
            buf.extend(chunk)
            last_read = time.monotonic()
        else:
            if proc.poll() is not None:
                break
            # Feed the next scripted input once output has settled briefly on a prompt.
            if input_idx < len(inputs) and (time.monotonic() - last_read) >= 0.08:
                os.write(master, (inputs[input_idx] + "\n").encode("utf-8"))
                input_idx += 1
                last_read = time.monotonic()
finally:
    os.close(master)

rc = proc.wait(timeout=5)
sys.stdout.write(buf.decode("utf-8", "replace"))
sys.exit(rc)
PY
}

setup_env() {
  env \
    SETUP_SKIP_ROOT_CHECK=1 \
    SETUP_SKIP_PACKAGES=1 \
    SETUP_SKIP_SWAP=1 \
    SETUP_SKIP_CADDY=1 \
    SETUP_SKIP_FIREWALL=1 \
    SETUP_SKIP_SYSTEMD=1 \
    SETUP_HOST_CPUS=1 \
    SETUP_HOST_RAM_MB=960 \
    OCR_ENV_FILE="$ETC_DIR/env" \
    OCR_BIN_DEST="$USR_BIN/ocr_server.py" \
    OCR_SYSTEMD_UNIT="$SYSTEMD_DIR/ocr.service" \
    OCR_JOURNALD_CONF="$JOURNALD_DIR/retention.conf" \
    "$@"
}

# 1. deploy/setup.sh non-interactive without OCR_ALLOWED_AUD must fail cleanly
if ERR="$(setup_env bash "$MINI/deploy/setup.sh" </dev/null 2>&1)"; then
  echo "expected setup.sh to fail when OCR_ALLOWED_AUD is unset non-interactively" >&2
  exit 1
fi
grep -Fq 'OCR_ALLOWED_AUD' <<< "$ERR"

# 2. deploy/setup.sh non-interactive with OCR_ALLOWED_AUD writes env, auto-tuned unit (1 CPU / 960 MiB), and preserves OCR_TOKEN on re-run
setup_env OCR_ALLOWED_AUD="111-aaa.apps.googleusercontent.com" bash "$MINI/deploy/setup.sh" </dev/null >/dev/null
[ -f "$ETC_DIR/env" ]
[ "$(stat -c '%a' "$ETC_DIR/env")" = "600" ]
TOKEN1="$(grep '^OCR_TOKEN=' "$ETC_DIR/env" | cut -d= -f2-)"
[ "${#TOKEN1}" -eq 40 ]
grep -Fxq 'OCR_ALLOWED_AUD=111-aaa.apps.googleusercontent.com' "$ETC_DIR/env"
grep -Fxq 'Environment=OCR_MAX_PAGES=60' "$SYSTEMD_DIR/ocr.service"
grep -Fxq 'Environment=OCR_PARALLEL_BATCHES=1' "$SYSTEMD_DIR/ocr.service"
grep -Fxq 'Environment=OCR_QUEUE_MAX=5' "$SYSTEMD_DIR/ocr.service"
if grep -Fq 'OCR_USER_ACTIVE_MAX' "$SYSTEMD_DIR/ocr.service"; then exit 1; fi
if grep -Fq 'OCR_USER_DAILY_MAX' "$SYSTEMD_DIR/ocr.service"; then exit 1; fi

# 2b. OCI hardware auto-tuning scales limits across VM shapes and honors explicit overrides
# 2 CPUs / 4 GB RAM
setup_env SETUP_HOST_CPUS=2 SETUP_HOST_RAM_MB=3900 OCR_ALLOWED_AUD="111-aaa.apps.googleusercontent.com" bash "$MINI/deploy/setup.sh" </dev/null >/dev/null
grep -Fxq 'Environment=OCR_MAX_PAGES=100' "$SYSTEMD_DIR/ocr.service"
grep -Fxq 'Environment=OCR_PARALLEL_BATCHES=2' "$SYSTEMD_DIR/ocr.service"
grep -Fxq 'Environment=OCR_QUEUE_MAX=10' "$SYSTEMD_DIR/ocr.service"

# 1 OCPU / 6 GB RAM (OCI A1.Flex)
setup_env SETUP_HOST_CPUS=1 SETUP_HOST_RAM_MB=5900 OCR_ALLOWED_AUD="111-aaa.apps.googleusercontent.com" bash "$MINI/deploy/setup.sh" </dev/null >/dev/null
grep -Fxq 'Environment=OCR_MAX_PAGES=200' "$SYSTEMD_DIR/ocr.service"
grep -Fxq 'Environment=OCR_PARALLEL_BATCHES=1' "$SYSTEMD_DIR/ocr.service"
grep -Fxq 'Environment=OCR_QUEUE_MAX=20' "$SYSTEMD_DIR/ocr.service"

# 4 OCPUs / 24 GB RAM (OCI A1.Flex)
setup_env SETUP_HOST_CPUS=4 SETUP_HOST_RAM_MB=24000 OCR_ALLOWED_AUD="111-aaa.apps.googleusercontent.com" bash "$MINI/deploy/setup.sh" </dev/null >/dev/null
grep -Fxq 'Environment=OCR_MAX_PAGES=300' "$SYSTEMD_DIR/ocr.service"
grep -Fxq 'Environment=OCR_PARALLEL_BATCHES=4' "$SYSTEMD_DIR/ocr.service"
grep -Fxq 'Environment=OCR_QUEUE_MAX=20' "$SYSTEMD_DIR/ocr.service"

# Explicit environment overrides take precedence over auto-tuned defaults
setup_env SETUP_HOST_CPUS=4 SETUP_HOST_RAM_MB=24000 OCR_MAX_PAGES=120 OCR_PARALLEL_BATCHES=2 OCR_QUEUE_MAX=8 OCR_ALLOWED_AUD="111-aaa.apps.googleusercontent.com" bash "$MINI/deploy/setup.sh" </dev/null >/dev/null
grep -Fxq 'Environment=OCR_MAX_PAGES=120' "$SYSTEMD_DIR/ocr.service"
grep -Fxq 'Environment=OCR_PARALLEL_BATCHES=2' "$SYSTEMD_DIR/ocr.service"
grep -Fxq 'Environment=OCR_QUEUE_MAX=8' "$SYSTEMD_DIR/ocr.service"

# Re-run non-interactively with updated AUD: OCR_TOKEN must stay identical and no duplicate lines
setup_env OCR_ALLOWED_AUD="222-bbb.apps.googleusercontent.com" bash "$MINI/deploy/setup.sh" </dev/null >/dev/null
TOKEN2="$(grep '^OCR_TOKEN=' "$ETC_DIR/env" | cut -d= -f2-)"
[ "$TOKEN1" = "$TOKEN2" ]
[ "$(wc -l < "$ETC_DIR/env")" -eq 2 ]
grep -Fxq 'OCR_ALLOWED_AUD=222-bbb.apps.googleusercontent.com' "$ETC_DIR/env"

# 3. deploy/setup.sh interactive TTY prompt when OCR_ALLOWED_AUD is unset
OUT="$(run_pty 15 "333-ccc.apps.googleusercontent.com" -- \
  env \
    SETUP_SKIP_ROOT_CHECK=1 \
    SETUP_SKIP_PACKAGES=1 \
    SETUP_SKIP_SWAP=1 \
    SETUP_SKIP_CADDY=1 \
    SETUP_SKIP_FIREWALL=1 \
    SETUP_SKIP_SYSTEMD=1 \
    OCR_ENV_FILE="$ETC_DIR/env" \
    OCR_BIN_DEST="$USR_BIN/ocr_server.py" \
    OCR_SYSTEMD_UNIT="$SYSTEMD_DIR/ocr.service" \
    OCR_JOURNALD_CONF="$JOURNALD_DIR/retention.conf" \
    bash "$MINI/deploy/setup.sh")"
grep -Fq 'OCR_ALLOWED_AUD is not set.' <<< "$OUT"
grep -Fq 'OCR_ALLOWED_AUD [222-bbb.apps.googleusercontent.com]:' <<< "$OUT"
TOKEN3="$(grep '^OCR_TOKEN=' "$ETC_DIR/env" | cut -d= -f2-)"
[ "$TOKEN1" = "$TOKEN3" ]
grep -Fxq 'OCR_ALLOWED_AUD=333-ccc.apps.googleusercontent.com' "$ETC_DIR/env"

# Re-run interactively pressing Enter to keep existing default
run_pty 15 "" -- \
  env \
    SETUP_SKIP_ROOT_CHECK=1 \
    SETUP_SKIP_PACKAGES=1 \
    SETUP_SKIP_SWAP=1 \
    SETUP_SKIP_CADDY=1 \
    SETUP_SKIP_FIREWALL=1 \
    SETUP_SKIP_SYSTEMD=1 \
    OCR_ENV_FILE="$ETC_DIR/env" \
    OCR_BIN_DEST="$USR_BIN/ocr_server.py" \
    OCR_SYSTEMD_UNIT="$SYSTEMD_DIR/ocr.service" \
    OCR_JOURNALD_CONF="$JOURNALD_DIR/retention.conf" \
    bash "$MINI/deploy/setup.sh" >/dev/null
[ "$(grep '^OCR_TOKEN=' "$ETC_DIR/env" | cut -d= -f2-)" = "$TOKEN1" ]
grep -Fxq 'OCR_ALLOWED_AUD=333-ccc.apps.googleusercontent.com' "$ETC_DIR/env"

# 4. deploy/init-self-host.sh --extract-aud parses journalctl and raw JSON auth_rejected logs
cat > "$TMP/sample.log" <<'EOF'
Dec 22 01:00:00 vm python3[100]: {"ev": "health", "ok": true}
Dec 22 01:01:00 vm python3[100]: {"ev": "auth_rejected", "aud": "None", "scopes": [], "expired": false}
Dec 22 01:02:00 vm python3[100]: {"ev": "auth_rejected", "aud": "old-111.apps.googleusercontent.com", "scopes": ["drive.file"], "expired": false}
Dec 22 01:03:00 vm python3[100]: {"ev": "auth_rejected", "aud": "new-999.apps.googleusercontent.com", "scopes": ["drive.file"], "expired": false}
Dec 22 01:04:00 vm python3[100]: {"ev": "auth_rejected", "aud": "old-111.apps.googleusercontent.com", "scopes": ["drive.file"], "expired": false}
EOF

EXTRACTED_FILE="$(bash "$MINI/deploy/init-self-host.sh" --extract-aud "$TMP/sample.log")"
EXPECTED_AUDS=$'old-111.apps.googleusercontent.com\nnew-999.apps.googleusercontent.com'
[ "$EXTRACTED_FILE" = "$EXPECTED_AUDS" ]

EXTRACTED_STDIN="$(bash "$MINI/deploy/init-self-host.sh" --extract-aud - < "$TMP/sample.log")"
[ "$EXTRACTED_STDIN" = "$EXPECTED_AUDS" ]

# 5. deploy/init-self-host.sh validates inputs before writing files and honors --dry-run
WIZARD_ETC="$TMP/wizard_etc/env"
WIZARD_HOST_FILE="$CACHE_DIR/ocr_host"
WIZARD_IP_FILE="$CACHE_DIR/ocr_micro_ip"
WIZARD_CLASP="$MINI/.clasp.json"

if bash "$MINI/deploy/init-self-host.sh" --non-interactive --dry-run \
  </dev/null >/dev/null 2>&1; then
  echo "expected init-self-host.sh to fail when OCR_HOST is missing" >&2
  exit 1
fi

if OCR_HOST="https://bad/host" OCR_ALLOWED_AUD="valid-aud" \
  OCR_HOST_FILE="$WIZARD_HOST_FILE" OCR_IP_FILE="$WIZARD_IP_FILE" \
  CLASP_CONFIG_FILE="$WIZARD_CLASP" OCR_ENV_FILE="$WIZARD_ETC" \
  bash "$MINI/deploy/init-self-host.sh" --non-interactive </dev/null >/dev/null 2>&1; then
  echo "expected init-self-host.sh to reject invalid hostname with https:// prefix" >&2
  exit 1
fi
[ ! -e "$WIZARD_HOST_FILE" ]
[ ! -e "$WIZARD_ETC" ]

DRY_OUT="$(
  PATH="$BIN:$PATH" \
  OCR_PUBLIC_IP="203.0.113.10" \
  OCR_HOST="ocr.example.nip.io" \
  OCR_ALLOWED_AUD="dry-123.apps.googleusercontent.com" \
  CLASP_SCRIPT_ID="SCRIPT_DRY_1" \
  OCR_HOST_FILE="$WIZARD_HOST_FILE" \
  OCR_IP_FILE="$WIZARD_IP_FILE" \
  CLASP_CONFIG_FILE="$WIZARD_CLASP" \
  OCR_ENV_FILE="$WIZARD_ETC" \
  bash "$MINI/deploy/init-self-host.sh" --non-interactive --dry-run
)"
grep -Fq 'Dry run complete.' <<< "$DRY_OUT"
grep -Fq "Local deploy env: write $MINI/.env (OCR_HOST, OCR_PUBLIC_IP, CLASP_SCRIPT_ID; mode 600)" <<< "$DRY_OUT"
[ ! -e "$MINI/.env" ]
[ ! -e "$WIZARD_HOST_FILE" ]
[ ! -e "$WIZARD_IP_FILE" ]
[ ! -e "$WIZARD_CLASP" ]
[ ! -e "$WIZARD_ETC" ]

# 6. Fresh interactive PTY run of deploy/init-self-host.sh (with log-based AUD discovery)
# Inputs:
#   Public IP: 203.0.113.20
#   Host: (press Enter -> default 203-0-113-20.nip.io)
#   Max pages: 75
#   Scan server logs?: y  (uses OCR_LOG_CMD pointing to sample.log -> discovers old-111...)
#   OCR_ALLOWED_AUD: (press Enter -> accepts discovered old-111.apps.googleusercontent.com)
#   CLASP_SCRIPT_ID: SCRIPT_FRESH_123
#   Apply settings?: y
FRESH_OUT="$(run_pty 20 "203.0.113.20\n\n75\ny\n\nSCRIPT_FRESH_123\ny" -- \
  env \
    PATH="$BIN:$PATH" \
    CAPTURE_DIR="$CAPTURE" \
    SETUP_SKIP_ROOT_CHECK=1 \
    SETUP_SKIP_PACKAGES=1 \
    SETUP_SKIP_SWAP=1 \
    SETUP_SKIP_CADDY=1 \
    SETUP_SKIP_FIREWALL=1 \
    SETUP_SKIP_SYSTEMD=1 \
    OCR_LOG_CMD="cat '$TMP/sample.log'" \
    OCR_ENV_FILE="$WIZARD_ETC" \
    OCR_BIN_DEST="$USR_BIN/ocr_server_wizard.py" \
    OCR_SYSTEMD_UNIT="$SYSTEMD_DIR/ocr_wizard.service" \
    OCR_JOURNALD_CONF="$JOURNALD_DIR/retention_wizard.conf" \
    OCR_HOST_FILE="$WIZARD_HOST_FILE" \
    OCR_IP_FILE="$WIZARD_IP_FILE" \
    CLASP_CONFIG_FILE="$WIZARD_CLASP" \
    bash "$MINI/deploy/init-self-host.sh")"

grep -Fq 'Discovered candidate OCR_ALLOWED_AUD value(s):' <<< "$FRESH_OUT"
grep -Fq 'Apps Script push complete: version 0.1.22, URL https://203-0-113-20.nip.io.' <<< "$FRESH_OUT"
[ "$(cat "$WIZARD_IP_FILE")" = "203.0.113.20" ]
[ "$(cat "$WIZARD_HOST_FILE")" = "203-0-113-20.nip.io" ]
grep -Fq '"scriptId": "SCRIPT_FRESH_123"' "$WIZARD_CLASP"
grep -Fq "var OCR_URL = 'https://203-0-113-20.nip.io';" "$CAPTURE/Code.gs"
grep -Fxq 'Environment=OCR_MAX_PAGES=75' "$SYSTEMD_DIR/ocr_wizard.service"
WIZARD_TOKEN1="$(grep '^OCR_TOKEN=' "$WIZARD_ETC" | cut -d= -f2-)"
[ "${#WIZARD_TOKEN1}" -eq 40 ]
grep -Fxq 'OCR_ALLOWED_AUD=old-111.apps.googleusercontent.com' "$WIZARD_ETC"
[ -f "$MINI/.env" ]
[ "$(stat -c '%a' "$MINI/.env")" = "600" ]
grep -Fxq 'OCR_HOST=203-0-113-20.nip.io' "$MINI/.env"
grep -Fxq 'OCR_PUBLIC_IP=203.0.113.20' "$MINI/.env"
grep -Fxq 'CLASP_SCRIPT_ID=SCRIPT_FRESH_123' "$MINI/.env"
if grep -Eq '^(export[[:space:]]+)?(OCR_TOKEN|OCR_ALLOWED_AUD)=' "$MINI/.env"; then
  echo 'unexpected server secret written to .env during fresh wizard run' >&2
  exit 1
fi

# Verify non-interactive handoff to push-addon.sh and update.sh using .env only
# (no OCR_HOST_FILE / OCR_IP_FILE exported, and clean HOME without ~/.cache).
CLEAN_HOME="$TMP/clean_home"
mkdir -p "$CLEAN_HOME"
FAKE_KEY="$TMP/fake_id_ed25519"
printf 'fake-key\n' > "$FAKE_KEY"
chmod 600 "$FAKE_KEY"

mv "$WIZARD_CLASP" "$TMP/wizard.clasp.json.bak"
PUSH_HANDOFF_OUT="$(
  env -i PATH="$PATH" HOME="$CLEAN_HOME" \
    bash "$MINI/deploy/push-addon.sh" --dry-run </dev/null
)"
mv "$TMP/wizard.clasp.json.bak" "$WIZARD_CLASP"
grep -Fq 'Dry run: add-on release 0.1.22 staged for https://203-0-113-20.nip.io (scriptId: SCRIPT_FRESH_123).' <<< "$PUSH_HANDOFF_OUT"

UPDATE_HANDOFF_OUT="$(
  env -i PATH="$PATH" HOME="$CLEAN_HOME" OCR_SSH_KEY="$FAKE_KEY" \
    bash "$MINI/deploy/update.sh" --dry-run </dev/null
)"
grep -Fq 'Would check https://203-0-113-20.nip.io/health pinned to 203.0.113.20' <<< "$UPDATE_HANDOFF_OUT"

# Seed unrelated comment/entry in .env and conflicting legacy cache values to verify
# .env precedence and preservation of unrelated entries on re-run.
cat > "$MINI/.env" <<'EOF'
# Operator local notes
OCR_HOST=203-0-113-20.nip.io
OCR_PUBLIC_IP=203.0.113.20
CLASP_SCRIPT_ID=SCRIPT_FRESH_123
OCR_SSH_KEY=~/.ssh/custom_key
EOF
chmod 600 "$MINI/.env"
printf 'stale.cache.example\n' > "$WIZARD_HOST_FILE"
printf '198.51.100.99\n' > "$WIZARD_IP_FILE"

# 7. Idempotent interactive re-run: detects existing values, updates host only, preserves OCR_TOKEN
# Inputs:
#   Public IP: (Enter -> keep 203.0.113.20)
#   Host: ocr.custom.example.com
#   Max pages: (Enter -> keep 75)
#   Scan server logs?: n
#   OCR_ALLOWED_AUD: (Enter -> keep old-111.apps.googleusercontent.com)
#   CLASP_SCRIPT_ID: (Enter -> keep SCRIPT_FRESH_123)
#   Apply settings?: y
RERUN_OUT="$(run_pty 20 "\nocr.custom.example.com\n\nn\n\n\ny" -- \
  env \
    PATH="$BIN:$PATH" \
    CAPTURE_DIR="$CAPTURE" \
    SETUP_SKIP_ROOT_CHECK=1 \
    SETUP_SKIP_PACKAGES=1 \
    SETUP_SKIP_SWAP=1 \
    SETUP_SKIP_CADDY=1 \
    SETUP_SKIP_FIREWALL=1 \
    SETUP_SKIP_SYSTEMD=1 \
    OCR_ENV_FILE="$WIZARD_ETC" \
    OCR_BIN_DEST="$USR_BIN/ocr_server_wizard.py" \
    OCR_SYSTEMD_UNIT="$SYSTEMD_DIR/ocr_wizard.service" \
    OCR_JOURNALD_CONF="$JOURNALD_DIR/retention_wizard.conf" \
    OCR_HOST_FILE="$WIZARD_HOST_FILE" \
    OCR_IP_FILE="$WIZARD_IP_FILE" \
    CLASP_CONFIG_FILE="$WIZARD_CLASP" \
    bash "$MINI/deploy/init-self-host.sh")"

grep -Fq 'existing OCR_TOKEN found (will be preserved)' <<< "$RERUN_OUT"
grep -Fq 'Apps Script push complete: version 0.1.22, URL https://ocr.custom.example.com.' <<< "$RERUN_OUT"
WIZARD_TOKEN2="$(grep '^OCR_TOKEN=' "$WIZARD_ETC" | cut -d= -f2-)"
[ "$WIZARD_TOKEN1" = "$WIZARD_TOKEN2" ]
[ "$(wc -l < "$WIZARD_ETC")" -eq 2 ]
[ "$(cat "$WIZARD_HOST_FILE")" = "ocr.custom.example.com" ]
[ "$(cat "$WIZARD_IP_FILE")" = "203.0.113.20" ]
grep -Fq '"scriptId": "SCRIPT_FRESH_123"' "$WIZARD_CLASP"
grep -Fq "var OCR_URL = 'https://ocr.custom.example.com';" "$CAPTURE/Code.gs"
grep -Fxq 'Environment=OCR_MAX_PAGES=75' "$SYSTEMD_DIR/ocr_wizard.service"
[ "$(stat -c '%a' "$MINI/.env")" = "600" ]
grep -Fxq '# Operator local notes' "$MINI/.env"
grep -Fxq 'OCR_HOST=ocr.custom.example.com' "$MINI/.env"
grep -Fxq 'OCR_PUBLIC_IP=203.0.113.20' "$MINI/.env"
grep -Fxq 'CLASP_SCRIPT_ID=SCRIPT_FRESH_123' "$MINI/.env"
grep -Fxq 'OCR_SSH_KEY=~/.ssh/custom_key' "$MINI/.env"
[ "$(grep -c '^OCR_HOST=' "$MINI/.env")" -eq 1 ]
[ "$(grep -c '^OCR_PUBLIC_IP=' "$MINI/.env")" -eq 1 ]
[ "$(grep -c '^CLASP_SCRIPT_ID=' "$MINI/.env")" -eq 1 ]
if grep -Eq '^(export[[:space:]]+)?(OCR_TOKEN|OCR_ALLOWED_AUD)=' "$MINI/.env"; then
  echo 'unexpected server secret written to .env during wizard re-run' >&2
  exit 1
fi

# 8. Interactive PTY bootstrap OAuth flow: pressing Enter at Step 4 selects
# placeholder.apps.googleusercontent.com and prints the bootstrap reminder in Next Steps.
BOOT_ETC="$TMP/boot_etc/env"
BOOT_ENV="$TMP/boot.env"
BOOT_HOST_FILE="$CACHE_DIR/boot_host"
BOOT_IP_FILE="$CACHE_DIR/boot_ip"
BOOT_CLASP="$TMP/boot.clasp.json"

# Inputs:
#   Public IP: (blank -> omitted from .env)
#   Host: boot.example.com
#   Max pages: (Enter -> default 60)
#   Scan server logs?: n
#   OCR_ALLOWED_AUD: (Enter -> default placeholder.apps.googleusercontent.com)
#   CLASP_SCRIPT_ID: (blank -> skip add-on)
#   Apply settings?: y
BOOT_OUT="$(run_pty 20 "\nboot.example.com\n\nn\n\n\ny" -- \
  env \
    PATH="$BIN:$PATH" \
    SETUP_SKIP_ROOT_CHECK=1 \
    SETUP_SKIP_PACKAGES=1 \
    SETUP_SKIP_SWAP=1 \
    SETUP_SKIP_CADDY=1 \
    SETUP_SKIP_FIREWALL=1 \
    SETUP_SKIP_SYSTEMD=1 \
    OCR_ENV_FILE="$BOOT_ETC" \
    DEPLOY_ENV_FILE="$BOOT_ENV" \
    OCR_BIN_DEST="$USR_BIN/ocr_server_boot.py" \
    OCR_SYSTEMD_UNIT="$SYSTEMD_DIR/ocr_boot.service" \
    OCR_JOURNALD_CONF="$JOURNALD_DIR/retention_boot.conf" \
    OCR_HOST_FILE="$BOOT_HOST_FILE" \
    OCR_IP_FILE="$BOOT_IP_FILE" \
    CLASP_CONFIG_FILE="$BOOT_CLASP" \
    bash "$MINI/deploy/init-self-host.sh")"

grep -Fq 'placeholder.apps.googleusercontent.com' <<< "$BOOT_OUT"
grep -Fq 'Bootstrap OAuth reminder:' <<< "$BOOT_OUT"
grep -Fq 'auth_rejected' <<< "$BOOT_OUT"
grep -Fxq 'OCR_ALLOWED_AUD=placeholder.apps.googleusercontent.com' "$BOOT_ETC"
[ "$(stat -c '%a' "$BOOT_ENV")" = "600" ]
grep -Fxq 'OCR_HOST=boot.example.com' "$BOOT_ENV"
if grep -Eq '^(export[[:space:]]+)?(OCR_PUBLIC_IP|CLASP_SCRIPT_ID|OCR_TOKEN|OCR_ALLOWED_AUD)=' "$BOOT_ENV"; then
  echo 'unexpected optional or secret key written to bootstrap .env' >&2
  exit 1
fi
BOOT_TOKEN1="$(grep '^OCR_TOKEN=' "$BOOT_ETC" | cut -d= -f2-)"

# Re-run bootstrap wizard with log discovery: discovered real AUD overrides placeholder
# as default while preserving OCR_TOKEN and .env.
# Inputs:
#   Public IP: (Enter -> blank)
#   Host: (Enter -> keep boot.example.com from .env)
#   Max pages: (Enter -> keep 60)
#   Scan server logs?: y  (discovers old-111.apps.googleusercontent.com)
#   OCR_ALLOWED_AUD: (Enter -> accepts discovered old-111.apps.googleusercontent.com)
#   Apply settings?: y
BOOT_RERUN_OUT="$(run_pty 20 "\n\n\ny\n\ny" -- \
  env \
    PATH="$BIN:$PATH" \
    SETUP_SKIP_ROOT_CHECK=1 \
    SETUP_SKIP_PACKAGES=1 \
    SETUP_SKIP_SWAP=1 \
    SETUP_SKIP_CADDY=1 \
    SETUP_SKIP_FIREWALL=1 \
    SETUP_SKIP_SYSTEMD=1 \
    OCR_LOG_CMD="cat '$TMP/sample.log'" \
    OCR_ENV_FILE="$BOOT_ETC" \
    DEPLOY_ENV_FILE="$BOOT_ENV" \
    OCR_BIN_DEST="$USR_BIN/ocr_server_boot.py" \
    OCR_SYSTEMD_UNIT="$SYSTEMD_DIR/ocr_boot.service" \
    OCR_JOURNALD_CONF="$JOURNALD_DIR/retention_boot.conf" \
    OCR_HOST_FILE="$BOOT_HOST_FILE" \
    OCR_IP_FILE="$BOOT_IP_FILE" \
    CLASP_CONFIG_FILE="$BOOT_CLASP" \
    bash "$MINI/deploy/init-self-host.sh" --skip-addon)"

grep -Fxq 'OCR_ALLOWED_AUD=old-111.apps.googleusercontent.com' "$BOOT_ETC"
[ "$(grep '^OCR_TOKEN=' "$BOOT_ETC" | cut -d= -f2-)" = "$BOOT_TOKEN1" ]
if grep -Fq 'Bootstrap OAuth reminder:' <<< "$BOOT_RERUN_OUT"; then
  echo 'unexpected Bootstrap OAuth reminder printed after configuring real AUD' >&2
  exit 1
fi

# 9. i18n: --help defaults to en, --lang pt-BR --help prints pt-BR, invalid --lang exits 2
HELP_EN="$(env -u OCR_UI_LANG -u LC_ALL LANG=C bash "$MINI/deploy/init-self-host.sh" --help)"
grep -Fq 'Interactive, idempotent setup wizard for self-hosting OCR for Drive.' <<< "$HELP_EN"
grep -Fq -- '--lang LANG' <<< "$HELP_EN"

HELP_PT="$(env -u OCR_UI_LANG -u LC_ALL LANG=C bash "$MINI/deploy/init-self-host.sh" --lang pt-BR --help)"
grep -Fq 'Assistente interativo e idempotente para configurar o OCR for Drive' <<< "$HELP_PT"
grep -Fq -- '--lang LANG' <<< "$HELP_PT"

# Locale normalization & strict precedence: --lang > OCR_UI_LANG > LC_ALL > LANG > en
for variant in pt pt-br pt_BR pt_BR.UTF-8 PT-BR; do
  OUT_VAR="$(env -u OCR_UI_LANG -u LC_ALL LANG=C bash "$MINI/deploy/init-self-host.sh" --lang "$variant" --help)"
  grep -Fq 'Assistente interativo' <<< "$OUT_VAR"
done
for variant in en en-us en_US en_US.UTF-8; do
  OUT_VAR="$(env -u OCR_UI_LANG -u LC_ALL LANG=pt_BR.UTF-8 bash "$MINI/deploy/init-self-host.sh" --lang "$variant" --help)"
  grep -Fq 'Interactive, idempotent setup wizard' <<< "$OUT_VAR"
done

# Environment precedence checks
OUT_OCR_UI="$(env OCR_UI_LANG=pt-BR LC_ALL=C LANG=C bash "$MINI/deploy/init-self-host.sh" --help)"
grep -Fq 'Assistente interativo' <<< "$OUT_OCR_UI"

OUT_LANG_PT="$(env -u OCR_UI_LANG -u LC_ALL LANG=pt_BR.UTF-8 bash "$MINI/deploy/init-self-host.sh" --help)"
grep -Fq 'Assistente interativo' <<< "$OUT_LANG_PT"

OUT_LC_ALL_C="$(env -u OCR_UI_LANG LC_ALL=C LANG=pt_BR.UTF-8 bash "$MINI/deploy/init-self-host.sh" --help)"
grep -Fq 'Interactive, idempotent setup wizard' <<< "$OUT_LC_ALL_C"

OUT_FLAG_OVERRIDES_ENV="$(env OCR_UI_LANG=pt-BR LANG=pt_BR.UTF-8 bash "$MINI/deploy/init-self-host.sh" --lang en --help)"
grep -Fq 'Interactive, idempotent setup wizard' <<< "$OUT_FLAG_OVERRIDES_ENV"

# Invalid --lang must exit with status 2 and print clear error
BAD_LANG_RC=0
BAD_LANG_ERR="$(bash "$MINI/deploy/init-self-host.sh" --lang fr --help 2>&1)" || BAD_LANG_RC=$?
[ "$BAD_LANG_RC" -eq 2 ]
grep -Fq "Unsupported language: 'fr'" <<< "$BAD_LANG_ERR"

BAD_SETUP_RC=0
BAD_SETUP_ERR="$(setup_env bash "$MINI/deploy/setup.sh" --lang es 2>&1)" || BAD_SETUP_RC=$?
[ "$BAD_SETUP_RC" -eq 2 ]
grep -Fq "Unsupported language: 'es'" <<< "$BAD_SETUP_ERR"

# 10. Interactive PTY deploy/setup.sh in pt-BR (via OCR_UI_LANG=pt-BR and via LANG=pt_BR.UTF-8)
SETUP_PT_OUT="$(run_pty 15 "bad aud!\n444-ddd.apps.googleusercontent.com" -- \
  env \
    OCR_UI_LANG=pt-BR \
    LC_ALL=C \
    LANG=C \
    SETUP_SKIP_ROOT_CHECK=1 \
    SETUP_SKIP_PACKAGES=1 \
    SETUP_SKIP_SWAP=1 \
    SETUP_SKIP_CADDY=1 \
    SETUP_SKIP_FIREWALL=1 \
    SETUP_SKIP_SYSTEMD=1 \
    OCR_ENV_FILE="$ETC_DIR/env" \
    OCR_BIN_DEST="$USR_BIN/ocr_server.py" \
    OCR_SYSTEMD_UNIT="$SYSTEMD_DIR/ocr.service" \
    OCR_JOURNALD_CONF="$JOURNALD_DIR/retention.conf" \
    bash "$MINI/deploy/setup.sh")"
grep -Fq 'OCR_ALLOWED_AUD não está definido.' <<< "$SETUP_PT_OUT"
grep -Fq 'OCR_ALLOWED_AUD inválido.' <<< "$SETUP_PT_OUT"
grep -Fxq 'OCR_ALLOWED_AUD=444-ddd.apps.googleusercontent.com' "$ETC_DIR/env"

SETUP_LANG_OUT="$(run_pty 15 "" -- \
  env \
    -u OCR_UI_LANG \
    -u LC_ALL \
    LANG=pt_BR.UTF-8 \
    SETUP_SKIP_ROOT_CHECK=1 \
    SETUP_SKIP_PACKAGES=1 \
    SETUP_SKIP_SWAP=1 \
    SETUP_SKIP_CADDY=1 \
    SETUP_SKIP_FIREWALL=1 \
    SETUP_SKIP_SYSTEMD=1 \
    OCR_ENV_FILE="$ETC_DIR/env" \
    OCR_BIN_DEST="$USR_BIN/ocr_server.py" \
    OCR_SYSTEMD_UNIT="$SYSTEMD_DIR/ocr.service" \
    OCR_JOURNALD_CONF="$JOURNALD_DIR/retention.conf" \
    bash "$MINI/deploy/setup.sh")"
grep -Fq 'OCR_ALLOWED_AUD não está definido.' <<< "$SETUP_LANG_OUT"

# 11. Interactive PTY deploy/init-self-host.sh in pt-BR with s/sim, não cancel, and OCR_UI_LANG propagation
PT_ETC="$TMP/pt_etc/env"
PT_ENV="$TMP/pt.env"
PT_HOST_FILE="$CACHE_DIR/pt_ocr_host"
PT_IP_FILE="$CACHE_DIR/pt_ocr_ip"
PT_CLASP="$TMP/pt_clasp.json"

# 11a. Cancel flow using 'não' on [S/n] prompt
PT_CANCEL_OUT="$(run_pty 20 "203.0.113.50\n\n60\nnao\n555-eee.apps.googleusercontent.com\n\nnão" -- \
  env \
    -u OCR_UI_LANG \
    -u LC_ALL \
    LANG=C \
    PATH="$BIN:$PATH" \
    OCR_ENV_FILE="$PT_ETC" \
    DEPLOY_ENV_FILE="$PT_ENV" \
    OCR_HOST_FILE="$PT_HOST_FILE" \
    OCR_IP_FILE="$PT_IP_FILE" \
    CLASP_CONFIG_FILE="$PT_CLASP" \
    bash "$MINI/deploy/init-self-host.sh" --lang pt-BR)"
grep -Fq 'Assistente de Configuração Própria' <<< "$PT_CANCEL_OUT"
grep -Fq '[s/N]:' <<< "$PT_CANCEL_OUT"
grep -Fq '[S/n]:' <<< "$PT_CANCEL_OUT"
grep -Fq 'Configuração cancelada. Nenhum arquivo foi modificado.' <<< "$PT_CANCEL_OUT"
[ ! -e "$PT_ENV" ]
[ ! -e "$PT_HOST_FILE" ]
[ ! -e "$PT_ETC" ]

# 11b. Full pt-BR flow using 's' (scan logs) and 'sim' (apply), verifying OCR_UI_LANG propagation to child scripts
PT_CHILD_LANG_LOG="$TMP/child_lang.log"
cat > "$TMP/wrap_setup.sh" <<EOF
#!/usr/bin/env bash
printf 'setup:%s\n' "\${OCR_UI_LANG:-}" >> "$PT_CHILD_LANG_LOG"
exec bash "$MINI/deploy/setup.sh" "\$@"
EOF
cat > "$TMP/wrap_push.sh" <<EOF
#!/usr/bin/env bash
printf 'push:%s\n' "\${OCR_UI_LANG:-}" >> "$PT_CHILD_LANG_LOG"
exec bash "$MINI/deploy/push-addon.sh" "\$@"
EOF
chmod +x "$TMP/wrap_setup.sh" "$TMP/wrap_push.sh"

PT_FULL_OUT="$(run_pty 20 "not-an-ip\n203.0.113.60\n\n65\ns\n\nSCRIPT_PT_123\nsim" -- \
  env \
    -u OCR_UI_LANG \
    -u LC_ALL \
    LANG=C \
    PATH="$BIN:$PATH" \
    CAPTURE_DIR="$CAPTURE" \
    SETUP_SCRIPT="$TMP/wrap_setup.sh" \
    PUSH_ADDON_SCRIPT="$TMP/wrap_push.sh" \
    SETUP_SKIP_ROOT_CHECK=1 \
    SETUP_SKIP_PACKAGES=1 \
    SETUP_SKIP_SWAP=1 \
    SETUP_SKIP_CADDY=1 \
    SETUP_SKIP_FIREWALL=1 \
    SETUP_SKIP_SYSTEMD=1 \
    OCR_LOG_CMD="cat '$TMP/sample.log'" \
    OCR_ENV_FILE="$PT_ETC" \
    DEPLOY_ENV_FILE="$PT_ENV" \
    OCR_BIN_DEST="$USR_BIN/ocr_server_pt.py" \
    OCR_SYSTEMD_UNIT="$SYSTEMD_DIR/ocr_pt.service" \
    OCR_JOURNALD_CONF="$JOURNALD_DIR/retention_pt.conf" \
    OCR_HOST_FILE="$PT_HOST_FILE" \
    OCR_IP_FILE="$PT_IP_FILE" \
    CLASP_CONFIG_FILE="$PT_CLASP" \
    bash "$MINI/deploy/init-self-host.sh" --lang pt-BR)"

grep -Fq "Endereço IPv4 inválido: 'not-an-ip'" <<< "$PT_FULL_OUT"
grep -Fq 'Valor(es) candidato(s) de OCR_ALLOWED_AUD descoberto(s):' <<< "$PT_FULL_OUT"
grep -Fq '=== Plano de Configuração ===' <<< "$PT_FULL_OUT"
grep -Fq '=== Próximos Passos ===' <<< "$PT_FULL_OUT"
grep -Fxq 'setup:pt-BR' "$PT_CHILD_LANG_LOG"
grep -Fxq 'push:pt-BR' "$PT_CHILD_LANG_LOG"
[ "$(cat "$PT_HOST_FILE")" = "203-0-113-60.nip.io" ]
grep -Fxq 'OCR_ALLOWED_AUD=old-111.apps.googleusercontent.com' "$PT_ETC"

# 12. Direct assertions for shared helpers in deploy/dotenv-helpers.sh
HELPER_ENV="$TMP/helper_edge_cases.env"
{
  printf '# leading comment\r\n'
  printf '  \r\n'
  printf 'NO_EQUALS_LINE\r\n'
  printf '123INVALID=ignored\r\n'
  printf 'OCR_HOST=\r\n'
  printf '  export  OCR_HOST = "first.example.com"  \r\n'
  printf 'OCR_HOST=second.example.com\r\n'
  printf "SINGLE_QUOTED = 'value with spaces' \r\n"
  printf 'DOUBLE_QUOTED="a=b=c"\r\n'
  printf 'UNQUOTED=plain-val\r\n'
} > "$HELPER_ENV"

(
  # shellcheck source=deploy/dotenv-helpers.sh
  source "$MINI/deploy/dotenv-helpers.sh"

  # read_dotenv_value must not mutate caller shell variables
  OCR_HOST="caller-override.example.com"
  [ "$(read_dotenv_value "$HELPER_ENV" OCR_HOST)" = "first.example.com" ]
  [ "$OCR_HOST" = "caller-override.example.com" ]

  # Edge cases: single/double quotes, unquoted, missing key, missing file
  [ "$(read_dotenv_value "$HELPER_ENV" SINGLE_QUOTED)" = "value with spaces" ]
  [ "$(read_dotenv_value "$HELPER_ENV" DOUBLE_QUOTED)" = "a=b=c" ]
  [ "$(read_dotenv_value "$HELPER_ENV" UNQUOTED)" = "plain-val" ]
  [ -z "$(read_dotenv_value "$HELPER_ENV" MISSING_KEY)" ]
  [ -z "$(read_dotenv_value "$TMP/does-not-exist.env" OCR_HOST)" ]

  # load_dotenv parity: preserves non-empty caller var, parses export/quotes/CRLF, first non-empty wins
  SINGLE_QUOTED=""
  DOUBLE_QUOTED=""
  UNQUOTED=""
  load_dotenv "$HELPER_ENV"
  [ "$OCR_HOST" = "caller-override.example.com" ]
  [ "$SINGLE_QUOTED" = "value with spaces" ]
  [ "$DOUBLE_QUOTED" = "a=b=c" ]
  [ "$UNQUOTED" = "plain-val" ]

  OCR_HOST=""
  load_dotenv "$HELPER_ENV"
  [ "$OCR_HOST" = "first.example.com" ]

  # validate_allowed_aud edge cases
  validate_allowed_aud "111-aaa.apps.googleusercontent.com"
  validate_allowed_aud "111-aaa.apps.googleusercontent.com,222_bbb.apps.googleusercontent.com"
  for bad_aud in "" "bad aud" "aud1, aud2" ",aud1" "aud1," "aud1,,aud2" "bad!" "https://example.com"; do
    if validate_allowed_aud "$bad_aud"; then
      echo "expected validate_allowed_aud to reject '$bad_aud'" >&2
      exit 1
    fi
  done
)

# 13. .env OCR_UI_LANG localization, precedence, and child script propagation
DOTENV_LANG_FILE="$TMP/dotenv_lang.env"
cat > "$DOTENV_LANG_FILE" <<'EOF'
OCR_UI_LANG=pt-BR
OCR_HOST=dotenv-lang.example.com
EOF
chmod 600 "$DOTENV_LANG_FILE"

# .env OCR_UI_LANG=pt-BR overrides LC_ALL=C and LANG=C
OUT_DOTENV_PT="$(env -u OCR_UI_LANG LC_ALL=C LANG=C DEPLOY_ENV_FILE="$DOTENV_LANG_FILE" bash "$MINI/deploy/init-self-host.sh" --help)"
grep -Fq 'Assistente interativo' <<< "$OUT_DOTENV_PT"

# Env OCR_UI_LANG=en overrides .env OCR_UI_LANG=pt-BR
OUT_ENV_OVERRIDES_DOTENV="$(env OCR_UI_LANG=en LC_ALL=C LANG=C DEPLOY_ENV_FILE="$DOTENV_LANG_FILE" bash "$MINI/deploy/init-self-host.sh" --help)"
grep -Fq 'Interactive, idempotent setup wizard' <<< "$OUT_ENV_OVERRIDES_DOTENV"

# CLI --lang en overrides .env OCR_UI_LANG=pt-BR
OUT_CLI_OVERRIDES_DOTENV="$(env -u OCR_UI_LANG LC_ALL=C LANG=C DEPLOY_ENV_FILE="$DOTENV_LANG_FILE" bash "$MINI/deploy/init-self-host.sh" --lang en --help)"
grep -Fq 'Interactive, idempotent setup wizard' <<< "$OUT_CLI_OVERRIDES_DOTENV"

# Missing or unreadable DEPLOY_ENV_FILE skips reading OCR_UI_LANG without error
OUT_MISSING_DOTENV="$(env -u OCR_UI_LANG -u LC_ALL LANG=C DEPLOY_ENV_FILE="$TMP/nonexistent.env" bash "$MINI/deploy/init-self-host.sh" --help)"
grep -Fq 'Interactive, idempotent setup wizard' <<< "$OUT_MISSING_DOTENV"

UNREADABLE_ENV="$TMP/unreadable.env"
printf 'OCR_UI_LANG=pt-BR\n' > "$UNREADABLE_ENV"
chmod 000 "$UNREADABLE_ENV"
OUT_UNREADABLE_DOTENV="$(env -u OCR_UI_LANG -u LC_ALL LANG=C DEPLOY_ENV_FILE="$UNREADABLE_ENV" bash "$MINI/deploy/init-self-host.sh" --help)"
chmod 600 "$UNREADABLE_ENV"
grep -Fq 'Interactive, idempotent setup wizard' <<< "$OUT_UNREADABLE_DOTENV"

# Full non-interactive wizard run with .env OCR_UI_LANG=pt-BR localizes output and propagates to setup.sh and push-addon.sh
DOTENV_CHILD_LANG_LOG="$TMP/dotenv_child_lang.log"
cat > "$TMP/wrap_setup_dotenv.sh" <<EOF
#!/usr/bin/env bash
printf 'setup:%s\n' "\${OCR_UI_LANG:-}" >> "$DOTENV_CHILD_LANG_LOG"
exec bash "$MINI/deploy/setup.sh" "\$@"
EOF
cat > "$TMP/wrap_push_dotenv.sh" <<EOF
#!/usr/bin/env bash
printf 'push:%s\n' "\${OCR_UI_LANG:-}" >> "$DOTENV_CHILD_LANG_LOG"
exec bash "$MINI/deploy/push-addon.sh" "\$@"
EOF
chmod +x "$TMP/wrap_setup_dotenv.sh" "$TMP/wrap_push_dotenv.sh"

DOTENV_ETC="$TMP/dotenv_etc/env"
DOTENV_HOST_FILE="$CACHE_DIR/dotenv_ocr_host"
DOTENV_IP_FILE="$CACHE_DIR/dotenv_ocr_ip"
DOTENV_CLASP="$TMP/dotenv_clasp.json"

DOTENV_RUN_OUT="$(
  env -u OCR_UI_LANG LC_ALL=C LANG=C \
    PATH="$BIN:$PATH" \
    CAPTURE_DIR="$CAPTURE" \
    SETUP_SCRIPT="$TMP/wrap_setup_dotenv.sh" \
    PUSH_ADDON_SCRIPT="$TMP/wrap_push_dotenv.sh" \
    SETUP_SKIP_ROOT_CHECK=1 \
    SETUP_SKIP_PACKAGES=1 \
    SETUP_SKIP_SWAP=1 \
    SETUP_SKIP_CADDY=1 \
    SETUP_SKIP_FIREWALL=1 \
    SETUP_SKIP_SYSTEMD=1 \
    OCR_ALLOWED_AUD="666-fff.apps.googleusercontent.com" \
    CLASP_SCRIPT_ID="SCRIPT_DOTENV_PT" \
    OCR_ENV_FILE="$DOTENV_ETC" \
    DEPLOY_ENV_FILE="$DOTENV_LANG_FILE" \
    OCR_BIN_DEST="$USR_BIN/ocr_server_dotenv.py" \
    OCR_SYSTEMD_UNIT="$SYSTEMD_DIR/ocr_dotenv.service" \
    OCR_JOURNALD_CONF="$JOURNALD_DIR/retention_dotenv.conf" \
    OCR_HOST_FILE="$DOTENV_HOST_FILE" \
    OCR_IP_FILE="$DOTENV_IP_FILE" \
    CLASP_CONFIG_FILE="$DOTENV_CLASP" \
    bash "$MINI/deploy/init-self-host.sh" --non-interactive </dev/null
)"
grep -Fq 'Assistente de Configuração Própria' <<< "$DOTENV_RUN_OUT"
grep -Fq '=== Plano de Configuração ===' <<< "$DOTENV_RUN_OUT"
grep -Fxq 'setup:pt-BR' "$DOTENV_CHILD_LANG_LOG"
grep -Fxq 'push:pt-BR' "$DOTENV_CHILD_LANG_LOG"

# 14. OCR_MAX_PAGES RAM auto-tuning and overrides in deploy/init-self-host.sh
AUTO_ETC="$TMP/auto_etc/env"
AUTO_ENV="$TMP/auto.env"
AUTO_HOST_FILE="$CACHE_DIR/auto_ocr_host"
AUTO_IP_FILE="$CACHE_DIR/auto_ocr_ip"
AUTO_CLASP="$TMP/auto_clasp.json"
AUTO_UNIT="$SYSTEMD_DIR/ocr_auto.service"

# 14a. Dry-run shows OCR_MAX_PAGES=auto when unset
AUTO_DRY_OUT="$(
  env -u OCR_MAX_PAGES \
    PATH="$BIN:$PATH" \
    OCR_HOST="auto.example.com" \
    OCR_ALLOWED_AUD="777-ggg.apps.googleusercontent.com" \
    OCR_ENV_FILE="$AUTO_ETC" \
    DEPLOY_ENV_FILE="$AUTO_ENV" \
    OCR_SYSTEMD_UNIT="$AUTO_UNIT" \
    OCR_HOST_FILE="$AUTO_HOST_FILE" \
    OCR_IP_FILE="$AUTO_IP_FILE" \
    CLASP_CONFIG_FILE="$AUTO_CLASP" \
    bash "$MINI/deploy/init-self-host.sh" --non-interactive --dry-run --skip-addon </dev/null
)"
grep -Fq 'OCR_MAX_PAGES=auto' <<< "$AUTO_DRY_OUT"

# 14b. Non-interactive auto-tuning on a 2 GB+ simulated VM (SETUP_HOST_RAM_MB=3900 -> 100)
env -u OCR_MAX_PAGES \
  PATH="$BIN:$PATH" \
  SETUP_SKIP_ROOT_CHECK=1 \
  SETUP_SKIP_PACKAGES=1 \
  SETUP_SKIP_SWAP=1 \
  SETUP_SKIP_CADDY=1 \
  SETUP_SKIP_FIREWALL=1 \
  SETUP_SKIP_SYSTEMD=1 \
  SETUP_HOST_CPUS=2 \
  SETUP_HOST_RAM_MB=3900 \
  OCR_HOST="auto.example.com" \
  OCR_ALLOWED_AUD="777-ggg.apps.googleusercontent.com" \
  OCR_ENV_FILE="$AUTO_ETC" \
  DEPLOY_ENV_FILE="$AUTO_ENV" \
  OCR_BIN_DEST="$USR_BIN/ocr_server_auto.py" \
  OCR_SYSTEMD_UNIT="$AUTO_UNIT" \
  OCR_JOURNALD_CONF="$JOURNALD_DIR/retention_auto.conf" \
  OCR_HOST_FILE="$AUTO_HOST_FILE" \
  OCR_IP_FILE="$AUTO_IP_FILE" \
  CLASP_CONFIG_FILE="$AUTO_CLASP" \
  bash "$MINI/deploy/init-self-host.sh" --non-interactive --skip-addon </dev/null >/dev/null
grep -Fxq 'Environment=OCR_MAX_PAGES=100' "$AUTO_UNIT"

# 14c. Explicit OCR_MAX_PAGES override takes precedence over RAM auto-tuning
env \
  PATH="$BIN:$PATH" \
  SETUP_SKIP_ROOT_CHECK=1 \
  SETUP_SKIP_PACKAGES=1 \
  SETUP_SKIP_SWAP=1 \
  SETUP_SKIP_CADDY=1 \
  SETUP_SKIP_FIREWALL=1 \
  SETUP_SKIP_SYSTEMD=1 \
  SETUP_HOST_CPUS=2 \
  SETUP_HOST_RAM_MB=3900 \
  OCR_MAX_PAGES=120 \
  OCR_HOST="auto.example.com" \
  OCR_ALLOWED_AUD="777-ggg.apps.googleusercontent.com" \
  OCR_ENV_FILE="$AUTO_ETC" \
  DEPLOY_ENV_FILE="$AUTO_ENV" \
  OCR_BIN_DEST="$USR_BIN/ocr_server_auto.py" \
  OCR_SYSTEMD_UNIT="$AUTO_UNIT" \
  OCR_JOURNALD_CONF="$JOURNALD_DIR/retention_auto.conf" \
  OCR_HOST_FILE="$AUTO_HOST_FILE" \
  OCR_IP_FILE="$AUTO_IP_FILE" \
  CLASP_CONFIG_FILE="$AUTO_CLASP" \
  bash "$MINI/deploy/init-self-host.sh" --non-interactive --skip-addon </dev/null >/dev/null
grep -Fxq 'Environment=OCR_MAX_PAGES=120' "$AUTO_UNIT"

# 14d. Non-interactive OCR_MAX_PAGES=auto clears override and re-enables RAM auto-tuning
env \
  PATH="$BIN:$PATH" \
  SETUP_SKIP_ROOT_CHECK=1 \
  SETUP_SKIP_PACKAGES=1 \
  SETUP_SKIP_SWAP=1 \
  SETUP_SKIP_CADDY=1 \
  SETUP_SKIP_FIREWALL=1 \
  SETUP_SKIP_SYSTEMD=1 \
  SETUP_HOST_CPUS=2 \
  SETUP_HOST_RAM_MB=3900 \
  OCR_MAX_PAGES=auto \
  OCR_HOST="auto.example.com" \
  OCR_ALLOWED_AUD="777-ggg.apps.googleusercontent.com" \
  OCR_ENV_FILE="$AUTO_ETC" \
  DEPLOY_ENV_FILE="$AUTO_ENV" \
  OCR_BIN_DEST="$USR_BIN/ocr_server_auto.py" \
  OCR_SYSTEMD_UNIT="$AUTO_UNIT" \
  OCR_JOURNALD_CONF="$JOURNALD_DIR/retention_auto.conf" \
  OCR_HOST_FILE="$AUTO_HOST_FILE" \
  OCR_IP_FILE="$AUTO_IP_FILE" \
  CLASP_CONFIG_FILE="$AUTO_CLASP" \
  bash "$MINI/deploy/init-self-host.sh" --non-interactive --skip-addon </dev/null >/dev/null
grep -Fxq 'Environment=OCR_MAX_PAGES=100' "$AUTO_UNIT"

# 14e. Non-interactive invalid OCR_MAX_PAGES fails with exit 2
BAD_MP_RC=0
env \
  OCR_MAX_PAGES=0 \
  OCR_HOST="auto.example.com" \
  OCR_ALLOWED_AUD="777-ggg.apps.googleusercontent.com" \
  OCR_ENV_FILE="$AUTO_ETC" \
  DEPLOY_ENV_FILE="$AUTO_ENV" \
  OCR_SYSTEMD_UNIT="$AUTO_UNIT" \
  OCR_HOST_FILE="$AUTO_HOST_FILE" \
  OCR_IP_FILE="$AUTO_IP_FILE" \
  CLASP_CONFIG_FILE="$AUTO_CLASP" \
  bash "$MINI/deploy/init-self-host.sh" --non-interactive --dry-run --skip-addon </dev/null >/dev/null 2>&1 || BAD_MP_RC=$?
[ "$BAD_MP_RC" -eq 2 ]

# 14f. Interactive 'auto' overrides parent-shell OCR_MAX_PAGES=45 without leaking into deploy/setup.sh
AUTO_PTY_OUT="$(run_pty 20 "\nauto-pty.example.com\n0\nauto\nn\n888-hhh.apps.googleusercontent.com\ny" -- \
  env \
    PATH="$BIN:$PATH" \
    SETUP_SKIP_ROOT_CHECK=1 \
    SETUP_SKIP_PACKAGES=1 \
    SETUP_SKIP_SWAP=1 \
    SETUP_SKIP_CADDY=1 \
    SETUP_SKIP_FIREWALL=1 \
    SETUP_SKIP_SYSTEMD=1 \
    SETUP_HOST_CPUS=2 \
    SETUP_HOST_RAM_MB=3900 \
    OCR_MAX_PAGES=45 \
    OCR_ENV_FILE="$AUTO_ETC" \
    DEPLOY_ENV_FILE="$AUTO_ENV" \
    OCR_BIN_DEST="$USR_BIN/ocr_server_auto.py" \
    OCR_SYSTEMD_UNIT="$AUTO_UNIT" \
    OCR_JOURNALD_CONF="$JOURNALD_DIR/retention_auto.conf" \
    OCR_HOST_FILE="$AUTO_HOST_FILE" \
    OCR_IP_FILE="$AUTO_IP_FILE" \
    CLASP_CONFIG_FILE="$AUTO_CLASP" \
    bash "$MINI/deploy/init-self-host.sh" --skip-addon)"
grep -Fq "Invalid OCR_MAX_PAGES: '0'. Enter 'auto' or a positive integer" <<< "$AUTO_PTY_OUT"
grep -Fq 'OCR_MAX_PAGES=auto' <<< "$AUTO_PTY_OUT"
grep -Fxq 'Environment=OCR_MAX_PAGES=100' "$AUTO_UNIT"

printf 'setup wizard contract: setup.sh non-interactive/PTY, --extract-aud, validation, dry-run, .env handoff, bootstrap OAuth, idempotent re-run, en/pt-BR i18n, .env OCR_UI_LANG, RAM auto-tuning, and dotenv-helpers passed\n'
