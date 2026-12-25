// backend/services/kya/keyed-lock.js — per-key FIFO lock (plan K1 R7, ruling 14): fn runs after every earlier fn of the same
// key settled; different keys run freely. In-process only (single gateway, documented). KYA's own copy: Payments code is
// never imported (ruling 2); the shape equals services/payments/disputes/ids.js createKeyedLock.
export function createKeyedLock() {
  const tails = new Map();
  const withLock = async (key, fn) => {
    const prev = tails.get(key) ?? Promise.resolve();
    let release;
    const gate = new Promise((r) => { release = r; });
    const tail = prev.then(() => gate);
    tails.set(key, tail);
    await prev;
    try { return await fn(); } finally { release(); if (tails.get(key) === tail) tails.delete(key); }
  };
  withLock.size = () => tails.size;
  return withLock;
}
