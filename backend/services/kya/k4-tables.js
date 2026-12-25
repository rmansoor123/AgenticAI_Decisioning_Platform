// backend/services/kya/k4-tables.js — the migration 033 table (plan K4 Task 1, ruling 20). A map of its own, never part of KYA_TABLES:
// the boot probe reads every entry there, and a missing 033 must switch off liability only (migration_033_missing).
import { missingTableTest } from './tables.js';
import { letterIdRe } from '../../agents/core/agent-identity/ids.js';

export const KYA_K4_TABLES = Object.freeze({ kya_liability: 'liability_id' });
export const isMissingKyaK4Table = missingTableTest(KYA_K4_TABLES);
/** proposed -> confirmed -> recovered -> reversed; reopening leads from confirmed or reversed back to proposed. */
export const LIABILITY_STATUSES = Object.freeze(['proposed', 'confirmed', 'recovered', 'reversed']);
/** The id of a case, for those that may not load the rules (the routes). */
export const LIABILITY_ID_PREFIX = 'KLB-';
export const LIABILITY_ID_RE = letterIdRe(LIABILITY_ID_PREFIX);
