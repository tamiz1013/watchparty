import { api, clock, getSocket, request, session } from '../api.js';
import { h, icon, clear, avatar, toast, prompt, modal, popupMenu, formatTime, clockTime, relDay, copyText, brand } from '../ui.js';
import { SITES, classify, canonicalUrl, sourceKey, netflixId } from '../sources.js';
import { SyncEngine } from '../sync.js';
import { LocalPlayer } from '../players/local.js';
import { YouTubeEmbedPlayer, youtubeId } from '../players/youtube-embed.js';
import { NetflixPlayer } from '../players/netflix.js';
import { netflixHelper } from '../netflix-ext.js';
import { addLink, offerRelay, onRead } from '../links.js';
import { Voice } from '../voice.js';
import { openLibrary } from '../library.js';
import { playlistFor } from '../episodes.js';
import { openPeople } from '../people.js';
import { openAudioSettings } from '../devices.js';

const REACTIONS = ['😂', '❤️', '😮', '😱', '👏', '🔥', '😢', '🍿'];
const SIDEBAR_KEY = 'watchparty.sidebar';

export async function renderRoom(root, { roomId, onLeave, onSettings, startWith }) {
  const socket = getSocket();
  const me = session.user;
  const cleanups = [];
  const on = (ev, fn) => {
    socket.on(ev, fn);
    cleanups.push(() => socket.off(ev, fn));
  };

  // ---------------------------------------------------------------- state
  let room = null;
  let members = [];
  const memberStatus = new Map(); // socketId -> status
  let messages = [];
  let activeTab = 'chat';
  let unread = 0;
  let selfSocketId = null;
  let theater = false;
  let sidebarHidden = localStorage.getItem(SIDEBAR_KEY) === 'hidden';
  let localPlayer = null;
  let embedPlayer = null; // YouTube embed
  let netflixPlayer = null; // Netflix, in the viewer's own Netflix tab
  let typingTimer = null;
  let gated = false; // waiting outside a private room
  let lastTypingSent = 0;

  // ---------------------------------------------------------------- DOM
  const titleSub = h('span.sub');
  const privacyEl = h('span.room-privacy');
  const connEl = h('span.conn');
  const stage = h('div.stage');
  const overlay = h('div.overlay');
  const chatToasts = h('div.chat-toasts');
  overlay.append(chatToasts);
  const emptyStage = h('div.stage-empty');
  const webNotice = h('div.stage-empty.web-notice.hidden');
  const unblock = h(
    'button.unblock.hidden',
    {
      onclick: () => {
        unblock.classList.add('hidden');
        // A click lets the browser start the sound.
        (localPlayer || embedPlayer)?.play();
        setTimeout(() => sync.tick(), 300);
      },
    },
    h('span.big-play-icon', { html: '<svg viewBox="0 0 24 24"><path d="M8 5.14v13.72a1 1 0 0 0 1.5.86l11-6.86a1 1 0 0 0 0-1.72l-11-6.86A1 1 0 0 0 8 5.14z"/></svg>' }),
    h('b', 'Click to join the watch party'),
    h('span', 'Your browser needs one click before it plays sound')
  );
  stage.append(emptyStage, webNotice, overlay, unblock);

  const voicePanel = h('div.voice-panel');
  const tabChat = h('button', { onclick: () => setTab('chat') });
  const tabPeople = h('button', { onclick: () => setTab('people') });
  const messagesEl = h('div.messages');
  const typingEl = h('div.typing');
  const composerInput = h('textarea', { rows: 1, placeholder: 'Message the room…', maxlength: 2000 });
  const sendBtn = h('button.btn.icon.sm.primary', { title: 'Send', onclick: () => sendMessage() }, icon('send'));
  const chatBody = h(
    'div.tab-body',
    messagesEl,
    typingEl,
    h(
      'div.composer',
      h('div.reactions-bar', REACTIONS.map((e) => h('button', { title: `React ${e}`, onclick: () => socket.emit('reaction', { emoji: e }) }, e))),
      h('div.box', composerInput, sendBtn)
    )
  );
  const peopleList = h('div.people');
  const peopleBody = h('div.tab-body.hidden', peopleList);
  const sidebar = h('aside.sidebar', voicePanel, h('div.tabs', tabChat, tabPeople), chatBody, peopleBody);

  const offsetLabel = h('span', 'Offset');
  const offsetBtn = h('button.btn.sm.offset-btn', { title: 'My offset: play my video earlier or later than the room', onclick: (e) => openOffset(e.currentTarget) }, icon('offset'), offsetLabel);
  const sidebarBtn = h('button.btn.icon.sm.ghost', { title: 'Show / hide chat (⌘⇧C)', onclick: () => toggleSidebar() }, icon('sidebar'));
  const topbar = h(
    'div.topbar',
    h('button.btn.icon.sm.ghost', { title: 'Back to rooms', onclick: () => leave() }, icon('back')),
    brand({ compact: true, onClick: () => leave() }),
    h('div.title', privacyEl, h('span.room-name', '…'), titleSub),
    h('div.spacer'),
    connEl,
    offsetBtn,
    h('button.btn.sm.sync-now', { title: 'Sync now: fix sound and picture, and catch up with friends', onclick: () => syncNow() }, icon('sync'), h('span', 'Sync')),
    h('button.btn.sm.primary', { onclick: (e) => openSourceMenu(e.currentTarget) }, icon('play'), 'Watch'),
    h('button.btn.sm', { onclick: () => openLibrary({ onPlay: playMedia }) }, icon('library'), 'Library'),
    h('button.btn.sm', { title: 'Invite to this room', onclick: (e) => invite(e.currentTarget) }, icon('share'), 'Invite'),
    sidebarBtn,
    h('button.btn.icon.sm.ghost', { title: 'Settings', onclick: onSettings }, icon('settings'))
  );
  const stageCol = h('div.stage-col', stage);
  const roomEl = h('div.room', stageCol, sidebar);
  const theaterExit = h('button.btn.sm.hidden', { style: { position: 'absolute', top: '12px', right: '12px', zIndex: '6', pointerEvents: 'auto' }, onclick: () => setTheater(false) }, icon('exitFullscreen'), 'Exit theater');
  stage.append(theaterExit);
  const view = h('div.shell', topbar, roomEl);
  root.replaceChildren(view);

  // ---------------------------------------------------------------- sync
  const sync = new SyncEngine({
    me,
    // The library player shows its own big “Tap to play”: no need for two.
    onBlocked: (on) => {
      if (netflixPlayer) return netflixPlayer.setBlocked(on);
      unblock.classList.toggle('hidden', !on || !!document.querySelector('.needs-tap'));
    },
    onRemoteChange: ({ type, by, position }) => {
      const text = type === 'pause' ? `${by.displayName} paused` : type === 'play' ? `${by.displayName} pressed play` : `${by.displayName} jumped to ${formatTime(position)}`;
      flash(type === 'pause' ? 'pause' : type === 'play' ? 'play' : 'sync', text);
      if (netflixPlayer) netflixHelper.send({ cmd: 'notice', text });
    },
  });

  // ---------------------------------------------------------------- my offset
  // Play my own video a little earlier or later than everyone else, e.g.
  // when a friend's voice reaches me a second late: move myself behind until
  // their reactions land with the picture. Saved per room on this device.
  const offsetKey = `wp.offset.${roomId}`;
  const fmtOffset = (v) => (v === 0 ? '0.0 s' : `${v > 0 ? '+' : '−'}${Math.abs(v).toFixed(1)} s`);
  const describeOffset = (v) => (v === 0 ? 'In step with the room' : v > 0 ? `${Math.abs(v).toFixed(1)} s ahead of the room` : `${Math.abs(v).toFixed(1)} s behind the room`);
  function setOffset(v, { quiet = false } = {}) {
    const next = sync.setOffset(v);
    if (next) localStorage.setItem(offsetKey, String(next));
    else localStorage.removeItem(offsetKey);
    offsetLabel.textContent = next ? fmtOffset(next) : 'Offset';
    document.querySelectorAll('.offset-btn').forEach((b) => b.classList.toggle('active', next !== 0));
    document.querySelectorAll('.offset-pop').forEach((p) => p.update?.());
    if (!quiet) flash('offset', `You: ${describeOffset(next)}`);
    return next;
  }

  function openOffset(anchor) {
    document.querySelectorAll('.menu').forEach((m) => m.remove());
    const value = h('div.offset-value');
    const note = h('div.offset-note');
    const slider = h('input', { type: 'range', min: '-5', max: '5', step: '0.1', 'aria-label': 'My offset in seconds' });
    slider.addEventListener('input', () => setOffset(Number(slider.value), { quiet: true }));
    const step = (d) => h('button.btn.sm', { onclick: () => setOffset(sync.offset + d, { quiet: true }) }, `${d > 0 ? '+' : '−'}${Math.abs(d)}`);
    const pop = h(
      'div.menu.offset-pop',
      h('div.offset-head', icon('offset'), h('b', 'My offset'), value),
      slider,
      h('div.offset-scale', h('span', '−5 s behind'), h('span', '0'), h('span', '+5 s ahead')),
      h('div.offset-steps', step(-1), step(-0.1), h('button.btn.sm', { onclick: () => setOffset(0, { quiet: true }) }, 'Reset'), step(0.1), step(1)),
      note,
      h('div.offset-help', 'Only your screen moves. Friend’s voice reaching you late? Move yourself behind until their reactions match the picture. Keys: [ and ]')
    );
    pop.update = () => {
      value.textContent = fmtOffset(sync.offset);
      note.textContent = describeOffset(sync.offset);
      slider.value = String(sync.offset);
    };
    pop.update();
    document.body.append(pop);
    const r = anchor.getBoundingClientRect();
    const w = pop.offsetWidth;
    const below = r.bottom + 6 + pop.offsetHeight < window.innerHeight;
    pop.style.top = `${below ? r.bottom + 6 : Math.max(8, r.top - pop.offsetHeight - 6)}px`;
    pop.style.left = `${Math.max(8, Math.min(r.right - w, window.innerWidth - w - 8))}px`;
    const away = (e) => {
      if (!pop.contains(e.target) && !anchor.contains(e.target)) {
        pop.remove();
        document.removeEventListener('pointerdown', away, true);
      }
    };
    setTimeout(() => document.addEventListener('pointerdown', away, true));
  }

  /**
   * Sync button: take the room's position from the server, jump there with a
   * fresh seek (which also lines sound and picture up again), and have the
   * server bring every friend who drifted back in step.
   */
  let lastSyncNow = 0;
  async function syncNow() {
    if (!sync.state?.source) return toast('Nothing is playing yet');
    if (Date.now() - lastSyncNow < 2000) return;
    lastSyncNow = Date.now();
    flash('sync', 'Syncing…');
    try {
      const state = await request('player:sync-now');
      sync.resync(state, { realign: true });
      flash('sync', state.outOfSync?.length ? `Synced — caught up ${state.outOfSync.map((o) => o.name).join(', ')}` : 'Synced with everyone');
    } catch (err) {
      sync.resync(sync.state, { realign: true });
      flash('sync', 'Synced sound and picture');
    }
  }

  function flash(ic, text) {
    overlay.querySelectorAll('.sync-flash').forEach((e) => e.remove());
    const el = h('div.sync-flash', icon(ic), text);
    overlay.append(el);
    setTimeout(() => el.remove(), 2900);
  }

  // ---------------------------------------------------------------- players
  function dropNetflix() {
    netflixPlayer?.destroy();
    netflixPlayer = null;
  }

  function ensureLocal() {
    embedPlayer?.destroy();
    embedPlayer = null;
    dropNetflix();
    if (!localPlayer) {
      localPlayer = new LocalPlayer(stage, {
        onUserAction: (a) => sync.userAction(a),
        onFullscreen: () => setTheater(!theater),
        onSync: () => syncNow(),
        onOffset: (anchor) => openOffset(anchor),
        // Previous / next / picked episode: switch for the whole room.
        onPick: (m, { autoplay }) => load({ kind: 'library', mediaId: m.id, title: m.title, autoplay }),
      });
      stage.append(overlay, unblock, theaterExit); // keep overlay on top
    }
    return localPlayer;
  }

  function ensureEmbed() {
    localPlayer?.destroy();
    localPlayer = null;
    dropNetflix();
    if (!embedPlayer) {
      embedPlayer = new YouTubeEmbedPlayer(stage, { onUserAction: (a) => sync.userAction(a) });
      stage.append(overlay, unblock, theaterExit);
    }
    return embedPlayer;
  }

  function ensureNetflix() {
    localPlayer?.destroy();
    embedPlayer?.destroy();
    localPlayer = embedPlayer = null;
    if (!netflixPlayer) {
      netflixPlayer = new NetflixPlayer(stage, {
        onUserAction: (a) => sync.userAction(a),
        // Picked another title in the Netflix tab, or Netflix went on to the
        // next episode: the whole room follows.
        onNavigate: ({ url, title }) => load({ kind: 'netflix', url, title, autoplay: true }),
        onTick: () => sync.tick(),
        onInstall: () => netflixInstallHelp(),
      });
      unblock.classList.add('hidden');
      stage.append(overlay, unblock, theaterExit);
    }
    return netflixPlayer;
  }

  /** A YouTube page with no video picked yet, or something that cannot play here. */
  function showWebNotice(source) {
    const site = SITES[source.kind];
    const isYouTube = source.kind === 'youtube' || source.kind === 'ytmusic';
    clear(
      webNotice,
      h(
        'div',
        { style: { textAlign: 'center', maxWidth: '520px' } },
        h('h2', isYouTube ? `The room is browsing ${site.label}` : 'This can’t play here'),
        h('p.muted', isYouTube ? 'As soon as someone picks a video it starts here too. You can pick one yourself by pasting a link.' : 'Pick something from our library or paste a YouTube link.'),
        h(
          'div.row',
          { style: { justifyContent: 'center', gap: '10px', marginTop: '18px' } },
          h('button.btn.primary', { onclick: () => openLink(isYouTube ? source.kind : undefined) }, icon('link'), 'Paste a YouTube link'),
          h('button.btn', { onclick: () => openLibrary({ onPlay: playMedia }) }, icon('library'), 'Play from our library')
        )
      )
    );
    webNotice.classList.remove('hidden');
  }

  function applySource(source) {
    emptyStage.classList.toggle('hidden', !!source);
    webNotice.classList.add('hidden');
    if (!source) {
      localPlayer?.destroy();
      embedPlayer?.destroy();
      localPlayer = embedPlayer = null;
      dropNetflix();
      sync.setPlayer(null);
      titleSub.textContent = '';
      return;
    }
    titleSub.textContent = source.title ? `· ${source.title}` : '';
    if (source.kind === 'library') {
      const p = ensureLocal();
      // Start the stream where the room is, not at 0 (matters for live streams).
      p.load({ ...source, position: sync.state?.source ? Math.max(0, sync.expected() + sync.offset) : 0 });
      sync.setPlayer(p);
      playlistFor(source.mediaId)
        .then((pl) => localPlayer === p && p.source?.mediaId === source.mediaId && p.setPlaylist(pl))
        .catch(() => {});
      // A link only some of us can open: if my connection can, I relay it too.
      if (source.link?.relay) offerRelay(source);
    } else if (source.kind === 'netflix') {
      const p = ensureNetflix();
      p.load(source);
      sync.setPlayer(p);
    } else {
      if ((source.kind === 'youtube' || source.kind === 'ytmusic') && youtubeId(source.url)) {
        const p = ensureEmbed();
        p.load(source);
        sync.setPlayer(p);
      } else {
        localPlayer?.destroy();
        embedPlayer?.destroy();
        localPlayer = embedPlayer = null;
        dropNetflix();
        sync.setPlayer(null);
        showWebNotice(source);
      }
    }
  }

  // ---------------------------------------------------------------- sources
  function sourceCards() {
    const card = (cls, logo, title, sub, onClick) => h('div.source-card', { onclick: onClick }, h(`div.logo.${cls}`, logo), h('b', title), h('span', sub));
    return h(
      'div.source-grid',
      card('library', icon('library'), 'Our Library', 'Movies and shows on the server', () => openLibrary({ onPlay: playMedia })),
      card('youtube', icon('play'), 'YouTube', 'Videos & live', () => openSite('youtube')),
      card('ytmusic', icon('music'), 'YouTube Music', 'Listen together', () => openSite('ytmusic')),
      card('netflix', 'N', 'Netflix', 'With your own account', () => openNetflix()),
      card('link', icon('link'), 'Paste a link', 'YouTube, Netflix or a video file', () => openLink())
    );
  }

  function renderEmptyStage() {
    clear(emptyStage, h('div', { style: { textAlign: 'center' } }, h('h2', 'What are we watching?'), h('p.muted', 'Pick a source — it opens for everyone in the room.')), sourceCards());
  }

  function openSourceMenu(anchor) {
    popupMenu(anchor, [
      { label: 'Our Library', icon: 'library', onClick: () => openLibrary({ onPlay: playMedia }) },
      { label: 'YouTube', icon: 'play', onClick: () => openSite('youtube') },
      { label: 'YouTube Music', icon: 'music', onClick: () => openSite('ytmusic') },
      { label: 'Netflix', icon: 'film', onClick: () => openNetflix() },
      { label: 'Paste a link…', icon: 'link', onClick: () => openLink() },
    ]);
  }

  async function load(source) {
    try {
      await request('player:load', { source });
    } catch (err) {
      toast(err.message, 'error');
    }
  }

  function playMedia(m) {
    load({ kind: 'library', mediaId: m.id, title: m.title });
  }

  function openSite(kind) {
    return openLink(kind);
  }

  /** Netflix: open it in my own Netflix tab, linked to this room. */
  function openNetflix(url = SITES.netflix.home) {
    if (!netflixHelper.supported) {
      return modal({
        title: 'Netflix plays on a computer',
        description: 'Netflix can’t play inside another website. Open this room on a computer in Chrome, Edge or Brave and add the WatchParty Netflix helper. Phones and tablets can’t play Netflix rooms.',
        actions: [{ label: 'OK', kind: 'primary', value: true }],
      });
    }
    if (!netflixHelper.installed) return netflixInstallHelp();
    if (!netflixId(url)) netflixHelper.pickingUntil = Date.now() + 15 * 60e3;
    load({ kind: 'netflix', url, title: 'Netflix', autoplay: !!netflixId(url) });
    netflixHelper.open(url);
  }

  function netflixInstallHelp() {
    const step = (n, ...body) => h('li', h('b', `${n}.`), ' ', ...body);
    modal({
      title: 'Add the WatchParty helper',
      description: 'A small add-on for Chrome, Edge and Brave on a computer. Netflix plays in your own Netflix tab (signed in to your own account) and the helper keeps it in step with the room; everyone watching Netflix needs their own account and the helper. It also passes on video links that only your internet connection can open (like your ISP’s FTP server), so friends can watch them too.',
      body: h(
        'ol.nf-steps',
        step(1, h('a', { href: '/netflix-helper.zip', download: 'watchparty-netflix.zip' }, 'Download the helper'), ' and unzip it (double-click the file).'),
        step(2, 'Open ', h('code', 'chrome://extensions'), ' in a new tab (', h('code', 'edge://extensions'), ' in Edge) and turn on ', h('b', 'Developer mode'), ' (top right).'),
        step(3, 'Click ', h('b', 'Load unpacked'), ' and choose the ', h('code', 'watchparty-netflix'), ' folder. (Updating? Remove the old helper there first, then load the new folder.)'),
        step(4, 'Come back here and reload this page. Sign in to Netflix in Chrome if you haven’t already.')
      ),
      actions: [
        { label: 'Close', value: false },
        { label: 'Reload page', kind: 'primary', onClick: () => location.reload() },
      ],
    });
  }

  async function openLink(hint) {
    const url = await prompt({
      title: hint === 'ytmusic' ? 'Listen together' : 'Watch a link together',
      description: 'Paste a YouTube, YouTube Music or Netflix link, or a link to a video file (say a movie on an FTP server, ending in .mkv or .mp4).',
      label: 'Link',
      placeholder: hint === 'ytmusic' ? 'https://music.youtube.com/watch?v=…' : 'https://www.youtube.com/watch?v=… or http://…/movie.mkv',
      confirm: 'Open for everyone',
      maxlength: 2048, // FTP-server movie links are long
    });
    if (!url) return;
    const trimmed = url.trim();
    const full = /^https?:\/\//i.test(trimmed) ? trimmed : `${/^(\d+\.){3}\d+([:/]|$)/.test(trimmed) ? 'http' : 'https'}://${trimmed}`;
    const kind = classify(full);
    if (!kind) return toast('That is not a valid link', 'error');
    if (kind === 'netflix') {
      if (!netflixId(full)) return toast('Paste a link to a Netflix title (netflix.com/watch/…)', 'error', 5000);
      return openNetflix(canonicalUrl(full));
    }
    if (kind === 'web') return playLink(full);
    if (!youtubeId(full)) return toast('Paste a link to a YouTube video (one with “watch?v=” or youtu.be)', 'error', 5000);
    load({ kind, url: canonicalUrl(full), title: SITES[kind]?.label || 'Video' });
  }

  /** A link to a video file: the server streams it to everyone. */
  async function playLink(url) {
    const wait = toast('Opening the link…', 'info', 90000);
    try {
      const item = await addLink(url);
      wait.close();
      await load({ kind: 'library', mediaId: item.id, title: item.title });
      if (item.link?.relay) toast('Only your internet connection can open this link, so your browser passes the video on to everyone. Keep this tab open while you watch.', 'info', 10000);
    } catch (err) {
      wait.close();
      const needsHelper = /can’t open that link/.test(err.message) && netflixHelper.supported && !netflixHelper.canFetch;
      const old = netflixHelper.installed && !netflixHelper.canFetch;
      toast(old ? `${err.message} Your WatchParty helper is an older version: download it again and press its reload button in chrome://extensions.` : err.message, 'error', 15000, {
        actions: needsHelper ? [{ label: old ? 'Update the helper' : 'Add the helper', primary: true, onClick: () => netflixInstallHelp() }] : [],
      });
    }
  }

  // ---------------------------------------------------------------- chat
  function linkify(text) {
    const parts = text.split(/(https?:\/\/[^\s]+)/g);
    return parts.map((p, i) => (i % 2 ? h('a', { href: p, target: '_blank', rel: 'noopener noreferrer' }, p) : p));
  }

  function messageEl(m, prev) {
    if (m.kind === 'system') return h('div.msg.system', m.body);
    const cont = prev && prev.kind !== 'system' && prev.user?.id === m.user?.id && m.createdAt - prev.createdAt < 5 * 60e3;
    const emojiOnly = /^(\p{Extended_Pictographic}|\p{Emoji_Component}|\s){1,8}$/u.test(m.body) && !/\d/.test(m.body);
    return h(
      `div.msg${cont ? '.cont' : ''}`,
      avatar(m.user),
      h('div', { style: { minWidth: '0' } }, cont ? null : h('div.meta', h('b', { style: { color: m.user?.color } }, m.user?.displayName || 'Someone'), h('time', clockTime(m.createdAt))), h(`div.body${emojiOnly ? '.big-emoji' : ''}`, linkify(m.body)))
    );
  }

  function renderMessages() {
    const nodes = [];
    let prev = null;
    for (const m of messages) {
      if (!prev || relDay(prev.createdAt) !== relDay(m.createdAt)) nodes.push(h('div.day-sep', relDay(m.createdAt)));
      nodes.push(messageEl(m, prev));
      prev = m;
    }
    clear(messagesEl, nodes);
    messagesEl.scrollTop = messagesEl.scrollHeight;
  }

  function addMessage(m) {
    const nearBottom = messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight < 120;
    const prev = messages[messages.length - 1];
    messages.push(m);
    if (messages.length > 400) messages = messages.slice(-300);
    if (!prev || relDay(prev.createdAt) !== relDay(m.createdAt)) messagesEl.append(h('div.day-sep', relDay(m.createdAt)));
    messagesEl.append(messageEl(m, prev));
    if (nearBottom || m.user?.id === me.id) messagesEl.scrollTop = messagesEl.scrollHeight;

    const chatVisible = !sidebarHidden && !theater && activeTab === 'chat';
    if (!chatVisible && m.kind !== 'system' && m.user?.id !== me.id) {
      unread++;
      renderTabs();
    }
    // Watching in the Netflix tab: show friends' messages there too.
    if (netflixPlayer && document.hidden && m.kind === 'text' && m.user?.id !== me.id) {
      netflixHelper.send({ cmd: 'notice', text: `${m.user?.displayName}: ${m.body.slice(0, 160)}` });
    }
    if ((sidebarHidden || theater) && m.kind === 'text' && m.user?.id !== me.id) {
      const t = h('div.chat-toast', h('b', { style: { color: m.user?.color } }, m.user?.displayName), m.body.slice(0, 200));
      chatToasts.append(t);
      while (chatToasts.children.length > 4) chatToasts.firstChild.remove();
      setTimeout(() => t.remove(), 6200);
    }
  }

  async function sendMessage() {
    const body = composerInput.value.trim();
    if (!body) return;
    composerInput.value = '';
    autoGrow();
    try {
      await request('chat:send', { body });
    } catch (err) {
      composerInput.value = body;
      toast(err.message, 'error');
    }
  }

  function autoGrow() {
    composerInput.style.height = 'auto';
    composerInput.style.height = `${Math.min(120, composerInput.scrollHeight)}px`;
  }

  composerInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      sendMessage();
    }
  });
  composerInput.addEventListener('input', () => {
    autoGrow();
    if (Date.now() - lastTypingSent > 2000) {
      lastTypingSent = Date.now();
      socket.emit('chat:typing');
    }
  });

  // ---------------------------------------------------------------- reactions
  function showReaction({ emoji, user }) {
    const el = h('div.reaction-float', { style: { left: `${10 + Math.random() * 75}%`, '--drift': `${Math.round(Math.random() * 80 - 40)}px` } }, emoji, h('small', { style: { color: user.color } }, user.displayName));
    overlay.append(el);
    setTimeout(() => el.remove(), 3300);
  }

  // ---------------------------------------------------------------- tabs / sidebar
  function setTab(tab) {
    activeTab = tab;
    if (tab === 'chat') unread = 0;
    chatBody.classList.toggle('hidden', tab !== 'chat');
    peopleBody.classList.toggle('hidden', tab !== 'people');
    renderTabs();
    if (tab === 'chat') {
      messagesEl.scrollTop = messagesEl.scrollHeight;
      composerInput.focus();
    }
  }

  function renderTabs() {
    clear(tabChat, icon('chat'), 'Chat', unread ? h('span.badge', String(unread)) : null);
    clear(tabPeople, icon('users'), 'People', h('span.badge.gray', String(members.length)));
    tabChat.classList.toggle('on', activeTab === 'chat');
    tabPeople.classList.toggle('on', activeTab === 'people');
    sidebarBtn.classList.toggle('active', !sidebarHidden);
    if (unread && (sidebarHidden || theater)) sidebarBtn.title = `${unread} unread`;
  }

  function toggleSidebar(force) {
    sidebarHidden = force !== undefined ? force : !sidebarHidden;
    localStorage.setItem(SIDEBAR_KEY, sidebarHidden ? 'hidden' : 'shown');
    roomEl.classList.toggle('sidebar-hidden', sidebarHidden || theater);
    if (!sidebarHidden && activeTab === 'chat') unread = 0;
    renderTabs();
  }

  function setTheater(on) {
    theater = on;
    topbar.classList.toggle('hidden', on);
    roomEl.classList.toggle('sidebar-hidden', on || sidebarHidden);
    theaterExit.classList.toggle('hidden', !on);
    if (on && !document.fullscreenElement) document.documentElement.requestFullscreen?.().catch(() => {});
    else if (!on && document.fullscreenElement) document.exitFullscreen?.().catch(() => {});
    if (!on) renderTabs();
  }

  // ---------------------------------------------------------------- people
  function statusText(m) {
    if (m.id === me.id && m.socketId === selfSocketId) {
      const d = sync.lastDrift;
      if (!sync.state?.source) return h('span.status', 'You');
      return h('span.status', d === null ? 'You' : Math.abs(d) < 1.5 ? 'You · in sync' : `You · ${Math.abs(d).toFixed(1)}s ${d < 0 ? 'behind' : 'ahead'}`);
    }
    const s = memberStatus.get(m.socketId) || m.status;
    if (!sync.state?.source || !s) return h('span.status', 'In the room');
    if (Date.now() - s.at > 15000) return h('span.status', 'Idle');
    if (s.ad) return h('span.status', h('span.tag.warn', 'Ad playing'));
    if (s.buffering) return h('span.status', h('span.tag.warn', 'Loading…'));
    if (s.drift === null || s.drift === undefined) return h('span.status', 'Watching');
    return h('span.status', Math.abs(s.drift) < 1.5 ? h('span.tag.ok', 'In sync') : h('span.tag.warn', `${Math.abs(s.drift).toFixed(1)}s ${s.drift < 0 ? 'behind' : 'ahead'}`));
  }

  function renderPeople() {
    clear(
      peopleList,
      members.map((m) => {
        const av = avatar(m, 'lg');
        if (m.voice?.speaking && !m.voice?.muted) av.classList.add('speaking');
        return h(
          'div.person',
          av,
          h('div', { style: { minWidth: '0' } }, h('div.name', m.displayName, m.id === me.id ? h('span.dim', ' (you)') : null, m.isAdmin ? h('span.tag.accent', { style: { marginLeft: '6px' } }, 'admin') : null, m.isModerator ? h('span.tag.mod', { style: { marginLeft: '6px' } }, 'mod') : null, m.isGuest ? h('span.tag', { style: { marginLeft: '6px' } }, 'guest') : null), statusText(m)),
          h('div.icons', m.inVoice ? icon(m.voice?.muted ? 'micOff' : 'mic') : null)
        );
      })
    );
    renderTabs();
  }

  // ---------------------------------------------------------------- voice
  const voice = new Voice();
  // Remember (for this tab only) that we are in voice, so a reload rejoins.
  const voiceKey = `wp.voice.${roomId}`;
  const forgetVoice = () => sessionStorage.removeItem(voiceKey);
  voice.addEventListener('change', () => {
    if (voice.active) sessionStorage.setItem(voiceKey, JSON.stringify({ muted: voice.muted, deafened: voice.deafened }));
    renderVoice();
  });
  const unlockVoice = () => voice.unlockAudio();
  document.addEventListener('pointerdown', unlockVoice, true);
  document.addEventListener('keydown', unlockVoice, true);

  function renderVoice() {
    const inVoice = members.filter((m) => m.inVoice);
    const people = h(
      'div.voice-people',
      inVoice.map((m) => {
        const av = avatar(m, 'xs');
        const speaking = m.socketId === selfSocketId ? voice.speaking && !voice.muted : m.voice?.speaking && !m.voice?.muted;
        if (speaking) av.classList.add('speaking');
        return h('div.voice-person', av, m.displayName, m.voice?.muted || (m.socketId === selfSocketId && voice.muted) ? icon('micOff') : null);
      })
    );
    if (!voice.active && !window.isSecureContext) {
      clear(
        voicePanel,
        h('div.voice-title', h('span', 'Voice'), h('span', inVoice.length ? `${inVoice.length} talking` : '')),
        inVoice.length ? people : null,
        h('div.hint', '🔒 Browsers only allow the microphone on secure (https) links. Open the https address of this server to talk.')
      );
    } else if (!voice.active) {
      clear(
        voicePanel,
        h('div.voice-title', h('span', 'Voice'), h('span', inVoice.length ? `${inVoice.length} talking` : ''), devicesBtn()),
        inVoice.length ? people : null,
        h('button.btn.on-green', { onclick: () => joinVoice() }, icon('phone'), 'Join voice'),
        h('div.hint', '🎧 Use headphones so the movie does not echo.')
      );
    } else {
      clear(
        voicePanel,
        h('div.voice-title', h('span', 'Voice connected'), h('span.dot.ok'), devicesBtn()),
        people,
        h(
          'div.row',
          h(`button.btn.sm${voice.muted ? '.on-red' : ''}`, { title: 'Mute (⌘D)', onclick: () => voice.toggleMute() }, icon(voice.muted ? 'micOff' : 'mic'), voice.muted ? 'Unmute' : 'Mute'),
          h(`button.btn.sm${voice.deafened ? '.on-red' : ''}`, { title: 'Deafen', onclick: () => voice.toggleDeafen() }, icon(voice.deafened ? 'headphonesOff' : 'headphones'), voice.deafened ? 'Undeafen' : 'Deafen'),
          h('button.btn.sm.on-red', { title: 'Leave voice', onclick: () => {
              forgetVoice();
              voice.leave();
            } }, icon('phoneOff'))
        )
      );
    }
  }

  function devicesBtn() {
    return h('button.btn.icon.xs.ghost.devices-btn', { title: 'Microphone and speakers', onclick: () => openAudioSettings() }, icon('settings'));
  }

  /** After a reload: back into voice, muted or deafened as before. */
  async function rejoinVoice() {
    let saved = null;
    try {
      saved = JSON.parse(sessionStorage.getItem(voiceKey) || 'null');
    } catch {
      /* ignore */
    }
    if (!saved || voice.active) return;
    await joinVoice();
    if (!voice.active) return;
    if (saved.deafened) voice.toggleDeafen();
    else if (saved.muted) voice.toggleMute();
    setTimeout(() => {
      if (voice.active && voice.audioLocked) toast('Back in voice. Tap anywhere to hear your friends', 'info', 6000);
    }, 1500);
  }

  async function joinVoice() {
    try {
      await voice.join();
    } catch (err) {
      voice.leave();
      forgetVoice();
      if (err.name === 'NotAllowedError') toast('Microphone permission was denied', 'error');
      else if (err.name === 'NotFoundError') toast('No microphone found', 'error');
      else toast(err.message || 'Could not join voice', 'error');
    }
  }

  // ---------------------------------------------------------------- invite
  // Links we hand out use the server's public address when it has one, so a
  // link copied on the home Wi-Fi still works for friends elsewhere.
  let shareServer = session.server;
  api('/api/info').then((info) => { if (info?.publicUrl) shareServer = info.publicUrl; }).catch(() => {});
  function invite(anchor) {
    const link = `${shareServer}/room/${encodeURIComponent(roomId)}`;
    const guestLink = `${shareServer}/join/${encodeURIComponent(roomId)}`;
    const items = [];
    if (room?.canInvite) items.push({ label: 'Invite people from this server…', icon: 'userPlus', onClick: () => openPeople({ room, onOpenRoom: null }) });
    items.push({
      label: room?.isPrivate ? 'Copy guest link (they ask, you let them in)' : 'Copy guest link (just a name, no account)',
      icon: 'users',
      onClick: () => copyText(guestLink, room?.isPrivate ? 'Guest link copied — you’ll get a “let in” prompt when they arrive' : 'Guest link copied — anyone with it can join this room'),
    });
    if (!me.isGuest) {
      items.push({ label: 'Copy room link (for friends with an account)', icon: 'link', onClick: () => copyText(link, 'Room link copied') });
      items.push({ label: 'Copy server address', icon: 'copy', onClick: () => copyText(shareServer, 'Server address copied') });
    }
    if (room?.canManage) {
      items.push('-', {
        label: room.isPrivate ? 'Make room public' : 'Make room private',
        icon: room.isPrivate ? 'globe' : 'lock',
        onClick: () =>
          api(`/api/rooms/${encodeURIComponent(roomId)}`, { method: 'PATCH', body: { isPrivate: !room.isPrivate } })
            .then(({ item }) => toast(item.isPrivate ? 'The room is private: only invited people can join. Everyone here keeps their seat.' : 'The room is public: everyone on the server can join', 'success', 5000))
            .catch((err) => toast(err.message, 'error')),
      });
    }
    popupMenu(anchor, items);
  }

  function renderTitle() {
    view.querySelector('.room-name').textContent = room.name;
    document.title = `${room.name} — WatchParty`;
    clear(privacyEl, room.isPrivate ? h('span.tag', { title: 'Private: only invited people can join' }, icon('lock'), 'Private') : null);
  }

  /** A private room we may not enter (yet): ask to join, or wait for an invite. */
  function privateGate(name) {
    return new Promise((resolve) => {
      const statusEl = h('p.hint');
      const askBtn = h(
        'button.btn.primary.lg',
        {
          onclick: async () => {
            askBtn.disabled = true;
            try {
              const res = await request('room:knock', { roomId });
              if (res.allowed) return done('in');
              statusEl.textContent = res.waiting
                ? 'Still waiting for someone to let you in…'
                : res.delivered
                  ? 'Asked! You’ll go in by yourself as soon as someone lets you in.'
                  : 'Nobody who can let you in is in the room right now. Ask a friend to invite you: you’ll go in by yourself once they do.';
            } catch (err) {
              statusEl.textContent = err.message;
            }
            setTimeout(() => (askBtn.disabled = false), 20000);
          },
        },
        icon('bell'),
        'Ask to join'
      );
      const gate = h(
        'div.gate',
        h(
          'div.gate-card',
          h('div.gate-ic', icon('lock')),
          h('h2', name || 'Private room'),
          h('p.muted', 'This room is private. Ask to join and someone inside can let you in, or ask a friend to invite you.'),
          h('div.row', { style: { gap: '10px', justifyContent: 'center' } }, askBtn, h('button.btn.lg', { onclick: () => done('back') }, 'Back to home')),
          statusEl
        )
      );
      root.replaceChildren(gate);
      const onInvited = ({ room: r }) => r.id === roomId && done('in');
      const onList = (list) => list.some((r) => r.id === roomId) && done('in');
      const onPop = () => done('gone');
      socket.on('room:invited', onInvited);
      socket.on('rooms:list', onList);
      window.addEventListener('popstate', onPop);
      function done(result) {
        socket.off('room:invited', onInvited);
        socket.off('rooms:list', onList);
        window.removeEventListener('popstate', onPop);
        resolve(result);
      }
    });
  }

  // ---------------------------------------------------------------- connection
  function setConn() {
    connEl.replaceChildren(h(`span.dot.${socket.connected ? 'ok' : 'bad'}`), socket.connected ? `${Math.round(clock.rtt)} ms` : 'Reconnecting…');
  }

  async function join() {
    await clock.sync();
    const res = await request('room:join', { roomId });
    room = res.room;
    selfSocketId = res.selfSocketId;
    members = res.members;
    messages = res.messages;
    renderTitle();
    renderMessages();
    renderPeople();
    renderVoice();
    setConn();
    const prevKey = sourceKey(sync.state?.source);
    sync.setState(res.state, { fromServer: false });
    if (sourceKey(res.state.source) !== prevKey || !(localPlayer || embedPlayer || netflixPlayer)) applySource(res.state.source);
    // Back after a reload or a dropped connection: relay the room's link again.
    if (res.state.source?.link?.relay) offerRelay(res.state.source);
  }

  // ---------------------------------------------------------------- socket events
  // The server asks this browser for a piece of a video link it relays.
  on('link:read', onRead);
  on('player:state', (state) => {
    const prevKey = sourceKey(sync.state?.source);
    sync.setState(state);
    if (sourceKey(state.source) !== prevKey) applySource(state.source);
    titleSub.textContent = state.source?.title ? `· ${state.source.title}` : '';
  });
  let lastResyncNote = 0;
  on('player:resync', (state) => {
    if (sourceKey(state.source) !== sourceKey(sync.state?.source)) return;
    if (state.manual) {
      sync.resync(state);
      if (state.by) flash('sync', `${state.by} pressed Sync — everyone caught up`);
      return;
    }
    const mine = Math.abs(sync.lastDrift ?? 0) > 1;
    sync.resync(state);
    const who = state.outOfSync || [];
    if (mine) flash('sync', 'You were out of sync — caught up');
    else if (who.length && Date.now() - lastResyncNote > 60000 && (lastResyncNote = Date.now())) flash('sync', `${who.length === 1 ? who[0].name : `${who.length} people`} out of sync — syncing everyone`);
  });
  on('chat:message', (m) => addMessage(m));
  on('chat:typing', ({ userId, displayName }) => {
    if (userId === me.id) return;
    typingEl.textContent = `${displayName} is typing…`;
    clearTimeout(typingTimer);
    typingTimer = setTimeout(() => (typingEl.textContent = ''), 3000);
  });
  on('reaction', showReaction);
  on('room:members', (list) => {
    members = list;
    renderPeople();
    renderVoice();
  });
  on('member:status', ({ socketId, status }) => {
    memberStatus.set(socketId, status);
    if (activeTab === 'people') renderPeople();
  });
  on('voice:state', ({ socketId, muted, speaking }) => {
    const m = members.find((x) => x.socketId === socketId);
    if (m) m.voice = { muted, speaking };
    renderVoice();
    if (activeTab === 'people') renderPeople();
  });
  on('room:deleted', () => {
    toast('This room was deleted', 'error');
    leave();
  });
  on('room:updated', ({ id, name, isPrivate }) => {
    if (id !== roomId || !room) return;
    room = { ...room, name, isPrivate };
    renderTitle();
  });
  on('room:access-lost', ({ id, reason }) => {
    if (id !== roomId) return;
    toast(reason || 'You no longer have access to this room', 'error', 6000);
    leave();
  });
  on('connect', async () => {
    if (gated) return;
    setConn();
    const wasInVoice = voice.active;
    voice.leave();
    try {
      await join();
      if (wasInVoice) joinVoice();
    } catch (err) {
      if (err.code === 'private') {
        if (!room) return; // first load: the private-room page explains it
        toast('This room is now private and you are not on the guest list', 'error', 6000);
        return leave();
      }
      toast(err.message, 'error');
    }
  });
  on('disconnect', setConn);

  // keyboard
  const onKey = (e) => {
    const typing = /^(INPUT|TEXTAREA)$/.test(document.activeElement?.tagName) || document.activeElement?.isContentEditable;
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'd' && voice.active) {
      e.preventDefault();
      voice.toggleMute();
      return;
    }
    if (e.key === 'Escape' && theater) return setTheater(false);
    if (typing || e.metaKey || e.ctrlKey || e.altKey || document.querySelector('.modal-backdrop, .drawer')) return;
    if (e.key === '[' || e.key === ']') {
      e.preventDefault();
      setOffset(sync.offset + (e.key === ']' ? 0.1 : -0.1));
      return;
    }
    if (e.key === 'Enter') {
      if (sidebarHidden) toggleSidebar(false);
      setTab('chat');
      e.preventDefault();
      return;
    }
    if (localPlayer?.handleKey(e)) e.preventDefault();
  };
  document.addEventListener('keydown', onKey);

  const onBrowserFs = () => {
    if (!document.fullscreenElement && theater) setTheater(false);
  };
  document.addEventListener('fullscreenchange', onBrowserFs);
  const peopleTimer = setInterval(() => {
    setConn();
    if (activeTab === 'people') renderPeople();
  }, 3000);
  const clockTimer = setInterval(() => clock.sync(3), 60000);

  // ---------------------------------------------------------------- leave
  let left = false;
  function leave() {
    if (left) return;
    left = true;
    forgetVoice();
    destroy();
    socket.emit('room:leave');
    onLeave();
  }

  function destroy() {
    cleanups.forEach((fn) => fn());
    document.removeEventListener('keydown', onKey);
    document.removeEventListener('fullscreenchange', onBrowserFs);
    clearInterval(peopleTimer);
    clearInterval(clockTimer);
    document.removeEventListener('pointerdown', unlockVoice, true);
    document.removeEventListener('keydown', unlockVoice, true);
    voice.destroy();
    sync.destroy();
    localPlayer?.destroy();
    embedPlayer?.destroy();
    dropNetflix();
    if (theater) setTheater(false);
    document.title = 'WatchParty';
  }

  // ---------------------------------------------------------------- go
  renderEmptyStage();
  renderTabs();
  toggleSidebar(sidebarHidden);
  setTab('chat');
  renderVoice();
  setConn();
  try {
    await join();
  } catch (err) {
    if (err.code !== 'private') {
      toast(err.message, 'error');
      leave();
      return () => {};
    }
    gated = true;
    const result = await privateGate(err.data?.room?.name);
    gated = false;
    if (result === 'gone') {
      left = true;
      destroy();
      return () => {};
    }
    if (result === 'back') {
      leave();
      return () => {};
    }
    root.replaceChildren(view);
    try {
      await join();
      toast(`You’re in “${room.name}”`, 'success');
    } catch (e) {
      toast(e.message, 'error');
      leave();
      return () => {};
    }
  }
  rejoinVoice();
  const savedOffset = Number(localStorage.getItem(offsetKey)) || 0;
  if (savedOffset) setOffset(savedOffset, { quiet: true });
  // Came from watching alone: bring the video along, paused where you were.
  if (startWith && !sync.state?.source) {
    await load(startWith);
    toast('Room ready — press Invite to bring your friends, then play', 'success', 6000);
  }
  return () => {
    if (!left) {
      left = true;
      destroy();
      socket.emit('room:leave');
    }
  };
}
