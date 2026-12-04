'use strict';

const path = require('node:path');
const electron = require('electron');
const { app, BrowserWindow, Menu, ipcMain, session, shell, systemPreferences, nativeTheme } = electron;
const updater = require('./updater');

const isMac = process.platform === 'darwin';
const isDev = !app.isPackaged;
const STREAMING_PARTITION = 'persist:streaming';

// Streaming sites must see a normal Chrome, not "Electron/x.y".
const CHROME_UA = (() => {
  const chrome = process.versions.chrome || '140.0.0.0';
  const platform = isMac
    ? 'Macintosh; Intel Mac OS X 10_15_7'
    : process.platform === 'win32'
      ? 'Windows NT 10.0; Win64; x64'
      : 'X11; Linux x86_64';
  return `Mozilla/5.0 (${platform}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${chrome.split('.')[0]}.0.0.0 Safari/537.36`;
})();

// Remote "play" from a friend must be able to start playback without a click.
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
app.setName('WatchParty');

if (process.defaultApp) {
  app.setAsDefaultProtocolClient('watchparty', process.execPath, [path.resolve(process.argv[1])]);
} else {
  app.setAsDefaultProtocolClient('watchparty');
}

// Testing as two people on one Mac: WATCHPARTY_PROFILE=friend npm start
// runs a second copy with its own login, cookies and settings.
const profile = (process.env.WATCHPARTY_PROFILE || '').replace(/[^\w-]/g, '');
if (profile) {
  app.setPath('userData', path.join(app.getPath('appData'), `WatchParty-${profile}`));
} else if (!app.requestSingleInstanceLock()) {
  app.quit();
}

/** @type {BrowserWindow | null} */
let mainWindow = null;
let pendingDeepLink = null;
let widevine = { status: 'unknown', detail: '' };

function sendDeepLink(url) {
  if (!url || !url.startsWith('watchparty://')) return;
  if (mainWindow && !mainWindow.webContents.isLoading()) {
    mainWindow.webContents.send('deeplink', url);
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  } else {
    pendingDeepLink = url;
  }
}

app.on('open-url', (event, url) => {
  event.preventDefault();
  sendDeepLink(url);
});

app.on('second-instance', (_event, argv) => {
  sendDeepLink(argv.find((a) => a.startsWith('watchparty://')));
  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  }
});

function setupSessions() {
  const streaming = session.fromPartition(STREAMING_PARTITION);
  streaming.setUserAgent(CHROME_UA);

  // Streaming sites: allow DRM + fullscreen, deny everything else.
  const allowedStreaming = new Set(['fullscreen', 'mediaKeySystem', 'clipboard-sanitized-write', 'pointerLock']);
  streaming.setPermissionRequestHandler((_wc, permission, cb) => cb(allowedStreaming.has(permission)));
  streaming.setPermissionCheckHandler((_wc, permission) => allowedStreaming.has(permission));

  // The app UI: microphone for voice, fullscreen, clipboard for invites.
  const allowedApp = new Set(['media', 'fullscreen', 'clipboard-sanitized-write', 'clipboard-read', 'notifications']);
  session.defaultSession.setPermissionRequestHandler((_wc, permission, cb, details) => {
    if (permission === 'media' && details.mediaTypes?.includes('video')) return cb(false);
    cb(allowedApp.has(permission));
  });
  session.defaultSession.setPermissionCheckHandler((_wc, permission) => allowedApp.has(permission));
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1024,
    minHeight: 640,
    show: false,
    backgroundColor: '#0a0a0f',
    title: profile ? `WatchParty (${profile})` : 'WatchParty',
    titleBarStyle: isMac ? 'hiddenInset' : 'default',
    trafficLightPosition: { x: 16, y: 18 },
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webviewTag: true,
      spellcheck: true,
      // Keep sync timers and voice running at full speed when the window is
      // behind other apps (Chromium otherwise throttles hidden pages).
      backgroundThrottling: false,
    },
  });

  mainWindow.once('ready-to-show', () => mainWindow.show());
  mainWindow.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));

  mainWindow.webContents.on('did-finish-load', () => {
    if (pendingDeepLink) {
      mainWindow.webContents.send('deeplink', pendingDeepLink);
      pendingDeepLink = null;
    }
  });

  // The app UI itself never navigates away or opens windows.
  mainWindow.webContents.on('will-navigate', (e) => e.preventDefault());
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });

  mainWindow.on('enter-full-screen', () => mainWindow.webContents.send('fullscreen', true));
  mainWindow.on('leave-full-screen', () => mainWindow.webContents.send('fullscreen', false));
  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

// Lock down every <webview>: no node, no preload, own persistent partition.
app.on('web-contents-created', (_event, contents) => {
  contents.on('will-attach-webview', (event, webPreferences, params) => {
    delete webPreferences.preload;
    webPreferences.backgroundThrottling = false;
    webPreferences.nodeIntegration = false;
    webPreferences.contextIsolation = true;
    webPreferences.sandbox = true;
    params.partition = STREAMING_PARTITION;
    if (!/^https?:\/\//.test(params.src || 'about:blank') && params.src !== 'about:blank') event.preventDefault();
  });

  if (contents.getType() === 'webview') {
    contents.setUserAgent(CHROME_UA);
    // Links that try to open a new window load in the same player instead.
    contents.setWindowOpenHandler(({ url }) => {
      if (/^https?:\/\//.test(url)) {
        const host = new URL(url).hostname;
        const inApp = /(^|\.)(netflix\.com|youtube\.com|youtu\.be|google\.com|googleusercontent\.com)$/.test(host);
        if (inApp) contents.loadURL(url);
        else shell.openExternal(url);
      }
      return { action: 'deny' };
    });
  }
});

function buildMenu() {
  const template = [
    ...(isMac
      ? [
          {
            label: 'WatchParty',
            submenu: [
              { role: 'about' },
              { label: 'Check for Updates…', click: () => updater.check().then(() => mainWindow?.webContents.send('menu', 'updates')) },
              { type: 'separator' },
              { label: 'Settings…', accelerator: 'Cmd+,', click: () => mainWindow?.webContents.send('menu', 'settings') },
              { type: 'separator' },
              { role: 'services' },
              { type: 'separator' },
              { role: 'hide' },
              { role: 'hideOthers' },
              { role: 'unhide' },
              { type: 'separator' },
              { role: 'quit' },
            ],
          },
        ]
      : []),
    { role: 'editMenu' },
    {
      label: 'View',
      submenu: [
        { label: 'Toggle Chat', accelerator: 'CmdOrCtrl+Shift+C', click: () => mainWindow?.webContents.send('menu', 'toggle-sidebar') },
        { label: 'Our Library', accelerator: 'CmdOrCtrl+L', click: () => mainWindow?.webContents.send('menu', 'library') },
        { type: 'separator' },
        { role: 'togglefullscreen' },
        { type: 'separator' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        ...(isDev ? [{ type: 'separator' }, { role: 'reload' }, { role: 'toggleDevTools' }] : []),
      ],
    },
    { role: 'windowMenu' },
    {
      role: 'help',
      submenu: [
        { label: 'Reload streaming page', accelerator: 'CmdOrCtrl+Shift+R', click: () => mainWindow?.webContents.send('menu', 'reload-web') },
        { label: 'Toggle Developer Tools', accelerator: isMac ? 'Alt+Cmd+I' : 'Ctrl+Shift+I', click: () => mainWindow?.webContents.toggleDevTools() },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// ------------------------------------------------------------------ IPC
ipcMain.handle('app:info', () => ({
  version: app.getVersion(),
  platform: process.platform,
  electron: process.versions.electron,
  chrome: process.versions.chrome,
  widevine,
}));

ipcMain.handle('mic:request', async () => {
  if (!isMac) return true;
  const status = systemPreferences.getMediaAccessStatus('microphone');
  if (status === 'granted') return true;
  if (status === 'denied' || status === 'restricted') return false;
  return systemPreferences.askForMediaAccess('microphone');
});

ipcMain.handle('open-external', (_e, url) => {
  if (typeof url === 'string' && /^(https?:|mailto:)/.test(url)) shell.openExternal(url);
});

ipcMain.handle('open-mic-settings', () => {
  if (isMac) shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone');
});

ipcMain.handle('window:toggle-fullscreen', () => {
  if (mainWindow) mainWindow.setFullScreen(!mainWindow.isFullScreen());
  return mainWindow?.isFullScreen();
});

ipcMain.handle('window:set-fullscreen', (_e, on) => {
  if (mainWindow && mainWindow.isFullScreen() !== !!on) mainWindow.setFullScreen(!!on);
});

ipcMain.handle('update:state', () => updater.getState());
ipcMain.handle('update:check', () => updater.check());
ipcMain.handle('update:install', () => updater.install());

ipcMain.handle('streaming:clear-data', async () => {
  await session.fromPartition(STREAMING_PARTITION).clearStorageData();
  return true;
});

// ------------------------------------------------------------------ boot
app.whenReady().then(async () => {
  nativeTheme.themeSource = 'dark';
  setupSessions();
  buildMenu();

  // castLabs Electron downloads/updates the Widevine CDM on first launch.
  // Netflix (and any DRM site) needs it, so wait for it before showing UI.
  if (electron.components && typeof electron.components.whenReady === 'function') {
    try {
      await electron.components.whenReady();
      widevine = { status: 'ready', detail: JSON.stringify(electron.components.status()) };
    } catch (err) {
      widevine = { status: 'error', detail: String(err?.message || err) };
      console.error('[widevine]', err);
    }
  } else {
    widevine = { status: 'unavailable', detail: 'This build has no Widevine CDM (stock Electron). Netflix will not play.' };
  }

  createWindow();
  updater.start((state) => mainWindow?.webContents.send('update:status', state));
  sendDeepLink(process.argv.find((a) => a.startsWith('watchparty://')));

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (!isMac) app.quit();
});
