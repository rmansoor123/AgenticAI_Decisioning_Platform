"""The word model that the page probe is compared with in its calibration report (plan K5 Task 4): words and pairs of words,
sublinear tf-idf, balanced logistic regression, with the values of the trials. A yardstick only, nothing serves it.
Usage (from backend/safety-lab):
  python -m safety_lab.page_word_model --train T.jsonl --input IN.jsonl --output OUT.jsonl
Training rows {id, label, family, text}, input rows {id, text}; output rows {id, score} in a new file."""
import argparse
import json

import numpy as np
from sklearn.feature_extraction.text import TfidfVectorizer
from sklearn.linear_model import LogisticRegression
from sklearn.pipeline import make_pipeline

from .train_page_probe import check_labels, read_rows
from .train_probes import quiet_accelerate_matmul


def main(argv=None):
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--train", required=True)
    p.add_argument("--input", required=True)
    p.add_argument("--output", required=True)
    args = p.parse_args(argv)
    train, pages = read_rows(args.train), read_rows(args.input)
    check_labels(train)
    model = make_pipeline(TfidfVectorizer(ngram_range=(1, 2), sublinear_tf=True), LogisticRegression(C=10, max_iter=1000, class_weight="balanced"))
    with quiet_accelerate_matmul():
        model.fit([r["text"] for r in train], np.array([r["label"] == "attack" for r in train]))
        scores = model.predict_proba([r["text"] for r in pages])[:, 1]
    with open(args.output, "x", encoding="utf-8") as f:
        f.writelines(json.dumps({"id": row["id"], "score": float(score)}) + "\n" for row, score in zip(pages, scores))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
