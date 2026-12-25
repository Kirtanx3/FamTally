import { parseAmount } from './budget.mjs';

// UPI IDs look like name@bank. Keep this deliberately strict: the payee address
// is the one field we must never "repair" or guess.
const VPA_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}@[A-Za-z][A-Za-z0-9.-]{1,63}$/;
const MAX_PAYLOAD = 4096;

export function isValidVpa(value) {
  return typeof value === 'string' && VPA_RE.test(value.trim());
}

function fail(code, title, message, extra = {}) {
  return { ok: false, code, title, message, ...extra };
}

function decode(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

function cleanText(value, max = 80) {
  return String(value ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

function parseQuery(raw) {
  const qIndex = raw.indexOf('?');
  if (qIndex === -1) return { params: [], error: null };
  let query = raw.slice(qIndex + 1);
  const hash = query.indexOf('#');
  if (hash !== -1) query = query.slice(0, hash);

  const params = [];
  for (const part of query.split('&')) {
    if (!part) continue;
    const eq = part.indexOf('=');
    const rawKey = eq === -1 ? part : part.slice(0, eq);
    const rawValue = eq === -1 ? '' : part.slice(eq + 1);
    const key = decode(rawKey);
    const value = decode(rawValue);
    if (key === null || value === null) return { params: [], error: 'malformed' };
    params.push({ key, rawKey, rawValue, value });
  }
  return { params, error: null };
}

function formatAmountParam(paise) {
  return (paise / 100).toFixed(2);
}

function formatInr(paise) {
  return `₹${(paise / 100).toFixed(2)}`;
}

/**
 * Parse a merchant UPI QR payload (upi://pay?...).
 * Returns { ok: true, payment } or { ok: false, code, title, message }.
 * The original raw string is kept untouched so signed/fixed requests can be
 * handed to a UPI app exactly as the merchant encoded them.
 */
export function parseUpiUri(rawInput) {
  if (typeof rawInput !== 'string') {
    return fail('empty', 'Empty QR code', 'That QR code is empty. Ask the shop for another QR, or enter the UPI details manually.');
  }
  const raw = rawInput.trim();
  if (!raw) {
    return fail('empty', 'Empty QR code', 'That QR code is empty. Ask the shop for another QR, or enter the UPI details manually.');
  }
  if (raw.length > MAX_PAYLOAD) {
    return fail('too-long', 'QR code too large', 'This QR contains too much data to be a UPI payment code. Ask the shop for their payment QR, or enter the UPI details manually.');
  }
  if (/[\u0000-\u001f\u007f]/.test(raw)) {
    return fail('invalid-upi', 'This UPI link is damaged', 'This UPI link contains unexpected control characters. Ask the shop to regenerate the QR, or enter the UPI details manually.');
  }

  if (!/^upi:/i.test(raw)) {
    if (/^https?:\/\//i.test(raw)) {
      return fail('not-upi-link', 'This is a website link, not a UPI payment', 'This QR opens a website. Ruk Ja only checks UPI payments. Scan the shop’s payment QR or enter the UPI ID manually.');
    }
    const schemeMatch = raw.match(/^([a-z][a-z0-9+.-]*):/i);
    if (schemeMatch) {
      const scheme = schemeMatch[1].toLowerCase();
      return fail('unsupported-scheme', 'Unsupported QR code', `This QR uses “${scheme}:”, which isn’t a UPI payment code. Ruk Ja only checks UPI payments. Ask the shop for their UPI QR.`, { scheme });
    }
    if (isValidVpa(raw)) {
      return fail('vpa-only', 'This QR has a UPI ID, not a payment link', `This QR only contains the UPI ID ${raw}. Use “Enter UPI details manually” to continue.`, { prefill: { vpa: raw } });
    }
    return fail('not-upi', 'Not a UPI payment QR', 'This QR doesn’t contain a UPI payment request. Ask the shop for their UPI QR, or enter the UPI details manually.');
  }

  const match = raw.match(/^upi:(?:\/\/)?([^/?#]*)([^?#]*)(\?[^#]*)?(?:#.*)?$/i);
  if (!match) {
    return fail('invalid-upi', 'This UPI link is damaged', 'Ruk Ja couldn’t read this UPI link. Ask the shop to regenerate the QR, or enter the UPI details manually.');
  }
  const host = match[1].toLowerCase();
  const path = match[2];
  if (host !== 'pay' || path) {
    return fail('unsupported-upi', 'Unsupported UPI code', 'This UPI code isn’t a payment request (expected upi://pay). Ask the shop for their payment QR, or enter the UPI details manually.');
  }

  const { params, error } = parseQuery(raw);
  if (error) {
    return fail('malformed', 'This UPI link is damaged', 'Some characters in this UPI link are malformed. Ask the shop to regenerate the QR, or enter the UPI details manually.');
  }

  const byKey = new Map();
  for (const param of params) {
    const key = param.key.toLowerCase();
    if (!byKey.has(key)) byKey.set(key, []);
    byKey.get(key).push(param);
  }

  for (const key of ['pa', 'am', 'cu', 'sign']) {
    if ((byKey.get(key)?.length ?? 0) > 1) {
      return fail('duplicate-param', 'This QR is ambiguous', `This QR lists more than one “${key}” value, so Ruk Ja can’t tell which payment is intended. Ask the shop for a fresh QR.`);
    }
  }

  const paParam = byKey.get('pa')?.[0];
  if (!paParam || !paParam.value.trim()) {
    return fail('missing-payee', 'This QR is missing a payee', 'This UPI QR doesn’t include a payee address (pa). Ask the shop for a fresh QR, or enter the UPI ID manually.');
  }
  const pa = paParam.value.trim();
  if (!isValidVpa(pa)) {
    return fail('invalid-payee', 'This QR has an invalid payee address', `The payee address “${cleanText(pa, 60)}” doesn’t look like a UPI ID (name@bank). Ask the shop to check their QR, or enter the UPI ID manually.`);
  }

  const pnParam = byKey.get('pn')?.[0];
  const pn = cleanText((pnParam?.value ?? '').replace(/\+/g, ' '), 80);

  const amParam = byKey.get('am')?.[0];
  let amount = null;
  if (amParam) {
    const amText = amParam.value.trim();
    amount = parseAmount(amText);
    if (amount === null || amount <= 0) {
      return fail('invalid-amount', 'This QR has an invalid amount', `The amount “${cleanText(amText, 30) || '(blank)'}” in this QR isn’t valid. Ask the shop to regenerate the QR, or enter the UPI details manually.`);
    }
  }

  const cuParam = byKey.get('cu')?.[0];
  if (cuParam && cuParam.value.trim().toUpperCase() !== 'INR') {
    return fail('unsupported-currency', 'Unsupported currency', `This QR asks for payment in “${cleanText(cuParam.value, 12) || '(blank)'}”. Ruk Ja only checks INR payments.`);
  }

  const signParam = byKey.get('sign')?.[0];
  const tnParam = byKey.get('tn')?.[0];
  const trParam = byKey.get('tr')?.[0];

  return {
    ok: true,
    payment: {
      raw,
      pa,
      pn,
      amount,
      fixedAmount: Boolean(amParam),
      signed: Boolean(signParam),
      hasCu: Boolean(cuParam),
      currency: 'INR',
      note: cleanText((tnParam?.value ?? '').replace(/\+/g, ' '), 120),
      tr: cleanText(trParam?.value ?? '', 64),
      params: params.map(param => ({ key: param.key, value: param.value })),
      source: 'qr',
    },
  };
}

/**
 * Build the URI handed to a UPI app on an explicit tap.
 * - Fixed-amount or signed QRs are handed off byte-for-byte as scanned.
 * - Unsigned QRs without an amount get am=<checked amount> appended; every
 *   original parameter (payee, note, reference, etc.) stays untouched.
 * - A signed QR without an amount cannot be changed safely, so handoff is
 *   refused and the app offers manual checkout instead.
 */
export function buildHandoff(payment, amountPaise) {
  if (!payment || typeof payment.raw !== 'string' || !payment.raw) {
    return { ok: false, reason: 'no-upi', message: 'No UPI QR was scanned, so there’s no payment link to hand off. Open your UPI app and pay manually using the details below.' };
  }
  if (!/^upi:(?:\/\/)?pay\?/i.test(payment.raw)) {
    return { ok: false, reason: 'invalid-upi', message: 'This payment link isn’t a valid UPI payment request, so Ruk Ja can’t hand it off. Pay manually in your UPI app using the details below.' };
  }
  if (!Number.isInteger(amountPaise) || amountPaise <= 0) {
    return { ok: false, reason: 'invalid-amount', message: 'Enter an amount above ₹0 before opening a UPI app.' };
  }
  if (payment.fixedAmount) {
    if (payment.amount !== amountPaise) {
      return { ok: false, reason: 'amount-mismatch', message: `This QR fixes the amount at ${formatInr(payment.amount)}. Ruk Ja can’t change it without breaking the shop’s payment request.` };
    }
    return { ok: true, uri: payment.raw, mode: 'original', message: 'Uses the original QR payment link, including its fixed amount and any signature.' };
  }
  if (payment.signed) {
    return { ok: false, reason: 'signed-no-amount', message: 'This QR is signed but has no amount. Adding an amount would break the shop’s signature, so Ruk Ja can’t hand it off safely. Pay manually in your UPI app using the details below.' };
  }

  const hashIndex = payment.raw.indexOf('#');
  const base = hashIndex === -1 ? payment.raw : payment.raw.slice(0, hashIndex);
  const fragment = hashIndex === -1 ? '' : payment.raw.slice(hashIndex);
  const separator = base.includes('?') ? (/[?&]$/.test(base) ? '' : '&') : '?';
  let uri = `${base}${separator}am=${formatAmountParam(amountPaise)}`;
  if (!payment.hasCu) uri += '&cu=INR';
  uri += fragment;
  return { ok: true, uri, mode: 'amount-added', message: 'Adds the checked amount to the shop’s original payment link. Payee and other details are unchanged.' };
}

/**
 * Build a payment request from details typed by the user when no QR is
 * available. The amount is left out of the raw link so buildHandoff can add
 * the amount the user actually checked against their budget.
 */
export function createManualPayment({ vpa, name, amountText = '' }) {
  const cleanVpa = String(vpa ?? '').trim();
  const cleanName = cleanText(name, 80);
  if (!isValidVpa(cleanVpa)) {
    return fail('invalid-vpa', 'Check the UPI ID', 'Enter a UPI ID like name@bank (for example, campus.cafe@okaxis).');
  }
  if (!cleanName) {
    return fail('missing-name', 'Add a payee name', 'Enter the shop or person’s name so the budget check is clear.');
  }
  let amount = null;
  if (String(amountText).trim() !== '') {
    amount = parseAmount(String(amountText));
    if (amount === null || amount <= 0) {
      return fail('invalid-amount', 'Check the amount', 'Enter an amount above ₹0 with up to two decimals, or leave it blank to ask later.');
    }
  }
  const raw = `upi://pay?pa=${encodeURIComponent(cleanVpa).replace(/%40/gi, '@')}&pn=${encodeURIComponent(cleanName)}&cu=INR`;
  return {
    ok: true,
    payment: {
      raw,
      pa: cleanVpa,
      pn: cleanName,
      amount,
      fixedAmount: false,
      signed: false,
      hasCu: true,
      currency: 'INR',
      note: '',
      tr: '',
      params: [],
      source: 'manual',
    },
  };
}
