// backend/evaluation/payments/memory-ledger.js — evaluation-only double of FinancialLedger.record (plan P3 Task 13): the
// same balanced-pair contract and account rules (TRANSACTION_TYPES, REVERSAL accounts from metadata) on a PRIVATE memory
// db. The live ledger reads the database factory, which an offline evaluation must never touch. Entry ids are a counter
// (deterministic) instead of the live clock + random suffix; createdAt is the constant 'evaluation'.
import { TRANSACTION_TYPES } from '../../services/financial-platform/services/ledger.js';

export function createMemoryLedger(getDb) {
  let seq = 0;
  return {
    async record({ type, sellerId, amount, currency = 'USD', reference, metadata = {}, description }) {
      const t = type ? TRANSACTION_TYPES[type] : null;
      if (!t) throw new Error(`Invalid transaction type: ${type}`);
      if (!(amount > 0)) throw new Error('Amount must be positive');
      const entryId = `LED-EVAL-${String(++seq).padStart(6, '0')}`;
      const base = { ledgerEntryGroup: entryId, sellerId: sellerId || 'PLATFORM', amount, currency, transactionType: type, description: description || t.description, reference, metadata, createdAt: 'evaluation', immutable: true };
      const debit = { ...base, entryId: `${entryId}-D`, accountType: t.debit || metadata.debitAccount || 'SUSPENSE', entryType: 'DEBIT' };
      const credit = { ...base, entryId: `${entryId}-C`, accountType: t.credit || metadata.creditAccount || 'SUSPENSE', entryType: 'CREDIT' };
      await getDb().insert('financial_ledger', 'entry_id', debit.entryId, debit);
      await getDb().insert('financial_ledger', 'entry_id', credit.entryId, credit);
      return { entryId, type, debit: { account: debit.accountType, amount, entryId: debit.entryId }, credit: { account: credit.accountType, amount, entryId: credit.entryId }, balanced: true };
    }
  };
}
