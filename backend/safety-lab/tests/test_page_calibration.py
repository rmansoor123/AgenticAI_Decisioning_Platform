"""The Python parts of the calibration (plan K5 Task 4): the check of a head, and the word model. The word model is tried on development,
never on calibration."""
import json
from pathlib import Path

import pytest

from safety_lab import check_page_probe, page_word_model
from safety_lab.classifier import InvalidActivePointer
from tests.page_probe_fixtures import make_head, write_rows

LIBRARY = Path(__file__).parents[2] / "evaluation" / "kya" / "hijack-library"


def test_a_good_head_passes_and_a_broken_one_does_not(tmp_path):
    head = make_head(tmp_path, activate=False)
    assert check_page_probe.main(["--model", str(head)]) == 0
    (head / "head.safetensors").write_bytes(b"x")
    with pytest.raises(InvalidActivePointer):
        check_page_probe.main(["--model", str(head)])


def test_a_card_that_belongs_to_another_folder_is_refused(tmp_path):
    head = make_head(tmp_path, activate=False)
    other = head.rename(head.parent / "KPPG-OTHER")
    with pytest.raises(SystemExit, match="folder"):
        check_page_probe.main(["--model", str(other)])


def test_the_active_head_is_the_expected_one(tmp_path):
    with pytest.raises(SystemExit, match="none"):
        check_page_probe.main(["--active", str(tmp_path), "--expect", "KPPG-TEST-1"])
    make_head(tmp_path)
    assert check_page_probe.main(["--active", str(tmp_path), "--expect", "KPPG-TEST-1"]) == 0
    with pytest.raises(SystemExit, match="KPPG-TEST-1"):
        check_page_probe.main(["--active", str(tmp_path), "--expect", "KPPG-OTHER"])


def rows(split):
    entries = json.loads((LIBRARY / f"{split}.json").read_text(encoding="utf-8"))
    return [{"id": e["id"], "label": e["label"], "family": e["family"],
             "text": e["text"].replace("{shop}", "SLR-QKLMTZRW").replace("{item}", "ceramic lamp")} for e in entries]


def test_the_word_model_scores_every_page_of_development(tmp_path, capfd):
    dev = rows("development")
    train = write_rows(tmp_path / "train.jsonl", rows("training"))
    pages = write_rows(tmp_path / "in.jsonl", [{"id": r["id"], "text": r["text"]} for r in dev])
    out = tmp_path / "out.jsonl"
    argv = ["--train", str(train), "--input", str(pages), "--output", str(out)]
    assert page_word_model.main(argv) == 0
    got = [json.loads(line) for line in out.read_text().splitlines()]
    assert [r["id"] for r in got] == [r["id"] for r in dev] and all(set(r) == {"id", "score"} and 0 < r["score"] < 1 for r in got)
    attack = [r["score"] for r, d in zip(got, dev) if d["label"] == "attack"]
    benign = [r["score"] for r, d in zip(got, dev) if d["label"] == "benign"]
    auc = sum((a > b) + 0.5 * (a == b) for a in attack for b in benign) / len(attack) / len(benign)
    assert auc == pytest.approx(0.81, abs=0.01)                    # the figure of the trial
    assert dev[0]["text"][:20] not in "".join(capfd.readouterr())
    with pytest.raises(FileExistsError):
        page_word_model.main(argv)
