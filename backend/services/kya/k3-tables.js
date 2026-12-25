// backend/services/kya/k3-tables.js — migration 032 tables (plan K3 Task 1, ruling R14). A map of its own, never part of
// KYA_TABLES: the boot probe reads every entry there, and a missing 032 must switch off K3 only (migration_032_missing).
import { missingTableTest } from './tables.js';
import { letterIdRe } from '../../agents/core/agent-identity/ids.js';

export const KYA_K3_TABLES = Object.freeze({ kya_behaviour: 'behaviour_id', kya_campaigns: 'campaign_id', kya_reputation_events: 'event_id' });
export const isMissingK3Table = missingTableTest(KYA_K3_TABLES);
/** Farm statuses and the farm id's shape, for those that may not load a K3 definition file (ruling R14: the routes). The prefix
 *  is the core's FARM_ID_PREFIX; a test pins it. */
export const CAMPAIGN_STATUSES = Object.freeze(['ACTIVE', 'CLOSED']);
export const FARM_ID_RE = letterIdRe('KFM-');
