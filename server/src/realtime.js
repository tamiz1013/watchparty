import express from 'express';
import crypto from 'node:crypto';
import { config } from './config.js';
import { db, newId, publicUser } from './db.js';
import { requireAuth, requireMember, verifyToken } from './auth.js';
import { getMediaById } from './routes/media.js';
import { mediaEvents } from './media/processor.js';

/*
 * Playback model
 * --------------
 * The server owns one clock per room: { paused, position, updatedAt }.
 * While playing, the true position is position + (now - updatedAt). Every
 * client estimates its offset to the server clock and continuously steers
 * its player toward that position, so a late joiner or a slow buffer
 * converges automatically instead of drifting.
 */

const SOURCE_KINDS = new Set(['library', 'netflix', 'youtube', 'ytmusic', 'web']);
const MAX_MESSAGE = 2000;

const rooms = new Map(); // roomId -> live room
let io;

const insertMessage = db.prepare('INSERT INTO messages (id, room_id, user_id, kind, body, created_at) VALUES (?, ?, ?, ?, ?, ?)');
const savePlayback = db.prepare('UPDATE rooms SET playback = ? WHERE id = ?');

function emptyState() {
  return { source: null, paused: true, position: 0, rate: 1, updatedAt: Date.now(), by: null, seq: 0 };
}

function currentPosition(state, now = Date.now()) {
  if (state.paused) return state.position;
  return state.position + ((now - state.updatedAt) / 1000) * state.rate;
}

function liveRoom(id) {
  let room = rooms.get(id);
  if (room) return room;
  const row = db.prepare('SELECT * FROM rooms WHERE id = ?').get(id);
  if (!row) return null;
  let state = emptyState();
  try {
    if (row.playback) state = { ...state, ...JSON.parse(row.playback), paused: true };
  } catch {
    /* ignore corrupt state */
  }
  room = { id: row.id, name: row.name, createdBy: row.created_by, state, members: new Map(), voice: new Set() };
  rooms.set(id, room);
  return room;
}

function persist(room) {
  const snapshot = { ...room.state, position: currentPosition(room.state), updatedAt: Date.now() };
  savePlayback.run(JSON.stringify(snapshot), room.id);
}

function memberList(room) {
  const byUser = new Map();
  for (const [socketId, m] of room.members) {
    // One entry per person even if they have two windows open.
    if (!byUser.has(m.user.id) || room.voice.has(socketId)) {
      byUser.set(m.user.id, { socketId, ...m.user, inVoice: room.voice.has(socketId), voice: m.voice, status: m.status });
    }
  }
  return [...byUser.values()];
}

function broadcastMembers(room) {
  io.to(`room:${room.id}`).emit('room:members', memberList(room));
}

export function onlineCounts() {
  const counts = {};
  for (const room of rooms.values()) counts[room.id] = new Set([...room.members.values()].map((m) => m.user.id)).size;
  return counts;
}

function roomSummary(row) {
  const live = rooms.get(row.id);
  const people = live ? [...new Map([...live.members.values()].map((m) => [m.user.id, m.user])).values()] : [];
  return {
    id: row.id,
    name: row.name,
    createdBy: row.created_by,
    createdAt: row.created_at,
    online: people.length,
    people: people.slice(0, 6).map((u) => ({ id: u.id, displayName: u.displayName, color: u.color })),
    nowPlaying: live?.state.source?.title || null,
  };
}

function broadcastRooms() {
  const list = db.prepare('SELECT * FROM rooms ORDER BY created_at ASC').all().map(roomSummary);
  // Guests only ever see their own room, so the full list goes to members.
  io.to('members').emit('rooms:list', list);
}

function systemMessage(room, body) {
  const msg = { id: newId(), roomId: room.id, kind: 'system', body, createdAt: Date.now(), user: null };
  insertMessage.run(msg.id, room.id, null, 'system', body, msg.createdAt);
  io.to(`room:${room.id}`).emit('chat:message', msg);
}

function emitState(room) {
  io.to(`room:${room.id}`).emit('player:state', { ...room.state, serverTime: Date.now() });
}

function sanitizeSource(src) {
  if (!src || !SOURCE_KINDS.has(src.kind)) return null;
  const out = { kind: src.kind, title: String(src.title || '').slice(0, 200) };
  if (src.kind === 'library') {
    const media = getMediaById(String(src.mediaId || ''));
    if (!media || media.status !== 'ready') return null;
    out.mediaId = media.id;
    out.title = media.title;
    out.duration = media.duration;
    out.hasSubtitles = media.hasSubtitles;
    out.shared = media.shared;
    out.play = media.play;
  } else {
    let url;
    try {
      url = new URL(String(src.url));
    } catch {
      return null;
    }
    if (!['https:', 'http:'].includes(url.protocol)) return null;
    out.url = url.toString();
    if (!out.title) out.title = url.hostname;
  }
  return out;
}

// ---------------------------------------------------------------- REST
export const roomsRouter = express.Router();
roomsRouter.use(requireAuth);

function visibleRooms(user) {
  if (user.is_guest || user.isGuest) {
    const row = db.prepare('SELECT * FROM rooms WHERE id = ?').get(user.guest_room || user.guestRoom || '');
    return row ? [roomSummary(row)] : [];
  }
  return db.prepare('SELECT * FROM rooms ORDER BY created_at ASC').all().map(roomSummary);
}

roomsRouter.get('/', (req, res) => {
  res.json({ items: visibleRooms(req.user) });
});

roomsRouter.post('/', requireMember, (req, res) => {
  const name = String(req.body?.name || '').trim().slice(0, 48);
  if (!name) return res.status(400).json({ error: 'Give the room a name' });
  const row = { id: newId(6), name, created_by: req.user.id, created_at: Date.now() };
  db.prepare('INSERT INTO rooms (id, name, created_by, created_at) VALUES (@id, @name, @created_by, @created_at)').run(row);
  broadcastRooms();
  res.status(201).json({ item: roomSummary(row) });
});

roomsRouter.delete('/:id', requireMember, (req, res) => {
  const row = db.prepare('SELECT * FROM rooms WHERE id = ?').get(req.params.id);
  if (!row) return res.status(404).json({ error: 'Not found' });
  if (!req.user.is_admin && row.created_by !== req.user.id) return res.status(403).json({ error: 'Only the creator or an admin can delete a room' });
  db.prepare('DELETE FROM rooms WHERE id = ?').run(row.id);
  io.to(`room:${row.id}`).emit('room:deleted', { id: row.id });
  io.in(`room:${row.id}`).socketsLeave(`room:${row.id}`);
  rooms.delete(row.id);
  broadcastRooms();
  res.status(204).end();
});

/** Short-lived TURN credentials (coturn "use-auth-secret" REST scheme). */
export function iceServers(userId) {
  const servers = [{ urls: config.stunUrls }];
  if (config.turnUrls.length && config.turnSecret) {
    const username = `${Math.floor(Date.now() / 1000) + config.turnTtlSeconds}:${userId}`;
    const credential = crypto.createHmac('sha1', config.turnSecret).update(username).digest('base64');
    servers.push({ urls: config.turnUrls, username, credential });
  }
  return servers;
}

// ---------------------------------------------------------------- Socket.IO
export function attachRealtime(server) {
  io = server;

  io.use((socket, next) => {
    const user = verifyToken(socket.handshake.auth?.token);
    if (!user) return next(new Error('unauthorized'));
    socket.data.user = publicUser(user);
    next();
  });

  mediaEvents.on('changed', (id) => io.emit('media:updated', getMediaById(id)));
  mediaEvents.on('deleted', (id) => io.emit('media:deleted', { id }));
  mediaEvents.on('folders', () => io.emit('folders:updated'));

  io.on('connection', (socket) => {
    const user = socket.data.user;
    let room = null;
    if (!user.isGuest) socket.join('members');

    const leaveRoom = () => {
      if (!room) return;
      const r = room;
      room = null;
      socket.leave(`room:${r.id}`);
      r.members.delete(socket.id);
      if (r.voice.delete(socket.id)) io.to(`room:${r.id}`).emit('voice:peer-left', { peerId: socket.id });
      const stillHere = [...r.members.values()].some((m) => m.user.id === user.id);
      if (!stillHere) systemMessage(r, `${user.displayName} left`);
      if (r.members.size === 0 && !r.state.paused) {
        // Nobody is watching: freeze the clock where it is.
        r.state = { ...r.state, position: currentPosition(r.state), paused: true, updatedAt: Date.now(), seq: r.state.seq + 1 };
      }
      persist(r);
      broadcastMembers(r);
      broadcastRooms();
    };

    socket.on('time:ping', (clientTime, ack) => {
      if (typeof ack === 'function') ack({ clientTime, serverTime: Date.now() });
    });

    socket.on('rooms:list', (ack) => {
      if (typeof ack === 'function') ack(visibleRooms(user));
    });

    socket.on('room:join', ({ roomId } = {}, ack) => {
      const target = liveRoom(String(roomId || ''));
      if (!target) return ack?.({ error: 'Room not found' });
      if (user.isGuest && target.id !== user.guestRoom) return ack?.({ error: 'Guests can only join the room they were invited to' });
      if (room?.id !== target.id) leaveRoom();
      room = target;
      socket.join(`room:${room.id}`);
      const alreadyHere = [...room.members.values()].some((m) => m.user.id === user.id);
      room.members.set(socket.id, { user, voice: { muted: false, speaking: false }, status: null });
      if (!alreadyHere) systemMessage(room, `${user.displayName} joined`);

      const messages = db
        .prepare(
          `SELECT m.*, u.display_name, u.color FROM messages m LEFT JOIN users u ON u.id = m.user_id
           WHERE m.room_id = ? ORDER BY m.created_at DESC LIMIT 150`
        )
        .all(room.id)
        .reverse()
        .map((m) => ({
          id: m.id,
          roomId: m.room_id,
          kind: m.kind,
          body: m.body,
          createdAt: m.created_at,
          user: m.user_id ? { id: m.user_id, displayName: m.display_name, color: m.color } : null,
        }));

      ack?.({
        room: { id: room.id, name: room.name, createdBy: room.createdBy },
        state: { ...room.state, serverTime: Date.now() },
        members: memberList(room),
        messages,
        iceServers: iceServers(user.id),
        selfSocketId: socket.id,
      });
      broadcastMembers(room);
      broadcastRooms();
    });

    socket.on('room:leave', (ack) => {
      leaveRoom();
      ack?.({ ok: true });
    });

    // ---- chat
    socket.on('chat:send', ({ body } = {}, ack) => {
      if (!room) return ack?.({ error: 'Join a room first' });
      const text = String(body || '').trim().slice(0, MAX_MESSAGE);
      if (!text) return ack?.({ error: 'Empty message' });
      const msg = { id: newId(), roomId: room.id, kind: 'text', body: text, createdAt: Date.now(), user: { id: user.id, displayName: user.displayName, color: user.color } };
      insertMessage.run(msg.id, room.id, user.id, 'text', text, msg.createdAt);
      io.to(`room:${room.id}`).emit('chat:message', msg);
      ack?.({ ok: true });
    });

    socket.on('chat:typing', () => {
      if (room) socket.to(`room:${room.id}`).emit('chat:typing', { userId: user.id, displayName: user.displayName });
    });

    socket.on('reaction', ({ emoji } = {}) => {
      if (!room) return;
      const e = String(emoji || '').slice(0, 8);
      if (e) io.to(`room:${room.id}`).emit('reaction', { emoji: e, user: { id: user.id, displayName: user.displayName, color: user.color } });
    });

    // ---- playback
    socket.on('player:load', ({ source } = {}, ack) => {
      if (!room) return ack?.({ error: 'Join a room first' });
      const clean = sanitizeSource(source);
      if (!clean) return ack?.({ error: 'That source cannot be played' });
      const same = room.state.source && room.state.source.kind === clean.kind && (room.state.source.url || room.state.source.mediaId) === (clean.url || clean.mediaId);
      if (same) return ack?.({ ok: true, unchanged: true });
      room.state = {
        source: clean,
        paused: source?.autoplay === true ? false : true,
        position: Number.isFinite(source?.position) ? Math.max(0, source.position) : 0,
        rate: 1,
        updatedAt: Date.now(),
        by: { id: user.id, displayName: user.displayName },
        seq: room.state.seq + 1,
      };
      persist(room);
      emitState(room);
      systemMessage(room, `${user.displayName} put on ${clean.title}`);
      broadcastRooms();
      ack?.({ ok: true });
    });

    socket.on('player:action', ({ type, position } = {}, ack) => {
      if (!room?.state.source) return ack?.({ error: 'Nothing is playing' });
      const now = Date.now();
      const pos = Number.isFinite(position) ? Math.max(0, position) : currentPosition(room.state, now);
      const prev = room.state;
      if (type === 'play') room.state = { ...prev, paused: false, position: pos, updatedAt: now };
      else if (type === 'pause') room.state = { ...prev, paused: true, position: pos, updatedAt: now };
      else if (type === 'seek') room.state = { ...prev, position: pos, updatedAt: now };
      else return ack?.({ error: 'Unknown action' });
      room.state.by = { id: user.id, displayName: user.displayName };
      room.state.seq = prev.seq + 1;
      persist(room);
      emitState(room);
      ack?.({ ok: true });
    });

    socket.on('player:status', (status = {}) => {
      if (!room) return;
      const m = room.members.get(socket.id);
      if (!m) return;
      m.status = {
        position: Number(status.position) || 0,
        buffering: !!status.buffering,
        ad: !!status.ad,
        drift: Number.isFinite(status.drift) ? Math.round(status.drift * 10) / 10 : null,
        at: Date.now(),
      };
      socket.to(`room:${room.id}`).emit('member:status', { socketId: socket.id, userId: user.id, status: m.status });
    });

    socket.on('player:request-state', (ack) => {
      if (room) ack?.({ ...room.state, serverTime: Date.now() });
    });

    // ---- voice (WebRTC mesh signalling)
    socket.on('voice:join', (ack) => {
      if (!room) return ack?.({ error: 'Join a room first' });
      const peers = [...room.voice].filter((id) => id !== socket.id).map((id) => ({ peerId: id, user: room.members.get(id)?.user }));
      room.voice.add(socket.id);
      socket.to(`room:${room.id}`).emit('voice:peer-joined', { peerId: socket.id, user });
      ack?.({ peers, iceServers: iceServers(user.id) });
      broadcastMembers(room);
    });

    socket.on('voice:leave', () => {
      if (!room || !room.voice.delete(socket.id)) return;
      io.to(`room:${room.id}`).emit('voice:peer-left', { peerId: socket.id });
      broadcastMembers(room);
    });

    socket.on('voice:state', ({ muted, speaking } = {}) => {
      if (!room) return;
      const m = room.members.get(socket.id);
      if (!m) return;
      m.voice = { muted: !!muted, speaking: !!speaking };
      io.to(`room:${room.id}`).emit('voice:state', { socketId: socket.id, userId: user.id, ...m.voice });
    });

    socket.on('rtc:signal', ({ to, data } = {}) => {
      if (!room || !room.voice.has(socket.id) || !room.voice.has(to)) return;
      io.to(to).emit('rtc:signal', { from: socket.id, data });
    });

    socket.on('disconnect', leaveRoom);
  });

  setInterval(() => {
    for (const room of rooms.values()) if (!room.state.paused) persist(room);
  }, 15000).unref();
}
