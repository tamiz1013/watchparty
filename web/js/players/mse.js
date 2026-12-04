/*
 * Plays a server-made live stream (fragmented MP4) through Media Source
 * Extensions. Each stream starts at a keyframe K; we place it at K on the
 * video's timeline, so currentTime is always the real position in the movie
 * and seeking inside what has already arrived is instant. Seeking elsewhere
 * starts a new stream there.
 */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const AHEAD_SECONDS = 75; // stop reading this far ahead (the server pauses too)
const KEEP_BEHIND = 30;

export class MseStream {
  constructor(video, { mime, duration, urlFor, seekPoint, onError }) {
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
      return !!window.MediaSource && MediaSource.isTypeSupported(mime);
    } catch {
      return false;
    }
  }

  async open() {
    this.ms = new MediaSource();
    this.url = URL.createObjectURL(this.ms);
    this.video.src = this.url;
    await new Promise((resolve) => this.ms.addEventListener('sourceopen', resolve, { once: true }));
    if (this.duration) this.ms.duration = this.duration;
    this.sb = this.ms.addSourceBuffer(this.mime);
    this.sb.mode = 'segments';
  }

  /** Run SourceBuffer operations one at a time. */
  op(fn) {
    const run = this.ops.then(async () => {
      if (!this.sb || this.ms.readyState !== 'open') return;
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
      this.video.currentTime = t;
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
    await this.op(() => {
      // A new stream brings its own init segment: reset the parser first.
      if (this.ms.readyState === 'open') this.sb.abort();
      this.sb.timestampOffset = start;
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
        await this.append(value, gen);
        // Do not run far ahead: memory stays small and the server idles.
        while (gen === this.gen && this.bufferedEnd() - this.video.currentTime > AHEAD_SECONDS) await sleep(1000);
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

  async append(chunk, gen) {
    for (let attempt = 0; attempt < 30 && gen === this.gen; attempt++) {
      try {
        await this.op(() => this.sb.appendBuffer(chunk));
        // Drop what is long behind us.
        const b = this.video.buffered;
        if (b.length && this.video.currentTime - b.start(0) > KEEP_BEHIND * 2) await this.op(() => this.sb.remove(0, this.video.currentTime - KEEP_BEHIND));
        return;
      } catch (err) {
        if (err.name !== 'QuotaExceededError') throw err;
        await this.op(() => this.sb.remove(0, Math.max(0.1, this.video.currentTime - 5)));
        await sleep(1000);
      }
    }
  }

  destroy() {
    this.gen++;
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
    else if (play.vcodec === 'av1') video = 'av01.0.08M.08';
  }
  return `video/mp4; codecs="${video}${play.acodec ? ', mp4a.40.2' : ''}"`;
}
