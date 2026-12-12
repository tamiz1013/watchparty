// Talks to the WatchParty Netflix helper (a small Chrome extension, see
// server/extension/). Netflix can't play inside another website, so it plays
// in the viewer's own Netflix tab and the helper links that tab to the room.
const listeners = new Set();
let version = document.documentElement.dataset.wpNetflix || null;
let linked = false;
let lastState = null; // the linked Netflix tab's latest report
const fetches = new Map(); // rid -> { resolve, timer }
let rids = 0;

window.addEventListener('message', (e) => {
  if (e.source !== window || e.data?.wpExt !== 'out') return;
  const msg = e.data;
  if (msg.type === 'pong') version = msg.version;
  if (msg.type === 'fetched') {
    const f = fetches.get(msg.rid);
    if (f) {
      fetches.delete(msg.rid);
      clearTimeout(f.timer);
      f.resolve(msg);
    }
    return;
  }
  if (msg.type === 'link') {
    linked = !!msg.open;
    if (!linked) lastState = null;
  }
  if (msg.state) {
    linked = true;
    lastState = msg.state;
  }
  for (const fn of listeners) fn(msg);
});

export const netflixHelper = {
  // I opened Netflix to pick something for the room: until then (ms), the
  // first title my Netflix tab shows becomes the room's.
  pickingUntil: 0,
  /** The helper's version, or null when it is not installed. */
  get version() {
    return version || document.documentElement.dataset.wpNetflix || null;
  },
  get installed() {
    return !!this.version;
  },
  /** What the linked Netflix tab last reported ({ videoId, time, paused, … }). */
  get lastState() {
    return lastState;
  },
  /** A Netflix tab is open and linked to this page. */
  get linked() {
    return linked;
  },
  /** Version 1.1 and later can read video links for the room (the relay). */
  get canFetch() {
    const [a, b] = String(this.version || '0').split('.').map(Number);
    return a > 1 || (a === 1 && b >= 1);
  },
  /**
   * Bytes start..end of a video link, read by the helper (so links only this
   * computer's internet connection can open still play for the room).
   * Resolves { status, contentType, total, data: ArrayBuffer } or { error }.
   */
  fetchRange(url, start, end, timeout = 25000) {
    const rid = ++rids;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        fetches.delete(rid);
        resolve({ error: 'the helper did not answer' });
      }, timeout);
      fetches.set(rid, { resolve, timer });
      this.send({ cmd: 'fetch', rid, url, start, end });
    });
  },
  /** Chrome, Edge, Brave and friends on a computer can run the helper. */
  get supported() {
    const ua = navigator.userAgent;
    return /Chrome|Chromium|Edg\//.test(ua) && !/Android|Mobile|iPhone|iPad/.test(ua);
  },
  send(msg) {
    window.postMessage({ wpExt: 'in', ...msg }, location.origin);
  },
  /** Open a Netflix page in the linked tab (or a new one). */
  open(url, { focus = true } = {}) {
    this.send({ cmd: 'open', url, focus });
  },
  on(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  },
  /** Ask again, for a helper that was installed after this page loaded. */
  ping() {
    this.send({ cmd: 'ping' });
  },
};
