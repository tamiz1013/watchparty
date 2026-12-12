import express from 'express';
import crypto from 'node:crypto';
import { config } from './config.js';
import { db, newId, publicUser } from './db.js';
import { requireAuth, requireMember, verifyToken } from './auth.js';
import { getMediaById } from './routes/media.js';
import { mediaEvents } from './media/processor.js';
import { addLink, dropRelayer, offerRelay } from './media/links.js';

/*
 * Playback model
 * --------------
 * The server owns one clock per room: { paused, position, updatedAt }.
 * While playing, the true position is position + (now - updatedAt). Every
 * client estimates its offset to the server clock and continuously steers
 * its player toward that position, so a late joiner or a slow buffer
 * converges automatically instead of drifting.
 */

const SOURCE_KINDS = new Set(['library', 'youtube', 'ytmusic', 'netflix']);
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
  room = { id: row.id, name: row.name, createdBy: row.created_by, isPrivate: !!row.is_private, state, members: new Map(), voice: new Set() };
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

// ---------------------------------------------------------------- access
/*
 * Public rooms are open to everyone signed in, guests included. Private rooms
 * are open to their creator, admins and the people invited to them.
 */
const viewer = (u) => ({ id: u.id, isAdmin: !!(u.isAdmin ?? u.is_admin), isGuest: !!(u.isGuest ?? u.is_guest) });
const getRoomRow = db.prepare('SELECT r.*, u.display_name AS creator_name FROM rooms r LEFT JOIN users u ON u.id = r.created_by WHERE r.id = ?');
const allRoomRows = db.prepare('SELECT r.*, u.display_name AS creator_name FROM rooms r LEFT JOIN users u ON u.id = r.created_by ORDER BY r.created_at ASC');
const invitesOf = db.prepare('SELECT room_id FROM room_invites WHERE user_id = ?');
const isInvitedStmt = db.prepare('SELECT 1 FROM room_invites WHERE room_id = ? AND user_id = ?');
const addInvite = db.prepare('INSERT OR IGNORE INTO room_invites (room_id, user_id, invited_by, created_at) VALUES (?, ?, ?, ?)');

function canAccess(user, row, invited) {
  if (!row) return false;
  const u = viewer(user);
  if (!row.is_private || u.isAdmin || row.created_by === u.id) return true;
  return invited ? invited.has(row.id) : !!isInvitedStmt.get(row.id, u.id);
}
/** Creator or admin: rename, change privacy, remove invitations, delete. */
function canManage(user, row) {
  const u = viewer(user);
  return !!row && !u.isGuest && (u.isAdmin || row.created_by === u.id);
}
/** Any full member who can get in may invite others. */
function canInvite(user, row) {
  return !viewer(user).isGuest && canAccess(user, row);
}

function savedSource(row) {
  try {
    return row.playback ? JSON.parse(row.playback).source || null : null;
  } catch {
    return null;
  }
}
function coverOf(src) {
  if (!src) return { lastPlayed: null, coverMediaId: null, sourceKind: null };
  let coverUrl = null;
  if (src.kind !== 'library' && src.url) {
    try {
      const u = new URL(src.url);
      const id = u.hostname.endsWith('youtu.be') ? u.pathname.slice(1) : u.searchParams.get('v') || (u.pathname.match(/\/(?:shorts|embed|live)\/([\w-]{6,})/) || [])[1];
      if (id && /^[\w-]{6,20}$/.test(id)) coverUrl = `https://i.ytimg.com/vi/${id}/hqdefault.jpg`;
    } catch {
      /* no cover */
    }
  }
  return { lastPlayed: src.title || null, coverMediaId: src.kind === 'library' ? src.mediaId || null : null, coverUrl, sourceKind: src.kind || null };
}

function roomSummary(row, user, invited) {
  const live = rooms.get(row.id);
  const people = live ? [...new Map([...live.members.values()].map((m) => [m.user.id, m.user])).values()] : [];
  const out = {
    id: row.id,
    name: row.name,
    createdBy: row.created_by,
    creatorName: row.creator_name || null,
    createdAt: row.created_at,
    isPrivate: !!row.is_private,
    online: people.length,
    people: people.slice(0, 6).map((u) => ({ id: u.id, displayName: u.displayName, color: u.color })),
    nowPlaying: live?.state.source?.title || null,
    // What it shows on its card: what is (or was last) playing.
    ...coverOf(live?.state.source || savedSource(row)),
  };
  if (user) {
    const u = viewer(user);
    out.invited = row.created_by !== u.id && (invited ? invited.has(row.id) : !!isInvitedStmt.get(row.id, u.id));
    out.canManage = canManage(user, row);
    out.canInvite = canInvite(user, row);
  }
  return out;
}

function visibleRooms(user) {
  const invited = new Set(invitesOf.all(user.id).map((r) => r.room_id));
  return allRoomRows
    .all()
    .filter((row) => canAccess(user, row, invited))
    .map((row) => roomSummary(row, user, invited));
}

// Room lists differ per person (private rooms), so each socket gets its own.
// Bursts of changes are folded into one update.
let roomsTimer = null;
function broadcastRooms() {
  if (roomsTimer || !io) return;
  roomsTimer = setTimeout(() => {
    roomsTimer = null;
    const perUser = new Map();
    for (const socket of io.sockets.sockets.values()) {
      const u = socket.data.user;
      if (!perUser.has(u.id)) perUser.set(u.id, visibleRooms(u));
      socket.emit('rooms:list', perUser.get(u.id));
    }
  }, 50);
}

// ---------------------------------------------------------------- presence
const sockets = new Map(); // userId -> Set<socket>
const touchUser = db.prepare('UPDATE users SET last_seen = ? WHERE id = ?');
let usersTimer = null;
function usersChanged() {
  if (usersTimer || !io) return;
  usersTimer = setTimeout(() => {
    usersTimer = null;
    io.emit('users:changed');
  }, 300);
}
function socketsOf(userId) {
  return [...(sockets.get(userId) || [])];
}
/** Take everyone out of a room who can no longer get in. */
function enforceAccess(roomId, reason) {
  const row = getRoomRow.get(roomId);
  for (const socket of io.sockets.sockets.values()) {
    if (socket.data.roomId !== roomId) continue;
    if (row && canAccess(socket.data.user, row)) continue;
    socket.data.leaveRoom?.();
    socket.emit('room:access-lost', { id: roomId, reason });
  }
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
    if (media.link) out.link = { url: media.link.url, relay: media.link.relay };
  } else {
    let url;
    try {
      url = new URL(String(src.url));
    } catch {
      return null;
    }
    if (!['https:', 'http:'].includes(url.protocol)) return null;
    out.url = url.toString();
    if (src.kind === 'netflix') {
      // Netflix plays in each viewer's own Netflix tab: only its watch page
      // (or "browsing Netflix") makes sense as a room source.
      if (!/(^|\.)netflix\.com$/.test(url.hostname)) return null;
      const id = url.pathname.match(/^\/watch\/(\d+)/)?.[1];
      out.url = id ? `https://www.netflix.com/watch/${id}` : 'https://www.netflix.com/browse';
      if (!out.title) out.title = 'Netflix';
    }
    if (!out.title) out.title = url.hostname;
  }
  return out;
}

// ---------------------------------------------------------------- REST
export const roomsRouter = express.Router();
roomsRouter.use(requireAuth);

roomsRouter.get('/', (req, res) => {
  res.json({ items: visibleRooms(req.user) });
});

/** A room's name and privacy, even when you can't get in (for "ask to join"). */
roomsRouter.get('/:id', (req, res) => {
  const row = getRoomRow.get(req.params.id);
  if (!row) return res.status(404).json({ error: 'That room does not exist (it may have been deleted)' });
  if (!canAccess(req.user, row)) return res.json({ item: { id: row.id, name: row.name, isPrivate: true, canAccess: false, creatorName: row.creator_name || null } });
  res.json({ item: { ...roomSummary(row, req.user), canAccess: true } });
});

roomsRouter.post('/', requireMember, (req, res) => {
  const name = String(req.body?.name || '').trim().slice(0, 48);
  if (!name) return res.status(400).json({ error: 'Give the room a name' });
  const row = { id: newId(6), name, created_by: req.user.id, created_at: Date.now(), is_private: req.body?.isPrivate === true ? 1 : 0 };
  db.prepare('INSERT INTO rooms (id, name, created_by, created_at, is_private) VALUES (@id, @name, @created_by, @created_at, @is_private)').run(row);
  broadcastRooms();
  res.status(201).json({ item: roomSummary(getRoomRow.get(row.id), req.user) });
});

roomsRouter.patch('/:id', requireMember, (req, res) => {
  const row = getRoomRow.get(req.params.id);
  if (!row) return res.status(404).json({ error: 'Not found' });
  if (!canManage(req.user, row)) return res.status(403).json({ error: 'Only the room creator or an admin can change this room' });
  const live = rooms.get(row.id);
  if (req.body?.name !== undefined) {
    const name = String(req.body.name).trim().slice(0, 48);
    if (!name) return res.status(400).json({ error: 'Give the room a name' });
    db.prepare('UPDATE rooms SET name = ? WHERE id = ?').run(name, row.id);
    if (live) live.name = name;
  }
  if (typeof req.body?.isPrivate === 'boolean') {
    const priv = req.body.isPrivate;
    db.prepare('UPDATE rooms SET is_private = ? WHERE id = ?').run(priv ? 1 : 0, row.id);
    if (live) {
      live.isPrivate = priv;
      // Whoever is watching when the room goes private keeps their seat.
      if (priv) for (const m of live.members.values()) addInvite.run(row.id, m.user.id, req.user.id, Date.now());
      if (row.is_private !== (priv ? 1 : 0)) systemMessage(live, `${req.user.display_name} made the room ${priv ? 'private (invite only)' : 'public'}`);
    }
  }
  const fresh = getRoomRow.get(row.id);
  io.to(`room:${row.id}`).emit('room:updated', { id: row.id, name: fresh.name, isPrivate: !!fresh.is_private });
  broadcastRooms();
  res.json({ item: roomSummary(fresh, req.user) });
});

roomsRouter.delete('/:id', requireMember, (req, res) => {
  const row = getRoomRow.get(req.params.id);
  if (!row) return res.status(404).json({ error: 'Not found' });
  if (!canManage(req.user, row)) return res.status(403).json({ error: 'Only the creator or an admin can delete a room' });
  db.prepare('DELETE FROM rooms WHERE id = ?').run(row.id);
  io.to(`room:${row.id}`).emit('room:deleted', { id: row.id });
  for (const socket of io.sockets.sockets.values()) if (socket.data.roomId === row.id) socket.data.leaveRoom?.({ silent: true });
  rooms.delete(row.id);
  broadcastRooms();
  res.status(204).end();
});

// ---- invitations
roomsRouter.get('/:id/invites', (req, res) => {
  const row = getRoomRow.get(req.params.id);
  if (!row || !canAccess(req.user, row)) return res.status(404).json({ error: 'Not found' });
  const items = db
    .prepare(
      `SELECT u.*, i.created_at AS invited_at FROM room_invites i JOIN users u ON u.id = i.user_id
       WHERE i.room_id = ? ORDER BY i.created_at ASC`
    )
    .all(row.id)
    .map((u) => ({ ...publicUser(u), invitedAt: u.invited_at }));
  res.json({ items });
});

roomsRouter.post('/:id/invites', requireMember, (req, res) => {
  const row = getRoomRow.get(req.params.id);
  if (!row || !canAccess(req.user, row)) return res.status(404).json({ error: 'Not found' });
  if (!canInvite(req.user, row)) return res.status(403).json({ error: 'You cannot invite people to this room' });
  const target = db.prepare('SELECT * FROM users WHERE id = ?').get(String(req.body?.userId || ''));
  if (!target) return res.status(404).json({ error: 'That person no longer exists' });
  if (target.id === req.user.id) return res.status(400).json({ error: 'You are already in' });
  addInvite.run(row.id, target.id, req.user.id, Date.now());
  const summary = (u) => roomSummary(row, u);
  for (const socket of socketsOf(target.id)) {
    socket.emit('room:invited', { room: summary(socket.data.user), by: { id: req.user.id, displayName: req.user.display_name, color: req.user.color } });
  }
  broadcastRooms();
  res.status(201).json({ ok: true, online: socketsOf(target.id).length > 0 });
});

roomsRouter.delete('/:id/invites/:userId', (req, res) => {
  const row = getRoomRow.get(req.params.id);
  if (!row) return res.status(404).json({ error: 'Not found' });
  const self = req.params.userId === req.user.id;
  if (!self && !canManage(req.user, row)) return res.status(403).json({ error: 'Only the room creator or an admin can take back an invitation' });
  db.prepare('DELETE FROM room_invites WHERE room_id = ? AND user_id = ?').run(row.id, req.params.userId);
  if (row.is_private) enforceAccess(row.id, self ? 'You left this private room' : 'Your invitation to this room was taken back');
  broadcastRooms();
  res.status(204).end();
});

// ---------------------------------------------------------------- people
export const usersRouter = express.Router();
usersRouter.use(requireAuth);

/** Everyone with an account here, guests included, and who is online where. */
usersRouter.get('/', (req, res) => {
  const me = req.user;
  const invited = new Set(invitesOf.all(me.id).map((r) => r.room_id));
  const roomRows = new Map(allRoomRows.all().map((r) => [r.id, r]));
  const where = new Map(); // userId -> room the viewer may see
  for (const socket of io.sockets.sockets.values()) {
    const row = socket.data.roomId && roomRows.get(socket.data.roomId);
    if (row && canAccess(me, row, invited) && !where.has(socket.data.user.id)) where.set(socket.data.user.id, { id: row.id, name: row.name });
  }
  const items = db
    .prepare('SELECT * FROM users ORDER BY is_guest ASC, display_name COLLATE NOCASE ASC')
    .all()
    .map((u) => ({
      id: u.id,
      displayName: u.display_name,
      username: u.is_guest ? null : u.username,
      color: u.color,
      isAdmin: !!u.is_admin,
      isModerator: !u.is_admin && !u.is_guest && !!u.is_moderator,
      isGuest: !!u.is_guest,
      online: sockets.has(u.id),
      room: where.get(u.id) || null,
      lastSeen: sockets.has(u.id) ? Date.now() : u.last_seen || null,
      createdAt: u.created_at,
      isYou: u.id === me.id,
    }));
  res.json({ items });
});

/**
 * Admins appoint moderators (and take the role back). Moderators look after
 * the library: upload, rename, move and delete videos and folders.
 */
usersRouter.patch('/:id', requireMember, (req, res) => {
  if (!req.user.is_admin) return res.status(403).json({ error: 'Only an admin can change roles' });
  const role = req.body?.role;
  if (!['moderator', 'member'].includes(role)) return res.status(400).json({ error: 'Role must be moderator or member' });
  const target = db.prepare('SELECT * FROM users WHERE id = ?').get(req.params.id);
  if (!target) return res.status(404).json({ error: 'Not found' });
  if (target.is_guest) return res.status(400).json({ error: 'Guests cannot be moderators. They need a full account first.' });
  if (target.is_admin) return res.status(400).json({ error: 'Admins can already manage the library' });
  db.prepare('UPDATE users SET is_moderator = ? WHERE id = ?').run(role === 'moderator' ? 1 : 0, target.id);
  const user = publicUser(db.prepare('SELECT * FROM users WHERE id = ?').get(target.id));
  for (const socket of socketsOf(target.id)) {
    socket.data.user = user;
    socket.emit('session:updated', { user, by: req.user.display_name });
  }
  usersChanged();
  res.json({ user });
});

/** Admins can remove anyone else: the account goes and they are signed out at once. */
usersRouter.delete('/:id', requireMember, (req, res) => {
  if (!req.user.is_admin) return res.status(403).json({ error: 'Only an admin can remove people' });
  if (req.params.id === req.user.id) return res.status(400).json({ error: 'You cannot remove yourself' });
  const target = db.prepare('SELECT * FROM users WHERE id = ?').get(req.params.id);
  if (!target) return res.status(404).json({ error: 'Not found' });
  db.prepare('DELETE FROM users WHERE id = ?').run(target.id);
  for (const socket of socketsOf(target.id)) {
    socket.emit('session:removed', { by: req.user.display_name });
    socket.disconnect(true);
  }
  usersChanged();
  broadcastRooms();
  res.status(204).end();
});

/** Guests who have not been back for 30 days are tidied away. */
function pruneGuests() {
  const cutoff = Date.now() - 30 * 86400e3;
  const stale = db.prepare('SELECT id FROM users WHERE is_guest = 1 AND COALESCE(last_seen, created_at) < ?').all(cutoff);
  const del = db.prepare('DELETE FROM users WHERE id = ?');
  for (const { id } of stale) if (!sockets.has(id)) del.run(id);
}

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

// ---------------------------------------------------------------- sync check
/*
 * Every 15 seconds the server compares where each viewer says they are with
 * the room clock. If anyone is off (a phone that stalled, a tab that was in
 * the background, a slow connection), everyone gets the room state again and
 * jumps straight to the right spot.
 */
export const SYNC_CHECK_MS = Number(process.env.SYNC_CHECK_MS) || 15000;
/** Members whose last report puts them away from the room clock. */
function outOfSync(room, now) {
  const src = room.state.source;
  const expected = currentPosition(room.state, now);
  const tolerance = room.state.paused ? 1 : src.kind === 'library' ? 2 : 3;
  const off = [];
  for (const [socketId, m] of room.members) {
    const st = m.status;
    // No fresh report, an ad, or still loading: their own player is handling it.
    if (!st || now - st.at > 10000 || st.ad || st.buffering) continue;
    const pos = room.state.paused ? st.position : st.position + ((now - st.at) / 1000) * (room.state.rate || 1);
    if (Math.abs(pos - expected) > tolerance) off.push({ socketId, name: m.user.displayName, off: Math.round((pos - expected) * 10) / 10 });
  }
  return off;
}

export function checkSync(now = Date.now()) {
  for (const room of rooms.values()) {
    if (!room.state.source || !room.members.size) continue;
    const off = outOfSync(room, now);
    if (!off.length) continue;
    io.to(`room:${room.id}`).emit('player:resync', { ...room.state, serverTime: now, outOfSync: off.map((o) => ({ name: o.name, off: o.off })) });
  }
}

// ---------------------------------------------------------------- Socket.IO
export function attachRealtime(server) {
  io = server;
  setInterval(() => checkSync(), SYNC_CHECK_MS).unref();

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
    if (!sockets.has(user.id)) sockets.set(user.id, new Set());
    sockets.get(user.id).add(socket);
    touchUser.run(Date.now(), user.id);
    usersChanged();

    const leaveRoom = ({ silent = false } = {}) => {
      if (!room) return;
      const r = room;
      room = null;
      socket.data.roomId = null;
      socket.leave(`room:${r.id}`);
      r.members.delete(socket.id);
      if (r.voice.delete(socket.id)) io.to(`room:${r.id}`).emit('voice:peer-left', { peerId: socket.id });
      usersChanged();
      if (silent) return;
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

    socket.data.leaveRoom = leaveRoom;

    socket.on('room:join', ({ roomId } = {}, ack) => {
      const row = getRoomRow.get(String(roomId || ''));
      if (!row) return ack?.({ error: 'That room does not exist (it may have been deleted)', code: 'not_found' });
      if (!canAccess(user, row)) return ack?.({ error: 'This room is private. Ask to join, or ask someone inside to invite you.', code: 'private', room: { id: row.id, name: row.name } });
      const target = liveRoom(row.id);
      if (room?.id !== target.id) leaveRoom();
      room = target;
      socket.data.roomId = room.id;
      socket.join(`room:${room.id}`);
      usersChanged();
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
          user: m.user_id ? { id: m.user_id, displayName: m.display_name, color: m.color } : m.kind === 'text' ? { id: null, displayName: 'Removed user', color: '#6b7280' } : null,
        }));

      ack?.({
        room: { id: room.id, name: room.name, createdBy: room.createdBy, isPrivate: !!row.is_private, canManage: canManage(user, row), canInvite: canInvite(user, row) },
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

    // Someone outside a private room asks to come in; the people inside who
    // can invite see a "let in" prompt.
    const knocks = new Map(); // roomId -> last knock time
    socket.on('room:knock', ({ roomId } = {}, ack) => {
      const row = getRoomRow.get(String(roomId || ''));
      if (!row) return ack?.({ error: 'That room does not exist' });
      if (canAccess(user, row)) return ack?.({ ok: true, allowed: true });
      if (Date.now() - (knocks.get(row.id) || 0) < 20000) return ack?.({ ok: true, waiting: true });
      knocks.set(row.id, Date.now());
      const hosts = [...io.sockets.sockets.values()].filter((s) => s.data.roomId === row.id && canInvite(s.data.user, row));
      for (const s of hosts) s.emit('room:knock', { roomId: row.id, roomName: row.name, user: { id: user.id, displayName: user.displayName, color: user.color, isGuest: user.isGuest } });
      ack?.({ ok: true, delivered: hosts.length });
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

    // Sync button: everyone who drifted jumps back to the room's position.
    socket.on('player:sync-now', (ack) => {
      if (!room?.state.source) return ack?.({ error: 'Nothing is playing' });
      const now = Date.now();
      const state = { ...room.state, serverTime: now };
      const off = outOfSync(room, now).filter((o) => o.socketId !== socket.id);
      if (now - (room.lastSyncNow || 0) > 2000) {
        room.lastSyncNow = now;
        socket.to(`room:${room.id}`).emit('player:resync', { ...state, manual: true, by: user.displayName });
      }
      ack?.({ ...state, outOfSync: off.map((o) => ({ name: o.name, off: o.off })) });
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

    // ---- video links (see media/links.js)
    socket.on('link:add', async ({ url, canRelay } = {}, ack) => {
      try {
        const id = await addLink(url, { user, socket, canRelay: !!canRelay });
        ack?.({ ok: true, item: getMediaById(id) });
      } catch (err) {
        ack?.({ error: err.expose ? err.message : 'That link could not be opened' });
      }
    });
    // My browser can open this link too: it may relay it.
    socket.on('link:offer', ({ mediaId } = {}, ack) => ack?.({ ok: offerRelay(socket, mediaId) }));

    socket.on('disconnect', () => {
      dropRelayer(socket);
      leaveRoom();
      const mine = sockets.get(user.id);
      mine?.delete(socket);
      if (mine && !mine.size) sockets.delete(user.id);
      touchUser.run(Date.now(), user.id);
      usersChanged();
    });
  });

  setInterval(() => {
    for (const room of rooms.values()) if (!room.state.paused) persist(room);
  }, 15000).unref();
  pruneGuests();
  setInterval(pruneGuests, 6 * 3600e3).unref();
}
