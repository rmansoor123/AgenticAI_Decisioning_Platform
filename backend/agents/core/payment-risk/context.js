// backend/agents/core/payment-risk/context.js
/** Gathers the inputs of one checkout from an injected history (ruling 8, 9): one ts-bounded read per history key, ending
 *  at the checkout ts (exclusive), and the optional linkage lookup. A history read failure propagates (the caller fails
 *  and retries the ingest); a linkage failure is fail-open (null + 'ato_linkage' in `unavailable`). */
import { WINDOWS, HISTORY_LOOKBACK, HISTORY_CAP } from './features.js';

export const HISTORY_KEYS = Object.freeze(Object.keys(HISTORY_LOOKBACK));
const INPUT_NAME = Object.freeze({ card: 'byCard', device: 'byDevice', ip: 'byIp', bin: 'byBin', shipping: 'byShipping', account: 'byAccount' });

export function historyKeyOf(event, by) {
  switch (by) {
    case 'card': return event.card?.fingerprint || null;
    case 'device': return event.deviceKey || null;
    case 'ip': return event.ipKey || null;
    case 'bin': return event.card?.bin || null;
    case 'shipping': return event.shipping?.hash || null;
    case 'account': return event.accountId || null;
    default: throw new Error(`unknown history key: ${by}`);
  }
}

export async function gatherInputs(event, history, { transient = null, cap = HISTORY_CAP } = {}) {
  const t = Date.parse(event.ts);
  const inputs = { linkage: null, truncated: [], unavailable: [] };
  await Promise.all(HISTORY_KEYS.map(async (by) => {
    const key = historyKeyOf(event, by);
    if (!key) { inputs[INPUT_NAME[by]] = []; return; }
    const sinceIso = new Date(t - WINDOWS[HISTORY_LOOKBACK[by]] * 1000).toISOString();
    const r = await history.listPrior({ by, key, sinceIso, untilIso: event.ts, cap });
    inputs[INPUT_NAME[by]] = Array.isArray(r?.rows) ? r.rows : [];
    if (r?.truncated) inputs.truncated.push(by);
  }));
  inputs.truncated.sort();
  if (typeof history.linkage === 'function' && transient?.ip) {
    let l = null;
    try { l = await history.linkage({ ip: transient.ip, ts: event.ts }); } catch { l = null; }
    if (l && typeof l.linked === 'boolean') inputs.linkage = { linked: l.linked };
    else inputs.unavailable.push('ato_linkage');
  }
  return inputs;
}
