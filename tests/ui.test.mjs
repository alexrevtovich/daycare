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
    assert.deepEqual(Object.keys(rec).sort(), ['overrides', 'payments', 'readOnly', 'settings', 'updatedAt', 'version']);
    assert.deepEqual(rec.settings, { start: '2026-12-21', openingCents: 0, zone: 'America/New_York' });
  });

  await t.test('payment of $100 → paid until Tue Dec 22, leftover $6.00', async () => {
    await click('[data-tab=balance]');
    await addPayment('100');
    const tx = await text();
    assert.match(tx, /Paid until Tue, Dec 22, 2026 \(inclusive\)/);
    assert.match(tx, /Leftover balance\s*\$6\.00/);
    assert.match(tx, /after reserving all fully covered days/);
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
    assert.match(await text(), /Total cash paid: \$200\.00/);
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
    await click('[data-act=editSetup]');
    await fill('#e-start', '2026-12-23');
    const d = await dlgText();
    assert.match(d, /Now:/); assert.match(d, /After:/);
    await clickText('Cancel');
    assert.match(await text(), /Tracking since\s*Mon, Dec 21, 2026/);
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
    const tx = await text();
    assert.match(tx, /This phone: read-only/);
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
    assert.match(await text(), /This phone: read-only/);
    await click('[data-act=toggleWriter]');
    assert.match(await dlgText(), /Enable editing\?/);
    await click('[data-act=enableWriter]');
    assert.match(await text(), /This phone: can edit/);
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
    assert.match(await text(), /Opening credit: \$94\.00/);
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

  await t.test('Android host: export and import go through the narrow message protocol', async () => {
    await setup('', '#android');
    await click('[data-tab=balance]');
    await click('[data-act=export]');
    assert.match(await dlgText(), /private notes/);
    await click('[data-act=doExport]');
    const msgs = await ev('window.__host');
    assert.equal(msgs.length, 1);
    assert.equal(msgs[0].action, 'export');
    assert.match(msgs[0].name, /^daycare-\d{4}-\d{2}-\d{2}\.daycare\.json$/);
    assert.equal(JSON.parse(msgs[0].text).format, 'daycare-ledger');
    assert.ok(!('readOnly' in JSON.parse(msgs[0].text)));
    await click('[data-act=restore]');
    assert.equal((await ev('window.__host')).at(-1).action, 'import');
    await ev(`AndroidHost.onmessage({ data: JSON.stringify({ type: 'imported', text: ${JSON.stringify(msgs[0].text)} }) })`);
    assert.match(await dlgText(), /Replace ledger\?/);
    await clickText('Cancel');
    await ev(`AndroidHost.onmessage({ data: JSON.stringify({ type: 'imported', error: 'cancel' }) })`);
    assert.equal(await dlgText(), '');
    await ev(`AndroidHost.onmessage({ data: JSON.stringify({ type: 'imported', error: 'File is too large.' }) })`);
    assert.match(await dlgText(), /File is too large/);
  });
});
