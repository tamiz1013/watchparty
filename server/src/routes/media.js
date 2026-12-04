import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Transform } from 'node:stream';
import { config } from '../config.js';
import { db, newId } from '../db.js';
import { requireAuth } from '../auth.js';
import { createMedia, isVideoFile, mediaEvents, srtToVtt, titleFromFilename } from '../media/processor.js';

const listMedia = db.prepare(`
  SELECT m.*, u.display_name AS uploader_name
  FROM media m LEFT JOIN users u ON u.id = m.uploader_id
  ORDER BY m.created_at DESC`);
const getMedia = db.prepare(`
  SELECT m.*, u.display_name AS uploader_name
  FROM media m LEFT JOIN users u ON u.id = m.uploader_id
  WHERE m.id = ?`);
const getUpload = db.prepare('SELECT * FROM uploads WHERE id = ?');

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
    uploader: row.uploader_name ? { id: row.uploader_id, displayName: row.uploader_name } : null,
    createdAt: row.created_at,
  };
}

export function getMediaById(id) {
  return serializeMedia(getMedia.get(id));
}

function canModify(user, row) {
  return user.is_admin || row.uploader_id === user.id;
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

mediaRouter.patch('/:id', (req, res) => {
  const row = getMedia.get(req.params.id);
  if (!row) return res.status(404).json({ error: 'Not found' });
  if (!canModify(req.user, row)) return res.status(403).json({ error: 'Only the uploader or an admin can rename this' });
  const title = String(req.body?.title || '').trim().slice(0, 120);
  if (!title) return res.status(400).json({ error: 'Title cannot be empty' });
  db.prepare('UPDATE media SET title = ? WHERE id = ?').run(title, row.id);
  mediaEvents.emit('changed', row.id);
  res.json({ item: getMediaById(row.id) });
});

mediaRouter.delete('/:id', (req, res) => {
  const row = getMedia.get(req.params.id);
  if (!row) return res.status(404).json({ error: 'Not found' });
  if (!canModify(req.user, row)) return res.status(403).json({ error: 'Only the uploader or an admin can delete this' });
  if (row.status === 'processing') return res.status(409).json({ error: 'Wait until processing finishes' });
  if (row.dir) fs.rmSync(path.join(config.libraryDir, row.dir), { recursive: true, force: true });
  if (row.source_file) fs.rmSync(row.source_file, { force: true });
  db.prepare('DELETE FROM media WHERE id = ?').run(row.id);
  mediaEvents.emit('deleted', row.id);
  res.status(204).end();
});

// Streaming: res.sendFile handles Range requests, so seeking is instant.
mediaRouter.get('/:id/stream', (req, res) => {
  const row = getMedia.get(req.params.id);
  if (!row || row.status !== 'ready') return res.status(404).json({ error: 'Not ready' });
  res.sendFile(mediaPath(row, row.video_file), { headers: { 'Cache-Control': 'private, max-age=3600' } });
});

mediaRouter.get('/:id/thumb', (req, res) => {
  const row = getMedia.get(req.params.id);
  if (!row?.thumb_file) return res.status(404).end();
  res.sendFile(mediaPath(row, row.thumb_file), { headers: { 'Cache-Control': 'private, max-age=86400' } });
});

mediaRouter.get('/:id/subtitles', (req, res) => {
  const row = getMedia.get(req.params.id);
  if (!row?.subtitle_file) return res.status(404).end();
  res.type('text/vtt').sendFile(mediaPath(row, row.subtitle_file));
});

// Upload a .srt or .vtt file as the subtitle track.
mediaRouter.put('/:id/subtitles', express.text({ type: () => true, limit: '5mb' }), (req, res) => {
  const row = getMedia.get(req.params.id);
  if (!row?.dir) return res.status(404).json({ error: 'Not found' });
  const text = typeof req.body === 'string' ? req.body : '';
  if (!text.includes('-->')) return res.status(400).json({ error: 'That does not look like an SRT or VTT file' });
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
uploadRouter.use(requireAuth);

const uploadFile = (id) => path.join(config.uploadsDir, `${id}.part`);

uploadRouter.post('/', express.json(), (req, res) => {
  const { filename, size, title } = req.body || {};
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
    created_at: Date.now(),
  };
  db.prepare(
    'INSERT INTO uploads (id, user_id, filename, title, size, received, created_at) VALUES (@id, @user_id, @filename, @title, @size, @received, @created_at)'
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
  const mediaId = createMedia({ title: row.title, sourceFile: staged, originalName: row.filename, uploaderId: req.user.id });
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

/** Remove uploads abandoned for more than 3 days. */
export function cleanStaleUploads() {
  const cutoff = Date.now() - 3 * 24 * 3600 * 1000;
  for (const row of db.prepare('SELECT id FROM uploads WHERE media_id IS NULL AND created_at < ?').all(cutoff)) {
    fs.rmSync(uploadFile(row.id), { force: true });
    db.prepare('DELETE FROM uploads WHERE id = ?').run(row.id);
  }
}
