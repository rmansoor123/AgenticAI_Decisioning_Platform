// backend/evaluation/buyer-risk/simulator/rows.js — rows in the shapes that the platform stores (buyer risk B3a); the test compares the fields with the
// generators, the routes and Payments. `noise` is what the platform's generator draws at random (scores, flags): the same for all groups.
// Two shapes of transactions and returns exist side by side, seeded ones and those of the routes.
import { createKeyedHasher } from '../../../agents/core/payment-risk/hashing.js';
import { BINS } from '../../../services/payments/bins.js';

/** For simulated rows only, never the live key. */
export const SIM_KEY = '5b'.repeat(32);
const { hash } = createKeyedHasher(SIM_KEY);
const HEX = '0123456789ABCDEF', UPPER = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789', MIXED = `${UPPER}abcdefghijklmnopqrstuvwxyz`, LETTERS = 'abcdefghijklmnop';
export const iso = (ms) => new Date(ms).toISOString();
export const cents = (v) => Math.round(v * 100) / 100;

export function createMaker(rng) {
  const chars = (alphabet, n) => Array.from({ length: n }, () => alphabet[rng.int(0, alphabet.length - 1)]).join('');
  const uuid = (n) => [8, 4, 4, 4, 12].map(k => chars(HEX, k)).join('-').substring(0, n);
  const decimal = (from, to, places) => Number((from + rng.next() * (to - from)).toFixed(places));
  const base36 = (ms) => ms.toString(36).toUpperCase();
  const zip = () => String(rng.int(10000, 99999));
  const place = (country = 'US') => ({ city: rng.pick(CITIES), state: rng.pick(STATES), country, zip: zip() });

  const make = {
    chars, decimal,
    buyerId: () => `BYR-${chars(UPPER, 8)}`, sellerId: () => `SLR-${uuid(8)}`, orderId: () => `ORD-${chars(UPPER, 10)}`,
    transactionId: (at, fromRoute) => (fromRoute ? `TXN-${at}-${chars(UPPER, 6)}` : `TXN-${uuid(12)}`),
    device: () => chars(MIXED, 32), secret: () => chars(MIXED, 24),
    ip: () => `${rng.pick([31, 62, 77, 81, 84, 86, 90, 109])}.${rng.int(0, 255)}.${rng.int(0, 255)}.${rng.int(1, 254)}`,
    address: () => `${rng.int(1, 240)} ${rng.pick(STREETS)}, ${rng.pick(CITIES)} ${zip()}`,
    card: () => { const { bin, brand, type, country } = rng.pick(BINS); return { secret: chars(MIXED, 24), bin, brand, type, country, last4: chars('0123456789', 4) }; },
  };

  /** `use`: { device, ip, address } of the order. outcome: 'passed', 'blocked', 'review', 'challenge' or 'evaluating'. The route never stores REVIEW and
   *  the generator knows no EVALUATING: there such an order simply passed. type: only the seeded shape has one. */
  function transaction({ buyerId, sellerId, amount, at, outcome = 'passed', type = 'SALE', fromRoute, use }) {
    const riskScore = rng.int(0, 100);
    if (fromRoute) {
      const isOpen = outcome === 'evaluating', status = { blocked: 'BLOCK', challenge: 'CHALLENGE', evaluating: 'EVALUATING' }[outcome] ?? 'APPROVE', transactionId = make.transactionId(at, true);
      return { transactionId, sellerId, amount, buyerId, paymentMethod: rng.pick(METHODS), itemId: `ITEM-${chars(UPPER, 8)}`, shippingAddress: use.address, deviceFingerprint: use.device, status, riskScore: isOpen ? null : riskScore,
        riskLevel: isOpen ? null : levelOf(riskScore), createdAt: iso(at), ...(isOpen ? {} : { riskAssessment: { riskScore, decision: status, reasoning: 'Agent evaluation complete', agentId: 'TRANSACTION_RISK', evaluatedAt: iso(at + rng.int(4000, 60000)) } }) };
    }
    return {
      transactionId: make.transactionId(at, false), sellerId, buyerId, type, amount, currency: 'USD', paymentMethod: rng.pick(METHODS), riskScore, riskSignals: [],
      mlScores: { fraudProbability: decimal(0, 1, 4), atoRisk: decimal(0, 1, 4), velocityAnomaly: decimal(0, 1, 4), deviceRisk: decimal(0, 1, 4) },
      decision: { blocked: 'BLOCKED', review: 'REVIEW', challenge: 'CHALLENGE' }[outcome] ?? 'APPROVED', decisionLatencyMs: rng.int(8, 150), rulesTriggered: [], deviceFingerprint: use.device, ipAddress: use.ip, userAgent: rng.pick(AGENTS),
      geoLocation: { country: 'US', city: rng.pick(CITIES), lat: decimal(-90, 90, 4), lng: decimal(-180, 180, 4) }, timestamp: iso(at),
    };
  }

  /** On the platform only a shipment that a client posts with its own shipmentId can carry both numbers; without orderId it is the seeded shape. */
  function shipment({ sellerId, transactionId, orderId, at, status, estimatedDelivery, actualDelivery }) {
    const flag = (p) => rng.chance(p);
    return {
      shipmentId: `SHP-${uuid(10)}`, sellerId, transactionId, ...(orderId ? { orderId } : {}), carrier: rng.pick(['USPS', 'UPS', 'FEDEX', 'DHL', 'AMAZON']), trackingNumber: chars(UPPER, 20), status,
      riskFlags: { addressMismatch: flag(0.05), reshippingService: flag(0.02), highRiskZip: flag(0.03), poBoxDestination: flag(0.08) },
      origin: place(), destination: place(), estimatedDelivery: iso(estimatedDelivery), actualDelivery: actualDelivery === null ? null : iso(actualDelivery), createdAt: iso(at),
    };
  }

  function returned({ buyerId, sellerId, orderId, reason, purchaseAmount, refundAmount, at, status, fromRoute, updatedAt }) {
    const riskScore = rng.int(0, 100), returnShippingPaid = rng.pick(['BUYER', 'SELLER', 'PLATFORM']);
    if (fromRoute) {
      const id = `RET-${base36(at)}-${chars(UPPER, 6)}`;
      return {
        return_id: id, returnId: id, sellerId, orderId, buyerId, reason: reason.toLowerCase(), refundMethod: rng.pick(['original_payment', 'store_credit']), returnShippingPaid: returnShippingPaid.toLowerCase(), purchaseAmount, refundAmount,
        claims: { serialReturner: false, emptyBox: false, wardrobing: false, refundExceedsPurchase: false, fundsWithdrawn: false }, status, riskScore, riskFactors: [],
        riskAssessment: { decision: 'INVESTIGATE', riskScore, confidence: decimal(0.4, 0.95, 2), reasoning: 'A person has to look at it', pattern: null, agentId: 'RETURNS_ABUSE', missingChecks: [], evaluatedAt: iso(at + rng.int(4000, 60000)) },
        createdAt: iso(at), updatedAt: iso(updatedAt),
      };
    }
    return {
      returnId: `RET-${uuid(10)}`, sellerId, orderId, buyerId, reason, purchaseAmount, refundAmount, returnShippingPaid, status, riskScore,
      riskFlags: { serialReturner: rng.chance(0.04), emptyBox: rng.chance(0.02), refundExceedsPurchase: refundAmount > purchaseAmount, wardrobing: rng.chance(0.03), fundsWithdrawn: rng.chance(0.05) },
      createdAt: iso(at), updatedAt: iso(updatedAt),
    };
  }

  function checkout({ buyerId, merchantId, runId, amount, at, accountCreatedAt, use, billing, blocked }) {
    const { card } = use;
    return {
      checkoutId: `CHK-${chars(UPPER, 8)}-${chars('0123456789', 6)}`, eventId: `EVT-${chars(UPPER, 16)}`, ts: iso(at), runId, simulated: true, buyerId, accountCreatedAt: iso(accountCreatedAt), accountCountry: 'US', merchantId,
      cardToken: `ctok_${chars(LETTERS, 24)}`, cardFingerprint: hash('card', card.secret), bin: card.bin, last4: card.last4, cardBrand: card.brand, cardType: card.type, cardCountry: card.country,
      deviceKey: hash('device', use.device), ipKey: hash('ip', use.ip), ipCountry: 'US', networkType: use.mobile ? 'mobile' : 'residential', billingHash: hash('address', billing), billingCountry: 'US',
      shippingHash: hash('address', use.address), shippingCountry: 'US', amount, currency: 'USD', itemCount: rng.int(1, 4), resaleClass: rng.pick(['low', 'medium', 'high']), channel: rng.pick(['web', 'app']),
      issuer: { eventId: `EVT-${chars(UPPER, 16)}`, ts: iso(at + rng.int(500, 5000)), decision: blocked ? 'declined' : 'approved', responseCode: blocked ? '51' : '00', threeDS: 'frictionless', liabilityShift: rng.chance(0.4) },
      ingestedAt: iso(at + rng.int(6000, 9000)),
    };
  }

  const history = (at, ...steps) => steps.reduce((all, [to, action, actor, after]) => [...all, { from: all.at(-1)?.to ?? null, to, action, actor, at: iso(at + after) }], []);
  /** state: 'evidence_due', 'won' or 'lost'. */
  function dispute({ checkout: c, category, at, state }) {
    const code = REASON_CODES[c.cardBrand] ?? REASON_CODES.visa, decided = state !== 'evidence_due', day = 86400000;
    const first = [['received', 'receive', 'system', 0], ['opened', 'open', 'system', 40], ['evidence_due', 'assemble', 'system', 900]];
    const end = decided ? at + rng.int(3, 9) * day + rng.int(0, day) : null;
    return {
      disputeId: `PDS-${chars(LETTERS, 20)}`, disputeRef: `DRF-${chars(UPPER, 16)}`, eventId: `EVT-${chars(UPPER, 16)}`, checkoutId: c.checkoutId, runId: c.runId, simulated: true, merchantId: c.merchantId,
      network: REASON_CODES[c.cardBrand] ? c.cardBrand : 'visa', reasonCode: code[category], reasonCategory: category, amount: c.amount, amountCents: Math.round(c.amount * 100), currency: 'USD', openedAt: iso(at), dueAt: iso(at + 30 * day), dayMs: day, receivedAt: iso(at),
      state, stateHistory: history(at, ...first, ...(decided ? [['submitted', 'submit', 'analyst', 2 * day], [state, `decide_${state}`, 'system', end - at]] : [])),
      caseId: null, caseResolved: false, escalatedAt: null, reviewedAt: null, submission: null, outcome: decided ? { state, decidedBy: 'simulated_issuer', at: iso(end) } : null, label: null, postings: {},
      lossId: null, riskEvent: null, followUpsDone: true, assembleAttempts: 1, attention: null, attentionCodes: [], refused: null, lastFailureCode: null,
    };
  }
  return { make, transaction, shipment, returned, checkout, dispute };
}

const levelOf = (score) => (score >= 66 ? 'CRITICAL' : score >= 40 ? 'HIGH' : score >= 20 ? 'MEDIUM' : 'LOW');
const METHODS = ['CREDIT_CARD', 'DEBIT_CARD', 'BANK_TRANSFER', 'PAYPAL', 'WALLET'];
const CITIES = ['Springfield', 'Riverton', 'Lakewood', 'Fairview', 'Georgetown', 'Clinton', 'Madison', 'Ashland', 'Dover', 'Salem'];
const STATES = ['CA', 'TX', 'NY', 'FL', 'IL', 'OH', 'WA', 'GA'];
const STREETS = ['Hill Road', 'Oak Street', 'Mill Lane', 'Station Road', 'Park Avenue', 'Church Street', 'Maple Drive', 'River Walk', 'High Street', 'Garden Court'];
const AGENTS = ['Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X)', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)', 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', 'Mozilla/5.0 (Linux; Android 15)'];
const REASON_CODES = {
  visa: { fraud: '10.4', not_received: '13.1', not_as_described: '13.3' }, mastercard: { fraud: '4837', not_received: '4855', not_as_described: '4853' },
  amex: { fraud: 'F29', not_received: 'C08', not_as_described: 'C32' }, jcb: { fraud: 'J-FR', not_received: 'J-NR', not_as_described: 'J-ND' },
};
