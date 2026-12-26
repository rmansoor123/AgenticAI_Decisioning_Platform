"""The page scoring routes (plan K5 Task 5): the contract, the same scores as the CLI, one batch at a time, and no page text or id
in an error, a log line or /health."""
import asyncio
import gc
import hashlib
import json
import logging
import os
import signal
import socket
import subprocess
import sys
import threading
import time
import weakref
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import httpx
import pytest
import torch
from fastapi.testclient import TestClient

from safety_lab import config, page_probe, page_probe_service, score_page_probe, streamed
from safety_lab.app import create_app
from safety_lab.config import GIB
from safety_lab.page_probe_service import MAX_BODY_BYTES, PageScoreError, local_page_model_dir, read_body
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


class Chunks:
    """A request stream that counts what is taken from it."""

    def __init__(self, sizes):
        self.sizes, self.taken = list(sizes), 0

    async def __aiter__(self):
        for size in self.sizes:
            self.taken += size
            yield bytes(size)


def test_a_body_of_another_type_is_not_read():
    for kind in ("text/plain", "", "application/jsonp", "text/plain; application/json"):
        chunks = Chunks([10])
        with pytest.raises(PageScoreError, match="invalid_input"):
            asyncio.run(read_body(kind, chunks))
        assert chunks.taken == 0


def test_a_body_is_read_up_to_its_limit():
    mib = 1024 * 1024
    assert len(asyncio.run(read_body("application/json; charset=utf-8", Chunks([mib] * 32)))) == MAX_BODY_BYTES == 32 * mib
    chunks = Chunks([mib] * 300)
    with pytest.raises(PageScoreError, match="invalid_input"):
        asyncio.run(read_body("application/json", chunks))
    assert chunks.taken == 33 * mib


@pytest.mark.parametrize("kind", ["application/json", "text/plain"])
def test_the_route_refuses_a_large_body_early(tmp_path, make_client, kind, monkeypatch):
    make_head(tmp_path)
    monkeypatch.setattr("starlette.requests.Request.body", lambda self: pytest.fail("the whole body may not be read"))
    monkeypatch.setattr(page_probe_service, "MAX_BODY_BYTES", 10)
    r = make_client().post("/kya/page-score", content=json.dumps({"pages": WOOL}), headers={"content-type": kind})
    assert refused(r, 422, "invalid_input") == {"error": "invalid_input"}


# --- what can go wrong with a batch
def test_a_dense_page_fails_alone(tmp_path, make_client):
    make_head(tmp_path)
    c = make_client()
    ok = {"id": "ok", "text": "Great item."}
    alone = score(c, [ok]).json()["results"]
    dense = "\u9f98" * 2500                                           # three tokens each here, as rare characters have in the 7B
    for text in (dense, "wool " * 1000 + dense):                      # whole, and in one window of several
        assert score(c, [{"id": "bad", "text": text}, ok]).json()["results"] == [{"id": "bad", "error": "too_many_tokens"}, *alone]


def test_the_limit_counts_the_whole_prompt(tmp_path, make_client, monkeypatch):
    make_head(tmp_path)
    c = make_client()
    tokens = len(page_probe.page_layouts(page_probe.open_extractor("cpu", model_dir=c.app.state.page_probe.dir_fn()).tokenizer, ["Great item."])[0].input_ids)
    page = [{"id": "p1", "text": "Great item."}]
    monkeypatch.setattr(page_probe_service, "MAX_PROMPT_TOKENS", tokens)
    assert "score" in score(c, page).json()["results"][0]
    monkeypatch.setattr(page_probe_service, "MAX_PROMPT_TOKENS", tokens - 1)
    assert score(c, page).json()["results"] == [{"id": "p1", "error": "too_many_tokens"}]


def test_admission_counts_the_scratch_of_the_longest_prompt(tmp_path, make_client, monkeypatch):
    make_head(tmp_path)
    c = make_client(available=0)
    pages = [{"id": "p1", "text": "Great item."}, {"id": "p2", "text": "Pay me on Zelle. " * 40}, {"id": "dense", "text": "\u9f98" * 2500}]
    x = page_probe.open_extractor("cpu", model_dir=c.app.state.page_probe.dir_fn())
    layouts = page_probe.page_layouts(x.tokenizer, [p["text"] for p in pages[:2]])          # the refused page needs nothing
    need = x.layouts_admission_bytes(layouts) + 3 * 16 * 4 * len(layouts[1].input_ids) ** 2 + 4 * GIB       # rows of two lengths
    detail = refused(score(c, pages), 503, "admission_refused")
    assert (detail["requiredBytes"], detail["availableBytes"]) == (need, 0)
    assert score(make_client(available=need), pages).status_code == 200
    refused(score(make_client(available=need - 1), pages), 503, "admission_refused")


def test_the_scratch_covers_what_was_measured():
    for tokens, gib in ((2000, 1.28), (3500, 4.51)):                  # one 7B layer on MPS, 28 heads
        assert gib * GIB < page_probe_service.SCRATCH_BYTES * 28 * tokens ** 2 < 1.35 * gib * GIB


def test_rows_of_one_length_need_the_scratch_once(tmp_path, make_client):
    make_head(tmp_path)
    c = make_client(available=0)
    pages = [{"id": f"p{i}", "text": "Great item."} for i in range(3)]
    x = page_probe.open_extractor("cpu", model_dir=c.app.state.page_probe.dir_fn())
    layouts = page_probe.page_layouts(x.tokenizer, [p["text"] for p in pages])
    need = x.layouts_admission_bytes(layouts) + 16 * 4 * len(layouts[0].input_ids) ** 2 + 4 * GIB
    assert refused(score(c, pages), 503, "admission_refused")["requiredBytes"] == need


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


def test_a_batch_stops_between_the_rows_of_a_layer(tmp_path, make_client, monkeypatch):
    make_head(tmp_path)
    now, rows, load = [0.0], [], StreamedExtractor._layer

    def tick(idx):
        rows.append(idx)
        now[0] += 50

    def slow(self, idx):
        layer = load(self, idx)
        layer.register_forward_hook(lambda *a: tick(idx))
        return layer
    monkeypatch.setattr(StreamedExtractor, "_layer", slow)
    c = make_client(clock=lambda: now[0], page_score_seconds=180)
    refused(score(c, [{"id": f"p{i}", "text": "wool"} for i in range(10)]), 503, "page_score_timeout")
    assert rows == [0] * 4


def test_a_failure_inside_a_layer_gives_the_memory_back(tmp_path, make_client, monkeypatch):
    make_head(tmp_path)
    load, release, held, alive = StreamedExtractor._layer, page_probe_service._release_memory, [], []

    def broken(self, idx):
        layer = load(self, idx)
        if idx == 5:
            held.append(weakref.ref(layer))
            layer.mlp.register_forward_hook(lambda _m, _i, out: held.append(weakref.ref(out)) or 1 / 0)
        return layer

    def spy():
        release()
        alive.append([ref() is not None for ref in held])
    monkeypatch.setattr(StreamedExtractor, "_layer", broken)
    monkeypatch.setattr(page_probe_service, "_release_memory", spy)
    c = make_client()
    refused(score(c, WOOL), 503, "model_unavailable")
    assert alive == [[False, False]]                                  # called once, when neither the layer nor its output was held any more
    assert c.app.state.page_probe.pending_bytes == 0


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


def test_other_loads_do_not_count_on_the_memory_of_a_batch(tmp_path, make_client, held):
    started, go = held
    make_head(tmp_path)
    with make_client(available=9 * GIB) as c, ThreadPoolExecutor(1) as pool:
        def admitted():                 # 5 GiB beside the headroom: just fits an idle lab
            return c.post("/admission/check", json={"sizeBytes": 5 * GIB}).json()["admitted"]
        assert admitted() is True
        batch = pool.submit(score, c, WOOL)
        try:
            assert started.wait(20)
            assert c.app.state.page_probe.pending_bytes > 0 and admitted() is False
            assert c.app.state.manager.available_fn() == 9 * GIB - c.app.state.page_probe.pending_bytes
        finally:
            go.set()
        assert batch.result(20).status_code == 200                    # its own admission does not count them
        assert admitted() is True and c.app.state.page_probe.pending_bytes == 0


SERVER = """
import sys, time, uvicorn
from safety_lab.app import create_app
from safety_lab.streamed import StreamedExtractor
load = StreamedExtractor._layer
def slow(self, idx):
    print("LAYER", flush=True)
    time.sleep(0.5)
    return load(self, idx)
StreamedExtractor._layer = slow
app = create_app(models_root=sys.argv[1], device="cpu", available_fn=lambda: 64 * 1024 ** 3, warm=False, admin_token="",
                 page_dir_fn=lambda: sys.argv[2])
uvicorn.run(app, host="127.0.0.1", port=int(sys.argv[3]))
"""


def test_sigterm_ends_a_running_batch(tmp_path, page_model_dir):
    make_head(tmp_path)
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        port = s.getsockname()[1]
    server = subprocess.Popen([sys.executable, "-c", SERVER, str(tmp_path), str(page_model_dir), str(port)], cwd=Path(__file__).parents[1],
                              env={**os.environ, "HF_HUB_OFFLINE": "1"}, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True)
    try:
        url, deadline = f"http://127.0.0.1:{port}", time.monotonic() + 40
        while True:
            try:
                httpx.get(f"{url}/health", timeout=5)
                break
            except httpx.TransportError:
                assert server.poll() is None and time.monotonic() < deadline
                time.sleep(0.2)
        # over a real socket: the refusal comes although the body is not read to its end
        assert httpx.post(f"{url}/kya/page-score", content=b"x" * 10 ** 6, headers={"content-type": "text/plain"}, timeout=5).status_code == 422
        with ThreadPoolExecutor(1) as pool:
            batch = pool.submit(httpx.post, f"{url}/kya/page-score", json={"pages": WOOL}, timeout=30)       # 18 layers: 9 s and more
            assert any("LAYER" in line for line in server.stdout)
            started = time.monotonic()
            server.send_signal(signal.SIGTERM)
            refused(batch.result(30), 503, "shutting_down")
            server.wait(20)
        assert time.monotonic() - started < 5
    finally:
        server.kill()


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
