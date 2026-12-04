import { api, getSocket, request, session, mediaUrl } from '../api.js';
import { h, icon, clear, avatar, toast, prompt, popupMenu, confirmDialog, brand, formatTime } from '../ui.js';
import { loadLibrary, allProgress, sortMedia, episodeLabel } from '../episodes.js';
import { openLibrary } from '../library.js';

export function renderLobby(root, { onEnterRoom, onWatch, onSettings }) {
  const grid = h('div.room-grid');
  const connEl = h('span.conn', h('span.dot'), 'Connecting…');
  let rooms = [];

  const isGuest = !!session.user?.isGuest;

  async function createRoom() {
    const name = await prompt({ title: 'New room', description: 'Rooms keep their chat and what was playing.', label: 'Room name', placeholder: 'Friday movie night', confirm: 'Create room' });
    if (!name) return;
    try {
      const { item } = await api('/api/rooms', { method: 'POST', body: { name } });
      onEnterRoom(item.id);
    } catch (err) {
      toast(err.message, 'error');
    }
  }

  function render() {
    const cards = rooms.map((r) => {
      const canDelete = session.user?.isAdmin || r.createdBy === session.user?.id;
      return h(
        'div.room-card',
        { onclick: () => onEnterRoom(r.id) },
        canDelete
          ? h(
              'button.btn.icon.sm.ghost.menu-btn',
              {
                title: 'Room options',
                onclick: (e) => {
                  e.stopPropagation();
                  popupMenu(e.currentTarget, [
                    {
                      label: 'Delete room',
                      icon: 'trash',
                      danger: true,
                      onClick: async () => {
                        if (!(await confirmDialog({ title: `Delete “${r.name}”?`, description: 'Its chat history is deleted too.', confirm: 'Delete', danger: true }))) return;
                        api(`/api/rooms/${r.id}`, { method: 'DELETE' }).catch((err) => toast(err.message, 'error'));
                      },
                    },
                  ]);
                },
              },
              icon('more')
            )
          : null,
        h('h3', r.name),
        h('div.now', r.nowPlaying ? [icon('play'), r.nowPlaying] : h('span.dim', 'Nothing playing yet')),
        h(
          'div.foot',
          r.online ? h('span.live-badge', h('span.dot.ok'), `${r.online} watching`) : h('span.dim', { style: { fontSize: '12px' } }, 'Empty'),
          h('div.avatar-stack', (r.people || []).map((p) => avatar(p, 'xs')))
        )
      );
    });
    clear(grid, cards, isGuest ? null : h('div.room-card.new', { onclick: createRoom }, icon('plus'), h('b', 'New room')));
  }

  const continueShelf = h('div.shelf-wrap');
  const recentShelf = h('div.shelf-wrap');
  const view = h(
    'div.shell',
    h(
      'div.topbar',
      brand(),
      h('div.spacer'),
      connEl,
      h('button.btn.sm', { onclick: () => browse() }, icon('library'), h('span', 'Our Library')),
      h('button.btn.icon.sm.ghost', { title: 'Settings', onclick: onSettings }, icon('settings')),
      avatar(session.user)
    ),
    h(
      'div.lobby',
      h(
        'div.lobby-head',
        h('div', h('h1', `Hey ${session.user?.displayName || ''} 👋`), h('div.muted', isGuest ? 'You’re a guest in this room. Jump back in any time.' : 'Pick a room to join your friends, or start a new one.')),
        h('div.row.head-actions', { style: { gap: '10px' } }, h('button.btn.lg', { onclick: () => browse() }, icon('library'), 'Browse library'), isGuest ? null : h('button.btn.primary.lg', { onclick: createRoom }, icon('plus'), 'New room'))
      ),
      continueShelf,
      h('div.section-head', h('h2', 'Rooms'), h('span.muted', 'Watch together, in sync, with chat and voice')),
      grid,
      recentShelf,
      h(
        'div.howto',
        h('div.card', h('div.logo.youtube', { style: { width: '36px', height: '36px', borderRadius: '10px', display: 'grid', placeItems: 'center' } }, icon('play')), h('h4', 'YouTube & Music'), h('p', 'Paste a YouTube or YouTube Music link and it plays for everyone. Whoever presses play, pause or seeks controls it for everyone.')),
        h('div.card', h('div.logo.library', { style: { width: '36px', height: '36px', borderRadius: '10px', display: 'grid', placeItems: 'center' } }, icon('library')), h('h4', 'Your own videos'), h('p', 'Everything in the server’s downloads folder is in Our Library, and anyone can upload more. It plays on any device, phone included.')),
        h('div.card', h('div.logo.link', { style: { width: '36px', height: '36px', borderRadius: '10px', display: 'grid', placeItems: 'center' } }, icon('mic')), h('h4', 'Talk while you watch'), h('p', 'Join voice in a room to talk. Wear headphones so the movie audio does not echo to your friends.'))
      )
    )
  );
  root.replaceChildren(view);
  render();

  // ---------------------------------------------------------------- shelves
  function browse() {
    openLibrary({ onPlay: (m) => onWatch(m.id), playLabel: 'Play' });
  }

  function shelfCard(m, { note, pct } = {}) {
    const ep = episodeLabel(m.title);
    return h(
      'button.shelf-card',
      { title: m.title, onclick: () => onWatch(m.id) },
      h(
        'div.thumb',
        { style: m.hasThumb ? { backgroundImage: `url("${mediaUrl(m.id, 'thumb')}")` } : {} },
        h('span.play-chip', icon('play')),
        ep ? h('span.ep-badge', ep) : null,
        m.duration ? h('span.dur', formatTime(m.duration)) : null,
        pct ? h('div.watched', h('div', { style: { width: `${pct}%` } })) : null
      ),
      h('b', m.title),
      note ? h('small', note) : null
    );
  }

  function shelf(title, sub, cards, action) {
    return [h('div.section-head', h('h2', title), sub ? h('span.muted', sub) : null, h('div.grow'), action || null), h('div.shelf', cards)];
  }

  async function renderShelves() {
    let lib;
    try {
      lib = await loadLibrary({ fresh: true });
    } catch {
      return;
    }
    const ready = lib.items.filter((m) => m.status === 'ready');
    const byId = new Map(ready.map((m) => [m.id, m]));
    const folderName = (id) => lib.folders.find((f) => f.id === id)?.name;
    const progress = allProgress();
    const recent = Object.entries(progress)
      .filter(([id]) => byId.has(id))
      .sort((a, b) => b[1].at - a[1].at);

    // Continue watching: what you stopped half-way, or the episode after one you finished.
    const seen = new Set();
    const cont = [];
    for (const [id, p] of recent) {
      const m = byId.get(id);
      const key = m.folderId || m.id;
      if (seen.has(key)) continue;
      seen.add(key);
      if (!p.done) {
        cont.push(shelfCard(m, { pct: Math.min(100, (p.t / p.d) * 100), note: `${formatTime(p.d - p.t)} left${m.folderId ? ` · ${folderName(m.folderId) || ''}` : ''}` }));
      } else if (m.folderId) {
        const list = sortMedia(ready.filter((x) => x.folderId === m.folderId));
        const next = list[list.findIndex((x) => x.id === m.id) + 1];
        if (next && !progress[next.id]?.done) cont.push(shelfCard(next, { note: `Next episode · ${folderName(m.folderId) || ''}` }));
      }
      if (cont.length >= 12) break;
    }
    clear(continueShelf, cont.length ? shelf('Continue watching', null, cont) : null);

    const latest = [...ready].sort((a, b) => b.createdAt - a.createdAt).slice(0, 14);
    clear(recentShelf, latest.length ? shelf('Recently added', `${ready.length} videos in the library`, latest.map((m) => shelfCard(m, { note: m.folderId ? folderName(m.folderId) : m.duration ? formatTime(m.duration) : '' })), h('button.btn.sm', { onclick: () => browse() }, 'See all')) : null);
  }
  renderShelves();

  const socket = getSocket();
  const onList = (list) => {
    rooms = list;
    render();
  };
  const setConn = () => connEl.replaceChildren(h(`span.dot.${socket.connected ? 'ok' : 'bad'}`), socket.connected ? 'Online' : 'Reconnecting…');
  const onConnect = () => {
    setConn();
    request('rooms:list').then(onList).catch(() => {});
  };
  socket.on('rooms:list', onList);
  socket.on('connect', onConnect);
  socket.on('disconnect', setConn);
  if (socket.connected) onConnect();
  api('/api/rooms').then((r) => onList(r.items)).catch((err) => toast(err.message, 'error'));

  return () => {
    socket.off('rooms:list', onList);
    socket.off('connect', onConnect);
    socket.off('disconnect', setConn);
  };
}
