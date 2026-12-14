"""Trains ato-risk-v1 (spec section 10; plan ATO-4 rulings 4-9, 12). May read labels (label wall: ml-training is outside
detection). Offline unless --mlflow is a URI (controller only). Deterministic: fixed params, no early-stopping split."""
import argparse
import hashlib
import json
import os
import sys
from datetime import datetime, timezone

import numpy as np
from sklearn.ensemble import HistGradientBoostingClassifier
from sklearn.metrics import average_precision_score, roc_auc_score

import ato_dataset as D
import ato_export as X
import ato_features as F
from mlflow_rest import MlflowRest

HERE = os.path.dirname(os.path.abspath(__file__))
DEFAULT_DATA = os.path.join(HERE, 'data')
DEFAULT_REPO = os.path.normpath(os.path.join(HERE, '..', 'model-repository'))
DEFAULT_REPORT = os.path.join(HERE, 'reports', 'ato-risk-v1-training.json')
PARAMS = dict(max_iter=300, learning_rate=0.08, max_leaf_nodes=31, min_samples_leaf=40, l2_regularization=1.0, early_stopping=False, class_weight='balanced', random_state=4)
TARGETS = {'benignHighMax': 0.005, 'benignGreyMax': 0.05}
FEATURE_BINS = ['missing', 'zero', 'q1', 'q2', 'q3', 'q4']
LIMITATIONS = [
    'Trained and tested on simulated traffic only (seeded simulator worlds); no real seller data.',
    'Features are the deterministic scorer signals (features.json); campaign membership is not a model feature.',
    'Shadow by default: the score is recorded beside the deterministic score and changes no decision until TS-ATO-MODEL is promoted by a human.',
    'Per-attack-type numbers rest on 10 test worlds (about 10 labels per takeover type): coarse estimates.'
]


def score_of(p):
    """Node: Math.floor(100 * p + 0.5) (half up), clamped 0-100."""
    return int(min(100, max(0, np.floor(float(p) * 100 + 0.5))))


def feature_bin(v):
    if v is None or v == -1 or not np.isfinite(v):
        return 0
    if v <= 0:
        return 1
    if v <= 0.25:
        return 2
    if v <= 0.5:
        return 3
    if v <= 0.75:
        return 4
    return 5


def score_bin(s):
    return int(min(9, max(0, s // 10)))


def pick_threshold(benign_scores, max_rate):
    arr = np.asarray(benign_scores)
    for s in range(0, 102):
        if (arr >= s).mean() <= max_rate:
            return s
    return 101


def band_of(score, bands):
    return 'high' if score >= bands['highFrom'] else 'grey' if score >= bands['greyFrom'] else 'low'


def shares(counts):
    total = float(sum(counts)) or 1.0
    return [c / total for c in counts]


def reference(Xtr, val_scores, ids):
    feats = {}
    for j, fid in enumerate(ids):
        counts = [0] * 6
        for v in Xtr[:, j]:
            counts[feature_bin(float(v))] += 1
        feats[fid] = {'bins': FEATURE_BINS, 'expected': shares(counts)}
    sc = [0] * 10
    for s in val_scores:
        sc[score_bin(s)] += 1
    return {'features': feats, 'score': {'edges': list(range(0, 101, 10)), 'expected': shares(sc)}}


def evaluate(rows, probs, bands):
    y = np.asarray([r['label'] for r in rows])
    scores = np.asarray([score_of(p) for p in probs])
    out = {'rows': int(len(rows)), 'positives': int(y.sum())}
    out['overall'] = {'auc': float(roc_auc_score(y, probs)) if 0 < y.sum() < len(y) else None,
                      'averagePrecision': float(average_precision_score(y, probs)) if y.sum() else None,
                      'benignGreyRate': float((scores[y == 0] >= bands['greyFrom']).mean()),
                      'benignHighRate': float((scores[y == 0] >= bands['highFrom']).mean())}
    per = {}
    for t in sorted({r['attackType'] for r in rows if r['attackType']}):
        idx = [i for i, r in enumerate(rows) if r['attackType'] == t]
        labels = {}
        for i in idx:
            labels.setdefault(rows[i]['labelId'], []).append(scores[i])
        per[t] = {'events': len(idx),
                  'eventRecallGrey': float(np.mean([scores[i] >= bands['greyFrom'] for i in idx])),
                  'eventRecallHigh': float(np.mean([scores[i] >= bands['highFrom'] for i in idx])),
                  'labels': len(labels),
                  'labelDetectedGrey': float(np.mean([max(v) >= bands['greyFrom'] for v in labels.values()])),
                  'labelDetectedHigh': float(np.mean([max(v) >= bands['highFrom'] for v in labels.values()]))}
    out['perAttackType'] = per
    return out


def partial_splits(manifest):
    """Preflight A-m6: the export writes each split's expectedSeeds (what seeds.js lists); fewer exported seeds, a missing
    split or a missing count is a partial export. Nothing restates the seeds.js sizes here."""
    out = []
    for n in D.SPLITS:
        sp = manifest['splits'].get(n)
        exp = sp.get('expectedSeeds') if sp else None
        if not isinstance(exp, int) or len(sp.get('seeds', [])) < exp:
            out.append(n)
    return out


def _log(msg):
    print('[ato_train] %s' % msg, file=sys.stderr)


def _write(path, data, binary=False):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, 'wb' if binary else 'w', **({} if binary else {'encoding': 'utf-8'})) as f:
        f.write(data)


def train(data_dir, repo_dir, report_path, mlflow_uri='none', params=None, allow_partial=False, mlflow_factory=None):
    params = dict(PARAMS if params is None else params)
    defs = F.load_defs()
    ids = F.model_feature_ids(defs)
    manifest = D.load_manifest(data_dir)
    if manifest['featuresVersion'] != defs['version'] or manifest['modelFeatureIds'] != ids:
        raise SystemExit('training export was made for %s; features.json is %s: re-run npm run ato:export-training' % (manifest['featuresVersion'], defs['version']))
    partial = partial_splits(manifest)
    if partial and not allow_partial:
        raise SystemExit('partial export (%s: fewer seeds than seeds.js lists, or no expectedSeeds): re-run npm run ato:export-training or pass --allow-partial' % ','.join(partial))
    splits = {n: D.load_split(data_dir, n) for n in D.SPLITS}
    for rows in splits.values():
        D.verify_parity(rows, defs)
    D.assert_split_integrity(splits)
    Xtr, ytr = D.matrix(splits['train'])
    Xva, _ = D.matrix(splits['validation'])
    Xte, _ = D.matrix(splits['test'])
    model = HistGradientBoostingClassifier(**params).fit(Xtr, ytr)
    onnx_bytes = X.export_onnx(model, len(ids))
    parity = max(X.onnx_parity(model, onnx_bytes, Xva), X.onnx_parity(model, onnx_bytes, Xte))
    if parity > 1e-5:
        raise SystemExit('ONNX probabilities differ from sklearn by %g (> 1e-5)' % parity)
    # Preflight A-m5: bands and the reports use the ONNX float32 probabilities, i.e. what Triton will serve.
    pva = X.onnx_probabilities(onnx_bytes, Xva)
    va_scores = [score_of(p) for p in pva]
    benign_va = [s for s, r in zip(va_scores, splits['validation']) if r['label'] == 0]
    bands = {'greyFrom': pick_threshold(benign_va, TARGETS['benignGreyMax']), 'highFrom': pick_threshold(benign_va, TARGETS['benignHighMax'])}
    if bands['greyFrom'] > bands['highFrom']:
        bands['greyFrom'] = bands['highFrom']
    pte = X.onnx_probabilities(onnx_bytes, Xte)
    sha = hashlib.sha256(onnx_bytes).hexdigest()
    now = datetime.now(timezone.utc).strftime('%Y-%m-%dT%H:%M:%S.000Z')
    split_info = {n: {'seeds': [min(manifest['splits'][n]['seeds']), max(manifest['splits'][n]['seeds'])], 'anchor': manifest['splits'][n]['anchor'], 'rows': len(splits[n]), 'positives': int(sum(r['label'] for r in splits[n]))} for n in D.SPLITS}
    report = {'model': X.MODEL_NAME, 'trainedAt': now, 'params': params, 'targets': TARGETS, 'bands': bands, 'splits': split_info, 'onnxParity': parity,
              'validation': evaluate(splits['validation'], pva, bands), 'test': evaluate(splits['test'], pte, bands), 'sha256': sha}
    run_id = None
    client = None
    if mlflow_uri and mlflow_uri != 'none':
        client = (mlflow_factory or MlflowRest)(mlflow_uri)
        exp = client.experiment_id('ato-risk')
        run_id, artifact_uri = client.create_run(exp, X.MODEL_NAME, {'sha256': sha, 'featuresVersion': defs['version'], 'generator': 'ato_train.py'})
    meta = {'modelName': X.MODEL_NAME, 'version': X.MODEL_NAME, 'featuresVersion': defs['version'], 'featureIds': ids, 'missing': F.MISSING,
            'input': {'name': 'features', 'datatype': 'FP32', 'dims': [-1, len(ids)]}, 'output': {'name': 'probabilities', 'positiveIndex': 1},
            'bands': bands, 'scoreRule': 'floor(100*p + 0.5)', 'sha256': sha, 'trainedAt': now, 'mlflowRunId': run_id, 'splits': split_info,
            'reference': reference(Xtr, va_scores, ids)}
    card = {'modelId': X.MODEL_NAME, 'version': X.MODEL_NAME, 'type': 'HistGradientBoostingClassifier (scikit-learn) -> ONNX', 'served': 'triton', 'mode': 'shadow (TS-ATO-MODEL)',
            'purpose': 'Per-event account-takeover risk from the deterministic scorer signals, recorded beside the deterministic score.',
            'featuresVersion': defs['version'], 'featureIds': ids, 'labels': ['benign', 'attack'], 'trainCount': split_info['train']['rows'], 'valCount': split_info['validation']['rows'],
            'testCount': split_info['test']['rows'], 'trainSeeds': '%d-%d' % tuple(split_info['train']['seeds']), 'valSeeds': '%d-%d' % tuple(split_info['validation']['seeds']),
            'testSeeds': '%d-%d' % tuple(split_info['test']['seeds']), 'bands': bands, 'testMetrics': report['test']['overall'], 'testPerAttackType': report['test']['perAttackType'],
            'params': params, 'sha256': sha, 'trainedAt': now, 'mlflowRunId': run_id, 'limitations': LIMITATIONS}
    mdir = os.path.join(repo_dir, X.MODEL_NAME)
    _write(os.path.join(mdir, '1', 'model.onnx'), onnx_bytes, binary=True)
    _write(os.path.join(mdir, 'config.pbtxt'), X.config_pbtxt(len(ids)))
    _write(os.path.join(mdir, 'meta.json'), json.dumps(meta, indent=1) + '\n')
    _write(os.path.join(mdir, 'model_card.json'), json.dumps(card, indent=1) + '\n')
    _write(report_path, json.dumps(report, indent=1) + '\n')
    if client:
        metrics = {'onnx_parity': parity, 'grey_from': bands['greyFrom'], 'high_from': bands['highFrom']}
        for k, v in report['test']['overall'].items():
            if v is not None:
                metrics['test_' + k] = v
        for t, m in report['test']['perAttackType'].items():
            metrics['test_%s_label_detected_grey' % t] = m['labelDetectedGrey']
            metrics['test_%s_label_detected_high' % t] = m['labelDetectedHigh']
        p = {**params, **{'split_%s' % n: '%s seeds %s, anchor %s' % (n, s['seeds'], s['anchor']) for n, s in split_info.items()}}
        # Amendment (Task 4): params, metrics and tags of record first; the artifact upload is best-effort (the repo copy is
        # the source of truth, its sha256 is a tag), so a failed upload is logged by code and training still succeeds.
        client.log_batch(run_id, p, metrics, {'sha256': sha, 'featuresVersion': defs['version'], 'greyFrom': bands['greyFrom'], 'highFrom': bands['highFrom'], 'partial': ','.join(partial) or 'no'})
        upload = {}
        for rel, path in (('model.onnx', os.path.join(mdir, '1', 'model.onnx')), ('meta.json', os.path.join(mdir, 'meta.json')), ('model_card.json', os.path.join(mdir, 'model_card.json')), ('ato-risk-v1-training.json', report_path)):
            with open(path, 'rb') as f:
                upload[rel] = client.upload_artifact(run_id, artifact_uri, rel, f.read())
            if upload[rel] != 'ok':
                _log('mlflow artifact %s %s (best-effort; training unaffected)' % (rel, upload[rel]))
        client.log_batch(run_id, {}, {}, {'artifact_upload': ','.join('%s=%s' % kv for kv in sorted(upload.items()))})
        client.finish(run_id)
    return {'featureIds': ids, 'bands': bands, 'onnxParity': parity, 'sha256': sha, 'mlflowRunId': run_id, 'test': report['test']}


def main(argv=None):
    ap = argparse.ArgumentParser(description='Train ato-risk-v1 (offline unless --mlflow is a URI).')
    ap.add_argument('--data', default=DEFAULT_DATA)
    ap.add_argument('--repo', default=DEFAULT_REPO)
    ap.add_argument('--report', default=DEFAULT_REPORT)
    ap.add_argument('--mlflow', default='none', help="'none' (default) or the tracking URI (controller only)")
    ap.add_argument('--allow-partial', action='store_true')
    a = ap.parse_args(argv)
    s = train(a.data, a.repo, a.report, mlflow_uri=a.mlflow, allow_partial=a.allow_partial)
    o = s['test']['overall']
    print('ato-risk-v1 sha256 %s bands %s onnx parity %.2e' % (s['sha256'], s['bands'], s['onnxParity']))
    print('test: auc %s ap %s benign grey %.4f high %.4f' % (o['auc'], o['averagePrecision'], o['benignGreyRate'], o['benignHighRate']))
    for t, m in s['test']['perAttackType'].items():
        print('  %s: labels %d, detected grey %.3f high %.3f; events %d recall grey %.3f high %.3f' % (t, m['labels'], m['labelDetectedGrey'], m['labelDetectedHigh'], m['events'], m['eventRecallGrey'], m['eventRecallHigh']))
    print('mlflow run %s' % s['mlflowRunId'])
    return 0


if __name__ == '__main__':
    sys.exit(main())
