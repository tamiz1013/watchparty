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
    port.onMessage.addListener((msg) => fromSite(tabId, msg).catch(() => {}));
    port.postMessage({ type: 'link', open: link?.site === tabId && netflix.has(link.netflix) });
  } else {
    port.onMessage.addListener((msg) => {
      if (msg.state) lastState.set(tabId, msg.state);
      if (link?.netflix === tabId) toSite(msg);
    });
  }
});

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
