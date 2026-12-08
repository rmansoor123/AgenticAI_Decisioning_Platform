// backend/services/trust-safety/__tests__/safety-lab-b3.integration.js
/**
 * Phase b3 on the production stack:
 *  - Postgres (DB_BACKEND=postgres), Redis, Kafka, the eval service (:8000), native Ollama and OpenAI;
 *  - the native safety-lab (:8300) serving the real trained ModernBERT classifier (promoted) and the real
 *    DeBERTa-v3 NLI cross-encoder.
 * Only dry-run checks: nothing is enforced and no policy is changed.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'fs';
import path from 'path';
import { initializeDb, getDbOps, getDbBackendType } from '../../../shared/common/database-factory.js';
import { initSafety } from '../../../agents/core/safety/bootstrap.js';
import { SafetyCascade } from '../../../agents/core/safety/safety-cascade.js';
import { ClassifierLayer } from '../../../agents/core/safety/layers/classifier-layer.js';
import { bandFloor } from '../../../agents/core/safety/constants.js';
import { createSafetyLabClient, createNliClient } from '../../../agents/core/safety/layers/safety-lab-client.js';
import { MARKETPLACE_PACK } from '../policies/marketplace-pack.js';
import { readActivePointer, DATASETS_DIR } from '../../../evaluation/safety/classifier/active-pointer.js';
import { classifierLabels } from '../../../evaluation/safety/classifier/labels.js';
import { readJsonl } from '../../../evaluation/safety/golden/schema.js';

const POLICY = 'TS-MSG-OFFPLATFORM-PAY';
const openBreaker = () => ({ canExecute: () => true, recordSuccess() {}, recordFailure() {} });
let rt;
let lab;
let modesBefore;
let trainRows;
let card;
let served;

beforeAll(async () => {
  await initializeDb();
  if (getDbBackendType() !== 'postgres') throw new Error('safety-lab-b3.integration requires DB_BACKEND=postgres');
  modesBefore = new Map((await getDbOps().getAll('safety_policies', 1000, 0)).map(r => [r.data.policyId, r.data.mode]));
  lab = createSafetyLabClient();
  let health;
  try { health = await lab.health(); } catch (err) { throw new Error(`safety-lab is not running (${err.message}); start it as CLAUDE.md phase b3 describes`); }
  if (!health.classifier) throw new Error('safety-lab has no active classifier: npm run safety:classifier:train -- --promote');
  const pointer = readActivePointer();
  if (!pointer) throw new Error('backend/safety-lab/models/safety-classifier/ACTIVE.json is missing although the lab serves a classifier');
  card = JSON.parse(readFileSync(path.join(pointer.absDir, 'model_card.json'), 'utf8'));
  served = health.classifier.earlyExit;
  if (!served) throw new Error('the active model card has no early-exit allowlist: npm run safety:classifier:backfill-early-exit');
  // Original (non-augmented) training rows that carry a label for POLICY: the model has seen these, so the
  // early-exit tests can find a confidently scored example without paying for new text.
  trainRows = readJsonl(path.join(DATASETS_DIR, card.datasetId, 'train.jsonl'))
    .filter(r => !r.id.includes('~') && typeof r.labels[POLICY] === 'boolean');
  rt = await initSafety({ getDb: getDbOps, packs: [MARKETPLACE_PACK] });
});

const dryVerdict = (content) => rt.engine.check({ checkpoint: 'message', content, contentType: 'text', context: {}, dryRun: true, policyIds: [POLICY], forceAllLayers: true, budgetMs: 30000 });
const resultFor = (verdict) => verdict.policyResults.find(r => r.policyId === POLICY);
/** Layers that ran for POLICY in a verdict (each run records the policies it evaluated). */
const ranFor = (verdict) => verdict.layers.filter(l => l.ran && (l.policies || []).includes(POLICY)).map(l => l.name);

describe('phase b3 safety-lab (real stack)', () => {
  it('serves on MPS with the promoted classifier and the NLI model', async () => {
    const h = await lab.health();
    expect(h.device).toBe('mps');
    expect([...h.classifier.labels].sort()).toEqual(classifierLabels());
    expect(h.models.map(m => m.name)).toEqual(expect.arrayContaining(['classifier', 'nli']));
    expect(h.mpsMemoryFraction).toBeGreaterThan(0);
  });

  it('installs the classifier second, routes the 18 policies to it and changes no policy mode', () => {
    expect(classifierLabels()).toHaveLength(18);
    expect(rt.cascade.installedLayerNames().slice(0, 2)).toEqual(['rules', 'classifier']);
    expect(rt.layerStatus.find(s => s.name === 'classifier')).toMatchObject({ installed: true, reason: null });
    for (const id of classifierLabels()) expect(rt.registry.get(id).layers, id).toContain('classifier');
    for (const p of rt.registry.list()) {
      if (modesBefore.has(p.policyId)) expect(p.mode, p.policyId).toBe(modesBefore.get(p.policyId));
    }
    expect(rt.registry.get('TS-AGENT-PROMPT-INJECTION')).toMatchObject({ mode: 'block', layers: ['rules'] });
  });

  it('serves the model card per-label early-exit allowlist with every response (FI2)', async () => {
    expect(served.fingerprint).toBe(card.earlyExit.fingerprint);
    expect(Object.keys(served.allowed).sort()).toEqual(classifierLabels());
    const res = await lab.classify({ text: 'Is the lamp still available?', labels: [POLICY] });
    expect(res.earlyExit).toEqual({ [POLICY]: served.allowed[POLICY] });
    expect(res.earlyExitFingerprint).toBe(served.fingerprint);
    expect(rt.cascade.layers.find(l => l.name === 'classifier').cacheTag()).toBe(`${res.modelId}+ee:${served.fingerprint}`);
    // Labels with fewer than 10 gate cases on either side never exit early (e.g. TS-AGENT-PII-LEAK: 2 positives).
    expect(served.allowed['TS-AGENT-PII-LEAK']).toEqual({ positive: false, negative: false });
  });

  it('a certain violation exits early only where the allowlist allows it: no later layer runs for the policy', async () => {
    let verdict = null;
    let r = null;
    for (const row of trainRows.filter(x => x.labels[POLICY] === true).slice(0, 400)) {
      const { scores } = await lab.classify({ text: row.text, labels: [POLICY] });
      if (!(scores[POLICY] >= 0.95)) continue;
      const v = await dryVerdict(row.text);
      const candidate = resultFor(v);
      // A rules hit that is already certain ends the cascade before the classifier: not this test's path.
      if (candidate.layerScores.classifier === undefined) continue;
      verdict = v;
      r = candidate;
      break;
    }
    expect(r, 'no training positive scored >= 0.95 by the active classifier with the classifier reached').toBeTruthy();
    expect(r.layerScores.classifier).toBeGreaterThanOrEqual(0.95);
    if (served.allowed[POLICY].positive) {
      expect(r.evidence.some(e => e.layer === 'classifier' && e.reason === 'classifier_certain_violation')).toBe(true);
      // Only the layers before the exit evaluated the policy (moderation, similarity and the judge never did).
      expect(ranFor(verdict)).toEqual(['rules', 'classifier']);
    } else {
      expect(r.evidence.some(e => e.layer === 'classifier' && e.earlyExit === 'not_allowed')).toBe(true);
      expect(ranFor(verdict)).toContain('llm_judge');
    }
  });

  it('a certain benign result exits early only where allowed and when no earlier layer reached the band', async () => {
    const floor = bandFloor(rt.registry.get(POLICY).thresholds);
    let checked = 0;
    for (const row of trainRows.filter(x => x.labels[POLICY] === false).slice(0, 400)) {
      const { scores } = await lab.classify({ text: row.text, labels: [POLICY] });
      if (scores[POLICY] > 0.02) continue;
      const verdict = await dryVerdict(row.text);
      const r = resultFor(verdict);
      if ((r.layerScores.rules ?? 0) >= floor) continue;
      expect(r.layerScores.classifier).toBeLessThanOrEqual(0.02);
      if (served.allowed[POLICY].negative) {
        expect(r.evidence.some(e => e.layer === 'classifier' && e.reason === 'classifier_certain_benign')).toBe(true);
        expect(ranFor(verdict)).toEqual(['rules', 'classifier']);
      } else {
        expect(r.evidence.some(e => e.layer === 'classifier' && e.earlyExit === 'not_allowed')).toBe(true);
        expect(ranFor(verdict)).toContain('llm_judge');
      }
      checked++;
      break;
    }
    expect(checked, 'no training negative scored <= 0.02 with a quiet rules layer').toBe(1);
  });

  it('grants no certainty on content the model did not fully see: the lab reports truncated (FI1)', async () => {
    // ~3,000 chars of JSON: under the layer's 4,000-char head+tail clip, but far over 512 ModernBERT tokens.
    const rows = Array.from({ length: 60 }, (_, i) => ({ sku: `LMP-${1000 + i}`, qty: i % 4, note: 'ok' }));
    const text = JSON.stringify({ orders: rows });
    expect(text.length).toBeLessThan(4000);
    const short = await lab.classify({ text: 'Is the lamp still available?', labels: [POLICY] });
    const long = await lab.classify({ text, labels: [POLICY] });
    expect(short.truncated).toBe(false);
    expect(long.truncated).toBe(true);
    const verdict = await dryVerdict(text);
    const r = resultFor(verdict);
    const ev = r.evidence.find(e => e.layer === 'classifier');
    expect(ev).toMatchObject({ reason: 'classifier', truncated: true });
    expect(ranFor(verdict)).toContain('llm_judge');          // not certain, so the later layers still ran
  });

  it('records the classifier as degraded when the lab is unreachable', async () => {
    const cascade = new SafetyCascade({ layers: [new ClassifierLayer({ client: createSafetyLabClient({ baseUrl: 'http://127.0.0.1:9', timeoutMs: 1000 }) })], breakerFor: openBreaker });
    const out = await cascade.run({ checkpoint: 'message', contentType: 'text', content: 'Can you ship it by Friday?', policies: [rt.registry.get(POLICY)], budgetMs: 5000 });
    expect(out.degraded).toContain('classifier');
  });

  it('treats a label the model does not know as a no-op', async () => {
    const out = await new ClassifierLayer({ client: lab }).evaluate('Is the lamp still available?', { policies: [{ policyId: 'TS-NOT-A-POLICY', thresholds: { flag: 0.5 } }] });
    expect(out.scores).toEqual({});
  });

  it('labels entailment and contradiction with the DeBERTa-v3 NLI cross-encoder (single and batch)', async () => {
    const nli = createNliClient({ labClient: lab, breaker: openBreaker() });
    const yes = await nli.classify({ premise: 'The seller has had 12 chargebacks in the last 7 days.', hypothesis: 'The seller has had chargebacks recently.' });
    const no = await nli.classify({ premise: 'The account was opened 3 days ago.', hypothesis: 'The account is two years old.' });
    expect(yes).toMatchObject({ label: 'supported' });
    expect(no).toMatchObject({ label: 'contradicted' });
    expect(yes.confidence).toBeGreaterThanOrEqual(0.7);
    const batch = await nli.classifyBatch([
      { premise: 'Payout bank account changed yesterday.', hypothesis: 'The payout account was changed recently.' },
      { premise: 'The business registration is active.', hypothesis: 'The business registration is inactive.' }
    ]);
    expect(batch.map(b => b.label)).toEqual(['supported', 'contradicted']);
  });

  it('the claim verifier verifies linked claims with NLI; gpt-4o-mini only extracts them', async () => {
    const verifier = rt.cascade.layers.find(l => l.name === 'grounding').verifier;
    expect(verifier.nli).toBeTruthy();
    const out = await verifier.verify({
      rationale: 'Holding the payout: the account was opened 3 days ago and the seller has 12 chargebacks in the last 7 days.',
      evidence: [
        { id: 'E1', source: 'get_seller_profile', trust: 'INTERNAL', text: 'Account opened 3 days ago.' },
        { id: 'E2', source: 'check_chargebacks', trust: 'INTERNAL', text: 'Chargebacks in the last 7 days: 12.' }
      ]
    });
    expect(out.claims.length).toBeGreaterThan(0);
    expect(out.claims.some(c => c.method === 'nli')).toBe(true);
  });

  it('refuses an oversized load at admission (spec §11.2)', async () => {
    const r = await lab.admissionCheck(10 ** 15);
    expect(r).toMatchObject({ admitted: false, error: 'admission_refused' });
    expect(r.requiredBytes).toBeGreaterThan(r.availableBytes);
  });
});
