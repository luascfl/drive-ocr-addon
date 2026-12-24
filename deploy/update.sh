#!/usr/bin/env bash
# Deploys the checked-out OCR server to the remote OCR host without interrupting an OCR job.
# It does not push Apps Script: use ./deploy/push-addon.sh for that separate step.
#
# usage: ./deploy/update.sh [--check] [--dry-run] [--wait SECONDS] [--allow-dirty]
#
# Configuration resolution order:
#   1. Environment variables (OCR_PUBLIC_IP, OCR_HOST, OCR_SSH_KEY, OCR_REMOTE_USER,
#      OCR_SSH_HOST, OCR_SSH_JUMP, OCR_SSH_STRICT_HOST_KEY)
#   2. Local .env file (or OCR_ENV_FILE; see .env.example)
#   3. Explicit legacy file overrides (OCR_IP_FILE, OCR_HOST_FILE, OCR_SSH_HOST_FILE, OCR_SSH_JUMP_FILE)
#   4. Interactive prompt when running in a terminal (with optional idempotent save to .env, mode 600)
#
# The HTTPS health check is pinned to the server IP with curl --resolve so a stale DNS answer
# cannot make the script inspect or deploy to another server.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# shellcheck source=deploy/i18n.sh
. "$ROOT/deploy/i18n.sh"
i18n_init ""

SERVER_SRC="$ROOT/server/ocr_server.py"
VERSION_FILE="$ROOT/VERSION"
ADDON_SRC="$ROOT/addon/Code.gs"
ENV_FILE="${OCR_ENV_FILE:-$ROOT/.env}"
CHECK_ONLY=0
DRY_RUN=0
WAIT_SECONDS=0
ALLOW_DIRTY=0
SHOW_HELP=0
CLI_LANG=""

usage() {
  printf '%s\n' "$(i18n_msg update_usage)"
}

expand_tilde() {
  case "$1" in
    '~') printf '%s\n' "$HOME" ;;
    '~/'*) printf '%s\n' "$HOME/${1#~/}" ;;
    *) printf '%s\n' "$1" ;;
  esac
}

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

while [ "$#" -gt 0 ]; do
  case "$1" in
    --check) CHECK_ONLY=1 ;;
    --dry-run) DRY_RUN=1 ;;
    --allow-dirty) ALLOW_DIRTY=1 ;;
    --wait)
      [ "$#" -ge 2 ] || { echo "--wait needs a number of seconds" >&2; exit 2; }
      WAIT_SECONDS="$2"; shift ;;
    --lang)
      [ "$#" -ge 2 ] && [ -n "$2" ] || { printf '%s\n' "$(i18n_msg err_lang_missing)" >&2; exit 2; }
      CLI_LANG="$2"
      shift
      ;;
    --lang=*)
      CLI_LANG="${1#--lang=}"
      [ -n "$CLI_LANG" ] || { printf '%s\n' "$(i18n_msg err_lang_missing)" >&2; exit 2; }
      ;;
    --help|-h) SHOW_HELP=1 ;;
    *) printf '%s\n' "$(i18n_msg err_unknown_option "$1")" >&2; usage >&2; exit 2 ;;
  esac
  shift
done

i18n_init "$CLI_LANG" || exit $?
if [ "$SHOW_HELP" = 1 ]; then
  usage
  exit 0
fi

case "$WAIT_SECONDS" in ''|*[!0-9]*) echo "--wait must be a non-negative integer" >&2; exit 2 ;; esac

need() { command -v "$1" >/dev/null || { echo "missing required command: $1" >&2; exit 2; }; }
for command in curl python3 scp ssh; do need "$command"; done
[ -f "$SERVER_SRC" ] || { echo "missing $SERVER_SRC" >&2; exit 2; }
[ -f "$VERSION_FILE" ] || { echo "missing $VERSION_FILE" >&2; exit 2; }
[ -f "$ADDON_SRC" ] || { echo "missing $ADDON_SRC" >&2; exit 2; }

load_dotenv "$ENV_FILE"
i18n_init "$CLI_LANG" || exit $?

IP=""
IP_FILE=""
if [ -n "${OCR_PUBLIC_IP:-}" ]; then
  IP="$OCR_PUBLIC_IP"
elif [ -n "${OCR_IP_FILE:-}" ]; then
  IP_FILE="$(expand_tilde "$OCR_IP_FILE")"
  [ -f "$IP_FILE" ] || { echo "missing IP file: $IP_FILE" >&2; exit 2; }
  IP="$(tr -d '[:space:]' < "$IP_FILE")"
fi

HOST=""
HOST_FILE=""
if [ -n "${OCR_HOST:-}" ]; then
  HOST="$OCR_HOST"
elif [ -n "${OCR_HOST_FILE:-}" ]; then
  HOST_FILE="$(expand_tilde "$OCR_HOST_FILE")"
  [ -f "$HOST_FILE" ] || { echo "missing host file: $HOST_FILE" >&2; exit 2; }
  HOST="$(tr -d '[:space:]' < "$HOST_FILE")"
fi

SSH_KEY=""
if [ -n "${OCR_SSH_KEY:-}" ]; then
  SSH_KEY="$(expand_tilde "$OCR_SSH_KEY")"
fi

REMOTE_USER="${OCR_REMOTE_USER:-ubuntu}"

PROMPTED_PAIRS=()
if [ -z "$IP" ] || [ -z "$HOST" ] || [ -z "$SSH_KEY" ]; then
  if [ -t 0 ] && [ -t 1 ]; then
    if [ -z "$IP" ]; then
      read -r -p "$(i18n_msg update_prompt_ip)" IP
      IP="${IP#"${IP%%[![:space:]]*}"}"
      IP="${IP%"${IP##*[![:space:]]}"}"
      [ -n "$IP" ] && PROMPTED_PAIRS+=(OCR_PUBLIC_IP "$IP")
    fi
    if [ -z "$HOST" ]; then
      DEFAULT_HOST=""
      if [ -n "$IP" ]; then
        DEFAULT_HOST="${IP//./-}.nip.io"
        read -r -p "$(i18n_msg update_prompt_host_default "$DEFAULT_HOST")" HOST
        HOST="${HOST:-$DEFAULT_HOST}"
      else
        read -r -p "$(i18n_msg update_prompt_host)" HOST
      fi
      HOST="${HOST#"${HOST%%[![:space:]]*}"}"
      HOST="${HOST%"${HOST##*[![:space:]]}"}"
      [ -n "$HOST" ] && PROMPTED_PAIRS+=(OCR_HOST "$HOST")
    fi
    if [ -z "$SSH_KEY" ]; then
      DEFAULT_KEY="$HOME/.ssh/id_ed25519"
      if [ ! -r "$DEFAULT_KEY" ] && [ -r "$HOME/.ssh/id_rsa" ]; then
        DEFAULT_KEY="$HOME/.ssh/id_rsa"
      fi
      read -r -p "$(i18n_msg update_prompt_ssh_key "$DEFAULT_KEY")" RAW_SSH_KEY
      RAW_SSH_KEY="${RAW_SSH_KEY:-$DEFAULT_KEY}"
      RAW_SSH_KEY="${RAW_SSH_KEY#"${RAW_SSH_KEY%%[![:space:]]*}"}"
      RAW_SSH_KEY="${RAW_SSH_KEY%"${RAW_SSH_KEY##*[![:space:]]}"}"
      SSH_KEY="$(expand_tilde "$RAW_SSH_KEY")"
      [ -n "$SSH_KEY" ] && PROMPTED_PAIRS+=(OCR_SSH_KEY "$SSH_KEY")
    fi
    if [ "${#PROMPTED_PAIRS[@]}" -gt 0 ]; then
      if prompt_yes_no "$(i18n_msg save_env_prompt "$ENV_FILE")" "y"; then
        save_dotenv_values "$ENV_FILE" "${PROMPTED_PAIRS[@]}"
        printf '%s\n' "$(i18n_msg update_saved_env "$ENV_FILE")"
      fi
    fi
  else
    MISSING_VARS=()
    [ -n "$IP" ] || MISSING_VARS+=("OCR_PUBLIC_IP (or OCR_IP_FILE)")
    [ -n "$HOST" ] || MISSING_VARS+=("OCR_HOST (or OCR_HOST_FILE)")
    [ -n "$SSH_KEY" ] || MISSING_VARS+=("OCR_SSH_KEY")
    echo "missing required deploy configuration in non-interactive shell: ${MISSING_VARS[*]}. Set them in the environment or $ENV_FILE (see .env.example)." >&2
    exit 2
  fi
fi

[ -n "$IP" ] || { echo "missing OCR_PUBLIC_IP (set OCR_PUBLIC_IP in environment or $ENV_FILE, or set OCR_IP_FILE)" >&2; exit 2; }
[ -n "$HOST" ] || { echo "missing OCR_HOST (set OCR_HOST in environment or $ENV_FILE, or set OCR_HOST_FILE)" >&2; exit 2; }
[ -r "$SSH_KEY" ] || { echo "missing SSH key: $SSH_KEY" >&2; exit 2; }

VERSION="$(tr -d '\r\n' < "$VERSION_FILE")"
case "$VERSION" in *[!0-9.]*|'') echo "VERSION must contain only digits and dots, got: $VERSION" >&2; exit 2 ;; esac
python3 - "$VERSION" "$SERVER_SRC" "$ADDON_SRC" <<'PY'
import re
import sys
version, server_path, addon_path = sys.argv[1:]
if not re.fullmatch(r"\d+\.\d+\.\d+", version):
    raise SystemExit(f"VERSION must be a semantic version, got: {version}")
server = open(server_path, encoding="utf-8").read()
addon = open(addon_path, encoding="utf-8").read()
checks = [
    (r'^VERSION = "' + re.escape(version) + r'"(?:\s|#)', server, "server VERSION"),
    (r"^var OCR_VERSION = '" + re.escape(version) + r"';\s*$", addon, "add-on OCR_VERSION"),
]
for pattern, contents, label in checks:
    if not re.search(pattern, contents, re.M):
        raise SystemExit(f"{label} does not equal VERSION ({version})")
PY

if command -v git >/dev/null 2>&1 && git -C "$ROOT" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  DIRTY_STATUS="$(git -C "$ROOT" status --porcelain)"
  if [ -n "$DIRTY_STATUS" ]; then
    if [ "$ALLOW_DIRTY" = 1 ]; then
      echo "Warning: deploying from a dirty git working tree (--allow-dirty)." >&2
    else
      echo "git working tree is dirty; commit or stash changes before deploying, or pass --allow-dirty." >&2
      exit 1
    fi
  fi
fi

LOCAL_SHA256="$(python3 -c 'import hashlib, pathlib, sys; print(hashlib.sha256(pathlib.Path(sys.argv[1]).read_bytes()).hexdigest())' "$SERVER_SRC")"

case "$IP" in *[!0-9.]*|*.*.*.*.*|.*|*.) echo "invalid server IP: $IP" >&2; exit 2 ;; esac
case "$HOST" in ''|*'/'*|*' '* ) echo "invalid server host: $HOST" >&2; exit 2 ;; esac

SSH_HOST_FILE=""
if [ -n "${OCR_SSH_HOST_FILE:-}" ]; then
  SSH_HOST_FILE="$(expand_tilde "$OCR_SSH_HOST_FILE")"
elif [ -n "$IP_FILE" ]; then
  SSH_HOST_FILE="$(dirname "$IP_FILE")/ocr_ssh_host"
fi

if [ -n "${OCR_SSH_HOST:-}" ]; then
  SSH_HOST="$OCR_SSH_HOST"
elif [ -n "$SSH_HOST_FILE" ] && [ -f "$SSH_HOST_FILE" ]; then
  SSH_HOST="$(tr -d '[:space:]' < "$SSH_HOST_FILE")"
else
  SSH_HOST="$IP"
fi
if ! [[ "$SSH_HOST" =~ ^[A-Za-z0-9._-]+$ ]]; then
  echo "invalid SSH target host: $SSH_HOST" >&2
  exit 2
fi

SSH_JUMP_FILE=""
if [ -n "${OCR_SSH_JUMP_FILE:-}" ]; then
  SSH_JUMP_FILE="$(expand_tilde "$OCR_SSH_JUMP_FILE")"
elif [ -n "$IP_FILE" ]; then
  SSH_JUMP_FILE="$(dirname "$IP_FILE")/ocr_ssh_jump"
fi

if [ -n "${OCR_SSH_JUMP:-}" ]; then
  SSH_JUMP="$OCR_SSH_JUMP"
elif [ -n "$SSH_JUMP_FILE" ] && [ -f "$SSH_JUMP_FILE" ]; then
  SSH_JUMP="$(tr -d '[:space:]' < "$SSH_JUMP_FILE")"
else
  SSH_JUMP=""
fi
if [ -n "$SSH_JUMP" ] && ! [[ "$SSH_JUMP" =~ ^([A-Za-z0-9._-]+@)?[A-Za-z0-9._-]+(:[0-9]+)?$ ]]; then
  echo "invalid SSH jump host: $SSH_JUMP" >&2
  exit 2
fi

print_addon_step() {
  cat <<EOF
Add-on update step (separate from server deploy):
  Run ./deploy/push-addon.sh (via clasp) to push addon/Code.gs with https://$HOST.
  Or manually replace Code.gs in Apps Script with __OCR_URL__ set to https://$HOST and check Version $VERSION.
EOF
}

if [ "$DRY_RUN" = 1 ]; then
  echo "Dry run: local release $VERSION is consistent."
  if [ -n "$SSH_JUMP" ]; then
    echo "Would check https://$HOST/health pinned to $IP, upload $SERVER_SRC to $REMOTE_USER@$SSH_HOST via jump $SSH_JUMP, restart ocr, and require health version $VERSION."
  else
    echo "Would check https://$HOST/health pinned to $IP, upload $SERVER_SRC to $REMOTE_USER@$SSH_HOST, restart ocr, and require health version $VERSION."
  fi
  print_addon_step
  exit 0
fi

health() {
  curl --fail --silent --show-error --max-time 15 --resolve "$HOST:443:$IP" "https://$HOST/health"
}
health_state() {
  python3 -c 'import json,sys; d=json.load(sys.stdin); print(str(bool(d.get("busy"))).lower(), d.get("queued"), d.get("version", ""))'
}

deadline=$(( $(date +%s) + WAIT_SECONDS ))
while :; do
  STATUS="$(health)" || { echo "health check failed for https://$HOST (pinned to $IP); nothing deployed" >&2; exit 1; }
  read -r BUSY QUEUED REMOTE_VERSION <<< "$(printf '%s' "$STATUS" | health_state)"
  case "$QUEUED" in ''|*[!0-9]*) echo "invalid health response: $STATUS" >&2; exit 1 ;; esac
  if [ "$BUSY" = false ] && [ "$QUEUED" = 0 ]; then break; fi
  if [ "$WAIT_SECONDS" = 0 ] || [ "$(date +%s)" -ge "$deadline" ]; then
    echo "OCR service is busy=$BUSY queued=$QUEUED; nothing deployed. Retry later or use --wait SECONDS." >&2
    exit 1
  fi
  echo "OCR service is busy=$BUSY queued=$QUEUED; waiting 10 s..."
  sleep 10
done

if [ "$CHECK_ONLY" = 1 ]; then
  echo "Server is idle (currently $REMOTE_VERSION); no changes (--check)."
  print_addon_step
  exit 0
fi
echo "Server is idle (currently $REMOTE_VERSION); deploying $VERSION."

REMOTE="$REMOTE_USER@$SSH_HOST"
CONNECT_TIMEOUT=15
if [ -n "$SSH_JUMP" ]; then
  CONNECT_TIMEOUT=45
fi
SSH_OPTS=(-i "$SSH_KEY" -o BatchMode=yes -o "ConnectTimeout=$CONNECT_TIMEOUT")
STRICT_HOST_KEY="${OCR_SSH_STRICT_HOST_KEY:-}"
if [ -n "$STRICT_HOST_KEY" ] || [ -n "$SSH_JUMP" ]; then
  EFFECTIVE_STRICT="${STRICT_HOST_KEY:-accept-new}"
  SSH_OPTS+=(-o "StrictHostKeyChecking=$EFFECTIVE_STRICT")
fi
if [ -n "$SSH_JUMP" ]; then
  PROXY_STRICT="${STRICT_HOST_KEY:-accept-new}"
  SSH_OPTS+=(-o "ProxyCommand=ssh -i $SSH_KEY -o BatchMode=yes -o ConnectTimeout=$CONNECT_TIMEOUT -o StrictHostKeyChecking=$PROXY_STRICT -W %h:%p $SSH_JUMP")
fi
SSH=(ssh "${SSH_OPTS[@]}" "$REMOTE")
SCP=(scp "${SSH_OPTS[@]}")

REMOTE_DIR=""
cleanup_remote_dir() {
  if [ -n "$REMOTE_DIR" ]; then
    "${SSH[@]}" "sudo rm -rf -- '$REMOTE_DIR'" >/dev/null 2>&1 || true
  fi
}
trap cleanup_remote_dir EXIT

RAW_REMOTE_DIR="$("${SSH[@]}" 'mktemp -d /tmp/ocr-deploy.XXXXXX')"
if [[ ! "$RAW_REMOTE_DIR" =~ ^/tmp/ocr-deploy\.[A-Za-z0-9]+$ ]]; then
  echo "unexpected remote staging directory from mktemp: $RAW_REMOTE_DIR" >&2
  exit 1
fi
REMOTE_DIR="$RAW_REMOTE_DIR"
REMOTE_TMP="$REMOTE_DIR/ocr_server.py"
REMOTE_BACKUP="$REMOTE_DIR/ocr_server.py.previous"

"${SCP[@]}" "$SERVER_SRC" "$REMOTE:$REMOTE_TMP"
# Verify SHA-256 and compile before install. Keep a backup inside the mktemp staging dir until systemd reports active;
# on a failed restart restore it, and always remove the staging dir on exit.
REMOTE_RC=0
"${SSH[@]}" "set -eu
  EXPECTED_SHA256='$LOCAL_SHA256'
  trap \"sudo rm -rf -- '$REMOTE_DIR'\" EXIT
  ACTUAL_SHA256=\"\$(sha256sum '$REMOTE_TMP' | awk '{print \$1}')\"
  if [ \"\$ACTUAL_SHA256\" != \"\$EXPECTED_SHA256\" ]; then
    echo \"SHA-256 mismatch for uploaded ocr_server.py: got \$ACTUAL_SHA256, expected \$EXPECTED_SHA256\" >&2
    exit 1
  fi
  python3 -m py_compile '$REMOTE_TMP'
  sudo cp /usr/local/bin/ocr_server.py '$REMOTE_BACKUP'
  sudo install -m 755 '$REMOTE_TMP' /usr/local/bin/ocr_server.py
  rm -f '$REMOTE_TMP'
  if ! sudo systemctl restart ocr || ! systemctl is-active --quiet ocr; then
    echo 'new server did not become active; restoring previous server' >&2
    sudo install -m 755 '$REMOTE_BACKUP' /usr/local/bin/ocr_server.py
    sudo systemctl restart ocr || true
    exit 1
  fi
" || REMOTE_RC=$?
REMOTE_DIR=""
if [ "$REMOTE_RC" -ne 0 ]; then
  exit "$REMOTE_RC"
fi

HEALTH_RETRY_ATTEMPTS="${OCR_HEALTH_RETRY_ATTEMPTS:-10}"
HEALTH_RETRY_SLEEP="${OCR_HEALTH_RETRY_SLEEP:-1}"
STATUS=""
for attempt in $(seq 1 "$HEALTH_RETRY_ATTEMPTS"); do
  if STATUS="$(health)"; then
    break
  fi
  STATUS=""
  if [ "$attempt" -lt "$HEALTH_RETRY_ATTEMPTS" ]; then
    sleep "$HEALTH_RETRY_SLEEP"
  fi
done
[ -n "$STATUS" ] || { echo "service restarted but public health check failed; inspect systemctl status ocr" >&2; exit 1; }
read -r BUSY QUEUED REMOTE_VERSION <<< "$(printf '%s' "$STATUS" | health_state)"
[ "$REMOTE_VERSION" = "$VERSION" ] || { echo "deployed server reports version '$REMOTE_VERSION', expected '$VERSION'" >&2; exit 1; }
[ "$BUSY" = false ] && [ "$QUEUED" = 0 ] || { echo "unexpected post-deploy health: $STATUS" >&2; exit 1; }
echo "Server update complete: $REMOTE_VERSION, idle."
print_addon_step
