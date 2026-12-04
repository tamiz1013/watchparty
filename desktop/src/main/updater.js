'use strict';
/*
 * Self-updater driven by GitHub Releases.
 *
 * Why not electron-updater? On macOS it relies on Squirrel.Mac, which only
 * accepts apps signed with a paid Apple Developer ID. This updater works for
 * unsigned / ad-hoc signed builds:
 *
 *   1. GET /repos/:repo/releases/latest            (every 4 h + on demand)
 *   2. newer version? download WatchParty-mac-<arch>.zip, verify SHA-256
 *   3. unzip with ditto, then a tiny detached script waits for the app to
 *      quit, swaps the .app bundle in place and relaunches it.
 *
 * If the app cannot replace itself (running from the DMG, or a folder it may
 * not write to), it falls back to opening the download link.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn, execFile } = require('node:child_process');
const { app, shell } = require('electron');

const pkg = require('../../package.json');
const REPO = pkg.updates?.repo;
const CHECK_EVERY_MS = 4 * 3600 * 1000;

let state = { status: 'idle', current: null, latest: null, notes: '', progress: 0, error: null, canInstall: false, releaseUrl: null };
let listener = () => {};
let release = null; // { version, zip, sums, page, dmg }

const currentVersion = () => process.env.WATCHPARTY_FAKE_VERSION || app.getVersion();

function set(patch) {
  state = { ...state, ...patch, current: currentVersion() };
  listener(state);
}

function newer(a, b) {
  const pa = String(a).replace(/^v/, '').split(/[.-]/).map((x) => parseInt(x, 10) || 0);
  const pb = String(b).replace(/^v/, '').split(/[.-]/).map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < 3; i++) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0);
  }
  return false;
}

/** The .app bundle we are running from (macOS). */
function appBundlePath() {
  return path.resolve(path.dirname(app.getPath('exe')), '..', '..');
}

function installableInPlace() {
  if (process.platform !== 'darwin' || !app.isPackaged) return false;
  const bundle = appBundlePath();
  if (!bundle.endsWith('.app')) return false;
  if (bundle.startsWith('/Volumes/') || bundle.includes('/AppTranslocation/')) return false;
  try {
    fs.accessSync(path.dirname(bundle), fs.constants.W_OK);
    fs.accessSync(bundle, fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

async function getJson(url) {
  const res = await fetch(url, { headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'WatchParty-Updater' } });
  if (!res.ok) throw new Error(`GitHub answered ${res.status}`);
  return res.json();
}

/**
 * Latest release info. Primary source: latest.json attached to every release,
 * served from github.com/.../releases/latest/download/ (not rate-limited).
 * Fallback: the GitHub API (60 requests/hour per IP).
 */
async function fetchLatest() {
  const arch = process.arch === 'arm64' ? 'arm64' : 'x64';
  const zipName = `WatchParty-mac-${arch}.zip`;
  try {
    const res = await fetch(`https://github.com/${REPO}/releases/latest/download/latest.json`, { headers: { 'User-Agent': 'WatchParty-Updater' }, cache: 'no-store' });
    if (!res.ok) throw new Error(`manifest ${res.status}`);
    const m = await res.json();
    const file = (name) => m.files?.[name];
    return {
      version: String(m.version).replace(/^v/, ''),
      notes: m.notes || '',
      page: m.releaseUrl,
      zip: process.platform === 'darwin' ? file(zipName)?.url : null,
      zipSha256: file(zipName)?.sha256 || null,
      dmg: file(`WatchParty-mac-${arch}.dmg`)?.url,
      exe: file('WatchParty-windows-setup.exe')?.url,
      sums: null,
      zipName,
    };
  } catch {
    const rel = await getJson(`https://api.github.com/repos/${REPO}/releases/latest`);
    const find = (name) => (rel.assets || []).find((a) => a.name === name)?.browser_download_url;
    return {
      version: String(rel.tag_name || '').replace(/^v/, ''),
      notes: String(rel.body || ''),
      page: rel.html_url,
      zip: process.platform === 'darwin' ? find(zipName) : null,
      zipSha256: null,
      dmg: find(`WatchParty-mac-${arch}.dmg`),
      exe: find('WatchParty-windows-setup.exe'),
      sums: find('SHA256SUMS.txt'),
      zipName,
    };
  }
}

async function check({ silent = false } = {}) {
  if (!REPO) return state;
  if (['downloading', 'installing', 'restarting'].includes(state.status)) return state;
  if (!silent) set({ status: 'checking', error: null });
  try {
    release = await fetchLatest();
    const { version } = release;
    if (version && newer(version, currentVersion())) {
      const canInstall = !!release.zip && installableInPlace();
      set({ status: 'available', latest: version, notes: String(release.notes).slice(0, 4000), releaseUrl: release.page, canInstall, error: null });
    } else {
      set({ status: 'up-to-date', latest: version || null, error: null });
    }
  } catch (err) {
    set({ status: silent ? 'idle' : 'error', error: silent ? null : `Could not check for updates: ${err.message}` });
  }
  return state;
}

async function download(url, file) {
  const res = await fetch(url, { headers: { 'User-Agent': 'WatchParty-Updater' } });
  if (!res.ok || !res.body) throw new Error(`Download failed (${res.status})`);
  const total = Number(res.headers.get('content-length')) || 0;
  const out = fs.createWriteStream(file);
  const hash = crypto.createHash('sha256');
  let got = 0;
  let lastEmit = 0;
  const reader = res.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    hash.update(value);
    got += value.length;
    if (!out.write(value)) await new Promise((r) => out.once('drain', r));
    if (total && Date.now() - lastEmit > 250) {
      lastEmit = Date.now();
      set({ progress: got / total });
    }
  }
  await new Promise((resolve, reject) => out.end((err) => (err ? reject(err) : resolve())));
  return hash.digest('hex');
}

function run(cmd, args) {
  return new Promise((resolve, reject) => execFile(cmd, args, (err, stdout, stderr) => (err ? reject(new Error(stderr || err.message)) : resolve(stdout))));
}

/** Download, verify, unpack, then quit and swap the app bundle. */
async function install() {
  if (!release || state.status !== 'available') return state;
  if (!state.canInstall) {
    // Cannot replace ourselves: hand the user the installer instead.
    shell.openExternal(release.dmg || release.exe || release.page);
    return state;
  }
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'watchparty-update-'));
  try {
    set({ status: 'downloading', progress: 0, error: null });
    const zipFile = path.join(work, release.zipName);
    const digest = await download(release.zip, zipFile);

    if (release.zipSha256) {
      if (release.zipSha256.toLowerCase() !== digest) throw new Error('Downloaded file failed the checksum test');
    } else if (release.sums) {
      const sums = await (await fetch(release.sums, { headers: { 'User-Agent': 'WatchParty-Updater' } })).text();
      const line = sums.split('\n').find((l) => l.trim().endsWith(release.zipName));
      if (!line || line.trim().split(/\s+/)[0].toLowerCase() !== digest) throw new Error('Downloaded file failed the checksum test');
    }

    set({ status: 'installing', progress: 1 });
    const unpacked = path.join(work, 'unpacked');
    fs.mkdirSync(unpacked);
    await run('/usr/bin/ditto', ['-x', '-k', zipFile, unpacked]);
    const newApp = fs.readdirSync(unpacked).find((n) => n.endsWith('.app'));
    if (!newApp) throw new Error('The update package has no app inside');

    const target = appBundlePath();
    const script = path.join(work, 'swap.sh');
    fs.writeFileSync(
      script,
      `#!/bin/bash
PID="$1"; OLD="$2"; NEW="$3"; WORK="$4"
for i in $(seq 1 100); do kill -0 "$PID" 2>/dev/null || break; sleep 0.2; done
rm -rf "$OLD.previous"
if mv "$OLD" "$OLD.previous" && /usr/bin/ditto "$NEW" "$OLD"; then
  rm -rf "$OLD.previous"
else
  rm -rf "$OLD"; mv "$OLD.previous" "$OLD"
fi
/usr/bin/xattr -cr "$OLD" 2>/dev/null
/usr/bin/open "$OLD"
rm -rf "$WORK"
`,
      { mode: 0o755 }
    );
    spawn('/bin/bash', [script, String(process.pid), target, path.join(unpacked, newApp), work], { detached: true, stdio: 'ignore' }).unref();
    set({ status: 'restarting' });
    setTimeout(() => app.quit(), 400);
  } catch (err) {
    fs.rmSync(work, { recursive: true, force: true });
    set({ status: 'available', progress: 0, error: `Update failed: ${err.message}` });
  }
  return state;
}

function start(onChange) {
  listener = onChange;
  state.current = currentVersion();
  if (!REPO) return;
  if (!app.isPackaged && !process.env.WATCHPARTY_FAKE_VERSION) return; // no auto-checks while developing
  setTimeout(() => check({ silent: true }), 8000);
  setInterval(() => check({ silent: true }), CHECK_EVERY_MS).unref();
}

module.exports = { start, check, install, getState: () => ({ ...state, current: currentVersion(), repo: REPO }) };
