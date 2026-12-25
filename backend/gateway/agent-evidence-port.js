// backend/gateway/agent-evidence-port.js
/** What Payments' disputes ask KYA about a purchase made by an agent (plan K4 Task 4). The gateway joins the two domains; this module
 *  imports neither. While KYA is off or still starting it throws: "nothing to say" would be stored for good as a dispute without agent
 *  evidence, but a failure is tried again. */
export function createAgentEvidencePort({ getRuntime }) {
  return async (input) => {
    const evidence = getRuntime()?.liability?.evidence;
    if (!evidence) throw Object.assign(new Error('kya_unavailable'), { code: 'kya_unavailable' });
    return evidence.forRepresentment(input);
  };
}
