// src/components/trust-safety/lab/labUtils.js — shared defensive readers for the Safety Lab cards.
export const arr = (v) => (Array.isArray(v) ? v : [])
export const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {})
export const fmt = (x, d = 3) => (typeof x === 'number' && Number.isFinite(x) ? x.toFixed(d) : '—')
