import { api, connectSocket, disconnectSocket, session } from './api.js';
import { toast, avatar } from './ui.js';
import { renderAuth } from './views/auth.js';
import { renderLobby } from './views/lobby.js';
import { renderRoom } from './views/room.js';
import { renderWatch } from './views/watch.js';
import { openSettings } from './views/settings.js';

const root = document.getElementById('view');
document.body.classList.add('platform-web');

let teardown = null;
let pendingRoom = null;
let pendingWatch = null;

let showSeq = 0;
async function show(render) {
  const seq = ++showSeq;
  const prev = teardown;
  teardown = null;
  try {
    prev?.();
  } catch (err) {
    console.error(err);
  }
  document.querySelectorAll('.drawer, .drawer-backdrop, .menu').forEach((el) => el.remove());
  const next = (await render()) || null;
  // Another page was opened while this one was still loading: drop this one.
  if (seq !== showSeq) {
    try {
      next?.();
    } catch (err) {
      console.error(err);
    }
    return;
  }
  teardown = next;
}

function settings() {
  openSettings({
    onSignOut: signOut,
    onProfileChange: () => {},
  });
}

function signOut() {
  session.signOut();
  disconnectSocket();
  showAuth();
}

function showAuth(prefill) {
  setPath(prefill?.guestRoom ? `/join/${prefill.guestRoom}` : '/', { replace: true });
  show(() =>
    renderAuth(root, {
      prefill,
      onSignedIn: (roomId) => {
        if (roomId) pendingRoom = roomId;
        start();
      },
    })
  );
}

/** Keep the address bar meaningful (and shareable); Back goes to the previous page. */
function setPath(path, { replace = false } = {}) {
  if (location.pathname === path) return;
  if (replace) history.replaceState(null, '', path);
  else history.pushState(null, '', path);
}

function showLobby(opts) {
  setPath('/', opts);
  show(() => renderLobby(root, { onEnterRoom: (id) => showRoom(id), onWatch: (id) => showWatch(id), onSettings: settings }));
}

function showRoom(roomId, { replace, startWith } = {}) {
  setPath(`/room/${roomId}`, { replace });
  show(() => renderRoom(root, { roomId, startWith, onLeave: () => showLobby(), onSettings: settings }));
}

function showWatch(mediaId, { replace } = {}) {
  setPath(`/watch/${mediaId}`, { replace });
  show(() =>
    renderWatch(root, {
      mediaId,
      onHome: () => showLobby(),
      onSettings: settings,
      onWatch: (id) => setPath(`/watch/${id}`, { replace: true }),
      onWatchTogether: watchTogether,
    })
  );
}

/** From solo to a room: make one with this video, where you were. */
async function watchTogether(item, position) {
  try {
    const { item: room } = await api('/api/rooms', { method: 'POST', body: { name: item.title.slice(0, 60) } });
    showRoom(room.id, { startWith: { kind: 'library', mediaId: item.id, title: item.title, position } });
  } catch (err) {
    toast(err.message, 'error');
  }
}

/** Show whatever the address bar points at (used for Back / Forward). */
function route() {
  if (!session.token) return;
  const m = location.pathname.match(/^\/(room|join|watch)\/([\w-]+)/);
  if (!m) return showLobby({ replace: true });
  if (m[1] === 'watch') return showWatch(m[2], { replace: true });
  showRoom(m[2], { replace: true });
}
window.addEventListener('popstate', route);

async function start() {
  if (!session.server || !session.token) return showAuth(pendingRoom ? { guestRoom: pendingRoom } : undefined);
  try {
    const { user } = await api('/api/auth/me');
    session.user = user;
    session.save();
  } catch (err) {
    if (err.status === 401) return showAuth(pendingRoom ? { guestRoom: pendingRoom } : undefined);
    toast(`${err.message} Showing your last session — it will reconnect automatically.`, 'error', 6000);
  }
  wireSocket(connectSocket());
  if (pendingRoom) {
    const id = pendingRoom;
    pendingRoom = null;
    return showRoom(id, { replace: true });
  }
  if (pendingWatch) {
    const id = pendingWatch;
    pendingWatch = null;
    return showWatch(id, { replace: true });
  }
  showLobby({ replace: true });
}

/** Notifications that can arrive wherever you are on the site. */
const wired = new WeakSet();
function wireSocket(socket) {
  if (wired.has(socket)) return;
  wired.add(socket);
  const inRoom = (id) => location.pathname === `/room/${id}`;

  socket.on('room:invited', ({ room, by }) => {
    if (inRoom(room.id)) return; // the room page lets them in by itself
    toast(`${by.displayName} invited you to “${room.name}”`, 'info', 20000, {
      lead: avatar(by, 'xs'),
      actions: [
        { label: 'Join', primary: true, onClick: () => showRoom(room.id) },
        { label: 'Later' },
      ],
    });
  });

  socket.on('room:knock', ({ roomId, roomName, user }) => {
    toast(`${user.displayName}${user.isGuest ? ' (guest)' : ''} wants to join “${roomName}”`, 'info', 30000, {
      lead: avatar(user, 'xs'),
      actions: [
        {
          label: 'Let in',
          primary: true,
          onClick: () =>
            api(`/api/rooms/${encodeURIComponent(roomId)}/invites`, { method: 'POST', body: { userId: user.id } })
              .then(() => toast(`${user.displayName} can come in now`, 'success'))
              .catch((err) => toast(err.message, 'error')),
        },
        { label: 'Ignore' },
      ],
    });
  });

  // The admin made you a moderator, or took it back.
  socket.on('session:updated', ({ user, by }) => {
    const was = !!session.user?.isModerator;
    session.user = { ...session.user, ...user };
    session.save();
    if (was !== !!user.isModerator) {
      toast(user.isModerator ? `${by} made you a moderator — you can now upload, move and delete videos` : `${by} took back your moderator role`, user.isModerator ? 'success' : 'info', 7000);
    }
    window.dispatchEvent(new CustomEvent('role-changed'));
  });

  socket.on('session:removed', () => {
    toast('An admin removed you from this server', 'error', 8000);
    signOut();
  });
}

window.addEventListener('session-expired', () => {
  if (!session.token) return;
  toast('Your session expired — please sign in again', 'error');
  signOut();
});

// Files dropped outside the library should not navigate the app away.
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', (e) => e.preventDefault());

session.load();
// /join/<room> (guest link), /room/<room> or /watch/<video> (after a refresh)
const m = location.pathname.match(/^\/(join|room|watch)\/([\w-]+)/);
if (m?.[1] === 'watch') pendingWatch = m[2];
else if (m) pendingRoom = m[2];
start();
