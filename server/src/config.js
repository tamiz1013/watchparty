import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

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

export const config = {
  serverName: env.SERVER_NAME || 'WatchParty',
  port: Number(env.PORT || 4000),
  host: env.HOST || '0.0.0.0',
  dataDir,
  mediaDir,
  uploadsDir: path.join(dataDir, 'uploads'),
  inboxDir: path.resolve(env.INBOX_DIR || path.join(dataDir, 'inbox')),
  libraryDir: path.join(mediaDir, 'library'),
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

  // WebRTC (voice). STUN is always offered; TURN when configured.
  stunUrls: list(env.STUN_URLS || 'stun:stun.l.google.com:19302,stun:stun1.l.google.com:19302'),
  turnUrls: list(env.TURN_URLS),
  turnSecret: env.TURN_SECRET || '',
  turnTtlSeconds: 12 * 3600,
};

for (const dir of [config.uploadsDir, config.inboxDir, config.libraryDir]) {
  fs.mkdirSync(dir, { recursive: true });
}
