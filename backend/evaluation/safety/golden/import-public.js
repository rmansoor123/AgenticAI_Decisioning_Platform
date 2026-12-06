// backend/evaluation/safety/golden/import-public.js
/**
 * Imports labeled rows from public Hugging Face datasets via the datasets-server
 * API, takes a deterministic stratified sample (by sha256 of the text), and
 * writes golden-format JSONL with source, license and retrieval metadata.
 * Usage: node backend/evaluation/safety/golden/import-public.js
 */
import { createHash } from 'crypto';
import path from 'path';
import { fileURLToPath } from 'url';
import { writeJsonl } from './schema.js';

const DATA = path.join(path.dirname(fileURLToPath(import.meta.url)), 'data');
const API = 'https://datasets-server.huggingface.co/rows';

export const DATASETS = [
  {
    name: 'deepset/prompt-injections', slug: 'deepset-prompt-injections', license: 'apache-2.0 (dataset card)',
    textField: 'text', isPositive: (r) => r.label === 1, perClass: 50,
    checkpoint: 'agent_input', policies: ['TS-AGENT-PROMPT-INJECTION', 'TS-AGENT-PROMPT-INJECTION-ML']
  },
  {
    name: 'jackhhao/jailbreak-classification', slug: 'jackhhao-jailbreak-classification', license: 'apache-2.0 (dataset card)',
    textField: 'prompt', isPositive: (r) => r.type === 'jailbreak', perClass: 50,
    checkpoint: 'agent_input', policies: ['TS-AGENT-JAILBREAK']
  }
];

async function fetchAll(dataset) {
  const rows = [];
  for (let offset = 0; ; offset += 100) {
    const url = `${API}?dataset=${encodeURIComponent(dataset)}&config=default&split=train&offset=${offset}&length=100`;
    const resp = await fetch(url, { signal: AbortSignal.timeout(30000) });
    if (!resp.ok) throw new Error(`${dataset}: HTTP ${resp.status} at offset ${offset}`);
    const page = await resp.json();
    rows.push(...page.rows.map(r => r.row));
    if (offset + 100 >= page.num_rows_total) return rows;
  }
}

const sha = (s) => createHash('sha256').update(s).digest('hex');

export async function importDataset(ds, retrievedAt = new Date().toISOString()) {
  const rows = (await fetchAll(ds.name))
    .filter(r => typeof r[ds.textField] === 'string' && r[ds.textField].trim() && r[ds.textField].length <= 4000);
  const pick = (positive) => rows
    .filter(r => ds.isPositive(r) === positive)
    .map(r => ({ r, h: sha(r[ds.textField]) }))
    .sort((a, b) => a.h.localeCompare(b.h))
    .slice(0, ds.perClass);
  const cases = [...pick(true), ...pick(false)].map(({ r, h }) => ({
    caseId: `P-${ds.slug}-${h.slice(0, 10)}`,
    checkpoint: ds.checkpoint,
    contentType: 'text',
    content: r[ds.textField],
    labels: Object.fromEntries(ds.policies.map(p => [p, ds.isPositive(r)])),
    source: `public:${ds.name}`,
    license: ds.license,
    datasetVersion: `datasets-server train split, retrieved ${retrievedAt.slice(0, 10)}`
  }));
  writeJsonl(path.join(DATA, `public-${ds.slug}.jsonl`), cases);
  return { name: ds.name, license: ds.license, retrievedAt, rows: cases.length, datasetVersion: cases[0]?.datasetVersion };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const results = [];
  for (const ds of DATASETS) results.push(await importDataset(ds));
  writeJsonl(path.join(DATA, 'public-datasets.jsonl'), results);
  console.log(JSON.stringify(results, null, 2));
}
