// backend/services/trust-safety/__tests__/phase-e.integration.js
/**
 * Phase e on the production stack (gateway STOPPED; migration 021 applied; Postgres, Redis, Kafka, eval service, Ollama,
 * safety-lab up so initSafety boots as in production). Free: no LLM call. Writes, all reported:
 *  - PERMANENT audit entries (the log is append-only by design, plan e ruling 2; accepted F7): audit.selftest (10 + 1),
 *    two reviewer.added, two reviewer.deactivated and one appeal.decided from this suite, plus the phase-a suite's
 *    containment/kill-switch toggles (actor integration-test) whenever it runs against the wired audit log;
 *  - fixture conversation/message/verdict/appeal/labels with GOV-TEST / gov-it ids: deleted in afterAll; the two fixture
 *    reviewers are DEACTIVATED (not deleted); their tokens are generated in-test and never printed.
 * No policy, containment or control change; no production row rewritten.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomBytes } from 'crypto';
import { initializeDb, getDbOps, getDbBackendType } from '../../../shared/common/database-factory.js';
import { initSafety } from '../../../agents/core/safety/bootstrap.js';
import { setSafetyRuntime } from '../../../agents/core/safety/index.js';
import { MARKETPLACE_PACK } from '../policies/marketplace-pack.js';
import { AuditLog, AUDIT_TABLE } from '../../../agents/core/safety/governance/audit-log.js';
import { PHASE_E_TABLES } from '../../../agents/core/safety/governance/tables.js';
import { governanceFor } from '../governance/services.js';
import { runFairnessAudit } from '../governance/fairness-runner.js';
import { buildCoverageMatrix } from '../../../agents/core/safety/governance/coverage-matrix.js';
import { CORE_CONTROLS, CORE_COVERAGE } from '../../../agents/core/safety/governance/coverage-core.js';
import { MARKETPLACE_CONTROLS, MARKETPLACE_COVERAGE } from '../governance/coverage-marketplace.js';
import { policyCardsFor } from '../governance/cards.js';
import { buildModelCards } from '../../../evaluation/safety/governance/model-cards.js';
import { APPEAL_LABEL_SOURCE } from '../../../agents/core/safety/label-store.js';

const db = () => getDbOps();
const tag = randomBytes(3).toString('hex');
const IDS = { seller: `SLR-GOV-TEST-${tag}`, conv: `CONV-GOV-TEST-${tag}`, msg: `MSG-GOV-TEST-${tag}`, verdict: `SV-GOV-TEST-${tag}`, first: `gov-it-a-${tag}`, second: `gov-it-b-${tag}` };
let rt;
let modesBefore; let manifestsBefore; let controlsBefore;
const cleanup = { appeals: [], labels: [], reviewers: [] };
const BUCKET = /^(0|1-19|20-49|50-99|100-499|500\+)$/;

beforeAll(async () => {
  await initializeDb();
  if (getDbBackendType() !== 'postgres') throw new Error('phase-e.integration requires DB_BACKEND=postgres');
  modesBefore = JSON.stringify((await db().getAll('safety_policies', 1000, 0)).map(r => [r.data.policyId, r.data.mode]).sort());
  manifestsBefore = JSON.stringify((await db().getAll('capability_manifests', 500, 0)).map(r => [r.agent_id, r.data.mode]).sort());
  controlsBefore = JSON.stringify((await db().getById('safety_controls', 'control_id', 'global'))?.data ?? null);
  rt = await initSafety({ getDb: getDbOps, packs: [MARKETPLACE_PACK] });
  setSafetyRuntime(rt);
});

afterAll(async () => {
  for (const id of cleanup.labels) await db().delete('safety_labels', 'label_id', id);
  for (const id of cleanup.appeals) await db().delete('safety_appeals', 'appeal_id', id);
  // Reviewers stay as deactivated rows: the audit log keeps their entries (append-only), so no deletion.
  for (const id of cleanup.reviewers) await governanceFor(rt).reviewers.deactivate(id, { actor: 'phase-e-integration' });
  await db().delete('messages', 'message_id', IDS.msg);
  await db().delete('conversations', 'conversation_id', IDS.conv);
  await db().delete('safety_verdicts', 'verdict_id', IDS.verdict);
  await rt?.audit?.flush();
  await rt?.monitor?.stop();
  setSafetyRuntime(null);
});

describe('phase e on the real stack', () => {
  it('migration 021 is applied and the audit log is append-only at the database (UPDATE, DELETE and upsert rejected)', async () => {
    for (const t of PHASE_E_TABLES) await expect(db().count(t)).resolves.toBeTypeOf('number');
    const entry = await rt.audit.append({ type: 'audit.selftest', actor: 'phase-e-integration', subject: { kind: 'test', id: tag }, summary: { step: 'trigger' } });
    await expect(db().update(AUDIT_TABLE, 'entry_id', entry.entryId, { ...entry, actor: 'tampered' })).rejects.toThrow(/append-only/);
    await expect(db().delete(AUDIT_TABLE, 'entry_id', entry.entryId)).rejects.toThrow(/append-only/);
    await expect(db().insert(AUDIT_TABLE, 'entry_id', entry.entryId, { ...entry, actor: 'tampered' })).rejects.toThrow(/append-only/);
  });

  it('two writers (two AuditLog instances = two processes) append concurrently without forking the chain', async () => {
    const before = await db().count(AUDIT_TABLE);
    const a = new AuditLog({ getDb: getDbOps, maxAttempts: 20 });
    const b = new AuditLog({ getDb: getDbOps, maxAttempts: 20 });
    await Promise.all(Array.from({ length: 10 }, (_, i) => (i % 2 ? a : b).append({ type: 'audit.selftest', actor: 'phase-e-integration', subject: { kind: 'test', id: tag }, summary: { step: 'concurrency', i } })));
    const v = await rt.audit.verify();
    expect(v).toMatchObject({ ok: true, firstBreak: null });
    expect(v.count).toBeGreaterThanOrEqual(before + 10);
  });

  it('the runtime wires one audit log into the registry, controls and manifests (no live mutation performed)', () => {
    expect(rt.audit).toBeTruthy();
    expect(rt.registry.audit).toBe(rt.audit);
    expect(rt.controls.audit).toBe(rt.audit);
    expect(rt.manifests.audit).toBe(rt.audit);
  });

  it('appeal end to end on fixtures: filing, second-reviewer refusal, decision -> appeal label + audited, chain still valid', async () => {
    const now = new Date().toISOString();
    await db().insert('conversations', 'conversation_id', IDS.conv, { conversationId: IDS.conv, sellerId: IDS.seller, buyerId: 'BUY-GOV-TEST', status: 'open', createdAt: now });
    await db().insert('safety_verdicts', 'verdict_id', IDS.verdict, { verdictId: IDS.verdict, checkpoint: 'message', action: 'block', wouldBeAction: 'block', triggeredPolicyId: 'TS-MSG-PHISHING-LINK', degraded: [], policyResults: [{ policyId: 'TS-MSG-PHISHING-LINK', version: 1, wouldBe: 'block' }], createdAt: now });
    await db().insert('messages', 'message_id', IDS.msg, { messageId: IDS.msg, conversationId: IDS.conv, senderId: IDS.seller, senderRole: 'seller', body: 'fixture', deliveryState: 'blocked', verdictId: IDS.verdict, createdAt: now });
    const g = governanceFor(rt);
    const first = await rt.labelStore.add({ verdictId: IDS.verdict, policyId: 'TS-MSG-PHISHING-LINK', label: 'violation', predicted: true, reviewer: IDS.first, source: 'review_queue' });
    cleanup.labels.push(first.labelId);
    const tokens = {};
    for (const id of [IDS.first, IDS.second]) { tokens[id] = (await g.reviewers.add({ reviewerId: id, actor: 'phase-e-integration' })).token; cleanup.reviewers.push(id); }
    const asFirst = await g.reviewers.resolve(tokens[IDS.first]);
    const asSecond = await g.reviewers.resolve(tokens[IDS.second]);
    expect(asFirst).toMatchObject({ reviewerId: IDS.first, active: true });
    expect(asSecond).toMatchObject({ reviewerId: IDS.second, active: true });
    expect(await g.reviewers.resolve(randomBytes(32).toString('base64url'))).toBeNull();
    const appeal = await g.appeals.file({ sellerId: IDS.seller, targetType: 'message', targetId: IDS.msg, text: 'Integration fixture appeal: please review again.' });
    cleanup.appeals.push(appeal.appealId);
    expect(appeal.priorReviewersAtFiling).toEqual([IDS.first]);
    await expect(g.appeals.decide(appeal.appealId, { reviewer: asFirst, outcome: 'overturned' })).rejects.toMatchObject({ code: 'second_reviewer_required' });
    const decided = await g.appeals.decide(appeal.appealId, { reviewer: asSecond, outcome: 'overturned' });
    cleanup.labels.push(decided.decision.labelId);
    const label = (await rt.labelStore.list({ verdictId: IDS.verdict })).find(l => l.labelId === decided.decision.labelId);
    expect(label).toMatchObject({ source: APPEAL_LABEL_SOURCE, label: 'benign', reviewer: IDS.second, predicted: true });
    await rt.audit.flush();
    const decidedEntries = await rt.audit.list({ type: 'appeal.decided', limit: 5 });
    expect(decidedEntries.filter(e => e.subject?.id === appeal.appealId && e.actor === IDS.second)).toHaveLength(1);
    expect((await rt.audit.verify()).ok).toBe(true);
  });

  it('fairness dry run over live data: bucketed aggregates only, minimum cell enforced, nothing stored', async () => {
    const before = await db().count('safety_fairness_audits');
    const { result, source } = await runFairnessAudit({ getDb: getDbOps, store: governanceFor(rt).fairnessStore, actor: 'phase-e-integration', dryRun: true });
    expect(result.totals.checks).toMatch(BUCKET);
    expect(result.totals.sellers).toMatch(BUCKET);
    for (const k of ['scans', 'messages', 'sellersMissing']) expect(source[k]).toMatch(BUCKET);
    expect(typeof source.truncated).toBe('boolean');
    expect(result.dimensions.country.groups.length).toBeGreaterThan(0);   // never vacuous: every group below is asserted in one branch
    for (const d of Object.values(result.dimensions)) {
      expect(d.insufficientGroups).toBeTypeOf('number');
      for (const grp of d.groups) {
        if (grp.status === 'ok') {
          expect(grp.size).toMatch(/^(20-49|50-99|100-499|500\+)$/);
          expect(grp.sellerSize).toMatch(/^(5-19|20-99|100\+)$/);
          expect(Object.keys(grp).filter(k => ['n', 'sellers', 'count', 'counts'].includes(k))).toEqual([]);
          for (const basis of Object.values(grp.rates)) for (const rate of Object.values(basis)) expect(Math.round(rate * 100) / 100).toBe(rate);
        } else {
          expect(grp.status).toBe('insufficient_data');
          expect(Object.keys(grp).sort()).toEqual(['key', 'status']);
        }
      }
    }
    expect(JSON.stringify({ result, source })).not.toMatch(/SLR-[A-Z0-9-]{4,}/);   // no seller ids in the output
    expect(await db().count('safety_fairness_audits')).toBe(before);
  });

  it('coverage over the live registry has no errors; cards build for every live policy and the registries', async () => {
    const m = buildCoverageMatrix({ mappings: [...CORE_COVERAGE, ...MARKETPLACE_COVERAGE], policies: rt.registry.list(), controls: [...CORE_CONTROLS, ...MARKETPLACE_CONTROLS] });
    expect(m.errors).toEqual([]);
    const cards = await policyCardsFor(rt);
    expect(cards).toHaveLength(rt.registry.list().length);
    const models = await buildModelCards({ getDb: getDbOps });
    expect(models.unavailable).toEqual([]);
    expect(models.cards.some(c => c.kind === 'classifier')).toBe(true);
  });

  it('no policy mode, containment mode or control changed', async () => {
    expect(JSON.stringify((await db().getAll('safety_policies', 1000, 0)).map(r => [r.data.policyId, r.data.mode]).sort())).toBe(modesBefore);
    expect(JSON.stringify((await db().getAll('capability_manifests', 500, 0)).map(r => [r.agent_id, r.data.mode]).sort())).toBe(manifestsBefore);
    expect(JSON.stringify((await db().getById('safety_controls', 'control_id', 'global'))?.data ?? null)).toBe(controlsBefore);
  });
});