// backend/services/kya/kyb.js — deterministic, simulated KYB (plan K1 R6, ruling 12): $0, no LLM, no network. Checks: legal
// name present, country allowed, synthetic registry lookup (found, active, same country, same normalised name, same contact domain), synthetic
// sanctions list (name or contact domain), contact-domain age from a synthetic WHOIS table. Codes only; the recommendation
// (approve | review | decline) only recommends — an analyst decides (registry.js). The raw legal name is compared in memory
// and never returned or stored (the operator row keeps a keyed hash).
import { readFileSync } from 'fs';

const read = (f) => JSON.parse(readFileSync(new URL(`./config/${f}`, import.meta.url), 'utf8'));
export const KYB_RECOMMENDATIONS = Object.freeze(['approve', 'review', 'decline']);
export const normalizeLegalName = (s) => String(s ?? '').normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();

/** The forms that are hashed for matching: one company gives one hash, however it wrote its number or domain. */
export const normalizeRegistryNumber = (s) => String(s ?? '').trim().toUpperCase();
export const normalizeDomain = (s) => String(s ?? '').trim().toLowerCase();

export function loadKybData() {
  const config = read('kyb-v1.json');
  const registry = read('synthetic-business-registry.json');
  const sanctions = read('synthetic-sanctions.json');
  const domains = read('synthetic-domain-ages.json');
  for (const d of [config, registry, sanctions, domains]) if (d.synthetic !== true) throw Object.assign(new Error('kyb_data_not_synthetic'), { code: 'kyb_data_not_synthetic' });
  return Object.freeze({ config, registry: new Map(registry.entries.map(e => [e.registryNumber, e])), sanctionedNames: new Set(sanctions.names.map(normalizeLegalName)), sanctionedDomains: new Set(sanctions.domains), registeredOn: domains.registeredOn, versions: { config: config.version, registry: registry.version, sanctions: sanctions.version, domains: domains.version } });
}

export function runKyb({ legalName, country, registryNumber, contactDomain }, { data, nowMs }) {
  const codes = new Set();
  const name = normalizeLegalName(legalName);
  if (!name) codes.add('legal_name_missing');
  if (!data.config.allowedCountries.includes(country)) codes.add('country_not_allowed');
  if (data.sanctionedNames.has(name) || data.sanctionedDomains.has(contactDomain)) codes.add('sanctions_hit');
  const entry = data.registry.get(registryNumber);
  if (!entry) codes.add('registry_not_found');
  else {
    if (entry.status !== 'active') codes.add('registry_dissolved');
    if (entry.country !== country) codes.add('registry_country_mismatch');
    if (normalizeLegalName(entry.legalName) !== name) codes.add('registry_name_mismatch');
    if (entry.contactDomain && entry.contactDomain !== contactDomain) codes.add('registry_domain_mismatch');
  }
  const known = typeof contactDomain === 'string' && Object.hasOwn(data.registeredOn, contactDomain);
  const ageDays = known ? (nowMs - Date.parse(`${data.registeredOn[contactDomain]}T00:00:00.000Z`)) / 86400000 : NaN;
  if (!Number.isFinite(ageDays)) codes.add('domain_age_unknown');
  else if (ageDays < data.config.minDomainAgeDays) codes.add('domain_too_young');
  const list = [...codes].sort();
  // approve only without any code: one that neither config list names still goes to a review
  const recommendation = list.some(c => data.config.declineCodes.includes(c)) ? 'decline' : list.length > 0 ? 'review' : 'approve';
  return { version: data.config.version, recommendation, codes: list, checkedAt: new Date(nowMs).toISOString() };
}
