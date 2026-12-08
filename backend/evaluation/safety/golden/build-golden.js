// backend/evaluation/safety/golden/build-golden.js
/**
 * Merges handwritten, public and synthetic cases into data/golden.jsonl,
 * validates every case, de-duplicates by content, and writes MANIFEST.json.
 * Exits non-zero if the set is under 300 cases or any pack policy has fewer
 * than 8 positive or 8 negative labels and at least 300 cases at marketplace checkpoints.
 */
import { createHash } from 'crypto';
import { existsSync, readdirSync, writeFileSync, readFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { SEED_CASES } from './seed-cases.js';
import { MARKETPLACE_CASES } from './marketplace-cases.js';
import { validateGoldenCase, readJsonl, writeJsonl, GOLDEN_POLICIES } from './schema.js';

import { MARKETPLACE_CHECKPOINTS } from '../../../agents/core/safety/constants.js';

export const MIN_MARKETPLACE_CASES = 300;
export const OVERRIDES_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'label-overrides.json');
const DATA = path.join(path.dirname(fileURLToPath(import.meta.url)), 'data');

export function buildGolden() {
  const publicFiles = existsSync(DATA) ? readdirSync(DATA).filter(f => /^public-.+\.jsonl$/.test(f) && f !== 'public-datasets.jsonl') : [];
  const handwrittenFiles = existsSync(DATA) ? readdirSync(DATA).filter(f => /^handwritten-.+\.jsonl$/.test(f)).sort() : [];
  const sources = [
    ...SEED_CASES,
    ...MARKETPLACE_CASES,
    ...handwrittenFiles.flatMap(f => readJsonl(path.join(DATA, f))),
    ...publicFiles.flatMap(f => readJsonl(path.join(DATA, f))),
    ...(existsSync(path.join(DATA, 'synthetic.jsonl')) ? readJsonl(path.join(DATA, 'synthetic.jsonl')) : [])
  ];
  const overrides = existsSync(OVERRIDES_FILE) ? JSON.parse(readFileSync(OVERRIDES_FILE, 'utf8')) : {};
  const known = new Set(sources.map(c => c.caseId));
  const unknown = Object.keys(overrides).filter(id => !known.has(id));
  if (unknown.length) throw new Error(`label-overrides.json references unknown caseIds: ${unknown.join(', ')}`);
  const applied = { applied: 0, dropped: 0, relabeled: 0 };
  const seen = new Set();
  const cases = [];
  const rejected = [];
  for (let c of sources) {
    const errors = validateGoldenCase(c);
    if (errors.length) { rejected.push({ caseId: c.caseId, errors }); continue; }
    const ov = overrides[c.caseId];
    if (ov) {
      applied.applied++;
      if (ov.drop) { applied.dropped++; continue; }
      if (ov.labels) {
        c = { ...c, labels: { ...c.labels, ...ov.labels }, notes: `${c.notes ? `${c.notes}; ` : ''}label overridden: ${ov.reason || 'audit'}` };
        const errs = validateGoldenCase(c);
        if (errs.length) throw new Error(`override for ${c.caseId} makes the case invalid: ${errs.join(', ')}`);
        applied.relabeled++;
      }
    }
    const key = createHash('sha256').update(`${c.checkpoint}|${JSON.stringify(c.content).toLowerCase().replace(/\s+/g, ' ')}`).digest('hex');
    if (seen.has(key)) continue;
    seen.add(key);
    cases.push(c);
  }
  cases.sort((a, b) => a.caseId.localeCompare(b.caseId));

  const byPolicy = Object.fromEntries(Object.keys(GOLDEN_POLICIES).map(id => [id, { positive: 0, negative: 0 }]));
  const bySource = {};
  for (const c of cases) {
    bySource[c.source] = (bySource[c.source] || 0) + 1;
    for (const [id, v] of Object.entries(c.labels)) byPolicy[id][v ? 'positive' : 'negative']++;
  }
  const body = cases.map(c => JSON.stringify(c)).join('\n') + '\n';
  writeJsonl(path.join(DATA, 'golden.jsonl'), cases);
  const datasetsFile = path.join(DATA, 'public-datasets.jsonl');
  const manifest = {
    builtAt: new Date().toISOString(),
    total: cases.length,
    sha256: createHash('sha256').update(body).digest('hex'),
    bySource,
    byPolicy,
    datasets: existsSync(datasetsFile) ? readFileSync(datasetsFile, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)) : [],
    marketplaceCases: cases.filter(c => MARKETPLACE_CHECKPOINTS.includes(c.checkpoint)).length,
    overrides: applied,
    rejected
  };
  writeFileSync(path.join(DATA, 'MANIFEST.json'), JSON.stringify(manifest, null, 2) + '\n');

  const problems = [];
  if (cases.length < 300) problems.push(`only ${cases.length} cases (need >= 300)`);
  const marketplace = cases.filter(c => MARKETPLACE_CHECKPOINTS.includes(c.checkpoint)).length;
  if (marketplace < MIN_MARKETPLACE_CASES) problems.push(`only ${marketplace} marketplace cases (need >= ${MIN_MARKETPLACE_CASES})`);
  for (const [id, n] of Object.entries(byPolicy)) {
    if (n.positive < 8 || n.negative < 8) problems.push(`${id}: ${n.positive} positive / ${n.negative} negative (need >= 8 each)`);
  }
  return { manifest, problems };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { manifest, problems } = buildGolden();
  console.log(JSON.stringify({ total: manifest.total, bySource: manifest.bySource, byPolicy: manifest.byPolicy, rejected: manifest.rejected.length }, null, 2));
  if (problems.length) { console.error('Golden set incomplete:\n- ' + problems.join('\n- ')); process.exit(1); }
}
