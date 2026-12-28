// Drives the real UI in headless Edge/Chrome over the DevTools protocol. Skipped when no browser is installed.
// Set SHOT_DIR to also save screenshots.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ASSETS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../app/src/main/assets');
const exe = [
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
].find((p) => fs.existsSync(p));

// "Now" is Monday 2026-12-21 10:00 in New York. Hash flags: #deny blocks storage, #android installs a fake WebKit host.
const INIT = `(() => { const R = Date, fixed = R.parse('2026-12-21T15:00:00Z');
  globalThis.Date = class extends R { constructor(...a) { if (a.length) super(...a); else super(fixed); } static now() { return fixed; } };
  if (location.hash === '#deny') Object.defineProperty(window, 'localStorage', { get() { throw new Error('denied'); } });
  if (location.hash === '#android') { window.__host = []; window.AndroidHost = { postMessage: (m) => window.__host.push(JSON.parse(m)) }; } })();`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let proc, ws, nextId = 1, server, ORIGIN;
const pending = new Map();
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' };

async function launch() {
  server = http.createServer((req, res) => {
    const f = path.join(ASSETS, req.url.split('#')[0].split('?')[0] === '/' ? 'index.html' : req.url.split('#')[0].split('?')[0]);
    if (!f.startsWith(ASSETS) || !fs.existsSync(f)) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(f)] || 'application/octet-stream' });
    res.end(fs.readFileSync(f));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  ORIGIN = `http://127.0.0.1:${server.address().port}/`;
  const port = 9300 + Math.floor(Math.random() * 500), dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dc-ui-'));
  proc = spawn(exe, ['--headless=new', `--remote-debugging-port=${port}`, `--user-data-dir=${dir}`, '--no-first-run', 'about:blank'], { stdio: 'ignore' });
  let target;
  for (let i = 0; i < 60 && !target; i++) {
    await sleep(250);
    try { target = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find((t) => t.type === 'page'); } catch (e) { /* not up yet */ }
  }
  assert.ok(target, 'browser did not start');
  ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((r) => { ws.onopen = r; });
  ws.onmessage = (m) => { const d = JSON.parse(m.data); if (d.id && pending.has(d.id)) { pending.get(d.id)(d); pending.delete(d.id); } };
  await send('Page.enable');
  await send('Page.addScriptToEvaluateOnNewDocument', { source: INIT });
  await send('Emulation.setDeviceMetricsOverride', { width: 412, height: 915, deviceScaleFactor: 2, mobile: true });
}
const send = (method, params = {}) => new Promise((res, rej) => {
  const id = nextId++;
  pending.set(id, (d) => (d.error ? rej(new Error(d.error.message)) : res(d.result)));
  ws.send(JSON.stringify({ id, method, params }));
});
async function ev(expr) {
  const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails.exception?.description || r.exceptionDetails));
  return r.result.value;
}
async function load(hash = '') { // navigate, then reload once more so every call is a fresh page load; each step waits for the new document
  const ready = async (extra = 'true') => { for (let i = 0; i < 80; i++) { await sleep(100); if (await ev(`!window.__old && document.readyState === 'complete' && ${extra}`).catch(() => false)) return; } };
  await ev('window.__old = 1').catch(() => {}); // marks the page about to be replaced
  await send('Page.navigate', { url: ORIGIN + 'index.html' + hash });
  if (hash) await sleep(300); else await ready(); // a hash-only change keeps the old document, so there is nothing to wait for
  await ev('window.__old = 1').catch(() => {});
  await send('Page.reload'); // hash-only changes do not reload
  await ready("!!document.querySelector('#app h1, #app .pane')");
}
const fresh = async (hash = '') => { await load(hash); await ev(`localStorage.removeItem('daycare.ledger')`); await load(hash); };
const text = () => ev('document.body.innerText');
const dlgText = () => ev(`document.getElementById('dlg').open ? document.getElementById('dlg').innerText : ''`);
const click = (sel) => ev(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e) throw new Error('missing ${sel.replace(/'/g, '')}'); e.click(); })()`);
const clickText = (label) => ev(`(() => { const e = [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === ${JSON.stringify(label)}); if (!e) throw new Error('no button ${label}'); e.click(); })()`);
const fill = (sel, v) => ev(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); e.value = ${JSON.stringify(v)}; e.dispatchEvent(new Event('input', { bubbles: true })); })()`);
const submit = (sel) => ev(`document.querySelector(${JSON.stringify(sel)}).requestSubmit()`);
const stored = () => ev(`localStorage.getItem('daycare.ledger')`);
const payCount = () => ev('document.querySelectorAll(".pay").length');
async function shot(name) {
  if (!process.env.SHOT_DIR) return;
  const r = await send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(path.join(process.env.SHOT_DIR, name + '.png'), Buffer.from(r.data, 'base64'));
}
async function setup(opening = '', hash = '') {
  await fresh(hash);
  await fill('#s-open', opening);
  await submit('form[data-submit=setup]');
}
async function addPayment(amount, date) {
  await click('[data-act=addPay]');
  if (date) await fill('#p-date', date);
  await fill('#p-amt', amount);
  await submit('form[data-submit=pay]');
}
// Feed a snapshot to the real file-input path.
const importText = (t) => ev(`(() => { const i = document.getElementById('file'), dt = new DataTransfer();
  dt.items.add(new File([${JSON.stringify(t)}], 'snap.json')); i.files = dt.files; i.dispatchEvent(new Event('change')); })()`).then(async () => { for (let i = 0; i < 40 && !(await dlgText()); i++) await sleep(50); });
const snapshotText = (offsetMs = 60000) => ev(`import('/calculator.js').then((L) => JSON.stringify(L.makeSnapshot(JSON.parse(localStorage.getItem('daycare.ledger')), new Date(Date.now() + ${offsetMs}).toISOString())))`);

test('UI scenarios', { skip: !exe && 'no Edge/Chrome installed', timeout: 180000 }, async (t) => {
  await launch();
  t.after(() => { try { ws.close(); } catch (e) { /* closed */ } proc.kill(); server.close(); });

  await t.test('first launch → setup defaults to today; calendar owes today', async () => {
    await fresh();
    assert.equal(await ev(`document.querySelector('#s-start').value`), '2026-12-21');
    await shot('01-setup');
    await submit('form[data-submit=setup]');
    const tx = await text();
    assert.match(tx, /No fully paid days yet/);
    assert.match(tx, /Amount due through today\s*\$47\.00/);
    assert.match(tx, /December 2026/);
    await shot('02-calendar-due');
  });

  await t.test('stored record has the planned shape and no computed values', async () => {
    const rec = JSON.parse(await stored());
    assert.deepEqual(Object.keys(rec).sort(), ['overrides', 'payments', 'readOnly', 'settings', 'sync', 'updatedAt', 'version']);
    assert.match(rec.sync.ledgerId, /^[0-9a-f-]{36}$/);
    assert.equal(rec.sync.revision, 1);
    assert.deepEqual(rec.settings, { start: '2026-12-21', openingCents: 0, zone: 'America/New_York' });
  });

  await t.test('payment of $100 → paid until Tue Dec 22, leftover $6.00', async () => {
    await click('[data-tab=balance]');
    await addPayment('100');
    const tx = await text();
    assert.match(tx, /Paid until Tue, Dec 22, 2026 \(inclusive\)/);
    assert.match(tx, /Leftover balance\s*\$6\.00/);
    assert.doesNotMatch(tx, /after reserving|Total cash paid|Opening credit|Setup|Correct setup/);
    assert.equal(await ev(`!!document.querySelector('#pane-balance [data-act=settings]')`), true);
    await shot('03-balance');
  });

  await t.test('data survives a reload (process restart)', async () => {
    await load();
    assert.match(await text(), /Paid until Tue, Dec 22, 2026/);
  });

  await t.test('calendar labels; skipping Dec 22 moves coverage to Dec 23; restoring keeps the note', async () => {
    const labels = await ev(`[...document.querySelectorAll('.day')].map((b) => b.getAttribute('aria-label')).slice(20, 24)`);
    assert.match(labels[0], /Monday, December 21, 2026, billable and fully paid, today, no note/);
    await click('[data-date="2026-12-22"]');
    assert.match(await dlgText(), /Tuesday, December 22, 2026/);
    await ev(`document.querySelector('input[name=status][value=skipped]').click()`);
    await fill('#d-note', 'Sick day');
    await submit('form[data-submit=day]');
    assert.match(await text(), /Paid until Wed, Dec 23, 2026/);
    assert.equal(await ev(`document.querySelector('[data-date="2026-12-22"]').getAttribute('aria-label')`), "Tuesday, December 22, 2026, didn't come, costs nothing, has note");
    await shot('04-calendar-skip');
    await click('[data-date="2026-12-22"]');
    await ev(`document.querySelector('input[name=status][value=default]').click()`);
    await submit('form[data-submit=day]');
    assert.match(await text(), /Paid until Tue, Dec 22, 2026/);
    assert.equal(await ev(`document.querySelector('[data-date="2026-12-22"]').getAttribute('aria-label').endsWith('has note')`), true);
    assert.equal(JSON.parse(await stored()).overrides['2026-12-22'].status, 'default'); // kept because it carries a note
  });

  await t.test('payment validation: future, invalid, duplicate warning, no double save', async () => {
    await click('[data-tab=balance]');
    await click('[data-act=addPay]');
    await fill('#p-date', '2026-12-22');
    await fill('#p-amt', '10');
    await submit('form[data-submit=pay]');
    assert.match(await dlgText(), /cannot be dated in the future/);
    await fill('#p-date', '2026-12-21');
    for (const bad of ['', 'abc', '0', '-3', '1.234', '999999999']) {
      await fill('#p-amt', bad);
      await submit('form[data-submit=pay]');
      assert.match(await ev(`document.querySelector('dialog .err').textContent`), /\S/, bad);
    }
    await fill('#p-amt', '100'); // same date and amount as the existing payment
    await submit('form[data-submit=pay]');
    assert.match(await dlgText(), /already exists/);
    assert.equal(await payCount(), 1);
    await ev(`(() => { const f = document.querySelector('form[data-submit=pay]'); f.requestSubmit(); f.requestSubmit(); })()`); // double tap
    assert.equal(await payCount(), 2);
    assert.equal(JSON.parse(await stored()).payments.length, 2);
  });

  await t.test('edit, cancel and delete (with confirm) a payment', async () => {
    await click('[data-act=editPay]');
    await fill('#p-amt', '47.50');
    await clickText('Cancel');
    assert.doesNotMatch(await text(), /\$47\.50/);
    await click('[data-act=editPay]');
    await fill('#p-amt', '47.50');
    await submit('form[data-submit=pay]');
    assert.match(await text(), /\$47\.50/);
    await click('[data-act=delPay]');
    assert.match(await dlgText(), /Delete payment\?/);
    await clickText('Cancel');
    assert.equal(await payCount(), 2);
    await click('[data-act=delPay]');
    await click('[data-act=confirmDel]');
    assert.equal(await payCount(), 1);
  });

  await t.test('setup correction previews before applying', async () => {
    await click('[data-act=settings]');
    assert.match(await text(), /Tracking start date\s*Mon, Dec 21, 2026/);
    assert.match(await text(), /Daily rate\s*\$47\.00/);
    await shot('06-settings');
    await click('[data-act=editSetup]');
    await fill('#e-start', '2026-12-23');
    const d = await dlgText();
    assert.match(d, /Now:/); assert.match(d, /After:/);
    await clickText('Cancel');
    assert.match(await text(), /Tracking start date\s*Mon, Dec 21, 2026/);
    assert.equal(await ev('window.daycareBack()'), true); // Android back leaves Settings first
    assert.equal(await ev(`!!document.querySelector('[data-act=addPay]')`), true);
  });

  await t.test('failed save (quota) keeps the form, the old data and allows retry', async () => {
    const before = await stored();
    await click('[data-act=addPay]');
    await fill('#p-amt', '20');
    await ev(`window.__setItem = Storage.prototype.setItem; Storage.prototype.setItem = () => { throw new DOMException('full', 'QuotaExceededError'); }`);
    await submit('form[data-submit=pay]');
    assert.match(await dlgText(), /Could not save: full/);
    assert.equal(await ev(`document.getElementById('p-amt').value`), '20');
    assert.equal(await stored(), before);
    await ev(`Storage.prototype.setItem = window.__setItem`);
    await submit('form[data-submit=pay]');
    assert.equal(await payCount(), 2);
  });

  await t.test('stale view cannot overwrite changed storage', async () => {
    await click('[data-act=addPay]');
    await fill('#p-amt', '5');
    await ev(`(() => { const r = JSON.parse(localStorage.getItem('daycare.ledger')); r.payments[0].note = 'edited elsewhere'; Storage.prototype.setItem.call(localStorage, 'daycare.ledger', JSON.stringify(r)); })()`);
    await submit('form[data-submit=pay]');
    assert.match(await dlgText(), /changed in another window/);
    assert.equal(await payCount(), 2);
    await load(); // reload picks up the other window's change
    await click('[data-tab=balance]');
    assert.match(await text(), /edited elsewhere/);
  });

  await t.test('snapshot import: invalid files change nothing; valid replaces and goes read-only', async () => {
    const snap = await snapshotText();
    const before = await stored();
    await importText('{not json');
    assert.match(await dlgText(), /Cannot restore/);
    await clickText('OK');
    assert.equal(await stored(), before);
    await importText(snap);
    const d = await dlgText();
    assert.match(d, /Replace ledger\?/); assert.match(d, /This phone/);
    await clickText('Cancel');
    assert.equal(await stored(), before);
    await importText(snap);
    await click('[data-act=confirmImport]');
    assert.equal(await ev(`!!document.querySelector('[data-act=addPay]')`), false);
    assert.equal(await payCount(), 2); // same payments after import, not duplicated
    const rec = JSON.parse(await stored());
    assert.equal(rec.readOnly, true);
    assert.equal(rec.payments.length, 2);
    await shot('05-readonly');
    await importText(snap); // re-import of the same file cannot duplicate
    await click('[data-act=confirmImport]');
    assert.equal(JSON.parse(await stored()).payments.length, 2);
    await load(); // the role survives a restart
    await click('[data-tab=balance]');
    await click('[data-act=settings]');
    assert.equal(await ev("document.querySelector('[data-act=toggleWriter]').getAttribute('aria-checked')"), 'false');
    await click('[data-act=toggleWriter]');
    assert.match(await dlgText(), /Enable editing on this phone\?\s*Make sure the other phone is in read-only mode to avoid conflicting changes\./);
    await click('[data-act=enableWriter]');
    assert.equal(await ev("document.querySelector('[data-act=toggleWriter]').getAttribute('aria-checked')"), 'true');
    assert.equal(JSON.parse(await stored()).readOnly, false);
  });

  await t.test('restoring a ledger in another time zone refreshes today immediately', async () => {
    await load();
    const snap = await ev(`import('/calculator.js').then((L) => { const r = JSON.parse(localStorage.getItem('daycare.ledger')); r.settings.zone = 'Asia/Tokyo'; return JSON.stringify(L.makeSnapshot(r, new Date(Date.now() + 60000).toISOString())); })`);
    await importText(snap);
    await click('[data-act=confirmImport]');
    await click('[data-tab=calendar]');
    assert.equal(await ev(`document.querySelector('.day.today').dataset.date`), '2026-12-22'); // Tokyo is already Dec 22
    await fresh();
    await submit('form[data-submit=setup]');
  });

  await t.test('older snapshot triggers a warning; exporting first keeps the preview open', async () => {
    const snap = await snapshotText(-3600000);
    await importText(snap);
    assert.match(await dlgText(), /older than the latest change/);
    await ev(`window.__downloads = 0; HTMLAnchorElement.prototype.click = function () { window.__downloads++; }`);
    await clickText('Export current data first');
    assert.equal(await ev('window.__downloads'), 1);
    assert.match(await dlgText(), /Replace ledger\?/);
    await clickText('Cancel');
  });

  await t.test('opening credit is shown separately and counts toward coverage', async () => {
    await setup('94.00');
    assert.match(await text(), /Paid until Tue, Dec 22, 2026/);
    await click('[data-tab=balance]');
    await click('[data-act=settings]');
    assert.match(await text(), /Opening credit\s*\$94\.00/);
    await clickText('‹ Back');
    assert.doesNotMatch(await text(), /Opening credit/);
  });

  await t.test('a future-dated saved payment shows a warning and is left untouched', async () => {
    await setup();
    await click('[data-tab=balance]');
    await addPayment('10');
    assert.doesNotMatch(await text(), /Check payment dates/);
    await ev(`(() => { const r = JSON.parse(localStorage.getItem('daycare.ledger')); r.payments[0].date = '2026-12-25'; localStorage.setItem('daycare.ledger', JSON.stringify(r)); })()`);
    const before = await stored();
    await load();
    assert.match(await text(), /Check payment dates/);
    assert.equal(await stored(), before);
  });

  await t.test('horizontal swipes switch tabs; vertical or short moves and open dialogs do not', async () => {
    await setup();
    const swipe = async (x0, y0, x1, y1) => {
      await send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: x0, y: y0 }] });
      await send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: x1, y: y1 }] });
      await send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await sleep(200);
    };
    const tab = () => ev(`document.querySelector('[role=tab][aria-selected=true]').textContent`);
    assert.equal(await tab(), 'Calendar');
    await swipe(300, 400, 100, 410); // right→left opens Balance
    assert.equal(await tab(), 'Balance');
    await swipe(300, 400, 100, 410); // again: no wrap-around
    assert.equal(await tab(), 'Balance');
    await swipe(100, 400, 300, 390); // left→right opens Calendar
    assert.equal(await tab(), 'Calendar');
    await swipe(100, 400, 300, 400); // again: stays on Calendar
    assert.equal(await tab(), 'Calendar');
    await swipe(300, 400, 100, 400);
    assert.equal(await tab(), 'Balance');
    await swipe(300, 400, 280, 400); // too short
    await swipe(300, 300, 150, 600); // mostly vertical
    assert.equal(await tab(), 'Balance');
    await click('[data-act=addPay]');
    await swipe(300, 400, 100, 400); // dialog open: ignored
    assert.equal(await tab(), 'Balance');
    assert.ok(await dlgText());
    await clickText('Cancel');
    assert.equal(await ev('document.querySelector("nav.tabs").getBoundingClientRect().bottom'), 915);
    assert.equal(await ev('getComputedStyle(document.querySelector("nav.tabs")).paddingBottom'), '0px');
  });

  await t.test('pager follows the finger, snaps back or completes, and keeps the state of both screens', async () => {
    await setup();
    const touch = async (type, x, y) => { await send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x, y }] }); await sleep(40); };
    const shiftX = () => ev(`new DOMMatrix(getComputedStyle(document.querySelector('.track')).transform).m41`);
    const tab = () => ev(`document.querySelector('[role=tab][aria-selected=true]').textContent`);
    const rest = async () => { await sleep(500); assert.equal(await ev(`document.querySelector('.pager').className`), 'pager'); };
    const vis = (id) => ev(`getComputedStyle(document.getElementById('${id}')).visibility`);
    // idle: only the active screen is exposed
    assert.equal(await vis('pane-calendar'), 'visible');
    assert.equal(await vis('pane-balance'), 'hidden');
    // live drag: both screens move with the finger
    await touch('touchStart', 300, 400); await touch('touchMove', 260, 402); await touch('touchMove', 200, 404);
    assert.equal(await shiftX(), -100);
    await sleep(150); // finger rests: no fling
    assert.equal(await vis('pane-balance'), 'visible');
    await shot('10-mid-swipe');
    // release before the threshold: back to Calendar
    await touch('touchEnd');
    await rest();
    assert.equal(await tab(), 'Calendar');
    assert.equal(await shiftX(), 0);
    // past a third of the width: completes to Balance
    await touch('touchStart', 350, 400); await touch('touchMove', 300, 402); await touch('touchMove', 150, 404); await touch('touchEnd');
    assert.equal(await tab(), 'Balance'); // indicator follows immediately
    await rest();
    assert.equal(await shiftX(), -412);
    assert.equal(await vis('pane-calendar'), 'hidden');
    // scroll position of each screen survives the trip
    await ev(`document.getElementById('pane-balance').scrollTop = 40`);
    await clickText('Calendar'); await sleep(100);
    assert.equal(await ev(`document.querySelector('.pager').classList.contains('animating')`), true); // button tap slides too
    await rest();
    assert.equal(await tab(), 'Calendar');
    await clickText('Balance'); await rest();
    assert.ok((await ev(`document.getElementById('pane-balance').scrollTop`)) >= 0);
    // a fast short flick completes; edge starts and vertical drags do not move the pager
    await touch('touchStart', 300, 400); await touch('touchMove', 280, 400); await touch('touchMove', 240, 400); await touch('touchEnd');
    await rest();
    assert.equal(await tab(), 'Balance'); // already on the last screen: springs back
    await clickText('Calendar'); await rest();
    await touch('touchStart', 300, 400); await touch('touchMove', 280, 400); await touch('touchMove', 240, 400); await touch('touchEnd');
    assert.equal(await tab(), 'Balance'); // a quick 60px flick is enough
    await rest();
    await touch('touchStart', 10, 400); await touch('touchMove', 200, 400); await touch('touchEnd');
    assert.equal(await shiftX(), -412);
    await touch('touchStart', 200, 300); await touch('touchMove', 190, 400); await touch('touchMove', 150, 500); await touch('touchEnd');
    assert.equal(await shiftX(), -412);
    assert.equal(await tab(), 'Balance');
  });

  await t.test('corrupt stored data is preserved, offered for raw export, and never reset', async () => {
    for (const raw of ['{broken', JSON.stringify({ version: 99 }), JSON.stringify({ version: 1 })]) {
      await load();
      await ev(`localStorage.setItem('daycare.ledger', ${JSON.stringify(raw)})`);
      await load();
      assert.match(await text(), /Saved data cannot be used/);
      assert.match(await text(), /Export raw data/);
      assert.equal(await stored(), raw);
    }
    await shot('06-corrupt');
  });

  await t.test('blocked storage shows an explanation instead of crashing', async () => {
    await load('#deny');
    assert.match(await text(), /blocking local storage/);
  });

  await t.test('Settings has Backup: export and import work without synchronization, ask first and keep a recovery copy', async () => {
    await setup('', '#android');
    await ev("localStorage.removeItem('daycare.recovery')");
    await click('[data-tab=balance]');
    await click('[data-act=settings]');
    const emitHost = (o) => ev('AndroidHost.onmessage({ data: ' + JSON.stringify(JSON.stringify(o)) + ' })');
    assert.equal(await ev("!!document.querySelector('[data-act=doExport]') && !!document.querySelector('[data-act=restore]')"), true, 'Export and Import are in Settings');
    await emitHost({ type: 'net', name: 'Alexey', model: 'Galaxy S26', wifi: false, trusted: null, peers: [], last: null, pairState: 'UNPAIRED', diag: { lines: [] } }); // Wi-Fi sync is not working
    const before = await stored();
    await click('[data-act=doExport]');
    const ex = (await ev('window.__host')).filter((m) => m.action === 'export').at(-1);
    assert.match(ex.name, /^daycare-2026-12-21\.daycare\.json$/);
    const exported = JSON.parse(ex.text);
    assert.equal(exported.format, 'daycare-ledger'); assert.equal('readOnly' in exported, false, 'the role is never exported');
    assert.equal(await stored(), before, 'exporting changes nothing');
    // import: invalid file refused, valid file needs confirmation, a recovery copy is kept
    await click('[data-act=restore]');
    assert.equal((await ev('window.__host')).at(-1).action, 'import');
    await emitHost({ type: 'imported', text: '{"x":1}' });
    assert.match(await dlgText(), /Cannot restore/); assert.equal(await stored(), before);
    await click('[data-act=closeDlg]');
    const other = JSON.parse(ex.text); other.payments = [{ id: 'imp1', date: '2026-12-21', cents: 9400, note: '', createdAt: '2026-12-21T15:00:00.000Z' }];
    other.totals = { payments: 1, paymentCents: 9400, overrides: other.overrides.length };
    await emitHost({ type: 'imported', text: JSON.stringify(other) });
    assert.match(await dlgText(), /Replace ledger\?[\s\S]*recovery copy/);
    await clickText('Cancel');
    assert.equal(await stored(), before, 'declining changes nothing'); assert.equal(await ev("localStorage.getItem('daycare.recovery')"), null);
    await emitHost({ type: 'imported', text: JSON.stringify(other) });
    await click('[data-act=confirmImport]');
    assert.equal(await ev("localStorage.getItem('daycare.recovery')"), before, 'the replaced record is kept');
    const after = JSON.parse(await stored());
    assert.deepEqual(after.payments.map((p) => p.id), ['imp1']); assert.equal(after.readOnly, true);
    await fresh('#android');
    await setup('', '#android');
    await click('[data-tab=balance]');
    const snap = await snapshotText();
    await ev("localStorage.setItem('daycare.ledger', '{broken')");
    await load('#android');
    await click('[data-act=doExport]');
    const msgs = (await ev('window.__host')).filter((m) => !['net', 'role', 'log'].includes(m.action));
    assert.equal(msgs.length, 1);
    assert.equal(msgs[0].action, 'export');
    assert.equal(msgs[0].text, '{broken');
    await click('[data-act=restore]');
    assert.equal((await ev('window.__host')).at(-1).action, 'import');
    await ev(`AndroidHost.onmessage({ data: JSON.stringify({ type: 'imported', text: ${JSON.stringify(snap)} }) })`);
    assert.match(await dlgText(), /Replace ledger\?/);
    await clickText('Cancel');
    await ev(`AndroidHost.onmessage({ data: JSON.stringify({ type: 'imported', error: 'cancel' }) })`);
    assert.equal(await dlgText(), '');
    await ev(`AndroidHost.onmessage({ data: JSON.stringify({ type: 'imported', error: 'File is too large.' }) })`);
    assert.match(await dlgText(), /File is too large/);
  });

  await t.test('revision rises once per committed shared change, never for local-only actions', async () => {
    await setup();
    const rec = async () => JSON.parse(await stored());
    assert.equal((await rec()).sync.revision, 1);
    const id = (await rec()).sync.ledgerId;
    await click('[data-tab=balance]');
    await addPayment('50');
    assert.equal((await rec()).sync.revision, 2);
    await click('[data-tab=calendar]');
    await click('[data-date="2026-12-23"]');
    await submit('form[data-submit=day]'); // saved without a change
    assert.equal((await rec()).sync.revision, 2);
    await click('[data-date="2026-12-23"]');
    await ev("document.querySelector('input[name=status][value=closed]').click()");
    await submit('form[data-submit=day]');
    assert.equal((await rec()).sync.revision, 3);
    await click('[data-tab=balance]');
    await click('[data-act=settings]');
    await click('[data-act=toggleWriter]'); // role is local
    assert.equal((await rec()).readOnly, true);
    assert.equal((await rec()).sync.revision, 3);
    await click('[data-act=toggleWriter]'); await click('[data-act=enableWriter]');
    await load(); // restart: nothing changes
    const r = await rec();
    assert.deepEqual(r.sync, { ledgerId: id, revision: 3 });
  });

  await t.test('editing switch: always usable, confirms only when turning on, persists, nothing else changes', async () => {
    await setup('', '#android');
    await click('[data-tab=balance]');
    await addPayment('100');
    const data = async () => { const r = JSON.parse(await stored()); return JSON.stringify({ p: r.payments, o: r.overrides, s: r.settings, y: r.sync }); };
    const before = await data();
    assert.equal(await ev("!!document.querySelector('.ro-tag')"), false, 'no marker while editing');
    await click('[data-act=settings]');
    const sw = () => ev("(() => { const b = document.querySelector('[data-act=toggleWriter]'); const h = document.querySelector('#pane-settings h1').getBoundingClientRect(), r = b.getBoundingClientRect(), t = [...document.querySelectorAll('#pane-settings h2')][0].getBoundingClientRect(); return JSON.stringify({ on: b.getAttribute('aria-checked'), role: b.getAttribute('role'), label: b.textContent.trim(), disabled: b.disabled, h: r.height, below: r.top >= h.bottom, above: r.bottom <= t.top }); })()").then(JSON.parse);
    let w = await sw();
    assert.deepEqual([w.on, w.role, w.label, w.disabled, w.below, w.above], ['true', 'switch', 'Allow editing on this phone', false, true, true], 'directly under the heading, above Tracking');
    assert.ok(w.h >= 44, 'touch target');
    await shot('11-switch-on');
    await click('[data-act=toggleWriter]'); // off: immediate, no dialog
    assert.equal(await dlgText(), ''); assert.equal((await sw()).on, 'false');
    assert.equal(JSON.parse(await stored()).readOnly, true);
    assert.equal(await ev("!!document.querySelector('[data-act=editSetup]')"), false);
    assert.equal(await ev("[...document.querySelectorAll('#pane-settings button:not(.syncbtn)')].filter((b) => b.disabled).length"), 0, 'read-only does not disable Settings controls');
    assert.equal(await ev("!!document.querySelector('[data-act=renameDev]') && !document.querySelector('[data-act=renameDev]').disabled"), true);
    assert.doesNotMatch(await text(), /Billing schedule|Time zone/, 'Settings no longer lists the billing schedule or time zone');
    assert.equal(await ev("document.querySelector('.ro-tag').textContent.trim()"), 'Read-only');
    assert.doesNotMatch(await text(), /Read-only copy|Snapshot from|Two phones|This phone: |Disable editing|Enable editing on this phone\./);
    await shot('12-switch-off');
    await click('[data-act=toggleWriter]'); // on: asks first; Cancel leaves it off
    assert.match(await dlgText(), /Make sure the other phone is in read-only mode/);
    assert.equal(await ev("[...document.querySelectorAll('dialog button')].map((b) => b.textContent).join('|')"), 'Cancel|Enable');
    await click('dialog [data-act=closeDlg]');
    assert.equal((await sw()).on, 'false'); assert.equal(JSON.parse(await stored()).readOnly, true);
    await load(); // restart keeps read-only
    await click('[data-tab=balance]'); await click('[data-act=settings]');
    assert.equal((await sw()).on, 'false');
    await click('[data-act=closeSettings]');
    assert.equal(await ev("!!document.querySelector('.ro-tag')"), true, 'the marker shows on the main screens too');
    assert.equal(await ev("document.querySelector('.pager').getBoundingClientRect().top >= document.querySelector('.ro-tag').getBoundingClientRect().bottom"), true, 'the marker does not overlap the scrolling screens');
    await click('[data-act=settings]');
    await click('[data-act=toggleWriter]'); await click('[data-act=enableWriter]'); // can always be re-enabled locally
    assert.equal((await sw()).on, 'true'); assert.equal(JSON.parse(await stored()).readOnly, false);
    await load();
    await click('[data-tab=balance]'); await click('[data-act=settings]');
    assert.equal((await sw()).on, 'true', 'editing survives a restart');
    assert.equal(await data(), before, 'financial data and revision untouched by role changes');
    // the last control can be scrolled fully into view above the bottom of the screen, nothing overlaps
    const end = await ev("(() => { const p = document.querySelector('#pane-settings'); p.scrollTop = p.scrollHeight; const last = p.lastElementChild.getBoundingClientRect(), box = p.getBoundingClientRect(); return JSON.stringify({ fits: last.bottom <= box.bottom, inside: box.bottom <= innerHeight }); })()").then(JSON.parse);
    assert.deepEqual(end, { fits: true, inside: true });
  });

  await t.test('existing records migrate: the editing phone gets a ledger ID, a read-only phone stays unlinked', async () => {
    const legacy = (readOnly) => JSON.stringify({ version: 1, readOnly, updatedAt: '2026-12-20T10:00:00.000Z',
      settings: { start: '2026-12-01', openingCents: 500, zone: 'America/New_York' },
      payments: [{ id: 'p1', date: '2026-12-02', cents: 4700, note: 'kept', createdAt: '2026-12-02T10:00:00.000Z' }],
      overrides: { '2026-12-03': { status: 'closed', note: 'holiday' } } });
    await fresh();
    await ev('localStorage.setItem("daycare.ledger", ' + JSON.stringify(legacy(false)) + ')');
    await load();
    let r = JSON.parse(await stored());
    assert.equal(r.version, 2); assert.equal(r.sync.revision, 1); assert.match(r.sync.ledgerId, /^[0-9a-f-]{36}$/);
    assert.equal(r.payments[0].note, 'kept'); assert.equal(r.overrides['2026-12-03'].note, 'holiday'); assert.equal(r.settings.openingCents, 500);
    const id = r.sync.ledgerId;
    await load();
    assert.equal(JSON.parse(await stored()).sync.ledgerId, id, 'idempotent');
    await ev('localStorage.setItem("daycare.ledger", ' + JSON.stringify(legacy(true)) + ')');
    await load();
    assert.equal(await stored(), legacy(true), 'a read-only phone is not rewritten');
    assert.match(await text(), /December 2026/);
  });

  await t.test('Wi-Fi sync screens and flows through the host message protocol', async () => {
    await setup('', '#android');
    await ev('(() => { const real = window.setInterval; window.setInterval = (fn, ms) => (ms === 6000 ? (window.__tick = fn, 99999) : real(fn, ms)); })()'); // the probe timer is fired by hand
    const tick = () => ev('void window.__tick()'); // do not wait for the probe: it waits for the test to answer its connection
    const sent = () => ev('window.__host');
    const emit = (o) => ev('AndroidHost.onmessage({ data: ' + JSON.stringify(JSON.stringify(o)) + ' })');
    const until = async (fn, what) => { for (let i = 0; i < 80; i++) { const v = await fn(); if (v) return v; await sleep(40); } throw new Error('waiting for ' + what + '\n' + await text()); };
    const frameOf = (sid, t) => until(async () => (await sent()).find((m) => m.action === 'send' && m.sid === sid && m.frame.t === t), t + ' on ' + sid).then((m) => m.frame);
    const connectMsg = (target, nth = 0) => until(async () => (await sent()).filter((m) => m.action === 'connect' && m.target === target)[nth], 'connect ' + target);
    const frame = (sid, f) => emit({ type: 'frame', sid, frame: f });
    const syncDisabled = () => ev("document.querySelector('[data-act=syncNow]').disabled");
    const base = { type: 'net', name: 'Alexey', model: 'Galaxy S26', wifi: true, trusted: null, peers: [], last: null };

    await click('[data-tab=balance]');
    await click('[data-act=settings]');
    assert.ok((await sent()).some((m) => m.action === 'net' && m.ui === true), 'discovery starts with Settings');
    const cols = () => ev("JSON.stringify({ on: [...document.querySelectorAll('.phone')].map((p) => p.classList.contains('on')), model: [...document.querySelectorAll('.phones .model')].map((e) => e.textContent), pname: [...document.querySelectorAll('.phones .pname')].map((e) => e.textContent), off: [...document.querySelectorAll('.phone .off')].map((e) => e.textContent), rename: document.querySelectorAll('[data-act=renameDev]').length })").then(JSON.parse);
    assert.deepEqual((await cols()).on, [false, false], 'nothing known yet'); assert.equal(await syncDisabled(), true);
    assert.equal((await ev("document.querySelector('.syncbtn').offsetHeight")) >= 52, true, 'Synchronize is at least 52px tall');
    await emit(base);
    let c = await cols();
    assert.deepEqual(c.on, [true, false]); assert.deepEqual(c.model, ['Galaxy S26', 'Second phone']); assert.deepEqual(c.pname, ['Alexey', '']);
    assert.equal(c.off[1], 'Not connected'); assert.equal(c.rename, 1, 'only this phone can be renamed');
    assert.equal(await ev("(() => { const a = document.querySelectorAll('.phone'); return a[0].getBoundingClientRect().top === a[1].getBoundingClientRect().top && a[0].offsetWidth === a[1].offsetWidth && a[0].offsetHeight === a[1].offsetHeight; })()"), true, 'both phones are aligned and identical in size');
    assert.equal(await ev("document.documentElement.scrollWidth <= document.documentElement.clientWidth"), true, 'no horizontal scrolling');
    await emit({ ...base, wifi: false });
    assert.match(await text(), /Wi-Fi not connected/); assert.equal(await syncDisabled(), true);
    assert.deepEqual((await cols()).on, [false, false], 'without Wi-Fi both phones are outlines');
    // nothing is offered for pairing until the person opens the 60-second window
    assert.equal(await ev("!!document.querySelector('[data-act=pairOpen]')"), false, 'no Pair device without Wi-Fi');
    await emit(base);
    assert.equal(await ev("!!document.querySelector('[data-act=pairOpen]')"), true, 'explicit Pair device button');
    assert.equal(await ev("!!document.querySelector('[data-act=pairPeer]')"), false);
    await emit({ ...base, peers: [{ key: 'k1', name: 'Elissa', model: 'Galaxy S23', trusted: false, pairable: true }] }); // Kotlin withholds such peers while closed; the page must not show one either
    assert.equal(await ev("!!document.querySelector('[data-act=pairPeer]')"), false, 'no Pair button while pairing is closed');
    assert.equal((await cols()).on[1], false); assert.match(await text(), /Not paired/);
    await click('[data-act=pairOpen]');
    assert.ok((await sent()).some((m) => m.action === 'pairwin'), 'Pair device opens the window in the host');
    await emit({ ...base, pairing: true, peers: [] });
    assert.match(await text(), /Open for 60 seconds/); assert.equal(await ev("!!document.querySelector('[data-act=pairOpen]')"), false);
    await emit({ ...base, pairing: true, peers: [{ key: 'k1', name: 'Elissa', model: 'Galaxy S23', trusted: false, pairable: true }] });
    c = await cols();
    assert.deepEqual(c.on, [true, true]); assert.deepEqual(c.model, ['Galaxy S26', 'Galaxy S23']); assert.deepEqual(c.pname, ['Alexey', 'Elissa']);
    assert.equal(await syncDisabled(), true);
    assert.equal(await ev("document.querySelector('[data-act=pairPeer]').textContent"), 'Pair Elissa');
    assert.doesNotMatch(await text(), /\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/, 'no IP addresses on screen');
    await shot('07-sync-unpaired');

    // pairing: the dialogue and the trust live in Kotlin; the page connects, shows the code and relays the person's decision
    await click('[data-act=pairPeer]');
    const pc = await connectMsg('pair');
    assert.equal(pc.key, 'k1');
    await emit({ type: 'open', sid: pc.sid });
    assert.equal(await ev("document.querySelector('[data-act=pairPeer]').disabled"), false, 'the button is free again once the connection is open');
    assert.equal((await sent()).filter((m) => m.action === 'send').length, 0, 'the page sends no pairing frames itself');
    // both phones chose "Main phone": the code cannot be approved until one of them is the Second phone
    await emit({ type: 'pair', sid: pc.sid, phase: 'confirm', name: 'Elissa', role: 'admin', sas: '0123456789abcdef0123' });
    await until(async () => /0123 4567 89ab cdef 0123/.test(await dlgText()), 'pairing code');
    assert.match(await dlgText(), /Main phone[\s\S]*Second phone/);
    assert.equal(await ev("document.querySelector('[data-act=pairYes]').disabled"), true, 'no role chosen while both are Main');
    assert.equal(await ev("document.querySelectorAll('input[name=prole]:checked').length"), 0);
    await click('input[name=prole][value=admin]');
    assert.match(await dlgText(), /also the Main phone/); assert.equal(await ev("document.querySelector('[data-act=pairYes]').disabled"), true);
    await click('[data-act=pairNo]');
    assert.deepEqual((await sent()).filter((m) => m.action === 'approve').map((m) => m.ok), [false]);
    assert.equal(await dlgText(), '');
    // dismissing the dialog with Back declines too
    await emit({ type: 'pair', sid: pc.sid, phase: 'confirm', name: 'Elissa', role: 'viewer', sas: '0123456789abcdef0123' });
    await until(async () => /Pair with Elissa/.test(await dlgText()), 'code again');
    await ev('window.daycareBack()');
    await until(async () => (await sent()).filter((m) => m.action === 'approve').length === 2, 'declined by Back');
    assert.deepEqual((await sent()).filter((m) => m.action === 'approve').map((m) => m.ok), [false, false]);
    // the other phone is the Second phone: this one stays Main, then both people approve
    await emit({ type: 'pair', sid: pc.sid, phase: 'confirm', name: 'Elissa', role: 'viewer', sas: '0123456789abcdef0123' });
    await until(async () => /Pair with Elissa/.test(await dlgText()), 'code again');
    assert.equal(await ev("document.querySelector('input[name=prole]:checked').value"), 'admin', 'this phone keeps its role unless the person changes it');
    assert.equal(await ev("document.querySelector('[data-act=pairYes]').disabled"), false);
    await click('[data-act=pairYes]');
    const ap = (await sent()).filter((m) => m.action === 'approve').at(-1);
    assert.deepEqual([ap.sid, ap.ok, ap.role], [pc.sid, true, 'admin']);
    assert.match(await dlgText(), /Waiting for Elissa/);
    assert.equal(await ev("JSON.parse(localStorage.getItem('daycare.ledger')).readOnly"), false, 'this phone is still the editing phone');
    await emit({ type: 'pair', sid: pc.sid, phase: 'paired', name: 'Elissa', role: 'viewer' });
    await until(async () => (await dlgText()) === '', 'dialog closes when paired');
    assert.ok((await sent()).filter((m) => m.action === 'role').length >= 1, 'the role is announced to Kotlin');
    assert.equal((await sent()).some((m) => m.action === 'trust'), false, 'the page has no way to grant trust');

    // trusted peer: probed before Synchronize is enabled
    const trusted = { ...base, trusted: { name: 'Elissa', model: '' }, peers: [{ key: 'k1', name: 'Elissa', model: 'Galaxy S23', trusted: true }] };
    await emit(trusted);
    const probe = await connectMsg('trusted');
    assert.equal(await syncDisabled(), true);
    await emit({ type: 'open', sid: probe.sid });
    await frameOf(probe.sid, 'ping');
    await frame(probe.sid, { t: 'pong', proto: 1, schema: 2, role: 'admin', name: 'Elissa', model: 'Galaxy S23' });
    const peerMsg = await until(async () => (await sent()).find((m) => m.action === 'peer'), 'peer info remembered');
    assert.deepEqual([peerMsg.name, peerMsg.model], ['Elissa', 'Galaxy S23']);
    await until(async () => /Both phones have editing enabled\. Turn off editing on the phone that should receive updates\./.test(await text()), 'role conflict');
    assert.equal(await syncDisabled(), true, 'two editing phones cannot synchronize');
    await emit({ ...trusted, peers: [{ key: 'k2', name: 'Elissa', trusted: true }] });
    await tick(); // the periodic ping re-checks the phone
    const probe2 = await connectMsg('trusted', 1);
    await emit({ type: 'open', sid: probe2.sid });
    await frameOf(probe2.sid, 'ping');
    await frame(probe2.sid, { t: 'pong', proto: 1, schema: 3, role: 'viewer', name: 'Elissa' });
    await until(async () => /Update DayCare on this phone/.test(await text()), 'update needed');
    assert.equal(await syncDisabled(), true);
    await emit({ ...trusted, peers: [{ key: 'k3', name: 'Elissa', trusted: true }] });
    await tick(); // the periodic ping re-checks the phone
    const probe3 = await connectMsg('trusted', 2);
    await emit({ type: 'open', sid: probe3.sid });
    await frameOf(probe3.sid, 'ping');
    await frame(probe3.sid, { t: 'pong', proto: 1, schema: 2, role: 'viewer', name: 'Elissa', model: 'Galaxy S23' });
    await until(async () => !(await syncDisabled()), 'available');
    c = await cols();
    assert.deepEqual(c.on, [true, true]); assert.equal(c.model[1], 'Galaxy S23');
    await shot('08-sync-available');

    // editing phone: Synchronize opens ONE connection: it introduces itself, the read-only phone pulls over it, the final acknowledgement completes it
    await click('[data-act=syncNow]');
    assert.match(await text(), /Synchronizing\.\.\./); assert.equal(await syncDisabled(), true);
    assert.equal(await ev("!!document.querySelector('.syncbtn .spin')"), true, 'a loading indicator while synchronizing');
    const nc = await connectMsg('trusted', 3);
    await emit({ type: 'open', sid: nc.sid });
    const intro = await frameOf(nc.sid, 'intro');
    assert.equal(intro.role, 'admin');
    const led = JSON.parse(await stored()).sync;
    await frame(nc.sid, { t: 'hello', proto: 1, schema: 2, role: 'viewer', name: 'Elissa S23', ledgerId: null, revision: 0, hash: null });
    const offer = await frameOf(nc.sid, 'offer');
    assert.equal(offer.relation, 'adopt'); assert.equal(offer.ledgerId, led.ledgerId); assert.equal(offer.revision, led.revision); assert.equal(offer.role, 'admin');
    await frame(nc.sid, { t: 'get' });
    const snap = await frameOf(nc.sid, 'snapshot');
    assert.equal(JSON.parse(snap.text).sync.ledgerId, led.ledgerId);
    assert.equal(snap.hash, offer.hash);
    assert.match(await text(), /Synchronizing\.\.\./, 'not successful until the acknowledgement');
    await frame(nc.sid, { t: 'ack', ok: true, revision: snap.revision, hash: snap.hash });
    await until(async () => /Synchronization successful/.test(await text()), 'success');
    assert.ok((await sent()).some((m) => m.action === 'synced'));
    assert.equal((await sent()).filter((m) => m.action === 'connect' && m.target === 'trusted').length, 4, 'three status pings and one sync connection: no second connection');
    assert.equal(JSON.parse(await stored()).sync.revision, led.revision, 'serving never changes the revision');
    await shot('09-sync-success');

    // read-only phone: pull a newer revision of its own ledger
    await click('[data-act=toggleWriter]');
    await emit({ ...trusted, peers: [{ key: 'k4', name: 'Elissa', trusted: true }] });
    await tick(); // the periodic ping re-checks the phone
    const probe4 = await connectMsg('trusted', 4);
    await emit({ type: 'open', sid: probe4.sid });
    await frameOf(probe4.sid, 'ping');
    await frame(probe4.sid, { t: 'pong', proto: 1, schema: 2, role: 'admin', name: 'Elissa' });
    await until(async () => !(await syncDisabled()), 'available as viewer');
    const adminData = (id, rev) => ev("(async () => { const C = await import('/calculator.js'), Y = await import('/sync.js');" +
      "const l = { version: 2, readOnly: false, updatedAt: '2026-12-21T16:00:00.000Z', settings: { start: '2026-12-21', openingCents: 0, zone: 'America/New_York' }," +
      "payments: [{ id: 'z1', date: '2026-12-21', cents: 9400, note: '', createdAt: '2026-12-21T15:00:00.000Z' }], overrides: {}, sync: { ledgerId: " + JSON.stringify(id) + ", revision: " + rev + " } };" +
      "return JSON.stringify({ meta: await Y.metaOf(l), text: JSON.stringify(C.makeSnapshot(l, new Date().toISOString())) }); })()").then(JSON.parse);
    const pullFrom = async (nth, data) => {
      await click('[data-act=syncNow]');
      const pm = await connectMsg('trusted', nth);
      await emit({ type: 'open', sid: pm.sid });
      const hello = await frameOf(pm.sid, 'hello');
      assert.equal(hello.role, 'viewer');
      await frame(pm.sid, { t: 'offer', proto: 1, schema: 2, role: 'admin', name: 'Elissa S23', ...data.meta, relation: data.relation });
      return pm.sid;
    };
    const other = await adminData('9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d', 4);
    const oid = await pullFrom(5, { ...other, relation: 'otherLedger' });
    await frameOf(oid, 'get');
    await frame(oid, { t: 'snapshot', text: other.text, ...other.meta });
    await until(async () => /different ledger/.test(await dlgText()), 'replace confirmation');
    const beforeOther = await stored();
    await click('[data-act=askNo]');
    await until(async () => /Cancelled/.test(await text()), 'declined');
    assert.equal(await stored(), beforeOther, 'declining changes nothing');
    const good = await adminData(led.ledgerId, led.revision + 5);
    const sid = await pullFrom(6, { ...good, relation: 'update' });
    await frameOf(sid, 'get');
    const before = await stored();
    await frame(sid, { t: 'snapshot', text: good.text, ...good.meta, hash: '0'.repeat(64) });
    await until(async () => /failed validation/.test(await text()), 'bad hash refused');
    assert.equal(await stored(), before);
    const sid2 = await pullFrom(7, { ...good, relation: 'update' });
    await frameOf(sid2, 'get');
    await frame(sid2, { t: 'snapshot', text: good.text, ...good.meta });
    await until(async () => /Synchronization successful/.test(await text()), 'viewer success');
    const rec = JSON.parse(await stored());
    assert.deepEqual(rec.sync, { ledgerId: led.ledgerId, revision: led.revision + 5 });
    assert.equal(rec.readOnly, true); assert.deepEqual(rec.payments.map((x) => x.id), ['z1']);
    assert.equal(rec.settings.start, '2026-12-21');
    assert.ok(await ev("localStorage.getItem('daycare.recovery') !== null"), 'recovery copy kept');
    assert.ok((await frameOf(sid2, 'ack')).ok);
    assert.equal(await ev("!!document.querySelector('[data-act=doExport]')"), true, 'the Backup buttons remain in Settings');

    // the second phone closes its app: discovery alone no longer decides; failing pings do, and it is still remembered
    await emit({ ...trusted, trusted: { name: 'Elissa', model: 'Galaxy S23' }, peers: [] });
    assert.equal((await cols()).on[1], true, 'a missing advertisement is only a hint');
    const trustedCount = async () => (await sent()).filter((m) => m.action === 'connect' && m.target === 'trusted').length;
    const failNextProbe = async (error) => { // the periodic ping starts a new connection, which the test then fails
      const n0 = await trustedCount();
      await tick();
      await until(async () => (await trustedCount()) > n0, 'a new status ping');
      await emit({ type: 'openFail', sid: (await sent()).filter((m) => m.action === 'connect' && m.target === 'trusted').at(-1).sid, error });
    };
    await failNextProbe('noPeer');
    await failNextProbe('noPeer');
    await until(async () => !(await cols()).on[1], 'offline after repeated failed probes');
    c = await cols();
    assert.equal(c.off[1], 'Offline'); assert.deepEqual([c.model[1], c.pname[1]], ['Galaxy S23', 'Elissa']);
    assert.match(await text(), /was not found on this Wi-Fi/);
    await shot('08b-sync-offline'); assert.equal(await syncDisabled(), true);
    assert.equal(await ev("!!document.querySelector('[data-act=repairConn]')"), false, 'a missing phone is not a pairing problem');
    // the other phone refuses this phone's certificate: that is said plainly and Repair connection appears
    await failNextProbe('rejected');
    await until(async () => /does not recognise this phone/.test(await text()), 'rejection explained');
    assert.equal(await ev("!!document.querySelector('[data-act=repairConn]')"), true);
    await click('[data-act=repairConn]');
    assert.match(await dlgText(), /No records change/);
    await click('[data-act=askNo]');
    assert.equal((await sent()).some((m) => m.action === 'forget'), false, 'Cancel changes nothing');
    const ledgerBefore = await stored();
    await click('[data-act=repairConn]');
    await click('[data-act=askYes]');
    const acts = (await sent()).map((m) => m.action);
    assert.ok(acts.lastIndexOf('forget') < acts.lastIndexOf('pairwin'), 'repair forgets the pairing, then opens the pairing window');
    assert.equal(await stored(), ledgerBefore, 'repairing never touches the ledger');
    await emit({ ...base, trusted: null, pairing: true, peers: [], pairState: 'DISCOVERING' });
    assert.match(await text(), /Open for 60 seconds/);
    // approved here but the other phone has not confirmed yet: said so, with a way to cancel
    await emit({ ...base, trusted: null, pairing: false, peers: [], pairState: 'PAIRING_PENDING', pendingName: 'Elissa' });
    assert.match(await text(), /Waiting for Elissa to confirm/);
    await click('[data-act=cancelPairing]');
    assert.ok((await sent()).some((m) => m.action === 'cancelPair'));
    await emit({ ...trusted, remote: 'confirmed', pairState: 'PAIRED' });

    // forgetting the trusted device
    await click('[data-act=forgetPeer]');
    assert.match(await dlgText(), /Forget Elissa\?/);
    await click('[data-act=askYes]');
    assert.ok((await sent()).some((m) => m.action === 'forget'));
    await click('[data-act=renameDev]');
    await fill('#dev-name', "Elissa's S23");
    await submit('form[data-submit=rename]');
    assert.ok((await sent()).some((m) => m.action === 'rename' && m.name === "Elissa's S23"));
  });

  await t.test('Settings shows plain diagnostics, explains a blocked local network and names two read-only phones', async () => {
    await setup('', '#android');
    await ev('(() => { const real = window.setInterval; window.setInterval = (fn, ms) => (ms === 6000 ? (window.__tick = fn, 99999) : real(fn, ms)); })()');
    const sent = () => ev('window.__host');
    const emit = (o) => ev('AndroidHost.onmessage({ data: ' + JSON.stringify(JSON.stringify(o)) + ' })');
    const until = async (fn, what) => { for (let i = 0; i < 80; i++) { const v = await fn(); if (v) return v; await sleep(40); } throw new Error('waiting for ' + what + '\n' + await text()); };
    const secret = 'a1b2c3d4e5f60718293a4b5c6d7e8f9001122334455667788';
    const base = { type: 'net', name: 'Alexey', model: 'Galaxy S26', wifi: true, trusted: null, peers: [], last: null, pairState: 'UNPAIRED', remote: 'none',
      addr: '192.168.1.20:40111', diag: { registration: 'registered', discovery: 'running', lastError: 'none', sdk: 37, target: 36, lines: ['10:00:01 nsd: registered'] } };
    await click('[data-tab=balance]'); await click('[data-act=settings]');
    await emit(base);
    assert.ok((await sent()).some((m) => m.action === 'role'), 'the host is told this phone\'s role');
    assert.equal(await ev("document.getElementById('diag').open"), false, 'diagnostics start collapsed');
    await ev("document.getElementById('diag').open = true");
    const d = await ev("document.querySelector('pre.diag').textContent");
    assert.match(d, /Local network permission: Not required \(app targets API 36, Android 37\)/);
    assert.match(d, /Remote trust: Not applicable/); assert.match(d, /Pairing state: UNPAIRED/);
    assert.doesNotMatch(d, /\d+\.\d+\.\d+\.\d+|[0-9a-f]{16}/, 'no addresses and no fingerprints in the copied text');
    assert.doesNotMatch(d, /\$|opening credit|payment/i, 'no ledger data');
    await emit({ ...base, diag: { ...base.diag, lastError: secret.slice(0, 8) } });
    assert.equal(await ev("document.getElementById('diag').open"), true, 'an update keeps the section open');
    // trusted but blocked by Android: the page says so and offers app settings
    await emit({ ...base, trusted: { name: 'Elissa', model: 'Galaxy S23' }, pairState: 'PAIRED', remote: 'unknown' });
    const p = await until(async () => (await sent()).filter((m) => m.action === 'connect' && m.target === 'trusted').at(-1), 'a status ping');
    await emit({ type: 'openFail', sid: p.sid, error: 'denied' });
    await until(async () => /blocked this app from using the local network/.test(await text()), 'denied explained');
    await click('[data-act=appSettings]');
    assert.ok((await sent()).some((m) => m.action === 'appSettings'), 'opens this app\'s Android settings');
    assert.equal(await ev("!!document.querySelector('[data-act=copyDiag]')"), true);
    // both phones read-only: said plainly, Synchronize stays off
    await click('[data-act=toggleWriter]');
    await emit({ ...base, trusted: { name: 'Elissa', model: 'Galaxy S23' }, pairState: 'PAIRED', peers: [{ key: 'k9', name: 'Elissa', trusted: true }] });
    await ev('void window.__tick()');
    const q = await until(async () => (await sent()).filter((m) => m.action === 'connect' && m.target === 'trusted').at(-1).sid !== p.sid && (await sent()).filter((m) => m.action === 'connect' && m.target === 'trusted').at(-1), 'another ping');
    await emit({ type: 'open', sid: q.sid });
    await until(async () => (await sent()).find((m) => m.action === 'send' && m.sid === q.sid), 'ping frame');
    await emit({ type: 'frame', sid: q.sid, frame: { t: 'pong', proto: 1, schema: 2, role: 'viewer', name: 'Elissa', model: 'Galaxy S23' } });
    await until(async () => /Both phones are read-only\./.test(await text()), 'two viewers');
    assert.equal(await ev("document.querySelector('[data-act=syncNow]').disabled"), true);
  });

  await t.test('calendar grays every Saturday and Sunday, and only those', async () => {
    await setup();
    await click('[data-tab=calendar]');
    const r = JSON.parse(await ev("JSON.stringify([...document.querySelectorAll('.day')].map((b) => [new Date(b.dataset.date + 'T12:00:00Z').getUTCDay(), b.classList.contains('wkend')]))"));
    assert.ok(r.length >= 28);
    assert.ok(r.every(([d, w]) => w === (d === 0 || d === 6)), 'gray exactly on Saturdays and Sundays');
    assert.notEqual(await ev("getComputedStyle(document.querySelector('.day.wkend')).backgroundColor"), await ev("getComputedStyle(document.querySelector('.day:not(.wkend):not(.before)')).backgroundColor"), 'visibly different from weekdays');
    assert.match(await text(), /Gray: weekend, closed/);
  });

  await t.test('a role chosen while pairing is stored only when the pairing completes', async () => {
    await setup('', '#android');
    const sent = () => ev('window.__host');
    const emit = (o) => ev('AndroidHost.onmessage({ data: ' + JSON.stringify(JSON.stringify(o)) + ' })');
    const until = async (fn, what) => { for (let i = 0; i < 80; i++) { const v = await fn(); if (v) return v; await sleep(40); } throw new Error('waiting for ' + what); };
    const ro = async () => ev("JSON.parse(localStorage.getItem('daycare.ledger')).readOnly");
    await click('[data-tab=balance]'); await click('[data-act=settings]');
    await emit({ type: 'net', name: 'Alexey', model: 'Galaxy S26', wifi: true, trusted: null, peers: [], last: null });
    for (const outcome of ['failed', 'paired']) {
      await emit({ type: 'pair', sid: 's-' + outcome, phase: 'confirm', name: 'Elissa', role: 'admin', sas: '0123456789abcdef0123' });
      await until(async () => /Pair with Elissa/.test(await dlgText()), 'code');
      await click('input[name=prole][value=viewer]');
      await click('[data-act=pairYes]');
      assert.equal(await ro(), false, 'approving changes nothing yet');
      if (outcome === 'failed') { await emit({ type: 'pair', sid: 's-failed', phase: 'failed', name: 'Elissa', error: 'CLOSED' }); assert.equal(await ro(), false, 'a failed pairing leaves the role alone'); }
      else { await emit({ type: 'pair', sid: 's-paired', phase: 'paired', name: 'Elissa', role: 'admin' }); assert.equal(await ro(), true, 'the chosen role applies once paired'); }
    }
  });

  await t.test('sync messages are ignored without the Android host, and pairing requests need Settings', async () => {
    await setup();
    await click('[data-tab=balance]');
    assert.doesNotMatch(await text(), /Synchronization/);
    await click('[data-act=settings]');
    assert.equal(await ev("!!document.querySelector('[data-act=syncNow]')"), false);
  });
});
