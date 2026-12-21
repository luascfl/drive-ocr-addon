#!/usr/bin/env bash
# Stages addon/Code.gs (with __OCR_URL__ replaced by https://$HOST) and addon/appsscript.json
# in a temporary directory and pushes them to Google Apps Script via clasp.
# Never modifies addon/Code.gs in the working tree and never stages test files.
#
# usage: ./deploy/push-addon.sh [--dry-run] [--allow-dirty]
#
# Overrides:
#   OCR_HOST, OCR_HOST_FILE, CLASP_SCRIPT_ID, CLASP_CONFIG_FILE, CLASP_BIN
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
VERSION_FILE="$ROOT/VERSION"
ADDON_SRC="$ROOT/addon/Code.gs"
MANIFEST_SRC="$ROOT/addon/appsscript.json"
HOST_FILE="${OCR_HOST_FILE:-$HOME/.cache/ocr_host}"
CLASP_CONFIG_FILE="${CLASP_CONFIG_FILE:-$ROOT/.clasp.json}"
CLASP_BIN="${CLASP_BIN:-clasp}"
DRY_RUN=0
ALLOW_DIRTY=0

usage() {
  cat <<'EOF'
usage: ./deploy/push-addon.sh [--dry-run] [--allow-dirty]

  --dry-run       validate release files and stage contents without calling clasp
  --allow-dirty   allow pushing from a dirty git working tree (prints a warning)
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --dry-run) DRY_RUN=1 ;;
    --allow-dirty) ALLOW_DIRTY=1 ;;
    --help|-h) usage; exit 0 ;;
    *) echo "unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
  shift
done

command -v python3 >/dev/null || { echo "missing required command: python3" >&2; exit 2; }
[ -f "$VERSION_FILE" ] || { echo "missing $VERSION_FILE" >&2; exit 2; }
[ -f "$ADDON_SRC" ] || { echo "missing $ADDON_SRC" >&2; exit 2; }
[ -f "$MANIFEST_SRC" ] || { echo "missing $MANIFEST_SRC" >&2; exit 2; }

if [ -n "${OCR_HOST:-}" ]; then
  HOST="$OCR_HOST"
elif [ -f "$HOST_FILE" ]; then
  HOST="$(tr -d '[:space:]' < "$HOST_FILE")"
else
  echo "missing OCR_HOST and cached host file: $HOST_FILE" >&2
  exit 2
fi
case "$HOST" in ''|*'/'*|*' '* ) echo "invalid host: $HOST" >&2; exit 2 ;; esac
if ! [[ "$HOST" =~ ^[A-Za-z0-9._-]+(:[0-9]+)?$ ]]; then
  echo "invalid host: $HOST" >&2
  exit 2
fi

if [ -n "${CLASP_SCRIPT_ID:-}" ]; then
  SCRIPT_ID="$CLASP_SCRIPT_ID"
elif [ -f "$CLASP_CONFIG_FILE" ]; then
  SCRIPT_ID="$(python3 -c 'import json, sys; print(str(json.load(open(sys.argv[1], encoding="utf-8")).get("scriptId", "")).strip())' "$CLASP_CONFIG_FILE")"
else
  echo "missing CLASP_SCRIPT_ID and clasp config file: $CLASP_CONFIG_FILE" >&2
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
