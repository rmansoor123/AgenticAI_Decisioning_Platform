// backend/services/payments/bins.js — the committed SYNTHETIC BIN table (plan P1 ruling 5), validated at load. Ingestion
// derives brand, type and issuing country from it and never trusts the event; an unknown BIN is rejected.
import { readFileSync } from 'fs';
import { CARD_TYPES } from '../../agents/core/payment-risk/vocabulary.js';

const TABLE = JSON.parse(readFileSync(new URL('./config/synthetic-bins.json', import.meta.url), 'utf8'));
if (TABLE.synthetic !== true) throw new Error('the BIN table must be marked synthetic');
const seen = new Set();
for (const b of TABLE.bins) {
  if (!/^99\d{4}$/.test(b.bin) || seen.has(b.bin) || !CARD_TYPES.includes(b.type) || !/^[A-Z]{2}$/.test(b.country) || !/^[a-z]{2,12}$/.test(b.brand)) throw new Error(`invalid synthetic BIN row ${b.bin}`);
  seen.add(b.bin);
}
export const BIN_TABLE_VERSION = TABLE.version;
export const BINS = Object.freeze(TABLE.bins.map(b => Object.freeze({ ...b })));
const BY_BIN = new Map(BINS.map(b => [b.bin, b]));
export const binInfo = (bin) => BY_BIN.get(String(bin ?? '')) ?? null;
/** Issuing countries whose issuers require 3-D Secure above $30 in the issuer simulator (strong customer authentication). */
export const SCA_COUNTRIES = Object.freeze(['GB', 'DE', 'FR', 'NL', 'ES', 'IT']);
