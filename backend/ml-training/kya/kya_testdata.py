"""Tiny synthetic exports for the offline tests of the loader and the trainer (no simulator, no network). Not training data."""
import hashlib
import json
import os
import random
from datetime import datetime, timedelta, timezone

import kya_dataset as D

SEEDS = {'train': [1], 'validation': [2], 'test': [3], 'calibration': [4]}
DAYS = {'train': 21, 'validation': 14, 'test': 7, 'calibration': 0}     # before the anchor
FARMS = ['farm_card_testing', 'farm_scalping', 'farm_promo_abuse', 'farm_reselling']
LOOKALIKES = ['busy_agent', 'household', 'office']
ANCHOR = datetime(2026, 12, 21, 12, tzinfo=timezone.utc)
KINDS = FARMS + LOOKALIKES * 3 + ['normal', 'normal', 'base']


def row(split, seed, i, days=0, noise=0.1):
    rnd = random.Random('%s-%d-%d' % (split, seed, i))
    kind = KINDS[i % len(KINDS)]
    farm = kind in FARMS
    looks = farm != (rnd.random() < noise)
    features = {f: (rnd.uniform(0.4, 1.0) if looks else rnd.uniform(0.0, 0.6)) for f in D.FEATURE_IDS}
    for f in rnd.sample(D.FEATURE_IDS, 2):
        features[f] = None
    ts = ANCHOR - timedelta(days=days) + timedelta(seconds=30 * i)
    return {'split': split, 'seed': seed, 'runId': 'KSIM-%04d' % seed, 'checkoutId': 'C-%d-%d' % (seed, i), 'ts': ts.strftime('%Y-%m-%dT%H:%M:%S.000Z'), 'operatorId': 'O-%d-%d' % (seed, i % 5),
            'principalKey': 'P-%d-%d' % (seed, i % 40), 'groupId': None if kind in ('normal', 'base') else 'G-%d-%d' % (seed, i % len(KINDS)), 'kind': kind, 'y': None if kind == 'base' else int(farm),
            'atFarmOperator': farm or i % 2 == 0, 'ruleNow': farm and rnd.random() < 0.4, 'ruleEver': farm, 'features': features, 'vector': D.to_vector(features)}


def write_export(dir_, seeds=None, days=None, per_seed=None, mutate=None, manifest=None, noise=0.1):
    """`mutate(split, rows)` changes rows before they are written; `manifest(m)` changes the manifest."""
    seeds, days = seeds or SEEDS, days or DAYS
    m = {'version': D.EXPORT_VERSION, 'sample': True, 'featuresVersion': D.DEFS['version'], 'featureIds': list(D.FEATURE_IDS), 'missing': -1, 'featureConfig': {'smallAmountCents': 500, 'windowMinutes': {'day': 1440}},
         'farmKinds': FARMS, 'lookalikeKinds': LOOKALIKES, 'simulator': {}, 'splits': {}}
    for split in D.SPLITS:
        n = per_seed or max(20, 700 // len(seeds[split]))
        rows = sorted((row(split, s, i, days[split], noise) for s in seeds[split] for i in range(n)), key=lambda r: r['ts'])
        if mutate:
            mutate(split, rows)
        data = ''.join(json.dumps(r) + '\n' for r in rows).encode()
        with open(os.path.join(str(dir_), split + '.jsonl'), 'wb') as f:
            f.write(data)
        m['splits'][split] = {'seeds': list(seeds[split]), 'anchor': '', 'file': split + '.jsonl', 'rows': len(rows), 'positives': sum(r['y'] == 1 for r in rows), 'base': sum(r['y'] is None for r in rows), 'sha256': hashlib.sha256(data).hexdigest()}
    if manifest:
        manifest(m)
    with open(os.path.join(str(dir_), 'manifest.json'), 'w', encoding='utf-8') as f:
        json.dump(m, f)
