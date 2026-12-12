// backend/agents/core/safety/governance/coverage-matrix.js
/** Coverage matrix (spec §8; plan e ruling 20): framework item -> covering policies/controls; status covered (any
 *  'covers'), partial (only 'partial'), gap (none). Errors list mapped ids missing from the catalogue, mappings for
 *  subjects that do not exist, and subjects without any mapping. Pure. */
import { FRAMEWORKS } from './frameworks.js';

const LEVELS = ['covers', 'partial'];

export function buildCoverageMatrix({ frameworks = FRAMEWORKS, mappings = [], policies = [], controls = [], notes = [], now = () => new Date().toISOString() }) {
  const catalog = new Map();
  for (const f of frameworks) for (const i of f.items) catalog.set(`${f.key}|${i.id}`, []);
  const subjects = new Map();
  for (const p of policies) subjects.set(`policy|${p.policyId}`, { kind: 'policy', id: p.policyId, name: p.name ?? p.policyId, items: [] });
  for (const c of controls) subjects.set(`control|${c.controlId}`, { kind: 'control', id: c.controlId, name: c.name ?? c.controlId, items: [] });
  const errors = [];
  for (const { subject, items } of mappings) {
    const key = `${subject.kind}|${subject.id}`;
    const target = subjects.get(key);
    if (!target) { errors.push({ kind: 'unknown_subject', subject: { kind: subject.kind, id: subject.id } }); continue; }
    for (const [framework, id, level, note] of items) {
      const slot = catalog.get(`${framework}|${id}`);
      if (!slot) { errors.push({ kind: 'unknown_framework_item', framework, id, subject: { kind: subject.kind, id: subject.id } }); continue; }
      if (!LEVELS.includes(level)) { errors.push({ kind: 'invalid_level', framework, id, level, subject: { kind: subject.kind, id: subject.id } }); continue; }
      slot.push({ kind: subject.kind, id: subject.id, level, note: String(note ?? '') });
      target.items.push({ framework, id, level, note: String(note ?? '') });
    }
  }
  for (const s of subjects.values()) if (!s.items.length) errors.push({ kind: 'unmapped_subject', subject: { kind: s.kind, id: s.id } });
  const out = frameworks.map(f => {
    const items = f.items.map(i => {
      const coveredBy = catalog.get(`${f.key}|${i.id}`);
      const status = coveredBy.some(c => c.level === 'covers') ? 'covered' : coveredBy.length ? 'partial' : 'gap';
      return { id: i.id, title: i.title, verification: i.verification, status, coveredBy };
    });
    const counts = { total: items.length, covered: items.filter(i => i.status === 'covered').length, partial: items.filter(i => i.status === 'partial').length, gap: items.filter(i => i.status === 'gap').length };
    return { key: f.key, name: f.name, version: f.version, source: f.source, scope: f.scope, counts, items };
  });
  return { generatedAt: now(), frameworks: out, subjects: [...subjects.values()], errors, notes: [...notes] };
}
