// backend/services/ato/mask.js — every ATO API output goes through these (R9). Bank tokens never leave the server.
export function maskEmail(v) {
  if (v === null || v === undefined) return null;
  const s = String(v);
  const at = s.lastIndexOf('@');
  if (at < 1) return '***';
  return `${s[0]}***@${s.slice(at + 1)}`;
}
export function maskPhone(v) {
  if (v === null || v === undefined) return null;
  const digits = String(v).replace(/\D/g, '');
  return digits.length >= 2 ? `***-**${digits.slice(-2)}` : '***';
}
export function maskBank(v) {
  if (v === null || v === undefined) return null;
  const last4 = typeof v === 'object' ? String(v.last4 ?? '') : '';
  return /^\d{4}$/.test(last4) ? `****${last4}` : '****';
}
export const maskMfa = (v) => (v ? { enabled: Boolean(v.enabled), method: v.method ?? null } : null);
export function maskChangeValue(field, v) {
  switch (field) {
    case 'email': return maskEmail(v);
    case 'phone': return maskPhone(v);
    case 'bank': return maskBank(v);
    case 'mfa': return maskMfa(v);
    default: return null;
  }
}
export function maskIdentity(idt) {
  if (!idt) return null;
  return {
    sellerId: idt.sellerId, country: idt.country ?? null, email: maskEmail(idt.email), phone: maskPhone(idt.phone),
    mfa: maskMfa(idt.mfa), bank: maskBank(idt.bank), state: idt.state, passwordChangedAt: idt.passwordChangedAt ?? null,
    watchUntil: idt.watchUntil ?? null, runId: idt.runId, simulated: idt.simulated === true
  };
}
