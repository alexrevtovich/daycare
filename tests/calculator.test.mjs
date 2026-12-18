import test from 'node:test';
import assert from 'node:assert/strict';
import * as C from '../app/src/main/assets/calculator.js';

const { equal: eq, deepEqual: deepEq, ok } = assert;
const throws = (fn, code) => assert.throws(fn, { code });

const D = (n) => `2026-12-${String(n).padStart(2, '0')}`;
const run = (cents, o = {}) => C.calculate(
  { start: o.start ?? D(21), opening: o.opening ?? 0, payments: cents, overrides: o.ov ?? {} }, o.today ?? D(21));
const check = (r, through, remainder, due) => {
  eq(r.paidThrough, through, 'paidThrough'); eq(r.remainder, remainder, 'remainder'); eq(r.due, due, 'due');
  eq(r.fundedDays * C.RATE + r.remainder, r.total, 'funded x rate + remainder');
};

for (const [name, fn] of [
  ['plan table (section 7)', () => {
    check(run([]), null, 0, 4700);
    check(run([4699]), null, 4699, 1);
    check(run([4700]), D(21), 0, 0);
    check(run([10000]), D(22), 600, 0);
    check(run([10000], { ov: { [D(22)]: 'skipped' } }), D(23), 600, 0);
    check(run([10000], { ov: { [D(23)]: 'skipped' } }), D(22), 600, 0);
    check(run([10000], { today: D(23) }), D(22), 600, 4100);
    check(run([10000, 4100], { today: D(23) }), D(23), 0, 0);
    check(run([23500], { ov: { [D(25)]: 'closed' } }), D(28), 0, 0);
    check(run([23500], { ov: { [D(25)]: 'closed', [D(26)]: 'billable' } }), D(26), 0, 0);
  }],
  ['malformed dates are rejected without throwing', () => {
    for (const d of ['9999-99-99', '0000-00-00', '2026-13-01', '2026-02-30', '26-1-1', '', null]) eq(C.validDate(d), false, String(d));
    eq(C.validDate('2028-02-29'), true);
  }],
  ['future start and weekend start', () => {
    check(run([], { start: D(21), today: D(14) }), null, 0, 0);
    check(run([4700], { start: D(21), today: D(14) }), D(21), 0, 0);
    check(run([4700], { start: D(19), today: D(19) }), D(21), 0, 0);
    eq(run([], { start: D(19), today: D(19) }).billableDays, 0);
  }],
  ['year rollover and leap day', () => {
    check(run([4700 * 5], { start: D(28), today: D(28) }), '2027-01-01', 0, 0);
    check(run([4700 * 3], { start: '2028-02-28', today: '2028-02-28' }), '2028-03-01', 0, 0);
  }],
  ['daylight saving weekends do not shift civil dates', () => {
    check(run([4700 * 3], { start: '2027-03-12', today: '2027-03-12' }), '2027-03-16', 0, 0);
    check(run([4700 * 3], { start: '2026-10-30', today: '2026-10-30' }), '2026-11-03', 0, 0);
  }],
  ['skipping today reverses the charge; exceptions before start are ignored', () => {
    check(run([], { ov: { [D(21)]: 'skipped' } }), null, 0, 0);
    check(run([4700], { start: D(22), today: D(22), ov: { [D(21)]: 'billable', [D(18)]: 'closed' } }), D(22), 0, 0);
  }],
  ['restore absence, skip after cutoff, correct and delete payments', () => {
    eq(run([10000], { ov: { [D(22)]: 'skipped' } }).paidThrough, D(23));
    eq(run([10000], { ov: { [D(22)]: 'default' } }).paidThrough, D(22));
    eq(run([10000], { ov: { [D(24)]: 'skipped' } }).paidThrough, D(22));
    eq(run([4700, 5300]).paidThrough, D(22));
    eq(run([4700]).paidThrough, D(21));
    check(run([]), null, 0, 4700);
  }],
  ['opening credit plus cash', () => check(run([2000], { opening: 3000 }), D(21), 300, 0)],
  ['funded flags follow the paid-through date', () => {
    const ov = { [D(22)]: 'skipped' }, r = run([10000], { ov });
    deepEq([21, 22, 23, 24].map((d) => C.isFunded(D(d), D(21), r, ov)), [true, false, true, false]);
  }],
  ['unsupported amounts and dates are rejected, never looped', () => {
    throws(() => run([...Array(11).fill(C.MAX_PAYMENT), 1]), 'range');
    throws(() => run([], { opening: C.MAX_PAYMENT + 1 }), 'range');
    throws(() => run([1.5]), 'range');
    throws(() => run([], { start: '1999-12-31' }), 'range');
    throws(() => run([], { start: '2101-01-01' }), 'range');
    ok(run(Array(10).fill(C.MAX_PAYMENT), { start: C.MAX_START, today: C.MAX_START }).paidThrough, 'max credit stays in range');
  }],
  ['optimized counting matches a day-by-day reference', () => {
    let seed = 12345;
    const rnd = (n) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
    const add = (iso, n) => C.fromDay(C.toDay(iso) + n);
    for (let i = 0; i < 3000; i++) {
      const start = add('2026-01-01', rnd(400)), ov = {};
      for (let j = rnd(25); j > 0; j--) ov[add(start, rnd(120) - 10)] = C.STATUSES[rnd(4)];
      const payments = Array.from({ length: rnd(4) }, () => rnd(60000) + 1), opening = rnd(2) ? rnd(20000) : 0, today = add(start, rnd(150) - 20);
      const got = C.calculate({ start, opening, payments, overrides: ov }, today);
      const total = opening + payments.reduce((a, b) => a + b, 0), funded = Math.floor(total / C.RATE);
      let through = null, seen = 0, d = start;
      while (funded > 0 && seen < funded) { if (C.isBillable(d, ov)) { seen++; if (seen === funded) through = d; } d = add(d, 1); }
      let count = 0;
      for (d = start; d <= today; d = add(d, 1)) if (C.isBillable(d, ov)) count++;
      deepEq(got, { total, fundedDays: funded, remainder: total % C.RATE, paidThrough: through, billableDays: count, due: Math.max(0, count * C.RATE - total) },
        JSON.stringify({ start, opening, payments, ov, today }));
    }
  }],
  ['money parsing and formatting', () => {
    const cents = (s) => C.parseCents(s).cents;
    eq(cents('47'), 4700); eq(cents('47.00'), 4700); eq(cents('0.01'), 1); eq(cents('.5'), 50); eq(cents(' $100.50 '), 10050); eq(cents('47.5'), 4750);
    for (const bad of ['', 'abc', '0', '0.00', '-5', '1.234', '1,000', '1e3', '99999999999999999999', '100000.01']) ok(C.parseCents(bad).error, bad);
    eq(cents('100000.00'), C.MAX_PAYMENT);
    eq(C.formatCents(600), '$6.00'); eq(C.formatCents(1), '$0.01'); eq(C.formatCents(123450), '$1,234.50'); eq(C.editCents(4700), '47.00');
  }],
]) test(name, fn);
