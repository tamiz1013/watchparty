import { api, session } from '../api.js';
import { h, icon, toast, brand, formatTime } from '../ui.js';
import { LocalPlayer } from '../players/local.js';
import { openLibrary } from '../library.js';
import { playlistFor, resumePoint, episodeLabel } from '../episodes.js';

/**
 * Watch a library video on your own: no room, no sync. Picks up where you
 * left off, and the next episode follows on its own.
 */
export async function renderWatch(root, { mediaId, onHome, onSettings, onWatch, onWatchTogether }) {
  let current = null;
  const titleEl = h('span.room-name', '…');
  const subEl = h('span.sub');
  const stage = h('div.stage');
  const isGuest = !!session.user?.isGuest;

  const player = new LocalPlayer(stage, {
    onUserAction: () => {}, // solo: the player already did it
    onFullscreen: () => toggleFullscreen(),
    onPick: (m, { autoplay }) => open(m.id, { autoplay, resume: false }),
  });

  const togetherBtn = isGuest
    ? null
    : h('button.btn.sm', { title: 'Start a room with this video and invite friends', onclick: () => current && onWatchTogether(current, player.pos()) }, icon('users'), h('span', 'Watch together'));

  const view = h(
    'div.shell.watch',
    h(
      'div.topbar',
      h('button.btn.icon.sm.ghost', { title: 'Back', onclick: () => onHome() }, icon('back')),
      brand({ compact: true, onClick: () => onHome() }),
      h('div.title', titleEl, subEl),
      h('div.spacer'),
      togetherBtn,
      h('button.btn.sm', { onclick: () => openLibrary({ onPlay: (m) => open(m.id, { autoplay: true }), playLabel: 'Play' }) }, icon('library'), h('span', 'Library')),
      h('button.btn.icon.sm.ghost', { title: 'Settings', onclick: onSettings }, icon('settings'))
    ),
    h('div.watch-stage', stage)
  );
  root.replaceChildren(view);

  function toggleFullscreen() {
    if (document.fullscreenElement) return document.exitFullscreen?.().catch(() => {});
    if (stage.requestFullscreen) return stage.requestFullscreen().catch(() => {});
    // iPhone: only the video element itself can go fullscreen.
    player.video.webkitEnterFullscreen?.();
  }

  async function open(id, { autoplay = true, resume = true } = {}) {
    let item;
    try {
      item = (await api(`/api/media/${encodeURIComponent(id)}`)).item;
    } catch (err) {
      toast(err.message, 'error');
      return onHome();
    }
    if (item.status !== 'ready') {
      toast('That video is not ready yet', 'error');
      return onHome();
    }
    current = item;
    onWatch(item.id); // keep the address bar on /watch/<id>
    titleEl.textContent = item.title;
    subEl.textContent = '';
    document.title = `${item.title} — WatchParty`;
    const from = resume ? resumePoint(item.id) : 0;
    player.load({ kind: 'library', mediaId: item.id, title: item.title, duration: item.duration, hasSubtitles: item.hasSubtitles, shared: item.shared, play: item.play, position: from });
    if (from) toast(`Resuming at ${formatTime(from)}`, 'info', 2500);
    if (autoplay) setTimeout(() => player.play(), 150);
    try {
      const pl = await playlistFor(item.id);
      if (current?.id !== item.id) return;
      player.setPlaylist(pl);
      const ep = episodeLabel(item.title);
      if (pl.folderName) subEl.textContent = `· ${pl.folderName}${ep && pl.list.length > 1 ? ` · ${pl.index + 1} of ${pl.list.length}` : ''}`;
    } catch {
      /* playlist is a bonus */
    }
  }

  const onKey = (e) => {
    if (/^(INPUT|TEXTAREA)$/.test(document.activeElement?.tagName) || e.metaKey || e.ctrlKey || e.altKey) return;
    if (document.querySelector('.modal-backdrop, .drawer')) return;
    if (player.handleKey(e)) e.preventDefault();
  };
  document.addEventListener('keydown', onKey);

  await open(mediaId);

  return () => {
    document.removeEventListener('keydown', onKey);
    player.destroy();
    if (document.fullscreenElement) document.exitFullscreen?.().catch(() => {});
    document.title = 'WatchParty';
  };
}
