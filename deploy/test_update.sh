#!/usr/bin/env bash
# Contract test for update.sh. It replaces curl, SSH and SCP with local fakes, so no VM or network is touched.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TMP="$(mktemp -d)"
STAGE_RECORD="$TMP/stage_dir"
cleanup() {
  if [ -f "$STAGE_RECORD" ]; then
    while IFS= read -r d; do
      [ -n "$d" ] && rm -rf "$d"
    done < "$STAGE_RECORD"
  fi
  rm -rf "$TMP"
}
trap cleanup EXIT
BIN="$TMP/bin"
REMOTE_BIN="$TMP/remote_bin"
mkdir -p "$BIN" "$REMOTE_BIN" "$TMP/cache"

cat > "$BIN/curl" <<'EOF'
#!/usr/bin/env bash
printf 'curl %s\n' "$*" >> "$MOCK_LOG"
if [ -n "${MOCK_HEALTH_FAIL_AFTER_SCP_FILE:-}" ] && [ -f "$MOCK_HEALTH_FAIL_AFTER_SCP_FILE" ] && grep -q '^scp ' "$MOCK_LOG"; then
  remaining="$(cat "$MOCK_HEALTH_FAIL_AFTER_SCP_FILE")"
  if [ "$remaining" -gt 0 ]; then
    printf '%s\n' "$((remaining - 1))" > "$MOCK_HEALTH_FAIL_AFTER_SCP_FILE"
    echo 'simulated transient 502' >&2
    exit 22
  fi
fi
cat "$MOCK_HEALTH"
EOF

cat > "$BIN/scp" <<'EOF'
#!/usr/bin/env bash
printf 'scp %s\n' "$*" >> "$MOCK_LOG"
if [ "${MOCK_SCP_FAIL:-0}" = 1 ]; then
  echo 'simulated scp failure' >&2
  exit 1
fi
src="${@: -2:1}"
dest="${@: -1}"
dest_path="${dest#*:}"
cp "$src" "$MOCK_UPLOADED"
if [ "${MOCK_CORRUPT_UPLOAD:-0}" = "1" ]; then
  printf 'corrupted payload\n' > "$dest_path"
else
  cp "$src" "$dest_path"
fi
EOF

cat > "$REMOTE_BIN/sudo" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
case "$1" in
  cp)
    # sudo cp /usr/local/bin/ocr_server.py <backup>
    cp "$MOCK_INSTALLED" "$3"
    ;;
  install)
    # sudo install -m 755 <src> /usr/local/bin/ocr_server.py
    cp "$4" "$MOCK_INSTALLED"
    ;;
  systemctl)
    if [ "${MOCK_RESTART_FAIL:-0}" = "1" ] && [ "${2:-}" = "restart" ]; then
      exit 1
    fi
    ;;
  rm)
    shift
    /bin/rm "$@"
    ;;
  *)
    echo "unexpected sudo call: $*" >&2
    exit 1
    ;;
esac
EOF

cat > "$REMOTE_BIN/systemctl" <<'EOF'
#!/usr/bin/env bash
if [ "${MOCK_RESTART_FAIL:-0}" = "1" ]; then
  exit 1
fi
exit 0
EOF

cat > "$BIN/ssh" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
printf 'ssh %s\n' "$*" >> "$MOCK_LOG"
remote_cmd="${@: -1}"
case "$remote_cmd" in
  'mktemp -d /tmp/ocr-deploy.XXXXXX')
    if [ -n "${MOCK_MKTEMP_OUT+x}" ]; then
      printf '%s\n' "$MOCK_MKTEMP_OUT"
      exit 0
    fi
    stage="$(mktemp -d /tmp/ocr-deploy.XXXXXX)"
    printf '%s\n' "$stage" >> "$MOCK_STAGE_RECORD"
    printf '%s\n' "$stage"
    ;;
  "sudo rm -rf -- '"*"'")
    PATH="$MOCK_REMOTE_BIN:$PATH" bash -c "$remote_cmd"
    ;;
  *)
    case "$remote_cmd" in
      *'trap "sudo rm -rf --'*'EXIT'*) ;;
      *) echo 'update command must remove the staging directory with sudo rm -rf -- in an EXIT trap' >&2; exit 1 ;;
    esac
    PATH="$MOCK_REMOTE_BIN:$PATH" bash -c "$remote_cmd"
    printf '%s\n' '{"ok":true,"version":"0.1.3","busy":false,"queued":0}' > "$MOCK_HEALTH"
    ;;
esac
EOF
chmod +x "$BIN"/* "$REMOTE_BIN"/*

# A local miniature release, so testing never uses the real cached host, key or source tree.
MINI="$TMP/release"
mkdir -p "$MINI/server" "$MINI/addon" "$MINI/deploy"
cp "$ROOT/deploy/update.sh" "$MINI/deploy/update.sh"
printf '0.1.3\n' > "$MINI/VERSION"
printf 'VERSION = "0.1.3"\n' > "$MINI/server/ocr_server.py"
printf "var OCR_VERSION = '0.1.3';\n" > "$MINI/addon/Code.gs"
printf '127.0.0.1\n' > "$TMP/cache/ip"
printf 'ocr.example.test\n' > "$TMP/cache/host"
printf 'private key placeholder\n' > "$TMP/key"
chmod 600 "$TMP/key"
printf 'VERSION = "0.1.2"\n' > "$TMP/installed.py"
printf '%s\n' '{"ok":true,"version":"0.1.2","busy":false,"queued":0}' > "$TMP/health"
: > "$TMP/log"

run() {
  PATH="$BIN:$PATH" \
  OCR_IP_FILE="$TMP/cache/ip" OCR_HOST_FILE="$TMP/cache/host" OCR_SSH_KEY="$TMP/key" OCR_REMOTE_USER="test" \
  MOCK_HEALTH="$TMP/health" MOCK_LOG="$TMP/log" MOCK_UPLOADED="$TMP/uploaded" \
  MOCK_INSTALLED="$TMP/installed.py" MOCK_REMOTE_BIN="$REMOTE_BIN" MOCK_STAGE_RECORD="$STAGE_RECORD" \
  "$MINI/deploy/update.sh" "$@"
}

bash -n "$ROOT/deploy/update.sh" "$ROOT/deploy/setup.sh"

# 1. Dry run and --check
OUTPUT="$(run --dry-run)"
grep -Fq 'Dry run: local release 0.1.3 is consistent.' <<< "$OUTPUT"
[ ! -s "$TMP/log" ]  # dry run does not talk to the fakes

OUTPUT="$(run --check)"
grep -Fq 'Server is idle (currently 0.1.2); no changes (--check).' <<< "$OUTPUT"
! grep -qE '^(scp|ssh) ' "$TMP/log"  # check makes no SSH or SCP call

# 2. Normal deploy with mktemp staging and SHA-256 verification
: > "$TMP/log"
: > "$STAGE_RECORD"
OUTPUT="$(run)"
grep -Fq 'Server update complete: 0.1.3, idle.' <<< "$OUTPUT"
grep -q '^scp ' "$TMP/log"
grep -q '^ssh ' "$TMP/log"
grep -Fq 'mktemp -d /tmp/ocr-deploy.XXXXXX' "$TMP/log"
STAGE_DIR="$(tail -n 1 "$STAGE_RECORD")"
[ -n "$STAGE_DIR" ]
grep -Fq "test@127.0.0.1:$STAGE_DIR/ocr_server.py" "$TMP/log"
grep -Fq "$STAGE_DIR/ocr_server.py.previous" "$TMP/log"
if grep -Eq '/tmp/ocr_server\.py(\.previous)?\.[0-9]+' "$TMP/log"; then
  echo 'scp/ssh must never reference predictable /tmp/ocr_server.py.<digits> paths' >&2
  exit 1
fi
[ ! -e "$STAGE_DIR" ]  # staging directory cleaned up on exit
cmp "$MINI/server/ocr_server.py" "$TMP/uploaded"
cmp "$MINI/server/ocr_server.py" "$TMP/installed.py"

# 2b. Invalid mktemp output fails before scp or sudo rm -rf
for bad_dir in '' ' /tmp/ocr-deploy.stub01' '/tmp/other.123456' '/tmp/ocr-deploy.stub01/../x' '/'; do
  : > "$TMP/log"
  printf '%s\n' '{"ok":true,"version":"0.1.2","busy":false,"queued":0}' > "$TMP/health"
  if MOCK_MKTEMP_OUT="$bad_dir" run >/dev/null 2>&1; then
    echo "invalid mktemp output '$bad_dir' should have failed deployment" >&2
    exit 1
  fi
  if grep -q '^scp ' "$TMP/log" || grep -Fq 'sudo rm -rf' "$TMP/log"; then
    echo "invalid mktemp output '$bad_dir' must fail before scp or sudo rm -rf" >&2
    exit 1
  fi
done

# 2c. SCP failure triggers local EXIT trap cleanup fallback
: > "$TMP/log"
: > "$STAGE_RECORD"
printf '%s\n' '{"ok":true,"version":"0.1.2","busy":false,"queued":0}' > "$TMP/health"
if MOCK_SCP_FAIL=1 run >/dev/null 2>&1; then
  echo 'scp failure should have failed deployment' >&2
  exit 1
fi
STAGE_DIR="$(tail -n 1 "$STAGE_RECORD")"
[ -n "$STAGE_DIR" ]
grep -Fq "sudo rm -rf -- '$STAGE_DIR'" "$TMP/log"
[ ! -e "$STAGE_DIR" ]  # staging directory removed by cleanup fallback

# 3. Remote SHA-256 mismatch aborts before touching /usr/local/bin/ocr_server.py
: > "$TMP/log"
: > "$STAGE_RECORD"
printf 'VERSION = "0.1.2"\n' > "$TMP/installed.py"
printf '%s\n' '{"ok":true,"version":"0.1.2","busy":false,"queued":0}' > "$TMP/health"
if ERR="$(MOCK_CORRUPT_UPLOAD=1 run 2>&1)"; then
  echo 'corrupted upload should have failed SHA-256 verification' >&2
  exit 1
fi
grep -Fq 'SHA-256 mismatch' <<< "$ERR"
grep -Fq 'VERSION = "0.1.2"' "$TMP/installed.py"  # installed server untouched
STAGE_DIR="$(tail -n 1 "$STAGE_RECORD")"
[ -n "$STAGE_DIR" ]
[ ! -e "$STAGE_DIR" ]  # staging directory cleaned up on failure

# 3b. Restart failure restores previous server from mktemp staging backup and cleans up
: > "$TMP/log"
: > "$STAGE_RECORD"
printf 'VERSION = "0.1.2"\n' > "$TMP/installed.py"
printf '%s\n' '{"ok":true,"version":"0.1.2","busy":false,"queued":0}' > "$TMP/health"
if ERR="$(MOCK_RESTART_FAIL=1 run 2>&1)"; then
  echo 'failed restart should have triggered rollback and exited non-zero' >&2
  exit 1
fi
grep -Fq 'restoring previous server' <<< "$ERR"
grep -Fq 'VERSION = "0.1.2"' "$TMP/installed.py"  # previous server restored
STAGE_DIR="$(tail -n 1 "$STAGE_RECORD")"
[ -n "$STAGE_DIR" ]
[ ! -e "$STAGE_DIR" ]  # staging directory cleaned up after rollback

# 4. Clean git repo deploys; dirty git repo refuses before SSH/SCP; --allow-dirty warns and proceeds
git -C "$MINI" init -q
git -C "$MINI" config user.email "test@example.test"
git -C "$MINI" config user.name "Test"
git -C "$MINI" add .
git -C "$MINI" commit -q -m "initial"

: > "$TMP/log"
printf '%s\n' '{"ok":true,"version":"0.1.2","busy":false,"queued":0}' > "$TMP/health"
OUTPUT="$(run)"
grep -Fq 'Server update complete: 0.1.3, idle.' <<< "$OUTPUT"

# Tracked modification causes clean-tree refusal before any network/SSH/SCP call
: > "$TMP/log"
printf '# dirty edit\n' >> "$MINI/server/ocr_server.py"
if ERR="$(run 2>&1)"; then
  echo 'dirty git tree (tracked edit) should have refused deployment' >&2
  exit 1
fi
grep -Fq 'git working tree is dirty' <<< "$ERR"
[ ! -s "$TMP/log" ]  # refusal happens before curl, SCP, or SSH

# --allow-dirty bypasses refusal with a warning and still enforces mktemp + SHA-256
: > "$TMP/log"
: > "$STAGE_RECORD"
printf '%s\n' '{"ok":true,"version":"0.1.2","busy":false,"queued":0}' > "$TMP/health"
OUTPUT="$(run --allow-dirty 2>"$TMP/warn.err")"
grep -Fq 'Warning: deploying from a dirty git working tree (--allow-dirty).' "$TMP/warn.err"
grep -Fq 'Server update complete: 0.1.3, idle.' <<< "$OUTPUT"
STAGE_DIR="$(tail -n 1 "$STAGE_RECORD")"
[ -n "$STAGE_DIR" ]
[ ! -e "$STAGE_DIR" ]
cmp "$MINI/server/ocr_server.py" "$TMP/installed.py"

# Untracked file also triggers clean-tree refusal
git -C "$MINI" checkout -- server/ocr_server.py
: > "$TMP/log"
printf 'scratch\n' > "$MINI/untracked.tmp"
if ERR="$(run 2>&1)"; then
  echo 'dirty git tree (untracked file) should have refused deployment' >&2
  exit 1
fi
grep -Fq 'git working tree is dirty' <<< "$ERR"
[ ! -s "$TMP/log" ]
rm -f "$MINI/untracked.tmp"

# 5. Busy server refusal
: > "$TMP/log"
printf '%s\n' '{"ok":true,"version":"0.1.3","busy":true,"queued":1}' > "$TMP/health"
if run >/dev/null 2>&1; then
  echo 'busy server should have refused deployment' >&2
  exit 1
fi
! grep -qE '^(scp|ssh) ' "$TMP/log"  # refusal happens before SCP or SSH

# 5b. Optional SSH target host and ProxyJump keep curl pinned to public IP while routing SSH/SCP via jump
: > "$TMP/log"
: > "$STAGE_RECORD"
printf 'VERSION = "0.1.2"\n' > "$TMP/installed.py"
printf '%s\n' '{"ok":true,"version":"0.1.2","busy":false,"queued":0}' > "$TMP/health"
OUTPUT="$(OCR_SSH_HOST=10.0.1.252 OCR_SSH_JUMP=ubuntu@100.88.159.110 run)"
grep -Fq 'Server update complete: 0.1.3, idle.' <<< "$OUTPUT"
grep -Fq -- '--resolve ocr.example.test:443:127.0.0.1' "$TMP/log"
grep -Fq 'ProxyCommand=ssh ' "$TMP/log"
grep -Fq ' -W %h:%p ubuntu@100.88.159.110' "$TMP/log"
grep -Fq 'test@10.0.1.252' "$TMP/log"
grep -Fq 'scp ' "$TMP/log"
! grep -Fq 'test@127.0.0.1' "$TMP/log"

# 5c. Post-restart health check retries transient 502 errors while the server binds its port
: > "$TMP/log"
: > "$STAGE_RECORD"
printf 'VERSION = "0.1.2"\n' > "$TMP/installed.py"
printf '%s\n' '{"ok":true,"version":"0.1.2","busy":false,"queued":0}' > "$TMP/health"
printf '2\n' > "$TMP/health_fail_count"
OUTPUT="$(OCR_HEALTH_RETRY_SLEEP=0 MOCK_HEALTH_FAIL_AFTER_SCP_FILE="$TMP/health_fail_count" run)"
grep -Fq 'Server update complete: 0.1.3, idle.' <<< "$OUTPUT"
[ "$(cat "$TMP/health_fail_count")" = "0" ]
[ "$(grep -c '^curl ' "$TMP/log")" = "4" ]  # 1 pre-deploy + 2 transient failures + 1 healthy retry

# 6. Mismatched add-on version refusal
: > "$TMP/log"
printf "var OCR_VERSION = '0.1.2';\n" > "$MINI/addon/Code.gs"
if run --dry-run >/dev/null 2>&1; then
  echo 'mismatched add-on version should have refused deployment' >&2
  exit 1
fi
[ ! -s "$TMP/log" ]  # version validation happens before any network action
printf 'update.sh contract: dry run, check, deploy, mktemp staging, cleanup fallback, SHA-256 guard, clean-tree guard, --allow-dirty, busy refusal, SSH jump routing and version guard passed\n'
