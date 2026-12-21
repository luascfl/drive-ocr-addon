#!/usr/bin/env bash
# Contract test for push-addon.sh using a fake clasp binary. No network or Google credentials required.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

BIN="$TMP/bin"
MINI="$TMP/repo"
CAPTURE="$TMP/captured"
mkdir -p "$BIN" "$MINI/deploy" "$MINI/addon" "$CAPTURE"

cp "$ROOT/deploy/push-addon.sh" "$MINI/deploy/push-addon.sh"
chmod +x "$MINI/deploy/push-addon.sh"

printf '0.1.6\n' > "$MINI/VERSION"
printf "var OCR_URL = '__OCR_URL__';\nvar OCR_VERSION = '0.1.6';\n" > "$MINI/addon/Code.gs"
printf '{"timeZone":"America/Bahia","runtimeVersion":"V8"}\n' > "$MINI/addon/appsscript.json"
printf '// test only\n' > "$MINI/addon/test_addon.js"
printf '// test only\n' > "$MINI/addon/test_addon.mjs"
printf '{"scriptId":"SCRIPT_ID_123","rootDir":"addon"}\n' > "$MINI/.clasp.json"
printf 'ocr.example.nip.io\n' > "$TMP/ocr_host"

cat > "$BIN/clasp" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
printf '%s\n' "$*" > "$CAPTURE_DIR/args"
ls -A > "$CAPTURE_DIR/files"
cp Code.gs "$CAPTURE_DIR/Code.gs"
cp appsscript.json "$CAPTURE_DIR/appsscript.json"
cp .clasp.json "$CAPTURE_DIR/.clasp.json"
EOF
chmod +x "$BIN/clasp"

run() {
  PATH="$BIN:$PATH" \
  CAPTURE_DIR="$CAPTURE" \
  OCR_HOST_FILE="$TMP/ocr_host" \
  CLASP_CONFIG_FILE="$MINI/.clasp.json" \
    bash "$MINI/deploy/push-addon.sh" "$@"
}

# 1. Dry run validates and stages without invoking clasp
OUTPUT="$(run --dry-run)"
grep -Fq 'Dry run: add-on release 0.1.6 staged for https://ocr.example.nip.io' <<< "$OUTPUT"
[ ! -e "$CAPTURE/args" ]

# 2. Clean git repo pushes only Code.gs, appsscript.json, and .clasp.json with substituted URL
git -C "$MINI" init -q
git -C "$MINI" config user.email "test@example.test"
git -C "$MINI" config user.name "Test"
git -C "$MINI" add VERSION addon/Code.gs addon/appsscript.json addon/test_addon.js addon/test_addon.mjs deploy/push-addon.sh
git -C "$MINI" commit -q -m "initial"

# Ignore .clasp.json like the real repo
printf '.clasp.json\n' > "$MINI/.gitignore"
git -C "$MINI" add .gitignore
git -C "$MINI" commit -q -m "ignore clasp"

OUTPUT="$(run)"
grep -Fq 'Apps Script push complete: version 0.1.6, URL https://ocr.example.nip.io.' <<< "$OUTPUT"
[ "$(cat "$CAPTURE/args")" = "push --force" ]
EXPECTED_FILES=$'.clasp.json\nCode.gs\nappsscript.json'
[ "$(cat "$CAPTURE/files")" = "$EXPECTED_FILES" ]
grep -Fq "var OCR_URL = 'https://ocr.example.nip.io';" "$CAPTURE/Code.gs"
! grep -Fq '__OCR_URL__' "$CAPTURE/Code.gs"
grep -Fq "var OCR_URL = '__OCR_URL__';" "$MINI/addon/Code.gs"  # source file untouched
grep -Fq '"scriptId": "SCRIPT_ID_123"' "$CAPTURE/.clasp.json"
grep -Fq '"rootDir": "."' "$CAPTURE/.clasp.json"

# 3. Dirty working tree refuses without --allow-dirty; succeeds with --allow-dirty
rm -f "$CAPTURE/args"
printf '// dirty\n' >> "$MINI/addon/Code.gs"
if ERR="$(run 2>&1)"; then
  echo 'dirty working tree should have refused push' >&2
  exit 1
fi
grep -Fq 'git working tree is dirty' <<< "$ERR"
[ ! -e "$CAPTURE/args" ]

OUTPUT="$(run --allow-dirty 2>"$TMP/warn.err")"
grep -Fq 'Warning: pushing add-on from a dirty git working tree (--allow-dirty).' "$TMP/warn.err"
[ "$(cat "$CAPTURE/args")" = "push --force" ]

# 4. Mismatched OCR_VERSION refuses before calling clasp
rm -f "$CAPTURE/args"
printf "var OCR_URL = '__OCR_URL__';\nvar OCR_VERSION = '0.1.5';\n" > "$MINI/addon/Code.gs"
if run --allow-dirty >/dev/null 2>&1; then
  echo 'mismatched OCR_VERSION should have refused push' >&2
  exit 1
fi
[ ! -e "$CAPTURE/args" ]

printf 'push-addon.sh contract: dry run, clean staging, URL substitution, dirty guard, --allow-dirty and version guard passed\n'
