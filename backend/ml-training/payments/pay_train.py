"""Trains pay-risk-v1 (spec section 8; plan P4 rulings 2-10; amendments A1, A18-A21). May read labels (label wall:
ml-training is outside detection). Offline unless --mlflow is a URI (controller only, Task 14b). Deterministic: fixed params,
no early-stopping split. Bands are chosen on the calibration split (1101-1106) ONLY (R3); validation and test are reported.
Writes the STAGING artifacts; the controller places them into the Triton model repository (ruling 2).
Final review M1: staging is never overwritten silently. Artifacts are written to a temporary folder beside the target and
swapped in only when no staged model exists or the new ONNX reproduces the staged sha256 (the 14b retrain refreshes the card
and report that way); otherwise staging and the report stay untouched, the new artifacts and their report go to the candidate
folder (default data/candidate/pay-risk-v1/, gitignored) and the CLI exits 5 (staging_sha_mismatch). --replace-staging
overrides that explicitly."""
import argparse
import hashlib
import json
import os
import shutil
import sys
import tempfile
from datetime import datetime, timezone

import numpy as np
from sklearn.ensemble import HistGradientBoostingClassifier
from sklearn.metrics import average_precision_score, roc_auc_score

import pay_dataset as D
import pay_features as F
from pay_export import MODEL_NAME, config_pbtxt
from pay_shared import MlflowRest, describe, export_onnx, onnx_parity, onnx_probabilities

HERE = os.path.dirname(os.path.abspath(__file__))
DEFAULT_DATA = os.path.join(HERE, 'data')
DEFAULT_OUT = os.path.join(HERE, 'artifacts', MODEL_NAME)
DEFAULT_REPORT = os.path.join(HERE, 'reports', '%s-training.json' % MODEL_NAME)
PARAMS = dict(max_iter=300, learning_rate=0.08, max_leaf_nodes=31, min_samples_leaf=40, l2_regularization=1.0, early_stopping=False, class_weight='balanced', random_state=4)
TARGETS = {'benignHighMax': 0.005, 'benignGreyMax': 0.05}
GREY_FLOOR = 10
ONNX_PARITY_MAX = 1e-5
PATTERNS = ['card_testing', 'bin_attack', 'stolen_card', 'reshipping_ring', 'friendly_fraud', 'ato_linked_spend']
LIMITATIONS = [
    'Trained and tested on simulated checkouts only (seeded simulator worlds); no real card or buyer data.',
    'Held-out test campaigns are new instances of the six simulator attack templates that also appear in training: the test measures recall on known attack shapes, not on new ones (see leaveOnePatternOut).',
    'Friendly fraud is a genuine purchase by the card holder and looks like the holder\'s own purchase at checkout by construction; it is labelled only through a lost dispute (see the friendly_fraud numbers below).',
    'Dispute labels come from the SIMULATED issuer (a model of evidence strength, not a card network): a benign checkout can carry a dispute label (label noise, counted in labels.benignWithDisputeLabel).',
    'Features are the deterministic scorer signals (features.json pay-features-v1); campaign membership and Redis counters are not model features.',
    'Shadow by default: the score is recorded beside the deterministic score and changes no decision until a human promotes TS-PAY-MODEL; even then it can raise a band at most to high and never lowers one.',
    'Per-pattern numbers rest on ten test worlds (a handful of labels per pattern): coarse estimates.'
]
BASE_DISCLOSURES = ['simulated_data_only', 'dispute_labels_simulated_issuer', 'friendly_fraud_undetectable_at_checkout']
LABEL_NOISE_DISCLOSURE = 'dispute_only_positives_and_benign_dispute_labels'
CALIBRATION_IN_SAMPLE_NOTE = 'in-sample for the band choice (the bands were picked on these benign rows); validation and test are the out-of-sample estimates'


def disclosures(band_seeds):
    """The band-seed code is derived from the verified calibration seed set (pay_dataset.assert_seed_sets)."""
    return BASE_DISCLOSURES + ['bands_from_calibration_seeds_%d_%d' % (min(band_seeds), max(band_seeds)), LABEL_NOISE_DISCLOSURE]
FEATURE_BINS = ['missing', 'zero', 'q1', 'q2', 'q3', 'q4']


def score_of(p):
    """Node: Math.floor(Math.fround(p) * 100 + 0.5), clamped 0-100."""
    return int(min(100, max(0, np.floor(float(np.float32(p)) * 100 + 0.5))))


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


def shares(counts):
    total = float(sum(counts)) or 1.0
    return [c / total for c in counts]


def pick_threshold(benign_scores, max_rate):
    """The smallest integer score whose benign rate at or above it is <= max_rate (101 = no score qualifies)."""
    arr = np.asarray(benign_scores)
    if arr.size == 0:
        raise ValueError('no benign calibration rows to pick a band from')
    for s in range(0, 102):
        if (arr >= s).mean() <= max_rate:
            return s
    return 101


def band_of(score, bands):
    return 'high' if score >= bands['highFrom'] else 'grey' if score >= bands['greyFrom'] else 'low'


def r4(x):
    return None if x is None or not np.isfinite(x) else round(float(x), 4)


def sig3(x):
    """A1: 3 significant digits (the committed report is in the no-PAN scan; long float fractions can look like a PAN)."""
    return float('%.3g' % float(x))


def auc(y, p):
    return r4(roc_auc_score(y, p)) if 0 < int(np.sum(y)) < len(y) else None


def ap(y, p):
    return r4(average_precision_score(y, p)) if int(np.sum(y)) else None


def evaluate(rows, probs, scores, bands):
    """Ranking metrics on the ONNX probabilities, band rates on the served integer scores. Against y (truth OR dispute) and
    yTruth (ruling 5)."""
    y = np.asarray([int(r['y']) for r in rows])
    yt = np.asarray([int(r['yTruth']) for r in rows])
    p = np.asarray(probs, dtype=float)
    benign_idx = [i for i, r in enumerate(rows) if r['pattern'] is None]
    benign = [scores[i] for i in benign_idx]
    out = {'rows': len(rows), 'positives': int(y.sum()), 'positivesTruth': int(yt.sum()), 'auc': auc(y, p), 'aucTruth': auc(yt, p),
           'ap': ap(y, p), 'apTruth': ap(yt, p),
           'benignGreyRate': r4(np.mean([band_of(s, bands) != 'low' for s in benign])) if benign else None,
           'benignHighRate': r4(np.mean([band_of(s, bands) == 'high' for s in benign])) if benign else None,
           'perPattern': {}, 'benignByPersona': {}}
    for pat in PATTERNS:
        idx = [i for i, r in enumerate(rows) if r['pattern'] == pat]
        if not idx:
            continue
        labels = {}
        for i in idx:
            labels.setdefault(rows[i]['labelId'], []).append(scores[i])
        yp = np.asarray([1] * len(idx) + [0] * len(benign_idx))
        out['perPattern'][pat] = {
            'checkouts': len(idx), 'labels': len(labels), 'positives': int(sum(int(rows[i]['y']) for i in idx)),
            'aucVsBenign': auc(yp, np.concatenate([p[idx], p[benign_idx]])) if benign_idx else None,
            'checkoutRecallGrey': r4(np.mean([band_of(scores[i], bands) != 'low' for i in idx])),
            'checkoutRecallHigh': r4(np.mean([band_of(scores[i], bands) == 'high' for i in idx])),
            'labelDetectedGrey': r4(np.mean([any(band_of(s, bands) != 'low' for s in v) for v in labels.values()])),
            'labelDetectedHigh': r4(np.mean([any(band_of(s, bands) == 'high' for s in v) for v in labels.values()]))}
    for persona in sorted({r['persona'] for r in rows if r['pattern'] is None and r['persona']}):
        ps = [s for r, s in zip(rows, scores) if r['pattern'] is None and r['persona'] == persona]
        out['benignByPersona'][persona] = {'checkouts': len(ps), 'greyRate': r4(np.mean([band_of(s, bands) != 'low' for s in ps])), 'highRate': r4(np.mean([band_of(s, bands) == 'high' for s in ps]))}
    return out


def leave_one_pattern_out(train_rows, test_rows):
    """Train without one pattern's checkouts; AUC of that pattern's test checkouts against all benign test checkouts."""
    out = {}
    benign_test = [r for r in test_rows if r['pattern'] is None]
    for pat in PATTERNS:
        pos_test = [r for r in test_rows if r['pattern'] == pat]
        if not pos_test or not benign_test:
            continue
        kept = [r for r in train_rows if r['pattern'] != pat]
        X, y = D.matrix(kept)
        if y.sum() == 0:
            continue
        m = HistGradientBoostingClassifier(**PARAMS).fit(X, y)
        Xt, _ = D.matrix(pos_test + benign_test)
        yt = np.asarray([1] * len(pos_test) + [0] * len(benign_test))
        out[pat] = auc(yt, m.predict_proba(Xt)[:, 1])
    return out


def label_noise(rows):
    """A18: dispute-only positives (positive through a lost dispute alone) by pattern ('benign' = no ground-truth label),
    and benign rows carrying a dispute label (simulated-issuer label noise)."""
    by = {}
    for r in rows:
        if int(r['y']) and not r['yTruth']:
            k = r['pattern'] or 'benign'
            by[k] = by.get(k, 0) + 1
    return {'disputeOnlyPositives': sum(by.values()), 'disputeOnlyByPattern': dict(sorted(by.items())),
            'benignWithDisputeLabel': sum(1 for r in rows if not r.get('labelId') and r['yDispute'])}


def label_noise_limitation(noise):
    per = ', '.join('%s %d' % (n, noise[n]['benignWithDisputeLabel']) for n in D.SPLITS)
    dis = ', '.join('%s %d' % (n, noise[n]['disputeOnlyPositives']) for n in D.SPLITS)
    total = sum(noise[n]['benignWithDisputeLabel'] for n in D.SPLITS)
    return ('Label noise: %d benign checkouts (no ground-truth label) carry a positive dispute label from the simulated issuer (%s); '
            'dispute-only positives per split: %s (see labelNoise).' % (total, per, dis))


def friendly_fraud_limitation(test_metrics, lopo):
    ff = test_metrics['perPattern'].get('friendly_fraud')
    if not ff:
        return None
    return ('Friendly fraud on the test split: full-model AUC vs benign %s over %d checkouts, of which only %d carry a positive (dispute) '
            'label; without friendly-fraud training rows (leave-one-pattern-out) it is %s. The model has no reliable friendly-fraud '
            'signal at checkout: treat the difference as noise.' % (ff['aucVsBenign'], ff['checkouts'], ff['positives'], lopo.get('friendly_fraud')))


def mark_in_sample(metrics):
    """M2: the calibration metrics are marked in-sample for the band choice."""
    out = dict(metrics)
    out['calibration'] = dict(metrics['calibration'], bandFit=True, note=CALIBRATION_IN_SAMPLE_NOTE)
    return out


def reference(train_rows, val_scores, ids):
    feats = {}
    for j, fid in enumerate(ids):
        counts = [0] * len(FEATURE_BINS)
        for r in train_rows:
            counts[feature_bin(r['vector'][j])] += 1
        feats[fid] = {'expected': shares(counts)}
    sc = [0] * 10
    for s in val_scores:
        sc[score_bin(s)] += 1
    return {'features': feats, 'score': {'expected': shares(sc)}}


class OnnxParityError(Exception):
    code = 'onnx_parity'


class StagingShaMismatch(Exception):
    """The new ONNX does not reproduce the staged sha256; staging was left untouched (CLI exit 5)."""


def default_candidate_dir(data_dir):
    return os.path.join(data_dir, 'candidate', MODEL_NAME)


def _staged_sha(out_dir):
    """None when nothing is staged (no folder or an empty one); else the staged meta.json sha256, or 'unreadable'."""
    if not os.path.isdir(out_dir) or not os.listdir(out_dir):
        return None
    try:
        with open(os.path.join(out_dir, 'meta.json'), encoding='utf-8') as f:
            sha = json.load(f).get('sha256')
        return sha if isinstance(sha, str) and sha else 'unreadable'
    except Exception:  # noqa: BLE001 — a staged folder we cannot read is never overwritten without the flag
        return 'unreadable'


def _write_json(path, obj):
    with open(path, 'w', encoding='utf-8') as f:
        json.dump(obj, f, indent=2)
        f.write('\n')


def _replace_dir(target, write):
    """Writes a fresh folder with write(tmp) next to target, then swaps it in (rename; the old folder is removed after the
    swap). A failing write removes the temporary folder and leaves target as it was."""
    target = os.path.abspath(target)
    parent = os.path.dirname(target)
    os.makedirs(parent, exist_ok=True)
    tmp = tempfile.mkdtemp(prefix='.%s.tmp-' % os.path.basename(target), dir=parent)
    try:
        write(tmp)
        os.chmod(tmp, 0o755)
    except BaseException:
        shutil.rmtree(tmp, ignore_errors=True)
        raise
    old = None
    if os.path.exists(target):
        old = tempfile.mkdtemp(prefix='.%s.old-' % os.path.basename(target), dir=parent)
        os.rmdir(old)
        os.rename(target, old)
    os.rename(tmp, target)
    if old:
        shutil.rmtree(old, ignore_errors=True)


def _mlflow_soft(fn, state):
    try:
        return fn()
    except Exception as e:  # noqa: BLE001 — failure-soft by design (ruling R2): training never fails on MLflow
        state['status'] = 'failed:%s' % type(e).__name__.lower()
        return None


def _band_evidence(cal_rows, cal_scores, bands, grey_picked, high_picked):
    benign = [s for r, s in zip(cal_rows, cal_scores) if r['pattern'] is None]
    pos = [s for r, s in zip(cal_rows, cal_scores) if int(r['y'])]
    at = lambda xs, v: sum(1 for s in xs if s == v)  # noqa: E731
    return {'split': 'calibration', 'benignRows': len(benign), 'positiveRows': len(pos), 'pickedGrey': grey_picked, 'pickedHigh': high_picked,
            'massAt': {k: {'score': bands[k], 'benign': at(benign, bands[k]), 'positive': at(pos, bands[k])} for k in ('greyFrom', 'highFrom')},
            'benignScores': benign}


def train(data_dir=DEFAULT_DATA, out_dir=DEFAULT_OUT, report_path=DEFAULT_REPORT, mlflow=None, opener=None, candidate_dir=None, replace_staging=False):
    defs = F.load_defs()
    ids = F.model_feature_ids(defs)
    head = D.load_manifest(data_dir)
    if head.get('featureIds') != ids or head.get('featuresVersion') != defs['version']:
        raise D.ParityMismatch('export was made for another features file')
    manifest, splits = D.load_export(data_dir)
    band_seeds = D.assert_seed_sets(manifest)
    for n in D.SPLITS:
        D.verify_parity(splits[n], defs)
    D.assert_split_integrity(splits)
    mats = {n: D.matrix(splits[n]) for n in D.SPLITS}
    Xtr, ytr = mats['train']
    if Xtr.shape[1] != len(ids):
        raise D.ParityMismatch('matrix has %d columns, expected %d' % (Xtr.shape[1], len(ids)))
    model = HistGradientBoostingClassifier(**PARAMS).fit(Xtr, ytr)
    onnx_bytes = export_onnx(model, len(ids))
    parity = max(onnx_parity(model, onnx_bytes, mats[n][0]) for n in D.SPLITS)
    if parity > ONNX_PARITY_MAX:
        raise OnnxParityError('onnx parity %.3g' % parity)
    sha = hashlib.sha256(onnx_bytes).hexdigest()
    probs = {n: onnx_probabilities(onnx_bytes, mats[n][0]) for n in D.SPLITS}
    scores = {n: [score_of(p) for p in probs[n]] for n in D.SPLITS}
    cal_benign = [s for r, s in zip(splits['calibration'], scores['calibration']) if r['pattern'] is None]
    grey_picked = pick_threshold(cal_benign, TARGETS['benignGreyMax'])
    high_picked = pick_threshold(cal_benign, TARGETS['benignHighMax'])
    bands = {'greyFrom': max(GREY_FLOOR, grey_picked), 'highFrom': high_picked}
    bands['highFrom'] = max(bands['highFrom'], bands['greyFrom'])
    evidence = _band_evidence(splits['calibration'], scores['calibration'], bands, grey_picked, high_picked)
    raw_metrics = {n: evaluate(splits[n], probs[n], scores[n], bands) for n in ('validation', 'test', 'calibration')}
    lopo = leave_one_pattern_out(splits['train'], splits['test'])
    metrics = mark_in_sample(raw_metrics)
    noise = {n: label_noise(splits[n]) for n in D.SPLITS}
    limitations = LIMITATIONS + [l for l in (friendly_fraud_limitation(raw_metrics['test'], lopo), label_noise_limitation(noise),
                                             'Calibration benign grey/high rates are %s.' % CALIBRATION_IN_SAMPLE_NOTE) if l]
    io = describe(onnx_bytes)
    meta = {
        'modelName': MODEL_NAME, 'version': MODEL_NAME, 'featuresVersion': defs['version'], 'featureIds': ids, 'missing': -1,
        'input': {'name': 'features', 'datatype': 'FP32', 'dims': [-1, len(ids)]}, 'output': {'name': 'probabilities', 'positiveIndex': 1},
        'bands': bands, 'bandRule': 'greyFrom = max(10, smallest score with benign calibration rate <= 5%%); highFrom = smallest with <= 0.5%% (picked grey %d)' % grey_picked,
        'bandSeeds': band_seeds, 'reference': reference(splits['train'], scores['validation'], ids),
        'sha256': sha, 'exportVersion': manifest['version'], 'onnxIo': io
    }
    rng = lambda n: '%d-%d' % (min(manifest['splits'][n]['seeds']), max(manifest['splits'][n]['seeds']))  # noqa: E731
    mlstate = {'status': 'off', 'runId': None}
    card = {
        'modelId': MODEL_NAME, 'version': MODEL_NAME, 'type': 'HistGradientBoostingClassifier (ONNX, opset 17, zipmap off)', 'served': 'triton (shadow until TS-PAY-MODEL is promoted)', 'mode': 'shadow',
        'featuresVersion': defs['version'], 'trainCount': len(splits['train']), 'valCount': len(splits['validation']), 'testCount': len(splits['test']), 'calibrationCount': len(splits['calibration']),
        'trainSeeds': rng('train'), 'valSeeds': rng('validation'), 'testSeeds': rng('test'), 'bandSeeds': rng('calibration'), 'sha256': sha,
        'trainedAt': datetime.now(timezone.utc).strftime('%Y-%m-%dT%H:%M:%S.000Z'), 'mlflowRunId': None,
        'metrics': {n: {k: v for k, v in m.items() if k not in ('perPattern', 'benignByPersona')} for n, m in metrics.items()},
        'perPattern': metrics['test']['perPattern'], 'leaveOnePatternOut': lopo,
        'labels': {n: {k: manifest['splits'][n].get(k) for k in ('positives', 'positivesBySource', 'benignWithDisputeLabel')} for n in D.SPLITS},
        'labelNoise': noise,
        'limitations': limitations, 'disclosures': disclosures(band_seeds), 'bands': bands, 'bandRule': meta['bandRule']
    }
    if mlflow:
        client = _mlflow_soft(lambda: MlflowRest(mlflow, opener=opener), mlstate)
        exp = _mlflow_soft(lambda: client.experiment_id('pay-risk'), mlstate) if client else None
        created = _mlflow_soft(lambda: client.create_run(exp, MODEL_NAME, {'sha256': sha, 'featuresVersion': defs['version']}), mlstate) if exp else None
        if created:
            run_id, art = created
            mlstate.update({'status': 'ok', 'runId': run_id})
            card['mlflowRunId'] = run_id
            flat = {'%s_%s' % (n, k): v for n, m in raw_metrics.items() for k, v in m.items() if isinstance(v, (int, float)) and not isinstance(v, bool) and v is not None}
            flat.update({'lopo_%s' % k: v for k, v in lopo.items() if v is not None})
            _mlflow_soft(lambda: client.log_batch(run_id, {**PARAMS, 'greyFrom': bands['greyFrom'], 'highFrom': bands['highFrom']}, flat, {'sha256': sha, 'bandRule': meta['bandRule']}), mlstate)
            uploads = {}
            for rel, data in (('model.onnx', onnx_bytes), ('meta.json', json.dumps(meta).encode()), ('model_card.json', json.dumps(card).encode())):
                uploads[rel] = _mlflow_soft(lambda: client.upload_artifact(run_id, art, rel, data), {'status': ''}) or 'failed'
            mlstate['artifacts'] = uploads
            _mlflow_soft(lambda: client.finish(run_id, 'FINISHED' if mlstate['status'] == 'ok' else 'FAILED'), mlstate)
    def write_artifacts(d, with_report=False):
        os.makedirs(os.path.join(d, '1'), exist_ok=True)
        with open(os.path.join(d, '1', 'model.onnx'), 'wb') as f:
            f.write(onnx_bytes)
        with open(os.path.join(d, 'config.pbtxt'), 'w', encoding='utf-8') as f:
            f.write(config_pbtxt(len(ids)))
        _write_json(os.path.join(d, 'meta.json'), meta)
        _write_json(os.path.join(d, 'model_card.json'), card)
        if with_report:
            _write_json(os.path.join(d, '%s-training.json' % MODEL_NAME), report)
    result = {'model': MODEL_NAME, 'sha256': sha, 'sizeBytes': len(onnx_bytes), 'featuresVersion': defs['version'], 'exportVersion': manifest['version'],
              'params': PARAMS, 'bands': bands, 'bandRule': meta['bandRule'], 'onnxParity': sig3(parity),
              'splits': {n: {'seeds': rng(n), 'rows': len(splits[n]), 'positives': int(mats[n][1].sum())} for n in D.SPLITS},
              'labels': card['labels'], 'labelNoise': noise,
              'metrics': metrics, 'leaveOnePatternOut': lopo, 'mlflow': mlstate, 'bandEvidence': evidence}
    report = dict(result, bandEvidence={k: v for k, v in evidence.items() if k != 'benignScores'})
    staged = _staged_sha(out_dir)
    if staged is not None and staged != sha and not replace_staging:
        cand = candidate_dir or default_candidate_dir(data_dir)
        _replace_dir(cand, lambda d: write_artifacts(d, with_report=True))
        raise StagingShaMismatch('new sha256 %s differs from the staged %s; staging and the report are untouched; candidate kept at %s'
                                 % (sha[:12], staged[:12], cand))
    _replace_dir(out_dir, write_artifacts)
    os.makedirs(os.path.dirname(os.path.abspath(report_path)), exist_ok=True)
    _write_json(report_path, report)
    return result


def main(argv=None):
    ap_ = argparse.ArgumentParser(description='Train pay-risk-v1 (offline unless --mlflow is a URI; controller only).')
    ap_.add_argument('--data', default=DEFAULT_DATA)
    ap_.add_argument('--out', default=DEFAULT_OUT)
    ap_.add_argument('--report', default=DEFAULT_REPORT)
    ap_.add_argument('--mlflow', default='none', help="'none' or an http(s) MLflow URI")
    ap_.add_argument('--candidate', default=None, help='where a model that does not reproduce the staged sha256 is kept (default: <data>/candidate/pay-risk-v1)')
    ap_.add_argument('--replace-staging', action='store_true', help='replace a staged model with another sha256 (explicit; the P4 benchmark and held-out pins then refuse it)')
    a = ap_.parse_args(argv)
    try:
        r = train(a.data, a.out, a.report, mlflow=None if a.mlflow == 'none' else a.mlflow, candidate_dir=a.candidate, replace_staging=a.replace_staging)
    except StagingShaMismatch as e:
        print('staging_sha_mismatch: %s' % str(e)[:400], file=sys.stderr)
        return 5
    except D.ParityMismatch as e:
        print('parity_mismatch: %s' % str(e)[:200], file=sys.stderr)
        return 2
    except D.SplitIntegrityError as e:
        print('split_integrity: %s' % str(e)[:200], file=sys.stderr)
        return 3
    except OnnxParityError as e:
        print('onnx_parity: %s' % str(e)[:200], file=sys.stderr)
        return 4
    except D.ExportInvalid as e:
        print('export_invalid: %s' % str(e)[:200], file=sys.stderr)
        return 1
    except Exception as e:  # noqa: BLE001
        print('error: %s' % type(e).__name__, file=sys.stderr)
        return 1
    t = r['metrics']['test']
    print('pay-risk-v1 sha256 %s bands %d/%d test AUC %s AP %s benign grey %s high %s mlflow %s' % (r['sha256'][:12], r['bands']['greyFrom'], r['bands']['highFrom'], t['auc'], t['ap'], t['benignGreyRate'], t['benignHighRate'], r['mlflow']['status']))
    return 0


if __name__ == '__main__':
    sys.exit(main())
