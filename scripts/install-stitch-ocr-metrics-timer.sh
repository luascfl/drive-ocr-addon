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

MODE=dry-run
case "${1:-}" in
  '') ;;
  --dry-run) MODE=dry-run ;;
  --install) MODE=install ;;
  *) printf 'Usage: %s [--dry-run|--install]\n' "$0" >&2; exit 2 ;;
esac

USER_CONFIG="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
USER_BIN="$HOME/.local/bin"
STATE_FILE="${XDG_STATE_HOME:-$HOME/.local/state}/drive-ocr-stitch-metrics/state.json"
SERVICE_NAME=drive-ocr-stitch-metrics
SERVICE_FILE="$USER_CONFIG/$SERVICE_NAME.service"
TIMER_FILE="$USER_CONFIG/$SERVICE_NAME.timer"
LINK="$USER_BIN/drive-ocr-stitch-metrics"
WRAPPER="$ROOT/scripts/stitch-ocr-metrics.sh"
STITCH_BIN="$(command -v stitch || true)"
NODE_BIN="$(command -v node || true)"

printf 'Daily schedule: 03:30 local time, persistent after missed starts.\n'
printf 'Source: OCR service journal over read-only SSH.\n'
printf 'State: %s (daily aggregates and Stitch context ID only).\n' "$STATE_FILE"

if [[ "$MODE" == dry-run ]]; then
  printf 'Preview only. No unit, timer, connection, or context will be changed.\n'
  printf 'After SSH credentials and one approved context exist, run: %s --install\n' "$0"
  exit 0
fi

[[ -n "$STITCH_BIN" && -n "$NODE_BIN" ]] || { echo 'stitch and node must be available in PATH.' >&2; exit 2; }
[[ -r "$ROOT/.env" || -n "${OCR_SSH_KEY:-}" ]] || { echo 'Configure OCR_SSH_KEY and OCR_SSH_HOST in the private .env file first.' >&2; exit 2; }
[[ -n "${OCR_SSH_KEY:-}" && -n "${OCR_SSH_HOST:-}" ]] || { echo 'Configure OCR_SSH_KEY and OCR_SSH_HOST in the private .env file first.' >&2; exit 2; }
"$WRAPPER" --check-access >/dev/null

python3 - "$STATE_FILE" <<'PY'
import json
import pathlib
import sys

path = pathlib.Path(sys.argv[1])
try:
    state = json.loads(path.read_text(encoding="utf-8"))
except (OSError, ValueError) as exc:
    raise SystemExit(f"Create and preview the first Stitch context before enabling the timer: {exc}")
if not isinstance(state, dict) or not isinstance(state.get("context_id"), str) or not state["context_id"]:
    raise SystemExit("Create and preview the first Stitch context before enabling the timer.")
PY

STATUS="$("$STITCH_BIN" status --json)"
printf '%s' "$STATUS" | python3 -c 'import json,sys; d=json.load(sys.stdin); d=d.get("data",d); sys.exit(0 if d.get("authenticated") is True else 1)' || {
  echo 'Stitch CLI is not authenticated for this user.' >&2
  exit 2
}

if [[ -e "$LINK" && ! -L "$LINK" ]]; then
  echo "Refusing to replace existing non-symlink launcher: $LINK" >&2
  exit 2
fi
if [[ -L "$LINK" && "$(readlink -f "$LINK")" != "$WRAPPER" ]]; then
  echo "Refusing to replace launcher symlink pointing elsewhere: $LINK" >&2
  exit 2
fi
for unit in "$SERVICE_FILE" "$TIMER_FILE"; do
  if [[ -e "$unit" ]] && ! grep -Fq '# Managed by drive-ocr-addon Stitch metrics installer' "$unit"; then
    echo "Refusing to replace an unmanaged unit: $unit" >&2
    exit 2
  fi
done

NODE_BIN_DIR="$(dirname "$NODE_BIN")"
[[ "$NODE_BIN_DIR" != *[$'\n\r']* ]] || { echo 'Node.js bin directory contains a line break.' >&2; exit 2; }
mkdir -p "$USER_CONFIG" "$USER_BIN"
ln -sfn "$WRAPPER" "$LINK"

cat > "$SERVICE_FILE" <<EOF
# Managed by drive-ocr-addon Stitch metrics installer
[Unit]
Description=Refresh aggregated Drive OCR metrics in Stitch Loop

[Service]
Type=oneshot
WorkingDirectory=$ROOT
Environment=PATH=$NODE_BIN_DIR:/usr/local/bin:/usr/bin:/bin
Environment=STITCH_BIN=$STITCH_BIN
ExecStart=%h/.local/bin/drive-ocr-stitch-metrics --send
EOF

cat > "$TIMER_FILE" <<EOF
# Managed by drive-ocr-addon Stitch metrics installer
[Unit]
Description=Daily refresh of aggregated Drive OCR metrics in Stitch Loop

[Timer]
OnCalendar=*-*-* 03:30:00
Persistent=true
Unit=$SERVICE_NAME.service

[Install]
WantedBy=timers.target
EOF

systemctl --user daemon-reload
systemctl --user enable --now "$SERVICE_NAME.timer"
printf 'Enabled %s.timer. Next trigger: ' "$SERVICE_NAME"
systemctl --user list-timers --no-legend "$SERVICE_NAME.timer"
