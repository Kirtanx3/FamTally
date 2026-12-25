import test from 'node:test';
import assert from 'node:assert/strict';

import {
  categories,
  suggestedLimits,
  legacyCategoryMap,
  parseAmount,
  startOfMonth,
  endOfMonth,
  monthKey,
  monthLabel,
  entriesInMonth,
  spentInMonth,
  remaining,
  householdTotals,
  savedTotal,
  goalPercent,
  suggestCategory,
} from '../budget.mjs';
import { parseUpiUri, buildHandoff, createManualPayment, isValidVpa } from '../upi.mjs';

const baseState = () => ({
  version: 2,
  limitsConfigured: true,
  limits: { ...suggestedLimits },
  goal: { name: 'Weekend trip', target: 200000 },
  entries: [],
});

test('household categories and suggested monthly limits are defined', () => {
  assert.deepEqual(categories, [
    'Groceries & Bakery',
    'Fuel',
    'Bills',
    'Household',
    'Eating Out',
    'Transport',
    'Health',
    'School & Kids',
    'Personal Care',
    'Other',
  ]);
  for (const category of categories) {
    assert.ok(Number.isInteger(suggestedLimits[category]) && suggestedLimits[category] > 0, category);
  }
  assert.equal(suggestedLimits['Groceries & Bakery'], 500000);
});

test('parseAmount keeps the existing rules', () => {
  assert.equal(parseAmount('140'), 14000);
  assert.equal(parseAmount('140.5'), 14050);
  assert.equal(parseAmount('140.50'), 14050);
  assert.equal(parseAmount('0.01'), 1);
  assert.equal(parseAmount(' 12.34 '), 1234);
  assert.equal(parseAmount('0'), 0);
  assert.equal(parseAmount('140.999'), null);
  assert.equal(parseAmount('-5'), null);
  assert.equal(parseAmount('1,000'), null);
  assert.equal(parseAmount('abc'), null);
  assert.equal(parseAmount(''), null);
  assert.equal(parseAmount(null), null);
});

test('calendar-month boundaries and labels are local-time based', () => {
  const december = new Date(2026, 11, 15, 12, 0, 0);
  assert.equal(startOfMonth(december), new Date(2026, 11, 1, 0, 0, 0, 0).getTime());
  assert.equal(endOfMonth(december), new Date(2027, 0, 1, 0, 0, 0, 0).getTime());
  assert.equal(monthKey(december), '2026-12');
  assert.equal(monthLabel(december), 'December 2026');
  assert.equal(monthLabel('2027-01'), 'January 2027');

  const february = new Date(2028, 1, 10, 9, 0, 0);
  assert.equal(endOfMonth(february), new Date(2028, 2, 1, 0, 0, 0, 0).getTime());
  assert.equal(monthKey(february), '2028-02');
});

test('remaining counts only paid entries in the current calendar month', () => {
  const now = new Date(2026, 11, 25, 12, 0, 0);
  const state = baseState();
  state.entries = [
    { kind: 'paid', category: 'Groceries & Bakery', amount: 14000, time: new Date(2026, 11, 2, 10, 0, 0).getTime() },
    { kind: 'skipped', category: 'Groceries & Bakery', amount: 50000, time: new Date(2026, 11, 3, 10, 0, 0).getTime() },
    { kind: 'paid', category: 'Groceries & Bakery', amount: 9999, time: new Date(2026, 10, 30, 23, 59, 0).getTime() },
    { kind: 'paid', category: 'Groceries & Bakery', amount: 8888, time: new Date(2027, 0, 1, 0, 0, 0).getTime() },
    { kind: 'paid', category: 'Fuel', amount: 5000, time: new Date(2026, 11, 4, 10, 0, 0).getTime() },
  ];
  assert.equal(spentInMonth(state, 'Groceries & Bakery', now), 14000);
  assert.equal(remaining(state, 'Groceries & Bakery', now), 486000);
  assert.equal(spentInMonth(state, 'Fuel', now), 5000);
  assert.equal(remaining(state, 'Fuel', now), 295000);
  assert.equal(remaining(state, 'Bills', now), 400000);
  assert.equal(entriesInMonth(state, now).length, 3);
});

test('remaining returns null when a category has no configured limit', () => {
  const state = baseState();
  delete state.limits.Fuel;
  assert.equal(remaining(state, 'Fuel', new Date(2026, 11, 15)), null);
});

test('household totals sum limits and all paid entries in the month', () => {
  const now = new Date(2026, 11, 25, 12, 0, 0);
  const state = baseState();
  state.entries = [
    { kind: 'paid', category: 'Groceries & Bakery', amount: 14000, time: new Date(2026, 11, 2, 10, 0, 0).getTime() },
    { kind: 'paid', category: 'Fuel', amount: 50000, time: new Date(2026, 11, 4, 10, 0, 0).getTime() },
    { kind: 'skipped', category: 'Bills', amount: 120000, time: new Date(2026, 11, 5, 10, 0, 0).getTime() },
    { kind: 'paid', category: 'Bills', amount: 120000, time: new Date(2026, 10, 5, 10, 0, 0).getTime() },
  ];
  const totals = householdTotals(state, now);
  assert.equal(totals.limit, 2300000);
  assert.equal(totals.spent, 64000);
  assert.equal(totals.remaining, 2236000);
});

test('skipping never changes a category balance and adds to the goal', () => {
  const now = new Date(2026, 11, 25, 12, 0, 0);
  const state = baseState();
  state.entries = [{ kind: 'paid', category: 'Groceries & Bakery', amount: 14000, time: now.getTime() - 1000 }];
  const before = remaining(state, 'Groceries & Bakery', now);
  const skipped = {
    ...state,
    entries: [{ kind: 'skipped', category: 'Groceries & Bakery', amount: 14000, time: now.getTime() }, ...state.entries],
  };
  assert.equal(remaining(skipped, 'Groceries & Bakery', now), before);
  assert.equal(spentInMonth(skipped, 'Groceries & Bakery', now), 14000);
  assert.equal(savedTotal(skipped), 14000);
  assert.equal(goalPercent(skipped), 7);
  assert.equal(savedTotal(state), 0);
});

test('demo numbers: ₹5,000 groceries budget and a ₹140 bakery purchase', () => {
  const now = new Date(2026, 11, 25, 12, 0, 0);
  const state = baseState();
  state.limits['Groceries & Bakery'] = 500000;
  const before = remaining(state, 'Groceries & Bakery', now);
  assert.equal(before, 500000);
  const after = {
    ...state,
    entries: [{ kind: 'paid', category: 'Groceries & Bakery', amount: 14000, time: now.getTime() }],
  };
  assert.equal(spentInMonth(after, 'Groceries & Bakery', now), 14000);
  assert.equal(remaining(after, 'Groceries & Bakery', now), 486000);
  const totals = householdTotals(after, now);
  assert.equal(totals.spent, 14000);
  assert.equal(totals.remaining, totals.limit - 14000);
});

test('the next calendar month starts with fresh spending totals while old entries remain', () => {
  const december = new Date(2026, 11, 25, 12, 0, 0);
  const january = new Date(2027, 0, 5, 12, 0, 0);
  const state = baseState();
  state.entries = [
    { kind: 'paid', category: 'Groceries & Bakery', amount: 14000, time: new Date(2026, 11, 15, 12, 0, 0).getTime() },
  ];
  assert.equal(spentInMonth(state, 'Groceries & Bakery', december), 14000);
  assert.equal(remaining(state, 'Groceries & Bakery', december), 486000);
  assert.equal(spentInMonth(state, 'Groceries & Bakery', january), 0);
  assert.equal(remaining(state, 'Groceries & Bakery', january), 500000);
  assert.equal(householdTotals(state, january).spent, 0);
  assert.equal(entriesInMonth(state, december).length, 1);
  assert.equal(entriesInMonth(state, january).length, 0);
  assert.equal(state.entries.length, 1);
});

test('legacy weekly categories map to household categories', () => {
  assert.equal(legacyCategoryMap.Food, 'Eating Out');
  assert.equal(legacyCategoryMap.Travel, 'Transport');
  assert.equal(legacyCategoryMap.Shopping, 'Household');
  assert.equal(legacyCategoryMap.Other, 'Other');
});

test('suggestCategory recognises bakeries, petrol stations and other household payees', () => {
  assert.equal(suggestCategory('Sunrise Bakery').category, 'Groceries & Bakery');
  assert.equal(suggestCategory('Shree Petrol Pump').category, 'Fuel');
  assert.equal(suggestCategory('City Electricity Board').category, 'Bills');
  assert.equal(suggestCategory('Campus Café').category, 'Eating Out');
  assert.equal(suggestCategory('City Book Store').category, 'School & Kids');
  assert.equal(suggestCategory('Corner Kirana').category, 'Groceries & Bakery');
  assert.equal(suggestCategory('Green Basket Groceries').category, 'Groceries & Bakery');
  assert.equal(suggestCategory('City Power').category, 'Bills');
  assert.equal(suggestCategory('Corner Shop'), null);
  assert.equal(suggestCategory('Seashell Store'), null);
  assert.equal(suggestCategory('', null, undefined), null);
  assert.equal(suggestCategory('Bakery', 'bread and cakes').category, 'Groceries & Bakery');
});

test('parseUpiUri reads a fixed-amount merchant QR', () => {
  const raw = 'upi://pay?pa=campus.cafe@okaxis&pn=Campus%20Caf%C3%A9&am=140.00&cu=INR&tn=Filter%20coffee';
  const result = parseUpiUri(raw);
  assert.equal(result.ok, true);
  assert.equal(result.payment.pa, 'campus.cafe@okaxis');
  assert.equal(result.payment.pn, 'Campus Café');
  assert.equal(result.payment.amount, 14000);
  assert.equal(result.payment.fixedAmount, true);
  assert.equal(result.payment.signed, false);
  assert.equal(result.payment.raw, raw);
  assert.equal(result.payment.note, 'Filter coffee');
});

test('parseUpiUri reads a QR without an amount and asks for one later', () => {
  const result = parseUpiUri('upi://pay?pa=chai.point@ybl&pn=Chai+Point&cu=INR');
  assert.equal(result.ok, true);
  assert.equal(result.payment.pn, 'Chai Point');
  assert.equal(result.payment.amount, null);
  assert.equal(result.payment.fixedAmount, false);
});

test('parseUpiUri accepts a missing payee name but keeps the payee address', () => {
  const result = parseUpiUri('upi://pay?pa=corner.kirana@okhdfcbank&am=60.00&cu=INR');
  assert.equal(result.ok, true);
  assert.equal(result.payment.pn, '');
  assert.equal(result.payment.pa, 'corner.kirana@okhdfcbank');
  assert.equal(result.payment.amount, 6000);
});

test('parseUpiUri rejects invalid and unsupported codes with actionable errors', () => {
  const cases = [
    ['', 'empty'],
    ['   ', 'empty'],
    ['https://example.com/pay?pa=campus.cafe@okaxis', 'not-upi-link'],
    ['bitcoin:bc1qdemoaddress?amount=0.001', 'unsupported-scheme'],
    ['mailto:shop@example.com', 'unsupported-scheme'],
    ['campus.cafe@okaxis', 'vpa-only'],
    ['just some text', 'not-upi'],
    ['upi://collect?pa=campus.cafe@okaxis', 'unsupported-upi'],
    ['upi://pay?pn=Campus%20Caf%C3%A9&am=140.00', 'missing-payee'],
    ['upi://pay?pa=not-a-vpa&pn=Campus&am=140.00', 'invalid-payee'],
    ['upi://pay?pa=campus.cafe@okaxis&pn=Campus&am=abc', 'invalid-amount'],
    ['upi://pay?pa=campus.cafe@okaxis&pn=Campus&am=0', 'invalid-amount'],
    ['upi://pay?pa=campus.cafe@okaxis&pn=Campus&am=140.999', 'invalid-amount'],
    ['upi://pay?pa=campus.cafe@okaxis&pa=other@ybl&pn=Campus&am=140.00', 'duplicate-param'],
    ['upi://pay?pa=campus.cafe@okaxis&pn=Campus&am=140.00&am=150.00', 'duplicate-param'],
    ['upi://pay?pa=campus.cafe@okaxis&pn=Campus&am=10.00&cu=USD', 'unsupported-currency'],
    ['upi://pay?pa=campus.cafe@okaxis&pn=%E0%A4%A', 'malformed'],
    ['upi://pay?pa=campus.cafe@okaxis\n&pn=Campus', 'invalid-upi'],
    ['upi://pay?pa=campus.cafe@okaxis&pn=' + 'a'.repeat(5000), 'too-long'],
  ];
  for (const [raw, code] of cases) {
    const result = parseUpiUri(raw);
    assert.equal(result.ok, false, `expected failure for ${raw.slice(0, 60)}`);
    assert.equal(result.code, code, `wrong code for ${raw.slice(0, 60)}`);
    assert.ok(result.title.length > 0);
    assert.ok(result.message.length > 0);
  }
  const vpaOnly = parseUpiUri('campus.cafe@okaxis');
  assert.equal(vpaOnly.prefill.vpa, 'campus.cafe@okaxis');
});

test('buildHandoff preserves fixed and signed payment details byte-for-byte', () => {
  const fixedRaw = 'upi://pay?pa=campus.cafe@okaxis&pn=Campus%20Caf%C3%A9&am=140.00&cu=INR&tn=Filter%20coffee';
  const fixed = parseUpiUri(fixedRaw).payment;
  const fixedHandoff = buildHandoff(fixed, 14000);
  assert.equal(fixedHandoff.ok, true);
  assert.equal(fixedHandoff.mode, 'original');
  assert.equal(fixedHandoff.uri, fixedRaw);

  const signedRaw = 'upi://pay?pa=bookstore@okicici&pn=City%20Book%20Store&am=99.00&cu=INR&sign=MEUCIQDf3x%2BdemoSignatureNotARealBank%3D%3D&mode=04&orgid=159761';
  const signed = parseUpiUri(signedRaw).payment;
  assert.equal(signed.signed, true);
  const signedHandoff = buildHandoff(signed, 9900);
  assert.equal(signedHandoff.ok, true);
  assert.equal(signedHandoff.mode, 'original');
  assert.equal(signedHandoff.uri, signedRaw);
  assert.ok(signedHandoff.uri.includes('sign=MEUCIQDf3x%2BdemoSignatureNotARealBank%3D%3D'));
  assert.ok(signedHandoff.uri.includes('mode=04'));
  assert.ok(signedHandoff.uri.includes('orgid=159761'));
});

test('buildHandoff refuses to change a fixed amount or a signed QR without an amount', () => {
  const fixed = parseUpiUri('upi://pay?pa=campus.cafe@okaxis&pn=Campus&am=140.00&cu=INR').payment;
  const mismatch = buildHandoff(fixed, 15000);
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.reason, 'amount-mismatch');

  const signedNoAmountRaw = 'upi://pay?pa=bookstore@okicici&pn=City%20Book%20Store&cu=INR&sign=MEUCIQDf3x%2BdemoSignatureNotARealBank%3D%3D';
  const signedNoAmount = parseUpiUri(signedNoAmountRaw).payment;
  assert.equal(signedNoAmount.signed, true);
  assert.equal(signedNoAmount.fixedAmount, false);
  const refused = buildHandoff(signedNoAmount, 9900);
  assert.equal(refused.ok, false);
  assert.equal(refused.reason, 'signed-no-amount');
  assert.match(refused.message, /signature/i);
});

test('buildHandoff appends the checked amount to an unsigned QR without an amount', () => {
  const raw = 'upi://pay?pa=chai.point@ybl&pn=Chai%20Point&cu=INR&tn=Cutting%20chai';
  const payment = parseUpiUri(raw).payment;
  const result = buildHandoff(payment, 2500);
  assert.equal(result.ok, true);
  assert.equal(result.mode, 'amount-added');
  assert.equal(result.uri, `${raw}&am=25.00`);
  assert.ok(result.uri.startsWith(raw));
  assert.equal(result.uri.match(/pa=/g).length, 1);
  assert.ok(result.uri.includes('pa=chai.point@ybl'));
  assert.ok(result.uri.includes('tn=Cutting%20chai'));

  const noCuRaw = 'upi://pay?pa=chai.point@ybl&pn=Chai%20Point';
  const noCu = parseUpiUri(noCuRaw).payment;
  const noCuResult = buildHandoff(noCu, 14000);
  assert.equal(noCuResult.uri, `${noCuRaw}&am=140.00&cu=INR`);
});

test('buildHandoff handles manual payments and missing UPI details', () => {
  const manual = createManualPayment({ vpa: 'campus.cafe@okaxis', name: 'Campus Café', amountText: '140' });
  assert.equal(manual.ok, true);
  assert.equal(manual.payment.amount, 14000);
  assert.equal(manual.payment.fixedAmount, false);
  const handoff = buildHandoff(manual.payment, 14000);
  assert.equal(handoff.ok, true);
  assert.equal(handoff.uri, 'upi://pay?pa=campus.cafe@okaxis&pn=Campus%20Caf%C3%A9&cu=INR&am=140.00');

  const noUpi = buildHandoff(null, 14000);
  assert.equal(noUpi.ok, false);
  assert.equal(noUpi.reason, 'no-upi');

  const invalidAmount = buildHandoff(manual.payment, 0);
  assert.equal(invalidAmount.ok, false);
  assert.equal(invalidAmount.reason, 'invalid-amount');

  const tampered = buildHandoff({ raw: 'javascript:alert(1)', fixedAmount: true, amount: 14000 }, 14000);
  assert.equal(tampered.ok, false);
  assert.equal(tampered.reason, 'invalid-upi');
});

test('createManualPayment validates typed details', () => {
  assert.equal(createManualPayment({ vpa: 'not-a-vpa', name: 'Shop' }).code, 'invalid-vpa');
  assert.equal(createManualPayment({ vpa: 'shop@ybl', name: '   ' }).code, 'missing-name');
  assert.equal(createManualPayment({ vpa: 'shop@ybl', name: 'Shop', amountText: '0' }).code, 'invalid-amount');
  assert.equal(createManualPayment({ vpa: 'shop@ybl', name: 'Shop', amountText: '12.345' }).code, 'invalid-amount');
  const blank = createManualPayment({ vpa: 'shop@ybl', name: 'Shop', amountText: '' });
  assert.equal(blank.ok, true);
  assert.equal(blank.payment.amount, null);
  assert.equal(blank.payment.raw, 'upi://pay?pa=shop@ybl&pn=Shop&cu=INR');
});

test('VPA validation accepts common handles and rejects malformed ones', () => {
  for (const vpa of ['campus.cafe@okaxis', '9876543210@ybl', 'a@upi', 'shop_1@okhdfcbank', 'x-y.z@paytm']) {
    assert.equal(isValidVpa(vpa), true, vpa);
  }
  for (const vpa of ['', 'shop', '@ybl', 'shop@', 'shop@@ybl', 'shop@y', 'shop name@ybl', 'shop@ybl/path']) {
    assert.equal(isValidVpa(vpa), false, vpa);
  }
});
