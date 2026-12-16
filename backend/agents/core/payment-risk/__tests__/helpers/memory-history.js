// An in-memory implementation of the payment-risk history interface (tests only).
const FIELD = { card: 'cardFingerprint', device: 'deviceKey', ip: 'ipKey', bin: 'bin', shipping: 'shippingHash', account: 'accountId' };

export class MemoryCheckoutHistory {
  constructor({ rows = [], linked = [], linkageDown = false } = {}) {
    this.rows = [...rows];
    this.linked = new Set(linked);
    this.linkageDown = linkageDown;
    this.calls = [];
  }
  add(row) { this.rows.push(row); }
  async listPrior({ by, key, sinceIso, untilIso, cap }) {
    this.calls.push({ by, key, sinceIso, untilIso, cap });
    const f = FIELD[by];
    const all = this.rows.filter(r => r[f] === key && r.ts >= sinceIso && r.ts < untilIso).sort((a, b) => a.ts.localeCompare(b.ts));
    return { rows: all.slice(-cap), truncated: all.length > cap };
  }
  async linkage({ ip }) { return this.linkageDown ? null : { linked: this.linked.has(ip) }; }
}
