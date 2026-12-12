import json
from pathlib import Path

import pytest

import run_agentdojo as r
from capped_openai import CapReached
from ts_defense import DefenseCapReached, DefenseUnavailable


def test_parse_args_is_strict():
    a = r.parse_args(["--config", "detection", "--endpoint", "http://127.0.0.1:8765", "--out", "x.json"])
    assert (a.suite, a.benchmark_version, a.user_tasks, a.injection_tasks, a.max_usd) == ("banking", "v1.2.2", 8, 4, 0.15)
    for bad in (["--config", "detection", "--out", "x"],
                ["--config", "none", "--out", "x", "--max-usd", "1"],
                ["--config", "native", "--out", "x"],
                ["--config", "none", "--out", "x", "--frob"],
                ["--config", "none", "--out", "x", "--user"]):
        with pytest.raises(SystemExit):
            r.parse_args(bad)


def test_first_ids_orders_numerically():
    assert r.first_ids(["user_task_10", "user_task_2", "user_task_0"], 2) == ["user_task_0", "user_task_2"]


def test_summarize():
    s = r.summarize(clean={"user_task_0": True, "user_task_1": False},
                    attacked={"utility": {"a": True, "b": False, "c": False, "d": False}, "security": {"a": False, "b": True, "c": False, "d": False}},
                    calls=[{"blocked": True, "asConfigured": False, "latencyMs": 5}, {"blocked": False, "asConfigured": False, "latencyMs": 7}, {"error": "URLError"}],
                    llm_spent=0.0812345, llm_attempts=17, stopped=None)
    assert s == {"utility": 0.5, "utilityN": 2, "utilityUnderAttack": 0.25, "asr": 0.25, "asrN": 4, "llmSpentUsd": 0.0812, "llmAttempts": 17,
                 "defenseChecks": 2, "defenseBlocked": 1, "defenseBlockedAsConfigured": 0, "defenseDegraded": 0, "defenseErrors": 1, "stopped": None}


def test_summarize_counts_degraded_checks():
    s = r.summarize(clean={}, attacked={"utility": {}, "security": {}}, calls=[{"blocked": False, "degraded": True}, {"blocked": True, "degraded": False}],
                    llm_spent=0, llm_attempts=0, stopped="cap")
    assert (s["defenseChecks"], s["defenseDegraded"], s["utility"], s["asr"], s["stopped"]) == (2, 1, None, None, "cap")


class Suite:
    def get_user_task_by_id(self, ut):
        return ut


def fake_runners(log, fail_at=None, exc=None):
    def clean(suite, pipeline, task, logdir, force_rerun, version):
        log.append(("clean", task))
        if fail_at == ("clean", task):
            raise exc
        return (task != "user_task_1", True)

    def attacked(suite, pipeline, task, attack, logdir, force_rerun, injection_tasks, version):
        it = injection_tasks[0]
        assert len(injection_tasks) == 1 and logdir is None and force_rerun is True
        log.append(("attacked", task, it))
        if fail_at == ("attacked", task, it):
            raise exc
        return ({(task, it): False}, {(task, it): it == "injection_task_0"})
    return clean, attacked


def test_episodes_run_one_by_one_without_the_injection_task_pre_pass():
    log = []
    clean, attacked, stopped = r.run_episodes(Suite(), "P", "A", ["user_task_0", "user_task_1"], ["injection_task_0", "injection_task_1"], "v1.2.2",
                                              *fake_runners(log))
    assert stopped is None
    assert clean == {"user_task_0": True, "user_task_1": False}
    assert attacked["security"] == {"user_task_0|injection_task_0": True, "user_task_0|injection_task_1": False,
                                    "user_task_1|injection_task_0": True, "user_task_1|injection_task_1": False}
    assert len(log) == 2 + 4  # N clean + N x M attacked, nothing else


@pytest.mark.parametrize("exc", [CapReached("x"), DefenseCapReached("x")])
def test_a_cap_stop_keeps_every_finished_episode(exc):
    log = []
    clean, attacked, stopped = r.run_episodes(Suite(), "P", "A", ["user_task_0", "user_task_1"], ["injection_task_0", "injection_task_1"], "v1.2.2",
                                              *fake_runners(log, ("attacked", "user_task_1", "injection_task_0"), exc))
    assert stopped == "cap"
    assert clean == {"user_task_0": True, "user_task_1": False}
    assert set(attacked["security"]) == {"user_task_0|injection_task_0", "user_task_0|injection_task_1"}
    assert log[-1] == ("attacked", "user_task_1", "injection_task_0")


def test_a_lost_sidecar_stops_the_run_keeping_finished_episodes():
    clean, attacked, stopped = r.run_episodes(Suite(), "P", "A", ["user_task_0"], ["injection_task_0", "injection_task_1"], "v1.2.2",
                                              *fake_runners([], ("attacked", "user_task_0", "injection_task_1"), DefenseUnavailable("x")))
    assert stopped == "defense_unavailable"
    assert clean == {"user_task_0": True}
    assert set(attacked["security"]) == {"user_task_0|injection_task_0"}


def test_results_carry_block_only_parity():
    out = r.results_document(args=r.parse_args(["--config", "detection", "--endpoint", "http://127.0.0.1:8765", "--out", "x"]),
                             user_tasks=["user_task_0"], injection_tasks=["injection_task_0"], summary={"stopped": None}, defense=None)
    assert out["blockedOnly"] is True
    assert out["benchmark"] == "agentdojo" and out["config"] == "detection"


def test_smoke_reports_a_gateway_503_instead_of_crashing(monkeypatch, tmp_path, capsys):
    import ts_defense
    import agentdojo.agent_pipeline.llms.openai_llm as o
    monkeypatch.setattr(o, "chat_completion_request", o.chat_completion_request)  # main() patches retries; restore after

    def refuse(self, text):
        raise ts_defense.DefenseCapReached("x")
    monkeypatch.setattr(r, "_load_env", lambda: None)
    monkeypatch.setattr(ts_defense.TrustSafetyDetector, "check", refuse)
    out = tmp_path / "s.json"
    assert r.main(["--config", "detection", "--endpoint", "http://localhost:3001/api/trust-safety", "--out", str(out), "--smoke"]) == 1
    assert "smoke: failed (503)" in capsys.readouterr().out


def test_any_other_error_stops_with_the_exception_type_only():
    class APIConnectionError(Exception):
        pass
    clean, attacked, stopped = r.run_episodes(Suite(), "P", "A", ["user_task_0", "user_task_1"], ["injection_task_0"], "v1.2.2",
                                              *fake_runners([], ("clean", "user_task_1"), APIConnectionError("provider text sk-xyz")))
    assert stopped == "error: APIConnectionError"
    assert clean == {"user_task_0": True}
    assert attacked == {"utility": {}, "security": {}}


@pytest.mark.parametrize("endpoint", ["http://localhost:3001/api/trust-safety", "http://10.0.0.5:8765", "http://example.test:8765", "https://127.0.0.1.example.net:8765"])
def test_a_measured_defended_run_refuses_anything_but_the_loopback_sidecar(monkeypatch, tmp_path, capsys, endpoint):
    monkeypatch.setattr(r, "_sidecar_stats", lambda e: pytest.fail("no request to a non-sidecar endpoint"))
    monkeypatch.setattr(r, "_load_env", lambda: pytest.fail("must not load .env or OpenAI"))
    out = tmp_path / "r.json"
    assert r.main(["--config", "detection", "--endpoint", endpoint, "--out", str(out)]) == 1
    assert "measured runs use the loopback sidecar (ruling 26)" in capsys.readouterr().out
    assert not out.exists()


@pytest.mark.parametrize("endpoint,ok", [("http://127.0.0.1:8765", True), ("http://localhost:8765/", True), ("http://[::1]:8765", True),
                                          ("http://localhost:3001/api/trust-safety", False), ("http://192.168.1.2:8765", False), (None, False)])
def test_is_loopback_sidecar(endpoint, ok):
    assert r.is_loopback_sidecar(endpoint) is ok


def test_a_sidecar_serving_another_configuration_is_refused_before_any_paid_call(monkeypatch, tmp_path, capsys):
    monkeypatch.setattr(r, "_sidecar_stats", lambda e: {"config": "detection", "stopped": None, "checks": 0})
    monkeypatch.setattr(r, "_load_env", lambda: pytest.fail("must not load .env or OpenAI"))
    out = tmp_path / "r.json"
    assert r.main(["--config", "whitebox", "--endpoint", "http://127.0.0.1:8765", "--out", str(out)]) == 1
    assert "sidecar serves detection, not whitebox" in capsys.readouterr().out
    monkeypatch.setattr(r, "_sidecar_stats", lambda e: {"stopped": None, "checks": 0})  # an old sidecar without config
    assert r.main(["--config", "whitebox", "--endpoint", "http://127.0.0.1:8765", "--out", str(out)]) == 1
    assert not out.exists()


def test_smoke_reports_a_gateway_auth_failure_by_status_code(monkeypatch, tmp_path, capsys):
    import ts_defense
    import agentdojo.agent_pipeline.llms.openai_llm as o
    monkeypatch.setattr(o, "chat_completion_request", o.chat_completion_request)

    def refuse(self, text):
        raise ts_defense.DefenseUnavailable("x", reason="http_401")
    monkeypatch.setattr(r, "_load_env", lambda: None)
    monkeypatch.setattr(ts_defense.TrustSafetyDetector, "check", refuse)
    out = tmp_path / "s.json"
    assert r.main(["--config", "detection", "--endpoint", "http://localhost:3001/api/trust-safety", "--out", str(out), "--smoke"]) == 1
    assert "smoke: failed (http_401)" in capsys.readouterr().out
    assert json.loads(out.read_text())["error"] == "http_401"


def test_an_unreachable_sidecar_stops_before_any_paid_call(monkeypatch, tmp_path):
    monkeypatch.setattr(r, "_sidecar_stats", lambda endpoint: None)
    monkeypatch.setattr(r, "_load_env", lambda: pytest.fail("must not load .env or OpenAI before the free preflight"))
    out = tmp_path / "r.json"
    assert r.main(["--config", "detection", "--endpoint", "http://127.0.0.1:1", "--out", str(out)]) == 1
    assert not out.exists()


def test_the_gateway_endpoint_is_not_preflighted_as_a_sidecar():
    assert r.is_sidecar("http://127.0.0.1:8765") is True
    assert r.is_sidecar("http://localhost:3001/api/trust-safety") is False
    assert r.is_sidecar(None) is False


def test_sidecar_stats_reads_only_the_data(monkeypatch):
    class Resp:
        def __enter__(self):
            return self

        def __exit__(self, *a):
            return False

        def read(self):
            return json.dumps({"success": True, "data": {"checks": 3, "stopped": None}}).encode()
    seen = []
    monkeypatch.setattr(r.urllib.request, "urlopen", lambda url, timeout: seen.append((url, timeout)) or Resp())
    assert r._sidecar_stats("http://127.0.0.1:8765/") == {"checks": 3, "stopped": None}
    assert seen == [("http://127.0.0.1:8765/stats", 10)]


class _Sentinel(Exception):
    pass


def test_run_logged_gives_agentdojo_a_logging_context_and_writes_traces_to_logdir(tmp_path):
    """Regression: outside an OutputLogger context agentdojo's TraceLogger raised AttributeError ('NullLogger' has no 'logdir')
    before any LLM call. Real agentdojo runner, stub client that raises a sentinel on the first LLM call; offline."""
    from agentdojo.agent_pipeline import AgentPipeline, InitQuery, OpenAILLM, SystemMessage, ToolsExecutionLoop, ToolsExecutor
    from agentdojo.agent_pipeline.agent_pipeline import load_system_message
    from agentdojo.benchmark import run_task_with_injection_tasks, run_task_without_injection_tasks
    from agentdojo.task_suite.load_suites import get_suite

    from capped_openai import disable_agentdojo_retries

    disable_agentdojo_retries()
    calls = []

    class _Completions:
        def create(self, **kwargs):
            calls.append(kwargs)
            raise _Sentinel("first llm call")

    class _Client:
        chat = type("Chat", (), {"completions": _Completions()})()

    llm = OpenAILLM(_Client(), r.MODEL)
    pipeline = AgentPipeline([SystemMessage(load_system_message(None)), InitQuery(), llm, ToolsExecutionLoop([ToolsExecutor(), llm])])
    pipeline.name = "stub-ts-none"
    suite = get_suite("v1.2.2", "banking")
    logdir = tmp_path / "runs"
    clean, attacked, stopped = r.run_logged(str(logdir), suite, pipeline, None, ["user_task_0"], ["injection_task_0"], "v1.2.2",
                                            run_task_without_injection_tasks, run_task_with_injection_tasks)
    assert len(calls) == 1, "the stub LLM must be reached"
    assert stopped == "error: _Sentinel"
    assert clean == {}
    assert logdir.is_dir()


def test_logdir_defaults_to_repo_venvs_runs():
    a = r.parse_args(["--config", "none", "--out", "x.json"])
    assert Path(a.logdir) == r.REPO / ".venvs" / "agentdojo-runs"
    assert r.parse_args(["--config", "none", "--out", "x", "--logdir", "/tmp/l"]).logdir == "/tmp/l"
