#!/usr/bin/env bash
set -euo pipefail

SCRIPT_PATH="${BASH_SOURCE[0]}"
if command -v readlink >/dev/null 2>&1; then
  SCRIPT_PATH="$(readlink -f "$SCRIPT_PATH")"
fi
ROOT="$(cd "$(dirname "$SCRIPT_PATH")/.." && pwd)"
# shellcheck source=../deploy/dotenv-helpers.sh
source "$ROOT/deploy/dotenv-helpers.sh"
load_dotenv "${OCR_METRICS_ENV_FILE:-$ROOT/.env}"

fail() {
  printf 'stitch OCR metrics: %s\n' "$1" >&2
  exit 2
}

SSH_KEY="${OCR_SSH_KEY:-}"
SSH_HOST="${OCR_SSH_HOST:-}"
SSH_JUMP="${OCR_SSH_JUMP:-}"
REMOTE_USER="${OCR_REMOTE_USER:-ubuntu}"
STRICT_HOST_KEY="${OCR_SSH_STRICT_HOST_KEY:-yes}"
[[ -n "$SSH_KEY" ]] || fail 'OCR_SSH_KEY is not configured in the private .env file or environment.'
[[ -n "$SSH_HOST" ]] || fail 'OCR_SSH_HOST is not configured in the private .env file or environment.'
SSH_KEY="$(expand_tilde "$SSH_KEY")"
[[ -r "$SSH_KEY" ]] || fail 'the configured SSH key is not readable.'
[[ "$SSH_HOST" =~ ^[A-Za-z0-9._-]+$ ]] || fail 'OCR_SSH_HOST contains unsupported characters.'
[[ "$REMOTE_USER" =~ ^[A-Za-z0-9._-]+$ ]] || fail 'OCR_REMOTE_USER contains unsupported characters.'
[[ "$SSH_JUMP" =~ ^$|^([A-Za-z0-9._-]+@)?[A-Za-z0-9._-]+(:[0-9]+)?$ ]] || fail 'OCR_SSH_JUMP contains unsupported characters.'
[[ "$STRICT_HOST_KEY" == yes || "$STRICT_HOST_KEY" == accept-new ]] || fail 'OCR_SSH_STRICT_HOST_KEY must be yes or accept-new.'
command -v ssh >/dev/null 2>&1 || fail 'ssh is not installed.'

SSH_OPTIONS=(-i "$SSH_KEY" -o BatchMode=yes -o ConnectTimeout=15 -o "StrictHostKeyChecking=$STRICT_HOST_KEY")
[[ -z "$SSH_JUMP" ]] || SSH_OPTIONS+=(-J "$SSH_JUMP")
REMOTE="$REMOTE_USER@$SSH_HOST"

if [[ "${1:-}" == --check-access ]]; then
  if ssh "${SSH_OPTIONS[@]}" "$REMOTE" 'sudo -n journalctl -u ocr -n 0 --no-pager >/dev/null'; then
    printf 'Read-only OCR journal access verified.\n'
  else
    fail 'read-only access to the OCR journal failed; no records were collected.'
  fi
  exit 0
fi

exec ssh "${SSH_OPTIONS[@]}" "$REMOTE" \
  'sudo -n journalctl -u ocr --since "14 days ago" --output=json --no-pager' \
  | python3 "$ROOT/scripts/stitch_ocr_metrics.py" "$@"
