#!/usr/bin/env bash
# Interactive, idempotent self-hosting setup wizard for OCR for Drive.
# Guides operators through prerequisites, server configuration (deploy/setup.sh),
# local deploy config (.env, plus legacy ~/.cache/ocr_host and ~/.cache/ocr_micro_ip),
# OCR_ALLOWED_AUD discovery from auth_rejected logs, and Apps Script push (deploy/push-addon.sh).
#
# Safe to re-run: detects existing values in .env, /etc/ocr/env, ~/.cache/ocr_host,
# ~/.cache/ocr_micro_ip, and .clasp.json, offers them as defaults, and preserves
# an existing OCR_TOKEN without rotation.
#
# usage: ./deploy/init-self-host.sh [options]
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OCR_ENV_FILE="${OCR_ENV_FILE:-/etc/ocr/env}"
DEPLOY_ENV_FILE="${DEPLOY_ENV_FILE:-$ROOT/.env}"
OCR_SYSTEMD_UNIT="${OCR_SYSTEMD_UNIT:-/etc/systemd/system/ocr.service}"
OCR_HOST_FILE="${OCR_HOST_FILE:-$HOME/.cache/ocr_host}"
OCR_IP_FILE="${OCR_IP_FILE:-$HOME/.cache/ocr_micro_ip}"
CLASP_CONFIG_FILE="${CLASP_CONFIG_FILE:-$ROOT/.clasp.json}"
SETUP_SCRIPT="${SETUP_SCRIPT:-$ROOT/deploy/setup.sh}"
PUSH_ADDON_SCRIPT="${PUSH_ADDON_SCRIPT:-$ROOT/deploy/push-addon.sh}"
CLASP_BIN="${CLASP_BIN:-clasp}"
OCR_LOG_CMD="${OCR_LOG_CMD:-}"
BOOTSTRAP_ALLOWED_AUD="placeholder.apps.googleusercontent.com"

NON_INTERACTIVE=0
DRY_RUN=0
SKIP_SERVER=0
SKIP_ADDON=0
ALLOW_DIRTY=0
EXTRACT_AUD_SOURCE=""

usage() {
  cat <<'EOF'
usage: ./deploy/init-self-host.sh [options]

Interactive, idempotent setup wizard for self-hosting OCR for Drive.

Options:
  --non-interactive   Use environment variables and detected defaults without prompting
  --dry-run           Validate inputs and print planned actions without writing files or running setup/push
  --skip-server       Skip running deploy/setup.sh (configure local cache and/or push add-on only)
  --skip-addon        Skip pushing the Apps Script add-on via deploy/push-addon.sh
  --allow-dirty       Pass --allow-dirty to deploy/push-addon.sh
  --extract-aud FILE  Extract OCR_ALLOWED_AUD candidates from a log file (or '-' for stdin) and exit
  -h, --help          Show this help message

Environment overrides:
  OCR_PUBLIC_IP, OCR_HOST, OCR_ALLOWED_AUD, OCR_MAX_PAGES, CLASP_SCRIPT_ID
  OCR_ENV_FILE, DEPLOY_ENV_FILE, OCR_HOST_FILE, OCR_IP_FILE, CLASP_CONFIG_FILE, CLASP_BIN
  SETUP_SKIP_SYSTEMD=1, SETUP_SKIP_CADDY=1
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --non-interactive) NON_INTERACTIVE=1 ;;
    --dry-run) DRY_RUN=1 ;;
    --skip-server) SKIP_SERVER=1 ;;
    --skip-addon) SKIP_ADDON=1 ;;
    --allow-dirty) ALLOW_DIRTY=1 ;;
    --extract-aud)
      [ "$#" -ge 2 ] || { echo "--extract-aud requires a file path or '-' for stdin" >&2; exit 2; }
      EXTRACT_AUD_SOURCE="$2"
      shift
      ;;
    -h|--help) usage; exit 0 ;;
    *) echo "unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
  shift
done

command -v python3 >/dev/null 2>&1 || { echo "missing required command: python3" >&2; exit 2; }

load_dotenv() {
  local env_file="$1"
  [ -f "$env_file" ] || return 0
  local line key val
  while IFS= read -r line || [ -n "$line" ]; do
    line="${line%$'\r'}"
    line="${line#"${line%%[![:space:]]*}"}"
    case "$line" in ''|'#'*) continue ;; esac
    case "$line" in export\ *) line="${line#export }" ;; esac
    case "$line" in *=*) ;; *) continue ;; esac
    key="${line%%=*}"
    val="${line#*=}"
    key="${key%"${key##*[![:space:]]}"}"
    [[ "$key" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] || continue
    val="${val#"${val%%[![:space:]]*}"}"
    val="${val%"${val##*[![:space:]]}"}"
    if [[ "$val" =~ ^\"(.*)\"$ ]]; then
      val="${BASH_REMATCH[1]}"
    elif [[ "$val" =~ ^\'(.*)\'$ ]]; then
      val="${BASH_REMATCH[1]}"
    fi
    if [ -z "${!key:-}" ]; then
      printf -v "$key" '%s' "$val"
    fi
  done < "$env_file"
}

save_dotenv_values() {
  local env_file="$1"
  shift
  python3 - "$env_file" "$@" <<'PY'
import os
import pathlib
import re
import sys
import tempfile

env_path = pathlib.Path(sys.argv[1])
args = sys.argv[2:]
if len(args) % 2 != 0:
    raise SystemExit("internal error: save_dotenv_values expects KEY VALUE pairs")

updates = {}
order = []
for idx in range(0, len(args), 2):
    key, value = args[idx], args[idx + 1]
    if key not in updates:
        order.append(key)
    updates[key] = value


def format_val(value: str) -> str:
    if value == "" or any(ch.isspace() or ch in '#"\'$' for ch in value):
        escaped = value.replace("\\", "\\\\").replace('"', '\\"')
        return f'"{escaped}"'
    return value


lines = env_path.read_text(encoding="utf-8").splitlines() if env_path.exists() else []
seen = set()
key_re = re.compile(r"^(\s*(?:export\s+)?)([A-Za-z_][A-Za-z0-9_]*)\s*=")
new_lines = []
for line in lines:
    match = key_re.match(line)
    if match and match.group(2) in updates:
        prefix, key = match.group(1), match.group(2)
        if key not in seen:
            new_lines.append(f"{prefix}{key}={format_val(updates[key])}")
            seen.add(key)
        continue
    new_lines.append(line)

for key in order:
    if key not in seen:
        new_lines.append(f"{key}={format_val(updates[key])}")

env_path.parent.mkdir(parents=True, exist_ok=True)
fd, tmp_name = tempfile.mkstemp(prefix=".env.tmp.", dir=str(env_path.parent))
try:
    os.fchmod(fd, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as fh:
        if new_lines:
            fh.write("\n".join(new_lines) + "\n")
    os.replace(tmp_name, env_path)
    os.chmod(env_path, 0o600)
except Exception:
    if os.path.exists(tmp_name):
        os.unlink(tmp_name)
    raise
PY
}

extract_aud_from_stream() {
  python3 -c '
import json
import sys

path = sys.argv[1] if len(sys.argv) > 1 else "-"
if path == "-":
    lines = sys.stdin.read().splitlines()
else:
    with open(path, encoding="utf-8", errors="replace") as fh:
        lines = fh.read().splitlines()

found = []
seen = set()
# Traverse newest-first so the most recent rejected client ID appears first.
for line in reversed(lines):
    if "auth_rejected" not in line:
        continue
    start = line.find("{")
    if start == -1:
        continue
    candidate = line[start:]
    try:
        payload = json.loads(candidate)
    except json.JSONDecodeError:
        continue
    if payload.get("ev") != "auth_rejected":
        continue
    aud = str(payload.get("aud") or "").strip()
    if not aud or aud.lower() == "none":
        continue
    if aud not in seen:
        seen.add(aud)
        found.append(aud)

for aud in found:
    print(aud)
' "$@"
}

if [ -n "$EXTRACT_AUD_SOURCE" ]; then
  if [ "$EXTRACT_AUD_SOURCE" != "-" ] && [ ! -r "$EXTRACT_AUD_SOURCE" ]; then
    echo "cannot read log file: $EXTRACT_AUD_SOURCE" >&2
    exit 2
  fi
  extract_aud_from_stream "$EXTRACT_AUD_SOURCE"
  exit 0
fi

if [ "$NON_INTERACTIVE" = 0 ] && [ ! -t 0 ]; then
  NON_INTERACTIVE=1
fi

validate_ip() {
  python3 - "$1" <<'PY'
import ipaddress
import sys

try:
    ip = ipaddress.IPv4Address(sys.argv[1])
except ValueError:
    sys.exit(1)
sys.exit(0 if str(ip) == sys.argv[1] else 1)
PY
}

validate_host() {
  local val="$1"
  [[ -n "$val" && "$val" != */* && "$val" != *" "* && "$val" =~ ^[A-Za-z0-9._-]+(:[0-9]+)?$ ]]
}

validate_max_pages() {
  local val="$1"
  [[ "$val" =~ ^[1-9][0-9]*$ ]]
}

validate_allowed_aud() {
  local val="$1"
  [[ -n "$val" && "$val" =~ ^[A-Za-z0-9._-]+(,[A-Za-z0-9._-]+)*$ ]]
}

validate_script_id() {
  local val="$1"
  [[ -n "$val" && "$val" =~ ^[A-Za-z0-9_-]+$ ]]
}

prompt_line() {
  local label="$1"
  local default_val="$2"
  local reply=""
  if [ -n "$default_val" ]; then
    printf '%s [%s]: ' "$label" "$default_val" >&2
  else
    printf '%s: ' "$label" >&2
  fi
  if ! IFS= read -r reply; then
    echo >&2
    return 1
  fi
  reply="$(printf '%s' "$reply" | tr -d '\r' | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')"
  if [ -z "$reply" ]; then
    printf '%s' "$default_val"
  else
    printf '%s' "$reply"
  fi
}

prompt_yes_no() {
  local label="$1"
  local default_ans="$2" # y or n
  local suffix="[y/N]"
  [ "$default_ans" = "y" ] && suffix="[Y/n]"
  while :; do
    printf '%s %s: ' "$label" "$suffix" >&2
    local reply=""
    if ! IFS= read -r reply; then
      echo >&2
      return 1
    fi
    reply="$(printf '%s' "$reply" | tr '[:upper:]' '[:lower:]' | tr -d '[:space:]')"
    [ -z "$reply" ] && reply="$default_ans"
    case "$reply" in
      y|yes) return 0 ;;
      n|no) return 1 ;;
      *) echo "Please answer y or n." >&2 ;;
    esac
  done
}

echo "=== OCR for Drive: Self-Host Setup Wizard ==="
echo

# 1. Prerequisites check
echo "1. Checking prerequisites"
for cmd in python3 curl; do
  if command -v "$cmd" >/dev/null 2>&1; then
    echo "   [ok] $cmd"
  else
    echo "   [missing] $cmd (required)" >&2
    exit 2
  fi
done

HAS_CLASP=0
if command -v "$CLASP_BIN" >/dev/null 2>&1; then
  HAS_CLASP=1
  echo "   [ok] $CLASP_BIN"
else
  echo "   [optional] $CLASP_BIN not found (install with: npm install -g @google/clasp && clasp login)"
fi

if command -v ssh >/dev/null 2>&1; then
  echo "   [ok] ssh"
else
  echo "   [optional] ssh not found (needed later for deploy/update.sh)"
fi
echo

# 2. Detect existing configuration (idempotent defaults)
EXISTING_TOKEN_PRESENT=0
EXISTING_AUD=""
EXISTING_ENV_UNREADABLE=0
if [ -r "$OCR_ENV_FILE" ]; then
  if grep -qs '^OCR_TOKEN=.' "$OCR_ENV_FILE"; then
    EXISTING_TOKEN_PRESENT=1
  fi
  EXISTING_AUD="$(grep -s '^OCR_ALLOWED_AUD=' "$OCR_ENV_FILE" | head -n 1 | cut -d= -f2- | tr -d '[:space:]' || true)"
elif [ -e "$OCR_ENV_FILE" ]; then
  EXISTING_ENV_UNREADABLE=1
fi

read_dotenv_value() {
  local env_file="$1"
  local target_key="$2"
  (
    unset "$target_key"
    load_dotenv "$env_file"
    printf '%s' "${!target_key:-}"
  )
}

DOTENV_HOST=""
DOTENV_IP=""
DOTENV_SCRIPT_ID=""
if [ -r "$DEPLOY_ENV_FILE" ]; then
  DOTENV_HOST="$(read_dotenv_value "$DEPLOY_ENV_FILE" OCR_HOST)"
  DOTENV_IP="$(read_dotenv_value "$DEPLOY_ENV_FILE" OCR_PUBLIC_IP)"
  DOTENV_SCRIPT_ID="$(read_dotenv_value "$DEPLOY_ENV_FILE" CLASP_SCRIPT_ID)"
fi

EXISTING_HOST=""
EXISTING_HOST_SOURCE=""
if [ -n "$DOTENV_HOST" ]; then
  EXISTING_HOST="$DOTENV_HOST"
  EXISTING_HOST_SOURCE="$DEPLOY_ENV_FILE"
elif [ -r "$OCR_HOST_FILE" ]; then
  EXISTING_HOST="$(tr -d '[:space:]' < "$OCR_HOST_FILE")"
  [ -n "$EXISTING_HOST" ] && EXISTING_HOST_SOURCE="$OCR_HOST_FILE"
fi

EXISTING_IP=""
EXISTING_IP_SOURCE=""
if [ -n "$DOTENV_IP" ]; then
  EXISTING_IP="$DOTENV_IP"
  EXISTING_IP_SOURCE="$DEPLOY_ENV_FILE"
elif [ -r "$OCR_IP_FILE" ]; then
  EXISTING_IP="$(tr -d '[:space:]' < "$OCR_IP_FILE")"
  [ -n "$EXISTING_IP" ] && EXISTING_IP_SOURCE="$OCR_IP_FILE"
fi

EXISTING_SCRIPT_ID=""
EXISTING_SCRIPT_ID_SOURCE=""
if [ -n "$DOTENV_SCRIPT_ID" ]; then
  EXISTING_SCRIPT_ID="$DOTENV_SCRIPT_ID"
  EXISTING_SCRIPT_ID_SOURCE="$DEPLOY_ENV_FILE"
elif [ -r "$CLASP_CONFIG_FILE" ]; then
  EXISTING_SCRIPT_ID="$(python3 -c 'import json, sys
try:
    data = json.load(open(sys.argv[1], encoding="utf-8"))
    print(str(data.get("scriptId", "")).strip())
except Exception:
    print("")
' "$CLASP_CONFIG_FILE")"
  [ -n "$EXISTING_SCRIPT_ID" ] && EXISTING_SCRIPT_ID_SOURCE="$CLASP_CONFIG_FILE"
fi

EXISTING_MAX_PAGES=""
if [ -r "$OCR_SYSTEMD_UNIT" ]; then
  EXISTING_MAX_PAGES="$(grep -s '^Environment=OCR_MAX_PAGES=' "$OCR_SYSTEMD_UNIT" | head -n 1 | cut -d= -f3- | tr -d '[:space:]' || true)"
fi

echo "2. Detected existing configuration"
if [ "$EXISTING_TOKEN_PRESENT" = 1 ]; then
  echo "   - $OCR_ENV_FILE: existing OCR_TOKEN found (will be preserved)"
elif [ "$EXISTING_ENV_UNREADABLE" = 1 ]; then
  echo "   - $OCR_ENV_FILE: exists (root-readable only; deploy/setup.sh preserves existing OCR_TOKEN)"
else
  echo "   - $OCR_ENV_FILE: not found yet (deploy/setup.sh will generate OCR_TOKEN)"
fi
[ -n "$EXISTING_AUD" ] && echo "   - OCR_ALLOWED_AUD: $EXISTING_AUD"
[ -n "$EXISTING_HOST" ] && echo "   - Host ($EXISTING_HOST_SOURCE): $EXISTING_HOST"
[ -n "$EXISTING_IP" ] && echo "   - Public IP ($EXISTING_IP_SOURCE): $EXISTING_IP"
[ -n "$EXISTING_SCRIPT_ID" ] && echo "   - Apps Script ID ($EXISTING_SCRIPT_ID_SOURCE): $EXISTING_SCRIPT_ID"
echo

# 3. Collect and validate inputs
PUBLIC_IP="${OCR_PUBLIC_IP:-$EXISTING_IP}"
HOST="${OCR_HOST:-$EXISTING_HOST}"
MAX_PAGES="${OCR_MAX_PAGES:-${EXISTING_MAX_PAGES:-60}}"
ALLOWED_AUD="${OCR_ALLOWED_AUD:-$EXISTING_AUD}"
SCRIPT_ID="${CLASP_SCRIPT_ID:-$EXISTING_SCRIPT_ID}"

if [ "$NON_INTERACTIVE" = 0 ]; then
  echo "3. Server and host configuration"
  echo "   Leave Public IP blank if you do not need OCR_PUBLIC_IP in .env for deploy/update.sh."
  while :; do
    PUBLIC_IP="$(prompt_line "Server public IPv4 (optional)" "$PUBLIC_IP")" || exit 1
    if [ -z "$PUBLIC_IP" ] || validate_ip "$PUBLIC_IP"; then
      break
    fi
    echo "   Invalid IPv4 address: '$PUBLIC_IP'. Example: 203.0.113.10" >&2
  done

  DEFAULT_HOST="$HOST"
  if [ -z "$DEFAULT_HOST" ] && [ -n "$PUBLIC_IP" ]; then
    DEFAULT_HOST="${PUBLIC_IP//./-}.nip.io"
  fi
  while :; do
    HOST="$(prompt_line "Public hostname for HTTPS (no https:// prefix)" "$DEFAULT_HOST")" || exit 1
    if validate_host "$HOST"; then
      break
    fi
    echo "   Invalid hostname: '$HOST'. Enter hostname only (for example, ocr.example.com or 203-0-113-10.nip.io)." >&2
  done

  if [ "$SKIP_SERVER" = 0 ]; then
    echo "   Note: deploy/setup.sh defaults OCR_MAX_PAGES to 60 (direct server/ocr_server.py defaults to 100)."
    while :; do
      MAX_PAGES="$(prompt_line "Max pages per PDF (OCR_MAX_PAGES)" "$MAX_PAGES")" || exit 1
      if validate_max_pages "$MAX_PAGES"; then
        break
      fi
      echo "   Invalid OCR_MAX_PAGES: '$MAX_PAGES'. Enter a positive integer (for example, 60)." >&2
    done
  fi
  echo

  echo "4. OAuth client ID (OCR_ALLOWED_AUD)"
  echo "   This is the 'aud' claim of OAuth tokens issued by your Apps Script add-on's Google Cloud project."
  echo "   First-time setup: if you have not discovered your client ID yet, press Enter to use"
  echo "   '$BOOTSTRAP_ALLOWED_AUD' for initial server bootstrap, then authorize the add-on and"
  echo "   re-run this wizard with the real 'aud' from auth_rejected logs (OCR_TOKEN is preserved)."
  if [ "$SKIP_SERVER" = 0 ]; then
    if prompt_yes_no "Scan server logs for 'auth_rejected' entries to discover OCR_ALLOWED_AUD?" "n"; then
      DISCOVERED_AUDS=""
      if [ -n "$OCR_LOG_CMD" ]; then
        DISCOVERED_AUDS="$(bash -c "$OCR_LOG_CMD" 2>/dev/null | extract_aud_from_stream - || true)"
      elif command -v journalctl >/dev/null 2>&1; then
        DISCOVERED_AUDS="$(journalctl -u ocr -n 200 --no-pager 2>/dev/null | extract_aud_from_stream - || true)"
      fi
      if [ -z "$DISCOVERED_AUDS" ]; then
        LOG_PATH="$(prompt_line "No auth_rejected entries found in journalctl; enter a log file path (or press Enter to skip)" "")" || exit 1
        if [ -n "$LOG_PATH" ]; then
          if [ -r "$LOG_PATH" ]; then
            DISCOVERED_AUDS="$(extract_aud_from_stream "$LOG_PATH" || true)"
          else
            echo "   Could not read log file: $LOG_PATH" >&2
          fi
        fi
      fi
      if [ -n "$DISCOVERED_AUDS" ]; then
        echo "   Discovered candidate OCR_ALLOWED_AUD value(s):"
        while IFS= read -r cand; do
          [ -n "$cand" ] && echo "     - $cand"
        done <<< "$DISCOVERED_AUDS"
        FIRST_AUD="$(printf '%s\n' "$DISCOVERED_AUDS" | head -n 1)"
        if [ -z "$ALLOWED_AUD" ] || [ "$ALLOWED_AUD" = "$BOOTSTRAP_ALLOWED_AUD" ]; then
          ALLOWED_AUD="$FIRST_AUD"
        fi
      else
        echo "   No auth_rejected entries found yet. You can run ./deploy/init-self-host.sh again after authorizing the add-on."
      fi
    fi

    DEFAULT_AUD="${ALLOWED_AUD:-$BOOTSTRAP_ALLOWED_AUD}"
    while :; do
      ALLOWED_AUD="$(prompt_line "OCR_ALLOWED_AUD (comma-separated for multiple)" "$DEFAULT_AUD")" || exit 1
      if validate_allowed_aud "$ALLOWED_AUD"; then
        break
      fi
      echo "   Invalid OCR_ALLOWED_AUD: '$ALLOWED_AUD'. Use letters, digits, '.', '_', '-', comma-separated for multiple." >&2
    done
  fi
  echo

  if [ "$SKIP_ADDON" = 0 ]; then
    echo "5. Apps Script add-on (clasp)"
    echo "   Find your Script ID in Apps Script: Project Settings -> IDs -> Script ID."
    echo "   Leave blank to skip writing .clasp.json and pushing the add-on."
    while :; do
      SCRIPT_ID="$(prompt_line "Apps Script ID (CLASP_SCRIPT_ID, optional)" "$SCRIPT_ID")" || exit 1
      if [ -z "$SCRIPT_ID" ] || validate_script_id "$SCRIPT_ID"; then
        break
      fi
      echo "   Invalid Script ID: '$SCRIPT_ID'. Use letters, digits, '_', or '-'." >&2
    done
    echo
  fi
else
  # Non-interactive validation
  if [ -z "$HOST" ] && [ -n "$PUBLIC_IP" ]; then
    HOST="${PUBLIC_IP//./-}.nip.io"
  fi
  if [ -n "$PUBLIC_IP" ] && ! validate_ip "$PUBLIC_IP"; then
    echo "invalid OCR_PUBLIC_IP: '$PUBLIC_IP'" >&2
    exit 2
  fi
  if ! validate_host "$HOST"; then
    echo "missing or invalid OCR_HOST: '$HOST'" >&2
    exit 2
  fi
  if [ "$SKIP_SERVER" = 0 ]; then
    if ! validate_max_pages "$MAX_PAGES"; then
      echo "invalid OCR_MAX_PAGES: '$MAX_PAGES'" >&2
      exit 2
    fi
    if ! validate_allowed_aud "$ALLOWED_AUD"; then
      echo "missing or invalid OCR_ALLOWED_AUD: '$ALLOWED_AUD'" >&2
      exit 2
    fi
  fi
  if [ "$SKIP_ADDON" = 0 ] && [ -n "$SCRIPT_ID" ] && ! validate_script_id "$SCRIPT_ID"; then
    echo "invalid CLASP_SCRIPT_ID: '$SCRIPT_ID'" >&2
    exit 2
  fi
fi

# 4. Print plan summary
echo "=== Setup Plan ==="
echo "  Public host:      $HOST (URL: https://$HOST)"
[ -n "$PUBLIC_IP" ] && echo "  Public IP:        $PUBLIC_IP"
if [ "$SKIP_SERVER" = 0 ]; then
  echo "  Server setup:     run $SETUP_SCRIPT (OCR_MAX_PAGES=$MAX_PAGES, OCR_ALLOWED_AUD=$ALLOWED_AUD)"
  if [ "$EXISTING_TOKEN_PRESENT" = 1 ] || [ "$EXISTING_ENV_UNREADABLE" = 1 ]; then
    echo "  OCR_TOKEN:        preserve existing value in $OCR_ENV_FILE"
  else
    echo "  OCR_TOKEN:        generate new token in $OCR_ENV_FILE"
  fi
else
  echo "  Server setup:     skipped (--skip-server)"
fi
DEPLOY_ENV_KEYS="OCR_HOST"
[ -n "$PUBLIC_IP" ] && DEPLOY_ENV_KEYS="$DEPLOY_ENV_KEYS, OCR_PUBLIC_IP"
[ "$SKIP_ADDON" = 0 ] && [ -n "$SCRIPT_ID" ] && DEPLOY_ENV_KEYS="$DEPLOY_ENV_KEYS, CLASP_SCRIPT_ID"
echo "  Local deploy env: write $DEPLOY_ENV_FILE ($DEPLOY_ENV_KEYS; mode 600)"
echo "  Local cache:      write $OCR_HOST_FILE"
[ -n "$PUBLIC_IP" ] && echo "                    write $OCR_IP_FILE"
if [ "$SKIP_ADDON" = 0 ] && [ -n "$SCRIPT_ID" ]; then
  echo "  Apps Script:      write $CLASP_CONFIG_FILE (scriptId: $SCRIPT_ID)"
  if [ "$HAS_CLASP" = 1 ]; then
    echo "                    run $PUSH_ADDON_SCRIPT"
  else
    echo "                    clasp not installed (will write .clasp.json and print push instructions)"
  fi
else
  echo "  Apps Script:      skipped"
fi
echo

if [ "$DRY_RUN" = 1 ]; then
  echo "Dry run complete. No files were written and no setup or push commands were executed."
  exit 0
fi

if [ "$NON_INTERACTIVE" = 0 ]; then
  if ! prompt_yes_no "Apply these settings now?" "y"; then
    echo "Setup cancelled. No files were modified."
    exit 0
  fi
  echo
fi

# 5. Write local deploy .env, legacy cache files, and .clasp.json idempotently
DEPLOY_ENV_PAIRS=(OCR_HOST "$HOST")
if [ -n "$PUBLIC_IP" ]; then
  DEPLOY_ENV_PAIRS+=(OCR_PUBLIC_IP "$PUBLIC_IP")
fi
if [ "$SKIP_ADDON" = 0 ] && [ -n "$SCRIPT_ID" ]; then
  DEPLOY_ENV_PAIRS+=(CLASP_SCRIPT_ID "$SCRIPT_ID")
fi
save_dotenv_values "$DEPLOY_ENV_FILE" "${DEPLOY_ENV_PAIRS[@]}"
echo "Wrote $DEPLOY_ENV_FILE (mode 600)"

mkdir -p "$(dirname "$OCR_HOST_FILE")"
printf '%s\n' "$HOST" > "$OCR_HOST_FILE"
echo "Wrote $OCR_HOST_FILE"

if [ -n "$PUBLIC_IP" ]; then
  mkdir -p "$(dirname "$OCR_IP_FILE")"
  printf '%s\n' "$PUBLIC_IP" > "$OCR_IP_FILE"
  echo "Wrote $OCR_IP_FILE"
fi

if [ "$SKIP_ADDON" = 0 ] && [ -n "$SCRIPT_ID" ]; then
  mkdir -p "$(dirname "$CLASP_CONFIG_FILE")"
  python3 - "$CLASP_CONFIG_FILE" "$SCRIPT_ID" <<'PY'
import json
import os
import sys

path, script_id = sys.argv[1:]
data = {}
if os.path.exists(path):
    try:
        with open(path, encoding="utf-8") as fh:
            loaded = json.load(fh)
        if isinstance(loaded, dict):
            data = loaded
    except Exception:
        data = {}

data["scriptId"] = script_id
data.setdefault("rootDir", "addon")

with open(path, "w", encoding="utf-8") as fh:
    json.dump(data, fh, indent=2)
    fh.write("\n")
PY
  echo "Wrote $CLASP_CONFIG_FILE"
fi

# 6. Run server setup (deploy/setup.sh)
if [ "$SKIP_SERVER" = 0 ]; then
  [ -f "$SETUP_SCRIPT" ] || { echo "missing setup script: $SETUP_SCRIPT" >&2; exit 2; }
  echo
  echo "=== Running server setup ==="
  SETUP_ENV=(
    "OCR_ALLOWED_AUD=$ALLOWED_AUD"
    "OCR_HOST=$HOST"
    "OCR_MAX_PAGES=$MAX_PAGES"
    "OCR_ENV_FILE=$OCR_ENV_FILE"
    "OCR_SYSTEMD_UNIT=$OCR_SYSTEMD_UNIT"
  )
  [ -n "${OCR_BIN_DEST:-}" ] && SETUP_ENV+=("OCR_BIN_DEST=$OCR_BIN_DEST")
  [ -n "${OCR_JOURNALD_CONF:-}" ] && SETUP_ENV+=("OCR_JOURNALD_CONF=$OCR_JOURNALD_CONF")
  [ -n "${SETUP_SKIP_SYSTEMD:-}" ] && SETUP_ENV+=("SETUP_SKIP_SYSTEMD=$SETUP_SKIP_SYSTEMD")
  [ -n "${SETUP_SKIP_CADDY:-}" ] && SETUP_ENV+=("SETUP_SKIP_CADDY=$SETUP_SKIP_CADDY")
  [ -n "${SETUP_SKIP_PACKAGES:-}" ] && SETUP_ENV+=("SETUP_SKIP_PACKAGES=$SETUP_SKIP_PACKAGES")
  [ -n "${SETUP_SKIP_SWAP:-}" ] && SETUP_ENV+=("SETUP_SKIP_SWAP=$SETUP_SKIP_SWAP")
  [ -n "${SETUP_SKIP_FIREWALL:-}" ] && SETUP_ENV+=("SETUP_SKIP_FIREWALL=$SETUP_SKIP_FIREWALL")
  [ -n "${SETUP_SKIP_ROOT_CHECK:-}" ] && SETUP_ENV+=("SETUP_SKIP_ROOT_CHECK=$SETUP_SKIP_ROOT_CHECK")

  if [ "$(id -u)" -eq 0 ] || [ "${SETUP_SKIP_ROOT_CHECK:-0}" = "1" ]; then
    env "${SETUP_ENV[@]}" bash "$SETUP_SCRIPT"
  else
    sudo env "${SETUP_ENV[@]}" bash "$SETUP_SCRIPT"
  fi
fi

# 7. Push Apps Script add-on (deploy/push-addon.sh)
if [ "$SKIP_ADDON" = 0 ] && [ -n "$SCRIPT_ID" ]; then
  echo
  echo "=== Pushing Apps Script add-on ==="
  if [ "$HAS_CLASP" = 1 ]; then
    PUSH_ARGS=()
    [ "$ALLOW_DIRTY" = 1 ] && PUSH_ARGS+=(--allow-dirty)
    OCR_ENV_FILE="$DEPLOY_ENV_FILE" \
    OCR_HOST="$HOST" \
    OCR_HOST_FILE="$OCR_HOST_FILE" \
    CLASP_SCRIPT_ID="$SCRIPT_ID" \
    CLASP_CONFIG_FILE="$CLASP_CONFIG_FILE" \
    CLASP_BIN="$CLASP_BIN" \
      bash "$PUSH_ADDON_SCRIPT" "${PUSH_ARGS[@]}"
  else
    echo "Skipping clasp push because '$CLASP_BIN' is not installed."
    echo "After installing and logging into clasp (npm install -g @google/clasp && clasp login), run:"
    echo "  ./deploy/push-addon.sh"
    echo "Or see docs/SETUP.md for the manual copy-paste fallback."
  fi
fi

echo
echo "=== Next Steps ==="
echo "1. Verify the server health endpoint:"
echo "     curl -fsS https://$HOST/health"
echo "2. In Apps Script, link the project to your Google Cloud project and run authorize() once."
echo "3. Deploy as a test add-on in Apps Script, open Google Drive, and test Start OCR on a scanned PDF."
if [ "$ALLOWED_AUD" = "$BOOTSTRAP_ALLOWED_AUD" ]; then
  echo "4. Bootstrap OAuth reminder: OCR_ALLOWED_AUD is set to '$BOOTSTRAP_ALLOWED_AUD'."
  echo "   After authorizing and testing the add-on, extract your real 'aud' from auth_rejected logs:"
  echo "     sudo journalctl -u ocr -n 200 --no-pager | ./deploy/init-self-host.sh --extract-aud -"
  echo "   Then re-run the wizard to save the real OCR_ALLOWED_AUD (OCR_TOKEN is preserved):"
  echo "     ./deploy/init-self-host.sh --skip-addon"
  echo "5. Full guide and troubleshooting: docs/SETUP.md"
else
  echo "4. Full guide and troubleshooting: docs/SETUP.md"
fi
