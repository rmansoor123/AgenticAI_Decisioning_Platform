// backend/services/trust-safety/governance/extensions.js
/** Governance extensions from other domains (ATO-4 minor D-m11). The gateway (composition root) registers an extension the way
 *  it injects a policy pack; trust-safety never imports the domain. An extension: { name, coverage?, controls?, notes?,
 *  modelCards?({ registry }) -> { cards, unavailable }, fairnessScope?: { scope, load, rates, dimensions? } }. Re-registering a name replaces it. */
const registry = new Map();

export function registerGovernanceExtension(ext) {
  if (!ext || typeof ext.name !== 'string' || !ext.name) throw new Error('a governance extension needs a name');
  registry.set(ext.name, ext);
}
export const resetGovernanceExtensions = () => registry.clear();
const all = () => [...registry.values()];

export const extensionCoverage = () => all().flatMap(e => e.coverage ?? []);
export const extensionControls = () => all().flatMap(e => e.controls ?? []);
export const extensionNotes = () => all().flatMap(e => e.notes ?? []);

/** Extension model cards appended to the phase e cards; a throwing source is reported, never thrown. */
export function extensionModelCards({ registry: policyRegistry, controls } = {}) {
  const out = { cards: [], unavailable: [] };
  for (const e of all()) {
    if (typeof e.modelCards !== 'function') continue;
    try {
      const r = e.modelCards({ registry: policyRegistry, controls });
      out.cards.push(...(r?.cards ?? []));
      out.unavailable.push(...(r?.unavailable ?? []));
    } catch { out.unavailable.push({ kind: e.name, reason: 'model card unavailable' }); }
  }
  return out;
}

/** Fairness scopes beyond marketplace: { [scope]: { load, rates, dimensions } }. */
export function extensionFairnessScopes() {
  const out = {};
  for (const e of all()) if (e.fairnessScope?.scope) out[e.fairnessScope.scope] = { load: e.fairnessScope.load, rates: e.fairnessScope.rates, dimensions: e.fairnessScope.dimensions ?? null, subjectLabel: e.fairnessScope.subjectLabel ?? null };
  return out;
}
