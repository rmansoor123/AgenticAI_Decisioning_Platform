// backend/agents/core/account-security/ip-reputation.js — ip_reputation store (in ATO-1 seeded by the simulator, source 'simulated').
import { rowData } from './fields.js';

const TABLE = 'ip_reputation';
const PK = 'ip';
export const NETWORK_TYPES = Object.freeze(['residential', 'mobile', 'hosting', 'vpn', 'tor']);

export class IpReputationStore {
  constructor({ getDb }) { this.getDb = getDb; }

  async get(ip) { return ip ? rowData(await this.getDb().getById(TABLE, PK, ip)) : null; }

  async save(rep) {
    if (!rep || typeof rep.ip !== 'string' || !rep.ip) throw new Error('ip reputation needs an ip');
    if (!NETWORK_TYPES.includes(rep.networkType)) throw new Error(`invalid networkType: ${rep.networkType}`);
    if (!Number.isInteger(rep.abuseScore) || rep.abuseScore < 0 || rep.abuseScore > 100) throw new Error('invalid abuseScore (integer 0-100)');
    await this.getDb().insert(TABLE, PK, rep.ip, rep);
    return rep;
  }
}
