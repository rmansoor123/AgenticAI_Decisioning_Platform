// backend/evaluation/safety/classifier/backfill-early-exit.js
/**
 * Backfills the per-label early-exit allowlist (ruling FI2, early-exit.js) into the ACTIVE classifier's model card
 * from the golden scores its gate already produced (<model dir>/golden-scores.jsonl against
 * models/datasets/<datasetId>/golden-eval.jsonl). No retraining, no LLM, no DB write. Then reloads the safety-lab
 * through the existing admin-token path (SAFETY_ADMIN_TOKEN from .env, sent only as the reload header, never printed)
 * and checks that the lab serves the new allowlist.
 * Usage (repo root): npm run safety:classifier:backfill-early-exit -- [--no-reload]
 * Exit codes: 0 ok, 1 error, 4 card written but the lab reload failed or serves another allowlist (it reads the card
 * at its next start or reload).
 */
import 'dotenv/config';
import { existsSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { createSafetyLabClient } from '../../../agents/core/safety/layers/safety-lab-client.js';
import { readJsonl } from '../golden/schema.js';
import { goldenMetrics } from './promotion.js';
import { earlyExitAllowlist, allowedFlags, readCard, writeCardEarlyExit } from './early-exit.js';
import { CLASSIFIER_DIR, DATASETS_DIR, readActivePointer } from './active-pointer.js';
import { parseFlags } from './cli-args.js';

export const RELOAD_PENDING_EXIT_CODE = 4;

export async function runEarlyExitBackfill({
  classifierDir = CLASSIFIER_DIR, datasetsDir = DATASETS_DIR, safetyLab = createSafetyLabClient(), reload = true,
  log = console.log, warn = console.warn, now = () => new Date().toISOString()
} = {}) {
  const pointer = readActivePointer(classifierDir);
  if (!pointer) throw new Error(`no ACTIVE.json in ${classifierDir}: there is no active classifier to backfill`);
  const card = readCard(pointer.absDir);
  if (card.modelId !== pointer.modelId) throw new Error(`ACTIVE.json names ${pointer.modelId} but the model card is ${card.modelId}`);
  const scoresFile = path.join(pointer.absDir, 'golden-scores.jsonl');
  const goldenFile = path.join(datasetsDir, String(card.datasetId), 'golden-eval.jsonl');
  if (!existsSync(goldenFile)) throw new Error(`no golden eval set for dataset ${card.datasetId} at ${goldenFile}`);
  const rows = existsSync(scoresFile) ? readJsonl(scoresFile) : [];
  if (!rows.length) throw new Error(`no golden scores for ${card.modelId} at ${scoresFile} (the gate writes them)`);

  const metrics = goldenMetrics(new Map(rows.map(r => [r.caseId, r.scores])), readJsonl(goldenFile), card.labels);
  const earlyExit = earlyExitAllowlist(metrics.perLabel, { source: 'backfill', now: now() });
  writeCardEarlyExit(pointer.absDir, earlyExit);
  const allowlist = allowedFlags(earlyExit);
  for (const [label, d] of Object.entries(earlyExit.labels)) {
    log(`${label}: positive ${d.positive.allowed ? 'ALLOWED' : 'signal only'} (${d.positive.errors}/${d.positive.atRisk} negatives >= 0.95, ${d.positive.cases} positives); ` +
      `negative ${d.negative.allowed ? 'ALLOWED' : 'signal only'} (${d.negative.errors}/${d.negative.atRisk} positives <= 0.02, ${d.negative.cases} negatives)`);
  }
  log(`wrote earlyExit (fingerprint ${earlyExit.fingerprint}) to ${card.modelId}/model_card.json`);
  const result = { modelId: card.modelId, fingerprint: earlyExit.fingerprint, allowlist, earlyExit };
  if (!reload) return { ...result, exitCode: 0 };
  try {
    const r = await safetyLab.reloadClassifier();
    const served = r?.classifier;
    if (served?.modelId === card.modelId && served?.earlyExit?.fingerprint === earlyExit.fingerprint) {
      log(`safety-lab now serves ${served.modelId} with early-exit allowlist ${earlyExit.fingerprint}`);
      return { ...result, exitCode: 0 };
    }
    warn(`[classifier] safety-lab reload serves ${served?.modelId ?? 'no model'} with allowlist ${served?.earlyExit?.fingerprint ?? 'none'}, expected ${card.modelId} ${earlyExit.fingerprint}; restart the safety-lab`);
  } catch (err) {
    warn(`[classifier] safety-lab reload failed (${err.message}); it reads the card at its next start`);
  }
  return { ...result, exitCode: RELOAD_PENDING_EXIT_CODE };
}

export const USAGE = `Usage: npm run safety:classifier:backfill-early-exit -- [--no-reload]
  Computes the per-label early-exit allowlist for the ACTIVE classifier from its golden-scores.jsonl (no retraining),
  writes it into the model card and reloads the safety-lab (admin token from SAFETY_ADMIN_TOKEN).
  --no-reload   write the card only
  --help, -h    print this and exit
Exit codes: 0 ok, 1 error, 4 card written but the lab reload failed or serves another allowlist.`;

export async function cli({ argv = process.argv, run = runEarlyExitBackfill, log = console.log } = {}) {
  const parsed = parseFlags(argv.slice(2), { 'no-reload': 'boolean' });
  if (parsed.help) { log(USAGE); return 0; }
  const result = await run({ reload: parsed.values['no-reload'] !== true });
  return result.exitCode;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  cli().then((code) => process.exit(code)).catch((err) => { console.error(err.message); process.exit(1); });
}
