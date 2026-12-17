// Final review minor 3: features.json is the Python-portable single definition of the feature maths, so it restates some
// vocabulary as data. A drift between the two would silently null a feature (lookup default) or stop counting a decline,
// so every restated list / lookup key set must equal vocabulary.js exactly.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { FRAUD_DECLINE_CODES, FAILED_THREE_DS, RESALE_CLASSES, CARD_TYPES, NETWORK_TYPES, DECLINE_CODES, THREE_DS_OUTCOMES } from '../vocabulary.js';
import { shipBillKind, SHIP_BILL_KINDS, BIN_IP_COUNTRY_KINDS } from '../features.js';

const DEFS = JSON.parse(readFileSync(new URL('../features.json', import.meta.url), 'utf8'));
const sorted = (xs) => [...xs].sort();
const SHIP_KINDS = ['none', 'same_country', 'cross_border'];

/** Every mismatch between features.json and the vocabulary, as readable strings (empty = in parity). */
function drift(defs) {
  const out = [];
  const same = (name, a, b) => { if (JSON.stringify(sorted(a)) !== JSON.stringify(sorted(b))) out.push(`${name}: ${JSON.stringify(sorted(a))} != ${JSON.stringify(sorted(b))}`); };
  same('params.fraudDeclineCodes', defs.params.fraudDeclineCodes, FRAUD_DECLINE_CODES);
  same('params.failedThreeDs', defs.params.failedThreeDs, FAILED_THREE_DS);
  const lookup = (id) => Object.keys(defs.features.find(f => f.id === id)?.transform?.map ?? {});
  same('resale_class.map', lookup('resale_class'), RESALE_CLASSES);
  same('card_type.map', lookup('card_type'), CARD_TYPES);
  same('network_risk.map', lookup('network_risk'), NETWORK_TYPES);
  same('ship_bill_mismatch.map', lookup('ship_bill_mismatch'), SHIP_KINDS);
  same('ship_bill_mismatch.map (SHIP_BILL_KINDS)', lookup('ship_bill_mismatch'), SHIP_BILL_KINDS);
  same('bin_ip_country.map (BIN_IP_COUNTRY_KINDS)', lookup('bin_ip_country'), BIN_IP_COUNTRY_KINDS);
  return out;
}

describe('features.json and vocabulary.js parity', () => {
  it('every restated list and lookup key set equals the vocabulary', () => {
    expect(drift(DEFS)).toEqual([]);
    expect(FRAUD_DECLINE_CODES.every(c => DECLINE_CODES.includes(c))).toBe(true);
    expect(FAILED_THREE_DS.every(c => THREE_DS_OUTCOMES.includes(c))).toBe(true);
  });
  it('shipBillKind yields exactly the lookup keys of ship_bill_mismatch', () => {
    const a = { hash: 'adr_a', country: 'US' };
    expect([shipBillKind(a, a), shipBillKind(a, { hash: 'adr_b', country: 'US' }), shipBillKind(a, { hash: 'adr_b', country: 'DE' })]).toEqual(SHIP_KINDS);
    expect(shipBillKind(a, { hash: null, country: 'US' })).toBeNull();
    expect(SHIP_BILL_KINDS).toEqual(SHIP_KINDS);   // plan P2 A11: the exported single definition
  });
  it('is live: a drifted copy is flagged', () => {
    const copy = JSON.parse(JSON.stringify(DEFS));
    copy.params.fraudDeclineCodes = copy.params.fraudDeclineCodes.filter(c => c !== '59');
    copy.features.find(f => f.id === 'network_risk').transform.map.satellite = 0.5;
    expect(drift(copy).map(s => s.split(':')[0])).toEqual(['params.fraudDeclineCodes', 'network_risk.map']);
  });
});
