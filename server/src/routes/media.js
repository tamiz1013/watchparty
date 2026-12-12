import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Transform } from 'node:stream';
import { config } from '../config.js';
import { db, newId } from '../db.js';
import { requireAuth, requireStaff } from '../auth.js';
import { createMedia, isVideoFile, mediaEvents, srtToVtt, titleFromFilename } from '../media/processor.js';
import { isStreamed, playbackInfo, safeJson, saveUploadToShared, scanShared, seekPoint, serveDirect, serveLive, sharedEnabled, sharedSubtitles } from '../media/shared.js';
import { relayCount, serveLinkDirect } from '../media/links.js';

const listMedia = db.prepare(`
  SELECT m.*, u.display_name AS uploader_name
  FROM media m LEFT JOIN users u ON u.id = m.uploader_id
  WHERE m.hidden = 0
  ORDER BY m.created_at DESC`);
const getMedia = db.prepare(`
  SELECT m.*, u.display_name AS uploader_name
  FROM media m LEFT JOIN users u ON u.id = m.uploader_id
  WHERE m.id = ?`);
const getUpload = db.prepare('SELECT * FROM uploads WHERE id = ?');
const getFolder = db.prepare('SELECT * FROM folders WHERE id = ?');

export function serializeMedia(row) {
  if (!row) return null;
  return {
    id: row.id,
    title: row.title,
    status: row.status,
    progress: row.progress,
    originalName: row.original_name,
    size: row.size,
    duration: row.duration,
    width: row.width,
    height: row.height,
    hasThumb: !!row.thumb_file,
    hasSubtitles: !!row.subtitle_file,
    error: row.error,
    folderId: row.folder_id || null,
    // Videos from the server's shared folder are streamed in place; `play`
    // tells the player which codecs it holds so it can pick how to play it.
    shared: isStreamed(row),
    play: isStreamed(row) ? playbackInfo(row) : null,
    // Played from a link; `relay`: through a viewer's browser (see links.js).
    link: row.ext_url ? { url: row.ext_url, relay: safeJson(row.ext_info).link?.mode === 'relay', relays: relayCount(row.id) } : null,
    uploader: row.uploader_name ? { id: row.uploader_id, displayName: row.uploader_name } : null,
    createdAt: row.created_at,
  };
}

export function getMediaById(id) {
  return serializeMedia(getMedia.get(id));
}

function mediaPath(row, file) {
  const dir = path.resolve(config.libraryDir, row.dir);
  const full = path.resolve(dir, file);
  if (!full.startsWith(dir + path.sep)) throw new Error('Bad path');
  return full;
}

export const mediaRouter = express.Router();
mediaRouter.use(requireAuth);

mediaRouter.get('/', (req, res) => {
  res.json({ items: listMedia.all().map(serializeMedia) });
});

mediaRouter.get('/:id', (req, res) => {
  const row = getMedia.get(req.params.id);
  if (!row) return res.status(404).json({ error: 'Not found' });
  res.json({ item: serializeMedia(row) });
});

mediaRouter.patch('/:id', requireStaff, (req, res) => {
  const row = getMedia.get(req.params.id);
  if (!row) return res.status(404).json({ error: 'Not found' });
  const body = req.body || {};
  if (body.title !== undefined) {
    const title = String(body.title || '').trim().slice(0, 120);
    if (!title) return res.status(400).json({ error: 'Title cannot be empty' });
    db.prepare('UPDATE media SET title = ? WHERE id = ?').run(title, row.id);
  }
  if (body.folderId !== undefined) {
    const folderId = body.folderId || null;
    if (folderId && !getFolder.get(folderId)) return res.status(400).json({ error: 'That folder no longer exists' });
    db.prepare('UPDATE media SET folder_id = ? WHERE id = ?').run(folderId, row.id);
  }
  mediaEvents.emit('changed', row.id);
  res.json({ item: getMediaById(row.id) });
});

mediaRouter.delete('/:id', requireStaff, (req, res) => {
  const row = getMedia.get(req.params.id);
  if (!row) return res.status(404).json({ error: 'Not found' });
  if (row.ext_path) {
    // Shared-folder videos are only taken out of the library; the file stays.
    db.prepare('UPDATE media SET hidden = 1 WHERE id = ?').run(row.id);
    fs.rmSync(path.join(config.cacheDir, 'thumbs', `${row.id}.jpg`), { force: true });
    mediaEvents.emit('deleted', row.id);
    return res.status(204).end();
  }
  if (row.status === 'processing') return res.status(409).json({ error: 'Wait until processing finishes' });
  if (row.dir) fs.rmSync(path.join(config.libraryDir, row.dir), { recursive: true, force: true });
  if (row.source_file) fs.rmSync(row.source_file, { force: true });
  db.prepare('DELETE FROM media WHERE id = ?').run(row.id);
  mediaEvents.emit('deleted', row.id);
  res.status(204).end();
});

// Streaming: res.sendFile handles Range requests, so seeking is instant.
mediaRouter.post('/rescan', requireStaff, async (req, res) => {
  if (!sharedEnabled()) return res.json({ added: 0, removed: 0, total: 0, enabled: false });
  res.json({ ...(await scanShared()), enabled: true });
});

mediaRouter.get('/:id/stream', (req, res) => {
  const row = getMedia.get(req.params.id);
  if (!row || row.status !== 'ready') return res.status(404).json({ error: 'Not ready' });
  if (row.ext_url) return serveLinkDirect(req, res, row).catch(() => res.destroy());
  if (row.ext_path) return serveDirect(req, res, row);
  res.sendFile(mediaPath(row, row.video_file), { headers: { 'Cache-Control': 'private, max-age=3600' } });
});

// Shared-folder videos the device cannot play as-is: repackaged or converted live.
mediaRouter.get('/:id/seekpoint', async (req, res) => {
  const row = getMedia.get(req.params.id);
  if (!isStreamed(row) || row.status !== 'ready') return res.status(404).json({ error: 'Not ready' });
  try {
    res.json({ start: await seekPoint(row, req.query.t, req.query.mode) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

mediaRouter.get('/:id/live', (req, res, next) => {
  const row = getMedia.get(req.params.id);
  if (!isStreamed(row) || row.status !== 'ready') return res.status(404).json({ error: 'Not ready' });
  serveLive(req, res, row).catch(next);
});

mediaRouter.get('/:id/thumb', (req, res) => {
  const row = getMedia.get(req.params.id);
  if (!row?.thumb_file) return res.status(404).end();
  if (isStreamed(row)) return res.sendFile(path.join(config.cacheDir, 'thumbs', `${row.id}.jpg`), { headers: { 'Cache-Control': 'private, max-age=86400' } });
  res.sendFile(mediaPath(row, row.thumb_file), { headers: { 'Cache-Control': 'private, max-age=86400' } });
});

mediaRouter.get('/:id/subtitles', async (req, res) => {
  const row = getMedia.get(req.params.id);
  if (!row?.subtitle_file && !(req.query.s && isStreamed(row))) return res.status(404).end();
  if (row.ext_path) {
    try {
      const vtt = await sharedSubtitles(row, req.query.s);
      return vtt ? res.type('text/vtt').send(vtt) : res.status(404).end();
    } catch {
      return res.status(404).end();
    }
  }
  res.type('text/vtt').sendFile(mediaPath(row, row.subtitle_file));
});

// Upload a .srt or .vtt file as the subtitle track.
mediaRouter.put('/:id/subtitles', requireStaff, express.text({ type: () => true, limit: '5mb' }), (req, res) => {
  const row = getMedia.get(req.params.id);
  if (!row?.dir && !row?.ext_path) return res.status(404).json({ error: 'Not found' });
  const text = typeof req.body === 'string' ? req.body : '';
  if (!text.includes('-->')) return res.status(400).json({ error: 'That does not look like an SRT or VTT file' });
  if (row.ext_path) {
    fs.writeFileSync(path.join(config.cacheDir, 'subs', `${row.id}.vtt`), srtToVtt(text));
    db.prepare("UPDATE media SET subtitle_file = 'shared', ext_info = ? WHERE id = ?").run(JSON.stringify({ ...safeJson(row.ext_info), sub: { cached: true } }), row.id);
    mediaEvents.emit('changed', row.id);
    return res.json({ item: getMediaById(row.id) });
  }
  const file = 'subtitles.vtt';
  fs.mkdirSync(path.join(config.libraryDir, row.dir), { recursive: true });
  fs.writeFileSync(mediaPath(row, file), srtToVtt(text));
  db.prepare('UPDATE media SET subtitle_file = ? WHERE id = ?').run(file, row.id);
  mediaEvents.emit('changed', row.id);
  res.json({ item: getMediaById(row.id) });
});

/*
 * Resumable uploads (tus-style, without the dependency):
 *   POST  /api/uploads              { filename, size, title? }  -> { id, received }
 *   GET   /api/uploads/:id                                       -> { id, received, size }
 *   PATCH /api/uploads/:id   Upload-Offset: n   <raw bytes>      -> { received, mediaId? }
 * A dropped connection loses at most one chunk; the client asks for the
 * offset and carries on. Movies of many GB upload fine over flaky Wi-Fi.
 */
export const uploadRouter = express.Router();
uploadRouter.use(requireAuth, requireStaff);

const uploadFile = (id) => path.join(config.uploadsDir, `${id}.part`);

uploadRouter.post('/', express.json(), (req, res) => {
  const { filename, size, title, folderId } = req.body || {};
  if (folderId && !getFolder.get(String(folderId))) return res.status(400).json({ error: 'That folder no longer exists' });
  const bytes = Number(size);
  if (!filename || !isVideoFile(String(filename))) {
    return res.status(400).json({ error: 'Pick a video file (mp4, mkv, mov, avi, webm…)' });
  }
  if (!Number.isInteger(bytes) || bytes <= 0) return res.status(400).json({ error: 'Missing file size' });
  if (bytes > config.maxUploadBytes) return res.status(413).json({ error: 'File is larger than the server allows' });
  const id = newId();
  const row = {
    id,
    user_id: req.user.id,
    filename: path.basename(String(filename)).slice(0, 255),
    title: String(title || '').trim().slice(0, 120) || titleFromFilename(String(filename)),
    size: bytes,
    received: 0,
    folder_id: folderId ? String(folderId) : null,
    created_at: Date.now(),
  };
  db.prepare(
    'INSERT INTO uploads (id, user_id, filename, title, size, received, folder_id, created_at) VALUES (@id, @user_id, @filename, @title, @size, @received, @folder_id, @created_at)'
  ).run(row);
  fs.writeFileSync(uploadFile(id), '');
  res.status(201).json({ id, received: 0, size: bytes });
});

uploadRouter.get('/:id', (req, res) => {
  const row = getUpload.get(req.params.id);
  if (!row || row.user_id !== req.user.id) return res.status(404).json({ error: 'Upload not found' });
  res.json({ id: row.id, received: row.received, size: row.size, mediaId: row.media_id });
});

uploadRouter.patch('/:id', async (req, res) => {
  const row = getUpload.get(req.params.id);
  if (!row || row.user_id !== req.user.id) return res.status(404).json({ error: 'Upload not found' });
  if (row.media_id) return res.json({ received: row.size, mediaId: row.media_id });

  const file = uploadFile(row.id);
  const onDisk = fs.existsSync(file) ? fs.statSync(file).size : 0;
  const offset = Number(req.headers['upload-offset']);
  if (offset !== onDisk) return res.status(409).json({ error: 'Offset mismatch', received: onDisk });

  let written = 0;
  const limit = Math.min(config.maxChunkBytes, row.size - onDisk);
  const counter = new Transform({
    transform(chunk, _enc, cb) {
      written += chunk.length;
      if (written > limit) return cb(new Error('Chunk too large'));
      cb(null, chunk);
    },
  });
  try {
    await pipeline(req, counter, fs.createWriteStream(file, { flags: 'a' }));
  } catch (err) {
    // Keep whatever arrived intact; the client resumes from the new offset.
    const received = fs.statSync(file).size;
    db.prepare('UPDATE uploads SET received = ? WHERE id = ?').run(received, row.id);
    if (err.message === 'Chunk too large') {
      fs.truncateSync(file, onDisk);
      db.prepare('UPDATE uploads SET received = ? WHERE id = ?').run(onDisk, row.id);
      return res.status(413).json({ error: err.message, received: onDisk });
    }
    return res.status(400).json({ error: 'Upload interrupted', received });
  }

  const received = fs.statSync(file).size;
  db.prepare('UPDATE uploads SET received = ? WHERE id = ?').run(received, row.id);
  if (received < row.size) return res.json({ received });

  // Complete: hand it over to the processor.
  const staged = path.join(config.uploadsDir, `${row.id}${path.extname(row.filename).toLowerCase()}`);
  fs.renameSync(file, staged);
  const folderId = row.folder_id && getFolder.get(row.folder_id) ? row.folder_id : null;
  const mediaId = sharedEnabled()
    ? saveUploadToShared(staged, { filename: row.filename, title: row.title, folderId, uploaderId: req.user.id })
    : createMedia({ title: row.title, sourceFile: staged, originalName: row.filename, uploaderId: req.user.id, folderId });
  db.prepare('UPDATE uploads SET media_id = ? WHERE id = ?').run(mediaId, row.id);
  res.json({ received, mediaId });
});

uploadRouter.delete('/:id', (req, res) => {
  const row = getUpload.get(req.params.id);
  if (!row || row.user_id !== req.user.id) return res.status(404).json({ error: 'Upload not found' });
  if (!row.media_id) fs.rmSync(uploadFile(row.id), { force: true });
  db.prepare('DELETE FROM uploads WHERE id = ?').run(row.id);
  res.status(204).end();
});

/*
 * Folders: a simple tree. Deleting a folder moves its videos and subfolders
 * up one level, so nothing is ever lost by deleting a folder.
 */
export const folderRouter = express.Router();
folderRouter.use(requireAuth);

const serializeFolder = (f) => ({ id: f.id, name: f.name, parentId: f.parent_id || null, createdAt: f.created_at });

function folderName(value) {
  return String(value || '').trim().replace(/[\\/]+/g, '-').slice(0, 60);
}

function isDescendant(folderId, maybeAncestorId) {
  let cur = folderId ? getFolder.get(folderId) : null;
  for (let i = 0; cur && i < 50; i++) {
    if (cur.id === maybeAncestorId) return true;
    cur = cur.parent_id ? getFolder.get(cur.parent_id) : null;
  }
  return false;
}

export function emitFolders() {
  mediaEvents.emit('folders');
}

folderRouter.get('/', (req, res) => {
  res.json({ items: db.prepare('SELECT * FROM folders ORDER BY name COLLATE NOCASE').all().map(serializeFolder) });
});

folderRouter.post('/', requireStaff, (req, res) => {
  const name = folderName(req.body?.name);
  if (!name) return res.status(400).json({ error: 'Give the folder a name' });
  const parentId = req.body?.parentId || null;
  if (parentId && !getFolder.get(parentId)) return res.status(400).json({ error: 'Parent folder not found' });
  const row = { id: newId(6), name, parent_id: parentId, created_by: req.user.id, created_at: Date.now() };
  db.prepare('INSERT INTO folders (id, name, parent_id, created_by, created_at) VALUES (@id, @name, @parent_id, @created_by, @created_at)').run(row);
  emitFolders();
  res.status(201).json({ item: serializeFolder(row) });
});

folderRouter.patch('/:id', requireStaff, (req, res) => {
  const row = getFolder.get(req.params.id);
  if (!row) return res.status(404).json({ error: 'Folder not found' });
  if (req.body?.name !== undefined) {
    const name = folderName(req.body.name);
    if (!name) return res.status(400).json({ error: 'Folder name cannot be empty' });
    db.prepare('UPDATE folders SET name = ? WHERE id = ?').run(name, row.id);
  }
  if (req.body?.parentId !== undefined) {
    const parentId = req.body.parentId || null;
    if (parentId && (!getFolder.get(parentId) || isDescendant(parentId, row.id))) return res.status(400).json({ error: 'A folder cannot go inside itself' });
    db.prepare('UPDATE folders SET parent_id = ? WHERE id = ?').run(parentId, row.id);
  }
  emitFolders();
  res.json({ item: serializeFolder(getFolder.get(row.id)) });
});

folderRouter.delete('/:id', requireStaff, (req, res) => {
  const row = getFolder.get(req.params.id);
  if (!row) return res.status(404).json({ error: 'Folder not found' });
  db.transaction(() => {
    db.prepare('UPDATE media SET folder_id = ? WHERE folder_id = ?').run(row.parent_id, row.id);
    db.prepare('UPDATE folders SET parent_id = ? WHERE parent_id = ?').run(row.parent_id, row.id);
    db.prepare('DELETE FROM folders WHERE id = ?').run(row.id);
  })();
  emitFolders();
  for (const m of db.prepare('SELECT id FROM media WHERE folder_id IS ?').all(row.parent_id)) mediaEvents.emit('changed', m.id);
  res.status(204).end();
});

/** Remove uploads abandoned for more than 3 days. */
export function cleanStaleUploads() {
  const cutoff = Date.now() - 3 * 24 * 3600 * 1000;
  for (const row of db.prepare('SELECT id FROM uploads WHERE media_id IS NULL AND created_at < ?').all(cutoff)) {
    fs.rmSync(uploadFile(row.id), { force: true });
    db.prepare('DELETE FROM uploads WHERE id = ?').run(row.id);
  }
}
