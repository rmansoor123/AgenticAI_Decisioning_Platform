"""The loader of the kya-risk-v1 training export (plan K3 Task 6): what it refuses, and that Python makes Node's vectors."""
import copy
import json
import os

import numpy as np
import pytest

import kya_dataset as D
import kya_testdata as H

HERE = os.path.dirname(os.path.abspath(__file__))


def refused(data, error, sample=True):
    with pytest.raises(error) as e:
        D.load_export(str(data), sample=sample)
    return str(e.value)


def test_python_makes_the_vectors_node_made():
    with open(os.path.join(HERE, 'fixtures', 'vector-parity.json'), encoding='utf-8') as f:
        fixture = json.load(f)
    assert fixture['featuresVersion'] == D.DEFS['version'] and fixture['featureIds'] == D.FEATURE_IDS and len(fixture['rows']) == 50
    assert sum(-1 in r['vector'] for r in fixture['rows']) > 5
    for r in fixture['rows']:
        assert D.to_vector(r['features']) == r['vector']     # exactly equal: both read the same doubles


def test_to_vector_missing_values():
    ids = D.FEATURE_IDS
    assert D.to_vector({}) == D.to_vector(None) == [-1.0] * len(ids)
    for bad in (None, float('nan'), float('inf'), True, '3'):
        assert D.to_vector({ids[0]: bad, ids[1]: 0})[:2] == [-1.0, 0.0]


def test_a_good_export_loads_and_keeps_the_plan_below_apart(tmp_path):
    H.write_export(tmp_path)
    e = D.load_export(str(tmp_path), sample=True)
    assert set(e.rows) == set(D.SPLITS) and all(r['y'] in (0, 1) for n in D.SPLITS for r in e.rows[n])
    assert all(r['kind'] == 'base' for n in D.SPLITS for r in e.base[n]) and e.base['test']
    X, y = D.matrix(e.rows['train'])
    assert X.dtype == np.float32 and X.shape == (len(e.rows['train']), len(D.FEATURE_IDS)) and set(y) == {0, 1}


@pytest.mark.parametrize('name', ['operatorId', 'agentId', 'agent_id', 'runId', 'principalKey', 'ts', 'created_ts', 'label', 'y', 'farm_label', 'operatorReputation', 'operator_reputation', 'seed', 'kind', 'groupId'])
def test_an_id_label_time_or_reputation_is_no_input(tmp_path, name):
    H.write_export(tmp_path, manifest=lambda m: m['featureIds'].append(name))
    assert name in refused(tmp_path, D.ForbiddenColumn)

    def add(split, rows):
        for r in rows:
            r['features'][name] = 0.5
    H.write_export(tmp_path, mutate=add)
    assert name in refused(tmp_path, D.ForbiddenColumn)
    with pytest.raises(D.ForbiddenColumn):                    # also when somebody adds it to the definition
        D.assert_columns(D.FEATURE_IDS + [name], D.FEATURE_IDS + [name])


def test_the_real_features_are_not_refused():
    D.assert_columns(D.FEATURE_IDS)


def test_a_row_with_another_field_is_refused(tmp_path):
    H.write_export(tmp_path, mutate=lambda s, rows: rows[0].update({'reputation': 1}))
    refused(tmp_path, D.ForbiddenColumn)


def test_a_vector_that_is_not_its_features(tmp_path):
    def change(split, rows):
        if split == 'test':
            rows[3]['vector'][2] += 1e-9
    H.write_export(tmp_path, mutate=change)
    refused(tmp_path, D.ParityMismatch)
    H.write_export(tmp_path, manifest=lambda m: m.update(featuresVersion='kya-behaviour-v1'))
    refused(tmp_path, D.ParityMismatch)


@pytest.mark.parametrize('field', ['runId', 'operatorId', 'principalKey', 'checkoutId'])
def test_two_splits_share_nothing(tmp_path, field):
    shared = {}

    def share(split, rows):
        if split == 'train':
            shared['v'] = rows[0][field]
        if split == 'test':
            rows[0][field] = shared['v']
    H.write_export(tmp_path, mutate=share)
    assert field in refused(tmp_path, D.SplitIntegrityError)


def test_order_in_time(tmp_path):
    def swap(split, rows):
        rows[0]['ts'], rows[-1]['ts'] = rows[-1]['ts'], rows[0]['ts']
    H.write_export(tmp_path, mutate=swap)
    refused(tmp_path, D.SplitIntegrityError)
    H.write_export(tmp_path, days={'train': 20, 'validation': 7, 'test': 14, 'calibration': 0})
    refused(tmp_path, D.SplitIntegrityError)


def test_seeds(tmp_path):
    H.write_export(tmp_path)
    refused(tmp_path, D.ExportInvalid, sample=False)          # a sample is no training set
    H.write_export(tmp_path, manifest=lambda m: m.update(sample=False))
    refused(tmp_path, D.SplitIntegrityError, sample=False)    # not the seeds of the plan
    H.write_export(tmp_path, seeds={'train': [3301], 'validation': [2], 'test': [3], 'calibration': [4]})
    refused(tmp_path, D.SplitIntegrityError)
    H.write_export(tmp_path, seeds={'train': [1], 'validation': [1], 'test': [3], 'calibration': [4]})
    refused(tmp_path, D.SplitIntegrityError)
    H.write_export(tmp_path, seeds={n: list(D.SEEDS[n]) for n in D.SPLITS}, manifest=lambda m: m.update(sample=False))
    assert D.load_export(str(tmp_path)).manifest['sample'] is False


def test_training_seeds_are_those_of_ruling_s30():
    assert D.SEEDS['train'] == list(range(3501, 3541)) + list(range(4001, 4081))
    assert [len(D.SEEDS[n]) for n in D.SPLITS] == [120, 10, 10, 6]


def test_files_and_labels(tmp_path):
    H.write_export(tmp_path)
    with open(tmp_path / 'test.jsonl', 'a', encoding='utf-8') as f:
        f.write('\n')
    refused(tmp_path, D.ExportInvalid)                        # not the file the manifest names

    def relabel(split, rows):
        row = next(r for r in rows if r['kind'] == 'household')
        row['y'] = 1
    H.write_export(tmp_path, mutate=relabel)
    refused(tmp_path, D.ExportInvalid)
    H.write_export(tmp_path, manifest=lambda m: m['splits'].pop('test'))
    refused(tmp_path, D.ExportInvalid)
    H.write_export(tmp_path, manifest=lambda m: m['splits']['test'].update(file='../test.jsonl'))
    refused(tmp_path, D.ExportInvalid)


def test_the_row_fields_are_those_of_the_export():
    with open(os.path.join(HERE, '..', '..', 'evaluation', 'kya', 'training-export.js'), encoding='utf-8') as f:
        source = f.read()
    listed = source.split('ROW_FIELDS = Object.freeze([')[1].split('])')[0]
    assert [s.strip().strip("'") for s in listed.split(',')] == list(D.ROW_FIELDS)
    assert copy.copy(H.row('train', 1, 0))['features'].keys() == set(D.FEATURE_IDS)
