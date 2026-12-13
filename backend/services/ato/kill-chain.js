// backend/services/ato/kill-chain.js
/** Seller wiring of the domain-neutral kill-chain engine (R4): config v2, one KC-<sellerId> row, tagged with the event's
 *  runId. Label-blind: steps come from the event and its own score (band + raw features) only. advance() also returns
 *  `chainKey` (stable chain identity for LOCK dedupe, final fix m5) and `configVersion` (final fix m6). */
import { readFileSync } from 'fs';
import { KillChainStore } from '../../agents/core/account-security/kill-chain-store.js';
import { advanceChain, emptyChain, stepFromEvent, validateKillChainConfig } from '../../agents/core/account-security/kill-chain.js';
import { bandFor } from '../../agents/core/account-security/scorer.js';
import { ACCOUNT_FIELD, deepFreeze } from './constants.js';

const CONFIG_URL = new URL('./config/kill-chain-v2.json', import.meta.url);

export function loadKillChainConfig(url = CONFIG_URL) {
  const text = readFileSync(url, 'utf8');
  let parsed;
  try { parsed = JSON.parse(text); } catch (err) { throw Object.assign(new Error('kill-chain config is not valid JSON', { cause: err }), { code: 'kill_chain_config_parse' }); }
  return deepFreeze(validateKillChainConfig(parsed));
}
export const KILL_CHAIN_CONFIG = loadKillChainConfig();

export function createKillChainTracker({ getDb, config = KILL_CHAIN_CONFIG }) {
  const store = new KillChainStore({ getDb, accountField: ACCOUNT_FIELD });
  return {
    config,
    store,
    /** `band`/`raw`: the event's own score band and raw features; `bands`: the bands that score used. */
    async advance(event, { band, raw, bands }) {
      const sellerId = event[ACCOUNT_FIELD];
      const current = (await store.get(sellerId)) || emptyChain({ chainId: store.chainIdFor(sellerId), accountField: ACCOUNT_FIELD, accountId: sellerId });
      const { state, changed } = advanceChain(current, stepFromEvent(event, { band, raw }), config, { highFrom: bands.highFrom });
      // Final fix m5 / re-review N2: the chain key is the startedAt first seen when the chain got a stage. It is kept
      // only while the chain's current startedAt is at or before it (a late, older ACCESS moves startedAt earlier, not
      // the key); once the window slid past it (startedAt moved later) or the chain went NONE, a new chain starts and
      // takes its own startedAt.
      const prior = current.stage !== 'NONE' && current.chainKey && state.startedAt && state.startedAt <= current.chainKey ? current.chainKey : null;
      const chainKey = state.stage === 'NONE' ? null : (prior ?? state.startedAt ?? event.eventId);
      if (changed) await store.save({ ...state, chainKey, configVersion: config.version, runId: event.runId ?? null, simulated: event.simulated === true });
      return { ...state, chainKey, configVersion: config.version, band: bandFor(state.score, false, bands) };
    }
  };
}
