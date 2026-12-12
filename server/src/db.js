import Database from 'better-sqlite3';
import crypto from 'node:crypto';
import { config } from './config.js';

export const db = new Database(config.dbFile);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id            TEXT PRIMARY KEY,
  username      TEXT NOT NULL UNIQUE COLLATE NOCASE,
  display_name  TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  color         TEXT NOT NULL,
  is_admin      INTEGER NOT NULL DEFAULT 0,
  created_at    INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS rooms (
  id         TEXT PRIMARY KEY,
  name       TEXT NOT NULL,
  created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  playback   TEXT,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS messages (
  id         TEXT PRIMARY KEY,
  room_id    TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  user_id    TEXT REFERENCES users(id) ON DELETE SET NULL,
  kind       TEXT NOT NULL DEFAULT 'text',
  body       TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_messages_room ON messages(room_id, created_at);

CREATE TABLE IF NOT EXISTS media (
  id            TEXT PRIMARY KEY,
  title         TEXT NOT NULL,
  uploader_id   TEXT REFERENCES users(id) ON DELETE SET NULL,
  status        TEXT NOT NULL,          -- queued | processing | ready | failed
  progress      REAL NOT NULL DEFAULT 0,
  original_name TEXT,
  size          INTEGER,
  duration      REAL,
  width         INTEGER,
  height        INTEGER,
  dir           TEXT,                   -- folder inside the library
  source_file   TEXT,                   -- absolute path to the uploaded original
  video_file    TEXT,                   -- file name inside dir
  thumb_file    TEXT,
  subtitle_file TEXT,
  error         TEXT,
  created_at    INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS uploads (
  id         TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  filename   TEXT NOT NULL,
  title      TEXT NOT NULL,
  size       INTEGER NOT NULL,
  received   INTEGER NOT NULL DEFAULT 0,
  media_id   TEXT,
  created_at INTEGER NOT NULL
);
`);

db.exec(`
CREATE TABLE IF NOT EXISTS folders (
  id         TEXT PRIMARY KEY,
  name       TEXT NOT NULL,
  parent_id  TEXT REFERENCES folders(id) ON DELETE CASCADE,
  created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at INTEGER NOT NULL
);
`);

// Additive migrations for databases created by earlier versions.
function addColumn(table, column, ddl) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
  if (!cols.includes(column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
}
addColumn('users', 'is_guest', 'is_guest INTEGER NOT NULL DEFAULT 0');
addColumn('users', 'guest_room', 'guest_room TEXT');
addColumn('media', 'folder_id', 'folder_id TEXT REFERENCES folders(id) ON DELETE SET NULL');
addColumn('uploads', 'folder_id', 'folder_id TEXT');
// Videos that live in the shared folder (streamed in place, never converted).
addColumn('media', 'ext_path', 'ext_path TEXT');
addColumn('media', 'ext_info', 'ext_info TEXT');
addColumn('media', 'ext_mtime', 'ext_mtime INTEGER');
addColumn('media', 'hidden', 'hidden INTEGER NOT NULL DEFAULT 0');
addColumn('folders', 'ext_dir', 'ext_dir TEXT');
addColumn('folders', 'auto_name', 'auto_name TEXT'); // name we picked; renamed by hand once it differs
db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_media_ext_path ON media(ext_path) WHERE ext_path IS NOT NULL');
// Videos played from a link (an HTTP/FTP-style server), see media/links.js.
addColumn('media', 'ext_url', 'ext_url TEXT');
db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_media_ext_url ON media(ext_url) WHERE ext_url IS NOT NULL');
// Public rooms are open to everyone signed in; private ones to the people invited.
addColumn('rooms', 'is_private', 'is_private INTEGER NOT NULL DEFAULT 0');
addColumn('users', 'last_seen', 'last_seen INTEGER');
// Moderators look after the library: upload, rename, move and delete videos.
addColumn('users', 'is_moderator', 'is_moderator INTEGER NOT NULL DEFAULT 0');
db.exec(`
CREATE TABLE IF NOT EXISTS room_invites (
  room_id    TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  invited_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (room_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_room_invites_user ON room_invites(user_id);
`);

export function newId(bytes = 9) {
  return crypto.randomBytes(bytes).toString('base64url');
}

const COLORS = ['#f97316', '#eab308', '#22c55e', '#14b8a6', '#06b6d4', '#3b82f6', '#8b5cf6', '#d946ef', '#ec4899', '#ef4444'];
export function pickColor(seed) {
  let h = 0;
  for (const c of seed) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return COLORS[h % COLORS.length];
}

/** Admins and moderators: the only people who may change the library. */
export function isStaff(row) {
  return !!row && !row.is_guest && !!(row.is_admin || row.is_moderator);
}

export function publicUser(row) {
  if (!row) return null;
  return {
    id: row.id,
    username: row.username,
    displayName: row.display_name,
    color: row.color,
    isAdmin: !!row.is_admin,
    isModerator: !row.is_admin && !row.is_guest && !!row.is_moderator,
    isGuest: !!row.is_guest,
    canManageLibrary: isStaff(row),
    guestRoom: row.guest_room || null,
  };
}
