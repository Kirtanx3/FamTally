import test from 'node:test';
import assert from 'node:assert/strict';

import { categories, parseAmount, remaining, savedTotal, goalPercent, startOfWeek } from '../budget.mjs';
import { parseUpiUri, buildHandoff, createManualPayment, isValidVpa } from '../upi.mjs';

const baseState = () => ({
  limits: { Food: 50000, Travel: 35000, Shopping: 30000, Other: 20000 },
  goal: { name: 'Weekend trip', target: 200000 },
  entries: [],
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

test('remaining counts only paid entries in the current week', () => {
  const now = new Date('2026-12-25T12:00:00');
  const monday = startOfWeek(now);
  const state = baseState();
  state.entries = [
    { kind: 'paid', category: 'Food', amount: 41000, time: monday + 1000 },
    { kind: 'skipped', category: 'Food', amount: 14000, time: monday + 2000 },
    { kind: 'paid', category: 'Food', amount: 9999, time: monday - 1000 },
    { kind: 'paid', category: 'Travel', amount: 5000, time: monday + 3000 },
  ];
  assert.equal(remaining(state, 'Food', now), 9000);
  assert.equal(remaining(state, 'Travel', now), 30000);
  assert.equal(remaining(state, 'Shopping', now), 30000);
});

test('skipping never changes a category balance and adds to the goal', () => {
  const now = new Date('2026-12-25T12:00:00');
  const state = baseState();
  state.entries = [{ kind: 'paid', category: 'Food', amount: 41000, time: now.getTime() - 1000 }];
  const before = remaining(state, 'Food', now);
  const skipped = { ...state, entries: [{ kind: 'skipped', category: 'Food', amount: 14000, time: now.getTime() }, ...state.entries] };
  assert.equal(remaining(skipped, 'Food', now), before);
  assert.equal(savedTotal(skipped), 14000);
  assert.equal(goalPercent(skipped), 7);
  assert.equal(savedTotal(state), 0);
});

test('sample numbers: ₹140 food with ₹90 remaining goes ₹50 over', () => {
  const now = new Date('2026-12-25T12:00:00');
  const state = baseState();
  state.entries = [{ kind: 'paid', category: 'Food', amount: 41000, time: now.getTime() - 1000 }];
  const before = remaining(state, 'Food', now);
  assert.equal(before, 9000);
  assert.equal(before - 14000, -5000);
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

test('categories stay unchanged', () => {
  assert.deepEqual(categories, ['Food', 'Travel', 'Shopping', 'Other']);
});
