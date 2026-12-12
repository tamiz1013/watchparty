// Links one WatchParty room tab with one Netflix tab and passes messages
// between them: commands (play, pause, seek, open) one way, the Netflix
// player's state and the viewer's own actions the other way.
const sites = new Map(); // tabId -> port (WatchParty pages)
const netflix = new Map(); // tabId -> port (Netflix pages)
const lastState = new Map(); // Netflix tabId -> latest player state
let link = null; // { site, netflix }: kept in session storage, survives restarts

const ready = chrome.storage.session
  .get('link')
  .then((r) => {
    link = r.link || null;
  })
  .catch(() => {});
const save = () => chrome.storage.session.set({ link }).catch(() => {});

function netflixUrl(url) {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && u.hostname === 'www.netflix.com' ? u.toString() : null;
  } catch {
    return null;
  }
}

function toSite(msg) {
  if (link) sites.get(link.site)?.postMessage(msg);
}

chrome.runtime.onConnect.addListener(async (port) => {
  await ready;
  const tabId = port.sender?.tab?.id;
  const map = port.name === 'site' ? sites : port.name === 'netflix' ? netflix : null;
  if (tabId == null || !map) return port.disconnect();
  map.set(tabId, port);
  port.onDisconnect.addListener(() => {
    if (map.get(tabId) === port) map.delete(tabId);
  });
  if (port.name === 'site') {
    port.onMessage.addListener((msg) => {
      if (msg.cmd === 'fetch') return relayFetch(port, msg);
      fromSite(tabId, msg).catch(() => {});
    });
    port.postMessage({ type: 'link', open: link?.site === tabId && netflix.has(link.netflix) });
  } else {
    port.onMessage.addListener((msg) => {
      if (msg.state) lastState.set(tabId, msg.state);
      if (link?.netflix === tabId) toSite(msg);
    });
  }
});

// ---- video links: read a piece of a video file the room's server can't reach
// (an ISP's own FTP server, a box on this network) and hand it to the room
// page, which passes it on to the server. Only byte ranges of the link the
// page asks for; nothing is kept.
function base64(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

async function relayFetch(port, { rid, url, start, end }) {
  const reply = (msg) => {
    try {
      port.postMessage({ type: 'fetched', rid, ...msg });
    } catch {
      /* the page went away */
    }
  };
  try {
    const u = new URL(url);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('not a web link');
    start = Math.max(0, Math.floor(Number(start) || 0));
    end = Math.max(start, Math.floor(Number(end) || 0));
    const want = end - start + 1;
    if (want > 4 * 1024 * 1024) throw new Error('piece too big');
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 20000);
    const res = await fetch(url, { headers: { Range: `bytes=${start}-${end}` }, credentials: 'omit', cache: 'no-store', signal: ctrl.signal });
    const total = Number(/\/(\d+)\s*$/.exec(res.headers.get('content-range') || '')?.[1] || (res.status === 200 ? res.headers.get('content-length') : 0) || 0);
    // A server that ignores Range sends the whole file: read only what we need.
    let skip = res.status === 206 ? 0 : start;
    const out = new Uint8Array(want);
    let got = 0;
    const reader = res.body.getReader();
    while (got < want) {
      const { done, value } = await reader.read();
      if (done) break;
      let v = value;
      if (skip) {
        if (v.length <= skip) {
          skip -= v.length;
          continue;
        }
        v = v.subarray(skip);
        skip = 0;
      }
      const n = Math.min(v.length, want - got);
      out.set(v.subarray(0, n), got);
      got += n;
    }
    reader.cancel().catch(() => {});
    clearTimeout(timer);
    reply({ status: res.status, contentType: res.headers.get('content-type'), total, data: base64(out.subarray(0, got)) });
  } catch (err) {
    reply({ error: err.name === 'AbortError' ? 'timed out' : err.message || 'failed' });
  }
}

async function focusNetflix() {
  const tab = await chrome.tabs.update(link.netflix, { active: true });
  await chrome.windows.update(tab.windowId, { focused: true });
}

async function fromSite(tabId, msg) {
  if (msg.cmd === 'open') {
    const url = netflixUrl(msg.url);
    if (!url) return;
    const wanted = url.match(/\/watch\/(\d+)/)?.[1];
    let target = link?.netflix ?? null;
    if (target != null) {
      try {
        // Already on that video: just bring it forward instead of reloading.
        if (wanted && lastState.get(target)?.videoId === wanted && netflix.has(target)) {
          link = { site: tabId, netflix: target };
          save();
          if (msg.focus !== false) await focusNetflix();
          return;
        }
        await chrome.tabs.update(target, { url, ...(msg.focus !== false ? { active: true } : {}) });
      } catch {
        target = null; // that tab was closed
      }
    }
    if (target == null) target = (await chrome.tabs.create({ url, active: msg.focus !== false })).id;
    link = { site: tabId, netflix: target };
    save();
    if (msg.focus !== false) await focusNetflix().catch(() => {});
    return;
  }
  if (link?.site !== tabId) return;
  if (msg.cmd === 'focus') return focusNetflix();
  if (['play', 'pause', 'seek', 'notice'].includes(msg.cmd)) netflix.get(link.netflix)?.postMessage(msg);
}

chrome.tabs.onRemoved.addListener(async (tabId) => {
  await ready;
  lastState.delete(tabId);
  if (!link) return;
  if (link.netflix === tabId) {
    toSite({ type: 'link', open: false });
    link = { ...link, netflix: null };
    save();
  } else if (link.site === tabId) {
    link = null;
    save();
  }
});
