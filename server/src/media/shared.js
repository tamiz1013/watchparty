import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { config } from '../config.js';
import { db, newId } from '../db.js';
import { isVideoFile, mediaEvents, moveFile, probe, run, srtToVtt, titleFromFilename } from './processor.js';
import { linkInput } from './links.js';

/*
 * Shared folder
 * -------------
 * An existing folder of videos on the server (say, a downloads folder) is
 * mirrored into the library. Files stay exactly where they are: nothing is
 * moved, renamed or converted, so torrents keep seeding and no disk space is
 * spent on copies. Each video is probed once (codecs, length, a thumbnail)
 * and then streamed:
 *
 *   direct     the file as-is with range requests, when the viewer's device
 *              can play it (e.g. MP4 with H.264/HEVC + AAC)
 *   copy       repackaged on the fly into fragmented MP4: the picture is
 *              copied untouched (cheap), audio becomes AAC if needed.
 *              For MKV files the device can decode.
 *   transcode  converted on the fly to H.264 at a chosen height, for devices
 *              that cannot decode the original (e.g. HEVC on Linux/Windows)
 *              or for slow connections.
 *
 * Sub-folders with two or more videos (a season, a series) become library
 * folders; a folder holding a single movie is not worth a click, so that
 * movie sits one level up. New uploads are saved into the shared folder.
 */

const SKIP_EXT = /\.(part|!qb|crdownload|tmp|aria2)$/i;
const SAMPLE = /(^|[\s._\-[(])sample([\s._\-\])]|$)/i;
const STABLE_MS = Number(process.env.SHARED_STABLE_SECONDS ?? 60) * 1000; // untouched this long before import

const cache = (...p) => path.join(config.cacheDir, ...p);
fs.mkdirSync(cache('thumbs'), { recursive: true });
fs.mkdirSync(cache('subs'), { recursive: true });

export const sharedEnabled = () => !!config.sharedDir;

/**
 * Where ffmpeg reads a streamed video from: a file in the shared folder, or
 * a video link (see links.js). `pre` goes before -i.
 */
export function mediaInput(row) {
  if (row.ext_url) return linkInput(row);
  return { input: sharedAbs(row.ext_path), pre: [] };
}

/** Streamed in place (shared folder or link) rather than converted on upload. */
export const isStreamed = (row) => !!(row?.ext_path || row?.ext_url);

export function sharedAbs(rel) {
  const root = config.sharedDir;
  const abs = path.resolve(root, rel);
  if (abs !== root && !abs.startsWith(root + path.sep)) throw new Error('Bad path');
  return abs;
}

const toRel = (abs) => path.relative(config.sharedDir, abs).split(path.sep).join('/');

// ------------------------------------------------------------------ folders
const folderByExtDir = db.prepare('SELECT * FROM folders WHERE ext_dir = ?');
const getFolder = db.prepare('SELECT * FROM folders WHERE id = ?');

/**
 * "Rick.and.Morty.S04.1080p.BluRay.x265-RARBG" -> "Rick and Morty S04"
 * "Season 1" holding The Office episodes        -> "The Office (US) - Season 1"
 */
export function folderTitle(dirName, sampleFile) {
  const name = titleFromFilename(`${dirName}.dir`);
  if (sampleFile && /^(season|series|s)\s*\d+$/i.test(name)) {
    const show = titleFromFilename(path.posix.basename(sampleFile)).split(/ S\d{2}E\d{2}/)[0];
    if (show && show !== titleFromFilename(path.posix.basename(sampleFile))) return `${show} - ${name}`.slice(0, 60);
  }
  return name.slice(0, 60);
}

function ensureExtFolder(relDir, parentId, sampleFile) {
  const wanted = folderTitle(path.posix.basename(relDir), sampleFile);
  const existing = folderByExtDir.get(relDir);
  if (existing) {
    // Better automatic names reach folders nobody renamed by hand.
    const auto = existing.auto_name ?? existing.name;
    if (existing.name === auto && wanted !== existing.name) {
      db.prepare('UPDATE folders SET name = ?, auto_name = ? WHERE id = ?').run(wanted, wanted, existing.id);
      mediaEvents.emit('folders');
    } else if (existing.auto_name === null) db.prepare('UPDATE folders SET auto_name = ? WHERE id = ?').run(auto, existing.id);
    return existing.id;
  }
  const id = newId(6);
  db.prepare('INSERT INTO folders (id, name, auto_name, parent_id, ext_dir, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(id, wanted, wanted, parentId, relDir, Date.now());
  mediaEvents.emit('folders');
  return id;
}

/**
 * Directory (relative to the shared folder) where uploads into a library
 * folder are saved. Folders made in the app get a directory on first use.
 */
export function dirForFolder(folderId) {
  const chain = [];
  for (let f = folderId ? getFolder.get(folderId) : null, i = 0; f && i < 30; f = f.parent_id ? getFolder.get(f.parent_id) : null, i++) chain.unshift(f);
  let dir = '';
  for (const f of chain) {
    if (f.ext_dir !== null && f.ext_dir !== undefined) dir = f.ext_dir;
    else {
      const safe = f.name.replace(/[\\/:*?"<>|]+/g, '-').replace(/^\.+/, '').trim() || 'Folder';
      dir = dir ? `${dir}/${safe}` : safe;
      db.prepare('UPDATE folders SET ext_dir = ? WHERE id = ?').run(dir, f.id);
    }
  }
  return dir;
}

// ------------------------------------------------------------------ scanning
function walk(absDir, out, depth = 0) {
  let entries;
  try {
    entries = fs.readdirSync(absDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    if (e.name.startsWith('.')) continue;
    const abs = path.join(absDir, e.name);
    if (e.isDirectory()) {
      if (depth < 8) walk(abs, out, depth + 1);
    } else if (e.isFile() && isVideoFile(e.name) && !SKIP_EXT.test(e.name)) {
      if (fs.existsSync(`${abs}.aria2`)) continue; // aria2 is still downloading it
      let st;
      try {
        st = fs.statSync(abs);
      } catch {
        continue;
      }
      if (SAMPLE.test(e.name) && st.size < 500 * 1024 * 1024) continue;
      out.push({ abs, rel: toRel(abs), size: st.size, mtime: Math.floor(st.mtimeMs) });
    }
  }
}

/** Library folder for a file: directories with 2+ videos become folders. */
function folderFor(rel, counts) {
  const parts = rel.split('/').slice(0, -1);
  let parentId = null;
  for (let i = 0; i < parts.length; i++) {
    const dir = parts.slice(0, i + 1).join('/');
    if ((counts.get(dir) || 0) >= 2) parentId = ensureExtFolder(dir, parentId, rel);
  }
  return parentId;
}

const insertShared = db.prepare(`
  INSERT INTO media (id, title, uploader_id, status, original_name, size, ext_path, ext_mtime, folder_id, ext_info, created_at)
  VALUES (@id, @title, @uploader_id, 'queued', @original_name, @size, @ext_path, @ext_mtime, @folder_id, @ext_info, @created_at)`);

/** Add one file from the shared folder to the library (if it is not there yet). */
export function registerSharedFile(rel, { folderId = null, uploaderId = null, title = null, autoFolder = null } = {}) {
  const existing = db.prepare('SELECT id FROM media WHERE ext_path = ?').get(rel);
  if (existing) return existing.id;
  const st = fs.statSync(sharedAbs(rel));
  const id = newId();
  insertShared.run({
    id,
    title: title || titleFromFilename(path.posix.basename(rel)),
    uploader_id: uploaderId,
    original_name: path.posix.basename(rel),
    size: st.size,
    ext_path: rel,
    ext_mtime: Math.floor(st.mtimeMs),
    folder_id: folderId,
    ext_info: JSON.stringify({ autoFolder, autoTitle: title ? undefined : titleFromFilename(path.posix.basename(rel)) }),
    created_at: Date.now(),
  });
  mediaEvents.emit('changed', id);
  enqueueProbe(id);
  return id;
}

let scanning = null;
export function scanShared() {
  if (!sharedEnabled()) return Promise.resolve({ added: 0, removed: 0, total: 0 });
  scanning ||= Promise.resolve()
    .then(scanOnce)
    .finally(() => {
      scanning = null;
    });
  return scanning;
}

function scanOnce() {
  const root = config.sharedDir;
  if (!fs.existsSync(root)) {
    console.warn(`[shared] folder not found: ${root}`);
    return { added: 0, removed: 0, total: 0 };
  }
  const files = [];
  walk(root, files);

  // How many videos each directory holds (including sub-directories).
  const counts = new Map();
  for (const f of files) {
    const parts = f.rel.split('/').slice(0, -1);
    for (let i = 1; i <= parts.length; i++) {
      const dir = parts.slice(0, i).join('/');
      counts.set(dir, (counts.get(dir) || 0) + 1);
    }
  }

  const known = new Map(db.prepare('SELECT id, title, ext_path, ext_mtime, size, folder_id, ext_info, hidden FROM media WHERE ext_path IS NOT NULL').all().map((r) => [r.ext_path, r]));
  const seen = new Set();
  let added = 0;
  const now = Date.now();
  for (const f of files) {
    seen.add(f.rel);
    const row = known.get(f.rel);
    if (!row) {
      if (now - f.mtime < STABLE_MS) continue; // still being written
      const folderId = folderFor(f.rel, counts);
      registerSharedFile(f.rel, { folderId, autoFolder: folderId });
      added++;
      continue;
    }
    if (row.hidden) continue;
    // A season that grew past one episode: move items nobody re-filed by hand.
    const info = safeJson(row.ext_info);
    const wanted = folderFor(f.rel, counts);
    if (wanted !== info.autoFolder && (row.folder_id || null) === (info.autoFolder || null)) {
      db.prepare('UPDATE media SET folder_id = ?, ext_info = ? WHERE id = ?').run(wanted, JSON.stringify({ ...info, autoFolder: wanted }), row.id);
      Object.assign(info, { autoFolder: wanted });
      mediaEvents.emit('changed', row.id);
    }
    // Same for titles: improve automatic ones, never touch ones set by hand.
    const autoTitle = info.autoTitle ?? row.title;
    const wantedTitle = titleFromFilename(path.posix.basename(f.rel));
    if (row.title === autoTitle && wantedTitle !== row.title) {
      db.prepare('UPDATE media SET title = ?, ext_info = ? WHERE id = ?').run(wantedTitle, JSON.stringify({ ...info, autoTitle: wantedTitle }), row.id);
      mediaEvents.emit('changed', row.id);
    }
    // Replaced or finished downloading since the last probe.
    if (row.size !== f.size || row.ext_mtime !== f.mtime) {
      if (now - f.mtime < STABLE_MS) continue;
      db.prepare("UPDATE media SET size = ?, ext_mtime = ?, status = 'queued' WHERE id = ?").run(f.size, f.mtime, row.id);
      enqueueProbe(row.id);
    }
  }

  // Files deleted from disk leave the library too. If the folder looks empty
  // (a disk that is not mounted), keep everything rather than wipe the library.
  let removed = 0;
  if (files.length > 0 || known.size === 0) {
    for (const [rel, row] of known) {
      if (seen.has(rel)) continue;
      if (fs.existsSync(sharedAbs(rel))) continue; // e.g. temporarily filtered (still downloading)
      db.prepare('DELETE FROM media WHERE id = ?').run(row.id);
      fs.rmSync(cache('thumbs', `${row.id}.jpg`), { force: true });
      fs.rmSync(cache('subs', `${row.id}.vtt`), { force: true });
      mediaEvents.emit('deleted', row.id);
      removed++;
    }
  }
  // Folders made from directories that no longer hold any video.
  for (const f of db.prepare('SELECT id, ext_dir FROM folders WHERE ext_dir IS NOT NULL').all()) {
    const inUse = db.prepare('SELECT 1 FROM media WHERE folder_id = ? LIMIT 1').get(f.id) || db.prepare('SELECT 1 FROM folders WHERE parent_id = ? LIMIT 1').get(f.id);
    if (!inUse && !fs.existsSync(sharedAbs(f.ext_dir))) {
      db.prepare('DELETE FROM folders WHERE id = ?').run(f.id);
      mediaEvents.emit('folders');
    }
  }
  if (added || removed) console.log(`[shared] +${added} -${removed} (${files.length} videos in ${root})`);
  return { added, removed, total: files.length };
}

export function startSharedSync() {
  if (!sharedEnabled()) return;
  console.log(`[shared] library folder: ${config.sharedDir}`);
  for (const row of db.prepare("SELECT id FROM media WHERE ext_path IS NOT NULL AND status IN ('queued', 'processing')").all()) enqueueProbe(row.id);
  scanShared().catch((err) => console.error('[shared] scan failed:', err.message));
  setTimeout(fillTrackLists, 20000).unref();
  setInterval(() => scanShared().catch((err) => console.error('[shared] scan failed:', err.message)), config.sharedScanSeconds * 1000).unref();
}

/** Save a finished upload into the shared folder and add it to the library. */
export function saveUploadToShared(stagedFile, { filename, title, folderId, uploaderId }) {
  const dir = dirForFolder(folderId);
  const absDir = sharedAbs(dir || '.');
  fs.mkdirSync(absDir, { recursive: true });
  const safe = path.basename(filename).replace(/[\\/:*?"<>|]+/g, '-').replace(/^\.+/, '') || `video${path.extname(stagedFile)}`;
  const ext = path.extname(safe);
  let target = path.join(absDir, safe);
  for (let i = 2; fs.existsSync(target); i++) target = path.join(absDir, `${path.basename(safe, ext)} (${i})${ext}`);
  moveFile(stagedFile, target);
  return registerSharedFile(toRel(target), { folderId, uploaderId, title });
}

/** Inbox files (shared mode): move into the shared folder, keeping sub-folders. */
export function importInboxToShared(file, parts, name = path.basename(file)) {
  const dir = sharedAbs(parts.join('/') || '.');
  fs.mkdirSync(dir, { recursive: true });
  let target = path.join(dir, name);
  const ext = path.extname(name);
  for (let i = 2; fs.existsSync(target); i++) target = path.join(dir, `${path.basename(name, ext)} (${i})${ext}`);
  moveFile(file, target);
  fs.utimesSync(target, new Date(), new Date(Date.now() - STABLE_MS - 1000));
  scanShared().catch(() => {});
}

// ------------------------------------------------------------------ probing
const probeQueue = [];
let probing = 0;

function enqueueProbe(id) {
  if (!probeQueue.includes(id)) probeQueue.push(id);
  pumpProbe();
}

function pumpProbe() {
  while (probing < 2 && probeQueue.length) {
    const id = probeQueue.shift();
    probing++;
    probeOne(id)
      .catch((err) => {
        console.error(`[shared] cannot read ${id}:`, err.message);
        db.prepare("UPDATE media SET status = 'failed', error = ? WHERE id = ?").run(String(err.message).slice(0, 300), id);
      })
      .finally(() => {
        probing--;
        mediaEvents.emit('changed', id);
        pumpProbe();
      });
  }
}

const HDR_TRANSFERS = new Set(['smpte2084', 'arib-std-b67']);

function pickAudio(streams) {
  const audio = streams.filter((s) => s.codec_type === 'audio');
  const lang = (s) => String(s.tags?.language || '').toLowerCase();
  return audio.find((s) => s.disposition?.default && ['eng', 'en', ''].includes(lang(s))) || audio.find((s) => ['eng', 'en'].includes(lang(s))) || audio.find((s) => s.disposition?.default) || audio[0] || null;
}

const TEXT_SUBS = new Set(['subrip', 'ass', 'ssa', 'mov_text', 'webvtt', 'text']);
// Picture subtitles (Blu-ray PGS, DVD): no text to show, so they are drawn
// into the picture when chosen (the server converts the video for that).
const IMAGE_SUBS = new Set(['hdmv_pgs_subtitle', 'dvd_subtitle', 'dvb_subtitle', 'xsub']);

/** Every audio and subtitle track, for the player's Audio and Subtitles menus. */
function trackList(streams) {
  const lang = (st) => String(st.tags?.language || '').toLowerCase().replace(/^und$/, '');
  const title = (st) => String(st.tags?.title || '').slice(0, 60);
  const audio = streams
    .filter((st) => st.codec_type === 'audio')
    .map((st) => ({ idx: st.index, codec: st.codec_name, ch: st.channels || 0, lang: lang(st), title: title(st), def: !!st.disposition?.default }));
  const subs = streams
    .filter((st) => st.codec_type === 'subtitle' && (TEXT_SUBS.has(st.codec_name) || IMAGE_SUBS.has(st.codec_name)))
    .map((st) => ({ idx: st.index, codec: st.codec_name, lang: lang(st), title: title(st), text: TEXT_SUBS.has(st.codec_name), forced: !!st.disposition?.forced }));
  return { audio, subs };
}

/** Subtitles next to the video: Movie.srt, Movie.en.srt, Subs/Movie/*English*.srt, Subs/*.srt */
function findSidecar(rel, onlyVideoInDir) {
  const abs = sharedAbs(rel);
  const dir = path.dirname(abs);
  const base = path.basename(abs, path.extname(abs));
  const isSub = (n) => /\.(srt|vtt)$/i.test(n);
  const english = (list) => list.find((n) => /(^|[^a-z])(en|eng|english)([^a-z]|$)/i.test(n)) || null;
  const ls = (d) => {
    try {
      return fs.readdirSync(d).filter(isSub).sort();
    } catch {
      return [];
    }
  };
  const here = ls(dir);
  const exact = here.find((n) => n.slice(0, n.lastIndexOf('.')) === base);
  if (exact) return toRel(path.join(dir, exact));
  const prefixed = here.filter((n) => n.startsWith(`${base}.`));
  if (prefixed.length) return toRel(path.join(dir, english(prefixed) || prefixed[0]));
  for (const subsDir of ['Subs', 'subs', 'Subtitles', 'subtitles']) {
    const own = ls(path.join(dir, subsDir, base));
    if (own.length) return toRel(path.join(dir, subsDir, base, english(own) || own[0]));
    if (onlyVideoInDir) {
      const all = ls(path.join(dir, subsDir));
      const pick = english(all);
      if (pick) return toRel(path.join(dir, subsDir, pick));
    }
  }
  if (onlyVideoInDir) {
    const pick = english(here) || (here.length === 1 ? here[0] : null);
    if (pick) return toRel(path.join(dir, pick));
  }
  return null;
}

let hasZscale = null;
async function zscaleAvailable() {
  if (hasZscale !== null) return hasZscale;
  try {
    hasZscale = /\bzscale\b/.test(await run(config.ffmpeg, ['-hide_banner', '-filters'])) && /\btonemap\b/.test(await run(config.ffmpeg, ['-hide_banner', '-filters']));
  } catch {
    hasZscale = false;
  }
  return hasZscale;
}

function toneMap(hdr, zscale) {
  return hdr && zscale ? 'zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,tonemap=hable:desat=0,zscale=t=bt709:m=bt709:r=tv,' : '';
}

/** What a streamed video holds (from ffprobe's JSON): codecs, tracks, length. */
export function describe(info) {
  const video = info.streams.find((s) => s.codec_type === 'video' && !s.disposition?.attached_pic);
  if (!video) throw new Error('No video stream found in this file');
  const audio = pickAudio(info.streams);
  const bits = Number(video.bits_per_raw_sample) || (/10|12/.test(video.pix_fmt || '') ? 10 : 8);
  const duration = Number(info.format?.duration || video.duration || 0);
  const textSub = info.streams.find((s) => s.codec_type === 'subtitle' && TEXT_SUBS.has(s.codec_name) && /^(en|eng|)$/i.test(s.tags?.language || ''));
  const hdr = HDR_TRANSFERS.has(video.color_transfer);
  const ext = {
    container: String(info.format?.format_name || ''),
    startTime: Number(info.format?.start_time || 0) || 0,
    v: { idx: video.index, codec: video.codec_name, tag: video.codec_tag_string, profile: video.profile, pixFmt: video.pix_fmt, bits, hdr, w: video.width, h: video.height },
    a: audio ? { idx: audio.index, codec: audio.codec_name, ch: audio.channels } : null,
    sub: textSub ? { stream: textSub.index } : null,
    tracks: trackList(info.streams),
  };
  return { video, duration, hdr, ext, textSub };
}

/** Thumbnail from 10% in (at most 5 minutes in). */
export async function makeThumb(id, { input, pre = [] }, duration, ext) {
  const at = duration ? Math.min(duration * 0.1, 300) : 5;
  const out = cache('thumbs', `${id}.jpg`);
  await run(config.ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', '-ss', String(at), ...pre, '-i', input, '-map', `0:${ext.v.idx}`, '-frames:v', '1', '-vf', `${toneMap(ext.v.hdr, await zscaleAvailable())}scale=640:-2,format=yuvj420p`, '-q:v', '4', out]);
}

async function probeOne(id) {
  const row = db.prepare('SELECT * FROM media WHERE id = ?').get(id);
  if (!row?.ext_path) return;
  db.prepare("UPDATE media SET status = 'processing', progress = 0 WHERE id = ?").run(id);
  const abs = sharedAbs(row.ext_path);
  const st = fs.statSync(abs);
  const info = await probe(abs);
  const { video, duration, hdr, ext, textSub } = describe(info);
  const siblings = fs.readdirSync(path.dirname(abs)).filter((n) => isVideoFile(n) && !SAMPLE.test(n)).length;
  const sidecar = findSidecar(row.ext_path, siblings === 1);
  ext.sub = sidecar ? { file: sidecar } : textSub ? { stream: textSub.index } : null;

  // Thumbnail (from 10% in, at most 5 minutes in).
  let thumb = null;
  try {
    await makeThumb(id, { input: abs }, duration, ext);
    thumb = 'cache';
  } catch {
    /* thumbnail is optional */
  }

  // Re-read: a scan may have updated the automatic title/folder meanwhile.
  const fresh = safeJson(db.prepare('SELECT ext_info FROM media WHERE id = ?').get(id)?.ext_info);
  if (fresh.sub?.cached) ext.sub = fresh.sub; // subtitles someone added by hand win
  db.prepare(
    `UPDATE media SET status = 'ready', progress = 1, error = NULL, duration = ?, width = ?, height = ?, size = ?, ext_mtime = ?, ext_info = ?, thumb_file = ?, subtitle_file = ? WHERE id = ?`
  ).run(duration || null, video.width || null, video.height || null, st.size, Math.floor(st.mtimeMs), JSON.stringify({ ...fresh, ...ext }), thumb, ext.sub ? 'shared' : null, id);
}

export function safeJson(text) {
  try {
    return JSON.parse(text || '{}') || {};
  } catch {
    return {};
  }
}

/** What clients need to choose how to play a shared video. */
export function playbackInfo(row) {
  const e = safeJson(row.ext_info);
  if (!e.v) return null;
  const name = row.ext_path || (row.ext_url ? new URL(row.ext_url).pathname : '');
  const container = /mp4|mov|m4a|3gp/.test(e.container) ? 'mp4' : /matroska|webm/.test(e.container) ? (/webm/.test(path.extname(name)) ? 'webm' : 'mkv') : e.container.split(',')[0];
  // Links can't give text subtitles (that would mean reading the whole file):
  // only picture subtitles, drawn in by the server, are offered for them.
  const subs = (e.tracks?.subs || []).filter((t) => !row.ext_url || !t.text);
  return {
    container, vcodec: e.v.codec, tag: e.v.tag, profile: e.v.profile, bits: e.v.bits, hdr: !!e.v.hdr, width: e.v.w, height: e.v.h, acodec: e.a?.codec || null, channels: e.a?.ch || 0,
    // Tracks to choose from (the first audio is the one played by default).
    audio: e.tracks?.audio?.length > 1 ? e.tracks.audio.map((t) => ({ ...t, def: t.idx === e.a?.idx })) : null,
    subs: subs.length ? subs : null,
  };
}

// ------------------------------------------------------------------ streaming
/** The file as-is, with range requests (instant seeking). */
export function serveDirect(req, res, row) {
  const abs = sharedAbs(row.ext_path);
  let st;
  try {
    st = fs.statSync(abs);
  } catch {
    return res.status(404).json({ error: 'The file is gone from the shared folder' });
  }
  const type = { '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm', '.mkv': 'video/x-matroska' }[path.extname(abs).toLowerCase()] || 'application/octet-stream';
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Content-Type', type);
  res.setHeader('Cache-Control', 'private, max-age=3600');
  const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
  let start = 0;
  let end = st.size - 1;
  if (m) {
    if (m[1] === '' && m[2] !== '') start = Math.max(0, st.size - Number(m[2]));
    else {
      start = Number(m[1] || 0);
      if (m[2] !== '') end = Math.min(end, Number(m[2]));
    }
    if (start > end || start >= st.size) {
      res.setHeader('Content-Range', `bytes */${st.size}`);
      return res.status(416).end();
    }
    res.status(206).setHeader('Content-Range', `bytes ${start}-${end}/${st.size}`);
  }
  res.setHeader('Content-Length', end - start + 1);
  if (req.method === 'HEAD') return res.end();
  const stream = fs.createReadStream(abs, { start, end });
  stream.on('error', () => res.destroy());
  res.on('close', () => stream.destroy());
  stream.pipe(res);
}

/**
 * Where a stream that should start at `t` seconds really starts. Copying the
 * picture can only begin at a keyframe, so we look up the last one before t.
 */
export async function seekPoint(row, t, mode) {
  const e = safeJson(row.ext_info);
  const target = Math.max(0, Number(t) || 0);
  if (mode !== 'copy' || target < 0.5) return mode === 'copy' ? 0 : target;
  const { input, pre } = mediaInput(row);
  const from = Math.max(0, target - 20) + e.startTime;
  const out = await run(config.ffprobe, ['-v', 'error', ...pre, '-select_streams', String(e.v.idx), '-show_entries', 'packet=pts_time,flags', '-of', 'csv=p=0', '-read_intervals', `${from}%${target + e.startTime + 0.05}`, input]);
  let best = null;
  for (const line of out.split('\n')) {
    const [pts, flags] = line.split(',');
    const time = Number(pts) - e.startTime;
    if (flags?.includes('K') && Number.isFinite(time) && time <= target + 0.01 && (best === null || time > best)) best = time;
  }
  return best === null ? Math.max(0, target - 0) : Math.max(0, best);
}

let liveTranscodes = 0;

// Phones in the same room ask for the same converted stream at the same
// moment. Converting is the heaviest thing the server does, so they share one
// ffmpeg: whoever comes second gets what was already made, then the rest live.
const sharedFeeds = new Map(); // `${media}|${height}|${start}` -> feed
const REPLAY_LIMIT = 48e6; // keep this much of a shared stream for late joiners

function openFeed(args, { counted, key, title }) {
  const child = spawn(config.ffmpeg, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  const feed = { child, key, subs: new Set(), chunks: [], bytes: 0, replayable: !!key, finished: false, killed: false };
  if (counted) liveTranscodes++;
  if (key) sharedFeeds.set(key, feed);
  const forget = () => {
    if (key && sharedFeeds.get(key) === feed) sharedFeeds.delete(key);
  };
  const done = () => {
    if (feed.finished) return;
    feed.finished = true;
    forget();
    if (counted) liveTranscodes--;
  };
  let errText = '';
  child.stderr.on('data', (d) => (errText = (errText + d).slice(-2000)));
  child.on('error', done);
  child.on('close', (code) => {
    done();
    if (code && !feed.killed && errText) console.error(`[stream] ${title}: ${errText.trim().split('\n').pop()}`);
    for (const res of feed.subs) res.end();
  });
  child.stdout.on('data', (chunk) => {
    if (feed.replayable) {
      feed.chunks.push(chunk);
      feed.bytes += chunk.length;
      if (feed.bytes > REPLAY_LIMIT) {
        feed.replayable = false;
        feed.chunks = [];
        forget();
      }
    }
    let full = false;
    for (const res of feed.subs) if (!res.write(chunk)) full = true;
    // Go at the pace of the slowest viewer (they watch together anyway); the
    // browser stops reading when it has enough, and ffmpeg then waits too.
    if (full) {
      child.stdout.pause();
      const waiting = [...feed.subs].filter((res) => res.writableNeedDrain);
      let left = waiting.length;
      if (!left) return child.stdout.resume();
      for (const res of waiting) {
        const one = () => {
          res.off('drain', one);
          res.off('close', one);
          if (--left === 0 && !feed.finished) child.stdout.resume();
        };
        res.on('drain', one);
        res.on('close', one);
      }
    }
  });
  return feed;
}

function subscribe(feed, res) {
  feed.subs.add(res);
  for (const chunk of feed.chunks) res.write(chunk);
  res.on('close', () => {
    feed.subs.delete(res);
    if (!feed.subs.size && !feed.finished) {
      feed.killed = true;
      feed.replayable = false;
      if (feed.key && sharedFeeds.get(feed.key) === feed) sharedFeeds.delete(feed.key);
      feed.child.kill('SIGKILL');
    }
  });
}

/** Fragmented MP4 produced on the fly from `start` seconds. */
export async function serveLive(req, res, row) {
  const e = safeJson(row.ext_info);
  const mode = req.query.mode === 'transcode' ? 'transcode' : 'copy';
  const start = Math.max(0, Number(req.query.start) || 0);
  const height = Math.max(240, Math.min(2160, Number(req.query.h) || 1080));
  // abs=1: the stream carries the movie's own times (the player puts it at
  // offset 0), so it is placed right however far back ffmpeg had to start.
  // ffmpeg starts a copied picture at the keyframe *before* the one asked for
  // when the video has B-frames (it seeks a little early), which put the
  // stream a whole keyframe gap late, behind a hole the player waited at.
  const absolute = req.query.abs === '1';
  // a=<track>: another audio track (a second language). sub=<track>: draw
  // those picture subtitles into the video (only when converting).
  const audioTrack = (e.tracks?.audio || []).find((t) => String(t.idx) === String(req.query.a)) || e.a;
  const burn = mode === 'transcode' ? (e.tracks?.subs || []).find((t) => !t.text && String(t.idx) === String(req.query.sub)) : null;
  const key = mode === 'transcode' ? `${row.id}|${height}|${start.toFixed(3)}${absolute ? '|abs' : ''}|a${audioTrack?.idx ?? ''}|s${burn?.idx ?? ''}` : null;
  const existing = key && sharedFeeds.get(key);
  const share = existing && existing.replayable && !existing.finished && !existing.killed ? existing : null;
  if (mode === 'transcode' && !share && liveTranscodes >= config.maxLiveTranscodes) {
    return res.status(503).json({ error: 'The server is busy converting other videos. Try “Original” quality or wait a moment.' });
  }
  res.setHeader('Content-Type', 'video/mp4');
  res.setHeader('Cache-Control', 'no-store');
  if (req.method === 'HEAD') return res.end();
  if (share) return subscribe(share, res);
  const { input, pre } = mediaInput(row);
  // Sound and picture in step: ffmpeg's fragmented MP4 started every track at
  // zero on its own, which dropped a file's audio delay and left pictures with
  // B-frames a few frames late. frag_discont writes each track's real start,
  // negative_cts_offsets puts a B-frame picture at its true time without an
  // edit list (browsers ignore those here), and make_non_negative moves
  // everything together so no time is below zero.
  // Audio is always made stereo AAC: tiny cost, plays everywhere, and 5.1
  // tracks sound right on laptop speakers and headphones.
  const audioArgs = !audioTrack ? [] : ['-map', `0:${audioTrack.idx}`, '-c:a', 'aac', '-ac', '2', '-b:a', '192k'];
  const maxrate = height >= 1080 ? '8M' : height >= 720 ? '4M' : '2M';
  const videoArgs =
    mode === 'copy'
      ? ['-c:v', 'copy', ...(e.v.codec === 'hevc' ? ['-tag:v', 'hvc1'] : [])]
      : [
          '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '22', '-maxrate', maxrate, '-bufsize', maxrate.replace('M', '') * 2 + 'M',
          '-g', '48', '-keyint_min', '48', '-sc_threshold', '0', '-profile:v', 'high',
        ];
  // Shrink first (bilinear is plenty for a phone screen), then the rest of
  // the work happens on the small picture.
  const picture = `scale=-2:'min(${height},ih)':flags=bilinear,${toneMap(e.v.hdr, await zscaleAvailable())}format=yuv420p`;
  // Subtitles drawn on the full-size picture first, so they land where they
  // were made to be, then everything is shrunk together.
  const videoMap =
    mode === 'copy' ? ['-map', `0:${e.v.idx}`] : burn ? ['-filter_complex', `[0:${e.v.idx}][0:${burn.idx}]overlay=eof_action=pass,${picture}[v]`, '-map', '[v]'] : ['-map', `0:${e.v.idx}`, '-vf', picture];
  const args = [
    '-hide_banner', '-loglevel', 'error', '-nostdin',
    ...(start > 0 ? ['-ss', String(start + (mode === 'copy' ? 0.01 : 0))] : []),
    ...pre, '-i', input,
    ...videoMap, ...videoArgs, ...audioArgs,
    '-sn', '-dn', '-map_metadata', '-1', '-map_chapters', '-1',
    ...(absolute ? ['-copyts', ...(e.startTime ? ['-output_ts_offset', String(-e.startTime)] : [])] : []),
    '-avoid_negative_ts', 'make_non_negative',
    '-movflags', 'frag_keyframe+empty_moov+default_base_moof+frag_discont+negative_cts_offsets', '-frag_duration', '2000000',
    '-f', 'mp4', 'pipe:1',
  ];
  subscribe(openFeed(args, { counted: mode === 'transcode', key, title: row.title }), res);
}

// ------------------------------------------------------------------ subtitles
const extracting = new Map();
export async function sharedSubtitles(row, track = null) {
  const e = safeJson(row.ext_info);
  // A chosen embedded text track (files in the shared folder only).
  if (track !== null && track !== undefined && track !== '') {
    const t = (e.tracks?.subs || []).find((x) => x.text && String(x.idx) === String(track));
    if (!t || row.ext_url) return null;
    return extractText(row, t.idx, cache('subs', `${row.id}.s${t.idx}.vtt`));
  }
  if (!e.sub) return null;
  if (e.sub.file) {
    const raw = fs.readFileSync(sharedAbs(e.sub.file));
    let text = raw.toString('utf8');
    if (text.includes('�')) text = raw.toString('latin1'); // old Windows-1252 .srt files
    return srtToVtt(text);
  }
  const out = cache('subs', `${row.id}.vtt`);
  if (fs.existsSync(out)) return fs.readFileSync(out, 'utf8');
  if (e.sub.stream === undefined) return null;
  return extractText(row, e.sub.stream, out);
}

/** Pull one text subtitle track out of the file as WebVTT (cached). */
async function extractText(row, idx, out) {
  if (fs.existsSync(out)) return fs.readFileSync(out, 'utf8');
  if (!extracting.has(out)) {
    const tmp = `${out}.tmp`;
    const { input, pre } = mediaInput(row);
    extracting.set(
      out,
      run(config.ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', ...pre, '-i', input, '-map', `0:${idx}`, '-f', 'webvtt', tmp])
        .then(() => fs.renameSync(tmp, out))
        .finally(() => extracting.delete(out))
    );
  }
  await extracting.get(out);
  return fs.readFileSync(out, 'utf8');
}

// ------------------------------------------------------------------ track lists for older entries
// Videos probed before track menus existed get their track list filled in
// (a quick ffprobe each, one at a time, local files only).
export function fillTrackLists() {
  const rows = db.prepare("SELECT id FROM media WHERE ext_path IS NOT NULL AND status = 'ready' AND (ext_info NOT LIKE '%\"tracks\"%' OR ext_info IS NULL)").all();
  if (!rows.length) return;
  let i = 0;
  const next = async () => {
    const row = rows[i++] && db.prepare('SELECT * FROM media WHERE id = ?').get(rows[i - 1].id);
    if (!row) return;
    try {
      const info = await probe(sharedAbs(row.ext_path));
      const e = safeJson(row.ext_info);
      db.prepare('UPDATE media SET ext_info = ? WHERE id = ?').run(JSON.stringify({ ...e, tracks: trackList(info.streams) }), row.id);
    } catch {
      /* the file may be gone; the scan deals with that */
    }
    setTimeout(next, 50);
  };
  next();
}
