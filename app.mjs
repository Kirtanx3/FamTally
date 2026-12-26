import {
  categories,
  suggestedLimits,
  legacyCategoryMap,
  parseAmount,
  remaining,
  spentInMonth,
  householdTotals,
  monthKey,
  monthLabel,
  savedTotal,
  goalPercent,
  suggestCategory,
} from './budget.mjs';
import { parseUpiUri, buildHandoff, createManualPayment } from './upi.mjs';

const get = id => document.getElementById(id);
const key = 'ruk-ja-v1';
const pendingKey = 'ruk-ja-pending-v1';
const currency = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR' });
const money = paise => currency.format(paise / 100);
const balanceLabel = paise => paise < 0 ? `${money(-paise)} over` : `${money(paise)} left`;
const amountText = paise => (paise / 100).toFixed(2);
const clone = value => (typeof structuredClone === 'function' ? structuredClone(value) : JSON.parse(JSON.stringify(value)));
const newId = () => (globalThis.crypto?.randomUUID?.() ?? `p-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`);
const slug = value => value.toLowerCase().replace(/&/g, 'and').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

const SAMPLE_URI = 'upi://pay?pa=sunrise.bakery@okaxis&pn=Sunrise%20Bakery&am=140.00&cu=INR&tn=Bread%20and%20cakes';
const SAMPLE_CATEGORY = 'Groceries & Bakery';
const HANDOFF_FALLBACK_MS = 2500;

const defaults = {
  version: 2,
  limitsConfigured: false,
  limits: clone(suggestedLimits),
  goal: { name: 'Weekend trip', target: 200000 },
  entries: [],
};

function normalizeEntry(entry) {
  if (!entry || typeof entry !== 'object') return null;
  if (typeof entry.merchant !== 'string') return null;
  if (!Number.isInteger(entry.amount) || entry.amount <= 0) return null;
  if (entry.kind !== 'paid' && entry.kind !== 'skipped') return null;
  if (!Number.isFinite(entry.time)) return null;

  let category = entry.category;
  let legacyCategory = entry.legacyCategory;
  if (!categories.includes(category)) {
    const mapped = legacyCategoryMap[category] ?? 'Other';
    if (typeof category === 'string' && category) legacyCategory = category;
    category = mapped;
  }
  return { ...entry, category, ...(legacyCategory ? { legacyCategory } : {}) };
}

function normalizeState(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const goal = {
    name: typeof raw.goal?.name === 'string' && raw.goal.name.trim() ? raw.goal.name.trim().slice(0, 60) : defaults.goal.name,
    target: Number.isInteger(raw.goal?.target) && raw.goal.target > 0 ? raw.goal.target : defaults.goal.target,
  };
  const entries = Array.isArray(raw.entries) ? raw.entries.map(normalizeEntry).filter(Boolean) : [];

  const limits = {};
  let allLimitsValid = true;
  for (const category of categories) {
    const value = raw.limits?.[category];
    if (Number.isInteger(value) && value >= 0) limits[category] = value;
    else {
      limits[category] = suggestedLimits[category];
      allLimitsValid = false;
    }
  }
  const limitsConfigured = raw.limitsConfigured === true && allLimitsValid;

  let legacyLimits;
  const hasLegacyKeys = raw.limits && typeof raw.limits === 'object' &&
    Object.keys(raw.limits).some(key => key in legacyCategoryMap && !categories.includes(key));
  if (raw.legacyLimits && typeof raw.legacyLimits === 'object') legacyLimits = raw.legacyLimits;
  else if (hasLegacyKeys) legacyLimits = raw.limits;

  return {
    version: 2,
    limitsConfigured,
    limits,
    goal,
    entries,
    ...(legacyLimits ? { legacyLimits } : {}),
  };
}

let state = clone(defaults);
let loadWarning = '';
try {
  const stored = localStorage.getItem(key);
  if (stored) {
    const parsed = normalizeState(JSON.parse(stored));
    if (parsed) state = parsed;
    else loadWarning = 'Saved data could not be read. Using the default budget.';
  }
} catch {
  loadWarning = 'Saved data could not be read. Using the default budget.';
}

let sampleState;
let sharedSample = false;
let purchase;
let scanned;
let handoff;
let recording = false;
let handoffTimer;
let blurTimer;
let leftPage = false;
let errorPrefill;
let decodeToken = 0;
let activityMonth = monthKey(new Date());
let logCategoryTouched = false;
let detailsCategoryTouched = false;

/* ---------- Shared household state ---------- */
const sharedEnabled = window.__FAMTALLY_SHARED__ === true;
const activeHouseholdKey = 'famtally-active-household';
const viewModeKey = 'famtally-view-mode';
let currentUser = null;
let households = [];
let activeHouseholdId = null;
let householdInfo = null;
let sharedState = null;
let viewMode = 'local';
let sharedPollTimer;
let sharedPollBusy = false;
let pendingInviteToken = '';
let lastInvite = null;
let storedPending = null;
let sharedUnavailable = false;

let cameraStream;
let cameraFrame;
let cameraDetector;
let scanSession = 0;

function save(next) {
  try {
    localStorage.setItem(key, JSON.stringify(next));
  } catch {
    return false;
  }
  state = next;
  return true;
}

function savePending(next) {
  try {
    localStorage.setItem(pendingKey, JSON.stringify(next));
    return true;
  } catch {
    return false;
  }
}

function clearStoredPending() {
  try {
    localStorage.removeItem(pendingKey);
  } catch {
    // Nothing else to do: the in-memory state is still cleared.
  }
}

function loadPending() {
  try {
    const raw = localStorage.getItem(pendingKey);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    const item = parsed?.purchase;
    const valid = item && typeof item === 'object' && !item.sample &&
      typeof item.id === 'string' && typeof item.merchant === 'string' &&
      Number.isInteger(item.amount) && item.amount > 0;
    if (!valid) {
      clearStoredPending();
      return null;
    }
    if (!categories.includes(item.category)) {
      const original = item.category;
      item.category = legacyCategoryMap[original] ?? 'Other';
      if (typeof original === 'string' && original) item.legacyCategory = original;
    }
    return parsed;
  } catch {
    clearStoredPending();
    return null;
  }
}

/* ---------- Shared household helpers ---------- */

function activeState() {
  if (sampleState) return sampleState;
  if (viewMode === 'shared' && sharedState) return sharedState;
  return state;
}

function isSharedView() {
  return !sampleState && viewMode === 'shared' && Boolean(sharedState);
}

function currentHousehold() {
  return households.find(household => household.id === activeHouseholdId) ?? null;
}

async function api(path, { method = 'GET', body } = {}) {
  const options = { method, credentials: 'same-origin', headers: {} };
  if (body !== undefined) {
    options.headers['Content-Type'] = 'application/json';
    options.body = JSON.stringify(body);
  }
  const response = await fetch(path, options);
  let data = null;
  try {
    data = await response.json();
  } catch {
    data = null;
  }
  if (!response.ok) {
    const error = new Error(data?.error || `Request failed (${response.status})`);
    error.status = response.status;
    error.code = data?.code;
    throw error;
  }
  return data;
}

function applySharedResponse(data) {
  if (data?.household) {
    householdInfo = data.household;
    const meta = {
      id: data.household.id,
      name: data.household.name,
      ownerId: data.household.ownerId,
      role: data.household.role,
      memberCount: data.household.members?.length ?? 0,
      version: data.household.version,
    };
    const index = households.findIndex(household => household.id === meta.id);
    if (index >= 0) households[index] = { ...households[index], ...meta };
    else households.push(meta);
  }
  if (data?.state) sharedState = data.state;
}

function persistViewMode() {
  try {
    localStorage.setItem(viewModeKey, viewMode);
    if (activeHouseholdId) localStorage.setItem(activeHouseholdKey, activeHouseholdId);
    else localStorage.removeItem(activeHouseholdKey);
  } catch {
    // The in-memory view still works if storage is unavailable.
  }
}

function fillSettings(active) {
  for (const input of get('limits').querySelectorAll('input[data-category]')) {
    const value = active.limits?.[input.dataset.category];
    input.value = Number.isInteger(value) ? value / 100 : '';
  }
  get('goal-name').value = active.goal?.name ?? '';
  get('goal-target').value = active.goal?.target ? active.goal.target / 100 : '';
}

function setHouseholdError(message) {
  const element = get('household-error');
  element.textContent = message || '';
  element.hidden = !message;
}

function setHouseholdStatus(message) {
  get('household-status').textContent = message || '';
}

function showAuthError(message) {
  get('auth-error').textContent = message;
  get('auth-error').hidden = false;
}

function hideAuthError() {
  get('auth-error').hidden = true;
  get('auth-error').textContent = '';
}

function showInviteError(message) {
  get('invite-error').textContent = message;
  get('invite-error').hidden = false;
}

function hideInviteError() {
  get('invite-error').hidden = true;
  get('invite-error').textContent = '';
}

async function copyToClipboard(text) {
  let copied = false;
  try {
    if (navigator.clipboard?.writeText) {
      await Promise.race([
        navigator.clipboard.writeText(text),
        new Promise((_, reject) => setTimeout(() => reject(new Error('clipboard timeout')), 500)),
      ]);
      copied = true;
    }
  } catch {
    copied = false;
  }
  if (!copied) {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.append(area);
    area.select();
    try {
      copied = document.execCommand('copy');
    } catch {
      copied = false;
    }
    area.remove();
  }
  return copied;
}

function list(id, items) {
  get(id).replaceChildren(...items.map(text => {
    const item = document.createElement('li');
    item.textContent = text;
    return item;
  }));
}

function categoryLabel(entry) {
  return entry.legacyCategory ? `${entry.category} (was ${entry.legacyCategory})` : entry.category;
}

function activityTag(entry) {
  if (entry.kind === 'skipped') return { text: 'Skipped · kept', className: 'tag-skipped' };
  if (entry.method === 'cash') return { text: 'Cash · logged', className: 'tag-cash' };
  if (entry.method === 'already-paid') return { text: 'Already paid · logged', className: 'tag-already' };
  if (entry.confirmed === 'user-confirmed') return { text: 'Paid · user-confirmed', className: 'tag-paid' };
  return { text: 'Paid', className: 'tag-paid' };
}

function renderActivity(active) {
  const currentMonth = monthKey(new Date());
  const months = new Set([currentMonth]);
  for (const entry of active.entries) months.add(monthKey(new Date(entry.time)));
  const monthList = [...months].sort().reverse();
  if (!monthList.includes(activityMonth)) activityMonth = currentMonth;

  const select = get('activity-month');
  select.replaceChildren(...monthList.map(month => {
    const option = document.createElement('option');
    option.value = month;
    option.textContent = month === currentMonth ? `${monthLabel(month)} (this month)` : monthLabel(month);
    return option;
  }));
  select.value = activityMonth;

  const entries = active.entries
    .filter(entry => monthKey(new Date(entry.time)) === activityMonth)
    .slice()
    .sort((a, b) => b.time - a.time);

  get('activity').replaceChildren(...entries.map(entry => {
    const item = document.createElement('li');
    item.className = 'activity-item';

    const top = document.createElement('div');
    top.className = 'activity-top';
    const tagInfo = activityTag(entry);
    const tag = document.createElement('span');
    tag.className = `tag ${tagInfo.className}`;
    tag.textContent = tagInfo.text;
    const amount = document.createElement('strong');
    amount.textContent = money(entry.amount);
    top.append(tag, amount);

    const detail = document.createElement('div');
    detail.className = 'activity-detail';
    const when = new Date(entry.time);
    const dateText = Number.isNaN(when.getTime())
      ? ''
      : when.toLocaleDateString('en-IN', {
        day: 'numeric',
        month: 'short',
        ...(when.getFullYear() === new Date().getFullYear() ? {} : { year: 'numeric' }),
      });
    const memberText = entry.memberName ? ` · Added by ${entry.memberName}` : '';
    detail.textContent = `${entry.merchant} · ${categoryLabel(entry)}${memberText}${dateText ? ` · ${dateText}` : ''}`;

    item.append(top, detail);
    return item;
  }));

  const empty = get('empty');
  if (entries.length > 0) {
    empty.hidden = true;
  } else {
    empty.hidden = false;
    empty.textContent = active.entries.length === 0
      ? 'Confirmed spends and skipped purchases will appear here.'
      : `No entries for ${monthLabel(activityMonth)}.`;
  }
}

function renderBudget(active) {
  const now = new Date();
  const configured = active.limitsConfigured === true;
  const totals = householdTotals(active, now);

  const shared = isSharedView();
  get('budget-title').textContent = sampleState ? 'Sample monthly budget' : shared ? 'Shared monthly budget' : 'Monthly budget';
  get('budget-month').textContent = monthLabel(now);
  get('budget-subtitle').textContent = shared
    ? (configured ? 'Shared household · resets on the 1st of each month.' : 'Set monthly limits to apply the shared household budget.')
    : (configured ? 'Resets on the 1st of each month.' : 'Set monthly limits to apply the new household budget.');
  get('household-limit').textContent = configured ? money(totals.limit) : 'Not set';
  get('household-spent').textContent = money(totals.spent);
  get('household-remaining').textContent = configured ? balanceLabel(totals.remaining) : 'Set limits';
  get('household-remaining').classList.toggle('over-budget', configured && totals.remaining < 0);

  const progress = get('household-progress');
  progress.hidden = !configured;
  if (configured) {
    progress.max = Math.max(1, totals.limit);
    progress.value = Math.min(totals.spent, totals.limit);
    progress.classList.toggle('over-budget', totals.remaining < 0);
    const remainingText = totals.remaining < 0 ? `${money(-totals.remaining)} over` : `${money(totals.remaining)} remaining`;
    progress.setAttribute('aria-valuetext', `${money(totals.spent)} spent of ${money(totals.limit)}, ${remainingText}`);
  }

  get('balances').replaceChildren(...categories.map(category => {
    const limit = active.limits?.[category];
    const spent = spentInMonth(active, category, now);
    const left = configured && Number.isInteger(limit) ? limit - spent : null;

    const item = document.createElement('li');
    item.className = 'budget-row';

    const top = document.createElement('div');
    top.className = 'budget-row-top';
    const name = document.createElement('strong');
    name.textContent = category;
    const leftEl = document.createElement('span');
    leftEl.className = 'budget-left';
    if (configured && left !== null) {
      leftEl.textContent = balanceLabel(left);
      leftEl.classList.toggle('over-budget', left < 0);
    } else {
      leftEl.textContent = 'Set limit';
    }
    top.append(name, leftEl);

    const meta = document.createElement('div');
    meta.className = 'budget-row-meta';
    const spentEl = document.createElement('span');
    spentEl.textContent = configured && Number.isInteger(limit)
      ? `${money(spent)} spent of ${money(limit)}`
      : `${money(spent)} spent · no limit set`;
    const percentEl = document.createElement('span');
    if (configured && Number.isInteger(limit)) {
      percentEl.textContent = limit > 0 ? `${Math.round((spent / limit) * 100)}%` : (spent > 0 ? 'Over' : '0%');
    }
    meta.append(spentEl, percentEl);
    item.append(top, meta);

    if (configured && Number.isInteger(limit)) {
      const bar = document.createElement('progress');
      bar.max = Math.max(1, limit);
      bar.value = Math.min(spent, limit);
      bar.className = left < 0 ? 'over-budget' : '';
      bar.setAttribute('aria-label', `${category} monthly budget used`);
      bar.setAttribute('aria-valuetext', `${money(spent)} spent of ${money(limit)}`);
      item.append(bar);
    }
    return item;
  }));

  const settings = get('budget-settings');
  get('budget-settings-summary').textContent = shared
    ? (configured ? 'Edit shared monthly limits and goal' : 'Set shared monthly limits')
    : (configured ? 'Edit monthly limits and goal' : 'Set monthly limits');
  const note = get('budget-setup-note');
  if (!configured) {
    note.hidden = false;
    note.textContent = shared
      ? 'Set a monthly limit for every category, then save to apply the shared household budget. Your expense history is preserved.'
      : active.legacyLimits
        ? 'Your old weekly limits were retired. Set monthly limits to apply the new household budget. Your expense history is preserved.'
        : 'Set a monthly limit for every category, then save to apply the new household budget. Your expense history is preserved.';
  } else {
    note.hidden = true;
    note.textContent = '';
  }
  if (!configured && !settings.open) settings.open = true;
}

function render() {
  const active = activeState();
  const shared = isSharedView();
  renderBudget(active);

  const saved = savedTotal(active);
  const percent = goalPercent(active);
  get('goal-label').textContent = `${active.goal.name} · ${money(saved)} of ${money(active.goal.target)} tracked`;
  get('goal-progress').max = Math.max(1, active.goal.target);
  get('goal-progress').value = Math.min(saved, active.goal.target);
  get('goal-progress').setAttribute('aria-valuetext', `${money(saved)} of ${money(active.goal.target)} tracked, ${percent}%`);
  get('goal-percent').textContent = `${percent}% of goal`;
  get('goal-kept').textContent = saved > 0 ? `${money(saved)} kept by skipping` : 'Nothing kept yet';

  renderActivity(active);
  get('goal-title').textContent = sampleState ? 'Sample savings goal' : shared ? 'Shared savings goal' : 'Savings goal';
  get('activity-title').textContent = sampleState ? 'Sample activity' : shared ? 'Shared activity' : 'Recent activity';
  const privacy = get('privacy-label');
  if (privacy) privacy.textContent = shared ? 'Shared household · synced' : 'Stored on this device';
}

/* ---------- Scan / details UI ---------- */

function hideScanError() {
  get('scan-error').hidden = true;
  errorPrefill = undefined;
}

function showScanStart() {
  get('scan-area').hidden = false;
  get('scan-start').hidden = false;
  get('manual-form').hidden = true;
  get('details-form').hidden = true;
  get('camera-panel').hidden = true;
  get('manual-toggle').setAttribute('aria-expanded', 'false');
  hideScanError();
}

function hideDetailsError() {
  get('details-error').hidden = true;
  get('details-error').textContent = '';
}

function showDetailsError(message) {
  get('details-error').textContent = message;
  get('details-error').hidden = false;
}

function showManualError(message) {
  get('manual-error').textContent = message;
  get('manual-error').hidden = false;
}

function hideManualError() {
  get('manual-error').hidden = true;
  get('manual-error').textContent = '';
}

function showLogError(message) {
  get('log-error').textContent = message;
  get('log-error').hidden = false;
}

function hideLogError() {
  get('log-error').hidden = true;
  get('log-error').textContent = '';
}

function applyCategorySuggestion(select, hint, texts, sourceLabel = 'payee name') {
  const suggestion = suggestCategory(...texts);
  if (suggestion) {
    select.value = suggestion.category;
    hint.textContent = `Suggested from the ${sourceLabel}: ${suggestion.category}. You can change it.`;
  } else {
    select.value = 'Other';
    hint.textContent = 'Choose the category that fits this purchase.';
  }
  hint.hidden = false;
}

function dateInputValue(date = new Date()) {
  const value = new Date(date);
  return `${value.getFullYear()}-${String(value.getMonth() + 1).padStart(2, '0')}-${String(value.getDate()).padStart(2, '0')}`;
}

function parseLogDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const [year, month, day] = value.split('-').map(Number);
  const date = new Date(year, month - 1, day, 12, 0, 0, 0);
  if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) return null;
  return date;
}

function openBudgetSetup() {
  window.location.hash = 'budget-section';
  renderScreen();
  const settings = get('budget-settings');
  settings.open = true;
  get('budget-section').scrollIntoView({ behavior: 'smooth', block: 'start' });
  const first = get('limits').querySelector('input');
  if (first) first.focus({ preventScroll: true });
}

function leaveSample() {
  if (!sampleState && !sharedSample) return;
  sampleState = undefined;
  sharedSample = false;
  if (handoff?.sample) {
    handoff = null;
    clearHandoffTimer();
    hideHandoffPanel();
  }
  if (scanned?.source === 'sample') {
    scanned = undefined;
    purchase = undefined;
    get('result').hidden = true;
    get('details-form').reset();
    get('amount').value = '';
    get('details-payee-input').value = '';
    hideDetailsError();
    showScanStart();
  } else if (purchase?.sample) {
    purchase = undefined;
    get('result').hidden = true;
  }
  render();
}

function clearCheckoutUI() {
  stopCamera();
  decodeToken++;
  sharedSample = false;
  scanned = undefined;
  purchase = undefined;
  get('result').hidden = true;
  hideHandoffPanel();
  get('details-form').reset();
  get('amount').value = '';
  get('details-payee-input').value = '';
  hideDetailsError();
  showScanStart();
}

function resetToScan({ clearSample = true } = {}) {
  if (clearSample) leaveSample();
  clearCheckoutUI();
}

function showScanError(error) {
  leaveSample();
  stopCamera();
  decodeToken++;
  purchase = undefined;
  get('result').hidden = true;
  hideHandoffPanel();
  showScanStart();
  errorPrefill = error.prefill;
  get('scan-error-title').textContent = error.title || 'Couldn’t use that QR';
  get('scan-error-message').textContent = error.message || 'Try another QR, upload an image, or enter the UPI details manually.';
  get('scan-error-use-vpa').hidden = !error.prefill?.vpa;
  get('scan-error').hidden = false;
  get('scan-error-title').focus();
}

function showManualForm(prefill = {}) {
  leaveSample();
  stopCamera();
  decodeToken++;
  purchase = undefined;
  get('result').hidden = true;
  hideHandoffPanel();
  get('scan-area').hidden = false;
  get('scan-start').hidden = true;
  get('details-form').hidden = true;
  get('manual-form').hidden = false;
  get('manual-toggle').setAttribute('aria-expanded', 'true');
  get('manual-vpa').value = prefill.vpa ?? '';
  get('manual-name').value = prefill.name ?? '';
  get('manual-amount').value = prefill.amount ?? '';
  get('manual-link').value = '';
  hideManualError();
  get('status').textContent = '';
  if (prefill.vpa) get('manual-name').focus();
  else get('manual-vpa').focus();
}

function showDetails(payment, source, label) {
  if (source !== 'sample') leaveSample();
  stopCamera();
  decodeToken++;
  scanned = { payment, source, label };
  purchase = undefined;
  hideScanError();
  hideDetailsError();
  get('scan-area').hidden = false;
  get('scan-start').hidden = true;
  get('manual-form').hidden = true;
  get('details-form').hidden = false;
  get('result').hidden = true;
  hideHandoffPanel();

  const isManual = source === 'manual';
  const isSample = source === 'sample';
  get('details-title').textContent = isSample
    ? 'Sample details'
    : isManual
      ? 'Entered details'
      : label === 'Pasted link'
        ? 'UPI link details'
        : 'Scanned details';
  get('details-source').textContent = isSample
    ? 'Sample · demo only'
    : isManual
      ? 'Entered manually'
      : label === 'Pasted link'
        ? 'Pasted UPI link'
        : label === 'Camera'
          ? 'Scanned with camera'
          : 'Scanned from QR image';

  const isPastedLink = label === 'Pasted link';
  const sourceWord = isPastedLink ? 'link' : 'QR';
  get('details-payee').textContent = payment.pn || 'Not provided in QR';
  get('details-vpa').textContent = payment.pa;
  get('details-amount-label').textContent = isManual ? 'Amount provided' : isPastedLink ? 'Amount in link' : 'Amount in QR';
  get('details-qr-amount').textContent = payment.fixedAmount
    ? `${money(payment.amount)} · fixed by ${sourceWord}`
    : payment.amount
      ? `${money(payment.amount)} · prefilled, editable`
      : isManual
        ? 'Not provided — enter it below'
        : `Not in ${sourceWord} — enter it below`;

  const notes = [];
  if (payment.signed) notes.push(`Signed ${sourceWord}: FamTally hands this payment link to your UPI app exactly as scanned.`);
  if (payment.fixedAmount) notes.push(`The amount is fixed by the ${sourceWord} and can’t be changed here.`);
  if (payment.note) notes.push(`Note from QR: ${payment.note}`);
  if (!payment.pn) notes.push('Payee name wasn’t in the QR; the name you enter is only for your budget.');
  if (isManual) notes.push('No QR scanned. FamTally builds the UPI link from these details.');
  if (isSample) notes.push(sharedSample
    ? 'Sample only. No real UPI app opens; marking as paid records this ₹140 expense in the shared household.'
    : 'Sample only. Nothing here touches your real budget or opens a real UPI app.');
  if (source === 'qr' && !payment.fixedAmount && !payment.signed) notes.push(`No amount in this ${sourceWord}. FamTally adds the amount you enter to the original payment link.`);
  if (source === 'qr' && payment.signed && !payment.fixedAmount) notes.push(`This signed ${sourceWord} has no amount. FamTally can’t add one without breaking the signature, so checkout will be manual.`);
  get('details-note').textContent = notes.join(' ');
  get('details-note').hidden = notes.length === 0;

  const payeeInput = get('details-payee-input');
  const payeeLabel = get('details-payee-label');
  if (!payment.pn) {
    payeeLabel.hidden = false;
    payeeInput.hidden = false;
    payeeInput.value = '';
  } else {
    payeeLabel.hidden = true;
    payeeInput.hidden = true;
    payeeInput.value = '';
  }

  const amountInput = get('amount');
  const hint = get('amount-hint');
  if (payment.fixedAmount) {
    amountInput.value = amountText(payment.amount);
    amountInput.readOnly = true;
    amountInput.setAttribute('aria-readonly', 'true');
    amountInput.classList.add('locked');
    hint.textContent = 'Fixed by the QR. Can’t be changed.';
  } else if (payment.amount) {
    amountInput.value = amountText(payment.amount);
    amountInput.readOnly = false;
    amountInput.removeAttribute('aria-readonly');
    amountInput.classList.remove('locked');
    hint.textContent = 'Prefilled. You can edit it before checking.';
  } else {
    amountInput.value = '';
    amountInput.readOnly = false;
    amountInput.removeAttribute('aria-readonly');
    amountInput.classList.remove('locked');
    hint.textContent = isManual
      ? 'Not provided. Enter the amount you’re about to pay.'
      : 'Not in the QR. Enter the amount you’re about to pay.';
  }

  detailsCategoryTouched = false;
  applyCategorySuggestion(get('category'), get('category-hint'), [payment.pn, payment.note], 'payee name');

  get('status').textContent = isSample
    ? ''
    : isManual
      ? 'Manual details ready. Choose a category and check the budget.'
      : isPastedLink
        ? 'UPI link read. Check the details, choose a category, and check the budget.'
        : 'QR read. Check the details, choose a category, and check the budget.';

  if (!payment.pn) payeeInput.focus();
  else if (!payment.fixedAmount && !payment.amount) amountInput.focus();
  else get('details-title').focus();
}

function handlePayload(raw, label) {
  const result = parseUpiUri(raw);
  if (!result.ok) {
    showScanError(result);
    return;
  }
  showDetails(result.payment, 'qr', label);
}

/* ---------- QR image decoding ---------- */

function decodeImageData(imageData) {
  if (typeof window.jsQR !== 'function') return null;
  const result = window.jsQR(imageData.data, imageData.width, imageData.height, { inversionAttempts: 'attemptBoth' });
  return result?.data ?? null;
}

function loadImageElement(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const image = new Image();
    image.onload = () => {
      URL.revokeObjectURL(url);
      resolve(image);
    };
    image.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('image'));
    };
    image.src = url;
  });
}

async function decodeImageFile(file) {
  if (typeof window.jsQR !== 'function') return { ok: false, reason: 'decoder' };
  let source;
  try {
    source = await createImageBitmap(file);
  } catch {
    try {
      source = await loadImageElement(file);
    } catch {
      return { ok: false, reason: 'image' };
    }
  }
  const width0 = source.width || source.naturalWidth;
  const height0 = source.height || source.naturalHeight;
  if (!width0 || !height0) {
    source.close?.();
    return { ok: false, reason: 'image' };
  }
  const longest = Math.max(width0, height0);
  for (const maxDim of [1600, 800]) {
    let scale = Math.min(1, maxDim / longest);
    if (maxDim === 1600 && longest < 400) scale = 2;
    const width = Math.max(1, Math.round(width0 * scale));
    const height = Math.max(1, Math.round(height0 * scale));
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, width, height);
    ctx.drawImage(source, 0, 0, width, height);
    const imageData = ctx.getImageData(0, 0, width, height);
    const text = decodeImageData(imageData);
    if (text) {
      source.close?.();
      return { ok: true, text };
    }
  }
  source.close?.();
  return { ok: false, reason: 'no-qr' };
}

async function handleQrFile(file) {
  leaveSample();
  stopCamera();
  const token = ++decodeToken;
  hideScanError();
  purchase = undefined;
  get('result').hidden = true;
  hideHandoffPanel();

  if (!file) return;
  const looksLikeImage = (file.type && file.type.startsWith('image/')) || /\.(png|jpe?g|webp|gif|bmp|avif)$/i.test(file.name || '');
  if (!looksLikeImage) {
    showScanError({ title: 'That file isn’t an image', message: 'Upload a PNG or JPG screenshot of the shop’s UPI QR, or enter the UPI details manually.' });
    return;
  }
  if (file.size > 10 * 1024 * 1024) {
    showScanError({ title: 'That image is too large', message: 'The image is over 10 MB. Try a smaller screenshot, or enter the UPI details manually.' });
    return;
  }

  get('status').textContent = 'Reading QR image…';
  const decoded = await decodeImageFile(file);
  if (token !== decodeToken) return;
  if (!decoded.ok) {
    if (decoded.reason === 'decoder') {
      showScanError({ title: 'QR decoding isn’t available', message: 'The QR decoder didn’t load. Reload the page, or enter the UPI details manually.' });
    } else if (decoded.reason === 'image') {
      showScanError({ title: 'That image couldn’t be opened', message: 'Try a different PNG or JPG screenshot, or enter the UPI details manually.' });
    } else {
      showScanError({ title: 'No QR code found in that image', message: 'Use a sharper, closer image with the whole QR visible and good contrast, or enter the UPI details manually.' });
    }
    return;
  }
  handlePayload(decoded.text, 'QR image');
}

/* ---------- Camera scanning ---------- */

function stopCamera() {
  scanSession++;
  if (cameraFrame) cancelAnimationFrame(cameraFrame);
  cameraFrame = undefined;
  if (cameraStream) {
    for (const track of cameraStream.getTracks()) track.stop();
    cameraStream = undefined;
  }
  const video = get('camera-video');
  if (video) {
    video.pause?.();
    video.srcObject = null;
  }
  cameraDetector = undefined;
  get('camera-panel').hidden = true;
  get('scan-start').classList.remove('scanning');
  get('status').textContent = '';
}

async function startCamera() {
  leaveSample();
  stopCamera();
  hideScanError();
  purchase = undefined;
  get('result').hidden = true;
  hideHandoffPanel();

  if (!navigator.mediaDevices?.getUserMedia) {
    showScanError({ title: 'Camera scanning isn’t available here', message: 'This browser or connection can’t use the camera (it needs HTTPS or localhost). Upload a QR image or enter the UPI details manually.' });
    return;
  }
  if (typeof window.jsQR !== 'function' && !('BarcodeDetector' in window)) {
    showScanError({ title: 'QR scanning isn’t available', message: 'The QR decoder didn’t load. Reload the page, upload a QR image, or enter the UPI details manually.' });
    return;
  }

  const session = ++scanSession;
  get('status').textContent = 'Waiting for camera permission…';
  try {
    cameraStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' } }, audio: false });
  } catch (error) {
    const name = error?.name ?? '';
    let message;
    if (name === 'NotAllowedError' || name === 'SecurityError') {
      message = 'Camera permission was blocked. Allow camera access in your browser settings, upload a QR image, or enter the UPI details manually.';
    } else if (name === 'NotFoundError' || name === 'OverconstrainedError') {
      message = 'No camera was found on this device. Upload a QR image or enter the UPI details manually.';
    } else if (name === 'NotReadableError') {
      message = 'The camera is busy in another app. Close it and try again, upload a QR image, or enter the UPI details manually.';
    } else {
      message = 'Couldn’t start the camera. Upload a QR image or enter the UPI details manually.';
    }
    showScanError({ title: 'Camera unavailable', message });
    return;
  }
  if (session !== scanSession) {
    for (const track of cameraStream.getTracks()) track.stop();
    cameraStream = undefined;
    return;
  }
  get('status').textContent = '';

  const video = get('camera-video');
  video.srcObject = cameraStream;
  get('camera-panel').hidden = false;
  get('scan-start').classList.add('scanning');
  try {
    await video.play();
  } catch {
    // The stream is still attached; the scan loop waits for frames.
  }

  let detector = null;
  if ('BarcodeDetector' in window) {
    try {
      const formats = await window.BarcodeDetector.getSupportedFormats();
      if (formats.includes('qr_code')) detector = new window.BarcodeDetector({ formats: ['qr_code'] });
    } catch {
      detector = null;
    }
  }
  cameraDetector = detector;

  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  let lastScan = 0;
  let busy = false;

  const tick = async time => {
    if (session !== scanSession || !cameraStream) return;
    cameraFrame = requestAnimationFrame(tick);
    if (busy || time - lastScan < 180) return;
    busy = true;
    lastScan = time;
    try {
      if (video.readyState < 2 || !video.videoWidth) return;

      const maxDim = 720;
      const scale = Math.min(1, maxDim / Math.max(video.videoWidth, video.videoHeight));
      const width = Math.max(1, Math.round(video.videoWidth * scale));
      const height = Math.max(1, Math.round(video.videoHeight * scale));
      if (canvas.width !== width) canvas.width = width;
      if (canvas.height !== height) canvas.height = height;
      ctx.drawImage(video, 0, 0, width, height);

      let text = null;
      if (cameraDetector) {
        try {
          const codes = await cameraDetector.detect(canvas);
          text = codes?.[0]?.rawValue ?? null;
        } catch {
          text = null;
        }
      }
      if (!text && typeof window.jsQR === 'function') {
        const imageData = ctx.getImageData(0, 0, width, height);
        text = decodeImageData(imageData);
      }
      if (text && session === scanSession) {
        stopCamera();
        handlePayload(text, 'Camera');
      }
    } finally {
      busy = false;
    }
  };
  cameraFrame = requestAnimationFrame(tick);
}

/* ---------- Decision ---------- */

function clearDecision() {
  purchase = undefined;
  get('result').hidden = true;
  if (!scanned) {
    get('scan-area').hidden = false;
    showScanStart();
  }
}

function showDecision(next) {
  stopCamera();
  hideScanError();
  purchase = next;
  const active = activeState();
  const before = remaining(active, next.category);
  if (before === null) {
    get('status').textContent = 'Set your monthly limits first.';
    openBudgetSetup();
    return;
  }
  const after = before - next.amount;

  get('decision').textContent = after < 0
    ? `This puts you ${money(-after)} over budget.`
    : `You’ll have ${money(after)} left.`;
  get('breakdown').textContent = `${next.merchant} · ${money(next.amount)} · ${next.category}`;
  get('balance-before').textContent = balanceLabel(before);
  get('balance-after').textContent = balanceLabel(after);
  get('balance-after').classList.toggle('over-budget', after < 0);

  const saved = savedTotal(active);
  const goal = active.goal;
  const nextSaved = saved + next.amount;
  const nextPercent = goal.target > 0 ? Math.min(100, Math.round((nextSaved / goal.target) * 100)) : 0;
  const reached = nextSaved >= goal.target ? ' Goal reached!' : '';
  get('skip-impact').textContent = `Skip and keep ${money(next.amount)} toward ${goal.name}: ${money(saved)} → ${money(nextSaved)} of ${money(goal.target)} (${nextPercent}%).${reached} No spend is recorded.`;

  const sampleNote = get('sample-note');
  sampleNote.hidden = !sampleState && !sharedSample;
  sampleNote.textContent = sharedSample
    ? 'Sample checkout. Marking as paid records this ₹140 expense in the shared household.'
    : 'Sample checkout. Activity stays in the demo and never touches your real budget.';
  get('continue').textContent = (sampleState || sharedSample) ? 'Simulate UPI app' : 'Open UPI app';
  get('skip').textContent = 'Skip';
  get('result').hidden = false;
  get('handoff').hidden = true;
  get('scan-area').hidden = false;
  get('status').textContent = '';
  get('decision').focus();
}

/* ---------- Recording ---------- */

async function record(kind, sourcePurchase = purchase) {
  if (!sourcePurchase || recording) return false;
  const targetHouseholdId = handoff?.householdId || (isSharedView() ? activeHouseholdId : null);
  const shared = Boolean(targetHouseholdId);
  const active = shared && targetHouseholdId === activeHouseholdId && sharedState
    ? sharedState
    : (sampleState ?? state);
  const isSample = Boolean(sampleState);

  if (active.entries.some(entry => entry.id === sourcePurchase.id)) {
    handoff = null;
    clearHandoffTimer();
    clearStoredPending();
    clearCheckoutUI();
    render();
    get('status').textContent = 'Already recorded. Nothing was added twice.';
    get('status').focus();
    return false;
  }

  recording = true;
  const entry = {
    id: sourcePurchase.id,
    merchant: sourcePurchase.merchant,
    amount: sourcePurchase.amount,
    category: sourcePurchase.category,
    kind,
    time: Date.now(),
    source: sourcePurchase.source,
    upi: sourcePurchase.upi ? {
      pa: sourcePurchase.upi.pa,
      pn: sourcePurchase.upi.pn,
      fixedAmount: sourcePurchase.upi.fixedAmount,
      signed: sourcePurchase.upi.signed,
      raw: sourcePurchase.upi.raw,
    } : null,
  };
  if (kind === 'paid') {
    entry.confirmed = 'user-confirmed';
    entry.method = sourcePurchase.method ?? 'upi';
  }

  if (shared) {
    try {
      const data = await api(`/api/households/${encodeURIComponent(targetHouseholdId)}/entries`, {
        method: 'POST',
        body: { entry },
      });
      if (activeHouseholdId !== targetHouseholdId) {
        activeHouseholdId = targetHouseholdId;
        viewMode = 'shared';
        persistViewMode();
      }
      applySharedResponse(data);
      recording = false;
      handoff = null;
      clearHandoffTimer();
      clearStoredPending();
      clearCheckoutUI();
      activityMonth = monthKey(new Date(entry.time));
      render();
      startSharedPolling();
      if (data.duplicate) {
        get('status').textContent = 'Already recorded. Nothing was added twice.';
        get('status').focus();
        return false;
      }
      const next = sharedState;
      const savedAfter = savedTotal(next);
      const percentAfter = goalPercent(next);
      const goal = next.goal;
      const balanceAfter = remaining(next, sourcePurchase.category);
      let message;
      if (kind === 'skipped') {
        message = `Kept ${money(sourcePurchase.amount)} toward ${goal.name}. Goal: ${money(savedAfter)} of ${money(goal.target)} (${percentAfter}%). No spend recorded.`;
      } else {
        message = `Spend recorded as user-confirmed by ${currentUser?.name || 'member'}. ${sourcePurchase.category} balance is now ${balanceAfter === null ? 'set' : balanceLabel(balanceAfter)}.`;
      }
      get('status').textContent = message;
      get('status').focus();
      return true;
    } catch (error) {
      recording = false;
      const message = error.status === 403
        ? 'You are not a member of this household, so nothing was recorded.'
        : `Could not record this expense in the shared household. ${error.message}`;
      if (handoff) get('handoff-status').textContent = message;
      else get('status').textContent = message;
      return false;
    }
  }

  const next = { ...active, entries: [entry, ...active.entries] };
  if (isSample) {
    sampleState = next;
  } else if (!save(next)) {
    recording = false;
    const message = 'Could not save this entry on this device. Try again.';
    if (handoff) get('handoff-status').textContent = message;
    else get('status').textContent = message;
    return false;
  }
  recording = false;

  const savedAfter = savedTotal(next);
  const percentAfter = goalPercent(next);
  const goal = next.goal;
  const balanceAfter = remaining(next, sourcePurchase.category);

  handoff = null;
  clearHandoffTimer();
  clearStoredPending();
  clearCheckoutUI();
  activityMonth = monthKey(new Date(entry.time));
  render();

  let message;
  if (kind === 'skipped') {
    message = `Kept ${money(sourcePurchase.amount)} toward ${goal.name}. Goal: ${money(savedAfter)} of ${money(goal.target)} (${percentAfter}%). No spend recorded.`;
  } else {
    message = `Spend recorded as user-confirmed. ${sourcePurchase.category} balance is now ${balanceAfter === null ? 'set' : balanceLabel(balanceAfter)}.`;
  }
  get('status').textContent = isSample ? `Sample · ${message}` : message;
  get('status').focus();
  return true;
}

async function recordManualExpense({ merchant, amount, category, method, time }) {
  if (recording) return false;
  if (handoff) {
    get('status').textContent = 'Finish the pending UPI payment first: mark it as paid or cancel.';
    return false;
  }
  leaveSample();
  const shared = isSharedView();
  const active = activeState();
  recording = true;
  const entry = {
    id: newId(),
    merchant,
    amount,
    category,
    kind: 'paid',
    time,
    source: 'manual-log',
    method,
    confirmed: 'user-confirmed',
    upi: null,
  };

  if (shared) {
    try {
      const data = await api(`/api/households/${encodeURIComponent(activeHouseholdId)}/entries`, {
        method: 'POST',
        body: { entry },
      });
      applySharedResponse(data);
      recording = false;
      purchase = undefined;
      get('result').hidden = true;
      activityMonth = monthKey(new Date(time));
      render();
      startSharedPolling();
      const next = sharedState;
      const methodLabel = method === 'cash' ? 'Cash' : 'Already paid';
      const entryMonth = monthKey(new Date(time));
      const currentMonth = monthKey(new Date());
      let message = `${methodLabel} expense logged: ${money(amount)} at ${merchant}.`;
      if (entryMonth !== currentMonth) {
        message += ` Logged in ${monthLabel(entryMonth)}; ${monthLabel(currentMonth)} totals are unchanged.`;
      } else if (next.limitsConfigured) {
        const spent = spentInMonth(next, category, new Date(time));
        const left = remaining(next, category, new Date(time));
        message += ` ${category}: ${money(spent)} spent, ${left === null ? 'set limit' : balanceLabel(left)}.`;
      } else {
        message += ' Set your monthly limits to see what remains.';
      }
      message += ` Added by ${currentUser?.name || 'member'}.`;
      get('status').textContent = message;
      return true;
    } catch (error) {
      recording = false;
      showLogError(error.status === 403
        ? 'You are not a member of this household, so nothing was logged.'
        : `Could not log this expense in the shared household. ${error.message}`);
      return false;
    }
  }

  const next = { ...active, entries: [entry, ...active.entries] };
  if (!save(next)) {
    recording = false;
    showLogError('Could not save this expense on this device. Try again.');
    return false;
  }
  recording = false;

  purchase = undefined;
  get('result').hidden = true;
  activityMonth = monthKey(new Date(time));
  render();

  const methodLabel = method === 'cash' ? 'Cash' : 'Already paid';
  const entryMonth = monthKey(new Date(time));
  const currentMonth = monthKey(new Date());
  let message = `${methodLabel} expense logged: ${money(amount)} at ${merchant}.`;
  if (entryMonth !== currentMonth) {
    message += ` Logged in ${monthLabel(entryMonth)}; ${monthLabel(currentMonth)} totals are unchanged.`;
  } else if (state.limitsConfigured) {
    const spent = spentInMonth(state, category, new Date(time));
    const left = remaining(state, category, new Date(time));
    message += ` ${category}: ${money(spent)} spent, ${left === null ? 'set limit' : balanceLabel(left)}.`;
  } else {
    message += ' Set your monthly limits to see what remains.';
  }
  get('status').textContent = message;
  return true;
}

/* ---------- UPI handoff ---------- */

function clearHandoffTimer() {
  if (handoffTimer) {
    clearTimeout(handoffTimer);
    handoffTimer = undefined;
  }
  if (blurTimer) {
    clearTimeout(blurTimer);
    blurTimer = undefined;
  }
}

function hideHandoffPanel() {
  get('handoff').hidden = true;
  get('handoff-status').textContent = '';
}

function showHandoffPanel() {
  get('scan-area').hidden = true;
  get('result').hidden = true;
  get('handoff').hidden = false;
  get('status').textContent = '';
}

function persistHandoff() {
  if (!handoff || handoff.sample) return true;
  const ok = savePending({
    purchase: handoff.purchase,
    stage: handoff.stage,
    startedAt: handoff.startedAt,
    householdId: handoff.householdId ?? null,
  });
  if (!ok) {
    get('handoff-status').textContent = 'Couldn’t save this pending check on this device. Keep this tab open until you mark it paid or cancel.';
  }
  return ok;
}

function renderSummary(container, item) {
  const rows = [['Payee', item.merchant]];
  if (item.upi?.pa) rows.push(['UPI ID', item.upi.pa]);
  rows.push(['Amount', money(item.amount)]);
  rows.push(['Category', item.category]);
  container.replaceChildren(...rows.map(([label, value]) => {
    const row = document.createElement('div');
    const dt = document.createElement('dt');
    dt.textContent = label;
    const dd = document.createElement('dd');
    dd.textContent = value;
    row.append(dt, dd);
    return row;
  }));
}

function actionButton(label, className, onClick) {
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = label;
  if (className) button.className = className;
  button.addEventListener('click', onClick);
  return button;
}

function showOpening() {
  clearHandoffTimer();
  showHandoffPanel();
  get('handoff-eyebrow').textContent = handoff.sample ? 'Simulated UPI app' : 'Opening UPI app';
  get('handoff-title').textContent = handoff.sample ? 'Simulated handoff' : 'Opening your UPI app…';
  get('handoff-copy').textContent = handoff.sample
    ? 'In a real handoff, your UPI app would open with the payment details below. FamTally never asks for your PIN.'
    : 'Your UPI app should open with the payment details below. Enter your UPI PIN only inside that app.';
  renderSummary(get('handoff-summary'), handoff.purchase);
  get('handoff-fine').textContent = handoff.sample
    ? 'This is a simulation. No app opened and no money moved.'
    : 'If nothing opens, FamTally will show manual checkout details in a moment.';

  const actions = [];
  if (handoff.sample) {
    actions.push(actionButton('Simulate returning to FamTally', '', () => showReturned()));
    actions.push(actionButton('Cancel', 'secondary', cancelHandoff));
  } else {
    actions.push(actionButton('Cancel', 'secondary', cancelHandoff));
    actions.push(actionButton('Pay manually instead', 'link-button', () => {
      showManualHandoff('Choose manual checkout. Open your UPI app and pay using the details below, then come back and mark it as paid.');
      persistHandoff();
    }));
  }
  get('handoff-actions').replaceChildren(...actions);
  get('handoff-status').textContent = '';
  get('handoff-title').focus();
}

function showManualHandoff(reason) {
  if (!handoff) return;
  clearHandoffTimer();
  handoff.stage = 'manual';
  showHandoffPanel();
  get('handoff-eyebrow').textContent = 'Manual checkout';
  get('handoff-title').textContent = 'Pay manually in your UPI app';
  get('handoff-copy').textContent = reason || handoff.handoffResult?.message || 'Open your UPI app and pay using the details below. Then come back and mark it as paid.';
  renderSummary(get('handoff-summary'), handoff.purchase);
  get('handoff-fine').textContent = 'FamTally can’t verify the payment. Enter your UPI PIN only inside your UPI app. Mark as paid only if your app shows success.';

  const actions = [];
  const canRetry = !handoff.sample && handoff.handoffResult?.ok;
  if (canRetry) actions.push(actionButton('Try opening UPI app again', 'secondary', retryHandoff));
  if (handoff.purchase.upi?.pa) {
    actions.push(actionButton('Copy UPI ID', 'secondary', () => copyText(handoff.purchase.upi.pa, 'UPI ID')));
  }
  actions.push(actionButton('Copy amount', 'secondary', () => copyText(amountText(handoff.purchase.amount), 'Amount')));
  if (canRetry) actions.push(actionButton('Copy UPI link', 'secondary', () => copyText(handoff.handoffResult.uri, 'UPI link')));
  actions.push(actionButton('Mark as paid', '', markPaid));
  actions.push(actionButton('Cancel', 'secondary', cancelHandoff));
  get('handoff-actions').replaceChildren(...actions);
  get('handoff-status').textContent = '';
  get('handoff-title').focus();
}

function showReturned() {
  if (!handoff) return;
  clearHandoffTimer();
  handoff.stage = 'returned';
  showHandoffPanel();
  get('handoff-eyebrow').textContent = handoff.sample ? 'Simulated return' : 'Welcome back';
  get('handoff-title').textContent = 'Payment not verified';
  const restored = handoff.restored ? 'Your pending check was restored after reload. ' : '';
  get('handoff-copy').textContent = `${restored}Opening a UPI app or returning to FamTally doesn’t confirm payment. If your UPI app shows the payment succeeded, mark it as paid. Otherwise cancel — nothing is recorded until you choose.`;
  renderSummary(get('handoff-summary'), handoff.purchase);
  get('handoff-fine').textContent = 'Marking as paid records a spend labeled “user-confirmed” in this month’s budget. FamTally never asks for your UPI PIN.';

  const actions = [
    actionButton('Mark as paid', '', markPaid),
    actionButton('Cancel', 'secondary', cancelHandoff),
  ];
  if (!handoff.sample && handoff.handoffResult?.ok) {
    actions.push(actionButton('Pay manually instead', 'link-button', () => {
      showManualHandoff('Open your UPI app and pay using the details below. Then come back and mark it as paid.');
      persistHandoff();
    }));
  }
  get('handoff-actions').replaceChildren(...actions);
  get('handoff-status').textContent = '';
  get('handoff-title').focus();
}

function armHandoffWatch() {
  clearHandoffTimer();
  leftPage = false;
  handoffTimer = setTimeout(() => {
    if (handoff?.stage === 'opening' && !handoff.sample && !document.hidden && !leftPage) {
      showManualHandoff('No UPI app opened automatically. Pay manually in your UPI app using the details below, or try the button again.');
      persistHandoff();
    }
  }, HANDOFF_FALLBACK_MS);
}

function isMobileDevice() {
  return /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent || '');
}

function navigateToUpi(uri) {
  try {
    if (isMobileDevice()) {
      // On phones, hand off in the same tab so returning to the browser lands
      // back on FamTally and the "Mark as paid / Cancel" panel.
      window.location.href = uri;
      return true;
    }
    // On desktop, open the UPI link in a new tab/window so the FamTally tab stays
    // alive and interactive. Some desktop browsers leave the current tab stuck
    // on a pending external-protocol navigation when a upi:// link is opened
    // in place, which would make the manual-checkout fallback impossible to tap.
    const link = document.createElement('a');
    link.href = uri;
    link.target = '_blank';
    link.rel = 'noopener';
    link.style.display = 'none';
    document.body.append(link);
    link.click();
    link.remove();
    return true;
  } catch {
    return false;
  }
}

function startHandoff() {
  if (!purchase || handoff) return;
  const current = purchase;
  const isSample = Boolean(sampleState) || sharedSample;
  const result = buildHandoff(current.upi, current.amount);
  handoff = {
    purchase: current,
    sample: isSample,
    stage: 'opening',
    startedAt: Date.now(),
    householdId: isSharedView() ? activeHouseholdId : null,
    handoffResult: result,
  };

  if (isSample) {
    if (!result.ok) {
      showManualHandoff(result.message);
      return;
    }
    showOpening();
    return;
  }

  if (!result.ok) {
    showManualHandoff(result.message);
    persistHandoff();
    return;
  }

  showOpening();
  persistHandoff();
  armHandoffWatch();
  if (!navigateToUpi(result.uri)) {
    showManualHandoff('Your browser blocked the UPI app handoff. Pay manually in your UPI app using the details below.');
    persistHandoff();
  }
}

function retryHandoff() {
  if (!handoff || handoff.sample || !handoff.handoffResult?.ok) return;
  handoff.stage = 'opening';
  showOpening();
  persistHandoff();
  armHandoffWatch();
  if (!navigateToUpi(handoff.handoffResult.uri)) {
    showManualHandoff('Your browser blocked the UPI app handoff. Pay manually in your UPI app using the details below.');
    persistHandoff();
  }
}

function markPaid() {
  if (!handoff || recording) return;
  record('paid', handoff.purchase);
}

function cancelHandoff() {
  if (!handoff) return;
  const target = handoff.purchase;
  const wasSample = handoff.sample;
  handoff = null;
  clearHandoffTimer();
  clearStoredPending();
  hideHandoffPanel();
  showDecision(target);
  get('status').textContent = wasSample
    ? 'Sample · Payment not recorded. You can still skip or simulate again.'
    : 'Payment not recorded. You can still skip this purchase or try again.';
}

async function copyText(text, label) {
  const copied = await copyToClipboard(text);
  get('handoff-status').textContent = copied
    ? `${label} copied.`
    : `Couldn’t copy automatically. ${label}: ${text}`;
}

/* ---------- Sample ---------- */

function runSample() {
  if (handoff) return;
  stopCamera();
  if (sampleState) leaveSample();
  const parsed = parseUpiUri(SAMPLE_URI);
  const payment = { ...parsed.payment, source: 'sample' };
  if (isSharedView()) {
    sharedSample = true;
    sampleState = undefined;
    scanned = { payment, source: 'sample', label: 'Sample' };
    activityMonth = monthKey(new Date());
    render();
    showDetails(payment, 'sample', 'Sample');
    showDecision({
      id: newId(),
      merchant: 'Sunrise Bakery',
      amount: 14000,
      category: SAMPLE_CATEGORY,
      source: 'sample',
      upi: payment,
      sample: true,
    });
    return;
  }
  sharedSample = false;
  sampleState = {
    version: 2,
    limitsConfigured: true,
    limits: clone(suggestedLimits),
    goal: clone(defaults.goal),
    entries: [],
  };
  scanned = { payment, source: 'sample', label: 'Sample' };
  activityMonth = monthKey(new Date());
  render();
  showDetails(payment, 'sample', 'Sample');
  showDecision({
    id: newId(),
    merchant: 'Sunrise Bakery',
    amount: 14000,
    category: SAMPLE_CATEGORY,
    source: 'sample',
    upi: payment,
    sample: true,
  });
}

/* ---------- Wiring ---------- */

for (const category of categories) {
  get('category').add(new Option(category, category));
  get('log-category').add(new Option(category, category));
  const label = document.createElement('label');
  const input = document.createElement('input');
  label.htmlFor = input.id = `limit-${slug(category)}`;
  label.textContent = `${category} monthly limit (₹)`;
  input.inputMode = 'decimal';
  input.required = true;
  input.dataset.category = category;
  input.value = state.limits[category] / 100;
  get('limits').append(label, input);
}
get('category').value = 'Other';
get('log-category').value = 'Other';
get('log-category-hint').textContent = 'Choose the category that fits this expense.';
get('log-date').value = dateInputValue();
get('goal-name').value = state.goal.name;
get('goal-target').value = state.goal.target / 100;

get('scan-camera').addEventListener('click', startCamera);
get('camera-stop').addEventListener('click', () => {
  stopCamera();
  get('scan-camera').focus();
});
get('qr-file').addEventListener('change', async event => {
  const file = event.target.files?.[0];
  event.target.value = '';
  if (file) await handleQrFile(file);
});
get('manual-toggle').addEventListener('click', () => showManualForm());
get('manual-cancel').addEventListener('click', () => {
  showScanStart();
  get('status').textContent = '';
  get('manual-toggle').focus();
});
get('scan-error-manual').addEventListener('click', () => showManualForm(errorPrefill ?? {}));
get('scan-error-use-vpa').addEventListener('click', () => showManualForm({ vpa: errorPrefill?.vpa ?? '' }));

for (const button of document.querySelectorAll('.demo-qr')) {
  button.addEventListener('click', async () => {
    const name = button.dataset.demo;
    try {
      const response = await fetch(`./demo-qr/${name}.png`);
      if (!response.ok) throw new Error('missing');
      const blob = await response.blob();
      const file = new File([blob], `${name}.png`, { type: 'image/png' });
      await handleQrFile(file);
    } catch {
      showScanError({ title: 'Demo QR couldn’t load', message: 'Run the app from its local server so the demo QR images are available, or upload your own QR image.' });
    }
  });
}

get('manual-form').addEventListener('submit', event => {
  event.preventDefault();
  const result = createManualPayment({
    vpa: get('manual-vpa').value,
    name: get('manual-name').value,
    amountText: get('manual-amount').value,
  });
  if (!result.ok) {
    showManualError(`${result.title}. ${result.message}`);
    if (result.code === 'invalid-vpa') get('manual-vpa').focus();
    else if (result.code === 'missing-name') get('manual-name').focus();
    else get('manual-amount').focus();
    return;
  }
  hideManualError();
  showDetails(result.payment, 'manual', 'Manual entry');
});

function useManualLink() {
  const raw = get('manual-link').value.trim();
  if (!raw) {
    showManualError('Paste a UPI link that starts with upi://pay?...');
    get('manual-link').focus();
    return;
  }
  const result = parseUpiUri(raw);
  if (!result.ok) {
    showManualError(`${result.title}. ${result.message}`);
    if (result.prefill?.vpa) get('manual-vpa').value = result.prefill.vpa;
    return;
  }
  hideManualError();
  showDetails(result.payment, 'qr', 'Pasted link');
}
get('manual-link-use').addEventListener('click', useManualLink);
get('manual-link').addEventListener('keydown', event => {
  if (event.key === 'Enter') {
    event.preventDefault();
    useManualLink();
  }
});

function onDetailsEdited() {
  hideDetailsError();
  if ((sampleState || sharedSample) && scanned?.source === 'sample') {
    sampleState = undefined;
    sharedSample = false;
    resetToScan({ clearSample: false });
    render();
    get('status').textContent = 'Sample cleared. Scan a QR or enter details manually to check a real purchase.';
    return;
  }
  if (purchase) {
    clearDecision();
    get('status').textContent = '';
  }
}
get('details-form').addEventListener('input', onDetailsEdited);
get('details-form').addEventListener('change', onDetailsEdited);
get('category').addEventListener('change', () => {
  detailsCategoryTouched = true;
  get('category-hint').textContent = 'Using your chosen category.';
});
get('details-payee-input').addEventListener('input', () => {
  if (!scanned || detailsCategoryTouched) return;
  applyCategorySuggestion(get('category'), get('category-hint'), [get('details-payee-input').value, scanned.payment.note], 'payee name');
});

get('details-form').addEventListener('submit', event => {
  event.preventDefault();
  if (!scanned) return;
  const payment = scanned.payment;
  const amount = parseAmount(get('amount').value);
  const category = get('category').value;
  let payeeName = payment.pn;

  if (!payeeName) {
    payeeName = get('details-payee-input').value.trim().slice(0, 80);
    if (!payeeName) {
      showDetailsError('Add the payee’s name so the budget check is clear.');
      get('details-payee-input').focus();
      return;
    }
  }
  if (amount === null || amount <= 0) {
    showDetailsError('Enter an amount above ₹0 with up to two decimals.');
    get('amount').focus();
    return;
  }
  if (payment.fixedAmount && amount !== payment.amount) {
    showDetailsError(`This QR fixes the amount at ${money(payment.amount)}. It can’t be changed here.`);
    return;
  }
  if (!categories.includes(category)) {
    showDetailsError('Choose a spending category.');
    get('category').focus();
    return;
  }

  const isSample = scanned.source === 'sample';
  const active = activeState();
  if (!isSample && !active.limitsConfigured) {
    showDetailsError('Set your monthly limits first, then check this purchase against your monthly budget.');
    openBudgetSetup();
    return;
  }
  hideDetailsError();
  if (!isSample && sampleState) {
    sampleState = undefined;
    render();
  }
  showDecision({
    id: newId(),
    merchant: payeeName,
    amount,
    category,
    source: scanned.source,
    upi: payment,
    sample: isSample,
  });
});

get('details-clear').addEventListener('click', () => {
  resetToScan();
  get('status').textContent = '';
  get('scan-camera').focus();
});

get('skip').addEventListener('click', () => record('skipped'));
get('continue').addEventListener('click', startHandoff);
get('reset').addEventListener('click', () => {
  resetToScan();
  get('status').textContent = 'Cleared. Scan a QR or enter details to check another purchase.';
  get('scan-camera').focus();
});
get('sample').addEventListener('click', runSample);

get('log-merchant').addEventListener('input', () => {
  if (logCategoryTouched) return;
  applyCategorySuggestion(get('log-category'), get('log-category-hint'), [get('log-merchant').value], 'description');
});
get('log-category').addEventListener('change', () => {
  logCategoryTouched = true;
  get('log-category-hint').textContent = 'Using your chosen category.';
});
get('log-form').addEventListener('input', () => {
  hideLogError();
  if (handoff) return;
  if (sampleState || sharedSample) leaveSample();
});
get('log-form').addEventListener('submit', async event => {
  event.preventDefault();
  hideLogError();
  if (handoff) {
    get('status').textContent = 'Finish the pending UPI payment first: mark it as paid or cancel.';
    return;
  }
  const merchant = get('log-merchant').value.trim().slice(0, 100);
  const amount = parseAmount(get('log-amount').value);
  const category = get('log-category').value;
  const method = get('log-method').value;
  const date = parseLogDate(get('log-date').value);
  if (!merchant) {
    showLogError('Add a shop or description.');
    get('log-merchant').focus();
    return;
  }
  if (amount === null || amount <= 0) {
    showLogError('Enter an amount above ₹0 with up to two decimals.');
    get('log-amount').focus();
    return;
  }
  if (!categories.includes(category)) {
    showLogError('Choose a category.');
    get('log-category').focus();
    return;
  }
  if (method !== 'cash' && method !== 'already-paid') {
    showLogError('Choose a payment method.');
    get('log-method').focus();
    return;
  }
  if (!date) {
    showLogError('Choose a valid date.');
    get('log-date').focus();
    return;
  }
  const today = new Date();
  const todayStart = new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime();
  const chosenStart = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  if (chosenStart > todayStart) {
    showLogError('Date can’t be in the future.');
    get('log-date').focus();
    return;
  }
  const time = chosenStart === todayStart ? Date.now() : date.getTime();
  if (await recordManualExpense({ merchant, amount, category, method, time })) {
    get('log-merchant').value = '';
    get('log-amount').value = '';
    get('log-date').value = dateInputValue();
    get('log-category').value = 'Other';
    get('log-category-hint').textContent = 'Choose the category that fits this expense.';
    logCategoryTouched = false;
    get('log-merchant').focus();
  }
});

get('activity-month').addEventListener('change', event => {
  activityMonth = event.target.value;
  renderActivity(activeState());
});

get('settings').addEventListener('submit', async event => {
  event.preventDefault();
  const inputs = [...get('limits').querySelectorAll('input[data-category]')];
  const limits = {};
  let firstInvalid = null;
  for (const input of inputs) {
    const value = parseAmount(input.value);
    if (value === null) {
      if (!firstInvalid) firstInvalid = input;
    } else {
      limits[input.dataset.category] = value;
    }
  }
  const name = get('goal-name').value.trim();
  const target = parseAmount(get('goal-target').value);
  const hasPositiveLimit = Object.values(limits).some(value => value > 0);
  if (firstInvalid || Object.keys(limits).length !== categories.length || !name || !target || !hasPositiveLimit) {
    get('settings-status').textContent = firstInvalid
      ? 'Enter a monthly limit for every category (0 is allowed).'
      : 'Enter a goal name, a target above ₹0, and at least one monthly limit above ₹0.';
    if (firstInvalid) firstInvalid.focus();
    return;
  }
  if (isSharedView()) {
    try {
      const data = await api(`/api/households/${encodeURIComponent(activeHouseholdId)}/budget`, {
        method: 'PUT',
        body: { limits, goal: { name, target } },
      });
      applySharedResponse(data);
      if (handoff?.sample) {
        handoff = null;
        clearHandoffTimer();
        hideHandoffPanel();
      }
      sampleState = undefined;
      sharedSample = false;
      if (!handoff) {
        purchase = undefined;
        scanned = undefined;
        get('result').hidden = true;
        showScanStart();
      }
      get('budget-settings').open = false;
      hideDetailsError();
      render();
      renderHouseholdPanel();
      get('settings-status').textContent = `Monthly budget saved for ${monthLabel(new Date())} in ${householdInfo?.name || 'the shared household'}.`;
      get('settings-status').focus();
    } catch (error) {
      get('settings-status').textContent = error.status === 403
        ? 'You are not a member of this household, so the budget was not saved.'
        : `Could not save the shared monthly budget. ${error.message}`;
    }
    return;
  }
  if (!save({ ...state, version: 2, limitsConfigured: true, limits, goal: { name, target } })) {
    get('settings-status').textContent = 'Could not save your monthly budget on this device.';
    return;
  }
  if (handoff?.sample) {
    handoff = null;
    clearHandoffTimer();
    hideHandoffPanel();
  }
  sampleState = undefined;
  sharedSample = false;
  if (!handoff) {
    purchase = undefined;
    scanned = undefined;
    get('result').hidden = true;
    showScanStart();
  }
  get('budget-settings').open = false;
  hideDetailsError();
  render();
  get('settings-status').textContent = `Monthly budget saved for ${monthLabel(new Date())}.`;
  get('settings-status').focus();
});

/* ---------- Shared household UI ---------- */

function renderHouseholdPanel() {
  const unavailable = get('shared-unavailable');
  const signedOut = get('auth-signed-out');
  const signedIn = get('auth-signed-in');
  const notice = get('invite-notice');
  if (!sharedEnabled || sharedUnavailable) {
    unavailable.hidden = false;
    signedOut.hidden = true;
    signedIn.hidden = true;
    notice.hidden = true;
    return;
  }
  unavailable.hidden = true;
  if (!currentUser) {
    signedOut.hidden = false;
    signedIn.hidden = true;
    if (pendingInviteToken) {
      notice.hidden = false;
      notice.textContent = 'You have a household invite. Sign in or create an account, then accept it below.';
    } else {
      notice.hidden = true;
      notice.textContent = '';
    }
    return;
  }
  signedOut.hidden = true;
  signedIn.hidden = false;
  get('signed-in-as').textContent = `Signed in as ${currentUser.name} (${currentUser.email})`;

  const select = get('household-select');
  const options = [];
  const localOption = document.createElement('option');
  localOption.value = 'local';
  localOption.textContent = 'This device only (single-device ledger)';
  options.push(localOption);
  for (const household of households) {
    const option = document.createElement('option');
    option.value = household.id;
    option.textContent = `${household.name}${household.role === 'owner' ? ' (owner)' : ''}`;
    options.push(option);
  }
  select.replaceChildren(...options);
  select.value = viewMode === 'shared' && activeHouseholdId ? activeHouseholdId : 'local';

  const note = get('ledger-mode-note');
  if (viewMode === 'shared' && householdInfo) {
    note.textContent = `You are viewing the shared ledger for ${householdInfo.name}. New expenses are attributed to ${currentUser.name}.`;
  } else {
    note.textContent = 'You are viewing this device’s ledger. Changes here stay on this device.';
  }

  const hasHousehold = Boolean(activeHouseholdId && householdInfo);
  get('household-details').hidden = !hasHousehold;
  get('household-empty').hidden = hasHousehold;
  if (hasHousehold) {
    get('household-name').textContent = householdInfo.name;
    const role = householdInfo.role === 'owner' ? 'Owner' : 'Member';
    get('household-role').textContent = `${role} · ${householdInfo.members.length} member${householdInfo.members.length === 1 ? '' : 's'}`;
    get('household-members').replaceChildren(...householdInfo.members.map(member => {
      const item = document.createElement('li');
      item.textContent = `${member.name} (${member.email}) · ${member.role === 'owner' ? 'Owner' : 'Member'}${member.id === currentUser.id ? ' · you' : ''}`;
      return item;
    }));
    const isOwner = householdInfo.role === 'owner';
    get('invite-owner').hidden = !isOwner;
    get('invite-member-note').hidden = isOwner;
    if (isOwner && lastInvite && lastInvite.householdId === householdInfo.id) {
      get('invite-result').hidden = false;
      get('invite-link').value = lastInvite.url;
      get('invite-expiry-text').textContent = `Expires ${new Date(lastInvite.expiresAt).toLocaleString('en-IN')}. Share this link with the other person.`;
    } else {
      get('invite-result').hidden = true;
    }
    const localEntries = state.entries.length;
    const localConfigured = state.limitsConfigured === true;
    get('transfer-confirm-text').textContent = `Copy ${localConfigured ? 'this device’s monthly limits and goal' : 'no monthly limits (this device’s budget is not set up)'} and ${localEntries} expense${localEntries === 1 ? '' : 's'} into ${householdInfo.name}. Existing household expenses are kept; matching expense IDs are skipped. This device’s ledger is not deleted.`;
  } else {
    get('invite-owner').hidden = true;
    get('invite-member-note').hidden = true;
    get('invite-result').hidden = true;
  }

  if (households.length === 0) get('create-household-details').open = true;
  if (pendingInviteToken || households.length === 0) get('accept-invite-details').open = true;
  const tokenInput = get('invite-token');
  if (pendingInviteToken && !tokenInput.value) tokenInput.value = pendingInviteToken;
  if (pendingInviteToken) {
    notice.hidden = false;
    notice.textContent = 'You have a household invite. Accept it below to join the shared ledger.';
  } else {
    notice.hidden = true;
    notice.textContent = '';
  }
}

function stopSharedPolling() {
  if (sharedPollTimer) {
    clearInterval(sharedPollTimer);
    sharedPollTimer = undefined;
  }
}

function startSharedPolling() {
  stopSharedPolling();
  if (!sharedEnabled || viewMode !== 'shared') return;
  sharedPollTimer = setInterval(() => {
    if (document.visibilityState === 'visible') refreshShared();
  }, 2500);
}

function handleSignedOut(message = '') {
  currentUser = null;
  households = [];
  activeHouseholdId = null;
  householdInfo = null;
  sharedState = null;
  viewMode = 'local';
  lastInvite = null;
  stopSharedPolling();
  persistViewMode();
  get('invite-token').value = '';
  fillSettings(state);
  render();
  renderHouseholdPanel();
  setHouseholdError('');
  if (message) showAuthError(message);
}

async function refreshShared({ force = false } = {}) {
  if (!sharedEnabled || !currentUser || !activeHouseholdId || sharedPollBusy) return;
  const householdId = activeHouseholdId;
  sharedPollBusy = true;
  try {
    const data = await api(`/api/households/${encodeURIComponent(householdId)}`);
    if (householdId !== activeHouseholdId) return;
    const changed = !sharedState || data.state.version !== sharedState.version || force;
    applySharedResponse(data);
    if (changed) {
      if (viewMode === 'shared') {
        render();
        if (!get('budget-settings').open) fillSettings(sharedState);
        if (purchase && !handoff && !sampleState && !sharedSample && !get('checkout-section').hidden && !get('result').hidden) {
          showDecision(purchase);
        }
      }
      renderHouseholdPanel();
    }
  } catch (error) {
    if (error.status === 401) {
      handleSignedOut('Your session expired. Sign in again to sync the shared household.');
    } else if (error.status === 403 || error.status === 404) {
      households = households.filter(household => household.id !== activeHouseholdId);
      activeHouseholdId = null;
      householdInfo = null;
      sharedState = null;
      viewMode = 'local';
      persistViewMode();
      stopSharedPolling();
      fillSettings(state);
      render();
      renderHouseholdPanel();
      setHouseholdError('You no longer have access to that household. Showing this device’s ledger.');
    } else if (force) {
      setHouseholdError(error.message);
    }
  } finally {
    sharedPollBusy = false;
  }
}

async function switchView(mode, householdId = activeHouseholdId) {
  setHouseholdError('');
  get('transfer-confirm-box').hidden = true;
  if (mode === 'shared') {
    if (!currentUser || !householdId) return;
    if (handoff) {
      setHouseholdError('Finish or cancel the pending UPI payment before switching ledgers.');
      renderHouseholdPanel();
      return;
    }
    if (scanned || purchase || sampleState || sharedSample) resetToScan();
    if (activeHouseholdId !== householdId || !sharedState) {
      try {
        const data = await api(`/api/households/${encodeURIComponent(householdId)}`);
        activeHouseholdId = householdId;
        applySharedResponse(data);
      } catch (error) {
        if (error.status === 401) {
          handleSignedOut('Your session expired. Sign in again to sync the shared household.');
          return;
        }
        setHouseholdError(error.message);
        renderHouseholdPanel();
        return;
      }
    }
    viewMode = 'shared';
    persistViewMode();
    fillSettings(sharedState);
    render();
    renderHouseholdPanel();
    startSharedPolling();
  } else {
    if (handoff) {
      setHouseholdError('Finish or cancel the pending UPI payment before switching ledgers.');
      renderHouseholdPanel();
      return;
    }
    if (scanned || purchase || sampleState || sharedSample) resetToScan();
    viewMode = 'local';
    persistViewMode();
    fillSettings(state);
    render();
    renderHouseholdPanel();
    stopSharedPolling();
  }
}

async function afterAuth(user) {
  currentUser = user;
  const data = await api('/api/me');
  households = data.households || [];
  const storedHousehold = localStorage.getItem(activeHouseholdKey);
  const storedMode = localStorage.getItem(viewModeKey);
  let targetId = households.some(household => household.id === storedHousehold)
    ? storedHousehold
    : households[0]?.id || null;
  if (targetId) {
    activeHouseholdId = targetId;
    try {
      const householdData = await api(`/api/households/${encodeURIComponent(targetId)}`);
      applySharedResponse(householdData);
      viewMode = storedMode === 'local' ? 'local' : 'shared';
    } catch {
      activeHouseholdId = null;
      householdInfo = null;
      sharedState = null;
      viewMode = 'local';
    }
  } else {
    activeHouseholdId = null;
    householdInfo = null;
    sharedState = null;
    viewMode = 'local';
  }
  persistViewMode();
  fillSettings(activeState());
  render();
  renderHouseholdPanel();
  if (viewMode === 'shared') startSharedPolling();
  else stopSharedPolling();
  if (pendingInviteToken && window.location.hash !== '#household-section') {
    window.location.hash = 'household-section';
  }
}

async function initShared() {
  if (!sharedEnabled) {
    renderHouseholdPanel();
    return;
  }
  try {
    const data = await api('/api/me');
    sharedUnavailable = false;
    currentUser = data.user || null;
    households = data.households || [];
    if (!currentUser) {
      renderHouseholdPanel();
      return;
    }
    const storedHousehold = localStorage.getItem(activeHouseholdKey);
    const storedMode = localStorage.getItem(viewModeKey);
    const pendingHousehold = storedPending?.householdId || null;
    let targetId = pendingHousehold || storedHousehold;
    if (!households.some(household => household.id === targetId)) targetId = households[0]?.id || null;
    if (targetId) {
      activeHouseholdId = targetId;
      try {
        const householdData = await api(`/api/households/${encodeURIComponent(targetId)}`);
        applySharedResponse(householdData);
        viewMode = pendingHousehold ? 'shared' : (storedMode === 'local' ? 'local' : 'shared');
      } catch {
        activeHouseholdId = null;
        householdInfo = null;
        sharedState = null;
        viewMode = 'local';
      }
    } else {
      viewMode = 'local';
    }
    persistViewMode();
    fillSettings(activeState());
    render();
    renderHouseholdPanel();
    if (viewMode === 'shared') startSharedPolling();
  } catch {
    sharedUnavailable = true;
    renderHouseholdPanel();
  }
}

get('auth-form').addEventListener('submit', async event => {
  event.preventDefault();
  hideAuthError();
  const name = get('auth-name').value.trim();
  const email = get('auth-email').value.trim();
  const password = get('auth-password').value;
  if (!name) {
    showAuthError('Add your name.');
    get('auth-name').focus();
    return;
  }
  if (!email) {
    showAuthError('Add your email address.');
    get('auth-email').focus();
    return;
  }
  if (password.length < 8) {
    showAuthError('Use a password with at least 8 characters.');
    get('auth-password').focus();
    return;
  }
  try {
    const data = await api('/api/auth/register', { method: 'POST', body: { name, email, password } });
    get('auth-password').value = '';
    await afterAuth(data.user);
    setHouseholdStatus('Account created. You are signed in.');
  } catch (error) {
    showAuthError(error.message);
  }
});

get('auth-login').addEventListener('click', async () => {
  hideAuthError();
  const email = get('auth-email').value.trim();
  const password = get('auth-password').value;
  if (!email || !password) {
    showAuthError('Enter your email and password.');
    return;
  }
  try {
    const data = await api('/api/auth/login', { method: 'POST', body: { email, password } });
    get('auth-password').value = '';
    await afterAuth(data.user);
    setHouseholdStatus('Signed in.');
  } catch (error) {
    showAuthError(error.message);
  }
});

get('sign-out').addEventListener('click', async () => {
  try {
    await api('/api/auth/logout', { method: 'POST' });
  } catch {
    // Signing out locally still restores the single-device ledger.
  }
  handleSignedOut();
  setHouseholdStatus('');
});

get('create-household-form').addEventListener('submit', async event => {
  event.preventDefault();
  setHouseholdError('');
  const name = get('household-name-input').value.trim();
  if (!name) {
    setHouseholdError('Add a household name.');
    get('household-name-input').focus();
    return;
  }
  try {
    const data = await api('/api/households', { method: 'POST', body: { name } });
    applySharedResponse(data);
    activeHouseholdId = data.household.id;
    viewMode = 'shared';
    persistViewMode();
    get('household-name-input').value = '';
    get('create-household-details').open = false;
    get('accept-invite-details').open = false;
    get('transfer-confirm-box').hidden = true;
    fillSettings(sharedState);
    render();
    renderHouseholdPanel();
    startSharedPolling();
    setHouseholdStatus(`Household “${data.household.name}” created. Set monthly limits in Budget, then invite a member.`);
    if (window.location.hash !== '#household-section') window.location.hash = '#household-section';
  } catch (error) {
    setHouseholdError(error.message);
  }
});

get('create-invite').addEventListener('click', async () => {
  if (!activeHouseholdId || !householdInfo) return;
  setHouseholdError('');
  const minutes = Number(get('invite-expiry').value) || 1440;
  try {
    const data = await api(`/api/households/${encodeURIComponent(activeHouseholdId)}/invites`, {
      method: 'POST',
      body: { expiresInMinutes: minutes },
    });
    const token = data.invite.token;
    const url = `${window.location.origin}${window.location.pathname}?invite=${encodeURIComponent(token)}#household-section`;
    lastInvite = { householdId: activeHouseholdId, token, url, expiresAt: data.invite.expiresAt };
    renderHouseholdPanel();
    setHouseholdStatus(`Invite created. It expires ${new Date(data.invite.expiresAt).toLocaleString('en-IN')}.`);
  } catch (error) {
    setHouseholdError(error.message);
  }
});

get('copy-invite').addEventListener('click', async () => {
  if (!lastInvite) return;
  const copied = await copyToClipboard(lastInvite.url);
  setHouseholdStatus(copied ? 'Invite link copied.' : `Couldn’t copy automatically. Invite link: ${lastInvite.url}`);
});

get('accept-invite-form').addEventListener('submit', async event => {
  event.preventDefault();
  hideInviteError();
  setHouseholdError('');
  const raw = get('invite-token').value.trim();
  if (!raw) {
    showInviteError('Paste the invite link or code.');
    get('invite-token').focus();
    return;
  }
  let token = raw;
  try {
    if (/^https?:\/\//i.test(raw)) {
      const url = new URL(raw);
      token = url.searchParams.get('invite') || raw;
    } else if (raw.includes('invite=')) {
      const query = raw.slice(raw.indexOf('?') + 1).split('#')[0];
      token = new URLSearchParams(query).get('invite') || raw;
    }
  } catch {
    token = raw;
  }
  try {
    const data = await api('/api/invites/accept', { method: 'POST', body: { token } });
    applySharedResponse(data);
    activeHouseholdId = data.household.id;
    viewMode = 'shared';
    pendingInviteToken = '';
    get('invite-token').value = '';
    get('accept-invite-details').open = false;
    get('transfer-confirm-box').hidden = true;
    persistViewMode();
    const url = new URL(window.location.href);
    url.searchParams.delete('invite');
    window.history.replaceState(null, '', `${url.pathname}${url.search}${url.hash || '#household-section'}`);
    fillSettings(sharedState);
    render();
    renderHouseholdPanel();
    startSharedPolling();
    setHouseholdStatus(`Joined “${data.household.name}”. New expenses are attributed to ${currentUser.name}.`);
  } catch (error) {
    showInviteError(error.message);
  }
});

get('invite-token').addEventListener('input', hideInviteError);
get('auth-form').addEventListener('input', hideAuthError);

get('transfer-local').addEventListener('click', () => {
  if (!activeHouseholdId || !householdInfo) return;
  setHouseholdError('');
  get('transfer-confirm-box').hidden = false;
  get('transfer-confirm').focus();
});

get('transfer-cancel').addEventListener('click', () => {
  get('transfer-confirm-box').hidden = true;
});

get('transfer-confirm').addEventListener('click', async () => {
  if (!activeHouseholdId || !householdInfo) return;
  setHouseholdError('');
  try {
    const data = await api(`/api/households/${encodeURIComponent(activeHouseholdId)}/import`, {
      method: 'POST',
      body: {
        confirm: true,
        state: {
          limitsConfigured: state.limitsConfigured === true,
          limits: state.limits,
          goal: state.goal,
          entries: state.entries,
        },
      },
    });
    applySharedResponse(data);
    get('transfer-confirm-box').hidden = true;
    viewMode = 'shared';
    persistViewMode();
    fillSettings(sharedState);
    render();
    renderHouseholdPanel();
    startSharedPolling();
    const parts = [];
    if (data.budgetImported) parts.push('monthly limits and goal');
    parts.push(`${data.importedEntries} expense${data.importedEntries === 1 ? '' : 's'}`);
    if (data.skippedEntries > 0) parts.push(`${data.skippedEntries} already present`);
    setHouseholdStatus(`Copied ${parts.join(', ')} to ${data.household.name}. This device’s ledger is unchanged.`);
  } catch (error) {
    setHouseholdError(error.message);
  }
});

get('household-select').addEventListener('change', async event => {
  const value = event.target.value;
  if (value === 'local') await switchView('local');
  else await switchView('shared', value);
});

/* ---------- Return-to-app detection ---------- */

document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    stopCamera();
    if (handoff?.stage === 'opening' && !handoff.sample) {
      leftPage = true;
      clearHandoffTimer();
    }
  } else if (handoff?.stage === 'opening' && !handoff.sample && leftPage) {
    showReturned();
    persistHandoff();
  }
  if (!document.hidden && sharedEnabled && viewMode === 'shared') refreshShared();
});

window.addEventListener('pagehide', () => {
  if (handoff?.stage === 'opening' && !handoff.sample) {
    leftPage = true;
    clearHandoffTimer();
  }
});

window.addEventListener('pageshow', event => {
  if (event.persisted && handoff?.stage === 'opening' && !handoff.sample) {
    showReturned();
    persistHandoff();
  }
});

window.addEventListener('blur', () => {
  if (handoff?.stage !== 'opening' || handoff.sample) return;
  if (blurTimer) clearTimeout(blurTimer);
  blurTimer = setTimeout(() => {
    blurTimer = undefined;
    if (handoff?.stage === 'opening' && !handoff.sample) {
      leftPage = true;
      if (handoffTimer) {
        clearTimeout(handoffTimer);
        handoffTimer = undefined;
      }
    }
  }, 1500);
});

window.addEventListener('focus', () => {
  if (blurTimer) {
    clearTimeout(blurTimer);
    blurTimer = undefined;
  }
  if (handoff?.stage === 'opening' && !handoff.sample && leftPage) {
    showReturned();
    persistHandoff();
  }
  if (sharedEnabled && viewMode === 'shared') refreshShared();
});

/* ---------- Screen navigation ---------- */

const screens = ['home-section', 'budget-section', 'checkout-section', 'activity-section', 'household-section', 'goal-section'];

function renderScreen() {
  const hash = window.location.hash.slice(1);
  const active = hash === 'log-expense' ? 'activity-section'
    : screens.includes(hash) ? hash : 'home-section';

  for (const id of screens) get(id).hidden = id !== active;
  for (const link of document.querySelectorAll('.app-nav a')) {
    if (link.hash === `#${active}`) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }

  if (active !== 'checkout-section') stopCamera();
  if (hash === 'log-expense') {
    leaveSample();
    get('log-expense').open = true;
  }
  if (active === 'household-section') renderHouseholdPanel();
}

window.addEventListener('hashchange', renderScreen);

/* ---------- Boot ---------- */

const urlParams = new URLSearchParams(window.location.search);
pendingInviteToken = urlParams.get('invite') || '';
if (pendingInviteToken && !window.location.hash) {
  window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}#household-section`);
}

render();

storedPending = loadPending();
if (storedPending && !window.location.hash) {
  window.history.replaceState(null, '', '#checkout-section');
}
renderScreen();
renderHouseholdPanel();
if (storedPending) {
  handoff = {
    purchase: storedPending.purchase,
    sample: false,
    stage: 'returned',
    restored: true,
    startedAt: storedPending.startedAt,
    householdId: storedPending.householdId ?? null,
    handoffResult: buildHandoff(storedPending.purchase.upi, storedPending.purchase.amount),
  };
  purchase = storedPending.purchase;
  showReturned();
  persistHandoff();
  get('status').textContent = 'Pending payment restored after reload. Payment is not verified.';
} else {
  showScanStart();
}
if (loadWarning) get('status').textContent = loadWarning;
if (sharedEnabled) initShared();
