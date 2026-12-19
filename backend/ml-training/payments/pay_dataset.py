"""Training export loading, parity on every row and split integrity (plan P4 rulings 4-6; amendments A19-A21).

The trainer reads only the split files the manifest lists, requires all four splits and one featuresVersion (A20), checks
the files against the manifest's row and label counts (a stale file from an earlier export is refused), requires pairwise
disjoint manifest seed sets and the calibration split to be exactly the calibration seeds 1101-1106 (R3: the bands are
chosen there), re-computes every row's vector with pay_features.py (parity), asserts account/label/checkout disjointness and
strict time order on the rows' actual timestamps (A21), and builds the feature matrix from `vector` alone (A19)."""
import json
import math
import os

import numpy as np

import pay_features as F

SPLITS = ('train', 'validation', 'test', 'calibration')
LABEL_STAT_KEYS = ('positives', 'positivesBySource', 'benignWithDisputeLabel')
CALIBRATION_SEEDS = tuple(range(1101, 1107))     # evaluation/payments/seeds.js PAY_CALIBRATION_SEEDS = PAY_MODEL_BAND_SEEDS (R3)


class ParityMismatch(Exception):
    code = 'parity_mismatch'


class SplitIntegrityError(Exception):
    code = 'split_integrity'


class ExportInvalid(Exception):
    code = 'export_invalid'


def load_manifest(data_dir):
    with open(os.path.join(data_dir, 'manifest.json'), encoding='utf-8') as f:
        return json.load(f)


def load_split(data_dir, name, file=None):
    with open(os.path.join(data_dir, file or '%s.jsonl' % name), encoding='utf-8') as f:
        return [json.loads(line) for line in f if line.strip()]


def label_stats(rows):
    """The export's per-split tally (evaluation/payments/training-export.js): positives by source and benign rows that carry
    a dispute label (benign = no ground-truth label)."""
    by = {'truth_only': 0, 'dispute_only': 0, 'both': 0}
    for r in rows:
        if int(r['y']):
            by['both' if r['yTruth'] and r['yDispute'] else 'truth_only' if r['yTruth'] else 'dispute_only'] += 1
    return {'positives': sum(int(r['y']) for r in rows), 'positivesBySource': by,
            'benignWithDisputeLabel': sum(1 for r in rows if not r.get('labelId') and r['yDispute'])}


def _split_file(name, entry):
    f = entry.get('file')
    if not isinstance(f, str) or not f.endswith('.jsonl') or os.path.basename(f) != f or f.startswith('.'):
        raise ExportInvalid('manifest split %s: file must be a plain .jsonl name in the export folder' % name)
    return f


def assert_seed_sets(manifest, calibration_seeds=CALIBRATION_SEEDS):
    """The manifest's split seed sets are pairwise disjoint and the calibration split is exactly `calibration_seeds`
    (raises SplitIntegrityError). Returns the verified calibration seeds, sorted."""
    sets = {n: set(manifest['splits'][n].get('seeds') or []) for n in SPLITS}
    for i, a in enumerate(SPLITS):
        for b in SPLITS[i + 1:]:
            if sets[a] & sets[b]:
                raise SplitIntegrityError('seed overlap between %s and %s' % (a, b))
    if sorted(sets['calibration']) != sorted(calibration_seeds):
        raise SplitIntegrityError('calibration seeds must be exactly %d-%d (the band seeds)' % (min(calibration_seeds), max(calibration_seeds)))
    return sorted(sets['calibration'])


def load_export(data_dir):
    """(manifest, {split: rows}) for exactly the four splits the manifest lists (A20). Refuses a partial export, an unknown
    split, more than one featuresVersion, overlapping seed sets or calibration seeds other than 1101-1106
    (SplitIntegrityError), a file outside the export folder, and a file whose rows, splits, seeds or label
    counts differ from the manifest (a stale file left by an earlier export)."""
    manifest = load_manifest(data_dir)
    listed = manifest.get('splits') or {}
    missing = [n for n in SPLITS if n not in listed]
    if missing:
        raise ExportInvalid('manifest lacks split(s) %s: a partial export cannot train' % ','.join(missing))
    unknown = sorted(set(listed) - set(SPLITS))
    if unknown:
        raise ExportInvalid('manifest lists unknown split(s) %s' % ','.join(unknown))
    versions = {manifest.get('featuresVersion')} | {listed[n]['featuresVersion'] for n in SPLITS if 'featuresVersion' in listed[n]}
    if len(versions) != 1 or None in versions:
        raise ExportInvalid('the export must carry one featuresVersion, found %s' % sorted(map(str, versions)))
    assert_seed_sets(manifest)
    files = {n: _split_file(n, listed[n]) for n in SPLITS}
    if len(set(files.values())) != len(files):
        raise ExportInvalid('two splits name the same file')
    splits = {}
    for n in SPLITS:
        rows = load_split(data_dir, n, files[n])
        entry = listed[n]
        if len(rows) != entry.get('rows'):
            raise ExportInvalid('%s: %d rows on disk, manifest says %s rows' % (n, len(rows), entry.get('rows')))
        if any(r.get('split') != n for r in rows):
            raise ExportInvalid('%s: a row belongs to another split' % n)
        seeds = set(entry.get('seeds') or [])
        if any(r.get('seed') not in seeds for r in rows):
            raise ExportInvalid('%s: a row has a seed the manifest does not list' % n)
        got = label_stats(rows)
        if any(got[k] != entry.get(k) for k in LABEL_STAT_KEYS):
            raise ExportInvalid('%s: label stats on disk differ from the manifest' % n)
        splits[n] = rows
    return manifest, splits


def verify_parity(rows, defs, tol=1e-9):
    ids = F.model_feature_ids(defs)
    for r in rows:
        if len(r['vector']) != len(ids):
            raise ParityMismatch('%s:%s vector length %d, expected %d' % (r.get('split'), r.get('checkoutId'), len(r['vector']), len(ids)))
        vec = F.to_model_vector(F.compute_signals(r['event'], r['inputs'], defs), ids)
        for fid, a, b in zip(ids, vec, r['vector']):
            if not math.isclose(a, float(b), rel_tol=tol, abs_tol=tol):
                raise ParityMismatch('%s:%s:%s python=%r node=%r' % (r.get('split'), r.get('checkoutId'), fid, a, b))
    return len(rows)


def _ts(r):
    try:
        return F.ts_ms(r['ts'])
    except (TypeError, ValueError, AttributeError, KeyError):
        raise SplitIntegrityError('bad timestamp on %s' % r.get('checkoutId'))


def assert_split_integrity(splits):
    """Disjoint accounts, labels and checkouts across every pair of splits, and strict time order over the rows' actual
    timestamps (A21): every row of an earlier split is strictly before every row of a later one (ruling 6 order)."""
    names = [n for n in SPLITS if n in splits]
    accounts = {n: {r['accountId'] for r in splits[n]} for n in names}
    labels = {n: {r['labelId'] for r in splits[n] if r.get('labelId')} for n in names}
    checkouts = {n: {r['checkoutId'] for r in splits[n]} for n in names}
    for i, a in enumerate(names):
        for b in names[i + 1:]:
            if accounts[a] & accounts[b]:
                raise SplitIntegrityError('account overlap between %s and %s' % (a, b))
            if labels[a] & labels[b]:
                raise SplitIntegrityError('label overlap between %s and %s' % (a, b))
            if checkouts[a] & checkouts[b]:
                raise SplitIntegrityError('checkout overlap between %s and %s' % (a, b))
    span = {n: (min(map(_ts, splits[n])), max(map(_ts, splits[n]))) for n in names if splits[n]}
    ordered = [n for n in names if n in span]
    for i, a in enumerate(ordered):
        for b in ordered[i + 1:]:
            if span[a][1] >= span[b][0]:
                raise SplitIntegrityError('time order violated: %s is not strictly before %s' % (a, b))


def matrix(rows, target='y'):
    """(X float32, y int8) from each row's `vector` and target only (A19): no grouping field (runId, accountId, labelId,
    pattern, persona, seed, ts) is read."""
    if not rows:
        raise ValueError('no rows')
    n = len(rows[0]['vector'])
    if any(len(r['vector']) != n for r in rows):
        raise ValueError('ragged vector lengths')
    X = np.asarray([r['vector'] for r in rows], dtype=np.float32)
    ys = [int(r[target]) for r in rows]
    if any(v not in (0, 1) for v in ys):
        raise ValueError('target %s must be 0 or 1' % target)
    return X, np.asarray(ys, dtype=np.int8)
