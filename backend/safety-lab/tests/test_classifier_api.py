import json

from fastapi.testclient import TestClient

from safety_lab.app import create_app
from safety_lab.config import GIB
from tests.conftest import make_tiny_classifier, write_active


def no_nli():
    raise RuntimeError("NLI is not used in this test")


def make_client(root, available=64 * GIB, admin_token=""):
    return TestClient(create_app(models_root=root, device="cpu", available_fn=lambda: available, warm=False,
                                 background=False, admin_token=admin_token, nli_dir_fn=no_nli))


def test_no_active_model_returns_503_no_model(tmp_path):
    c = make_client(tmp_path)
    r = c.post("/classify", json={"text": "pay me on zelle"})
    assert r.status_code == 503 and r.json()["detail"] == {"error": "no_model"}
    assert c.get("/health").json()["classifier"] is None


def test_scores_known_labels_and_lists_unknown_ones(lab_root):
    c = make_client(lab_root)
    body = c.post("/classify", json={"text": "pay me on zelle", "labels": ["TS-A", "TS-X"]}).json()
    assert body["modelId"] == "SCLF-TEST-1" and body["modelVersion"] == "1"
    assert list(body["scores"]) == ["TS-A"] and 0 <= body["scores"]["TS-A"] <= 1
    assert body["unknownLabels"] == ["TS-X"]
    assert set(c.post("/classify", json={"text": "hello"}).json()["scores"]) == {"TS-A", "TS-B"}
    models = {m["name"]: m for m in c.get("/health").json()["models"]}
    assert models["classifier"]["loaded"] is True and models["classifier"]["sizeBytes"] > 0


def test_classify_refuses_a_load_that_fails_admission(lab_root):
    r = make_client(lab_root, available=GIB).post("/classify", json={"text": "hello"})
    assert r.status_code == 503 and r.json()["detail"]["error"] == "admission_refused"


def test_health_describes_the_active_classifier(lab_root):
    info = make_client(lab_root).get("/health").json()["classifier"]
    assert info["modelId"] == "SCLF-TEST-1" and info["labels"] == ["TS-A", "TS-B"]
    assert info["constitutionHashes"]["TS-A"] == "0" * 16 and info["loaded"] is False


def test_reload_needs_the_admin_token_and_switches_model(lab_root):
    c = make_client(lab_root, admin_token="t0ken")
    make_tiny_classifier(lab_root / "safety-classifier" / "SCLF-TEST-2", ["TS-A", "TS-C"], model_id="SCLF-TEST-2", version="2")
    write_active(lab_root, "SCLF-TEST-2", "SCLF-TEST-2")
    assert c.post("/classifier/reload").status_code == 401
    r = c.post("/classifier/reload", headers={"X-Safety-Admin-Token": "t0ken"})
    assert r.status_code == 200 and r.json()["classifier"]["modelId"] == "SCLF-TEST-2"
    assert "TS-C" in c.post("/classify", json={"text": "hello", "labels": ["TS-C"]}).json()["scores"]


def test_reload_rejects_a_pointer_outside_the_models_dir_and_keeps_serving(lab_root):
    c = make_client(lab_root)
    (lab_root / "safety-classifier" / "ACTIVE.json").write_text(json.dumps({"modelId": "X", "dir": "../../etc"}))
    r = c.post("/classifier/reload")
    assert r.status_code == 409 and r.json()["detail"]["error"] == "invalid_active_pointer"
    assert c.post("/classify", json={"text": "hello"}).json()["modelId"] == "SCLF-TEST-1"


def test_reload_rejects_a_model_card_that_does_not_match(lab_root):
    c = make_client(lab_root)
    (lab_root / "safety-classifier" / "ACTIVE.json").write_text(json.dumps({"modelId": "OTHER", "dir": "SCLF-TEST-1"}))
    assert c.post("/classifier/reload").status_code == 409


def test_non_ascii_admin_token_is_401_not_500(lab_root):
    c = make_client(lab_root, admin_token="t0ken")
    r = c.post("/classifier/reload", headers={"X-Safety-Admin-Token": "café".encode("latin-1")})
    assert r.status_code == 401
    assert c.post("/classifier/reload", headers={"X-Safety-Admin-Token": "wrong"}).status_code == 401


def test_classify_provenance_matches_the_model_that_scored_during_a_reload(lab_root):
    from safety_lab.app import create_app
    app = create_app(models_root=lab_root, device="cpu", available_fn=lambda: 64 * GIB, warm=False, background=False,
                     nli_dir_fn=no_nli)
    c = TestClient(app)
    assert c.post("/classify", json={"text": "hello"}).json()["modelId"] == "SCLF-TEST-1"
    svc = app.state.classifier
    make_tiny_classifier(lab_root / "safety-classifier" / "SCLF-TEST-2", ["TS-A", "TS-C"], model_id="SCLF-TEST-2", version="2")
    write_active(lab_root, "SCLF-TEST-2", "SCLF-TEST-2")
    real_use = svc.manager.use

    def reload_between_snapshot_and_use(name):
        svc.manager.use = real_use           # one-shot: the reload lands after classify read self.active
        svc.reload()
        return real_use(name)

    svc.manager.use = reload_between_snapshot_and_use
    body = c.post("/classify", json={"text": "hello"}).json()
    assert body["modelId"] == "SCLF-TEST-2" and body["modelVersion"] == "2"
    assert set(body["scores"]) == {"TS-A", "TS-C"}


def test_classify_reports_truncated_when_the_input_exceeds_the_max_tokens(lab_root, monkeypatch):
    import safety_lab.classifier as classifier_module
    monkeypatch.setattr(classifier_module, "CLASSIFIER_MAX_TOKENS", 8)
    c = make_client(lab_root)
    short = c.post("/classify", json={"text": "pay me on zelle"}).json()     # 4 words + [CLS]/[SEP] = 6 tokens
    assert short["truncated"] is False
    exact = c.post("/classify", json={"text": "pay me on zelle wire money"}).json()   # 8 tokens: fully seen
    assert exact["truncated"] is False
    long = c.post("/classify", json={"text": "pay me on zelle wire money the item is great"}).json()
    assert long["truncated"] is True
    assert set(long) >= {"modelId", "modelVersion", "scores", "unknownLabels"}


def test_predict_detailed_flags_each_text(lab_root, monkeypatch):
    import safety_lab.classifier as classifier_module
    monkeypatch.setattr(classifier_module, "CLASSIFIER_MAX_TOKENS", 8)
    model = classifier_module.ClassifierModel(lab_root / "safety-classifier" / "SCLF-TEST-1", "cpu")
    rows = model.predict_detailed(["hello", "pay me on zelle wire money the item is great"])
    assert [r["truncated"] for r in rows] == [False, True]
    assert set(rows[0]["scores"]) == {"TS-A", "TS-B"}
    assert model.predict(["hello"])[0] == rows[0]["scores"]
