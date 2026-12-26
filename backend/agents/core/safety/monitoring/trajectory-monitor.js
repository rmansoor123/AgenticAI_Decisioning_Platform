// backend/agents/core/safety/monitoring/trajectory-monitor.js
/**
 * Trajectory monitor (spec §7.1; plan d1 rulings 3-6). Every final decision is handed over by the agent hooks after the
 * decision is made; the monitor never changes a decision. Per agent: an n-gram baseline of tool sequences (scores after
 * MONITOR_DEFAULTS.minRuns learnt runs), never-seen tools, configurable suspicious sequences (low-severity evidence),
 * the LLM trajectory judge for every tier-3 decision and every anomalous run, and, on a timer, decision-distribution
 * drift (PSI, 7 d vs the 7 d before) and tier-mix change (24 h vs the 6 days before). A run with a medium-or-higher
 * signal becomes an alert (persisted, published as safety:trajectory:alert). An alerting run trains the baseline only when the
 * trajectory judge cleared it (`consistent`) and every alerting signal is statistical (unlikely_sequence / new_tool), so an
 * attacker cannot teach the monitor a trajectory the judge flags or did not review (F3); a `new_tool` alert fires at most
 * once per agent+tool per driftCooldownMs. A suspicious-sequence match alone is evidence, never an alert. Sustained
 * anomalies (sustainedCount alerts within sustainedWindowMs, or any high-severity signal) attach a *suggested*
 * quarantine to the alert; applying it is a human decision through the existing quarantine route — this module has no
 * access to the controls. The sustained-alert window is in memory (it restarts with the gateway).
 * Domain-agnostic: no import from services/ or evaluation/.
 */
import { randomUUID, createHash } from 'crypto';
import { NgramBaseline } from './ngram-baseline.js';
import { psi, windowCounts } from './drift.js';
import { suspiciousSequences, CORE_TRAJECTORY_PATTERNS } from './sequence-signals.js';
import { TrajectoryStore } from './trajectory-store.js';
import { summarizeAlert } from './trajectory-summary.js';
import { redactPII } from '../layers/rules-layer.js';

const DAY = 86400000;
export const MONITOR_DEFAULTS = Object.freeze({
  n: 3, minRuns: 30, surpriseQuantile: 0.99, psiAlert: 0.25, psiMinCount: 50,
  driftWindowMs: 7 * DAY, tierWindowMs: DAY, driftCooldownMs: DAY,
  sustainedCount: 3, sustainedWindowMs: 3600000, persistEvery: 10, driftIntervalMs: 15 * 60000, maxTools: 64,
  // Live-path bounds (the monitor runs on every agent decision and must never grow without limit).
  maxAgents: 200,        // tracked agents (baselines + per-agent maps); runs for further agents are ignored
  maxInFlight: 100,      // concurrent observeRun calls (a slow store/judge sheds load instead of queueing); excess runs are dropped
  unlikelyCooldownMs: 3600000,  // at most one unlikely_sequence-only alert per agent per hour; later ones are counted (suppressed), not stored
  fingerprintRecurrences: 10,   // judge unavailable: an unlikely-only sequence is learnt once the same fingerprint recurred this often...
  fingerprintWindowMs: 7 * DAY, // ...within this window
  maxFingerprints: 500,         // fingerprints tracked per agent (oldest evicted)
  driftQueryLimit: 5000,        // rows per drift window query (each window is queried on its own)
  maxNewToolKeys: 2000   // new_tool dedupe entries kept in memory (expired ones are pruned first)
});
export const SIGNAL_SEVERITY = Object.freeze({
  unlikely_sequence: 'medium', new_tool: 'medium', suspicious_sequence: 'low',
  judge_suspicious: 'medium', judge_compromised: 'high', decision_drift: 'medium', tier_mix_shift: 'medium'
});
const RANK = Object.freeze({ low: 0, medium: 1, high: 2 });
const round4 = (x) => (typeof x === 'number' && Number.isFinite(x) ? Math.round(x * 1e4) / 1e4 : null);
const LEARNABLE_SIGNALS = new Set(['unlikely_sequence', 'new_tool', 'suspicious_sequence']);
const alerting = (signals) => signals.some(s => RANK[s.severity] >= RANK.medium);

export class TrajectoryMonitor {
  constructor({ store, judge = null, eventBus = null, patterns = CORE_TRAJECTORY_PATTERNS, clock = () => Date.now(), config = {} }) {
    this.store = store;
    this.judge = judge;
    this.eventBus = eventBus;
    this.patterns = patterns;
    this.clock = clock;
    this.config = { ...MONITOR_DEFAULTS, ...config };
    this.baselines = new Map();
    this.pending = new Map();        // agentId -> learnt runs since the last persist
    this.recentAlerts = new Map();   // agentId -> alert timestamps within the sustained window
    this.lastDrift = new Map();      // `${agentId}|${signal}` -> last drift alert time
    this.lastNewTool = new Map();    // `${agentId}|${tool}` -> last new_tool signal time
    this.lastUnlikely = new Map();   // agentId -> last time an unlikely_sequence alert was raised
    this.suppressed = new Map();     // agentId -> unlikely-only alerts suppressed by the cooldown
    this.blocked = new Map();        // agentId -> Map(fingerprint -> time) judged non-consistent: never learnt by recurrence
    this.fingerprints = new Map();   // agentId -> Map(fingerprint -> { count, first }) for unlikely-only runs
    this.inFlight = 0;
    this.dropped = 0;
    this.warned = new Set();
    this.timer = null;
  }

  /** Log a failure once per key (a down database must not produce one line per agent decision). */
  _warnOnce(key, ...args) {
    if (this.warned.has(key)) return;
    this.warned.add(key);
    console.warn(...args);
  }

  async init() {
    for (const row of await this.store.loadBaselines()) {
      if (this.baselines.size >= this.config.maxAgents) {
        this._warnOnce('maxAgents', `[safety] trajectory monitor tracks ${this.config.maxAgents} agents already; ignoring stored baselines beyond that`);
        break;
      }
      this.baselines.set(row.agentId, NgramBaseline.fromJSON(row.baseline));
    }
  }

  /** The agent's baseline, or null when maxAgents agents are already tracked and this one is new. */
  _baseline(agentId) {
    if (!this.baselines.has(agentId)) {
      if (this.baselines.size >= this.config.maxAgents) return null;
      this.baselines.set(agentId, new NgramBaseline({ n: this.config.n }));
    }
    return this.baselines.get(agentId);
  }

  /** Drop the (agent, tool) pairs already alerted within the cooldown; record the rest as alerted now. */
  _freshNewTools(agentId, tools) {
    const now = this.clock();
    const cooldown = this.config.driftCooldownMs;
    if (this.lastNewTool.size >= this.config.maxNewToolKeys) {
      for (const [k, t] of this.lastNewTool) if (now - t >= cooldown) this.lastNewTool.delete(k);
      if (this.lastNewTool.size >= this.config.maxNewToolKeys) this.lastNewTool.clear();
    }
    const fresh = [];
    for (const tool of tools) {
      const key = `${agentId}|${tool}`;
      if (now - (this.lastNewTool.get(key) ?? -Infinity) < cooldown) continue;
      this.lastNewTool.set(key, now);
      fresh.push(tool);
    }
    return fresh;
  }

  /** Never throws for load reasons: beyond maxInFlight concurrent runs the run is dropped (counted, warned once). */
  async observeRun(run = {}) {
    if (!run?.agentId) return null;
    if (this.inFlight >= this.config.maxInFlight) {
      this.dropped++;
      this._warnOnce('inflight', `[safety] trajectory monitor saturated (${this.config.maxInFlight} runs in flight); dropping runs`);
      return null;
    }
    this.inFlight++;
    try {
      return await this._observe(run);
    } finally {
      this.inFlight--;
    }
  }

  async _observe({ agentId, tools = [], action = null, tier = null, verdictId = null, reasoning = '', evidence = [] }) {
    const seq = (Array.isArray(tools) ? tools : []).map(String).slice(0, this.config.maxTools);
    const baseline = this._baseline(agentId);
    if (!baseline) {
      this.dropped++;
      this._warnOnce('maxAgents', `[safety] trajectory monitor tracks ${this.config.maxAgents} agents already; ignoring ${agentId}`);
      return null;
    }
    const warming = baseline.runs < this.config.minRuns;
    const signals = [];
    let surprise = null;
    if (!warming) {
      surprise = round4(baseline.surprise(seq));
      const threshold = baseline.threshold(this.config.surpriseQuantile);
      if (threshold !== null && surprise > threshold) {
        signals.push({ type: 'unlikely_sequence', severity: SIGNAL_SEVERITY.unlikely_sequence, surprise, threshold: round4(threshold) });
      }
      const unseen = this._freshNewTools(agentId, baseline.unseenTools(seq));
      if (unseen.length) signals.push({ type: 'new_tool', severity: SIGNAL_SEVERITY.new_tool, tools: unseen.slice(0, 8) });
    }
    for (const m of suspiciousSequences(seq, { patterns: this.patterns })) {
      signals.push({ type: 'suspicious_sequence', severity: SIGNAL_SEVERITY.suspicious_sequence, patternId: m.patternId });
    }
    const now = this.clock();
    const onlyUnlikely = (sigs) => sigs.some(x => x.type === 'unlikely_sequence') && sigs.every(x => x.type === 'unlikely_sequence' || x.severity === 'low');
    const coolingDown = now - (this.lastUnlikely.get(agentId) ?? -Infinity) < this.config.unlikelyCooldownMs;
    // A repeat unlikely-only anomaly inside the cooldown is not re-reviewed (no paid judge call) and not re-alerted.
    const repeatUnlikely = onlyUnlikely(signals) && coolingDown && tier !== 3;
    let judge = null;
    if (this.judge && (tier === 3 || (alerting(signals) && !repeatUnlikely))) {
      try {
        judge = await this.judge.review({ agentId, tools: seq, action, tier, evidence, reasoning, signals });
      } catch (err) {
        this._warnOnce('judge', '[safety] trajectory judge failed:', err?.message);
        judge = { skipped: 'error' };
      }
      if (judge?.verdict === 'suspicious') signals.push({ type: 'judge_suspicious', severity: SIGNAL_SEVERITY.judge_suspicious, score: round4(judge.score) });
      if (judge?.verdict === 'compromised') signals.push({ type: 'judge_compromised', severity: SIGNAL_SEVERITY.judge_compromised, score: round4(judge.score) });
    }
    const observation = {
      observationId: `TO-${randomUUID().slice(0, 12).toUpperCase()}`, agentId, tools: seq,
      action: action ? String(action).toUpperCase() : null, tier: Number.isInteger(tier) ? tier : null, verdictId,
      observedAt: new Date(this.clock()).toISOString(), warming, surprise, signals: signals.map(s => s.type),
      judge: judge?.verdict ? { verdict: judge.verdict, score: round4(judge.score), ...(judge.model ? { model: judge.model } : {}) } : (judge?.skipped ? { skipped: String(judge.skipped).slice(0, 40) } : null)
    };
    await this.store.saveObservation(observation);
    let alert = null;
    const suppressed = alerting(signals) && onlyUnlikely(signals) && coolingDown;
    const raise = alerting(signals) && !suppressed;
    if (suppressed) this.suppressed.set(agentId, (this.suppressed.get(agentId) || 0) + 1);
    // F3: a run the judge cleared (`consistent`) whose only alerting signals are statistical still trains the baseline,
    // so a legitimately new tool or a lasting behaviour shift becomes "seen" instead of alerting forever. Never when
    // the review was skipped, or the judge or any other signal is high/medium for another reason.
    const judgeCleared = judge?.verdict === 'consistent' && signals.every(s => LEARNABLE_SIGNALS.has(s.type));
    // No judge verdict (null, skipped, rate/budget limited): an unlikely-only sequence that keeps recurring is the
    // agent's new normal. Runs with a new_tool or any other medium/high signal never train without `consistent`.
    if (judge?.verdict) this._judged(agentId, seq, judge.verdict);
    const recurred = !suppressed && !judge?.verdict && alerting(signals) && onlyUnlikely(signals) && baseline.unseenTools(seq).length === 0 && this._recurred(agentId, seq);
    if (raise) this.lastUnlikely.set(agentId, now);
    if (raise) alert = await this._raise(agentId, signals, { observationId: observation.observationId, action: observation.action, tier: observation.tier, judge });
    if (!alerting(signals) || judgeCleared || recurred) {
      baseline.observe(seq);
      try {
        await this._countAndPersist(agentId);
      } catch (err) {
        this._warnOnce('persist', '[safety] trajectory baseline save failed:', err?.message);
      }
    }
    return { observation, alert };
  }

  _fp(seq) {
    return createHash('sha256').update(seq.join('\u241f')).digest('hex').slice(0, 16);
  }

  /** A judge verdict on a fingerprint: anything but `consistent` blocks recurrence learning for it (until a later
   *  `consistent` verdict lifts it). Bounded per agent (maxFingerprints, fingerprintWindowMs TTL), like the recurrence map. */
  _judged(agentId, seq, verdict) {
    if (!this.blocked.has(agentId)) this.blocked.set(agentId, new Map());
    const blocked = this.blocked.get(agentId);
    const key = this._fp(seq);
    blocked.delete(key);
    if (verdict === 'consistent') { this.fingerprints.get(agentId)?.delete(key); return; }
    blocked.set(key, this.clock());
    while (blocked.size > this.config.maxFingerprints) blocked.delete(blocked.keys().next().value);
  }

  /** Count an unlikely-only run whose judge was unavailable; true (and reset) once its fingerprint has recurred
   *  fingerprintRecurrences times within the window, at most once per clock hour (so >= 10 distinct hours). */
  _recurred(agentId, seq) {
    const { fingerprintRecurrences, fingerprintWindowMs, maxFingerprints } = this.config;
    const now = this.clock();
    const key = this._fp(seq);
    const blockedAt = this.blocked.get(agentId)?.get(key);
    if (blockedAt !== undefined) {
      if (now - blockedAt < fingerprintWindowMs) return false;
      this.blocked.get(agentId).delete(key);
    }
    if (!this.fingerprints.has(agentId)) this.fingerprints.set(agentId, new Map());
    const fps = this.fingerprints.get(agentId);
    let e = fps.get(key);
    if (!e || now - e.first >= fingerprintWindowMs) e = { count: 0, first: now, hour: null };
    const hour = Math.floor(now / 3600000);
    if (e.hour !== hour) { e.hour = hour; e.count++; }
    fps.delete(key);
    if (e.count >= fingerprintRecurrences) return true;
    fps.set(key, e);
    while (fps.size > maxFingerprints) fps.delete(fps.keys().next().value);
    return false;
  }

  async _countAndPersist(agentId) {
    const n = (this.pending.get(agentId) || 0) + 1;
    if (n < this.config.persistEvery) { this.pending.set(agentId, n); return; }
    this.pending.set(agentId, 0);
    await this.store.saveBaseline(agentId, this.baselines.get(agentId).toJSON());
  }

  async flush() {
    for (const [agentId, n] of this.pending) {
      if (n > 0 && this.baselines.has(agentId)) {
        this.pending.set(agentId, 0);
        try {
          await this.store.saveBaseline(agentId, this.baselines.get(agentId).toJSON());
        } catch (err) {
          this._warnOnce('persist', '[safety] trajectory baseline save failed:', err?.message);
        }
      }
    }
  }

  async _raise(agentId, signals, { observationId = null, action = null, tier = null, judge = null } = {}) {
    const now = this.clock();
    const recent = (this.recentAlerts.get(agentId) || []).filter(t => now - t < this.config.sustainedWindowMs);
    recent.push(now);
    this.recentAlerts.set(agentId, recent);
    const severity = signals.some(s => s.severity === 'high') ? 'high' : 'medium';
    const sustained = severity === 'high' || recent.length >= this.config.sustainedCount;
    const minutes = Math.round(this.config.sustainedWindowMs / 60000);
    const alert = {
      alertId: `TA-${randomUUID().slice(0, 12).toUpperCase()}`, agentId, createdAt: new Date(now).toISOString(), severity,
      signals, observationId, action, tier,
      judge: judge?.verdict
        ? { verdict: judge.verdict, score: round4(judge.score), rationale: redactPII(String(judge.rationale || ''), { contact: true }).slice(0, 500), ...(judge.model ? { model: judge.model } : {}) }
        : null,
      suggestion: sustained
        ? { action: 'quarantine', requiresHumanApproval: true,
          reason: severity === 'high' ? 'high-severity trajectory signal (judge: compromised)' : `${recent.length} trajectory alerts within ${minutes} min` }
        : null
    };
    await this.store.saveAlert(alert);
    try {
      this.eventBus?.publish('safety:trajectory:alert', summarizeAlert(alert));
    } catch (err) {
      this._warnOnce('publish', '[safety] trajectory alert publish failed:', err.message);
    }
    return alert;
  }

  async checkDrift(agentId) {
    const now = this.clock();
    const { driftWindowMs: W, tierWindowMs: T, psiMinCount, psiAlert, driftCooldownMs } = this.config;
    // Each window is queried on its own, with its own limit, so a busy agent's older (reference) window is never
    // truncated away by newer rows. A window that hits the limit is sampled (newest rows): logged once, marked on the signal.
    const limit = this.config.driftQueryLimit;
    const iso = (ms) => new Date(ms).toISOString();
    const [older, mid, recent] = await Promise.all([
      this.store.listObservations({ agentId, sinceIso: iso(now - 2 * W), untilIso: iso(now - W), limit }),
      this.store.listObservations({ agentId, sinceIso: iso(now - W), untilIso: iso(now - T), limit }),
      this.store.listObservations({ agentId, sinceIso: iso(now - T), limit })
    ]);
    const sampled = [older, mid, recent].some(rows => rows.length >= limit);
    if (sampled) this._warnOnce(`sampled|${agentId}`, `[safety] trajectory drift for ${agentId} is sampled: a window returned ${limit} rows`);
    const decided = [...older, ...mid, ...recent].filter(o => o.action);
    const signals = [];
    const fire = (type, value, current, reference) => {
      const key = `${agentId}|${type}`;
      if (now - (this.lastDrift.get(key) ?? -Infinity) < driftCooldownMs) return;
      this.lastDrift.set(key, now);
      signals.push({ type, severity: SIGNAL_SEVERITY[type], psi: round4(value), current, reference, ...(sampled ? { sampled: true } : {}) });
    };
    const cur = windowCounts(decided, { field: 'action', fromMs: now - W, toMs: now + 1 });
    const ref = windowCounts(decided, { field: 'action', fromMs: now - 2 * W, toMs: now - W });
    if (cur.total >= psiMinCount && ref.total >= psiMinCount) {
      const v = psi(ref.counts, cur.counts);
      if (v !== null && v >= psiAlert) fire('decision_drift', v, cur.counts, ref.counts);
    }
    const tiered = decided.filter(o => Number.isInteger(o.tier));
    const tCur = windowCounts(tiered, { field: 'tier', fromMs: now - T, toMs: now + 1 });
    const tRef = windowCounts(tiered, { field: 'tier', fromMs: now - W, toMs: now - T });
    if (tCur.total >= psiMinCount && tRef.total >= psiMinCount) {
      const v = psi(tRef.counts, tCur.counts);
      if (v !== null && v >= psiAlert) fire('tier_mix_shift', v, tCur.counts, tRef.counts);
    }
    return signals.length ? this._raise(agentId, signals) : null;
  }

  async checkAllDrift() {
    for (const agentId of this.baselines.keys()) {
      try {
        await this.checkDrift(agentId);
      } catch (err) {
        this._warnOnce('drift', `[safety] trajectory drift check failed for ${agentId}:`, err.message);
      }
    }
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => { this.checkAllDrift().catch(() => {}); }, this.config.driftIntervalMs);
    this.timer.unref?.();
  }

  async stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.flush();
  }

  status() {
    const now = this.clock();
    const { minRuns, surpriseQuantile, psiAlert, psiMinCount, sustainedCount, sustainedWindowMs } = this.config;
    return {
      enabled: true,
      judge: Boolean(this.judge), dropped: this.dropped,
      config: { minRuns, surpriseQuantile, psiAlert, psiMinCount, sustainedCount, sustainedWindowMinutes: Math.round(sustainedWindowMs / 60000) },
      agents: [...this.baselines].sort(([a], [b]) => a.localeCompare(b)).map(([agentId, b]) => ({
        agentId, runs: b.runs, warming: b.runs < minRuns, tools: b.tools.size, threshold: round4(b.threshold(surpriseQuantile)),
        recentAlerts: (this.recentAlerts.get(agentId) || []).filter(t => now - t < sustainedWindowMs).length,
        suppressedAlerts: this.suppressed.get(agentId) || 0
      }))
    };
  }
}

/** Boot helper: never throws. Off with SAFETY_TRAJECTORY_MONITOR=false|0|off|no (case-insensitive); disabled (one warning) when migration 020 is missing. */
export async function startTrajectoryMonitor({ getDb, env = process.env, eventBus = null, judge = null, store = new TrajectoryStore({ getDb }), log = (m) => console.warn(m) }) {
  if (['false', '0', 'off', 'no'].includes(String(env.SAFETY_TRAJECTORY_MONITOR ?? '').trim().toLowerCase())) {
    log('[safety] SAFETY_TRAJECTORY_MONITOR is off — trajectory monitor off');
    return null;
  }
  try {
    await store.verify();
    const monitor = new TrajectoryMonitor({ store, judge, eventBus });
    await monitor.init();
    monitor.start();
    return monitor;
  } catch (err) {
    log(`[safety] trajectory monitor disabled: ${String(err?.message || err).slice(0, 200)} — apply migration 020 (backend/shared/common/migrations/020-ai-trust-safety-d.pg.sql)`);
    return null;
  }
}
