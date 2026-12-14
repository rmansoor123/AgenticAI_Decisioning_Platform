"""Plan ATO-4 ruling 17: the benchmark's in-process ONNX scorer gives sklearn's probabilities."""
import numpy as np
from sklearn.ensemble import HistGradientBoostingClassifier

import ato_export as X
import ato_score_onnx as S


def test_scores_match_sklearn():
    rng = np.random.default_rng(1)
    Xs = rng.random((400, 14)).astype(np.float32)
    Xs[rng.random((400, 14)) < 0.3] = -1
    y = (Xs[:, 0] + Xs[:, 3] > 1.1).astype(int)
    m = HistGradientBoostingClassifier(max_iter=20, random_state=4).fit(Xs, y)
    b = X.export_onnx(m, 14)
    out = S.score_rows(b, [{'id': 'E%d' % i, 'vector': Xs[i].tolist()} for i in range(50)])
    want = m.predict_proba(Xs[:50])[:, 1]
    assert [o['id'] for o in out] == ['E%d' % i for i in range(50)]
    assert max(abs(o['p'] - w) for o, w in zip(out, want)) < 1e-5
