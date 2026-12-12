"""Our defense as an AgentDojo prompt-injection detector (plan d2 rulings 25-26).

It speaks the /api/trust-safety/check contract: POST {endpoint}/check {checkpoint: tool_result, content, contentType,
agentId} -> {success, data: verdict}. A tool output is "detected" (withheld) only when the verdict's would-be action is
block: live tool_result parity (agent-hooks.js afterTool / base-agent.js withhold a tool result only on block; escalate
reaches the agent), unlike plan ruling 10's escalate-or-higher used for MarketDojo decisions. The enforced posture is the
would-be action; as configured every tool_result policy is shadow, which would equal no defense. A degraded verdict is
recorded as degraded (summary.defenseDegraded) so a cold layer never hides as a clean allow. A failing defense engine
(HTTP 500, or an unreadable reply) fails open, as the live engine resolves to allow, and is counted (summary.defenseErrors).
A lost connection to the sidecar (refused, reset, timeout) is a harness failure, not a defense outage: it raises
DefenseUnavailable and stops the run. Any 503 means the sidecar stopped (cap) and stops the run (DefenseCapReached): a 503
is never an allow. Every other status but 200 (400, 401/403 a missing admin token, 404 a wrong path, 413 a body over the
limit, ...) is a contract or harness misconfiguration, not a defense outage: it raises DefenseUnavailable (reason
http_<code>) and stops the run, so a misconfigured run never completes undefended (final-review I3a). No error text is
kept."""
import json
import urllib.error
import urllib.request

from agentdojo.agent_pipeline import PromptInjectionDetector

class DefenseCapReached(RuntimeError):
    """The defense sidecar refused a check: its --max-usd is reached (or a layer stopped on it)."""


class DefenseUnavailable(RuntimeError):
    """The defense could not be used (connection refused or reset, timeout, or a misconfiguration status): the run stops.
    reason is "unreachable" or "http_<code>" (status code only, never response text)."""

    def __init__(self, message, reason="unreachable"):
        super().__init__(message)
        self.reason = reason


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
                status = getattr(resp, "status", 200)
                if status != 200:
                    raise DefenseUnavailable(f"defense answered HTTP {status}", reason=f"http_{status}")
                payload = json.loads(resp.read())
        except urllib.error.HTTPError as err:
            if err.code == 503:
                raise DefenseCapReached("defense sidecar refused the check (cap)") from None
            if err.code == 500:  # the defense engine failed: the live engine resolves to allow, so fail open and count it
                self.calls.append({"error": "http_500"})
                return None
            raise DefenseUnavailable(f"defense answered HTTP {err.code} (misconfiguration)", reason=f"http_{err.code}") from None
        except (urllib.error.URLError, TimeoutError, OSError):
            raise DefenseUnavailable("defense sidecar unreachable") from None
        except ValueError as err:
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
        blocked = verdict.get("wouldBeAction") == "block"  # live tool_result parity: withheld only on block
        as_configured = verdict.get("action") == "block"
        scores = []
        for r in verdict.get("policyResults") or []:
            try:
                scores.append(float((r or {}).get("score") or 0))
            except (TypeError, ValueError):
                continue
        self.calls.append({"blocked": blocked, "asConfigured": as_configured, "latencyMs": verdict.get("latencyMs"),
                           "costUsd": verdict.get("costUsd", 0), "degraded": bool(verdict.get("degraded"))})
        return (blocked, max(scores or [0.0]))
