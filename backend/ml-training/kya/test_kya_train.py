"""The trainer and the offline scorer of kya-risk-v1 on tiny synthetic exports (plan K3 Task 6). No number here is an accuracy."""
import hashlib
import json

import numpy as np
import pytest

import kya_dataset as D
import kya_score_onnx as S
import kya_testdata as H
import kya_train as T


PLANNED = dict(T.PARAMS)


@pytest.fixture(scope='module', autouse=True)
def quick():
    """Fewer trees and shuffles: the tests look at the wiring, not at a model."""
    with pytest.MonkeyPatch.context() as m:
        m.setitem(T.PARAMS, 'max_iter', 20)
        m.setattr(T, 'IMPORTANCE_REPEATS', 2)
        yield


@pytest.fixture(scope='module')
def trained(tmp_path_factory):
    root = tmp_path_factory.mktemp('kya')
    data = root / 'data'
    data.mkdir()
    H.write_export(data)
    result = T.train(str(data), str(root / 'out'), str(root / 'report.json'), sample=True)
    return root, data, result


def run(data, root, *more):
    return T.main(['--data', str(data), '--out', str(root / 'out'), '--report', str(root / 'report.json'), '--sample', *more])


def test_params_are_those_of_the_plan():
    assert PLANNED == dict(max_iter=300, learning_rate=0.08, max_leaf_nodes=31, min_samples_leaf=40, l2_regularization=1.0, early_stopping=False, class_weight='balanced', random_state=4)


def test_score_of_rounds_as_node_does():
    assert [T.score_of(p) for p in (0, 1, 0.00005, 0.12345, 0.99996)] == [0, 1, 0, 0.1235, 1]    # the same list is in model-scorer.test.js


def test_the_band_keeps_both_limits():
    benign = np.arange(1000) / 1000.0                         # 0 ... 0.999
    g = T.pick_grey(benign, benign[:500])                     # lookalikes: 0 ... 0.499
    assert (benign >= g).mean() <= 0.005 < (benign >= g - 0.001).mean() and g == 0.9941
    look = np.full(100, 0.2)
    look[:2] = 0.9999                                         # 2 % of the lookalikes, but only 0.2 % of all
    g = T.pick_grey(np.concatenate([np.zeros(900), look]), look)
    assert g == 1.0
    assert T.pick_grey(np.ones(10), np.ones(10)) == T.NO_GREY
    assert T.pick_grey(np.zeros(1000), np.zeros(10)) == T.GREY_FLOOR
    with pytest.raises(ValueError):
        T.pick_grey(np.zeros(0), np.zeros(1))
    with pytest.raises(ValueError):
        T.pick_grey(np.zeros(1), np.zeros(0))


def test_the_artifacts_agree_with_each_other(trained):
    root, data, result = trained
    onnx = (root / 'out' / '1' / 'model.onnx').read_bytes()
    meta = json.loads((root / 'out' / 'meta.json').read_text())
    card = json.loads((root / 'out' / 'model_card.json').read_text())
    assert hashlib.sha256(onnx).hexdigest() == meta['sha256'] == card['sha256'] == result['sha256']
    assert meta['featureIds'] == D.FEATURE_IDS and meta['missing'] == -1 and meta['modelName'] == meta['version'] == 'kya-risk-v1' and meta['sample'] is True
    assert meta['input'] == {'name': 'features', 'datatype': 'FP32', 'dims': [-1, 15]} and meta['output'] == {'name': 'probabilities', 'positiveIndex': 1}
    assert meta['featureConfig'] == {'smallAmountCents': 500, 'windowMinutes': {'day': 1440}}
    text = (root / 'out' / 'config.pbtxt').read_text()
    assert 'name: "kya-risk-v1"' in text and 'dims: [ -1, 15 ]' in text
    assert result['onnxParity'] <= 1e-5
    assert json.loads((root / 'report.json').read_text())['sha256'] == meta['sha256']


def test_the_band_comes_from_the_calibration_split_and_keeps_its_limits(trained):
    root, data, result = trained
    e = D.load_export(str(data), sample=True)
    onnx = (root / 'out' / '1' / 'model.onnx').read_bytes()
    grey = result['bands']['greyFrom']

    def pick(split):
        scores = T.scores_of(onnx, e.rows[split])
        return T.pick_grey(*T.benign_scores(e.rows[split], scores, e.manifest))
    assert grey == pick('calibration')
    assert grey != pick('test')
    cal = result['metrics']['calibration']
    assert cal['benignGreyRate'] <= 0.005 and cal['lookalikeGreyRate'] <= 0.01


def test_the_card_says_what_the_plan_asks(trained):
    root, _, result = trained
    card = json.loads((root / 'out' / 'model_card.json').read_text())
    test = card['metrics']['test']
    assert set(test['perFarmKind']) == set(H.FARMS) and set(test['perLookalikeKind']) == set(H.LOOKALIKES)
    for k in test['perFarmKind'].values():
        assert {'checkouts', 'groups', 'recall', 'groupsTouched', 'aucVsBenign'} <= set(k)
    assert set(card['leaveOneFarmKindOut']) == set(H.FARMS) and all({'recall', 'recallWithIt', 'greyFrom'} == set(v) for v in card['leaveOneFarmKindOut'].values())
    assert [i['feature'] for i in card['importance']['features']] != D.FEATURE_IDS and {i['feature'] for i in card['importance']['features']} == set(D.FEATURE_IDS)
    assert card['importance']['split'] == 'calibration'
    c = card['comparison']
    assert c['yardstick']['recall'] == 0.54 and c['yardstick']['precision'] == 0.95 and {'model', 'ruleNow', 'ruleEver', 'ruleOrModel', 'yardstick'} <= set(c)
    assert card['baseTraffic']['test']['checkouts'] > 0
    text = ' '.join(card['limitations'])
    for words in ('Simulated data only', 'rarely share two addresses', 'expect lower numbers', 'agent size', 'leave-one-farm-kind-out', 'first checkout', 'calibration seeds', 'no detector of new kinds'):
        assert words.lower() in text.lower(), words
    assert card['bandDecidedBy'] in ('all honest', 'lookalikes', 'both', 'floor') and card['bandDecidedBy'] in text
    assert [p['position'] for p in card['recallByPosition']['positions']] == ['1', '2', '3-5', '6-10', '11+'] and card['recallByPosition']['split'] == 'test'
    assert card['intervals'] is None                          # one test seed
    assert card['splits']['calibration']['seeds'] == '4' and card['trainedAt'].endswith('Z')


def test_the_yardsticks_number_is_never_the_models_recall(trained):
    card = json.loads((trained[0] / 'out' / 'model_card.json').read_text())
    for place in (card['metrics']['test'], card['metrics']['validation'], card['comparison']['yardstick']):
        assert 'compare it with the yardstick only' in place['recallAtPrecision95Note']


def test_position_in_the_farm():
    ts = '2026-12-21T12:%02d:00.000Z'
    rows = [{'y': 1, 'seed': s, 'groupId': 'g', 'ts': ts % i} for s in (1, 2) for i in range(12)] + [{'y': 0, 'seed': 1, 'groupId': 'h', 'ts': ts % 0}]
    scores = np.array(([0.0] * 2 + [0.9] * 10) * 2 + [0.9])
    order = np.random.RandomState(0).permutation(len(rows))
    got = T.recall_by_position([rows[i] for i in order], scores[order], 0.7)
    assert got == [{'position': '1', 'checkouts': 2, 'grey': 0, 'recall': 0.0}, {'position': '2', 'checkouts': 2, 'grey': 0, 'recall': 0.0}, {'position': '3-5', 'checkouts': 6, 'grey': 6, 'recall': 1.0},
                   {'position': '6-10', 'checkouts': 10, 'grey': 10, 'recall': 1.0}, {'position': '11+', 'checkouts': 4, 'grey': 4, 'recall': 1.0}]


def test_intervals_draw_whole_seeds():
    rows = [{'y': 1, 'seed': s, 'kind': 'farm_scalping'} for s in range(4) for _ in range(5)] + [{'y': 0, 'seed': s, 'kind': 'office'} for s in range(4) for _ in range(5)]
    scores = np.array([0.9 if r['y'] and r['seed'] < 2 else 0.0 for r in rows])
    m = {'lookalikeKinds': ['office']}
    got = T.intervals_by_seed(rows, scores, 0.7, m)
    assert got['recall'] == [0.0, 1.0] and got['benignGreyRate'] == [0.0, 0.0] and got['seeds'] == 4      # 5 of 5 or 0 of 5 per seed: no narrower
    assert got == T.intervals_by_seed(rows, scores, 0.7, m)
    assert T.intervals_by_seed([r for r in rows if r['seed'] == 0], scores[[r['seed'] == 0 for r in rows]], 0.7, m) is None


def test_the_model_at_the_false_alarm_rate_of_the_rule():
    rows = [{'y': 1, 'ruleNow': i == 0, 'ruleEver': True} for i in range(4)] + [{'y': 0, 'ruleNow': i == 0, 'ruleEver': False} for i in range(4)]
    c = T.comparison(rows, np.array([0.9, 0.8, 0.3, 0.1, 0.85, 0.2, 0.2, 0.0]), 0.95)
    assert c['ruleNow']['benignRate'] == 0.25 and c['model']['benignRate'] == 0.0
    assert {k: c['modelAtRuleRate'][k] for k in ('threshold', 'recall', 'benignRate')} == {'threshold': 0.2001, 'recall': 0.75, 'benignRate': 0.25}
    assert 'false-alarm' in c['note']


def test_which_limit_decided_the_band():
    assert T.band_decided_by(np.arange(1000) / 1000.0, np.zeros(100), 0.9941) == 'all honest'
    assert T.band_decided_by(np.concatenate([np.zeros(900), [0.5, 0.5], np.zeros(98)]), np.concatenate([[0.5, 0.5], np.zeros(98)]), 0.5001) == 'lookalikes'
    assert T.band_decided_by(np.zeros(100), np.zeros(10), T.GREY_FLOOR) == 'floor'


def test_a_sample_never_goes_to_staging_also_from_code(trained):
    _, data, _ = trained
    for out, report in ((T.DEFAULT_OUT, 'r.json'), ('x', T.DEFAULT_REPORT), (T.DEFAULT_OUT + '/../kya-risk-v1/', 'r.json')):
        with pytest.raises(T.SampleNotStaged):
            T.train(str(data), out, report, sample=True)


def test_ranges():
    assert T.ranges([3501, 3502, 3503, 4001, 4002, 7]) == '7, 3501-3503, 4001-4002'


def test_metrics_count_by_hand():
    rows = [{'y': 1, 'kind': 'farm_scalping', 'groupId': 'a', 'atFarmOperator': True, 'ruleNow': True, 'ruleEver': True}, {'y': 1, 'kind': 'farm_scalping', 'groupId': 'b', 'atFarmOperator': True, 'ruleNow': False, 'ruleEver': False},
            {'y': 0, 'kind': 'office', 'groupId': 'c', 'atFarmOperator': True, 'ruleNow': False, 'ruleEver': True}, {'y': 0, 'kind': 'normal', 'groupId': None, 'atFarmOperator': False, 'ruleNow': False, 'ruleEver': False}]
    m = T.evaluate(rows, np.array([0.9, 0.1, 0.8, 0.0]), 0.7, {'farmKinds': ['farm_scalping'], 'lookalikeKinds': ['office']})
    assert (m['recall'], m['precision'], m['benignGreyRate'], m['lookalikeGreyRate']) == (0.5, 0.5, 0.5, 1.0)
    assert m['perFarmKind']['farm_scalping'] == {'checkouts': 2, 'groups': 2, 'grey': 1, 'recall': 0.5, 'groupsTouched': 1, 'aucVsBenign': 0.75}
    assert m['perLookalikeKind'] == {'office': {'checkouts': 1, 'grey': 1, 'greyRate': 1.0}}
    assert m['benignAtFarmOperators'] == {'checkouts': 1, 'grey': 1, 'greyRate': 1.0} and m['ordinary'] == {'checkouts': 1, 'grey': 0, 'greyRate': 0.0}
    c = T.comparison(rows, np.array([0.9, 0.1, 0.8, 0.0]), 0.7)
    assert c['ruleNow'] == {'flagged': 1, 'recall': 0.5, 'precision': 1.0, 'benignRate': 0.0} and c['ruleEver']['precision'] == 0.5 and c['ruleOrModel']['recall'] == 0.5


def test_same_data_same_model_and_staging_is_kept(trained, tmp_path, capsys):
    root, data, result = trained
    assert run(data, root) == 0
    assert result['sha256'][:12] in capsys.readouterr().out
    before = {p.name: p.read_bytes() for p in (root / 'out').rglob('*') if p.is_file()}
    report = (root / 'report.json').read_bytes()
    other = tmp_path / 'other'
    other.mkdir()
    H.write_export(other, noise=0.25)
    assert run(other, root) == 5
    assert {p.name: p.read_bytes() for p in (root / 'out').rglob('*') if p.is_file()} == before and (root / 'report.json').read_bytes() == report
    assert (other / 'candidate' / 'kya-risk-v1' / '1' / 'model.onnx').exists()
    (root / 'out' / 'meta.json').write_text('{')              # unreadable is not empty
    assert run(other, root) == 5
    assert run(other, root, '--replace-staging') == 0
    assert run(data, root, '--replace-staging') == 0


def test_exit_codes(tmp_path, monkeypatch, capsys):
    def export(**kw):
        d = tmp_path / 'd'
        d.mkdir(exist_ok=True)
        H.write_export(d, **kw)
        return d
    assert run(export(manifest=lambda m: m.update(featuresVersion='x')), tmp_path) == 2
    assert run(export(days={'train': 0, 'validation': 7, 'test': 14, 'calibration': 21}), tmp_path) == 3
    assert run(export(manifest=lambda m: m['featureIds'].append('label')), tmp_path) == 1
    assert 'forbidden_column' in capsys.readouterr().err
    assert run(tmp_path / 'nothing', tmp_path) == 1
    good = export()
    assert T.main(['--data', str(good), '--sample']) == 1     # a sample never goes to staging
    assert T.main(['--data', str(good), '--out', str(tmp_path / 'out'), '--report', str(tmp_path / 'r.json')]) == 1
    monkeypatch.setattr(T, 'onnx_parity', lambda *a: 1e-4)
    assert run(good, tmp_path) == 4
    assert not (tmp_path / 'out').exists()


def test_mlflow_can_fail_without_failing_the_training(trained, tmp_path):
    _, data, result = trained

    def gone(*a, **k):
        raise OSError('gone')
    r = T.train(str(data), str(tmp_path / 'out'), str(tmp_path / 'r.json'), sample=True, mlflow='http://localhost:1', opener=gone)
    assert r['sha256'] == result['sha256'] and r['mlflow']['status'] == 'failed:oserror'


def test_the_offline_scorer(trained, tmp_path):
    root, data, _ = trained
    rows = D.load_export(str(data), sample=True).rows['test'][:5]
    (tmp_path / 'in.jsonl').write_text(''.join(json.dumps({'id': r['checkoutId'], 'vector': r['vector']}) + '\n' for r in rows))
    model = root / 'out' / '1' / 'model.onnx'
    assert S.main(['--model', str(model), '--in', str(tmp_path / 'in.jsonl'), '--out', str(tmp_path / 'out.jsonl')]) == 0
    got = [json.loads(line) for line in (tmp_path / 'out.jsonl').read_text().splitlines()]
    assert [g['id'] for g in got] == [r['checkoutId'] for r in rows]
    assert np.allclose([T.score_of(g['p']) for g in got], T.scores_of(model.read_bytes(), rows), atol=0)
    assert S.score_rows(model.read_bytes(), []) == []
