// backend/services/trust-safety/messaging/url-safety.js
/**
 * URL safety for marketplace messages (spec §9.1): deterministic signals
 * (blocklist, brand lookalikes by edit distance and homoglyphs, brand-in-domain,
 * punycode, raw IP hosts, shorteners, credential paths) plus optional URLhaus
 * reputation (abuse.ch; needs URLHAUS_AUTH_KEY, otherwise skipped).
 * All regexes are bounded; inputs are length-capped.
 */
export const PROTECTED_BRANDS = Object.freeze([
  'paypal', 'amazon', 'ebay', 'apple', 'google', 'microsoft', 'stripe', 'fraudshield',
  'venmo', 'zelle', 'chase', 'wellsfargo', 'bankofamerica', 'fedex', 'ups', 'usps', 'dhl'
]);
export const SHORTENERS = Object.freeze(['bit.ly', 'tinyurl.com', 't.co', 'goo.gl', 'ow.ly', 'is.gd', 'cutt.ly', 'rebrand.ly']);

const URL_RE = /\b(?:https?:\/\/|www\.)[^\s<>"'()]{1,2048}/gi;
const CREDENTIAL_PATH = /\/(?:login|log-in|signin|sign-in|verify|verification|account|wallet|secure|update|confirm)\b/i;
const IPV4 = /^\d{1,3}(?:\.\d{1,3}){3}$/;
const HOMOGLYPHS = [[/0/g, 'o'], [/1/g, 'l'], [/3/g, 'e'], [/5/g, 's'], [/rn/g, 'm'], [/vv/g, 'w']];
const MAX_TEXT = 20000;
const SIGNAL_SCORES = { blocklisted: 1, 'reputation:urlhaus': 1, lookalike: 0.9, brand_in_domain: 0.85, punycode: 0.8, ip_host: 0.7, shortener: 0.5 };

export function levenshtein(a, b) {
  if (a === b) return 0;
  const m = a.length;
  const n = b.length;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[n];
}

function hostOf(url) {
  const withScheme = /^https?:\/\//i.test(url) ? url : `http://${url}`;
  try { return new URL(withScheme).hostname.toLowerCase(); } catch { return null; }
}

export function extractUrls(text) {
  const s = String(text ?? '').slice(0, MAX_TEXT);
  const out = [];
  for (const match of s.matchAll(URL_RE)) {
    const url = match[0].replace(/[.,;:!?]{1,5}$/, '');
    const host = hostOf(url);
    if (host) out.push({ url, host });
    if (out.length >= 20) break;
  }
  return out;
}

function registrableLabel(host) {
  const parts = host.replace(/^www\./, '').split('.');
  return parts.length >= 2 ? parts[parts.length - 2] : parts[0];
}

function isOfficial(host, brand) {
  return host === `${brand}.com` || host.endsWith(`.${brand}.com`);
}

function normalizeGlyphs(label) {
  return HOMOGLYPHS.reduce((s, [re, rep]) => s.replace(re, rep), label);
}

export function analyzeUrl(url, { blocklist = [], brands = PROTECTED_BRANDS } = {}) {
  const host = hostOf(url) || '';
  const signals = [];
  if (!host) return { url, host, signals, score: 0 };
  if (brands.some(b => isOfficial(host, b))) return { url, host, signals, score: 0 };
  if (blocklist.some(b => host === b || host.endsWith(`.${b}`))) signals.push('blocklisted');
  if (IPV4.test(host)) signals.push('ip_host');
  if (host.split('.').some(p => p.startsWith('xn--'))) signals.push('punycode');
  if (SHORTENERS.includes(host.replace(/^www\./, ''))) signals.push('shortener');
  const label = registrableLabel(host);
  const glyphed = normalizeGlyphs(label);
  for (const brand of brands) {
    if (label === brand) continue;
    const limit = brand.length >= 6 ? 2 : 1;
    if (glyphed === brand || (label.length > 3 && levenshtein(label, brand) <= limit)) { signals.push(`lookalike:${brand}`); break; }
    // Brand as a whole token ("paypal-secure") or a leading prefix ("amazonverify"); never a
    // bare substring, so "purchase" does not match "chase".
    const tokens = label.split(/[-_.0-9]/);
    if (tokens.includes(brand) || (brand.length >= 5 && label.startsWith(brand))) { signals.push(`brand_in_domain:${brand}`); break; }
  }
  const pathPart = url.slice(url.indexOf(host) + host.length);
  if (signals.length && CREDENTIAL_PATH.test(pathPart)) signals.push('credential_path');
  const base = Math.max(0, ...signals.map(s => SIGNAL_SCORES[s.split(':')[0]] ?? SIGNAL_SCORES[s] ?? 0));
  const score = Math.min(1, base + (signals.includes('credential_path') ? 0.2 : 0));
  return { url, host, signals, score };
}

export function analyzeUrls(text, opts = {}) {
  const findings = extractUrls(text).map(({ url }) => analyzeUrl(url, opts));
  return { findings, maxScore: findings.reduce((m, f) => Math.max(m, f.score), 0) };
}

export async function checkUrlReputation(url, { fetchFn = fetch, authKey = process.env.URLHAUS_AUTH_KEY, timeoutMs = 2000 } = {}) {
  if (!authKey) return { listed: null, source: 'urlhaus' };
  try {
    const resp = await fetchFn('https://urlhaus-api.abuse.ch/v1/url/', {
      method: 'POST',
      headers: { 'Auth-Key': authKey, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ url }).toString(),
      signal: AbortSignal.timeout(timeoutMs)
    });
    if (!resp.ok) return { listed: null, source: 'urlhaus' };
    const body = await resp.json();
    if (body.query_status === 'ok') return { listed: true, threat: body.threat || 'unknown', source: 'urlhaus' };
    if (body.query_status === 'no_results') return { listed: false, source: 'urlhaus' };
    return { listed: null, source: 'urlhaus' };
  } catch {
    return { listed: null, source: 'urlhaus' };
  }
}

export async function enrichUrls(text, opts = {}) {
  const base = analyzeUrls(text, opts);
  const toCheck = base.findings.slice(0, 5);
  const reps = await Promise.all(toCheck.map(f => checkUrlReputation(f.url, opts)));
  reps.forEach((rep, i) => {
    if (rep.listed) {
      toCheck[i].signals.push('reputation:urlhaus');
      toCheck[i].score = 1;
      toCheck[i].threat = rep.threat;
    }
  });
  return { findings: base.findings, maxScore: base.findings.reduce((m, f) => Math.max(m, f.score), 0) };
}
