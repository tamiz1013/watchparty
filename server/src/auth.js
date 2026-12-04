import express from 'express';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import crypto from 'node:crypto';
import { config } from './config.js';
import { db, isStaff, newId, pickColor, publicUser } from './db.js';

const getUser = db.prepare('SELECT * FROM users WHERE id = ?');
const getUserByName = db.prepare('SELECT * FROM users WHERE username = ?');
const countAccounts = db.prepare('SELECT COUNT(*) AS n FROM users WHERE is_guest = 0');

/** A brand-new server: the first account becomes admin, so it needs the setup code. */
export function needsSetup() {
  return countAccounts.get().n === 0;
}

export function signToken(user) {
  return jwt.sign({ sub: user.id }, config.jwtSecret, { expiresIn: user.is_guest ? config.guestTokenTtl : config.tokenTtl });
}

/** Returns the user row for a token, or null. */
export function verifyToken(token) {
  if (!token) return null;
  try {
    const payload = jwt.verify(token, config.jwtSecret);
    return getUser.get(payload.sub) || null;
  } catch {
    return null;
  }
}

function tokenFrom(req) {
  const header = req.headers.authorization || '';
  if (header.startsWith('Bearer ')) return header.slice(7);
  // <video>/<img>/<track> cannot send headers, so media routes accept ?token=
  if (typeof req.query.token === 'string') return req.query.token;
  return null;
}

export function requireAuth(req, res, next) {
  const user = verifyToken(tokenFrom(req));
  if (!user) return res.status(401).json({ error: 'Not signed in' });
  req.user = user;
  next();
}

/** Full members only: guests can watch, chat and talk, but not manage. */
export function requireMember(req, res, next) {
  if (req.user?.is_guest) return res.status(403).json({ error: 'Guests cannot do this. Sign out and choose Create account to get a full account.' });
  next();
}

/** Admins and moderators only: uploading, renaming, moving and deleting videos. */
export function requireStaff(req, res, next) {
  if (!isStaff(req.user)) return res.status(403).json({ error: 'Only moderators and admins can change the library' });
  next();
}

function safeEqual(a, b) {
  const ab = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}

const DUMMY_HASH = bcrypt.hashSync('timing-guard', 11);
const USERNAME_RE = /^[a-zA-Z0-9_.-]{3,24}$/;

export const authRouter = express.Router();

// Anyone can make an account. Only the very first one (which becomes the
// admin) needs the setup code, so nobody else can claim a fresh server.
const registerHits = new Map(); // ip -> [timestamps]
authRouter.post('/register', async (req, res) => {
  const { username, password, displayName, setupCode, inviteCode } = req.body || {};
  const ip = req.ip || 'unknown';
  const recent = (registerHits.get(ip) || []).filter((t) => Date.now() - t < 3600e3);
  if (recent.length >= 10) return res.status(429).json({ error: 'Too many new accounts from this network. Try again later.' });
  if (!USERNAME_RE.test(username || '')) {
    return res.status(400).json({ error: 'Username must be 3–24 letters, numbers, dot, dash or underscore' });
  }
  if (typeof password !== 'string' || password.length < 6) {
    return res.status(400).json({ error: 'Password must be at least 6 characters' });
  }
  const isFirst = needsSetup();
  if (isFirst && !safeEqual(String(setupCode || inviteCode || '').trim(), config.inviteCode)) {
    return res.status(403).json({ error: 'This server is new: the first account (the admin) needs the setup code printed when the server started' });
  }
  if (getUserByName.get(username)) {
    return res.status(409).json({ error: 'That username is taken' });
  }
  registerHits.set(ip, [...recent, Date.now()]);
  const user = {
    id: newId(),
    username,
    display_name: String(displayName || username).trim().slice(0, 32) || username,
    password_hash: await bcrypt.hash(password, 11),
    color: pickColor(username.toLowerCase()),
    is_admin: isFirst ? 1 : 0,
    created_at: Date.now(),
  };
  db.prepare(
    `INSERT INTO users (id, username, display_name, password_hash, color, is_admin, created_at)
     VALUES (@id, @username, @display_name, @password_hash, @color, @is_admin, @created_at)`
  ).run(user);
  res.status(201).json({ token: signToken(user), user: publicUser(user) });
});

authRouter.post('/login', async (req, res) => {
  const { username, password } = req.body || {};
  const user = getUserByName.get(String(username || ''));
  // Always run bcrypt so timing does not reveal which usernames exist.
  const ok = await bcrypt.compare(String(password || ''), user && !user.is_guest ? user.password_hash : DUMMY_HASH);
  if (!user || !ok) return res.status(401).json({ error: 'Wrong username or password' });
  res.json({ token: signToken(user), user: publicUser(user) });
});

authRouter.get('/me', requireAuth, (req, res) => {
  res.json({ user: publicUser(req.user) });
});

authRouter.patch('/me', requireAuth, async (req, res) => {
  const { displayName, password, currentPassword } = req.body || {};
  if (displayName !== undefined) {
    const name = String(displayName).trim().slice(0, 32);
    if (!name) return res.status(400).json({ error: 'Display name cannot be empty' });
    db.prepare('UPDATE users SET display_name = ? WHERE id = ?').run(name, req.user.id);
  }
  if (password !== undefined) {
    if (req.user.is_guest) return res.status(403).json({ error: 'Guests have no password' });
    if (!(await bcrypt.compare(String(currentPassword || ''), req.user.password_hash))) {
      return res.status(403).json({ error: 'Current password is wrong' });
    }
    if (String(password).length < 6) return res.status(400).json({ error: 'Password must be at least 6 characters' });
    db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(await bcrypt.hash(String(password), 11), req.user.id);
  }
  res.json({ user: publicUser(getUser.get(req.user.id)) });
});

// Guest join: just a name. Guests can watch on their own and join every public
// room, plus private rooms someone invites them to. A room link (optional)
// only says where to go first: a link alone never opens a private room.
const guestHits = new Map(); // ip -> [timestamps]
authRouter.post('/guest', (req, res) => {
  if (!config.allowGuests) return res.status(403).json({ error: 'Guest access is turned off on this server' });
  const ip = req.ip || 'unknown';
  const recent = (guestHits.get(ip) || []).filter((t) => Date.now() - t < 3600e3);
  if (recent.length >= 30) return res.status(429).json({ error: 'Too many guest joins from this network. Try again later.' });
  guestHits.set(ip, [...recent, Date.now()]);

  const name = String(req.body?.displayName || '').trim().replace(/\s+/g, ' ').slice(0, 32);
  if (name.length < 2) return res.status(400).json({ error: 'Enter your name (at least 2 characters)' });
  const roomId = String(req.body?.roomId || '').trim();
  const room = roomId ? db.prepare('SELECT id, name, is_private FROM rooms WHERE id = ?').get(roomId) : null;
  if (roomId && !room) return res.status(404).json({ error: 'That room link is not valid (the room may have been deleted)' });

  const id = newId();
  const user = {
    id,
    username: `guest_${id.slice(0, 8)}`,
    display_name: name,
    password_hash: '!guest',
    color: pickColor(name.toLowerCase() + id),
    is_admin: 0,
    is_guest: 1,
    guest_room: room?.id || null,
    created_at: Date.now(),
  };
  db.prepare(
    `INSERT INTO users (id, username, display_name, password_hash, color, is_admin, is_guest, guest_room, created_at)
     VALUES (@id, @username, @display_name, @password_hash, @color, @is_admin, @is_guest, @guest_room, @created_at)`
  ).run(user);
  res.status(201).json({ token: signToken(user), user: publicUser(user), room: room ? { id: room.id, name: room.name } : null });
});

