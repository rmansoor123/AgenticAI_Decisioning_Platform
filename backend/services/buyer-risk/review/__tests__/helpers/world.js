// The tables a review reads and a decision writes, in a SQLite in memory (tests and the fixture server only, never the app), and one invented
// return or buyer check for each state of the page.
import { day, deps, fakeDb, NOW } from '../../../facts/__tests__/helpers/fake-db.js';

const PK = { cases: 'case_id', buyer_checks: 'check_id' };

/** db: as db_ops. broken: "read cases", "write returns" and so on -> 'fail' or 'hang'; the tables of the facts: facts.broken. */
export function createWorld() {
  const facts = fakeDb();
  const sql = facts.sqlite;
  for (const [table, pk] of Object.entries(PK)) sql.exec(`CREATE TABLE ${table} (${pk} TEXT PRIMARY KEY, data TEXT, created_at TEXT, updated_at TEXT)`);
  const broken = new Map();
  const works = async (name) => {
    if (broken.get(name) === 'fail') throw new Error(`${name} failed`);
    if (broken.get(name) === 'hang') await new Promise(() => {});
  };
  const rowOf = (row) => (row ? { ...row, data: JSON.parse(row.data) } : null);
  const world = {
    facts, broken, writes: [], beforeWrite: null,
    put(table, key, id, data) { sql.prepare(`INSERT OR REPLACE INTO ${table} (${key}, data, created_at) VALUES (?, ?, ?)`).run(id, JSON.stringify(data), data.createdAt ?? ''); },
    get(table, key, id) { return rowOf(sql.prepare(`SELECT * FROM ${table} WHERE ${key} = ?`).get(id))?.data; },
    cases: () => sql.prepare('SELECT data FROM cases').all().map(c => JSON.parse(c.data)),
    db: {
      getById: async (table, key, id) => { await works(`read ${table}`); return rowOf(sql.prepare(`SELECT * FROM ${table} WHERE ${key} = ?`).get(id)); },
      insert: async (table, key, id, data) => { await works(`write ${table}`); await world.beforeWrite?.(table); world.put(table, key, id, data); return { changes: 1 }; },
      getAll: async (table) => sql.prepare(`SELECT * FROM ${table}`).all().map(rowOf),
      query: async (table, where, params, limit) => {
        if (table !== 'cases') return facts.query(table, where, params, limit);
        await works('read cases');
        return sql.prepare(`SELECT * FROM cases WHERE ${where} LIMIT ?`).all(...params, limit).map(rowOf);
      },
      run: async (text, params) => {
        const table = /^UPDATE (\w+)/.exec(text)[1];
        await works(`write ${table}`);
        await world.beforeWrite?.(table);
        const { changes } = sql.prepare(text).run(...params);
        world.writes.push({ table, changes });
        return { changes };
      },
    },
  };
  return world;
}
export { day, NOW };
/** What reviewOf needs beside the world. */
export const reading = (over) => { const { db: _db, ...rest } = deps(null, over); return { deps: rest }; };

const proposal = (decision, reasoning) => ({ riskScore: 55, riskAssessment: { decision, riskScore: 55, confidence: 0.6, reasoning, agentId: 'X', missingChecks: [], evaluatedAt: day(-1) } });
const NO_ORDER = 'No single approved transaction is on record for this order, so the amount and the buyer could not be compared: a person has to look at it';
const NO_PURCHASE = 'No approved purchase of this buyer is on record, so the checks of chargebacks and disputes say nothing: a person has to look at it';
const DECISION = { at: day(-0.5), reviewer: 'Kim', reason: 'Spoke with the shop, the parcel came back.', proposal: { decision: 'INVESTIGATE', reasoning: NO_ORDER, evaluatedAt: day(-1) } };

function purchase(world, n, over = {}) {
  const transactionId = `TXN-${n}`;
  world.facts.put('transactions', transactionId, { transactionId, orderId: `ORD-${n}`, buyerId: `BUY-${n}`, sellerId: 'SLR-1', type: 'PURCHASE', amount: 80, currency: 'USD', status: 'APPROVE', createdAt: day(-20), ...over });
}
function parcel(world, n, over = {}) {
  world.facts.put('shipments', `SHP-${n}`, { shipmentId: `SHP-${n}`, orderId: `ORD-${n}`, transactionId: `TXN-${n}`, sellerId: 'SLR-1', status: 'DELIVERED', createdAt: day(-19), actualDelivery: day(-15), ...over });
}
const known = (world, n) => { purchase(world, n); parcel(world, n); };

/** name -> { about: what it shows, before(world, n): records beside it, row: more fields, isCase: false when it has no open case, server: how the
 *  fixture server treats it, and words for the status }. The buyer is BUY-n, the order ORD-n. */
const SHARED = {
  known: { about: 'Order, payment and delivery are on record', before: known },
  unknown: { about: 'Nothing is on record' },
  refusal: { about: 'The agent proposes to refuse', refuse: true, before: known },
  gift: { about: 'The order names another buyer', before: (w, n) => { purchase(w, n, { buyerId: 'BUY-FRIEND' }); parcel(w, n); } },
  disputed: { about: 'The order was disputed', before: (w, n) => { purchase(w, n, { status: 'DISPUTED' }); parcel(w, n); } },
  crowd: { about: 'Two approved orders of two buyers under one number', before: (w, n) => { known(w, n); purchase(w, `${n}-2`, { orderId: `ORD-${n}` }); } },
  many: { about: 'Many returns name this buyer', before: (w, n) => { known(w, n); for (let i = 0; i < 6; i++) w.facts.put('returns', `RET-${n}-${i}`, { returnId: `RET-${n}-${i}`, buyerId: `BUY-${n}`, sellerId: 'SLR-1', reason: 'wrong_size', refundAmount: 20, status: 'REFUNDED', createdAt: day(-30 - i) }); } },
  partly: { about: 'One source fails, some facts are still answered', before: known, server: { broken: ['shipments', 'pay_checkouts'] } },
  hanging: { about: 'One source hangs for ten seconds; it is asked again when it has ended', before: known, server: { hangs: 'pay_checkouts', delayMs: 10000 } },
  unread: { about: 'Every source of the facts fails', before: known, server: { broken: ['transactions', 'shipments', 'returns', 'pay_checkouts'] } },
  busy: { about: 'Too many pages are open, the turn did not come', before: known, server: { busy: true } },
  running: { about: 'The agent still works', running: true, isCase: false },
  stuck: { about: 'The agent never finished', stuck: true, isCase: false },
  casemissing: { about: 'The case could not be confirmed', row: { caseMissing: true }, isCase: false },
  approved: { about: 'Approved by the agent', approved: true, before: known, isCase: false },
  decided: { about: 'Decided by a person', decided: true, before: known, isCase: false },
  caseopen: { about: 'Decided, but the case is still open', decided: true, before: known },
  nostated: { about: 'A final status without a name and a reason', silent: true, isCase: false },
  changed: { about: 'Another person decides while the page is open', before: known, server: { changes: true } },
  casefails: { about: 'The decision is stored, the case cannot be closed', before: known, server: { brokenWrites: 'write cases' } },
  savefails: { about: 'The decision cannot be stored', before: known, server: { brokenWrites: 'write TABLE' } },
  slow: { about: 'Every answer takes three seconds', before: known, server: { delay: 3000 } },
};
const KINDS = {
  returns: { prefix: 'RET', key: 'return_id', refuse: 'DENY', review: 'INVESTIGATE', open: 'UNDER_INVESTIGATION', approve: 'APPROVED', final: 'DENIED', checkpoint: 'RETURNS_REVIEW', why: NO_ORDER,
    base: (n) => ({ orderId: `ORD-${n}`, reason: 'defective', purchaseAmount: 80, refundAmount: 80, refundMethod: 'card', returnShippingPaid: 'BUYER', claims: { serialReturner: true, emptyBox: false, wardrobing: false, refundExceedsPurchase: false, fundsWithdrawn: false } }) },
  buyer_checks: { prefix: 'BTR', key: 'check_id', refuse: 'RESTRICT', review: 'FLAG', open: 'FLAG', approve: 'APPROVE', final: 'RESTRICT', checkpoint: 'BUYER_TRUST', why: NO_PURCHASE,
    base: () => { const stated = { purchaseAmount: 80, isFirstPurchase: false, chargebackHistory: 0, disputeCount: 1, deviceFingerprint: 'FP-SECRET' }; return { ...stated, stated }; } },
};
export const STATE_NAMES = Object.keys(SHARED);
export const aboutState = (name) => SHARED[name].about;
export const serverOf = (name) => SHARED[name].server ?? {};
export const idOfState = (table, name) => `${KINDS[table].prefix}-${name}`;
/** Puts the row of a state, its records and its case. Times are those of NOW; only a run that still works needs the real clock. */
export function addState(world, table, name) {
  const [k, s] = [KINDS[table], SHARED[name]];
  const id = idOfState(table, name);
  const n = `${k.prefix}-${name}`;
  s.before?.(world, n);
  const at = (hours) => new Date((s.running ? Date.now() : NOW) - hours * 3600000).toISOString();
  const status = s.running || s.stuck ? 'EVALUATING' : s.approved ? k.approve : s.decided || s.silent ? k.final : k.open;
  const result = s.running || s.stuck ? { riskScore: null } : s.approved ? proposal('APPROVE', 'This rests on the approved transaction of the order, which is no proof of payment')
    : s.refuse ? proposal(k.refuse, 'Proposed by the agent, a person decides. The refund is higher than the approved transaction (80.00 against 50.00)') : proposal(k.review, k.why);
  world.put(table, k.key, id, {
    [k.key]: id, ...(table === 'returns' && { returnId: id }), buyerId: `BUY-${n}`, sellerId: 'SLR-1', ...k.base(n), createdAt: at(s.running ? 0 : 30), ...result, status,
    ...(!s.running && !s.stuck && { updatedAt: at(24) }), ...(s.decided && { decisions: [{ ...DECISION, statusBefore: k.open, status }] }), ...s.row,
  });
  if (s.isCase !== false && !s.approved) addCase(world, table, id);
  return id;
}
export function addCase(world, table, entityId, over = {}) {
  const caseId = over.caseId ?? `CASE-${entityId}`;
  world.put('cases', 'case_id', caseId, { caseId, checkpoint: KINDS[table].checkpoint, entityId, entityType: 'x', subject: 'buyer', sellerId: null, status: 'OPEN', decision: 'FLAG', createdAt: day(-1), ...over });
  return caseId;
}
