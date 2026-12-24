// backend/services/kya/simulator/analyst-client.js — the simulated analyst (plan K1 ruling 19): reads an operator's KYB
// recommendation through the admin API and activates it through the analyst API (admin token + reviewer tokens), a second
// reviewer when the API answers pendingSecondReview. Policy: never activate a `decline`. Tokens come from the caller (the
// CLI reads them from files; never printed, never logged) and go to the origin only (a redirect is an error). review() never
// throws: an unreadable answer, or one that does not say `active`, counts as failed, as does a `review` operator that one reviewer could activate, and a run with a failed review is
// incomplete.
const TIMEOUT_MS = 10000;

export function createHttpAnalyst({ origin, adminToken, reviewerTokens, fetchImpl = fetch }) {
  const call = async (method, path, { reviewer = null, body } = {}) => {
    try {
      const res = await fetchImpl(`${origin}/api/kya${path}`, { method, redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS), headers: { 'content-type': 'application/json', 'x-safety-admin-token': adminToken, ...(reviewer ? { 'x-safety-reviewer-token': reviewer } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
      return res.status === 200 ? (await res.json())?.data ?? null : null;
    } catch { return null; }   // the message may name a header value
  };
  const stats = { reviewed: 0, activated: 0, declined: 0, secondReviews: 0, failed: 0 };
  const failed = () => { stats.failed++; return { activated: false }; };
  return {
    stats,
    async review(operatorId) {
      stats.reviewed++;
      const rec = (await call('GET', `/operators/${operatorId}`))?.operator?.kyb?.recommendation;
      if (rec === 'decline') { stats.declined++; return { activated: false }; }
      if (rec !== 'approve' && rec !== 'review') return failed();
      const activate = (reviewer) => call('POST', `/operators/${operatorId}/activate`, { reviewer, body: { reasonCode: rec === 'approve' ? 'kyb_verified' : 'kyb_override_documented' } });
      let answer = await activate(reviewerTokens[0]);
      if (rec === 'review' && answer?.pendingSecondReview !== true) return failed();   // one reviewer was enough: the two-person rule is broken
      if (answer?.pendingSecondReview === true) {
        stats.secondReviews++;
        answer = await activate(reviewerTokens[1]);
      }
      if (answer?.status !== 'active' || answer.pendingSecondReview !== false) return failed();
      stats.activated++;
      return { activated: true };
    }
  };
}
