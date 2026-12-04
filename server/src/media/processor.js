import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { config } from '../config.js';
import { db, newId } from '../db.js';

/**
 * Turns any uploaded video into a file every player can stream:
 *   H.264 (8-bit, yuv420p) + AAC in an MP4 with the index at the front.
 * Already-compatible files are only remuxed (seconds), everything else is
 * transcoded. Embedded text subtitles are extracted to WebVTT and a
 * thumbnail is captured. One job runs at a time.
 */

export const mediaEvents = new EventEmitter();

const VIDEO_EXT = new Set(['.mp4', '.m4v', '.mkv', '.mov', '.avi', '.webm', '.wmv', '.flv', '.ts', '.m2ts', '.mpg', '.mpeg', '.3gp', '.ogv']);
export const isVideoFile = (name) => VIDEO_EXT.has(path.extname(name).toLowerCase());

const getMedia = db.prepare('SELECT * FROM media WHERE id = ?');
const updateStatus = db.prepare('UPDATE media SET status = ?, progress = ?, error = ? WHERE id = ?');

export function run(cmd, args, { onStdout } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => {
      out += d;
      onStdout?.(d.toString());
      if (out.length > 1e6) out = out.slice(-5e5);
    });
    child.stderr.on('data', (d) => {
      err += d;
      if (err.length > 2e4) err = err.slice(-1e4);
    });
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve(out) : reject(new Error(`${path.basename(cmd)} exited ${code}: ${err.trim().split('\n').slice(-3).join(' | ')}`))));
  });
}

export async function probe(file) {
  const out = await run(config.ffprobe, ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file]);
  return JSON.parse(out);
}

export function slugify(title) {
  return (
    title
      .normalize('NFKD')
      .replace(/[^\w\s().-]/g, '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 80) || 'Video'
  );
}

const QUALITY = /[\s([{-]*\b(1080p|720p|480p|576p|2160p|4k|uhd|x264|x265|h264|h265|h 264|h 265|hevc|avc|10bit|8bit|hdr|hdr10|dv|bluray|blu-ray|brrip|bdrip|web-?dl|webrip|web|hdrip|dvdrip|hdtv|pdtv|xvid|divx|amzn|nf|dsnp|hmax|aac\d?|ac3|eac3|ddp?\d?|ddp?5 1|atmos|mp4|mkv|repack|proper|internal)\b.*$/i;

/**
 * "The.Matrix.1999.1080p.BluRay.x264.mkv"                    -> "The Matrix (1999)"
 * "The Office (US) (2005) - S01E01 - Pilot (1080p x265).mkv" -> "The Office (US) S01E01 - Pilot"
 */
export function titleFromFilename(name) {
  let base = path.basename(name, path.extname(name)).replace(/[._]+/g, ' ');
  const ep = base.match(/\bS(\d{1,2}) ?E(\d{1,3})\b/i);
  if (ep) {
    const show = base
      .slice(0, ep.index)
      .replace(/\(?\b(19|20)\d{2}\b\)?/g, '')
      .replace(/[\s\-–([{]+$/, '')
      .replace(/\s+/g, ' ')
      .trim();
    const rest = base
      .slice(ep.index + ep[0].length)
      .replace(/^[\s\-–]+/, '')
      .replace(QUALITY, '')
      .replace(/[\s\-–([{]+$/, '')
      .trim();
    const code = `S${ep[1].padStart(2, '0')}E${ep[2].padStart(2, '0')}`;
    return [show, code].filter(Boolean).join(' ') + (rest ? ` - ${rest}` : '');
  }
  const year = base.match(/\b(19|20)\d{2}\b/);
  if (year && year.index > 0) base = `${base.slice(0, year.index).replace(/[\s([{-]+$/, '').trim()} (${year[0]})`;
  base = base.replace(QUALITY, '').trim();
  return base || 'Untitled video';
}

const TEXT_SUBS = new Set(['subrip', 'ass', 'ssa', 'mov_text', 'webvtt', 'text']);

function plan(info) {
  const video = info.streams.find((s) => s.codec_type === 'video' && !s.disposition?.attached_pic);
  if (!video) throw new Error('No video stream found in this file');
  const audio = info.streams.find((s) => s.codec_type === 'audio');
  const subtitle = info.streams.find((s) => s.codec_type === 'subtitle' && TEXT_SUBS.has(s.codec_name));

  const videoOk =
    video.codec_name === 'h264' &&
    ['yuv420p', 'yuvj420p'].includes(video.pix_fmt) &&
    (video.height || 0) <= Math.max(config.maxHeight, 1080) * 1.5;
  const audioOk = !audio || ['aac', 'mp3'].includes(audio.codec_name);

  return {
    video,
    audio,
    subtitle,
    duration: Number(info.format?.duration || video.duration || 0),
    videoArgs: videoOk
      ? ['-c:v', 'copy']
      : [
          '-c:v', 'libx264',
          '-preset', config.transcodePreset,
          '-crf', '21',
          '-pix_fmt', 'yuv420p',
          '-profile:v', 'high',
          '-vf', `scale=-2:'min(${config.maxHeight},ih)'`,
        ],
    audioArgs: !audio ? [] : audioOk ? ['-c:a', 'copy'] : ['-c:a', 'aac', '-b:a', '192k', '-ac', '2'],
    mode: videoOk && audioOk ? 'remux' : videoOk ? 'audio' : 'transcode',
  };
}

export function srtToVtt(text) {
  const body = text
    .replace(/^﻿/, '')
    .replace(/\r+/g, '')
    .replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g, '$1.$2');
  return body.startsWith('WEBVTT') ? body : `WEBVTT\n\n${body}`;
}

async function processOne(id) {
  const media = getMedia.get(id);
  if (!media) return;
  const src = media.source_file;
  const dir = path.join(config.libraryDir, media.dir);
  fs.mkdirSync(dir, { recursive: true });
  const base = slugify(media.title);
  const videoFile = `${base}.mp4`;
  const out = path.join(dir, videoFile);
  const tmp = path.join(dir, `.${base}.processing.mp4`);

  updateStatus.run('processing', 0, null, id);
  mediaEvents.emit('changed', id);

  const info = await probe(src);
  const p = plan(info);
  db.prepare('UPDATE media SET duration = ?, width = ?, height = ? WHERE id = ?').run(p.duration || null, p.video.width || null, p.video.height || null, id);

  let lastEmit = 0;
  const onStdout = (chunk) => {
    const m = chunk.match(/out_time_us=(\d+)/g);
    if (!m || !p.duration) return;
    const us = Number(m[m.length - 1].split('=')[1]);
    const progress = Math.min(0.99, us / 1e6 / p.duration);
    if (Date.now() - lastEmit > 1000) {
      lastEmit = Date.now();
      updateStatus.run('processing', progress, null, id);
      mediaEvents.emit('changed', id);
    }
  };

  await run(
    config.ffmpeg,
    [
      '-hide_banner', '-y', '-i', src,
      '-map', `0:${p.video.index}`,
      ...(p.audio ? ['-map', `0:${p.audio.index}`] : []),
      ...p.videoArgs,
      ...p.audioArgs,
      '-sn', '-dn', '-map_metadata', '-1',
      '-movflags', '+faststart',
      '-progress', 'pipe:1', '-nostats',
      '-f', 'mp4', tmp,
    ],
    { onStdout }
  );
  fs.renameSync(tmp, out);

  let subtitleFile = media.subtitle_file;
  if (p.subtitle && !subtitleFile) {
    try {
      await run(config.ffmpeg, ['-hide_banner', '-y', '-i', src, '-map', `0:${p.subtitle.index}`, '-f', 'webvtt', path.join(dir, `${base}.vtt`)]);
      subtitleFile = `${base}.vtt`;
    } catch {
      /* subtitles are optional */
    }
  }

  let thumbFile = null;
  try {
    const at = p.duration ? Math.min(p.duration * 0.1, 300) : 5;
    await run(config.ffmpeg, ['-hide_banner', '-y', '-ss', String(at), '-i', out, '-frames:v', '1', '-vf', 'scale=640:-2', '-q:v', '4', path.join(dir, 'poster.jpg')]);
    thumbFile = 'poster.jpg';
  } catch {
    /* thumbnail is optional */
  }

  const size = fs.statSync(out).size;
  db.prepare(
    `UPDATE media SET status = 'ready', progress = 1, video_file = ?, thumb_file = ?, subtitle_file = ?, size = ?, error = NULL WHERE id = ?`
  ).run(videoFile, thumbFile, subtitleFile, size, id);

  if (!config.keepOriginals && path.resolve(src) !== path.resolve(out)) {
    fs.rmSync(src, { force: true });
    db.prepare('UPDATE media SET source_file = NULL WHERE id = ?').run(id);
  }
  console.log(`[media] ready: ${media.title} (${p.mode})`);
}

const queue = [];
let busy = false;

export function enqueue(id) {
  if (!queue.includes(id)) queue.push(id);
  pump();
}

async function pump() {
  if (busy) return;
  const id = queue.shift();
  if (!id) return;
  busy = true;
  try {
    await processOne(id);
  } catch (err) {
    console.error(`[media] failed ${id}:`, err.message);
    updateStatus.run('failed', 0, err.message.slice(0, 500), id);
  } finally {
    busy = false;
    mediaEvents.emit('changed', id);
    pump();
  }
}

/** Create a media record for a file already on disk and queue it. */
export function createMedia({ title, sourceFile, originalName, uploaderId, folderId = null }) {
  const id = newId();
  const dir = `${slugify(title)} [${id.slice(0, 6)}]`;
  db.prepare(
    `INSERT INTO media (id, title, uploader_id, status, original_name, size, dir, source_file, folder_id, created_at)
     VALUES (?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?)`
  ).run(id, title, uploaderId || null, originalName, fs.statSync(sourceFile).size, dir, sourceFile, folderId, Date.now());
  mediaEvents.emit('changed', id);
  enqueue(id);
  return id;
}

/** Re-queue unfinished work after a restart. */
export function resumePending() {
  const rows = db.prepare(`SELECT id, source_file FROM media WHERE status IN ('queued', 'processing')`).all();
  for (const row of rows) {
    if (row.source_file && fs.existsSync(row.source_file)) enqueue(row.id);
    else updateStatus.run('failed', 0, 'Source file is missing', row.id);
  }
}

export function moveFile(from, to) {
  try {
    fs.renameSync(from, to);
  } catch (err) {
    if (err.code !== 'EXDEV') throw err;
    fs.copyFileSync(from, to);
    fs.rmSync(from);
  }
}

/**
 * Inbox: drop big files on the server (scp/rsync/SMB) into INBOX_DIR and they
 * are imported automatically once they stop growing.
 */
/** Find or create the folder path ["Anime", "Naruto"] and return its id. */
function ensureFolderPath(parts) {
  let parentId = null;
  for (const raw of parts) {
    const name = raw.trim().slice(0, 60);
    if (!name) continue;
    const existing = db.prepare('SELECT id FROM folders WHERE name = ? COLLATE NOCASE AND parent_id IS ?').get(name, parentId);
    if (existing) parentId = existing.id;
    else {
      const id = newId(6);
      db.prepare('INSERT INTO folders (id, name, parent_id, created_at) VALUES (?, ?, ?, ?)').run(id, name, parentId, Date.now());
      parentId = id;
      mediaEvents.emit('folders');
    }
  }
  return parentId;
}

/**
 * Inbox: put files on the server (copy, scp, SMB, or straight from the
 * server's own disk) into INBOX_DIR and they are imported automatically once
 * they stop growing. Sub-folders become library folders:
 *   inbox/Anime/Naruto/Episode 1.mkv  ->  Anime › Naruto
 * When the inbox is on the same disk as the data folder the move is instant.
 */
export function watchInbox({ onFile } = {}) {
  const seen = new Map();
  const walk = (dir, parts, depth) => {
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (depth < 4) walk(file, [...parts, entry.name], depth + 1);
        continue;
      }
      if (!entry.isFile() || !isVideoFile(entry.name)) continue;
      let stat;
      try {
        stat = fs.statSync(file);
      } catch {
        continue;
      }
      const prev = seen.get(file);
      seen.set(file, `${stat.size}:${stat.mtimeMs}`);
      if (prev !== `${stat.size}:${stat.mtimeMs}`) continue; // still being copied
      const staged = path.join(config.uploadsDir, `inbox-${newId(6)}${path.extname(entry.name)}`);
      try {
        moveFile(file, staged);
      } catch (err) {
        console.error(`[inbox] cannot import ${entry.name}:`, err.message);
        continue;
      }
      seen.delete(file);
      if (onFile) {
        console.log(`[inbox] moving ${[...parts, entry.name].join('/')} into the shared folder`);
        try {
          onFile(staged, parts, entry.name);
        } catch (err) {
          console.error(`[inbox] ${entry.name}:`, err.message);
        }
        continue;
      }
      const folderId = parts.length ? ensureFolderPath(parts) : null;
      console.log(`[inbox] importing ${[...parts, entry.name].join('/')}`);
      createMedia({ title: titleFromFilename(entry.name), sourceFile: staged, originalName: entry.name, folderId });
    }
  };
  const scan = () => walk(config.inboxDir, [], 0);
  scan();
  return setInterval(scan, 10000);
}
