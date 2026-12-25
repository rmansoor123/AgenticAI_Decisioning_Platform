// backend/services/kya/liability/reserve-ledger.js
import { getLedger, TRANSACTION_TYPES } from '../../financial-platform/services/ledger.js';
import { queryAllWhere, rowData } from '../../../agents/core/account-security/fields.js';
import { letterIdFor } from '../../../agents/core/agent-identity/ids.js';
import { KyaError } from '../registry.js';

export const LEDGER_SOURCE = 'kya';
export const MAX_POSTING_CENTS = 10_000_000;
export const POSTING_KINDS = Object.freeze({ deposit: 'OPERATOR_RESERVE_DEPOSIT', recovery: 'OPERATOR_RECOVERY', reversal: 'OPERATOR_RECOVERY_REVERSAL' });
const ACCOUNT = 'OPERATOR_RESERVE';
const TYPES = new Set(Object.values(POSTING_KINDS));
export const postingKeyFor = (kind, ...parts) => letterIdFor('KLG-', ['posting', kind, ...parts].join(':'));
const isCents = (n) => Number.isSafeInteger(n) && n >= 1 && n <= MAX_POSTING_CENTS;
/** Integer cents of a stored amount; null when it is not a whole number of cents. */
export function centsOf(amount) {
  const cents = typeof amount === 'number' ? Math.round(amount * 100) : NaN;
  return isCents(cents) && Math.abs(amount * 100 - cents) < 1e-6 ? cents : null;
}

export class ReserveLedger {
  constructor({ getDb, hasher, ledger = null, clock = Date.now }) { Object.assign(this, { getDb, hasher, ledger, clock }); }
  subjectOf(operatorId) { return this.hasher.hash('reserve', operatorId); }

  /** The stored legs of a posting, each either absent or exactly the leg this posting writes; anything else is a conflict. */
  async legs({ kind, postingKey, operatorId, amountCents, simulated }) {
    const type = Object.hasOwn(POSTING_KINDS, kind) ? POSTING_KINDS[kind] : null;
    if (!type || !isCents(amountCents) || typeof operatorId !== 'string' || !operatorId) throw new KyaError('posting_invalid', 422);
    const entryId = `LED-${postingKey}`;
    const read = async (side, entryType, accountType) => {
      const r = rowData(await this.getDb().getById('financial_ledger', 'entry_id', `${entryId}-${side}`));
      if (!r) return null;
      const own = r.ledgerEntryGroup === entryId && r.entryType === entryType && r.accountType === accountType && r.transactionType === type && r.sellerId === this.subjectOf(operatorId)
        && r.currency === 'USD' && r.reference === postingKey && centsOf(r.amount) === amountCents && r.metadata?.source === LEDGER_SOURCE && r.metadata.simulated === (simulated === true);
      if (!own) throw new KyaError('posting_conflict', 409);
      return r;
    };
    return { debit: await read('D', 'DEBIT', TRANSACTION_TYPES[type].debit), credit: await read('C', 'CREDIT', TRANSACTION_TYPES[type].credit) };
  }

  /** Posts once. A complete pair is adopted; a half pair is completed (same ids, same timestamp), so a retry never doubles. */
  async post(p) {
    const { debit, credit } = await this.legs(p);
    const entryId = `LED-${p.postingKey}`;
    const done = (status) => ({ status, entryIds: [`${entryId}-D`, `${entryId}-C`] });
    if (debit && credit) return done('exists');
    const kept = debit ?? credit;
    await (this.ledger ??= getLedger()).recordWithId({
      type: POSTING_KINDS[p.kind], sellerId: this.subjectOf(p.operatorId), amount: p.amountCents / 100, currency: 'USD', reference: p.postingKey,
      metadata: { source: LEDGER_SOURCE, postingKind: p.kind, simulated: p.simulated === true }
    }, { entryId, timestamp: kept?.createdAt ?? new Date(this.clock()).toISOString() });
    return done(kept ? 'completed' : 'posted');
  }

  /** Available reserve in cents. Fails closed: a debit always counts, a credit only with its other leg, and any row on the
   *  account that this module did not write stops the caller. */
  async balanceCents(operatorId) {
    const subject = this.subjectOf(operatorId);
    const rows = await queryAllWhere(this.getDb(), 'financial_ledger', "data->>'sellerId' = ?", [subject], r => r.sellerId === subject);
    const sides = new Map();
    for (const r of rows) sides.set(r.ledgerEntryGroup, (sides.get(r.ledgerEntryGroup) ?? 0) + 1);
    let cents = 0;
    for (const r of rows.filter(x => x.accountType === ACCOUNT)) {
      const c = centsOf(r.amount);
      if (c === null || r.currency !== 'USD' || r.metadata?.source !== LEDGER_SOURCE || !TYPES.has(r.transactionType)) throw new KyaError('reserve_unreadable', 409);
      if (r.entryType === 'DEBIT') cents -= c;
      else if (sides.get(r.ledgerEntryGroup) === 2) cents += c;
    }
    return cents;
  }
}
