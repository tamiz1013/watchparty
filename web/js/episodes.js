import { api } from './api.js';

/*
 * Episode order, playlists ("the other videos in this folder") and how far
 * you got in each video, so the next episode can follow and you can resume.
 */
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
export const compareNames = (a, b) => collator.compare(String(a || ''), String(b || ''));

/** { season, episode } from "Show S01E02 - Name", "Episode 3", "Ep 12"… */
export function episodeInfo(title) {
  const t = String(title || '');
  const se = t.match(/\bS(\d{1,2})\s?E(\d{1,3})\b/i) || t.match(/\b(\d{1,2})x(\d{1,3})\b/);
  if (se) return { season: Number(se[1]), episode: Number(se[2]) };
  const ep = t.match(/\b(?:Episode|Ep\.?)\s?(\d{1,3})\b/i);
  return ep ? { season: 0, episode: Number(ep[1]) } : null;
}

/** "S1 · E2" style label, or null. */
export function episodeLabel(title) {
  const e = episodeInfo(title);
  if (!e) return null;
  return e.season ? `S${e.season} · E${e.episode}` : `E${e.episode}`;
}

/** Episodes in season/episode order, everything else in natural name order. */
export function compareMedia(a, b) {
  const ea = episodeInfo(a.title);
  const eb = episodeInfo(b.title);
  if (ea && eb) return ea.season - eb.season || ea.episode - eb.episode || compareNames(a.title, b.title);
  return compareNames(a.title, b.title);
}
export const sortMedia = (list) => [...list].sort(compareMedia);

// ---------------------------------------------------------------- library cache
let cache = { at: 0, items: null, folders: null, pending: null };
export function invalidateLibrary() {
  cache = { at: 0, items: null, folders: null, pending: null };
}
export async function loadLibrary({ fresh = false } = {}) {
  if (!fresh && cache.items && Date.now() - cache.at < 30_000) return cache;
  cache.pending ||= Promise.all([api('/api/media'), api('/api/folders').catch(() => ({ items: [] }))])
    .then(([media, folders]) => {
      cache = { at: Date.now(), items: media.items, folders: folders.items, pending: null };
      return cache;
    })
    .catch((err) => {
      cache.pending = null;
      throw err;
    });
  return cache.pending;
}

/** The ready videos in the same folder as `mediaId`, in episode order. */
export async function playlistFor(mediaId) {
  const { items, folders } = await loadLibrary();
  const me = items.find((m) => m.id === mediaId);
  if (!me?.folderId) return { list: me ? [me] : [], index: 0, folderName: null };
  const list = sortMedia(items.filter((m) => m.folderId === me.folderId && m.status === 'ready'));
  return { list, index: list.findIndex((m) => m.id === mediaId), folderName: folders.find((f) => f.id === me.folderId)?.name || null };
}

// ---------------------------------------------------------------- progress (this browser)
const PROGRESS_KEY = 'watchparty.progress.v1';
export function allProgress() {
  try {
    return JSON.parse(localStorage.getItem(PROGRESS_KEY) || '{}');
  } catch {
    return {};
  }
}
export function saveProgress(mediaId, t, d) {
  if (!mediaId || !d || !Number.isFinite(t)) return;
  const all = allProgress();
  if (t < 5 && !all[mediaId]) return;
  all[mediaId] = { t: Math.round(t), d: Math.round(d), at: Date.now(), done: t > d - Math.min(90, d * 0.05) };
  const keys = Object.keys(all);
  if (keys.length > 300) keys.sort((a, b) => all[a].at - all[b].at).slice(0, keys.length - 300).forEach((k) => delete all[k]);
  localStorage.setItem(PROGRESS_KEY, JSON.stringify(all));
}
export function progressOf(mediaId) {
  return allProgress()[mediaId] || null;
}
/** Where to start: where you stopped, unless you barely began or finished it. */
export function resumePoint(mediaId) {
  const p = progressOf(mediaId);
  return p && !p.done && p.t >= 30 ? p.t : 0;
}
