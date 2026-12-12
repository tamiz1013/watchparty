import { h, icon, formatTime, popupMenu, toast, PLAY_MARK } from '../ui.js';
import { api, mediaUrl } from '../api.js';
import { MseStream, streamMime, IS_PHONE } from './mse.js';
import { episodeLabel, saveProgress, progressOf } from '../episodes.js';
import { applyOutput, audioEvents } from '../devices.js';

const VOLUME_KEY = 'watchparty.volume';
const QUALITY_KEY = 'watchparty.quality';
const AUDIO_LANG_KEY = 'watchparty.audioLang'; // the language you last picked
const SUB_LANG_KEY = 'watchparty.subLang';
const UP_NEXT_SECONDS = 10;
const QUALITIES = [
  { value: 'auto', label: 'Original' },
  { value: 1080, label: '1080p' },
  { value: 720, label: '720p' },
  { value: 480, label: '480p' },
];

function mediaCanPlay(type) {
  try {
    if ((window.ManagedMediaSource || window.MediaSource)?.isTypeSupported?.(type)) return true;
  } catch {
    /* ignore */
  }
  return document.createElement('video').canPlayType(type) === 'probably';
}

/**
 * Browsers (Chrome on Android especially) can say yes to a format they then
 * cannot decode in real time: the picture freezes with no error. Media
 * Capabilities asks the decoder itself, at this size and frame rate.
 */
const decodeChecks = new Map();
export function decodesSmoothly(play) {
  if (!play || (play.vcodec === 'h264' && (play.bits || 8) <= 8) || !navigator.mediaCapabilities?.decodingInfo) return Promise.resolve(true);
  const contentType = streamMime({ ...play, acodec: null }, 'copy');
  const key = `${contentType}|${play.width}x${play.height}`;
  if (!decodeChecks.has(key)) {
    const query = { type: 'media-source', video: { contentType, width: play.width || 1920, height: play.height || 1080, bitrate: (play.height || 1080) >= 2000 ? 20e6 : 8e6, framerate: 24 } };
    decodeChecks.set(
      key,
      navigator.mediaCapabilities
        .decodingInfo(query)
        .then((r) => r.supported && (r.smooth || !IS_PHONE))
        .catch(() => true)
    );
  }
  return decodeChecks.get(key);
}

/**
 * How to play a video from the server's shared folder on this device:
 *   direct     the file itself (range requests, instant seeking)
 *   copy       repackaged live by the server (picture untouched)
 *   transcode  converted live to H.264 (any device, any connection)
 */
export function choosePlayback(play, quality = 'auto') {
  if (!play) return { mode: 'direct' };
  const height = Math.min(play.height || 1080, 1080);
  if (quality !== 'auto') return { mode: 'transcode', height: Math.min(Number(quality), play.height || 2160) };
  const v = play.vcodec;
  const videoOk =
    (v === 'h264' && (play.bits || 8) <= 8) ||
    (v === 'hevc' && mediaCanPlay(`video/mp4; codecs="${(play.bits || 8) > 8 ? 'hvc1.2.4.L153.B0' : 'hvc1.1.6.L153.B0'}"`)) ||
    (v === 'vp9' && mediaCanPlay('video/webm; codecs="vp9"')) ||
    (v === 'av1' && mediaCanPlay(`video/mp4; codecs="av01.0.08M.${(play.bits || 8) > 8 ? '10' : '08'}"`));
  if (!videoOk) return { mode: 'transcode', height };
  const audioOk = !play.acodec || ['aac', 'mp3'].includes(play.acodec) || (play.container === 'webm' && ['opus', 'vorbis'].includes(play.acodec));
  const containerOk = play.container === 'mp4' || (play.container === 'webm' && ['vp9', 'av1'].includes(v));
  if (containerOk && audioOk && !(v === 'hevc' && play.tag === 'hev1')) return { mode: 'direct' };
  return { mode: 'copy' };
}

// ------------------------------------------------------------------ track names
let languageNames = null;
function languageName(code) {
  if (!code) return null;
  try {
    languageNames ||= new Intl.DisplayNames(['en'], { type: 'language' });
    const name = languageNames.of(code);
    return name && name.toLowerCase() !== code ? name : code.toUpperCase();
  } catch {
    return code.toUpperCase();
  }
}
// Track titles are often a release group's name; keep only the useful ones.
const USEFUL_TITLE = /commentary|sdh|forced|signs|songs|director|hearing|\bcc\b|dub|original|descriptive/i;
const channelName = (ch) => (ch >= 8 ? '7.1' : ch >= 6 ? '5.1' : ch === 1 ? 'mono' : ch === 2 ? 'stereo' : '');
export function audioLabel(t, i) {
  const parts = [languageName(t.lang) || `Track ${i + 1}`, channelName(t.ch)].filter(Boolean);
  if (USEFUL_TITLE.test(t.title)) parts.push(t.title);
  return parts.join(' · ');
}
export function subLabel(t, i) {
  const parts = [languageName(t.lang) || `Subtitles ${i + 1}`];
  if (t.forced) parts.push('forced');
  if (USEFUL_TITLE.test(t.title) && !/forced/i.test(t.title)) parts.push(t.title);
  return parts.join(' · ');
}

/** Minimal WebVTT parser: [{ start, end, text }] */
function parseVtt(text) {
  const cues = [];
  const toSec = (t) => t.split(':').reduce((acc, part) => acc * 60 + parseFloat(part.replace(',', '.')), 0);
  for (const block of text.replace(/\r/g, '').split(/\n{2,}/)) {
    const lines = block.split('\n');
    const i = lines.findIndex((l) => l.includes('-->'));
    if (i < 0) continue;
    const [a, b] = lines[i].split('-->');
    const start = toSec(a.trim());
    const end = toSec(b.trim().split(/\s+/)[0]);
    const body = lines.slice(i + 1).join('\n').trim();
    if (body && Number.isFinite(start) && Number.isFinite(end)) cues.push({ start, end, text: body });
  }
  return cues;
}

/**
 * Player for videos in our own library, streamed from the server with HTTP
 * range requests. Custom controls so every action is a deliberate,
 * shareable event (no echo loops from programmatic play/pause).
 */
export class LocalPlayer {
  kind = 'local';

  constructor(stage, { onUserAction, onFullscreen, onPick, onSync, onOffset }) {
    this.stage = stage;
    // onPick(media, { autoplay }): play another video of the playlist.
    this.cb = { onUserAction, onFullscreen, onPick, onSync, onOffset };
    this.playlist = { list: [], index: -1, folderName: null };
    this.source = null;
    this.offset = 0; // live streams start part-way through the movie
    this.mode = 'direct';
    this.quality = localStorage.getItem(QUALITY_KEY) || 'auto';
    this.restarting = false;
    this.cues = [];

    this.video = h('video', { crossOrigin: 'anonymous', preload: 'auto', playsInline: true });
    const saved = JSON.parse(localStorage.getItem(VOLUME_KEY) || '{"v":1,"m":false}');
    this.video.volume = saved.v;
    this.video.muted = saved.m;
    // Settings → Audio → Movie sound
    applyOutput(this.video, 'movie');
    this.onAudioPrefs = (e) => e.detail.includes('movieOutId') && applyOutput(this.video, 'movie');
    audioEvents.addEventListener('change', this.onAudioPrefs);

    this.loading = h('div.loading.hidden', h('div.spinner'));
    this.bigPlay = h('div.big-play');
    this.ui = this.buildControls();

    this.panel = h('div.ep-panel.hidden');
    this.upNext = h('div.up-next.hidden');
    // Shown when the browser will not start sound without a tap (phones mostly).
    this.tapPlay = h(
      'button.tap-play',
      {
        type: 'button',
        onclick: (e) => {
          e.stopPropagation();
          this.stage.classList.remove('needs-tap');
          this.wantPlay = true;
          this.tryPlay();
        },
      },
      h('span', { html: PLAY_MARK }),
      'Tap to play'
    );
    stage.append(this.video, this.loading, this.bigPlay, this.tapPlay, this.ui, this.panel, this.upNext);
    this.stallTimer = setInterval(() => this.watchStall(), 2500);

    const v = this.video;
    v.addEventListener('waiting', () => this.loading.classList.remove('hidden'));
    v.addEventListener('playing', () => this.loading.classList.add('hidden'));
    v.addEventListener('canplay', () => this.loading.classList.add('hidden'));
    v.addEventListener('timeupdate', () => {
      this.renderTime();
      if (Date.now() - (this.savedAt || 0) > 5000) this.saveProgress();
    });
    v.addEventListener('pause', () => this.saveProgress());
    v.addEventListener('ended', () => {
      this.saveProgress();
      this.startUpNext();
    });
    v.addEventListener('progress', () => this.renderTime());
    v.addEventListener('durationchange', () => this.renderTime());
    v.addEventListener('play', () => this.renderPlayState());
    v.addEventListener('pause', () => this.renderPlayState());
    v.addEventListener('volumechange', () => {
      localStorage.setItem(VOLUME_KEY, JSON.stringify({ v: v.volume, m: v.muted }));
      this.renderVolume();
    });
    v.addEventListener('click', () => this.userToggle());
    v.addEventListener('canplay', () => (this.restarting = false));
    v.addEventListener('error', () => this.onVideoError());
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
      try {
        navigator.mediaSession.setActionHandler('previoustrack', () => this.pickOffset(-1));
        navigator.mediaSession.setActionHandler('nexttrack', () => this.pickOffset(1));
      } catch {
        /* older browsers */
      }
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
    e.back = h('button.btn.icon', { title: 'Back 10s (←)', onclick: () => this.userSeek(this.pos() - 10) }, icon('back'));
    e.fwd = h('button.btn.icon', { title: 'Forward 10s (→)', onclick: () => this.userSeek(this.pos() + 10) }, icon('forward'));
    e.time = h('span.time', '0:00 / 0:00');
    e.prevBtn = h('button.btn.icon.hidden', { title: 'Previous episode (p)', onclick: () => this.pickOffset(-1) }, icon('skipPrev'));
    e.nextBtn = h('button.btn.icon.hidden', { title: 'Next episode (n)', onclick: () => this.pickOffset(1) }, icon('skipNext'));
    e.epBtn = h('button.btn.sm.ghost.ep-btn.hidden', { title: 'Episodes', onclick: () => this.togglePanel() }, icon('list'), h('span', 'Episodes'));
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
    e.subsBtn = h('button.btn.icon.hidden', { title: 'Subtitles (c)', onclick: (ev) => this.onSubsButton(ev.currentTarget) }, icon('subtitles'));
    e.audioBtn = h('button.btn.sm.ghost.quality.audio-btn.hidden', { title: 'Audio language', onclick: (ev) => this.openAudioMenu(ev.currentTarget) }, 'Audio');
    e.fsBtn = h('button.btn.icon', { title: 'Fullscreen (f)', onclick: () => this.cb.onFullscreen?.() }, icon('fullscreen'));
    e.offsetBtn = h('button.btn.icon.offset-btn', { title: 'My offset: play my video earlier or later than the room', onclick: (ev) => this.cb.onOffset?.(ev.currentTarget) }, icon('offset'));
    e.syncBtn = h('button.btn.icon', { title: 'Sync now: fix sound and picture, and catch up with friends (s)', onclick: () => this.cb.onSync?.() }, icon('sync'));
    e.qualityBtn = h('button.btn.sm.ghost.quality.hidden', { title: 'Quality', onclick: (ev) => this.openQualityMenu(ev.currentTarget) }, 'Original');

    const pct = (ev) => {
      const r = e.seek.getBoundingClientRect();
      return Math.min(1, Math.max(0, (ev.clientX - r.left) / r.width));
    };
    e.seek.addEventListener('mousemove', (ev) => {
      const p = pct(ev);
      e.tip.style.left = `${p * 100}%`;
      e.tip.textContent = formatTime(p * this.dur());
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
        this.userSeek(pct(u) * this.dur());
      };
      this.scrubbing = true;
      move(ev);
      window.addEventListener('mousemove', move);
      window.addEventListener('mouseup', up);
    });

    return h(
      'div.player-ui',
      e.seek,
      h('div.controls', e.prevBtn, e.playBtn, e.nextBtn, e.back, e.fwd, e.time, e.epBtn, e.title, e.qualityBtn, e.audioBtn, e.subsBtn, e.offsetBtn, e.syncBtn, e.muteBtn, e.volume, e.fsBtn)
    );
  }

  /** Position in the movie (not in the current stream). */
  pos() {
    return this.offset + (this.video.currentTime || 0);
  }
  dur() {
    return this.source?.duration || (Number.isFinite(this.video.duration) ? this.offset + this.video.duration : 0) || 0;
  }

  renderTime() {
    const v = this.video;
    const d = this.dur();
    const off = this.offset;
    if (!this.scrubbing) {
      const p = d ? (this.pos() / d) * 100 : 0;
      this.el.played.style.width = `${p}%`;
      this.el.knob.style.left = `${p}%`;
    }
    if (v.buffered.length && d) {
      let end = 0;
      for (let i = 0; i < v.buffered.length; i++) {
        if (v.buffered.start(i) <= v.currentTime + 1) end = Math.max(end, v.buffered.end(i));
      }
      this.el.buffered.style.width = `${((end + off) / d) * 100}%`;
    }
    this.el.time.textContent = `${formatTime(this.pos())} / ${formatTime(d)}`;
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
    this.tryPlay();
    this.cb.onUserAction?.({ type: 'play', position: this.pos() });
  }
  userPause() {
    this.flash('pause');
    this.video.pause();
    this.cb.onUserAction?.({ type: 'pause', position: this.pos() });
  }
  userToggle() {
    this.video.paused ? this.userPlay() : this.userPause();
  }
  userSeek(t) {
    const d = this.dur();
    const pos = Math.max(0, Math.min(d ? d - 0.5 : t, t));
    this.seek(pos);
    this.cb.onUserAction?.({ type: 'seek', position: pos });
  }

  handleKey(e) {
    const k = e.key.toLowerCase();
    if (k === ' ' || k === 'k') this.userToggle();
    else if (k === 'arrowleft' || k === 'j') this.userSeek(this.pos() - (k === 'j' ? 10 : 5));
    else if (k === 'arrowright' || k === 'l') this.userSeek(this.pos() + (k === 'l' ? 10 : 5));
    else if (k === 'arrowup') this.video.volume = Math.min(1, this.video.volume + 0.05);
    else if (k === 'arrowdown') this.video.volume = Math.max(0, this.video.volume - 0.05);
    else if (k === 'm') this.video.muted = !this.video.muted;
    else if (k === 'c') this.toggleSubtitles();
    else if (k === 'f') this.cb.onFullscreen?.();
    else if (k === 's') this.cb.onSync?.();
    else if (k === 'n') this.pickOffset(1);
    else if (k === 'p') this.pickOffset(-1);
    else if (k === 'escape' && !this.panel.classList.contains('hidden')) this.togglePanel(false);
    else return false;
    return true;
  }

  /** Subtitle choices: the default file, embedded text tracks, picture tracks. */
  subOptions() {
    const s = this.source;
    const out = [];
    if (s?.hasSubtitles) out.push({ kind: 'default', label: 'Subtitles' });
    (s?.play?.subs || []).forEach((t, i) => out.push({ kind: t.text ? 'text' : 'burn', idx: t.idx, lang: t.lang, label: subLabel(t, i) + (t.text ? '' : ' (drawn in by the server)') }));
    return out;
  }

  onSubsButton(anchor) {
    if (this.subOptions().length > 1 || this.source?.play?.subs) return this.openSubsMenu(anchor);
    this.toggleSubtitles();
  }

  openSubsMenu(anchor) {
    const cur = this.subChoice;
    const same = (o) => cur && o.kind === cur.kind && o.idx === cur.idx;
    popupMenu(anchor, [
      { label: `Off${!cur || (cur.kind !== 'burn' && !this.subsOn) ? '  ✓' : ''}`, onClick: () => this.chooseSubs(null) },
      ...this.subOptions().map((o) => ({ label: `${o.label}${same(o) && (o.kind === 'burn' || this.subsOn) ? '  ✓' : ''}`, onClick: () => this.chooseSubs(o) })),
    ]);
  }

  /** c key / one subtitle file: on and off. */
  toggleSubtitles() {
    if (this.subChoice?.kind === 'burn') return this.chooseSubs(null);
    if (!this.subChoice) {
      const first = this.subOptions().find((o) => o.kind !== 'burn');
      if (first) return this.chooseSubs(first);
      return;
    }
    const track = this.subTrack;
    if (!track) return;
    this.subsOn = track.mode !== 'showing';
    track.mode = this.subsOn ? 'showing' : 'hidden';
    this.el.subsBtn.classList.toggle('active', this.subsOn);
  }

  async chooseSubs(opt, { quiet = false } = {}) {
    const wasBurn = this.subChoice?.kind === 'burn';
    this.subChoice = opt;
    if (!quiet) localStorage.setItem(SUB_LANG_KEY, opt ? opt.lang || 'default' : 'off');
    this.cues = [];
    this.subsOn = !!opt && opt.kind !== 'burn';
    this.renderCues();
    this.el.subsBtn.classList.toggle('active', !!opt);
    // Picture subtitles need a converted stream; leaving them, the original.
    if (wasBurn || opt?.kind === 'burn') {
      this.applyChoice();
      if (opt?.kind === 'burn' && !quiet) toast('Subtitles drawn into the picture: the server converts the video for you, so it can take a few seconds', 'info', 5000);
      return this.startAt(this.pos());
    }
    if (!opt) return;
    const id = this.source.mediaId;
    try {
      const url = mediaUrl(id, 'subtitles') + (opt.kind === 'text' ? `${mediaUrl(id, 'subtitles').includes('?') ? '&' : '?'}s=${opt.idx}` : '');
      if (opt.kind === 'text' && !quiet) toast('Loading subtitles…', 'info', 2500);
      const res = await fetch(url);
      if (!res.ok || this.source?.mediaId !== id || this.subChoice !== opt) return;
      this.cues = parseVtt(await res.text());
      this.renderCues();
    } catch {
      /* subtitles are optional */
    }
  }

  /** Audio choices (only when the video has two or more). */
  openAudioMenu(anchor) {
    const tracks = this.source?.play?.audio || [];
    const cur = this.audioIdx ?? tracks.find((t) => t.def)?.idx;
    popupMenu(
      anchor,
      tracks.map((t, i) => ({ label: `${audioLabel(t, i)}${t.idx === cur ? '  ✓' : ''}`, onClick: () => this.chooseAudio(t) }))
    );
  }

  chooseAudio(t, { quiet = false } = {}) {
    const def = this.source?.play?.audio?.find((x) => x.def);
    this.audioIdx = !t || t.idx === def?.idx ? null : t.idx;
    if (!quiet && t) localStorage.setItem(AUDIO_LANG_KEY, t.lang || '');
    this.updateAudioButton();
    if (quiet) return;
    this.applyChoice();
    this.startAt(this.pos());
  }

  updateAudioButton() {
    const tracks = this.source?.play?.audio;
    this.el.audioBtn.classList.toggle('hidden', !tracks);
    if (!tracks) return;
    const cur = tracks.find((t) => t.idx === this.audioIdx) || tracks.find((t) => t.def) || tracks[0];
    const name = languageName(cur.lang);
    this.el.audioBtn.textContent = name ? name.slice(0, 3).toUpperCase() : 'Audio';
    this.el.audioBtn.title = `Audio: ${audioLabel(cur, tracks.indexOf(cur))}`;
  }

  /**
   * How to stream, given quality, audio and subtitles: another audio track
   * needs the server's stream (the file as-is only plays its first track),
   * and picture subtitles need it converted.
   */
  applyChoice() {
    const choice = choosePlayback(this.source.play, this.quality);
    this.mode = choice.mode;
    this.height = choice.height;
    if (this.audioIdx != null && this.mode === 'direct') this.mode = 'copy';
    if (this.subChoice?.kind === 'burn' && this.mode !== 'transcode') {
      this.mode = 'transcode';
      this.height = Math.min(this.source.play?.height || 1080, IS_PHONE ? 720 : 1080);
    }
    this.fellBack = false;
    this.updateQualityButton();
  }

  /** Pick tracks for a newly loaded video from what you chose before. */
  pickTracks(source) {
    this.audioIdx = null;
    this.subChoice = null;
    const lang = localStorage.getItem(AUDIO_LANG_KEY);
    const audio = source.play?.audio;
    if (audio && lang) {
      const t = audio.find((x) => x.lang === lang);
      if (t && !t.def) this.audioIdx = t.idx;
    }
    this.updateAudioButton();
  }

  /** One text track for the player's lifetime; cues are shifted by the stream offset. */
  renderCues() {
    if (!this.subTrack) {
      this.subTrack = this.video.addTextTrack('subtitles', 'Subtitles', 'en');
      this.subTrack.mode = 'hidden';
    }
    const t = this.subTrack;
    for (const c of [...(t.cues || [])]) t.removeCue(c);
    for (const c of this.cues) {
      if (c.end <= this.offset) continue;
      try {
        t.addCue(new VTTCue(Math.max(0, c.start - this.offset), c.end - this.offset, c.text));
      } catch {
        /* skip malformed cue */
      }
    }
    t.mode = this.subsOn ? 'showing' : 'hidden';
  }

  async loadSubtitles(source) {
    this.cues = [];
    this.renderCues();
    const options = this.subOptions();
    this.el.subsBtn.classList.toggle('hidden', !options.length);
    this.el.subsBtn.classList.remove('active');
    if (!options.length) return;
    const pref = localStorage.getItem(SUB_LANG_KEY);
    if (pref === 'off' || this.subsOn === false) return;
    // Text subtitles you picked before (by language), else the default file.
    // Picture subtitles are never switched on by themselves (they cost the
    // server a conversion).
    const wanted = pref && pref !== 'default' ? options.find((o) => o.kind === 'text' && o.lang === pref) : null;
    if (wanted) return this.chooseSubs(wanted, { quiet: true });
    if (!source.hasSubtitles) return;
    this.subChoice = options[0];
    try {
      const res = await fetch(mediaUrl(source.mediaId, 'subtitles'));
      if (!res.ok || this.source?.mediaId !== source.mediaId) return;
      this.cues = parseVtt(await res.text());
      if (this.subsOn === undefined) this.subsOn = true;
      this.el.subsBtn.classList.toggle('active', this.subsOn);
      this.renderCues();
    } catch {
      /* subtitles are optional */
    }
  }

  liveUrl(start) {
    let q = this.mode === 'transcode' ? `&h=${this.height || 1080}` : '';
    if (this.audioIdx != null) q += `&a=${this.audioIdx}`;
    if (this.subChoice?.kind === 'burn' && this.mode === 'transcode') q += `&sub=${this.subChoice.idx}`;
    // abs=1 asks for the movie's own times; the plain fallback below needs zero.
    return `${mediaUrl(this.source.mediaId, 'live')}&mode=${this.mode}&start=${start.toFixed(3)}${q}${this.mse ? '&abs=1' : ''}`;
  }

  seekPointFor(t) {
    // Converted streams start on a 2-second grid, so friends' phones in the
    // same room ask for the same stream and the server makes it only once.
    if (this.mode !== 'copy') return Promise.resolve(Math.max(0, Math.floor(t / 2) * 2));
    if (t < 0.5) return Promise.resolve(0);
    return api(`/api/media/${this.source.mediaId}/seekpoint?t=${t.toFixed(3)}&mode=copy`).then((r) => r.start);
  }

  /** (Re)start playback at `t` seconds into the movie. */
  async startAt(t, { play } = {}) {
    const v = this.video;
    const seq = (this.loadSeq = (this.loadSeq || 0) + 1);
    const wasPlaying = play ?? !v.paused;
    this.loading.classList.remove('hidden');
    if (this.mode !== 'transcode' && this.source.play && !this.fellBack && !(await decodesSmoothly(this.source.play))) {
      this.mode = 'transcode';
      this.height = this.fallbackHeight();
      this.fellBack = true;
      this.updateQualityButton();
    }
    if (seq !== this.loadSeq) return;
    this.mse?.destroy();
    this.mse = null;
    this.offset = 0;
    if (this.mode === 'direct') {
      v.src = mediaUrl(this.source.mediaId, 'stream');
      v.load();
      if (t > 0) v.currentTime = t;
    } else {
      const mime = streamMime(this.source.play, this.mode);
      if (MseStream.supported(mime)) {
        // Live stream fed through Media Source: real timeline, instant seeks.
        this.restarting = true;
        const mse = new MseStream(v, {
          mime,
          duration: this.source.duration,
          urlFor: (start) => this.liveUrl(start),
          seekPoint: (x) => this.seekPointFor(x),
          onError: (err) => toast(err.message, 'error', 6000),
          absolute: true,
        });
        this.mse = mse;
        await mse.open();
        if (seq !== this.loadSeq) return mse.destroy();
        await mse.seek(t);
      } else {
        // No Media Source (old browsers): a plain converted stream from t.
        // iPhones refuse such a stream (they need ranges), so say what helps.
        if (/iPhone|iPod/.test(navigator.userAgent)) toast('This iPhone is too old a version for server videos: update to iOS 17.1 or newer', 'error', 10000);
        this.mode = 'transcode';
        this.height ||= 720;
        this.restarting = true;
        this.offset = Math.max(0, t);
        v.src = this.liveUrl(this.offset);
        v.load();
      }
    }
    if (seq !== this.loadSeq) return;
    this.renderCues();
    this.renderTime();
    if (wasPlaying) this.tryPlay();
  }

  updateQualityButton() {
    const shared = !!this.source?.play;
    this.el.qualityBtn.classList.toggle('hidden', !shared);
    if (!shared) return;
    const p = this.source.play;
    const label = this.quality === 'auto' ? (p.height >= 2000 ? '4K' : p.height >= 1000 ? 'HD' : 'Original') : `${this.quality}p`;
    this.el.qualityBtn.textContent = label;
    this.el.qualityBtn.title = `Quality: ${this.quality === 'auto' ? 'original' : this.quality + 'p'}${this.mode === 'transcode' ? ' (converted live by the server)' : ''}`;
  }

  openQualityMenu(anchor) {
    const p = this.source?.play;
    popupMenu(
      anchor,
      QUALITIES.filter((q) => q.value === 'auto' || q.value <= Math.max(480, p?.height || 1080)).map((q) => ({
        label: `${q.label}${String(this.quality) === String(q.value) ? '  ✓' : ''}${q.value === 'auto' && p?.height >= 2000 ? ' (4K)' : ''}`,
        onClick: () => this.setQuality(q.value),
      }))
    );
  }

  setQuality(value) {
    this.quality = String(value);
    localStorage.setItem(QUALITY_KEY, this.quality);
    this.applyChoice();
    this.startAt(this.pos());
  }

  fallbackHeight() {
    return Math.min(this.source?.play?.height || 1080, IS_PHONE ? 720 : 1080);
  }

  /** Start playing; if the browser blocks it (no tap yet), ask for a tap. */
  tryPlay() {
    return this.video.play().then(
      () => this.stage.classList.remove('needs-tap'),
      (err) => {
        if (err?.name === 'NotAllowedError') {
          this.stage.classList.add('needs-tap');
          this.loading.classList.add('hidden');
        }
      }
    );
  }

  /**
   * Playing but the picture does not move (a decoder that gave up silently,
   * or a stream that stopped): switch to a converted stream, or restart it.
   */
  watchStall() {
    const v = this.video;
    const t = v.currentTime;
    const moving = Math.abs(t - (this.stall?.t ?? -1)) > 0.05;
    if (moving || v.paused || v.seeking || v.ended || document.hidden || !this.source) {
      this.stall = { t, since: Date.now(), tries: moving ? 0 : this.stall?.tries || 0 };
      return;
    }
    const stuckFor = Date.now() - this.stall.since;
    if (stuckFor < (this.mode === 'transcode' ? 25000 : 15000)) return;
    this.stall = { t, since: Date.now(), tries: (this.stall.tries || 0) + 1 };
    if (this.mode !== 'transcode' && this.source.play && !this.fellBack) {
      this.fellBack = true;
      this.mode = 'transcode';
      this.height = this.fallbackHeight();
      this.updateQualityButton();
      toast('Playback got stuck on this device, so the server is converting the video for you', 'info', 6000);
      this.startAt(this.pos(), { play: true });
    } else if (this.stall.tries <= 2) {
      this.startAt(this.pos(), { play: true });
    }
  }

  /** The device could not play it after all: let the server convert it. */
  onVideoError() {
    if (!this.source?.play || this.mode === 'transcode' || this.fellBack) return;
    this.fellBack = true;
    this.mode = 'transcode';
    this.height = this.fallbackHeight();
    this.updateQualityButton();
    toast('This device cannot play that format, so the server is converting it for you', 'info', 5000);
    this.startAt(this.pos(), { play: !this.video.paused || this.wantPlay });
  }

  // ---------------------------------------------------------------- episodes
  saveProgress() {
    this.savedAt = Date.now();
    if (this.source && !this.restarting && this.video.readyState >= 1) saveProgress(this.source.mediaId, this.pos(), this.dur());
  }

  /** The videos around this one (same folder, episode order). */
  setPlaylist(playlist) {
    this.playlist = playlist || { list: [], index: -1 };
    const { list, index } = this.playlist;
    const many = list.length > 1;
    this.el.prevBtn.classList.toggle('hidden', !many || index <= 0);
    this.el.nextBtn.classList.toggle('hidden', !many || index >= list.length - 1);
    this.el.epBtn.classList.toggle('hidden', !many);
    const label = episodeLabel(list[index]?.title);
    this.el.epBtn.querySelector('span').textContent = label || 'Episodes';
    if (!this.panel.classList.contains('hidden')) this.renderPanel();
  }

  pickOffset(delta, { autoplay } = {}) {
    const { list, index } = this.playlist;
    const next = list[index + delta];
    if (!next) return;
    this.cb.onPick?.(next, { autoplay: autoplay ?? !this.video.paused });
  }

  togglePanel(force) {
    const open = force ?? this.panel.classList.contains('hidden');
    this.panel.classList.toggle('hidden', !open);
    this.el.epBtn.classList.toggle('active', open);
    if (open) this.renderPanel();
  }

  renderPanel() {
    const { list, index, folderName } = this.playlist;
    const rows = list.map((m, i) => {
      const seen = progressOf(m.id);
      const pct = seen?.d ? (seen.done ? 100 : Math.min(100, (seen.t / seen.d) * 100)) : 0;
      return h(
        `button.ep-row${i === index ? '.on' : ''}`,
        { onclick: () => (this.togglePanel(false), i !== index && this.cb.onPick?.(m, { autoplay: true })) },
        h('div.ep-thumb', { style: m.hasThumb ? { backgroundImage: `url("${mediaUrl(m.id, 'thumb')}")` } : {} }, i === index ? h('span.now', icon('play')) : null, pct ? h('div.watched', h('div', { style: { width: `${pct}%` } })) : null),
        h('div.ep-text', h('small', episodeLabel(m.title) || `#${i + 1}`), h('b', m.title), h('span', [m.duration ? formatTime(m.duration) : '', seen?.done ? ' · Watched' : pct ? ` · ${formatTime(seen.d - seen.t)} left` : ''].join('')))
      );
    });
    this.panel.replaceChildren(
      h('div.ep-head', h('div', h('small', 'Episodes'), h('b', folderName || 'This folder')), h('button.btn.icon.sm.ghost', { title: 'Close (Esc)', onclick: () => this.togglePanel(false) }, icon('x'))),
      h('div.ep-list', rows)
    );
    this.panel.querySelector('.ep-row.on')?.scrollIntoView({ block: 'center' });
  }

  /** At the end of an episode: show the next one and play it after a countdown. */
  startUpNext() {
    const { list, index } = this.playlist;
    const next = list[index + 1];
    if (!next || !this.cb.onPick) return;
    this.cancelUpNext();
    let left = UP_NEXT_SECONDS;
    const count = h('b', String(left));
    const go = () => {
      this.cancelUpNext();
      this.cb.onPick(next, { autoplay: true });
    };
    this.upNext.replaceChildren(
      h('div.up-thumb', { style: next.hasThumb ? { backgroundImage: `url("${mediaUrl(next.id, 'thumb')}")` } : {} }),
      h(
        'div.up-text',
        h('small', 'Next episode'),
        h('b.up-title', next.title),
        h('div.row', { style: { gap: '8px', marginTop: '10px' } }, h('button.btn.sm.primary', { onclick: go }, icon('play'), h('span', 'Play now'), h('span.dim', ' · '), count), h('button.btn.sm', { onclick: () => this.cancelUpNext() }, 'Cancel'))
      )
    );
    this.upNext.classList.remove('hidden');
    this.upNextTimer = setInterval(() => {
      left -= 1;
      count.textContent = String(left);
      if (left <= 0) go();
    }, 1000);
  }

  cancelUpNext() {
    clearInterval(this.upNextTimer);
    this.upNextTimer = null;
    this.upNext.classList.add('hidden');
  }

  async load(source) {
    if (this.source?.mediaId === source.mediaId) {
      this.source = source;
      return;
    }
    this.saveProgress();
    this.cancelUpNext();
    this.source = source;
    const v = this.video;
    v.replaceChildren();
    this.offset = 0;
    this.pickTracks(source);
    this.applyChoice();
    this.loadSubtitles(source);
    this.el.title.textContent = source.title;
    if ('mediaSession' in navigator) navigator.mediaSession.metadata = new MediaMetadata({ title: source.title, artist: 'WatchParty' });
    this.startAt(source.position || 0, { play: false });
    this.renderPlayState();
  }

  getState() {
    const v = this.video;
    return {
      ready: v.readyState >= 1 && !this.restarting,
      time: this.pos(),
      paused: v.paused,
      duration: this.dur() || v.duration,
      buffering: !v.paused && v.readyState < 3,
      ad: false,
    };
  }

  play() {
    this.wantPlay = true;
    return this.tryPlay();
  }
  pause() {
    this.wantPlay = false;
    this.video.pause();
  }
  seek(t) {
    t = Math.max(0, t);
    if (this.mode === 'direct') this.video.currentTime = t;
    else if (this.mse) this.mse.seek(t);
    else if (Math.abs(t - this.pos()) > 1) this.startAt(t, { play: this.wantPlay ?? !this.video.paused });
  }
  setRate(r) {
    if (Math.abs(this.video.playbackRate - r) > 0.001) this.video.playbackRate = r;
  }
  setVolumeScale() {}

  destroy() {
    audioEvents.removeEventListener('change', this.onAudioPrefs);
    this.saveProgress();
    this.cancelUpNext();
    this.loadSeq = (this.loadSeq || 0) + 1;
    this.mse?.destroy();
    this.mse = null;
    this.video.pause();
    this.video.removeAttribute('src');
    this.video.load();
    this.stage.removeEventListener('mousemove', this.onMove);
    clearTimeout(this.idleTimer);
    clearInterval(this.stallTimer);
    for (const el of [this.video, this.loading, this.bigPlay, this.tapPlay, this.ui, this.panel, this.upNext]) el.remove();
    this.stage.classList.remove('idle', 'show-ui', 'needs-tap');
  }
}
