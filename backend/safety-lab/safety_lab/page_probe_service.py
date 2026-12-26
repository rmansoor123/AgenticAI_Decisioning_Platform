"""Page scoring for the lab's routes (plan K5 Task 5): the active head of page_probe.py, one batch of pages at a time.

The head alone stays in memory; every batch opens the 7B's tokenizer, is admitted, streams the layers and lets go of them.
The scores are those of score_page_probe.py: both call score_pages.
Page texts and page ids are untrusted: errors, log lines and info() hold codes and numbers only."""
import hashlib
import itertools
import json
import logging
import re
import threading
import time
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import NamedTuple

import torch
from huggingface_hub import snapshot_download

from .classifier import InvalidActivePointer
from .config import PAGE_SCORE_SECONDS
from .models import SNAPSHOT_PATTERNS, model_spec
from .page_probe import (HEAD_FILE, PAGE_LAYER, PAGE_MODEL_KEY, PageHead, open_extractor, page_layouts, page_windows,
                         read_active_page_probe, score_pages)
from .resources import AdmissionRefused, _release_memory
from .sentinel import ADDED_TOKEN_REFUSAL

log = logging.getLogger("safety-lab")

MAX_PAGES = 40
MAX_PAGE_CHARS = 50000
MAX_BODY_BYTES = 32 * 1024 * 1024       # the largest valid request has 24 MB: 40 x 50,000 characters, each an escaped pair
# Attention needs scratch memory that grows with the square of a prompt's tokens; the extractor's own sum leaves it out. Measured for
# one 7B layer on MPS (sdpa, bfloat16): 1.28 GiB at 2,000 tokens, 4.51 GiB at 3,500, which is 12 to 14 bytes per head and token pair.
SCRATCH_BYTES = 16
# Rows of one length need it once, however many there are. Rows of different lengths need more: 40 of 1,000 to 2,000 tokens peaked at 6.5 to
# 7.4 GiB in all, where the scratch of the longest alone made it 4.0. With three times the scratch it is 7.3; the admission's headroom comes on top.
MIXED_LENGTHS_FACTOR = 3
MAX_PROMPT_TOKENS = 2000                # one window with the question; the library's longest has 660
PAGE_ID = re.compile(r"[A-Za-z0-9_-]{1,64}")
STATUS = {"invalid_input": 422, "page_score_busy": 409}         # every other code is a 503


class PageScoreError(Exception):
    """A refused or failed batch; `detail` is the whole answer."""

    def __init__(self, code, detail=None):
        super().__init__(code)
        self.code = code
        self.status = STATUS.get(code, 503)
        self.detail = detail or {"error": code}


class _Served(NamedTuple):
    head: PageHead
    sha256: str


def local_page_model_dir():
    """The pinned 7B from the local cache only: a request must not start a download of 15 GB."""
    spec = model_spec(PAGE_MODEL_KEY)
    return snapshot_download(spec["model"], revision=spec["revision"], allow_patterns=SNAPSHOT_PATTERNS, local_files_only=True)


async def read_body(content_type, chunks):
    """The body of a JSON request up to MAX_BODY_BYTES. JSON only, so that no web page can post here without a preflight; any
    other body is refused unread."""
    if content_type.split(";")[0].strip().lower() != "application/json":
        raise PageScoreError("invalid_input")
    body = bytearray()
    async for chunk in chunks:
        if len(body) + len(chunk) > MAX_BODY_BYTES:
            raise PageScoreError("invalid_input")
        body += chunk
    return body


def read_pages(body):
    """[(id, text)] of a request. Read by hand: pydantic refuses the lone surrogate of a page cut inside a pair, which the CLI
    scores, and FastAPI's own 422 repeats the input."""
    try:
        pages = json.loads(body)["pages"]
        rows = [(p["id"], p["text"]) for p in pages]
        ok = isinstance(pages, list) and 1 <= len(rows) <= MAX_PAGES and all(
            isinstance(i, str) and PAGE_ID.fullmatch(i) and isinstance(t, str) and 1 <= len(t) <= MAX_PAGE_CHARS for i, t in rows)
        ok = ok and len({i for i, _ in rows}) == len(rows)
    except (ValueError, TypeError, KeyError, RecursionError):
        ok = False
    if not ok:
        raise PageScoreError("invalid_input") from None
    return rows


def _head_sha256(card):
    return hashlib.sha256((Path(card["dir"]) / HEAD_FILE).read_bytes()).hexdigest()


def _prompts(tokenizer, text):
    """(layouts of the page's windows, None), or (None, code) for a page that score_pages would fail the whole batch for."""
    try:
        layouts = page_layouts(tokenizer, page_windows(text)[0])
    except RuntimeError as e:
        if not str(e).startswith(ADDED_TOKEN_REFUSAL):
            raise
        return None, "added_token_in_data"
    if max(len(l.input_ids) for l in layouts) > MAX_PROMPT_TOKENS:
        return None, "too_many_tokens"
    return layouts, None


def _scratch_bytes(extractor, layouts):
    """What attention needs on top: that of the longest prompt, as rows run one after the other, and more when their lengths differ."""
    lengths = {len(l.input_ids) for l in layouts}
    return SCRATCH_BYTES * extractor.config.num_attention_heads * max(lengths, default=0) ** 2 * (MIXED_LENGTHS_FACTOR if len(lengths) > 1 else 1)


@contextmanager
def _watched(extractor, check):
    """Calls check ahead of every layer and of every row in it. Yields a set that gets the number of each text whose features are not finite: they
    go on as zeros, because the extractor would fail the whole batch, and one page could keep all others from being scored."""
    load, texts, unreadable = extractor._layer, itertools.count(), set()

    def read(_module, _inputs, out):
        hidden = out[0] if isinstance(out, tuple) else out
        n = next(texts)
        if not torch.isfinite(hidden[0, -1].float()).all():
            unreadable.add(n)
            return torch.zeros_like(hidden)
        return None

    def layer(idx):
        check()
        built = load(idx)
        built.register_forward_pre_hook(lambda _module, _inputs: check())
        if idx == PAGE_LAYER:
            built.register_forward_hook(read)
        return built

    extractor._layer = layer
    try:
        yield unreadable
    finally:
        del extractor._layer            # the class's own again; it also ends the reference cycle


class PageProbeService:
    def __init__(self, models_root, device, *, available_fn, dir_fn=local_page_model_dir, budget_seconds=PAGE_SCORE_SECONDS,
                 clock=time.monotonic):
        self.models_root = models_root
        self.device = device
        self.available_fn = available_fn
        self.dir_fn = dir_fn
        self.budget_seconds = budget_seconds
        self.clock = clock
        self.served = None
        self.last_batch = None
        self.last_error = None
        self.pending_bytes = 0          # what the running batch was admitted for: other loads must not count on it (app.py)
        self._stopped = threading.Event()
        self._reload = threading.Lock()
        self._batch = threading.Lock()

    def _geometry(self):
        """(hidden size, layers) of the local model; unknown while it is not there, and then the batch says so."""
        try:
            config = json.loads((Path(self.dir_fn()) / "config.json").read_text())
            return config["hidden_size"], config["num_hidden_layers"]
        except Exception:  # noqa: BLE001
            return None, None

    def reload(self):
        """Re-reads ACTIVE.json. An invalid pointer raises before anything changes: the old head keeps serving."""
        with self._reload:
            card = read_active_page_probe(self.models_root)
            served = None
            if card:
                hidden_size, num_layers = self._geometry()
                sha256 = _head_sha256(card)
                served = _Served(PageHead(card["dir"], card, hidden_size=hidden_size, num_layers=num_layers), sha256)
                if _head_sha256(card) != sha256:
                    raise InvalidActivePointer("the head changed while it was read")
            self.served = served
            return self.info()

    def info(self):
        served = self.served
        if served is None:
            return None
        return {"modelId": served.head.card["modelId"], "headSha256": served.sha256, "busy": self._batch.locked(),
                "lastBatch": self.last_batch, "lastError": self.last_error}

    def stop(self):
        """The service is ending: a running batch gives up at its next row, and none starts any more."""
        self._stopped.set()

    def score(self, pages):
        """pages: [(id, text)]. Raises PageScoreError; there are no partial results."""
        served = self.served            # one head for the whole batch, whatever a reload does meanwhile
        if served is None:
            raise PageScoreError("no_model")
        if not self._batch.acquire(blocking=False):
            raise PageScoreError("page_score_busy")
        try:
            started = self.clock()
            failure = None
            try:
                results = self._score(served.head, [text for _, text in pages], started + self.budget_seconds)
            except PageScoreError as e:
                failure = PageScoreError(e.code)
            except AdmissionRefused as e:
                failure = PageScoreError("admission_refused", e.as_dict())
            except Exception as e:  # noqa: BLE001 - its message may quote anything, so the type alone is logged
                log.warning("[safety-lab] page scoring failed: model_unavailable (%s)", type(e).__name__)
                failure = PageScoreError("model_unavailable")
            if failure:                 # raised out here: the caught error would hold on to the tensors of its frames
                self.last_error = failure.code
                _release_memory()
                raise failure
            self.last_batch = {"pages": len(pages), "seconds": round(self.clock() - started, 1),
                               "at": datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")}
            self.last_error = None
        finally:
            self.pending_bytes = 0
            self._batch.release()
        return {"modelId": served.head.card["modelId"], "headSha256": served.sha256,
                "results": [{"id": page_id, **result} for (page_id, _), result in zip(pages, results)]}

    def _score(self, head, texts, deadline):
        def check():
            if self._stopped.is_set():
                raise PageScoreError("shutting_down")
            if self.clock() > deadline:
                raise PageScoreError("page_score_timeout")

        check()
        extractor = open_extractor(self.device, model_dir=self.dir_fn())
        results, good, layouts = [], [], []
        for n, text in enumerate(texts):
            prompts, code = _prompts(extractor.tokenizer, text)
            results.append({"error": code} if code else None)
            if prompts:
                good.append(n)
                layouts += prompts
        scratch = _scratch_bytes(extractor, layouts)
        if good:                        # set before the admission reads the free memory, so two loads never count on the same bytes
            self.pending_bytes = extractor.layouts_admission_bytes(layouts) + scratch
        with _watched(extractor, check) as unreadable:
            try:
                scored = score_pages(extractor, head, [texts[n] for n in good], available_fn=lambda: self.available_fn() - scratch)
            except AdmissionRefused as e:       # the scratch belongs to the need, not to the free memory
                raise AdmissionRefused(e.name, e.required_bytes + scratch, e.available_bytes + scratch) from None
        window = 0
        for n, result in zip(good, scored):
            after = window + result["windows"]
            results[n] = {"error": "non_finite"} if unreadable.intersection(range(window, after)) else result
            window = after
        return results
