import copy
import json
import os

import numpy as np
import pytest

import pay_dataset as D
import pay_features as F
from helpers import IDS, rows_for, write_export, write_manifest, write_split


def test_parity_passes_and_a_tampered_vector_is_caught():
    rows = rows_for('train', 1, 50, '2026-09-10T12:00:00.000Z')
    assert D.verify_parity(rows, F.load_defs()) == 50
    bad = copy.deepcopy(rows)
    bad[7]['vector'][3] = 0.123
    with pytest.raises(D.ParityMismatch):
        D.verify_parity(bad, F.load_defs())


def test_parity_catches_a_short_vector():
    rows = rows_for('train', 1, 5, '2026-09-10T12:00:00.000Z')
    rows[2]['vector'] = rows[2]['vector'][:-1]
    with pytest.raises(D.ParityMismatch, match='length'):
        D.verify_parity(rows, F.load_defs())


def test_split_integrity_accounts_labels_and_time():
    a = rows_for('train', 1, 20, '2026-09-10T12:00:00.000Z')
    b = rows_for('validation', 2, 20, '2026-10-01T12:00:00.000Z', start=1000)
    D.assert_split_integrity({'train': a, 'validation': b})
    leak = copy.deepcopy(b)
    leak[0]['accountId'] = a[0]['accountId']
    with pytest.raises(D.SplitIntegrityError, match='account'):
        D.assert_split_integrity({'train': a, 'validation': leak})
    same_label = copy.deepcopy(b)
    lab = next(r['labelId'] for r in a if r['labelId'])
    same_label[0]['labelId'] = lab
    with pytest.raises(D.SplitIntegrityError, match='label'):
        D.assert_split_integrity({'train': a, 'validation': same_label})
    early = copy.deepcopy(b)
    early[0]['ts'] = '2026-09-01T00:00:00.000Z'
    with pytest.raises(D.SplitIntegrityError, match='time'):
        D.assert_split_integrity({'train': a, 'validation': early})


def test_split_integrity_uses_the_rows_timestamps_not_the_anchors():
    # A21: rows may run past their split's anchor (the live window); only the actual max/min timestamps decide.
    a = rows_for('train', 1, 20, '2026-09-10T12:00:00.000Z')
    a[3]['ts'] = '2026-09-10T12:09:00.000Z'                      # 9 min past the train anchor: still before validation
    c = rows_for('test', 3, 20, '2026-10-22T12:00:00.000Z', start=2000)
    b = rows_for('validation', 2, 20, '2026-10-01T12:00:00.000Z', start=1000)
    D.assert_split_integrity({'train': a, 'validation': b, 'test': c})
    late = copy.deepcopy(a)
    late[5]['ts'] = '2026-10-01T12:00:00.000Z'                   # equal to validation's earliest row: not strictly before
    with pytest.raises(D.SplitIntegrityError, match='time order violated: train'):
        D.assert_split_integrity({'train': late, 'validation': b, 'test': c})
    skip = copy.deepcopy(a)
    skip[5]['ts'] = '2026-10-25T00:00:00.000Z'                   # after test's earliest row, too (every ordered pair is checked)
    b_late = copy.deepcopy(b)
    with pytest.raises(D.SplitIntegrityError, match='time order'):
        D.assert_split_integrity({'train': skip, 'validation': b_late, 'test': c})
    bad = copy.deepcopy(a)
    bad[0]['ts'] = 'yesterday'
    with pytest.raises(D.SplitIntegrityError, match='timestamp'):
        D.assert_split_integrity({'train': bad, 'validation': b})


def test_split_integrity_checkout_overlap():
    a = rows_for('train', 1, 20, '2026-09-10T12:00:00.000Z')
    b = rows_for('validation', 2, 20, '2026-10-01T12:00:00.000Z', start=1000)
    b[1]['checkoutId'] = a[1]['checkoutId']
    with pytest.raises(D.SplitIntegrityError, match='checkout'):
        D.assert_split_integrity({'train': a, 'validation': b})


def test_matrix_reads_only_the_vector():
    # A19: grouping fields (runId, accountId, labelId, pattern, persona) never reach the feature matrix.
    rows = rows_for('train', 1, 30, '2026-09-10T12:00:00.000Z')
    X, y = D.matrix(rows)
    assert X.dtype == np.float32 and y.dtype == np.int8 and X.shape == (30, len(IDS))
    assert np.array_equal(X, np.asarray([r['vector'] for r in rows], dtype=np.float32))
    other = copy.deepcopy(rows)
    for i, r in enumerate(other):
        r.update({'runId': 'PCAL-9%d' % i, 'accountId': 'BYR-X%d' % i, 'labelId': 'PGT-X-%d' % i, 'pattern': 'card_testing', 'persona': 'gifter',
                  'seed': 99, 'checkoutId': 'CHK-X%d' % i, 'ts': '2030-01-01T00:00:00.000Z', 'yTruth': 1, 'yDispute': 1})
    X2, y2 = D.matrix(other)
    assert np.array_equal(X, X2) and np.array_equal(y, y2)
    stripped = [{'vector': r['vector'], 'y': r['y']} for r in rows]
    X3, _ = D.matrix(stripped)
    assert np.array_equal(X, X3)
    ragged = copy.deepcopy(rows)
    ragged[4]['vector'] = ragged[4]['vector'] + [0.5]
    with pytest.raises(ValueError, match='vector'):
        D.matrix(ragged)
    nonbinary = copy.deepcopy(rows)
    nonbinary[0]['y'] = 2
    with pytest.raises(ValueError, match='target'):
        D.matrix(nonbinary)


def test_load_export_reads_the_four_listed_splits(tmp_path):
    write_export(str(tmp_path), n=30)
    # a stale file the manifest does not list is never read
    (tmp_path / 'stale.jsonl').write_text('not json\n')
    manifest, splits = D.load_export(str(tmp_path))
    assert set(splits) == set(D.SPLITS) and all(len(splits[n]) == 30 for n in D.SPLITS)
    assert manifest['splits']['train']['file'] == 'train.jsonl'


def _manifest(path):
    return json.loads((path / 'manifest.json').read_text())


def test_load_export_requires_all_four_splits(tmp_path):
    write_export(str(tmp_path), n=20)
    m = _manifest(tmp_path)
    del m['splits']['calibration']                               # a partial export (e.g. --splits train,validation,test)
    write_manifest(str(tmp_path), m)
    with pytest.raises(D.ExportInvalid, match='calibration'):
        D.load_export(str(tmp_path))


def test_load_export_refuses_unlisted_or_unsafe_files_and_stale_contents(tmp_path):
    write_export(str(tmp_path), n=20)
    m = _manifest(tmp_path)
    m['splits']['test']['file'] = '../test.jsonl'
    write_manifest(str(tmp_path), m)
    with pytest.raises(D.ExportInvalid, match='file'):
        D.load_export(str(tmp_path))
    m['splits']['test']['file'] = 'test.jsonl'
    m['splits']['test']['rows'] = 21                             # the file on disk is not the one the manifest describes
    write_manifest(str(tmp_path), m)
    with pytest.raises(D.ExportInvalid, match='rows'):
        D.load_export(str(tmp_path))
    m['splits']['test']['rows'] = 20
    m['splits']['test']['positives'] += 1
    write_manifest(str(tmp_path), m)
    with pytest.raises(D.ExportInvalid, match='label stats'):
        D.load_export(str(tmp_path))


def test_load_export_refuses_rows_of_another_split_or_seed(tmp_path):
    write_export(str(tmp_path), n=20)
    m = _manifest(tmp_path)
    rows = rows_for('validation', 2, 20, '2026-10-01T12:00:00.000Z', start=10000)
    rows[0]['split'] = 'train'
    write_split(str(tmp_path), m, 'validation', rows)
    write_manifest(str(tmp_path), m)
    with pytest.raises(D.ExportInvalid, match='split'):
        D.load_export(str(tmp_path))
    rows[0]['split'] = 'validation'
    write_split(str(tmp_path), m, 'validation', rows)
    m['splits']['validation']['seeds'] = [77]
    write_manifest(str(tmp_path), m)
    with pytest.raises(D.ExportInvalid, match='seed'):
        D.load_export(str(tmp_path))


def test_load_export_requires_one_features_version(tmp_path):
    write_export(str(tmp_path), n=20)
    m = _manifest(tmp_path)
    m['splits']['validation']['featuresVersion'] = 'pay-features-v0'
    write_manifest(str(tmp_path), m)
    with pytest.raises(D.ExportInvalid, match='featuresVersion'):
        D.load_export(str(tmp_path))


def test_load_split_defaults_to_the_split_name(tmp_path):
    write_export(str(tmp_path), n=10)
    assert len(D.load_split(str(tmp_path), 'test')) == 10
    assert os.path.exists(tmp_path / 'test.jsonl')
