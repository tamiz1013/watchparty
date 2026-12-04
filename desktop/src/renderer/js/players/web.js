import { BRIDGE_SCRIPT } from './bridge.js';
import { classify, contentKey, sourceKey } from '../sources.js';

/**
 * Netflix / YouTube / YouTube Music / any site, inside a sandboxed <webview>
 * that keeps its own cookies (each friend signs in to their own account once).
 */
export class WebPlayer {
  kind = 'web';

  constructor(container, { onUserAction, onNavigate, onVideoReady, onTitle }) {
    this.container = container;
    this.cb = { onUserAction, onNavigate, onVideoReady, onTitle };
    this.source = null;
    this.ready = false;
    this.currentUrl = '';
    this.expectedKey = null;

    const wv = document.createElement('webview');
    wv.setAttribute('partition', 'persist:streaming');
    wv.setAttribute('allowpopups', '');
    wv.setAttribute('webpreferences', 'contextIsolation=yes, sandbox=yes');
    // Attached on the first load() with the real URL as src: attaching with
    // about:blank first would race (Electron rewrites src after it loads).
    this.webview = wv;
    this.pendingUrl = null;

    wv.addEventListener('dom-ready', () => {
      this.ready = true;
      if (this.pendingUrl) {
        const url = this.pendingUrl;
        this.pendingUrl = null;
        this.go(url);
        return;
      }
      this.inject();
    });
    wv.addEventListener('did-start-loading', () => this.cb.onNavigate?.({ loading: true, url: this.currentUrl }));
    wv.addEventListener('did-stop-loading', () => this.cb.onNavigate?.({ loading: false, url: this.currentUrl }));
    wv.addEventListener('did-navigate', (e) => this.navigated(e.url));
    wv.addEventListener('did-navigate-in-page', (e) => {
      if (e.isMainFrame) {
        this.navigated(e.url);
        this.inject();
      }
    });
    wv.addEventListener('page-title-updated', (e) => this.cb.onTitle?.(e.title));
    wv.addEventListener('console-message', (e) => this.onConsole(e.message));
    wv.addEventListener('render-process-gone', () => {
      setTimeout(() => this.ready && this.webview.reload(), 800);
    });
  }

  async inject() {
    if (!this.ready) return;
    try {
      await this.webview.executeJavaScript(BRIDGE_SCRIPT);
    } catch {
      /* page not ready yet; dom-ready will retry */
    }
  }

  onConsole(message) {
    if (typeof message !== 'string' || !message.startsWith('__WP__')) return;
    let evt;
    try {
      evt = JSON.parse(message.slice(6));
    } catch {
      return;
    }
    if (evt.type === 'video-ready') return this.cb.onVideoReady?.();
    if (!this.onRoomContent()) return;
    this.cb.onUserAction?.({ type: evt.type, position: evt.time, paused: evt.paused });
  }

  navigated(url) {
    if (!url || url === this.currentUrl) return;
    this.currentUrl = url;
    const key = contentKey(url);
    const fromRoom = key && key === this.expectedKey;
    this.cb.onNavigate?.({ url, key, fromRoom, onRoomContent: this.onRoomContent() });
  }

  /** True when this webview shows what the room is watching. */
  onRoomContent() {
    const key = contentKey(this.currentUrl);
    return !!key && key === sourceKey(this.source);
  }

  /** True when the user wandered off (browsing elsewhere while the room plays). */
  diverged() {
    if (!this.source) return false;
    const roomKey = contentKey(this.source.url);
    if (!roomKey) return classify(this.currentUrl) !== this.source.kind && !!this.currentUrl;
    return !this.onRoomContent();
  }

  async load(source, { force = false } = {}) {
    this.source = source;
    const roomKey = contentKey(source.url);
    this.expectedKey = roomKey;
    const here = contentKey(this.currentUrl);
    const sameSite = this.currentUrl && classify(this.currentUrl) === source.kind;

    if (!force) {
      if (roomKey && here === roomKey) return; // already on it
      if (!roomKey && sameSite) return; // room is "browsing" this site and so are we
    }
    this.currentUrl = '';
    this.go(source.url);
  }

  /** Navigate; before the first dom-ready only the src attribute works. */
  go(url) {
    if (!this.webview.isConnected) {
      this.webview.setAttribute('src', url);
      this.container.append(this.webview);
      return;
    }
    if (!this.ready) {
      this.pendingUrl = url;
      return;
    }
    try {
      this.webview.loadURL(url).catch(() => {});
    } catch {
      this.webview.setAttribute('src', url);
    }
  }

  rejoin() {
    if (this.source) this.load(this.source, { force: true });
  }

  async exec(code) {
    if (!this.ready) return null;
    try {
      return await this.webview.executeJavaScript(code);
    } catch {
      return null;
    }
  }

  async getState() {
    const s = await this.exec('window.__wp ? window.__wp.state() : null');
    if (!s) {
      this.inject();
      return { ready: false };
    }
    return { ...s, ready: s.hasVideo && this.onRoomContent() };
  }

  play() {
    return this.exec('window.__wp && window.__wp.play()');
  }
  pause() {
    return this.exec('window.__wp && window.__wp.pause()');
  }
  seek(t) {
    return this.exec(`window.__wp && window.__wp.seek(${Number(t) || 0})`);
  }
  setRate() {
    /* streaming sites are corrected by seeking only */
  }

  back() {
    if (this.ready && this.webview.canGoBack()) this.webview.goBack();
  }
  forward() {
    if (this.ready && this.webview.canGoForward()) this.webview.goForward();
  }
  reload() {
    if (this.ready) this.webview.reload();
  }
  navigate(url) {
    this.go(url);
  }
  title() {
    try {
      return this.webview.getTitle();
    } catch {
      return '';
    }
  }

  destroy() {
    this.webview.remove();
  }
}
