#!/usr/bin/env bash
# Sets up (or updates) the OCR server on a fresh Ubuntu 24.04 VM. Safe to run again: it keeps an existing
# OCR_TOKEN, rewrites the unit and the Caddyfile, and restarts the service.
#
# usage:  sudo OCR_ALLOWED_AUD=<oauth client id of the add-on> ./deploy/setup.sh
#         sudo ./deploy/setup.sh   # interactive terminal prompts for OCR_ALLOWED_AUD
# optional environment:
#   OCR_HOST            public host name for HTTPS (default: <public-ip-with-dashes>.nip.io, found through the
#                       instance metadata). Caddy gets a Let's Encrypt certificate for it on the first request.
#   OCR_MAX_PAGES         page limit per PDF (auto-tuned from OCI host RAM: 60 on 1 GB, 100 on 2-4 GB,
#                         200 on 6-12 GB, 300 on 16+ GB; running server/ocr_server.py directly defaults to 100)
#   OCR_PARALLEL_BATCHES  concurrent OCR batches per PDF (auto-tuned from host CPU/RAM, clamped to 1..4)
#   OCR_QUEUE_MAX         maximum queued jobs waiting behind the active job (auto-tuned from host RAM: 5/10/20)
#   SETUP_SKIP_SYSTEMD=1  install files and packages only (used to test inside a container)
#   SETUP_SKIP_CADDY=1    do not install or configure Caddy (you bring your own HTTPS proxy)
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=deploy/dotenv-helpers.sh
source "$HERE/dotenv-helpers.sh"
# shellcheck source=deploy/i18n.sh
. "$HERE/i18n.sh"
i18n_init ""

CLI_LANG=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --lang)
      if [ "$#" -lt 2 ] || [ -z "$2" ]; then
        printf '%s\n' "$(i18n_msg err_lang_missing)" >&2
        exit 2
      fi
      CLI_LANG="$2"
      shift
      ;;
    --lang=*)
      CLI_LANG="${1#--lang=}"
      [ -n "$CLI_LANG" ] || { printf '%s\n' "$(i18n_msg err_lang_missing)" >&2; exit 2; }
      ;;
    *)
      printf '%s\n' "$(i18n_msg err_unknown_option "$1")" >&2
      exit 2
      ;;
  esac
  shift
done
i18n_init "$CLI_LANG" || exit $?

OCR_ENV_FILE="${OCR_ENV_FILE:-/etc/ocr/env}"
OCR_BIN_DEST="${OCR_BIN_DEST:-/usr/local/bin/ocr_server.py}"
OCR_SYSTEMD_UNIT="${OCR_SYSTEMD_UNIT:-/etc/systemd/system/ocr.service}"
OCR_JOURNALD_CONF="${OCR_JOURNALD_CONF:-/etc/systemd/journald.conf.d/retention.conf}"

if [ "${SETUP_SKIP_ROOT_CHECK:-0}" != "1" ]; then
  [ "$(id -u)" -eq 0 ] || { echo "run as root (sudo)" >&2; exit 1; }
fi

if [ -z "${OCR_ALLOWED_AUD:-}" ]; then
  if [ -t 0 ]; then
    EXISTING_AUD=""
    if [ -r "$OCR_ENV_FILE" ]; then
      EXISTING_AUD="$(grep -s '^OCR_ALLOWED_AUD=' "$OCR_ENV_FILE" | head -n 1 | cut -d= -f2- || true)"
    fi
    printf '%s\n' "$(i18n_msg setup_aud_intro)"
    while :; do
      if [ -n "$EXISTING_AUD" ]; then
        printf 'OCR_ALLOWED_AUD [%s]: ' "$EXISTING_AUD"
      else
        printf 'OCR_ALLOWED_AUD: '
      fi
      if ! IFS= read -r INPUT_AUD; then
        echo >&2
        printf '%s\n' "$(i18n_msg setup_aud_aborted)" >&2
        exit 1
      fi
      INPUT_AUD="$(printf '%s' "$INPUT_AUD" | tr -d '[:space:]')"
      if [ -z "$INPUT_AUD" ] && [ -n "$EXISTING_AUD" ]; then
        OCR_ALLOWED_AUD="$EXISTING_AUD"
      else
        OCR_ALLOWED_AUD="$INPUT_AUD"
      fi
      if validate_allowed_aud "$OCR_ALLOWED_AUD"; then
        break
      fi
      printf '%s\n' "$(i18n_msg setup_aud_invalid)" >&2
    done
  else
    : "${OCR_ALLOWED_AUD:?set OCR_ALLOWED_AUD to the OAuth client id of the add-on (the aud of its tokens)}"
  fi
fi

if ! validate_allowed_aud "$OCR_ALLOWED_AUD"; then
  echo "Invalid OCR_ALLOWED_AUD: '$OCR_ALLOWED_AUD'" >&2
  exit 1
fi

SERVER_SRC="$HERE/../server/ocr_server.py"
[ -f "$SERVER_SRC" ] || { echo "missing $SERVER_SRC" >&2; exit 1; }
export DEBIAN_FRONTEND=noninteractive

if [ "${SETUP_SKIP_PACKAGES:-0}" != "1" ]; then
  echo "== packages"
  apt-get update -qq
  apt-get install -y -qq tesseract-ocr tesseract-ocr-por tesseract-ocr-eng tesseract-ocr-ara tesseract-ocr-heb \
    tesseract-ocr-osd poppler-utils qpdf python3 python3-pypdf curl ca-certificates gnupg >/dev/null
fi

if [ "${SETUP_SKIP_SWAP:-0}" != "1" ]; then
  echo "== swap (the smallest Always Free VM has 1 GB of RAM)"
  if ! swapon --show --noheadings | grep -q .; then
    if [ ! -f /swapfile ]; then fallocate -l 2G /swapfile && chmod 600 /swapfile && mkswap /swapfile >/dev/null; fi
    swapon /swapfile 2>/dev/null || echo "  could not enable swap here (container?), continuing"
    grep -q '^/swapfile' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
  fi
fi

detect_host_cpus() {
  local raw="${SETUP_HOST_CPUS:-}"
  if [ -z "$raw" ]; then
    raw="$(nproc 2>/dev/null || getconf _NPROCESSORS_ONLN 2>/dev/null || echo 1)"
  fi
  if [[ "$raw" =~ ^[1-9][0-9]*$ ]]; then
    echo "$raw"
  else
    echo 1
  fi
}

detect_host_ram_mb() {
  local raw="${SETUP_HOST_RAM_MB:-}"
  if [ -z "$raw" ] && [ -r /proc/meminfo ]; then
    raw="$(awk '/^MemTotal:/ { printf "%d", int($2 / 1024); exit }' /proc/meminfo 2>/dev/null || true)"
  fi
  if [[ "$raw" =~ ^[1-9][0-9]*$ ]]; then
    echo "$raw"
  else
    echo 1024
  fi
}

compute_oci_limits() {
  local cpus="$1"
  local ram_mb="$2"
  local ram_batches parallel max_pages queue_max

  ram_batches=$(( ram_mb / 1800 ))
  if [ "$ram_batches" -lt 1 ]; then
    ram_batches=1
  fi
  parallel="$cpus"
  if [ "$ram_batches" -lt "$parallel" ]; then
    parallel="$ram_batches"
  fi
  if [ "$parallel" -gt 4 ]; then
    parallel=4
  fi
  if [ "$parallel" -lt 1 ]; then
    parallel=1
  fi

  if [ "$ram_mb" -lt 1800 ]; then
    max_pages=60
    queue_max=5
  elif [ "$ram_mb" -lt 5500 ]; then
    max_pages=100
    queue_max=10
  elif [ "$ram_mb" -lt 14000 ]; then
    max_pages=200
    queue_max=20
  else
    max_pages=300
    queue_max=20
  fi

  AUTO_MAX_PAGES="$max_pages"
  AUTO_PARALLEL_BATCHES="$parallel"
  AUTO_QUEUE_MAX="$queue_max"
}

echo "== server and configuration"
HOST_CPUS="$(detect_host_cpus)"
HOST_RAM_MB="$(detect_host_ram_mb)"
compute_oci_limits "$HOST_CPUS" "$HOST_RAM_MB"
EFFECTIVE_MAX_PAGES="${OCR_MAX_PAGES:-$AUTO_MAX_PAGES}"
EFFECTIVE_PARALLEL_BATCHES="${OCR_PARALLEL_BATCHES:-$AUTO_PARALLEL_BATCHES}"
EFFECTIVE_QUEUE_MAX="${OCR_QUEUE_MAX:-$AUTO_QUEUE_MAX}"
echo "  host capacity: ${HOST_CPUS} CPU(s), ${HOST_RAM_MB} MiB RAM -> OCR_MAX_PAGES=${EFFECTIVE_MAX_PAGES}, OCR_PARALLEL_BATCHES=${EFFECTIVE_PARALLEL_BATCHES}, OCR_QUEUE_MAX=${EFFECTIVE_QUEUE_MAX}"

mkdir -p "$(dirname "$OCR_BIN_DEST")" "$(dirname "$OCR_ENV_FILE")" "$(dirname "$OCR_SYSTEMD_UNIT")"
install -m 755 "$SERVER_SRC" "$OCR_BIN_DEST"
umask 077
TOKEN="$(grep -s '^OCR_TOKEN=' "$OCR_ENV_FILE" | head -n 1 | cut -d= -f2- || true)"
[ -n "$TOKEN" ] || TOKEN="$(python3 -c 'import secrets, string; alphabet = string.ascii_letters + string.digits; print("".join(secrets.choice(alphabet) for _ in range(40)))')"
printf 'OCR_TOKEN=%s\nOCR_ALLOWED_AUD=%s\n' "$TOKEN" "$OCR_ALLOWED_AUD" > "$OCR_ENV_FILE"
chmod 600 "$OCR_ENV_FILE"
umask 022

cat > "$OCR_SYSTEMD_UNIT" <<EOF
[Unit]
Description=OCR server
After=network.target
[Service]
EnvironmentFile=$OCR_ENV_FILE
Environment=OCR_PORT=8080
Environment=OCR_MAX_PAGES=$EFFECTIVE_MAX_PAGES
Environment=OCR_PARALLEL_BATCHES=$EFFECTIVE_PARALLEL_BATCHES
Environment=OCR_QUEUE_MAX=$EFFECTIVE_QUEUE_MAX
ExecStart=/usr/bin/python3 $OCR_BIN_DEST
DynamicUser=yes
PrivateTmp=yes
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
Restart=on-failure
[Install]
WantedBy=multi-user.target
EOF

echo "== journal retention (14 days, no document content is ever logged)"
mkdir -p "$(dirname "$OCR_JOURNALD_CONF")"
printf '[Journal]\nMaxRetentionSec=14day\nSystemMaxUse=200M\n' > "$OCR_JOURNALD_CONF"

if [ "${SETUP_SKIP_CADDY:-0}" != "1" ]; then
  echo "== caddy (HTTPS)"
  HOST="${OCR_HOST:-}"
  if [ -z "$HOST" ]; then
    IP="$(curl -fsS -m 5 -H 'Authorization: Bearer Oracle' http://169.254.169.254/opc/v2/vnics/ 2>/dev/null \
         | python3 -c 'import json,sys; print(json.load(sys.stdin)[0]["publicIp"])' 2>/dev/null || true)"
    [ -n "$IP" ] || IP="$(curl -fsS -m 8 https://api.ipify.org || true)"
    [ -n "$IP" ] || { echo "could not find the public IP: set OCR_HOST"; exit 1; }
    HOST="${IP//./-}.nip.io"
  fi
  if ! command -v caddy >/dev/null; then
    CADDY_GPG_FPR="65760C51EDEA2017CEA2CA15155B6D79CA56EA34"
    CADDY_KEYRING="/usr/share/keyrings/caddy-stable-archive-keyring.gpg"
    CADDY_KEY_TMP="$(mktemp)"
    trap 'rm -f "${CADDY_KEY_TMP:-}"' EXIT
    curl -fsSL https://dl.cloudsmith.io/public/caddy/stable/gpg.key -o "$CADDY_KEY_TMP"
    CADDY_ACTUAL_FPR="$(gpg --batch --show-keys --with-colons "$CADDY_KEY_TMP" | awk -F: '$1=="pub"{p=1;next} p&&$1=="fpr"{print $10;p=0}')"
    if [ "$CADDY_ACTUAL_FPR" != "$CADDY_GPG_FPR" ]; then
      echo "Caddy GPG key fingerprint mismatch: got '${CADDY_ACTUAL_FPR}', expected '${CADDY_GPG_FPR}'" >&2
      exit 1
    fi
    gpg --batch --dearmor --yes -o "$CADDY_KEYRING" "$CADDY_KEY_TMP"
    rm -f "$CADDY_KEY_TMP"
    printf 'deb [signed-by=%s] https://dl.cloudsmith.io/public/caddy/stable/deb/debian any-version main\n' "$CADDY_KEYRING" > /etc/apt/sources.list.d/caddy.list
    apt-get update -qq && apt-get install -y -qq caddy >/dev/null
  fi
  cat > /etc/caddy/Caddyfile <<EOF
$HOST {
  request_body {
    max_size 52MB
  }
  reverse_proxy 127.0.0.1:8080 {
    transport http {
      response_header_timeout 300s
      read_timeout 300s
    }
  }
}
EOF
  echo "  host: $HOST"
fi

if [ "${SETUP_SKIP_FIREWALL:-0}" != "1" ]; then
  echo "== firewall inside the VM (ports 80 and 443; the cloud security list must allow them too)"
  if command -v iptables >/dev/null && iptables -S INPUT >/dev/null 2>&1; then
    for port in 443 80; do
      iptables -C INPUT -p tcp --dport "$port" -j ACCEPT 2>/dev/null || iptables -I INPUT 1 -p tcp --dport "$port" -j ACCEPT
    done
    if command -v netfilter-persistent >/dev/null; then
      netfilter-persistent save >/dev/null 2>&1 || true
    fi
  fi
fi

if [ "${SETUP_SKIP_SYSTEMD:-0}" = "1" ]; then
  echo "== done (systemd skipped)"; exit 0
fi

echo "== start"
systemctl daemon-reload
systemctl restart systemd-journald
systemctl enable --now ocr >/dev/null
systemctl restart ocr
[ "${SETUP_SKIP_CADDY:-0}" = "1" ] || { systemctl enable caddy >/dev/null; systemctl restart caddy; }
sleep 2
systemctl is-active ocr
curl -fsS -m 5 http://127.0.0.1:8080/health && echo
echo "Done. Remember: the cloud firewall (security list) must allow TCP 80 and 443, and the add-on's OCR_URL must be https://${HOST:-<your host>}."
