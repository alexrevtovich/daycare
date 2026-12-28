// Local Wi-Fi synchronization protocol. Pure logic over an abstract channel, so Node tests can run two phones in memory.
// WifiSync.kt owns discovery, TLS, trust and the pairing dialogue: every frame arriving here comes from a peer it has already
// authenticated. Either phone may open the connection. Data only ever moves from the editing phone to the read-only phone, and
// always because the read-only phone asked for it: when the editing phone opens the connection it sends 'intro', and the
// read-only phone then pulls over that same connection.
import * as C from './calculator.js';

export const PROTO = 1, SCHEMA = C.SNAPSHOT_VERSION;
export const T = { first: 10000, step: 15000, snapshot: 30000, ack: 60000, confirm: 45000 }; // receive timeouts in ms; a confirmation must end before the editing phone stops waiting for the ack
const HEX64 = /^[0-9a-f]{64}$/;
const isObj = (o) => o !== null && typeof o === 'object' && !Array.isArray(o);

export class SyncError extends Error {
  constructor(code, detail, peer = false) { super(detail || code); this.code = code; this.peer = peer; }
}

// ---- hashing and comparing ----
const hex = (buf) => Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('');
export const sha256 = async (text) => hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
export async function metaOf(ledger) {
  return { ledgerId: ledger.sync.ledgerId, revision: ledger.sync.revision, hash: ledger.settings ? await sha256(C.canonical(ledger)) : null };
}
/** How the read-only phone (v) stands against the editing phone (a). Revision decides, never a clock. Only 'update' (v is an older
 *  copy of the same ledger) is applied without asking; adopt/otherLedger/ahead/diverged replace v's data after its person confirms. */
export function relate(a, v) {
  if (!a.ledgerId || !a.hash) return 'unready';
  if (v.ledgerId === null) return 'adopt'; // an unlinked phone joins the editing phone's ledger, after confirmation
  if (v.ledgerId !== a.ledgerId) return 'otherLedger';
  if (v.revision < a.revision) return 'update';
  if (v.revision > a.revision) return 'ahead';
  return v.hash === a.hash ? 'same' : 'diverged';
}
export function compat(p) { // null when both phones speak the same protocol and snapshot schema
  if (p.proto > PROTO || p.schema > SCHEMA) return 'peerNewer';
  return p.proto < PROTO || p.schema < SCHEMA ? 'peerOlder' : null;
}

// ---- one framed conversation ----
export function makeChannel(post, close = () => {}) {
  const queue = [], waiters = [];
  let end = null;
  const ch = {
    onEnd: null,
    get ended() { return end !== null; },
    send(o) { if (end) throw new SyncError('closed'); post(o); },
    push(o) { const w = waiters.shift(); if (w) w.res(o); else queue.push(o); },
    end(code = 'closed') {
      if (end) return;
      end = code;
      waiters.splice(0).forEach((w) => w.rej(new SyncError(code)));
      if (ch.onEnd) ch.onEnd();
    },
    recv(ms = T.step) {
      if (queue.length) return Promise.resolve(queue.shift());
      if (end) return Promise.reject(new SyncError(end));
      return new Promise((res, rej) => {
        const w = { res: (v) => { clearTimeout(timer); res(v); }, rej: (e) => { clearTimeout(timer); rej(e); } };
        const timer = setTimeout(() => { waiters.splice(waiters.indexOf(w), 1); rej(new SyncError('timeout')); }, ms);
        waiters.push(w);
      });
    },
    close() { ch.end('closed'); close(); },
  };
  return ch;
}

async function expect(ch, t, ms = T.step) {
  const f = await ch.recv(ms);
  if (!isObj(f) || typeof f.t !== 'string') throw new SyncError('invalid');
  if (f.t === 'error') throw new SyncError(typeof f.code === 'string' && /^[A-Za-z]{1,20}$/.test(f.code) ? f.code : 'invalid', 'peer reported', true);
  if (f.t !== t) throw new SyncError('invalid');
  return f;
}
const tell = (ch, e) => { if (!e.peer && e.code !== 'closed' && e.code !== 'timeout') { try { ch.send({ t: 'error', code: e.code }); } catch (x) { /* peer is gone */ } } };

function checkPeer(f) { // protocol, schema, role and name of a hello, intro or offer
  if (!Number.isInteger(f.proto) || !Number.isInteger(f.schema) || f.proto < 1 || f.schema < 1) throw new SyncError('invalid');
  const c = compat(f);
  if (c) throw new SyncError(c);
  if (f.role !== 'admin' && f.role !== 'viewer') throw new SyncError('invalid');
  if (typeof f.name !== 'string' || !f.name.trim() || f.name.length > 40) throw new SyncError('invalid');
}
const clash = (role) => new SyncError(role === 'admin' ? 'bothAdmin' : 'bothViewer'); // two editing phones or two read-only phones: said as such, never as a network failure
function checkMeta(f) {
  if (C.checkSync({ ledgerId: f.ledgerId, revision: f.revision }) || !(f.hash === null || (typeof f.hash === 'string' && HEX64.test(f.hash)))) throw new SyncError('invalid');
  return { ledgerId: f.ledgerId, revision: f.revision, hash: f.hash };
}

// env (supplied by the app): local() -> {role:'admin'|'viewer', name, ledger, raw}; shareable() -> the admin's ledger with a
// ledger ID; claim() -> bool and release() (one transfer at a time); confirm(parsed, relation, ch) -> bool; apply(parsed, local) (throws SyncError, leaves data untouched).

// ---- serving side: runs for every frame stream that arrives from an authenticated, trusted peer ----
export async function serve(ch, env) {
  try {
    const f = await ch.recv(T.first);
    if (!isObj(f)) throw new SyncError('invalid');
    if (f.t === 'ping') return await onPing(ch, env);
    if (f.t === 'intro' || f.t === 'hello') {
      try { return await (f.t === 'intro' ? onIntro : onHello)(ch, env, f); } catch (e) { e.transfer = true; throw e; } // lets the page tell a failed transfer from an unrelated session
    }
    throw new SyncError('invalid');
  } catch (e) { tell(ch, e); throw e; }
}
async function onPing(ch, env) {
  const me = await env.local();
  ch.send({ t: 'pong', proto: PROTO, schema: SCHEMA, role: me.role, name: me.name, model: me.model || '' });
  return { result: 'ping' };
}
async function onIntro(ch, env, f) { // the editing phone opened the connection: this read-only phone asks it for the data, over the same connection
  checkPeer(f);
  if (f.role !== 'admin') throw new SyncError('invalid'); // only the editing phone introduces itself
  const me = await env.local();
  if (me.role !== 'viewer') throw clash(me.role);
  if (!env.claim()) throw new SyncError('busy'); // one transfer at a time
  try { return await pull(ch, env); } finally { env.release(); }
}
async function onHello(ch, env, f, owned = false) { // owned: the caller already holds this phone's one transfer slot
  checkPeer(f);
  const theirs = checkMeta(f), me = await env.local();
  if (me.role !== 'admin') throw clash(me.role); // only the editing phone ever supplies data
  if (f.role !== 'viewer') throw clash(f.role)
  if (!me.ledger.settings) throw new SyncError('unready');
  if (!owned && !env.claim()) throw new SyncError('busy'); // one transfer at a time
  try {
    const led = await env.shareable(), mine = await metaOf(led); // one immutable ledger for the whole conversation
    const relation = relate(mine, theirs);
    ch.send({ t: 'offer', proto: PROTO, schema: SCHEMA, role: 'admin', name: me.name, ...mine, relation });
    if (relation === 'same' || relation === 'unready') return { result: relation };
    await expect(ch, 'get');
    ch.send({ t: 'snapshot', text: JSON.stringify(C.makeSnapshot(led, new Date().toISOString())), hash: mine.hash, ledgerId: mine.ledgerId, revision: mine.revision });
    const ack = await expect(ch, 'ack', T.ack);
    const ok = ack.ok === true && ack.revision === mine.revision && ack.hash === mine.hash;
    return { result: ok ? 'served' : 'rejected', reason: typeof ack.reason === 'string' ? ack.reason.slice(0, 20) : undefined };
  } finally { if (!owned) env.release(); }
}

// ---- initiating side ----
export async function probe(ch) { // is the trusted peer there, and compatible?
  ch.send({ t: 'ping' });
  const p = await expect(ch, 'pong');
  if (!Number.isInteger(p.proto) || !Number.isInteger(p.schema) || !['admin', 'viewer'].includes(p.role) || typeof p.name !== 'string' || p.name.length > 40) throw new SyncError('invalid');
  return { name: p.name, model: typeof p.model === 'string' ? p.model.slice(0, 40) : '', role: p.role, compat: compat(p) }; // model: optional, for display only
}
export async function announce(ch, env) { // the editing phone opened the connection: introduce itself, then serve the read-only phone's pull
  const me = await env.local();
  if (me.role !== 'admin') throw new SyncError('roles');
  try {
    ch.send({ t: 'intro', proto: PROTO, schema: SCHEMA, role: 'admin', name: me.name });
    return await onHello(ch, env, await expect(ch, 'hello', T.step), true);
  } catch (e) { tell(ch, e); throw e; }
}
export async function pull(ch, env) { // read-only phone fetches the editing phone's snapshot
  const me = await env.local();
  if (me.role !== 'viewer') throw new SyncError('roles');
  const mine = await metaOf(me.ledger);
  let asked = false; // the editing phone waits for an acknowledgement only after it was asked for the snapshot
  try {
    ch.send({ t: 'hello', proto: PROTO, schema: SCHEMA, role: 'viewer', name: me.name, ...mine });
    const o = await expect(ch, 'offer');
    checkPeer(o);
    if (o.role !== 'admin') throw clash(me.role);
    const theirs = checkMeta(o), relation = relate(theirs, mine);
    if (o.relation !== relation) throw new SyncError('invalid');
    if (relation === 'same') return { result: 'same' };
    if (relation === 'unready') throw new SyncError(relation);
    ch.send({ t: 'get' });
    asked = true;
    const s = await expect(ch, 'snapshot', T.snapshot);
    if (typeof s.text !== 'string' || s.ledgerId !== theirs.ledgerId || s.revision !== theirs.revision || s.hash !== theirs.hash) throw new SyncError('invalid');
    // the editing phone's export day is authoritative for the future-payment check, so a small clock difference cannot reject it
    const parsed = C.parseSnapshot(s.text, new Date(Date.now() + 864e5));
    if (parsed.error) throw new SyncError('invalid', parsed.error);
    const y = parsed.ledger.sync;
    if (y.ledgerId !== s.ledgerId || y.revision !== s.revision || (await sha256(C.canonical(parsed.ledger))) !== s.hash) throw new SyncError('invalid');
    if (relation !== 'update') { // every other relation replaces data that is not simply older, so a person decides
      if (!(await env.confirm(parsed, relation, ch))) throw new SyncError('declined');
      if (ch.ended) throw new SyncError('closed'); // the link dropped (or the app paused) while the person was deciding
    }
    await env.apply(parsed, me); // one coherent write; throws and changes nothing on any problem
    try { ch.send({ t: 'ack', ok: true, revision: s.revision, hash: s.hash }); } catch (e) { /* saved already; the next sync reports up to date */ }
    return { result: 'updated' };
  } catch (e) {
    try { if (asked) ch.send({ t: 'ack', ok: false, reason: String(e.code || 'invalid').slice(0, 20) }); } catch (x) { /* peer is gone */ }
    throw e;
  }
}
