"""Payments checkout feature maths, ported line for line from backend/agents/core/payment-risk/features.js. The single
definition is features.json (plan P4 rulings 3-4). Pure: the same event and inputs give the same signals as the Node scorer
(fixture: tests/test_features_parity.py; every training row is re-checked by the trainer). Times are compared as canonical
ISO strings exactly like Node (toISOString: milliseconds and 'Z').

Node behaviours kept on purpose: account_age_days is null when either instant is unparseable and floors a negative
difference before max(0, ...); distinct ignores null / undefined / ''; a lookup uses own-property membership of the map; a
finite raw number passes through untouched (no rounding); a non-finite raw counts as missing; `e.amount / median` coerces a
null amount to 0 like JavaScript's division."""
import json
import math
import os
from datetime import datetime, timedelta, timezone

HERE = os.path.dirname(os.path.abspath(__file__))
FEATURES_JSON = os.path.normpath(os.path.join(HERE, '..', '..', 'agents', 'core', 'payment-risk', 'features.json'))
MISSING = -1.0
DAY_MS = 86400000
EPOCH = datetime(1970, 1, 1, tzinfo=timezone.utc)


def load_defs(path=FEATURES_JSON):
    with open(path, encoding='utf-8') as f:
        return json.load(f)


def model_feature_ids(defs):
    """MODEL_FEATURE_IDS (core model-vector.js): every non-reserved feature in file order."""
    return [d['id'] for d in defs['features'] if d.get('status') != 'reserved']


def ts_ms(iso):
    """Date.parse for the canonical UTC ISO strings the platform writes (integer milliseconds). Raises on anything else."""
    dt = datetime.fromisoformat(iso.replace('Z', '+00:00'))
    if dt.tzinfo is None:
        raise ValueError('instant without an offset')
    return (dt - EPOCH) // timedelta(milliseconds=1)


def iso_of_ms(ms):
    """new Date(ms).toISOString()."""
    ms = int(ms)
    dt = EPOCH + timedelta(milliseconds=ms)
    return dt.strftime('%Y-%m-%dT%H:%M:%S.') + '%03dZ' % (ms % 1000)


def _num(v):
    """Number.isFinite(v): a finite number, never a bool or a string."""
    return v if isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v) else None


def ramp(x, lo, hi):
    if x <= lo:
        return 0.0
    if x >= hi:
        return 1.0
    return (x - lo) / (hi - lo)


def apply_transform(t, raw):
    if raw is None:
        return None
    kind = t['kind']
    if kind == 'identity':
        return float(raw)
    if kind == 'ramp':
        return ramp(float(raw), t['from'], t['to'])
    if kind == 'inv_ramp':
        return 1.0 - ramp(float(raw), t['from'], t['to'])
    if kind == 'lookup':
        if isinstance(raw, str) and raw in t['map']:
            return float(t['map'][raw])
        d = t.get('default')
        return None if d is None else float(d)
    raise ValueError('unknown transform kind: %s' % kind)


def _within(rows, e, w, defs):
    since = iso_of_ms(ts_ms(e['ts']) - defs['windows'][w] * 1000)
    return [r for r in (rows or []) if isinstance(r.get('ts'), str) and since <= r['ts'] < e['ts']]


def _issuer_before(r, e):
    i = r.get('issuer')
    return i if isinstance(i, dict) and isinstance(i.get('ts'), str) and i['ts'] < e['ts'] else None


def _distinct(values):
    return len({v for v in values if v is not None and v != ''})


def _median(xs):
    s = sorted(xs)
    m = len(s) // 2
    return s[m] if len(s) % 2 else (s[m - 1] + s[m]) / 2


def _get(o, *path):
    for p in path:
        if not isinstance(o, dict):
            return None
        o = o.get(p)
    return o


def _js_div(a, b):
    """a / b with JavaScript's coercion of a null numerator to 0; anything non-numeric is NaN (missing)."""
    if a is None:
        a = 0
    if _num(a) is None:
        return None
    return a / b


def ship_bill_kind(billing, shipping):
    if not _get(billing, 'hash') or not _get(shipping, 'hash'):
        return None
    if billing['hash'] == shipping['hash']:
        return 'none'
    return 'same_country' if billing.get('country') == shipping.get('country') else 'cross_border'


def account_age_days(created_at, ts):
    try:
        c, t = ts_ms(created_at), ts_ms(ts)
    except (TypeError, ValueError, AttributeError):
        return None
    return max(0, (t - c) // DAY_MS)


def compute_raw(fid, e, inp, defs):
    p = defs['params']

    def small(a):
        return _num(a) is not None and a <= p['smallAmount']

    def fraud_decline(i):
        return bool(i) and i.get('decision') == 'declined' and i.get('responseCode') in p['fraudDeclineCodes']

    def failed_3ds(i):
        return bool(i) and i.get('threeDS') in p['failedThreeDs']

    def W(key, w):
        return _within(inp.get(key), e, w, defs)

    fp = _get(e, 'card', 'fingerprint') or None
    dk, ik, binv, sh = e.get('deviceKey'), e.get('ipKey'), _get(e, 'card', 'bin'), _get(e, 'shipping', 'hash')
    if fid == 'card_velocity_h1':
        return len(W('byCard', 'h1')) if fp else None
    if fid == 'card_devices_d7':
        return _distinct([r.get('deviceKey') for r in W('byCard', 'd7')] + [dk]) if fp else None
    if fid == 'device_cards_h24':
        return _distinct([r.get('cardFingerprint') for r in W('byDevice', 'h24')] + [fp]) if dk else None
    if fid == 'ip_cards_h1':
        return _distinct([r.get('cardFingerprint') for r in W('byIp', 'h1')] + [fp]) if ik else None
    if fid == 'bin_small_m15':
        if not binv:
            return None
        return len([r for r in W('byBin', 'm15') if small(r.get('amount'))]) + (1 if small(e.get('amount')) else 0)
    if fid == 'small_device_h1':
        if not dk:
            return None
        return len([r for r in W('byDevice', 'h1') if small(r.get('amount'))]) + (1 if small(e.get('amount')) else 0)
    if fid == 'declines_device_h24':
        return len([r for r in W('byDevice', 'h24') if fraud_decline(_issuer_before(r, e))]) if dk else None
    if fid == 'declines_card_h24':
        return len([r for r in W('byCard', 'h24') if fraud_decline(_issuer_before(r, e))]) if fp else None
    if fid == 'three_ds_failed_card_d7':
        return len([r for r in W('byCard', 'd7') if failed_3ds(_issuer_before(r, e))]) if fp else None
    if fid == 'ship_bill_mismatch':
        return ship_bill_kind(e.get('billing'), e.get('shipping'))
    if fid == 'ship_accounts_d30':
        return _distinct([r.get('accountId') for r in W('byShipping', 'd30')] + [e.get('accountId')]) if sh else None
    if fid == 'account_age_days':
        return account_age_days(_get(e, 'account', 'createdAt'), e['ts'])
    if fid == 'account_history_d90':
        return len([r for r in W('byAccount', 'd90') if (_issuer_before(r, e) or {}).get('decision') == 'approved'])
    if fid == 'card_type':
        return _get(e, 'cardInfo', 'type')
    if fid == 'bin_ip_country':
        cc, ic = _get(e, 'cardInfo', 'country'), _get(e, 'network', 'ipCountry')
        return ('match' if cc == ic else 'mismatch') if cc and ic else None
    if fid == 'amount_vs_baseline':
        amounts = [r['amount'] for r in W('byAccount', 'd90')
                   if (_issuer_before(r, e) or {}).get('decision') == 'approved' and _num(r.get('amount')) is not None]
        if len(amounts) < p['baselineMinPriors']:
            return None
        m = _median(amounts)
        return _js_div(e.get('amount'), m) if m > 0 else None
    if fid == 'resale_class':
        return _get(e, 'items', 'resaleClass')
    if fid == 'network_risk':
        return _get(e, 'network', 'networkType')
    if fid == 'ato_linked_ip':
        link = inp.get('linkage')
        return (1 if link['linked'] else 0) if isinstance(link, dict) and isinstance(link.get('linked'), bool) else None
    return None


def compute_signals(event, inputs, defs):
    """computeFeatures(event, inputs).signal: one signal (or None) per feature of features.json."""
    out = {}
    for d in defs['features']:
        r = compute_raw(d['id'], event, inputs or {}, defs)
        if isinstance(r, float) and not math.isfinite(r):
            r = None
        out[d['id']] = apply_transform(d['transform'], r)
    return out


def to_model_vector(signals, ids):
    """toModelVector (core model-vector.js): a missing or non-finite signal is MISSING."""
    return [float(signals[i]) if _num(signals.get(i)) is not None else MISSING for i in ids]
