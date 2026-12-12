import { request } from './api.js';
import { netflixHelper } from './netflix-ext.js';

/*
 * Video links: a link to a video file (a movie on a local FTP/HTTP server)
 * plays for the whole room through the server. When the server can't reach
 * the link but this computer can (an ISP's own FTP server is only open to
 * its customers), the WatchParty helper reads the pieces the server asks for
 * and this page passes them on: a relay. It lasts while this page is open.
 */
const KEY = 'wp.relaying';
// Links this page agreed to relay: url -> mediaId. Kept across reloads.
const relaying = new Map(Object.entries(safeParse(sessionStorage.getItem(KEY))));

function safeParse(text) {
  try {
    return JSON.parse(text || '{}') || {};
  } catch {
    return {};
  }
}
const save = () => sessionStorage.setItem(KEY, JSON.stringify(Object.fromEntries(relaying)));

export const isVideoFileLink = (url) => {
  try {
    return /\.(mkv|mp4|m4v|mov|avi|webm|ts|m2ts|wmv|flv|mpg|mpeg)$/i.test(decodeURIComponent(new URL(url).pathname));
  } catch {
    return false;
  }
};

/** Can this browser open the link (through the helper)? */
async function canOpen(url) {
  if (!netflixHelper.canFetch) return false;
  const r = await netflixHelper.fetchRange(url, 0, 0, 8000);
  return !r.error && r.status < 400 && r.total > 0;
}

/** The server asks for a piece of a link this page relays. */
export async function onRead({ url, start, end } = {}, ack) {
  if (!relaying.has(url)) return ack?.({ error: 'this page does not relay that link' });
  const r = await netflixHelper.fetchRange(url, start, end);
  if (r.error) return ack?.({ error: r.error });
  ack?.({ status: r.status, type: r.contentType, total: r.total, data: r.data });
}

/** Add a link: returns the playable item ({ id, title, link, … }). */
export async function addLink(url) {
  // Try my own connection first: if the server can't reach the link, my
  // browser is the way in.
  const mine = await canOpen(url).catch(() => false);
  if (mine) {
    relaying.set(url, null);
    save();
  }
  const res = await request('link:add', { url, canRelay: mine }, 90000);
  if (res.item.link?.relay) {
    relaying.set(res.item.link.url, res.item.id);
    save();
  } else if (mine) {
    relaying.delete(url);
    save();
  }
  return res.item;
}

/**
 * The room is on a relayed link: offer to relay it too (after a reload, or
 * when someone else added it and my connection can open it as well), so the
 * movie keeps going if the first relay leaves.
 */
export async function offerRelay(source) {
  const link = source?.link;
  if (!link?.relay || !source.mediaId) return false;
  if (!relaying.has(link.url)) {
    if (!isVideoFileLink(link.url) || !(await canOpen(link.url).catch(() => false))) return false;
  }
  relaying.set(link.url, source.mediaId);
  save();
  try {
    await request('link:offer', { mediaId: source.mediaId });
    return true;
  } catch {
    return false;
  }
}

export const isRelaying = (source) => !!source?.link?.relay && relaying.has(source.link.url);
