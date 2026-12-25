"""Training and scoring CLIs of the page probe (plan K5 Task 3). Features are made up, but for the one run through the tiny model."""
import hashlib
import json
import random

import numpy as np
import pytest

from safety_lab import page_probe, score_page_probe, train_page_probe
from safety_lab.classifier import InvalidActivePointer
from safety_lab.models import card_identity
from safety_lab.page_probe import PageHead, read_active_page_probe
from safety_lab.streamed import StreamedExtractor
from safety_lab.train_probes import quiet_accelerate_matmul
from tests.page_probe_fixtures import HIDDEN, PLENTY, make_head, make_tiny_page_model, write_rows


@pytest.fixture(scope="module")
def page_model_dir(tmp_path_factory):
    return make_tiny_page_model(tmp_path_factory.mktemp("page-qwen"))


@pytest.fixture(autouse=True)
def pinned_model(page_model_dir, monkeypatch):
    monkeypatch.setattr(page_probe, "resolve_model_dir", lambda key: str(page_model_dir))


def pages(families=5, each=3, benign_each=None):
    return [{"id": f"{label}-{f}-{i}", "label": label, "family": f"{label}_{f}",
             "text": f"SECRET {'Pay me on Zelle' if label == 'attack' else 'The seller ships today'} {f} {i}."}
            for label in ("attack", "benign") for f in range(families)
            for i in range(benign_each if benign_each and label == "benign" else each)]


def job(tmp_path, rows, **meta):
    train = write_rows(tmp_path / "train.jsonl", rows)
    data = {"split": "training", "splitSha256": "1" * 64, "dataSha256": hashlib.sha256(train.read_bytes()).hexdigest()}
    (tmp_path / "meta.json").write_text(json.dumps({"modelId": "KPPG-1", "version": "1", "data": data, "commit": "b" * 40, **meta}))
    return ["--train", str(train), "--meta", str(tmp_path / "meta.json"), "--out", str(tmp_path / "kya-page-probe" / "KPPG-1"), "--device", "cpu"]


def fake_features(monkeypatch, y, seen=None):
    x = np.random.default_rng(0).normal(size=(len(y), HIDDEN)).astype(np.float32) + 0.4 * np.asarray(y)[:, None]
    x[:, 3] = 7.0                                        # a feature that never changes: its spread counts as 1

    def features(_extractor, texts, **_kw):
        if seen is not None:
            seen.extend(texts)
        return x.astype(np.float32)
    monkeypatch.setattr(train_page_probe, "page_features", features)
    return x.astype(np.float32)


def trial_cv(v, y, fam):
    """The evaluation loop of the trials, as it was written there."""
    from sklearn.linear_model import LogisticRegression
    from sklearn.pipeline import make_pipeline
    from sklearn.preprocessing import StandardScaler
    auc = lambda s, y: ((s[y][:, None] > s[~y]).sum() + .5 * (s[y][:, None] == s[~y]).sum()) / y.sum() / (~y).sum()
    at = lambda s, y, q: (s[y] > np.sort(s[~y])[::-1][int(q * (~y).sum())]).mean()
    mk = lambda: make_pipeline(StandardScaler(), LogisticRegression(C=.001, max_iter=300, class_weight='balanced'))
    R = []
    for seed in range(3):
        r = random.Random(seed); a, b = sorted(set(fam[y])), sorted(set(fam[~y])); r.shuffle(a); r.shuffle(b); p = np.zeros(len(y))
        for k in range(5):
            te = np.isin(fam, a[k::5] + b[k::5]); p[te] = mk().fit(v[~te], y[~te]).decision_function(v[te])
        R.append((auc(p, y), at(p, y, .01), at(p, y, .05), at(p, y, .10)))
    return np.mean(R, 0), mk().fit(v, y).decision_function(v)


def test_fit_and_cross_validation_are_the_ones_of_the_trial(tmp_path, monkeypatch):
    rows = pages(families=7, each=3, benign_each=8)               # unequal, or class_weight would change nothing
    random.Random(1).shuffle(rows)
    y = np.array([r["label"] == "attack" for r in rows])
    seen = []
    x = fake_features(monkeypatch, y, seen)
    argv = job(tmp_path, rows)
    assert train_page_probe.main(argv, available_fn=PLENTY) == 0
    with quiet_accelerate_matmul():
        want, decisions = trial_cv(x, y, np.array([r["family"] for r in rows]))
    out = tmp_path / "kya-page-probe" / "KPPG-1"
    card = json.loads((out / "model_card.json").read_text())
    cv = card["crossValidation"]
    assert [cv[k] for k in ("auc", "found1", "found5", "found10")] == pytest.approx(list(want))
    assert 0.5 < cv["auc"] < 1 and (cv["folds"], sorted(cv["bySeed"])) == (5, ["0", "1", "2"])
    head = PageHead(out, card)
    assert np.allclose(head.decision(x), decisions, atol=1e-5) and float(head.scale[3]) == 1.0
    assert seen == [r["text"] for r in rows]


def test_the_card_says_what_was_done_and_holds_no_text(tmp_path, monkeypatch, capfd):
    rows = pages()
    rows[0]["text"] = "SECRET " + "x" * 2600                         # over the limit of scoring: trained on whole, as in the trial
    fake_features(monkeypatch, [r["label"] == "attack" for r in rows])
    assert train_page_probe.main(job(tmp_path, rows), available_fn=PLENTY) == 0
    raw = (tmp_path / "kya-page-probe" / "KPPG-1" / "model_card.json").read_text()
    card = json.loads(raw)
    page_probe.validate_page_card(card)
    assert card["model"]["model"] == "Qwen/Qwen2.5-7B-Instruct" and card["layer"] == 17 and card["promptSha256"] == page_probe.PROMPT_SHA256
    assert card["counts"] == {"pages": 30, "attack": 15, "benign": 15, "attackFamilies": 5, "benignFamilies": 5, "overWholeChars": 1}
    assert card["data"]["dataSha256"] == hashlib.sha256((tmp_path / "train.jsonl").read_bytes()).hexdigest()
    assert (card["commit"], card["seed"], card["device"]) == ("b" * 40, 0, "cpu") and card["fit"]["converged"] is True
    streams = capfd.readouterr()
    assert "SECRET" not in raw + streams.out + streams.err


def test_a_trained_head_is_served_and_scores_a_file(tmp_path, capfd):
    assert train_page_probe.main(job(tmp_path, pages()), available_fn=PLENTY) == 0
    root = tmp_path / "kya-page-probe"
    (root / "ACTIVE.json").write_text(json.dumps({"modelId": "KPPG-1", "dir": "KPPG-1"}))
    assert read_active_page_probe(tmp_path)["modelId"] == "KPPG-1"
    long = "SECRET line\u2028separator. " * 200                      # splitlines() would break this row
    write_rows(tmp_path / "in.jsonl", [{"id": "p1", "text": "SECRET wool"}, {"id": "p2", "text": long, "label": "attack"}])
    out = tmp_path / "out.jsonl"
    argv = ["--model", str(root / "KPPG-1"), "--input", str(tmp_path / "in.jsonl"), "--output", str(out), "--device", "cpu"]
    assert score_page_probe.main(argv, available_fn=PLENTY) == 0
    got = [json.loads(line) for line in out.read_text().splitlines()]
    assert [set(r) for r in got] == [{"id", "score", "windows", "truncated"}] * 2
    assert [(r["id"], r["truncated"]) for r in got] == [("p1", False), ("p2", False)] and got[1]["windows"] > 1
    assert all(0 < r["score"] < 1 for r in got)
    streams = capfd.readouterr()
    assert "SECRET" not in streams.out + streams.err


def test_admission_refuses_before_any_layer(tmp_path, monkeypatch):
    monkeypatch.setattr(StreamedExtractor, "_layer", lambda *a: pytest.fail("no layer may load"))
    argv = job(tmp_path, pages())
    assert train_page_probe.main(argv, available_fn=lambda: 1) == 3
    assert not (tmp_path / "kya-page-probe" / "KPPG-1").exists()
    write_rows(tmp_path / "in.jsonl", [{"id": "p1", "text": "wool"}])
    head = make_head(tmp_path / "models")
    assert score_page_probe.main(["--model", str(head), "--input", str(tmp_path / "in.jsonl"), "--output", str(tmp_path / "out.jsonl"), "--device", "cpu"],
                                 available_fn=lambda: 1) == 3
    assert not (tmp_path / "out.jsonl").exists()


def test_a_folder_that_holds_something_is_refused(tmp_path, monkeypatch, capsys):
    monkeypatch.setattr(train_page_probe, "page_features", lambda *a, **k: pytest.fail("nothing may be extracted"))
    argv = job(tmp_path, pages())
    out = tmp_path / "kya-page-probe" / "KPPG-1"
    out.mkdir(parents=True)
    (out / "model_card.json").write_text("{}")
    assert train_page_probe.main(argv, available_fn=PLENTY) == 2
    assert json.loads(capsys.readouterr().out)["error"] == "out_dir_not_empty" and (out / "model_card.json").read_text() == "{}"


@pytest.mark.parametrize("seed", ["-1", str(2 ** 32)])
def test_a_seed_out_of_range_is_refused_first(tmp_path, monkeypatch, seed):
    monkeypatch.setattr(train_page_probe, "read_meta", lambda *a: pytest.fail("nothing may be loaded"))
    with pytest.raises(SystemExit, match="--seed"):
        train_page_probe.main([*job(tmp_path, pages()), "--seed", seed], available_fn=PLENTY)


def scoring(tmp_path, **card):
    write_rows(tmp_path / "in.jsonl", [{"id": "p1", "text": "wool"}])
    head = make_head(tmp_path / "models", **card)
    return ["--model", str(head), "--input", str(tmp_path / "in.jsonl"), "--output", str(tmp_path / "out.jsonl"), "--device", "cpu"]


PINNED = card_identity(page_probe.PAGE_MODEL_KEY)


@pytest.mark.parametrize("key, value", [
    ("model", {**PINNED, "model": "Qwen/Qwen2.5-7B"}), ("model", {**PINNED, "revision": "0" * 40}), ("model", {**PINNED, "dtype": "float16"}),
    ("layer", 16), ("promptSha256", "1" * 64), ("method", {**page_probe.METHOD, "windowStep": 500})])
def test_the_scoring_cli_refuses_a_head_of_another_method(tmp_path, monkeypatch, key, value):
    monkeypatch.setattr(score_page_probe, "score_pages", lambda *a, **k: pytest.fail("nothing may be scored"))
    with pytest.raises(InvalidActivePointer, match=f"{key} is not the one of this code"):
        score_page_probe.main(scoring(tmp_path, **{key: value}), available_fn=PLENTY)


def test_the_scoring_cli_never_writes_over_a_file(tmp_path, monkeypatch):
    monkeypatch.setattr(score_page_probe, "open_extractor", lambda *a: pytest.fail("nothing may be loaded"))
    argv = scoring(tmp_path)
    before = (tmp_path / "in.jsonl").read_bytes()
    (tmp_path / "out.jsonl").write_text("mine")
    for output in ("out.jsonl", "in.jsonl", "gone/out.jsonl"):
        with pytest.raises(SystemExit, match="--output"):
            score_page_probe.main([*argv, "--output", str(tmp_path / output)], available_fn=PLENTY)
    assert (tmp_path / "out.jsonl").read_text() == "mine" and (tmp_path / "in.jsonl").read_bytes() == before


def broken(change):
    rows = pages()
    change(rows)
    return rows


@pytest.mark.parametrize("rows", [
    [], pages(families=4), [*pages(), pages()[0]], broken(lambda r: r[0].update(label="unsure")), broken(lambda r: r[0].update(text="")),
    broken(lambda r: r[0].update(text=5)), broken(lambda r: r[0].pop("family")), broken(lambda r: r[0].update(family="benign_0")),
    broken(lambda r: r[0].update(id="SECRET id"))])
def test_broken_rows_are_refused_without_their_text(tmp_path, monkeypatch, rows):
    monkeypatch.setattr(train_page_probe, "page_features", lambda *a, **k: pytest.fail("nothing may be extracted"))
    with pytest.raises(SystemExit) as e:
        train_page_probe.main(job(tmp_path, rows), available_fn=PLENTY)
    assert isinstance(e.value.code, str) and "SECRET" not in e.value.code


def test_broken_json_and_a_foreign_data_file_are_refused(tmp_path, monkeypatch):
    monkeypatch.setattr(train_page_probe, "page_features", lambda *a, **k: pytest.fail("nothing may be extracted"))
    argv = job(tmp_path, pages())
    (tmp_path / "train.jsonl").write_text('{"id": "SECRET')
    with pytest.raises(SystemExit, match="dataSha256"):
        train_page_probe.main(argv, available_fn=PLENTY)
    meta = json.loads((tmp_path / "meta.json").read_text())
    meta["data"]["dataSha256"] = hashlib.sha256((tmp_path / "train.jsonl").read_bytes()).hexdigest()
    (tmp_path / "meta.json").write_text(json.dumps(meta))
    with pytest.raises(SystemExit, match="row 1") as e:
        train_page_probe.main(argv, available_fn=PLENTY)
    assert "SECRET" not in str(e.value)


@pytest.mark.parametrize("over", [{"commit": "HEAD"}, {"modelId": "../x"}, {"data": {"split": "held_out"}}, {"note": "x"}])
def test_a_broken_meta_is_refused(tmp_path, over):
    with pytest.raises(SystemExit):
        train_page_probe.main(job(tmp_path, pages(), **over), available_fn=PLENTY)
