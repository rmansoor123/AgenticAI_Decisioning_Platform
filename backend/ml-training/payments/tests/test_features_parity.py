"""Plan P4 ruling 4, layer 1 (Python side): pay_features.py reproduces every fixture case to 1e-12."""
import json
import math
import os

import pay_features as F

HERE = os.path.dirname(os.path.abspath(__file__))
FIXTURE = os.path.normpath(os.path.join(HERE, '..', 'fixtures', 'feature-parity.json'))


def load():
    with open(FIXTURE, encoding='utf-8') as f:
        return json.load(f)


def test_fixture_is_for_this_features_file():
    fx = load()
    defs = F.load_defs()
    assert fx['featuresVersion'] == defs['version']
    assert fx['featureIds'] == F.model_feature_ids(defs)
    assert len(fx['cases']) >= 120


def test_every_case_matches_node():
    fx = load()
    defs = F.load_defs()
    ids = F.model_feature_ids(defs)
    assert fx['cases']
    for c in fx['cases']:
        sig = F.compute_signals(c['event'], c['inputs'], defs)
        for fid in ids:
            a, b = sig[fid], c['signal'][fid]
            if b is None:
                assert a is None, (c['id'], fid, a)
            else:
                assert a is not None and math.isclose(a, b, rel_tol=0, abs_tol=1e-12), (c['id'], fid, a, b)
        vec = F.to_model_vector(sig, ids)
        assert len(vec) == len(c['vector'])
        assert all(math.isclose(x, float(y), abs_tol=1e-12) for x, y in zip(vec, c['vector'])), c['id']


def test_a_wrong_port_is_caught():
    # A3: a case strictly inside the ramp (a saturated 1.0 would be unchanged by a wrong upper end)
    fx = load()
    defs = F.load_defs()
    case = next(c for c in fx['cases'] if 0 < (c['signal'].get('device_cards_h24') or 0) < 1)
    original = F.ramp
    try:
        F.ramp = lambda x, lo, hi: original(x, lo, hi + 1)
        sig = F.compute_signals(case['event'], case['inputs'], defs)
        assert not math.isclose(sig['device_cards_h24'], case['signal']['device_cards_h24'], abs_tol=1e-12)
    finally:
        F.ramp = original
    sig = F.compute_signals(case['event'], case['inputs'], defs)
    assert math.isclose(sig['device_cards_h24'], case['signal']['device_cards_h24'], abs_tol=1e-12)


def test_missing_and_vector_shape():
    defs = F.load_defs()
    ids = F.model_feature_ids(defs)
    assert len(ids) == 19
    vec = F.to_model_vector({'card_velocity_h1': 0.5, 'card_devices_d7': None, 'device_cards_h24': float('nan')}, ids)
    assert vec[0] == 0.5 and vec[1] == F.MISSING and vec[2] == F.MISSING and len(vec) == 19
