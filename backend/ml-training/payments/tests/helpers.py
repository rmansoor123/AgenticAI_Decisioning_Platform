"""Tiny synthetic, self-consistent export rows for offline trainer tests (no simulator, no network)."""
import json
import os
import random

import pay_features as F

DEFS = F.load_defs()
IDS = F.model_feature_ids(DEFS)
SPLIT_LAYOUT = {'train': (1, '2026-09-10T12:00:00.000Z', 0), 'validation': (2, '2026-10-01T12:00:00.000Z', 10000),
                'test': (3, '2026-10-22T12:00:00.000Z', 20000), 'calibration': (4, '2026-12-10T12:00:00.000Z', 30000)}


def event(i, risky, ts):
    return {
        'checkoutId': 'CHK-T%05d' % i, 'ts': ts, 'accountId': 'BYR-T%05d' % i, 'amount': 900 if risky else 40,
        'card': {'fingerprint': 'cfp_' + 'a' * 32, 'bin': '990001'}, 'cardInfo': {'type': 'prepaid' if risky else 'credit', 'country': 'GB' if risky else 'US'},
        'deviceKey': 'dvk_' + 'a' * 32, 'ipKey': 'ipk_' + 'a' * 32, 'billing': {'hash': 'adr_' + 'a' * 32, 'country': 'US'},
        'shipping': {'hash': 'adr_' + ('b' if risky else 'a') * 32, 'country': 'DE' if risky else 'US'},
        'account': {'createdAt': '2026-01-01T00:00:00.000Z'}, 'network': {'ipCountry': 'US', 'networkType': 'tor' if risky else 'residential'},
        'items': {'resaleClass': 'high' if risky else 'low'}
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
    seed, ts, _ = SPLIT_LAYOUT[name]
    manifest['splits'][name] = {'seeds': sorted({r['seed'] for r in rows}) or [seed], 'anchor': ts, 'file': file, **label_stats(rows)}


def write_manifest(dir_, manifest):
    with open(os.path.join(dir_, 'manifest.json'), 'w', encoding='utf-8') as f:
        json.dump(manifest, f)


def write_export(dir_, n=400, mutate=None):
    """mutate(name, rows) may change rows before they are written (the manifest stats follow the written rows)."""
    os.makedirs(dir_, exist_ok=True)
    manifest = {'version': 'pay-training-export-v1', 'featuresVersion': DEFS['version'], 'featureIds': IDS, 'missing': -1, 'splits': {}}
    for name, (seed, ts, start) in SPLIT_LAYOUT.items():
        rows = rows_for(name, seed, n, ts, start)
        if mutate:
            mutate(name, rows)
        write_split(dir_, manifest, name, rows)
    write_manifest(dir_, manifest)
    return manifest


def read_rows(dir_, name):
    with open(os.path.join(dir_, name + '.jsonl'), encoding='utf-8') as f:
        return [json.loads(line) for line in f if line.strip()]
