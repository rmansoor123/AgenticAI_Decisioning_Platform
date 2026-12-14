"""Training export loading, parity on every row and split integrity (plan ATO-4 rulings 3-4)."""
import json
import math
import os

import numpy as np

import ato_features as F

SPLITS = ('train', 'validation', 'test')


class ParityMismatch(Exception):
    code = 'parity_mismatch'


class SplitIntegrityError(Exception):
    code = 'split_integrity'


def load_manifest(data_dir):
    with open(os.path.join(data_dir, 'manifest.json'), encoding='utf-8') as f:
        return json.load(f)


def load_split(data_dir, name):
    with open(os.path.join(data_dir, '%s.jsonl' % name), encoding='utf-8') as f:
        return [json.loads(line) for line in f if line.strip()]


def verify_parity(rows, defs, tol=1e-9):
    ids = F.model_feature_ids(defs)
    for r in rows:
        vec = F.to_model_vector(F.compute_signals(r['event'], r['inputs'], defs), ids)
        for fid, a, b in zip(ids, vec, r['vector']):
            if not math.isclose(a, float(b), rel_tol=tol, abs_tol=tol):
                raise ParityMismatch('%s:%s:%s python=%r node=%r' % (r.get('split'), r.get('eventId'), fid, a, b))
    return len(rows)


def assert_split_integrity(splits):
    names = [n for n in SPLITS if n in splits]
    sellers = {n: {r['sellerId'] for r in splits[n]} for n in names}
    campaigns = {n: {r['campaignId'] for r in splits[n] if r.get('campaignId')} for n in names}
    for i, a in enumerate(names):
        for b in names[i + 1:]:
            if sellers[a] & sellers[b]:
                raise SplitIntegrityError('seller overlap between %s and %s' % (a, b))
            if campaigns[a] & campaigns[b]:
                raise SplitIntegrityError('campaign overlap between %s and %s' % (a, b))
    for a, b in zip(names, names[1:]):
        if max(r['ts'] for r in splits[a]) >= min(r['ts'] for r in splits[b]):
            raise SplitIntegrityError('time order violated: %s is not strictly before %s' % (a, b))


def matrix(rows):
    X = np.asarray([r['vector'] for r in rows], dtype=np.float32)
    y = np.asarray([int(r['label']) for r in rows], dtype=np.int8)
    return X, y
