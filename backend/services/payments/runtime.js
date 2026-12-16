// backend/services/payments/runtime.js — the gateway's payments runtime (ingestion and its status) for the API.
let current = null;
export const getPaymentsRuntime = () => current;
export const setPaymentsRuntime = (runtime) => { current = runtime; };
