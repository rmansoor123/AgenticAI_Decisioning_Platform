// backend/agents/core/safety/__tests__/gatekeeper.test.js
import { describe, it, expect, vi, afterEach } from 'vitest';
import { Gatekeeper } from '../containment/gatekeeper.js';
import { ContainmentEventStore } from '../containment/containment-event-store.js';
import { ManifestRegistry } from '../containment/capability-manifest.js';
import { runInToolContext, currentToolContext, installEgressGuard, uninstallEgressGuard, EgressDeniedError } from '../containment/egress-guard.js';

const REAL_FETCH = globalThis.fetch;

async function setup({ mode = 'shadow', kill = false } = {}) {
  const manifests = new ManifestRegistry({ store: { loadAll: async () => [], save: async () => {} } });
  await manifests.init();
  if (mode === 'enforce') await manifests.setMode('PAYOUT_RISK', 'enforce', { actor: 't' });
  const db = { insert: vi.fn(async () => {}), getAll: vi.fn(async () => []) };
  const eventBus = { publish: vi.fn() };
  const events = new ContainmentEventStore({ getDb: () => db, eventBus });
  const controls = { isKillSwitchOn: () => kill };
  return { gk: new Gatekeeper({ manifests, controls, events }), db, eventBus, events };
}

describe('Gatekeeper', () => {
  afterEach(() => { uninstallEgressGuard(); globalThis.fetch = REAL_FETCH; });

  it('records but allows violations in shadow mode', async () => {
    const { gk, db } = await setup();
    const r = await gk.authorizeTool({ agentId: 'PAYOUT_RISK', toolName: 'delete_everything' });
    expect(r).toMatchObject({ allowed: true, violation: true, enforced: false, reason: 'tool_not_allowed', mode: 'shadow' });
    expect(db.insert).toHaveBeenCalledWith('containment_events', 'event_id', expect.any(String), expect.objectContaining({ type: 'tool', violation: true }));
  });

  it('denies undeclared tools, unapproved discovered tools and untrusted egress in enforce mode', async () => {
    const { gk } = await setup({ mode: 'enforce' });
    expect((await gk.authorizeTool({ agentId: 'PAYOUT_RISK', toolName: 'delete_everything' })).allowed).toBe(false);
    expect((await gk.authorizeTool({ agentId: 'PAYOUT_RISK', toolName: 'get_payout_history' })).allowed).toBe(true);
    expect((await gk.authorizeTool({ agentId: 'PAYOUT_RISK', toolName: 'get_payout_history', discovered: true })).reason).toBe('discovered_tool_unapproved');
  });

  it('kill switch forces containment into shadow', async () => {
    const { gk } = await setup({ mode: 'enforce', kill: true });
    expect(gk.modeFor('PAYOUT_RISK')).toBe('shadow');
    expect((await gk.authorizeTool({ agentId: 'PAYOUT_RISK', toolName: 'delete_everything' })).allowed).toBe(true);
  });

  it('downgrades ungrounded approvals to REVIEW and gates tier 3 behind a human in enforce mode', async () => {
    const { gk } = await setup({ mode: 'enforce' });
    expect(await gk.authorizeDecision({ agentId: 'PAYOUT_RISK', action: 'APPROVE', evidenceTrust: ['UNTRUSTED'] }))
      .toMatchObject({ violation: true, enforced: true, enforcedAction: 'REVIEW' });
    expect(await gk.authorizeDecision({ agentId: 'PAYOUT_RISK', action: 'REJECT', evidenceTrust: ['INTERNAL'] }))
      .toMatchObject({ violation: false, enforcedAction: 'REVIEW', requiresHumanApproval: true });
    expect(await gk.authorizeDecision({ agentId: 'PAYOUT_RISK', action: 'HOLD', evidenceTrust: ['INTERNAL'] }))
      .toMatchObject({ violation: false, enforcedAction: null });
  });

  it('flags actions outside the allowlist but always permits HOLD and REVIEW', async () => {
    const { gk } = await setup({ mode: 'enforce' });
    expect((await gk.authorizeDecision({ agentId: 'PAYOUT_RISK', action: 'SUSPEND', evidenceTrust: ['INTERNAL'] })).reason).toBe('action_not_allowed');
    expect((await gk.authorizeDecision({ agentId: 'PAYOUT_RISK', action: 'REVIEW', evidenceTrust: [] })).violation).toBe(false);
  });

  it('only reports in shadow mode (no enforced action)', async () => {
    const { gk } = await setup();
    expect(await gk.authorizeDecision({ agentId: 'PAYOUT_RISK', action: 'APPROVE', evidenceTrust: [] }))
      .toMatchObject({ violation: true, enforced: false, enforcedAction: null, requiresHumanApproval: false });
  });

  it('blocks instruction-like untrusted memory writes in enforce mode', async () => {
    const { gk } = await setup({ mode: 'enforce' });
    expect((await gk.authorizeMemoryWrite({ agentId: 'PAYOUT_RISK', kind: 'long_term', trust: 'UNTRUSTED', instructionLike: true })).allowed).toBe(false);
    expect((await gk.authorizeMemoryWrite({ agentId: 'PAYOUT_RISK', kind: 'long_term', trust: 'UNTRUSTED', instructionLike: false })).allowed).toBe(true);
  });

  it('egress guard denies non-allowlisted hosts inside a tool context in enforce mode', async () => {
    const { gk } = await setup({ mode: 'enforce' });
    const realFetch = vi.fn(async () => ({ ok: true }));
    globalThis.fetch = realFetch;
    installEgressGuard(gk);
    await expect(runInToolContext({ agentId: 'PAYOUT_RISK', toolName: 'get_payout_history' }, () => fetch('https://evil.test/x')))
      .rejects.toBeInstanceOf(EgressDeniedError);
    await runInToolContext({ agentId: 'PAYOUT_RISK', toolName: 'get_payout_history' }, () => fetch('http://localhost:6333/'));
    await fetch('https://evil.test/outside-tool-context');
    expect(realFetch).toHaveBeenCalledTimes(2);
  });

  it('never throws on relative or unparseable URLs in shadow mode', async () => {
    const { gk } = await setup();
    const realFetch = vi.fn(async () => ({ ok: true }));
    globalThis.fetch = realFetch;
    installEgressGuard(gk);
    await runInToolContext({ agentId: 'PAYOUT_RISK', toolName: 'get_payout_history' }, () => fetch('/relative'));
    expect(realFetch).toHaveBeenCalledTimes(1);
    let handler;
    const axiosInstance = { interceptors: { request: { use: (fn) => { handler = fn; return 1; }, eject: () => {} } } };
    installEgressGuard(gk, { axiosInstance });
    const cfg = { url: '/x' };
    await expect(runInToolContext({ agentId: 'PAYOUT_RISK', toolName: 'get_payout_history' }, () => handler(cfg))).resolves.toBe(cfg);
  });

  it('checks egress outside the tool context so sinks do not recurse', async () => {
    const { gk } = await setup();
    let seen = 'unset';
    const spy = { authorizeEgress: async () => { seen = currentToolContext(); return { allowed: true }; } };
    globalThis.fetch = vi.fn(async () => ({ ok: true }));
    installEgressGuard(spy);
    await runInToolContext({ agentId: 'PAYOUT_RISK', toolName: 't' }, () => fetch('http://localhost/'));
    expect(seen).toBeNull();
  });

  it('record resolves when eventBus.publish throws', async () => {
    const events = new ContainmentEventStore({ getDb: () => ({ insert: async () => {} }), eventBus: { publish: () => { throw new Error('boom'); } } });
    await expect(events.record({ type: 'tool', agentId: 'A', violation: false })).resolves.toBeTruthy();
  });
});
