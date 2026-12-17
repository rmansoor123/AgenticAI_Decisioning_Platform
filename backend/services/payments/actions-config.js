// backend/services/payments/actions-config.js — the ACTIVE versioned decision rules (plan P2 rulings 7, 18). Switched only by
// Task 9's selection on calibration seeds. A bad file carries a code (ENOENT, actions_parse, actions_schema); prevention is
// loaded lazily by boot, so a bad file leaves prevention OFF (config_invalid:<code>) and never stops the gateway.
import { readFileSync } from 'fs';
import { validateActionsConfig } from '../../agents/core/payment-risk/actions.js';
import { FEATURE_IDS } from '../../agents/core/payment-risk/features.js';
import { deepFreeze } from '../ato/constants.js';
import { POLICY_BY_ACTION } from './policies/payments-pack.js';

export const ACTIVE_ACTIONS_FILE = 'pay-actions-v1.json';
export const actionsUrl = (file) => new URL(`./config/${file}`, import.meta.url);

export function loadActionsConfig(url = actionsUrl(ACTIVE_ACTIONS_FILE)) {
  const text = readFileSync(url, 'utf8');
  let parsed;
  try { parsed = JSON.parse(text); } catch (err) { throw Object.assign(new Error('actions file is not valid JSON', { cause: err }), { code: 'actions_parse' }); }
  validateActionsConfig(parsed, { featureIds: FEATURE_IDS });
  const base = decodeURIComponent(String(url.pathname || url).split('/').pop()).replace(/\.json$/, '');
  if (parsed.version !== base) throw Object.assign(new Error('actions version does not match its file name'), { code: 'actions_schema' });
  for (const r of parsed.rules) if (!POLICY_BY_ACTION[r.action]) throw Object.assign(new Error(`no policy for action ${r.action}`), { code: 'actions_schema' });
  return deepFreeze(parsed);
}
export const ACTIONS_CONFIG = loadActionsConfig();
