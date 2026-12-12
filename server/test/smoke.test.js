// End-to-end smoke test: boots a real server on a temp data dir and drives it
// like two browsers would. Run with: npm test
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { io } from 'socket.io-client';

const PORT = 4300 + Math.floor(Math.random() * 500);
const BASE = `http://127.0.0.1:${PORT}`;
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'wp-test-'));
const INVITE = 'test-invite';
let server;

const api = async (p, { token, method = 'GET', body, headers = {} } = {}) => {
  const res = await fetch(BASE + p, {
    method,
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body && !(body instanceof Uint8Array) ? { 'Content-Type': 'application/json' } : {}), ...headers },
    body: body instanceof Uint8Array ? body : body ? JSON.stringify(body) : undefined,
  });
  const data = res.status === 204 ? null : await res.json().catch(() => null);
  return { status: res.status, data };
};
const emit = (s, ev, payload) => new Promise((r) => (payload === undefined ? s.emit(ev, r) : s.emit(ev, payload, r)));
const once = (s, ev) => new Promise((r) => s.once(ev, r));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

before(async () => {
  server = spawn(process.execPath, ['src/index.js'], { env: { ...process.env, PORT: String(PORT), DATA_DIR: DATA, INVITE_CODE: INVITE, SYNC_CHECK_MS: '1000' }, stdio: 'pipe' });
  server.stderr.on('data', (d) => process.stderr.write(d));
  for (let i = 0; i < 50; i++) {
    try {
      if ((await fetch(`${BASE}/api/health`)).ok) return;
    } catch {}
    await sleep(100);
  }
  throw new Error('server did not start');
});
after(() => {
  server.kill();
  fs.rmSync(DATA, { recursive: true, force: true });
});

let alice, bob, roomId;

test('open sign-up; only the first account (admin) needs the setup code', async () => {
  assert.equal((await api('/api/info')).data.needsSetup, true);
  assert.equal((await api('/api/auth/register', { method: 'POST', body: { username: 'alice', password: 'secret1' } })).status, 403);
  assert.equal((await api('/api/auth/register', { method: 'POST', body: { username: 'alice', password: 'secret1', setupCode: 'wrong' } })).status, 403);
  const a = await api('/api/auth/register', { method: 'POST', body: { username: 'alice', password: 'secret1', displayName: 'Alice', setupCode: INVITE } });
  assert.equal(a.status, 201);
  assert.equal(a.data.user.isAdmin, true);
  assert.equal((await api('/api/info')).data.needsSetup, false);
  // Everyone after that signs up freely.
  const b = await api('/api/auth/register', { method: 'POST', body: { username: 'bob', password: 'secret2', displayName: 'Bob' } });
  assert.equal(b.status, 201);
  assert.equal(b.data.user.isAdmin, false);
  assert.equal(b.data.user.canManageLibrary, false);
  assert.equal((await api('/api/auth/register', { method: 'POST', body: { username: 'Bob', password: 'secret3' } })).status, 409);
  assert.equal((await api('/api/auth/login', { method: 'POST', body: { username: 'bob', password: 'nope' } })).status, 401);
  const login = await api('/api/auth/login', { method: 'POST', body: { username: 'BOB', password: 'secret2' } });
  assert.equal(login.status, 200);
  alice = a.data;
  bob = login.data;
});

test('rooms, chat, sync and voice signalling between two clients', async () => {
  const r = await api('/api/rooms', { token: alice.token, method: 'POST', body: { name: 'Movie night' } });
  assert.equal(r.status, 201);
  roomId = r.data.item.id;

  const sa = io(BASE, { auth: { token: alice.token }, transports: ['websocket'] });
  const sb = io(BASE, { auth: { token: bob.token }, transports: ['websocket'] });
  await Promise.all([once(sa, 'connect'), once(sb, 'connect')]);

  const ja = await emit(sa, 'room:join', { roomId });
  assert.equal(ja.room.name, 'Movie night');
  const jb = await emit(sb, 'room:join', { roomId });
  assert.equal(jb.members.length, 2);

  // chat
  const gotMsg = once(sb, 'chat:message');
  await emit(sa, 'chat:send', { body: 'popcorn ready?' });
  assert.equal((await gotMsg).body, 'popcorn ready?');

  // load a web source + play/pause/seek propagate with server clock
  const loaded = once(sb, 'player:state');
  const res = await emit(sa, 'player:load', { source: { kind: 'youtube', url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', title: 'Test' } });
  assert.ok(res.ok);
  const st1 = await loaded;
  assert.equal(st1.source.kind, 'youtube');
  assert.equal(st1.paused, true);

  const played = once(sb, 'player:state');
  await emit(sa, 'player:action', { type: 'play', position: 10 });
  const st2 = await played;
  assert.equal(st2.paused, false);
  assert.equal(st2.position, 10);
  assert.equal(st2.by.displayName, 'Alice');

  await sleep(400);
  const now = await emit(sb, 'player:request-state');
  const pos = now.position + (now.serverTime - now.updatedAt) / 1000;
  assert.ok(pos > 10.3 && pos < 11, `clock advances while playing (${pos})`);

  const paused = once(sa, 'player:state');
  await emit(sb, 'player:action', { type: 'pause', position: 42 });
  const st3 = await paused;
  assert.equal(st3.paused, true);
  assert.equal(st3.position, 42);

  // rejects bad sources
  assert.ok((await emit(sa, 'player:load', { source: { kind: 'web', url: 'javascript:alert(1)' } })).error);
  assert.ok((await emit(sa, 'player:load', { source: { kind: 'netflix', url: 'https://evil.example/watch/1' } })).error);

  // Netflix: only its watch pages (or "browsing"), in one canonical form
  const nf = once(sb, 'player:state');
  assert.ok((await emit(sa, 'player:load', { source: { kind: 'netflix', url: 'https://netflix.com/watch/81234567?trackId=9&tctx=x', title: 'Show' } })).ok);
  assert.equal((await nf).source.url, 'https://www.netflix.com/watch/81234567');
  const nfBrowse = once(sb, 'player:state');
  assert.ok((await emit(sa, 'player:load', { source: { kind: 'netflix', url: 'https://www.netflix.com/search?q=x' } })).ok);
  assert.equal((await nfBrowse).source.url, 'https://www.netflix.com/browse');
  // back to the paused video the next tests expect
  const back = once(sb, 'player:state');
  await emit(sa, 'player:load', { source: { kind: 'youtube', url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', title: 'Test', position: 42 } });
  assert.equal((await back).position, 42);

  // voice signalling
  const va = await emit(sa, 'voice:join');
  assert.equal(va.peers.length, 0);
  const vb = await emit(sb, 'voice:join');
  assert.equal(vb.peers.length, 1);
  const sig = once(sa, 'rtc:signal');
  sb.emit('rtc:signal', { to: vb.peers[0].peerId, data: { sdp: { type: 'offer', sdp: 'x' } } });
  assert.equal((await sig).from, sb.id);

  sa.close();
  sb.close();
});

test('the sync check brings everyone back when someone drifts', async () => {
  const sa = io(BASE, { auth: { token: alice.token }, transports: ['websocket'] });
  const sb = io(BASE, { auth: { token: bob.token }, transports: ['websocket'] });
  await Promise.all([once(sa, 'connect'), once(sb, 'connect')]);
  await emit(sa, 'room:join', { roomId });
  await emit(sb, 'room:join', { roomId });
  const state = await emit(sa, 'player:request-state');
  assert.ok(state.source, 'a video is loaded from the earlier test');
  const now = state.paused ? state.position : state.position + (Date.now() - state.updatedAt) / 1000;
  // In sync: nobody is told anything.
  sb.emit('player:status', { position: now, buffering: false, drift: 0 });
  const quiet = await Promise.race([once(sa, 'player:resync').then(() => 'resync'), new Promise((r) => setTimeout(() => r('quiet'), 1600))]);
  assert.equal(quiet, 'quiet');
  // Bob falls 30 seconds behind: everyone gets the room state again.
  const resync = once(sa, 'player:resync');
  sb.emit('player:status', { position: Math.max(0, now - 30), buffering: false, drift: -30 });
  const got = await resync;
  assert.equal(got.outOfSync[0].name, 'Bob');
  assert.ok(got.source && typeof got.serverTime === 'number');
  sa.close();
  sb.close();
});

test('the Sync button catches up friends who drifted', async () => {
  const sa = io(BASE, { auth: { token: alice.token }, transports: ['websocket'] });
  const sb = io(BASE, { auth: { token: bob.token }, transports: ['websocket'] });
  await Promise.all([once(sa, 'connect'), once(sb, 'connect')]);
  await emit(sa, 'room:join', { roomId });
  await emit(sb, 'room:join', { roomId });
  const state = await emit(sa, 'player:request-state');
  const now = state.paused ? state.position : state.position + (Date.now() - state.updatedAt) / 1000;
  sb.emit('player:status', { position: Math.max(0, now - 30), buffering: false, drift: -30 });
  await sleep(100);
  const told = new Promise((r) => sb.on('player:resync', (s) => s.manual && r(s)));
  const res = await emit(sa, 'player:sync-now');
  assert.ok(res.source && typeof res.serverTime === 'number', 'the presser gets the room state');
  assert.deepEqual(res.outOfSync.map((o) => o.name), ['Bob']);
  const got = await told;
  assert.equal(got.by, 'Alice');
  sa.close();
  sb.close();
});

test('only moderators and admins change the library; the admin appoints moderators', async () => {
  // A plain member can watch but not upload, delete, move or make folders.
  for (const [p, method, body] of [
    ['/api/uploads', 'POST', { filename: 'x.mp4', size: 1 }],
    ['/api/folders', 'POST', { name: 'x' }],
    ['/api/media/rescan', 'POST'],
    ['/api/media/anything', 'DELETE'],
    ['/api/media/anything', 'PATCH', { folderId: null }],
  ]) {
    assert.equal((await api(p, { token: bob.token, method, body })).status, 403, `${method} ${p}`);
  }
  const af = await api('/api/folders', { token: alice.token, method: 'POST', body: { name: 'Admin made' } });
  assert.equal(af.status, 201);
  assert.equal((await api(`/api/folders/${af.data.item.id}`, { token: alice.token, method: 'DELETE' })).status, 204);

  // Only the admin can appoint, and only full accounts.
  assert.equal((await api(`/api/users/${bob.user.id}`, { token: bob.token, method: 'PATCH', body: { role: 'moderator' } })).status, 403);
  assert.equal((await api(`/api/users/${alice.user.id}`, { token: alice.token, method: 'PATCH', body: { role: 'moderator' } })).status, 400);
  const guest = (await api('/api/auth/guest', { method: 'POST', body: { displayName: 'Mo' } })).data;
  assert.equal((await api(`/api/users/${guest.user.id}`, { token: alice.token, method: 'PATCH', body: { role: 'moderator' } })).status, 400);

  // Bob is told at once, and can manage the library from then on.
  const sb = io(BASE, { auth: { token: bob.token }, transports: ['websocket'] });
  await once(sb, 'connect');
  const told = once(sb, 'session:updated');
  const made = await api(`/api/users/${bob.user.id}`, { token: alice.token, method: 'PATCH', body: { role: 'moderator' } });
  assert.equal(made.status, 200);
  assert.ok(made.data.user.isModerator && made.data.user.canManageLibrary);
  assert.ok((await told).user.isModerator);
  assert.ok((await api('/api/auth/me', { token: bob.token })).data.user.canManageLibrary);
  assert.ok((await api('/api/users', { token: alice.token })).data.items.find((u) => u.id === bob.user.id).isModerator);
  const f = await api('/api/folders', { token: bob.token, method: 'POST', body: { name: 'Mod made' } });
  assert.equal(f.status, 201);

  // Taking the role back locks him out again; then he gets it back for the tests below.
  assert.equal((await api(`/api/users/${bob.user.id}`, { token: alice.token, method: 'PATCH', body: { role: 'member' } })).status, 200);
  assert.equal((await api(`/api/folders/${f.data.item.id}`, { token: bob.token, method: 'DELETE' })).status, 403);
  assert.equal((await api(`/api/folders/${f.data.item.id}`, { token: alice.token, method: 'DELETE' })).status, 204);
  assert.equal((await api(`/api/users/${bob.user.id}`, { token: alice.token, method: 'PATCH', body: { role: 'moderator' } })).status, 200);
  sb.close();
});

test('resumable upload → automatic conversion → range streaming → subtitles', { timeout: 120000 }, async () => {
  // A short MKV with AC-3 audio: browsers cannot play AC-3, so the server must convert it.
  const src = path.join(DATA, 'sample.mkv');
  execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=24:duration=6', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=6', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'ac3', '-shortest', src]);
  const bytes = new Uint8Array(fs.readFileSync(src));

  const created = await api('/api/uploads', { token: bob.token, method: 'POST', body: { filename: 'My.Holiday.Movie.2024.1080p.mkv', size: bytes.length } });
  assert.equal(created.status, 201);
  const id = created.data.id;

  // send in two chunks, plus one deliberate wrong offset (must be refused)
  const half = Math.floor(bytes.length / 2);
  let r = await api(`/api/uploads/${id}`, { token: bob.token, method: 'PATCH', body: bytes.subarray(0, half), headers: { 'Upload-Offset': '0', 'Content-Type': 'application/octet-stream' } });
  assert.equal(r.data.received, half);
  r = await api(`/api/uploads/${id}`, { token: bob.token, method: 'PATCH', body: bytes.subarray(half), headers: { 'Upload-Offset': '0', 'Content-Type': 'application/octet-stream' } });
  assert.equal(r.status, 409);
  assert.equal((await api(`/api/uploads/${id}`, { token: bob.token })).data.received, half);
  r = await api(`/api/uploads/${id}`, { token: bob.token, method: 'PATCH', body: bytes.subarray(half), headers: { 'Upload-Offset': String(half), 'Content-Type': 'application/octet-stream' } });
  assert.equal(r.data.received, bytes.length);
  const mediaId = r.data.mediaId;
  assert.ok(mediaId);

  let item;
  for (let i = 0; i < 200; i++) {
    item = (await api(`/api/media/${mediaId}`, { token: alice.token })).data.item;
    if (item.status === 'ready' || item.status === 'failed') break;
    await sleep(250);
  }
  assert.equal(item.status, 'ready', item.error || '');
  assert.equal(item.title, 'My Holiday Movie (2024)');
  assert.ok(item.duration > 5);
  assert.equal(item.hasThumb, true);

  // range request (what seeking does)
  const range = await fetch(`${BASE}/api/media/${mediaId}/stream?token=${alice.token}`, { headers: { Range: 'bytes=100-199' } });
  assert.equal(range.status, 206);
  assert.equal((await range.arrayBuffer()).byteLength, 100);
  assert.equal((await fetch(`${BASE}/api/media/${mediaId}/stream`)).status, 401);

  // converted output is browser-safe: h264 + aac
  const probe = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_streams', path.join(DATA, 'media', 'library', fs.readdirSync(path.join(DATA, 'media', 'library'))[0], 'My Holiday Movie (2024).mp4')]));
  assert.deepEqual(probe.streams.map((s) => s.codec_name).sort(), ['aac', 'h264']);

  // subtitles: SRT is converted to WebVTT
  const sub = await api(`/api/media/${mediaId}/subtitles`, { token: bob.token, method: 'PUT', body: new TextEncoder().encode('1\n00:00:01,000 --> 00:00:03,000\nHello!\n'), headers: { 'Content-Type': 'text/plain' } });
  assert.equal(sub.data.item.hasSubtitles, true);
  const vtt = await (await fetch(`${BASE}/api/media/${mediaId}/subtitles?token=${alice.token}`)).text();
  assert.match(vtt, /^WEBVTT/);
  assert.match(vtt, /00:00:01\.000 --> 00:00:03\.000/);

  // library source can be loaded into a room
  const s = io(BASE, { auth: { token: alice.token }, transports: ['websocket'] });
  await once(s, 'connect');
  await emit(s, 'room:join', { roomId });
  const loaded = await emit(s, 'player:load', { source: { kind: 'library', mediaId } });
  assert.ok(loaded.ok);
  s.close();

  // only uploader/admin can delete; admin can
  assert.equal((await api(`/api/media/${mediaId}`, { token: alice.token, method: 'DELETE' })).status, 204);
});

test('folders: create, nest, move videos, delete keeps videos; inbox sub-folders', { timeout: 60000 }, async () => {
  const f1 = await api('/api/folders', { token: bob.token, method: 'POST', body: { name: 'Anime' } });
  assert.equal(f1.status, 201);
  const f2 = await api('/api/folders', { token: alice.token, method: 'POST', body: { name: 'Naruto', parentId: f1.data.item.id } });
  assert.equal(f2.data.item.parentId, f1.data.item.id);
  // a folder cannot be moved inside its own child
  assert.equal((await api(`/api/folders/${f1.data.item.id}`, { token: bob.token, method: 'PATCH', body: { parentId: f2.data.item.id } })).status, 400);
  // uploads can target a folder; unknown folders are refused
  assert.equal((await api('/api/uploads', { token: bob.token, method: 'POST', body: { filename: 'a.mp4', size: 10, folderId: 'nope' } })).status, 400);
  const up = await api('/api/uploads', { token: bob.token, method: 'POST', body: { filename: 'a.mp4', size: 10, folderId: f2.data.item.id } });
  assert.equal(up.status, 201);
  await api(`/api/uploads/${up.data.id}`, { token: bob.token, method: 'DELETE' });

  // Files dropped into inbox/Movies/Comedy/ land in the folder Movies › Comedy
  const src = path.join(DATA, 'clip.mp4');
  execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=24:duration=2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', src]);
  const inboxDir = path.join(DATA, 'inbox', 'Movies', 'Comedy');
  fs.mkdirSync(inboxDir, { recursive: true });
  fs.copyFileSync(src, path.join(inboxDir, 'Funny.Clip.mp4'));
  let media;
  for (let i = 0; i < 120 && !media; i++) {
    await sleep(500);
    media = (await api('/api/media', { token: alice.token })).data.items.find((m) => m.title === 'Funny Clip');
  }
  assert.ok(media, 'inbox file was imported');
  const folders = (await api('/api/folders', { token: bob.token })).data.items;
  const movies = folders.find((f) => f.name === 'Movies' && !f.parentId);
  const comedy = folders.find((f) => f.name === 'Comedy' && f.parentId === movies?.id);
  assert.ok(comedy);
  assert.equal(media.folderId, comedy.id);

  // move the video, then delete its folder: the video moves up, not away
  assert.equal((await api(`/api/media/${media.id}`, { token: bob.token, method: 'PATCH', body: { folderId: f2.data.item.id } })).status, 200);
  assert.equal((await api(`/api/folders/${f2.data.item.id}`, { token: bob.token, method: 'DELETE' })).status, 204);
  const after = (await api(`/api/media/${media.id}`, { token: bob.token })).data.item;
  assert.equal(after.folderId, f1.data.item.id);
});

test('guests sign in with just a name and can use every public room', async () => {
  assert.equal((await api(`/api/public/rooms/${roomId}`)).data.name, 'Movie night');
  assert.equal((await api('/api/public/rooms/nope')).status, 404);
  assert.equal((await api('/api/auth/guest', { method: 'POST', body: { displayName: '' } })).status, 400);
  assert.equal((await api('/api/auth/guest', { method: 'POST', body: { displayName: 'Sam', roomId: 'nope' } })).status, 404);
  // no room link needed
  const g = await api('/api/auth/guest', { method: 'POST', body: { displayName: 'Sam' } });
  assert.equal(g.status, 201);
  assert.equal(g.data.user.isGuest, true);
  assert.equal(g.data.room, null);
  const token = g.data.token;

  const other = await api('/api/rooms', { token: bob.token, method: 'POST', body: { name: 'Second' } });
  assert.equal(other.data.item.isPrivate, false, 'rooms are public by default');
  // read-only access to the library, every public room
  assert.equal((await api('/api/media', { token })).status, 200);
  assert.equal((await api('/api/folders', { token })).status, 200);
  const visible = (await api('/api/rooms', { token })).data.items.map((r) => r.id);
  assert.ok(visible.includes(roomId) && visible.includes(other.data.item.id));
  for (const [p, method, body] of [
    ['/api/uploads', 'POST', { filename: 'x.mp4', size: 1 }],
    ['/api/folders', 'POST', { name: 'x' }],
    ['/api/rooms', 'POST', { name: 'x' }],
    [`/api/rooms/${roomId}/invites`, 'POST', { userId: bob.user.id }],
  ]) {
    assert.equal((await api(p, { token, method, body })).status, 403, `${method} ${p}`);
  }
  // guests cannot sign in with a password
  assert.equal((await api('/api/auth/login', { method: 'POST', body: { username: g.data.user.username, password: '!guest' } })).status, 401);

  const s = io(BASE, { auth: { token }, transports: ['websocket'] });
  await once(s, 'connect');
  assert.ok((await emit(s, 'room:join', { roomId: other.data.item.id })).room);
  const joined = await emit(s, 'room:join', { roomId });
  assert.ok(joined.members.some((m) => m.isGuest && m.displayName === 'Sam'));
  // guests can still control playback with everyone
  assert.ok((await emit(s, 'player:load', { source: { kind: 'youtube', url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', title: 'x' } })).ok);
  s.close();
});

test('private rooms: only the creator, admins and invited people see and join them', async () => {
  const g = (await api('/api/auth/guest', { method: 'POST', body: { displayName: 'Kim' } })).data;
  const priv = (await api('/api/rooms', { token: bob.token, method: 'POST', body: { name: 'Bob only', isPrivate: true } })).data.item;
  assert.equal(priv.isPrivate, true);
  assert.equal(priv.canManage, true);
  const ids = async (t) => (await api('/api/rooms', { token: t })).data.items.map((r) => r.id);
  assert.ok((await ids(alice.token)).includes(priv.id), 'admins see every room');
  assert.ok(!(await ids(g.token)).includes(priv.id), 'hidden from people not invited');
  assert.equal((await api(`/api/rooms/${priv.id}`, { token: g.token })).data.item.canAccess, false);

  const sg = io(BASE, { auth: { token: g.token }, transports: ['websocket'] });
  const sb = io(BASE, { auth: { token: bob.token }, transports: ['websocket'] });
  await Promise.all([once(sg, 'connect'), once(sb, 'connect')]);
  const denied = await emit(sg, 'room:join', { roomId: priv.id });
  assert.equal(denied.code, 'private');
  assert.equal(denied.room.name, 'Bob only');

  // knocking reaches the people inside who can invite
  assert.ok((await emit(sb, 'room:join', { roomId: priv.id })).room.canInvite);
  const knock = once(sb, 'room:knock');
  assert.equal((await emit(sg, 'room:knock', { roomId: priv.id })).delivered, 1);
  assert.equal((await knock).user.displayName, 'Kim');

  // an invitation shows up at once and opens the door
  const invited = once(sg, 'room:invited');
  const listed = once(sg, 'rooms:list');
  assert.equal((await api(`/api/rooms/${priv.id}/invites`, { token: bob.token, method: 'POST', body: { userId: g.user.id } })).status, 201);
  assert.equal((await invited).room.name, 'Bob only');
  assert.ok((await listed).some((r) => r.id === priv.id && r.invited));
  assert.ok((await emit(sg, 'room:join', { roomId: priv.id })).room);
  assert.ok((await api(`/api/rooms/${priv.id}/invites`, { token: bob.token })).data.items.some((u) => u.id === g.user.id));

  // taking the invitation back takes them out of the room
  const lost = once(sg, 'room:access-lost');
  assert.equal((await api(`/api/rooms/${priv.id}/invites/${g.user.id}`, { token: alice.token, method: 'DELETE' })).status, 204);
  assert.equal((await lost).id, priv.id);
  assert.equal((await emit(sg, 'room:join', { roomId: priv.id })).code, 'private');

  // only the creator or an admin changes privacy; people inside keep their seat
  const pub = (await api('/api/rooms', { token: bob.token, method: 'POST', body: { name: 'Open' } })).data.item;
  assert.ok((await emit(sg, 'room:join', { roomId: pub.id })).room);
  assert.equal((await api(`/api/rooms/${pub.id}`, { token: g.token, method: 'PATCH', body: { isPrivate: true } })).status, 403);
  assert.equal((await api(`/api/rooms/${pub.id}`, { token: bob.token, method: 'PATCH', body: { isPrivate: true } })).data.item.isPrivate, true);
  assert.ok((await ids(g.token)).includes(pub.id), 'whoever was inside was invited');
  sg.close();
  sb.close();
});

test('everyone is listed with who is online; admins can remove people', async () => {
  const g = (await api('/api/auth/guest', { method: 'POST', body: { displayName: 'Lee' } })).data;
  const sg = io(BASE, { auth: { token: g.token }, transports: ['websocket'] });
  await once(sg, 'connect');
  const people = (await api('/api/users', { token: bob.token })).data.items;
  const lee = people.find((u) => u.id === g.user.id);
  assert.ok(lee && lee.isGuest && lee.online && lee.username === null);
  assert.ok(people.some((u) => u.displayName === 'Alice' && u.isAdmin));
  assert.ok(people.find((u) => u.id === bob.user.id).isYou);

  assert.equal((await api(`/api/users/${g.user.id}`, { token: bob.token, method: 'DELETE' })).status, 403);
  assert.equal((await api(`/api/users/${alice.user.id}`, { token: alice.token, method: 'DELETE' })).status, 400);
  const removed = once(sg, 'session:removed');
  assert.equal((await api(`/api/users/${g.user.id}`, { token: alice.token, method: 'DELETE' })).status, 204);
  await removed;
  assert.equal((await api('/api/rooms', { token: g.token })).status, 401, 'signed out at once');
  assert.ok(!(await api('/api/users', { token: bob.token })).data.items.some((u) => u.id === g.user.id));
  sg.close();
});

test('browser version and network info are served', async () => {
  const info = (await api('/api/info')).data;
  assert.equal(info.guests, true);
  assert.ok(Array.isArray(info.lanUrls));
  const page = await fetch(`${BASE}/join/${roomId}`);
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /<base href="\/" \/>/);
  assert.match(html, /js\/app\.js/);
  assert.equal((await fetch(`${BASE}/js/app.js`)).status, 200);
  assert.equal((await fetch(`${BASE}/styles.css`)).status, 200);
  assert.equal((await fetch(`${BASE}/node_modules/socket.io-client/dist/socket.io.esm.min.js`)).status, 200);
  assert.equal((await fetch(`${BASE}/api/nope`)).status, 404);
});

test('the Netflix helper downloads as a zip made for this site', async () => {
  const res = await fetch(`${BASE}/netflix-helper.zip`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'application/zip');
  const file = path.join(DATA, 'helper.zip');
  fs.writeFileSync(file, Buffer.from(await res.arrayBuffer()));
  execFileSync('unzip', ['-tq', file]); // throws on a broken archive
  const manifest = JSON.parse(execFileSync('unzip', ['-p', file, 'watchparty-netflix/manifest.json'], { encoding: 'utf8' }));
  const site = manifest.content_scripts.find((c) => c.js.includes('site.js'));
  assert.deepEqual(site.matches, ['*://127.0.0.1/*']);
  const list = execFileSync('unzip', ['-Z1', file], { encoding: 'utf8' });
  for (const name of ['background.js', 'netflix-page.js', 'netflix-relay.js', 'site.js', 'icon.png']) assert.match(list, new RegExp(`watchparty-netflix/${name}`));
});

test('video links: blocked addresses, relay through a viewer’s browser, streaming', { timeout: 60000 }, async () => {
  const sa = io(BASE, { auth: { token: alice.token }, transports: ['websocket'] });
  const sb = io(BASE, { auth: { token: bob.token }, transports: ['websocket'] });
  await Promise.all([once(sa, 'connect'), once(sb, 'connect')]);
  assert.match((await emit(sa, 'link:add', { url: 'http://127.0.0.1:9/movie.mkv' })).error, /not allowed/);
  assert.match((await emit(sa, 'link:add', { url: 'ftp://example.com/movie.mkv' })).error, /http/);

  // A movie only Alice's connection can reach (the name doesn't resolve for
  // the server): her browser relays the pieces the server asks for.
  const file = path.join(DATA, 'link-movie.mkv');
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=24:duration=20', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=20', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-g', '48', '-c:a', 'ac3', '-ac', '6', '-shortest', file]);
  const bytes = fs.readFileSync(file);
  const url = 'http://movies.invalid/Films/Test%20Movie%20(2020)%201080p.mkv';
  let reads = 0;
  sa.on('link:read', ({ url: u, start, end }, ack) => {
    reads++;
    if (u !== url) return ack({ error: 'unknown link' });
    ack({ status: 206, type: 'application/octet-stream', total: bytes.length, data: bytes.subarray(start, end + 1) });
  });
  assert.match((await emit(sb, 'link:add', { url })).error, /can’t open that link/, 'nobody can reach it yet');
  const res = await emit(sa, 'link:add', { url, canRelay: true });
  assert.ok(res.ok, res.error);
  assert.equal(res.item.title, 'Test Movie (2020)');
  assert.equal(res.item.link.relay, true);
  assert.equal(res.item.play.acodec, 'ac3');
  assert.ok(Math.abs(res.item.duration - 20) < 1);
  assert.ok(reads > 0);
  // Bob adds the same link: Alice's relay serves it.
  assert.equal((await emit(sb, 'link:add', { url })).item.id, res.item.id);
  // Not in the library list.
  assert.ok(!(await api('/api/media', { token: alice.token })).data.items.some((m) => m.id === res.item.id));
  // It streams: picture copied, sound made AAC; and plays as a room source.
  const live = await fetch(`${BASE}/api/media/${res.item.id}/live?mode=copy&start=5&abs=1`, { headers: { Authorization: `Bearer ${bob.token}` } });
  assert.equal(live.status, 200);
  const out = path.join(DATA, 'link-out.mp4');
  fs.writeFileSync(out, Buffer.from(await live.arrayBuffer()));
  const probed = execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_name', '-of', 'csv=p=0', out], { encoding: 'utf8' });
  assert.match(probed, /h264/);
  assert.match(probed, /aac/);
  const direct = await fetch(`${BASE}/api/media/${res.item.id}/stream`, { headers: { Authorization: `Bearer ${bob.token}`, Range: 'bytes=100-199' } });
  assert.equal(direct.status, 206);
  assert.deepEqual(Buffer.from(await direct.arrayBuffer()), bytes.subarray(100, 200));
  await emit(sa, 'room:join', { roomId });
  const st = once(sa, 'player:state');
  assert.ok((await emit(sa, 'player:load', { source: { kind: 'library', mediaId: res.item.id } })).ok);
  assert.equal((await st).source.link.relay, true);
  // Alice leaves: nobody can open it any more, so a new add is refused.
  sa.close();
  await sleep(200);
  assert.match((await emit(sb, 'link:add', { url })).error, /can’t open that link/);
  sb.close();
});
