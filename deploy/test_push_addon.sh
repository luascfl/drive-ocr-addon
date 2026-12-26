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

cp "$ROOT/deploy/i18n.sh" "$MINI/deploy/i18n.sh"
cp "$ROOT/deploy/push-addon.sh" "$MINI/deploy/push-addon.sh"
cp "$ROOT/deploy/dotenv-helpers.sh" "$MINI/deploy/dotenv-helpers.sh"
chmod +x "$MINI/deploy/push-addon.sh"

printf '0.1.6\n' > "$MINI/VERSION"
printf "var OCR_URL = '__OCR_URL__';\nvar OCR_DOCS_URL = '__OCR_DOCS_URL__';\nvar OCR_VERSION = '0.1.6';\n" > "$MINI/addon/Code.gs"
printf '{"timeZone":"Etc/UTC","runtimeVersion":"V8"}\n' > "$MINI/addon/appsscript.json"
printf '// test only\n' > "$MINI/addon/test_addon.js"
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
git -C "$MINI" add VERSION addon/Code.gs addon/appsscript.json addon/test_addon.js deploy/i18n.sh deploy/push-addon.sh deploy/dotenv-helpers.sh
git -C "$MINI" commit -q -m "initial"

# Ignore .env and .clasp.json like the real repo
printf '.env\n.clasp.json\n' > "$MINI/.gitignore"
git -C "$MINI" add .gitignore
git -C "$MINI" commit -q -m "ignore clasp"

OUTPUT="$(run)"
grep -Fq 'Apps Script push complete: version 0.1.6, URL https://ocr.example.nip.io.' <<< "$OUTPUT"
[ "$(cat "$CAPTURE/args")" = "push --force" ]
EXPECTED_FILES=$'.clasp.json\nCode.gs\nappsscript.json'
[ "$(cat "$CAPTURE/files")" = "$EXPECTED_FILES" ]
grep -Fq "var OCR_URL = 'https://ocr.example.nip.io';" "$CAPTURE/Code.gs"
grep -Fq "var OCR_DOCS_URL = 'https://luascfl.github.io/drive-ocr-addon';" "$CAPTURE/Code.gs"
if grep -Fq '__OCR_URL__' "$CAPTURE/Code.gs"; then
  echo 'staged Code.gs still contains __OCR_URL__ placeholder' >&2
  exit 1
fi
if grep -Fq '__OCR_DOCS_URL__' "$CAPTURE/Code.gs"; then
  echo 'staged Code.gs still contains __OCR_DOCS_URL__ placeholder' >&2
  exit 1
fi
grep -Fq "var OCR_URL = '__OCR_URL__';" "$MINI/addon/Code.gs"  # source file untouched
grep -Fq "var OCR_DOCS_URL = '__OCR_DOCS_URL__';" "$MINI/addon/Code.gs"  # source file untouched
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
printf "var OCR_URL = '__OCR_URL__';\nvar OCR_DOCS_URL = '__OCR_DOCS_URL__';\nvar OCR_VERSION = '0.1.5';\n" > "$MINI/addon/Code.gs"
if run --allow-dirty >/dev/null 2>&1; then
  echo 'mismatched OCR_VERSION should have refused push' >&2
  exit 1
fi
[ ! -e "$CAPTURE/args" ]

# Restore clean addon/Code.gs for configuration precedence tests
git -C "$MINI" checkout -- addon/Code.gs

# 5. Direct environment variables work without file overrides or .clasp.json
mv "$MINI/.clasp.json" "$TMP/saved_clasp.json"
OUTPUT="$(
  PATH="$BIN:$PATH" \
  HOME="$TMP/empty_home" \
  OCR_HOST="env-addon.example.test" \
  CLASP_SCRIPT_ID="ENV_SCRIPT_ID_999" \
  bash "$MINI/deploy/push-addon.sh" --dry-run
)"
grep -Fq 'Dry run: add-on release 0.1.6 staged for https://env-addon.example.test (scriptId: ENV_SCRIPT_ID_999).' <<< "$OUTPUT"

# 6. .env loading and precedence (env > .env > file overrides)
cat > "$MINI/.env" <<'EOF'
# Add-on settings
OCR_HOST=dotenv-addon.example.test
CLASP_SCRIPT_ID=DOTENV_SCRIPT_ID_456
EOF
chmod 600 "$MINI/.env"

OUTPUT="$(
  PATH="$BIN:$PATH" \
  HOME="$TMP/empty_home" \
  OCR_HOST_FILE="$TMP/ocr_host" \
  CLASP_CONFIG_FILE="$TMP/saved_clasp.json" \
  bash "$MINI/deploy/push-addon.sh" --dry-run
)"
grep -Fq 'Dry run: add-on release 0.1.6 staged for https://dotenv-addon.example.test (scriptId: DOTENV_SCRIPT_ID_456).' <<< "$OUTPUT"

OUTPUT="$(
  PATH="$BIN:$PATH" \
  HOME="$TMP/empty_home" \
  OCR_HOST="override-addon.example.test" \
  CLASP_SCRIPT_ID="OVERRIDE_SCRIPT_ID_789" \
  bash "$MINI/deploy/push-addon.sh" --dry-run
)"
grep -Fq 'Dry run: add-on release 0.1.6 staged for https://override-addon.example.test (scriptId: OVERRIDE_SCRIPT_ID_789).' <<< "$OUTPUT"
rm -f "$MINI/.env"

# 7. Non-interactive shell fails fast with actionable error and ignores legacy ~/.cache/ocr_host
mkdir -p "$TMP/legacy_home/.cache"
printf 'legacy.example.test\n' > "$TMP/legacy_home/.cache/ocr_host"
if ERR="$(
  PATH="$BIN:$PATH" \
  HOME="$TMP/legacy_home" \
  bash "$MINI/deploy/push-addon.sh" --dry-run </dev/null 2>&1
)"; then
  echo 'non-interactive push-addon.sh without config should have failed' >&2
  exit 1
fi
grep -Fq 'non-interactive' <<< "$ERR"
grep -Fq 'OCR_HOST' <<< "$ERR"
grep -Fq 'CLASP_SCRIPT_ID' <<< "$ERR"
grep -Fq '.env.example' <<< "$ERR"
grep -Fq '.clasp.json.example' <<< "$ERR"

# 8. Interactive prompt saves idempotently to .env with mode 600 and preserves existing entries
cat > "$MINI/.env" <<'EOF'
# Existing config
KEEP_KEY=keep-value
EOF
chmod 644 "$MINI/.env"

python3 - "$BIN:$PATH" "$TMP/empty_home" "$MINI/deploy/push-addon.sh" <<'PY'
import os
import pty
import select
import subprocess
import sys

path_env, home_dir, script_path = sys.argv[1:]
master_fd, slave_fd = pty.openpty()
env = dict(os.environ, PATH=path_env, HOME=home_dir)
for k in list(env):
    if k.startswith("OCR_") or k.startswith("CLASP_"):
        env.pop(k)

proc = subprocess.Popen(
    ["bash", script_path, "--dry-run"],
    stdin=slave_fd,
    stdout=slave_fd,
    stderr=slave_fd,
    env=env,
    close_fds=True,
)
os.close(slave_fd)

responses = [
    ("OCR_HOST", "interactive-addon.example.test\n"),
    ("CLASP_SCRIPT_ID", "INTERACTIVE_SCRIPT_ID_1\n"),
    ("Save these values", "y\n"),
]
idx = 0
buf = ""
while True:
    rlist, _, _ = select.select([master_fd], [], [], 10.0)
    if not rlist:
        proc.kill()
        raise SystemExit(f"timed out waiting for interactive prompt; output so far:\n{buf}")
    try:
        chunk = os.read(master_fd, 4096).decode("utf-8", errors="replace")
    except OSError:
        break
    if not chunk:
        break
    buf += chunk
    if idx < len(responses) and responses[idx][0] in buf:
        os.write(master_fd, responses[idx][1].encode("utf-8"))
        idx += 1

os.close(master_fd)
rc = proc.wait(timeout=10)
if rc != 0:
    raise SystemExit(f"interactive push-addon.sh failed with rc={rc}:\n{buf}")
if "https://interactive-addon.example.test (scriptId: INTERACTIVE_SCRIPT_ID_1)" not in buf:
    raise SystemExit(f"missing expected dry-run output:\n{buf}")
PY

[ "$(stat -c '%a' "$MINI/.env")" = "600" ]
grep -Fq '# Existing config' "$MINI/.env"
grep -Fq 'KEEP_KEY=keep-value' "$MINI/.env"
grep -Fq 'OCR_HOST=interactive-addon.example.test' "$MINI/.env"
grep -Fq 'CLASP_SCRIPT_ID=INTERACTIVE_SCRIPT_ID_1' "$MINI/.env"

# 9. Invalid --lang exits with status 2
BAD_LANG_RC=0
BAD_LANG_ERR="$(bash "$MINI/deploy/push-addon.sh" --lang invalid --dry-run 2>&1)" || BAD_LANG_RC=$?
[ "$BAD_LANG_RC" -eq 2 ]
grep -Fq "Unsupported language: 'invalid'" <<< "$BAD_LANG_ERR"

# 10. Interactive pt-BR prompt (OCR_UI_LANG=pt-BR) displays localized prompts and accepts 'sim'
rm -f "$MINI/.env"
python3 - "$BIN:$PATH" "$TMP/empty_home" "$MINI/deploy/push-addon.sh" <<'PY'
import os
import pty
import select
import subprocess
import sys

path_env, home_dir, script_path = sys.argv[1:]
master_fd, slave_fd = pty.openpty()
env = dict(os.environ, PATH=path_env, HOME=home_dir, OCR_UI_LANG="pt-BR", LC_ALL="C", LANG="C")
for k in list(env):
    if (k.startswith("OCR_") and k != "OCR_UI_LANG") or k.startswith("CLASP_"):
        env.pop(k)

proc = subprocess.Popen(
    ["bash", script_path, "--dry-run"],
    stdin=slave_fd,
    stdout=slave_fd,
    stderr=slave_fd,
    env=env,
    close_fds=True,
)
os.close(slave_fd)

responses = [
    ("Hostname HTTPS público (OCR_HOST):", "pt-addon.example.test\n"),
    ("ID do projeto Apps Script (CLASP_SCRIPT_ID):", "PT_SCRIPT_ID_2\n"),
    ("Salvar estes valores em", "sim\n"),
]
idx = 0
buf = ""
while True:
    rlist, _, _ = select.select([master_fd], [], [], 10.0)
    if not rlist:
        proc.kill()
        raise SystemExit(f"timed out waiting for pt-BR prompt; output so far:\n{buf}")
    try:
        chunk = os.read(master_fd, 4096).decode("utf-8", errors="replace")
    except OSError:
        break
    if not chunk:
        break
    buf += chunk
    if idx < len(responses) and responses[idx][0] in buf:
        os.write(master_fd, responses[idx][1].encode("utf-8"))
        idx += 1

os.close(master_fd)
rc = proc.wait(timeout=10)
if rc != 0:
    raise SystemExit(f"interactive pt-BR push-addon.sh failed with rc={rc}:\n{buf}")
if "[S/n]:" not in buf:
    raise SystemExit(f"expected [S/n] prompt in pt-BR:\n{buf}")
if "Configuração do complemento salva em" not in buf:
    raise SystemExit(f"expected pt-BR save confirmation:\n{buf}")
PY

[ "$(stat -c '%a' "$MINI/.env")" = "600" ]
grep -Fq 'OCR_HOST=pt-addon.example.test' "$MINI/.env"
grep -Fq 'CLASP_SCRIPT_ID=PT_SCRIPT_ID_2' "$MINI/.env"

# 11. Custom OCR_DOCS_URL staging (.env, env override, trailing slash trimming, and invalid URL rejection)
cat > "$MINI/.env" <<'EOF'
OCR_HOST=docs-addon.example.test
CLASP_SCRIPT_ID=DOCS_SCRIPT_ID_1
OCR_DOCS_URL=https://docs.example.test/custom///
EOF
chmod 600 "$MINI/.env"
rm -f "$CAPTURE/Code.gs"
PATH="$BIN:$PATH" CAPTURE_DIR="$CAPTURE" HOME="$TMP/empty_home" bash "$MINI/deploy/push-addon.sh" >/dev/null
grep -Fq "var OCR_DOCS_URL = 'https://docs.example.test/custom';" "$CAPTURE/Code.gs"

rm -f "$CAPTURE/Code.gs"
PATH="$BIN:$PATH" CAPTURE_DIR="$CAPTURE" HOME="$TMP/empty_home" OCR_DOCS_URL="https://override-docs.example.test/help/" bash "$MINI/deploy/push-addon.sh" >/dev/null
grep -Fq "var OCR_DOCS_URL = 'https://override-docs.example.test/help';" "$CAPTURE/Code.gs"

BAD_DOCS_RC=0
BAD_DOCS_ERR="$(PATH="$BIN:$PATH" HOME="$TMP/empty_home" OCR_DOCS_URL="http://insecure.example.test" bash "$MINI/deploy/push-addon.sh" --dry-run 2>&1)" || BAD_DOCS_RC=$?
[ "$BAD_DOCS_RC" -eq 2 ]
grep -Fq 'invalid OCR_DOCS_URL' <<< "$BAD_DOCS_ERR"
rm -f "$MINI/.env"

printf 'push-addon.sh contract: dry run, clean staging, URL and docs URL substitution, dirty guard, --allow-dirty, version guard, env/.env/file precedence, non-interactive failure, interactive mode-600 persistence, and pt-BR i18n passed\n'
