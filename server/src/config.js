import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const env = process.env;

const dataDir = path.resolve(env.DATA_DIR || './data');
const mediaDir = path.resolve(env.MEDIA_DIR || path.join(dataDir, 'media'));

fs.mkdirSync(dataDir, { recursive: true });
fs.mkdirSync(mediaDir, { recursive: true });

/**
 * Read a secret from the environment, or generate one and persist it in the
 * data directory so restarts keep issued tokens valid.
 */
function persistentSecret(name, envValue) {
  if (envValue) return envValue;
  const file = path.join(dataDir, `.${name}`);
  if (fs.existsSync(file)) return fs.readFileSync(file, 'utf8').trim();
  const value = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(file, value, { mode: 0o600 });
  return value;
}

function list(value) {
  return (value || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Addresses on the local network (Wi-Fi / Ethernet) where this server can be
 * reached. Apps on the same network upload straight to these, at LAN speed.
 * LAN_URLS=auto (default) reads the network interfaces; this sees the real
 * LAN address when the container uses host networking.
 */
function lanUrls(port) {
  const setting = (env.LAN_URLS ?? 'auto').trim();
  if (setting && setting !== 'auto') return list(setting);
  if (!setting) return [];
  const urls = [];
  for (const [name, addrs] of Object.entries(os.networkInterfaces())) {
    if (/^(docker|br-|veth|virbr|tailscale|utun|lo|zt|tun|wg)/i.test(name)) continue;
    for (const a of addrs || []) {
      if (a.family !== 'IPv4' || a.internal) continue;
      const [x, y] = a.address.split('.').map(Number);
      const isPrivate = x === 10 || (x === 192 && y === 168) || (x === 172 && y >= 16 && y <= 31);
      if (isPrivate) urls.push(`http://${a.address}:${port}`);
    }
  }
  return urls;
}

const here = path.dirname(fileURLToPath(import.meta.url));

export const config = {
  serverName: env.SERVER_NAME || 'WatchParty',
  port: Number(env.PORT || 4000),
  host: env.HOST || '0.0.0.0',
  dataDir,
  mediaDir,
  uploadsDir: path.join(dataDir, 'uploads'),
  inboxDir: path.resolve(env.INBOX_DIR || path.join(dataDir, 'inbox')),
  libraryDir: path.join(mediaDir, 'library'),
  cacheDir: path.join(dataDir, 'cache'),

  // Shared folder: an existing folder of videos (e.g. a downloads folder) that
  // becomes part of the library. Files are streamed in place, never moved or
  // converted, and new uploads are saved into it.
  sharedDir: env.SHARED_DIR ? path.resolve(env.SHARED_DIR) : null,
  sharedScanSeconds: Number(env.SHARED_SCAN_SECONDS || 60),
  maxLiveTranscodes: Number(env.MAX_LIVE_TRANSCODES || 3),
  dbFile: path.join(dataDir, 'watchparty.db'),

  jwtSecret: persistentSecret('jwt-secret', env.JWT_SECRET),
  tokenTtl: env.TOKEN_TTL || '30d',

  // Registration requires this code. Generated (and logged) when not set.
  inviteCode: persistentSecret('invite-code', env.INVITE_CODE).slice(0, 32),

  // Media processing
  ffmpeg: env.FFMPEG_PATH || 'ffmpeg',
  ffprobe: env.FFPROBE_PATH || 'ffprobe',
  keepOriginals: env.KEEP_ORIGINALS === 'true',
  maxHeight: Number(env.TRANSCODE_MAX_HEIGHT || 1080),
  transcodePreset: env.TRANSCODE_PRESET || 'veryfast',
  maxUploadBytes: Number(env.MAX_UPLOAD_GB || 50) * 1024 ** 3,
  maxChunkBytes: 100 * 1024 * 1024,

  // Guests: anyone with a room link can join that room with just a name.
  allowGuests: env.ALLOW_GUESTS !== 'false',
  // The address friends outside your network use (e.g. https://watch.example.com).
  // Invite links use it even when you yourself are connected over Wi-Fi.
  publicUrl: (env.PUBLIC_URL || '').trim().replace(/\/+$/, ''),
  guestTokenTtl: '7d',

  // The website (web/ at the top of the repository).
  webDir: path.resolve(env.WEB_DIR || path.join(here, '..', '..', 'web')),
  // The Netflix helper extension's files (server/extension/).
  extensionDir: path.resolve(env.EXTENSION_DIR || path.join(here, '..', 'extension')),

  get lanUrls() {
    return lanUrls(this.port);
  },

  // WebRTC (voice). STUN is always offered; TURN when configured.
  stunUrls: list(env.STUN_URLS || 'stun:stun.l.google.com:19302,stun:stun1.l.google.com:19302'),
  turnUrls: list(env.TURN_URLS),
  turnSecret: env.TURN_SECRET || '',
  turnTtlSeconds: 12 * 3600,
};

// With a shared folder, uploads are staged inside it so finishing an upload
// is an instant rename, not a copy between disks.
if (config.sharedDir) config.uploadsDir = path.join(config.sharedDir, '.watchparty-uploads');

for (const dir of [config.uploadsDir, config.inboxDir, config.libraryDir, config.cacheDir]) {
  fs.mkdirSync(dir, { recursive: true });
}
