import { h } from '../ui.js';
import { contentKey } from '../sources.js';

/**
 * YouTube / YouTube Music in the browser version, through YouTube's official
 * embedded player (IFrame API). The desktop app uses the full sites instead.
 *
 * Programmatic play/pause/seek happen all the time (that is how sync works),
 * so we remember what we asked for and only report state changes we did not
 * cause as the user's own actions.
 */
let apiPromise = null;
function loadApi() {
  if (window.YT?.Player) return Promise.resolve(window.YT);
  if (apiPromise) return apiPromise;
  apiPromise = new Promise((resolve, reject) => {
    const prev = window.onYouTubeIframeAPIReady;
    window.onYouTubeIframeAPIReady = () => {
      prev?.();
      resolve(window.YT);
    };
    const s = document.createElement('script');
    s.src = 'https://www.youtube.com/iframe_api';
    s.onerror = () => {
      apiPromise = null;
      reject(new Error('Could not load the YouTube player'));
    };
    document.head.append(s);
  });
  return apiPromise;
}

export function youtubeId(url) {
  const key = contentKey(url || '');
  return key && /^(youtube|ytmusic):/.test(key) ? key.split(':')[1] : null;
}

const PLAYING = 1;
const PAUSED = 2;
const BUFFERING = 3;
const ENDED = 0;

export class YouTubeEmbedPlayer {
  kind = 'web'; // corrected by seeking, like the desktop web player

  constructor(stage, { onUserAction }) {
    this.stage = stage;
    this.onUserAction = onUserAction;
    this.el = h('div.yt-embed', h('div'));
    stage.append(this.el);
    this.player = null;
    this.ready = false;
    this.videoId = null;
    this.expect = { paused: null, until: 0 };
    this.lastSample = null;
    this.ignoreSeekUntil = 0;
    this.poll = setInterval(() => this.watchSeeks(), 500);
  }

  async load(source) {
    this.source = source;
    const id = youtubeId(source?.url);
    if (!id || id === this.videoId) return;
    this.videoId = id;
    this.ready = false;
    const YT = await loadApi();
    if (this.destroyed) return;
    if (this.player) {
      this.player.cueVideoById(id);
      this.ready = true;
      return;
    }
    this.player = new YT.Player(this.el.firstChild, {
      videoId: id,
      host: 'https://www.youtube.com',
      playerVars: { autoplay: 0, playsinline: 1, rel: 0, modestbranding: 1, origin: location.origin },
      events: {
        onReady: () => {
          this.ready = true;
        },
        onStateChange: (e) => this.onStateChange(e.data),
      },
    });
  }

  onStateChange(state) {
    if (state !== PLAYING && state !== PAUSED) return;
    const paused = state === PAUSED;
    if (Date.now() < this.expect.until && this.expect.paused === paused) return; // we caused it
    // Pauses also fire briefly while seeking with the scrubber: wait a moment.
    clearTimeout(this.actionTimer);
    this.actionTimer = setTimeout(() => {
      const now = this.player?.getPlayerState?.();
      if ((paused && now !== PAUSED) || (!paused && now !== PLAYING)) return;
      this.onUserAction?.({ type: paused ? 'pause' : 'play', position: this.player.getCurrentTime() });
    }, paused ? 350 : 0);
  }

  /** The embedded player has its own scrubber: detect jumps we did not cause. */
  watchSeeks() {
    if (!this.ready || !this.player?.getCurrentTime) return;
    const t = this.player.getCurrentTime();
    const state = this.player.getPlayerState();
    const now = performance.now();
    const prev = this.lastSample;
    this.lastSample = { t, now, playing: state === PLAYING };
    if (!prev || Date.now() < this.ignoreSeekUntil) return;
    const expected = prev.t + (prev.playing ? (now - prev.now) / 1000 : 0);
    if (Math.abs(t - expected) > 2.5) this.onUserAction?.({ type: 'seek', position: t });
  }

  async getState() {
    if (!this.ready || !this.player?.getPlayerState) return { ready: false };
    const state = this.player.getPlayerState();
    return {
      ready: true,
      time: this.player.getCurrentTime() || 0,
      paused: state !== PLAYING && state !== BUFFERING,
      duration: this.player.getDuration() || NaN,
      buffering: state === BUFFERING,
      ended: state === ENDED,
      ad: false,
    };
  }

  play() {
    this.expect = { paused: false, until: Date.now() + 2500 };
    this.player?.playVideo?.();
  }
  pause() {
    this.expect = { paused: true, until: Date.now() + 2500 };
    this.player?.pauseVideo?.();
  }
  seek(t) {
    this.ignoreSeekUntil = Date.now() + 1500;
    this.lastSample = null;
    this.player?.seekTo?.(Math.max(0, t), true);
  }
  setRate() {}

  destroy() {
    this.destroyed = true;
    clearInterval(this.poll);
    clearTimeout(this.actionTimer);
    try {
      this.player?.destroy?.();
    } catch {
      /* already gone */
    }
    this.el.remove();
  }
}
