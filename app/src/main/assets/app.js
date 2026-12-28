import * as C from './calculator.js';
import * as Y from './sync.js';

const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const money = C.formatCents;
const dateFmt = (iso, o) => new Date(C.toDay(iso) * 86400000).toLocaleDateString('en-US', { ...o, timeZone: 'UTC' });
const fmtShort = (iso) => dateFmt(iso, { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });
const fmtLong = (iso) => dateFmt(iso, { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' });
const fmtStamp = (iso) => new Date(iso).toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' });

// S.data is the ledger record exactly as stored; S.raw is the text last read from or written to localStorage.
const S = { data: null, raw: null, today: null, month: null, tab: 'calendar', settings: false, scroll: {}, res: null, fatal: null,
  net: null, probe: null, sync: { busy: false, serving: false, msg: null }, probing: false, probeTimer: 0, probeGen: 0, pairDlg: null, diagOpen: false };
const zone = () => (S.data && S.data.settings ? S.data.settings.zone : C.DEFAULT_ZONE);
const canEdit = () => !S.data.readOnly;
const dlg = $('#dlg');
const host = window.AndroidHost; // WebKit message listener injected by the Android wrapper; absent in a browser
let lastRole = '';
function announceRole() { // Kotlin only announces the role to the other phone while pairing; it never decides anything from it
  const r = S.data && S.data.readOnly ? 'viewer' : 'admin';
  if (host && r !== lastRole) { lastRole = r; host.postMessage(JSON.stringify({ action: 'role', role: r })); }
}

// ---------- storage helpers: one record, one setItem per save ----------
function readStore() {
  try { return { raw: localStorage.getItem(C.KEY) }; } catch (e) { return { access: e.message }; }
}
function loadStore() {
  const r = readStore();
  S.data = C.emptyLedger(); S.fatal = null; S.raw = null;
  if (r.access) { S.fatal = { msg: 'This device is blocking local storage (' + r.access + ').', raw: null }; return; }
  S.raw = r.raw;
  if (r.raw === null) return; // first launch: setup
  const p = C.parseRecord(r.raw);
  if (p.error) S.fatal = { msg: p.error, raw: r.raw }; else S.data = p.ledger;
}
function persist(next) { // throws on any problem and leaves both storage and S.data untouched
  const cur = readStore();
  if (cur.access) throw new Error('Storage is not available: ' + cur.access);
  if (cur.raw !== S.raw) throw new Error('The saved data changed in another window. Reload the app, then try again.');
  const text = JSON.stringify(next);
  if (C.recordTooLarge(text)) throw new Error('The ledger has grown too large to save and back up.');
  localStorage.setItem(C.KEY, text);
  S.raw = text; S.data = next;
  announceRole();
}
function commit(next) { // every committed change to shared data is exactly one new revision; an unchanged save is not a change
  const cur = S.data, changed = !cur.settings || C.canonical(next) !== C.canonical(cur);
  persist({ ...next, updatedAt: changed ? new Date().toISOString() : cur.updatedAt,
    sync: changed ? { ledgerId: cur.sync.ledgerId || C.newId(window.crypto), revision: cur.sync.revision + 1 } : cur.sync });
  render();
}
function ensureLedger() { // the editing phone names the shared ledger once (legacy data gets its identity here); idempotent
  const d = S.data;
  if (S.fatal || !d.settings || d.readOnly || d.sync.ledgerId) return;
  try { persist({ ...d, sync: { ledgerId: C.newId(window.crypto), revision: d.sync.revision + 1 } }); } catch (e) { /* tried again at the next edit or sync */ }
}
const saveError = (e) => `Could not save: ${e.message} Your entry is still here. Retry, or export a backup first.`;

// ---------- state ----------
function refreshToday() {
  const t = C.todayIn(zone(), new Date());
  if (t === S.today) return;
  S.today = t;
  if (!S.month) S.month = t.slice(0, 7);
  render();
}
function toast(msg) {
  const t = $('#toast');
  t.textContent = msg; t.className = 'show';
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => { t.className = ''; }, 6000);
}
function openDlg(html) { dlg.innerHTML = html; if (!dlg.open) dlg.showModal(); }
function closeDlg() { if (dlg.open) dlg.close(); dlg.innerHTML = ''; }

// ---------- shared views ----------
function covText(r) {
  return (r.paidThrough ? 'Paid until ' + fmtShort(r.paidThrough) : 'No fully paid days yet') +
    ' · due through today ' + money(r.due) + ' · leftover ' + money(r.remainder);
}
function summary(r) { // the same block heads both tabs
  const s = S.data.settings;
  return `<section class="summary" aria-label="Coverage summary">
    <p class="lead">${r.paidThrough ? `Paid until <b>${esc(fmtShort(r.paidThrough))}</b> (inclusive)` : '<b>No fully paid days yet</b>'}</p>
    ${r.due > 0
      ? `<p class="due">Amount due through today <b>${money(r.due)}</b></p>
         <p>Applied toward next unpaid day <b>${money(r.remainder)}</b></p>`
      : `<p>Leftover balance <b>${money(r.remainder)}</b></p>`}
    ${S.today < s.start ? `<p><small>Tracking starts ${esc(fmtShort(s.start))}.</small></p>` : ''}
  </section>`;
}
const LOCK_ICON = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/></svg>';
const roTag = () => (canEdit() ? '' : '<p class="ro-tag" role="status">' + LOCK_ICON + 'Read-only</p>'); // small marker; the Settings switch changes it

const futureWarning = () => (S.data.payments.some((p) => p.date > S.today) // saved data is never changed; the form still blocks new future dates
  ? '<p class="banner" role="status"><b>Check payment dates.</b> A saved payment is dated in the future and already counts toward coverage. Edit it in Balance if that is wrong.</p>' : '');

// ---------- setup ----------
function setupView() {
  return `<h1>Daycare tracker</h1>
    <p>Every weekday from the first day you choose counts as a ${money(C.RATE)} billable day, unless you skip it. Closures and absences cost nothing.</p>
    <form data-submit="setup" data-live="setup" novalidate>
      <label for="s-start">First day to track</label>
      <input id="s-start" type="date" name="start" value="${S.today}" min="${C.MIN_START}" max="${C.MAX_START}" required>
      <label for="s-open">Existing credit in USD (optional)</label>
      <input id="s-open" name="opening" inputmode="decimal" autocomplete="off" placeholder="0.00">
      <p><small>For credit you already hold. If you owe money, pick the earliest unpaid date and enter any partial credit here. Do not re-enter payments already counted in this credit.</small></p>
      <p class="err" role="alert"></p>
      <div class="btns"><button class="primary" type="submit">Start tracking on ${esc(fmtShort(S.today))}</button></div>
    </form>`;
}
function parseOpening(text) {
  if (/^\s*\$?\s*(0*\.?0*)?\s*$/.test(text)) return { cents: 0 };
  return C.parseCents(text);
}
function submitSetup(f) {
  const start = f.start.value, op = parseOpening(f.opening.value), err = f.querySelector('.err');
  if (!C.validDate(start) || start < C.MIN_START || start > C.MAX_START) { err.textContent = 'Choose a valid start date between 2000 and 2100.'; return; }
  if (op.error) { err.textContent = op.error; return; }
  const next = { ...C.emptyLedger(), settings: { start, openingCents: op.cents, zone: C.DEFAULT_ZONE } };
  try { C.compute(next, S.today); commit(next); } catch (e) { err.textContent = saveError(e); }
}

// ---------- calendar ----------
const statusMap = () => Object.fromEntries(Object.entries(S.data.overrides).map(([d, v]) => [d, v.status]));
function dayStatus(iso, ov = statusMap()) {
  const s = S.data.settings, st = ov[iso];
  if (iso < s.start) return { key: 'before', text: 'before tracking starts', sym: '' };
  if (st === 'skipped') return { key: 'skipped', text: "didn't come, costs nothing", sym: '–' };
  if (st === 'closed') return { key: 'closed', text: 'daycare closed, costs nothing', sym: '–' };
  if (!C.isBillable(iso, ov)) return { key: 'off', text: 'weekend, no care', sym: '' };
  if (C.isFunded(iso, s.start, S.res, ov)) return { key: 'funded', text: 'billable and fully paid', sym: '✓' };
  if (iso <= S.today) return { key: 'due', text: 'billable, payment due', sym: '!' };
  return { key: 'plain', text: 'billable, not yet paid', sym: '' };
}
function calView() {
  const [y, m] = S.month.split('-').map(Number), ov = statusMap();
  const first = `${S.month}-01`, offset = (C.toDay(first) + 3) % 7;
  const dim = C.toDay(m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, '0')}-01`) - C.toDay(first);
  let cells = '<div class="blank"></div>'.repeat(offset);
  for (let n = 1; n <= dim; n++) {
    const iso = `${S.month}-${String(n).padStart(2, '0')}`, st = dayStatus(iso, ov), o = S.data.overrides[iso], note = !!(o && o.note);
    const label = `${fmtLong(iso)}, ${st.text}${iso === S.today ? ', today' : ''}${note ? ', has note' : ', no note'}`;
    cells += `<button class="day ${st.key}${(C.toDay(iso) + 3) % 7 > 4 ? ' wkend' : ''}${iso === S.today ? ' today' : ''}" data-act="day" data-date="${iso}" aria-label="${esc(label)}" ${st.key === 'before' ? 'disabled' : ''}>
      <span>${n}</span><span class="sym" aria-hidden="true">${st.sym}${note ? '✎' : ''}</span></button>`;
  }
  const dows = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].map((d) => `<div class="dow">${d}</div>`).join('');
  return `${summary(S.res)}
    <div class="cal-head">
      <button data-act="prev" aria-label="Previous month">‹</button>
      <h1 aria-live="polite">${esc(dateFmt(first, { month: 'long', year: 'numeric' }))}</h1>
      <button data-act="next" aria-label="Next month">›</button>
      <button data-act="todayBtn">Today</button>
    </div>
    <div class="grid" role="group" aria-label="Month calendar">${dows}${cells}</div>
    <ul class="legend"><li>✓ paid</li><li>! due</li><li>– skipped or closed</li><li>✎ note</li><li>Gray: weekend, closed</li><li>Outline: today</li></ul>`;
}
function shiftMonth(delta) {
  const [y, m] = S.month.split('-').map(Number), t = y * 12 + (m - 1) + delta;
  S.month = `${Math.floor(t / 12)}-${String((t % 12) + 1).padStart(2, '0')}`;
  render();
}

const STATUS_LABELS = [['skipped', "Didn't come"], ['closed', 'Daycare closed'], ['billable', 'Billable'], ['default', 'Use usual schedule']];
function dayDialog(iso) {
  const o = S.data.overrides[iso] || { status: 'default', note: '' }, st = dayStatus(iso), ro = !canEdit();
  openDlg(`<h2>${esc(fmtLong(iso))}</h2>
    <p>Status: <b>${esc(st.text)}</b></p>
    <form data-submit="day" data-date="${iso}" novalidate>
      <fieldset ${ro ? 'disabled' : ''}><legend>This day</legend>
        ${STATUS_LABELS.map(([k, t]) => `<label><input type="radio" name="status" value="${k}" ${o.status === k ? 'checked' : ''}> ${t}</label>`).join('')}
      </fieldset>
      <label for="d-note">Note (optional)</label>
      <textarea id="d-note" name="note" rows="3" maxlength="${C.MAX_NOTE}" ${ro ? 'readonly' : ''}>${esc(o.note)}</textarea>
      ${ro ? '<p class="muted">This phone is read-only.</p>' : ''}
      <p class="err" role="alert"></p>
      <div class="btns"><button type="button" data-act="closeDlg">${ro ? 'Close' : 'Cancel'}</button>${ro ? '' : '<button class="primary" type="submit" name="save">Save</button>'}</div>
    </form>`);
}
function submitDay(f) {
  const iso = f.dataset.date, status = f.status.value, note = f.note.value.trim(), err = f.querySelector('.err');
  if (f.save.disabled) return;
  const overrides = { ...S.data.overrides };
  if (status === 'default' && !note) delete overrides[iso]; else overrides[iso] = { status, note }; // replaces the prior choice
  f.save.disabled = true;
  try { const next = { ...S.data, overrides }; C.compute(next, S.today); commit(next); closeDlg(); }
  catch (e) { f.save.disabled = false; err.textContent = saveError(e); }
}

// ---------- balance ----------
const sortedPayments = () => [...S.data.payments].sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : a.createdAt < b.createdAt ? 1 : -1));
function balView() {
  const r = S.res, rw = canEdit();
  const list = sortedPayments().map((p) => `<li class="pay"><div><b class="amt">${money(p.cents)}</b> <span>${esc(fmtShort(p.date))}</span>${p.note ? `<br><small>${esc(p.note)}</small>` : ''}</div>
    ${rw ? `<div class="acts"><button data-act="editPay" data-id="${esc(p.id)}" aria-label="Edit payment of ${money(p.cents)} on ${esc(fmtShort(p.date))}">Edit</button>
    <button class="danger" data-act="delPay" data-id="${esc(p.id)}" aria-label="Delete payment of ${money(p.cents)} on ${esc(fmtShort(p.date))}">Delete</button></div>` : ''}</li>`).join('');
  return `<div class="bar"><h1>Balance</h1><button class="icon" data-act="settings" aria-label="Settings">⚙</button></div>
    ${summary(r)}
    <h2>Payments</h2>
    ${rw ? '<button class="primary" data-act="addPay">Add payment</button>' : ''}
    ${list ? `<ul class="plain">${list}</ul>` : '<p class="muted">No cash payments recorded yet.</p>'}`;
}
function settingsView() {
  const s = S.data.settings, rw = canEdit();
  return `<div class="bar"><button data-act="closeSettings">‹ Back</button><h1>Settings</h1></div>
    <button class="switch-row" role="switch" aria-checked="${rw}" data-act="toggleWriter"><span>Allow editing on this phone</span><i class="track" aria-hidden="true"></i></button>
    <h2>Tracking</h2>
    <dl class="kv">
      <dt>Tracking start date</dt><dd>${esc(fmtShort(s.start))}</dd>
      <dt>Opening credit</dt><dd>${money(s.openingCents)}</dd>
      <dt>Daily rate</dt><dd>${money(C.RATE)}</dd>
    </dl>
    ${rw ? '<button data-act="editSetup">Correct setup</button>' : ''}
    ${syncView()}
    ${backupView()}
    <p><small>Daycare 1.2 · data stays on your two phones.</small></p>`;
}

// ---------- payments ----------
function payDialog(p) {
  openDlg(`<h2>${p ? 'Edit payment' : 'Add payment'}</h2>
    <form data-submit="pay" data-id="${p ? esc(p.id) : ''}" novalidate>
      <label for="p-date">Date received</label>
      <input id="p-date" type="date" name="date" value="${p ? p.date : S.today}" min="${C.MIN_START}" max="${S.today}" required>
      <label for="p-amt">Amount (USD)</label>
      <input id="p-amt" name="amount" inputmode="decimal" autocomplete="off" placeholder="47.00" value="${p ? C.editCents(p.cents) : ''}">
      <label for="p-note">Note (optional)</label>
      <input id="p-note" name="note" maxlength="${C.MAX_NOTE}" value="${esc(p ? p.note : '')}">
      <p class="err" role="alert"></p>
      <div class="btns"><button type="button" data-act="closeDlg">Cancel</button><button class="primary" type="submit" name="save">Save</button></div>
    </form>`);
}
function submitPay(f) {
  const err = f.querySelector('.err'), btn = f.save, id = f.dataset.id, date = f.date.value, amt = C.parseCents(f.amount.value);
  const note = f.note.value.trim();
  if (btn.disabled) return; // no repeated saves
  const bad = (m) => { err.textContent = m; };
  if (!C.validDate(date) || date < C.MIN_START) return bad('Enter a valid date.');
  if (date > S.today) return bad('Payments cannot be dated in the future.');
  if (amt.error) return bad(amt.error);
  const key = date + '|' + amt.cents;
  const dup = S.data.payments.some((p) => p.id !== id && p.date === date && p.cents === amt.cents);
  if (dup && f.dataset.warned !== key) {
    f.dataset.warned = key;
    btn.textContent = 'Save anyway';
    return bad(`A payment of ${money(amt.cents)} on ${fmtShort(date)} already exists. Save again to confirm a second one.`);
  }
  btn.disabled = true;
  try {
    const old = S.data.payments.find((p) => p.id === id);
    const rec = { id: old ? old.id : C.newId(window.crypto), date, cents: amt.cents, note, createdAt: old ? old.createdAt : new Date().toISOString() };
    const payments = old ? S.data.payments.map((p) => (p.id === id ? rec : p)) : [...S.data.payments, rec];
    const next = { ...S.data, payments };
    C.compute(next, S.today);
    commit(next);
    closeDlg();
    toast('Payment saved. Synchronize the other phone when convenient.');
  } catch (e) {
    btn.disabled = false;
    bad(e.code === 'range' ? e.message : saveError(e));
  }
}
function delDialog(id) {
  const p = S.data.payments.find((x) => x.id === id);
  if (!p) return;
  openDlg(`<h2>Delete payment?</h2><p>${money(p.cents)} on ${esc(fmtShort(p.date))}${p.note ? ' (' + esc(p.note) + ')' : ''} will be removed and coverage recalculated.</p>
    <p class="err" role="alert"></p>
    <div class="btns"><button data-act="closeDlg">Cancel</button><button class="danger" data-act="confirmDel" data-id="${esc(id)}">Delete</button></div>`);
}
function confirmDel(id) {
  try { commit({ ...S.data, payments: S.data.payments.filter((p) => p.id !== id) }); closeDlg(); toast('Payment deleted'); }
  catch (e) { dlg.querySelector('.err').textContent = saveError(e); }
}

// ---------- setup correction with preview ----------
function setupEditDialog() {
  const s = S.data.settings;
  openDlg(`<h2>Correct setup</h2>
    <form data-submit="setupEdit" data-live="setupEdit" novalidate>
      <label for="e-start">First day tracked</label>
      <input id="e-start" type="date" name="start" value="${s.start}" min="${C.MIN_START}" max="${C.MAX_START}" required>
      <label for="e-open">Opening credit (USD)</label>
      <input id="e-open" name="opening" inputmode="decimal" autocomplete="off" value="${C.editCents(s.openingCents)}">
      <p><small>Payments and day exceptions are kept. Exceptions before the start date are ignored.</small></p>
      <div class="preview" aria-live="polite"></div>
      <p class="err" role="alert"></p>
      <div class="btns"><button type="button" data-act="closeDlg">Cancel</button><button class="primary" type="submit" name="apply">Apply change</button></div>
    </form>`);
  previewSetup(dlg.querySelector('form'));
}
function readSetup(f) {
  const start = f.start.value, op = parseOpening(f.opening.value);
  if (!C.validDate(start) || start < C.MIN_START || start > C.MAX_START) return { error: 'Choose a valid start date between 2000 and 2100.' };
  if (op.error) return { error: op.error };
  return { settings: { start, openingCents: op.cents, zone: S.data.settings.zone } };
}
function previewSetup(f) {
  const box = f.querySelector('.preview'), r = readSetup(f);
  f.apply.disabled = !!r.error;
  if (r.error) { box.innerHTML = ''; f.querySelector('.err').textContent = r.error; return; }
  f.querySelector('.err').textContent = '';
  try {
    const after = C.compute(S.data, S.today, r.settings);
    box.innerHTML = `<p><b>Now:</b> ${esc(covText(S.res))}</p><p><b>After:</b> ${esc(covText(after))}</p>`;
  } catch (e) { f.apply.disabled = true; box.innerHTML = ''; f.querySelector('.err').textContent = e.message; }
}
function submitSetupEdit(f) {
  const r = readSetup(f), err = f.querySelector('.err');
  if (r.error) { err.textContent = r.error; return; }
  try { const next = { ...S.data, settings: r.settings }; C.compute(next, S.today); commit(next); closeDlg(); toast('Setup updated'); }
  catch (e) { err.textContent = saveError(e); }
}

// ---------- two-phone transfer ----------
const noHost = new URLSearchParams(location.search).has('nohost'); // set by the Android wrapper when file transfer is unsupported
const net = !!host && !noHost; // Wi-Fi sync rides on the same narrow message channel
const noTransfer = () => { toast('This Android System WebView cannot transfer files. Update Android System WebView and reopen the app.'); };
function saveText(name, text) {
  if (noHost) { noTransfer(); return; }
  if (host) { host.postMessage(JSON.stringify({ action: 'export', name, text })); return; }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
  a.download = name; document.body.appendChild(a); a.click(); a.remove();
  toast('File exported');
}
function doExport() { closeDlg(); exportCurrent(); }
function exportCurrent() { // does not touch dialogs, so a pending restore preview stays open
  if (S.fatal) { if (S.fatal.raw !== null) saveText('daycare-raw-data.json', S.fatal.raw); return; }
  const now = new Date().toISOString();
  saveText(`daycare-${now.slice(0, 10)}.daycare.json`, JSON.stringify(C.makeSnapshot(S.data, now)));
}

function pickFile() { if (noHost) { noTransfer(); return; } if (host) host.postMessage(JSON.stringify({ action: 'import' })); else $('#file').click(); }
if (host) {
  host.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.type === 'exported') toast(m.ok ? 'Snapshot saved' : m.error === 'cancel' ? 'Export cancelled' : 'Export failed: ' + m.error);
    if (m.type === 'imported') onFileText(m.text, m.error);
    netEvent(m);
  };
}
function onFileText(text, err) {
  if (err) { if (err !== 'cancel') importError(err); return; }
  const r = C.parseSnapshot(text);
  if (r.error) importError(r.error); else importPreview(r);
}
function importError(msg) {
  openDlg(`<h2>Cannot restore</h2><p class="err">${esc(msg)}</p><p>Nothing was changed.</p><div class="btns"><button class="primary" data-act="closeDlg">OK</button></div>`);
}
function compareTable(cur, inc, incLabel) { // this phone against the incoming ledger
  const row = (label, f) => `<tr><th scope="row">${label}</th><td>${cur ? f(cur, S.today) : '—'}</td><td>${f(inc, C.todayIn(inc.settings.zone))}</td></tr>`;
  return `<table><thead><tr><th></th><th>This phone</th><th>${incLabel}</th></tr></thead><tbody>
      ${row('Start date', (d) => esc(fmtShort(d.settings.start)))}
      ${row('Payments', (d) => d.payments.length)}
      ${row('Cash paid', (d) => money(C.sumCents(d.payments)))}
      ${row('Opening credit', (d) => money(d.settings.openingCents))}
      ${row('Day exceptions', (d) => Object.keys(d.overrides).length)}
      ${row('Paid until', (d, t) => { const c = C.compute(d, t); return c.paidThrough ? esc(fmtShort(c.paidThrough)) : 'None'; })}
      ${row('Due today', (d, t) => money(C.compute(d, t).due))}
    </tbody></table>`;
}
let pending = null;
function importPreview(r) {
  pending = r;
  const cur = S.data.settings ? S.data : null;
  const older = cur && cur.updatedAt && C.isOlder(r.exportedAt, cur.updatedAt);
  openDlg(`<h2>Replace ledger?</h2>
    <p>Snapshot taken <b>${esc(fmtStamp(r.exportedAt))}</b>.</p>
    ${older ? '<p class="err" role="alert">This snapshot is older than the latest change on this phone. Importing will discard newer entries.</p>' : ''}
    ${S.fatal ? '<p class="err" role="alert">The data currently on this phone is unreadable. Export it first if you may need it.</p>' : ''}
    ${compareTable(cur, r.ledger, 'Snapshot')}
    <p>Everything on this phone is <b>replaced</b>, never merged. A recovery copy of the current data is kept. This phone becomes read-only afterward.</p>
    <p class="err" role="alert"></p>
    <div class="btns">${cur || (S.fatal && S.fatal.raw !== null) ? '<button data-act="exportFirst">Export current data first</button>' : ''}
      <button data-act="closeDlg">Cancel</button><button class="danger" data-act="confirmImport">Replace ledger</button></div>`);
}
function confirmImport() {
  if (!pending) return;
  let prev = null;
  try {
    const sync = C.restoredSync(S.data.sync, pending.ledger.sync, canEdit() && !!S.data.settings); // an editing phone never rolls its ledger back
    prev = localStorage.getItem(RECOVERY);
    if (S.raw !== null) localStorage.setItem(RECOVERY, S.raw); // the data being replaced stays recoverable
    persist({ ...pending.ledger, sync }); // same single-write path; readOnly is set locally, never imported
    S.fatal = null; S.tab = 'balance'; setSettings(false);
    S.today = C.todayIn(zone(), new Date()); S.month = S.today.slice(0, 7); // the new ledger may use another time zone
    pending = null;
    closeDlg(); render(); toast('Ledger replaced. This phone is read-only.');
  } catch (e) {
    try { if (prev === null) localStorage.removeItem(RECOVERY); else localStorage.setItem(RECOVERY, prev); } catch (x) { /* storage is failing entirely */ }
    dlg.querySelector('.err').textContent = 'Could not restore, old data kept: ' + e.message;
  }
}
function setRole(readOnly) {
  try { persist({ ...S.data, readOnly }); closeDlg(); render(); }
  catch (e) { toast(e.message); }
}
function toggleWriter() { // turning editing off is immediate; turning it on asks first
  if (canEdit()) { setRole(true); return; }
  openDlg(`<h2>Enable editing on this phone?</h2><p>Make sure the other phone is in read-only mode to avoid conflicting changes.</p>
    <div class="btns"><button data-act="closeDlg">Cancel</button><button class="primary" data-act="enableWriter">Enable</button></div>`);
}

// ---------- Wi-Fi synchronization: sync.js holds the protocol; WifiSync.kt holds discovery, TLS, trust and the pairing dialogue ----------
const RECOVERY = 'daycare.recovery'; // the previous record, kept whenever a sync or an import replaces this phone's data
const ERR = {
  timeout: 'The other phone did not respond. Try again.', closed: 'The connection was interrupted. Try again.',
  unavailable: 'Could not reach the other phone.', unreachable: 'Could not reach the other phone. Both phones need the same Wi-Fi and the app open.',
  noPeer: 'The other phone was not found on this Wi-Fi. Open the app on both phones.', noWifi: 'Wi-Fi is not connected.',
  untrusted: 'The other phone\'s identity changed. Use Repair connection.',
  rejected: 'The other phone does not recognise this phone. Use Repair connection.',
  notPaired: 'The other phone has not approved this pairing. Use Repair connection.',
  repair: 'The other phone is pairing again. Compare the code on both phones.',
  tls: 'The secure connection failed. See Connection diagnostics.', io: 'The connection failed. See Connection diagnostics.',
  denied: 'Android blocked this app from using the local network. Open app settings and allow it.',
  pairRefused: 'The other phone is not open for pairing. Press Pair device on both phones.',
  peerNewer: 'Update DayCare on this phone to synchronize.', peerOlder: 'Update DayCare on the other phone to synchronize.',
  roles: 'One phone must be the editing phone and the other read-only.',
  bothAdmin: 'Both phones have editing enabled. Turn off editing on the phone that should receive updates.',
  bothViewer: 'Both phones are read-only. Turn on editing on the phone that manages the records.',
  busy: 'The other phone is busy. Try again.',
  invalid: 'The other phone sent data that failed validation. Nothing was changed.', storage: 'Could not save the update. Existing data is unchanged.',
  stale: 'Data changed during synchronization. Try again.', declined: 'Cancelled.', unready: 'The editing phone has no data to share yet.',
  // pairing outcomes reported by the Android side
  CLOSED: 'The connection was interrupted before pairing finished. Try again.', STORAGE: 'This phone could not save the pairing. Nothing was changed.',
  DECLINED_REMOTE: 'The other phone declined the pairing.', PROTOCOL: 'The other phone sent something unexpected. Try again.',
  PEER_NEWER: 'Update DayCare on this phone to pair.', PEER_OLDER: 'Update DayCare on the other phone to pair.', NOT_PENDING: 'The other phone has not approved this pairing. Use Repair connection.',
};
const REPLACE_WHY = {
  adopt: 'This phone joins the editing phone\'s ledger.',
  otherLedger: 'This phone holds a different ledger than the editing phone.',
  ahead: 'This phone has newer data than the editing phone.',
  diverged: 'The two phones disagree about the saved history.',
};
const errText = (code) => ERR[code] || 'Synchronization failed. Try again.';
const post = (o) => host.postMessage(JSON.stringify(o));
const diagLog = (msg) => { if (net) post({ action: 'log', msg }); };
const roleName = (r) => (r === 'admin' ? 'Main phone' : r === 'viewer' ? 'Second phone' : '');
const chans = new Map(), opening = new Map();
let connSeq = 0;
const PROBE_MS = 6000; // while Settings is open, one small authenticated ping to the paired phone this often

function note(text, err = false) { // short feedback in Settings, or a toast when Settings is not on screen
  S.sync.msg = text ? { text, err } : null;
  if (text && !S.settings) toast(text);
  if (text && !err) setTimeout(() => { if (S.sync.msg && S.sync.msg.text === text) { S.sync.msg = null; if (S.settings) render(); } }, 4000); // success is shown briefly
  if (S.settings) render();
}
function openChannel(sid) {
  const ch = Y.makeChannel((frame) => post({ action: 'send', sid, frame }), () => { chans.delete(sid); post({ action: 'close', sid }); });
  chans.set(sid, ch);
  return ch;
}
function connect(spec) { // resolves once Kotlin has authenticated the peer: { ch, m }; a pairing has no channel, its dialogue runs in Kotlin
  const sid = 'c' + (++connSeq);
  return new Promise((res, rej) => {
    const timer = setTimeout(() => { opening.delete(sid); post({ action: 'close', sid }); rej(new Y.SyncError('unavailable')); }, 15000);
    opening.set(sid, {
      res: (m) => { clearTimeout(timer); res(spec.target === 'pair' ? { m } : { ch: openChannel(sid), m }); },
      rej: (code) => { clearTimeout(timer); rej(new Y.SyncError(code)); },
    });
    post({ action: 'connect', sid, ...spec });
  });
}
function netEvent(m) {
  if (!net || typeof m.type !== 'string') return;
  const sid = typeof m.sid === 'string' ? m.sid : '';
  if (m.type === 'net') { if (S.net && S.net.pairState !== m.pairState && S.sync.msg && !S.sync.msg.err) S.sync.msg = null; S.net = m; if (S.settings) { probeTrusted(true); render(); } }
  else if (m.type === 'open' || m.type === 'openFail') {
    const o = opening.get(sid);
    opening.delete(sid);
    if (o) { if (m.type === 'open') o.res(m); else o.rej(typeof m.error === 'string' ? m.error : 'unavailable'); }
    else if (m.type === 'open') post({ action: 'close', sid }); // nobody is waiting for it any more
  } else if (m.type === 'incoming') incoming(m);
  else if (m.type === 'frame') { const ch = chans.get(sid); if (ch) ch.push(m.frame); }
  else if (m.type === 'closed') { const ch = chans.get(sid); chans.delete(sid); if (ch) ch.end(/^[A-Za-z]{1,20}$/.test(m.reason) ? m.reason : 'closed'); }
  else if (m.type === 'pair') pairEvent(m);
}
function setSettings(on) {
  S.settings = on;
  clearInterval(S.probeTimer); S.probeTimer = 0; S.probeGen++; S.probing = false; // a ping still in flight belongs to the earlier visit and is dropped
  if (on) { S.scroll['pane-settings'] = 0; S.probe = null; S.probeTimer = setInterval(() => probeTrusted(), PROBE_MS); } else endPairDlg();
  if (net) post({ action: 'net', ui: on }); // discovery and pairing run only while Settings is on screen
  render();
  if (on) probeTrusted();
}

// A dialog that answers a promise: replace and forget confirmations.
let asking = null;
function ask(html, ms, onEnd) { // onEnd(cancel) lets the caller cancel this dialog, and only this one
  if (dlg.open) return Promise.resolve(false); // never replace a dialog the person is using
  return new Promise((res) => {
    const a = { res, timer: setTimeout(() => answer(false), ms) };
    asking = a;
    if (onEnd) onEnd(() => { if (asking === a) answer(false); });
    openDlg(html);
  });
}
function answer(v) {
  const a = asking;
  if (!a) return;
  asking = null; clearTimeout(a.timer); a.res(v); closeDlg();
}
dlg.addEventListener('close', () => {
  if (dlg.open) return; // a late event from the dialog just closed must not end the one just opened
  if (asking) answer(false);
  const p = S.pairDlg; // dismissing the code dialog (Back) before approving declines the pairing; after approving it only hides the waiting note
  if (p && !p.waiting) { S.pairDlg = null; post({ action: 'approve', sid: p.sid, ok: false }); }
});

const syncEnv = {
  local: async () => ({ role: canEdit() ? 'admin' : 'viewer', name: S.net ? S.net.name : 'This phone', model: S.net ? S.net.model : '', ledger: S.data, raw: S.raw }),
  shareable: async () => { ensureLedger(); if (!S.data.sync.ledgerId) throw new Y.SyncError('storage'); return S.data; },
  claim: () => { if (S.sync.serving || S.sync.busy) return false; S.sync.serving = true; if (S.settings) render(); return true; }, release: () => { S.sync.serving = false; if (S.settings) render(); },
  confirm: async (parsed, relation, ch) => ask(
    '<h2>Replace this phone\'s data?</h2>' + compareTable(S.data, parsed.ledger, 'Editing phone') +
    '<p>' + (REPLACE_WHY[relation] || REPLACE_WHY.adopt) + ' A recovery copy of the current data is kept.</p><div class="btns"><button data-act="askNo">Cancel</button><button class="danger" data-act="askYes">Replace</button></div>', Y.T.confirm, (cancel) => { ch.onEnd = cancel; }),
  apply(parsed, me) { // read-only phone only: one coherent write, the previous record kept as a recovery copy
    if (S.raw !== me.raw) throw new Y.SyncError('stale');
    if (!S.data.readOnly) throw new Y.SyncError('roles');
    let prev = null;
    try {
      prev = localStorage.getItem(RECOVERY);
      if (S.raw !== null) localStorage.setItem(RECOVERY, S.raw);
      persist({ ...parsed.ledger, readOnly: true });
    } catch (e) {
      try { if (prev === null) localStorage.removeItem(RECOVERY); else localStorage.setItem(RECOVERY, prev); } catch (x) { /* the older copy may be lost only if storage is failing entirely */ }
      throw new Y.SyncError('storage', e.message);
    }
    S.today = C.todayIn(zone(), new Date());
    render();
  },
};

// ---- pairing: the dialogue and its trust live in Kotlin; the page shows the code, relays the person's decision and shows the result ----
function pairEvent(m) {
  if (m.phase === 'confirm') {
    if (asking) answer(false);
    S.pairDlg = { sid: m.sid, name: String(m.name || 'the other phone'), peerRole: m.role || '', sas: String(m.sas || '') };
    pairDialog();
  } else if (m.phase === 'waiting') {
    if (S.pairDlg && S.pairDlg.sid === m.sid) pairWaiting();
  } else { // paired | pending | failed
    endPairDlg(m.sid);
    const mine = canEdit() ? 'admin' : 'viewer';
    if (m.phase === 'paired') {
      applyPairRole();
      toast('Paired with ' + m.name + '.');
      const mine2 = canEdit() ? 'admin' : 'viewer';
      if (m.role && m.role === mine2) note(errText(mine2 === 'admin' ? 'bothAdmin' : 'bothViewer'), true);
    } else if (m.phase === 'pending') note('Waiting for ' + (m.name || 'the other phone') + ' to confirm. Keep Settings open on both phones.');
    else { S.pairRole = null; if (m.error !== 'DECLINED_LOCAL') note(errText(m.error), true); }
  }
}
function pairDialog() {
  const p = S.pairDlg, mine = canEdit() ? 'admin' : 'viewer';
  const radio = (v, t, d) => '<label><input type="radio" name="prole" value="' + v + '"' + (v === mine && v !== p.peerRole ? ' checked' : '') + '> ' + t + ' <small>' + d + '</small></label>';
  openDlg('<h2>Pair with ' + esc(p.name) + '?</h2><p>Both phones must show this code:</p><p class="sas">' + esc(p.sas.replace(/(.{4})(?=.)/g, '$1 ')) + '</p>' +
    '<fieldset><legend>This phone is the</legend>' + radio('admin', 'Main phone', 'manages daycare records') + radio('viewer', 'Second phone', 'receives read-only updates') + '</fieldset>' +
    '<p class="muted" id="prole-msg"></p><div class="btns"><button data-act="pairNo">Cancel</button><button class="primary" data-act="pairYes" disabled>Codes match</button></div>');
  pairRoleCheck();
}
function pairRoleCheck() {
  const p = S.pairDlg;
  if (!p || p.waiting) return;
  const sel = dlg.querySelector('input[name=prole]:checked');
  p.role = sel ? sel.value : '';
  const clash = !sel || (!!p.peerRole && sel.value === p.peerRole);
  dlg.querySelector('[data-act=pairYes]').disabled = clash;
  dlg.querySelector('#prole-msg').textContent = !sel ? 'Choose what this phone is.' : clash ? p.name + ' is also the ' + roleName(p.peerRole) + '. One phone must be the Main phone and the other the Second phone.'
    : p.peerRole ? p.name + ' is the ' + roleName(p.peerRole) + '.' : '';
}
dlg.addEventListener('change', (e) => { if (S.pairDlg && e.target.name === 'prole') pairRoleCheck(); });
function pairYes() {
  const p = S.pairDlg;
  if (!p || !p.role || p.waiting) return;
  S.pairRole = p.role; // applied only when the pairing completes: a failed or declined pairing changes nothing
  p.waiting = true;
  post({ action: 'approve', sid: p.sid, ok: true, role: p.role });
  pairWaiting();
}
function applyPairRole() { // the role the person chose in the pairing dialogue, with the code in front of them
  const want = S.pairRole; S.pairRole = null;
  if (want && want !== (canEdit() ? 'admin' : 'viewer')) { try { persist({ ...S.data, readOnly: want === 'viewer' }); render(); } catch (e) { toast(e.message); } }
}
function pairWaiting() {
  const p = S.pairDlg;
  if (!p) return;
  p.waiting = true;
  openDlg('<h2>Waiting for ' + esc(p.name) + '</h2><p>This phone is approved. Confirm the same code on ' + esc(p.name) + '. Keep both phones on this screen.</p><div class="btns"><button data-act="pairCancel">Cancel pairing</button></div>');
}
function pairNo() { S.pairRole = null; const p = S.pairDlg; if (p) post({ action: 'approve', sid: p.sid, ok: false }); S.pairDlg = null; closeDlg(); }
function pairCancel() { S.pairRole = null; post({ action: 'cancelPair' }); S.pairDlg = null; closeDlg(); }
function endPairDlg(sid) { if (S.pairDlg && (!sid || S.pairDlg.sid === sid)) { S.pairDlg = null; closeDlg(); } }

async function incoming(m) { // the paired phone connected to this one: a status ping, or a transfer (its hello, or its intro followed by our pull)
  const ch = openChannel(m.sid);
  try {
    const r = await Y.serve(ch, syncEnv);
    if (r.result !== 'ping') done(r.result, r.reason);
  } catch (e) { if (e.transfer) { diagLog('transfer ended: ' + e.code); note(errText(e.code), true); } }
  finally { ch.close(); }
}
function done(result, reason) {
  if (result === 'updated' || result === 'served' || result === 'same') {
    post({ action: 'synced' });
    note(result === 'same' ? 'Up to date' : 'Synchronization successful');
  } else note(errText(result === 'rejected' ? reason : result), true);
}

async function runSync() { // Synchronize, from either phone: one connection; the editing phone announces itself and serves, the read-only phone pulls
  if (S.sync.busy || S.sync.serving) return;
  S.sync.busy = true; S.sync.msg = null; render();
  let ch;
  try {
    ({ ch } = await connect({ target: 'trusted' }));
    const r = await (canEdit() ? Y.announce(ch, syncEnv) : Y.pull(ch, syncEnv));
    diagLog('sync finished: ' + r.result);
    done(r.result, r.reason);
  } catch (e) { diagLog('sync failed: ' + e.code); note(errText(e.code), true); }
  finally { S.sync.busy = false; if (ch) ch.close(); render(); }
}
async function pairWith(key) {
  if (S.sync.busy) return;
  S.sync.busy = true; S.sync.msg = null; render();
  try { await connect({ target: 'pair', key }); } // the code dialog appears when Kotlin has the other phone's hello
  catch (e) { note(errText(e.code), true); }
  finally { S.sync.busy = false; render(); }
}
async function probeTrusted(ifNeeded = false) { // is the paired phone really there, and compatible? (pinned TLS handshake plus a ping)
  const n = S.net;
  if (!(n && n.wifi && n.trusted)) { S.probe = null; S.probeGen++; S.probing = false; return; } // the phone is gone: a ping still in flight is stale
  const old = S.probe;
  const pairing = S.pairDlg || n.pairState === 'CONNECTING' || n.pairState === 'AWAITING_USER_CONFIRMATION';
  if (S.probing || pairing || S.sync.busy || S.sync.serving || (ifNeeded && old && old.ok)) return; // never during a pairing or a transfer
  S.probing = true;
  const gen = S.probeGen;
  let ch;
  try {
    ({ ch } = await connect({ target: 'trusted' }));
    if (gen !== S.probeGen || S.sync.busy || S.sync.serving) return; // Settings closed or a transfer began meanwhile: no ping
    const info = await Y.probe(ch);
    if (gen !== S.probeGen) return;
    if (!old || !old.ok) diagLog('paired phone online, role ' + info.role);
    S.probe = { ok: true, fails: 0, info };
    post({ action: 'peer', name: info.name, model: info.model }); // the paired phone's current name, kept for when it is offline; an answered ping also proves it trusts this phone
  } catch (e) {
    if (gen !== S.probeGen) return;
    const fails = (old ? old.fails : 0) + 1; // one lost ping is not enough to call the phone offline
    if (!old || old.err !== e.code) diagLog('probe failed: ' + e.code);
    if (S.sync.msg && !S.sync.msg.err) S.sync.msg = null; // a success note must not hide a problem found since
    S.probe = { ok: !!(old && old.ok) && fails < 2, fails, info: old && old.info, err: e.code, reject: ['rejected', 'notPaired', 'untrusted'].includes(e.code) };
  } finally { if (gen === S.probeGen) S.probing = false; if (ch) ch.close(); if (S.settings) render(); }
}

function syncState() { // what Settings shows; one place so every state is explicit
  const n = S.net, mine = canEdit() ? 'admin' : 'viewer';
  const me = { online: !!(n && n.wifi), model: n ? n.model : '', name: n ? n.name : 'This phone' };
  let you = { online: false, known: false, model: 'Second phone', name: '' }, note = '', can = false, pair = null, repair = false, cancel = false;
  if (n && !n.wifi) note = 'Wi-Fi not connected';
  if (n && n.trusted) {
    you = { online: false, known: true, model: n.trusted.model || '', name: n.trusted.name };
    const pr = S.probe;
    if (n.wifi && pr && pr.ok) {
      you.online = true;
      you.name = pr.info.name; you.model = pr.info.model || you.model; // what the phone itself just said
      if (pr.info.compat) note = errText(pr.info.compat);
      else if (pr.info.role === mine) note = errText(mine === 'admin' ? 'bothAdmin' : 'bothViewer');
      else can = true;
    } else if (n.wifi) { // a blocked network is certain at once; other failures need a repeat
      if (n.remote === 'rejected' || (pr && pr.reject)) { note = errText(pr && pr.err === 'untrusted' ? 'untrusted' : 'rejected'); repair = true; }
      else if (pr && pr.err && (pr.fails >= 2 || pr.err === 'denied')) { note = errText(pr.err); repair = pr.fails >= 4; }
    }
  } else if (n && n.wifi) {
    const near = n.peers.filter((x) => !x.trusted); // Kotlin lists other phones only while both people have opened pairing
    if (n.pairState === 'PAIRING_PENDING') { note = 'Waiting for ' + (n.pendingName || 'the other phone') + ' to confirm. Open Settings on that phone.'; cancel = true; }
    else if (!n.pairing) note = 'Not paired';
    else if (!near.length) note = 'Open for 60 seconds. Press Pair device on the other phone too.';
    else { you = { online: true, known: true, model: near[0].model || '', name: near[0].name }; pair = near; }
  }
  return { me, you, note, can: can && !S.sync.busy && !S.sync.serving, pair, repair, cancel, canOpen: !!(n && n.wifi && !n.trusted && !n.pairing) };
}
const PHONE_ICON = '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 12a8 8 0 0 1 13.7-5.7L20 8.5M20 4v4.5h-4.5M20 12a8 8 0 0 1-13.7 5.7L4 15.5M4 20v-4.5h4.5"/></svg>';
function phoneArt(p, who) { // a CSS smartphone: filled teal screen and a green dot when online, outline only when offline
  const label = who + ': ' + (p.online ? 'online' : p.known ? 'offline' : 'not connected');
  return '<div class="phone' + (p.online ? ' on' : '') + '" role="img" aria-label="' + esc(label) + '"><span class="cam"></span><div class="screen">' +
    '<span class="live"></span><span class="off">' + (p.known ? 'Offline' : 'Not connected') + '</span></div></div>';
}
function diagText() { // plain text, no keys, no fingerprints, no addresses, no ledger data
  const n = S.net || {}, d = n.diag || {}, pr = S.probe;
  const state = { confirmed: 'Confirmed by the other phone', rejected: 'Refused by the other phone', unknown: 'Unknown (not yet confirmed)', none: 'Not applicable' };
  return ['Wi-Fi: ' + (n.wifi ? 'Available' : 'Not available'),
    'Local network permission: ' + (d.target >= 37 ? 'Required (app targets API ' + d.target + ')' : 'Not required (app targets API ' + d.target + ', Android ' + d.sdk + ')'),
    'Registration: ' + (d.registration || 'unknown') + '; discovery: ' + (d.discovery || 'unknown'),
    'Phones seen: ' + ((n.peers || []).map((p) => p.name).join(', ') || 'none'),
    'Local trust: ' + (n.trusted ? 'Trusted (' + n.trusted.name + ')' : n.pendingName ? 'Approved here, waiting for ' + n.pendingName : 'Missing'),
    'Remote trust: ' + (state[n.remote] || state.unknown),
    'Pairing state: ' + (n.pairState || 'unknown'),
    'Roles: this phone is the ' + roleName(canEdit() ? 'admin' : 'viewer') + (pr && pr.info ? '; the other phone is the ' + roleName(pr.info.role) : ''),
    'Last error: ' + (d.lastError || (pr && pr.err) || 'none'), '', 'Recent events:', ...(d.lines || [])].join('\n');
}
function copyDiag() {
  const text = diagText(), ok = () => toast('Diagnostics copied');
  const fallback = () => { const t = document.createElement('textarea'); t.value = text; document.body.appendChild(t); t.select(); try { document.execCommand('copy'); ok(); } catch (e) { toast('Could not copy'); } t.remove(); };
  if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).then(ok, fallback); else fallback();
}
function diagView() {
  const n = S.net;
  return '<details id="diag"' + (S.diagOpen ? ' open' : '') + '><summary>Connection diagnostics</summary><pre class="diag">' + esc(diagText()) + '</pre>' +
    (n && n.addr ? '<p><small>This phone: ' + esc(n.addr) + '</small></p>' : '') +
    '<div class="btns start"><button data-act="copyDiag">Copy diagnostics</button><button data-act="enterAddr">Enter address</button>' +
    ((S.sync.msg ? S.sync.msg.text : syncState().note) === errText('denied') ? '<button data-act="appSettings">Open app settings</button>' : '') + '</div></details>';
}
function syncView() {
  if (!net) return '';
  const st = syncState(), sy = S.sync, n = S.net, m = sy.msg, { me, you } = st, working = sy.busy || sy.serving;
  const line = (c, t) => '<div class="' + c + '">' + (t ? esc(t) : '') + '</div>';
  const mine = me.model && me.model !== me.name;
  const yours = you.model && you.model !== you.name;
  return '<h2>Synchronization</h2><div class="phones">' +
    phoneArt(me, 'This phone') + phoneArt(you, 'Second phone') +
    line('model', mine || !me.name ? me.model : me.name) + line('model', yours || !you.name ? you.model : you.name) +
    line('pname', mine ? me.name : '') + line('pname', yours ? you.name : '') +
    '<div class="act"><button class="small" data-act="renameDev">Rename</button></div><div></div></div>' +
    '<button class="primary syncbtn" data-act="syncNow"' + (st.can ? '' : ' disabled') + (working ? ' aria-busy="true"' : '') + '>' +
    (working ? '<span class="spin" aria-hidden="true"></span>Synchronizing...' : PHONE_ICON + 'Synchronize') + '</button>' +
    '<p class="status' + (m && m.err ? ' err' : '') + '" role="status">' + esc(m ? m.text : st.note) + '</p>' +
    (st.canOpen ? '<div class="btns start"><button data-act="pairOpen"' + (working ? ' disabled' : '') + '>Pair device</button></div>' : '') +
    (st.pair ? '<div class="btns start">' + st.pair.map((p) => '<button data-act="pairPeer" data-key="' + esc(p.key) + '"' + (sy.busy ? ' disabled' : '') + '>Pair ' + esc(p.name) + '</button>').join('') + '</div>' : '') +
    (st.cancel ? '<div class="btns start"><button data-act="cancelPairing">Cancel pairing</button></div>' : '') +
    (n && n.last ? '<p><small>Last synchronized ' + esc(fmtStamp(new Date(n.last).toISOString())) + '</small></p>' : '') +
    (st.repair ? '<div class="btns start"><button class="primary" data-act="repairConn">Repair connection</button></div>' : '') +
    (n && n.trusted ? '<div class="btns start"><button class="danger" data-act="forgetPeer">Forget trusted device</button></div>' : '') +
    diagView();
}
function backupView() { // file export and import work without the other phone, and without Wi-Fi
  return '<h2>Backup</h2><div class="btns start"><button data-act="doExport">Export ledger</button><button data-act="restore">Import ledger</button></div>' +
    '<p><small>Works without the other phone. Importing asks first and keeps a recovery copy.</small></p>';
}
function renameDev() {
  openDlg('<h2>Rename this phone</h2><form data-submit="rename" novalidate><label for="dev-name">Name shown to the other phone</label>' +
    '<input id="dev-name" name="name" maxlength="30" autocomplete="off" value="' + esc(S.net ? S.net.name : '') + '">' +
    '<div class="btns"><button type="button" data-act="closeDlg">Cancel</button><button class="primary" type="submit">Save</button></div></form>');
}
function submitRename(f) {
  const name = f.name.value.replace(/[\u0000-\u001f]/g, '').trim().slice(0, 30);
  if (!name) return;
  post({ action: 'rename', name });
  closeDlg();
}
function enterAddr() { // fallback when automatic discovery fails: the other phone's address and port are shown in its diagnostics
  openDlg('<h2>Enter the other phone\'s address</h2><form data-submit="addr" novalidate><p><small>Shown under Connection diagnostics on the other phone. Only addresses on your own network are accepted, and the phone is still verified by its certificate.</small></p>' +
    '<label for="a-host">Address</label><input id="a-host" name="host" inputmode="decimal" autocomplete="off" placeholder="192.168.1.20">' +
    '<label for="a-port">Port</label><input id="a-port" name="port" inputmode="numeric" autocomplete="off" placeholder="40213">' +
    '<div class="btns"><button type="button" data-act="closeDlg">Cancel</button><button class="primary" type="submit">Use address</button></div></form>');
}
function submitAddr(f) { post({ action: 'addr', host: f.host.value.trim(), port: Number(f.port.value) || 0 }); closeDlg(); toast('Address saved'); }
async function forgetPeer() {
  if (await ask('<h2>Forget ' + esc(S.net && S.net.trusted ? S.net.trusted.name : 'this device') + '?</h2><p>Synchronization stops until the phones are paired again. No records change.</p>' +
    '<div class="btns"><button data-act="askNo">Cancel</button><button class="danger" data-act="askYes">Forget</button></div>', 60000)) { S.probe = null; S.probeGen++; S.probing = false; post({ action: 'forget' }); }
}
async function repairConn() { // forget the pairing on this phone only, then open pairing: the ledger is never touched
  const nm = S.net && S.net.trusted ? S.net.trusted.name : 'the other phone';
  if (await ask('<h2>Repair connection?</h2><p>This phone forgets its pairing with ' + esc(nm) + ' and opens pairing for 60 seconds. Then press Pair device on ' + esc(nm) + ' and compare the code again. No records change.</p>' +
    '<div class="btns"><button data-act="askNo">Cancel</button><button class="primary" data-act="askYes">Repair</button></div>', 60000)) {
    S.probe = null; S.probeGen++; S.probing = false;
    post({ action: 'forget' }); post({ action: 'pairwin' });
    note('Press Pair device on ' + nm + ' now.');
  }
}
// ---------- render and events ----------
function render() {
  const root = $('#app');
  root.querySelectorAll('.pane').forEach((p) => { S.scroll[p.id] = p.scrollTop; }); // each screen keeps its scroll position
  root.className = '';
  if (S.fatal) {
    root.innerHTML = `<h1>Saved data cannot be used</h1><p class="err">${esc(S.fatal.msg)}</p>
      <p>Nothing was changed or deleted. ${S.fatal.raw !== null ? 'Export the raw data to keep a copy, then restore a snapshot file or update the app.' : 'Allow storage for this app, then reopen it.'}</p>
      <div class="btns start">${S.fatal.raw !== null ? '<button data-act="doExport">Export raw data</button>' : ''}<button data-act="restore">Restore from file</button></div>`;
    return;
  }
  if (!S.data.settings) { root.innerHTML = setupView(); return; }
  try { S.res = C.compute(S.data, S.today); } catch (e) { root.innerHTML = `<p class="err">${esc(e.message)}</p>`; return; }
  const tab = (id, label) => `<button role="tab" data-act="tab" data-tab="${id}" aria-selected="${S.tab === id}">${label}</button>`;
  root.className = 'shell';
  if (S.settings) {
    root.innerHTML = `${roTag()}<section class="pane full" id="pane-settings" aria-label="Settings">${settingsView()}</section>`;
  } else root.innerHTML = `${roTag()}${futureWarning()}<div class="pager" data-tab="${S.tab}"><div class="track">
    <section class="pane" id="pane-calendar" aria-label="Calendar">${calView()}</section>
    <section class="pane" id="pane-balance" aria-label="Balance">${balView()}</section></div></div>
    <nav class="tabs" role="tablist" aria-label="Sections">${tab('calendar', 'Calendar')}${tab('balance', 'Balance')}</nav>`;
  root.querySelectorAll('.pane').forEach((p) => { p.scrollTop = S.scroll[p.id] || 0; });
}

const acts = {
  tab: (el) => go(el.dataset.tab),
  prev: () => shiftMonth(-1), next: () => shiftMonth(1),
  todayBtn: () => { S.month = S.today.slice(0, 7); render(); },
  day: (el) => dayDialog(el.dataset.date),
  closeDlg,
  addPay: () => payDialog(null),
  editPay: (el) => payDialog(S.data.payments.find((p) => p.id === el.dataset.id)),
  delPay: (el) => delDialog(el.dataset.id), confirmDel: (el) => confirmDel(el.dataset.id),
  settings: () => setSettings(true), closeSettings: () => setSettings(false),
  editSetup: setupEditDialog,
  doExport, restore: pickFile, // the Backup section of Settings, and the unreadable-data screen
  exportFirst: exportCurrent,
  confirmImport, toggleWriter,
  enableWriter: () => setRole(false),
  syncNow: () => runSync(), pairOpen: () => post({ action: 'pairwin' }), pairPeer: (el) => pairWith(el.dataset.key), renameDev, forgetPeer, repairConn,
  pairYes, pairNo, pairCancel, cancelPairing: () => post({ action: 'cancelPair' }), copyDiag, enterAddr, appSettings: () => post({ action: 'appSettings' }),
  askYes: () => answer(true), askNo: () => answer(false),
};
const submits = { setup: submitSetup, day: submitDay, pay: submitPay, setupEdit: submitSetupEdit, rename: submitRename, addr: submitAddr };
document.addEventListener('click', (e) => {
  const el = e.target.closest('[data-act]');
  if (!el || el.disabled) return;
  const fn = acts[el.dataset.act];
  if (fn) fn(el);
});
// ---------- tab pager: both screens sit side by side on one track that follows the finger ----------
// Finger left→right reveals Calendar, right→left reveals Balance. Only transform changes while moving; nothing re-renders.
const pagerEls = () => { const pager = $('.pager'); return pager && { pager, track: pager.firstElementChild }; };
const syncTabs = () => document.querySelectorAll('nav.tabs [role=tab]').forEach((b) => b.setAttribute('aria-selected', String(b.dataset.tab === S.tab)));
let settleTimer = 0;
function endMove(pager) {
  clearTimeout(settleTimer);
  pager.classList.remove('animating', 'moving');
  pager.firstElementChild.style.transform = ''; // the data-tab rule now gives the same resting position
}
function go(tab) { // used by the tab buttons, the back button and the end of a swipe
  const p = pagerEls();
  if (!p) { S.tab = tab; render(); return; }
  if (tab === S.tab && !p.pager.classList.contains('moving')) return;
  S.tab = tab;
  syncTabs();
  p.pager.classList.add('moving', 'animating');
  p.pager.dataset.tab = tab;
  p.track.style.transform = tab === 'balance' ? 'translateX(-50%)' : 'translateX(0)';
  clearTimeout(settleTimer);
  settleTimer = setTimeout(() => endMove(p.pager), 450); // fallback if transitionend is missed
}
document.addEventListener('transitionend', (e) => {
  if (e.target.classList.contains('track') && e.propertyName === 'transform') endMove(e.target.parentElement);
});

const EDGE = 28, LOCK = 10; // px: ignore touches that start at the screen edge (Android back gesture) and wait this far before choosing an axis
let drag = null, swipedAt = -1e9;
const abortDrag = (e) => { const d = drag; drag = null; if (d && d.lock) { swipedAt = e.timeStamp; go(S.tab); } };
document.addEventListener('touchstart', (e) => {
  if (e.touches.length > 1) { abortDrag(e); return; }
  const t = e.touches[0], p = pagerEls();
  const ok = p && !dlg.open && !p.pager.classList.contains('animating') && t.clientX > EDGE && t.clientX < innerWidth - EDGE
    && !e.target.closest('input, textarea, select, dialog');
  drag = ok ? { x: t.clientX, y: t.clientY, lock: false, dx: 0, pts: [] } : null;
}, { passive: true });
document.addEventListener('touchmove', (e) => {
  const d = drag, p = pagerEls();
  if (!d || !p) return;
  const t = e.touches[0], dx = t.clientX - d.x, dy = t.clientY - d.y;
  if (!d.lock) {
    if (Math.max(Math.abs(dx), Math.abs(dy)) < LOCK) return;
    if (Math.abs(dx) < 1.5 * Math.abs(dy)) { drag = null; return; } // vertical: leave it to native scrolling
    d.lock = true;
    p.pager.classList.add('moving');
  }
  const bal = S.tab === 'balance', w = p.pager.clientWidth;
  d.dx = dx;
  d.pts.push({ x: t.clientX, t: e.timeStamp });
  d.pts = d.pts.filter((q) => e.timeStamp - q.t < 100);
  const off = (bal ? dx < 0 : dx > 0) ? dx / 4 : Math.max(-w, Math.min(w, dx)); // resist when there is no screen beyond
  p.track.style.transform = `translateX(calc(${bal ? -50 : 0}% + ${off}px))`;
}, { passive: true });
document.addEventListener('touchend', (e) => {
  const d = drag, p = pagerEls();
  drag = null;
  if (!d || !d.lock || !p) return;
  swipedAt = e.timeStamp;
  const first = d.pts[0], last = d.pts[d.pts.length - 1];
  const v = last && last.t > first.t && e.timeStamp - last.t < 100 ? // a finger held still has no fling
    (last.x - first.x) / (last.t - first.t) : 0; // px/ms
  const bal = S.tab === 'balance', toward = bal ? d.dx > 0 : d.dx < 0; // dragged toward the other screen
  const far = Math.abs(d.dx) > p.pager.clientWidth / 3, fling = Math.abs(v) > 0.4 && (v < 0) === (d.dx < 0) && Math.abs(d.dx) > 16;
  go(toward && (far || fling) ? (bal ? 'calendar' : 'balance') : S.tab);
}, { passive: true });
document.addEventListener('touchcancel', abortDrag, { passive: true });
document.addEventListener('click', (e) => { if (e.timeStamp - swipedAt < 150) { e.stopPropagation(); e.preventDefault(); } }, true); // a swipe never taps
document.addEventListener('submit', (e) => {
  e.preventDefault();
  const fn = submits[e.target.dataset.submit];
  if (fn && (canEdit() || ['setup', 'rename', 'addr'].includes(e.target.dataset.submit))) fn(e.target);
});
document.addEventListener('toggle', (e) => { if (e.target.id === 'diag') S.diagOpen = e.target.open; }, true); // <details> does not bubble: remember it across re-renders
document.addEventListener('input', (e) => {
  const f = e.target.form;
  if (!f) return;
  if (f.dataset.live === 'setupEdit') previewSetup(f);
  if (f.dataset.live === 'setup') {
    const d = f.start.value;
    f.querySelector('button[type=submit]').textContent = C.validDate(d) ? 'Start tracking on ' + fmtShort(d) : 'Start tracking';
  }
  if (f.dataset.submit === 'pay') { f.save.textContent = 'Save'; f.dataset.warned = ''; f.querySelector('.err').textContent = ''; }
});
$('#file').addEventListener('change', (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  if (file.size > C.MAX_FILE) { onFileText(null, 'File is too large.'); return; }
  const rd = new FileReader();
  rd.onload = () => onFileText(String(rd.result));
  rd.onerror = () => onFileText(null, 'Could not read the file.');
  rd.readAsText(file);
});
window.daycareBack = () => { // called by the Android wrapper; true when the page used the back press
  if (dlg.open) { closeDlg(); return true; }
  if (S.settings) { setSettings(false); return true; }
  if (S.data.settings && !S.fatal && S.tab !== 'calendar') { go('calendar'); return true; }
  return false;
};
window.addEventListener('app-resume', refreshToday); // dispatched by the Android wrapper
document.addEventListener('visibilitychange', () => { if (!document.hidden) refreshToday(); });
setInterval(refreshToday, 30000); // catches local midnight

// ---------- boot ----------
loadStore();
ensureLedger();
if (net) { post({ action: 'net', ui: false }); announceRole(); }
S.today = C.todayIn(zone(), new Date());
S.month = S.today.slice(0, 7);
render();
