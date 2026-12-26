import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

import { suggestedLimits } from '../budget.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let server;

function startServer() {
  return new Promise((resolve, reject) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'famtally-test-'));
    const dbPath = path.join(dir, 'test.sqlite');
    const child = spawn(process.execPath, ['server.mjs'], {
      cwd: ROOT,
      env: {
        ...process.env,
        PORT: '0',
        HOST: '127.0.0.1',
        FAMTALLY_DB: dbPath,
        INVITE_TTL_MINUTES: '60',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`server start timed out: ${output}`));
    }, 10000);
    const onData = chunk => {
      output += chunk.toString();
      const match = output.match(/listening on (http:\/\/[^\s]+)/);
      if (match) {
        clearTimeout(timer);
        resolve({
          child,
          base: match[1],
          dbPath,
          dir,
          stop: () => new Promise(resolveStop => {
            child.once('exit', resolveStop);
            child.kill('SIGTERM');
          }),
        });
      }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('exit', code => {
      if (!output.includes('listening on')) {
        clearTimeout(timer);
        reject(new Error(`server exited ${code}: ${output}`));
      }
    });
  });
}

function makeClient(base) {
  let cookie = '';
  return async (pathname, { method = 'GET', body } = {}) => {
    const headers = {};
    if (cookie) headers.Cookie = cookie;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const response = await fetch(base + pathname, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const setCookie = response.headers.get('set-cookie');
    if (setCookie) cookie = setCookie.split(';')[0];
    let data = null;
    try { data = await response.json(); } catch { data = null; }
    return { status: response.status, data, headers: response.headers };
  };
}

async function register(client, name, email) {
  const result = await client('/api/auth/register', {
    method: 'POST',
    body: { name, email, password: 'password123' },
  });
  assert.equal(result.status, 201, JSON.stringify(result.data));
  return result.data.user;
}

const fullLimits = () => ({ ...suggestedLimits });

function entry(overrides = {}) {
  return {
    id: 'p-1',
    merchant: 'Sunrise Bakery',
    amount: 14000,
    category: 'Groceries & Bakery',
    kind: 'paid',
    time: Date.now(),
    source: 'sample',
    method: 'upi',
    confirmed: 'user-confirmed',
    upi: null,
    ...overrides,
  };
}

before(async () => {
  server = await startServer();
});

after(async () => {
  if (server) {
    await server.stop();
    fs.rmSync(server.dir, { recursive: true, force: true });
  }
});

test('static server injects the shared marker and does not expose server files', async () => {
  const html = await fetch(server.base + '/').then(response => response.text());
  assert.match(html, /window\.__FAMTALLY_SHARED__ = true/);
  assert.equal((await fetch(server.base + '/server.mjs')).status, 404);
  assert.equal((await fetch(server.base + '/data/famtally.sqlite')).status, 404);
  const health = await fetch(server.base + '/api/health').then(response => response.json());
  assert.equal(health.ok, true);
});

test('two users authenticate separately, share limits and expenses, and get member attribution', async () => {
  const asha = makeClient(server.base);
  const ravi = makeClient(server.base);
  const charlie = makeClient(server.base);

  const meBefore = await asha('/api/me');
  assert.equal(meBefore.status, 200);
  assert.equal(meBefore.data.user, null);

  const ashaUser = await register(asha, 'Asha', 'asha@example.com');
  const raviUser = await register(ravi, 'Ravi', 'ravi@example.com');
  await register(charlie, 'Charlie', 'charlie@example.com');
  assert.notEqual(ashaUser.id, raviUser.id);

  const cookieClient = makeClient(server.base);
  const cookieRegister = await cookieClient('/api/auth/register', {
    method: 'POST',
    body: { name: 'Cookie', email: 'cookie@example.com', password: 'password123' },
  });
  const setCookie = cookieRegister.headers.get('set-cookie');
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /SameSite=Lax/);

  const created = await asha('/api/households', { method: 'POST', body: { name: 'Sharma family' } });
  assert.equal(created.status, 201);
  const householdId = created.data.household.id;
  assert.equal(created.data.household.role, 'owner');
  assert.equal(created.data.state.limitsConfigured, false);
  assert.equal(created.data.state.entries.length, 0);

  const budget = await asha(`/api/households/${householdId}/budget`, {
    method: 'PUT',
    body: { limits: fullLimits(), goal: { name: 'Weekend trip', target: 200000 } },
  });
  assert.equal(budget.status, 200);
  assert.equal(budget.data.state.limitsConfigured, true);
  assert.equal(budget.data.state.limits['Groceries & Bakery'], 500000);

  const invite = await asha(`/api/households/${householdId}/invites`, {
    method: 'POST',
    body: { expiresInMinutes: 60 },
  });
  assert.equal(invite.status, 201);
  assert.ok(invite.data.invite.token.length > 20);
  assert.ok(invite.data.invite.expiresAt > Date.now());

  const accepted = await ravi('/api/invites/accept', {
    method: 'POST',
    body: { token: invite.data.invite.token },
  });
  assert.equal(accepted.status, 200);
  assert.equal(accepted.data.household.id, householdId);
  assert.equal(accepted.data.household.role, 'member');
  assert.equal(accepted.data.household.members.length, 2);
  assert.deepEqual(accepted.data.household.members.map(member => member.name).sort(), ['Asha', 'Ravi']);

  const posted = await ravi(`/api/households/${householdId}/entries`, {
    method: 'POST',
    body: { entry: entry({ memberId: 'mallory', memberName: 'Mallory', addedBy: { id: 'mallory', name: 'Mallory' } }) },
  });
  assert.equal(posted.status, 201);
  assert.equal(posted.data.duplicate, false);
  assert.equal(posted.data.entry.memberId, raviUser.id);
  assert.equal(posted.data.entry.memberName, 'Ravi');
  assert.equal(posted.data.entry.addedBy.name, 'Ravi');
  assert.equal(posted.data.state.entries.length, 1);
  assert.equal(posted.data.state.entries[0].memberName, 'Ravi');

  const duplicate = await ravi(`/api/households/${householdId}/entries`, {
    method: 'POST',
    body: { entry: entry({ amount: 99900 }) },
  });
  assert.equal(duplicate.status, 200);
  assert.equal(duplicate.data.duplicate, true);
  assert.equal(duplicate.data.state.entries.length, 1);
  assert.equal(duplicate.data.state.entries[0].amount, 14000);

  const ashaView = await asha(`/api/households/${householdId}`);
  assert.equal(ashaView.status, 200);
  assert.equal(ashaView.data.state.entries.length, 1);
  assert.equal(ashaView.data.state.entries[0].memberName, 'Ravi');
  assert.equal(ashaView.data.state.entries[0].amount, 14000);
  assert.equal(ashaView.data.state.limits['Groceries & Bakery'], 500000);

  const raviView = await ravi(`/api/households/${householdId}`);
  assert.equal(raviView.status, 200);
  assert.equal(raviView.data.state.entries.length, 1);
  assert.equal(raviView.data.state.entries[0].memberName, 'Ravi');

  const me = await ravi('/api/me');
  assert.equal(me.data.user.name, 'Ravi');
  assert.equal(me.data.households.length, 1);
  assert.equal(me.data.households[0].id, householdId);
  assert.equal(me.data.households[0].role, 'member');

  // Non-member cannot read or write any part of the household ledger.
  assert.equal((await charlie(`/api/households/${householdId}`)).status, 403);
  assert.equal((await charlie(`/api/households/${householdId}/budget`, {
    method: 'PUT',
    body: { limits: fullLimits(), goal: { name: 'Hijack', target: 1 } },
  })).status, 403);
  assert.equal((await charlie(`/api/households/${householdId}/entries`, {
    method: 'POST',
    body: { entry: entry({ id: 'p-2' }) },
  })).status, 403);
  assert.equal((await charlie(`/api/households/${householdId}/import`, {
    method: 'POST',
    body: { confirm: true, state: { entries: [] } },
  })).status, 403);
  assert.equal((await charlie(`/api/households/${householdId}/invites`, {
    method: 'POST',
    body: { expiresInMinutes: 60 },
  })).status, 403);
  assert.equal((await charlie(`/api/households/${householdId}/invites`)).status, 403);
  assert.equal((await charlie(`/api/households/${householdId}/invites/${invite.data.invite.id}`, {
    method: 'DELETE',
  })).status, 403);

  // Unauthenticated requests are rejected.
  const anonymous = makeClient(server.base);
  assert.equal((await anonymous(`/api/households/${householdId}`)).status, 401);
  assert.equal((await anonymous(`/api/households/${householdId}/entries`, {
    method: 'POST',
    body: { entry: entry({ id: 'p-3' }) },
  })).status, 401);

  // Invite tokens are stored hashed, and passwords are never stored in plaintext.
  const db = new DatabaseSync(server.dbPath);
  const inviteRow = db.prepare('SELECT token_hash FROM invites WHERE id = ?').get(invite.data.invite.id);
  assert.notEqual(inviteRow.token_hash, invite.data.invite.token);
  assert.equal(inviteRow.token_hash, crypto.createHash('sha256').update(invite.data.invite.token).digest('hex'));
  const userRow = db.prepare('SELECT password_hash, password_salt FROM users WHERE email = ?').get('ravi@example.com');
  assert.notEqual(userRow.password_hash, 'password123');
  assert.ok(userRow.password_salt.length >= 16);
  db.close();
});

test('invites expire, are single-use, and only the owner can create them', async () => {
  const owner = makeClient(server.base);
  const member = makeClient(server.base);
  const other = makeClient(server.base);
  await register(owner, 'Owner', 'owner@example.com');
  await register(member, 'Member', 'member@example.com');
  await register(other, 'Other', 'other@example.com');

  const created = await owner('/api/households', { method: 'POST', body: { name: 'Expiry house' } });
  const householdId = created.data.household.id;

  const expiredInvite = await owner(`/api/households/${householdId}/invites`, {
    method: 'POST',
    body: { expiresInMinutes: 1 },
  });
  const db = new DatabaseSync(server.dbPath);
  db.prepare('UPDATE invites SET expires_at = ? WHERE id = ?').run(Date.now() - 1000, expiredInvite.data.invite.id);
  db.close();
  const expired = await member('/api/invites/accept', {
    method: 'POST',
    body: { token: expiredInvite.data.invite.token },
  });
  assert.equal(expired.status, 410);
  assert.equal(expired.data.code, 'invite_expired');

  const invite = await owner(`/api/households/${householdId}/invites`, {
    method: 'POST',
    body: { expiresInMinutes: 60 },
  });
  const accepted = await member('/api/invites/accept', {
    method: 'POST',
    body: { token: invite.data.invite.token },
  });
  assert.equal(accepted.status, 200);

  const reused = await other('/api/invites/accept', {
    method: 'POST',
    body: { token: invite.data.invite.token },
  });
  assert.equal(reused.status, 409);
  assert.equal(reused.data.code, 'invite_used');

  const memberInvite = await member(`/api/households/${householdId}/invites`, {
    method: 'POST',
    body: { expiresInMinutes: 60 },
  });
  assert.equal(memberInvite.status, 403);
  assert.equal(memberInvite.data.code, 'owner_only');

  const badExpiry = await owner(`/api/households/${householdId}/invites`, {
    method: 'POST',
    body: { expiresInMinutes: 0 },
  });
  assert.equal(badExpiry.status, 400);
});

test('transferring a device ledger is explicit, merges entries, and attributes them to the importer', async () => {
  const owner = makeClient(server.base);
  await register(owner, 'Importer', 'importer@example.com');
  const created = await owner('/api/households', { method: 'POST', body: { name: 'Import house' } });
  const householdId = created.data.household.id;
  assert.equal(created.data.state.entries.length, 0);

  const localState = {
    limitsConfigured: true,
    limits: fullLimits(),
    goal: { name: 'Device goal', target: 300000 },
    entries: [
      entry({ id: 'local-1', merchant: 'Local Shop', amount: 5000, category: 'Household', source: 'manual-log', method: 'cash' }),
      { merchant: 'Legacy Canteen', amount: 41000, category: 'Food', kind: 'paid', time: Date.now() - 1000 },
    ],
  };

  const unconfirmed = await owner(`/api/households/${householdId}/import`, {
    method: 'POST',
    body: { state: localState },
  });
  assert.equal(unconfirmed.status, 400);
  assert.equal(unconfirmed.data.code, 'confirmation_required');

  const imported = await owner(`/api/households/${householdId}/import`, {
    method: 'POST',
    body: { confirm: true, state: localState },
  });
  assert.equal(imported.status, 200);
  assert.equal(imported.data.importedEntries, 2);
  assert.equal(imported.data.skippedEntries, 0);
  assert.equal(imported.data.budgetImported, true);
  assert.equal(imported.data.state.limitsConfigured, true);
  assert.equal(imported.data.state.goal.name, 'Device goal');
  assert.equal(imported.data.state.entries.length, 2);
  assert.ok(imported.data.state.entries.every(item => item.memberName === 'Importer'));
  assert.ok(imported.data.state.entries.some(item => item.merchant === 'Legacy Canteen' && item.category === 'Eating Out'));

  const again = await owner(`/api/households/${householdId}/import`, {
    method: 'POST',
    body: { confirm: true, state: localState },
  });
  assert.equal(again.status, 200);
  assert.equal(again.data.importedEntries, 0);
  assert.equal(again.data.skippedEntries, 2);
  assert.equal(again.data.state.entries.length, 2);
});
