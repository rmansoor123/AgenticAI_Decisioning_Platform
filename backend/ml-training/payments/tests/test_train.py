import hashlib
import json
import os

import numpy as np

import pay_dataset as D
import pay_features as F
import pay_train as T
from helpers import CALIBRATION_SEEDS, graded, write_export
from pay_shared import onnx_probabilities

HERE = os.path.dirname(os.path.abspath(__file__))
STAGING = os.path.normpath(os.path.join(HERE, '..', 'artifacts', 'pay-risk-v1'))
REPORT = os.path.normpath(os.path.join(HERE, '..', 'reports', 'pay-risk-v1-training.json'))


def test_score_of_matches_node_rounding():
    assert T.score_of(0.005) == int(np.floor(float(np.float32(0.005)) * 100 + 0.5))
    assert T.score_of(1.0) == 100 and T.score_of(0.0) == 0


def test_pick_threshold():
    assert T.pick_threshold([0, 0, 10, 50, 90], 0.2) == 51
    assert T.pick_threshold([0] * 10, 0.0) == 1
    assert T.pick_threshold([100] * 10, 0.0) == 101


def test_pick_threshold_refuses_no_benign_rows():
    try:
        T.pick_threshold([], 0.05)
    except ValueError as e:
        assert 'benign' in str(e)
    else:
        raise AssertionError('expected ValueError')


def test_feature_and_score_bins_follow_the_core_drift_rules():
    # account-security/drift.js featureBin / scoreBin
    assert [T.feature_bin(v) for v in (-1, None, float('nan'), 0, 0.25, 0.2501, 0.5, 0.75, 0.76, 1)] == [0, 0, 0, 1, 2, 3, 3, 4, 5, 5]
    assert [T.score_bin(s) for s in (0, 9, 10, 99, 100)] == [0, 0, 1, 9, 9]


def test_train_writes_consistent_artifacts_and_is_deterministic(tmp_path):
    data = tmp_path / 'data'
    write_export(str(data))
    out1, out2 = tmp_path / 'a', tmp_path / 'b'
    r1 = T.train(str(data), str(out1), str(tmp_path / 'r1.json'))
    r2 = T.train(str(data), str(out2), str(tmp_path / 'r2.json'))
    onnx = (out1 / '1' / 'model.onnx').read_bytes()
    meta = json.loads((out1 / 'meta.json').read_text())
    assert hashlib.sha256(onnx).hexdigest() == meta['sha256'] == r1['sha256'] == r2['sha256']
    assert onnx == (out2 / '1' / 'model.onnx').read_bytes()
    assert meta['featureIds'] == F.model_feature_ids(F.load_defs()) and meta['missing'] == -1
    assert meta['input'] == {'name': 'features', 'datatype': 'FP32', 'dims': [-1, len(meta['featureIds'])]}
    assert meta['output'] == {'name': 'probabilities', 'positiveIndex': 1}
    assert 10 <= meta['bands']['greyFrom'] <= meta['bands']['highFrom'] <= 101
    assert meta['bandSeeds'] == CALIBRATION_SEEDS                      # the calibration split only
    for fid in meta['featureIds']:
        assert len(meta['reference']['features'][fid]['expected']) == 6
    assert abs(sum(meta['reference']['score']['expected']) - 1) < 1e-6
    assert 'dims: [ -1, %d ]' % len(meta['featureIds']) in (out1 / 'config.pbtxt').read_text()
    assert 'name: "pay-risk-v1"' in (out1 / 'config.pbtxt').read_text()
    card = json.loads((out1 / 'model_card.json').read_text())
    assert card['sha256'] == meta['sha256'] and card['mode'] == 'shadow'
    assert set(card['leaveOnePatternOut']) <= set(T.PATTERNS)
    assert any('simulated' in l for l in card['limitations'])
    for key in ('modelId', 'version', 'type', 'served', 'mode', 'featuresVersion', 'trainCount', 'valCount', 'testCount', 'calibrationCount',
                'trainSeeds', 'valSeeds', 'testSeeds', 'bandSeeds', 'sha256', 'trainedAt', 'mlflowRunId', 'metrics', 'perPattern',
                'leaveOnePatternOut', 'labels', 'limitations', 'disclosures'):
        assert key in card, key
    assert card['trainCount'] == 400 and card['bandSeeds'] == '1101-1106'
    assert 'bands_from_calibration_seeds_1101_1106' in card['disclosures']
    assert r1['onnxParity'] <= 1e-5
    assert r1['mlflow'] == {'status': 'off', 'runId': None}


def _picks(data, onnx_path):
    """(grey, high) raw picks per split, scored with the trained ONNX itself."""
    onnx = onnx_path.read_bytes()
    _, splits = D.load_export(str(data))
    out = {}
    for n in D.SPLITS:
        scores = [T.score_of(p) for p in onnx_probabilities(onnx, D.matrix(splits[n])[0])]
        benign = [s for r, s in zip(splits[n], scores) if r['pattern'] is None]
        out[n] = (T.pick_threshold(benign, T.TARGETS['benignGreyMax']), T.pick_threshold(benign, T.TARGETS['benignHighMax']))
    return out


def test_bands_are_picked_on_the_calibration_split_only(tmp_path):
    # I1: benign score distributions differ by split (graded export), so each split would pick other thresholds; the
    # chosen bands must be the calibration pick (a trainer picking from train, validation or test fails here).
    data = tmp_path / 'data'
    write_export(str(data), mutate=graded)
    r = T.train(str(data), str(tmp_path / 'o'), str(tmp_path / 'r.json'))
    picks = _picks(data, tmp_path / 'o' / '1' / 'model.onnx')
    cal_grey, cal_high = picks['calibration']
    for other in ('train', 'validation', 'test'):
        assert picks[other][0] != cal_grey and picks[other][1] != cal_high, (other, picks)
    assert cal_grey > T.GREY_FLOOR                                     # the floor does not mask the comparison
    assert r['bands'] == {'greyFrom': max(T.GREY_FLOOR, cal_grey), 'highFrom': max(cal_high, max(T.GREY_FLOOR, cal_grey))}
    assert (r['bandEvidence']['pickedGrey'], r['bandEvidence']['pickedHigh']) == (cal_grey, cal_high)


def test_calibration_metrics_are_marked_in_sample(tmp_path):
    # M2
    data = tmp_path / 'data'
    write_export(str(data))
    T.train(str(data), str(tmp_path / 'o'), str(tmp_path / 'r.json'))
    card = json.loads((tmp_path / 'o' / 'model_card.json').read_text())
    rep = json.loads((tmp_path / 'r.json').read_text())
    for m in (card['metrics'], rep['metrics']):
        assert m['calibration']['bandFit'] is True and 'in-sample' in m['calibration']['note']
        assert 'bandFit' not in m['validation'] and 'bandFit' not in m['test']
    assert any('Calibration benign' in l and 'in-sample' in l for l in card['limitations'])


def test_friendly_fraud_limitation_states_the_numbers(tmp_path):
    # M3: AUC with its positive count and the leave-one-pattern-out value, not "indistinguishable" beside a 0.67
    def mutate(name, rows):
        benign = [r for r in rows if r['pattern'] is None]
        for k, r in enumerate(benign[:6]):
            pos = k < 2
            r.update({'pattern': 'friendly_fraud', 'labelId': 'PGT-FF-%s' % r['checkoutId'], 'persona': None,
                      'yDispute': 1 if pos else 0, 'y': 1 if pos else 0, 'disputeState': 'lost' if pos else None})
    data = tmp_path / 'data'
    write_export(str(data), mutate=mutate)
    r = T.train(str(data), str(tmp_path / 'o'), str(tmp_path / 'r.json'))
    card = json.loads((tmp_path / 'o' / 'model_card.json').read_text())
    assert not any('indistinguishable' in l for l in card['limitations'])
    ff = card['perPattern']['friendly_fraud']
    line = next(l for l in card['limitations'] if l.startswith('Friendly fraud on the test split'))
    assert str(ff['aucVsBenign']) in line and 'only %d carry' % ff['positives'] in line and ff['positives'] == 2
    assert str(r['leaveOnePatternOut']['friendly_fraud']) in line


def test_seed_sets_are_verified(tmp_path):
    # M1: calibration must be exactly 1101-1106 and split seed sets must not overlap (exit 3); the disclosure follows.
    data = tmp_path / 'data'
    write_export(str(data))
    m = json.loads((data / 'manifest.json').read_text())
    m['splits']['calibration']['seeds'] = CALIBRATION_SEEDS + [1107]
    (data / 'manifest.json').write_text(json.dumps(m))
    assert T.main(['--data', str(data), '--out', str(tmp_path / 'o'), '--report', str(tmp_path / 'r.json')]) == 3
    m['splits']['calibration']['seeds'] = CALIBRATION_SEEDS
    m['splits']['validation']['seeds'] = [1, 2]
    (data / 'manifest.json').write_text(json.dumps(m))
    assert T.main(['--data', str(data), '--out', str(tmp_path / 'o'), '--report', str(tmp_path / 'r.json')]) == 3
    assert not (tmp_path / 'o' / 'meta.json').exists()
    assert T.disclosures([1103, 1101, 1106])[-2] == 'bands_from_calibration_seeds_1101_1106'


def test_report_is_rounded_for_the_no_pan_scan(tmp_path):
    # A1: onnxParity is rounded to 3 significant digits in the committed report; metrics to 4 decimals.
    data = tmp_path / 'data'
    write_export(str(data))
    T.train(str(data), str(tmp_path / 'o'), str(tmp_path / 'r.json'))
    rep = json.loads((tmp_path / 'r.json').read_text())
    assert rep['onnxParity'] == float('%.3g' % rep['onnxParity'])
    for name, m in rep['metrics'].items():
        for k in ('auc', 'aucTruth', 'ap', 'apTruth', 'benignGreyRate', 'benignHighRate'):
            if m[k] is not None:
                assert m[k] == round(m[k], 4), (name, k)
    assert 'benignScores' not in json.dumps(rep)                        # the band evidence is summarised, not dumped


def test_label_noise_is_disclosed_per_split(tmp_path):
    # A18: dispute-only positives per split and benign rows carrying a dispute label (simulated-issuer label noise).
    def mutate(name, rows):
        benign = [r for r in rows if r['pattern'] is None]
        if name in ('train', 'validation'):
            for r in benign[:2]:                                       # benign by truth, labelled by a lost dispute
                r.update({'yDispute': 1, 'y': 1, 'disputeState': 'lost'})
        if name == 'train':
            for r in benign[2:5]:                                      # friendly fraud: positive only through the dispute
                r.update({'pattern': 'friendly_fraud', 'labelId': 'PGT-FF-%s' % r['checkoutId'], 'persona': None, 'yDispute': 1, 'y': 1, 'disputeState': 'lost'})
            pos = next(r for r in rows if r['yTruth'])
            pos.update({'yDispute': 1, 'disputeState': 'lost'})        # both sources
    data = tmp_path / 'data'
    write_export(str(data), mutate=mutate)
    T.train(str(data), str(tmp_path / 'o'), str(tmp_path / 'r.json'))
    card = json.loads((tmp_path / 'o' / 'model_card.json').read_text())
    noise = card['labelNoise']
    assert noise['train'] == {'disputeOnlyPositives': 5, 'disputeOnlyByPattern': {'benign': 2, 'friendly_fraud': 3}, 'benignWithDisputeLabel': 2}
    assert noise['validation'] == {'disputeOnlyPositives': 2, 'disputeOnlyByPattern': {'benign': 2}, 'benignWithDisputeLabel': 2}
    assert noise['test']['disputeOnlyPositives'] == 0 and noise['calibration']['benignWithDisputeLabel'] == 0
    assert card['labels']['train']['positivesBySource'] == {'truth_only': card['labels']['train']['positivesBySource']['truth_only'], 'dispute_only': 5, 'both': 1}
    assert 'dispute_only_positives_and_benign_dispute_labels' in card['disclosures']
    assert any('benign' in l and 'dispute' in l and '2' in l for l in card['limitations'])


def test_grouping_fields_never_reach_the_model(tmp_path):
    # A19: rewriting runId / accountId / labelId / pattern / persona leaves the trained ONNX byte-identical.
    data1, data2 = tmp_path / 'd1', tmp_path / 'd2'
    write_export(str(data1))

    def scramble(name, rows):
        for i, r in enumerate(rows):
            r.update({'runId': 'PCAL-X%s' % name, 'accountId': 'BYR-Z%s-%d' % (name, i), 'persona': 'gifter' if r['persona'] else None})
            if r['labelId']:
                r.update({'labelId': 'PGT-Z%s-%d' % (name, i), 'pattern': 'card_testing'})
    write_export(str(data2), mutate=scramble)
    a = T.train(str(data1), str(tmp_path / 'a'), str(tmp_path / 'ra.json'))
    b = T.train(str(data2), str(tmp_path / 'b'), str(tmp_path / 'rb.json'))
    assert a['sha256'] == b['sha256']


def test_parity_mismatch_aborts_with_exit_2(tmp_path):
    data = tmp_path / 'data'
    write_export(str(data))
    p = data / 'train.jsonl'
    lines = p.read_text().splitlines()
    row = json.loads(lines[0])
    row['vector'][0] = 0.4242
    lines[0] = json.dumps(row)
    p.write_text('\n'.join(lines) + '\n')
    assert T.main(['--data', str(data), '--out', str(tmp_path / 'o'), '--report', str(tmp_path / 'r.json'), '--mlflow', 'none']) == 2
    assert not (tmp_path / 'o' / 'meta.json').exists()


def test_split_integrity_aborts_with_exit_3(tmp_path):
    def mutate(name, rows):
        if name == 'validation':
            rows[0]['ts'] = '2026-09-01T00:00:00.000Z'                 # earlier than train
            rows[0]['event']['ts'] = rows[0]['ts']
    data = tmp_path / 'data'
    write_export(str(data), mutate=mutate)
    assert T.main(['--data', str(data), '--out', str(tmp_path / 'o'), '--report', str(tmp_path / 'r.json')]) == 3
    assert not (tmp_path / 'o' / 'meta.json').exists()


def test_partial_export_is_refused_with_exit_1(tmp_path):
    data = tmp_path / 'data'
    write_export(str(data))
    m = json.loads((data / 'manifest.json').read_text())
    del m['splits']['test']
    (data / 'manifest.json').write_text(json.dumps(m))
    assert T.main(['--data', str(data), '--out', str(tmp_path / 'o'), '--report', str(tmp_path / 'r.json')]) == 1
    assert not (tmp_path / 'o' / 'meta.json').exists()


def test_features_version_mismatch_is_a_parity_failure(tmp_path):
    data = tmp_path / 'data'
    write_export(str(data))
    m = json.loads((data / 'manifest.json').read_text())
    m['featuresVersion'] = 'pay-features-v0'
    (data / 'manifest.json').write_text(json.dumps(m))
    assert T.main(['--data', str(data), '--out', str(tmp_path / 'o'), '--report', str(tmp_path / 'r.json')]) == 2


def test_onnx_parity_failure_exits_4(tmp_path, monkeypatch):
    data = tmp_path / 'data'
    write_export(str(data))
    monkeypatch.setattr(T, 'onnx_parity', lambda model, onnx_bytes, X: 1e-3)
    assert T.main(['--data', str(data), '--out', str(tmp_path / 'o'), '--report', str(tmp_path / 'r.json')]) == 4
    assert not (tmp_path / 'o' / 'meta.json').exists()


def test_mlflow_is_failure_soft_and_records_on_success(tmp_path):
    data = tmp_path / 'data'
    write_export(str(data))
    calls = []

    class Resp:
        def __init__(self, body):
            self.body = body

        def read(self):
            return json.dumps(self.body).encode()

        def __enter__(self):
            return self

        def __exit__(self, *a):
            return False

    def opener(req, timeout=10):
        calls.append((req.get_method(), req.full_url))
        if 'get-by-name' in req.full_url:
            return Resp({'experiment': {'experiment_id': '7'}})
        if 'runs/create' in req.full_url:
            return Resp({'run': {'info': {'run_id': 'r1', 'artifact_uri': 'mlflow-artifacts:/pay-risk/r1/artifacts'}}})
        return Resp({})

    r = T.train(str(data), str(tmp_path / 'o'), str(tmp_path / 'r.json'), mlflow='http://mlflow.invalid:5001', opener=opener)
    assert r['mlflow']['runId'] == 'r1' and any('log-batch' in u for _, u in calls)
    assert r['mlflow']['status'] == 'ok' and set(r['mlflow']['artifacts']) == {'model.onnx', 'meta.json', 'model_card.json'}
    assert any('runs/update' in u for _, u in calls)
    card = json.loads((tmp_path / 'o' / 'model_card.json').read_text())
    assert card['mlflowRunId'] == 'r1'

    def broken(req, timeout=10):
        raise OSError('connection refused')

    r2 = T.train(str(data), str(tmp_path / 'o2'), str(tmp_path / 'r2.json'), mlflow='http://mlflow.invalid:5001', opener=broken)
    assert r2['mlflow']['status'].startswith('failed:')
    assert (tmp_path / 'o2' / 'meta.json').exists()
    assert r2['sha256'] == r['sha256']

    r3 = T.train(str(data), str(tmp_path / 'o3'), str(tmp_path / 'r3.json'), mlflow='not-a-uri', opener=opener)
    assert r3['mlflow']['status'].startswith('failed:') and (tmp_path / 'o3' / 'meta.json').exists()


def test_committed_staging_artifacts_are_consistent():
    meta_path = os.path.join(STAGING, 'meta.json')
    assert os.path.exists(meta_path), 'run pay_train.py --mlflow none and commit the staging artifacts (Task 4 Step 6)'
    meta = json.load(open(meta_path))
    with open(os.path.join(STAGING, '1', 'model.onnx'), 'rb') as f:
        assert hashlib.sha256(f.read()).hexdigest() == meta['sha256']
    assert meta['featureIds'] == F.model_feature_ids(F.load_defs())
    card = json.load(open(os.path.join(STAGING, 'model_card.json')))
    report = json.load(open(REPORT))
    assert card['sha256'] == report['sha256'] == meta['sha256']
    assert card['bandSeeds'] == '1101-1106' and meta['bandSeeds'] == [1101, 1102, 1103, 1104, 1105, 1106]
    # Either the offline staging (Task 4: no MLflow) or the 14b training of record (MLflow run id on both).
    assert (card['mlflowRunId'] is None and report['mlflow']['status'] == 'off') or \
        (isinstance(card['mlflowRunId'], str) and len(card['mlflowRunId']) == 32 and report['mlflow']['status'] == 'ok'
         and report['mlflow'].get('runId') == card['mlflowRunId'])
    assert report['onnxParity'] <= 1e-5


def _fake_staging(d, sha='ab' * 32):
    os.makedirs(os.path.join(str(d), '1'), exist_ok=True)
    (d / '1' / 'model.onnx').write_bytes(b'not the new model')
    (d / 'meta.json').write_text(json.dumps({'sha256': sha}) + '\n')
    (d / 'config.pbtxt').write_text('old\n')
    (d / 'model_card.json').write_text(json.dumps({'sha256': sha}) + '\n')
    return {p: (d / p).read_bytes() for p in ('1/model.onnx', 'meta.json', 'config.pbtxt', 'model_card.json')}


def test_staging_with_another_sha_is_never_overwritten(tmp_path):
    """Final review M1: a retrain that does not reproduce the staged sha256 leaves staging and the committed report untouched,
    keeps the new artifacts (and their report) in the candidate folder, and exits 5 (staging_sha_mismatch)."""
    data = tmp_path / 'data'
    write_export(str(data))
    staging, cand, report = tmp_path / 'staging', tmp_path / 'cand', tmp_path / 'r.json'
    before = _fake_staging(staging)
    try:
        T.train(str(data), str(staging), str(report), candidate_dir=str(cand))
    except T.StagingShaMismatch as e:
        assert 'abababababab' in str(e)
    else:
        raise AssertionError('expected StagingShaMismatch')
    assert {p: (staging / p).read_bytes() for p in before} == before          # staging byte-identical
    assert not report.exists()                                                # the committed report is not rewritten
    meta = json.loads((cand / 'meta.json').read_text())
    assert hashlib.sha256((cand / '1' / 'model.onnx').read_bytes()).hexdigest() == meta['sha256'] != 'ab' * 32
    assert json.loads((cand / 'pay-risk-v1-training.json').read_text())['sha256'] == meta['sha256']
    assert sorted(os.listdir(str(tmp_path))) == ['cand', 'data', 'staging']   # no temporary folder left behind
    # the CLI exits 5 and still leaves staging alone
    assert T.main(['--data', str(data), '--out', str(staging), '--report', str(report), '--candidate', str(cand)]) == 5
    assert {p: (staging / p).read_bytes() for p in before} == before and not report.exists()


def test_replace_staging_flag_and_a_reproduced_sha_replace_staging(tmp_path):
    data = tmp_path / 'data'
    write_export(str(data))
    staging, report = tmp_path / 'staging', tmp_path / 'r.json'
    _fake_staging(staging)
    # explicit flag: replaces a staging folder with another sha
    assert T.main(['--data', str(data), '--out', str(staging), '--report', str(report), '--candidate', str(tmp_path / 'cand'), '--replace-staging']) == 0
    meta = json.loads((staging / 'meta.json').read_text())
    sha = hashlib.sha256((staging / '1' / 'model.onnx').read_bytes()).hexdigest()
    assert sha == meta['sha256'] and json.loads(report.read_text())['sha256'] == sha
    assert not (tmp_path / 'cand').exists()
    # the 14b path: a retrain that reproduces the staged sha refreshes staging (card / report) without any flag
    card_path = staging / 'model_card.json'
    card = json.loads(card_path.read_text())
    card['trainedAt'] = '2000-01-01T00:00:00.000Z'
    card_path.write_text(json.dumps(card) + '\n')
    report.unlink()
    r = T.train(str(data), str(staging), str(report), candidate_dir=str(tmp_path / 'cand'))
    assert r['sha256'] == sha and json.loads(card_path.read_text())['trainedAt'] != '2000-01-01T00:00:00.000Z'
    assert report.exists() and not (tmp_path / 'cand').exists()
    assert sorted(os.listdir(str(tmp_path))) == ['data', 'r.json', 'staging']   # the swap leaves no temporary or old folder


def test_default_candidate_folder_is_inside_the_gitignored_data_folder():
    assert T.default_candidate_dir('/x/data') == os.path.join('/x/data', 'candidate', 'pay-risk-v1')
