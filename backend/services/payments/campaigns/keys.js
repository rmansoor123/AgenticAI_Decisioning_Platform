// backend/services/payments/campaigns/keys.js — the ONE derivation of keyed infrastructure keys (plan P4 ruling 11; F5): from
// the live (enriched) event at ingestion and from a stored pay_checkouts row in the graph job, so both always agree. Inputs are
// the stored values only (account id, keyed card fingerprint, keyed device / IP keys, BIN, keyed shipping hash); the raw IP
// and raw device fingerprint never reach here.
export const eventKeySource = (e) => ({ accountId: e?.accountId, cardFingerprint: e?.card?.fingerprint, deviceKey: e?.deviceKey, ipKey: e?.ipKey, bin: e?.card?.bin, shippingHash: e?.shipping?.hash });
export const storedKeySource = (r) => ({ accountId: r?.buyerId, cardFingerprint: r?.cardFingerprint, deviceKey: r?.deviceKey, ipKey: r?.ipKey, bin: r?.bin, shippingHash: r?.shippingHash });
export function infraKeysOf(hasher, s) {
  return {
    account: hasher.infraKey('account', s.accountId ?? null), card: hasher.infraKey('card', s.cardFingerprint ?? null),
    device: hasher.infraKey('device', s.deviceKey ?? null), ip: hasher.infraKey('ip', s.ipKey ?? null),
    bin: hasher.infraKey('bin', s.bin ?? null), shipping: hasher.infraKey('shipping', s.shippingHash ?? null)
  };
}
