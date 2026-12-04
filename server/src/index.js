import express from 'express';
import http from 'node:http';
import cors from 'cors';
import { Server } from 'socket.io';
import { config } from './config.js';
import { db } from './db.js';
import { authRouter } from './auth.js';
import { mediaRouter, uploadRouter, cleanStaleUploads } from './routes/media.js';
import { attachRealtime, roomsRouter } from './realtime.js';
import { resumePending, watchInbox } from './media/processor.js';

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', true);

// The desktop app runs from file://, so allow any origin. Auth is by bearer
// token (never cookies), which makes this safe.
app.use(cors({ exposedHeaders: ['Content-Range', 'Accept-Ranges', 'Content-Length'] }));
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  next();
});

app.get('/api/health', (req, res) => res.json({ ok: true }));
app.get('/api/info', (req, res) => {
  res.json({ name: config.serverName, version: '1.0.0', registration: 'invite' });
});

app.use('/api/auth', express.json({ limit: '64kb' }), authRouter);
app.use('/api/rooms', express.json({ limit: '64kb' }), roomsRouter);
app.use('/api/media', express.json({ limit: '64kb' }), mediaRouter);
app.use('/api/uploads', uploadRouter);

app.get('/', (req, res) => {
  res.type('html').send(`<!doctype html><meta charset="utf-8"><title>${config.serverName}</title>
<style>body{font:16px system-ui;background:#0b0b10;color:#e7e7ee;display:grid;place-items:center;height:100vh;margin:0}
main{max-width:520px;text-align:center}code{background:#1b1b24;padding:2px 6px;border-radius:6px}</style>
<main><h1>🎬 ${config.serverName} server is running</h1>
<p>Open the WatchParty desktop app and use this address as the server:</p>
<p><code>${req.protocol}://${req.get('host')}</code></p></main>`);
});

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
watchInbox();
cleanStaleUploads();
setInterval(cleanStaleUploads, 6 * 3600 * 1000).unref();

server.listen(config.port, config.host, () => {
  const users = db.prepare('SELECT COUNT(*) AS n FROM users').get().n;
  console.log(`[watchparty] ${config.serverName} listening on http://${config.host}:${config.port}`);
  console.log(`[watchparty] data: ${config.dataDir}`);
  if (users === 0) console.log(`[watchparty] no accounts yet — the first person to register becomes admin. Invite code: ${config.inviteCode}`);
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
