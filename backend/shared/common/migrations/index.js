/**
 * Migration Runner
 * Handles database schema migrations for the Fraud Detection Platform
 */

import initialSchema from './001-initial-schema.js';
import sellerImages from './002-seller-images.js';
import riskProfiles from './003-risk-profiles.js';
import knowledgeBase from './004-knowledge-base.js';
import agentMemory from './005-agent-memory.js';
import orchestration from './006-orchestration.js';
import observability from './007-observability.js';
import caseQueue from './008-case-queue.js';
import agentFeedback from './009-agent-feedback.js';
import agentEvents from './010-agent-events.js';
import platformUpgrade from './011-platform-upgrade.js';
import lifecycleTables from './012-lifecycle-tables.js';
import safetyChecklist from './013-safety-checklist.js';
import aiTrustSafety from './014-ai-trust-safety.js';
import aiTrustSafetyB1 from './015-ai-trust-safety-b1.js';
import aiTrustSafetyB2a from './016-ai-trust-safety-b2a.js';
import aiTrustSafetyB2aIndexes from './017-ai-trust-safety-b2a-indexes.js';
import aiTrustSafetyB2b from './018-ai-trust-safety-b2b.js';
import aiTrustSafetyC2 from './019-ai-trust-safety-c2.js';
import aiTrustSafetyD from './020-ai-trust-safety-d.js';
import aiTrustSafetyE from './021-ai-trust-safety-e.js';
import atoIdentity from './022-ato-identity.js';
import atoPrevention from './023-ato-prevention.js';
import atoRecovery from './024-ato-recovery.js';
import atoCampaigns from './025-ato-campaigns.js';
import paymentsCheckout from './026-payments-checkout.js';
import paymentsPrevention from './027-payments-prevention.js';
import paymentsDisputes from './028-payments-disputes.js';
import paymentsIntelligence from './029-payments-intelligence.js';
import kyaIdentity from './030-kya-identity.js';
import kyaVerification from './031-kya-verification.js';
import kyaBehaviour from './032-kya-behaviour.js';
import kyaLiability from './033-kya-liability.js';
import sellerFingerprints from './034-seller-fingerprints.js';
import sellerVerifications from './035-seller-verifications.js';
import buyerChecks from './036-buyer-checks.js';
import buyerFactsIndexes from './037-buyer-facts-indexes.js';

const migrations = [
  { version: '001', name: 'initial-schema', migration: initialSchema },
  { version: '002', name: 'seller-images', migration: sellerImages },
  { version: '003', name: 'risk-profiles', migration: riskProfiles },
  { version: '004', name: 'knowledge-base', migration: knowledgeBase },
  { version: '005', name: 'agent-memory', migration: agentMemory },
  { version: '006', name: 'orchestration', migration: orchestration },
  { version: '007', name: 'observability', migration: observability },
  { version: '008', name: 'case-queue', migration: caseQueue },
  { version: '009', name: 'agent-feedback', migration: agentFeedback },
  { version: '010', name: 'agent-events', migration: agentEvents },
  { version: '011', name: 'platform-upgrade', migration: platformUpgrade },
  { version: '012', name: 'lifecycle-tables', migration: lifecycleTables },
  { version: '013', name: 'safety-checklist', migration: safetyChecklist },
  { version: '014', name: 'ai-trust-safety', migration: aiTrustSafety },
  { version: '015', name: 'ai-trust-safety-b1', migration: aiTrustSafetyB1 },
  { version: '016', name: 'ai-trust-safety-b2a', migration: aiTrustSafetyB2a },
  { version: '017', name: 'ai-trust-safety-b2a-indexes', migration: aiTrustSafetyB2aIndexes },
  { version: '018', name: 'ai-trust-safety-b2b', migration: aiTrustSafetyB2b },
  { version: '019', name: 'ai-trust-safety-c2', migration: aiTrustSafetyC2 },
  { version: '020', name: 'ai-trust-safety-d', migration: aiTrustSafetyD },
  { version: '021', name: 'ai-trust-safety-e', migration: aiTrustSafetyE },
  { version: '022', name: 'ato-identity', migration: atoIdentity },
  { version: '023', name: 'ato-prevention', migration: atoPrevention },
  { version: '024', name: 'ato-recovery', migration: atoRecovery },
  { version: '025', name: 'ato-campaigns', migration: atoCampaigns },
  { version: '026', name: 'payments-checkout', migration: paymentsCheckout },
  { version: '027', name: 'payments-prevention', migration: paymentsPrevention },
  { version: '028', name: 'payments-disputes', migration: paymentsDisputes },
  { version: '029', name: 'payments-intelligence', migration: paymentsIntelligence },
  { version: '030', name: 'kya-identity', migration: kyaIdentity },
  { version: '031', name: 'kya-verification', migration: kyaVerification },
  { version: '032', name: 'kya-behaviour', migration: kyaBehaviour },
  { version: '033', name: 'kya-liability', migration: kyaLiability },
  { version: '034', name: 'seller-fingerprints', migration: sellerFingerprints },
  { version: '035', name: 'seller-verifications', migration: sellerVerifications },
  { version: '036', name: 'buyer-checks', migration: buyerChecks },
  { version: '037', name: 'buyer-facts-indexes', migration: buyerFactsIndexes }
];

/**
 * Run all pending migrations
 */
export function runMigrations(db) {
  // Ensure migrations table exists
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version TEXT PRIMARY KEY,
      applied_at TEXT DEFAULT CURRENT_TIMESTAMP
    )
  `);

  // Get applied migrations
  const appliedVersions = new Set(
    db.prepare('SELECT version FROM schema_migrations').all().map(row => row.version)
  );

  // Run pending migrations
  let migrationsApplied = 0;
  for (const { version, name, migration } of migrations) {
    if (!appliedVersions.has(version)) {
      console.log(`Applying migration ${version}: ${name}...`);
      try {
        migration.up(db);
        db.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run(version);
        migrationsApplied++;
        console.log(`Migration ${version} applied successfully`);
      } catch (error) {
        console.error(`Migration ${version} failed:`, error.message);
        throw error;
      }
    }
  }

  if (migrationsApplied === 0) {
    console.log('Database schema is up to date');
  } else {
    console.log(`Applied ${migrationsApplied} migration(s)`);
  }

  return migrationsApplied;
}

/**
 * Rollback the last migration
 */
export function rollbackMigration(db) {
  const lastMigration = db.prepare(
    'SELECT version FROM schema_migrations ORDER BY applied_at DESC LIMIT 1'
  ).get();

  if (!lastMigration) {
    console.log('No migrations to rollback');
    return false;
  }

  const migration = migrations.find(m => m.version === lastMigration.version);
  if (migration) {
    console.log(`Rolling back migration ${migration.version}: ${migration.name}...`);
    migration.migration.down(db);
    db.prepare('DELETE FROM schema_migrations WHERE version = ?').run(migration.version);
    console.log(`Migration ${migration.version} rolled back successfully`);
    return true;
  }

  return false;
}

/**
 * Get migration status
 */
export function getMigrationStatus(db) {
  try {
    const applied = db.prepare('SELECT * FROM schema_migrations ORDER BY applied_at').all();
    return {
      applied,
      pending: migrations.filter(m => !applied.find(a => a.version === m.version)),
      total: migrations.length
    };
  } catch {
    return {
      applied: [],
      pending: migrations,
      total: migrations.length
    };
  }
}

export default { runMigrations, rollbackMigration, getMigrationStatus };
