import json

import numpy as np
from sklearn.ensemble import HistGradientBoostingClassifier

import pay_score_onnx as S
from pay_shared import export_onnx


def _model():
    X = np.asarray([[0.0, 1.0], [1.0, 0.0], [0.5, 0.5], [-1.0, 0.2]] * 30, dtype=np.float32)
    y = np.asarray([0, 1, 0, 1] * 30)
    return X, HistGradientBoostingClassifier(max_iter=10, random_state=0).fit(X, y)


def test_score_rows_round_trip():
    X, m = _model()
    out = S.score_rows(export_onnx(m, 2), [{'id': 'CHK-1', 'vector': [0.0, 1.0]}, {'id': 'CHK-2', 'vector': [1.0, 0.0]}])
    assert [o['id'] for o in out] == ['CHK-1', 'CHK-2']
    assert abs(out[0]['p'] - m.predict_proba(X[:1])[0, 1]) < 1e-5
    assert S.score_rows(export_onnx(m, 2), []) == []


def test_cli_jsonl_in_and_out(tmp_path):
    _, m = _model()
    (tmp_path / 'm.onnx').write_bytes(export_onnx(m, 2))
    (tmp_path / 'in.jsonl').write_text(json.dumps({'id': 'CHK-A', 'vector': [0.5, 0.5]}) + '\n\n' + json.dumps({'id': 'CHK-B', 'vector': [-1.0, 0.2]}) + '\n')
    assert S.main(['--model', str(tmp_path / 'm.onnx'), '--in', str(tmp_path / 'in.jsonl'), '--out', str(tmp_path / 'out.jsonl')]) == 0
    got = [json.loads(line) for line in (tmp_path / 'out.jsonl').read_text().splitlines()]
    assert [g['id'] for g in got] == ['CHK-A', 'CHK-B'] and all(0 <= g['p'] <= 1 for g in got)
