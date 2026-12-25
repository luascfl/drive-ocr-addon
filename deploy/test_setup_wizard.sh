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

cp "$ROOT/deploy/setup.sh" "$MINI/deploy/setup.sh"
cp "$ROOT/deploy/init-self-host.sh" "$MINI/deploy/init-self-host.sh"
cp "$ROOT/deploy/push-addon.sh" "$MINI/deploy/push-addon.sh"
cp "$ROOT/deploy/dotenv-helpers.sh" "$MINI/deploy/dotenv-helpers.sh"
chmod +x "$MINI/deploy/setup.sh" "$MINI/deploy/init-self-host.sh" "$MINI/deploy/push-addon.sh"

printf '0.1.22\n' > "$MINI/VERSION"
printf '#!/usr/bin/env python3\nVERSION = "0.1.22"\n' > "$MINI/server/ocr_server.py"
printf "var OCR_URL = '__OCR_URL__';\nvar OCR_VERSION = '0.1.22';\n" > "$MINI/addon/Code.gs"
printf '{"timeZone":"America/Bahia","runtimeVersion":"V8"}\n' > "$MINI/addon/appsscript.json"
printf '.clasp.json\n' > "$MINI/.gitignore"

git -C "$MINI" init -q
git -C "$MINI" config user.email "test@example.test"
git -C "$MINI" config user.name "Test"
git -C "$MINI" add VERSION server/ocr_server.py addon/Code.gs addon/appsscript.json deploy/setup.sh deploy/init-self-host.sh deploy/push-addon.sh deploy/dotenv-helpers.sh .gitignore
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

# 2. deploy/setup.sh non-interactive with OCR_ALLOWED_AUD writes env, unit (OCR_MAX_PAGES=60), and preserves OCR_TOKEN on re-run
setup_env OCR_ALLOWED_AUD="111-aaa.apps.googleusercontent.com" bash "$MINI/deploy/setup.sh" </dev/null >/dev/null
[ -f "$ETC_DIR/env" ]
[ "$(stat -c '%a' "$ETC_DIR/env")" = "600" ]
TOKEN1="$(grep '^OCR_TOKEN=' "$ETC_DIR/env" | cut -d= -f2-)"
[ "${#TOKEN1}" -eq 40 ]
grep -Fxq 'OCR_ALLOWED_AUD=111-aaa.apps.googleusercontent.com' "$ETC_DIR/env"
grep -Fxq 'Environment=OCR_MAX_PAGES=60' "$SYSTEMD_DIR/ocr.service"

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

printf 'setup wizard contract: setup.sh non-interactive/PTY, --extract-aud, validation, dry-run, fresh wizard, and idempotent re-run passed\n'
