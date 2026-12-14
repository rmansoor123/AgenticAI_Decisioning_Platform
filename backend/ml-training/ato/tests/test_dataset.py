"""Plan ATO-4 rulings 3-4: every training row recomputes (parity_mismatch otherwise); splits are disjoint by seller and
whole campaign and strictly ordered in time (split_integrity otherwise)."""
import json
import os

import pytest

import ato_dataset as D
import ato_features as F
from helpers import write_export


def test_loads_and_verifies(tmp_path):
    write_export(str(tmp_path), copies=1)
    rows = D.load_split(str(tmp_path), 'train')
    assert rows and D.verify_parity(rows, F.load_defs()) == len(rows)
    X, y = D.matrix(rows)
    assert X.shape == (len(rows), 14) and X.dtype.name == 'float32' and set(y.tolist()) <= {0, 1}


def test_tampered_vector_is_rejected(tmp_path):
    write_export(str(tmp_path), copies=1)
    rows = D.load_split(str(tmp_path), 'train')
    rows[3]['vector'][0] = 0.123456
    with pytest.raises(D.ParityMismatch) as e:
        D.verify_parity(rows, F.load_defs())
    assert e.value.code == 'parity_mismatch'


def test_split_integrity(tmp_path):
    write_export(str(tmp_path), copies=1)
    splits = {n: D.load_split(str(tmp_path), n) for n in D.SPLITS}
    D.assert_split_integrity(splits)   # the helper export is valid
    bad = {n: [dict(r) for r in rows] for n, rows in splits.items()}
    bad['test'][0]['sellerId'] = bad['train'][0]['sellerId']
    with pytest.raises(D.SplitIntegrityError, match='seller'):
        D.assert_split_integrity(bad)
    bad = {n: [dict(r) for r in rows] for n, rows in splits.items()}
    pos = next(r for r in bad['validation'] if r['campaignId'])
    pos['campaignId'] = next(r['campaignId'] for r in bad['train'] if r['campaignId'])
    with pytest.raises(D.SplitIntegrityError, match='campaign'):
        D.assert_split_integrity(bad)
    bad = {n: [dict(r) for r in rows] for n, rows in splits.items()}
    bad['validation'][0]['ts'] = '2000-01-01T00:00:00.000Z'
    with pytest.raises(D.SplitIntegrityError, match='time'):
        D.assert_split_integrity(bad)
