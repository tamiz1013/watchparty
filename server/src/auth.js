import express from 'express';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import crypto from 'node:crypto';
import { config } from './config.js';
import { db, newId, pickColor, publicUser } from './db.js';

const getUser = db.prepare('SELECT * FROM users WHERE id = ?');
const getUserByName = db.prepare('SELECT * FROM users WHERE username = ?');
const countUsers = db.prepare('SELECT COUNT(*) AS n FROM users');

export function signToken(user) {
  return jwt.sign({ sub: user.id }, config.jwtSecret, { expiresIn: config.tokenTtl });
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

function safeEqual(a, b) {
  const ab = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}

const DUMMY_HASH = bcrypt.hashSync('timing-guard', 11);
const USERNAME_RE = /^[a-zA-Z0-9_.-]{3,24}$/;

export const authRouter = express.Router();

authRouter.post('/register', async (req, res) => {
  const { username, password, displayName, inviteCode } = req.body || {};
  if (!USERNAME_RE.test(username || '')) {
    return res.status(400).json({ error: 'Username must be 3–24 letters, numbers, dot, dash or underscore' });
  }
  if (typeof password !== 'string' || password.length < 6) {
    return res.status(400).json({ error: 'Password must be at least 6 characters' });
  }
  if (!safeEqual(inviteCode || '', config.inviteCode)) {
    return res.status(403).json({ error: 'Invite code is not valid' });
  }
  if (getUserByName.get(username)) {
    return res.status(409).json({ error: 'That username is taken' });
  }
  const isFirst = countUsers.get().n === 0;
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
  const ok = await bcrypt.compare(String(password || ''), user?.password_hash || DUMMY_HASH);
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
    if (!(await bcrypt.compare(String(currentPassword || ''), req.user.password_hash))) {
      return res.status(403).json({ error: 'Current password is wrong' });
    }
    if (String(password).length < 6) return res.status(400).json({ error: 'Password must be at least 6 characters' });
    db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(await bcrypt.hash(String(password), 11), req.user.id);
  }
  res.json({ user: publicUser(getUser.get(req.user.id)) });
});

/** Admins can read the invite code to pass it on to friends. */
authRouter.get('/invite', requireAuth, (req, res) => {
  if (!req.user.is_admin) return res.status(403).json({ error: 'Only the admin can see the invite code' });
  res.json({ inviteCode: config.inviteCode });
});
