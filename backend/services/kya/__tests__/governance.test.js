// plan K4 Task 6: KYA in the governance pages. Every policy and control is mapped; the cards are there or say why not; the fairness
// source counts by operator and publishes no operator; the CLI audits KYA only.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as React from 'react';
import { mount, stubServer } from '../../../__tests__/helpers/mini-dom.js';
import { mkdtempSync, readFileSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { pathToFileURL } from 'url';
import { fakeQueryDb } from '../../../evaluation/shared/memory-query-db.js';
import { findImports, resolveImport } from '../../../agents/core/account-security/__tests__/helpers/import-scan.js';
import { buildCoverageMatrix } from '../../../agents/core/safety/governance/coverage-matrix.js';
import { computeFairness } from '../../../agents/core/safety/governance/fairness.js';
import { LIABILITY_RULES, LIABILITY_RULES_VERSION } from '../../../agents/core/agent-identity/liability.js';
import { resetGovernanceExtensions } from '../../trust-safety/governance/extensions.js';
import { runFairnessAudit, USAGE } from '../../trust-safety/governance/fairness-runner.js';
import { KYA_PACK } from '../policies/kya-pack.js';
import { KYA_CONTROLS, KYA_COVERAGE, KYA_NOTES } from '../governance/coverage-kya.js';
import { kyaGovernanceExtension } from '../governance/extension.js';
import { KYA_FAIRNESS_DIMENSIONS, KYA_FAIRNESS_RATES, loadKyaChecks } from '../governance/fairness-source.js';
import { liabilityRuleCard } from '../governance/rule-card.js';
import { main } from '../governance/fairness-cli.js';
import { EVALUATION_FILE, liabilityEvaluation } from '../liability/evaluation-report.js';
import { REPORTS, REPORTS_DIR, readCommitted } from '../benchmark-reports.js';

const server = readFileSync(new URL('../../../gateway/server.js', import.meta.url), 'utf8');

describe('coverage', () => {
  const matrix = (policies) => buildCoverageMatrix({ mappings: KYA_COVERAGE, policies, controls: KYA_CONTROLS, notes: KYA_NOTES });
  it('maps each of the five registered KYA policies and every control, only to items the catalogue has', () => {
    expect(KYA_PACK.policies).toHaveLength(5);
    const m = matrix(KYA_PACK.policies);
    expect(m.errors).toEqual([]);
    expect(m.subjects.every(s => s.items.length > 0)).toBe(true);
    expect(KYA_CONTROLS.map(c => c.controlId)).toEqual(['CTL-KYA-SIGNATURE-FLOOR', 'CTL-KYA-MANDATE-RESERVATION', 'CTL-KYA-RESERVE-GUARD', 'CTL-KYA-TWO-PEOPLE', 'CTL-KYA-LABEL-WALL']);
    for (const c of KYA_CONTROLS) expect(() => readFileSync(new URL(`../../../${c.module}`, import.meta.url)), c.module).not.toThrow();
  });
  it('a policy nobody mapped is an error, not silence', () => {
    expect(matrix([...KYA_PACK.policies, { policyId: 'TS-KYA-NEW' }]).errors).toEqual([{ kind: 'unmapped_subject', subject: { kind: 'policy', id: 'TS-KYA-NEW' } }]);
  });
  it('the notes say that the policies are in shadow and that liability is only suggested; nothing claims full cover for a shadow policy', () => {
    expect(KYA_NOTES.join(' ')).toMatch(/in shadow unless/);
    expect(KYA_NOTES.join(' ')).toMatch(/suggested, not decided/);
    expect(KYA_COVERAGE.filter(x => x.subject.kind === 'policy').flatMap(x => x.items).every(i => i[2] === 'partial')).toBe(true);
  });
});

describe('cards', () => {
  const temp = (report) => { const dir = mkdtempSync(path.join(tmpdir(), 'kya-ff-')); if (report !== undefined) writeFileSync(path.join(dir, EVALUATION_FILE), typeof report === 'string' ? report : JSON.stringify(report)); return pathToFileURL(`${dir}/`); };
  const real = () => JSON.parse(readFileSync(new URL(EVALUATION_FILE, REPORTS_DIR), 'utf8'));
  it('the rule card: version, rules in order and the result all come from the files', () => {
    const card = liabilityRuleCard(); const { harmful, proposals } = real();
    expect(card).toMatchObject({ kind: 'kya_rules', modelId: LIABILITY_RULES_VERSION });
    expect(card.details.rules.map(r => [r.rule, r.names])).toEqual(LIABILITY_RULES.rules.map(r => [r.rule, r.party ?? 'nobody']));
    const { count, of } = harmful.principalWronglyProposed.genuine_victim; const ordinary = proposals.endByVariant['friendly_fraud/plain'].principal;
    expect(card.limitations[0]).toContain(`${count} of ${of}`); expect(card.limitations[0]).toContain(`${ordinary.count} of ${ordinary.of}`);
    expect(real().inputs.rules).not.toBe(LIABILITY_RULES_VERSION); expect(card.limitations[1]).toMatch(/do not suggest the account holder any more/);
    expect(card.metrics).toMatchObject({ status: 'available', measuredWith: real().inputs.rules, namedTheAccountHolder: { realVictims: { count, of }, ordinaryFriendlyFraud: { count: ordinary.count, of: ordinary.of } } });
    expect(card.metrics.assumedCredit.every(r => Object.hasOwn(r, 'moreWonAgainstFriendlyFraud') && Object.hasOwn(r, 'moreWonAgainstRealVictims'))).toBe(true);
    const said = card.limitations.join(' ');
    for (const re of [/operator's own report/i, /policy choice/i, /records are missing, late or contradict/i, /order/, /reputation/i, /manipulat/i]) expect(said).toMatch(re);
  });
  it('no number of the result is typed into the code', () => {
    const { harmful, proposals } = real(); const plain = proposals.endByVariant['friendly_fraud/plain'].principal; const victims = harmful.principalWronglyProposed.genuine_victim;
    for (const f of ['../governance/rule-card.js', '../governance/coverage-kya.js', '../liability/evaluation-report.js', '../liability/views.js', '../../../../src/components/kya/liabilityFormat.js', '../../../../src/components/kya/LiabilityDetail.jsx', '../../../../src/components/kya/LiabilityEvaluation.jsx', '../../../../src/pages/kya/KyaLiability.jsx'])
      expect(readFileSync(new URL(f, import.meta.url), 'utf8'), f).not.toMatch(new RegExp(`\\b(${victims.count}|${plain.count}|${plain.of}|${LIABILITY_RULES_VERSION}|0 of 24)\\b`));
  });
  it('without a report, with a broken one or one of other rules the result is not available, and says why', () => {
    expect(liabilityRuleCard({ dir: temp() }).metrics).toEqual({ status: 'not_available', reason: 'held_out_report_missing' });
    expect(liabilityRuleCard({ dir: temp('{') }).metrics.status).toBe('not_available');
    const old = real(); old.inputs.rules = 'kya-liability-v1';
    expect(liabilityRuleCard({ dir: temp(old) }).metrics).toEqual({ status: 'not_available', reason: 'held_out_report_is_for_kya-liability-v1' });
    for (const dir of [temp(), temp(old)]) expect(liabilityRuleCard({ dir }).limitations.join(' ')).toMatch(/cannot tell a manipulated agent/);
  });
  it('the extension offers the model card, present or not, and the rule card', () => {
    const registry = { get: (id) => (id === 'TS-KYA-MODEL' ? { mode: 'flag' } : null) };
    const got = kyaGovernanceExtension.modelCards({ registry, controls: { isKillSwitchOn: () => false } });
    expect(got.cards.map(c => c.kind)).toContain('kya_rules');
    expect([...got.cards, ...got.unavailable].filter(c => c.kind === 'kya_model')).toHaveLength(1);
    const model = got.cards.find(c => c.kind === 'kya_model'); if (model) expect(model.status).toBe('FLAG');
    const dark = kyaGovernanceExtension.modelCards({ registry, controls: null }).cards.find(c => c.kind === 'kya_model'); if (dark) expect(dark.status).toMatch(/forced/);
  });
  it('a rules file or model definition that cannot be read costs its card, never the gateway', async () => {
    vi.resetModules();
    vi.doMock('fs', async (original) => {
      const fs = await original();
      const read = (f, ...a) => { if (/liability-rules\.json|behaviour-features\.json/.test(String(f))) throw Object.assign(new Error('gone'), { code: 'ENOENT' }); return fs.readFileSync(f, ...a); };
      return { ...fs, readFileSync: read, default: { ...fs, readFileSync: read } };
    });
    try {
      const { kyaGovernanceExtension: fresh } = await import('../governance/extension.js');
      const got = fresh.modelCards({ registry: null, controls: null });
      expect(got.cards.map(c => c.kind)).not.toContain('kya_rules');
      expect(got.unavailable.map(u => u.kind)).toContain('kya_rules');
      expect(fresh.coverage.length).toBeGreaterThan(5);
    } finally { vi.doUnmock('fs'); vi.resetModules(); }
  });
  it('nothing the gateway imports statically reaches the rules or the behaviour definitions through it', () => {
    const seen = new Set();
    const walk = (f) => { if (seen.has(f) || !f.endsWith('.js')) return; seen.add(f); for (const s of findImports(readFileSync(f, 'utf8').replace(/\bimport\([^)]*\)/g, ''))) { const to = resolveImport(f, s); if (to) walk(to); } };
    walk(new URL('../governance/extension.js', import.meta.url).pathname);
    expect(seen.size).toBeGreaterThan(5);
    expect([...seen].filter(f => /agent-identity\/liability|kya\/behaviour\/|behaviour-features|kya\/model\/|liability\/service/.test(f))).toEqual([]);
  });
});

const W = { windowStart: '2026-12-03T00:00:00.000Z', windowEnd: '2026-12-10T00:00:00.000Z' };
const opId = (n) => `KOP-PLANTED${String.fromCharCode(65 + n)}AAAAAAAA`;
const TS = '2026-12-05T10:00:00.000Z';
/** `operators` operators, each with `each` checkouts; every second operator is German. */
async function seeded({ operators = 12, each = 10 } = {}) {
  const db = fakeQueryDb(); const put = (table, pk, row) => db.insert(table, pk, row[Object.keys(row)[0]], row);
  for (let o = 0; o < operators; o++) {
    await put('kya_operators', 'operator_id', { operatorId: opId(o), country: o % 2 ? 'US' : 'DE', createdAt: o < 6 ? '2026-11-25T00:00:00.000Z' : '2025-10-01T00:00:00.000Z' });
    await put('kya_agents', 'agent_id', { agentId: `KAG-${o}`, operatorId: opId(o), purpose: o % 2 ? 'shopping' : 'reordering' });
    for (let i = 0; i < each; i++) {
      const checkoutId = `CHK-${o}-${i}`;
      await put('kya_verifications', 'verification_id', { verificationId: `KVR-${o}-${i}`, checkoutId, ts: TS, operatorId: opId(o), agentId: `KAG-${o}`, result: 'verified' });
      const act = (policyId, outcome) => put('kya_actions', 'action_id', { actionId: `KAC-${policyId}-${o}-${i}`, checkoutId, subjectKind: 'checkout', policyId, outcome, ts: TS });
      if (i === 0) await act('TS-KYA-REFUSE', 'would_have');
      if (i === 1) await act('TS-KYA-STEPUP', 'executed');
      if (i === 2) await act('TS-KYA-REVIEW', 'flagged');
      if (i === 3) await act('TS-KYA-RESTRICT', 'would_have');
    }
  }
  return db;
}
const liability = (db, n, over) => db.insert('kya_liability', 'liability_id', `KLB-${n}`, { liabilityId: `KLB-${n}`, checkoutId: `CHK-0-${n}`, status: 'confirmed', confirmed: { party: 'operator' }, ...over });

describe('fairness scope kya', () => {
  it('one check per verified agent checkout, grouped by purpose, age and country; would-have counted as would-be only', async () => {
    const db = await seeded();
    await liability(db, 4, {}); await liability(db, 5, { status: 'recovered' });
    await liability(db, 6, { status: 'reversed' }); await liability(db, 7, { confirmed: { party: 'principal' } }); await liability(db, 8, { status: 'proposed', confirmed: null });
    const { checks, source } = await loadKyaChecks(() => db, W);
    expect(checks).toHaveLength(120);
    expect(KYA_FAIRNESS_RATES).toEqual(['refuse', 'step_up', 'review', 'operator_liability']);
    expect(checks.find(c => c.subjectId === opId(0)).groups).toEqual({ agent_purpose: 'reordering', operator_age: 'lt_30d', operator_country: 'DE' });
    const n = (basis, rate) => checks.filter(c => c[basis].includes(rate)).length;
    expect(['refuse', 'step_up', 'review', 'operator_liability'].map(r => [n('wouldBe', r), n('effective', r)])).toEqual([[12, 0], [12, 12], [12, 0], [2, 2]]);
    expect(source).toMatchObject({ events: 120, sellersMissing: 0, truncated: false });
  });
  it('only an executed action is effective, and a window that hit its limit is marked', async () => {
    const db = await seeded(); for (const [, row] of db.tables.get('kya_actions')) if (row.data.policyId === 'TS-KYA-REVIEW') expect(row.data.outcome).toBe('flagged');
    const { checks } = await loadKyaChecks(() => db, W); expect(checks.filter(c => c.effective.includes('review'))).toEqual([]); expect(checks.filter(c => c.wouldBe.includes('review'))).toHaveLength(12);
    for (const [limit, truncated] of [[47, true], [48, true], [121, false]]) expect([limit, (await loadKyaChecks(() => db, { ...W, limit })).source.truncated]).toEqual([limit, truncated]);
  });
  it('publishes no operator, checkout or agent id; the scan finds the planted ids in the unpublished checks first', async () => {
    const db = await seeded(); const SCAN = /KOP-|CHK-|KAG-|PLANTED/;
    const { checks } = await loadKyaChecks(() => db, W);
    expect(JSON.stringify(checks)).toMatch(SCAN);
    const stored = [];
    const def = kyaGovernanceExtension.fairnessScope;
    const { result, source, audit } = await runFairnessAudit({ getDb: () => db, store: { record: async (a) => { stored.push(a); return { ...a, auditId: 'FA-1' }; } }, now: new Date('2026-12-10T05:00:00.000Z'), actor: 't', scope: 'kya', scopes: { kya: def } });
    expect(stored).toHaveLength(1);
    expect(JSON.stringify([result, source, audit])).not.toMatch(SCAN);
    expect(result.totals.operators).toBe('1-19');
    expect(result.dimensions.operator_country.groups.map(g => [g.key, g.status])).toEqual([['DE', 'ok'], ['US', 'ok']]);
    expect(result.dimensions.operator_country.groups[0].rates).toMatchObject({ wouldBe: { refuse: 0.1 }, effective: { refuse: 0, step_up: 0.1 } });
  });
  it('under 20 checks or 5 operators a group is there as insufficient, without a number', async () => {
    for (const size of [{ operators: 8, each: 100 }, { operators: 12, each: 3 }]) {
      const { checks } = await loadKyaChecks(await seeded(size).then(db => () => db), W);
      const out = computeFairness(checks, { rates: KYA_FAIRNESS_RATES, dimensions: KYA_FAIRNESS_DIMENSIONS });
      expect(out.dimensions.operator_country.groups).toEqual([{ key: 'DE', status: 'insufficient_data' }, { key: 'US', status: 'insufficient_data' }]);
      expect(out.alerts).toEqual([]);
    }
  });
  it('an alert names the policy behind the rate, and none for a decision people made', async () => {
    const db = await seeded({ operators: 20, each: 10 });
    for (const [id, row] of [...db.tables.get('kya_actions')]) if (row.data.policyId === 'TS-KYA-REFUSE' && Number(row.data.checkoutId.split('-')[1]) % 2) db.tables.get('kya_actions').delete(id);
    for (let o = 1; o < 20; o += 2) for (let i = 4; i < 8; i++) await db.insert('kya_liability', 'liability_id', `KLB-${o}-${i}`, { liabilityId: `KLB-${o}-${i}`, checkoutId: `CHK-${o}-${i}`, status: 'confirmed', confirmed: { party: 'operator' } });
    const { checks } = await loadKyaChecks(() => db, W);
    const { alerts } = computeFairness(checks, { rates: KYA_FAIRNESS_RATES, dimensions: ['operator_country'] });
    const named = (rate) => alerts.filter(a => a.rate === rate).map(a => a.contributingPolicies);
    expect(named('operator_liability').length).toBeGreaterThan(0); expect(named('operator_liability').flat()).toEqual([]);
    expect(alerts.some(a => a.rate === 'refuse')).toBe(true);
    const { alerts: turned } = computeFairness(checks.map(c => ({ ...c, groups: { operator_country: c.groups.operator_country === 'DE' ? 'US' : 'DE' } })), { rates: KYA_FAIRNESS_RATES, dimensions: ['operator_country'] });
    expect(turned.filter(a => a.rate === 'refuse').flatMap(a => a.contributingPolicies.map(p => p.policyId))).toEqual(['TS-KYA-REFUSE']);
  });
  it('a missing operator record is counted and unknown; without migration 033 the other rates are still there', async () => {
    const db = await seeded(); db.tables.get('kya_operators').delete(opId(0));
    const { query } = db; db.query = async (t, ...a) => { if (t === 'kya_liability') throw Object.assign(new Error('relation "kya_liability" does not exist'), { code: '42P01' }); return query(t, ...a); };
    const { checks, source } = await loadKyaChecks(() => db, W);
    expect(source.sellersMissing).toBe(1);
    expect(checks.find(c => c.subjectId === opId(0)).groups).toMatchObject({ operator_age: 'unknown', operator_country: 'unknown' });
    expect(checks.filter(c => c.wouldBe.includes('refuse'))).toHaveLength(12);
    db.query = async () => { throw new Error('down'); };
    await expect(loadKyaChecks(() => db, W)).rejects.toThrow('down');
  });
});

describe('kya:fairness', () => {
  beforeEach(resetGovernanceExtensions); afterEach(resetGovernanceExtensions);
  const deps = () => { const logs = []; return { logs, initDb: vi.fn(async () => {}), backendType: () => 'postgres', getDb: () => ({ query: async () => [], insert: async () => {}, getById: async () => null }), log: (m) => logs.push(m) }; };
  it('defaults to the kya scope and speaks of operators', async () => {
    const d = deps(); expect(await main(['node', 'cli', '--dry-run'], d)).toBe(0);
    expect(d.logs[0]).toMatch(/^\[kya\].*operators 0/); expect(d.logs.at(-1)).toMatch(/nothing stored/);
  });
  it('its help names itself and the one scope it has', async () => {
    const d = deps(); expect(await main(['node', 'cli', '--help'], d)).toBe(0); expect(d.logs[0]).toMatch(/^Usage: npm run kya:fairness -- .*\[--scope kya\]/); expect(d.logs[0]).toMatch(/--scope S +kya \(default\)/); expect(d.logs[0]).not.toMatch(/marketplace|\bato\b|payments|safety:fairness/); expect(d.initDb).not.toHaveBeenCalled();
  });
  it.each([['marketplace'], ['payments'], ['ato'], [undefined]])('refuses --scope %s before the database is opened', async (scope) => {
    const d = deps(); await expect(main(['node', 'cli', '--scope', ...(scope ? [scope] : [])], d)).rejects.toThrow('kya:fairness only audits --scope kya'); expect(d.initDb).not.toHaveBeenCalled();
  });
  it('is an npm script, is in the usage text, and the gateway registers and schedules it once', () => {
    expect(JSON.parse(readFileSync(new URL('../../../../package.json', import.meta.url), 'utf8')).scripts['kya:fairness']).toBe('node backend/services/kya/governance/fairness-cli.js');
    expect(USAGE).toContain('--scope marketplace|ato]'); expect(USAGE).not.toMatch(/kya|payments/);   // what npm run safety:fairness has
    expect(server.match(/^ {2}registerGovernanceExtension\(kyaGovernanceExtension\);/gm)).toHaveLength(1);
    expect(server.match(/^ {2}startFairnessAudits\(\{ store: fairnessStore, scope: 'kya', run: \(\) => runFairnessAudit\(\{ getDb: getDbOps, store: fairnessStore, actor: 'fairness-scheduler', scope: 'kya' \}\) \}\);/gm)).toHaveLength(1);
  });
});

describe('the held-out report', () => {
  const real = () => JSON.parse(readFileSync(new URL(EVALUATION_FILE, REPORTS_DIR), 'utf8'));
  const from = (report) => { const dir = mkdtempSync(path.join(tmpdir(), 'kya-ff-')); writeFileSync(path.join(dir, EVALUATION_FILE), JSON.stringify(report)); return liabilityEvaluation({ dir: pathToFileURL(`${dir}/`) }); };
  it('is the committed one of the evaluation', async () => {
    const { REPORT_FILE } = await import('../../../evaluation/kya/friendly-fraud/evaluation.js');
    expect(path.basename(REPORT_FILE)).toBe(EVALUATION_FILE);
  });
  it('only the listed committed files can be read, by name', () => {
    for (const name of [...REPORTS.map(r => r.file), EVALUATION_FILE]) expect([name, readCommitted(name)]).toEqual([name, expect.any(Object)]);
    for (const name of ['../seeds.js', 'kya-friendly-fraud-dev.json', '', undefined, new URL(EVALUATION_FILE, REPORTS_DIR), `./${EVALUATION_FILE}`]) expect(() => readCommitted(name), String(name)).toThrow('report_name_refused');
  });
  it('says in one sentence that naming the account holder does not separate a victim from a liar, with the counts of the file', () => {
    const e = liabilityEvaluation(); const { harmful, proposals } = real(); const v = harmful.principalWronglyProposed.genuine_victim; const p = proposals.endByVariant['friendly_fraud/plain'].principal;
    expect(e.available).toBe(true);
    expect(e.principal).toMatchObject({ victims: { count: v.count, of: v.of }, ordinary: { count: p.count, of: p.of }, separates: false });
    expect(e.principal.text).toContain(`${v.count} of ${v.of}`); expect(e.principal.text).toContain(`${p.count} of ${p.of}`);
    expect(e.principal.text).toMatch(/cannot tell a real victim from somebody who is not telling the truth/);
  });
  it('the conclusion follows the numbers: other numbers, other sentence', () => {
    const r = real(); Object.assign(r.harmful.principalWronglyProposed.genuine_victim, { count: 2, rate: 0.0167, ci95: [0.005, 0.06] });
    const e = from(r); expect(e.principal.separates).toBe(true); expect(e.principal.text).toContain('2 of 120'); expect(e.principal.text).not.toMatch(/does not tell/);
  });
  it('serves only named fields; a count that is fixed by the simulation keeps its mark; a report without the counts is unavailable', () => {
    const r = real(); r.secret = 'PLANTED'; r.harmful.secret = 'PLANTED'; r.proposals.end.friendly_fraud.secret = 'PLANTED'; r.winRates.friendly_fraud[0].secret = 'PLANTED';
    const e = from(r); expect(JSON.stringify(e)).not.toMatch(/PLANTED|"files"|"seal"/);
    expect(e.report.harmful.victimWronglySupported).toMatchObject({ builtIn: true, note: expect.any(String) });
    expect(e.report).not.toHaveProperty('winRates');
    expect(e.report.assumedCredit.map(a => [a.friendlyFraud.with.won, a.realVictims.with.won])).toEqual(real().winRates.friendly_fraud.map((g, i) => [g.with.won, real().winRates.genuine_victim[i].with.won]));
    expect(e.report.assumedCredit.map(a => a.assumedCredit)).toEqual([0, 0.25, 0.5, 1]);
    expect(e.report.limits).toEqual(real().limits); expect(e.report.disclosures).toEqual(real().disclosures);
    r.winRates.genuine_victim.pop(); expect(from(r).report.assumedCredit).toHaveLength(3);   // a gain without its harm is not served
    delete r.proposals.endByVariant; expect(from(r)).toEqual({ available: false, reason: 'held_out_report_unreadable' });
  });
});

describe('the fairness card as it runs', () => {
  const audit = (scope, rates, subject) => ({ scope, windowStart: W.windowStart, windowEnd: W.windowEnd, config: { rates, minChecks: 20, minSellers: 5 }, totals: { checks: '100-499', sellers: '1-19', ...(subject ? { [subject]: '1-19' } : {}) }, source: {}, alerts: [], dimensions: { country: { reference: 'US', groups: [{ key: 'US', status: 'ok', size: '50-99', sellerSize: '10-19', rates: { wouldBe: Object.fromEntries(rates.map(r => [r, 0.25])), effective: {} }, ratios: { wouldBe: {}, effective: {} } }, { key: 'DE', status: 'insufficient_data' }] } } });
  let page; let server; let late;
  const AUDITS = { kya: audit('kya', KYA_FAIRNESS_RATES, 'operators'), ato: audit('ato', ['step_up', 'lock', 'actioned']) };
  beforeEach(async () => {
    const { default: FairnessCard } = await import('../../../../src/components/trust-safety/governance/FairnessCard.jsx'); late = null;
    server = stubServer((p) => { const scope = new URL(p, 'http://x').searchParams.get('scope'); const answer = { latest: AUDITS[scope ?? 'kya'] ?? null, history: [], scopes: ['marketplace', 'ato', 'kya'] }; return late ? new Promise((r) => { late = () => r(answer); }) : answer; });
    page = await mount(React.createElement(FairnessCard));
  });
  afterEach(async () => { await page.unmount(); server.restore(); });
  it('asks for the scope that was picked and names its rates; a group with too little data is there', async () => {
    expect(page.text()).toMatch(/Operator carries the loss/); expect(page.text()).toMatch(/DE insufficient data/); await page.click('Account takeover');
    expect(server.calls.map(c => c.path)).toEqual(['/api/trust-safety/governance/fairness', '/api/trust-safety/governance/fairness?scope=ato']);
    expect(page.text()).toMatch(/Step-up Lock account Actioned/); expect(page.text()).not.toMatch(/Operator carries the loss/);
  });
  it('while another scope loads, nothing of the last one stands under its name, and it does not say that there is no audit', async () => {
    late = () => {}; await page.click('Account takeover'); expect(page.text()).not.toMatch(/insufficient data DE|100-499|No fairness audit yet|Operator carries/); expect(page.text()).toMatch(/Loading/); expect(page.button('Agents (KYA)')).toBeTruthy();
    await page.act(late); expect(page.text()).toMatch(/Lock account/); late = null; await page.click('Marketplace'); expect(page.text()).toMatch(/No fairness audit yet/);
  });
});

describe('the fairness card, scope by scope', () => {
  const latest = (scope) => ({ latest: scope && { scope, windowStart: W.windowStart, windowEnd: W.windowEnd, config: {}, totals: {}, source: {}, alerts: [], dimensions: {} }, history: [], scopes: ['marketplace', 'ato', 'payments', 'kya'] });
  let page; let server; let waiting;
  const start = async (answer) => { const { default: FairnessCard } = await import('../../../../src/components/trust-safety/governance/FairnessCard.jsx'); waiting = {}; server = stubServer((p) => answer(new URL(p, 'http://x').searchParams.get('scope'))); page = await mount(React.createElement(FairnessCard)); };
  afterEach(async () => { await page.unmount(); server.restore(); });
  it('the late answer of the scope before, good or bad, changes nothing', async () => {
    await start((scope) => (['ato', 'kya'].includes(scope) ? new Promise((r) => { waiting[scope] = r; }) : latest(scope ?? 'marketplace')));
    for (const [button, scope, answer] of [['Account takeover', 'ato', latest('ato')], ['Agents (KYA)', 'kya', { status: 503, error: 'LATE-ERROR' }]]) {
      await page.click(button); await page.click('Payments'); const before = page.text(); expect(before).toMatch(/One check per checkout, counted by buyer/);
      await page.act(() => waiting[scope](answer)); expect(page.text()).toBe(before);
    }
  });
  it('the introduction is that of the audit on screen; without one, that of the scope asked for', async () => {
    const { fairnessIntro } = await import('../../../../src/components/trust-safety/governance/fairnessView.js');
    await start((scope) => latest({ null: 'kya', ato: 'ato' }[scope] ?? null));
    expect(page.text()).toContain(fairnessIntro('kya')); await page.click('Account takeover'); expect(page.text()).toContain(fairnessIntro('ato')); await page.click('Payments'); expect(page.text()).toContain(fairnessIntro('payments'));
  });
});

describe('the governance page', () => {
  it('every scope there is has its own words, every rate a label; an unknown scope borrows none', async () => {
    const { fairnessIntro, fairnessRates, SCOPE_LABEL } = await import('../../../../src/components/trust-safety/governance/fairnessView.js');
    const { ATO_FAIRNESS_RATES } = await import('../../ato/governance/fairness-source.js');
    expect(new Set(Object.keys(SCOPE_LABEL).map(fairnessIntro)).size).toBe(4); expect(fairnessIntro('ato')).toMatch(/account.*seller/i); expect(fairnessIntro('other')).not.toBe(fairnessIntro('marketplace')); expect(fairnessIntro('constructor')).toBe(fairnessIntro('other'));
    for (const [rate, label] of fairnessRates({ config: { rates: [...ATO_FAIRNESS_RATES, ...KYA_FAIRNESS_RATES] } })) expect([rate, label]).toEqual([rate, expect.stringMatching(/^[A-Z]/)]);
  });
  it('shows the rates and dimensions of the audit it got; without a list of its own it stays as before', async () => {
    const { fairnessRates, fairnessIntro, DIM_LABEL } = await import('../../../../src/components/trust-safety/governance/fairnessView.js');
    const { fairnessSubject } = await import('../../../../src/components/payments/intelligence/intelligenceFormat.js');
    expect(fairnessRates({ config: { rates: KYA_FAIRNESS_RATES } })).toEqual([['refuse', 'Refuse'], ['step_up', 'Step-up'], ['review', 'Review'], ['operator_liability', 'Operator carries the loss']]);
    expect(fairnessRates({ config: {} }).map(([r]) => r)).toEqual(['flag', 'escalate', 'block', 'actioned']);
    for (const d of KYA_FAIRNESS_DIMENSIONS) expect(DIM_LABEL[d], d).toBeTruthy();
    expect(fairnessSubject({ scope: 'kya', totals: { sellers: '1-19' } })).toEqual({ label: 'operators', count: '1-19', title: 'Operators' });
    expect(fairnessIntro('kya')).toMatch(/would have done.*confirmed by a person/s); expect(fairnessIntro('marketplace')).toMatch(/^Seller-attributed/);
  });
});
