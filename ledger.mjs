import { categories, suggestedLimits, legacyCategoryMap } from './budget.mjs';

// Shared validation/normalisation for the server-side household ledger.
// The browser keeps its own local-ledger normaliser so existing single-device
// data stays readable; this module is the server's trust boundary.

export const DEFAULT_GOAL = { name: 'Weekend trip', target: 200000 };

export function normalizeLimits(raw) {
  const limits = {};
  let valid = true;
  for (const category of categories) {
    const value = raw?.[category];
    if (Number.isInteger(value) && value >= 0) limits[category] = value;
    else {
      limits[category] = suggestedLimits[category];
      valid = false;
    }
  }
  return { limits, valid };
}

export function normalizeGoal(raw) {
  return {
    name: typeof raw?.name === 'string' && raw.name.trim() ? raw.name.trim().slice(0, 60) : DEFAULT_GOAL.name,
    target: Number.isInteger(raw?.target) && raw.target > 0 ? raw.target : DEFAULT_GOAL.target,
  };
}

/**
 * Return a clean, allow-listed entry or null. Member attribution is never
 * taken from the client: the server adds it from the authenticated session.
 */
export function normalizeEntry(raw, { requireId = false } = {}) {
  if (!raw || typeof raw !== 'object') return null;
  if (typeof raw.merchant !== 'string' || !raw.merchant.trim()) return null;
  if (!Number.isInteger(raw.amount) || raw.amount <= 0) return null;
  if (raw.kind !== 'paid' && raw.kind !== 'skipped') return null;
  if (!Number.isFinite(raw.time) || raw.time <= 0) return null;

  let category = raw.category;
  let legacyCategory = raw.legacyCategory;
  if (!categories.includes(category)) {
    const mapped = legacyCategoryMap[category] ?? 'Other';
    if (typeof category === 'string' && category) legacyCategory = category;
    category = mapped;
  }

  const id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim().slice(0, 100) : null;
  if (requireId && !id) return null;

  const entry = {
    ...(id ? { id } : {}),
    merchant: raw.merchant.trim().slice(0, 100),
    amount: raw.amount,
    category,
    kind: raw.kind,
    time: raw.time,
    ...(legacyCategory ? { legacyCategory: String(legacyCategory).slice(0, 60) } : {}),
  };

  if (typeof raw.source === 'string' && raw.source) entry.source = raw.source.slice(0, 40);
  if (raw.kind === 'paid') {
    entry.confirmed = 'user-confirmed';
    if (typeof raw.method === 'string' && raw.method) entry.method = raw.method.slice(0, 40);
  }
  if (raw.upi && typeof raw.upi === 'object') {
    entry.upi = {
      pa: typeof raw.upi.pa === 'string' ? raw.upi.pa.slice(0, 120) : '',
      pn: typeof raw.upi.pn === 'string' ? raw.upi.pn.slice(0, 80) : '',
      fixedAmount: Boolean(raw.upi.fixedAmount),
      signed: Boolean(raw.upi.signed),
      raw: typeof raw.upi.raw === 'string' ? raw.upi.raw.slice(0, 4096) : '',
    };
  } else if (raw.upi === null) {
    entry.upi = null;
  }
  return entry;
}

export function validateBudgetInput(raw) {
  if (!raw || typeof raw !== 'object') return { ok: false, error: 'Budget details are missing.' };
  const limits = {};
  for (const category of categories) {
    const value = raw.limits?.[category];
    if (!Number.isInteger(value) || value < 0) {
      return { ok: false, error: `Enter a monthly limit for ${category} (0 is allowed).` };
    }
    limits[category] = value;
  }
  if (!Object.values(limits).some(value => value > 0)) {
    return { ok: false, error: 'Set at least one monthly limit above ₹0.' };
  }
  const name = typeof raw.goal?.name === 'string' ? raw.goal.name.trim().slice(0, 60) : '';
  const target = raw.goal?.target;
  if (!name) return { ok: false, error: 'Add a savings goal name.' };
  if (!Number.isInteger(target) || target <= 0) return { ok: false, error: 'Enter a goal target above ₹0.' };
  return { ok: true, limits, goal: { name, target } };
}

export function normalizeImportState(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const { limits, valid } = normalizeLimits(raw.limits);
  const goal = normalizeGoal(raw.goal);
  const entries = Array.isArray(raw.entries)
    ? raw.entries.map(entry => normalizeEntry(entry)).filter(Boolean)
    : [];
  return {
    limitsConfigured: raw.limitsConfigured === true && valid,
    limits,
    goal,
    entries,
  };
}
