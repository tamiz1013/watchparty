import { h, icon, clear, formatTime } from '../ui.js';
import { netflixId } from '../sources.js';
import { netflixHelper } from '../netflix-ext.js';

/**
 * Netflix, played in the viewer's own Netflix tab (with their own Netflix
 * login) and steered from here through the WatchParty Netflix helper
 * extension. Netflix can't play inside another site: its videos are
 * copy-protected and it refuses to be embedded.
 *
 * The room page keeps the clock, chat and voice; the Netflix tab only plays.
 * The helper reports the tab's position twice a second, and this class turns
 * that into the same player interface the YouTube player has.
 */
const FRESH_MS = 3000;
const BROWSE = 'https://www.netflix.com/browse';

export class NetflixPlayer {
  kind = 'web'; // corrected by seeking, like the YouTube player

  constructor(stage, { onUserAction, onNavigate, onTick, onInstall }) {
    this.onUserAction = onUserAction;
    this.onNavigate = onNavigate; // the linked tab moved to another title
    this.onTick = onTick; // a fresh state arrived: check sync now
    this.onInstall = onInstall;
    this.source = null;
    this.last = null; // { ...state, at }
    // What the linked tab showed before this player existed (it may have been
    // on Browse a moment ago): a change from there is a pick.
    this.prevVideo = netflixHelper.lastState ? netflixHelper.lastState.videoId : undefined;
    this.ignoreNavUntil = 0;
    this.alignedAt = 0;
    this.lastTick = 0;
    this.blocked = false;
    this.mode = null;
    this.el = h('div.stage-empty.netflix-panel');
    stage.append(this.el);
    this.off = netflixHelper.on((msg) => this.onMessage(msg));
    netflixHelper.ping();
    // Re-check now and then: the helper may get installed while we wait.
    this.timer = setInterval(() => this.render(), 1000);
    this.render();
  }

  get videoId() {
    return netflixId(this.source?.url);
  }

  load(source) {
    const prev = this.videoId;
    this.source = source;
    this.alignedAt = 0;
    // Our own tab follows the room. (When it was our tab that moved, it is
    // already there and the helper leaves it alone.)
    if (netflixHelper.linked && this.videoId && this.videoId !== prev && this.last?.videoId !== this.videoId) {
      this.ignoreNavUntil = Date.now() + 8000;
      netflixHelper.open(source.url, { focus: false });
    }
    this.render(true);
  }

  /** Open the room's title in my Netflix tab. */
  openTab() {
    if (this.videoId) this.ignoreNavUntil = Date.now() + 8000;
    else netflixHelper.pickingUntil = Date.now() + 15 * 60e3;
    netflixHelper.open(this.source?.url || BROWSE);
  }

  onMessage(msg) {
    if (msg.type === 'link') {
      if (!msg.open) this.last = null;
      return this.render();
    }
    if (msg.type === 'pong') return this.render();
    const st = msg.state;
    if (!st) return;
    this.last = { ...st, at: Date.now() };

    // The viewer picked something else in their Netflix tab (or Netflix went
    // on to the next episode): the room follows.
    // While the room browses, whoever opened Netflix to pick leads: their
    // first title is the room's.
    const picking = !this.videoId && netflixHelper.pickingUntil > Date.now();
    const moved = this.prevVideo !== undefined && st.videoId !== this.prevVideo;
    if (st.videoId && st.videoId !== this.videoId && (picking || moved) && Date.now() > this.ignoreNavUntil) {
      netflixHelper.pickingUntil = 0;
      this.ignoreNavUntil = Date.now() + 3000; // until the room catches up
      this.onNavigate?.({ url: `https://www.netflix.com/watch/${st.videoId}`, title: st.title || 'Netflix' });
    }
    this.prevVideo = st.videoId;

    const matches = st.ready && st.videoId && st.videoId === this.videoId;
    if (matches && !this.alignedAt) this.alignedAt = Date.now();
    if (!matches) this.alignedAt = 0;

    if (msg.type === 'action' && matches) {
      // Netflix starts each title where *you* left it last time: ignore what
      // the tab does in its first seconds, while we bring it to the room.
      if (Date.now() - this.alignedAt > 5000) this.onUserAction?.(msg.action);
    }
    // The room page is usually a background tab, where Chrome slows timers
    // down: each report is a chance to check sync.
    if (Date.now() - this.lastTick > 900) {
      this.lastTick = Date.now();
      this.onTick?.();
    }
    this.render();
  }

  fresh() {
    return this.last && Date.now() - this.last.at < FRESH_MS ? this.last : null;
  }

  async getState() {
    const st = this.fresh();
    if (!st || !st.ready || !this.videoId || st.videoId !== this.videoId) return { ready: false };
    const age = (Date.now() - st.at) / 1000;
    return {
      ready: true,
      time: st.paused ? st.time : st.time + age,
      paused: st.paused,
      duration: st.duration,
      buffering: st.buffering,
      ended: false,
      ad: false,
    };
  }

  play() {
    netflixHelper.send({ cmd: 'play' });
  }
  pause() {
    netflixHelper.send({ cmd: 'pause' });
  }
  seek(t) {
    netflixHelper.send({ cmd: 'seek', t });
    if (this.last) this.last = { ...this.last, time: t, at: Date.now() };
  }
  setRate() {}

  setBlocked(on) {
    this.blocked = on;
    this.render(true);
  }

  // ---------------------------------------------------------------- panel
  currentMode() {
    if (!netflixHelper.supported) return 'unsupported';
    if (!netflixHelper.installed) return 'install';
    const st = this.fresh();
    if (!this.videoId) return st ? 'browsing-linked' : 'browsing';
    if (!st) return 'open';
    if (st.videoId !== this.videoId) return 'elsewhere';
    return 'playing';
  }

  render(force = false) {
    if (this.destroyed) return;
    const mode = this.currentMode();
    if (mode === this.mode && !force) return this.updateStatus();
    this.mode = mode;
    const title = this.source?.title && this.source.title !== 'Netflix' ? this.source.title : null;
    const btn = (label, onClick, primary = true) => h(`button.btn${primary ? '.primary' : ''}`, { onclick: onClick }, label);
    const logo = h('div.nf-logo', 'N');
    let body;
    if (mode === 'unsupported') {
      body = [
        h('h2', 'Netflix plays on a computer'),
        h('p.muted', 'Netflix can’t play inside another website. On a computer, open this room in Chrome, Edge or Brave with the WatchParty Netflix helper. Phones and tablets can’t join Netflix rooms, but you can still chat and talk here.'),
      ];
    } else if (mode === 'install') {
      body = [
        h('h2', 'Add the Netflix helper first'),
        h('p.muted', 'Netflix plays in your own Netflix tab, with your own Netflix account. A small helper for Chrome keeps that tab in step with the room. It takes a minute, once.'),
        h('div.row', { style: { justifyContent: 'center', gap: '10px' } }, btn([icon('download'), 'How to add it'], () => this.onInstall?.())),
      ];
    } else if (mode === 'browsing' || mode === 'browsing-linked') {
      body = [
        h('h2', 'The room is browsing Netflix'),
        h('p.muted', mode === 'browsing' ? 'Open Netflix and pick something: it starts for everyone in the room.' : 'Pick something in your Netflix tab: it starts for everyone in the room.'),
        btn([icon('play'), 'Open Netflix'], () => this.openTab()),
      ];
    } else if (mode === 'open') {
      body = [
        h('h2', title ? `Watching ${title} on Netflix` : 'Watching on Netflix'),
        h('p.muted', 'It plays in your own Netflix tab, signed in with your Netflix account, in step with everyone here. Keep this tab open for chat and voice.'),
        btn([icon('play'), 'Watch on Netflix'], () => this.openTab()),
      ];
    } else if (mode === 'elsewhere') {
      body = [
        h('h2', title ? `The room is watching ${title}` : 'The room is watching something else'),
        h('p.muted', 'Your Netflix tab is on another title.'),
        btn([icon('play'), 'Go to the room’s title'], () => this.openTab()),
      ];
    } else {
      this.statusEl = h('p.nf-status');
      body = [
        h('h2', title ? `${title}` : 'Playing on Netflix'),
        this.statusEl,
        this.blocked ? h('p.nf-warn', 'Netflix is waiting for a click: open the Netflix tab and press play once.') : null,
        btn([icon('play'), 'Go to the Netflix tab'], () => netflixHelper.send({ cmd: 'focus' })),
      ];
    }
    clear(this.el, h('div.nf-box', logo, ...body.filter(Boolean)));
    this.updateStatus();
  }

  updateStatus() {
    if (this.mode !== 'playing' || !this.statusEl) return;
    const st = this.fresh();
    if (!st) return;
    const t = st.paused ? st.time : st.time + (Date.now() - st.at) / 1000;
    this.statusEl.textContent = `${st.paused ? 'Paused' : st.buffering ? 'Loading' : 'Playing'} in your Netflix tab · ${formatTime(t)}${st.duration ? ` / ${formatTime(st.duration)}` : ''}`;
  }

  destroy() {
    this.destroyed = true;
    clearInterval(this.timer);
    this.off();
    this.el.remove();
  }
}
