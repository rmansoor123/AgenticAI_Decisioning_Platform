// backend/services/kya/runtime.js — the gateway's KYA runtime (core status, verifier, services, monitor) for the routers.
let current = null;
export const getKyaRuntime = () => current;
export const setKyaRuntime = (runtime) => { current = runtime; };
