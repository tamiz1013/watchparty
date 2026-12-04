#!/usr/bin/env bash
# Deploy / update WatchParty on the home server, from your Mac.
#
#   npm run deploy             # uses deploy/home.env (git-ignored), e.g.:
#                                  TARGET=me@100.64.0.10
#                                  DIR=apps/watchparty
#                                  SHARED_PATH=/home/me/media/downloads   (optional)
#                                  PUBLIC_HOST=watch.example.com          (optional, with TUNNEL=)
#                                  TUNNEL=my-tunnel   an existing Cloudflare tunnel whose
#                                                     DNS record points PUBLIC_HOST at it
#   TARGET=me@host DIR=apps/watchparty bash deploy/deploy-home.sh
#
# Touches only $DIR on the server: copies the code, creates .env with fresh
# secrets the first time (kept on later runs), builds and (re)starts the one
# "watchparty" container on port 4000. Other sites and containers are untouched.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
[[ -f "$ROOT/deploy/home.env" ]] && . "$ROOT/deploy/home.env"
TARGET="${TARGET:?Set TARGET=user@host in deploy/home.env}"
DIR="${DIR:-watchparty}"                # relative to the remote home folder

echo "▸ Copying code to ${TARGET}:~/${DIR}"
ssh "$TARGET" "mkdir -p ~/${DIR}"
# From desktop/ only the UI is needed (it is also the browser version).
rsync -az --delete \
  --include 'desktop/' --include 'desktop/src/' --include 'desktop/src/renderer/***' --exclude 'desktop/**' \
  --exclude node_modules --exclude 'server/data/' \
  --exclude 'deploy/.env' --exclude 'deploy/home.env' --exclude 'deploy/data/' --exclude .git --exclude .DS_Store \
  "$ROOT/" "${TARGET}:~/${DIR}/"

echo "▸ Building and starting the container"
ssh "$TARGET" "DIR=${DIR} SHARED_PATH='${SHARED_PATH:-}' PUBLIC_HOST='${PUBLIC_HOST:-}' TUNNEL='${TUNNEL:-}' bash -s" <<'REMOTE'
set -euo pipefail
cd ~/"$DIR"/deploy
if [[ ! -f .env ]]; then
  umask 077
  cat > .env <<EOF
SERVER_NAME=WatchParty
DATA_PATH=./data
PORT=4000
JWT_SECRET=$(openssl rand -hex 32)
INVITE_CODE=$(openssl rand -hex 5)
KEEP_ORIGINALS=false
TRANSCODE_MAX_HEIGHT=1080
TRANSCODE_PRESET=veryfast
MAX_UPLOAD_GB=20
EOF
  echo "  created deploy/.env with new secrets"
fi
if [[ -n "${SHARED_PATH:-}" ]]; then
  # Folder of existing videos to mirror into the library (kept in .env).
  [[ -d "$SHARED_PATH" ]] || { echo "  SHARED_PATH $SHARED_PATH does not exist"; exit 1; }
  if grep -q '^SHARED_PATH=' .env; then sed -i "s#^SHARED_PATH=.*#SHARED_PATH=${SHARED_PATH}#" .env; else echo "SHARED_PATH=${SHARED_PATH}" >> .env; fi
fi
mkdir -p data/data data/media/library data/inbox data/shared
setenv() { if grep -q "^$1=" .env; then sed -i "s#^$1=.*#$1=$2#" .env; else echo "$1=$2" >> .env; fi; }
if [[ -n "${PUBLIC_HOST:-}" ]]; then
  # Public address through a tunnel run by our own container: only this
  # hostname (and www.) reaches WatchParty, everything else gets a 404.
  if ! grep -q '^TUNNEL_TOKEN=.' .env; then
    [[ -n "${TUNNEL:-}" ]] || { echo "  PUBLIC_HOST needs TUNNEL=<cloudflare tunnel name> in home.env"; exit 1; }
    TOKEN=$(cloudflared tunnel token "$TUNNEL" 2>/dev/null | tail -1)
    [[ -n "$TOKEN" ]] || { echo "  could not get a token for tunnel $TUNNEL (is cloudflared logged in?)"; exit 1; }
    setenv TUNNEL_TOKEN "$TOKEN"
    echo "  tunnel token saved in deploy/.env"
  fi
  setenv PUBLIC_URL "https://${PUBLIC_HOST}"
  setenv COMPOSE_PROFILES tunnel
  mkdir -p data/tunnel
  cat > data/tunnel/config.yml <<CFG
# Written by deploy-home.sh: set PUBLIC_HOST in home.env instead of editing this.
metrics: 127.0.0.1:20259
ingress:
  - hostname: ${PUBLIC_HOST}
    service: http://localhost:4000
    originRequest: { connectTimeout: 30s, tcpKeepAlive: 30s, noHappyEyeballs: true }
  - hostname: www.${PUBLIC_HOST}
    service: http://localhost:4000
    originRequest: { connectTimeout: 30s, tcpKeepAlive: 30s, noHappyEyeballs: true }
  - service: http_status:404
CFG
  chmod 644 data/tunnel/config.yml
fi
docker compose -f docker-compose.home.yml up -d --build
for _ in $(seq 1 30); do curl -fsS http://127.0.0.1:4000/api/health >/dev/null 2>&1 && break; sleep 2; done
curl -fsS http://127.0.0.1:4000/api/health >/dev/null && echo "  health: OK" || { echo "  health: FAILED"; docker compose -f docker-compose.home.yml logs --tail 40 app; exit 1; }
TS_IP=$(tailscale ip -4 2>/dev/null | head -1 || true)
LAN=$(curl -fsS http://127.0.0.1:4000/api/info | python3 -c 'import sys,json; print(", ".join(json.load(sys.stdin).get("lanUrls") or []))' 2>/dev/null || true)
echo
echo "────────────────────────────────────────────"
echo " WatchParty is running on the server"
PU=$(grep ^PUBLIC_URL= .env | cut -d= -f2 || true)
[[ -n "$PU" ]] && echo "  Public address  : $PU   (anyone, no Tailscale needed)"
echo "  Tailnet address : http://${TS_IP:-<tailscale-ip>}:4000"
echo "  Same Wi-Fi      : ${LAN:-<none found>}   (browser or app; uploads go at LAN speed)"
echo "  Invite code     : $(grep ^INVITE_CODE= .env | cut -d= -f2)"
SP=$(grep ^SHARED_PATH= .env | cut -d= -f2)
if [[ -n "$SP" ]]; then
  echo "  Library folder  : $SP  (anything in it is in the library; uploads land there)"
else
  echo "  Big files       : copy into ~/$DIR/deploy/data/inbox/  (sub-folders become library folders)"
fi
echo "  Logs            : cd ~/$DIR/deploy && docker compose -f docker-compose.home.yml logs -f"
echo "────────────────────────────────────────────"
REMOTE
