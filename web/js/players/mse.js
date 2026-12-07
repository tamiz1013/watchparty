/*
 * Plays a server-made live stream (fragmented MP4) through Media Source
 * Extensions. Each stream starts at a keyframe K; we place it at K on the
 * video's timeline, so currentTime is always the real position in the movie
 * and seeking inside what has already arrived is instant. Seeking elsewhere
 * starts a new stream there.
 */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Phones give a page far less memory for video than computers do (Chrome on
// Android can refuse more after a few tens of MB), so they read less ahead.
export const IS_PHONE = /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent) || (navigator.deviceMemory || 8) <= 4;
const AHEAD_SECONDS = IS_PHONE ? 30 : 75; // stop reading this far ahead (the server pauses too)
const AHEAD_BYTES = IS_PHONE ? 24e6 : 96e6; // ...or once this much is waiting to be played
const MIN_AHEAD = 8; // always keep at least this many seconds ready
const KEEP_BEHIND = IS_PHONE ? 10 : 30;
// iPhones (iOS 17.1+) have no MediaSource, only Apple's ManagedMediaSource:
// the same thing, except the browser may free buffered video on its own and
// says when it wants more ("streaming").
// Where both exist (Mac, iPad) plain MediaSource is used, unless
// localStorage 'wp.mms' = '1' (for testing the iPhone path on a Mac).
const forceManaged = (() => {
  try {
    return localStorage.getItem('wp.mms') === '1';
  } catch {
    return false;
  }
})();
const MS = (forceManaged && window.ManagedMediaSource) || window.MediaSource || window.ManagedMediaSource;
export const MANAGED = !!MS && MS === window.ManagedMediaSource;
// Safari (and every browser on iPhone/iPad) keeps downloading a response
// however slowly we read it, then hands it all over at once: a whole movie
// in memory. There we close the connection when far enough ahead, and open
// a new one from where the buffer ends when playback catches up.
const ua = navigator.userAgent;
const NO_BACKPRESSURE = /AppleWebKit/.test(ua) && !/Chrome|Chromium|Edg|Android/.test(ua);
const RESUME_AHEAD = Math.max(MIN_AHEAD + 4, AHEAD_SECONDS / 2); // ...when this little is left
const SLICE = 2e6; // append at most this many bytes at a time

export class MseStream {
  /**
   * absolute: the server's streams carry the movie's own times (abs=1), so
   * they are placed as they are; otherwise each one starts at zero = `start`.
   */
  constructor(video, { mime, duration, urlFor, seekPoint, onError, absolute = false }) {
    this.absolute = absolute;
    this.video = video;
    this.mime = mime;
    this.duration = duration;
    this.urlFor = urlFor;
    this.seekPoint = seekPoint;
    this.onError = onError;
    this.gen = 0;
    this.ops = Promise.resolve();
    this.streamStart = null;
    this.streamStartedAt = 0;
  }

  static supported(mime) {
    try {
      return !!MS && MS.isTypeSupported(mime);
    } catch {
      return false;
    }
  }

  async open() {
    this.ms = new MS();
    // ManagedMediaSource only opens when AirPlay is off (it cannot be cast).
    if (MANAGED) this.video.disableRemotePlayback = true;
    this.url = URL.createObjectURL(this.ms);
    this.video.src = this.url;
    await new Promise((resolve) => this.ms.addEventListener('sourceopen', resolve, { once: true }));
    if (this.duration) this.ms.duration = this.duration;
    this.sb = this.ms.addSourceBuffer(this.mime);
    this.onWaiting = () => this.skipSmallGap() || this.refillHole();
    this.video.addEventListener('waiting', this.onWaiting);
    this.sb.mode = 'segments';
  }

  /** Run SourceBuffer operations one at a time. */
  op(fn) {
    const run = this.ops.then(async () => {
      // 'ended' (the stream reached the end of the movie) is fine: appending
      // or removing reopens it. Only a closed source is gone for good.
      if (!this.sb || this.ms.readyState === 'closed') return;
      fn();
      if (this.sb.updating) await new Promise((r) => this.sb.addEventListener('updateend', r, { once: true }));
    });
    this.ops = run.catch(() => {});
    return run;
  }

  bufferedRange(t) {
    const b = this.video.buffered;
    for (let i = 0; i < b.length; i++) if (b.start(i) - 0.3 <= t && t <= b.end(i)) return { start: b.start(i), end: b.end(i) };
    return null;
  }

  /** Make sure data for `t` is (or is about to be) there, and go there. */
  async seek(t) {
    t = Math.max(0, Math.min(t, (this.duration || Infinity) - 0.25));
    const have = this.bufferedRange(t);
    // Already here, or the stream we just started will reach t shortly.
    const coming = this.streamStart !== null && t >= this.streamStart && t - Math.max(this.streamStart, this.bufferedEnd()) < 20 && Date.now() - this.streamStartedAt < 15000;
    if (have || coming) {
      this.video.currentTime = have && t < have.start ? have.start + 0.001 : t;
      return;
    }
    let start = t;
    try {
      start = await this.seekPoint(t);
    } catch {
      /* start exactly at t */
    }
    this.startStream(start);
    this.video.currentTime = t;
  }

  bufferedEnd() {
    const r = this.bufferedRange(this.video.currentTime);
    return r ? r.end : this.streamStart ?? 0;
  }

  async startStream(start) {
    const gen = ++this.gen;
    this.controller?.abort();
    this.controller = new AbortController();
    this.streamStart = start;
    this.streamStartedAt = Date.now();
    this.streamBytes = 0;
    this.appendedTo = 0;
    await this.op(() => {
      // A new stream brings its own init segment: reset the parser first.
      // After the end of the movie was reached the source is 'ended' and
      // abort() would throw: setting the offset reopens it.
      const offset = this.absolute ? 0 : start;
      if (this.ms.readyState === 'ended') this.sb.timestampOffset = offset;
      this.sb.abort();
      this.sb.timestampOffset = offset;
    });
    if (gen !== this.gen) return;
    let res;
    try {
      res = await fetch(this.urlFor(start), { signal: this.controller.signal });
      if (!res.ok) throw new Error((await res.json().catch(() => null))?.error || `Stream failed (${res.status})`);
    } catch (err) {
      if (gen === this.gen && err.name !== 'AbortError') this.onError?.(err);
      return;
    }
    const reader = res.body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (gen !== this.gen) return reader.cancel().catch(() => {});
        if (done) break;
        for (let at = 0; at < value.byteLength && gen === this.gen; at += SLICE) await this.append(value.subarray(at, at + SLICE), gen);
        this.streamBytes += value.byteLength;
        // Do not run far ahead: memory stays small and the server idles.
        if (gen === this.gen && NO_BACKPRESSURE && this.tooFarAhead()) {
          reader.cancel().catch(() => {});
          this.controller.abort();
          while (gen === this.gen && (this.tooFarAhead() || this.bufferedEnd() - this.video.currentTime > RESUME_AHEAD)) await sleep(500);
          if (gen !== this.gen) return;
          const from = this.bufferedEnd();
          if (this.duration && from >= this.duration - 1.5) break;
          this.startStream(await this.seekPoint(from).catch(() => from));
          return;
        }
        while (gen === this.gen && this.tooFarAhead()) await sleep(500);
      }
      if (gen === this.gen && this.duration && this.bufferedEnd() >= this.duration - 1.5) {
        await this.op(() => this.ms.readyState === 'open' && !this.sb.updating && this.ms.endOfStream());
      }
    } catch (err) {
      if (gen !== this.gen || err.name === 'AbortError') return;
      // Connection dropped (Wi-Fi, a proxy timeout): carry on from where we are.
      await sleep(1500);
      if (gen === this.gen) {
        const from = this.bufferedEnd();
        this.startStream(await this.seekPoint(from).catch(() => from));
      }
    }
  }

  /** Enough is waiting to be played: by time, and by memory (bytes per second of this stream). */
  tooFarAhead() {
    const ahead = this.bufferedEnd() - this.video.currentTime;
    if (ahead <= MIN_AHEAD) return false;
    if (ahead > AHEAD_SECONDS) return true;
    if (MANAGED && this.ms.streaming === false) return true; // the browser has enough
    const seconds = this.bufferedEnd() - this.streamStart;
    const bytesPerSecond = seconds > 1 ? this.streamBytes / seconds : 0;
    return ahead * bytesPerSecond > AHEAD_BYTES;
  }

  /** Free what has already been played (but keep a little for small rewinds). */
  async evictPlayed(keep) {
    const cut = this.video.currentTime - keep;
    const b = this.video.buffered;
    if (!b.length || cut - b.start(0) < 1) return false;
    await this.op(() => this.sb.remove(0, cut));
    return true;
  }

  /** Free ranges left over from an earlier stream that are not where we are playing. */
  async evictElsewhere() {
    const t = this.video.currentTime;
    const b = this.video.buffered;
    const stale = [];
    for (let i = 0; i < b.length; i++) if (b.end(i) < t - 1 || b.start(i) > Math.max(t, this.streamStart ?? t) + 1) stale.push([b.start(i), b.end(i)]);
    for (const [from, to] of stale) await this.op(() => this.sb.remove(from, to));
    return stale.length > 0;
  }

  /**
   * A stream can begin a few frames after where we asked (the server keeps
   * sound and picture in step by starting both at their real times). The
   * browser waits forever at a gap, so step over a small one.
   */
  skipSmallGap() {
    const t = this.video.currentTime;
    const b = this.video.buffered;
    for (let i = 0; i < b.length; i++) if (b.start(i) <= t && t < b.end(i)) return;
    for (let i = 0; i < b.length; i++) {
      if (b.start(i) > t && b.start(i) - t < 0.5) {
        this.video.currentTime = b.start(i) + 0.001;
        return true;
      }
    }
    return false;
  }

  /**
   * Waiting where nothing is buffered, long after the stream was started there:
   * the data was freed (iPhones do this under memory pressure) or never came.
   * Start the stream again from here.
   */
  refillHole() {
    const t = this.video.currentTime;
    // Not a hole: we are inside buffered data, the stream has just been
    // (re)started, or it simply has not reached t yet.
    if (this.bufferedRange(t) || Date.now() - this.streamStartedAt < 8000 || !(this.appendedTo > t + 1)) return;
    this.streamStartedAt = Date.now();
    this.seekPoint(t)
      .catch(() => t)
      .then((start) => this.startStream(start));
  }

  rangeEnds() {
    const b = this.video.buffered;
    const out = [];
    for (let i = 0; i < b.length; i++) out.push(b.end(i));
    return out;
  }

  async append(chunk, gen) {
    // Never drop a piece of the stream: a hole would freeze playback for good.
    // When the browser's video memory is full, free what was played, or wait
    // for playback to move on, then try the same piece again.
    while (gen === this.gen) {
      try {
        const ends = this.rangeEnds();
        await this.op(() => this.sb.appendBuffer(chunk));
        // Where this stream's data now reaches: the end that just grew.
        const grown = this.rangeEnds().find((e) => !ends.some((x) => Math.abs(x - e) < 0.01));
        if (grown !== undefined) this.appendedTo = grown;
        this.skipSmallGap();
        const b = this.video.buffered;
        if (b.length && this.video.currentTime - b.start(0) > KEEP_BEHIND * 2) await this.evictPlayed(KEEP_BEHIND);
        return;
      } catch (err) {
        if (err.name !== 'QuotaExceededError') throw err;
        if (!(await this.evictPlayed(2).catch(() => false)) && !(await this.evictElsewhere().catch(() => false))) await sleep(500);
      }
    }
  }

  destroy() {
    this.gen++;
    if (this.onWaiting) this.video.removeEventListener('waiting', this.onWaiting);
    this.controller?.abort();
    try {
      if (this.ms?.readyState === 'open') this.ms.endOfStream();
    } catch {
      /* ignore */
    }
    if (this.url) URL.revokeObjectURL(this.url);
  }
}

/** The MIME type a SourceBuffer needs for what the server will send. */
export function streamMime(play, mode) {
  let video = 'avc1.640028';
  if (mode === 'copy') {
    if (play.vcodec === 'hevc') video = (play.bits || 8) > 8 ? 'hvc1.2.4.L153.B0' : 'hvc1.1.6.L153.B0';
    else if (play.vcodec === 'h264') video = /baseline/i.test(play.profile || '') ? 'avc1.42e01e' : /main/i.test(play.profile || '') ? 'avc1.4d401f' : 'avc1.640028';
    else if (play.vcodec === 'vp9') video = 'vp09.00.10.08';
    else if (play.vcodec === 'av1') video = (play.bits || 8) > 8 ? 'av01.0.08M.10' : 'av01.0.08M.08';
  }
  return `video/mp4; codecs="${video}${play.acodec ? ', mp4a.40.2' : ''}"`;
}
