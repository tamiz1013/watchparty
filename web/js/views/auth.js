import { api, session } from '../api.js';
import { h, icon, brand } from '../ui.js';

export function renderAuth(root, { onSignedIn, prefill = {} }) {
  let mode = prefill.guestRoom ? 'guest' : 'signin';
  let guestsAllowed = true;
  let needsSetup = false; // brand-new server: the first account needs the setup code
  let roomInfo = null; // { id, name } of the room a guest link points at

  const username = h('input.input', { placeholder: 'e.g. tamiz', autocomplete: 'username', spellcheck: false, value: session.user?.username || '' });
  const displayName = h('input.input', { placeholder: 'How friends see you', maxlength: 32 });
  const password = h('input.input', { type: 'password', placeholder: '••••••••', autocomplete: 'current-password' });
  const invite = h('input.input', { placeholder: 'Printed when the server started', spellcheck: false });
  const guestName = h('input.input', { placeholder: 'Your name', maxlength: 32, autocomplete: 'nickname', value: localStorage.getItem('watchparty.guestName') || '' });
  const roomInput = h('input.input', { placeholder: 'Leave empty to look around first', spellcheck: false, value: prefill.guestRoom || '' });
  const guestRoomCard = h('div.guest-room.hidden');
  const errorEl = h('div.error-text');
  const submit = h('button.btn.primary.lg', { type: 'submit' });

  const setupField = h('div.field', h('label', 'Setup code'), invite, h('span.hint', 'Only for the very first account, which becomes the admin.'));
  const regOnly = [h('div.field', h('label', 'Display name'), displayName), setupField];
  const accountOnly = [h('div.field', h('label', 'Username'), username), h('div.field', h('label', 'Password'), password)];
  const roomField = h('div.field', h('label', 'Room link ', h('span.dim', '(optional)')), roomInput, h('span.hint', 'Got a link from a friend? Paste it to go straight to their room.'));
  const guestOnly = [guestRoomCard, h('div.field', h('label', 'Your name'), guestName), roomField];
  const segSignin = h('button', { type: 'button', onclick: () => setMode('signin') }, 'Sign in');
  const segRegister = h('button', { type: 'button', onclick: () => setMode('register') }, 'Create account');
  const segGuest = h('button', { type: 'button', onclick: () => setMode('guest') }, 'Join as guest');
  const heading = h('h2', 'Welcome to WatchParty');
  const subheading = h('p.muted', { style: { margin: 0 } }, 'Sign in to your group’s server.');

  function setMode(m) {
    if (m === 'guest' && !guestsAllowed) m = 'signin';
    mode = m;
    segSignin.classList.toggle('on', m === 'signin');
    segRegister.classList.toggle('on', m === 'register');
    segGuest.classList.toggle('on', m === 'guest');
    segGuest.classList.toggle('hidden', !guestsAllowed);
    regOnly.forEach((el) => el.classList.toggle('hidden', m !== 'register'));
    setupField.classList.toggle('hidden', m !== 'register' || !needsSetup);
    accountOnly.forEach((el) => el.classList.toggle('hidden', m === 'guest'));
    guestOnly.forEach((el) => el.classList.toggle('hidden', m !== 'guest'));
    guestRoomCard.classList.toggle('hidden', m !== 'guest' || !roomInfo);
    roomField.classList.toggle('hidden', m !== 'guest' || !!roomInfo);
    password.autocomplete = m === 'register' ? 'new-password' : 'current-password';
    submit.textContent = m === 'register' ? 'Create account' : m === 'guest' ? (roomInfo ? 'Join the room' : 'Continue as guest') : 'Sign in';
    heading.textContent = m === 'guest' && roomInfo ? 'You’re invited!' : 'Welcome to WatchParty';
    subheading.textContent = m === 'guest' ? 'No account needed: pick a name, then watch on your own or join any open room.' : m === 'register' ? 'Free, and it takes ten seconds. With an account you can start rooms and invite friends.' : 'Welcome back. Sign in to carry on watching.';
    errorEl.textContent = '';
  }

  /** "abc123" or "https://x/join/abc123" -> "abc123" */
  function parseRoom(text) {
    const t = String(text || '').trim();
    const m = t.match(/\/(?:join|room)\/([\w-]+)/) || t.match(/[?&]room=([\w-]+)/);
    if (m) return m[1];
    return /^[\w-]{4,}$/.test(t) ? t : '';
  }

  async function loadRoomInfo(server, id) {
    try {
      roomInfo = await api(`/api/public/rooms/${encodeURIComponent(id)}`, { server });
      guestRoomCard.replaceChildren(h('div.room-ic', icon('film')), h('div', h('small', 'You’re joining the room'), h('b', roomInfo.name)));
    } catch (err) {
      roomInfo = null;
      errorEl.textContent = err.message;
    }
    setMode(mode);
  }

  const form = h(
    'form.auth-card.stack',
    {
      style: { gap: '16px' },
      onsubmit: async (e) => {
        e.preventDefault();
        errorEl.textContent = '';
        const server = location.origin;
        submit.disabled = true;
        try {
          if (mode === 'guest') {
            const roomId = roomInfo?.id || parseRoom(roomInput.value);
            if (!guestName.value.trim()) throw new Error('Tell us your name');
            if (roomInput.value.trim() && !roomId) throw new Error('That does not look like a room link. Leave it empty to look around first.');
            session.token = '';
            const res = await api('/api/auth/guest', { method: 'POST', body: { displayName: guestName.value.trim(), roomId: roomId || undefined }, server });
            localStorage.setItem('watchparty.guestName', guestName.value.trim());
            session.server = server;
            session.token = res.token;
            session.user = res.user;
            session.save();
            return onSignedIn(res.room?.id);
          }
          const path = mode === 'register' ? '/api/auth/register' : '/api/auth/login';
          const body = mode === 'register' ? { username: username.value.trim(), password: password.value, displayName: displayName.value.trim(), setupCode: invite.value.trim() || undefined } : { username: username.value.trim(), password: password.value };
          session.token = '';
          const res = await api(path, { method: 'POST', body, server });
          session.server = server;
          session.token = res.token;
          session.user = res.user;
          session.save();
          onSignedIn();
        } catch (err) {
          errorEl.textContent = err.message;
        } finally {
          submit.disabled = false;
        }
      },
    },
    h('div', heading, subheading),
    h('div.seg', segSignin, segRegister, segGuest),
    guestOnly,
    accountOnly[0],
    regOnly[0],
    accountOnly[1],
    regOnly[1],
    errorEl,
    submit
  );

  root.replaceChildren(
    h(
      'div.auth',
      h(
        'div.auth-hero',
        brand(),
        h('h1', 'Movie night,', h('br'), 'wherever you are.'),
        h('p', 'Watch your own videos, YouTube and YouTube Music together, perfectly in sync. Talk, chat and react like you’re on the same couch.'),
        h(
          'div.feature-pills',
          h('span.pill', icon('sync'), 'Frame-accurate sync'),
          h('span.pill', icon('mic'), 'Voice chat'),
          h('span.pill', icon('chat'), 'Live chat & reactions'),
          h('span.pill', icon('library'), 'Shared video library'),
          h('span.pill', icon('film'), 'YouTube · Music')
        )
      ),
      h('div.auth-panel', form)
    )
  );

  setMode(mode);
  api('/api/info', { server: location.origin })
    .then((info) => {
      guestsAllowed = info.guests !== false;
      needsSetup = !!info.needsSetup;
      if (needsSetup && mode === 'signin') mode = 'register';
      setMode(mode);
    })
    .catch(() => {});
  if (prefill.guestRoom) loadRoomInfo(location.origin, prefill.guestRoom);
  setTimeout(() => (mode === 'guest' ? guestName : username).focus(), 50);
}
