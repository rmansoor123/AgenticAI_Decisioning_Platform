// Wire-format payments.disputes events for unit tests (plan P3 Tasks 2, 6-11). A fraud chargeback (visa 10.4) on the
// helpers/events.js checkout: $49.99, opened 2026-12-20T12:00Z, due 20 simulated days later at one simulated day per minute.
export const DISPUTE_OPENED = '2026-12-20T12:00:00.000Z';
export const DISPUTE_DUE = '2026-12-20T12:20:00.000Z';
export function disputeEvent(over = {}) {
  return {
    schemaVersion: 1, eventId: 'PDE-TEST-000001', disputeRef: 'PDR-TEST-000001', checkoutId: 'CHK-TEST-000001', runId: 'PSIM-TEST', simulated: true,
    network: 'visa', reasonCode: '10.4', amount: { value: 49.99, currency: 'USD' }, openedAt: DISPUTE_OPENED, dueAt: DISPUTE_DUE, dayMs: 60000, ...over
  };
}
