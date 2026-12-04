import { api, normalizeServer, session } from '../api.js';
import { h, icon, debounce } from '../ui.js';

export function renderAuth(root, { onSignedIn, prefill = {} }) {
  let mode = prefill.inviteCode ? 'register' : 'signin';

  const serverInput = h('input.input', { value: prefill.server || session.server || '', placeholder: 'watch.example.com or 203.0.113.5:4000', spellcheck: false });
  const statusEl = h('span.server-status', h('span.dot'), 'Enter your server address');
  const username = h('input.input', { placeholder: 'e.g. tamiz', autocomplete: 'username', spellcheck: false, value: session.user?.username || '' });
  const displayName = h('input.input', { placeholder: 'How friends see you', maxlength: 32 });
  const password = h('input.input', { type: 'password', placeholder: '••••••••', autocomplete: 'current-password' });
  const invite = h('input.input', { placeholder: 'Ask the person who runs the server', value: prefill.inviteCode || '', spellcheck: false });
  const errorEl = h('div.error-text');
  const submit = h('button.btn.primary.lg', { type: 'submit' });

  const regOnly = [h('div.field', h('label', 'Display name'), displayName), h('div.field', h('label', 'Invite code'), invite)];
  const segSignin = h('button', { type: 'button', onclick: () => setMode('signin') }, 'Sign in');
  const segRegister = h('button', { type: 'button', onclick: () => setMode('register') }, 'Create account');

  function setMode(m) {
    mode = m;
    segSignin.classList.toggle('on', m === 'signin');
    segRegister.classList.toggle('on', m === 'register');
    regOnly.forEach((el) => el.classList.toggle('hidden', m !== 'register'));
    password.autocomplete = m === 'register' ? 'new-password' : 'current-password';
    submit.textContent = m === 'register' ? 'Create account' : 'Sign in';
    errorEl.textContent = '';
  }

  const check = debounce(async () => {
    const server = normalizeServer(serverInput.value);
    if (!server) return setStatus('', 'Enter your server address');
    setStatus('warn', 'Checking…');
    try {
      const info = await api('/api/info', { server });
      setStatus('ok', `Connected to ${info.name}`);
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
        const server = normalizeServer(serverInput.value);
        if (!server) return (errorEl.textContent = 'Enter the server address first');
        submit.disabled = true;
        try {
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
    h('div', h('h2', 'Welcome to WatchParty'), h('p.muted', { style: { margin: 0 } }, 'Sign in to your group’s server.')),
    h('div.field', h('label', 'Server'), serverInput, statusEl),
    h('div.seg', segSignin, segRegister),
    h('div.field', h('label', 'Username'), username),
    regOnly[0],
    h('div.field', h('label', 'Password'), password),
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
  if (serverInput.value) check();
  setTimeout(() => (serverInput.value ? username : serverInput).focus(), 50);
}
