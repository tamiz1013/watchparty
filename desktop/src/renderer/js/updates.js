import { h, icon, clear, modal, toast } from './ui.js';

/**
 * Update card (bottom-left): appears when a new release is on GitHub,
 * shows download progress, then the app restarts on the new version.
 */
const updates = window.desktop?.updates;
let card = null;
let dismissedVersion = null;
let lastState = null;

function ensureCard() {
  if (!card) {
    card = h('div.update-card.hidden');
    document.body.append(card);
  }
  return card;
}

function notesModal(state) {
  const lines = (state.notes || 'Improvements and fixes.').split('\n').map((l) => l.replace(/^#+\s*/, '').trim()).filter(Boolean);
  modal({
    title: `What's new in ${state.latest}`,
    body: h('ul.notes', lines.map((l) => h('li', l.replace(/^[-*]\s*/, '')))),
    actions: [
      { label: 'Later', value: null },
      { label: state.canInstall ? 'Update & restart' : 'Download', kind: 'primary', submit: true, onClick: (close) => (close(), updates.install()) },
    ],
  });
}

function render(state) {
  lastState = state;
  const el = ensureCard();
  const show = ['available', 'downloading', 'installing', 'restarting'].includes(state.status) && dismissedVersion !== state.latest;
  el.classList.toggle('hidden', !show);
  if (!show) return;

  if (state.status === 'available') {
    clear(
      el,
      h('div.update-head', h('span.update-icon', icon('sync')), h('div', h('b', `WatchParty ${state.latest} is here`), h('div.hint', `You have ${state.current}. `, h('a', { href: '#', onclick: (e) => (e.preventDefault(), notesModal(state)) }, "What's new")))),
      state.error ? h('div.error-text', state.error) : null,
      h(
        'div.row',
        h('button.btn.sm.ghost', { onclick: () => ((dismissedVersion = state.latest), render(state)) }, 'Later'),
        h('div.grow'),
        h('button.btn.sm.primary', { onclick: () => updates.install() }, state.canInstall ? 'Update & restart' : 'Download update')
      ),
      state.canInstall ? null : h('div.hint', 'Move WatchParty into Applications to get one-click updates.')
    );
  } else {
    const pct = Math.round((state.progress || 0) * 100);
    const label = state.status === 'downloading' ? `Downloading ${state.latest}… ${pct}%` : state.status === 'installing' ? 'Installing…' : 'Restarting…';
    clear(el, h('div.update-head', h('span.update-icon', icon('sync')), h('b', label)), h('div.progress', h('div', { style: { width: `${state.status === 'downloading' ? pct : 100}%` } })));
  }
}

export function initUpdates() {
  if (!updates) return;
  updates.onStatus(render);
  updates.state().then(render);
  window.desktop.onMenu?.((cmd) => cmd === 'updates' && reportManualCheck());
}

async function reportManualCheck() {
  const state = await updates.state();
  dismissedVersion = null;
  render(state);
  if (state.status === 'up-to-date') toast(`You're on the latest version (${state.current})`, 'success');
  else if (state.status === 'error') toast(state.error, 'error');
}

/** Settings row: version + "Check for updates". */
export function updatesSection() {
  const status = h('span.hint');
  const btn = h('button.btn.sm', { type: 'button' }, icon('sync'), 'Check for updates');
  const paint = (s) => {
    if (!s) return;
    status.textContent =
      s.status === 'checking' ? 'Checking…' :
      s.status === 'up-to-date' ? `Up to date (${s.current})` :
      s.status === 'available' ? `Version ${s.latest} is available` :
      s.status === 'error' ? s.error :
      s.repo ? `Version ${s.current} · checks GitHub automatically` : `Version ${s.current}`;
  };
  btn.onclick = async () => {
    btn.disabled = true;
    paint({ ...(lastState || {}), status: 'checking' });
    await updates?.check();
    await reportManualCheck();
    paint(await updates?.state());
    btn.disabled = false;
  };
  updates?.state().then(paint);
  return h('div.row', btn, status);
}
