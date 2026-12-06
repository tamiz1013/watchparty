import { clock, getSocket, request } from './api.js';

/**
 * Keeps the local player glued to the room clock.
 *
 *  - Remote change (play/pause/seek): applied immediately.
 *  - Drift: checked every second. Library videos are nudged with a tiny
 *    playback-rate change (invisible), larger gaps or streaming sites are
 *    corrected with a seek.
 *  - Local user action: applied optimistically and sent to the server,
 *    which rebroadcasts it to everyone.
 */
export class SyncEngine {
  constructor({ onRemoteChange, onBlocked, me }) {
    this.onRemoteChange = onRemoteChange;
    this.onBlocked = onBlocked;
    this.playAttempts = 0;
    this.blocked = false;
    this.me = me;
    this.state = null;
    this.player = null;
    this.running = false;
    this.lastSeekAt = 0;
    this.lastReport = 0;
    this.lastDrift = null;
    // My own offset from the room, in seconds (+ ahead, − behind). Only this
    // device plays shifted; everything sent to the server is room time.
    this.offset = 0;
    this.timer = setInterval(() => this.tick(), 1000);
  }

  /** Shift my own video against the room (−5 s … +5 s, 0.1 s steps). */
  setOffset(seconds) {
    const v = Math.round(Math.max(-5, Math.min(5, Number(seconds) || 0)) * 10) / 10;
    if (v === this.offset) return v;
    this.offset = v;
    // Jump straight to the new spot instead of drifting there slowly.
    if (this.state?.source) this.resync(this.state, { realign: true });
    return v;
  }

  setPlayer(player) {
    this.player = player;
    this.playAttempts = 0;
    this.setBlocked(false);
    this.lastSeekAt = 0;
    this.tick();
  }

  /** Room clock position right now. */
  expected(state = this.state) {
    if (!state) return 0;
    if (state.paused) return state.position;
    return state.position + ((clock.now() - state.updatedAt) / 1000) * (state.rate || 1);
  }

  setState(next, { fromServer = true } = {}) {
    const prev = this.state;
    this.state = next;
    if (fromServer && prev && next.by && next.by.id !== this.me.id && next.seq !== prev.seq && prev.source && next.source && sameSource(prev.source, next.source)) {
      const jumped = Math.abs(this.expected(next) - this.expected(prev)) > 3;
      if (prev.paused !== next.paused) this.onRemoteChange?.({ type: next.paused ? 'pause' : 'play', by: next.by, position: this.expected(next) });
      else if (jumped) this.onRemoteChange?.({ type: 'seek', by: next.by, position: this.expected(next) });
    }
    this.lastSeekAt = 0;
    this.tick();
  }

  /**
   * The server's 15-second check found someone out of sync: take the room
   * state again and jump straight to the right spot (no gentle nudging).
   */
  resync(state, { realign = false } = {}) {
    this.state = state;
    this.force = true;
    // Seek even when the position is right: a fresh seek makes the browser
    // line sound and picture up again.
    this.realign = realign;
    this.lastSeekAt = 0;
    this.playAttempts = 0;
    this.tick();
  }

  /** The user did something on their own player. */
  async userAction({ type, position }) {
    if (!this.state?.source) return;
    position = Math.max(0, position - this.offset); // my player is shifted; the room is not
    // Optimistic update so the drift loop does not fight the user.
    const now = clock.now();
    const local = { ...this.state, position, updatedAt: now };
    if (type === 'play') local.paused = false;
    if (type === 'pause') local.paused = true;
    this.state = local;
    this.lastSeekAt = Date.now();
    try {
      await request('player:action', { type, position });
    } catch {
      /* the next server state will correct us */
    }
  }

  async tick() {
    if (this.running || !this.player || !this.state?.source) return;
    this.running = true;
    try {
      const s = await this.player.getState();
      if (!s.ready || s.ad) {
        this.report(s, null);
        return;
      }
      const target = Math.max(0, this.expected() + this.offset);
      const isLocal = this.player.kind === 'local';
      const duration = Number.isFinite(s.duration) && s.duration > 0 ? s.duration : Infinity;

      if (this.state.paused && !s.paused) await this.player.pause();
      const shouldPlay = !this.state.paused && s.paused && target < duration - 0.5;
      if (shouldPlay) await this.player.play();
      // Browsers block sound until you click something: after a few failed
      // attempts, ask for a click instead of retrying forever.
      this.playAttempts = shouldPlay ? this.playAttempts + 1 : 0;
      this.setBlocked(this.playAttempts >= 3);

      const drift = s.time - Math.min(target, duration);
      this.lastDrift = drift;
      const sinceSeek = Date.now() - this.lastSeekAt;
      const settle = isLocal ? 1200 : 3500;

      const force = this.force;
      const realign = this.realign;
      this.force = false;
      this.realign = false;
      if (force || sinceSeek > settle) {
        const hard = force ? 0.5 : isLocal ? (this.state.paused ? 0.25 : 2) : this.state.paused ? 1 : 1.75;
        if (realign || Math.abs(drift) > hard) {
          this.lastSeekAt = Date.now();
          this.player.setRate?.(1);
          // Streaming sites need a moment to rebuffer after a seek: aim slightly ahead.
          const lead = !this.state.paused && !isLocal ? 0.6 : 0;
          await this.player.seek(Math.min(target + lead, duration - 0.25));
        } else if (isLocal && !this.state.paused) {
          // Within 2s: speed up or slow down by up to 8% to converge smoothly.
          const rate = Math.abs(drift) < 0.12 ? 1 : 1 - Math.max(-0.08, Math.min(0.08, drift * 0.25));
          this.player.setRate(rate);
        }
      }
      this.report(s, drift, force);
    } finally {
      this.running = false;
    }
  }

  setBlocked(on) {
    if (on === this.blocked) return;
    this.blocked = on;
    this.onBlocked?.(on);
  }

  report(s, drift, now = false) {
    if (!now && Date.now() - this.lastReport < 3000) return;
    this.lastReport = Date.now();
    getSocket()?.emit('player:status', {
      position: Math.max(0, (s.time || 0) - this.offset),
      buffering: !!s.buffering || !s.ready,
      ad: !!s.ad,
      drift,
    });
  }

  destroy() {
    clearInterval(this.timer);
    this.player = null;
  }
}

function sameSource(a, b) {
  return a.kind === b.kind && (a.mediaId || a.url) === (b.mediaId || b.url);
}
