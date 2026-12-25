// backend/services/kya/liability/reserve-ledger.js
/** The postings on the operator reserve: each lands once, whatever is repeated or half written. This module knows one posting at a
 *  time. Its caller checks, under a lock per operator that covers the check and the post: that the reserve holds a recovery's amount,
 *  that a recovery is at most the settled loss, and that a reversal gives back a recovery that is there, and no more than it.
 *  Those locks are held while it reads, so every read ends after a limit. A write is not cut short: it could still land, and only its caller's
 *  retry, not a guess, says whether it did.
 *  A lock holds in one process: for two gateways only the ids, derived from the posting key, keep one posting from landing twice. */
import { getLedger, TRANSACTION_TYPES } from '../../financial-platform/services/ledger.js';
import { queryAllWhere, rowData } from '../../../agents/core/account-security/fields.js';
import { letterIdFor } from '../../../agents/core/agent-identity/ids.js';
import { KyaError } from '../registry.js';
import { STORE_TIMEOUT_MS, withTimeout } from '../timeouts.js';

export const LEDGER_SOURCE = 'kya';
export const MAX_POSTING_CENTS = 10_000_000;
export const POSTING_KINDS = Object.freeze({ deposit: 'OPERATOR_RESERVE_DEPOSIT', recovery: 'OPERATOR_RECOVERY', reversal: 'OPERATOR_RECOVERY_REVERSAL' });
const ACCOUNT = 'OPERATOR_RESERVE';
const TYPES = new Set(Object.values(POSTING_KINDS));
/** The side of the reserve account a type writes. */
const SIDE = Object.freeze(Object.fromEntries([...TYPES].map(t => [t, TRANSACTION_TYPES[t].debit === ACCOUNT ? 'DEBIT' : 'CREDIT'])));
export const postingKeyFor = (kind, ...parts) => letterIdFor('KLG-', ['posting', kind, ...parts].join(':'));
const isCents = (n) => Number.isSafeInteger(n) && n >= 1 && n <= MAX_POSTING_CENTS;
/** Integer cents of a stored amount; null when it is not a whole number of cents. */
export function centsOf(amount) {
  const cents = typeof amount === 'number' ? Math.round(amount * 100) : NaN;
  return isCents(cents) && Math.abs(amount * 100 - cents) < 1e-6 ? cents : null;
}

export class ReserveLedger {
  constructor({ getDb, hasher, ledger = null, clock = Date.now }) { Object.assign(this, { getDb, hasher, ledger, clock }); }
  /** `work`: the read, started here. */
  _read(work) { return withTimeout(Promise.resolve().then(work), STORE_TIMEOUT_MS, 'kya_store_timeout'); }
  subjectOf(operatorId) { return this.hasher.hash('reserve', operatorId); }

  /** The stored legs of a posting, each either absent or exactly the leg this posting writes; anything else is a conflict. */
  async legs({ kind, postingKey, operatorId, amountCents, simulated }) {
    const type = Object.hasOwn(POSTING_KINDS, kind) ? POSTING_KINDS[kind] : null;
    if (!type || !isCents(amountCents) || typeof operatorId !== 'string' || !operatorId) throw new KyaError('posting_invalid', 422);
    const entryId = `LED-${postingKey}`;
    const read = async (side, entryType, accountType) => {
      const r = rowData(await this._read(() => this.getDb().getById('financial_ledger', 'entry_id', `${entryId}-${side}`)));
      if (!r) return null;
      const own = r.ledgerEntryGroup === entryId && r.entryType === entryType && r.accountType === accountType && r.transactionType === type && r.sellerId === this.subjectOf(operatorId)
        && r.currency === 'USD' && r.reference === postingKey && centsOf(r.amount) === amountCents && r.metadata?.source === LEDGER_SOURCE && r.metadata.simulated === (simulated === true);
      if (!own) throw new KyaError('posting_conflict', 409);
      return r;
    };
    return { debit: await read('D', 'DEBIT', TRANSACTION_TYPES[type].debit), credit: await read('C', 'CREDIT', TRANSACTION_TYPES[type].credit) };
  }

  /** Posts once. A complete pair is adopted; a half pair is completed (same ids, same timestamp), so a retry never doubles. The legs
   *  are read again after the write: another amount written under the same key at the same moment is a conflict, not a posting.
   *  Its metadata names the reviewer, the id of the hash key and the simulator run of the operator (the cleanup needs these two); a
   *  completed pair keeps those of its first leg. */
  async post(p) {
    const { debit, credit } = await this.legs(p);
    const entryId = `LED-${p.postingKey}`;
    const kept = debit ?? credit;
    const metadata = kept?.metadata ?? { source: LEDGER_SOURCE, postingKind: p.kind, simulated: p.simulated === true, runId: p.simulated === true ? p.runId ?? null : null, keyId: this.hasher.keyId ?? null, reviewerId: p.reviewerId ?? null };
    const done = (status) => ({ status, entryIds: [`${entryId}-D`, `${entryId}-C`], reviewerId: metadata.reviewerId ?? null });
    if (debit && credit) return done('exists');
    await (this.ledger ??= getLedger()).recordWithId({
      type: POSTING_KINDS[p.kind], sellerId: this.subjectOf(p.operatorId), amount: p.amountCents / 100, currency: 'USD', reference: p.postingKey, metadata
    }, { entryId, timestamp: kept?.createdAt ?? new Date(this.clock()).toISOString() });
    const written = await this.legs(p);
    if (!written.debit || !written.credit) throw new KyaError('posting_conflict', 409);
    return done(kept ? 'completed' : 'posted');
  }

  /** Available reserve in cents. Fails closed: a debit always counts; a credit needs exactly one opposite leg of its type and amount
   *  (the debit is written first, so a crash never leaves a credit alone); and any row on the account that this module did not
   *  write, or that stands on the wrong side of it, stops the caller. */
  async balanceCents(operatorId) {
    const subject = this.subjectOf(operatorId);
    const rows = await this._read(() => queryAllWhere(this.getDb(), 'financial_ledger', "data->>'sellerId' = ?", [subject], r => r.sellerId === subject));
    const groups = new Map();
    for (const r of rows) groups.set(r.ledgerEntryGroup, [...(groups.get(r.ledgerEntryGroup) ?? []), r]);
    const own = (r) => r.currency === 'USD' && r.metadata?.source === LEDGER_SOURCE && TYPES.has(r.transactionType) && centsOf(r.amount) !== null;
    let cents = 0;
    for (const r of rows.filter(x => x.accountType === ACCOUNT)) {
      const others = groups.get(r.ledgerEntryGroup).filter(x => x !== r);
      const isPair = () => others.length === 1 && own(others[0]) && others[0].entryType === 'DEBIT' && others[0].transactionType === r.transactionType
        && others[0].accountType === TRANSACTION_TYPES[r.transactionType].debit && centsOf(others[0].amount) === centsOf(r.amount);
      if (!own(r) || r.entryType !== SIDE[r.transactionType] || (r.entryType === 'CREDIT' && !isPair())) throw new KyaError('reserve_unreadable', 409);
      cents += r.entryType === 'CREDIT' ? centsOf(r.amount) : -centsOf(r.amount);
    }
    return cents;
  }
}
