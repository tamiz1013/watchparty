# WatchParty server: Node 22 + ffmpeg for converting uploads, plus the browser
# version of the app (the desktop renderer, served as a website).
# Build from the repository root:  docker build -f server/Dockerfile .
FROM node:22-bookworm-slim AS deps
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ && rm -rf /var/lib/apt/lists/*
COPY server/package.json server/package-lock.json ./
RUN npm ci --omit=dev

FROM node:22-bookworm-slim
ENV NODE_ENV=production \
    PORT=4000 \
    DATA_DIR=/srv/watchparty/data \
    MEDIA_DIR=/srv/watchparty/media \
    INBOX_DIR=/srv/watchparty/inbox \
    WEB_DIR=/app/web
RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg tini ca-certificates \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY server/package.json ./
COPY server/src ./src
COPY desktop/src/renderer ./web
RUN mkdir -p /srv/watchparty/data /srv/watchparty/media /srv/watchparty/inbox && chown -R node:node /srv/watchparty
USER node
EXPOSE 4000
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||4000)+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "src/index.js"]
