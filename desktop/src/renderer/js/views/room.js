import { clock, getSocket, request, session } from '../api.js';
import { h, icon, clear, avatar, toast, prompt, popupMenu, formatTime, clockTime, relDay, copyText } from '../ui.js';
import { SITES, classify, canonicalUrl, cleanTitle, contentKey, sourceKey } from '../sources.js';
import { SyncEngine } from '../sync.js';
import { LocalPlayer } from '../players/local.js';
import { WebPlayer } from '../players/web.js';
import { Voice } from '../voice.js';
import { openLibrary } from '../library.js';

const REACTIONS = ['😂', '❤️', '😮', '😱', '👏', '🔥', '😢', '🍿'];
const SIDEBAR_KEY = 'watchparty.sidebar';

export async function renderRoom(root, { roomId, onLeave, onSettings }) {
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
  let webPlayer = null;
  let shareTimer = null;
  let typingTimer = null;
  let lastTypingSent = 0;

  // ---------------------------------------------------------------- DOM
  const titleSub = h('span.sub');
  const connEl = h('span.conn');
  const stage = h('div.stage');
  const overlay = h('div.overlay');
  const chatToasts = h('div.chat-toasts');
  overlay.append(chatToasts);
  const emptyStage = h('div.stage-empty');
  stage.append(emptyStage, overlay);

  const urlInput = h('input', { spellcheck: false, placeholder: 'Search or paste a link', onkeydown: (e) => e.key === 'Enter' && goToUrl(urlInput.value) });
  const siteDot = h('span.site-dot');
  const loadingDot = h('span.dot.hidden');
  const webbar = h(
    'div.webbar.hidden',
    h('button.btn.icon.sm.ghost', { title: 'Back', onclick: () => webPlayer?.back() }, icon('back')),
    h('button.btn.icon.sm.ghost', { title: 'Forward', onclick: () => webPlayer?.forward() }, icon('forward')),
    h('button.btn.icon.sm.ghost', { title: 'Reload', onclick: () => webPlayer?.reload() }, icon('reload')),
    h('div.url', siteDot, urlInput, loadingDot),
    h('button.btn.sm', { title: 'Re-sync with the room', onclick: () => resync() }, icon('sync'), 'Sync'),
    h('button.btn.sm', { title: 'Theater mode', onclick: () => setTheater(!theater) }, icon('fullscreen'))
  );
  const divergedBar = h('div.diverged.hidden');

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

  const sidebarBtn = h('button.btn.icon.sm.ghost', { title: 'Show / hide chat (⌘⇧C)', onclick: () => toggleSidebar() }, icon('sidebar'));
  const topbar = h(
    'div.topbar',
    h('button.btn.icon.sm.ghost', { title: 'Back to rooms', onclick: () => leave() }, icon('back')),
    h('div.title', h('span.room-name', '…'), titleSub),
    h('div.spacer'),
    connEl,
    h('button.btn.sm.primary', { onclick: (e) => openSourceMenu(e.currentTarget) }, icon('play'), 'Watch'),
    h('button.btn.sm', { onclick: () => openLibrary({ onPlay: playMedia }) }, icon('library'), 'Library'),
    h('button.btn.sm', { title: 'Invite to this room', onclick: (e) => invite(e.currentTarget) }, icon('share'), 'Invite'),
    sidebarBtn,
    h('button.btn.icon.sm.ghost', { title: 'Settings', onclick: onSettings }, icon('settings'))
  );
  const stageCol = h('div.stage-col', webbar, divergedBar, stage);
  const roomEl = h('div.room', stageCol, sidebar);
  const theaterExit = h('button.btn.sm.hidden', { style: { position: 'absolute', top: '12px', right: '12px', zIndex: '6', pointerEvents: 'auto' }, onclick: () => setTheater(false) }, icon('exitFullscreen'), 'Exit theater');
  stage.append(theaterExit);
  const view = h('div.shell', topbar, roomEl);
  root.replaceChildren(view);

  // ---------------------------------------------------------------- sync
  const sync = new SyncEngine({
    me,
    onRemoteChange: ({ type, by, position }) => {
      const text = type === 'pause' ? `${by.displayName} paused` : type === 'play' ? `${by.displayName} pressed play` : `${by.displayName} jumped to ${formatTime(position)}`;
      flash(type === 'pause' ? 'pause' : type === 'play' ? 'play' : 'sync', text);
    },
  });

  function flash(ic, text) {
    overlay.querySelectorAll('.sync-flash').forEach((e) => e.remove());
    const el = h('div.sync-flash', icon(ic), text);
    overlay.append(el);
    setTimeout(() => el.remove(), 2900);
  }

  // ---------------------------------------------------------------- players
  function ensureLocal() {
    if (webPlayer) {
      webPlayer.destroy();
      webPlayer = null;
    }
    if (!localPlayer) {
      localPlayer = new LocalPlayer(stage, {
        onUserAction: (a) => sync.userAction(a),
        onFullscreen: () => setTheater(!theater),
      });
      stage.append(overlay, theaterExit); // keep overlay on top
    }
    return localPlayer;
  }

  function ensureWeb() {
    if (localPlayer) {
      localPlayer.destroy();
      localPlayer = null;
    }
    if (!webPlayer) {
      webPlayer = new WebPlayer(stage, {
        onUserAction: (a) => sync.userAction(a),
        onVideoReady: () => sync.tick(),
        onNavigate: onWebNavigate,
        onTitle: () => updateWebbar(),
      });
      stage.append(overlay, theaterExit);
    }
    return webPlayer;
  }

  function applySource(source) {
    emptyStage.classList.toggle('hidden', !!source);
    if (!source) {
      localPlayer?.destroy();
      webPlayer?.destroy();
      localPlayer = webPlayer = null;
      sync.setPlayer(null);
      webbar.classList.add('hidden');
      divergedBar.classList.add('hidden');
      titleSub.textContent = '';
      return;
    }
    titleSub.textContent = source.title ? `· ${source.title}` : '';
    if (source.kind === 'library') {
      webbar.classList.add('hidden');
      divergedBar.classList.add('hidden');
      const p = ensureLocal();
      p.load(source);
      sync.setPlayer(p);
    } else {
      webbar.classList.remove('hidden');
      const p = ensureWeb();
      p.load(source);
      sync.setPlayer(p);
      updateWebbar();
    }
  }

  function onWebNavigate({ url, key, fromRoom, loading }) {
    if (loading !== undefined) loadingDot.classList.toggle('hidden', !loading);
    updateWebbar();
    if (!url || !key || fromRoom) return;
    if (key === sourceKey(sync.state?.source)) return;
    // You opened something new: share it with the room once the page settles.
    clearTimeout(shareTimer);
    shareTimer = setTimeout(async () => {
      if (!webPlayer || contentKey(webPlayer.currentUrl) !== key) return;
      if (key === sourceKey(sync.state?.source)) return;
      const kind = classify(webPlayer.currentUrl);
      const s = await webPlayer.getState().catch(() => null);
      try {
        await request('player:load', {
          source: { kind, url: canonicalUrl(webPlayer.currentUrl), title: cleanTitle(webPlayer.title(), kind), position: s?.hasVideo ? s.time : 0 },
        });
        flash('share', 'Shared with the room — press play when everyone is ready');
      } catch (err) {
        toast(err.message, 'error');
      }
    }, 1800);
  }

  function updateWebbar() {
    if (!webPlayer) return;
    const url = webPlayer.currentUrl || sync.state?.source?.url || '';
    if (document.activeElement !== urlInput) urlInput.value = url;
    const kind = classify(url) || sync.state?.source?.kind;
    siteDot.style.background = SITES[kind]?.color || 'var(--text-3)';
    const diverged = webPlayer.diverged() && contentKey(sync.state?.source?.url || '');
    divergedBar.classList.toggle('hidden', !diverged);
    if (diverged) {
      clear(divergedBar, icon('wifi'), h('span.grow', `You are browsing on your own. The room is watching “${sync.state.source.title}”.`), h('button.btn.sm', { onclick: () => webPlayer.rejoin() }, 'Back to the room'));
    }
  }

  function goToUrl(text) {
    let value = text.trim();
    if (!value || !webPlayer) return;
    if (!/^https?:\/\//i.test(value)) {
      if (/^[\w-]+(\.[\w-]+)+(\/|$)/.test(value)) value = `https://${value}`;
      else {
        const kind = sync.state?.source?.kind;
        value =
          kind === 'netflix'
            ? `https://www.netflix.com/search?q=${encodeURIComponent(value)}`
            : kind === 'ytmusic'
              ? `https://music.youtube.com/search?q=${encodeURIComponent(value)}`
              : `https://www.youtube.com/results?search_query=${encodeURIComponent(value)}`;
      }
    }
    webPlayer.navigate(value);
    urlInput.blur();
  }

  async function resync() {
    try {
      await clock.sync(3);
      const state = await request('player:request-state');
      sync.lastSeekAt = 0;
      sync.setState(state, { fromServer: false });
      webPlayer?.rejoin?.();
      flash('sync', 'Re-synced with the room');
    } catch (err) {
      toast(err.message, 'error');
    }
  }

  // ---------------------------------------------------------------- sources
  function sourceCards() {
    const card = (cls, logo, title, sub, onClick) => h('div.source-card', { onclick: onClick }, h(`div.logo.${cls}`, logo), h('b', title), h('span', sub));
    return h(
      'div.source-grid',
      card('library', icon('library'), 'Our Library', 'Videos the group uploaded', () => openLibrary({ onPlay: playMedia })),
      card('netflix', 'N', 'Netflix', 'Your own account', () => openSite('netflix')),
      card('youtube', icon('play'), 'YouTube', 'Videos & live', () => openSite('youtube')),
      card('ytmusic', icon('music'), 'YouTube Music', 'Listen together', () => openSite('ytmusic')),
      card('link', icon('link'), 'Paste a link', 'Any video page', () => openLink())
    );
  }

  function renderEmptyStage() {
    clear(emptyStage, h('div', { style: { textAlign: 'center' } }, h('h2', 'What are we watching?'), h('p.muted', 'Pick a source — it opens for everyone in the room.')), sourceCards());
  }

  function openSourceMenu(anchor) {
    popupMenu(anchor, [
      { label: 'Our Library', icon: 'library', onClick: () => openLibrary({ onPlay: playMedia }) },
      { label: 'Netflix', icon: 'film', onClick: () => openSite('netflix') },
      { label: 'YouTube', icon: 'play', onClick: () => openSite('youtube') },
      { label: 'YouTube Music', icon: 'music', onClick: () => openSite('ytmusic') },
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
    const site = SITES[kind];
    // Already on that site? Just show it; otherwise open its home for everyone.
    if (sync.state?.source?.kind === kind && webPlayer) return;
    load({ kind, url: site.home, title: site.label });
  }

  async function openLink() {
    const url = await prompt({ title: 'Watch a link together', description: 'Netflix, YouTube, YouTube Music or any page with a video.', label: 'Link', placeholder: 'https://www.youtube.com/watch?v=…', confirm: 'Open for everyone' });
    if (!url) return;
    const full = /^https?:\/\//i.test(url) ? url : `https://${url}`;
    const kind = classify(full);
    if (!kind) return toast('That is not a valid link', 'error');
    load({ kind, url: canonicalUrl(full), title: SITES[kind]?.label || 'Video' });
  }

  // ---------------------------------------------------------------- chat
  function linkify(text) {
    const parts = text.split(/(https?:\/\/[^\s]+)/g);
    return parts.map((p, i) => (i % 2 ? h('a', { href: '#', onclick: (e) => (e.preventDefault(), window.desktop?.openExternal(p)) }, p) : p));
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
    webbar.classList.toggle('hidden', on || !webPlayer);
    roomEl.classList.toggle('sidebar-hidden', on || sidebarHidden);
    theaterExit.classList.toggle('hidden', !on);
    window.desktop?.setFullscreen?.(on);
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
          h('div', { style: { minWidth: '0' } }, h('div.name', m.displayName, m.id === me.id ? h('span.dim', ' (you)') : null, m.isAdmin ? h('span.tag.accent', { style: { marginLeft: '6px' } }, 'admin') : null), statusText(m)),
          h('div.icons', m.inVoice ? icon(m.voice?.muted ? 'micOff' : 'mic') : null)
        );
      })
    );
    renderTabs();
  }

  // ---------------------------------------------------------------- voice
  const voice = new Voice();
  voice.addEventListener('change', () => renderVoice());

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
    if (!voice.active) {
      clear(
        voicePanel,
        h('div.voice-title', h('span', 'Voice'), h('span', inVoice.length ? `${inVoice.length} talking` : '')),
        inVoice.length ? people : null,
        h('button.btn.on-green', { onclick: () => joinVoice() }, icon('phone'), 'Join voice'),
        h('div.hint', '🎧 Use headphones so the movie does not echo.')
      );
    } else {
      clear(
        voicePanel,
        h('div.voice-title', h('span', 'Voice connected'), h('span.dot.ok')),
        people,
        h(
          'div.row',
          h(`button.btn.sm${voice.muted ? '.on-red' : ''}`, { title: 'Mute (⌘D)', onclick: () => voice.toggleMute() }, icon(voice.muted ? 'micOff' : 'mic'), voice.muted ? 'Unmute' : 'Mute'),
          h(`button.btn.sm${voice.deafened ? '.on-red' : ''}`, { title: 'Deafen', onclick: () => voice.toggleDeafen() }, icon(voice.deafened ? 'headphonesOff' : 'headphones'), voice.deafened ? 'Undeafen' : 'Deafen'),
          h('button.btn.sm.on-red', { title: 'Leave voice', onclick: () => voice.leave() }, icon('phoneOff'))
        )
      );
    }
  }

  async function joinVoice() {
    try {
      await voice.join();
    } catch (err) {
      voice.leave();
      if (err.code === 'mic-denied') {
        toast(err.message, 'error', 7000);
        window.desktop?.openMicSettings?.();
      } else if (err.name === 'NotAllowedError') toast('Microphone permission was denied', 'error');
      else if (err.name === 'NotFoundError') toast('No microphone found', 'error');
      else toast(err.message || 'Could not join voice', 'error');
    }
  }

  // ---------------------------------------------------------------- invite
  function invite(anchor) {
    const link = `watchparty://join?server=${encodeURIComponent(session.server)}&room=${encodeURIComponent(roomId)}`;
    popupMenu(anchor, [
      { label: 'Copy room link (opens the app)', icon: 'link', onClick: () => copyText(link, 'Room link copied') },
      { label: 'Copy server address', icon: 'copy', onClick: () => copyText(session.server, 'Server address copied') },
    ]);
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
    view.querySelector('.room-name').textContent = room.name;
    document.title = `${room.name} — WatchParty`;
    renderMessages();
    renderPeople();
    renderVoice();
    setConn();
    const prevKey = sourceKey(sync.state?.source);
    sync.setState(res.state, { fromServer: false });
    if (sourceKey(res.state.source) !== prevKey || !(localPlayer || webPlayer)) applySource(res.state.source);
  }

  // ---------------------------------------------------------------- socket events
  on('player:state', (state) => {
    const prevKey = sourceKey(sync.state?.source);
    sync.setState(state);
    if (sourceKey(state.source) !== prevKey) applySource(state.source);
    else if (webPlayer && state.source) webPlayer.source = state.source;
    updateWebbar();
    titleSub.textContent = state.source?.title ? `· ${state.source.title}` : '';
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
  on('connect', async () => {
    setConn();
    const wasInVoice = voice.active;
    voice.leave();
    try {
      await join();
      if (wasInVoice) joinVoice();
    } catch (err) {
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
    if (e.key === 'Enter') {
      if (sidebarHidden) toggleSidebar(false);
      setTab('chat');
      e.preventDefault();
      return;
    }
    if (localPlayer?.handleKey(e)) e.preventDefault();
  };
  document.addEventListener('keydown', onKey);

  const offMenu = window.desktop?.onMenu?.((cmd) => {
    if (cmd === 'toggle-sidebar') toggleSidebar();
    if (cmd === 'library') openLibrary({ onPlay: playMedia });
    if (cmd === 'reload-web') webPlayer?.reload();
  });
  const offFs = window.desktop?.onFullscreen?.((fs) => {
    document.body.classList.toggle('fullscreen', fs);
    if (!fs && theater) setTheater(false);
  });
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
    destroy();
    socket.emit('room:leave');
    onLeave();
  }

  function destroy() {
    cleanups.forEach((fn) => fn());
    document.removeEventListener('keydown', onKey);
    offMenu?.();
    offFs?.();
    clearInterval(peopleTimer);
    clearInterval(clockTimer);
    clearTimeout(shareTimer);
    voice.destroy();
    sync.destroy();
    localPlayer?.destroy();
    webPlayer?.destroy();
    if (theater) window.desktop?.setFullscreen?.(false);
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
    toast(err.message, 'error');
    leave();
    return () => {};
  }
  return () => {
    if (!left) {
      left = true;
      destroy();
      socket.emit('room:leave');
    }
  };
}
