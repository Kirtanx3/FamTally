import test from 'node:test';
import assert from 'node:assert/strict';

import { categories, suggestedLimits } from '../budget.mjs';
import {
  DEFAULT_GOAL,
  normalizeLimits,
  normalizeGoal,
  normalizeEntry,
  validateBudgetInput,
  normalizeImportState,
} from '../ledger.mjs';

const validLimits = () => ({ ...suggestedLimits });

test('normalizeLimits fills missing categories and reports validity', () => {
  const full = normalizeLimits(validLimits());
  assert.equal(full.valid, true);
  assert.deepEqual(full.limits, suggestedLimits);

  const partial = normalizeLimits({ 'Groceries & Bakery': 500000 });
  assert.equal(partial.valid, false);
  assert.equal(partial.limits['Groceries & Bakery'], 500000);
  assert.equal(partial.limits.Fuel, suggestedLimits.Fuel);
  assert.equal(Object.keys(partial.limits).length, categories.length);
});

test('normalizeGoal falls back to the default goal', () => {
  assert.deepEqual(normalizeGoal(null), DEFAULT_GOAL);
  assert.deepEqual(normalizeGoal({ name: '  Trip  ', target: 12345 }), { name: 'Trip', target: 12345 });
  assert.deepEqual(normalizeGoal({ name: '', target: -1 }), DEFAULT_GOAL);
});

test('normalizeEntry sanitises fields and never trusts client attribution', () => {
  const raw = {
    id: 'p-1',
    merchant: '  Sunrise Bakery  ',
    amount: 14000,
    category: 'Food',
    kind: 'paid',
    time: 1700000000000,
    source: 'qr',
    method: 'upi',
    confirmed: 'not-trusted',
    memberId: 'mallory',
    memberName: 'Mallory',
    addedBy: { id: 'mallory', name: 'Mallory' },
    extra: 'drop me',
    upi: { pa: 'sunrise.bakery@okaxis', pn: 'Sunrise Bakery', fixedAmount: true, signed: false, raw: 'upi://pay?pa=sunrise.bakery@okaxis', extra: 'drop' },
  };
  const entry = normalizeEntry(raw, { requireId: true });
  assert.equal(entry.id, 'p-1');
  assert.equal(entry.merchant, 'Sunrise Bakery');
  assert.equal(entry.category, 'Eating Out');
  assert.equal(entry.legacyCategory, 'Food');
  assert.equal(entry.confirmed, 'user-confirmed');
  assert.equal(entry.memberId, undefined);
  assert.equal(entry.memberName, undefined);
  assert.equal(entry.addedBy, undefined);
  assert.equal(entry.extra, undefined);
  assert.deepEqual(entry.upi, {
    pa: 'sunrise.bakery@okaxis',
    pn: 'Sunrise Bakery',
    fixedAmount: true,
    signed: false,
    raw: 'upi://pay?pa=sunrise.bakery@okaxis',
  });
});

test('normalizeEntry validates required fields and id', () => {
  const base = { id: 'p-1', merchant: 'Shop', amount: 100, category: 'Other', kind: 'paid', time: 1 };
  assert.ok(normalizeEntry(base, { requireId: true }));
  assert.equal(normalizeEntry({ ...base, id: '' }, { requireId: true }), null);
  assert.ok(normalizeEntry({ ...base, id: '' }));
  assert.equal(normalizeEntry({ ...base, amount: 0 }), null);
  assert.equal(normalizeEntry({ ...base, amount: 1.5 }), null);
  assert.equal(normalizeEntry({ ...base, merchant: '   ' }), null);
  assert.equal(normalizeEntry({ ...base, kind: 'other' }), null);
  assert.equal(normalizeEntry({ ...base, time: NaN }), null);
  assert.equal(normalizeEntry(null), null);
});

test('skipped entries do not get a confirmed flag', () => {
  const entry = normalizeEntry({ id: 's-1', merchant: 'Shop', amount: 500, category: 'Other', kind: 'skipped', time: 1, confirmed: 'user-confirmed' });
  assert.equal(entry.kind, 'skipped');
  assert.equal(entry.confirmed, undefined);
  assert.equal(entry.method, undefined);
});

test('validateBudgetInput accepts a complete budget and rejects bad input', () => {
  const good = validateBudgetInput({ limits: validLimits(), goal: { name: 'Trip', target: 200000 } });
  assert.equal(good.ok, true);
  assert.deepEqual(good.limits, suggestedLimits);
  assert.deepEqual(good.goal, { name: 'Trip', target: 200000 });

  assert.equal(validateBudgetInput(null).ok, false);
  assert.equal(validateBudgetInput({ limits: { ...validLimits(), Fuel: -1 }, goal: { name: 'Trip', target: 1 } }).ok, false);
  assert.equal(validateBudgetInput({ limits: { ...validLimits(), Fuel: 1.5 }, goal: { name: 'Trip', target: 1 } }).ok, false);
  const missing = { ...validLimits() };
  delete missing.Fuel;
  assert.equal(validateBudgetInput({ limits: missing, goal: { name: 'Trip', target: 1 } }).ok, false);
  const zero = Object.fromEntries(categories.map(category => [category, 0]));
  assert.equal(validateBudgetInput({ limits: zero, goal: { name: 'Trip', target: 1 } }).ok, false);
  assert.equal(validateBudgetInput({ limits: validLimits(), goal: { name: '', target: 1 } }).ok, false);
  assert.equal(validateBudgetInput({ limits: validLimits(), goal: { name: 'Trip', target: 0 } }).ok, false);
});

test('normalizeImportState keeps legacy entries and only marks configured budgets', () => {
  const state = normalizeImportState({
    limitsConfigured: true,
    limits: validLimits(),
    goal: { name: 'Trip', target: 200000 },
    entries: [
      { merchant: 'Campus Canteen', amount: 41000, category: 'Food', kind: 'paid', time: 1700000000000 },
      { merchant: 'Bad', amount: -1, category: 'Other', kind: 'paid', time: 1 },
    ],
  });
  assert.equal(state.limitsConfigured, true);
  assert.equal(state.entries.length, 1);
  assert.equal(state.entries[0].category, 'Eating Out');
  assert.equal(state.entries[0].id, undefined);

  const unconfigured = normalizeImportState({ limitsConfigured: false, limits: validLimits(), goal: null, entries: [] });
  assert.equal(unconfigured.limitsConfigured, false);
  assert.deepEqual(unconfigured.goal, DEFAULT_GOAL);
  assert.equal(normalizeImportState(null), null);
});
