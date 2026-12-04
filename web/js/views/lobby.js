import { api, getSocket, request, session } from '../api.js';
import { h, icon, clear, avatar, toast, prompt, popupMenu, confirmDialog } from '../ui.js';
import { openLibrary } from '../library.js';

export function renderLobby(root, { onEnterRoom, onSettings }) {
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

  const view = h(
    'div.shell',
    h(
      'div.topbar',
      h('div.brand', h('div.brand-mark', { html: '<svg viewBox="0 0 24 24"><path d="M6 4.5v15l13-7.5z"/></svg>' }), 'WatchParty'),
      h('div.spacer'),
      connEl,
      h('button.btn.sm', { onclick: () => openLibrary() }, icon('library'), 'Our Library'),
      h('button.btn.icon.sm.ghost', { title: 'Settings', onclick: onSettings }, icon('settings')),
      avatar(session.user)
    ),
    h(
      'div.lobby',
      h(
        'div.lobby-head',
        h('div', h('h1', `Hey ${session.user?.displayName || ''} 👋`), h('div.muted', isGuest ? 'You’re a guest in this room. Jump back in any time.' : 'Pick a room to join your friends, or start a new one.')),
        isGuest ? null : h('button.btn.primary.lg', { onclick: createRoom }, icon('plus'), 'New room')
      ),
      grid,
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
