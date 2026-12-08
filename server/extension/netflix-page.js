// Runs inside the Netflix page itself (the "MAIN" world), where Netflix's own
// player API lives. Talks to netflix-relay.js with window.postMessage.
//
// Seeking the <video> element directly crashes Netflix's player (error
// M7375), so play / pause / seek go through Netflix's player API.
(() => {
  if (window.__wpNetflix) return;
  window.__wpNetflix = true;

  let suppressUntil = 0; // our own play/pause/seek: not the user's
  let bound = null;
  let readyVideo = null; // the title the player is ready on, and since when
  let readySince = 0;

  function player() {
    try {
      const vp = window.netflix.appContext.state.playerApp.getAPI().videoPlayer;
      const ids = vp.getAllPlayerSessionIds();
      const id = ids.find((s) => s.startsWith('watch')) || ids[0];
      return id ? vp.getVideoPlayerBySessionId(id) : null;
    } catch {
      return null;
    }
  }

  function video() {
    return document.querySelector('video');
  }

  function videoId() {
    const m = location.pathname.match(/^\/watch\/(\d+)/);
    return m ? m[1] : null;
  }

  function title() {
    const el = document.querySelector('[data-uia="video-title"]');
    const parts = el ? Array.from(el.querySelectorAll('h4, span')).map((e) => e.textContent.trim()).filter(Boolean) : [];
    return parts.join(' · ') || null;
  }

  function state() {
    const p = player();
    const v = video();
    const id = videoId();
    return {
      videoId: id,
      ready: !!(id && p),
      time: p ? p.getCurrentTime() / 1000 : v ? v.currentTime : 0,
      paused: p ? p.isPaused() : v ? v.paused : true,
      duration: p ? p.getDuration() / 1000 : v ? v.duration || 0 : 0,
      buffering: v ? v.readyState < 3 && !v.paused : false,
      title: title(),
    };
  }

  function post(msg) {
    window.postMessage({ wpNf: 'out', ...msg }, location.origin);
  }

  function emit(type) {
    if (Date.now() < suppressUntil) return;
    const s = state();
    // A title that just opened jumps to where you last left it and starts on
    // its own: that is Netflix, not you.
    if (!s.ready || s.videoId !== readyVideo || Date.now() - readySince < 3000) return;
    post({ type: 'action', action: { type, position: s.time }, state: s });
  }

  const handlers = { play: () => emit('play'), pause: () => emit('pause'), seeked: () => emit('seek') };

  function bind() {
    const v = video();
    if (v === bound) return;
    if (bound) for (const [k, fn] of Object.entries(handlers)) bound.removeEventListener(k, fn);
    bound = v;
    if (v) for (const [k, fn] of Object.entries(handlers)) v.addEventListener(k, fn);
  }

  setInterval(() => {
    bind();
    const s = state();
    const id = s.ready ? s.videoId : null;
    if (id !== readyVideo) {
      readyVideo = id;
      readySince = Date.now();
    }
    post({ type: 'state', state: s });
  }, 500);

  // Room messages ("Sam paused", chat) as small notes over the video.
  let notes = null;
  function notice(text) {
    if (!notes || !notes.isConnected) {
      notes = document.createElement('div');
      notes.style.cssText =
        'position:fixed;top:18px;right:18px;z-index:2147483647;display:flex;flex-direction:column;gap:8px;align-items:flex-end;pointer-events:none;font:500 15px/1.35 system-ui,-apple-system,sans-serif';
      (document.fullscreenElement || document.body).append(notes);
    }
    const el = document.createElement('div');
    el.textContent = String(text).slice(0, 200);
    el.style.cssText = 'max-width:380px;padding:9px 14px;border-radius:12px;background:rgba(20,20,24,.86);color:#fff;box-shadow:0 6px 24px rgba(0,0,0,.4);transition:opacity .4s';
    notes.append(el);
    while (notes.children.length > 4) notes.firstChild.remove();
    setTimeout(() => (el.style.opacity = '0'), 5600);
    setTimeout(() => el.remove(), 6000);
  }
  document.addEventListener('fullscreenchange', () => {
    if (notes) (document.fullscreenElement || document.body).append(notes);
  });

  window.addEventListener('message', (e) => {
    if (e.source !== window || e.data?.wpNf !== 'in') return;
    const { cmd, t } = e.data;
    const p = player();
    if (cmd === 'notice') {
      notice(e.data.text);
    } else if (cmd === 'play') {
      suppressUntil = Date.now() + 2000;
      if (p) p.play();
      else video()?.play().catch(() => {});
    } else if (cmd === 'pause') {
      suppressUntil = Date.now() + 2000;
      if (p) p.pause();
      else video()?.pause();
    } else if (cmd === 'seek' && p) {
      suppressUntil = Date.now() + 2500;
      p.seek(Math.max(0, Math.round(Number(t) * 1000)));
    }
  });
})();
