import * as C from './calculator.js';

const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const money = C.formatCents;
const dateFmt = (iso, o) => new Date(C.toDay(iso) * 86400000).toLocaleDateString('en-US', { ...o, timeZone: 'UTC' });
const fmtShort = (iso) => dateFmt(iso, { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });
const fmtLong = (iso) => dateFmt(iso, { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' });
const fmtStamp = (iso) => new Date(iso).toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' });

// S.data is the ledger record exactly as stored; S.raw is the text last read from or written to localStorage.
const S = { data: null, raw: null, today: null, month: null, tab: 'calendar', res: null, fatal: null };
const zone = () => (S.data && S.data.settings ? S.data.settings.zone : C.DEFAULT_ZONE);
const canEdit = () => !S.data.readOnly;
const dlg = $('#dlg');
const host = window.AndroidHost; // WebKit message listener injected by the Android wrapper; absent in a browser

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
}
function commit(next) { persist({ ...next, updatedAt: new Date().toISOString() }); render(); }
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
      : `<p>Leftover balance <b>${money(r.remainder)}</b><br><small>after reserving all fully covered days</small></p>`}
    ${S.today < s.start ? `<p><small>Tracking starts ${esc(fmtShort(s.start))}.</small></p>` : ''}
  </section>`;
}
const banner = () => (canEdit() ? '' :
  `<p class="banner" role="status"><b>Read-only copy.</b> ${S.data.updatedAt ? 'Snapshot from ' + esc(fmtStamp(S.data.updatedAt)) + '. ' : ''}Enable editing in Balance only if this phone is the writer.</p>`);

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
    </form>
    <h2>Already tracking on another phone?</h2>
    <button data-act="restore">Restore from file instead</button>`;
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
    cells += `<button class="day ${st.key}${iso === S.today ? ' today' : ''}" data-act="day" data-date="${iso}" aria-label="${esc(label)}" ${st.key === 'before' ? 'disabled' : ''}>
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
    <ul class="legend"><li>✓ paid</li><li>! due</li><li>– skipped or closed</li><li>✎ note</li><li>Shaded: weekend off</li><li>Outline: today</li></ul>`;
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
  const s = S.data.settings, r = S.res, rw = canEdit();
  const list = sortedPayments().map((p) => `<li class="pay"><div><b class="amt">${money(p.cents)}</b> <span>${esc(fmtShort(p.date))}</span>${p.note ? `<br><small>${esc(p.note)}</small>` : ''}</div>
    ${rw ? `<div class="acts"><button data-act="editPay" data-id="${esc(p.id)}" aria-label="Edit payment of ${money(p.cents)} on ${esc(fmtShort(p.date))}">Edit</button>
    <button class="danger" data-act="delPay" data-id="${esc(p.id)}" aria-label="Delete payment of ${money(p.cents)} on ${esc(fmtShort(p.date))}">Delete</button></div>` : ''}</li>`).join('');
  return `${summary(r)}
    <p>Total cash paid: <b>${money(C.sumCents(S.data.payments))}</b>${s.openingCents ? `<br>Opening credit: <b>${money(s.openingCents)}</b> <small>(separate from cash history)</small>` : ''}</p>
    <h2>Payments</h2>
    ${rw ? '<button class="primary" data-act="addPay">Add payment</button>' : ''}
    ${list ? `<ul class="plain">${list}</ul>` : '<p class="muted">No cash payments recorded yet.</p>'}
    <h2>Setup</h2>
    <p>Tracking since <b>${esc(fmtShort(s.start))}</b> at ${money(C.RATE)} per billable day. Weekdays only; closures and absences cost zero. Time zone: ${esc(s.zone)}.</p>
    ${rw ? '<button data-act="editSetup">Correct setup</button>' : ''}
    <h2>Backup and two phones</h2>
    <p>Uninstalling the app or clearing its data erases the ledger. Export a snapshot after payments and before updating.</p>
    <p>Only one phone should edit. Transfer the snapshot file by hand (for example with Quick Share). Restoring replaces everything on the receiving phone and makes it read-only.</p>
    <p><b>This phone: ${rw ? 'can edit' : 'read-only'}.</b></p>
    <div class="btns start">
      <button data-act="export">Export snapshot</button>
      <button data-act="restore">Restore from file</button>
      <button data-act="toggleWriter">${rw ? 'Disable editing on this phone' : 'Enable editing on this phone'}</button>
    </div>
    <p><small>Daycare 1.0 · all data stays on this phone.</small></p>`;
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
    toast('Payment saved. Export a backup from Balance when convenient.');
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
function exportWarn() {
  openDlg(`<h2>Export snapshot</h2>
    <p>The file is plain readable text and includes private notes. Share it only on purpose, with the other parent.</p>
    <div class="btns"><button data-act="closeDlg">Cancel</button><button class="primary" data-act="doExport">Choose where to save</button></div>`);
}
const noHost = new URLSearchParams(location.search).has('nohost'); // set by the Android wrapper when file transfer is unsupported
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
let pending = null;
function importPreview(r) {
  pending = r;
  const cur = S.data.settings ? S.data : null, inc = r.ledger;
  const row = (label, f) => `<tr><th scope="row">${label}</th><td>${cur ? f(cur, S.today) : '—'}</td><td>${f(inc, C.todayIn(inc.settings.zone))}</td></tr>`;
  const older = cur && cur.updatedAt && C.isOlder(r.exportedAt, cur.updatedAt);
  openDlg(`<h2>Replace ledger?</h2>
    <p>Snapshot taken <b>${esc(fmtStamp(r.exportedAt))}</b>.</p>
    ${older ? '<p class="err" role="alert">This snapshot is older than the latest change on this phone. Importing will discard newer entries.</p>' : ''}
    ${S.fatal ? '<p class="err" role="alert">The data currently on this phone is unreadable. Export it first if you may need it.</p>' : ''}
    <table><thead><tr><th></th><th>This phone</th><th>Snapshot</th></tr></thead><tbody>
      ${row('Start date', (d) => esc(fmtShort(d.settings.start)))}
      ${row('Payments', (d) => d.payments.length)}
      ${row('Cash paid', (d) => money(C.sumCents(d.payments)))}
      ${row('Opening credit', (d) => money(d.settings.openingCents))}
      ${row('Day exceptions', (d) => Object.keys(d.overrides).length)}
      ${row('Paid until', (d, t) => { const c = C.compute(d, t); return c.paidThrough ? esc(fmtShort(c.paidThrough)) : 'None'; })}
      ${row('Due today', (d, t) => money(C.compute(d, t).due))}
    </tbody></table>
    <p>Everything on this phone is <b>replaced</b>, never merged. This phone becomes read-only afterward.</p>
    <p class="err" role="alert"></p>
    <div class="btns">${cur || (S.fatal && S.fatal.raw !== null) ? '<button data-act="exportFirst">Export current data first</button>' : ''}
      <button data-act="closeDlg">Cancel</button><button class="danger" data-act="confirmImport">Replace ledger</button></div>`);
}
function confirmImport() {
  if (!pending) return;
  try {
    persist(pending.ledger); // same single-write path; readOnly is set locally, never imported
    S.fatal = null; S.tab = 'balance';
    S.today = C.todayIn(zone(), new Date()); S.month = S.today.slice(0, 7); // the new ledger may use another time zone
    pending = null;
    closeDlg(); render(); toast('Ledger replaced. This phone is read-only.');
  } catch (e) {
    dlg.querySelector('.err').textContent = 'Could not restore, old data kept: ' + e.message;
  }
}
function setRole(readOnly) {
  try { persist({ ...S.data, readOnly }); closeDlg(); render(); }
  catch (e) { toast(e.message); }
}
function toggleWriter() {
  if (canEdit()) { setRole(true); return; }
  openDlg(`<h2>Enable editing?</h2><p>Only one phone should edit. Disable editing on the other phone first, and make sure this phone has the latest copy. Edits made here can be erased when another snapshot is restored.</p>
    <div class="btns"><button data-act="closeDlg">Cancel</button><button class="primary" data-act="enableWriter">Enable editing</button></div>`);
}

// ---------- render and events ----------
function render() {
  const root = $('#app');
  const scrolls = [...root.querySelectorAll('.pane')].map((p) => p.scrollTop); // each screen keeps its scroll position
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
  root.innerHTML = `${banner()}${futureWarning()}<div class="pager" data-tab="${S.tab}"><div class="track">
    <section class="pane" id="pane-calendar" aria-label="Calendar">${calView()}</section>
    <section class="pane" id="pane-balance" aria-label="Balance">${balView()}</section></div></div>
    <nav class="tabs" role="tablist" aria-label="Sections">${tab('calendar', 'Calendar')}${tab('balance', 'Balance')}</nav>`;
  root.querySelectorAll('.pane').forEach((p, i) => { p.scrollTop = scrolls[i] || 0; });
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
  editSetup: setupEditDialog,
  export: exportWarn, doExport, restore: pickFile,
  exportFirst: exportCurrent,
  confirmImport, toggleWriter,
  enableWriter: () => setRole(false),
};
const submits = { setup: submitSetup, day: submitDay, pay: submitPay, setupEdit: submitSetupEdit };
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
  if (fn && (canEdit() || e.target.dataset.submit === 'setup')) fn(e.target);
});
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
  if (S.data.settings && !S.fatal && S.tab !== 'calendar') { go('calendar'); return true; }
  return false;
};
window.addEventListener('app-resume', refreshToday); // dispatched by the Android wrapper
document.addEventListener('visibilitychange', () => { if (!document.hidden) refreshToday(); });
setInterval(refreshToday, 30000); // catches local midnight

// ---------- boot ----------
loadStore();
S.today = C.todayIn(zone(), new Date());
S.month = S.today.slice(0, 7);
render();
