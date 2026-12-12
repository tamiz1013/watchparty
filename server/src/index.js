import express from 'express';
import http from 'node:http';
import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import { createRequire } from 'node:module';
import cors from 'cors';
import { Server } from 'socket.io';
import { config } from './config.js';
import { db } from './db.js';
import { authRouter, needsSetup } from './auth.js';
import { mediaRouter, uploadRouter, folderRouter, cleanStaleUploads } from './routes/media.js';
import { attachRealtime, roomsRouter, usersRouter } from './realtime.js';
import { resumePending, watchInbox } from './media/processor.js';
import { importInboxToShared, sharedEnabled, startSharedSync } from './media/shared.js';
import { helperAvailable, helperZip } from './extension.js';
import { internalLinkRoute } from './media/links.js';

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', true);

// Any origin is allowed: auth is by bearer token (never cookies), which makes
// this safe.
app.use(cors({ exposedHeaders: ['Content-Range', 'Accept-Ranges', 'Content-Length'] }));
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  next();
});

app.get('/api/health', (req, res) => res.json({ ok: true }));
const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
app.get('/api/info', (req, res) => {
  res.json({
    name: config.serverName,
    version: pkg.version,
    registration: 'open',
    needsSetup: needsSetup(),
    guests: config.allowGuests,
    sharedFolder: !!config.sharedDir,
    publicUrl: config.publicUrl || null,
    // Addresses on the server's own network: apps there upload at LAN speed.
    lanUrls: config.lanUrls,
  });
});

// What a guest link shows before joining: just the room's name.
app.get('/api/public/rooms/:id', (req, res) => {
  const row = db.prepare('SELECT id, name FROM rooms WHERE id = ?').get(req.params.id);
  if (!row) return res.status(404).json({ error: 'This room does not exist (any more)' });
  res.json({ id: row.id, name: row.name, guests: config.allowGuests });
});

app.use('/api/auth', express.json({ limit: '64kb' }), authRouter);
app.use('/api/rooms', express.json({ limit: '64kb' }), roomsRouter);
app.use('/api/users', express.json({ limit: '64kb' }), usersRouter);
app.use('/api/media', express.json({ limit: '64kb' }), mediaRouter);
app.use('/api/folders', express.json({ limit: '64kb' }), folderRouter);
app.use('/api/uploads', uploadRouter);
app.use('/api', (req, res) => res.status(404).json({ error: 'Not found' }));

/*
 * The website (web/), served from here.
 * Open http(s)://<server>/ in any browser, or a guest link /join/<room>.
 */
const require = createRequire(import.meta.url);
let socketIoEsm = null;
try {
  socketIoEsm = path.join(path.dirname(require.resolve('socket.io-client/package.json')), 'dist', 'socket.io.esm.min.js');
} catch {
  try {
    socketIoEsm = path.join(path.dirname(require.resolve('socket.io/package.json')), 'client-dist', 'socket.io.esm.min.js');
  } catch {
    /* web client unavailable */
  }
}
/** A short fingerprint of everything in web/: it changes when any file does. */
function webBuildId(dir) {
  const hash = crypto.createHash('sha1');
  const walk = (d) => {
    for (const name of fs.readdirSync(d).sort()) {
      const full = path.join(d, name);
      const st = fs.statSync(full);
      if (st.isDirectory()) walk(full);
      else hash.update(`${path.relative(dir, full)}\0`).update(fs.readFileSync(full));
    }
  };
  walk(dir);
  return hash.digest('hex').slice(0, 10);
}
// ffmpeg reading a video link that a viewer's browser relays (secret-guarded).
app.get('/internal/link/:id', internalLinkRoute);

// The Netflix helper extension, made for this site's address.
if (helperAvailable()) {
  app.get('/netflix-helper.zip', (req, res) => {
    res.set({ 'Content-Type': 'application/zip', 'Content-Disposition': 'attachment; filename="watchparty-netflix.zip"', 'Cache-Control': 'no-store' });
    res.send(helperZip(req));
  });
}
const webIndex = path.join(config.webDir, 'index.html');
const hasWeb = fs.existsSync(webIndex);
if (socketIoEsm && fs.existsSync(socketIoEsm)) {
  app.get('/node_modules/socket.io-client/dist/socket.io.esm.min.js', (req, res) => res.sendFile(socketIoEsm, { maxAge: '1d' }));
}
if (hasWeb) {
  // The page loads its code from /b/<build>/..., a path that changes whenever
  // a file in web/ changes. Caches (Cloudflare keeps /js for hours, phones
  // keep it longer) can then hold it for good, and every deploy reaches every
  // device on its next page load.
  const build = webBuildId(config.webDir);
  app.use(`/b/${build}`, express.static(config.webDir, { index: false, maxAge: '365d', immutable: true }));
  app.use('/b/:other', (req, res) => res.redirect(302, req.originalUrl.replace(/^\/b\/[^/]+/, '')));
  app.use(express.static(config.webDir, { index: false, maxAge: 0 }));
  // Deep paths (/join/<room>) need a base so relative asset URLs still resolve.
  const page = () =>
    fs
      .readFileSync(webIndex, 'utf8')
      .replace('<head>', '<head>\n    <base href="/" />')
      .replace('href="/styles.css"', `href="/b/${build}/styles.css"`)
      .replace('src="/js/app.js"', `src="/b/${build}/js/app.js"`);
  app.get(['/', '/join/:roomId', '/room/:roomId', '/watch/:mediaId'], (req, res) => res.type('html').set('Cache-Control', 'no-cache').send(page()));
} else {
  app.get('/', (req, res) => res.type('text').send(`${config.serverName} server is running. The website files (web/) were not found.`));
}

app.use((err, req, res, _next) => {
  console.error('[http]', err);
  if (!res.headersSent) res.status(err.status || 500).json({ error: err.expose ? err.message : 'Something went wrong on the server' });
});

const server = http.createServer(app);
server.requestTimeout = 0; // long uploads and streams
server.headersTimeout = 65_000;
server.keepAliveTimeout = 61_000;

const io = new Server(server, {
  cors: { origin: true },
  pingInterval: 10_000,
  pingTimeout: 20_000,
  maxHttpBufferSize: 1e6,
});
attachRealtime(io);

resumePending();
startSharedSync();
watchInbox(sharedEnabled() ? { onFile: (file, parts, name) => importInboxToShared(file, parts, name) } : undefined);
cleanStaleUploads();
setInterval(cleanStaleUploads, 6 * 3600 * 1000).unref();

server.listen(config.port, config.host, () => {
  const users = db.prepare('SELECT COUNT(*) AS n FROM users').get().n;
  console.log(`[watchparty] ${config.serverName} listening on http://${config.host}:${config.port}`);
  console.log(`[watchparty] data: ${config.dataDir}`);
  console.log(`[watchparty] web app: ${hasWeb ? 'enabled' : 'not found at ' + config.webDir}`);
  if (config.lanUrls.length) console.log(`[watchparty] local network: ${config.lanUrls.join(', ')}`);
  if (users === 0) console.log(`[watchparty] no accounts yet — the first account becomes admin and needs the setup code: ${config.inviteCode}`);
  if (!config.turnUrls.length) console.log('[watchparty] TURN not configured: voice may fail for friends behind strict NAT');
});

const shutdown = () => {
  io.close();
  server.close(() => {
    db.close();
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 3000).unref();
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
