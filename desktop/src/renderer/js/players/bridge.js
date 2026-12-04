// This script is injected into the streaming page (Netflix / YouTube / any
// site) with webview.executeJavaScript, which runs in the page's own world.
// It exposes window.__wp for the app to drive the player, and reports user
// actions back through console.log('__WP__{json}').
//
// Netflix: seeking the <video> element directly crashes their player
// (error M7375), so we go through Netflix's own player API instead.

export const BRIDGE_SCRIPT = String.raw`(() => {
  if (window.__wp && window.__wp.v === 3) return true;
  const host = location.hostname;
  const isNetflix = /(^|\.)netflix\.com$/.test(host);
  const isYouTube = /(^|\.)youtube\.com$/.test(host);
  let suppressUntil = 0;
  let bound = null;

  function netflixPlayer() {
    try {
      const vp = window.netflix.appContext.state.playerApp.getAPI().videoPlayer;
      const ids = vp.getAllPlayerSessionIds();
      const id = ids.find((s) => s.startsWith('watch')) || ids[0];
      return id ? vp.getVideoPlayerBySessionId(id) : null;
    } catch (e) {
      return null;
    }
  }

  function video() {
    const all = Array.from(document.querySelectorAll('video'));
    if (!all.length) return null;
    // Prefer the element that is actually carrying media.
    all.sort((a, b) => score(b) - score(a));
    return all[0];
  }
  function score(v) {
    let s = 0;
    if (v.currentSrc || v.srcObject) s += 4;
    if (v.readyState > 0) s += 2;
    if (Number.isFinite(v.duration) && v.duration > 0) s += 2;
    s += (v.clientWidth * v.clientHeight) / 1e6;
    return s;
  }

  function adPlaying() {
    if (!isYouTube) return false;
    const p = document.querySelector('#movie_player, .html5-video-player');
    return !!(p && (p.classList.contains('ad-showing') || p.classList.contains('ad-interrupting')));
  }

  function time() {
    const np = isNetflix && netflixPlayer();
    if (np) return np.getCurrentTime() / 1000;
    const v = video();
    return v ? v.currentTime : 0;
  }
  function paused() {
    const np = isNetflix && netflixPlayer();
    if (np) return np.isPaused();
    const v = video();
    return v ? v.paused : true;
  }

  function emit(type) {
    if (Date.now() < suppressUntil || adPlaying()) return;
    try {
      console.log('__WP__' + JSON.stringify({ type, time: time(), paused: paused() }));
    } catch (e) {}
  }

  const handlers = {
    play: () => emit('play'),
    pause: () => emit('pause'),
    seeked: () => emit('seek'),
  };

  function bind() {
    const v = video();
    if (v === bound) return;
    if (bound) for (const [k, fn] of Object.entries(handlers)) bound.removeEventListener(k, fn);
    bound = v;
    if (v) {
      for (const [k, fn] of Object.entries(handlers)) v.addEventListener(k, fn);
      console.log('__WP__' + JSON.stringify({ type: 'video-ready' }));
    }
  }
  setInterval(bind, 700);
  bind();

  window.__wp = {
    v: 3,
    suppress(ms) {
      suppressUntil = Date.now() + (ms || 800);
    },
    play() {
      this.suppress(900);
      const np = isNetflix && netflixPlayer();
      if (np) return np.play();
      const v = video();
      if (v) v.play().catch(() => {});
    },
    pause() {
      this.suppress(900);
      const np = isNetflix && netflixPlayer();
      if (np) return np.pause();
      const v = video();
      if (v) v.pause();
    },
    seek(t) {
      this.suppress(2500);
      const np = isNetflix && netflixPlayer();
      if (np) return np.seek(Math.max(0, Math.round(t * 1000)));
      const v = video();
      if (v) v.currentTime = Math.max(0, t);
    },
    setVolume(x) {
      const np = isNetflix && netflixPlayer();
      if (np && np.setVolume) return np.setVolume(x);
      const v = video();
      if (v) v.volume = x;
    },
    state() {
      const v = video();
      const np = isNetflix && netflixPlayer();
      return {
        hasVideo: !!(np || (v && (v.currentSrc || v.srcObject))),
        time: time(),
        paused: paused(),
        duration: np ? np.getDuration() / 1000 : v ? v.duration || 0 : 0,
        buffering: v ? v.readyState < 3 && !v.paused : false,
        ad: adPlaying(),
        url: location.href,
        title: document.title,
      };
    },
  };
  return true;
})()`;
