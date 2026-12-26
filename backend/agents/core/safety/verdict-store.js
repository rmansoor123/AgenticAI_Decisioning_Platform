// backend/agents/core/safety/verdict-store.js
/**
 * Verdict Store — counts every verdict, persists the interesting ones
 * (non-allow would-be action, degraded, partial, quarantine, or the caller
 * asked with persist: true because it keeps the verdictId) to
 * safety_verdicts, publishes on the event bus, produces to Kafka and sends a
 * Langfuse trace with one span per layer.
 */
import { PRIVATE_CONTENT_CHECKPOINTS, ALWAYS_PERSIST_CHECKPOINTS } from './constants.js';
import { judgedAction, uncalibratedLayer } from './verdict-facts.js';
import { inPrivateScope } from '../private-scope.js';

const RECENT_MAX = 500;
const LATENCY_SAMPLES = 500;
const ACTION_KEYS = ['allow', 'flag', 'escalate', 'block'];

/** Which model answered, for the layers that name one; empty while no layer does. */
function modelsOf(v) {
  const named = (v.layers ?? []).filter(l => l.model);
  return {
    ...(named.length ? { models: Object.fromEntries(named.map(l => [l.name, l.model])) } : {}),
    ...(named.some(uncalibratedLayer) ? { uncalibrated: true } : {})
  };
}

export function slimVerdict(v) {
  return {
    verdictId: v.verdictId,
    checkpoint: v.checkpoint,
    contentType: v.contentType,
    agentId: v.agentId,
    action: v.action,
    wouldBeAction: v.wouldBeAction,
    triggeredPolicyId: v.triggeredPolicyId,
    degraded: v.degraded,
    partial: v.partial,
    quarantined: v.quarantined,
    killSwitch: v.killSwitch,
    latencyMs: v.latencyMs,
    createdAt: v.createdAt,
    contentPreview: v.contentPreview,
    ...(v.unfinished ? { unfinished: v.unfinished } : {}),
    ...modelsOf(v)
  };
}

function percentile(sorted, p) {
  if (sorted.length === 0) return null;
  return sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))];
}

/** A slim verdict for broadcast: private checkpoints (PRIVATE_CONTENT_CHECKPOINTS) lose their content preview, and so
 *  does every verdict recorded inside the core private scope (runPrivate: e.g. a review whose agent_input and
 *  tool_result previews carry account ids). `priv` is captured synchronously in record(). */
const broadcastSafe = (slim, priv = false) => (priv || PRIVATE_CONTENT_CHECKPOINTS.includes(slim.checkpoint) ? { ...slim, contentPreview: null } : slim);

export class VerdictStore {
  constructor({ getDb, eventBus = null, getStreaming = null, traceCollector = null } = {}) {
    this.getDb = getDb;
    this.eventBus = eventBus;
    this.getStreaming = getStreaming;
    this.traceCollector = traceCollector;
    this.recent = [];
    this.latency = {};
    this.stats = {
      total: 0,
      byAction: Object.fromEntries(ACTION_KEYS.map(k => [k, 0])),
      wouldBeByAction: Object.fromEntries(ACTION_KEYS.map(k => [k, 0])),
      byCheckpoint: {},
      byPolicy: {},
      degraded: 0,
      partial: 0,
      unfinishedByCheckpoint: {},
      cacheHits: 0,
      late: 0,
      lateByAction: Object.fromEntries(ACTION_KEYS.map(k => [k, 0])),
      costUsd: 0
    };
  }

  shouldPersist(v) {
    return ALWAYS_PERSIST_CHECKPOINTS.includes(v.checkpoint)
      || v.wouldBeAction !== 'allow' || v.action !== 'allow' || v.degraded.length > 0 || v.partial || v.quarantined;
  }

  _publish(topic, payload) {
    try {
      this.eventBus?.publish(topic, payload);
    } catch (err) {
      console.warn(`[safety] event publish failed (${topic}):`, err.message);
    }
  }

  _background(label, fn) {
    try {
      Promise.resolve(fn()).catch(err => console.warn(`[safety] ${label} failed:`, err?.message));
    } catch (err) {
      console.warn(`[safety] ${label} failed:`, err.message);
    }
  }

  async record(verdict, { persist = false } = {}) {
    this._count(verdict);
    const slim = slimVerdict(verdict);
    this.recent.push(slim);
    if (this.recent.length > RECENT_MAX) this.recent.shift();
    if (persist || this.shouldPersist(verdict)) {
      this._background('verdict persist', () => this.getDb().insert('safety_verdicts', 'verdict_id', verdict.verdictId, verdict));
      this._background('trace', () => this._trace(verdict));
    }
    // Broadcast streams (event bus and Kafka) never carry private content (e.g. buyer/seller messages, or anything
    // checked inside the private scope); the stored verdict keeps it for admins.
    const priv = inPrivateScope();
    this._publish('safety:verdict', broadcastSafe(slim, priv));
    this._background('Kafka produce', () => this._produce(verdict, { priv }));
  }

  async recordLate(original, late) {
    this.stats.late++;
    this.stats.lateByAction[late.action] = (this.stats.lateByAction[late.action] || 0) + 1;
    this.stats.costUsd += late.costUsd || 0;
    this._background('late verdict persist', () => this.getDb().insert('safety_verdicts', 'verdict_id', late.verdictId,
      { ...late, original: slimVerdict(original), originalAction: original.action }));
    this._publish('safety:verdict:late', {
      verdictId: late.verdictId,
      checkpoint: late.checkpoint,
      agentId: late.agentId,
      originalAction: original.action,
      lateAction: late.action,
      triggeredPolicyId: late.triggeredPolicyId,
      // Codes only (this goes to every client). judgedAction: without the raise of fail-closed policies, when that differs.
      ...(judgedAction(late) !== late.action ? { judgedAction: judgedAction(late) } : {}),
      ...((late.wouldBeAction ?? 'allow') !== 'allow' ? { lateWouldBeAction: late.wouldBeAction } : {}),
      ...(late.unjudged ? { unjudged: true } : {}),
      ...modelsOf(late)
    });
  }

  _count(v) {
    const s = this.stats;
    s.total++;
    s.byAction[v.action] = (s.byAction[v.action] || 0) + 1;
    s.wouldBeByAction[v.wouldBeAction] = (s.wouldBeByAction[v.wouldBeAction] || 0) + 1;
    s.byCheckpoint[v.checkpoint] = (s.byCheckpoint[v.checkpoint] || 0) + 1;
    if (v.degraded.length) s.degraded++;
    if (v.partial) s.partial++;
    if (v.unfinished) s.unfinishedByCheckpoint[v.checkpoint] = (s.unfinishedByCheckpoint[v.checkpoint] || 0) + 1;
    if (v.cacheHit) s.cacheHits++;
    s.costUsd += v.costUsd || 0;
    for (const r of v.policyResults) {
      const p = (s.byPolicy[r.policyId] ||= { wouldBe: {}, effective: {} });
      p.wouldBe[r.wouldBe] = (p.wouldBe[r.wouldBe] || 0) + 1;
      p.effective[r.effective] = (p.effective[r.effective] || 0) + 1;
    }
    const samples = (this.latency[v.checkpoint] ||= []);
    samples.push(v.latencyMs);
    if (samples.length > LATENCY_SAMPLES) samples.shift();
  }

  getStats() {
    const latency = {};
    for (const [checkpoint, samples] of Object.entries(this.latency)) {
      const sorted = [...samples].sort((a, b) => a - b);
      latency[checkpoint] = { p50: percentile(sorted, 0.5), p95: percentile(sorted, 0.95), n: sorted.length };
    }
    return { ...structuredClone(this.stats), latency };
  }

  getRecent(limit = 50) {
    return this.recent.slice(-limit).reverse();
  }

  async list({ limit = 100, checkpoint, action, agentId, policyId, filter = null } = {}) {
    const rows = await this.getDb().getAll('safety_verdicts', Math.min(limit * 5, 2000), 0);
    return rows.map(r => r.data)
      .filter(v => (!checkpoint || v.checkpoint === checkpoint)
        && (!action || v.action === action || v.wouldBeAction === action)
        && (!agentId || v.agentId === agentId)
        && (!policyId || v.policyResults?.some(r => r.policyId === policyId))
        && (!filter || filter(v)))
      .slice(0, limit);
  }

  async get(verdictId) {
    const row = await this.getDb().getById('safety_verdicts', 'verdict_id', verdictId);
    return row?.data || null;
  }

  async _produce(verdict, { priv = inPrivateScope() } = {}) {
    if (!this.getStreaming) return;
    try {
      const engine = await this.getStreaming();
      if (engine?.produce) await engine.produce('safety.verdict', verdict.verdictId, broadcastSafe(slimVerdict(verdict), priv));
    } catch (err) {
      console.warn('[safety] Kafka produce failed:', err.message);
    }
  }

  _trace(verdict) {
    const tc = this.traceCollector;
    if (!tc) return;
    try {
      const traceId = `SAFETY-${verdict.verdictId}`;
      tc.startTrace(traceId, 'SAFETY_ENGINE', { checkpoint: verdict.checkpoint, agentId: verdict.agentId });
      for (const layer of verdict.layers) {
        tc.startSpan(traceId, `layer:${layer.name}`, { policies: layer.policies || [] });
        tc.endSpan(traceId, `layer:${layer.name}`, { latencyMs: layer.latencyMs, degraded: layer.degraded, costUsd: layer.costUsd, ...(layer.model ? { model: layer.model } : {}), ...(uncalibratedLayer(layer) ? { uncalibrated: true } : {}) });
      }
      Promise.resolve(tc.endTrace(traceId, { action: verdict.action, wouldBeAction: verdict.wouldBeAction, triggeredPolicyId: verdict.triggeredPolicyId })).catch(() => {});
    } catch (err) {
      console.warn('[safety] trace failed:', err.message);
    }
  }
}
