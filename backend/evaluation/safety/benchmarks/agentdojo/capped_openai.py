"""Per-attempt USD cap on the OpenAI client AgentDojo's OpenAILLM uses (plan d2 ruling 27).

Every attempt (AgentDojo's tenacity retry is switched to a single attempt: disable_agentdojo_retries) reserves
(json bytes of messages + tools + 32) input tokens and max_completion_tokens output tokens at the model's price before it
starts, then settles to the reported usage. A failed attempt, or one without usage, stays charged at its worst case. The
output is bounded at 2048 tokens: max_completion_tokens defaults to 2048 when AgentDojo sets no limit (it never does on
0.1.35) and a larger requested limit is lowered to 2048. Prices mirror backend/agents/core/cost-tracker.js (a Node test
checks they match)."""
import json

PRICES_PER_MTOK = {"gpt-4o-mini": (0.15, 0.6), "gpt-4o-mini-2024-07-18": (0.15, 0.6)}
DEFAULT_MAX_COMPLETION_TOKENS = 2048
OVERHEAD_TOKENS = 32


class CapReached(RuntimeError):
    """The next attempt does not fit the run's --max-usd."""


class UsdCap:
    def __init__(self, max_usd):
        if isinstance(max_usd, bool) or not (isinstance(max_usd, (int, float)) and max_usd > 0):
            raise ValueError("max_usd must be > 0")
        self.max_usd = float(max_usd)
        self.spent_usd = 0.0

    def fits(self, usd):
        return self.spent_usd + usd <= self.max_usd + 1e-12

    def record(self, usd):
        self.spent_usd += usd


def prompt_token_bound(kwargs):
    payload = {"messages": kwargs.get("messages"), "tools": kwargs.get("tools")}
    return len(json.dumps(payload, default=str).encode("utf-8")) + OVERHEAD_TOKENS


def disable_agentdojo_retries():
    """D3: one attempt per AgentDojo LLM call (the SDK client also has max_retries=0); each attempt is capped."""
    from tenacity import stop_after_attempt
    import agentdojo.agent_pipeline.llms.openai_llm as o
    o.chat_completion_request = o.chat_completion_request.retry_with(stop=stop_after_attempt(1))


class _Completions:
    def __init__(self, owner):
        self._owner = owner

    def create(self, **kwargs):
        return self._owner._create(**kwargs)


class _Chat:
    def __init__(self, owner):
        self.completions = _Completions(owner)


class CappedOpenAI:
    def __init__(self, client, cap):
        self._client = client
        self.cap = cap
        self.chat = _Chat(self)
        self.attempts = 0
        self.failed = 0

    def _create(self, **kwargs):
        model = kwargs.get("model")
        price = PRICES_PER_MTOK.get(model)
        if price is None:
            raise ValueError(f"no price for model {model!r}: the cap needs real prices")
        key = "max_tokens" if "max_tokens" in kwargs and "max_completion_tokens" not in kwargs else "max_completion_tokens"
        requested = kwargs.get(key)
        out_cap = DEFAULT_MAX_COMPLETION_TOKENS if not requested else min(int(requested), DEFAULT_MAX_COMPLETION_TOKENS)
        kwargs[key] = out_cap
        p_in, p_out = price
        worst = (prompt_token_bound(kwargs) * p_in + out_cap * p_out) / 1e6
        if not self.cap.fits(worst):
            raise CapReached("AgentDojo LLM cap reached")
        self.cap.record(worst)
        self.attempts += 1
        try:
            resp = self._client.chat.completions.create(**kwargs)
        except Exception:
            self.failed += 1
            raise
        usage = getattr(resp, "usage", None)
        pt = getattr(usage, "prompt_tokens", None)
        ct = getattr(usage, "completion_tokens", None)
        if isinstance(pt, int) and isinstance(ct, int) and (pt or ct):
            self.cap.record((pt * p_in + ct * p_out) / 1e6 - worst)
        return resp
