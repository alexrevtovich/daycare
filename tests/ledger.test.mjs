import test from 'node:test';
import assert from 'node:assert/strict';
import * as L from '../app/src/main/assets/calculator.js';

const C = L;
const { equal: eq, deepEqual: deepEq, ok } = assert;

const LEDGER = '3f2b8c1e-5d4a-4c6b-9e7f-0a1b2c3d4e5f';
const sample = () => ({
  version: 2, readOnly: false, updatedAt: '2026-12-22T09:00:00.000Z', sync: { ledgerId: LEDGER, revision: 3 },
  settings: { start: '2026-12-21', openingCents: 1000, zone: 'America/New_York' },
  payments: [{ id: 'a', date: '2026-12-21', cents: 4700, note: 'cash', createdAt: '2026-12-21T15:00:00.000Z' },
    { id: 'b', date: '2026-12-22', cents: 4700, note: '', createdAt: '2026-12-22T15:00:00.000Z' }],
  overrides: { '2026-12-25': { status: 'closed', note: 'Xmas' }, '2026-12-24': { status: 'default', note: 'only a note' } },
});
const NOW = new Date('2026-12-22T15:00:00Z');
const parse = (t) => L.parseSnapshot(t, NOW);
const snap = (l = sample()) => JSON.stringify(L.makeSnapshot(l, '2026-12-22T10:00:00.000Z'));
const mutate = (fn) => { const s = JSON.parse(snap()); fn(s); return JSON.stringify(s); };
const rec = (fn) => { const r = sample(); fn(r); return JSON.stringify(r); };

for (const [name, fn] of [
  ['snapshot round trip keeps IDs, notes, overrides and totals; role is not exported', () => {
    const r = parse(snap());
    ok(!r.error, r.error);
    const want = sample();
    deepEq(r.ledger.payments, want.payments); deepEq(Object.keys(r.ledger.overrides).sort().map((k) => r.ledger.overrides[k]), Object.keys(want.overrides).sort().map((k) => want.overrides[k])); deepEq(r.ledger.settings, want.settings);
    eq(r.ledger.readOnly, true, 'receiving phone defaults to read-only');
    eq(r.exportedAt, '2026-12-22T10:00:00.000Z');
    deepEq(L.compute(r.ledger, '2026-12-23'), L.compute(want, '2026-12-23'));
    ok(!('readOnly' in JSON.parse(snap())), 'readOnly must not be exported');
  }],
  ['re-importing the same snapshot cannot duplicate payments', () => {
    eq(parse(snap()).ledger.payments.length, parse(snap()).ledger.payments.length);
    eq(parse(snap()).ledger.payments.length, 2);
  }],
  ['corrupt or inconsistent snapshots are rejected', () => {
    const bad = {
      'not json': '{oops', 'wrong format': mutate((s) => { s.format = 'x'; }), 'newer version': mutate((s) => { s.version = 3; }),
      'bad time': mutate((s) => { s.exportedAt = 'nope'; }), 'bad start': mutate((s) => { s.settings.start = '2026-02-30'; }),
      'start out of range': mutate((s) => { s.settings.start = '1990-01-01'; }), 'bad zone': mutate((s) => { s.settings.zone = 'Mars/Base'; }),
      'negative opening': mutate((s) => { s.settings.openingCents = -1; }),
      'duplicate id': mutate((s) => { s.payments[1].id = 'a'; }), 'zero payment': mutate((s) => { s.payments[0].cents = 0; }),
      'fractional payment': mutate((s) => { s.payments[0].cents = 1.5; }), 'huge payment': mutate((s) => { s.payments[0].cents = 1e12; }),
      'bad payment date': mutate((s) => { s.payments[0].date = '12/21/2026'; }), 'bad created': mutate((s) => { s.payments[0].createdAt = 'x'; }),
      'totals mismatch': mutate((s) => { s.totals.paymentCents += 1; }), 'count mismatch': mutate((s) => { s.totals.payments = 5; }),
      'duplicate day': mutate((s) => { s.overrides[1].date = s.overrides[0].date; }), 'bad status': mutate((s) => { s.overrides[0].status = 'WEIRD'; }),
      'empty default row': mutate((s) => { s.overrides[0] = { date: '2026-12-26', status: 'default', note: '' }; s.totals.overrides = 2; }),
      'overflow total': mutate((s) => {
        s.payments = Array.from({ length: 11 }, (_, i) => ({ id: 'p' + i, date: '2026-12-21', cents: 10000000, note: '', createdAt: '2026-12-21T00:00:00Z' }));
        s.totals = { payments: 11, paymentCents: 110000000, overrides: 2 };
      }),
    };
    for (const [name, text] of Object.entries(bad)) ok(parse(text).error, name);
    ok(parse('x'.repeat(L.MAX_FILE + 1)).error, 'oversize');
  }],
  ['stored record: valid, missing fields, malformed JSON and unsupported versions', () => {
    const good = L.parseRecord(JSON.stringify(sample()));
    ok(!good.error, good.error);
    eq(Object.keys(good.ledger.overrides).length, 2);
    ok(L.parseRecord(JSON.stringify(L.emptyLedger())).ledger.settings === null, 'setup record');
    for (const [name, text] of Object.entries({
      malformed: '{broken', 'newer version': rec((r) => { r.version = 99; }), 'no version': rec((r) => { delete r.version; }),
      'role not boolean': rec((r) => { r.readOnly = 'no'; }), 'negative payment': rec((r) => { r.payments[0].cents = -5; }),
      'bad override status': rec((r) => { r.overrides['2026-12-25'].status = 'x'; }), 'array not object': '[]',
    })) ok(L.parseRecord(text).error, name);
    eq(L.parseRecord(rec((r) => { r.version = 99; })).error.includes('newer'), true);
  }],
  ['record without setup but with entries is rejected, not silently overwritten', () => {
    ok(L.parseRecord(rec((r) => { r.settings = null; })).error, 'payments but no settings');
    ok(L.parseRecord(rec((r) => { r.settings = null; r.payments = []; })).error, 'overrides but no settings');
    ok(!L.parseRecord(rec((r) => { r.settings = null; r.payments = []; r.overrides = {}; })).error, 'empty setup record is fine');
  }],
  ['malformed dates in records and snapshots give errors, never exceptions', () => {
    ok(parse(mutate((s) => { s.payments[0].date = '9999-99-99'; })).error);
    ok(parse(mutate((s) => { s.settings.start = '9999-99-99'; })).error);
    ok(L.parseRecord(rec((r) => { r.overrides = { '9999-99-99': { status: 'closed', note: '' } }; })).error);
  }],
  ['snapshot with a payment dated after the export is rejected', () => {
    ok(parse(mutate((s) => { s.payments[0].date = '2026-12-23'; })).error, 'export is 2026-12-22');
    ok(!parse(mutate((s) => { s.payments[0].date = '2026-12-22'; })).error, 'same day is fine');
  }],
  ['snapshot dated in the future cannot smuggle in future payments', () => {
    const r = parse(mutate((x) => { x.exportedAt = '2027-01-10T10:00:00.000Z'; x.payments[0].date = '2027-01-05'; }));
    ok(r.error, 'future export + future payment');
    ok(!parse(mutate((x) => { x.exportedAt = '2027-01-10T10:00:00.000Z'; })).error, 'future export time alone is fine');
  }],
  ['ledger size cap keeps every saved ledger exportable', () => {
    ok(!L.recordTooLarge(JSON.stringify(sample())));
    ok(L.recordTooLarge('x'.repeat(L.MAX_RECORD + 1)));
    ok(L.recordTooLarge('é'.repeat(L.MAX_RECORD / 2 + 1)), 'counts bytes, not characters');
    ok(L.MAX_RECORD < L.MAX_FILE);
  }],
  ['snapshot ages are compared as instants, not strings', () => {
    ok(L.isOlder('2026-12-22T10:00:00+05:00', '2026-12-22T09:00:00Z'), '05:00Z is before 09:00Z though it sorts later');
    ok(!L.isOlder('2026-12-22T10:00:00Z', '2026-12-22T10:00:00Z'));
    ok(L.isOlder('2026-12-22T09:00:00.000Z', '2026-12-22T10:00:00.000Z'));
  }],
  ['default override without a note is dropped on load', () => {
    const r = L.parseRecord(rec((x) => { x.overrides['2026-12-26'] = { status: 'default', note: '' }; }));
    ok(!r.error && !r.ledger.overrides['2026-12-26']);
  }],
  ['today follows the daycare zone, not the device', () => {
    const t = new Date('2026-12-22T03:30:00Z'); // still Dec 21 in New York
    eq(L.todayIn('America/New_York', t), '2026-12-21'); eq(L.todayIn('Asia/Tokyo', t), '2026-12-22');
    eq(L.todayIn('America/New_York', new Date('2027-03-14T06:59:00Z')), '2027-03-14');
    eq(L.todayIn('America/New_York', new Date('2027-03-14T07:00:00Z')), '2027-03-14');
  }],
  ['IDs are unique v4-shaped strings', () => {
    const ids = new Set(Array.from({ length: 200 }, () => L.newId(globalThis.crypto)));
    eq(ids.size, 200);
    ok(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test([...ids][0]));
  }],
  ['shared calculation uses payments, opening credit and statuses', () => {
    const r = L.compute(sample(), '2026-12-22');
    eq(r.total, 10400); eq(r.fundedDays, 2); eq(r.paidThrough, '2026-12-22'); eq(C.RATE, 4700);
  }],
  ['v1 records and v1 snapshot files still load, as unlinked data', () => {
    const v1 = rec((r) => { r.version = 1; delete r.sync; });
    const r = L.parseRecord(v1);
    ok(!r.error, r.error);
    eq(r.ledger.version, 2); deepEq(r.ledger.sync, { ledgerId: null, revision: 0 });
    eq(r.ledger.payments.length, 2);
    const old = mutate((x) => { x.version = 1; delete x.sync; });
    const i = parse(old);
    ok(!i.error, i.error);
    deepEq(i.ledger.sync, { ledgerId: null, revision: 0 });
  }],
  ['snapshots carry the ledger identity and revision; sync data is validated', () => {
    deepEq(JSON.parse(snap()).sync, { ledgerId: LEDGER, revision: 3 });
    deepEq(parse(snap()).ledger.sync, { ledgerId: LEDGER, revision: 3 });
    for (const [name, y] of Object.entries({
      'bad id': { ledgerId: 'x', revision: 3 }, 'id without revision': { ledgerId: LEDGER, revision: 0 }, 'revision without id': { ledgerId: null, revision: 2 },
      negative: { ledgerId: LEDGER, revision: -1 }, fractional: { ledgerId: LEDGER, revision: 1.5 }, huge: { ledgerId: LEDGER, revision: 2e9 }, missing: undefined,
    })) {
      ok(parse(mutate((x) => { x.sync = y; })).error, 'snapshot ' + name);
      ok(L.parseRecord(rec((x) => { x.sync = y; })).error, 'record ' + name);
    }
    ok(!parse(mutate((x) => { x.sync = { ledgerId: null, revision: 0 }; })).error);
  }],
  ['content hash input is deterministic and excludes role, times and sync metadata', () => {
    const a = sample(), b = sample();
    b.payments.reverse(); b.readOnly = true; b.updatedAt = '2030-01-01T00:00:00.000Z'; b.sync = { ledgerId: null, revision: 0 };
    eq(L.canonical(a), L.canonical(b));
    b.payments[0].cents += 1;
    ok(L.canonical(a) !== L.canonical(b));
    const c = sample(); c.overrides['2026-12-25'].note = 'other';
    ok(L.canonical(a) !== L.canonical(c));
    const d = sample(); d.settings.openingCents += 1;
    ok(L.canonical(a) !== L.canonical(d));
    ok(!L.canonical(a).includes(LEDGER));
  }],
  ['restoring never rolls an editing phone back; a read-only phone takes the file as it is', () => {
    const cur = { ledgerId: LEDGER, revision: 7 }, same = (r) => ({ ledgerId: LEDGER, revision: r }), other = { ledgerId: '11111111-1111-4111-8111-111111111111', revision: 2 };
    deepEq(L.restoredSync(cur, same(4), true), same(8)); // older file, same ledger: a new revision
    deepEq(L.restoredSync(cur, same(9), true), same(10));
    deepEq(L.restoredSync(cur, { ledgerId: null, revision: 0 }, true), same(8)); // legacy file keeps the editing phone's ledger
    deepEq(L.restoredSync(cur, other, true), other); // explicit replacement by another ledger
    deepEq(L.restoredSync(cur, same(4), false), same(4)); // read-only phones mirror the file
    deepEq(L.restoredSync({ ledgerId: null, revision: 0 }, same(4), true), same(4));
  }],
]) test(name, fn);
