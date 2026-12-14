"""Plan ATO-4 ruling 3: the Python port computes the same signals and model vector as the Node scorer on every case of
the committed fixture (generated from the production scoring path)."""
import json
import math
import os

import ato_features as F

FIXTURE = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), 'fixtures', 'feature-parity.json')


def load():
    with open(FIXTURE, encoding='utf-8') as f:
        return json.load(f)


def close(a, b):
    if a is None or b is None:
        return a is None and b is None
    return math.isclose(float(a), float(b), rel_tol=1e-12, abs_tol=1e-12)


def test_defs_match_fixture():
    fx = load()
    defs = F.load_defs()
    assert defs['version'] == fx['featuresVersion']
    assert F.model_feature_ids(defs) == fx['modelFeatureIds']
    assert F.MISSING == fx['missing']


def test_every_case_matches():
    fx = load()
    defs = F.load_defs()
    ids = F.model_feature_ids(defs)
    assert len(fx['cases']) >= 120
    for c in fx['cases']:
        sig = F.compute_signals(c['event'], c['inputs'], defs)
        for fid, want in c['signal'].items():
            assert close(sig[fid], want), (c['name'], fid, sig[fid], want)
        vec = F.to_model_vector(sig, ids)
        assert all(close(a, b) for a, b in zip(vec, c['vector'])), c['name']


def test_transforms_edge_semantics():
    assert F.apply_transform({'kind': 'ramp', 'from': 2, 'to': 6}, None) is None
    assert F.apply_transform({'kind': 'ramp', 'from': 2, 'to': 6}, 4) == 0.5
    assert F.apply_transform({'kind': 'lookup', 'map': {'a': 0.2}, 'default': None}, 'zzz') is None
    assert F.apply_transform({'kind': 'max_ramp', 'windows': {'m15': [3, 10], 'h1': [5, 20]}}, {'m15': 10}) == 1.0
    assert F.apply_transform({'kind': 'max_ramp', 'windows': {'m15': [3, 10]}}, {}) == 0.0
