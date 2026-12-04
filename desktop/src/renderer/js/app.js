import { api, connectSocket, disconnectSocket, normalizeServer, session, IS_WEB } from './api.js';
import { toast } from './ui.js';
import { renderAuth } from './views/auth.js';
import { renderLobby } from './views/lobby.js';
import { renderRoom } from './views/room.js';
import { openSettings } from './views/settings.js';
import { initUpdates } from './updates.js';

const root = document.getElementById('view');
document.body.classList.add(`platform-${window.desktop?.platform || 'web'}`);

let teardown = null;
let pendingRoom = null;

async function show(render) {
  const prev = teardown;
  teardown = null;
  try {
    prev?.();
  } catch (err) {
    console.error(err);
  }
  document.querySelectorAll('.drawer, .drawer-backdrop, .menu').forEach((el) => el.remove());
  teardown = (await render()) || null;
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
  setPath(prefill?.guestRoom ? `/join/${prefill.guestRoom}` : '/');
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

/** Browser version: keep the address bar meaningful (and shareable). */
function setPath(path) {
  if (IS_WEB && location.pathname !== path) history.replaceState(null, '', path);
}

function showLobby() {
  setPath('/');
  show(() => renderLobby(root, { onEnterRoom: showRoom, onSettings: settings }));
}

function showRoom(roomId) {
  setPath(`/room/${roomId}`);
  show(() => renderRoom(root, { roomId, onLeave: showLobby, onSettings: settings }));
}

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
  // A guest belongs to one room: a link to another room means joining it as a new guest.
  if (session.user?.isGuest && pendingRoom && pendingRoom !== session.user.guestRoom) {
    const guestRoom = pendingRoom;
    signOutQuiet();
    return showAuth({ guestRoom });
  }
  connectSocket();
  if (pendingRoom) {
    const id = pendingRoom;
    pendingRoom = null;
    return showRoom(id);
  }
  if (session.user?.isGuest && session.user.guestRoom) return showRoom(session.user.guestRoom);
  showLobby();
}

// watchparty://join?server=https://watch.example.com&room=abc123&invite=CODE
function handleDeepLink(url) {
  let u;
  try {
    u = new URL(url);
  } catch {
    return;
  }
  const server = normalizeServer(u.searchParams.get('server') || '');
  const room = u.searchParams.get('room');
  const inviteCode = u.searchParams.get('invite') || '';
  if (server && server !== session.server) {
    signOutQuiet();
    session.server = server;
    session.save();
    pendingRoom = room;
    return showAuth({ server, inviteCode });
  }
  if (!session.token) {
    pendingRoom = room;
    return showAuth({ server: session.server, inviteCode });
  }
  if (room) showRoom(room);
}

function signOutQuiet() {
  session.signOut();
  disconnectSocket();
}

window.addEventListener('session-expired', () => {
  if (!session.token) return;
  toast('Your session expired — please sign in again', 'error');
  signOut();
});

window.desktop?.onDeepLink?.(handleDeepLink);
window.desktop?.onMenu?.((cmd) => {
  if (cmd === 'settings' && session.token) settings();
});

// Files dropped outside the library should not navigate the app away.
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', (e) => e.preventDefault());

session.load();
if (IS_WEB) {
  // /join/<room> (guest link) or /room/<room> (after a refresh)
  const m = location.pathname.match(/^\/(join|room)\/([\w-]+)/);
  if (m) pendingRoom = m[2];
} else {
  initUpdates();
}
start();
