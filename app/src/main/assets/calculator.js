// Pure logic shared by the UI and the tests: no DOM and no storage access (app.js owns localStorage).
// Part 1: calculation and money. Part 2: ledger record and snapshot validation.
export const RATE = 4700;
export const MAX_PAYMENT = 10000000; // $100,000.00 per payment or opening credit
export const MAX_TOTAL = 100000000; // $1,000,000.00 across all credit
export const MIN_START = '2000-01-01', MAX_START = '2100-12-31', MAX_DATE = '2200-12-31';
export const STATUSES = ['default', 'skipped', 'closed', 'billable'];
const MS = 86400000;

export const toDay = (iso) => { const [y, m, d] = iso.split('-').map(Number); return Math.round(Date.UTC(y, m - 1, d) / MS); };
export const fromDay = (n) => new Date(n * MS).toISOString().slice(0, 10);
export const validDate = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && fromDay(toDay(s)) === s;
export const isWeekend = (n) => ((((n + 3) % 7) + 7) % 7) >= 5; // epoch day 0 was a Thursday
// Weekdays up to and including epoch day n, counted from a Monday-aligned origin.
const weekdaysUpTo = (n) => { const m = n + 4; return Math.floor(m / 7) * 5 + Math.min(((m % 7) + 7) % 7, 5); };

const rangeError = (msg) => Object.assign(new Error(msg), { code: 'range' });

// Billable-day counter: O(log k) per query for k overrides, regardless of the date range.
function schedule(start, overrides) {
  const s = toDay(start), base = weekdaysUpTo(s - 1), adj = [];
  for (const iso of Object.keys(overrides)) {
    const d = toDay(iso), st = overrides[iso];
    if (d < s) continue; // exceptions before the start are ignored
    const a = st === 'billable' && isWeekend(d) ? 1 : (st === 'skipped' || st === 'closed') && !isWeekend(d) ? -1 : 0;
    if (a) adj.push([d, a]);
  }
  adj.sort((x, y) => x[0] - y[0]);
  const prefix = [0];
  adj.forEach((p, i) => prefix.push(prefix[i] + p[1]));
  const count = (n) => { // billable dates in [start, n]
    if (n < s) return 0;
    let lo = 0, hi = adj.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (adj[mid][0] <= n) lo = mid + 1; else hi = mid; }
    return weekdaysUpTo(n) - base + prefix[lo];
  };
  const nth = (k) => { // date of the k-th billable day, k >= 1
    const max = toDay(MAX_DATE);
    if (count(max) < k) throw rangeError('Paid-through date is beyond the supported range');
    let lo = s, hi = max;
    while (lo < hi) { const mid = Math.floor((lo + hi) / 2); if (count(mid) >= k) hi = mid; else lo = mid + 1; }
    return fromDay(lo);
  };
  return { count, nth };
}

/** The one shared calculation. overrides: { iso: 'skipped'|'closed'|'billable'|'default' }. */
export function calculate({ start, opening, payments, overrides }, today) {
  if (!validDate(start) || start < MIN_START || start > MAX_START) throw rangeError('Start date is out of range');
  if (!Number.isSafeInteger(opening) || opening < 0 || opening > MAX_PAYMENT) throw rangeError('Opening credit is out of range');
  let total = opening;
  for (const p of payments) {
    if (!Number.isSafeInteger(p) || p < 0 || p > MAX_PAYMENT) throw rangeError('Payment is out of range');
    total += p;
    if (total > MAX_TOTAL) throw rangeError('Total credit would exceed ' + formatCents(MAX_TOTAL));
  }
  const sch = schedule(start, overrides);
  const fundedDays = Math.floor(total / RATE);
  const paidThrough = fundedDays === 0 ? null : sch.nth(fundedDays);
  const billableDays = today < start ? 0 : sch.count(toDay(today));
  return { total, fundedDays, remainder: total % RATE, paidThrough, billableDays, due: Math.max(0, billableDays * RATE - total) };
}

export function isBillable(iso, overrides) {
  const st = overrides[iso];
  if (st === 'skipped' || st === 'closed') return false;
  if (st === 'billable') return true;
  return !isWeekend(toDay(iso));
}

export const isFunded = (iso, start, res, overrides) =>
  res.paidThrough !== null && iso >= start && iso <= res.paidThrough && isBillable(iso, overrides);

// ---- money ----
export function formatCents(c) {
  const abs = Math.abs(c), dollars = String(Math.floor(abs / 100)).replace(/\B(?=(\d{3})+$)/g, ',');
  return (c < 0 ? '-' : '') + '$' + dollars + '.' + String(abs % 100).padStart(2, '0');
}
export const editCents = (c) => Math.floor(c / 100) + '.' + String(c % 100).padStart(2, '0');

/** Positive USD with up to two decimals, parsed from digits (no floats). Returns { cents } or { error }. */
export function parseCents(text, max = MAX_PAYMENT) {
  const s = String(text).trim().replace(/^\$\s*/, '');
  if (!s) return { error: 'Enter an amount' };
  const m = /^(\d{1,9})(?:\.(\d{1,2}))?$|^\.(\d{1,2})$/.exec(s);
  if (!m) return { error: 'Use dollars with up to two decimals, e.g. 47.00' };
  const cents = Number(m[1] || 0) * 100 + Number(((m[2] ?? m[3] ?? '') + '00').slice(0, 2));
  if (cents <= 0) return { error: 'Amount must be greater than zero' };
  if (cents > max) return { error: 'Amount is too large (max ' + formatCents(max) + ')' };
  return { cents };
}

// ---------------------------------------------------------------- ledger record and snapshot
export const KEY = 'daycare.ledger';
export const VERSION = 2; // stored record; 2 added `sync` (v1 records migrate on load)
export const SNAPSHOT_VERSION = 2; // snapshot files and the Wi-Fi transfer format; v1 files still import
export const DEFAULT_ZONE = 'America/New_York';
export const MAX_NOTE = 1000;
export const MAX_FILE = 5 * 1024 * 1024; // largest snapshot file accepted
export const MAX_RECORD = 4 * 1024 * 1024; // largest ledger we will save, so its own snapshot always fits in MAX_FILE
export const recordTooLarge = (text) => new TextEncoder().encode(text).length > MAX_RECORD;
const FORMAT = 'daycare-ledger', MAX_ITEMS = 100000;

export const MAX_REVISION = 1000000000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const unlinked = () => ({ ledgerId: null, revision: 0 }); // legacy data and viewers that have not synchronized yet
export const emptyLedger = () => ({ version: VERSION, readOnly: false, updatedAt: null, settings: null, payments: [], overrides: {}, sync: unlinked() });

const validZone = (z) => { try { new Intl.DateTimeFormat('en-US', { timeZone: z }); return typeof z === 'string' && z !== ''; } catch (e) { return false; } };
const isObj = (o) => o !== null && typeof o === 'object' && !Array.isArray(o);
/** True when instant a is earlier than instant b (offsets respected; never compare ISO strings). */
export const isOlder = (a, b) => Date.parse(a) < Date.parse(b);
const validTime = (t) => typeof t === 'string' && !Number.isNaN(Date.parse(t));
const okNote = (n) => typeof n === 'string' && n.length <= MAX_NOTE;

/** Today's civil date in the daycare zone; never shifts when the phone travels. */
export function todayIn(zone, now = new Date()) {
  const p = new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(now);
  const g = (t) => p.find((x) => x.type === t).value;
  return `${g('year')}-${g('month')}-${g('day')}`;
}

/** Inputs for the one calculation shared by both tabs. */
export function calcInput(ledger, settings = ledger.settings) {
  const overrides = {};
  for (const [d, o] of Object.entries(ledger.overrides)) overrides[d] = o.status;
  return { start: settings.start, opening: settings.openingCents, payments: ledger.payments.map((p) => p.cents), overrides };
}
export const compute = (ledger, today, settings = ledger.settings) => calculate(calcInput(ledger, settings), today);
export const sumCents = (payments) => payments.reduce((a, p) => a + p.cents, 0);

// ---- validation shared by stored records and imported snapshots ----
const fail = (error) => ({ error });

function checkSettings(st) {
  if (!isObj(st) || !validDate(st.start) || st.start < MIN_START || st.start > MAX_START) return 'Start date is invalid.';
  if (!Number.isSafeInteger(st.openingCents) || st.openingCents < 0 || st.openingCents > MAX_PAYMENT) return 'Opening credit is invalid.';
  if (!validZone(st.zone)) return 'Time zone is invalid.';
  return null;
}

export function checkSync(y) { // { ledgerId, revision }: shared history identity, never a device secret
  if (!isObj(y) || !Number.isInteger(y.revision) || y.revision < 0 || y.revision > MAX_REVISION) return 'Sync data is invalid.';
  if (y.ledgerId === null) return y.revision === 0 ? null : 'Sync data is inconsistent.';
  return typeof y.ledgerId === 'string' && UUID.test(y.ledgerId) && y.revision >= 1 ? null : 'Sync data is invalid.';
}

function checkPayments(list) {
  if (!Array.isArray(list) || list.length > MAX_ITEMS) return fail('Payments are invalid.');
  const ids = new Set(), out = [];
  for (const p of list) {
    if (!isObj(p) || typeof p.id !== 'string' || !p.id || p.id.length > 64 || ids.has(p.id)) return fail('A payment ID is missing or duplicated.');
    ids.add(p.id);
    if (!validDate(p.date)) return fail('A payment date is invalid.');
    if (!Number.isSafeInteger(p.cents) || p.cents < 1 || p.cents > MAX_PAYMENT) return fail('A payment amount is invalid.');
    if (!okNote(p.note ?? '')) return fail('A payment note is invalid.');
    if (!validTime(p.createdAt)) return fail('A payment creation time is invalid.');
    out.push({ id: p.id, date: p.date, cents: p.cents, note: p.note ?? '', createdAt: p.createdAt });
  }
  return { payments: out };
}

function checkOverride(date, o) {
  if (!validDate(date)) return 'A day exception date is invalid.';
  if (!isObj(o) || !STATUSES.includes(o.status)) return 'A day exception type is invalid.';
  if (!okNote(o.note ?? '')) return 'A day note is invalid.';
  return null;
}

// ---- stored record ----
function migrate(raw) {
  if (!isObj(raw) || !Number.isInteger(raw.version) || raw.version < 1) throw new Error('Saved data is unreadable.');
  if (raw.version > VERSION) throw new Error('Saved data comes from a newer app version.');
  const steps = { 1: (r) => ({ ...r, version: 2, sync: unlinked() }) };
  while (raw.version < VERSION) raw = steps[raw.version](raw);
  return raw;
}

/** Validates stored text. Returns { ledger } or { error }; never modifies storage. */
export function parseRecord(text) {
  let r;
  try { r = migrate(JSON.parse(text)); } catch (e) { return fail(e instanceof SyntaxError ? 'Saved data is not valid JSON.' : e.message); }
  if (typeof r.readOnly !== 'boolean') return fail('Saved role is invalid.');
  if (r.updatedAt !== null && !validTime(r.updatedAt)) return fail('Saved update time is invalid.');
  if (r.settings !== null) { const e = checkSettings(r.settings); if (e) return fail(e); }
  const pay = checkPayments(r.payments);
  if (pay.error) return pay;
  if (!isObj(r.overrides)) return fail('Day exceptions are invalid.');
  if (r.settings === null && (pay.payments.length || Object.keys(r.overrides).length)) return fail('Saved data has entries but no setup.');
  const overrides = {};
  for (const [d, o] of Object.entries(r.overrides)) {
    const e = checkOverride(d, o);
    if (e) return fail(e);
    if (o.status !== 'default' || o.note) overrides[d] = { status: o.status, note: o.note ?? '' }; // default without a note is dropped
  }
  const bad = checkSync(r.sync);
  if (bad) return fail(bad);
  const ledger = { version: VERSION, readOnly: r.readOnly, updatedAt: r.updatedAt, settings: r.settings, payments: pay.payments, overrides, sync: { ledgerId: r.sync.ledgerId, revision: r.sync.revision } };
  if (ledger.settings) { try { compute(ledger, todayIn(ledger.settings.zone)); } catch (e) { return fail(e.message); } }
  return { ledger };
}

// ---- shared business data: the one serialization that is hashed (SHA-256 of its UTF-8 text) to compare phones ----
// {"v":1,"settings":[start,openingCents,zone],"payments":[[id,date,cents,note,createdAt]...sorted by id],"overrides":[[date,status,note]...sorted by date]}
// It excludes the role, updatedAt, sync metadata and every device-local value, so equal content always hashes equally.
export function canonical(ledger) {
  const s = ledger.settings, by = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
  return JSON.stringify({
    v: 1, settings: [s.start, s.openingCents, s.zone],
    payments: [...ledger.payments].sort((a, b) => by(a.id, b.id)).map((p) => [p.id, p.date, p.cents, p.note, p.createdAt]),
    overrides: Object.keys(ledger.overrides).sort(by).map((d) => [d, ledger.overrides[d].status, ledger.overrides[d].note]),
  });
}

/** Sync metadata for a restored file. An editing phone never rolls its own ledger's counter back. */
export function restoredSync(cur, inc, wasEditing) {
  if (!wasEditing || !cur.ledgerId) return { ...inc };
  if (inc.ledgerId === null || inc.ledgerId === cur.ledgerId) return { ledgerId: cur.ledgerId, revision: Math.max(cur.revision, inc.revision) + 1 };
  return { ...inc }; // the user explicitly replaced the ledger with a different one
}

// ---- snapshot ----
export function makeSnapshot(ledger, exportedAt) { // readOnly is a local role and is never exported
  const s = ledger.settings;
  return {
    format: FORMAT, version: SNAPSHOT_VERSION, exportedAt,
    sync: { ledgerId: ledger.sync.ledgerId, revision: ledger.sync.revision },
    settings: { start: s.start, openingCents: s.openingCents, zone: s.zone },
    payments: ledger.payments.map((p) => ({ id: p.id, date: p.date, cents: p.cents, note: p.note, createdAt: p.createdAt })),
    overrides: Object.keys(ledger.overrides).sort().map((d) => ({ date: d, status: ledger.overrides[d].status, note: ledger.overrides[d].note })),
    totals: { payments: ledger.payments.length, paymentCents: sumCents(ledger.payments), overrides: Object.keys(ledger.overrides).length },
  };
}

/** Returns { ledger, exportedAt } (read-only, updatedAt = snapshot time) or { error }. Writes nothing. */
export function parseSnapshot(text, now = new Date()) {
  if (typeof text !== 'string' || text.length > MAX_FILE) return fail('File is too large or unreadable.');
  let s;
  try { s = JSON.parse(text); } catch (e) { return fail('This is not a valid JSON file.'); }
  if (!isObj(s) || s.format !== FORMAT) return fail('This is not a Daycare snapshot.');
  if (!Number.isInteger(s.version) || s.version < 1) return fail('Unknown snapshot version.');
  if (s.version > SNAPSHOT_VERSION) return fail('This snapshot was made by a newer app version. Update the app first.');
  if (!validTime(s.exportedAt)) return fail('Snapshot time is missing or invalid.');
  const sync = s.version === 1 ? unlinked() : s.sync, badSync = checkSync(sync);
  if (badSync) return fail(badSync);
  const bad = checkSettings(s.settings);
  if (bad) return fail(bad);
  const pay = checkPayments(s.payments);
  if (pay.error) return pay;
  if (!Array.isArray(s.overrides) || s.overrides.length > MAX_ITEMS) return fail('Day exceptions are invalid.');
  const overrides = {};
  for (const o of s.overrides) {
    const e = isObj(o) ? checkOverride(o.date, o) : 'A day exception is invalid.';
    if (e) return fail(e);
    if (overrides[o.date]) return fail('A day exception date is duplicated.');
    if (o.status === 'default' && !o.note) return fail('A day exception is empty.');
    overrides[o.date] = { status: o.status, note: o.note ?? '' };
  }
  const t = s.totals;
  if (!isObj(t) || t.payments !== pay.payments.length || t.paymentCents !== sumCents(pay.payments) || t.overrides !== s.overrides.length)
    return fail('Snapshot totals do not match its contents.');
  const { start, openingCents, zone } = s.settings;
  const limit = [todayIn(zone, new Date(s.exportedAt)), todayIn(zone, now)].sort()[0]; // never after the export day or today
  if (pay.payments.some((p) => p.date > limit)) return fail('A payment is dated in the future or after the snapshot was taken.');
  const ledger = { version: VERSION, readOnly: true, updatedAt: s.exportedAt, settings: { start, openingCents, zone }, payments: pay.payments, overrides, sync: { ledgerId: sync.ledgerId, revision: sync.revision } };
  try { compute(ledger, todayIn(zone)); } catch (e) { return fail('Snapshot amounts or dates are outside the supported range.'); }
  return { ledger, exportedAt: s.exportedAt };
}

export function newId(cryptoObj) { // crypto.randomUUID needs a secure context in some WebViews; getRandomValues does not
  const b = new Uint8Array(16);
  cryptoObj.getRandomValues(b);
  b[6] = (b[6] & 0x0f) | 0x40; b[8] = (b[8] & 0x3f) | 0x80;
  const h = Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}
