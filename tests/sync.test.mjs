// Wi-Fi sync protocol: two phones talk through in-memory channels (no Android, no network).
import test from 'node:test';
import assert from 'node:assert/strict';
import * as C from '../app/src/main/assets/calculator.js';
import * as Y from '../app/src/main/assets/sync.js';

const { equal: eq, deepEqual: deepEq, ok } = assert;
const LEDGER = '3f2b8c1e-5d4a-4c6b-9e7f-0a1b2c3d4e5f', OTHER = '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d';
const pay = (id, cents = 4700) => ({ id, date: '2026-12-21', cents, note: '', createdAt: '2026-12-21T15:00:00.000Z' });
const ledger = (rev, ids = ['a'], ledgerId = LEDGER, readOnly = false) => ({
  version: 2, readOnly, updatedAt: '2026-12-21T16:00:00.000Z', settings: { start: '2026-12-21', openingCents: 0, zone: 'America/New_York' },
  payments: ids.map((i) => pay(i)), overrides: { '2026-12-22': { status: 'skipped', note: 'sick' } }, sync: rev ? { ledgerId, revision: rev } : { ledgerId: null, revision: 0 },
});

function phone(role, led, name) {
  const p = { role, name, ledger: led, raw: 1, applied: 0, confirms: 0, answer: true, failApply: null, busy: false };
  p.env = {
    local: async () => ({ role: p.role, name: p.name, ledger: p.ledger, raw: p.raw }),
    shareable: async () => p.ledger,
    confirm: async () => { p.confirms++; return p.answer; },
    apply: async (parsed, me) => {
      if (p.failApply) throw new Y.SyncError(p.failApply);
      if (p.raw !== me.raw) throw new Y.SyncError('stale');
      p.ledger = { ...parsed.ledger, readOnly: true }; p.raw++; p.applied++;
    },
    claim: () => (p.serving || p.busy ? false : (p.serving = true)), release: () => { p.serving = false; },
  };
  return p;
}
const admin = (rev = 3, ids = ['a', 'b']) => phone('admin', ledger(rev, ids), 'Alex S26');
const viewer = (rev = 1, ids = ['a'], id = LEDGER) => phone('viewer', ledger(rev, ids, id, true), 'Elissa S23');

function link() {
  let a, b;
  a = Y.makeChannel((o) => b.push(structuredClone(o)), () => b.end());
  b = Y.makeChannel((o) => a.push(structuredClone(o)), () => a.end());
  return [a, b];
}
async function sync(v, a) { // the viewer opens the connection and pulls from the admin; returns both outcomes
  const [c, s] = link();
  const srv = Y.serve(s, a.env).catch((e) => ({ error: e.code }));
  const cli = await Y.pull(c, v.env).catch((e) => ({ error: e.code }));
  c.close();
  return { cli, srv: await srv };
}
async function syncFromAdmin(a, v) { // the editing phone opens the connection: ONE link carries the intro and then the viewer's pull
  const [c, s] = link();
  const srv = Y.serve(s, v.env).catch((e) => ({ error: e.code }));
  const cli = await Y.announce(c, a.env).catch((e) => ({ error: e.code }));
  c.close();
  return { cli, srv: await srv };
}
const same = async (x, y) => eq(await Y.sha256(C.canonical(x.ledger)), await Y.sha256(C.canonical(y.ledger)));
const withT = async (t, fn) => { const old = { ...Y.T }; Object.assign(Y.T, t); try { await fn(); } finally { Object.assign(Y.T, old); } };

test('read-only phone with an older revision of the same ledger is updated', async () => {
  const a = admin(), v = viewer();
  const r = await sync(v, a);
  deepEq(r.cli, { result: 'updated' }); eq(r.srv.result, 'served');
  await same(v, a);
  deepEq(v.ledger.sync, { ledgerId: LEDGER, revision: 3 });
  eq(v.ledger.readOnly, true); eq(v.ledger.payments.length, 2);
  eq(a.ledger.readOnly, false); eq(a.applied, 0, 'the editing phone is never written');
});
test('repeating a sync is a no-op: same revision and hash, nothing duplicated or advanced', async () => {
  const a = admin(), v = viewer();
  await sync(v, a);
  const raw = v.raw, again = await sync(v, a);
  deepEq(again.cli, { result: 'same' }); eq(again.srv.result, 'same');
  eq(v.raw, raw); eq(v.ledger.payments.length, 2); eq(v.ledger.sync.revision, 3);
});
test('lost acknowledgement: the viewer saved, the next request detects it', async () => {
  const a = admin(), v = viewer();
  const [c, s] = link();
  const srv = Y.serve(s, a.env).catch((e) => ({ error: e.code }));
  const origSend = s.send; // the editing phone's side drops the link right after sending the snapshot
  s.send = (o) => { origSend(o); if (o.t === 'snapshot') s.close(); };
  const cli = await Y.pull(c, v.env);
  eq(cli.result, 'updated'); eq(v.applied, 1);
  ok((await srv).error, 'the editing phone saw no final success');
  deepEq((await sync(v, a)).cli, { result: 'same' });
  eq(v.ledger.payments.length, 2);
});
test('unlinked viewer adopts the editing phone ledger only after confirmation', async () => {
  const a = admin(), v = viewer(0, ['x', 'y', 'z']);
  v.answer = false;
  const no = await sync(v, a);
  eq(no.cli.error, 'declined'); eq(v.applied, 0); eq(v.ledger.payments.length, 3); eq(no.srv.result, 'rejected');
  v.answer = true;
  eq((await sync(v, a)).cli.result, 'updated');
  eq(v.confirms, 2); await same(v, a); eq(v.ledger.sync.ledgerId, LEDGER);
  const empty = phone('viewer', C.emptyLedger(), 'Fresh');
  eq((await sync(empty, a)).cli.result, 'updated'); eq(empty.ledger.payments.length, 2);
});
test('histories that do not line up replace the read-only phone only after it confirms', async () => {
  for (const [name, mkv, mka] of [
    ['viewer ahead', () => viewer(5), () => admin(3)],
    ['different ledger', () => viewer(2, ['a'], OTHER), () => admin(3)],
    ['same revision, different content', () => viewer(3, ['q']), () => admin(3)],
  ]) {
    const v = mkv(), a = mka(), before = v.raw;
    v.answer = false;
    const no = await sync(v, a);
    eq(no.cli.error, 'declined', name); eq(no.srv.result, 'rejected', name); eq(v.raw, before, name); eq(v.applied, 0, name); eq(v.confirms, 1, name);
    v.answer = true;
    eq((await sync(v, a)).cli.result, 'updated', name);
    await same(v, a); deepEq(v.ledger.sync, a.ledger.sync, name); eq(v.ledger.readOnly, true, name);
    eq((await sync(v, a)).cli.result, 'same', name);
  }
  const noData = phone('admin', C.emptyLedger(), 'A');
  eq((await sync(viewer(), noData)).cli.error, 'unready');
});
test('roles are enforced at both ends', async () => {
  const bothViewers = await sync(viewer(), phone('viewer', ledger(3, ['a'], LEDGER, true), 'B'));
  eq(bothViewers.cli.error, 'bothViewer'); eq(bothViewers.srv.error, 'bothViewer');
  const bothAdmins = await syncFromAdmin(admin(), admin());
  eq(bothAdmins.cli.error, 'bothAdmin'); eq(bothAdmins.srv.error, 'bothAdmin');
  eq((await sync(phone('admin', ledger(1), 'x'), admin())).cli.error, 'roles', 'the editing phone cannot pull');
  const a = admin(), before = a.raw;
  const [c, s] = link();
  const srv = Y.serve(s, a.env).catch((e) => e.code);
  c.send({ t: 'snapshot', text: JSON.stringify(C.makeSnapshot(ledger(9, ['evil']), new Date().toISOString())), hash: 'x', ledgerId: LEDGER, revision: 9 });
  eq(await srv, 'invalid'); eq(a.raw, before); eq(a.ledger.payments.length, 2);
  eq((await c.recv()).t, 'error');
});
test('unsupported protocol or schema asks for an update', async () => {
  const mk = async (patch) => {
    const a = admin(), [c, s] = link(), srv = Y.serve(s, a.env).catch((e) => e.code);
    c.send({ t: 'hello', proto: 1, schema: 2, role: 'viewer', name: 'v', ledgerId: null, revision: 0, hash: null, ...patch });
    return { code: await srv, reply: await c.recv() };
  };
  eq((await mk({ proto: 2 })).code, 'peerNewer'); eq((await mk({ schema: 3 })).code, 'peerNewer');
  eq((await mk({ schema: 1 })).code, 'peerOlder'); eq((await mk({ proto: 0 })).code, 'invalid');
  eq((await mk({ schema: 'x' })).code, 'invalid');
  deepEq(Y.compat({ proto: 1, schema: 2 }), null);
});
test('malformed hello and offer fields are rejected', async () => {
  for (const patch of [{ ledgerId: 'nope' }, { revision: -1 }, { revision: 1.5 }, { hash: 'abc' }, { name: '' }, { name: 'x'.repeat(41) }, { role: 'admin' }, { ledgerId: LEDGER, revision: 0 }]) {
    const a = admin(), [c, s] = link(), srv = Y.serve(s, a.env).catch((e) => e.code);
    c.send({ t: 'hello', proto: 1, schema: 2, role: 'viewer', name: 'v', ledgerId: null, revision: 0, hash: null, ...patch });
    ok(['invalid', 'roles', 'bothAdmin'].includes(await srv), JSON.stringify(patch));
  }
  const a = admin(), [c, s] = link(), srv = Y.serve(s, a.env).catch((e) => e.code);
  c.send({ t: 'bogus' }); eq(await srv, 'invalid');
  const [c2, s2] = link(), srv2 = Y.serve(s2, a.env).catch((e) => e.code);
  c2.send('not an object'); eq(await srv2, 'invalid');
});

// A scripted editing phone lets the test send damaged data to a real viewer.
async function scripted(v, script) {
  const [c, s] = link();
  const cli = Y.pull(c, v.env).catch((e) => ({ error: e.code }));
  const hello = await s.recv();
  eq(hello.t, 'hello');
  await script(s, hello);
  const r = await cli;
  c.close();
  return r;
}
const goodOffer = async (led, patch = {}) => ({ t: 'offer', proto: 1, schema: 2, role: 'admin', name: 'A', ...(await Y.metaOf(led)), relation: 'update', ...patch });
const goodSnap = async (led) => ({ t: 'snapshot', text: JSON.stringify(C.makeSnapshot(led, new Date().toISOString())), ...(await Y.metaOf(led)) });
test('damaged transfers are rejected before anything is written', async () => {
  const led = ledger(3, ['a', 'b']);
  const cases = {
    'hash mismatch': async (s) => { s.send(await goodOffer(led)); await s.recv(); s.send({ ...(await goodSnap(led)), hash: '0'.repeat(64) }); },
    'content differs from its hash': async (s) => {
      s.send(await goodOffer(led)); await s.recv();
      const snap = JSON.parse((await goodSnap(led)).text); snap.payments[0].cents = 1; snap.totals.paymentCents = 1 + 4700;
      s.send({ ...(await goodSnap(led)), text: JSON.stringify(snap) });
    },
    'ledger id differs': async (s) => { s.send(await goodOffer(led)); await s.recv(); s.send({ ...(await goodSnap(led)), ledgerId: OTHER }); },
    'revision differs from the offer': async (s) => { s.send(await goodOffer(led)); await s.recv(); s.send({ ...(await goodSnap(led)), revision: 4 }); },
    'not a snapshot': async (s) => { s.send(await goodOffer(led)); await s.recv(); s.send({ t: 'snapshot', text: '{"x":1}', ...(await Y.metaOf(led)) }); },
    'text is not a string': async (s) => { s.send(await goodOffer(led)); await s.recv(); s.send({ ...(await goodSnap(led)), text: { a: 1 } }); },
    'wrong frame': async (s) => { s.send(await goodOffer(led)); await s.recv(); s.send({ t: 'offer' }); },
    'offer lies about the relation': async (s) => { s.send(await goodOffer(led, { relation: 'same' })); },
    'offer from a viewer': async (s) => { s.send(await goodOffer(led, { role: 'viewer' })); },
    'offer with a bad revision': async (s) => { s.send(await goodOffer(led, { revision: 'x' })); },
    'truncated: link drops after the offer': async (s) => { s.send(await goodOffer(led)); await s.recv(); s.close(); },
    'link drops at once': async (s) => { s.close(); },
  };
  for (const [name, script] of Object.entries(cases)) {
    const v = viewer(), before = v.raw, r = await scripted(v, script);
    ok(r.error, name); eq(v.raw, before, name); eq(v.applied, 0, name); eq(v.ledger.payments.length, 1, name);
  }
});
test('a silent peer times out and nothing changes', async () => {
  await withT({ step: 40, snapshot: 40, first: 40 }, async () => {
    const v = viewer();
    eq((await scripted(v, async () => {})).error, 'timeout');
    eq((await scripted(v, async (s) => { s.send(await goodOffer(ledger(3, ['a', 'b']))); await s.recv(); })).error, 'timeout');
    eq(v.applied, 0);
  });
});
test('storage failure or a concurrent local change keeps the old data; retry works', async () => {
  const a = admin(), v = viewer();
  v.failApply = 'storage';
  let r = await sync(v, a);
  eq(r.cli.error, 'storage'); eq(r.srv.result, 'rejected'); eq(v.ledger.payments.length, 1);
  v.failApply = null;
  const stale = viewer(0, ['x']);
  stale.env.confirm = async () => { stale.raw++; return true; }; // the stored data changes while the dialog is open
  eq((await sync(stale, a)).cli.error, 'stale'); eq(stale.ledger.payments.length, 1);
  eq((await sync(v, a)).cli.result, 'updated');
});
test('the transmitted snapshot stays consistent when the editing phone edits mid-transfer', async () => {
  const a = admin(3, ['a', 'b']), v = viewer();
  const first = a.env.shareable;
  a.env.shareable = async () => { const l = await first(); a.ledger = ledger(4, ['a', 'b', 'c']); return l; }; // edit lands right after the capture
  await sync(v, a);
  eq(v.ledger.sync.revision, 3); eq(v.ledger.payments.length, 2);
  a.env.shareable = first;
  await sync(v, a);
  eq(v.ledger.sync.revision, 4); eq(v.ledger.payments.length, 3);
});
test('the editing phone can start the sync: one connection, the read-only phone still pulls, the editing phone is never written', async () => {
  const a = admin(), v = viewer();
  const r = await syncFromAdmin(a, v);
  eq(r.cli.result, 'served'); eq(r.srv.result, 'updated');
  await same(v, a); eq(v.ledger.readOnly, true); eq(a.applied, 0); eq(a.ledger.readOnly, false);
  const again = await syncFromAdmin(a, v);
  eq(again.cli.result, 'same'); eq(again.srv.result, 'same'); eq(v.ledger.payments.length, 2);
  eq((await sync(v, a)).cli.result, 'same', 'either phone can start the next one');
});
test('starting from the editing phone keeps every confirmation, busy and role protection', async () => {
  const a = admin(), v = viewer(0, ['x']);
  v.answer = false;
  const no = await syncFromAdmin(a, v);
  eq(no.srv.error, 'declined'); eq(no.cli.result, 'rejected'); eq(v.applied, 0); eq(v.confirms, 1);
  v.answer = true; v.busy = true;
  eq((await syncFromAdmin(a, v)).cli.error, 'busy'); eq(v.applied, 0);
  v.busy = false;
  eq((await syncFromAdmin(a, v)).cli.result, 'served'); await same(v, a);
  eq((await syncFromAdmin(viewer(), v)).cli.error, 'roles', 'a read-only phone cannot announce');
  const [c, s] = link(), srv = Y.serve(s, v.env).catch((e) => e.code);
  c.send({ t: 'intro', proto: 1, schema: 2, role: 'viewer', name: 'x' });
  eq(await srv, 'invalid', 'only the editing phone introduces itself');
});
test('lost acknowledgement when the editing phone started: the viewer saved, the next sync reports up to date', async () => {
  const a = admin(), v = viewer();
  const [c, s] = link();
  const srv = Y.serve(s, v.env).catch((e) => ({ error: e.code }));
  const sendS = s.send; s.send = (o) => { sendS(o); if (o.t === 'ack') s.close(); }; // the viewer saves, sends its ack, and the link dies before the editing phone reads it
  const cli = await Y.announce(c, a.env).catch((e) => ({ error: e.code }));
  await srv;
  ok(cli.error || cli.result, 'the editing phone saw an outcome'); eq(v.applied, 1);
  eq((await syncFromAdmin(a, v)).cli.result, 'same'); eq(v.ledger.payments.length, 2);
});
test('probe reports name, role and compatibility', async () => {
  const [c, s] = link(), srv = Y.serve(s, admin().env);
  deepEq(await Y.probe(c), { name: 'Alex S26', model: '', role: 'admin', compat: null }); await srv;
  const [c3, s3] = link();
  s3.recv().then(() => s3.send({ t: 'pong', proto: 1, schema: 2, role: 'viewer', name: 'n', model: 'Galaxy S23' }));
  eq((await Y.probe(c3)).model, 'Galaxy S23', 'the optional model is carried for display');
  const [c4, s4] = link();
  s4.recv().then(() => s4.send({ t: 'pong', proto: 1, schema: 2, role: 'viewer', name: 'n', model: 42 }));
  eq((await Y.probe(c4)).model, '', 'a malformed model is ignored, not an error');
  const [c2, s2] = link();
  s2.recv().then(() => s2.send({ t: 'pong', proto: 1, schema: 3, role: 'admin', name: 'n' }));
  eq((await Y.probe(c2)).compat, 'peerNewer');
});
test('relation table', () => {
  const a = { ledgerId: LEDGER, revision: 3, hash: 'h' };
  eq(Y.relate(a, { ledgerId: null, revision: 0, hash: null }), 'adopt');
  eq(Y.relate(a, { ledgerId: LEDGER, revision: 2, hash: 'x' }), 'update');
  eq(Y.relate(a, { ledgerId: LEDGER, revision: 3, hash: 'h' }), 'same');
  eq(Y.relate(a, { ledgerId: LEDGER, revision: 3, hash: 'x' }), 'diverged');
  eq(Y.relate(a, { ledgerId: LEDGER, revision: 4, hash: 'x' }), 'ahead');
  eq(Y.relate(a, { ledgerId: OTHER, revision: 1, hash: 'x' }), 'otherLedger');
  eq(Y.relate({ ledgerId: null, revision: 0, hash: null }, a), 'unready');
});
test('hash ignores order, role and metadata but sees real changes', async () => {
  const x = ledger(3, ['a', 'b']), y = ledger(9, ['b', 'a'], OTHER, true);
  eq((await Y.metaOf(x)).hash, (await Y.metaOf(y)).hash);
  eq((await Y.metaOf(x)).hash.length, 64);
  ok((await Y.metaOf(x)).hash !== (await Y.metaOf(ledger(3, ['a']))).hash);
  eq((await Y.metaOf(C.emptyLedger())).hash, null);
});

test('a link that drops while the person decides cannot replace data afterwards', async () => {
  const a = admin(), v = viewer(0, ['x']);
  const [c, s] = link();
  const srv = Y.serve(s, a.env).catch((e) => e.code);
  v.env.confirm = async () => { s.close(); await new Promise((r) => setTimeout(r, 5)); return true; }; // link dies, then the person says yes
  const r = await Y.pull(c, v.env).catch((e) => e.code);
  eq(r, 'closed'); eq(v.applied, 0); eq(v.ledger.payments.length, 1);
  await srv;
});
