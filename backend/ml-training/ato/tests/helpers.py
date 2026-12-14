"""Tiny, valid training exports built from the committed parity fixture (every vector recomputes; offline)."""
import copy
import json
import os
from datetime import datetime, timedelta

FIXTURE = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), 'fixtures', 'feature-parity.json')
TS_KEYS = (('event', 'ts'), ('inputs', 'device', 'firstSeen'), ('inputs', 'previousSession', 'createdAt'))
ATTACK_TYPES = ('phishing', 'takeover_ring', 'credential_stuffing')


def _shift(iso, days):
    return (datetime.fromisoformat(iso.replace('Z', '+00:00')) + timedelta(days=days)).strftime('%Y-%m-%dT%H:%M:%S.') + iso[-4:]


def shifted(case, days):
    """Whole-day shifts keep every signal (differences and UTC hours unchanged)."""
    c = copy.deepcopy(case)
    for path in TS_KEYS:
        node = c
        for k in path[:-1]:
            node = node.get(k) if isinstance(node, dict) else None
            if node is None:
                break
        if isinstance(node, dict) and isinstance(node.get(path[-1]), str):
            node[path[-1]] = _shift(node[path[-1]], days)
    return c


def fixture_cases():
    with open(FIXTURE, encoding='utf-8') as f:
        fx = json.load(f)
    return fx, [c for c in fx['cases'] if c['name'].startswith('replay:')]


def is_positive(j, signal):
    """Label = 1 for session-mismatch / new-device-on-risky-network events (a learnable rule). Preflight A-m4: every 4th
    case is forced positive and the next one forced benign, so each split has both classes and every attack type
    whatever the fixture's content."""
    if j % 4 == 0:
        return True
    if j % 4 == 1:
        return False
    return (signal.get('session_mismatch') or 0) >= 0.6 or ((signal.get('device_new') or 0) == 1 and (signal.get('network_risk') or 0) >= 0.5)


def write_export(tmp, copies=6, expected_seeds=1):
    """A 3-split export (one seed per split). `expected_seeds` is what the export says seeds.js lists per split (A-m6): the
    default 1 makes a full export; anything larger makes a partial one."""
    fx, cases = fixture_cases()
    split_days = {'train': 0, 'validation': 40, 'test': 80}
    manifest = {'version': 'ato-training-export-v1', 'featuresVersion': fx['featuresVersion'], 'modelFeatureIds': fx['modelFeatureIds'], 'missing': -1, 'splits': {}}
    for si, (name, base) in enumerate(split_days.items()):
        rows = []
        for k in range(copies):
            p = 0
            for j, c in enumerate(cases):
                risky = is_positive(j, c['signal'])
                t = ATTACK_TYPES[p % 3]
                cc = shifted(c, base + k)
                rows.append({'split': name, 'seed': 9000 + si, 'eventId': 'E-%s-%d-%d' % (name, k, j), 'sellerId': 'S-%s-%d' % (name, j % 7),
                             'labelId': ('L-%s-%d' % (name, j)) if risky else None, 'campaignId': ('C-%s-%s' % (name, t)) if risky else None,
                             'attackType': t if risky else None, 'label': 1 if risky else 0,
                             'type': cc['event']['type'], 'ts': cc['event']['ts'], 'event': cc['event'], 'inputs': cc['inputs'], 'signal': c['signal'], 'vector': c['vector']})
                p += 1 if risky else 0
        with open(os.path.join(tmp, '%s.jsonl' % name), 'w', encoding='utf-8') as f:
            for r in rows:
                f.write(json.dumps(r) + '\n')
        manifest['splits'][name] = {'seeds': [9000 + si], 'expectedSeeds': expected_seeds, 'anchor': max(r['ts'] for r in rows), 'rows': len(rows),
                                    'positives': sum(r['label'] for r in rows), 'labels': {}}
    with open(os.path.join(tmp, 'manifest.json'), 'w', encoding='utf-8') as f:
        json.dump(manifest, f)
    return manifest
