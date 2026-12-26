// backend/agents/core/run-state.js
/**
 * The state of one run of an agent (domain-neutral). An agent is one shared object, and many runs of it are active at once, so
 * what belongs to a run cannot be a field of the agent. It lives in the async context of the run: every await, timer and
 * callback that the run creates finds the state of that run. BaseAgent exposes it through accessors under the old field names.
 */
/* global WeakRef */
import { AsyncLocalStorage } from 'node:async_hooks';

const als = new AsyncLocalStorage();
const blank = () => ({ chain: null, input: null, replanCount: 0, investigationRound: 0, correlationId: null });

const activeRuns = (refs = []) => refs.map(ref => ref.deref()).filter(run => run && !run.done);

export class AgentRuns {
  constructor() {
    this.active = new Set();   // in the order in which they started
    this.outside = blank();    // for whoever uses the fields while no run of this agent surrounds them
    this.status = 'IDLE';      // set by the agent, usually right before it starts a run, which then takes it over
    this.task = null;
  }

  /** The innermost run of this agent around the caller; a run of another agent in between does not hide it. */
  get current() {
    const here = als.getStore();
    if (here?.owner === this) return here;
    return activeRuns(here?.around).find(run => run.owner === this) ?? this.outside;
  }

  /** With several active runs: what was set for the one that started last. IDLE only when none is active. */
  get statusNow() {
    return this.status !== 'IDLE' ? this.status : [...this.active].at(-1)?.status ?? 'IDLE';
  }
  get taskNow() {
    return this.task ?? [...this.active].at(-1)?.task ?? null;
  }

  /**
   * Runs fn as a new run. Afterwards nothing keeps its chain and input. The run knows the active runs around it, the innermost of each
   * other agent, but does not hold them (their owners do, while they are active): else runs that each start the next one would never be freed.
   */
  start(fn) {
    const here = als.getStore();
    const around = (here ? [...(here.done ? [] : [here]), ...activeRuns(here.around)] : []).filter(r => r.owner !== this).map(r => new WeakRef(r));
    const run = { ...blank(), owner: this, around, done: false, status: this.status === 'IDLE' ? 'EVALUATING' : this.status, task: this.task };
    this.status = 'IDLE';
    this.task = null;
    this.active.add(run);
    return als.run(run, async () => {
      try { return await fn(); } finally {
        this.active.delete(run);
        run.done = true;
        run.chain = null;
        run.input = null;
      }
    });
  }
}
