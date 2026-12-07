// backend/agents/core/safety/policy-registry.js
/**
 * Policy Registry — versioned, Postgres-backed safety policies.
 * Every change creates a new version; promotion above shadow is gated by
 * labeled evidence (or an explicit, reasoned override). Domain packs register
 * their policies at startup; an existing policy is never overwritten by a pack.
 */
import { createHash } from 'crypto';
import { LIFECYCLE, KNOWN_LAYERS, DEFAULT_THRESHOLDS, DEFAULT_PROMOTION_GATES } from './constants.js';

// draft and retired rank with shadow: leaving them for shadow never enforces, so it
// is not a promotion; anything above shadow is, and needs the gates.
const MODE_RANK = { draft: 0, retired: 0, shadow: 0, flag: 1, escalate: 2, block: 3 };

export class PolicyGateError extends Error {
  constructor(message, details) {
    super(message);
    this.name = 'PolicyGateError';
    this.details = details;
  }
}

export function normalizePolicy(def) {
  return {
    description: '',
    owner: 'trust-safety',
    severity: 'medium',
    layers: ['rules'],
    constitution: '',
    ...def,
    scope: { contentTypes: ['text'], ...(def.scope || {}) },
    thresholds: { ...DEFAULT_THRESHOLDS, ...(def.thresholds || {}) },
    failMode: def.failMode || (def.severity === 'critical' ? 'closed' : 'open'),
    promotionGates: { ...DEFAULT_PROMOTION_GATES, ...(def.promotionGates || {}) },
    metrics: { precision: null, recall: null, sampleSize: 0, windowDays: 7, ...(def.metrics || {}) },
    version: def.version || 1,
    packVersion: def.packVersion || 1,
    versions: def.versions || [],
    mode: def.mode || 'shadow'
  };
}

export function validatePolicy(policy) {
  const errors = [];
  if (!policy.policyId || typeof policy.policyId !== 'string') errors.push('policyId required');
  if (!policy.name) errors.push('name required');
  if (!policy.category) errors.push('category required');
  if (!LIFECYCLE.includes(policy.mode)) errors.push(`mode must be one of ${LIFECYCLE.join(', ')}`);
  if (!Array.isArray(policy.scope?.checkpoints) || policy.scope.checkpoints.length === 0) {
    errors.push('scope.checkpoints required');
  }
  if (!Array.isArray(policy.layers) || policy.layers.length === 0) errors.push('layers required');
  for (const layer of policy.layers || []) {
    if (!KNOWN_LAYERS.includes(layer)) errors.push(`unknown layer ${layer}`);
  }
  const t = policy.thresholds;
  if (!(t.flag >= 0 && t.flag <= t.escalate && t.escalate <= t.block && t.block <= 1)) {
    errors.push('thresholds must satisfy 0 <= flag <= escalate <= block <= 1');
  }
  if (!['open', 'closed'].includes(policy.failMode)) errors.push('failMode must be open or closed');
  if (typeof policy.constitution !== 'string' || policy.constitution.length > 8000) errors.push('constitution must be a string of at most 8000 characters');
  if (policy.llamaGuardCategories !== undefined && (!Array.isArray(policy.llamaGuardCategories)
    || policy.llamaGuardCategories.some(c => typeof c !== 'string' || !/^S(?:[1-9]|1[0-4])$/.test(c)))) {
    errors.push('llamaGuardCategories must be codes S1-S14');
  }
  if (policy.pendingPackLayers !== undefined && (!Array.isArray(policy.pendingPackLayers)
    || policy.pendingPackLayers.some(l => !KNOWN_LAYERS.includes(l)))) {
    errors.push('pendingPackLayers must be known layer names');
  }
  if (errors.length) throw new Error(`Invalid policy ${policy.policyId || '?'}: ${errors.join('; ')}`);
  return policy;
}

/** Fields that change what a policy detects; editing any of them invalidates its metrics. */
export const BEHAVIOUR_FIELDS = Object.freeze(['layers', 'thresholds', 'constitution', 'scope', 'severity', 'category', 'llamaGuardCategories', 'moderationCategories', 'failMode']);

function stableJson(value) {
  if (value === undefined || value === null) return 'null';
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (typeof value === 'object') {
    return `{${Object.keys(value).sort().filter(k => value[k] !== undefined).map(k => `${JSON.stringify(k)}:${stableJson(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

/** sha256 (first 16 hex) of the policy's behaviour fields; stored with metrics so gates can tell stale evidence. */
export function policyFingerprint(policy) {
  const behaviour = Object.fromEntries(BEHAVIOUR_FIELDS.map(f => [f, policy?.[f] ?? null]));
  return createHash('sha256').update(stableJson(behaviour)).digest('hex').slice(0, 16);
}

export function evaluateGates(policy) {
  const gates = { ...DEFAULT_PROMOTION_GATES, ...(policy.promotionGates || {}) };
  const metrics = policy.metrics || {};
  const checks = {
    samples: metrics.sampleSize >= gates.minSamples,
    precision: metrics.precision != null && metrics.precision >= gates.minPrecision,
    recall: metrics.recall != null && metrics.recall >= gates.minRecall,
    // Metrics must have been measured on the policy as it is now (I3).
    fresh: typeof metrics.policyFingerprint === 'string' && metrics.policyFingerprint === policyFingerprint(policy),
    // In-domain evidence required (user decision 2026-12-06).
    inDomain: ((metrics.inDomainSamples ?? 0) + (metrics.production && metrics.production.policyFingerprint === policyFingerprint(policy) ? (metrics.production.samples || 0) : 0)) >= gates.minInDomainSamples
  };
  return { passed: Object.values(checks).every(Boolean), checks, metrics, gates };
}

function snapshot(policy) {
  const { versions, ...rest } = policy;
  return structuredClone(rest);
}

const DIFF_IGNORED = new Set(['versions', 'updatedAt', 'updatedBy', 'supersededAt', 'supersededBy', 'changeReason', 'createdAt']);

export function diffVersions(a, b, prefix = '') {
  const out = [];
  const keys = new Set([...Object.keys(a || {}), ...Object.keys(b || {})]);
  for (const key of [...keys].sort()) {
    if (!prefix && DIFF_IGNORED.has(key)) continue;
    const path = prefix ? `${prefix}.${key}` : key;
    const x = a?.[key];
    const y = b?.[key];
    const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
    if (isObj(x) && isObj(y)) out.push(...diffVersions(x, y, path));
    else if (JSON.stringify(x) !== JSON.stringify(y)) out.push({ path, from: x, to: y });
  }
  return out;
}

function pickMetrics(m) {
  const out = {};
  for (const k of ['precision', 'recall', 'f1', 'sampleSize', 'inDomainSamples']) if (m[k] !== undefined) out[k] = m[k];
  return out;
}

export class PolicyRegistry {
  constructor({ store, now = () => new Date().toISOString(), refreshMs = 5000, clock = () => Date.now() }) {
    this.store = store;
    this.now = now;
    this.refreshMs = refreshMs;
    this.clock = clock;
    this.policies = new Map();
    this.loadedAt = null; // null = never initialised
  }

  async init() {
    const rows = await this.store.loadAll();
    for (const policy of rows) {
      if (policy?.policyId) this.policies.set(policy.policyId, normalizePolicy(policy));
    }
    this.loadedAt = this.clock();
  }

  async refreshIfStale() {
    if (this.loadedAt === null) return;
    if (this.clock() - this.loadedAt < this.refreshMs) return;
    try {
      const rows = await this.store.loadAll();
      this.policies.clear();
      for (const policy of rows) {
        if (policy?.policyId) this.policies.set(policy.policyId, normalizePolicy(policy));
      }
      this.loadedAt = this.clock();
    } catch (err) {
      console.warn('[policy-registry] refresh failed, keeping last known state:', err.message);
      this.loadedAt = this.clock();
    }
  }

  async register(def) {
    const existing = this.policies.get(def.policyId);
    if (existing) return this._upgradeFromPack(existing, def);
    const policy = validatePolicy(normalizePolicy({ ...def, createdAt: this.now(), updatedAt: this.now() }));
    await this.store.save(policy);
    this.policies.set(policy.policyId, policy);
    return policy;
  }

  async _upgradeFromPack(existing, def) {
    const target = def.packVersion || 1;
    if ((existing.packVersion || 1) >= target) return existing;
    const changes = { packVersion: target };
    const added = (def.layers || []).filter(l => !existing.layers.includes(l));
    if (['draft', 'retired', 'shadow'].includes(existing.mode)) {
      changes.layers = [...existing.layers, ...added];
      if (existing.pendingPackLayers !== undefined) changes.pendingPackLayers = undefined;
    } else if (added.length) {
      // Enforcing policy: layer changes alter enforcement and need gates + human approval.
      changes.pendingPackLayers = [...new Set([...(existing.pendingPackLayers || []), ...added])];
      console.warn(`[safety] pack upgrade v${target} for ${existing.policyId} left layers unchanged because the policy is in ${existing.mode}; pending layers: ${added.join(', ')}`);
    }
    for (const key of ['constitution', 'llamaGuardCategories', 'moderationCategories', 'description']) {
      const current = existing[key];
      const empty = current === undefined || current === '' || (Array.isArray(current) && current.length === 0);
      if (def[key] !== undefined && empty) changes[key] = def[key];
    }
    return this.update(existing.policyId, changes, { actor: 'policy-pack', reason: `pack upgrade to v${target} (additive)` });
  }

  async create(def, { actor } = {}) {
    if (!actor) throw new Error('actor is required for policy changes');
    if (this.policies.has(def.policyId) || (this.store.load && await this.store.load(def.policyId))) {
      throw new Error(`Policy already exists: ${def.policyId}`);
    }
    const { metrics: _m, promotionGates: _g, version: _v, versions: _vs, ...fields } = def;
    const policy = validatePolicy(normalizePolicy({ ...fields, mode: 'draft', createdAt: this.now(), updatedAt: this.now(), updatedBy: actor }));
    await this.store.save(policy);
    this.policies.set(policy.policyId, policy);
    return policy;
  }

  async recordMetrics(policyId, metrics, { actor = 'evidence-pipeline', source } = {}) {
    if (!source) throw new Error('source is required for metrics');
    const unit = (v) => v === null || (typeof v === 'number' && v >= 0 && v <= 1);
    if (!metrics || typeof metrics !== 'object' || Array.isArray(metrics)) throw new Error('metrics must be an object');
    if (!unit(metrics.precision)) throw new Error('precision must be null or in [0, 1]');
    if (!unit(metrics.recall)) throw new Error('recall must be null or in [0, 1]');
    if (metrics.f1 !== undefined && !unit(metrics.f1)) throw new Error('f1 must be null or in [0, 1]');
    if (!Number.isInteger(metrics.sampleSize) || metrics.sampleSize < 0) throw new Error('sampleSize must be a non-negative integer');
    if (metrics.inDomainSamples !== undefined && (!Number.isInteger(metrics.inDomainSamples) || metrics.inDomainSamples < 0)) {
      throw new Error('inDomainSamples must be a non-negative integer');
    }
    const current = this.policies.get(policyId);
    if (!current) throw new Error(`Policy not found: ${policyId}`);
    const next = { ...pickMetrics(metrics), source, measuredAt: this.now() };
    if (current.metrics?.production) next.production = current.metrics.production;
    return this.update(policyId, {
      metrics: next
    }, { actor, reason: `metrics from ${source}`, _viaMetrics: true });
  }

  async recordProductionEvidence(policyId, { samples, precision, recall, windowDays = 7 }, { actor = 'evidence-pipeline' } = {}) {
    const current = this.policies.get(policyId);
    if (!current) throw new Error(`Policy not found: ${policyId}`);
    if (!Number.isInteger(samples) || samples < 0) throw new Error('samples must be a non-negative integer');
    const prev = current.metrics?.production;
    if (prev && prev.samples === samples && prev.precision === precision && prev.recall === recall && prev.policyFingerprint === policyFingerprint(current)) return current;
    const production = { samples, precision, recall, windowDays, policyFingerprint: policyFingerprint(current), measuredAt: this.now() };
    return this.update(policyId, { metrics: { ...current.metrics, production } }, { actor, reason: `production evidence (${samples} labels)`, _viaMetrics: true, _keepFingerprint: true });
  }

  getVersion(policyId, version) {
    const current = this.policies.get(policyId);
    if (!current) return null;
    if (current.version === version) return snapshot(current);
    const old = current.versions.find(v => v.version === version);
    return old ? structuredClone(old) : null;
  }

  get(policyId) {
    return this.policies.get(policyId) || null;
  }

  list() {
    return [...this.policies.values()];
  }

  match(checkpoint, contentType = 'text') {
    return this.list().filter(p =>
      p.mode !== 'draft' && p.mode !== 'retired' &&
      p.scope.checkpoints.includes(checkpoint) &&
      (p.scope.contentTypes || ['text']).includes(contentType)
    );
  }

  async update(policyId, changes, { actor, reason = '', _viaSetMode = false, _viaMetrics = false, _keepFingerprint = false } = {}) {
    if (!actor) throw new Error('actor is required for policy changes');
    if (!_viaMetrics && ('metrics' in changes || 'promotionGates' in changes)) {
      throw new Error('metrics and promotionGates are managed by the evidence pipeline');
    }
    if ('mode' in changes && !_viaSetMode) throw new Error('mode changes must go through setMode');

    // Re-read from store if available to avoid stale copies
    let current = this.policies.get(policyId);
    if (this.store.load) {
      const reloaded = await this.store.load(policyId);
      if (reloaded) current = normalizePolicy(reloaded);
    }
    if (!current) throw new Error(`Policy not found: ${policyId}`);

    const { policyId: _id, version: _version, versions: _versions, createdAt: _created, ...allowed } = changes;
    if (_viaMetrics && allowed.metrics && !_keepFingerprint) {
      // Fingerprint the behaviour of the version the metrics are attached to.
      allowed.metrics = { ...allowed.metrics, policyFingerprint: policyFingerprint(current) };
    }
    const next = validatePolicy(normalizePolicy({
      ...current,
      ...allowed,
      scope: { ...current.scope, ...(allowed.scope || {}) },
      thresholds: { ...current.thresholds, ...(allowed.thresholds || {}) },
      version: current.version + 1,
      versions: [
        ...current.versions,
        { ...snapshot(current), supersededAt: this.now(), supersededBy: actor, changeReason: reason }
      ],
      updatedAt: this.now(),
      updatedBy: actor
    }));
    await this.store.save(next);
    this.policies.set(policyId, next);
    return next;
  }

  async setMode(policyId, mode, { actor, reason = '', overrideGates = false } = {}) {
    const current = this.policies.get(policyId);
    if (!current) throw new Error(`Policy not found: ${policyId}`);
    if (!LIFECYCLE.includes(mode)) throw new Error(`mode must be one of ${LIFECYCLE.join(', ')}`);
    const promoting = MODE_RANK[mode] > MODE_RANK[current.mode];
    if (promoting) {
      const gate = evaluateGates(current);
      if (!gate.passed) {
        if (!overrideGates) throw new PolicyGateError(`Promotion gates not met for ${policyId}`, gate);
        if (!reason) throw new Error('reason is required when overriding promotion gates');
      }
    }
    return this.update(policyId, { mode }, { actor, reason: reason || `mode ${current.mode} -> ${mode}`, _viaSetMode: true });
  }

  async rollback(policyId, toVersion, { actor } = {}) {
    if (!Number.isInteger(toVersion)) throw new Error('version must be an integer');
    const current = this.policies.get(policyId);
    if (!current) throw new Error(`Policy not found: ${policyId}`);
    const snap = current.versions.find(v => v.version === toVersion);
    if (!snap) throw new Error(`Version ${toVersion} not found for ${policyId}`);
    const { supersededAt, supersededBy, changeReason, version, createdAt, updatedAt, updatedBy, mode, metrics, promotionGates, ...fields } = snap;
    return this.update(policyId, fields, { actor, reason: `rollback to v${toVersion}` });
  }
}

export function createDbPolicyStore(getDb) {
  return {
    async loadAll() {
      const rows = await getDb().getAll('safety_policies', 1000, 0);
      return rows.map(row => row.data);
    },
    async load(policyId) {
      const row = await getDb().getById('safety_policies', 'policy_id', policyId);
      return row?.data || null;
    },
    async save(policy) {
      await getDb().insert('safety_policies', 'policy_id', policy.policyId, policy);
    }
  };
}
