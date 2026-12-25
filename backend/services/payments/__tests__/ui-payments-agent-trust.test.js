// plan K2 Task 8a: the Agent column names the trust result behind a raise. No DOM here: markup through react-dom/server.
import { describe, it, expect } from 'vitest';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { agentTrustText } from '../../../../src/components/payments/paymentsFormat.js';

globalThis.React = React;
const { AgentCell } = await import('../../../../src/components/payments/CheckoutsTable.jsx');

describe('the Agent line of the table', () => {
  const T = { result: 'invalid', hijackLevel: 2, operatorStanding: 'restricted', codes: ['replay'], baseValue: 12, baseBand: 'low' };
  const cell = (c) => renderToStaticMarkup(React.createElement(AgentCell, { c }));
  it('names the result, the codes and the raise; nothing for a checkout that no agent made', () => {
    expect(agentTrustText(T, { value: 70, band: 'high' })).toBe('invalid (replay) · operator restricted · hijack level 2 · raised from 12 low');
    expect(agentTrustText({ ...T, result: 'verified', hijackLevel: 0, operatorStanding: 'active', codes: ['reservation_ok'] }, { value: 12, band: 'low' })).toBe('verified · score not raised');
    expect(agentTrustText(undefined, null)).toBeNull();
    expect(cell({ agent: null, agentTrust: T, score: { value: 70, band: 'high' } })).toContain('AI agent: invalid (replay)');
    expect(cell({ agent: null, score: null })).toBe('—');
  });
});
