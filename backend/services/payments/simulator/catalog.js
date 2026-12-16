// backend/services/payments/simulator/catalog.js — shared simulator constants (defined once).
export { MIN, HOUR, DAY, compactTs } from '../../ato/simulator/plan-builder.js';

export const COUNTRIES = Object.freeze(['US', 'GB', 'DE', 'FR', 'CA', 'NL', 'ES', 'IT', 'AU', 'JP', 'BR', 'SG', 'IN', 'MX']);
export const COUNTRY_WEIGHTS = Object.freeze([['US', 30], ['GB', 12], ['DE', 10], ['FR', 8], ['CA', 6], ['NL', 4], ['ES', 4], ['IT', 4], ['AU', 5], ['JP', 4], ['BR', 4], ['SG', 3], ['IN', 3], ['MX', 3]]);
export const AMOUNT_RANGES = Object.freeze({ low: [10, 60], medium: [40, 250], high: [150, 900], digital: [2, 40], small: [0.5, 5] });
export const amountIn = (rng, [lo, hi]) => Math.round((lo + rng.next() * (hi - lo)) * 100) / 100;
export const iso = (ms) => new Date(ms).toISOString();
