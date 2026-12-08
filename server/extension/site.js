// Runs on the WatchParty website: tells the page the helper is installed and
// passes messages between the room page and the extension's background.
(() => {
  const VERSION = chrome.runtime.getManifest().version;
  document.documentElement.dataset.wpNetflix = VERSION;
  let port = null;

  function connect() {
    try {
      port = chrome.runtime.connect({ name: 'site' });
    } catch {
      return; // the extension was reloaded or removed
    }
    port.onMessage.addListener((msg) => window.postMessage({ wpExt: 'out', ...msg }, location.origin));
    port.onDisconnect.addListener(() => {
      port = null;
      setTimeout(connect, 1000);
    });
  }
  connect();

  window.addEventListener('message', (e) => {
    if (e.source !== window || e.data?.wpExt !== 'in') return;
    const { wpExt, ...msg } = e.data;
    if (msg.cmd === 'ping') return window.postMessage({ wpExt: 'out', type: 'pong', version: VERSION }, location.origin);
    try {
      port?.postMessage(msg);
    } catch {
      /* reconnecting */
    }
  });
})();
