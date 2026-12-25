// Plan P3 Task 10: the payments.disputes consumer validates strictly (code-only rejections, payload never logged), hands a
// normalized event to the service, retries a failed intake once, and polls one serial loop.
import { describe, it, expect, vi } from 'vitest';
import { PaymentsDisputeIngestion } from '../disputes/dispute-ingestion.js';
import { DISPUTES_GROUP } from '../constants.js';
import { disputeEvent } from './helpers/dispute-events.js';
import { withCheckDigit } from '../../../agents/core/payment-risk/__tests__/helpers/luhn.js';

const PAN = withCheckDigit('4' + '1'.repeat(14));   // built at runtime: no PAN literal in the file
const mk = (intake) => { const log = vi.fn(); return { ing: new PaymentsDisputeIngestion({ service: { intake }, log, pollMs: 5 }), log }; };

describe('PaymentsDisputeIngestion', () => {
  it('hands a valid event (object or JSON string) to the service and counts by outcome', async () => {
    const intake = vi.fn(async (e) => ({ status: 'opened', disputeId: 'PDS-x', e }));
    const { ing } = mk(intake);
    expect(await ing.ingest(disputeEvent())).toMatchObject({ status: 'opened' });
    expect(await ing.ingest(JSON.stringify(disputeEvent({ eventId: 'PDE-TEST-000002', disputeRef: 'PDR-TEST-000002' })))).toMatchObject({ status: 'opened' });
    expect(intake.mock.calls[0][0]).toMatchObject({ disputeRef: 'PDR-TEST-000001', amountCents: 4999, dayMs: 60000 });
    expect(ing.status()).toMatchObject({ eventsReceived: 2, eventsRejected: 0, eventsFailed: 0 });
    expect(DISPUTES_GROUP).toBe('payments-disputes');
  });
  it('rejects malformed events by code without calling the service or logging the payload', async () => {
    const intake = vi.fn();
    const { ing, log } = mk(intake);
    expect(await ing.ingest(disputeEvent({ reasonCode: '99.9' }))).toEqual({ status: 'rejected', code: 'reason_code' });
    expect(await ing.ingest(disputeEvent({ disputeRef: `PDR-${PAN}` }))).toEqual({ status: 'rejected', code: 'pan_like_value' });
    expect(await ing.ingest('{not json')).toEqual({ status: 'rejected', code: 'not_an_object' });
    expect(intake).not.toHaveBeenCalled();
    expect(ing.status().eventsRejectedBy).toEqual({ reason_code: 1, pan_like_value: 1, not_an_object: 1 });
    expect(JSON.stringify(log.mock.calls)).not.toContain(PAN);
    expect(JSON.stringify(log.mock.calls)).not.toMatch(/PDR-/);
  });
  it('retries a failed intake once, then counts the failure by code', async () => {
    const intake = vi.fn().mockRejectedValueOnce(Object.assign(new Error('x'), { code: 'ECONNRESET' })).mockResolvedValueOnce({ status: 'opened' });
    const { ing } = mk(intake);
    expect((await ing.ingest(disputeEvent())).status).toBe('opened');
    const always = vi.fn(async () => { throw Object.assign(new Error('boom PDR-TEST-000001'), { code: 'EDB' }); });
    const b = mk(always);
    expect(await b.ing.ingest(disputeEvent())).toEqual({ status: 'failed', code: 'EDB' });
    expect(always).toHaveBeenCalledTimes(2);
    expect(b.ing.status()).toMatchObject({ eventsFailed: 1 });
    expect(JSON.stringify(b.log.mock.calls)).not.toMatch(/PDR-|boom/);
  });
  it('consumes its own group on payments.disputes through one serial loop', async () => {
    const messages = [{ value: disputeEvent() }];
    const group = { addConsumer: vi.fn(), removeConsumer: vi.fn(), poll: vi.fn(async () => messages.splice(0)) };
    const streaming = { createConsumerGroup: vi.fn(() => group) };
    const intake = vi.fn(async () => ({ status: 'opened' }));
    const { ing } = mk(intake);
    await ing.start({ streaming });
    await vi.waitFor(() => expect(intake).toHaveBeenCalledTimes(1));
    expect(streaming.createConsumerGroup).toHaveBeenCalledWith('payments-disputes', 'payments.disputes');
    expect(ing.status().consuming).toBe(true);
    await ing.stop();
    expect(group.removeConsumer).toHaveBeenCalled();
  });
});
