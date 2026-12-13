// backend/agents/core/account-security/bands.js — the score bands in ascending severity (exported once, reused).
// Kept apart from scorer.js on purpose: it loads no scoring config, so open routes can import it without the weights.
export const BAND_RANK = Object.freeze({ low: 0, grey: 1, high: 2 });
