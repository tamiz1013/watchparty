import { io } from '../../../node_modules/socket.io-client/dist/socket.io.esm.min.js';

const KEY = 'watchparty.session.v1';

/** Running in a normal browser (served by the server) rather than the desktop app. */
export const IS_WEB = !window.desktop;
export const DOWNLOAD_URL = 'https://tamiz1013.github.io/watchparty/';

/** Persistent session: server address + token + user. */
export const session = {
  server: '',
  token: '',
  user: null,
  load() {
    try {
      Object.assign(this, JSON.parse(localStorage.getItem(KEY) || '{}'));
    } catch {
      /* ignore */
    }
    // In the browser the server is simply the site we were loaded from.
    if (IS_WEB) this.server = location.origin;
    return this;
  },
  save() {
    localStorage.setItem(KEY, JSON.stringify({ server: this.server, token: this.token, user: this.user }));
  },
  signOut() {
    this.token = '';
    this.user = null;
    this.save();
  },
};

export function normalizeServer(input) {
  let s = String(input || '').trim();
  if (!s) return '';
  if (!/^https?:\/\//i.test(s)) s = (/^(localhost|127\.|\d+\.\d+\.\d+\.\d+|\[)/.test(s) ? 'http://' : 'https://') + s;
  return s.replace(/\/+$/, '');
}

export class ApiError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

export async function api(path, { method = 'GET', body, headers = {}, server = session.server, raw = false, signal } = {}) {
  const init = { method, headers: { ...headers }, signal };
  if (session.token) init.headers.Authorization = `Bearer ${session.token}`;
  if (body !== undefined && !(body instanceof Blob) && typeof body !== 'string') {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  } else if (body !== undefined) {
    init.body = body;
  }
  let res;
  try {
    res = await fetch(`${server}${path}`, init);
  } catch (err) {
    if (err.name === 'AbortError') throw err;
    throw new ApiError('Cannot reach the server. Check the address and your connection.', 0);
  }
  if (raw) return res;
  const data = res.status === 204 ? null : await res.json().catch(() => null);
  if (!res.ok) {
    if (res.status === 401 && session.token && path !== '/api/auth/login') {
      window.dispatchEvent(new CustomEvent('session-expired'));
    }
    throw new ApiError(data?.error || `Request failed (${res.status})`, res.status);
  }
  return data;
}

export function mediaUrl(id, kind = 'stream') {
  return `${session.server}/api/media/${encodeURIComponent(id)}/${kind}?token=${encodeURIComponent(session.token)}`;
}

// ------------------------------------------------------------------ socket
let socket = null;

export function connectSocket() {
  if (socket) return socket;
  socket = io(session.server, {
    auth: { token: session.token },
    transports: ['websocket', 'polling'],
    reconnectionDelay: 800,
    reconnectionDelayMax: 6000,
  });
  socket.on('connect_error', (err) => {
    if (err.message === 'unauthorized') window.dispatchEvent(new CustomEvent('session-expired'));
  });
  return socket;
}

export function getSocket() {
  return socket;
}

export function disconnectSocket() {
  socket?.disconnect();
  socket = null;
}

/** emit with ack as a promise (rejects on { error }). */
export function request(event, payload, timeout = 8000) {
  return new Promise((resolve, reject) => {
    if (!socket) return reject(new Error('Not connected'));
    const args = payload === undefined ? [event] : [event, payload];
    socket.timeout(timeout).emit(...args, (err, res) => {
      if (err) return reject(new Error('The server did not answer in time'));
      if (res?.error) return reject(new Error(res.error));
      resolve(res);
    });
  });
}

/**
 * Server clock: NTP-style offset estimate. serverNow() ≈ Date.now() on the
 * server, so everyone agrees on where the movie should be.
 */
export const clock = {
  offset: 0,
  rtt: 0,
  async sync(samples = 5) {
    const results = [];
    for (let i = 0; i < samples; i++) {
      const t0 = Date.now();
      try {
        const { serverTime } = await request('time:ping', t0, 3000);
        const t1 = Date.now();
        results.push({ rtt: t1 - t0, offset: serverTime - (t0 + t1) / 2 });
      } catch {
        /* skip sample */
      }
      await new Promise((r) => setTimeout(r, 120));
    }
    if (!results.length) return;
    results.sort((a, b) => a.rtt - b.rtt);
    const best = results.slice(0, Math.max(1, Math.ceil(results.length / 2)));
    this.offset = best.reduce((s, r) => s + r.offset, 0) / best.length;
    this.rtt = best[0].rtt;
  },
  now() {
    return Date.now() + this.offset;
  },
};
