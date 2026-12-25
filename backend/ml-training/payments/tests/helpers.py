"""Tiny synthetic, self-consistent export rows for offline trainer tests (no simulator, no network)."""
import json
import os
import random

import pay_features as F

DEFS = F.load_defs()
IDS = F.model_feature_ids(DEFS)
CALIBRATION_SEEDS = list(range(1101, 1107))
SPLIT_LAYOUT = {'train': ([1], '2026-09-10T12:00:00.000Z', 0), 'validation': ([2], '2026-10-01T12:00:00.000Z', 10000),
                'test': ([3], '2026-10-22T12:00:00.000Z', 20000), 'calibration': (CALIBRATION_SEEDS, '2026-12-10T12:00:00.000Z', 30000)}


RISK_ATTRS = ('amount', 'card', 'ship', 'net', 'resale')


def event(i, risky, ts, flags=None):
    f = set(RISK_ATTRS) if risky else set()
    if flags is not None:
        f = set(flags)
    return {
        'checkoutId': 'CHK-T%05d' % i, 'ts': ts, 'accountId': 'BYR-T%05d' % i, 'amount': 900 if 'amount' in f else 40,
        'card': {'fingerprint': 'cfp_' + 'a' * 32, 'bin': '990001'}, 'cardInfo': {'type': 'prepaid' if 'card' in f else 'credit', 'country': 'GB' if 'card' in f else 'US'},
        'deviceKey': 'dvk_' + 'a' * 32, 'ipKey': 'ipk_' + 'a' * 32, 'billing': {'hash': 'adr_' + 'a' * 32, 'country': 'US'},
        'shipping': {'hash': 'adr_' + ('b' if 'ship' in f else 'a') * 32, 'country': 'DE' if 'ship' in f else 'US'},
        'account': {'createdAt': '2026-01-01T00:00:00.000Z'}, 'network': {'ipCountry': 'US', 'networkType': 'tor' if 'net' in f else 'residential'},
        'items': {'resaleClass': 'high' if 'resale' in f else 'low'}
    }


def rows_for(split, seed, n, ts, start=0, noise=0.1, pattern='stolen_card'):
    rnd = random.Random(seed)
    out = []
    for i in range(start, start + n):
        risky = rnd.random() < 0.2
        flip = rnd.random() < noise
        ev = event(i, risky != flip, ts)
        inputs = {k: [] for k in ('byCard', 'byDevice', 'byIp', 'byBin', 'byShipping', 'byAccount')}
        inputs['linkage'] = None
        vec = F.to_model_vector(F.compute_signals(ev, inputs, DEFS), IDS)
        y = 1 if risky else 0
        out.append({'split': split, 'seed': seed, 'runId': 'PCAL-%d' % seed, 'checkoutId': ev['checkoutId'], 'ts': ts, 'accountId': '%s-%d' % (ev['accountId'], seed),
                    'labelId': ('PGT-%d-%d' % (seed, i)) if risky else None, 'pattern': pattern if risky else None, 'persona': None if risky else 'regular',
                    'coverage': False, 'yTruth': y, 'yDispute': 0, 'disputeState': None, 'y': y, 'event': ev, 'inputs': inputs, 'vector': vec})
    return out


def label_stats(rows):
    """The Task 3 export's manifest stats (training-export.js emptyStats / the per-row tally)."""
    by = {'truth_only': 0, 'dispute_only': 0, 'both': 0}
    for r in rows:
        if r['y']:
            by['both' if r['yTruth'] and r['yDispute'] else 'truth_only' if r['yTruth'] else 'dispute_only'] += 1
    return {'rows': len(rows), 'positives': sum(r['y'] for r in rows), 'positivesBySource': by,
            'benignWithDisputeLabel': sum(1 for r in rows if not r['labelId'] and r['yDispute'])}


def write_split(dir_, manifest, name, rows, file=None):
    file = file or name + '.jsonl'
    with open(os.path.join(dir_, file), 'w', encoding='utf-8') as f:
        for r in rows:
            f.write(json.dumps(r) + '\n')
    seeds, ts, _ = SPLIT_LAYOUT[name]
    manifest['splits'][name] = {'seeds': sorted({r['seed'] for r in rows}) or list(seeds), 'anchor': ts, 'file': file, **label_stats(rows)}


def write_manifest(dir_, manifest):
    with open(os.path.join(dir_, 'manifest.json'), 'w', encoding='utf-8') as f:
        json.dump(manifest, f)


def write_export(dir_, n=400, mutate=None):
    """mutate(name, rows) may change rows before they are written (the manifest stats follow the written rows)."""
    os.makedirs(dir_, exist_ok=True)
    manifest = {'version': 'pay-training-export-v1', 'featuresVersion': DEFS['version'], 'featureIds': IDS, 'missing': -1, 'splits': {}}
    for name, (seeds, ts, start) in SPLIT_LAYOUT.items():
        per = n // len(seeds)
        rows = [r for k, seed in enumerate(seeds) for r in rows_for(name, seed, per, ts, start + k * per)]
        if mutate:
            mutate(name, rows)
        write_split(dir_, manifest, name, rows)
    write_manifest(dir_, manifest)
    return manifest


def read_rows(dir_, name):
    with open(os.path.join(dir_, name + '.jsonl'), encoding='utf-8') as f:
        return [json.loads(line) for line in f if line.strip()]


GRADED_BIAS = {'train': 0.25, 'validation': 0.1, 'test': 0.4, 'calibration': 0.2}


def graded(name, rows, bias=GRADED_BIAS):
    """mutate() for write_export: every row gets a random subset of the five risk attributes (risky rows each with p 0.7,
    benign rows with a per-split p), so benign score distributions differ by split and each split picks other thresholds."""
    rnd = random.Random(sum(map(ord, name)))
    for r in rows:
        i = int(r['checkoutId'][5:])
        p = 0.7 if r['yTruth'] else bias[name]
        r['event'] = event(i, False, r['ts'], flags=[a for a in RISK_ATTRS if rnd.random() < p])
        r['vector'] = F.to_model_vector(F.compute_signals(r['event'], r['inputs'], DEFS), IDS)
