"""ATO account-security feature maths, ported line for line from backend/agents/core/account-security/features.js.
The single definition is features.json (spec section 6; plan ATO-4 rulings 2-3). Pure: the same event and inputs give the
same signals as the Node scorer (parity fixture: tests/test_features_parity.py; every training row is re-checked by
ato_dataset.verify_parity)."""
import json
import math
import os
from datetime import datetime

HERE = os.path.dirname(os.path.abspath(__file__))
FEATURES_JSON = os.path.normpath(os.path.join(HERE, '..', '..', 'agents', 'core', 'account-security', 'features.json'))
EARTH_RADIUS_KM = 6371.0088
MISSING = -1.0


def load_defs(path=FEATURES_JSON):
    with open(path, encoding='utf-8') as f:
        return json.load(f)


def model_feature_ids(defs):
    return [d['id'] for d in defs['features'] if d.get('status') != 'reserved']


def ts_ms(iso):
    """Date.parse for the ISO-8601 UTC strings the platform writes (integer milliseconds)."""
    return int(round(datetime.fromisoformat(iso.replace('Z', '+00:00')).timestamp() * 1000))


def utc_hour(iso):
    return datetime.fromisoformat(iso.replace('Z', '+00:00')).hour


def haversine_km(a, b):
    rad = lambda d: d * math.pi / 180
    d_lat = rad(b['lat'] - a['lat'])
    d_lon = rad(b['lon'] - a['lon'])
    x = math.sin(d_lat / 2) ** 2 + math.cos(rad(a['lat'])) * math.cos(rad(b['lat'])) * math.sin(d_lon / 2) ** 2
    return 2 * EARTH_RADIUS_KM * math.asin(min(1.0, math.sqrt(x)))


def ramp(x, lo, hi):
    if x <= lo:
        return 0.0
    if x >= hi:
        return 1.0
    return (x - lo) / (hi - lo)


def _num(v):
    return v if isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v) else None


def apply_transform(t, raw):
    if raw is None:
        return None
    kind = t['kind']
    if kind == 'identity':
        return float(raw)
    if kind == 'ramp':
        return ramp(float(raw), t['from'], t['to'])
    if kind == 'lookup':
        m = t['map']
        if isinstance(raw, str) and raw in m:
            return float(m[raw])
        d = t.get('default')
        return None if d is None else float(d)
    if kind == 'max_ramp':
        return max(ramp(float(raw.get(w) or 0), a, b) for w, (a, b) in t['windows'].items())
    raise ValueError('unknown transform kind: %s' % kind)


def applies_to(defn, etype):
    return defn.get('status') != 'reserved' and (not defn.get('appliesTo') or etype in defn['appliesTo'])


def _geo_ok(g):
    return bool(g) and _num(g.get('lat')) is not None and _num(g.get('lon')) is not None


def _circular(a, b):
    d = abs(a - b) % 24
    return min(d, 24 - d)


def compute_raw(defn, event, inputs):
    fid = defn['id']
    p = defn.get('params', {})
    if fid == 'device_new':
        if not event.get('deviceId'):
            return None
        d = inputs.get('device')
        return 0 if d and d.get('firstSeen') is not None and d['firstSeen'] < event['ts'] else 1
    if fid == 'device_untrusted':
        if not event.get('deviceId'):
            return None
        d = inputs.get('device')
        if not d or not (d.get('firstSeen') is not None and d['firstSeen'] < event['ts']):
            return 0
        return 1 if (_num(d.get('loginCount')) or 0) < p['minLogins'] else 0
    if fid == 'travel_kmh':
        prev = inputs.get('previousSession')
        if not prev or not _geo_ok(prev.get('geo')) or not _geo_ok(event.get('geo')):
            return None
        anon = p.get('anonymisingNetworkTypes', [])
        cur = (inputs.get('ipRep') or {}).get('networkType')
        before = (inputs.get('previousIpRep') or {}).get('networkType')
        if cur in anon or before in anon:
            return None
        km = haversine_km(prev['geo'], event['geo'])
        if not (km >= p['minDistanceKm']):
            return None
        hours = max((ts_ms(event['ts']) - ts_ms(prev['createdAt'])) / 3600e3, 1 / 60)
        return km / hours
    if fid == 'network_risk':
        return (inputs.get('ipRep') or {}).get('networkType')
    if fid == 'ip_abuse':
        return _num((inputs.get('ipRep') or {}).get('abuseScore'))
    if fid == 'login_hour_deviation':
        hours = inputs.get('loginHours') or []
        if len(hours) < p['minLogins']:
            return None
        h = utc_hour(event['ts'])
        return min(_circular(h, x) for x in hours)
    if fid in ('fail_velocity_account', 'fail_velocity_ip', 'fail_velocity_device'):
        return (inputs.get('failCounts') or {}).get(fid.split('_')[-1])
    if fid == 'mfa_method':
        ident = inputs.get('identity')
        if not ident:
            return None
        mfa = ident.get('mfa') or {}
        return (mfa.get('method') or 'none') if mfa.get('enabled') else 'none'
    if fid == 'recent_sensitive_changes':
        return inputs.get('changes72h')
    if fid == 'action_sensitivity':
        return event['type']
    if fid == 'session_mismatch':
        s = inputs.get('session')
        if not event.get('sessionId') or not s or not event.get('deviceId') or not s.get('deviceId'):
            return None
        if s['deviceId'] != event['deviceId']:
            return 'device'
        if s.get('ip') != event.get('ip'):
            return 'ip'
        return 'none'
    if fid == 'external_restriction_7d':
        return inputs.get('external7d')
    return None


def compute_signals(event, inputs, defs):
    out = {}
    for d in defs['features']:
        if not applies_to(d, event['type']):
            out[d['id']] = None
            continue
        r = compute_raw(d, event, inputs or {})
        if isinstance(r, float) and not math.isfinite(r):
            r = None
        out[d['id']] = apply_transform(d['transform'], r)
    return out


def to_model_vector(signals, ids):
    return [float(signals[i]) if _num(signals.get(i)) is not None else MISSING for i in ids]
