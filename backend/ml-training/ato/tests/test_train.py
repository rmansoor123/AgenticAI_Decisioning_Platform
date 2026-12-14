"""Plan ATO-4 rulings 5, 7, 9, 12: end-to-end training on a tiny valid export (offline, no MLflow): artifacts, ONNX
parity, config.pbtxt names and dims, thresholds from validation only, reference bins, per-attack-type report."""
import hashlib
import json
import os
import urllib.request

import numpy as np
import pytest

import ato_train as T
import ato_export as X
from helpers import write_export

SMALL = dict(max_iter=20, learning_rate=0.2, max_leaf_nodes=8, min_samples_leaf=5, l2_regularization=1.0, early_stopping=False, class_weight='balanced', random_state=4)


@pytest.fixture()
def trained(tmp_path, monkeypatch):
    def no_network(*a, **k):
        raise AssertionError('network used with --mlflow none')
    monkeypatch.setattr(urllib.request, 'urlopen', no_network)
    data = tmp_path / 'data'
    data.mkdir()
    write_export(str(data))
    repo = tmp_path / 'repo'
    report = tmp_path / 'report.json'
    summary = T.train(str(data), str(repo), str(report), mlflow_uri='none', params=SMALL, allow_partial=True)
    return summary, repo, report


def test_artifacts_and_parity(trained):
    summary, repo, report = trained
    mdir = repo / 'ato-risk-v1'
    onnx_bytes = (mdir / '1' / 'model.onnx').read_bytes()
    meta = json.loads((mdir / 'meta.json').read_text())
    assert meta['sha256'] == hashlib.sha256(onnx_bytes).hexdigest()
    assert meta['featureIds'] == summary['featureIds'] and len(meta['featureIds']) == 14
    assert meta['input'] == {'name': 'features', 'datatype': 'FP32', 'dims': [-1, 14]}
    assert meta['output'] == {'name': 'probabilities', 'positiveIndex': 1}
    assert 1 <= meta['bands']['greyFrom'] <= meta['bands']['highFrom'] <= 101
    assert summary['onnxParity'] <= 1e-5
    d = X.describe(onnx_bytes)
    assert d['inputs'] == [('features', 'FLOAT', [None, 14])]
    assert ('probabilities', 'FLOAT', [None, 2]) in d['outputs'] and d['outputs'][0][0] == 'label'
    cfg = (mdir / 'config.pbtxt').read_text()
    for needle in ('name: "ato-risk-v1"', 'platform: "onnxruntime_onnx"', 'max_batch_size: 0', 'name: "features"', 'dims: [ -1, 14 ]', 'name: "probabilities"', 'dims: [ -1, 2 ]', 'TYPE_INT64'):
        assert needle in cfg
    for fid, ref in meta['reference']['features'].items():
        assert len(ref['expected']) == 6 and abs(sum(ref['expected']) - 1) < 1e-9
    assert len(meta['reference']['score']['expected']) == 10
    card = json.loads((mdir / 'model_card.json').read_text())
    assert card['modelId'] == 'ato-risk-v1' and card['served'] == 'triton' and card['sha256'] == meta['sha256']
    rep = json.loads(report.read_text())
    assert set(rep['test']['perAttackType']) == {'phishing', 'takeover_ring', 'credential_stuffing'}
    assert 0 <= rep['test']['overall']['auc'] <= 1


def test_bins_and_scores_match_the_node_rules():
    assert [T.feature_bin(v) for v in (-1, 0, 0.1, 0.25, 0.26, 0.5, 0.75, 0.76, 1)] == [0, 1, 2, 2, 3, 3, 4, 5, 5]
    assert [T.score_bin(s) for s in (0, 9, 10, 99, 100)] == [0, 0, 1, 9, 9]
    assert [T.score_of(p) for p in (0.0, 0.004, 0.005, 0.125, 0.995, 1.0)] == [0, 0, 1, 13, 100, 100]
    assert T.pick_threshold([0, 0, 0, 10, 50, 90], 0.2) == 51
    assert T.band_of(70, {'greyFrom': 40, 'highFrom': 70}) == 'high'


def test_refuses_partial_manifest_without_flag(tmp_path):
    data = tmp_path / 'data'
    data.mkdir()
    write_export(str(data), copies=1, expected_seeds=2)   # A-m6: the export says seeds.js lists 2 seeds per split; 1 was exported
    with pytest.raises(SystemExit, match='partial'):
        T.train(str(data), str(tmp_path / 'repo'), str(tmp_path / 'r.json'), mlflow_uri='none', params=SMALL)
    assert not (tmp_path / 'repo').exists()


def test_full_export_by_the_manifest_count_needs_no_flag(tmp_path):
    data = tmp_path / 'data'
    data.mkdir()
    write_export(str(data), copies=2, expected_seeds=1)   # A-m6: complete by the export's own expectedSeeds (no restated seeds.js sizes)
    s = T.train(str(data), str(tmp_path / 'repo'), str(tmp_path / 'r.json'), mlflow_uri='none', params=SMALL)
    assert len(s['sha256']) == 64


def test_manifest_without_expected_seeds_is_partial(tmp_path):
    data = tmp_path / 'data'
    data.mkdir()
    write_export(str(data), copies=1)
    m = json.loads((data / 'manifest.json').read_text())
    for sp in m['splits'].values():
        del sp['expectedSeeds']
    (data / 'manifest.json').write_text(json.dumps(m))
    with pytest.raises(SystemExit, match='partial'):
        T.train(str(data), str(tmp_path / 'repo'), str(tmp_path / 'r.json'), mlflow_uri='none', params=SMALL)


def test_mlflow_is_called_through_the_factory(tmp_path):
    data = tmp_path / 'data'
    data.mkdir()
    write_export(str(data))
    calls = []

    class Fake:
        def experiment_id(self, name): calls.append(('exp', name)); return '1'
        def create_run(self, e, n, tags): calls.append(('run', n)); return 'r1', 'mlflow-artifacts:/ato-risk/r1/artifacts'
        def log_batch(self, r, params, metrics, tags): calls.append(('batch', sorted(metrics)[:2]))
        def upload_artifact(self, r, uri, rel, data): calls.append(('art', rel)); return 'ok'
        def finish(self, r, status='FINISHED'): calls.append(('finish', status))

    s = T.train(str(data), str(tmp_path / 'repo'), str(tmp_path / 'r.json'), mlflow_uri='http://localhost:5001', params=SMALL, allow_partial=True, mlflow_factory=lambda uri: Fake())
    assert s['mlflowRunId'] == 'r1'
    kinds = [c[0] for c in calls]
    assert kinds[:2] == ['exp', 'run'] and 'batch' in kinds and calls[-1] == ('finish', 'FINISHED')
    assert {c[1] for c in calls if c[0] == 'art'} == {'model.onnx', 'meta.json', 'model_card.json', 'ato-risk-v1-training.json'}


def test_bands_come_from_the_onnx_validation_probabilities(tmp_path, monkeypatch):
    """Preflight A-m5: Triton serves the ONNX float32 probabilities, so the bands are picked from those (not sklearn's).
    The spy keys on the identity of the validation matrix (the helper's splits have equal sizes)."""
    data = tmp_path / 'data'
    data.mkdir()
    write_export(str(data))
    import ato_dataset as D
    real_matrix, real_probs = D.matrix, X.onnx_probabilities
    val = {}

    def matrix_spy(rows):
        out = real_matrix(rows)
        if rows and rows[0]['split'] == 'validation':
            val['X'] = out[0]
        return out

    hits = []

    def probs_spy(b, M):
        p = real_probs(b, M)
        if M is val.get('X'):
            hits.append(len(M))
            return np.clip(p - 0.5, 0, 1)   # a distinguishable validation score distribution
        return p

    monkeypatch.setattr(D, 'matrix', matrix_spy)
    monkeypatch.setattr(X, 'onnx_probabilities', probs_spy)
    monkeypatch.setattr(X, 'onnx_parity', lambda m, b, M: 0.0)   # parity is tested elsewhere; here the spy skews validation on purpose
    s = T.train(str(data), str(tmp_path / 'repo'), str(tmp_path / 'r.json'), mlflow_uri='none', params=SMALL, allow_partial=True)
    assert hits == [len(val['X'])]
    rows = D.load_split(str(data), 'validation')
    skewed = np.clip(real_probs((tmp_path / 'repo' / 'ato-risk-v1' / '1' / 'model.onnx').read_bytes(), real_matrix(rows)[0]) - 0.5, 0, 1)
    want, _ = T.bands_from([T.score_of(p) for p, r in zip(skewed, rows) if r['label'] == 0])
    assert s['bands'] == want


def test_artifact_upload_failure_is_logged_by_code_and_training_succeeds(tmp_path, capsys):
    """Amendment (Task 4): params/metrics/tags of record are logged; artifact upload is best-effort."""
    data = tmp_path / 'data'
    data.mkdir()
    write_export(str(data))
    batches = []
    finished = []

    class Flaky:
        def experiment_id(self, name): return '1'
        def create_run(self, e, n, tags): return 'r9', 'mlflow-artifacts:/ato-risk/r9/artifacts'
        def log_batch(self, r, params, metrics, tags): batches.append((dict(params), dict(metrics), dict(tags)))
        def upload_artifact(self, r, uri, rel, data): return 'failed:http_503'
        def finish(self, r, status='FINISHED'): finished.append(status)

    s = T.train(str(data), str(tmp_path / 'repo'), str(tmp_path / 'r.json'), mlflow_uri='http://localhost:5001', params=SMALL, allow_partial=True, mlflow_factory=lambda uri: Flaky())
    assert s['mlflowRunId'] == 'r9' and finished == ['FINISHED']
    record = batches[0]
    assert record[0]['max_iter'] == 20 and 'test_auc' in record[1] and record[2]['sha256'] == s['sha256']
    assert any(b[2].get('artifact_upload', '').count('failed:http_503') == 4 for b in batches)
    err = capsys.readouterr().err
    assert 'model.onnx failed:http_503' in err and 'localhost' not in err


REPO_MODEL = os.path.normpath(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..', 'model-repository', 'ato-risk-v1'))


def test_committed_model_matches_its_meta():
    """Amendment (Task 4): the ONNX is committed once per version; its sha256 is the one meta.json and the card record."""
    import ato_features as F
    onnx_bytes = open(os.path.join(REPO_MODEL, '1', 'model.onnx'), 'rb').read()
    meta = json.load(open(os.path.join(REPO_MODEL, 'meta.json'), encoding='utf-8'))
    card = json.load(open(os.path.join(REPO_MODEL, 'model_card.json'), encoding='utf-8'))
    sha = hashlib.sha256(onnx_bytes).hexdigest()
    assert meta['sha256'] == sha and card['sha256'] == sha
    assert len(onnx_bytes) < 1024 * 1024
    defs = F.load_defs()
    assert meta['featuresVersion'] == defs['version'] and meta['featureIds'] == F.model_feature_ids(defs)
    assert open(os.path.join(REPO_MODEL, 'config.pbtxt'), encoding='utf-8').read() == X.config_pbtxt(len(meta['featureIds']))
    assert X.describe(onnx_bytes)['inputs'] == [('features', 'FLOAT', [None, len(meta['featureIds'])])]


def test_grey_band_is_floored_at_10():
    """Controller ruling: greyFrom = max(picked, 10); highFrom never below greyFrom; the floor is recorded."""
    bands, rule = T.bands_from([0] * 1000)
    assert T.GREY_FLOOR == 10
    assert bands == {'greyFrom': 10, 'highFrom': 10}
    assert rule == {'greyFloor': 10, 'greyPicked': 1, 'highPicked': 1, 'targets': T.TARGETS}
    bands, rule = T.bands_from(list(range(100)) * 10)
    assert bands == {'greyFrom': 95, 'highFrom': 100} and rule['greyPicked'] == 95


def test_meta_and_card_record_the_floor_limitations_loto_and_mass_point(trained):
    summary, repo, report = trained
    mdir = repo / 'ato-risk-v1'
    meta = json.loads((mdir / 'meta.json').read_text())
    card = json.loads((mdir / 'model_card.json').read_text())
    rep = json.loads(report.read_text())
    for doc in (meta, card, rep):
        assert doc['bandRule']['greyFloor'] == 10
        assert doc['bands']['greyFrom'] == max(doc['bandRule']['greyPicked'], 10)
        assert doc['bands']['greyFrom'] <= doc['bands']['highFrom']
    text = ' '.join(card['limitations'])
    assert 'six simulator attack templates' in text and 'absent from training' in text and 'no benign counterpart' in text
    assert card['limitations'] == rep['limitations']
    for doc in (card, rep):
        loto = doc['leaveOneTypeOut']
        assert set(loto) == {'phishing', 'takeover_ring', 'credential_stuffing'}
        assert all(0 <= v['auc'] <= 1 for v in loto.values())
    mp = card['highFromMassPoint']
    assert mp['score'] == meta['bands']['highFrom'] and mp == rep['highFromMassPoint']
    assert mp['validationEvents'] == sum(g['events'] for g in mp['groups'])


def test_leave_one_type_out_drops_only_that_types_positives(tmp_path):
    data = tmp_path / 'data'
    data.mkdir()
    write_export(str(data), copies=2)
    import ato_dataset as D
    tr, te = D.load_split(str(data), 'train'), D.load_split(str(data), 'test')
    a = T.leave_one_type_out(tr, te, SMALL)
    assert a == T.leave_one_type_out(tr, te, SMALL)   # deterministic
    pos = sum(r['label'] for r in tr)
    for t, v in a.items():
        assert v['trainPositives'] == pos - sum(1 for r in tr if r['attackType'] == t)
        assert v['testPositives'] == sum(1 for r in te if r['attackType'] == t)
        assert v['testBenign'] == sum(1 for r in te if r['label'] == 0)
        assert 0 <= v['auc'] <= 1


def test_mass_point_groups_events_at_exactly_that_score():
    rows = [{'type': 'BANK_CHANGED', 'attackType': 'takeover_ring'}] * 12 + [{'type': 'BANK_CHANGED', 'attackType': None}] * 8 + [{'type': 'LOGIN_SUCCESS', 'attackType': None}] * 3
    scores = [96] * 20 + [95, 97, 50]
    mp = T.mass_point(rows, scores, 96)
    assert mp['massPoint'] is True and mp['validationEvents'] == 20 and mp['neighbours'] == {'95': 1, '97': 1}
    assert mp['groups'] == [{'type': 'BANK_CHANGED', 'attackType': 'takeover_ring', 'events': 12}, {'type': 'BANK_CHANGED', 'attackType': 'benign', 'events': 8}]
    assert T.mass_point(rows, [96] * 3 + [95] * 20, 96)['massPoint'] is False


def test_failed_mlflow_call_after_create_run_marks_the_run_failed(tmp_path):
    """A failure after create_run finishes the run FAILED before re-raising (stub opener; nothing leaves the process)."""
    import urllib.error
    import mlflow_rest as M
    from test_mlflow_rest import FakeOpener
    data = tmp_path / 'data'
    data.mkdir()
    write_export(str(data))
    op = FakeOpener([
        (200, {'experiment': {'experiment_id': '3'}}),
        (200, {'run': {'info': {'run_id': 'r5', 'artifact_uri': 'mlflow-artifacts:/ato-risk/r5/artifacts'}}}),
        (500, {'error_code': 'INTERNAL_ERROR'}),
        (200, {})
    ])
    with pytest.raises(urllib.error.HTTPError):
        T.train(str(data), str(tmp_path / 'repo'), str(tmp_path / 'r.json'), mlflow_uri='http://localhost:5001', params=SMALL, allow_partial=True,
                mlflow_factory=lambda uri: M.MlflowRest(uri, opener=op))
    assert [c[1].rsplit('/', 1)[-1] for c in op.calls] == ['get-by-name?experiment_name=ato-risk', 'create', 'log-batch', 'update']
    assert json.loads(op.calls[-1][2])['status'] == 'FAILED' and json.loads(op.calls[-1][2])['run_id'] == 'r5'
