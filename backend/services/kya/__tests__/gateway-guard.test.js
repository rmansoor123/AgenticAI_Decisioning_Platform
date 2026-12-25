// The KYA integration suite's "gateway stopped" guard: anything but a refused connection and empty production groups fails.
import { describe, it, expect, vi } from 'vitest';
import { assertKyaPortClosed, assertKyaGatewayStopped, GATEWAY_KYA_GROUPS } from './helpers/gateway-guard.js';

const refused = async () => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }); };
const kafka = (members = {}) => ({ admin: { describeGroups: vi.fn(async (ids) => ({ groups: ids.map(groupId => ({ groupId, members: Array(members[groupId] ?? 0).fill({}) })) })) } });

describe('KYA gateway guard', () => {
  it('asks the open status route on 127.0.0.1 and the three groups of the monitor', async () => {
    const fetchImpl = vi.fn(refused);
    const streaming = kafka();
    await expect(assertKyaGatewayStopped({ streaming, suite: 'kya-1', port: 4999, fetchImpl })).resolves.toBeUndefined();
    expect(fetchImpl.mock.calls[0][0]).toBe('http://127.0.0.1:4999/api/kya/status');
    expect(GATEWAY_KYA_GROUPS).toEqual(['kya-ingestion-kya-requests', 'kya-ingestion-kya-registry', 'kya-ingestion-payments-issuer']);
    expect(streaming.admin.describeGroups).toHaveBeenCalledWith(GATEWAY_KYA_GROUPS);
  });
  it('any HTTP answer fails, before Kafka is asked', async () => {
    for (const status of [200, 404, 503]) {
      const streaming = kafka();
      await expect(assertKyaGatewayStopped({ streaming, suite: 'kya-1', fetchImpl: async () => ({ status }) })).rejects.toThrow(`answered HTTP ${status}`);
      expect(streaming.admin.describeGroups).not.toHaveBeenCalled();
    }
  });
  it('a timeout is not a refused connection', async () => {
    const timeout = async () => { throw Object.assign(new Error('aborted'), { name: 'TimeoutError' }); };
    await expect(assertKyaPortClosed({ suite: 'kya-1', fetchImpl: timeout })).rejects.toThrow(/gateway must be stopped .*TimeoutError/);
    const dual = async () => { throw Object.assign(new TypeError('fetch failed'), { cause: { errors: [{ code: 'ECONNREFUSED' }] } }); };
    await expect(assertKyaPortClosed({ suite: 'kya-1', fetchImpl: dual })).resolves.toBeUndefined();
  });
  it('a group with members, or no admin client to ask, fails', async () => {
    await expect(assertKyaGatewayStopped({ streaming: kafka({ 'kya-ingestion-kya-registry': 1 }), suite: 'kya-1', fetchImpl: refused })).rejects.toThrow(/kya-ingestion-kya-registry \(1 member/);
    await expect(assertKyaGatewayStopped({ streaming: {}, suite: 'kya-1', fetchImpl: refused })).rejects.toThrow(/no Kafka admin client/);
  });
});
