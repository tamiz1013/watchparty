import { api, getSocket, request, session, mediaUrl } from '../api.js';
import { h, icon, clear, avatar, toast, prompt, modal, popupMenu, confirmDialog, brand, formatTime } from '../ui.js';
import { openPeople } from '../people.js';
import { loadLibrary, allProgress, sortMedia, episodeLabel } from '../episodes.js';
import { openLibrary } from '../library.js';

export function renderLobby(root, { onEnterRoom, onWatch, onSettings }) {
  const grid = h('div.room-grid');
  const connEl = h('span.conn', h('span.dot'), 'Connecting…');
  let rooms = [];

  const isGuest = !!session.user?.isGuest;

  function createRoom() {
    let isPrivate = false;
    const nameInput = h('input.input', { placeholder: 'Friday movie night', maxlength: 48 });
    const errorEl = h('div.error-text');
    const option = (priv, ic, title, text) =>
      h('button.privacy-opt', { type: 'button', onclick: () => pick(priv) }, h('span.pick-ic', icon(ic)), h('span', h('b', title), h('small', text)), h('span.radio'));
    const optPublic = option(false, 'globe', 'Public', 'Everyone on this server can see it and join, guests included.');
    const optPrivate = option(true, 'lock', 'Private', 'Only people you invite. Others can ask to join and you let them in.');
    const pick = (priv) => {
      isPrivate = priv;
      optPublic.classList.toggle('on', !priv);
      optPrivate.classList.toggle('on', priv);
    };
    pick(false);
    modal({
      title: 'New room',
      description: 'Rooms keep their chat and what was playing.',
      body: h('div.stack', { style: { gap: '14px' } }, h('div.field', h('label', 'Room name'), nameInput), h('div.field', h('label', 'Who can join'), h('div.privacy-choice', optPublic, optPrivate)), errorEl),
      actions: [
        { label: 'Cancel' },
        {
          label: 'Create room',
          kind: 'primary',
          submit: true,
          onClick: async (close) => {
            const name = nameInput.value.trim();
            if (!name) return (errorEl.textContent = 'Give the room a name');
            try {
              const { item } = await api('/api/rooms', { method: 'POST', body: { name, isPrivate } });
              close();
              onEnterRoom(item.id);
            } catch (err) {
              errorEl.textContent = err.message;
            }
          },
        },
      ],
    });
  }

  function people(room) {
    openPeople({ room, onOpenRoom: onEnterRoom });
  }

  async function updateRoom(r, body, done) {
    try {
      await api(`/api/rooms/${encodeURIComponent(r.id)}`, { method: 'PATCH', body });
      if (done) toast(done, 'success');
    } catch (err) {
      toast(err.message, 'error');
    }
  }

  function roomMenu(r) {
    const items = [];
    if (r.canInvite) items.push({ label: 'Invite people…', icon: 'userPlus', onClick: () => people(r) });
    if (r.canManage) {
      items.push({
        label: r.isPrivate ? 'Make public' : 'Make private',
        icon: r.isPrivate ? 'globe' : 'lock',
        onClick: () => updateRoom(r, { isPrivate: !r.isPrivate }, r.isPrivate ? `“${r.name}” is public now` : `“${r.name}” is private now: only invited people can join`),
      });
      items.push({
        label: 'Rename',
        icon: 'edit',
        onClick: async () => {
          const name = await prompt({ title: 'Rename room', label: 'Room name', value: r.name, confirm: 'Rename' });
          if (name && name !== r.name) updateRoom(r, { name });
        },
      });
      items.push('-', {
        label: 'Delete room',
        icon: 'trash',
        danger: true,
        onClick: async () => {
          if (!(await confirmDialog({ title: `Delete “${r.name}”?`, description: 'Its chat history is deleted too.', confirm: 'Delete', danger: true }))) return;
          api(`/api/rooms/${r.id}`, { method: 'DELETE' }).catch((err) => toast(err.message, 'error'));
        },
      });
    } else if (r.invited && r.isPrivate) {
      items.push({
        label: 'Remove from my rooms',
        icon: 'x',
        onClick: () => api(`/api/rooms/${encodeURIComponent(r.id)}/invites/${encodeURIComponent(session.user.id)}`, { method: 'DELETE' }).catch((err) => toast(err.message, 'error')),
      });
    }
    return items;
  }

  const hueOf = (id) => {
    let x = 0;
    for (const c of id) x = (x * 33 + c.charCodeAt(0)) % 360;
    return x;
  };

  function coverStyle(r) {
    const img = r.coverMediaId ? mediaUrl(r.coverMediaId, 'thumb') : r.coverUrl;
    return { '--hue': String(hueOf(r.id)), ...(img ? { backgroundImage: `url("${img}")` } : {}) };
  }

  function render() {
    const cards = rooms.map((r) => {
      const items = roomMenu(r);
      const live = r.online > 0;
      const playing = r.nowPlaying || r.lastPlayed;
      return h(
        `div.room-card${r.invited ? '.invited' : ''}${live ? '.is-live' : ''}`,
        { onclick: () => onEnterRoom(r.id), tabIndex: 0, onkeydown: (e) => e.key === 'Enter' && onEnterRoom(r.id) },
        h(
          `div.room-cover${r.coverMediaId || r.coverUrl ? '.has-img' : ''}`,
          { style: coverStyle(r) },
          h(
            'div.room-tags',
            r.isPrivate ? h('span.tag.glass', { title: 'Only invited people can join' }, icon('lock'), 'Private') : h('span.tag.glass', icon('globe'), 'Public'),
            r.invited ? h('span.tag.accent', 'Invited') : null
          ),
          live ? h('span.live-pill', h('span.pulse'), 'Live') : null,
          h('span.cover-mark', icon(r.sourceKind === 'library' || !r.sourceKind ? 'library' : 'play')),
          items.length
            ? h(
                'button.btn.icon.sm.menu-btn',
                {
                  title: 'Room options',
                  onclick: (e) => {
                    e.stopPropagation();
                    popupMenu(e.currentTarget, items);
                  },
                },
                icon('more')
              )
            : null
        ),
        h(
          'div.room-body',
          h('h3', r.name),
          h('div.now', playing ? [icon(r.nowPlaying ? 'play' : 'history'), h('span', r.nowPlaying ? r.nowPlaying : `Last: ${r.lastPlayed}`)] : h('span.dim', 'Nothing played yet')),
          h(
            'div.foot',
            live ? h('span.live-badge', h('span.dot.ok'), `${r.online} watching`) : h('span.dim.by', r.creatorName ? `By ${r.creatorName}` : 'Empty'),
            h('div.avatar-stack', (r.people || []).map((p) => avatar(p, 'xs')))
          )
        )
      );
    });
    statRooms.textContent = String(rooms.filter((r) => r.online > 0).length);
    clear(
      grid,
      cards,
      isGuest
        ? cards.length
          ? null
          : h('div.room-card.empty-rooms', h('b', 'No open rooms right now'), h('span.dim', 'Watch something from the library, or wait for a friend to start a room. It shows up here by itself.'))
        : h('button.room-card.new', { type: 'button', onclick: createRoom }, h('span.new-ic', icon('plus')), h('b', 'New room'), h('span.dim', 'Public or private'))
    );
  }

  const greeting = () => {
    const hr = new Date().getHours();
    return hr < 5 ? 'Up late' : hr < 12 ? 'Good morning' : hr < 18 ? 'Good afternoon' : 'Good evening';
  };
  const stat = (el, label, ic) => h('div.stat', h('span.stat-ic', icon(ic)), h('div', el, h('small', label)));
  const statOnline = h('b', '0');
  const statRooms = h('b', '0');
  const statVideos = h('b', '–');
  const heroBg = h('div.hero-bg');
  const heroCta = h('div.hero-actions');
  const heroNote = h('p.hero-sub', isGuest ? 'You’re a guest: watch anything from the library on your own, or join an open room.' : 'Start a room, invite friends and watch in sync, with voice and chat.');
  function renderCta(featured) {
    clear(
      heroCta,
      featured ? h('button.btn.primary.lg', { onclick: () => onWatch(featured.m.id), title: featured.m.title }, icon('play'), h('span.ellipsis', `${featured.verb} ${featured.m.title}`)) : null,
      isGuest ? null : h(`button.btn.lg${featured ? '.glass' : '.primary'}`, { onclick: createRoom }, icon('plus'), 'New room'),
      h('button.btn.lg.glass', { onclick: () => browse() }, icon('library'), 'Browse library')
    );
  }
  renderCta(null);
  const hero = h(
    'section.hero',
    heroBg,
    h(
      'div.hero-inner',
      h(
        'div.hero-text',
        h('div.eyebrow', greeting()),
        h('h1', `${session.user?.displayName || ''}`),
        heroNote,
        heroCta
      ),
      h('div.hero-stats', stat(statOnline, 'online now', 'users'), stat(statRooms, 'live rooms', 'play'), stat(statVideos, 'videos', 'library'))
    )
  );

  const continueShelf = h('div.shelf-wrap');
  const peopleBtnCount = h('span.badge.green.hidden');
  const recentShelf = h('div.shelf-wrap');
  const view = h(
    'div.shell',
    h(
      'div.topbar',
      brand(),
      h('div.spacer'),
      connEl,
      h('button.btn.sm', { title: 'Everyone on this server', onclick: () => people(null) }, icon('users'), h('span', 'People'), peopleBtnCount),
      h('button.btn.sm', { onclick: () => browse() }, icon('library'), h('span', 'Our Library')),
      h('button.btn.icon.sm.ghost', { title: 'Settings', onclick: onSettings }, icon('settings')),
      avatar(session.user)
    ),
    h(
      'div.lobby',
      hero,
      continueShelf,
      h('div.section-head', h('h2', 'Rooms'), h('span.muted', 'Watch together, in sync, with chat and voice')),
      grid,
      recentShelf,
      h('div.section-head', h('h2', 'How it works')),
      h(
        'div.howto',
        h('div.card', h('div.howto-ic.yt', icon('play')), h('h4', 'YouTube & Music'), h('p', 'Paste a YouTube or YouTube Music link and it plays for everyone. Whoever presses play, pause or seeks controls it for everyone.')),
        h('div.card', h('div.howto-ic.lib', icon('library')), h('h4', 'Your own videos'), h('p', 'Everything in the server’s downloads folder is in Our Library, and moderators add more. It plays on any device, phone included.')),
        h('div.card', h('div.howto-ic.voice', icon('mic')), h('h4', 'Talk while you watch'), h('p', 'Join voice in a room to talk. Wear headphones so the movie audio does not echo to your friends.'))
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
    let featuredId = null;
    let featuredVerb = 'Resume';
    for (const [id, p] of recent) {
      const m = byId.get(id);
      const key = m.folderId || m.id;
      if (seen.has(key)) continue;
      seen.add(key);
      if (!p.done) {
        featuredId ||= m.id;
        cont.push(shelfCard(m, { pct: Math.min(100, (p.t / p.d) * 100), note: `${formatTime(p.d - p.t)} left${m.folderId ? ` · ${folderName(m.folderId) || ''}` : ''}` }));
      } else if (m.folderId) {
        const list = sortMedia(ready.filter((x) => x.folderId === m.folderId));
        const next = list[list.findIndex((x) => x.id === m.id) + 1];
        if (next && !progress[next.id]?.done && !featuredId) (featuredId = next.id), (featuredVerb = 'Up next:');
        if (next && !progress[next.id]?.done) cont.push(shelfCard(next, { note: `Next episode · ${folderName(m.folderId) || ''}` }));
      }
      if (cont.length >= 12) break;
    }
    clear(continueShelf, cont.length ? shelf('Continue watching', null, cont) : null);
    statVideos.textContent = String(ready.length);
    const latestOne = [...ready].sort((a, b) => b.createdAt - a.createdAt)[0];
    const featured = featuredId ? { m: byId.get(featuredId), verb: featuredVerb } : latestOne ? { m: latestOne, verb: 'Play' } : null;
    if (featured?.m?.hasThumb) heroBg.style.backgroundImage = `url("${mediaUrl(featured.m.id, 'thumb')}")`;
    heroBg.classList.toggle('has-img', !!featured?.m?.hasThumb);
    renderCta(featured?.m ? featured : null);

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
  // How many people are online, on the People button.
  const countOnline = () =>
    api('/api/users')
      .then(({ items }) => {
        const n = items.filter((u) => u.online && !u.isYou).length;
        peopleBtnCount.textContent = String(n);
        statOnline.textContent = String(items.filter((u) => u.online).length);
        peopleBtnCount.classList.toggle('hidden', !n);
      })
      .catch(() => {});
  let countTimer = null;
  const onUsers = () => {
    clearTimeout(countTimer);
    countTimer = setTimeout(countOnline, 400);
  };
  socket.on('users:changed', onUsers);
  countOnline();
  socket.on('connect', onConnect);
  socket.on('disconnect', setConn);
  if (socket.connected) onConnect();
  api('/api/rooms').then((r) => onList(r.items)).catch((err) => toast(err.message, 'error'));

  return () => {
    socket.off('rooms:list', onList);
    socket.off('users:changed', onUsers);
    clearTimeout(countTimer);
    socket.off('connect', onConnect);
    socket.off('disconnect', setConn);
  };
}
