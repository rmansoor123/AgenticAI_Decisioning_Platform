"""Scores model vectors with an ONNX file in process (offline evaluation and the benchmark; plan P4 rulings 2, 16-17)."""
import argparse
import json
import sys

import numpy as np

from pay_shared import onnx_probabilities


def score_rows(onnx_bytes, rows):
    if not rows:
        return []
    probs = onnx_probabilities(onnx_bytes, np.asarray([r['vector'] for r in rows], dtype=np.float32))
    return [{'id': r['id'], 'p': float(p)} for r, p in zip(rows, probs)]


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument('--model', required=True)
    ap.add_argument('--in', dest='inp', required=True)
    ap.add_argument('--out', required=True)
    a = ap.parse_args(argv)
    with open(a.model, 'rb') as f:
        b = f.read()
    with open(a.inp, encoding='utf-8') as f:
        rows = [json.loads(line) for line in f if line.strip()]
    with open(a.out, 'w', encoding='utf-8') as f:
        for o in score_rows(b, rows):
            f.write(json.dumps(o) + '\n')
    return 0


if __name__ == '__main__':
    sys.exit(main())
