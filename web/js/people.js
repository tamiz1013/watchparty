import { api, getSocket, session } from './api.js';
import { h, icon, clear, avatar, toast, modal, popupMenu, confirmDialog, debounce } from './ui.js';

/*
 * Everyone on this server, guests included: who is online, where they are
 * watching, and quick actions (invite to a room; admins can remove people).
 */

function lastSeenText(ms) {
  if (!ms) return 'Not seen yet';
  const s = (Date.now() - ms) / 1000;
  if (s < 90) return 'Seen just now';
  if (s < 3600) return `Seen ${Math.round(s / 60)} min ago`;
  if (s < 86400) return `Seen ${Math.round(s / 3600)} h ago`;
  const d = Math.round(s / 86400);
  return d === 1 ? 'Seen yesterday' : `Seen ${d} days ago`;
}

/** Invite someone to one room, and tell them right away if they are online. */
export async function inviteToRoom(user, room) {
  try {
    const res = await api(`/api/rooms/${encodeURIComponent(room.id)}/invites`, { method: 'POST', body: { userId: user.id } });
    toast(res.online ? `Invited ${user.displayName} — they can join “${room.name}” now` : `Invited ${user.displayName}. They will see “${room.name}” next time they open WatchParty`, 'success', 4500);
    return true;
  } catch (err) {
    toast(err.message, 'error');
    return false;
  }
}

/** Pick one of the rooms you can invite to. */
async function pickRoomAndInvite(user) {
  let rooms = [];
  try {
    rooms = (await api('/api/rooms')).items.filter((r) => r.canInvite);
  } catch (err) {
    return toast(err.message, 'error');
  }
  if (!rooms.length) return toast('Make a room first, then invite people to it', 'info');
  const dialog = modal({
    title: `Invite ${user.displayName}`,
    description: 'Pick a room. They get a notification and the room shows up in their list.',
    body: h(
      'div.pick-list',
      rooms.map((r) =>
        h(
          'button.pick-item',
          {
            type: 'button',
            onclick: () => {
              dialog.close();
              inviteToRoom(user, r);
            },
          },
          h('span.pick-ic', icon(r.isPrivate ? 'lock' : 'globe')),
          h('span.grow', h('b', r.name), h('small', r.isPrivate ? 'Private · invite only' : 'Public')),
          r.online ? h('span.live-badge', h('span.dot.ok'), `${r.online}`) : null
        )
      )
    ),
    actions: [{ label: 'Cancel' }],
  });
}

/**
 * The People drawer. With `room` ({ id, name, canInvite }), every person gets
 * an Invite button for that room.
 */
export function openPeople({ room = null, onOpenRoom } = {}) {
  document.querySelectorAll('.drawer, .drawer-backdrop').forEach((el) => el.remove());
  const me = session.user;
  let people = [];
  let invited = new Set(); // user ids invited to `room`
  let filter = 'all';
  let query = '';

  const listEl = h('div.people-list');
  const countEl = h('span.badge.gray', '0');
  const segAll = h('button', { type: 'button', onclick: () => setFilter('all') }, 'Everyone');
  const segOnline = h('button', { type: 'button', onclick: () => setFilter('online') }, 'Online');
  const segStaff = h('button', { type: 'button', onclick: () => setFilter('staff'), title: 'Admins and moderators' }, 'Team');
  const search = h('input.input.search', {
    placeholder: 'Search people…',
    oninput: debounce((e) => {
      query = e.target.value.trim().toLowerCase();
      render();
    }, 100),
  });

  const drawer = h(
    'div.drawer.narrow',
    h(
      'div.drawer-head',
      h('div.logo.link', { style: { width: '36px', height: '36px', borderRadius: '10px', display: 'grid', placeItems: 'center' } }, icon('users')),
      h('div.stack', { style: { gap: '0' } }, h('h2', 'People ', countEl), h('div.hint', room ? `Invite anyone to “${room.name}”` : 'Everyone on this server, guests included')),
      h('div.grow'),
      h('button.btn.icon.ghost', { title: 'Close (Esc)', onclick: () => close() }, icon('x'))
    ),
    h('div.people-tools', h('div.seg', segAll, segOnline, segStaff), search),
    h('div.drawer-body', listEl)
  );
  const backdrop = h('div.drawer-backdrop', { onclick: () => close() });
  document.body.append(backdrop, drawer);

  function setFilter(f) {
    filter = f;
    segAll.classList.toggle('on', f === 'all');
    segOnline.classList.toggle('on', f === 'online');
    segStaff.classList.toggle('on', f === 'staff');
    render();
  }

  function statusLine(p) {
    if (p.online && p.room) return h('span.status', h('span.dot.ok'), 'Watching in ', h('b', p.room.name));
    if (p.online) return h('span.status', h('span.dot.ok'), 'Online');
    return h('span.status', lastSeenText(p.lastSeen));
  }

  function actionsFor(p) {
    const items = [];
    if (!me.isGuest && !p.isYou) {
      items.push({ label: 'Invite to a room…', icon: 'userPlus', onClick: () => pickRoomAndInvite(p) });
      if (p.room && onOpenRoom) items.push({ label: `Go to “${p.room.name}”`, icon: 'forward', onClick: () => (close(), onOpenRoom(p.room.id)) });
    }
    if (me.isAdmin && !p.isYou) {
      if (items.length) items.push('-');
      if (!p.isGuest && !p.isAdmin) {
        items.push(
          p.isModerator
            ? { label: 'Remove moderator role', icon: 'shield', onClick: () => setRole(p, 'member') }
            : { label: 'Make moderator', icon: 'shield', onClick: () => setRole(p, 'moderator') }
        );
      }
      items.push({
        label: p.isGuest ? 'Remove guest' : 'Remove account',
        icon: 'userX',
        danger: true,
        onClick: async () => {
          const ok = await confirmDialog({
            title: `Remove ${p.displayName}?`,
            description: p.isGuest
              ? 'They are signed out right away. They could come back as a new guest.'
              : 'Their account is deleted and they are signed out right away. Videos they uploaded stay in the library. They could make a new account later.',
            confirm: 'Remove',
            danger: true,
          });
          if (!ok) return;
          try {
            await api(`/api/users/${encodeURIComponent(p.id)}`, { method: 'DELETE' });
            toast(`${p.displayName} was removed`, 'success');
            load();
          } catch (err) {
            toast(err.message, 'error');
          }
        },
      });
    }
    return items;
  }

  async function setRole(p, role) {
    if (role === 'moderator') {
      const ok = await confirmDialog({
        title: `Make ${p.displayName} a moderator?`,
        description: 'Moderators can upload videos and rename, move and delete videos and folders in the library. You can take it back any time.',
        confirm: 'Make moderator',
      });
      if (!ok) return;
    }
    try {
      await api(`/api/users/${encodeURIComponent(p.id)}`, { method: 'PATCH', body: { role } });
      toast(role === 'moderator' ? `${p.displayName} is now a moderator` : `${p.displayName} is no longer a moderator`, 'success');
      load();
    } catch (err) {
      toast(err.message, 'error');
    }
  }

  function row(p) {
    const av = avatar(p, 'lg');
    av.classList.toggle('online', p.online);
    const items = actionsFor(p);
    let inviteBtn = null;
    if (room?.canInvite && !p.isYou) {
      const here = p.room?.id === room.id;
      const done = invited.has(p.id);
      inviteBtn = here
        ? h('span.tag.ok', 'In the room')
        : h(
            `button.btn.sm${done ? '' : '.primary'}`,
            {
              disabled: done,
              onclick: async (e) => {
                e.currentTarget.disabled = true;
                if (await inviteToRoom(p, room)) {
                  invited.add(p.id);
                  render();
                } else e.currentTarget.disabled = false;
              },
            },
            done ? [icon('check'), 'Invited'] : [icon('userPlus'), 'Invite']
          );
    }
    return h(
      'div.person',
      av,
      h(
        'div.who',
        h(
          'div.name',
          p.displayName,
          p.isYou ? h('span.dim', ' (you)') : null,
          p.isAdmin ? h('span.tag.accent', 'admin') : null,
          p.isModerator ? h('span.tag.mod', 'moderator') : null,
          p.isGuest ? h('span.tag', 'guest') : null
        ),
        statusLine(p)
      ),
      h('div.person-actions', inviteBtn, items.length ? h('button.btn.icon.sm.ghost', { title: 'More', onclick: (e) => popupMenu(e.currentTarget, items) }, icon('more')) : null)
    );
  }

  function render() {
    const shown = people.filter((p) => (filter === 'all' || (filter === 'online' ? p.online : p.isAdmin || p.isModerator)) && (!query || p.displayName.toLowerCase().includes(query) || (p.username || '').toLowerCase().includes(query)));
    const online = shown.filter((p) => p.online);
    const offline = shown.filter((p) => !p.online);
    countEl.textContent = `${people.filter((p) => p.online).length} online`;
    clear(
      listEl,
      online.length ? [h('div.group-head', `Online — ${online.length}`), online.map(row)] : null,
      offline.length ? [h('div.group-head', `Offline — ${offline.length}`), offline.map(row)] : null,
      shown.length ? null : h('div.empty-note', query ? 'Nobody matches that name.' : filter === 'online' ? 'Nobody else is online right now.' : filter === 'staff' ? 'No moderators yet. Open someone’s ⋯ menu to make them one.' : 'Nobody here yet.')
    );
  }

  async function load() {
    try {
      const [users, inv] = await Promise.all([api('/api/users'), room ? api(`/api/rooms/${encodeURIComponent(room.id)}/invites`).catch(() => ({ items: [] })) : null]);
      people = users.items;
      if (inv) invited = new Set(inv.items.map((u) => u.id));
      render();
    } catch (err) {
      toast(err.message, 'error');
    }
  }

  const socket = getSocket();
  const onChanged = debounce(load, 200);
  socket?.on('users:changed', onChanged);
  const ticker = setInterval(render, 60000); // keep "seen 5 min ago" fresh
  const onKey = (e) => {
    if (e.key === 'Escape' && !document.querySelector('.modal-backdrop')) close();
  };
  document.addEventListener('keydown', onKey);

  function close() {
    socket?.off('users:changed', onChanged);
    clearInterval(ticker);
    document.removeEventListener('keydown', onKey);
    drawer.remove();
    backdrop.remove();
  }

  setFilter('all');
  load();
  return { close };
}
