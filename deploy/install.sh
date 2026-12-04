#!/usr/bin/env bash
# WatchParty — one-shot installer for Ubuntu 22.04 / 24.04.
#
#   git clone <this repo> watchparty && cd watchparty/deploy
#   sudo ./install.sh                         # HTTP on the server IP
#   sudo ./install.sh watch.example.com       # HTTPS with your domain (recommended)
#   sudo ./install.sh watch.example.com --with-jellyfin
#
# Re-running is safe: secrets in .env are kept.
set -euo pipefail

DOMAIN="${1:-}"
WITH_JELLYFIN=false
for arg in "$@"; do [[ "$arg" == "--with-jellyfin" ]] && WITH_JELLYFIN=true; done
[[ "$DOMAIN" == --* ]] && DOMAIN=""

HERE="$(cd "$(dirname "$0")" && pwd)"
cd "$HERE"

if [[ $EUID -ne 0 ]]; then
  echo "Please run with sudo: sudo ./install.sh $*" >&2
  exit 1
fi

say() { printf '\n\033[1;35m▸ %s\033[0m\n' "$*"; }

# ------------------------------------------------------------------ docker
if ! command -v docker >/dev/null 2>&1; then
  say "Installing Docker"
  apt-get update -y
  apt-get install -y ca-certificates curl gnupg
  install -m 0755 -d /etc/apt/keyrings
  curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
  chmod a+r /etc/apt/keyrings/docker.asc
  echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu $(. /etc/os-release && echo "$VERSION_CODENAME") stable" \
    > /etc/apt/sources.list.d/docker.list
  apt-get update -y
  apt-get install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
  systemctl enable --now docker
fi

# ------------------------------------------------------------------ .env
PUBLIC_IP="$(curl -fsS4 https://api.ipify.org || curl -fsS4 https://ifconfig.me || hostname -I | awk '{print $1}')"
rand() { openssl rand -hex "$1"; }

if [[ ! -f .env ]]; then
  say "Creating .env with fresh secrets"
  cat > .env <<EOF
SERVER_NAME=WatchParty
DATA_PATH=/srv/watchparty
JWT_SECRET=$(rand 32)
TURN_SECRET=$(rand 24)
INVITE_CODE=$(rand 5)
PUBLIC_IP=${PUBLIC_IP}
SITE_ADDRESS=:80
TURN_URLS=turn:${PUBLIC_IP}:3478?transport=udp,turn:${PUBLIC_IP}:3478?transport=tcp
TURN_REALM=watchparty
KEEP_ORIGINALS=false
TRANSCODE_MAX_HEIGHT=1080
TRANSCODE_PRESET=veryfast
MAX_UPLOAD_GB=50
EOF
  chmod 600 .env
fi

setenv() { # setenv KEY VALUE
  if grep -q "^$1=" .env; then sed -i "s|^$1=.*|$1=$2|" .env; else echo "$1=$2" >> .env; fi
}
setenv PUBLIC_IP "$PUBLIC_IP"
if [[ -n "$DOMAIN" ]]; then
  setenv SITE_ADDRESS "$DOMAIN"
  setenv TURN_URLS "turn:${DOMAIN}:3478?transport=udp,turn:${DOMAIN}:3478?transport=tcp"
fi
if $WITH_JELLYFIN && [[ -n "$DOMAIN" ]]; then
  setenv JELLYFIN_ADDRESS "jellyfin.${DOMAIN}"
  setenv JELLYFIN_PUBLIC_URL "https://jellyfin.${DOMAIN}"
fi

set -a; . ./.env; set +a

# ------------------------------------------------------------------ folders
say "Preparing ${DATA_PATH}"
mkdir -p "$DATA_PATH"/{data,media/library,inbox,movies,jellyfin/config,jellyfin/cache}
chown -R 1000:1000 "$DATA_PATH"

# ------------------------------------------------------------------ firewall
if command -v ufw >/dev/null 2>&1; then
  say "Opening firewall ports (ufw)"
  ufw allow OpenSSH >/dev/null
  ufw allow 80/tcp >/dev/null
  ufw allow 443/tcp >/dev/null
  ufw allow 443/udp >/dev/null
  ufw allow 3478/tcp >/dev/null
  ufw allow 3478/udp >/dev/null
  ufw allow 49160:49250/udp >/dev/null
  $WITH_JELLYFIN && ufw allow 8096/tcp >/dev/null
  ufw --force enable >/dev/null
fi

# ------------------------------------------------------------------ launch
say "Building and starting containers"
PROFILES=()
$WITH_JELLYFIN && PROFILES=(--profile jellyfin)
docker compose "${PROFILES[@]}" up -d --build

ADDRESS="http://${PUBLIC_IP}"
[[ -n "$DOMAIN" ]] && ADDRESS="https://${DOMAIN}"

for _ in $(seq 1 30); do
  curl -fsS "http://127.0.0.1/api/health" -H "Host: ${DOMAIN:-localhost}" >/dev/null 2>&1 && break
  sleep 2
done

cat <<EOF

────────────────────────────────────────────────────────────
  🎬  WatchParty is running

  Server address : ${ADDRESS}
  Setup code     : ${INVITE_CODE}   (first account only)
$( $WITH_JELLYFIN && echo "  Jellyfin       : ${JELLYFIN_PUBLIC_URL:-http://${PUBLIC_IP}:8096}  (finish setup in the browser)" )

  1. Open the server's address in a browser → Create account with
     the setup code. The first account becomes the admin.
  2. Send friends the address: they make a free account or join as
     a guest (Settings → Invite friends → "Invite message").
  3. Big files: copy them into ${DATA_PATH}/inbox and they are
     imported automatically.

  Logs   : cd ${HERE} && docker compose logs -f app
  Update : git pull && sudo ./install.sh ${DOMAIN}
────────────────────────────────────────────────────────────
EOF
