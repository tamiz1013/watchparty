// Runs on Netflix pages in the extension's own world: passes messages between
// the Netflix page (netflix-page.js) and the extension's background.
(() => {
  let port = null;

  function connect() {
    try {
      port = chrome.runtime.connect({ name: 'netflix' });
    } catch {
      return; // the extension was reloaded or removed: this page is orphaned
    }
    port.onMessage.addListener((msg) => window.postMessage({ wpNf: 'in', ...msg }, location.origin));
    // The background can restart (Chrome stops idle service workers): reconnect.
    port.onDisconnect.addListener(() => {
      port = null;
      setTimeout(connect, 1000);
    });
  }
  connect();

  window.addEventListener('message', (e) => {
    if (e.source !== window || e.data?.wpNf !== 'out') return;
    const { wpNf, ...msg } = e.data;
    try {
      port?.postMessage(msg);
    } catch {
      /* reconnecting */
    }
  });
})();
