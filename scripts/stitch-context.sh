#!/usr/bin/env bash
set -euo pipefail

usage() {
  cat >&2 <<'EOF'
Usage:
  scripts/stitch-context.sh create [--send] < payload.json
  scripts/stitch-context.sh edit <context-id> [--send] < payload.json

The payload is validated with Stitch CLI --dry-run first. Without --send,
no request is sent to Stitch Loop.
EOF
  exit 2
}

[[ $# -ge 1 ]] || usage
operation="$1"
shift
context_id=""
if [[ "$operation" == "edit" ]]; then
  [[ $# -ge 1 ]] || usage
  context_id="$1"
  shift
elif [[ "$operation" != "create" ]]; then
  usage
fi

send=0
if [[ "${1:-}" == "--send" ]]; then
  send=1
  shift
fi
[[ $# -eq 0 ]] || usage

command -v stitch >/dev/null 2>&1 || { echo "Error: install @google/stitch first." >&2; exit 1; }
payload="$(cat)"
[[ -n "$payload" ]] || { echo "Error: provide a JSON payload on stdin." >&2; exit 2; }

if [[ "$operation" == "create" ]]; then
  stitch create context --json "$payload" --dry-run
  if [[ "$send" -eq 1 ]]; then
    stitch create context --json "$payload"
  else
    echo "Preview only. Re-run with --send to create this Stitch context."
  fi
else
  stitch edit context "$context_id" --json "$payload" --dry-run
  if [[ "$send" -eq 1 ]]; then
    stitch edit context "$context_id" --json "$payload"
  else
    echo "Preview only. Re-run with --send to update this Stitch context."
  fi
fi
