/**
 * Audit hooks in the mutation paths (plan e rulings 5-7, E2).
 * The hooked paths must behave byte-identically apart from the audit side effect: same results, same store writes,
 * same errors, same timing (the audit call is never awaited), even when the audit stub throws, rejects or hangs.
 *
 * Integration constraint (F7): the phase-a integration suite (safety.integration.js) toggles containment modes and the
 * kill switch on the LIVE store; with the audit log wired it writes about 13 permanent entries per run. Accepted.
 */
import { describe, it, expect, vi } from 'vitest';
import { PolicyRegistry } from '../policy-registry.js';
import { SafetyControls } from '../controls.js';
import { ManifestRegistry } from '../containment/capability-manifest.js';

const DEF = { policyId: 'TS-HOOK-1', name: 'Hook policy', category: 'injection', scope: { checkpoints: ['agent_input'], contentTypes: ['text'] }, layers: ['rules'], severity: 'high' };
const NOW = () => '2026-12-12T00:00:00.000Z';
function policyStore() {
  const rows = new Map(); const saves = [];
  return { rows, saves, async loadAll() { return [...rows.values()]; }, async load(id) { return rows.get(id) ? structuredClone(rows.get(id)) : null; }, async save(p) { saves.push(structuredClone(p)); rows.set(p.policyId, structuredClone(p)); } };
}
const controlsStore = () => { let s = null; const saves = []; return { saves, async load() { return s ? structuredClone(s) : null; }, async save(x) { saves.push(structuredClone(x)); s = structuredClone(x); } }; };
const manifestStore = () => { const rows = new Map(); const saves = []; return { saves, async loadAll() { return [...rows.entries()].map(([agentId, d]) => ({ agentId, ...d })); }, async save(id, d) { saves.push([id, structuredClone(d)]); rows.set(id, structuredClone(d)); } }; };

const AUDITS = {
  recording: () => { const events = []; return { events, record: vi.fn(async (e) => { events.push(e); return e; }) }; },
  throwing: () => ({ record: vi.fn(() => { throw new Error('sync audit failure'); }) }),
  rejecting: () => ({ record: vi.fn(async () => { throw new Error('async audit failure'); }) }),
  hanging: () => ({ record: vi.fn(() => new Promise(() => {})) })
};

async function policyScript(audit) {
  const store = policyStore();
  const reg = new PolicyRegistry({ store, now: NOW, audit });
  await reg.init();
  const out = [];
  out.push(await reg.create(DEF, { actor: 'alice' }));
  out.push(await reg.update('TS-HOOK-1', { thresholds: { flag: 0.4 } }, { actor: 'alice', reason: 'tune' }));
  out.push(await reg.setMode('TS-HOOK-1', 'shadow', { actor: 'alice' }));
  out.push(await reg.setMode('TS-HOOK-1', 'flag', { actor: 'alice', reason: 'override for test', overrideGates: true }));
  out.push(await reg.setMode('TS-HOOK-1', 'shadow', { actor: 'auto-demotion', reason: 'auto', expectedFrom: 'flag', markAutoDemoted: true }));
  out.push(await reg.rollback('TS-HOOK-1', 2, { actor: 'bob' }));
  out.push(await reg.recordMetrics('TS-HOOK-1', { precision: 0.9, recall: 0.8, sampleSize: 60 }, { source: 'golden' }));
  out.push(await reg.recordProductionEvidence('TS-HOOK-1', { samples: 5, precision: 1, recall: 1, positives: 5 }));
  let err = null;
  try { await reg.setMode('TS-HOOK-1', 'nonsense', { actor: 'alice' }); } catch (e) { err = { name: e.name, message: e.message }; }
  return { out, saves: store.saves, err };
}

describe('policy registry audit hook (plan e rulings 5, 6)', () => {
  it('emits one event per new version with the documented type and summary; production evidence is not audited', async () => {
    const audit = AUDITS.recording();
    await policyScript(audit);
    expect(audit.events.map(e => e.type)).toEqual(['policy.created', 'policy.updated', 'policy.mode_changed', 'policy.promoted', 'policy.demoted', 'policy.rolled_back', 'policy.metrics_recorded']);
    expect(audit.events[0]).toMatchObject({ actor: 'alice', subject: { kind: 'policy', id: 'TS-HOOK-1' }, summary: { version: 1, mode: 'draft' } });
    expect(audit.events[1].summary).toMatchObject({ fromVersion: 1, toVersion: 2, changedFields: ['thresholds'], reason: 'tune' });
    expect(audit.events[3].summary).toMatchObject({ fromMode: 'shadow', toMode: 'flag', overrideGates: true, gatesPassed: false });
    expect(audit.events[4]).toMatchObject({ actor: 'auto-demotion', summary: { fromMode: 'flag', toMode: 'shadow' } });
    expect(audit.events[5].summary).toMatchObject({ rolledBackTo: 2 });
  });

  it('is byte-identical with no, a throwing, a rejecting or a hanging audit: same results, same store writes, same errors', async () => {
    const baseline = await policyScript(null);
    for (const make of [AUDITS.throwing, AUDITS.rejecting, AUDITS.hanging]) {
      const run = await policyScript(make());
      expect(run.out).toEqual(baseline.out);
      expect(run.saves).toEqual(baseline.saves);
      expect(run.err).toEqual(baseline.err);
    }
    expect(baseline.err?.message).toMatch(/mode must be one of/);
  });

  it('changedFields lists fields that actually differ (L7): a no-op update logs [], a rollback only what it restored', async () => {
    const audit = AUDITS.recording();
    const reg = new PolicyRegistry({ store: policyStore(), now: NOW, audit });
    await reg.init();
    await reg.create(DEF, { actor: 'alice' });
    await reg.update('TS-HOOK-1', { name: DEF.name }, { actor: 'alice', reason: 'noop' });
    await reg.update('TS-HOOK-1', { thresholds: { flag: 0.4 } }, { actor: 'alice' });
    await reg.rollback('TS-HOOK-1', 2, { actor: 'bob' });
    const [, noop, , rolled] = audit.events;
    expect(noop.summary.changedFields).toEqual([]);
    expect(rolled.type).toBe('policy.rolled_back');
    expect(rolled.summary.changedFields).toEqual(['thresholds']);
  });

  it('a pack registration of a NEW policy is audited as policy.registered; an existing one is not', async () => {
    const audit = AUDITS.recording();
    const reg = new PolicyRegistry({ store: policyStore(), now: NOW, audit });
    await reg.init();
    await reg.register(DEF);
    await reg.register(DEF);
    expect(audit.events.map(e => [e.type, e.actor])).toEqual([['policy.registered', 'policy-pack']]);
  });
});

async function controlsScript(audit) {
  const store = controlsStore();
  const c = new SafetyControls({ store, audit, clock: () => Date.parse('2026-12-12T00:00:00Z') });
  await c.init();
  const out = [await c.setKillSwitch(true, { actor: 'alice', reason: 'storm' }), await c.quarantine('PAYOUT_RISK', { actor: 'alice', reason: 'erratic' }), await c.release('PAYOUT_RISK', { actor: 'bob' }), await c.setKillSwitch(false, { actor: 'bob' })];
  return { out, saves: store.saves };
}

describe('controls audit hook', () => {
  it('audits kill switch on/off, quarantine and release; identical behaviour with failing audits', async () => {
    const audit = AUDITS.recording();
    await controlsScript(audit);
    expect(audit.events.map(e => [e.type, e.actor, e.subject.id, e.summary.on ?? null])).toEqual([
      ['control.kill_switch', 'alice', 'kill_switch', true], ['control.quarantine', 'alice', 'PAYOUT_RISK', null],
      ['control.release', 'bob', 'PAYOUT_RISK', null], ['control.kill_switch', 'bob', 'kill_switch', false]]);
    const baseline = await controlsScript(null);
    for (const make of [AUDITS.throwing, AUDITS.rejecting, AUDITS.hanging]) expect(await controlsScript(make())).toEqual(baseline);
  });
});

async function manifestScript(audit) {
  const store = manifestStore();
  const m = new ManifestRegistry({ store, audit });
  await m.init();
  const out = [await m.setMode('PAYOUT_RISK', 'enforce', { actor: 'alice' }), await m.approveDiscoveredTool('PAYOUT_RISK', 'new_tool', { actor: 'alice' }), await m.approveDiscoveredTool('PAYOUT_RISK', 'new_tool', { actor: 'alice' })];
  for (const o of out) { delete o.modeChangedAt; delete o.approvedAt; }   // wall-clock fields
  return { out, saves: store.saves.map(([id, d]) => [id, { ...d, modeChangedAt: undefined, approvedAt: undefined }]) };
}

describe('containment (gatekeeper override) audit hook', () => {
  it('audits containment mode changes and newly approved discovered tools only; identical behaviour with failing audits', async () => {
    const audit = AUDITS.recording();
    await manifestScript(audit);
    expect(audit.events.map(e => [e.type, e.summary])).toEqual([
      ['containment.mode_changed', { agentId: 'PAYOUT_RISK', fromMode: 'shadow', toMode: 'enforce' }],
      ['containment.tool_approved', { agentId: 'PAYOUT_RISK', toolName: 'new_tool' }]]);
    const baseline = await manifestScript(null);
    for (const make of [AUDITS.throwing, AUDITS.rejecting, AUDITS.hanging]) expect(await manifestScript(make())).toEqual(baseline);
  });
});

describe('policy registry changedFields isolation (final review)', () => {
  it('a throw while building the audit summary never affects the committed write result', async () => {
    const audit = AUDITS.recording();
    const store = policyStore();
    const reg = new PolicyRegistry({ store, now: NOW, audit });
    await reg.init();
    await reg.create(DEF, { actor: 'alice' });
    const meta = { get boom() { throw new Error('diff exploded'); } };
    const out = await reg._update('TS-HOOK-1', { thresholds: { flag: 0.4 } }, { actor: 'alice', reason: 'tune', _auditMeta: meta });
    expect(out.version).toBe(2);
    expect(store.rows.get('TS-HOOK-1').version).toBe(2);
    expect(reg.policies.get('TS-HOOK-1').version).toBe(2);
  });
});
