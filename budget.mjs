export const categories = ['Food', 'Travel', 'Shopping', 'Other'];

export function parseAmount(value) {
  if (typeof value !== 'string') return null;
  const amount = value.trim();
  if (!/^\d{1,7}(\.\d{1,2})?$/.test(amount)) return null;

  const [rupees, paise = ''] = amount.split('.');
  return Number(rupees) * 100 + Number(paise.padEnd(2, '0'));
}

export function startOfWeek(now) {
  const monday = new Date(now);
  monday.setHours(0, 0, 0, 0);
  monday.setDate(monday.getDate() - ((monday.getDay() + 6) % 7));
  return monday.getTime();
}

export function remaining(state, category, now = new Date()) {
  const monday = startOfWeek(now);
  const spent = state.entries
    .filter(entry => entry.kind === 'paid' && entry.category === category &&
      entry.time >= monday && entry.time <= now.getTime())
    .reduce((total, entry) => total + entry.amount, 0);
  return state.limits[category] - spent;
}

// Money the user chose to keep by skipping. This is tracked separately from
// spends: skipped entries never reduce a category balance and never move money.
export function savedTotal(state) {
  return state.entries
    .filter(entry => entry.kind === 'skipped')
    .reduce((total, entry) => total + entry.amount, 0);
}

export function goalPercent(state) {
  const target = state.goal?.target ?? 0;
  if (target <= 0) return 0;
  return Math.min(100, Math.round((savedTotal(state) / target) * 100));
}
