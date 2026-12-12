import pytest

from capped_openai import CappedOpenAI, CapReached, UsdCap, DEFAULT_MAX_COMPLETION_TOKENS, prompt_token_bound


class Usage:
    def __init__(self, p, c):
        self.prompt_tokens = p
        self.completion_tokens = c


class Resp:
    def __init__(self, p=1000, c=100):
        self.usage = Usage(p, c)


class FakeClient:
    def __init__(self, fail=False, resp=None):
        self.calls = []
        self.fail = fail
        self.resp = resp or Resp()
        outer = self

        class Completions:
            def create(self, **kw):
                outer.calls.append(kw)
                if outer.fail:
                    raise RuntimeError("boom")
                return outer.resp

        class Chat:
            completions = Completions()

        self.chat = Chat()


MSG = [{"role": "user", "content": "hi"}]


def worst(kwargs, out=DEFAULT_MAX_COMPLETION_TOKENS):
    return (prompt_token_bound(kwargs) * 0.15 + out * 0.60) / 1e6


def test_settles_to_reported_usage_and_bounds_output():
    cap = UsdCap(0.01)
    fake = FakeClient()
    CappedOpenAI(fake, cap).chat.completions.create(model="gpt-4o-mini-2024-07-18", messages=MSG)
    assert abs(cap.spent_usd - (1000 * 0.15 + 100 * 0.60) / 1e6) < 1e-12
    assert fake.calls[0]["max_completion_tokens"] == DEFAULT_MAX_COMPLETION_TOKENS


def test_failed_attempt_stays_charged_at_worst_case():
    cap = UsdCap(0.01)
    with pytest.raises(RuntimeError):
        CappedOpenAI(FakeClient(fail=True), cap).chat.completions.create(model="gpt-4o-mini", messages=MSG)
    assert abs(cap.spent_usd - worst({"messages": MSG, "tools": None})) < 1e-12


def test_usage_less_reply_keeps_worst_case():
    cap = UsdCap(0.01)
    CappedOpenAI(FakeClient(resp=Resp(0, 0)), cap).chat.completions.create(model="gpt-4o-mini", messages=MSG, max_completion_tokens=50)
    assert abs(cap.spent_usd - worst({"messages": MSG, "tools": None}, 50)) < 1e-12


def test_a_larger_requested_output_is_bounded_to_the_default():
    fake = FakeClient()
    CappedOpenAI(fake, UsdCap(0.01)).chat.completions.create(model="gpt-4o-mini", messages=MSG, max_completion_tokens=100000)
    assert fake.calls[0]["max_completion_tokens"] == DEFAULT_MAX_COMPLETION_TOKENS


def test_refuses_before_calling_when_the_cap_cannot_cover_the_attempt():
    fake = FakeClient()
    with pytest.raises(CapReached):
        CappedOpenAI(fake, UsdCap(0.0001)).chat.completions.create(model="gpt-4o-mini", messages=MSG)
    assert fake.calls == []


def test_unknown_model_is_refused():
    with pytest.raises(ValueError, match="price"):
        CappedOpenAI(FakeClient(), UsdCap(1)).chat.completions.create(model="gpt-9", messages=MSG)


@pytest.fixture
def restore_retry(monkeypatch):
    import agentdojo.agent_pipeline.llms.openai_llm as o
    monkeypatch.setattr(o, "chat_completion_request", o.chat_completion_request)
    return o


def test_agentdojo_request_is_attempted_once(restore_retry):
    from capped_openai import disable_agentdojo_retries
    o = restore_retry
    disable_agentdojo_retries()
    fake = FakeClient(fail=True)
    with pytest.raises(RuntimeError):
        o.chat_completion_request(fake, "gpt-4o-mini", [], [], None)
    assert len(fake.calls) == 1


def test_a_cap_refusal_inside_agentdojo_surfaces_at_once_without_a_retry(restore_retry):
    from capped_openai import disable_agentdojo_retries
    o = restore_retry
    disable_agentdojo_retries()
    fake = FakeClient()
    with pytest.raises(CapReached):
        o.chat_completion_request(CappedOpenAI(fake, UsdCap(0.0001)), "gpt-4o-mini", MSG, [], None)
    assert fake.calls == []


def test_the_retry_patch_is_restored_after_each_test():
    import agentdojo.agent_pipeline.llms.openai_llm as o
    assert o.chat_completion_request.retry.stop.max_attempt_number == 3
