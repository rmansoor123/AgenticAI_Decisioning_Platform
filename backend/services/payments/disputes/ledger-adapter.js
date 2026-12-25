// backend/services/payments/disputes/ledger-adapter.js
/**
 * Payments postings through the EXISTING ledger API (spec §3, §7; plan P3 R2, rulings 1, 2, 14). One balanced pair per
 * posting (FinancialLedger.record writes a DEBIT and a CREDIT of the same amount). Kinds: opened (chargeback amount to
 * SUSPENSE), won (the opened pair reversed: a REVERSAL record with the swapped accounts, i.e. what ledger.reverse() writes,
 * plus our reference; reverse() itself scans 50,000 rows and cannot carry it), lost / accepted (SUSPENSE to FRAUD_LOSS),
 * write_off and refund (analyst-only losses, posted by the loss service). Idempotent per posting key = (kind, subject):
 * a stored 'posted' record answers exists; otherwise the ledger is searched by reference (the posting key): one complete
 * pair that is exactly this posting's pair -> adopted (a crash after the write); a complete pair that differs in type,
 * accounts, source, kind, simulated flag or amount -> refused key_conflict (no write); anything else -> imbalanced
 * (never re-posted: a second write would double the surviving side; the caller flags it for an analyst), nothing ->
 * written. Guards run BEFORE any write (PostingRefused with
 * a code): integer cents in (0, max]; won / lost / accepted need a posted opened; at most one of won / lost / accepted per
 * dispute (a pending or posted one blocks the others: no posting after a reversal); won reverses exactly the opened amount.
 * Ledger rows carry no checkout, dispute, account or run id (the ledger's read routes are open): reference = the opaque
 * posting key; metadata = source, postingKind, simulated (+ the swapped accounts and the original group of a reversal).
 */
import { getLedger, TRANSACTION_TYPES } from '../../financial-platform/services/ledger.js';
import { rowData } from '../../../agents/core/account-security/fields.js';
import { errorCode } from '../constants.js';
import { postingKeyFor } from './ids.js';

export const LEDGER_SOURCE = 'payments';
export const POSTING_KINDS = Object.freeze({
  opened: Object.freeze({ type: 'DISPUTE_OPENED' }),
  won: Object.freeze({ type: 'REVERSAL', debitAccount: 'SETTLEMENT', creditAccount: 'SUSPENSE' }),
  lost: Object.freeze({ type: 'DISPUTE_LOSS' }),
  accepted: Object.freeze({ type: 'DISPUTE_LOSS' }),
  write_off: Object.freeze({ type: 'FRAUD_WRITE_OFF' }),
  refund: Object.freeze({ type: 'FRAUD_REFUND' })
});
export const TERMINAL_POSTINGS = Object.freeze(['won', 'lost', 'accepted']);
/** Statuses a sweep never retries (pending is the only retryable one). */
export const FINAL_POSTING_STATUSES = Object.freeze(['posted', 'imbalanced', 'refused']);

export class PostingRefused extends Error {
  constructor(code) { super(code); this.name = 'PostingRefused'; this.code = code; }
}

/** Pure guard (no I/O): null when the posting may go ahead, else a refusal code. `prior` = the subject's stored postings by kind. */
export function postingRefusal({ kind, amountCents, maxCents, prior = {} }) {
  if (!Object.hasOwn(POSTING_KINDS, kind)) return 'unknown_kind';
  if (!Number.isInteger(amountCents) || amountCents < 1) return 'amount_invalid';
  if (!Number.isInteger(maxCents) || maxCents < 1) return 'max_invalid';
  if (amountCents > maxCents) return 'over_amount';
  if (TERMINAL_POSTINGS.includes(kind)) {
    if (prior.opened?.status !== 'posted') return 'opened_not_posted';
    const other = TERMINAL_POSTINGS.find(k => k !== kind && prior[k] && prior[k].status !== 'refused');
    if (other === 'won') return 'already_reversed';
    if (other) return 'already_terminal';
    if (kind === 'won' && amountCents !== prior.opened.amountCents) return 'reversal_mismatch';
  }
  return null;
}

/** The ledger rows written for one posting key: the one lookup by posting key (plan P3 amendment A3), shared by
 *  PaymentsLedger.rowsOf and the run cleanup. A key holds a pair at most, so the read is bounded by the equality on the
 *  indexed reference (limit 10, more than any legitimate key holds) and re-filtered in JS. */
export async function ledgerRowsOf(db, postingKey) {
  return (await db.query('financial_ledger', "data->>'reference' = ?", [postingKey], 10)).map(rowData).filter(r => r && r.reference === postingKey);
}

const centsOfLedgerAmount = (a) => Math.round(Number(a) * 100);

/** Crash recovery adopts a pair only when it is exactly the pair post() would have written for this posting (review I1):
 *  the kind's transaction type and accounts (swapped for won), metadata source / postingKind / simulated, the amount in
 *  integer cents and, for won, the reversed opened group. */
function isOwnPair({ debit, credit, kind, amountCents, prior, simulated }) {
  const spec = POSTING_KINDS[kind];
  const accounts = kind === 'won' ? { debit: spec.debitAccount, credit: spec.creditAccount } : TRANSACTION_TYPES[spec.type];
  const metaOk = (m) => m?.source === LEDGER_SOURCE && m.postingKind === kind && m.simulated === (simulated === true)
    && (kind !== 'won' || (m.originalEntryId === prior.opened?.entryId && m.debitAccount === spec.debitAccount && m.creditAccount === spec.creditAccount));
  return [debit, credit].every(r => r.transactionType === spec.type && metaOk(r.metadata))
    && debit.accountType === accounts?.debit && credit.accountType === accounts?.credit
    && centsOfLedgerAmount(debit.amount) === amountCents && centsOfLedgerAmount(credit.amount) === amountCents;
}

export class PaymentsLedger {
  constructor({ getDb, ledger = null, clock = Date.now }) {
    this.getDb = getDb;
    this.ledger = ledger;
    this.clock = clock;
    this.stats = { posted: 0, adopted: 0, exists: 0, imbalanced: 0, refused: 0, failed: 0, lastFailureCode: null };
  }

  _ledger() { return this.ledger ?? (this.ledger = getLedger()); }

  /** The ledger rows written for one posting key (see ledgerRowsOf). */
  async rowsOf(postingKey) {
    return ledgerRowsOf(this.getDb(), postingKey);
  }

  async post({ kind, ref, amountCents, maxCents, prior = {}, simulated }) {
    const code = postingRefusal({ kind, amountCents, maxCents, prior });
    if (code) { this.stats.refused++; throw new PostingRefused(code); }
    if (typeof ref !== 'string' || !ref) { this.stats.refused++; throw new PostingRefused('ref_invalid'); }
    const postingKey = postingKeyFor(kind, ref);
    const at = new Date(this.clock()).toISOString();
    const stored = prior[kind];
    if (stored?.status === 'posted' && stored.postingKey === postingKey) { this.stats.exists++; return { status: 'exists', record: stored }; }
    const found = await this.rowsOf(postingKey);
    if (found.length) {
      const debit = found.find(r => r.entryType === 'DEBIT');
      const credit = found.find(r => r.entryType === 'CREDIT');
      const pair = found.length === 2 && debit && credit && debit.ledgerEntryGroup === credit.ledgerEntryGroup && debit.amount === credit.amount;
      if (pair && !isOwnPair({ debit, credit, kind, amountCents, prior, simulated })) {
        // A complete pair that is not exactly the one this posting writes (a foreign record under the key, e.g. through the
        // open /loan/service route, or a retry with another amount): never adopted, never re-posted; the caller flags it.
        this.stats.refused++;
        throw new PostingRefused('key_conflict');
      }
      if (pair) {
        this.stats.adopted++;
        return { status: 'exists', record: { kind, postingKey, status: 'posted', amountCents: centsOfLedgerAmount(debit.amount), entryId: debit.ledgerEntryGroup, entryIds: [debit.entryId, credit.entryId], at } };
      }
      this.stats.imbalanced++;
      return { status: 'imbalanced', record: { kind, postingKey, status: 'imbalanced', amountCents, entryId: null, entryIds: found.map(r => r.entryId).sort(), at } };
    }
    const spec = POSTING_KINDS[kind];
    const metadata = { source: LEDGER_SOURCE, postingKind: kind, simulated: simulated === true };
    if (kind === 'won') Object.assign(metadata, { debitAccount: spec.debitAccount, creditAccount: spec.creditAccount, originalEntryId: prior.opened.entryId, reversalReason: 'dispute_won' });
    let res;
    try {
      res = await this._ledger().record({ type: spec.type, amount: amountCents / 100, currency: 'USD', reference: postingKey, metadata, description: `Payments ${kind} posting` });
    } catch (err) {
      this.stats.failed++;
      this.stats.lastFailureCode = errorCode(err);
      throw err;   // the caller keeps its pending record; the next attempt adopts or flags what landed
    }
    this.stats.posted++;
    return { status: 'posted', record: { kind, postingKey, status: 'posted', amountCents, entryId: res.entryId, entryIds: [res.debit.entryId, res.credit.entryId], at } };
  }

  status() { return { ...this.stats }; }
}
