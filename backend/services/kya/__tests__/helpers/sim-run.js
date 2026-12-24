// backend/services/kya/__tests__/helpers/sim-run.js — plays a smoke-seed plan through the offline gateway on a virtual clock
// that runs at the plan's speed, so a test can make steps late: `late(step)` real ms before a step is built, `transit(step)`
// real ms a request is on its way.
import { planRun } from '../../simulator/plan.js';
import { simRunIdFor } from '../../simulator/ids.js';
import { runPlan } from '../../simulator/runner.js';
import { httpTransport } from '../../simulator/agent-client.js';
import { createHttpAnalyst } from '../../simulator/analyst-client.js';
import { startOfflineGateway, EVAL_ADMIN_TOKEN, EVAL_REVIEWER_TOKENS } from '../../../../evaluation/kya/replay.js';

export const ANCHOR = Date.parse('2026-12-21T12:00:00.000Z');
export async function playRun({ seed, speed = 1, minutes = 10, late = () => 0, transit = () => 0, onOutcome = undefined }) {
  const plan = planRun({ runId: simRunIdFor(seed, ANCHOR), seed, minutes, speed });
  let virtual = ANCHOR;
  let n = -1;
  const gateway = await startOfflineGateway({ clock: () => virtual });
  try {
    const http = httpTransport(gateway.origin);
    const analyst = createHttpAnalyst({ origin: gateway.origin, adminToken: EVAL_ADMIN_TOKEN, reviewerTokens: EVAL_REVIEWER_TOKENS });
    const sent = [];
    const outcomes = await runPlan({
      plan, origin: gateway.origin, toTime: (at) => ANCHOR + at / speed, analyst, principals: gateway.built.services.principals, onOutcome,
      send: (req) => { sent.push({ step: plan.steps[n], req }); virtual += transit(plan.steps[n]); return http(req); },
      clock: { now: () => virtual, until: async (ms) => { n++; virtual = Math.max(virtual, ms + late(plan.steps[n])); } }
    });
    return { plan, outcomes, sent, db: gateway.db, getDb: () => gateway.db, analyst: analyst.stats };
  } finally { await gateway.close(); }
}
