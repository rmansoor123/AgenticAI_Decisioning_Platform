// backend/agents/core/account-security/kill-chain-store.js — kill_chain_states: one row per account (KC-<accountId>).
import { assertField, rowData, queryAllByRun } from './fields.js';

const TABLE = 'kill_chain_states';
const PK = 'chain_id';

export class KillChainStore {
  constructor({ getDb, accountField = 'accountId' }) {
    this.getDb = getDb;
    this.accountField = assertField(accountField);
  }

  chainIdFor(accountId) { return `KC-${accountId}`; }

  async get(accountId) { return rowData(await this.getDb().getById(TABLE, PK, this.chainIdFor(accountId))); }

  async save(state) {
    await this.getDb().insert(TABLE, PK, state.chainId, state);
    return state;
  }

  /** Chains with an event at or after sinceIso (bounded in the WHERE clause: the db orders by insertion, not lastEventTs). */
  async listActiveSince(sinceIso, limit = 20000) {
    const rows = await this.getDb().query(TABLE, "data->>'lastEventTs' >= ?", [sinceIso], limit + 1);
    const chains = rows.map(rowData).filter(c => c && c.lastEventTs >= sinceIso);
    return { chains: chains.slice(0, limit), truncated: chains.length > limit };
  }

  listByRun(runId, limit = 1000) { return queryAllByRun(this.getDb(), TABLE, runId, limit); }
}
