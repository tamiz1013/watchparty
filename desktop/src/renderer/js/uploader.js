import { api, session } from './api.js';

const CHUNK = 16 * 1024 * 1024; // 16 MB

/*
 * Local-network fast path. When you are on the same Wi-Fi as the server
 * (say, the server is a laptop in the same house), chunks go straight to its
 * LAN address instead of out to the internet and back through a tunnel.
 * The server lists its LAN addresses in /api/info; we use the first one that
 * answers within a second and knows our token.
 */
let lanCache = { server: null, at: 0, base: null };
async function findLanBase() {
  if (lanCache.server === session.server && Date.now() - lanCache.at < 60_000) return lanCache.base;
  let base = null;
  try {
    // An https page may not call plain-http addresses (mixed content).
    const pageIsHttps = typeof location !== 'undefined' && location.protocol === 'https:';
    const info = await api('/api/info');
    for (const url of info.lanUrls || []) {
      if (url === session.server || (pageIsHttps && url.startsWith('http:'))) continue;
      try {
        const res = await fetch(`${url}/api/auth/me`, { headers: { Authorization: `Bearer ${session.token}` }, signal: AbortSignal.timeout(1200) });
        const me = res.ok ? await res.json() : null;
        if (me?.user?.id === session.user?.id) {
          base = url;
          break;
        }
      } catch {
        /* not reachable from here */
      }
    }
  } catch {
    /* use the normal address */
  }
  lanCache = { server: session.server, at: Date.now(), base };
  return base;
}

/**
 * Resumable, chunked uploads. Survives Wi-Fi hiccups and server restarts:
 * on any error it asks the server how much arrived and continues from there.
 * Runs in the background while you keep watching.
 */
class Uploader extends EventTarget {
  constructor() {
    super();
    this.items = [];
  }

  changed() {
    this.dispatchEvent(new Event('change'));
  }

  add(files, { folderId = null } = {}) {
    for (const file of files) {
      const item = { key: crypto.randomUUID(), file, name: file.name, size: file.size, folderId, sent: 0, status: 'waiting', error: null, speed: 0, uploadId: null, abort: null, lan: false };
      this.items.push(item);
    }
    this.changed();
    this.pump();
  }

  get active() {
    return this.items.filter((i) => ['waiting', 'uploading'].includes(i.status));
  }

  async pump() {
    if (this.items.some((i) => i.status === 'uploading')) return;
    const next = this.items.find((i) => i.status === 'waiting');
    if (!next) return;
    await this.run(next);
    this.pump();
  }

  async run(item) {
    item.status = 'uploading';
    item.error = null;
    this.changed();
    try {
      if (!item.uploadId) {
        const res = await api('/api/uploads', { method: 'POST', body: { filename: item.name, size: item.size, folderId: item.folderId || undefined } });
        item.uploadId = res.id;
        item.sent = res.received;
      } else {
        const res = await api(`/api/uploads/${item.uploadId}`);
        item.sent = res.received;
      }

      let base = (await findLanBase()) || session.server;
      item.lan = base !== session.server;
      this.changed();
      let retries = 0;
      let windowStart = performance.now();
      let windowBytes = 0;
      while (item.sent < item.size) {
        if (item.status === 'cancelled') return;
        const blob = item.file.slice(item.sent, Math.min(item.size, item.sent + CHUNK));
        const controller = new AbortController();
        item.abort = () => controller.abort();
        try {
          const res = await fetch(`${base}/api/uploads/${item.uploadId}`, {
            method: 'PATCH',
            headers: { Authorization: `Bearer ${session.token}`, 'Upload-Offset': String(item.sent), 'Content-Type': 'application/octet-stream' },
            body: blob,
            signal: controller.signal,
          });
          const data = await res.json().catch(() => ({}));
          if (res.status === 409 || res.status === 400) {
            item.sent = data.received ?? item.sent;
            continue;
          }
          if (!res.ok) throw new Error(data.error || `Upload failed (${res.status})`);
          windowBytes += data.received - item.sent;
          item.sent = data.received;
          retries = 0;
          const elapsed = (performance.now() - windowStart) / 1000;
          if (elapsed > 1.5) {
            item.speed = windowBytes / elapsed;
            windowStart = performance.now();
            windowBytes = 0;
          }
          if (data.mediaId) item.mediaId = data.mediaId;
          this.changed();
        } catch (err) {
          if (item.status === 'cancelled') return;
          if (err.name === 'AbortError') throw err;
          if (item.lan) {
            // Left the Wi-Fi? Carry on over the normal address.
            base = session.server;
            item.lan = false;
            lanCache.at = 0;
          }
          if (++retries > 8) throw err;
          item.error = `Connection lost — retrying (${retries})…`;
          this.changed();
          await new Promise((r) => setTimeout(r, Math.min(15000, 1000 * 2 ** retries)));
          const res = await api(`/api/uploads/${item.uploadId}`).catch(() => null);
          if (res) item.sent = res.received;
          item.error = null;
        }
      }
      item.status = 'done';
      item.abort = null;
      this.changed();
      setTimeout(() => {
        this.items = this.items.filter((i) => i !== item);
        this.changed();
      }, 4000);
    } catch (err) {
      if (item.status === 'cancelled') return;
      item.status = 'failed';
      item.error = err.message;
      this.changed();
    }
  }

  retry(item) {
    item.status = 'waiting';
    item.error = null;
    this.changed();
    this.pump();
  }

  cancel(item) {
    const wasUploading = item.status === 'uploading';
    item.status = 'cancelled';
    item.abort?.();
    if (item.uploadId) api(`/api/uploads/${item.uploadId}`, { method: 'DELETE' }).catch(() => {});
    this.items = this.items.filter((i) => i !== item);
    this.changed();
    if (wasUploading) this.pump();
  }
}

export const uploader = new Uploader();
