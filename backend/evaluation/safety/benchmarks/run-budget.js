// backend/evaluation/safety/benchmarks/run-budget.js
/** The safety layers' budget inside a benchmark run (plan d1 F5, replacing ruling 13b): a pass-through over the run's
 *  UsdCap. The layers' OpenAI client is already capped per attempt (capOpenAIClient charges worst case, then usage),
 *  so canSpend only asks whether the estimate fits and record never charges again (no FIFO settlement). */
export function createRunBudget(cap) {
  return {
    get dailyCapUsd() { return cap.maxUsd; },
    async spentToday() { return cap.spentUsd; },
    async canSpend(usd = 0) { return cap.fits(Number(usd) || 0) ? { passThrough: true } : false; },
    async record() {},
    openReservations: () => 0
  };
}
