// P3 final review I1: the integration suites' "gateway stopped" guard fails fast with a clear message, before anything is
// produced, when the gateway's status route answers or a production payments consumer group has members.
import { describe, it, expect, vi } from 'vitest';
import { assertGatewayStopped, GATEWAY_PAYMENTS_GROUPS, GATEWAY_STATUS_PATH } from './helpers/gateway-guard.js';

const refused = async () => { throw Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }) }); };
const adminWith = (members = {}) => ({ admin: { describeGroups: vi.fn(async (ids) => ({ groups: ids.map(groupId => ({ groupId, members: Array.from({ length: members[groupId] || 0 }, () => ({})) })) })) } });

describe('assertGatewayStopped', () => {
  it('names the three production payments consumer groups and probes the open status route on 127.0.0.1', async () => {
    expect(GATEWAY_PAYMENTS_GROUPS).toEqual(['payments-ingestion-payments-checkout', 'payments-ingestion-payments-issuer', 'payments-disputes-payments-disputes']);
    const fetchImpl = vi.fn(refused);
    const streaming = adminWith();
    await expect(assertGatewayStopped({ streaming, suite: 'payments-3', port: 3999, fetchImpl })).resolves.toBeUndefined();
    expect(fetchImpl.mock.calls[0][0]).toBe(`http://127.0.0.1:3999${GATEWAY_STATUS_PATH}`);
    expect(streaming.admin.describeGroups).toHaveBeenCalledWith(GATEWAY_PAYMENTS_GROUPS);
  });
  it('a status route that answers (any HTTP status) fails fast without asking Kafka', async () => {
    for (const status of [200, 401, 503]) {
      const streaming = adminWith();
      await expect(assertGatewayStopped({ streaming, suite: 'payments-3', fetchImpl: async () => ({ status }) }))
        .rejects.toThrow(new RegExp(`payments-3: gateway must be stopped .*answered HTTP ${status}`));
      expect(streaming.admin.describeGroups).not.toHaveBeenCalled();
    }
  });
  it('a timeout or any error other than a refused connection fails (the gateway is not provably stopped)', async () => {
    const timeout = async () => { throw Object.assign(new Error('aborted'), { name: 'TimeoutError' }); };
    await expect(assertGatewayStopped({ streaming: adminWith(), suite: 'payments-1', fetchImpl: timeout })).rejects.toThrow(/gateway must be stopped .*did not refuse the connection: TimeoutError/);
    const dual = async () => { throw Object.assign(new TypeError('fetch failed'), { cause: { errors: [{ code: 'ECONNREFUSED' }] } }); };
    await expect(assertGatewayStopped({ streaming: adminWith(), suite: 'payments-1', fetchImpl: dual })).resolves.toBeUndefined();
  });
  it('a production consumer group with members fails fast and names it', async () => {
    const streaming = adminWith({ 'payments-disputes-payments-disputes': 1 });
    await expect(assertGatewayStopped({ streaming, suite: 'payments-3', fetchImpl: refused }))
      .rejects.toThrow(/payments-3: gateway must be stopped .*payments-disputes-payments-disputes \(1 member\(s\)\)/);
  });
  it('no Kafka admin client fails (never a silent pass)', async () => {
    await expect(assertGatewayStopped({ streaming: {}, suite: 'payments-2', fetchImpl: refused })).rejects.toThrow(/no Kafka admin client/);
  });
});
