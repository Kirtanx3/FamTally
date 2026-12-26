#!/usr/bin/env node
/**
 * FamTally shared-household server.
 *
 * Uses only Node built-ins (Node 22.5+ / tested on Node 24): HTTP, crypto and
 * node:sqlite. No npm install, no build step and no secrets in the repo.
 *
 * Run:
 *   node server.mjs
 *   PORT=8787 FAMTALLY_DB=./data/famtally.sqlite node server.mjs
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

import { suggestedLimits } from './budget.mjs';
import {
  DEFAULT_GOAL,
  normalizeEntry,
  validateBudgetInput,
  normalizeImportState,
} from './ledger.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const rawPort = Number(process.env.PORT ?? 8787);
const PORT = Number.isInteger(rawPort) && rawPort >= 0 && rawPort <= 65535 ? rawPort : 8787;
const HOST = process.env.HOST || '127.0.0.1';
const DB_PATH = process.env.FAMTALLY_DB || path.join(ROOT, 'data', 'famtally.sqlite');
const rawInviteTtl = Number(process.env.INVITE_TTL_MINUTES);
const INVITE_TTL_MINUTES = Number.isFinite(rawInviteTtl) ? clampInt(rawInviteTtl, 1, 10080) : 1440;
const rawSessionDays = Number(process.env.SESSION_DAYS);
const SESSION_DAYS = Number.isFinite(rawSessionDays) ? clampInt(rawSessionDays, 1, 365) : 30;
const COOKIE_SECURE = process.env.COOKIE_SECURE === '1';
const APP_ORIGIN = (process.env.APP_ORIGIN || '').replace(/\/$/, '');
const SESSION_COOKIE = 'famtally_session';
const MAX_BODY_BYTES = 1024 * 1024;

function clampInt(value, min, max) {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    email TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    password_salt TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS households (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    owner_id TEXT NOT NULL REFERENCES users(id),
    limits_json TEXT NOT NULL,
    limits_configured INTEGER NOT NULL DEFAULT 0,
    goal_json TEXT NOT NULL,
    version INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS household_members (
    household_id TEXT NOT NULL REFERENCES households(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    role TEXT NOT NULL,
    joined_at INTEGER NOT NULL,
    PRIMARY KEY (household_id, user_id)
  );
  CREATE TABLE IF NOT EXISTS invites (
    id TEXT PRIMARY KEY,
    household_id TEXT NOT NULL REFERENCES households(id) ON DELETE CASCADE,
    token_hash TEXT NOT NULL UNIQUE,
    created_by TEXT NOT NULL REFERENCES users(id),
    expires_at INTEGER NOT NULL,
    accepted_by TEXT REFERENCES users(id),
    accepted_at INTEGER,
    revoked_at INTEGER,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS entries (
    household_id TEXT NOT NULL REFERENCES households(id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    member_id TEXT NOT NULL REFERENCES users(id),
    member_name TEXT NOT NULL,
    merchant TEXT NOT NULL,
    amount INTEGER NOT NULL,
    category TEXT NOT NULL,
    kind TEXT NOT NULL,
    time INTEGER NOT NULL,
    source TEXT,
    method TEXT,
    confirmed TEXT,
    upi_json TEXT,
    legacy_category TEXT,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (household_id, id)
  );
  CREATE INDEX IF NOT EXISTS idx_entries_household_time ON entries(household_id, time DESC);
  CREATE INDEX IF NOT EXISTS idx_invites_household ON invites(household_id);
`);

class HttpError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const now = () => Date.now();
const newId = () => crypto.randomUUID();
const hashToken = token => crypto.createHash('sha256').update(token).digest('hex');
const hashPassword = (password, salt) =>
  crypto.scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1 }).toString('hex');

function publicUser(row) {
  return { id: row.id, name: row.name, email: row.email };
}

function parseCookies(req) {
  const header = req.headers.cookie || '';
  const cookies = {};
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index === -1) continue;
    const key = part.slice(0, index).trim();
    const rawValue = part.slice(index + 1).trim();
    if (!key) continue;
    try {
      cookies[key] = decodeURIComponent(rawValue);
    } catch {
      cookies[key] = rawValue;
    }
  }
  return cookies;
}

function sessionCookie(token, maxAgeSeconds) {
  const parts = [
    `${SESSION_COOKIE}=${encodeURIComponent(token)}`,
    'HttpOnly',
    'SameSite=Lax',
    'Path=/',
    `Max-Age=${maxAgeSeconds}`,
  ];
  if (COOKIE_SECURE) parts.push('Secure');
  return parts.join('; ');
}

function getSessionUser(req) {
  const token = parseCookies(req)[SESSION_COOKIE];
  if (!token) return null;
  const tokenHash = hashToken(token);
  const row = db.prepare(`
    SELECT u.id, u.name, u.email, s.expires_at
    FROM sessions s JOIN users u ON u.id = s.user_id
    WHERE s.token_hash = ?
  `).get(tokenHash);
  if (!row) return null;
  if (row.expires_at <= now()) {
    db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash);
    return null;
  }
  return { id: row.id, name: row.name, email: row.email };
}

function createSession(userId) {
  const token = crypto.randomBytes(32).toString('base64url');
  const expiresAt = now() + SESSION_DAYS * 24 * 60 * 60 * 1000;
  db.prepare('INSERT INTO sessions (token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)')
    .run(hashToken(token), userId, expiresAt, now());
  return token;
}

function requireAuth(req) {
  const user = getSessionUser(req);
  if (!user) throw new HttpError(401, 'unauthenticated', 'Sign in to use the shared household.');
  return user;
}

function getHouseholdRow(householdId) {
  return db.prepare('SELECT * FROM households WHERE id = ?').get(householdId);
}

function getMembership(userId, householdId) {
  return db.prepare('SELECT role FROM household_members WHERE household_id = ? AND user_id = ?')
    .get(householdId, userId);
}

function requireMember(user, householdId) {
  const household = getHouseholdRow(householdId);
  if (!household) throw new HttpError(404, 'household_not_found', 'That household does not exist.');
  const membership = getMembership(user.id, householdId);
  if (!membership) throw new HttpError(403, 'not_member', 'You are not a member of this household.');
  return { household, role: membership.role };
}

function requireOwner(user, householdId) {
  const { household, role } = requireMember(user, householdId);
  if (role !== 'owner') throw new HttpError(403, 'owner_only', 'Only the household owner can do that.');
  return household;
}

function getHouseholdMembers(householdId) {
  return db.prepare(`
    SELECT u.id, u.name, u.email, hm.role, hm.joined_at
    FROM household_members hm JOIN users u ON u.id = hm.user_id
    WHERE hm.household_id = ?
    ORDER BY hm.joined_at ASC, u.name ASC
  `).all(householdId).map(row => ({
    id: row.id,
    name: row.name,
    email: row.email,
    role: row.role,
    joinedAt: row.joined_at,
  }));
}

function getHouseholdMeta(household, user) {
  const membership = getMembership(user.id, household.id);
  return {
    id: household.id,
    name: household.name,
    ownerId: household.owner_id,
    role: membership?.role ?? 'member',
    version: household.version,
    createdAt: household.created_at,
    updatedAt: household.updated_at,
    members: getHouseholdMembers(household.id),
  };
}

function mapEntryRow(row) {
  const entry = {
    id: row.id,
    merchant: row.merchant,
    amount: row.amount,
    category: row.category,
    kind: row.kind,
    time: row.time,
    memberId: row.member_id,
    memberName: row.member_name,
    addedBy: { id: row.member_id, name: row.member_name },
    upi: row.upi_json ? JSON.parse(row.upi_json) : null,
  };
  if (row.legacy_category) entry.legacyCategory = row.legacy_category;
  if (row.source) entry.source = row.source;
  if (row.method) entry.method = row.method;
  if (row.confirmed) entry.confirmed = row.confirmed;
  return entry;
}

function getHouseholdState(householdId) {
  const household = getHouseholdRow(householdId);
  const entries = db.prepare(`
    SELECT * FROM entries WHERE household_id = ?
    ORDER BY time DESC, created_at DESC
  `).all(householdId).map(mapEntryRow);
  return {
    version: household.version,
    limitsConfigured: Boolean(household.limits_configured),
    limits: JSON.parse(household.limits_json),
    goal: JSON.parse(household.goal_json),
    entries,
  };
}

function getHouseholdPayload(householdId, user) {
  const household = getHouseholdRow(householdId);
  return {
    household: getHouseholdMeta(household, user),
    state: getHouseholdState(householdId),
  };
}

function bumpHousehold(householdId) {
  db.prepare('UPDATE households SET version = version + 1, updated_at = ? WHERE id = ?')
    .run(now(), householdId);
}

function transaction(fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function insertEntry(householdId, entry, user, createdAt) {
  db.prepare(`
    INSERT INTO entries (
      household_id, id, member_id, member_name, merchant, amount, category, kind, time,
      source, method, confirmed, upi_json, legacy_category, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    householdId,
    entry.id,
    user.id,
    user.name,
    entry.merchant,
    entry.amount,
    entry.category,
    entry.kind,
    entry.time,
    entry.source ?? null,
    entry.method ?? null,
    entry.confirmed ?? null,
    entry.upi !== undefined ? JSON.stringify(entry.upi) : null,
    entry.legacyCategory ?? null,
    createdAt,
  );
}

function legacyEntryId(entry) {
  const digest = crypto.createHash('sha256')
    .update(JSON.stringify([entry.merchant, entry.amount, entry.category, entry.kind, entry.time]))
    .digest('hex')
    .slice(0, 24);
  return `legacy-${digest}`;
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'same-origin',
    'X-Frame-Options': 'DENY',
  });
  res.end(body);
}

function sendError(res, status, code, message) {
  sendJson(res, status, { error: message, code });
}

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new HttpError(413, 'too_large', 'Request body is too large.');
    chunks.push(chunk);
  }
  if (chunks.length === 0) return {};
  const text = Buffer.concat(chunks).toString('utf8');
  if (!text.trim()) return {};
  try {
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('not an object');
    }
    return parsed;
  } catch {
    throw new HttpError(400, 'invalid_json', 'Request body must be valid JSON.');
  }
}

function validateEmail(value) {
  const email = String(value ?? '').trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) {
    throw new HttpError(400, 'invalid_email', 'Enter a valid email address.');
  }
  return email;
}

function validateName(value) {
  const name = String(value ?? '').trim().slice(0, 60);
  if (!name) throw new HttpError(400, 'invalid_name', 'Add your name.');
  return name;
}

function validatePassword(value) {
  const password = String(value ?? '');
  if (password.length < 8) throw new HttpError(400, 'weak_password', 'Use a password with at least 8 characters.');
  if (password.length > 200) throw new HttpError(400, 'invalid_password', 'That password is too long.');
  return password;
}

function validateHouseholdName(value) {
  const name = String(value ?? '').trim().slice(0, 60);
  if (!name) throw new HttpError(400, 'invalid_household_name', 'Add a household name.');
  return name;
}

function checkOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return;
  const proto = String(req.headers['x-forwarded-proto'] || (req.socket.encrypted ? 'https' : 'http')).split(',')[0].trim();
  const expected = APP_ORIGIN || `${proto}://${req.headers.host}`;
  if (origin !== expected) {
    throw new HttpError(403, 'bad_origin', 'This request came from an unexpected origin.');
  }
}

const STATIC_FILES = new Map([
  ['/index.html', { file: 'index.html', type: 'text/html; charset=utf-8', inject: true }],
  ['/styles.css', { file: 'styles.css', type: 'text/css; charset=utf-8' }],
  ['/app.mjs', { file: 'app.mjs', type: 'text/javascript; charset=utf-8' }],
  ['/budget.mjs', { file: 'budget.mjs', type: 'text/javascript; charset=utf-8' }],
  ['/upi.mjs', { file: 'upi.mjs', type: 'text/javascript; charset=utf-8' }],
  ['/ledger.mjs', { file: 'ledger.mjs', type: 'text/javascript; charset=utf-8' }],
  ['/favicon.svg', { file: 'favicon.svg', type: 'image/svg+xml' }],
  ['/vendor/jsQR.js', { file: 'vendor/jsQR.js', type: 'text/javascript; charset=utf-8' }],
  ['/vendor/jsQR.LICENSE', { file: 'vendor/jsQR.LICENSE', type: 'text/plain; charset=utf-8' }],
]);

function serveStatic(req, res, pathname) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8', Allow: 'GET, HEAD' });
    res.end('Method not allowed');
    return;
  }
  const pathKey = pathname === '/' ? '/index.html' : pathname;
  let spec = STATIC_FILES.get(pathKey);
  if (!spec && /^\/demo-qr\/[A-Za-z0-9._-]+\.png$/.test(pathKey)) {
    spec = { file: pathKey.slice(1), type: 'image/png' };
  }
  if (!spec) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found');
    return;
  }
  const filePath = path.join(ROOT, spec.file);
  let body;
  try {
    body = fs.readFileSync(filePath);
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found');
    return;
  }
  if (spec.inject) {
    let html = body.toString('utf8');
    const bootstrap = '<script>window.__FAMTALLY_SHARED__ = true;</script>';
    if (html.includes('<!-- FAMTALLY_SHARED_BOOTSTRAP -->')) {
      html = html.replace('<!-- FAMTALLY_SHARED_BOOTSTRAP -->', bootstrap);
    } else {
      html = html.replace('</head>', `${bootstrap}\n</head>`);
    }
    body = Buffer.from(html, 'utf8');
  }
  res.writeHead(200, {
    'Content-Type': spec.type,
    'Content-Length': body.length,
    'Cache-Control': 'no-cache',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'same-origin',
    'X-Frame-Options': 'DENY',
  });
  res.end(req.method === 'HEAD' ? undefined : body);
}

async function handleApi(req, res, pathname) {
  const method = req.method || 'GET';

  if (method !== 'GET' && method !== 'HEAD') checkOrigin(req);

  if (pathname === '/api/health' && method === 'GET') {
    sendJson(res, 200, { ok: true, service: 'famtally' });
    return;
  }

  if (pathname === '/api/me' && method === 'GET') {
    const user = getSessionUser(req);
    if (!user) {
      sendJson(res, 200, { user: null, households: [] });
      return;
    }
    const households = db.prepare(`
      SELECT h.id, h.name, h.owner_id, h.version, hm.role,
        (SELECT COUNT(*) FROM household_members m WHERE m.household_id = h.id) AS member_count
      FROM households h JOIN household_members hm ON hm.household_id = h.id
      WHERE hm.user_id = ?
      ORDER BY hm.joined_at ASC
    `).all(user.id).map(row => ({
      id: row.id,
      name: row.name,
      ownerId: row.owner_id,
      role: row.role,
      memberCount: row.member_count,
      version: row.version,
    }));
    sendJson(res, 200, { user: publicUser(user), households });
    return;
  }

  if (pathname === '/api/auth/register' && method === 'POST') {
    const body = await readJson(req);
    const name = validateName(body.name);
    const email = validateEmail(body.email);
    const password = validatePassword(body.password);
    if (db.prepare('SELECT id FROM users WHERE email = ?').get(email)) {
      throw new HttpError(409, 'email_taken', 'An account with that email already exists. Sign in instead.');
    }
    const id = newId();
    const salt = crypto.randomBytes(16).toString('hex');
    const passwordHash = hashPassword(password, Buffer.from(salt, 'hex'));
    try {
      db.prepare('INSERT INTO users (id, email, name, password_hash, password_salt, created_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(id, email, name, passwordHash, salt, now());
    } catch {
      throw new HttpError(409, 'email_taken', 'An account with that email already exists. Sign in instead.');
    }
    const token = createSession(id);
    res.setHeader('Set-Cookie', sessionCookie(token, SESSION_DAYS * 24 * 60 * 60));
    sendJson(res, 201, { user: { id, name, email } });
    return;
  }

  if (pathname === '/api/auth/login' && method === 'POST') {
    const body = await readJson(req);
    const email = validateEmail(body.email);
    const password = String(body.password ?? '');
    const row = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
    if (!row) throw new HttpError(401, 'invalid_credentials', 'Email or password is incorrect.');
    const candidate = Buffer.from(hashPassword(password, Buffer.from(row.password_salt, 'hex')), 'hex');
    const expected = Buffer.from(row.password_hash, 'hex');
    if (candidate.length !== expected.length || !crypto.timingSafeEqual(candidate, expected)) {
      throw new HttpError(401, 'invalid_credentials', 'Email or password is incorrect.');
    }
    const token = createSession(row.id);
    res.setHeader('Set-Cookie', sessionCookie(token, SESSION_DAYS * 24 * 60 * 60));
    sendJson(res, 200, { user: publicUser(row) });
    return;
  }

  if (pathname === '/api/auth/logout' && method === 'POST') {
    const token = parseCookies(req)[SESSION_COOKIE];
    if (token) db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(hashToken(token));
    res.setHeader('Set-Cookie', sessionCookie('', 0));
    sendJson(res, 200, { ok: true });
    return;
  }

  if (pathname === '/api/households' && method === 'POST') {
    const user = requireAuth(req);
    const body = await readJson(req);
    const name = validateHouseholdName(body.name);
    const id = newId();
    const createdAt = now();
    transaction(() => {
      db.prepare(`
        INSERT INTO households (id, name, owner_id, limits_json, limits_configured, goal_json, version, created_at, updated_at)
        VALUES (?, ?, ?, ?, 0, ?, 1, ?, ?)
      `).run(id, name, user.id, JSON.stringify(suggestedLimits), JSON.stringify(DEFAULT_GOAL), createdAt, createdAt);
      db.prepare('INSERT INTO household_members (household_id, user_id, role, joined_at) VALUES (?, ?, ?, ?)')
        .run(id, user.id, 'owner', createdAt);
    });
    sendJson(res, 201, getHouseholdPayload(id, user));
    return;
  }

  const householdMatch = pathname.match(/^\/api\/households\/([^/]+)$/);
  if (householdMatch && method === 'GET') {
    const user = requireAuth(req);
    const householdId = decodeURIComponent(householdMatch[1]);
    requireMember(user, householdId);
    sendJson(res, 200, getHouseholdPayload(householdId, user));
    return;
  }

  const budgetMatch = pathname.match(/^\/api\/households\/([^/]+)\/budget$/);
  if (budgetMatch && method === 'PUT') {
    const user = requireAuth(req);
    const householdId = decodeURIComponent(budgetMatch[1]);
    requireMember(user, householdId);
    const body = await readJson(req);
    const validated = validateBudgetInput(body);
    if (!validated.ok) throw new HttpError(400, 'invalid_budget', validated.error);
    transaction(() => {
      db.prepare(`
        UPDATE households
        SET limits_json = ?, limits_configured = 1, goal_json = ?, version = version + 1, updated_at = ?
        WHERE id = ?
      `).run(JSON.stringify(validated.limits), JSON.stringify(validated.goal), now(), householdId);
    });
    sendJson(res, 200, getHouseholdPayload(householdId, user));
    return;
  }

  const entriesMatch = pathname.match(/^\/api\/households\/([^/]+)\/entries$/);
  if (entriesMatch && method === 'POST') {
    const user = requireAuth(req);
    const householdId = decodeURIComponent(entriesMatch[1]);
    requireMember(user, householdId);
    const body = await readJson(req);
    const entry = normalizeEntry(body.entry, { requireId: true });
    if (!entry) throw new HttpError(400, 'invalid_entry', 'That expense is not valid.');
    const result = transaction(() => {
      const existing = db.prepare('SELECT * FROM entries WHERE household_id = ? AND id = ?')
        .get(householdId, entry.id);
      if (existing) return { duplicate: true, row: existing };
      insertEntry(householdId, entry, user, now());
      bumpHousehold(householdId);
      const row = db.prepare('SELECT * FROM entries WHERE household_id = ? AND id = ?')
        .get(householdId, entry.id);
      return { duplicate: false, row };
    });
    const payload = getHouseholdPayload(householdId, user);
    sendJson(res, result.duplicate ? 200 : 201, {
      duplicate: result.duplicate,
      entry: mapEntryRow(result.row),
      ...payload,
    });
    return;
  }

  const importMatch = pathname.match(/^\/api\/households\/([^/]+)\/import$/);
  if (importMatch && method === 'POST') {
    const user = requireAuth(req);
    const householdId = decodeURIComponent(importMatch[1]);
    requireMember(user, householdId);
    const body = await readJson(req);
    if (body.confirm !== true) {
      throw new HttpError(400, 'confirmation_required', 'Confirm the transfer before copying this device’s ledger.');
    }
    const imported = normalizeImportState(body.state);
    if (!imported) throw new HttpError(400, 'invalid_state', 'That device ledger could not be read.');
    const result = transaction(() => {
      let importedEntries = 0;
      let skippedEntries = 0;
      const createdAt = now();
      for (const entry of imported.entries) {
        const id = entry.id || legacyEntryId(entry);
        const existing = db.prepare('SELECT id FROM entries WHERE household_id = ? AND id = ?')
          .get(householdId, id);
        if (existing) {
          skippedEntries += 1;
          continue;
        }
        insertEntry(householdId, { ...entry, id }, user, createdAt);
        importedEntries += 1;
      }
      const budgetImported = imported.limitsConfigured === true;
      if (budgetImported) {
        db.prepare(`
          UPDATE households
          SET limits_json = ?, limits_configured = 1, goal_json = ?, version = version + 1, updated_at = ?
          WHERE id = ?
        `).run(JSON.stringify(imported.limits), JSON.stringify(imported.goal), createdAt, householdId);
      } else if (importedEntries > 0) {
        bumpHousehold(householdId);
      }
      return { importedEntries, skippedEntries, budgetImported };
    });
    sendJson(res, 200, {
      ...result,
      ...getHouseholdPayload(householdId, user),
    });
    return;
  }

  const invitesMatch = pathname.match(/^\/api\/households\/([^/]+)\/invites$/);
  if (invitesMatch && method === 'POST') {
    const user = requireAuth(req);
    const householdId = decodeURIComponent(invitesMatch[1]);
    requireOwner(user, householdId);
    const body = await readJson(req);
    let minutes = INVITE_TTL_MINUTES;
    if (body.expiresInMinutes !== undefined) {
      if (!Number.isInteger(body.expiresInMinutes) || body.expiresInMinutes < 1 || body.expiresInMinutes > 10080) {
        throw new HttpError(400, 'invalid_expiry', 'Invite expiry must be between 1 minute and 7 days.');
      }
      minutes = body.expiresInMinutes;
    }
    const token = crypto.randomBytes(32).toString('base64url');
    const id = newId();
    const createdAt = now();
    const expiresAt = createdAt + minutes * 60 * 1000;
    db.prepare(`
      INSERT INTO invites (id, household_id, token_hash, created_by, expires_at, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(id, householdId, hashToken(token), user.id, expiresAt, createdAt);
    sendJson(res, 201, {
      invite: { id, token, expiresAt, createdAt },
      household: getHouseholdMeta(getHouseholdRow(householdId), user),
    });
    return;
  }

  if (invitesMatch && method === 'GET') {
    const user = requireAuth(req);
    const householdId = decodeURIComponent(invitesMatch[1]);
    requireOwner(user, householdId);
    const current = now();
    const invites = db.prepare(`
      SELECT id, expires_at, accepted_by, accepted_at, revoked_at, created_at
      FROM invites WHERE household_id = ? ORDER BY created_at DESC
    `).all(householdId).map(row => ({
      id: row.id,
      expiresAt: row.expires_at,
      createdAt: row.created_at,
      acceptedBy: row.accepted_by,
      acceptedAt: row.accepted_at,
      revokedAt: row.revoked_at,
      status: row.revoked_at ? 'revoked'
        : row.accepted_at ? 'accepted'
          : row.expires_at <= current ? 'expired' : 'active',
    }));
    sendJson(res, 200, { invites });
    return;
  }

  const inviteDeleteMatch = pathname.match(/^\/api\/households\/([^/]+)\/invites\/([^/]+)$/);
  if (inviteDeleteMatch && method === 'DELETE') {
    const user = requireAuth(req);
    const householdId = decodeURIComponent(inviteDeleteMatch[1]);
    const inviteId = decodeURIComponent(inviteDeleteMatch[2]);
    requireOwner(user, householdId);
    const result = db.prepare(`
      UPDATE invites SET revoked_at = ?
      WHERE id = ? AND household_id = ? AND accepted_at IS NULL AND revoked_at IS NULL
    `).run(now(), inviteId, householdId);
    if (result.changes === 0) throw new HttpError(404, 'invite_not_found', 'That active invite was not found.');
    sendJson(res, 200, { ok: true });
    return;
  }

  if (pathname === '/api/invites/accept' && method === 'POST') {
    const user = requireAuth(req);
    const body = await readJson(req);
    const token = typeof body.token === 'string' ? body.token.trim() : '';
    if (!token) throw new HttpError(400, 'missing_token', 'Paste the invite link or code.');
    const householdId = transaction(() => {
      const invite = db.prepare('SELECT * FROM invites WHERE token_hash = ?').get(hashToken(token));
      if (!invite) throw new HttpError(404, 'invite_not_found', 'That invite link is not valid.');
      if (invite.revoked_at) throw new HttpError(410, 'invite_revoked', 'That invite was revoked. Ask for a new one.');
      if (invite.expires_at <= now()) {
        throw new HttpError(410, 'invite_expired', 'This invite has expired. Ask the household owner for a new one.');
      }
      if (invite.accepted_at && invite.accepted_by !== user.id) {
        throw new HttpError(409, 'invite_used', 'That invite has already been used.');
      }
      const existing = getMembership(user.id, invite.household_id);
      if (!existing) {
        db.prepare('INSERT INTO household_members (household_id, user_id, role, joined_at) VALUES (?, ?, ?, ?)')
          .run(invite.household_id, user.id, 'member', now());
        bumpHousehold(invite.household_id);
      }
      if (!invite.accepted_at) {
        db.prepare('UPDATE invites SET accepted_by = ?, accepted_at = ? WHERE id = ?')
          .run(user.id, now(), invite.id);
      }
      return invite.household_id;
    });
    sendJson(res, 200, getHouseholdPayload(householdId, user));
    return;
  }

  throw new HttpError(404, 'not_found', 'That API route does not exist.');
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || '/', 'http://localhost');
    const pathname = url.pathname;
    if (pathname.startsWith('/api/')) {
      await handleApi(req, res, pathname);
    } else {
      serveStatic(req, res, pathname);
    }
  } catch (error) {
    if (res.headersSent) {
      res.end();
      return;
    }
    if (error instanceof HttpError) {
      sendError(res, error.status, error.code, error.message);
    } else if (error instanceof URIError) {
      sendError(res, 400, 'bad_request', 'That request address is malformed.');
    } else {
      console.error('Unhandled server error:', error);
      sendError(res, 500, 'server_error', 'Something went wrong on the server.');
    }
  }
});

server.listen(PORT, HOST, () => {
  const address = server.address();
  const actualPort = typeof address === 'object' && address ? address.port : PORT;
  console.log(`FamTally shared-household server listening on http://${HOST}:${actualPort}`);
  console.log(`Database: ${DB_PATH}`);
  console.log(`Invite default expiry: ${INVITE_TTL_MINUTES} minutes`);
});

function shutdown() {
  server.close(() => {
    try { db.close(); } catch { /* already closed */ }
    process.exit(0);
  });
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
