/*
 * Voice gate: your microphone only goes out to your friends while you talk.
 *
 * Without it, a friend who watches without headphones sends the movie from
 * their speakers into the call, and everyone hears it twice. The browser's
 * echo cancellation removes the voices it plays, but not the movie.
 *
 * How it decides:
 *  - It listens to the microphone and, where the browser allows it, to the
 *    movie playing on this device (video.captureStream()).
 *  - While you are quiet it learns how loud the movie sounds in your
 *    microphone ("leak"). The gate opens only when the microphone is clearly
 *    louder than that leak and than the room's background noise.
 *  - It opens instantly and closes gently after a short pause, so words are
 *    not clipped.
 * Where the movie cannot be heard (YouTube plays in its own frame), the
 * background-noise part still keeps steady movie sound out.
 */
const TICK_MS = 20;
const HOLD_MS = 450; // keep open this long after the last loud moment
const OPEN_ABOVE_FLOOR = 9; // dB over the background noise
const OPEN_ABOVE_LEAK = 8; // dB over the movie sound expected in the microphone
const MIN_OPEN_DB = -56; // never open for anything quieter than this

const db = (rms) => (rms > 1e-6 ? 20 * Math.log10(rms) : -120);

function rmsOf(analyser, buf) {
  analyser.getFloatTimeDomainData(buf);
  let sum = 0;
  for (let i = 0; i < buf.length; i++) sum += buf[i] * buf[i];
  return Math.sqrt(sum / buf.length);
}

export class VoiceGate {
  /**
   * @param {MediaStream} mic the raw microphone
   * @param {{ enabled?: boolean, onSpeaking?: (on: boolean) => void, movie?: () => HTMLMediaElement | null }} opts
   */
  constructor(mic, { enabled = true, onSpeaking, movie, inputGain = 1 } = {}) {
    this.enabled = enabled;
    this.onSpeaking = onSpeaking;
    this.findMovie = movie || (() => document.querySelector('.stage video'));
    this.ctx = new AudioContext();
    this.ctx.resume?.().catch(() => {});

    this.micSource = this.ctx.createMediaStreamSource(mic);
    // Microphone volume (Settings → Audio), before everything else.
    this.input = this.ctx.createGain();
    this.input.gain.value = inputGain;
    this.micAnalyser = this.ctx.createAnalyser();
    this.micAnalyser.fftSize = 1024;
    this.gain = this.ctx.createGain();
    this.gain.gain.value = enabled ? 0 : 1;
    this.dest = this.ctx.createMediaStreamDestination();
    this.micSource.connect(this.input);
    this.input.connect(this.micAnalyser);
    this.input.connect(this.gain).connect(this.dest);
    this.micBuf = new Float32Array(this.micAnalyser.fftSize);

    this.movieAnalyser = this.ctx.createAnalyser();
    this.movieAnalyser.fftSize = 1024;
    this.movieBuf = new Float32Array(this.movieAnalyser.fftSize);
    this.movieSource = null;
    this.movieEl = null;
    this.movieTrack = null;

    this.floor = -70; // background noise in the microphone (dB)
    this.leak = -24; // movie level in the microphone, relative to the movie (dB)
    this.open = false;
    this.openUntil = 0;
    this.speaking = false;
    this.lastMovieCheck = 0;
    this.timer = setInterval(() => this.tick(), TICK_MS);
  }

  /** The track to send to friends. */
  get track() {
    return this.dest.stream.getAudioTracks()[0];
  }
  get stream() {
    return this.dest.stream;
  }

  setInputGain(v) {
    this.input.gain.setTargetAtTime(v, this.ctx.currentTime, 0.03);
  }

  setEnabled(on) {
    this.enabled = on;
    if (!on) this.setOpen(true, true);
  }

  /** Follow the movie on this device: (re)capture its sound when it changes. */
  watchMovie() {
    const el = this.findMovie();
    const fresh = el && el === this.movieEl && this.movieTrack?.readyState === 'live';
    if (fresh || !el || typeof el.captureStream !== 'function') {
      if (!el) this.dropMovie();
      return;
    }
    let track = null;
    try {
      track = el.captureStream().getAudioTracks()[0] || null;
    } catch {
      track = null; // not allowed for this video
    }
    this.dropMovie();
    this.movieEl = el;
    if (!track) return;
    this.movieTrack = track;
    this.movieSource = this.ctx.createMediaStreamSource(new MediaStream([track]));
    this.movieSource.connect(this.movieAnalyser); // analysed only, never played
  }

  dropMovie() {
    this.movieSource?.disconnect();
    this.movieSource = null;
    this.movieTrack = null;
    this.movieEl = null;
  }

  tick() {
    const now = performance.now();
    if (now - this.lastMovieCheck > 1000) {
      this.lastMovieCheck = now;
      this.watchMovie();
    }
    const mic = db(rmsOf(this.micAnalyser, this.micBuf));
    const el = this.movieEl;
    const movieOn = !!(this.movieSource && el && !el.paused && !el.muted && el.volume > 0.02);
    const movie = movieOn ? db(rmsOf(this.movieAnalyser, this.movieBuf)) + db(el.volume) : -120;

    // Background noise: falls quickly to quiet moments, rises slowly.
    this.floor = mic < this.floor ? this.floor + (mic - this.floor) * 0.2 : this.floor + Math.min(0.03, (mic - this.floor) * 0.002);

    // How loud the movie sounds in the microphone. Learnt while the gate is
    // shut, so your own voice does not teach it.
    const leakOn = movie > -45; // only a clearly audible movie teaches it
    if (leakOn && !this.open) {
      const d = Math.max(-60, Math.min(6, mic - movie));
      this.leak += d < this.leak ? (d - this.leak) * 0.08 : (d - this.leak) * 0.01;
    }
    const expectedLeak = leakOn ? movie + this.leak : -120;

    const threshold = Math.max(this.floor + OPEN_ABOVE_FLOOR, expectedLeak + OPEN_ABOVE_LEAK, MIN_OPEN_DB);
    if (mic > threshold) this.openUntil = now + HOLD_MS;
    const talking = now < this.openUntil;
    this.setOpen(talking);
    if (talking !== this.speaking) {
      this.speaking = talking;
      this.onSpeaking?.(talking);
    }
  }

  setOpen(on, force = false) {
    const target = on || !this.enabled ? 1 : 0;
    if (!force && target === (this.open || !this.enabled ? 1 : 0) && this.gainTarget === target) return;
    this.open = on;
    this.gainTarget = target;
    const t = this.ctx.currentTime;
    this.gain.gain.cancelScheduledValues(t);
    this.gain.gain.setTargetAtTime(target, t, target ? 0.008 : 0.08);
  }

  destroy() {
    clearInterval(this.timer);
    this.dropMovie();
    this.ctx.close().catch(() => {});
  }
}
