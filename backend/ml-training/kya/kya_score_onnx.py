"""Scores vectors with an ONNX file in this process, for the offline evaluation (plan K3 Tasks 6 and 7). Lines in: {id, vector};
lines out: {id, p}."""
import argparse
import json
import sys

import numpy as np

from kya_shared import onnx_probabilities


def score_rows(onnx_bytes, rows):
    if not rows:
        return []
    probs = onnx_probabilities(onnx_bytes, np.asarray([r['vector'] for r in rows], dtype=np.float32))
    return [{'id': r['id'], 'p': float(p)} for r, p in zip(rows, probs)]


def main(argv=None):
    ap = argparse.ArgumentParser(description='Score vectors with kya-risk-v1 (offline).')
    for flag in ('--model', '--in', '--out'):
        ap.add_argument(flag, required=True)
    a = vars(ap.parse_args(argv))
    with open(a['model'], 'rb') as f:
        model = f.read()
    with open(a['in'], encoding='utf-8') as f:
        rows = [json.loads(line) for line in f if line.strip()]
    with open(a['out'], 'w', encoding='utf-8') as f:
        f.writelines(json.dumps(o) + '\n' for o in score_rows(model, rows))
    return 0


if __name__ == '__main__':
    sys.exit(main())
