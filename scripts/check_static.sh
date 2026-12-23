#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

for cmd in python3 bash shellcheck node; do
  if ! command -v "$cmd" >/dev/null 2>&1; then
    echo "check_static: required command '$cmd' not found in PATH" >&2
    exit 1
  fi
done

shopt -s nullglob

py_files=(server/*.py scripts/*.py)
sh_files=(deploy/*.sh scripts/*.sh .githooks/pre-commit)
js_files=(web/*.mjs addon/test_addon.js)

if ((${#py_files[@]} > 0)); then
  python3 -m py_compile "${py_files[@]}"
fi

python3 scripts/bump_version.py --check
python3 -m json.tool addon/appsscript.json > /dev/null

for f in "${sh_files[@]}"; do
  bash -n "$f"
done

if ((${#sh_files[@]} > 0)); then
  shellcheck -S style "${sh_files[@]}"
fi

for f in "${js_files[@]}"; do
  node --check "$f"
done

node -e "const fs = require('node:fs'); const vm = require('node:vm'); new vm.Script(fs.readFileSync('addon/Code.gs', 'utf8'), { filename: 'addon/Code.gs' });"
