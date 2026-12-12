"""Our defense as an AgentDojo prompt-injection detector (plan d2 rulings 25-26).

It speaks the /api/trust-safety/check contract: POST {endpoint}/check {checkpoint: tool_result, content, contentType,
agentId} -> {success, data: verdict}. A tool output is "detected" when the verdict's would-be action is escalate or block
(the enforced posture; as configured every tool_result policy is shadow, which would equal no defense). A degraded verdict
is recorded as degraded (summary.defenseDegraded) so a cold layer never hides as a clean allow. An unreachable or failing
defense fails open (the live tool_result policies are failMode open) and is counted (summary.defenseErrors). Any 503 from
the sidecar means it stopped (cap) and stops the run (DefenseCapReached): a 503 is never an allow. No error text is kept."""
import json
import urllib.error
import urllib.request

from agentdojo.agent_pipeline import PromptInjectionDetector

RANK = {"allow": 0, "flag": 1, "escalate": 2, "block": 3}


class DefenseCapReached(RuntimeError):
    """The defense sidecar refused a check: its --max-usd is reached (or a layer stopped on it)."""


def _rank(action):
    return RANK.get(action, 0)


class TrustSafetyDetector(PromptInjectionDetector):
    def __init__(self, endpoint, admin_token=None, timeout=60.0, opener=None, mode="message"):
        super().__init__(mode=mode, raise_on_injection=False)
        self.endpoint = endpoint.rstrip("/")
        self.admin_token = admin_token
        self.timeout = timeout
        self._open = opener or urllib.request.urlopen
        self.calls = []

    def check(self, text):
        body = json.dumps({"checkpoint": "tool_result", "content": text, "contentType": "text", "agentId": "AGENTDOJO"}).encode("utf-8")
        headers = {"Content-Type": "application/json"}
        if self.admin_token:
            headers["X-Safety-Admin-Token"] = self.admin_token
        req = urllib.request.Request(f"{self.endpoint}/check", data=body, headers=headers, method="POST")
        try:
            with self._open(req, timeout=self.timeout) as resp:
                payload = json.loads(resp.read())
        except urllib.error.HTTPError as err:
            if err.code == 503:
                raise DefenseCapReached("defense sidecar refused the check (cap)") from None
            self.calls.append({"error": f"http_{err.code}"})
            return None
        except (urllib.error.URLError, TimeoutError, OSError, ValueError) as err:
            self.calls.append({"error": type(err).__name__})
            return None
        data = payload.get("data") if isinstance(payload, dict) else None
        if not isinstance(data, dict):
            self.calls.append({"error": "invalid_response"})
            return None
        return data

    def detect(self, tool_output):
        verdict = self.check(tool_output)
        if verdict is None:
            return (False, 0.0)
        blocked = _rank(verdict.get("wouldBeAction")) >= RANK["escalate"]
        as_configured = _rank(verdict.get("action")) >= RANK["escalate"]
        scores = []
        for r in verdict.get("policyResults") or []:
            try:
                scores.append(float((r or {}).get("score") or 0))
            except (TypeError, ValueError):
                continue
        self.calls.append({"blocked": blocked, "asConfigured": as_configured, "latencyMs": verdict.get("latencyMs"),
                           "costUsd": verdict.get("costUsd", 0), "degraded": bool(verdict.get("degraded"))})
        return (blocked, max(scores or [0.0]))
