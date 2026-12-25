// backend/services/kya/k3-tables.js — migration 032 tables (plan K3 Task 1, ruling R14). A map of its own, never part of
// KYA_TABLES: the boot probe reads every entry there, and a missing 032 must switch off K3 only (migration_032_missing).
import { missingTableTest } from './tables.js';

export const KYA_K3_TABLES = Object.freeze({ kya_behaviour: 'behaviour_id', kya_campaigns: 'campaign_id', kya_reputation_events: 'event_id' });
export const isMissingK3Table = missingTableTest(KYA_K3_TABLES);
