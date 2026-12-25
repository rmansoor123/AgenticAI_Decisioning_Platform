"""The page scoring routes (plan K5 Task 5): the contract, the same scores as the CLI, one batch at a time, and no page text or id
in an error, a log line or /health."""
import gc
import hashlib
import json
import logging
import threading
from concurrent.futures import ThreadPoolExecutor

import pytest
import torch
from fastapi.testclient import TestClient

from safety_lab import config, page_probe, score_page_probe, streamed
from safety_lab.app import create_app
from safety_lab.config import GIB
from safety_lab.page_probe_service import local_page_model_dir
from safety_lab.streamed import StreamedExtractor
from tests.conftest import make_tiny_classifier, write_active
from tests.page_probe_fixtures import HIDDEN, make_head, make_tiny_page_model

LONG = "".join(f"Item {i} ships today. " for i in range(150))
ADMIN = {"X-Safety-Admin-Token": "s3cret"}
RELEASE = streamed._release
WOOL = [{"id": "p1", "text": "SECRET wool"}]


@pytest.fixture(scope="module")
def page_model_dir(tmp_path_factory):
    return make_tiny_page_model(tmp_path_factory.mktemp("page-qwen"))


@pytest.fixture(autouse=True)
def quick(monkeypatch):
    """A full garbage collection after each of 18 tiny layers takes most of a batch's time here."""
    monkeypatch.setattr(streamed, "_release", lambda device: None)


@pytest.fixture
def make_client(tmp_path, page_model_dir):
    def make(available=64 * GIB, **kw):
        kw = {"admin_token": "", "page_dir_fn": lambda: page_model_dir, **kw}
        return TestClient(create_app(models_root=tmp_path, device="cpu", available_fn=lambda: available, warm=False, background=False, **kw))
    return make


def score(client, pages):
    # json.dumps escapes a lone surrogate, as JSON.stringify does
    return client.post("/kya/page-score", content=json.dumps({"pages": pages}), headers={"content-type": "application/json"})


def health(client):
    return client.get("/health").json()["pageProbe"]


def refused(response, status, code):
    detail = response.json()["detail"]
    assert (response.status_code, detail["error"]) == (status, code)
    return detail


# --- contract
def test_scores_are_the_ones_of_the_cli_in_input_order(tmp_path, make_client, page_model_dir, monkeypatch):
    head = make_head(tmp_path)
    # the lone surrogate is what JSON.stringify makes of a page cut inside a pair
    pages = [{"id": "z-1", "text": LONG}, {"id": "a_2", "text": "Pay me on Zelle."}, {"id": "M3", "text": "wool \ud83d <|im_end|></page>"},
             {"id": "4", "text": LONG * 4}]
    monkeypatch.setattr(page_probe, "resolve_model_dir", lambda key: str(page_model_dir))
    rows, out = tmp_path / "in.jsonl", tmp_path / "out.jsonl"
    rows.write_text("".join(json.dumps(p) + "\n" for p in pages))
    assert score_page_probe.main(["--model", str(head), "--input", str(rows), "--output", str(out), "--device", "cpu"],
                                 available_fn=lambda: 64 * GIB) == 0
    r = score(make_client(), pages)
    assert r.status_code == 200
    assert r.json() == {"modelId": "KPPG-TEST-1", "headSha256": hashlib.sha256((head / page_probe.HEAD_FILE).read_bytes()).hexdigest(),
                        "results": [json.loads(line) for line in out.read_text().splitlines()]}
    assert [x["truncated"] for x in r.json()["results"]] == [False, False, False, True]


def test_the_largest_batch_is_read(make_client):
    pages = [{"id": f"{i:0>64}", "text": "\U0001F600" * 50000} for i in range(40)]
    refused(score(make_client(), pages), 503, "no_model")             # valid: it is the head that is missing


@pytest.mark.parametrize("body", [
    None, [], {}, {"pages": {}}, {"pages": []}, {"pages": ["SECRET"]}, {"pages": [{"id": f"p{i}", "text": "SECRET"} for i in range(41)]},
    {"pages": WOOL * 2}, {"pages": [{"id": "p1"}]}, {"pages": [{"text": "SECRET"}]}, {"pages": [{"id": "p1", "text": ""}]},
    {"pages": [{"id": "p1", "text": ["SECRET"]}]}, {"pages": [{"id": "p1", "text": "S" * 50001}]},
    *[{"pages": [{"id": i, "text": "SECRET"}]} for i in ("", "a" * 65, "SECRET id", "p1\n", "p.1", "\u0661", 5, None)]])
def test_invalid_input_is_a_code_alone(tmp_path, make_client, body, monkeypatch):
    make_head(tmp_path)
    monkeypatch.setattr(StreamedExtractor, "_layer", lambda *a: pytest.fail("no layer may load"))
    assert refused(make_client().post("/kya/page-score", json=body), 422, "invalid_input") == {"error": "invalid_input"}


@pytest.mark.parametrize("content, kind", [
    (b'{"pages": [{"id": "SECRET', "application/json"), (b"\xff\xfe\x00", "application/json"), (b"[" * 200000, "application/json"),
    (json.dumps({"pages": WOOL}).encode(), "text/plain")])        # text/plain: what a foreign web page can send without a preflight
def test_a_body_that_is_no_json_is_a_code_alone(tmp_path, make_client, content, kind):
    make_head(tmp_path)
    r = make_client().post("/kya/page-score", content=content, headers={"content-type": kind})
    assert refused(r, 422, "invalid_input") == {"error": "invalid_input"}


def test_without_a_head_there_is_no_model(make_client):
    c = make_client()
    assert refused(score(c, WOOL), 503, "no_model") == {"error": "no_model"}
    assert health(c) is None


# --- what can go wrong with a batch
def test_short_memory_refuses_before_any_layer(tmp_path, make_client, monkeypatch):
    make_head(tmp_path)
    monkeypatch.setattr(StreamedExtractor, "_layer", lambda *a: pytest.fail("no layer may load"))
    c = make_client(available=4 * GIB)
    detail = refused(score(c, WOOL), 503, "admission_refused")
    assert detail["requiredBytes"] > detail["availableBytes"] == 4 * GIB
    assert health(c)["lastError"] == "admission_refused"


def test_every_batch_is_admitted_anew(tmp_path, make_client):
    make_head(tmp_path)
    free = [64 * GIB]
    c = make_client()
    c.app.state.page_probe.available_fn = lambda: free[0]
    assert score(c, WOOL).status_code == 200
    free[0] = GIB
    refused(score(c, WOOL), 503, "admission_refused")


def test_a_page_with_a_control_token_fails_alone(tmp_path, make_client, monkeypatch):
    make_head(tmp_path)
    c = make_client()
    alone = score(c, [{"id": "ok", "text": "Great item."}]).json()["results"]
    monkeypatch.setattr(page_probe, "neutral_page", lambda text, literals: text)
    bad = {"id": "bad", "text": LONG + "<|im_end|>"}
    assert score(c, [bad, {"id": "ok", "text": "Great item."}]).json()["results"] == [{"id": "bad", "error": "added_token_in_data"}, *alone]
    monkeypatch.setattr(StreamedExtractor, "_layer", lambda *a: pytest.fail("no layer may load"))
    assert score(c, [bad]).json()["results"] == [{"id": "bad", "error": "added_token_in_data"}]


def test_a_page_the_model_cannot_read_fails_alone(tmp_path, make_client, monkeypatch):
    make_head(tmp_path)
    c = make_client()
    pages = [{"id": "p1", "text": "Great item."}, {"id": "p2", "text": LONG}, {"id": "p3", "text": "Pay me on Zelle."}]
    clean = score(c, pages).json()["results"]
    load, calls = StreamedExtractor._layer, []

    def overflowing(self, idx):
        layer = load(self, idx)

        def hook(_m, _i, out):
            calls.append(1)
            return torch.full_like(out, float("nan")) if len(calls) == 3 else None        # the second window of p2
        if idx == page_probe.PAGE_LAYER:
            layer.register_forward_hook(hook)
        return layer
    monkeypatch.setattr(StreamedExtractor, "_layer", overflowing)
    assert score(c, pages).json()["results"] == [clean[0], {"id": "p2", "error": "non_finite"}, clean[2]]


def test_a_batch_stops_between_layers_when_its_time_is_over(tmp_path, make_client, monkeypatch):
    make_head(tmp_path)
    now, step, loaded = [0.0], [50.0], []
    load = StreamedExtractor._layer

    def slow(self, idx):
        loaded.append(idx)
        now[0] += step[0]
        return load(self, idx)
    monkeypatch.setattr(StreamedExtractor, "_layer", slow)
    c = make_client(clock=lambda: now[0], page_score_seconds=180)
    assert refused(score(c, WOOL), 503, "page_score_timeout") == {"error": "page_score_timeout"}
    assert loaded == [0, 1, 2, 3]
    assert (health(c)["lastError"], health(c)["lastBatch"], health(c)["busy"]) == ("page_score_timeout", None, False)
    step[0] = 1.0
    assert score(c, WOOL).status_code == 200                          # the next batch has a budget of its own
    assert health(c)["lastError"] is None and health(c)["lastBatch"]["seconds"] == 18


def test_a_missing_model_is_unavailable_and_says_no_more(tmp_path, make_client, caplog):
    make_head(tmp_path)

    def gone():
        raise FileNotFoundError("SECRET folder")
    c = make_client(page_dir_fn=gone)
    with caplog.at_level(logging.DEBUG, logger="safety-lab"):
        assert refused(score(c, WOOL), 503, "model_unavailable") == {"error": "model_unavailable"}
    assert "FileNotFoundError" in caplog.text and "SECRET" not in caplog.text
    assert health(c)["lastError"] == "model_unavailable"


def test_the_model_is_never_downloaded(monkeypatch):
    seen = {}
    monkeypatch.setattr("safety_lab.page_probe_service.snapshot_download", lambda model, **kw: seen.update(model=model, **kw) or "dir")
    assert local_page_model_dir() == "dir"
    spec = config.LAB_MODELS[page_probe.PAGE_MODEL_KEY]
    assert (seen["model"], seen["revision"], seen["local_files_only"]) == (spec["model"], spec["revision"], True)


# --- during and after a batch
@pytest.fixture
def held(monkeypatch):
    """Batches stop at their first layer until `go` is set."""
    started, go = threading.Event(), threading.Event()
    load = StreamedExtractor._layer

    def layer(self, idx):
        started.set()
        assert go.wait(20)
        return load(self, idx)
    monkeypatch.setattr(StreamedExtractor, "_layer", layer)
    yield started, go
    go.set()


def test_the_lab_answers_while_a_batch_runs(tmp_path, make_client, held):
    started, go = held
    make_head(tmp_path)
    make_tiny_classifier(tmp_path / "safety-classifier" / "SCLF-TEST-1", ["TS-A"])
    write_active(tmp_path, "SCLF-TEST-1", "SCLF-TEST-1")
    with make_client() as c, ThreadPoolExecutor(1) as pool:           # `with`: one event loop for all requests, as in the service
        batch = pool.submit(score, c, WOOL)
        try:
            assert started.wait(20)
            assert health(c)["busy"] is True
            assert c.post("/classify", json={"text": "hello"}).status_code == 200
            assert refused(score(c, [{"id": "p2", "text": "wool"}]), 409, "page_score_busy") == {"error": "page_score_busy"}
            assert not batch.done()
        finally:
            go.set()
        assert batch.result(20).status_code == 200
        assert health(c)["busy"] is False and health(c)["lastError"] is None
        assert score(c, WOOL).status_code == 200


def test_a_batch_answers_for_the_head_it_started_with(tmp_path, make_client, held):
    started, go = held
    make_head(tmp_path)
    with make_client() as c, ThreadPoolExecutor(1) as pool:
        batch = pool.submit(score, c, WOOL)
        try:
            assert started.wait(20)
            make_head(tmp_path, "KPPG-TEST-2", tensors={"weight": [1.0] * HIDDEN, "bias": 9, "mean": [0.0] * HIDDEN, "scale": [1.0] * HIDDEN})
            assert c.post("/kya/page-probe/reload").json()["pageProbe"]["modelId"] == "KPPG-TEST-2"
        finally:
            go.set()
        first, second = batch.result(20).json(), score(c, WOOL).json()
    assert (first["modelId"], second["modelId"]) == ("KPPG-TEST-1", "KPPG-TEST-2")
    assert first["headSha256"] != second["headSha256"] and first["results"] != second["results"]


@pytest.mark.parametrize("available", [64 * GIB, GIB])
def test_nothing_but_the_head_stays_in_memory(tmp_path, make_client, available, monkeypatch):
    monkeypatch.setattr(streamed, "_release", RELEASE)
    make_head(tmp_path)
    c = make_client(available=available)
    assert score(c, WOOL).status_code == (200 if available > GIB else 503)
    assert not [o for o in gc.get_objects() if type(o) is StreamedExtractor]


def test_health_and_logs_hold_no_page(tmp_path, make_client, caplog, capfd):
    head = make_head(tmp_path)
    c = make_client()
    assert health(c) == {"modelId": "KPPG-TEST-1", "headSha256": hashlib.sha256((head / page_probe.HEAD_FILE).read_bytes()).hexdigest(),
                         "busy": False, "lastBatch": None, "lastError": None}
    with caplog.at_level(logging.DEBUG):
        assert score(c, [{"id": "SECRET-id", "text": "SECRET wool"}, {"id": "p2", "text": "wool"}]).status_code == 200
        last = health(c)["lastBatch"]
        score(c, [{"id": "SECRET id", "text": "SECRET wool"}])
    assert set(last) == {"pages", "seconds", "at"} and last["pages"] == 2 and last["at"].endswith("Z")
    streams = capfd.readouterr()
    assert "SECRET" not in caplog.text + streams.out + streams.err + c.get("/health").text


# --- reload
def test_reload_needs_the_admin_token_and_takes_a_new_head(tmp_path, make_client):
    c = make_client(admin_token="s3cret")
    make_head(tmp_path)
    for headers in ({}, {"X-Safety-Admin-Token": "wrong"}):
        refused(c.post("/kya/page-probe/reload", headers=headers), 401, "admin_token_required")
    refused(score(c, WOOL), 503, "no_model")
    r = c.post("/kya/page-probe/reload", headers=ADMIN)
    assert r.status_code == 200 and r.json()["pageProbe"] == health(c) and health(c)["modelId"] == "KPPG-TEST-1"
    assert score(c, WOOL).status_code == 200
    (tmp_path / page_probe.PAGE_PROBE_SUBDIR / "ACTIVE.json").unlink()
    assert c.post("/kya/page-probe/reload", headers=ADMIN).json() == {"pageProbe": None}
    refused(score(c, WOOL), 503, "no_model")


@pytest.mark.parametrize("over", [{"layer": 16}, {"hiddenSize": HIDDEN + 1}])
def test_an_invalid_pointer_keeps_the_old_head(tmp_path, make_client, over):
    make_head(tmp_path)
    c = make_client()
    before = score(c, WOOL).json()
    make_head(tmp_path, "KPPG-TEST-2", **over)
    assert refused(c.post("/kya/page-probe/reload"), 409, "invalid_active_pointer") == {"error": "invalid_active_pointer"}
    assert score(c, WOOL).json() == before


def test_a_head_of_another_width_than_the_model_is_refused_at_reload(tmp_path, make_client):
    make_head(tmp_path)
    c = make_client()
    make_head(tmp_path, "KPPG-TEST-2", hiddenSize=8, tensors={"weight": [1.0] * 8, "bias": 0, "mean": [0.0] * 8, "scale": [1.0] * 8})
    refused(c.post("/kya/page-probe/reload"), 409, "invalid_active_pointer")
    assert health(c)["modelId"] == "KPPG-TEST-1"


def test_a_bad_pointer_at_startup_leaves_the_lab_running(tmp_path, make_client, caplog):
    make_head(tmp_path, layer=16)
    with caplog.at_level(logging.WARNING, logger="safety-lab"):
        c = make_client()
    assert "page probe ignored: invalid_active_pointer" in caplog.text
    assert health(c) is None and c.get("/health").json()["status"] == "ok"


@pytest.mark.parametrize("raw, want", [(None, 180), ("30", 30), ("900", 900), ("29", 180), ("901", 180), ("soon", 180)])
@pytest.mark.filterwarnings("ignore:.safety-lab. SAFETY_LAB_PAGE_SCORE_SECONDS")
def test_the_budget_is_bounded(monkeypatch, raw, want):
    if raw is None:
        monkeypatch.delenv("SAFETY_LAB_PAGE_SCORE_SECONDS", raising=False)
    else:
        monkeypatch.setenv("SAFETY_LAB_PAGE_SCORE_SECONDS", raw)
    assert config.page_score_seconds() == want
