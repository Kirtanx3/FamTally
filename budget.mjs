export const categories = [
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
];

// Suggested monthly limits in paise. They are only a starting point: the app
// asks the user to review and save monthly limits before applying a budget.
export const suggestedLimits = {
  'Groceries & Bakery': 500000,
  Fuel: 300000,
  Bills: 400000,
  Household: 200000,
  'Eating Out': 200000,
  Transport: 150000,
  Health: 150000,
  'School & Kids': 200000,
  'Personal Care': 100000,
  Other: 100000,
};

// Old weekly categories are mapped so existing expense history keeps counting
// in the new household budget. The original category is kept on the entry.
export const legacyCategoryMap = {
  Food: 'Eating Out',
  Travel: 'Transport',
  Shopping: 'Household',
  Other: 'Other',
};

export function parseAmount(value) {
  if (typeof value !== 'string') return null;
  const amount = value.trim();
  if (!/^\d{1,7}(\.\d{1,2})?$/.test(amount)) return null;

  const [rupees, paise = ''] = amount.split('.');
  return Number(rupees) * 100 + Number(paise.padEnd(2, '0'));
}

export function startOfMonth(now = new Date()) {
  const date = new Date(now);
  date.setDate(1);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}

export function endOfMonth(now = new Date()) {
  const date = new Date(now);
  date.setMonth(date.getMonth() + 1, 1);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}

export function monthKey(value = new Date()) {
  const date = new Date(value);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
}

export function monthLabel(value = new Date()) {
  let date;
  if (typeof value === 'string' && /^\d{4}-\d{2}$/.test(value)) {
    const [year, month] = value.split('-').map(Number);
    date = new Date(year, month - 1, 1);
  } else {
    date = new Date(value);
  }
  return date.toLocaleDateString('en-IN', { month: 'long', year: 'numeric' });
}

// Legacy helper kept for compatibility. Budgets now use calendar months.
export function startOfWeek(now) {
  const monday = new Date(now);
  monday.setHours(0, 0, 0, 0);
  monday.setDate(monday.getDate() - ((monday.getDay() + 6) % 7));
  return monday.getTime();
}

export function entriesInMonth(state, now = new Date()) {
  const start = startOfMonth(now);
  const end = endOfMonth(now);
  return state.entries.filter(entry => entry.time >= start && entry.time < end);
}

export function spentInMonth(state, category, now = new Date()) {
  return entriesInMonth(state, now)
    .filter(entry => entry.kind === 'paid' && entry.category === category)
    .reduce((total, entry) => total + entry.amount, 0);
}

export function remaining(state, category, now = new Date()) {
  const limit = state.limits?.[category];
  if (!Number.isInteger(limit)) return null;
  return limit - spentInMonth(state, category, now);
}

export function householdTotals(state, now = new Date()) {
  const limits = state.limits ?? {};
  const limit = categories.reduce((total, category) =>
    total + (Number.isInteger(limits[category]) ? limits[category] : 0), 0);
  const spent = entriesInMonth(state, now)
    .filter(entry => entry.kind === 'paid')
    .reduce((total, entry) => total + entry.amount, 0);
  return { limit, spent, remaining: limit - spent };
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

const categoryRules = [
  ['Groceries & Bakery', ['bakery', 'bake', 'bakers', 'bread', 'cake', 'pastry', 'patisserie', 'grocer', 'grocery', 'groceries', 'kirana', 'supermarket', 'super market', 'mart', 'provision', 'general store', 'dairy', 'milk', 'vegetable', 'sabzi', 'fruit', 'mandi', 'fresh', 'dmart', 'big bazaar']],
  ['Fuel', ['petrol', 'petroleum', 'fuel', 'diesel', 'filling station', 'gas station', 'pump', 'cng', 'indian oil', 'iocl', 'bharat petroleum', 'bpcl', 'hindustan petroleum', 'hpcl', 'nayara', 'jio-bp', 'jiobp', 'essar', 'shell']],
  ['Bills', ['electricity', 'electric', 'power', 'water bill', 'water supply', 'gas bill', 'piped gas', 'broadband', 'internet', 'wifi', 'fiber', 'mobile', 'recharge', 'postpaid', 'dth', 'cable', 'tata power', 'adani', 'bescom', 'mseb', 'msedcl', 'bses', 'torrent power', 'jio', 'airtel', 'vodafone', 'bsnl', 'billdesk', 'bbps', 'bill']],
  ['Household', ['household', 'home', 'cleaning', 'detergent', 'utensil', 'kitchen', 'hardware', 'paint', 'furniture', 'repair', 'maintenance', 'pest', 'laundry', 'dry clean', 'tailor', 'electrician', 'plumber', 'carpenter']],
  ['Eating Out', ['restaurant', 'cafe', 'coffee', 'tea', 'chai', 'canteen', 'dhaba', 'hotel', 'pizza', 'burger', 'swiggy', 'zomato', 'dominos', 'mcdonald', 'kfc', 'juice', 'snack', 'sweets', 'biryani', 'mess', 'tiffin']],
  ['Transport', ['auto', 'cab', 'taxi', 'ola', 'uber', 'rapido', 'metro', 'bus', 'train', 'railway', 'irctc', 'parking', 'toll', 'fastag', 'ferry', 'rickshaw']],
  ['Health', ['pharmacy', 'medical', 'medicine', 'chemist', 'clinic', 'hospital', 'doctor', 'diagnostic', 'lab', 'pathology', 'dental', 'optical', 'health', 'ayurvedic']],
  ['School & Kids', ['school', 'college', 'tuition', 'coaching', 'class', 'academy', 'stationery', 'book', 'books', 'toy', 'toys', 'kids', 'child', 'daycare', 'creche', 'uniform', 'fees', 'education', 'library', 'exam']],
  ['Personal Care', ['salon', 'barber', 'spa', 'parlour', 'parlor', 'beauty', 'cosmetic', 'grooming', 'hair', 'nails', 'personal care', 'toiletries']],
];

function normalizeText(value) {
  return String(value ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Suggest a household category from a payee name, QR note or shop description.
 * Returns { category, keyword } or null. The UI only uses this as a suggestion;
 * the user can always change the category before checking the budget.
 */
export function suggestCategory(...texts) {
  const haystack = normalizeText(texts.filter(Boolean).join(' '));
  if (!haystack) return null;
  for (const [category, keywords] of categoryRules) {
    for (const keyword of keywords) {
      const pattern = new RegExp(`(^|[^a-z0-9])${escapeRegex(keyword)}([^a-z0-9]|$)`);
      if (pattern.test(haystack)) return { category, keyword };
    }
  }
  return null;
}
