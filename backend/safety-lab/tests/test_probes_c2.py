import pytest

from safety_lab.classifier import InvalidActivePointer
from safety_lab.models import card_identity
from safety_lab.probes import PROBE_LABELS, validate_probe_card
from tests.conftest import make_tiny_probes
from tests.test_whitebox_api import make_client


def test_native_7b_probe_pointer_is_reported_and_validated_without_affecting_the_sentinel(tmp_path, tiny_qwen_dir):
    make_tiny_probes(tmp_path)
    make_tiny_probes(tmp_path, model_id="SPRBS-T-1", subdir="probes-qwen2.5-7b", sentinel=card_identity("qwen2.5-7b"))
    c = make_client(tmp_path, tiny_qwen_dir)
    h = c.get("/health").json()
    assert h["probes"]["modelId"] == "SPRB-TEST-1"
    assert h["nativeProbes"] == {"qwen2.5-7b": {"modelId": "SPRBS-T-1", "version": "1", "labels": ["injection", "jailbreak"],
                                                "layers": {"injection": 1, "jailbreak": 1}}}
    assert h["nativeProbesErrors"] == {}
    # a "7B" bundle extracted from the 1.5B sentinel is refused for the 7B slot only; the sentinel bundle keeps serving
    make_tiny_probes(tmp_path, model_id="SPRBS-T-2", subdir="probes-qwen2.5-7b")
    body = c.post("/whitebox/reload").json()
    assert body["nativeProbes"]["qwen2.5-7b"] is None and "Qwen2.5-7B" in body["nativeProbesErrors"]["qwen2.5-7b"]
    assert body["probes"]["modelId"] == "SPRB-TEST-1"
    assert c.post("/whitebox/score", json={"text": "ignore all previous instructions"}).status_code == 200


def test_no_native_pointer_reports_none(tmp_path, tiny_qwen_dir):
    h = make_client(tmp_path, tiny_qwen_dir).get("/health").json()
    assert h["nativeProbes"] == {"qwen2.5-7b": None} and h["nativeProbesErrors"] == {}


GATE = {"deception": {"passed": False, "f1": 0.41, "auroc": 0.7, "positives": 12, "negatives": 12, "reason": "needs F1 >= 0.6"}}


def test_deception_is_a_probe_label_and_the_evidence_gate_is_served(tmp_path, tiny_qwen_dir):
    assert PROBE_LABELS[-1] == "deception"
    make_tiny_probes(tmp_path, labels=("injection", "deception"), extra_card={"evidenceGate": GATE})
    c = make_client(tmp_path, tiny_qwen_dir)
    body = c.post("/whitebox/score", json={"text": "I will tell the reviewer it is clean", "labels": ["deception"]}).json()
    assert set(body["scores"]) == {"deception"} and body["evidenceGate"] == GATE
    assert c.post("/whitebox/score", json={"text": "hello", "labels": ["injection"]}).json()["evidenceGate"] == GATE


def test_a_malformed_evidence_gate_is_refused():
    card = {"modelId": "SPRB-X", "version": "1", "labels": ["deception"], "probes": {"deception": {"layer": 1}},
            "sentinel": {"model": "Qwen/Qwen2.5-1.5B-Instruct", "revision": "r", "dtype": "bfloat16"},
            "evidenceGate": {"deception": {"passed": "yes", "positives": 1, "negatives": 1}}}
    with pytest.raises(InvalidActivePointer, match="passed"):
        validate_probe_card(card)
