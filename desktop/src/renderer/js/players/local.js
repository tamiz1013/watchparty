import { h, icon, formatTime, PLAY_MARK } from '../ui.js';
import { mediaUrl } from '../api.js';

const VOLUME_KEY = 'watchparty.volume';

/**
 * Player for videos in our own library, streamed from the server with HTTP
 * range requests. Custom controls so every action is a deliberate,
 * shareable event (no echo loops from programmatic play/pause).
 */
export class LocalPlayer {
  kind = 'local';

  constructor(stage, { onUserAction, onFullscreen }) {
    this.stage = stage;
    this.cb = { onUserAction, onFullscreen };
    this.source = null;

    this.video = h('video', { crossOrigin: 'anonymous', preload: 'auto', playsInline: true });
    const saved = JSON.parse(localStorage.getItem(VOLUME_KEY) || '{"v":1,"m":false}');
    this.video.volume = saved.v;
    this.video.muted = saved.m;

    this.loading = h('div.loading.hidden', h('div.spinner'));
    this.bigPlay = h('div.big-play');
    this.ui = this.buildControls();

    stage.append(this.video, this.loading, this.bigPlay, this.ui);

    const v = this.video;
    v.addEventListener('waiting', () => this.loading.classList.remove('hidden'));
    v.addEventListener('playing', () => this.loading.classList.add('hidden'));
    v.addEventListener('canplay', () => this.loading.classList.add('hidden'));
    v.addEventListener('timeupdate', () => this.renderTime());
    v.addEventListener('progress', () => this.renderTime());
    v.addEventListener('durationchange', () => this.renderTime());
    v.addEventListener('play', () => this.renderPlayState());
    v.addEventListener('pause', () => this.renderPlayState());
    v.addEventListener('volumechange', () => {
      localStorage.setItem(VOLUME_KEY, JSON.stringify({ v: v.volume, m: v.muted }));
      this.renderVolume();
    });
    v.addEventListener('click', () => this.userToggle());
    v.addEventListener('dblclick', () => this.cb.onFullscreen?.());

    // Hide cursor and controls after a moment of stillness.
    this.onMove = () => {
      stage.classList.remove('idle');
      stage.classList.add('show-ui');
      clearTimeout(this.idleTimer);
      this.idleTimer = setTimeout(() => {
        if (!v.paused) {
          stage.classList.add('idle');
          stage.classList.remove('show-ui');
        }
      }, 2600);
    };
    stage.addEventListener('mousemove', this.onMove);

    // Media keys / Touch Bar / headphone buttons.
    if ('mediaSession' in navigator) {
      navigator.mediaSession.setActionHandler('play', () => this.userPlay());
      navigator.mediaSession.setActionHandler('pause', () => this.userPause());
      navigator.mediaSession.setActionHandler('seekbackward', () => this.userSeek(v.currentTime - 10));
      navigator.mediaSession.setActionHandler('seekforward', () => this.userSeek(v.currentTime + 10));
    }

    this.renderVolume();
  }

  buildControls() {
    this.el = {};
    const e = this.el;
    e.played = h('div.played');
    e.buffered = h('div.buffered');
    e.knob = h('div.knob');
    e.tip = h('div.tip');
    e.seek = h('div.seek', h('div.track', e.buffered, e.played), e.knob, e.tip);
    e.playBtn = h('button.btn.icon', { title: 'Play / pause (space)', onclick: () => this.userToggle() });
    e.back = h('button.btn.icon', { title: 'Back 10s (←)', onclick: () => this.userSeek(this.video.currentTime - 10) }, icon('back'));
    e.fwd = h('button.btn.icon', { title: 'Forward 10s (→)', onclick: () => this.userSeek(this.video.currentTime + 10) }, icon('forward'));
    e.time = h('span.time', '0:00 / 0:00');
    e.title = h('div.now-title');
    e.muteBtn = h('button.btn.icon', { title: 'Mute (m)', onclick: () => (this.video.muted = !this.video.muted) });
    e.volume = h('input.volume', {
      type: 'range',
      min: 0,
      max: 1,
      step: 0.02,
      oninput: (ev) => {
        this.video.volume = Number(ev.target.value);
        this.video.muted = false;
      },
    });
    e.subsBtn = h('button.btn.icon.hidden', { title: 'Subtitles (c)', onclick: () => this.toggleSubtitles() }, icon('subtitles'));
    e.fsBtn = h('button.btn.icon', { title: 'Fullscreen (f)', onclick: () => this.cb.onFullscreen?.() }, icon('fullscreen'));

    const pct = (ev) => {
      const r = e.seek.getBoundingClientRect();
      return Math.min(1, Math.max(0, (ev.clientX - r.left) / r.width));
    };
    e.seek.addEventListener('mousemove', (ev) => {
      const p = pct(ev);
      e.tip.style.left = `${p * 100}%`;
      e.tip.textContent = formatTime(p * (this.video.duration || 0));
    });
    e.seek.addEventListener('mousedown', (ev) => {
      const move = (m) => {
        const p = pct(m);
        e.played.style.width = `${p * 100}%`;
        e.knob.style.left = `${p * 100}%`;
      };
      const up = (u) => {
        window.removeEventListener('mousemove', move);
        window.removeEventListener('mouseup', up);
        this.scrubbing = false;
        this.userSeek(pct(u) * (this.video.duration || 0));
      };
      this.scrubbing = true;
      move(ev);
      window.addEventListener('mousemove', move);
      window.addEventListener('mouseup', up);
    });

    return h(
      'div.player-ui',
      e.seek,
      h('div.controls', e.playBtn, e.back, e.fwd, e.time, e.title, e.subsBtn, e.muteBtn, e.volume, e.fsBtn)
    );
  }

  renderTime() {
    const v = this.video;
    const d = v.duration || this.source?.duration || 0;
    if (!this.scrubbing) {
      const p = d ? (v.currentTime / d) * 100 : 0;
      this.el.played.style.width = `${p}%`;
      this.el.knob.style.left = `${p}%`;
    }
    if (v.buffered.length && d) {
      let end = 0;
      for (let i = 0; i < v.buffered.length; i++) {
        if (v.buffered.start(i) <= v.currentTime + 1) end = Math.max(end, v.buffered.end(i));
      }
      this.el.buffered.style.width = `${(end / d) * 100}%`;
    }
    this.el.time.textContent = `${formatTime(v.currentTime)} / ${formatTime(d)}`;
  }

  renderPlayState() {
    this.el.playBtn.replaceChildren(icon(this.video.paused ? 'play' : 'pause'));
    if (this.video.paused) {
      this.stage.classList.remove('idle');
      this.stage.classList.add('show-ui');
    } else {
      this.onMove();
    }
  }

  renderVolume() {
    this.el.volume.value = this.video.muted ? 0 : this.video.volume;
    this.el.muteBtn.replaceChildren(icon(this.video.muted || this.video.volume === 0 ? 'volumeOff' : 'volume'));
  }

  flash(kind) {
    this.bigPlay.innerHTML = kind === 'play' ? `<div>${PLAY_MARK}</div>` : '<div><svg viewBox="0 0 24 24"><rect x="6" y="5" width="4" height="14" rx="1"/><rect x="14" y="5" width="4" height="14" rx="1"/></svg></div>';
  }

  // ---- user intents: apply locally, then tell the room
  userPlay() {
    this.flash('play');
    this.video.play().catch(() => {});
    this.cb.onUserAction?.({ type: 'play', position: this.video.currentTime });
  }
  userPause() {
    this.flash('pause');
    this.video.pause();
    this.cb.onUserAction?.({ type: 'pause', position: this.video.currentTime });
  }
  userToggle() {
    this.video.paused ? this.userPlay() : this.userPause();
  }
  userSeek(t) {
    const d = this.video.duration || this.source?.duration || 0;
    const pos = Math.max(0, Math.min(d ? d - 0.5 : t, t));
    this.video.currentTime = pos;
    this.cb.onUserAction?.({ type: 'seek', position: pos });
  }

  handleKey(e) {
    const k = e.key.toLowerCase();
    if (k === ' ' || k === 'k') this.userToggle();
    else if (k === 'arrowleft' || k === 'j') this.userSeek(this.video.currentTime - (k === 'j' ? 10 : 5));
    else if (k === 'arrowright' || k === 'l') this.userSeek(this.video.currentTime + (k === 'l' ? 10 : 5));
    else if (k === 'arrowup') this.video.volume = Math.min(1, this.video.volume + 0.05);
    else if (k === 'arrowdown') this.video.volume = Math.max(0, this.video.volume - 0.05);
    else if (k === 'm') this.video.muted = !this.video.muted;
    else if (k === 'c') this.toggleSubtitles();
    else if (k === 'f') this.cb.onFullscreen?.();
    else return false;
    return true;
  }

  toggleSubtitles() {
    const track = this.video.textTracks[0];
    if (!track) return;
    track.mode = track.mode === 'showing' ? 'hidden' : 'showing';
    this.el.subsBtn.classList.toggle('active', track.mode === 'showing');
  }

  async load(source) {
    if (this.source?.mediaId === source.mediaId) {
      this.source = source;
      return;
    }
    this.source = source;
    const v = this.video;
    v.replaceChildren();
    v.src = mediaUrl(source.mediaId, 'stream');
    if (source.hasSubtitles) {
      v.append(h('track', { kind: 'subtitles', label: 'Subtitles', srclang: 'en', src: mediaUrl(source.mediaId, 'subtitles'), default: true }));
      this.el.subsBtn.classList.remove('hidden');
      this.el.subsBtn.classList.add('active');
    } else {
      this.el.subsBtn.classList.add('hidden');
    }
    this.el.title.textContent = source.title;
    if ('mediaSession' in navigator) navigator.mediaSession.metadata = new MediaMetadata({ title: source.title, artist: 'WatchParty' });
    this.loading.classList.remove('hidden');
    v.load();
    this.renderPlayState();
  }

  getState() {
    const v = this.video;
    return {
      ready: v.readyState >= 1,
      time: v.currentTime,
      paused: v.paused,
      duration: v.duration,
      buffering: !v.paused && v.readyState < 3,
      ad: false,
    };
  }

  play() {
    return this.video.play().catch(() => {});
  }
  pause() {
    this.video.pause();
  }
  seek(t) {
    this.video.currentTime = Math.max(0, t);
  }
  setRate(r) {
    if (Math.abs(this.video.playbackRate - r) > 0.001) this.video.playbackRate = r;
  }
  setVolumeScale() {}

  destroy() {
    this.video.pause();
    this.video.removeAttribute('src');
    this.video.load();
    this.stage.removeEventListener('mousemove', this.onMove);
    clearTimeout(this.idleTimer);
    for (const el of [this.video, this.loading, this.bigPlay, this.ui]) el.remove();
    this.stage.classList.remove('idle', 'show-ui');
  }
}
