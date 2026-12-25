// Plan P2 ruling 12: the private-scope views as a reusable, domain-neutral core module (ATO keeps its frozen copy).
import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'fs';
import { privateEventPayload, scopeAware, privateTraceMethods, privateDecisionMethods, PRIVATE_EVENT_FIELDS } from '../../private-agent-view.js';
import { runPrivate } from '../../private-scope.js';

describe('private agent views', () => {
  it('privateEventPayload keeps only whitelisted, well-typed fields and stamps the mode', () => {
    const out = privateEventPayload({ agentId: 'PAYMENT_RISK', step: 'THINK', action: 'detect_card_testing', decision: 'BLOCK', success: true, llmEnhanced: false, latencyMs: 12, input: { checkoutId: 'CHK-1' }, summary: 'free text', correlationId: 'c1', riskScore: 80, decisionLower: 'block' }, 'payments_grey_review');
    expect(out).toEqual({ mode: 'payments_grey_review', agentId: 'PAYMENT_RISK', step: 'THINK', action: 'detect_card_testing', decision: 'BLOCK', success: true, llmEnhanced: false, latencyMs: 12 });
    expect(privateEventPayload({ action: 'drop table; --', decision: 'block me' }, 'm')).toEqual({ mode: 'm' });
    expect(Object.keys(PRIVATE_EVENT_FIELDS)).not.toContain('input');
  });
  it('scopeAware swaps the named methods while `when` holds (default: in the private scope) and passes the rest through', async () => {
    const target = { a: vi.fn(() => 'real-a'), b: vi.fn(() => 'real-b') };
    const p = scopeAware(target, { a: (t, x) => `private-${x}` });
    expect(p.a('1')).toBe('real-a');
    expect(await runPrivate(async () => p.a('1'))).toBe('private-1');
    expect(await runPrivate(async () => p.b())).toBe('real-b');
    const always = scopeAware(target, { a: () => 'always' }, { when: () => true });
    expect(always.a()).toBe('always');
  });
  it('trace and decision views are code-only: input reduced by the injected view, no params, no summaries, no reasoning', () => {
    const trace = { startTrace: vi.fn(), startSpan: vi.fn(), endSpan: vi.fn(), endTrace: vi.fn() };
    const view = (i) => ({ type: i?.type ?? null });
    const T = privateTraceMethods(view);
    T.startTrace(trace, 'tr', 'AG', { type: 'x', secret: 'CHK-9' });
    T.startSpan(trace, 'tr', 'ACT', { params: { id: 'CHK-9' } });
    T.endSpan(trace, 'tr', 'ACT', { ok: true, n: 2, text: 'CHK-9' });
    T.endTrace(trace, 'tr', { success: true, summary: 'CHK-9' });
    expect(JSON.stringify([trace.startTrace.mock.calls, trace.startSpan.mock.calls, trace.endSpan.mock.calls, trace.endTrace.mock.calls])).not.toContain('CHK-9');
    const logger = { logDecision: vi.fn() };
    privateDecisionMethods(view).logDecision(logger, 'AG', { action: 'BLOCK', reason: 'CHK-9' }, { input: { type: 'x', id: 'CHK-9' }, actionCount: 3 }, 'reasoning CHK-9');
    expect(logger.logDecision).toHaveBeenCalledWith('AG', 'BLOCK', { input: { type: 'x' }, actionCount: 3 }, '');
  });
  it('is domain-neutral: imports only private-scope.js and never names the account roles or the marketplace', () => {
    const src = readFileSync(new URL('../../private-agent-view.js', import.meta.url), 'utf8');
    expect(src).not.toMatch(/buyer|seller|marketplace|payment/i);
    expect([...src.matchAll(/from '([^']+)'/g)].map(m => m[1])).toEqual(['./private-scope.js']);
  });
});
