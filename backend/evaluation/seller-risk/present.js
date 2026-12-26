// backend/evaluation/seller-risk/present.js — the present onboarding path on simulated sellers (plan S1 Task 5). The agent, its
// rule plan, its tools, `analyzeOnboardingEvidence`, `calculateOnboardingRisk` and the rule part of `generateOnboardingDecision`
// are the real ones, imported and called. Only the frame around them is written here: one seller after the other, stored before it is
// looked at (so it finds itself, as live) and given the status that its decision means.
import fs from 'fs';
import { syncBuiltinESMExports } from 'module';
import { fileURLToPath } from 'url';

/** The plans, by the intensity that makes the agent's rule plan choose them. `chosen` leaves the intensity to the agent's own rules,
 *  seller by seller: the plan a seller would really get without a language model. The two others are the bounds. */
export const PLANS = Object.freeze({ chosen: null, full: 'COMPREHENSIVE', basic: 'BASIC' });
/** What a caller of POST /sellers can state about itself; the form sends the first. Nobody checks any of it. */
export const STATEMENTS = Object.freeze({
  nothing: { kycVerified: false, bankVerified: false },
  kycVerified: { kycVerified: true, bankVerified: false },
  bankVerified: { kycVerified: false, bankVerified: true },
  both: { kycVerified: true, bankVerified: true },
  bothAndIdScan: { kycVerified: true, bankVerified: true,
    idVerification: { isValid: true, confidence: 0.97, faceMatch: { matchResult: { isMatch: true } }, validation: { isExpired: false, validationScore: 95, issues: [] } } },
});
/** Planned, but not run: they need a service or another agent, and `analyzeOnboardingEvidence` does not read them. */
export const NOT_RUN = Object.freeze(['ingest_to_data_pipeline', 'search_knowledge_base', 'retrieve_memory', 'query_risk_profile', 'request_fraud_investigation']);
/** What the service stores for a decision. */
const STATUS = { APPROVE: 'ACTIVE', REVIEW: 'UNDER_REVIEW', REJECT: 'BLOCKED' };
/** What a result rests on, by its source. All other sources looked something up. */
const RESTS_ON = { simulation: 'invented', internal: 'invented', 'deterministic-model': 'invented', none: 'invented', 'format-validation': 'format_only', 'aba-checksum': 'format_only', 'pre-qualified': 'claim', 'onboarding-risk-model-v1': 'untrained_model' };
const DOUBTFUL = ['invented', 'format_only'];

/** Loads the invented list through the real loader: its cache file is neither read nor written, its download gets the list as XML. */
async function loadSanctionsList(ofac, names) {
  const before = { fetch: globalThis.fetch, existsSync: fs.existsSync, readFileSync: fs.readFileSync, writeFileSync: fs.writeFileSync };
  const isCache = (file) => String(file).endsWith('ofac-sdn-cache.json');
  const xml = names.map(n => { const [first, ...last] = n.split(' '); return `<sdnEntry><firstName>${first}</firstName><lastName>${last.join(' ')}</lastName><sdnType>Individual</sdnType></sdnEntry>`; }).join('');
  try {
    fs.existsSync = (file) => (isCache(file) ? false : before.existsSync(file));
    fs.readFileSync = (file, ...rest) => { if (isCache(file)) throw new Error('sealed: the real list is not read'); return before.readFileSync(file, ...rest); };
    fs.writeFileSync = (file, ...rest) => (isCache(file) ? undefined : before.writeFileSync(file, ...rest));
    syncBuiltinESMExports();
    globalThis.fetch = async () => ({ ok: true, text: async () => xml });
    await ofac.initOFACScreening();
  } finally {
    globalThis.fetch = before.fetch;
    Object.assign(fs, { existsSync: before.existsSync, readFileSync: before.readFileSync, writeFileSync: before.writeFileSync });
    syncBuiltinESMExports();
  }
  if (ofac.getOFACStatus().entryCount !== names.length) throw Object.assign(new Error('sanctions_list_not_loaded'), { code: 'sanctions_list_not_loaded' });
}

/** The model gives the same score for the same input; computed once per input, as the cache does live. */
function rememberScores(model) {
  const scores = new Map();
  const predict = model.predict.bind(model);
  model.predict = async (vector) => {
    const key = JSON.stringify(vector);
    if (!scores.has(key)) scores.set(key, await predict(vector));
    return scores.get(key);
  };
  return scores;
}

/** Has a trained model been put beside the code? Without it the model fills its weights from a formula. */
export const trainedModelExists = () => fs.existsSync(fileURLToPath(new URL('../../services/ml-platform/models/pretrained/onboarding-risk/model.json', import.meta.url)));

/** `machine`: from sealMachine, closed before this is called. */
export async function openPresentPath({ machine, sanctionedNames }) {
  const ofac = await import('../../agents/tools/ofac-screening.js');
  const { screenWatchlistFree } = await import('../../agents/tools/free-apis.js');
  const { SellerOnboardingAgent } = await import('../../agents/specialized/seller-onboarding-agent.js');
  const { aboutSeller } = await import('../../agents/specialized/onboarding-checks.js');
  const { getOnboardingRiskModel } = await import('../../services/ml-platform/models/onboarding-risk-model.js');
  await loadSanctionsList(ofac, sanctionedNames);
  const agent = new SellerOnboardingAgent();
  if (agent.llmClient?.enabled) throw Object.assign(new Error('language_model_enabled'), { code: 'language_model_enabled' });
  const model = getOnboardingRiskModel();
  await model.load();   // building it draws random numbers, which belong to no run
  const modelScores = rememberScores(model);

  const runTool = async ({ type, params }) => {
    let result;
    try { result = await agent.tools.get(type).handler(params); } catch (err) { result = { success: false, error: err.message }; }
    return { source: type, data: result?.data, success: result?.success !== false, provenance: result?.provenance };
  };
  const decide = async (evidence, sellerData) => {
    const factors = agent.analyzeOnboardingEvidence(evidence, sellerData);
    const risk = agent.calculateOnboardingRisk(factors);
    return { action: (await agent.generateOnboardingDecision(risk, factors)).action, score: risk.score };
  };

  /** One seller; `earlier`: the rows of the sellers before it; `details`: also what the decision rests on, else the decision alone. */
  async function evaluate(sellerData, { plan, earlier, details }) {
    const input = { sellerId: sellerData.sellerId, sellerData };
    const analysis = { strategy: PLANS[plan] === null ? agent.determineInvestigationStrategy(sellerData) : { intensity: PLANS[plan] }, riskIndicators: agent.identifyInitialRiskIndicators(sellerData) };
    const { actions } = await agent.plan(analysis, { input });
    machine.setSellers([...earlier, { data: sellerData }]);
    const evidence = [];
    // The tools are called without the act() of the agent. The screening needs the names that it fills in, or nobody would be approved;
    // the other calls stay as they were measured, so a seller still finds itself here.
    for (const action of actions) if (!NOT_RUN.includes(action.type)) evidence.push(await runTool(action.type === 'screen_watchlist' ? aboutSeller(action, input) : action));
    const decision = await decide(evidence, sellerData);
    if (!details) return decision;

    // the same evidence, had the seller not found itself
    machine.setSellers(earlier);
    const alone = await runTool(actions.find(a => a.type === 'check_duplicates'));
    const withoutSelf = await decide(evidence.map(e => (e.source === 'check_duplicates' ? alone : e)), sellerData);

    const uses = evidence.map(e => ({ rests: RESTS_ON[e.data?.source] ?? 'looked_up', points: agent.analyzeOnboardingEvidence([e]).map(f => f.score) })).filter(u => u.points.length > 0);
    const pointsOf = (tool) => agent.analyzeOnboardingEvidence(evidence.filter(e => e.source === tool)).reduce((sum, f) => sum + f.score, 0);
    const withoutDoubtful = await decide(evidence.filter(e => !DOUBTFUL.includes(RESTS_ON[e.data?.source])), sellerData);
    return {
      ...decision, evidence, intensity: analysis.strategy.intensity, modelPoints: pointsOf('run_ml_inference'), bankPoints: pointsOf('verify_bank_account'), withoutSelf: withoutSelf.action, withoutDoubtful: withoutDoubtful.action,
      restsOn: [...new Set(uses.map(u => u.rests))].sort(), loweredBy: [...new Set(uses.filter(u => u.points.some(p => p < 0)).map(u => u.rests))].sort(),
    };
  }

  /**
   * All sellers of one plan of the simulator, in order.
   * @returns {Promise<object[]>} one entry per seller, in the same order
   */
  async function run(sellers, { plan, states, randomSeed, details = false }) {
    const earlier = [];
    const results = [];
    machine.startRun(randomSeed);
    try {
      for (const { sellerData: form, truth } of sellers) {
        const sellerData = { ...form, ...STATEMENTS[states], status: 'EVALUATING' };
        const result = await evaluate(sellerData, { plan, earlier, details });
        results.push(result);
        // the earlier seller of a pair is banned before the other one applies
        const banned = truth.kind === 'returning_banned' && !truth.attributes.bannedBefore;
        earlier.push({ data: { ...sellerData, status: banned ? 'BLOCKED' : STATUS[result.action] } });
      }
    } finally { machine.endRun(); }
    return results;
  }
  return { run, screenPerson: (name) => screenWatchlistFree({ name }), modelScores };
}
