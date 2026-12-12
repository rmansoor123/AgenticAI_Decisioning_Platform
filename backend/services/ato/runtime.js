// backend/services/ato/runtime.js — the gateway's ATO runtime (ingestion, scheduler and their statuses) for the API.
let current = null;
export const getAtoRuntime = () => current;
export const setAtoRuntime = (runtime) => { current = runtime; };
