// backend/agents/specialized/profile-update-fields.js
/**
 * Which sensitive fields a profile_updates row changed (ATO spec §9 fixes 1 and 2). Seeded rows carry
 * updateType (BANK_CHANGE, …) + fieldChanged (bank, …); live rows spread the request body, where the UI sends a
 * lowercase updateType (bank_change) and a changes object whose keys are not field names. Older callers sent
 * changes.{bankAccount,email,password} or type. All of them map onto one set.
 */
export const SENSITIVE_PROFILE_FIELDS = Object.freeze(['bank', 'email', 'phone', 'password']);
const TYPE_FIELDS = Object.freeze({ BANK_CHANGE: 'bank', EMAIL_CHANGE: 'email', PHONE_CHANGE: 'phone', PASSWORD_CHANGE: 'password' });
const FIELD_ALIASES = Object.freeze({ bank: 'bank', bankaccount: 'bank', bank_account: 'bank', email: 'email', phone: 'phone', password: 'password' });

export function profileUpdateFields(row) {
  const out = new Set();
  if (!row || typeof row !== 'object') return out;
  for (const t of [row.updateType, row.type]) {
    const f = TYPE_FIELDS[String(t || '').toUpperCase()];
    if (f) out.add(f);
  }
  const changed = FIELD_ALIASES[String(row.fieldChanged || '').toLowerCase()];
  if (changed) out.add(changed);
  if (row.changes && typeof row.changes === 'object') {
    for (const [k, v] of Object.entries(row.changes)) {
      const f = FIELD_ALIASES[k.toLowerCase()];
      if (f && v) out.add(f);
    }
  }
  return out;
}
