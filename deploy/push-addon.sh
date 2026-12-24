#!/usr/bin/env bash
# Stages addon/Code.gs (with __OCR_URL__ replaced by https://$HOST) and addon/appsscript.json
# in a temporary directory and pushes them to Google Apps Script via clasp.
# Never modifies addon/Code.gs in the working tree and never stages test files.
#
# usage: ./deploy/push-addon.sh [--dry-run] [--allow-dirty]
#
# Configuration resolution order:
#   1. Environment variables (OCR_HOST, CLASP_SCRIPT_ID, CLASP_BIN)
#   2. Local .env file (or OCR_ENV_FILE; see .env.example)
#   3. Explicit file overrides (OCR_HOST_FILE, CLASP_CONFIG_FILE) or repo-root .clasp.json
#   4. Interactive prompt when running in a terminal (with optional idempotent save to .env, mode 600)
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# shellcheck source=deploy/i18n.sh
. "$ROOT/deploy/i18n.sh"
i18n_init ""

VERSION_FILE="$ROOT/VERSION"
ADDON_SRC="$ROOT/addon/Code.gs"
MANIFEST_SRC="$ROOT/addon/appsscript.json"
ENV_FILE="${OCR_ENV_FILE:-$ROOT/.env}"
DRY_RUN=0
ALLOW_DIRTY=0
SHOW_HELP=0
CLI_LANG=""

usage() {
  printf '%s\n' "$(i18n_msg push_usage)"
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
    --dry-run) DRY_RUN=1 ;;
    --allow-dirty) ALLOW_DIRTY=1 ;;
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

command -v python3 >/dev/null || { echo "missing required command: python3" >&2; exit 2; }
[ -f "$VERSION_FILE" ] || { echo "missing $VERSION_FILE" >&2; exit 2; }
[ -f "$ADDON_SRC" ] || { echo "missing $ADDON_SRC" >&2; exit 2; }
[ -f "$MANIFEST_SRC" ] || { echo "missing $MANIFEST_SRC" >&2; exit 2; }

load_dotenv "$ENV_FILE"
i18n_init "$CLI_LANG" || exit $?
CLASP_BIN="${CLASP_BIN:-clasp}"

HOST=""
if [ -n "${OCR_HOST:-}" ]; then
  HOST="$OCR_HOST"
elif [ -n "${OCR_HOST_FILE:-}" ]; then
  HOST_FILE="$(expand_tilde "$OCR_HOST_FILE")"
  [ -f "$HOST_FILE" ] || { echo "missing host file: $HOST_FILE" >&2; exit 2; }
  HOST="$(tr -d '[:space:]' < "$HOST_FILE")"
fi

SCRIPT_ID=""
if [ -n "${CLASP_SCRIPT_ID:-}" ]; then
  SCRIPT_ID="$CLASP_SCRIPT_ID"
elif [ -n "${CLASP_CONFIG_FILE:-}" ]; then
  RESOLVED_CLASP_FILE="$(expand_tilde "$CLASP_CONFIG_FILE")"
  [ -f "$RESOLVED_CLASP_FILE" ] || { echo "missing clasp config file: $RESOLVED_CLASP_FILE" >&2; exit 2; }
  SCRIPT_ID="$(python3 -c 'import json, sys; print(str(json.load(open(sys.argv[1], encoding="utf-8")).get("scriptId", "")).strip())' "$RESOLVED_CLASP_FILE")"
elif [ -f "$ROOT/.clasp.json" ]; then
  SCRIPT_ID="$(python3 -c 'import json, sys; print(str(json.load(open(sys.argv[1], encoding="utf-8")).get("scriptId", "")).strip())' "$ROOT/.clasp.json")"
fi

PROMPTED_PAIRS=()
if [ -z "$HOST" ] || [ -z "$SCRIPT_ID" ]; then
  if [ -t 0 ] && [ -t 1 ]; then
    if [ -z "$HOST" ]; then
      read -r -p "$(i18n_msg push_prompt_host)" HOST
      HOST="${HOST#"${HOST%%[![:space:]]*}"}"
      HOST="${HOST%"${HOST##*[![:space:]]}"}"
      [ -n "$HOST" ] && PROMPTED_PAIRS+=(OCR_HOST "$HOST")
    fi
    if [ -z "$SCRIPT_ID" ]; then
      read -r -p "$(i18n_msg push_prompt_script_id)" SCRIPT_ID
      SCRIPT_ID="${SCRIPT_ID#"${SCRIPT_ID%%[![:space:]]*}"}"
      SCRIPT_ID="${SCRIPT_ID%"${SCRIPT_ID##*[![:space:]]}"}"
      [ -n "$SCRIPT_ID" ] && PROMPTED_PAIRS+=(CLASP_SCRIPT_ID "$SCRIPT_ID")
    fi
    if [ "${#PROMPTED_PAIRS[@]}" -gt 0 ]; then
      if prompt_yes_no "$(i18n_msg save_env_prompt "$ENV_FILE")" "y"; then
        save_dotenv_values "$ENV_FILE" "${PROMPTED_PAIRS[@]}"
        printf '%s\n' "$(i18n_msg push_saved_env "$ENV_FILE")"
      fi
    fi
  else
    MISSING_VARS=()
    [ -n "$HOST" ] || MISSING_VARS+=("OCR_HOST (or OCR_HOST_FILE)")
    [ -n "$SCRIPT_ID" ] || MISSING_VARS+=("CLASP_SCRIPT_ID (or CLASP_CONFIG_FILE / .clasp.json)")
    echo "missing required add-on configuration in non-interactive shell: ${MISSING_VARS[*]}. Set them in the environment or $ENV_FILE (see .env.example and .clasp.json.example)." >&2
    exit 2
  fi
fi

case "$HOST" in ''|*'/'*|*' '* ) echo "invalid host: $HOST" >&2; exit 2 ;; esac
if ! [[ "$HOST" =~ ^[A-Za-z0-9._-]+(:[0-9]+)?$ ]]; then
  echo "invalid host: $HOST" >&2
  exit 2
fi

if [ -z "$SCRIPT_ID" ] || ! [[ "$SCRIPT_ID" =~ ^[A-Za-z0-9_-]+$ ]]; then
  echo "invalid clasp scriptId" >&2
  exit 2
fi

VERSION="$(tr -d '\r\n' < "$VERSION_FILE")"
python3 - "$VERSION" "$ADDON_SRC" "$MANIFEST_SRC" <<'PY'
import json
import re
import sys

version, addon_path, manifest_path = sys.argv[1:]
if not re.fullmatch(r"\d+\.\d+\.\d+", version):
    raise SystemExit(f"VERSION must be a semantic version, got: {version}")
addon = open(addon_path, encoding="utf-8").read()
if not re.search(rf"^var OCR_VERSION = '{re.escape(version)}';[ \t]*$", addon, re.M):
    raise SystemExit(f"add-on OCR_VERSION does not equal VERSION ({version})")
if "__OCR_URL__" not in addon:
    raise SystemExit("addon/Code.gs does not contain __OCR_URL__ placeholder")
json.load(open(manifest_path, encoding="utf-8"))
PY

if command -v git >/dev/null 2>&1 && git -C "$ROOT" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  DIRTY_STATUS="$(git -C "$ROOT" status --porcelain)"
  if [ -n "$DIRTY_STATUS" ]; then
    if [ "$ALLOW_DIRTY" = 1 ]; then
      echo "Warning: pushing add-on from a dirty git working tree (--allow-dirty)." >&2
    else
      echo "git working tree is dirty; commit or stash changes before pushing, or pass --allow-dirty." >&2
      exit 1
    fi
  fi
fi

STAGE_DIR="$(mktemp -d)"
cleanup() {
  rm -rf "$STAGE_DIR"
}
trap cleanup EXIT

python3 - "$ADDON_SRC" "$STAGE_DIR/Code.gs" "https://$HOST" "$SCRIPT_ID" "$STAGE_DIR/.clasp.json" <<'PY'
import json
import sys

src_path, dst_path, ocr_url, script_id, clasp_path = sys.argv[1:]
contents = open(src_path, encoding="utf-8").read()
replaced = contents.replace("__OCR_URL__", ocr_url)
if "__OCR_URL__" in replaced:
    raise SystemExit("failed to replace all __OCR_URL__ placeholders")
with open(dst_path, "w", encoding="utf-8") as fh:
    fh.write(replaced)
with open(clasp_path, "w", encoding="utf-8") as fh:
    json.dump({"scriptId": script_id, "rootDir": "."}, fh, indent=2)
    fh.write("\n")
PY
cp "$MANIFEST_SRC" "$STAGE_DIR/appsscript.json"

if [ "$DRY_RUN" = 1 ]; then
  echo "Dry run: add-on release $VERSION staged for https://$HOST (scriptId: $SCRIPT_ID)."
  echo "Staged files: .clasp.json, Code.gs, appsscript.json"
  exit 0
fi

command -v "$CLASP_BIN" >/dev/null || { echo "missing required command: $CLASP_BIN" >&2; exit 2; }
(cd "$STAGE_DIR" && "$CLASP_BIN" push --force)
echo "Apps Script push complete: version $VERSION, URL https://$HOST."
