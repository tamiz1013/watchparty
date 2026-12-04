// Shared folder: an existing downloads folder mirrored into the library and
// streamed in place (direct, repackaged or converted live).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const PORT = 4900 + Math.floor(Math.random() * 400);
const BASE = `http://127.0.0.1:${PORT}`;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'wp-shared-'));
const DATA = path.join(TMP, 'data');
const SHARED = path.join(TMP, 'downloads');
let server;
let token;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const api = async (p, { method = 'GET', body, headers = {} } = {}) => {
  const res = await fetch(BASE + p, {
    method,
    headers: { Authorization: `Bearer ${token}`, ...(body && !(body instanceof Uint8Array) ? { 'Content-Type': 'application/json' } : {}), ...headers },
    body: body instanceof Uint8Array ? body : body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, data: res.status === 204 ? null : await res.json().catch(() => null) };
};
const ff = (...args) => execFileSync('ffmpeg', ['-v', 'error', '-y', ...args]);
const clip = (out, { vcodec = 'libx264', acodec = 'aac', seconds = 12 } = {}) =>
  ff('-f', 'lavfi', '-i', `testsrc2=size=320x180:rate=24:duration=${seconds}`, '-f', 'lavfi', '-i', `sine=frequency=440:duration=${seconds}`, '-c:v', vcodec, '-pix_fmt', 'yuv420p', '-g', '48', '-c:a', acodec, '-shortest', out);

async function waitFor(fn, ms = 30000) {
  const until = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > until) throw new Error('timed out');
    await sleep(250);
  }
}

before(async () => {
  // A movie in its own folder (HEVC + AC-3 in MKV, like most downloads),
  // a season with subtitles, a sample, and a file still downloading.
  const movie = path.join(SHARED, 'Big.Movie.2024.2160p.WEB.x265-GRP');
  const season = path.join(SHARED, 'Some.Show.S01.1080p.WEB.x264-GRP');
  fs.mkdirSync(movie, { recursive: true });
  fs.mkdirSync(path.join(season, 'Subs', 'Some.Show.S01E01.1080p.WEB.x264-GRP'), { recursive: true });
  clip(path.join(movie, 'Big.Movie.2024.2160p.WEB.x265-GRP.mkv'), { vcodec: 'libx265', acodec: 'ac3' });
  clip(path.join(season, 'Some.Show.S01E01.1080p.WEB.x264-GRP.mp4'));
  clip(path.join(season, 'Some.Show.S01E02.1080p.WEB.x264-GRP.mp4'));
  fs.writeFileSync(path.join(season, 'Subs', 'Some.Show.S01E01.1080p.WEB.x264-GRP', '2_English.srt'), '1\n00:00:01,000 --> 00:00:02,000\nHi there\n');
  fs.copyFileSync(path.join(season, 'Some.Show.S01E02.1080p.WEB.x264-GRP.mp4'), path.join(season, 'sample.mp4'));
  fs.copyFileSync(path.join(season, 'Some.Show.S01E02.1080p.WEB.x264-GRP.mp4'), path.join(SHARED, 'Half.Done.mkv'));
  fs.writeFileSync(path.join(SHARED, 'Half.Done.mkv.aria2'), '');
  // A bare "Season 1" folder of episodes named "Show (Year) - S01E01 - Name (quality)"
  fs.mkdirSync(path.join(SHARED, 'Season 1'));
  for (const ep of ['S01E01 - Pilot', 'S01E02 - Diversity Day']) fs.copyFileSync(path.join(season, 'Some.Show.S01E02.1080p.WEB.x264-GRP.mp4'), path.join(SHARED, 'Season 1', `The Office (US) (2005) - ${ep} (1080p BluRay x265 Silence).mp4`));

  server = spawn(process.execPath, ['src/index.js'], {
    env: { ...process.env, PORT: String(PORT), DATA_DIR: DATA, INVITE_CODE: 'x', SHARED_DIR: SHARED, SHARED_STABLE_SECONDS: '0', SHARED_SCAN_SECONDS: '1' },
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  await waitFor(() => fetch(`${BASE}/api/health`).then((r) => r.ok).catch(() => false));
  const reg = await (await fetch(`${BASE}/api/auth/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'admin', password: 'secret1', inviteCode: 'x' }) })).json();
  token = reg.token;
});
after(() => {
  server?.kill();
  fs.rmSync(TMP, { recursive: true, force: true });
});

let items;
test('the folder is mirrored: series become folders, samples and unfinished downloads are skipped', async () => {
  items = await waitFor(async () => {
    const list = (await api('/api/media')).data.items;
    return list.length === 5 && list.every((m) => m.status === 'ready') && list;
  });
  const titles = items.map((m) => m.title).sort();
  assert.deepEqual(titles, ['Big Movie (2024)', 'Some Show S01E01', 'Some Show S01E02', 'The Office (US) S01E01 - Pilot', 'The Office (US) S01E02 - Diversity Day']);
  const folders = (await api('/api/folders')).data.items.filter((f) => f.name !== 'The Office (US) - Season 1');
  assert.ok((await api('/api/folders')).data.items.some((f) => f.name === 'The Office (US) - Season 1'));
  assert.deepEqual(folders.map((f) => f.name), ['Some Show S01']);
  const movie = items.find((m) => m.title === 'Big Movie (2024)');
  assert.equal(movie.folderId, null, 'a single movie sits at the top level');
  assert.equal(movie.shared, true);
  assert.equal(movie.play.vcodec, 'hevc');
  assert.equal(movie.play.acodec, 'ac3');
  assert.equal(movie.play.container, 'mkv');
  assert.ok(movie.duration > 11);
  assert.equal(movie.hasThumb, true);
  for (const ep of items.filter((m) => m.title.startsWith('Some Show'))) assert.equal(ep.folderId, folders[0].id);
  assert.equal(items.find((m) => m.title === 'Some Show S01E01').hasSubtitles, true);
});

test('direct, repackaged and converted streams; subtitles from the Subs folder', async () => {
  const ep = items.find((m) => m.title === 'Some Show S01E01');
  const movie = items.find((m) => m.title === 'Big Movie (2024)');

  const range = await fetch(`${BASE}/api/media/${ep.id}/stream?token=${token}`, { headers: { Range: 'bytes=0-99' } });
  assert.equal(range.status, 206);
  assert.equal((await range.arrayBuffer()).byteLength, 100);

  const sp = (await api(`/api/media/${movie.id}/seekpoint?t=5.5&mode=copy`)).data.start;
  assert.ok(sp <= 5.5 && sp >= 3, `keyframe before 5.5s, got ${sp}`);
  assert.equal((await api(`/api/media/${movie.id}/seekpoint?t=5.5&mode=transcode`)).data.start, 5.5);

  for (const mode of ['copy', 'transcode']) {
    const res = await fetch(`${BASE}/api/media/${movie.id}/live?mode=${mode}&start=${sp}&h=240&token=${token}`);
    assert.equal(res.status, 200);
    const buf = Buffer.from(await res.arrayBuffer());
    assert.equal(buf.subarray(4, 8).toString(), 'ftyp', `${mode} stream is MP4`);
    const out = path.join(TMP, `${mode}.mp4`);
    fs.writeFileSync(out, buf);
    const codecs = execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_name', '-of', 'csv=p=0', out]).toString().trim().split('\n').sort();
    assert.deepEqual(codecs, mode === 'copy' ? ['aac', 'hevc'] : ['aac', 'h264']);
  }

  const vtt = await (await fetch(`${BASE}/api/media/${ep.id}/subtitles?token=${token}`)).text();
  assert.match(vtt, /^WEBVTT/);
  assert.match(vtt, /00:00:01\.000 --> 00:00:02\.000/);
});

test('uploads are saved into the shared folder, inside the chosen folder', async () => {
  const folder = (await api('/api/folders')).data.items.find((f) => f.name === 'Some Show S01');
  const src = path.join(TMP, 'upload.mp4');
  clip(src, { seconds: 3 });
  const bytes = new Uint8Array(fs.readFileSync(src));
  const up = await api('/api/uploads', { method: 'POST', body: { filename: 'Some.Show.S01E03.mp4', size: bytes.length, folderId: folder.id } });
  const done = await api(`/api/uploads/${up.data.id}`, { method: 'PATCH', body: bytes, headers: { 'Upload-Offset': '0', 'Content-Type': 'application/octet-stream' } });
  assert.ok(done.data.mediaId);
  assert.ok(fs.existsSync(path.join(SHARED, 'Some.Show.S01.1080p.WEB.x264-GRP', 'Some.Show.S01E03.mp4')), 'file landed in the season folder');
  const item = await waitFor(async () => {
    const m = (await api(`/api/media/${done.data.mediaId}`)).data.item;
    return m.status === 'ready' && m;
  });
  assert.equal(item.folderId, folder.id);
  assert.equal(item.shared, true);
  assert.equal(item.uploader.displayName, 'admin');

  // a folder made in the app gets its own directory on first upload
  const f2 = (await api('/api/folders', { method: 'POST', body: { name: 'Home videos' } })).data.item;
  const up2 = await api('/api/uploads', { method: 'POST', body: { filename: 'Birthday.mp4', size: bytes.length, folderId: f2.id } });
  await api(`/api/uploads/${up2.data.id}`, { method: 'PATCH', body: bytes, headers: { 'Upload-Offset': '0', 'Content-Type': 'application/octet-stream' } });
  assert.ok(fs.existsSync(path.join(SHARED, 'Home videos', 'Birthday.mp4')));
});

test('removing from the library keeps the file; deleting the file removes it from the library', async () => {
  const ep2 = items.find((m) => m.title === 'Some Show S01E02');
  assert.equal((await api(`/api/media/${ep2.id}`, { method: 'DELETE' })).status, 204);
  assert.ok(fs.existsSync(path.join(SHARED, 'Some.Show.S01.1080p.WEB.x264-GRP', 'Some.Show.S01E02.1080p.WEB.x264-GRP.mp4')));
  await api('/api/media/rescan', { method: 'POST' });
  assert.ok(!(await api('/api/media')).data.items.some((m) => m.id === ep2.id), 'stays hidden after a rescan');

  const movie = items.find((m) => m.title === 'Big Movie (2024)');
  fs.rmSync(path.join(SHARED, 'Big.Movie.2024.2160p.WEB.x265-GRP'), { recursive: true });
  const r = (await api('/api/media/rescan', { method: 'POST' })).data;
  assert.ok(r.enabled);
  assert.equal((await api(`/api/media/${movie.id}`)).status, 404);

  // the finished download shows up once aria2 is done with it
  fs.rmSync(path.join(SHARED, 'Half.Done.mkv.aria2'));
  await api('/api/media/rescan', { method: 'POST' });
  assert.ok((await api('/api/media')).data.items.some((m) => m.originalName === 'Half.Done.mkv'));
});
