import dns from 'node:dns/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { Readable } from 'node:stream';
import { config } from '../config.js';
import { db, newId } from '../db.js';
import { run, titleFromFilename } from './processor.js';
import { describe, makeThumb, safeJson } from './shared.js';

/*
 * Video links
 * -----------
 * Paste a link to a video file (say a movie on a local FTP/HTTP server) and
 * the room watches it like a library video: the server reads it with range
 * requests and streams it through the same pipeline (picture copied, sound
 * made AAC, converted for phones), so seeking, quality and sync all work.
 *
 * Two ways to read the link:
 *   server  the server opens the link itself.
 *   relay   the server can't reach it (an ISP's own FTP server is only open
 *           to that ISP's customers), but the person who pasted it can: the
 *           WatchParty helper in their Chrome fetches the pieces the server
 *           asks for and sends them up through the room page.
 *
 * A link becomes a hidden library row (not listed in the library), so the
 * rest of the app treats it as any other video.
 */

const SECRET = crypto.randomBytes(18).toString('hex'); // guards /internal/link
// Relayed links are read in fixed 256 KB blocks (well under Socket.IO's 1 MB
// message limit). A new read starts with one block in flight and doubles up
// to MAX_AHEAD, so a probe that needs a few KB costs one block, not megabytes;
// recent blocks are kept, since ffmpeg reads a file's header and index again
// for every seek. The relaying viewer's upload is the scarce thing here.
const BLOCK = 256 * 1024;
const MAX_AHEAD = 6;
const CACHE_BYTES = 64 * 1024 * 1024;
const blocks = new Map(); // `${mediaId}:${n}` -> Promise<Buffer> (insertion order = age)
const relayers = new Map(); // mediaId -> Set<socket>
// Test hook: pretend the server can't reach any link (forces the relay).
const SERVER_FETCH = process.env.LINK_SERVER_FETCH !== 'off';

const getRow = db.prepare('SELECT * FROM media WHERE id = ?');

function fail(message, status = 400) {
  return Object.assign(new Error(message), { status, expose: true });
}

// ------------------------------------------------------------------ addresses
/** The link, cleaned up: http(s) only, no #fragment. */
export function cleanLink(value) {
  let u;
  try {
    u = new URL(String(value || '').trim());
  } catch {
    throw fail('That is not a valid link');
  }
  if (!['http:', 'https:'].includes(u.protocol)) throw fail('Only http:// and https:// links can be played');
  u.hash = '';
  return u.toString();
}

function ownAddresses() {
  const set = new Set();
  for (const list of Object.values(os.networkInterfaces())) for (const a of list || []) set.add(a.address.toLowerCase());
  return set;
}

/** Addresses the server must never open for someone: itself and the like. */
function forbidden(ip, own = ownAddresses()) {
  ip = ip.toLowerCase();
  if (ip.startsWith('::ffff:')) return forbidden(ip.slice(7), own);
  if (own.has(ip)) return true;
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 127 || a === 0 || (a === 169 && b === 254) || a >= 224;
  }
  return ip === '::1' || ip === '::' || ip.startsWith('fe80') || ip.startsWith('ff');
}

/** Resolve the host; null when it doesn't resolve here. Throws when forbidden. */
async function addressesOf(url) {
  const host = new URL(url).hostname.replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host.endsWith('.localhost')) throw fail('That address is not allowed');
  let addrs;
  try {
    addrs = net.isIP(host) ? [host] : (await dns.lookup(host, { all: true })).map((a) => a.address);
  } catch {
    return null;
  }
  const own = ownAddresses();
  if (addrs.some((ip) => forbidden(ip, own))) throw fail('That address is not allowed');
  return addrs;
}

/**
 * Can the server open the link itself? Returns { url, size } (following
 * redirects), null when it can't reach it, and throws when the link answers
 * with something that isn't a video file.
 */
async function serverOpen(link) {
  let url = link;
  for (let hop = 0; hop < 4; hop++) {
    if (!(await addressesOf(url))) return null;
    let res;
    try {
      res = await fetch(url, { headers: { Range: 'bytes=0-0' }, redirect: 'manual', signal: AbortSignal.timeout(6000) });
    } catch {
      return null;
    }
    res.body?.cancel().catch(() => {});
    const to = res.headers.get('location');
    if (res.status >= 300 && res.status < 400 && to) {
      url = new URL(to, url).toString();
      continue;
    }
    checkAnswer(res.status, res.headers.get('content-type'));
    return { url, size: totalSize(res.headers.get('content-range'), res.headers.get('content-length')) };
  }
  throw fail('That link redirects too many times');
}

function checkAnswer(status, type) {
  if (status === 404) throw fail('That link says the file is not there (404)');
  if (status === 401 || status === 403) throw fail(`That link needs a sign-in (${status})`);
  if (status >= 400) throw fail(`That link answered with an error (${status})`);
  if (/text\/html/i.test(type || '')) throw fail('That link opens a web page, not a video file. Copy the link of the video file itself (it usually ends in .mkv or .mp4).');
}

function totalSize(range, length) {
  return Number(/\/(\d+)\s*$/.exec(range || '')?.[1] || length || 0);
}

/** A link worth relaying without asking: it points at a video file. */
export function looksLikeVideoFile(url) {
  try {
    return /\.(mkv|mp4|m4v|mov|avi|webm|ts|m2ts|wmv|flv|mpg|mpeg)$/i.test(decodeURIComponent(new URL(url).pathname));
  } catch {
    return false;
  }
}

// ------------------------------------------------------------------ relay
export function offerRelay(socket, mediaId) {
  const row = getRow.get(String(mediaId || ''));
  if (!row?.ext_url) return false;
  if (!relayers.has(row.id)) relayers.set(row.id, new Set());
  relayers.get(row.id).add(socket);
  return true;
}

export function dropRelayer(socket) {
  for (const [id, set] of relayers) {
    set.delete(socket);
    if (!set.size) relayers.delete(id);
  }
}

export const relayCount = (mediaId) => relayers.get(mediaId)?.size || 0;

/** One piece of a relayed link, fetched by a viewer's browser. */
async function relayRead(row, start, end) {
  const list = [...(relayers.get(row.id) || [])];
  let lastErr = null;
  for (const socket of list) {
    try {
      const r = await socket.timeout(25000).emitWithAck('link:read', { id: row.id, url: row.ext_url, start, end });
      if (r?.error) throw new Error(r.error);
      if (!r?.data) throw new Error('no data');
      checkAnswer(r.status, r.type);
      return { data: Buffer.from(r.data), total: Number(r.total) || 0 };
    } catch (err) {
      lastErr = err;
    }
  }
  throw fail(list.length ? `The browser relaying this link could not read it (${lastErr?.message})` : 'Nobody who can open this link is online. The person who added it needs to keep the room open in Chrome.', 503);
}

/** Bytes start..end (inclusive) of the link, as a stream of Buffers. */
async function* readRange(row, start, end) {
  const e = safeJson(row.ext_info);
  if (e.link?.mode !== 'relay') {
    const res = await fetch(e.link?.url || row.ext_url, { headers: { Range: `bytes=${start}-${end}` }, signal: AbortSignal.timeout(30000) });
    if (!res.ok) throw fail(`The link answered with an error (${res.status})`, 502);
    // A server that ignores Range sends the whole file: skip to `start`.
    let skip = res.status === 206 ? 0 : start;
    let left = end - start + 1;
    for await (const chunk of Readable.fromWeb(res.body)) {
      let c = chunk;
      if (skip) {
        if (c.length <= skip) {
          skip -= c.length;
          continue;
        }
        c = c.subarray(skip);
        skip = 0;
      }
      if (c.length > left) c = c.subarray(0, left);
      left -= c.length;
      yield c;
      if (left <= 0) return;
    }
    return;
  }
  // Relay: blocks in flight (a growing window), handed on in order.
  const size = e.link.size;
  const last = Math.floor(Math.min(end, size - 1) / BLOCK);
  let n = Math.floor(start / BLOCK);
  let next = n;
  let window = 1;
  const queue = [];
  const fill = () => {
    while (queue.length < window && next <= last) queue.push(relayBlock(row, next++, size));
  };
  fill();
  for (; n <= last; n++) {
    const data = await queue.shift();
    window = Math.min(MAX_AHEAD, window * 2);
    fill();
    const from = n === Math.floor(start / BLOCK) ? start - n * BLOCK : 0;
    const to = n === last ? Math.min(end, size - 1) - n * BLOCK + 1 : data.length;
    if (to > from) yield data.subarray(from, to);
  }
}

/** One 256 KB block of a relayed link (shared, cached). */
function relayBlock(row, n, size) {
  const key = `${row.id}:${n}`;
  let p = blocks.get(key);
  if (p) {
    blocks.delete(key); // most recently used goes last
    blocks.set(key, p);
    return p;
  }
  p = relayRead(row, n * BLOCK, Math.min(size, (n + 1) * BLOCK) - 1).then((r) => r.data);
  p.catch(() => blocks.get(key) === p && blocks.delete(key));
  blocks.set(key, p);
  // Each finished block is at most BLOCK bytes: keep the newest that fit.
  while (blocks.size > CACHE_BYTES / BLOCK) blocks.delete(blocks.keys().next().value);
  return p;
}

function drained(res) {
  return new Promise((resolve) => {
    const done = () => {
      res.off('drain', done);
      res.off('close', done);
      resolve();
    };
    res.on('drain', done);
    res.on('close', done);
  });
}

/** Answer a (range) request for the link's bytes. */
async function sendRange(req, res, row, type) {
  const size = safeJson(row.ext_info).link?.size || 0;
  if (!size) return res.status(502).json({ error: 'The size of this video is unknown' });
  const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
  let start = 0;
  let end = size - 1;
  if (m) {
    if (m[1] === '' && m[2] !== '') start = Math.max(0, size - Number(m[2]));
    else {
      start = Number(m[1] || 0);
      if (m[2] !== '') end = Math.min(end, Number(m[2]));
    }
    if (start > end || start >= size) {
      res.setHeader('Content-Range', `bytes */${size}`);
      return res.status(416).end();
    }
    res.status(206).setHeader('Content-Range', `bytes ${start}-${end}/${size}`);
  }
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Content-Type', type);
  res.setHeader('Content-Length', end - start + 1);
  res.setHeader('Cache-Control', 'no-store');
  if (req.method === 'HEAD') return res.end();
  let closed = false;
  res.on('close', () => (closed = true));
  const it = readRange(row, start, end);
  let sent = 0;
  if (process.env.LINK_DEBUG) res.on('close', () => console.error(`[link] range ${start}-${m?.[2] || ''} sent ${(sent / 1e6).toFixed(2)} MB`));
  try {
    for await (const chunk of it) {
      if (closed) break;
      sent += chunk.length;
      if (!res.write(chunk)) await drained(res);
    }
    res.end();
  } catch (err) {
    if (!closed) console.error(`[link] ${row.title}: ${err.message}`);
    res.destroy();
  } finally {
    it.return?.();
  }
}

/** Where ffmpeg reads a link: the link itself, or our relay for it. */
export function linkInput(row) {
  const e = safeJson(row.ext_info);
  if (e.link?.mode === 'relay') {
    return { input: `http://127.0.0.1:${config.port}/internal/link/${row.id}?k=${SECRET}`, pre: ['-protocol_whitelist', 'http,tcp', '-rw_timeout', '60000000'] };
  }
  return {
    input: e.link?.url || row.ext_url,
    pre: ['-protocol_whitelist', 'http,https,tcp,tls', '-reconnect', '1', '-reconnect_on_network_error', '1', '-reconnect_delay_max', '4', '-rw_timeout', '20000000'],
  };
}

const TYPES = { '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm', '.mkv': 'video/x-matroska' };
const typeOf = (row) => TYPES[path.extname(new URL(row.ext_url).pathname).toLowerCase()] || 'application/octet-stream';

/** The video as-is, for devices that can play the file directly. */
export function serveLinkDirect(req, res, row) {
  return sendRange(req, res, row, typeOf(row));
}

/** ffmpeg reading a relayed link (local only, with the secret). */
export function internalLinkRoute(req, res) {
  const k = Buffer.from(String(req.query.k || ''));
  if (k.length !== SECRET.length || !crypto.timingSafeEqual(k, Buffer.from(SECRET))) return res.status(404).end();
  const row = getRow.get(req.params.id);
  if (!row?.ext_url) return res.status(404).end();
  sendRange(req, res, row, 'application/octet-stream');
}

// ------------------------------------------------------------------ adding
const adding = new Map(); // url -> promise (two people pasting the same link)

/**
 * Turn a link into a playable (hidden) library video. `socket` is the person
 * adding it: with `canRelay`, their browser relays when the server can't
 * reach the link.
 */
export function addLink(link, { user, socket, canRelay }) {
  const url = cleanLink(link);
  if (!adding.has(url)) adding.set(url, doAdd(url, { user, socket, canRelay }).finally(() => adding.delete(url)));
  return adding.get(url).then((id) => {
    if (canRelay && socket && safeJson(getRow.get(id)?.ext_info).link?.mode === 'relay') offerRelay(socket, id);
    return id;
  });
}

async function doAdd(url, { user, socket, canRelay }) {
  const existing = db.prepare('SELECT * FROM media WHERE ext_url = ?').get(url);
  const opened = SERVER_FETCH ? await serverOpen(url) : null;
  // Someone's browser already relays it: play that.
  if (!opened && existing?.status === 'ready' && safeJson(existing.ext_info).link?.mode === 'relay' && relayCount(existing.id)) return existing.id;
  if (!opened && !canRelay) {
    throw fail('The server can’t open that link (it may only work on your own internet connection). Open the room in Chrome on a computer with the WatchParty helper, and your browser will pass the video on to everyone.');
  }
  const mode = opened ? 'server' : 'relay';
  if (existing && existing.status === 'ready' && safeJson(existing.ext_info).link?.mode === mode && safeJson(existing.ext_info).tracks) return existing.id;

  const id = existing?.id || newId();
  const name = decodeURIComponent(new URL(url).pathname.split('/').pop() || '') || new URL(url).hostname;
  const title = titleFromFilename(name).slice(0, 120) || 'Video';
  const link = { mode, url: opened?.url || url, size: opened?.size || 0 };
  if (existing) {
    db.prepare("UPDATE media SET status = 'processing', error = NULL, ext_info = ? WHERE id = ?").run(JSON.stringify({ link }), id);
  } else {
    db.prepare(
      `INSERT INTO media (id, title, uploader_id, status, original_name, size, ext_url, ext_info, hidden, created_at)
       VALUES (?, ?, ?, 'processing', ?, 0, ?, ?, 1, ?)`
    ).run(id, title, user?.id || null, name.slice(0, 255), url, JSON.stringify({ link }), Date.now());
  }
  try {
    if (mode === 'relay') {
      offerRelay(socket, id);
      const first = await relayRead(getRow.get(id), 0, 0);
      link.size = first.total;
      if (!link.size) throw fail('Your browser could not tell how big that file is');
      db.prepare('UPDATE media SET ext_info = ? WHERE id = ?').run(JSON.stringify({ link }), id);
    }
    if (!link.size) throw fail('That link does not say how big the file is, so it cannot be streamed');
    const input = linkInput(getRow.get(id));
    const info = JSON.parse(await run(config.ffprobe, ['-v', 'error', ...input.pre, '-print_format', 'json', '-show_format', '-show_streams', input.input]));
    let described;
    try {
      described = describe(info);
    } catch {
      throw fail('That link is not a video file');
    }
    const { video, duration, ext } = described;
    ext.sub = null; // pulling subtitles out of a link means reading the whole file
    db.prepare(
      `UPDATE media SET status = 'ready', progress = 1, error = NULL, duration = ?, width = ?, height = ?, size = ?, ext_info = ?, subtitle_file = ? WHERE id = ?`
    ).run(duration || null, video.width || null, video.height || null, link.size, JSON.stringify({ ...ext, link }), ext.sub ? 'shared' : null, id);
    // A thumbnail is a nice extra: only when the server reads the link itself.
    if (mode === 'server') {
      makeThumb(id, input, duration, ext)
        .then(() => db.prepare("UPDATE media SET thumb_file = 'cache' WHERE id = ?").run(id))
        .catch(() => {});
    }
    return id;
  } catch (err) {
    db.prepare("UPDATE media SET status = 'failed', error = ? WHERE id = ?").run(String(err.message).slice(0, 300), id);
    if (err.expose) throw err;
    console.error(`[link] ${url}: ${err.message}`);
    throw fail(mode === 'relay' ? 'That video could not be read through your browser' : 'The server could not read a video from that link');
  }
}
