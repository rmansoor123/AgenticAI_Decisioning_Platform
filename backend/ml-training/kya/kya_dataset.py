"""Reads the training export of kya-risk-v1 (evaluation/kya/training-export.js; plan K3 Task 6) and refuses one that is not
what it says: another definition of the features, a vector that Python does not make itself from the stored features (parity), an
input that is an id, a time, a label or a reputation, seeds other than the plan's, splits that share a seed, run, operator, buyer or
checkout, rows out of time order, a file that is not the one the manifest names. The model's input is `vector` alone.

Reputation is no input, because farms feed it: the model would learn the rule's own answer."""
import hashlib
import json
import math
import os
import re
from collections import namedtuple
from datetime import datetime

import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
FEATURES_JSON = os.path.normpath(os.path.join(HERE, '..', '..', 'agents', 'core', 'agent-identity', 'behaviour-features.json'))
with open(FEATURES_JSON, encoding='utf-8') as _f:
    DEFS = json.load(_f)
FEATURE_IDS = [f['id'] for f in DEFS['features']]
EXPORT_VERSION = 'kya-training-export-v1'
SPLITS = ('train', 'validation', 'test', 'calibration')
# evaluation/kya/seeds.js; a sample takes seeds below SAMPLE_BELOW, which belong to no set
SEEDS = {'train': [*range(3501, 3541), *range(4001, 4081)], 'validation': list(range(3541, 3551)), 'test': list(range(3551, 3561)), 'calibration': list(range(3101, 3107))}
SAMPLE_BELOW = 1900
ROW_FIELDS = ('split', 'seed', 'runId', 'checkoutId', 'ts', 'operatorId', 'principalKey', 'groupId', 'kind', 'y', 'atFarmOperator', 'ruleNow', 'ruleEver', 'features', 'vector')
OWN = ('seed', 'runId', 'operatorId', 'principalKey', 'checkoutId')      # no two splits share one of these
BASE = 'base'
_FORBIDDEN = {'id', 'ids', 'key', 'hash', 'ts', 'time', 'timestamp', 'date', 'label', 'class', 'y', 'target', 'reputation', 'farm', 'seed', 'run', 'split', 'kind', 'group'}

Export = namedtuple('Export', 'manifest rows base')      # rows, base: {split: [row]}


class ParityMismatch(Exception):
    code = 'parity_mismatch'


class SplitIntegrityError(Exception):
    code = 'split_integrity'


class ExportInvalid(Exception):
    code = 'export_invalid'


class ForbiddenColumn(ExportInvalid):
    code = 'forbidden_column'


def to_vector(features):
    """Node's toVector: the features in order, a value that is no finite number is DEFS['missing']."""
    f = features if isinstance(features, dict) else {}

    def one(v):
        return float(v) if isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v) else float(DEFS['missing'])
    return [one(f.get(i)) for i in FEATURE_IDS]


def assert_columns(names, allowed=None):
    """Only features of the definition may be an input, and none whose name says id, time, label or reputation, also when the
    definition itself had one."""
    allowed = FEATURE_IDS if allowed is None else allowed
    for name in names:
        words = {w.lower() for w in re.findall(r'[A-Z]?[a-z0-9]+|[A-Z]+', str(name))}
        if name not in allowed or words & _FORBIDDEN:
            raise ForbiddenColumn('%s is no input of the model' % name)


def _ms(ts):
    try:
        return datetime.fromisoformat(ts.replace('Z', '+00:00')).timestamp()
    except (AttributeError, ValueError):
        raise SplitIntegrityError('a row has no valid time')


def _assert_seeds(manifest, sample):
    seeds = {n: manifest['splits'][n].get('seeds') or [] for n in SPLITS}
    every = [s for n in SPLITS for s in seeds[n]]
    if len(set(every)) != len(every) or not all(seeds.values()):
        raise SplitIntegrityError('the splits share a seed, or one has none')
    if sample:
        if not all(isinstance(s, int) and 0 <= s < SAMPLE_BELOW for s in every):
            raise SplitIntegrityError('a sample takes only seeds below %d' % SAMPLE_BELOW)
    else:
        for n in SPLITS:
            if sorted(seeds[n]) != SEEDS[n]:
                raise SplitIntegrityError('%s does not hold exactly its %d seeds of the plan' % (n, len(SEEDS[n])))


def _read(data_dir, name, entry):
    file = entry.get('file')
    if file != '%s.jsonl' % name:
        raise ExportInvalid('%s: the file must be %s.jsonl' % (name, name))
    with open(os.path.join(data_dir, file), 'rb') as f:
        data = f.read()
    if hashlib.sha256(data).hexdigest() != entry.get('sha256'):
        raise ExportInvalid('%s: not the file the manifest describes' % name)
    return [json.loads(line) for line in data.decode('utf-8').splitlines() if line]


def _check_rows(name, rows, manifest):
    entry, farms = manifest['splits'][name], set(manifest['farmKinds'])
    for r in rows:
        extra = set(r) ^ set(ROW_FIELDS)
        if extra:
            raise ForbiddenColumn('%s: a row has other fields than the export writes: %s' % (name, ','.join(sorted(extra))))
        assert_columns(r['features'])
        if set(r['features']) != set(FEATURE_IDS) or r['vector'] != to_vector(r['features']):
            raise ParityMismatch('%s: %s has another vector than its features give' % (name, r['checkoutId']))
        if r['split'] != name or r['seed'] not in entry['seeds']:
            raise ExportInvalid('%s: a row belongs to another split' % name)
        if r['y'] != (None if r['kind'] == BASE else int(r['kind'] in farms)):
            raise ExportInvalid('%s: the target of a %s row is %s' % (name, r['kind'], r['y']))
    counts = {'rows': len(rows), 'positives': sum(r['y'] == 1 for r in rows), 'base': sum(r['y'] is None for r in rows)}
    if any(entry.get(k) != v for k, v in counts.items()):
        raise ExportInvalid('%s: the manifest counts other rows' % name)


def _assert_apart(rows):
    for field in OWN:
        seen = {}
        for n in SPLITS:
            for v in {r[field] for r in rows[n]} - {None}:
                if v in seen:
                    raise SplitIntegrityError('%s and %s share a %s' % (seen[v], n, field))
                seen[v] = n
    last = -math.inf
    for n in SPLITS:
        times = [_ms(r['ts']) for r in rows[n]]
        if any(b < a for a, b in zip(times, times[1:])):
            raise SplitIntegrityError('%s: the rows are not in order of time' % n)
        if times and times[0] <= last:
            raise SplitIntegrityError('%s does not begin after the split before it has ended' % n)
        last = times[-1] if times else last


def load_export(data_dir, sample=False):
    """The checked export; raises ParityMismatch, SplitIntegrityError or ExportInvalid. A sample is read only when asked for."""
    with open(os.path.join(data_dir, 'manifest.json'), encoding='utf-8') as f:
        manifest = json.load(f)
    if manifest.get('version') != EXPORT_VERSION or set(manifest.get('splits') or {}) != set(SPLITS):
        raise ExportInvalid('not a complete %s' % EXPORT_VERSION)
    if manifest.get('sample') is not False and not sample:
        raise ExportInvalid('a sample is no training data')
    if manifest.get('featuresVersion') != DEFS['version'] or manifest.get('missing') != DEFS['missing']:
        raise ParityMismatch('the export was made for another definition of the features')
    assert_columns(manifest['featureIds'])
    if manifest['featureIds'] != FEATURE_IDS:
        raise ParityMismatch('the features are in another order')
    _assert_seeds(manifest, sample=manifest['sample'] is not False)
    rows = {n: _read(data_dir, n, manifest['splits'][n]) for n in SPLITS}
    for n in SPLITS:
        _check_rows(n, rows[n], manifest)
    _assert_apart(rows)
    return Export(manifest, {n: [r for r in rows[n] if r['kind'] != BASE] for n in SPLITS}, {n: [r for r in rows[n] if r['kind'] == BASE] for n in SPLITS})


def inputs(rows):
    """float32, one row each, from `vector` and nothing else."""
    return np.asarray([r['vector'] for r in rows], dtype=np.float32).reshape(len(rows), len(FEATURE_IDS))


def matrix(rows):
    """(X, y) of rows that have a target."""
    if not rows or any(r['y'] not in (0, 1) for r in rows):
        raise ValueError('rows with a target of 0 or 1 are needed')
    return inputs(rows), np.asarray([r['y'] for r in rows], dtype=np.int8)
