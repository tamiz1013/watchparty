import { api, normalizeServer, session, IS_WEB } from '../api.js';
import { h, icon, debounce } from '../ui.js';

export function renderAuth(root, { onSignedIn, prefill = {} }) {
  let mode = prefill.guestRoom ? 'guest' : prefill.inviteCode ? 'register' : 'signin';
  let guestsAllowed = true;
  let roomInfo = null; // { id, name } of the room a guest link points at

  const serverInput = h('input.input', { value: prefill.server || session.server || '', placeholder: 'watch.example.com or 203.0.113.5:4000', spellcheck: false });
  const statusEl = h('span.server-status', h('span.dot'), 'Enter your server address');
  const username = h('input.input', { placeholder: 'e.g. tamiz', autocomplete: 'username', spellcheck: false, value: session.user?.username || '' });
  const displayName = h('input.input', { placeholder: 'How friends see you', maxlength: 32 });
  const password = h('input.input', { type: 'password', placeholder: '••••••••', autocomplete: 'current-password' });
  const invite = h('input.input', { placeholder: 'Ask the person who runs the server', value: prefill.inviteCode || '', spellcheck: false });
  const guestName = h('input.input', { placeholder: 'Your name', maxlength: 32, autocomplete: 'nickname', value: localStorage.getItem('watchparty.guestName') || '' });
  const roomInput = h('input.input', { placeholder: 'Paste the room link or code', spellcheck: false, value: prefill.guestRoom || '' });
  const guestRoomCard = h('div.guest-room.hidden');
  const errorEl = h('div.error-text');
  const submit = h('button.btn.primary.lg', { type: 'submit' });

  const regOnly = [h('div.field', h('label', 'Display name'), displayName), h('div.field', h('label', 'Invite code'), invite)];
  const accountOnly = [h('div.field', h('label', 'Username'), username), h('div.field', h('label', 'Password'), password)];
  const roomField = h('div.field', h('label', 'Room'), roomInput, h('span.hint', 'The link a friend sent you, like …/join/abc123'));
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
    accountOnly.forEach((el) => el.classList.toggle('hidden', m === 'guest'));
    guestOnly.forEach((el) => el.classList.toggle('hidden', m !== 'guest'));
    guestRoomCard.classList.toggle('hidden', m !== 'guest' || !roomInfo);
    roomField.classList.toggle('hidden', m !== 'guest' || !!roomInfo);
    password.autocomplete = m === 'register' ? 'new-password' : 'current-password';
    submit.textContent = m === 'register' ? 'Create account' : m === 'guest' ? 'Join the room' : 'Sign in';
    heading.textContent = m === 'guest' && roomInfo ? 'You’re invited!' : 'Welcome to WatchParty';
    subheading.textContent = m === 'guest' ? 'No account needed — just tell your friends who you are.' : 'Sign in to your group’s server.';
    errorEl.textContent = '';
  }

  /** "abc123", "https://x/join/abc123" or "watchparty://join?room=abc123" -> "abc123" */
  function parseRoom(text) {
    const t = String(text || '').trim();
    const m = t.match(/\/join\/([\w-]+)/) || t.match(/[?&]room=([\w-]+)/);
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

  const check = debounce(async () => {
    const server = normalizeServer(serverInput.value);
    if (!server) return setStatus('', 'Enter your server address');
    setStatus('warn', 'Checking…');
    try {
      const info = await api('/api/info', { server });
      setStatus('ok', `Connected to ${info.name}`);
      if (info.guests === false && guestsAllowed) {
        guestsAllowed = false;
        setMode(mode);
      }
    } catch {
      setStatus('bad', 'Cannot reach that server');
    }
  }, 400);

  function setStatus(kind, text) {
    statusEl.replaceChildren(h(`span.dot${kind ? '.' + kind : ''}`), text);
  }

  serverInput.addEventListener('input', check);

  const form = h(
    'form.auth-card.stack',
    {
      style: { gap: '16px' },
      onsubmit: async (e) => {
        e.preventDefault();
        errorEl.textContent = '';
        const server = IS_WEB ? location.origin : normalizeServer(serverInput.value);
        if (!server) return (errorEl.textContent = 'Enter the server address first');
        submit.disabled = true;
        try {
          if (mode === 'guest') {
            const roomId = roomInfo?.id || parseRoom(roomInput.value);
            if (!guestName.value.trim()) throw new Error('Tell us your name');
            if (!roomId) throw new Error('Paste the room link your friend sent you');
            session.token = '';
            const res = await api('/api/auth/guest', { method: 'POST', body: { displayName: guestName.value.trim(), roomId }, server });
            localStorage.setItem('watchparty.guestName', guestName.value.trim());
            session.server = server;
            session.token = res.token;
            session.user = res.user;
            session.save();
            return onSignedIn(res.room.id);
          }
          const path = mode === 'register' ? '/api/auth/register' : '/api/auth/login';
          const body = mode === 'register' ? { username: username.value.trim(), password: password.value, displayName: displayName.value.trim(), inviteCode: invite.value.trim() } : { username: username.value.trim(), password: password.value };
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
    IS_WEB ? null : h('div.field', h('label', 'Server'), serverInput, statusEl),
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
        h('div.brand', h('div.brand-mark', { html: '<svg viewBox="0 0 24 24"><path d="M6 4.5v15l13-7.5z"/></svg>' }), 'WatchParty'),
        h('h1', 'Movie night,', h('br'), 'wherever you are.'),
        h('p', 'Watch Netflix, YouTube, YouTube Music and your own videos together, perfectly in sync. Talk, chat and react like you’re on the same couch.'),
        h(
          'div.feature-pills',
          h('span.pill', icon('sync'), 'Frame-accurate sync'),
          h('span.pill', icon('mic'), 'Voice chat'),
          h('span.pill', icon('chat'), 'Live chat & reactions'),
          h('span.pill', icon('library'), 'Shared video library'),
          h('span.pill', icon('film'), 'Netflix · YouTube · Music')
        )
      ),
      h('div.auth-panel', form)
    )
  );

  setMode(mode);
  if (IS_WEB) {
    api('/api/info', { server: location.origin })
      .then((info) => {
        if (info.guests === false) {
          guestsAllowed = false;
          setMode(mode);
        }
      })
      .catch(() => {});
    if (prefill.guestRoom) loadRoomInfo(location.origin, prefill.guestRoom);
  } else {
    if (serverInput.value) check();
    if (prefill.guestRoom && serverInput.value) loadRoomInfo(normalizeServer(serverInput.value), prefill.guestRoom);
  }
  setTimeout(() => (mode === 'guest' ? guestName : !IS_WEB && !serverInput.value ? serverInput : username).focus(), 50);
}
