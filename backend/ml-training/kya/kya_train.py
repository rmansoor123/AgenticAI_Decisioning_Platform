"""Trains kya-risk-v1 (plan K3 Task 6): does a verified checkout of a shopping agent belong to a farm? Offline and deterministic;
may read labels (label wall). The one band, `greyFrom`, is chosen on the calibration seeds alone; validation and test are only
reported. Writes the STAGING artifacts; the controller places them where they are served.

  python3 backend/ml-training/kya/kya_train.py            exit 0, or 2 parity, 3 split integrity, 4 ONNX parity,
                                                          5 another model is staged already (kept; the new one goes to
                                                          <data>/candidate/), 1 anything else

A staged model is replaced only by one with the same hash, or with --replace-staging."""
import argparse
import hashlib
import json
import os
import shutil
import sys
import tempfile
from datetime import datetime, timezone

import numpy as np
from scipy.stats import spearmanr
from sklearn.ensemble import HistGradientBoostingClassifier
from sklearn.inspection import permutation_importance
from sklearn.metrics import average_precision_score, precision_recall_curve, roc_auc_score

import kya_dataset as D
from kya_shared import MODEL_NAME, MlflowRest, config_pbtxt, describe, export_onnx, onnx_parity, onnx_probabilities

HERE = os.path.dirname(os.path.abspath(__file__))
DEFAULT_DATA = os.path.join(HERE, 'data')
DEFAULT_OUT = os.path.join(HERE, 'artifacts', MODEL_NAME)
DEFAULT_REPORT = os.path.join(HERE, 'reports', '%s-training.json' % MODEL_NAME)
PARAMS = dict(max_iter=300, learning_rate=0.08, max_leaf_nodes=31, min_samples_leaf=40, l2_regularization=1.0, early_stopping=False, class_weight='balanced', random_state=4)
LOOKALIKE_MAX = 0.01      # of the lookalikes' checkouts at or above the band
BENIGN_MAX = 0.005        # of all honest checkouts
STEP = 10000              # scores have four decimals
GREY_FLOOR = 0.1
NO_GREY = 1.0001          # no score is grey
ONNX_PARITY_MAX = 1e-5
IMPORTANCE_REPEATS = 10
BAND_RULE = 'the smallest score from 0.1 on with at most 1 % of the lookalikes\' and at most 0.5 % of all honest calibration checkouts at or above it'
# where the threshold behind it comes from, beside every such number
AT_PRECISION_NOTE = 'its threshold was picked on the rows it is measured on: compare it with the yardstick only, it is not the recall of the model (`recall`, at the band)'
# progress ledger of K3: boosted trees on what KYA saw of the past 24 h, on the frozen simulator, other seeds
YARDSTICK = {'recall': 0.54, 'precision': 0.95, 'auc': 0.951, 'note': 'boosted trees on 24 h of what KYA sees, per checkout, on other seeds of the same simulator', 'recallAtPrecision95Note': AT_PRECISION_NOTE}
POSITIONS = (('1', 1, 1), ('2', 2, 2), ('3-5', 3, 5), ('6-10', 6, 10), ('11+', 11, None))
BOOTSTRAP = 2000
LIMITATIONS = [
    'Simulated data only: seeded runs of the KYA simulator. No real agent, buyer or card. Nothing here says how the model does on real traffic.',
    'Honest groups in the simulator rarely share two addresses, a trait that separates them from farms. Real ones do so more often: expect lower numbers in reality.',
    'No detector of new kinds of farm: the test farms are new instances of the four simulated kinds that are also in training. leave-one-farm-kind-out (leaveOneFarmKindOut) shows what is left for a kind the model has not seen.',
    'Volume: in the simulator only honest busy agents make 80 or more checkouts, so agent size may lower a score (agent_burst divides by it). See importance.direction. A large real farm could profit from that.',
    'Several features describe the whole operator, so honest customers of an operator that also serves a farm look worse than others: see benignAtFarmOperators.',
    'Live, a checkout whose counts are withheld or failed, or whose answer left too late, gets no score. The training data has no such rows.',
    'The mix is the simulator\'s (about one farm checkout in five of the commerce traffic): precision on real traffic would be far lower at the same recall.',
    'Shadow: a grey score is recorded on the behaviour row and changes no checkout, also when TS-KYA-MODEL is promoted (K3).'
]


def limitations(positions, decided_by, n_calibration):
    """The fixed ones, and those that name numbers of this model."""
    first = {p['position']: p['recall'] for p in positions}
    return LIMITATIONS + [
        'The first checkout of a farm and the second have next to nothing to go by: recall %s and %s in the test split (recallByPosition). A farm that stops after two is practically never found.' % (first.get('1'), first.get('2')),
        'The band comes from %d calibration seeds: few, so it is noisy, and another set would give another recall. Of its two limits (0.5 %% of all honest checkouts, 1 %% of the lookalikes) it was decided by: %s.' % (n_calibration, decided_by)
    ]


class OnnxParityError(Exception):
    code = 'onnx_parity'


class SampleNotStaged(Exception):
    code = 'sample_needs_out'


class StagingShaMismatch(Exception):
    code = 'staging_sha_mismatch'


def r4(x):
    return None if x is None or not np.isfinite(x) else round(float(x), 4)


def share(a, b):
    return r4(a / b) if b else None


def score_of(p):
    """Node's scoreFromProbability: Math.floor(Math.fround(p) * 10000 + 0.5) / 10000."""
    return float(np.floor(float(np.float32(p)) * STEP + 0.5) / STEP)


def scores_of(onnx_bytes, rows):
    return np.asarray([score_of(p) for p in onnx_probabilities(onnx_bytes, D.inputs(rows))] if rows else [], dtype=float)


def pick_grey(benign, lookalikes):
    """BAND_RULE on two lists of scores."""
    benign, lookalikes = np.asarray(benign), np.asarray(lookalikes)
    if not benign.size or not lookalikes.size:
        raise ValueError('no honest calibration rows to choose a band from')
    for s in range(int(round(GREY_FLOOR * STEP)), STEP + 1):
        t = s / STEP
        if (benign >= t).mean() <= BENIGN_MAX and (lookalikes >= t).mean() <= LOOKALIKE_MAX:
            return t
    return NO_GREY


def band_decided_by(benign, lookalikes, grey):
    """Which limit is broken one step below the band: what kept it from being lower."""
    if grey <= GREY_FLOOR:
        return 'floor'
    t = (round(min(grey, 1 + 1 / STEP) * STEP) - 1) / STEP
    all_honest, looks = (np.asarray(benign) >= t).mean() > BENIGN_MAX, (np.asarray(lookalikes) >= t).mean() > LOOKALIKE_MAX
    return 'both' if all_honest and looks else 'lookalikes' if looks else 'all honest'


def benign_scores(rows, scores, manifest):
    """(all honest, lookalikes only)."""
    benign = np.asarray([r['y'] == 0 for r in rows])
    looks = np.asarray([r['kind'] in manifest['lookalikeKinds'] for r in rows])
    return scores[benign], scores[benign & looks]


def _grey(scores, mask, grey):
    n, g = int(mask.sum()), int((scores[mask] >= grey).sum())
    return {'checkouts': n, 'grey': g, 'greyRate': share(g, n)}


def recall_at_precision(y, scores, wanted):
    precision, recall, _ = precision_recall_curve(y, scores)
    return r4(max((r for p, r in zip(precision, recall) if p >= wanted), default=0.0))


def evaluate(rows, scores, grey, manifest):
    """Per checkout, on the scores as they are served."""
    y = np.asarray([r['y'] for r in rows])
    kinds = np.asarray([r['kind'] for r in rows])
    at_farm = np.asarray([bool(r['atFarmOperator']) for r in rows])
    looks = np.isin(kinds, manifest['lookalikeKinds'])
    flagged = scores >= grey
    both = 0 < y.sum() < len(y)
    farms = {}
    for kind in manifest['farmKinds']:
        own = kinds == kind
        if not own.any():
            continue
        groups = {}
        for r, f in zip(np.asarray(rows, dtype=object)[own], flagged[own]):
            key = (r.get('seed'), r['groupId'])
            groups[key] = groups.get(key, False) or bool(f)
        pick = own | (y == 0)
        farms[kind] = {'checkouts': int(own.sum()), 'groups': len(groups), 'grey': int(flagged[own].sum()), 'recall': share(int(flagged[own].sum()), int(own.sum())), 'groupsTouched': sum(groups.values()),
                       'aucVsBenign': r4(roc_auc_score(y[pick], scores[pick])) if (y == 0).any() else None}
    return {
        'checkouts': len(rows), 'positives': int(y.sum()), 'auc': r4(roc_auc_score(y, scores)) if both else None, 'averagePrecision': r4(average_precision_score(y, scores)) if both else None,
        'recallAtPrecision95': recall_at_precision(y, scores, YARDSTICK['precision']) if both else None, 'recallAtPrecision95Note': AT_PRECISION_NOTE,
        'recall': share(int((flagged & (y == 1)).sum()), int(y.sum())), 'precision': share(int((flagged & (y == 1)).sum()), int(flagged.sum())),
        'benignGreyRate': _grey(scores, y == 0, grey)['greyRate'], 'lookalikeGreyRate': _grey(scores, looks, grey)['greyRate'],
        'perFarmKind': farms, 'perLookalikeKind': {k: _grey(scores, kinds == k, grey) for k in manifest['lookalikeKinds'] if (kinds == k).any()},
        'ordinary': _grey(scores, (y == 0) & ~looks, grey), 'benignAtFarmOperators': _grey(scores, (y == 0) & at_farm, grey), 'benignElsewhere': _grey(scores, (y == 0) & ~at_farm, grey)
    }


def recall_by_position(rows, scores, grey):
    """Recall by the place of a checkout in the order of its farm's checkouts."""
    farms = {}
    for i, r in enumerate(rows):
        if r['y'] == 1:
            farms.setdefault((r['seed'], r['groupId']), []).append(i)
    place = {i: n + 1 for own in farms.values() for n, i in enumerate(sorted(own, key=lambda i: rows[i]['ts']))}
    out = []
    for name, first, last in POSITIONS:
        own = [i for i, n in place.items() if n >= first and (last is None or n <= last)]
        grey_ones = int(sum(scores[i] >= grey for i in own))
        out.append({'position': name, 'checkouts': len(own), 'grey': grey_ones, 'recall': share(grey_ones, len(own))})
    return out


def intervals_by_seed(rows, scores, grey, manifest):
    """95 % intervals from a bootstrap over whole seeds, as checkouts of one seed share a world. The band stays the same. None with one seed."""
    ids = np.asarray([r['seed'] for r in rows])
    seeds = np.unique(ids)
    if len(seeds) < 2:
        return None
    y = np.asarray([r['y'] for r in rows])
    looks = np.isin([r['kind'] for r in rows], manifest['lookalikeKinds'])
    flagged = np.asarray(scores) >= grey
    parts = {'recall': (flagged & (y == 1), y == 1), 'precision': (flagged & (y == 1), flagged), 'benignGreyRate': (flagged & (y == 0), y == 0), 'lookalikeGreyRate': (flagged & looks, looks)}
    drawn = np.random.RandomState(PARAMS['random_state']).randint(0, len(seeds), size=(BOOTSTRAP, len(seeds)))
    out = {'method': 'bootstrap over the seeds, %d samples, 95 %%' % BOOTSTRAP, 'seeds': len(seeds)}
    for name, (hit, of) in parts.items():
        a, b = (np.asarray([int(m[ids == s].sum()) for s in seeds])[drawn].sum(axis=1) for m in (hit, of))
        rates = a[b > 0] / b[b > 0]
        out[name] = [r4(q) for q in np.quantile(rates, [0.025, 0.975])] if rates.size else None
    return out


def comparison(rows, scores, grey):
    """The model, the farm rule alone, and either of them, per checkout. ruleNow: the rule had found the buyer before the checkout, which is what can
    be compared with the model; ruleEver: it found them at some time of the 48 hours. modelAtRuleRate: the model at the lowest threshold with no
    more false alarms than ruleNow."""
    y = np.asarray([r['y'] for r in rows])
    flags = {'model': scores >= grey, 'ruleNow': np.asarray([bool(r['ruleNow']) for r in rows]), 'ruleEver': np.asarray([bool(r['ruleEver']) for r in rows])}
    flags['ruleOrModel'] = flags['model'] | flags['ruleNow']
    out = {}
    for name, f in flags.items():
        hit = int((f & (y == 1)).sum())
        out[name] = {'flagged': int(f.sum()), 'recall': share(hit, int(y.sum())), 'precision': share(hit, int(f.sum())), 'benignRate': share(int((f & (y == 0)).sum()), int((y == 0).sum()))}
    s, rate = np.asarray(scores), float((flags['ruleNow'] & (y == 0)).sum() / max(1, (y == 0).sum()))
    t = next(i / STEP for i in range(STEP + 2) if (s[y == 0] >= i / STEP).mean() <= rate)
    out['modelAtRuleRate'] = {'threshold': t, 'recall': share(int((s[y == 1] >= t).sum()), int(y.sum())), 'precision': share(int(((s >= t) & (y == 1)).sum()), int((s >= t).sum())), 'benignRate': share(int((s[y == 0] >= t).sum()), int((y == 0).sum())),
                              'note': 'threshold picked on these rows, for this comparison only'}
    out['note'] = 'per checkout; model and ruleNow are compared at different false-alarm rates (share of honest checkouts): the model at its band %s, the rule %s. modelAtRuleRate is the model at the rate of the rule.' % (out['model']['benignRate'], out['ruleNow']['benignRate'])
    return out


def fit(rows):
    X, y = D.matrix(rows)
    return HistGradientBoostingClassifier(**PARAMS).fit(X, y)


def leave_one_kind_out(export, full):
    """Trained without one kind, with a band chosen by the same rule: the recall of that kind in the test split. `full`: its metrics with it."""
    out = {}
    for kind in export.manifest['farmKinds']:
        kept = [r for r in export.rows['train'] if r['kind'] != kind]
        own = [r for r in export.rows['test'] if r['kind'] == kind]
        if not own or len({r['y'] for r in kept}) < 2:
            continue
        onnx = export_onnx(fit(kept), len(D.FEATURE_IDS))
        cal = export.rows['calibration']
        grey = pick_grey(*benign_scores(cal, scores_of(onnx, cal), export.manifest))
        out[kind] = {'recall': share(int((scores_of(onnx, own) >= grey).sum()), len(own)), 'recallWithIt': full['perFarmKind'][kind]['recall'], 'greyFrom': grey}
    return out


def importance(model, rows):
    """What the model leans on: how much average precision falls when a feature is shuffled, on the calibration split. direction: Spearman's rank
    correlation of the feature (where known) with the score; below 0, more of it makes a checkout look less like a farm's."""
    X, y = D.matrix(rows)
    found = permutation_importance(model, X, y, scoring='average_precision', n_repeats=IMPORTANCE_REPEATS, random_state=PARAMS['random_state'])
    p = model.predict_proba(X)[:, 1]
    out = []
    for j, name in enumerate(D.FEATURE_IDS):
        known = X[:, j] != D.DEFS['missing']
        varies = known.sum() > 2 and np.ptp(X[known, j]) > 0 and np.ptp(p[known]) > 0
        out.append({'feature': name, 'drop': r4(found.importances_mean[j]), 'std': r4(found.importances_std[j]), 'direction': r4(spearmanr(X[known, j], p[known]).statistic) if varies else None, 'missing': share(int((~known).sum()), len(known))})
    return {'split': 'calibration', 'metric': 'average_precision', 'repeats': IMPORTANCE_REPEATS, 'features': sorted(out, key=lambda o: -o['drop'])}


def ranges(seeds):
    out = []
    for s in sorted(seeds):
        if out and out[-1][1] == s - 1:
            out[-1][1] = s
        else:
            out.append([s, s])
    return ', '.join(str(a) if a == b else '%d-%d' % (a, b) for a, b in out)


def _write_json(path, obj):
    with open(path, 'w', encoding='utf-8') as f:
        json.dump(obj, f, indent=2, allow_nan=False)
        f.write('\n')


def _staged_sha(out_dir):
    """The hash of the staged model; None when nothing is staged; 'unreadable' is never overwritten without the flag."""
    if not os.path.isdir(out_dir) or not os.listdir(out_dir):
        return None
    try:
        with open(os.path.join(out_dir, 'meta.json'), encoding='utf-8') as f:
            return json.load(f)['sha256'] or 'unreadable'
    except Exception:  # noqa: BLE001
        return 'unreadable'


def _replace_dir(target, write):
    """Writes a new folder beside the target and swaps it in; when writing fails the target is as before."""
    target = os.path.abspath(target)
    os.makedirs(os.path.dirname(target), exist_ok=True)
    tmp = tempfile.mkdtemp(prefix='.%s.new-' % os.path.basename(target), dir=os.path.dirname(target))
    try:
        write(tmp)
        os.chmod(tmp, 0o755)
    except BaseException:
        shutil.rmtree(tmp, ignore_errors=True)
        raise
    old = tmp.replace('.new-', '.old-')
    if os.path.exists(target):
        os.rename(target, old)
    os.rename(tmp, target)
    shutil.rmtree(old, ignore_errors=True)


def _log_mlflow(uri, opener, files, params, metrics, tags):
    """Training never fails because of MLflow -> { status, runId }."""
    run_id = None
    try:
        client = MlflowRest(uri, opener=opener)
        run_id, art = client.create_run(client.experiment_id('kya-risk'), MODEL_NAME, tags)
        client.log_batch(run_id, params, {k: v for k, v in metrics.items() if isinstance(v, (int, float))}, tags)
        uploads = {name: client.upload_artifact(run_id, art, name, data) for name, data in files.items()}
        client.finish(run_id)
        return {'status': 'ok', 'runId': run_id, 'artifacts': uploads}
    except Exception as e:  # noqa: BLE001
        return {'status': 'failed:%s' % type(e).__name__.lower(), 'runId': run_id}


def train(data_dir=DEFAULT_DATA, out_dir=DEFAULT_OUT, report_path=DEFAULT_REPORT, sample=False, mlflow=None, opener=None, candidate_dir=None, replace_staging=False):
    if sample and any(os.path.realpath(p) == os.path.realpath(q) for p, q in ((out_dir, DEFAULT_OUT), (report_path, DEFAULT_REPORT))):
        raise SampleNotStaged('a sample never goes to staging or to the report')
    export = D.load_export(data_dir, sample=sample)
    manifest, rows, n = export.manifest, export.rows, len(D.FEATURE_IDS)
    model = fit(rows['train'])
    onnx = export_onnx(model, n)
    parity = max(onnx_parity(model, onnx, D.inputs(rows[s])) for s in D.SPLITS)
    if parity > ONNX_PARITY_MAX:
        raise OnnxParityError('largest difference %.3g' % parity)
    sha = hashlib.sha256(onnx).hexdigest()
    scores = {s: scores_of(onnx, rows[s]) for s in D.SPLITS}
    honest = benign_scores(rows['calibration'], scores['calibration'], manifest)
    grey = pick_grey(*honest)
    decided_by = band_decided_by(*honest, grey)
    positions = recall_by_position(rows['test'], scores['test'], grey)
    bands = {'greyFrom': grey}
    metrics = {s: evaluate(rows[s], scores[s], grey, manifest) for s in ('validation', 'test', 'calibration')}
    metrics['calibration']['note'] = 'the band was chosen on these rows: validation and test are the estimates'
    splits = {s: {'seeds': ranges(manifest['splits'][s]['seeds']), 'checkouts': len(rows[s]), 'positives': sum(r['y'] for r in rows[s]), 'baseCheckouts': len(export.base[s])} for s in D.SPLITS}
    meta = {
        'modelName': MODEL_NAME, 'version': MODEL_NAME, 'sample': manifest['sample'], 'featuresVersion': D.DEFS['version'], 'featureIds': D.FEATURE_IDS, 'missing': D.DEFS['missing'], 'featureConfig': manifest['featureConfig'],
        'input': {'name': 'features', 'datatype': 'FP32', 'dims': [-1, n]}, 'output': {'name': 'probabilities', 'positiveIndex': 1},
        'bands': bands, 'bandRule': BAND_RULE, 'bandSeeds': manifest['splits']['calibration']['seeds'], 'sha256': sha, 'exportVersion': manifest['version'], 'onnxIo': describe(onnx)
    }
    card = {
        'modelId': MODEL_NAME, 'version': MODEL_NAME, 'type': 'HistGradientBoostingClassifier (ONNX, opset 17)', 'served': 'triton (shadow)', 'featuresVersion': D.DEFS['version'], 'sha256': sha,
        'trainedAt': datetime.now(timezone.utc).strftime('%Y-%m-%dT%H:%M:%S.000Z'), 'mlflowRunId': None,
        'data': 'simulated: replays of seeded KYA commerce runs, one row per verified checkout, features as the live observer stored them', 'splits': splits,
        'label': 'class malicious_operator and a farm kind; an honest checkout at a farm\'s operator is honest; base traffic (no commerce group) is in no split\'s metrics',
        'bands': bands, 'bandRule': BAND_RULE, 'bandDecidedBy': decided_by, 'metrics': metrics, 'recallByPosition': {'split': 'test', 'positions': positions}, 'intervals': intervals_by_seed(rows['test'], scores['test'], grey, manifest), 'leaveOneFarmKindOut': leave_one_kind_out(export, metrics['test']), 'importance': importance(model, rows['calibration']),
        'comparison': {'split': 'test', **comparison(rows['test'], scores['test'], grey), 'yardstick': YARDSTICK},
        'baseTraffic': {s: _grey(scores_of(onnx, export.base[s]), np.ones(len(export.base[s]), dtype=bool), grey) for s in D.SPLITS}, 'limitations': limitations(positions, decided_by, len(manifest['splits']['calibration']['seeds']))
    }
    state = {'status': 'off', 'runId': None}
    if mlflow:
        files = {'model.onnx': onnx, 'meta.json': json.dumps(meta).encode(), 'model_card.json': json.dumps(card).encode()}
        state = _log_mlflow(mlflow, opener, files, {**PARAMS, **bands}, {'%s_%s' % (s, k): v for s, m in metrics.items() for k, v in m.items()}, {'sha256': sha, 'featuresVersion': D.DEFS['version']})
        card['mlflowRunId'] = state['runId']
    result = {'model': MODEL_NAME, 'sha256': sha, 'sizeBytes': len(onnx), 'sample': manifest['sample'], 'featuresVersion': D.DEFS['version'], 'simulator': manifest['simulator'], 'exportFiles': {s: manifest['splits'][s]['sha256'] for s in D.SPLITS}, 'params': PARAMS,
              'onnxParity': float('%.3g' % parity), 'mlflow': state, **{k: card[k] for k in ('splits', 'bands', 'bandRule', 'bandDecidedBy', 'metrics', 'recallByPosition', 'intervals', 'leaveOneFarmKindOut', 'importance', 'comparison', 'baseTraffic')}}

    def write(folder, report=False):
        os.makedirs(os.path.join(folder, '1'))
        with open(os.path.join(folder, '1', 'model.onnx'), 'wb') as f:
            f.write(onnx)
        with open(os.path.join(folder, 'config.pbtxt'), 'w', encoding='utf-8') as f:
            f.write(config_pbtxt(n))
        _write_json(os.path.join(folder, 'meta.json'), meta)
        _write_json(os.path.join(folder, 'model_card.json'), card)
        if report:
            _write_json(os.path.join(folder, 'report.json'), result)
    staged = _staged_sha(out_dir)
    if staged not in (None, sha) and not replace_staging:
        kept = candidate_dir or os.path.join(data_dir, 'candidate', MODEL_NAME)
        _replace_dir(kept, lambda folder: write(folder, report=True))
        raise StagingShaMismatch('%s is staged, this is %s; staging and report are as before, the new model is in %s' % (staged[:12], sha[:12], kept))
    _replace_dir(out_dir, write)
    os.makedirs(os.path.dirname(os.path.abspath(report_path)), exist_ok=True)
    _write_json(report_path, result)
    return result


EXIT = ((SampleNotStaged, 1), (StagingShaMismatch, 5), (D.ParityMismatch, 2), (D.SplitIntegrityError, 3), (OnnxParityError, 4), (D.ExportInvalid, 1))


def main(argv=None):
    ap = argparse.ArgumentParser(description='Train kya-risk-v1 (offline).')
    ap.add_argument('--data', default=DEFAULT_DATA)
    ap.add_argument('--out', default=DEFAULT_OUT)
    ap.add_argument('--report', default=DEFAULT_REPORT)
    ap.add_argument('--candidate', default=None, help='where a model goes that is not the staged one (default <data>/candidate/%s)' % MODEL_NAME)
    ap.add_argument('--replace-staging', action='store_true')
    ap.add_argument('--mlflow', default=None, help='http(s) address of MLflow; without it nothing is logged there')
    ap.add_argument('--sample', action='store_true', help='train on a sample export, to try the commands; needs --out and --report of its own')
    a = ap.parse_args(argv)
    try:
        r = train(a.data, a.out, a.report, sample=a.sample, mlflow=a.mlflow, candidate_dir=a.candidate, replace_staging=a.replace_staging)
    except tuple(e for e, _ in EXIT) as e:
        print('%s: %s' % (e.code, str(e)[:400]), file=sys.stderr)
        return next(code for kind, code in EXIT if isinstance(e, kind))
    except Exception as e:  # noqa: BLE001
        print('error: %s: %s' % (type(e).__name__, str(e)[:200]), file=sys.stderr)
        return 1
    t, c = r['metrics']['test'], r['comparison']
    print('%s sha256 %s greyFrom %s; test: AUC %s AP %s recall %s precision %s, honest grey %s (lookalikes %s); rule alone recall %s precision %s; mlflow %s' % (
        MODEL_NAME, r['sha256'][:12], r['bands']['greyFrom'], t['auc'], t['averagePrecision'], t['recall'], t['precision'], t['benignGreyRate'], t['lookalikeGreyRate'], c['ruleNow']['recall'], c['ruleNow']['precision'], r['mlflow']['status']))
    return 0


if __name__ == '__main__':
    sys.exit(main())
