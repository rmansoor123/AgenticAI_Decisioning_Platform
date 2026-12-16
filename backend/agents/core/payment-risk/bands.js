// backend/agents/core/payment-risk/bands.js — checkout bands in ascending severity (exported once; loads no config, so
// open routes can import it without the weights).
export const BANDS = Object.freeze(['low', 'grey', 'high', 'critical']);
export const BAND_RANK = Object.freeze({ low: 0, grey: 1, high: 2, critical: 3 });
export const maxBand = (a, b) => (BAND_RANK[a] >= BAND_RANK[b] ? a : b);
export const atLeast = (band, min) => BAND_RANK[band] >= BAND_RANK[min];
