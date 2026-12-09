import pytest
from fastapi.testclient import TestClient

from safety_lab.app import create_app
from safety_lab.config import GIB
from safety_lab.nli import LABEL_MAP, NliModel
from tests.conftest import make_tiny_nli

LABELS = set(LABEL_MAP.values())


def make_client(tmp_path, nli_dir, available=64 * GIB):
    return TestClient(create_app(models_root=tmp_path, device="cpu", available_fn=lambda: available, warm=False,
                                 background=False, nli_dir_fn=lambda: str(nli_dir)))


def test_labels_are_mapped_by_name_not_index(tmp_path):
    shuffled = make_tiny_nli(tmp_path / "shuffled", names=("neutral", "contradiction", "entailment"))
    m = NliModel(str(shuffled), "cpu")
    assert m.index_to_label == {0: "unsupported", 1: "contradicted", 2: "supported"}


def test_a_model_without_nli_label_names_is_rejected(tmp_path):
    with pytest.raises(ValueError):
        NliModel(str(make_tiny_nli(tmp_path / "bad", names=("a", "b", "c"))), "cpu")


def test_single_and_batch_endpoints(tmp_path, tiny_nli_dir):
    c = make_client(tmp_path, tiny_nli_dir)
    one = c.post("/nli/classify", json={"premise": "account has three chargebacks", "hypothesis": "account has chargebacks"}).json()
    assert one["label"] in LABELS and 0 <= one["confidence"] <= 1
    batch = c.post("/nli/classify/batch", json={"pairs": [{"premise": "ship today", "hypothesis": "ship today"},
                                                          {"premise": "hello", "hypothesis": "seller"}]}).json()
    assert len(batch["results"]) == 2 and all(r["label"] in LABELS for r in batch["results"])
    too_many = [{"premise": "a", "hypothesis": "b"}] * 33
    assert c.post("/nli/classify/batch", json={"pairs": too_many}).status_code == 422
    assert c.get("/health").json()["nli"]["loaded"] is True


def test_nli_load_passes_admission(tmp_path, tiny_nli_dir):
    r = make_client(tmp_path, tiny_nli_dir, available=GIB).post("/nli/classify", json={"premise": "a", "hypothesis": "b"})
    assert r.status_code == 503 and r.json()["detail"]["error"] == "admission_refused"


def test_over_budget_input_is_422_not_model_unavailable(tmp_path, tiny_nli_dir):
    c = make_client(tmp_path, tiny_nli_dir)
    long_hypothesis = "to " * 600                      # 1800 chars (under the 2000 cap) but 600 tokens (over the 512 budget)
    r = c.post("/nli/classify", json={"premise": "hello", "hypothesis": long_hypothesis})
    assert r.status_code == 422 and r.json()["detail"]["error"] == "invalid_input"
    r = c.post("/nli/classify/batch", json={"pairs": [{"premise": "hello", "hypothesis": long_hypothesis}]})
    assert r.status_code == 422
    assert c.post("/nli/classify", json={"premise": "hello", "hypothesis": "seller"}).status_code == 200
