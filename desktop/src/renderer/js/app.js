import { api, connectSocket, disconnectSocket, normalizeServer, session } from './api.js';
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
  show(() => renderAuth(root, { prefill, onSignedIn: () => start() }));
}

function showLobby() {
  show(() => renderLobby(root, { onEnterRoom: showRoom, onSettings: settings }));
}

function showRoom(roomId) {
  show(() => renderRoom(root, { roomId, onLeave: showLobby, onSettings: settings }));
}

async function start() {
  if (!session.server || !session.token) return showAuth();
  try {
    const { user } = await api('/api/auth/me');
    session.user = user;
    session.save();
  } catch (err) {
    if (err.status === 401) return showAuth();
    toast(`${err.message} Showing your last session — it will reconnect automatically.`, 'error', 6000);
  }
  connectSocket();
  if (pendingRoom) {
    const id = pendingRoom;
    pendingRoom = null;
    return showRoom(id);
  }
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
initUpdates();
start();
