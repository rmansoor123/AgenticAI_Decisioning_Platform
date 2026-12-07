// backend/services/trust-safety/messaging/url-safety.js
/**
 * URL safety for marketplace messages (spec §9.1): deterministic signals
 * (blocklist, brand lookalikes by edit distance and homoglyphs, brand-in-domain,
 * punycode, raw IP hosts, shorteners, credential paths, userinfo) plus optional URLhaus
 * reputation (abuse.ch; needs URLHAUS_AUTH_KEY, otherwise skipped).
 * All regexes are bounded; inputs are length-capped.
 */
export const PROTECTED_BRANDS = Object.freeze([
  'paypal', 'amazon', 'ebay', 'apple', 'google', 'microsoft', 'stripe', 'fraudshield',
  'venmo', 'zelle', 'chase', 'wellsfargo', 'bankofamerica', 'fedex', 'ups', 'usps', 'dhl'
]);
export const SHORTENERS = Object.freeze(['bit.ly', 'tinyurl.com', 't.co', 'goo.gl', 'ow.ly', 'is.gd', 'cutt.ly', 'rebrand.ly']);

const MULTI_SUFFIXES = Object.freeze(['co.uk','org.uk','ac.uk','com.au','net.au','co.nz','co.in','com.br','co.jp','com.mx','co.za','com.sg']);
const INFRA_ALLOWLIST = Object.freeze(['amazonaws.com', 'googleapis.com', 'google-analytics.com', 'googleusercontent.com', 'microsoftonline.com', 'paypalobjects.com', 'ebaystatic.com', 'apple-cloudkit.com']);
const BRAND_OFFICIAL = Object.freeze({
  usps: ['com', 'gov'],
  dhl: ['com', 'de'],
  amazon: ['com', 'co.uk', 'de', 'co.jp'],
  google: ['com'],
  ups: ['com'],
  default: ['com']
});
const LEGIT_NEAR = Object.freeze(['apply','string','strike','amazing','toggle','googles','stripes','case','cups','belle','zeller','mapple','strip','striped']);
const MAX_LABEL_TOKENS = 8;

const SCHEME_RE = /^https?:\/\//i;
const BARE_DOMAIN_RE = /[a-z0-9-]{1,63}(?:\.[a-z0-9-]{1,63}){0,6}\.(com|net|org|io|co|app|xyz|info|biz|shop|top|online|site|me|ly|uk|au|de|fr|in|jp|br|test|local|example|invalid)(?:\/[^\s<>"'()]*)?/gi;
const URL_RE = /\b(?:https?:\/\/|www\.)[^\s<>"'()]{1,2048}/gi;
const CREDENTIAL_PATH = /\/(?:login|log-in|signin|sign-in|verify|verification|account|wallet|secure|update|confirm)\b/i;
const IPV4 = /^\d{1,3}(?:\.\d{1,3}){3}$/;
const HOMOGLYPHS = [[/0/g, 'o'], [/1/g, 'l'], [/3/g, 'e'], [/5/g, 's'], [/rn/g, 'm'], [/vv/g, 'w']];
const MAX_TEXT = 20000;
const HEAD_TAIL_SIZE = 10000;
const SIGNAL_SCORES = { blocklisted: 1, 'reputation:urlhaus': 1, 'userinfo_brand': 0.95, 'brand_in_subdomain': 0.9, 'brand_on_foreign_tld': 0.9, lookalike: 0.9, brand_in_domain: 0.85, punycode: 0.8, ip_host: 0.7, userinfo: 0.8, shortener: 0.5 };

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
  const withScheme = SCHEME_RE.test(url) ? url : `http://${url}`;
  try {
    const parsed = new URL(withScheme);
    let host = parsed.hostname.toLowerCase();
    // Strip ONE trailing dot
    if (host.endsWith('.')) host = host.slice(0, -1);
    return host;
  } catch {
    return null;
  }
}

function getRegistrableAndLabels(host) {
  const parts = host.replace(/^www\./, '').split('.');
  if (parts.length < 2) return { registrable: host, label: host, subdomainLabels: [] };

  // Check if last 2 parts form a multi-suffix
  if (parts.length >= 3) {
    const potential = parts.slice(-2).join('.');
    if (MULTI_SUFFIXES.includes(potential)) {
      const registrable = parts.slice(-3).join('.');
      const label = parts[parts.length - 3];
      const subdomainLabels = parts.slice(0, -3);
      return { registrable, label, subdomainLabels };
    }
  }

  // Otherwise last 2 parts
  const registrable = parts.slice(-2).join('.');
  const label = parts[parts.length - 2];
  const subdomainLabels = parts.slice(0, -2);
  return { registrable, label, subdomainLabels };
}

function isOfficialDomain(host, brand) {
  const tlds = BRAND_OFFICIAL[brand] ?? BRAND_OFFICIAL.default;
  for (const tld of tlds) {
    if (host === `${brand}.${tld}` || host.endsWith(`.${brand}.${tld}`)) {
      return true;
    }
  }
  return false;
}

function isInfrastructureHost(host) {
  for (const infra of INFRA_ALLOWLIST) {
    if (host === infra || host.endsWith(`.${infra}`)) {
      return true;
    }
  }
  return false;
}

function normalizeGlyphs(label) {
  return HOMOGLYPHS.reduce((s, [re, rep]) => s.replace(re, rep), label);
}

/** Lookalike test for one label or token: homoglyph-normalised equality, or a small edit distance for longer brands. */
function isLookalike(token, brand) {
  if (!token || token === brand) return false;
  if (normalizeGlyphs(token) === brand) return true;
  if (brand.length < 6 || LEGIT_NEAR.includes(token)) return false;
  const maxDist = brand.length >= 9 ? 2 : 1;
  return Math.abs(token.length - brand.length) <= 1 && token.length > 3 && levenshtein(token, brand) <= maxDist;
}

/**
 * Hyphen-separated tokens of the registrable label (e.g. paypa1-secure -> [paypa1, secure]); bounded to
 * MAX_LABEL_TOKENS tokens of a label that is itself at most 63 characters (dots already split the host).
 */
function labelTokens(label) {
  if (!label.includes('-')) return [];
  return label.split('-').filter(Boolean).slice(0, MAX_LABEL_TOKENS);
}

export function extractUrls(text) {
  const textStr = String(text ?? '');
  const textExceedsMax = textStr.length > MAX_TEXT;

  // Scan head and tail if text > MAX_TEXT
  const scanText = textExceedsMax
    ? textStr.slice(0, HEAD_TAIL_SIZE) + '\n' + textStr.slice(-HEAD_TAIL_SIZE)
    : textStr.slice(0, MAX_TEXT);

  const allUrls = [];
  const seenHosts = new Set();

  // First pass: collect all URLs
  for (const match of scanText.matchAll(URL_RE)) {
    const url = match[0].replace(/[.,;:!?]{1,5}$/, '');
    const host = hostOf(url);
    if (host) {
      allUrls.push({ url, host });
      seenHosts.add(host);
    }
  }

  // Add bare domains (but not from emails)
  for (const match of scanText.matchAll(BARE_DOMAIN_RE)) {
    const matchText = match[0];
    const matchStart = match.index;

    // Check if it's preceded by @ or alphanumeric (email address marker)
    if (matchStart > 0) {
      const charBefore = scanText[matchStart - 1];
      if (charBefore === '@' || /[a-z0-9]/i.test(charBefore)) continue; // Skip emails
    }

    const url = matchText.replace(/[.,;:!?]{1,5}$/, '');
    const host = hostOf(url);
    // Only add if this host hasn't been seen yet (avoid duplicates from URL_RE)
    if (host && !seenHosts.has(host)) {
      allUrls.push({ url, host });
      seenHosts.add(host);
    }
  }

  // Smart deduplication: if multiple hosts, ensure each unique host has at least one URL
  // If only one host, return up to 20 URLs
  const uniqueHosts = new Set(allUrls.map(u => u.host));
  const out = [];

  if (uniqueHosts.size === 1) {
    // Single host: return up to 20 URLs
    out.push(...allUrls.slice(0, 20));
  } else {
    // Multiple hosts: deduplicate by host, cap at 100 unique hosts
    const hostToUrl = new Map();
    for (const item of allUrls) {
      if (!hostToUrl.has(item.host)) {
        hostToUrl.set(item.host, item);
      }
    }
    // Convert back to array, capped at 100 unique hosts
    out.push(...Array.from(hostToUrl.values()).slice(0, 100));
  }

  // Attach metadata for analyzeUrls to check (non-enumerable so it doesn't affect comparisons)
  Object.defineProperty(out, 'uniqueHostCount', {
    value: uniqueHosts.size,
    enumerable: false
  });
  Object.defineProperty(out, 'textExceedsMax', {
    value: textExceedsMax,
    enumerable: false
  });

  return out;
}

function checkBrandInSubdomain(host, brands) {
  const { subdomainLabels } = getRegistrableAndLabels(host);

  for (const brand of brands) {
    // Check if brand appears as a whole token in any subdomain label
    for (const label of subdomainLabels) {
      const tokens = label.split(/[-_.]/);
      if (tokens.includes(brand)) return brand;
    }

    // Check if host contains brand.com or brand.<known-tld> with proper boundaries
    const pattern1 = `${brand}.com.`;
    const pattern2 = `${brand}.com-`;
    if (host.includes(pattern1) || host.includes(pattern2)) return brand;

    for (const tld of BRAND_OFFICIAL[brand] ?? BRAND_OFFICIAL.default) {
      const p1 = `${brand}.${tld}.`;
      const p2 = `${brand}.${tld}-`;
      if (host.includes(p1) || host.includes(p2)) return brand;
    }
  }
  return null;
}

function extractUserinfo(urlStr) {
  const match = urlStr.match(/^([a-z]+:\/\/)?([^@]+)@/i);
  return match ? match[2] : null;
}

function checkBrandInUserinfo(userinfo, brands) {
  if (!userinfo) return null;

  // Check if userinfo contains a brand as a URL-like domain (e.g., paypal.com)
  for (const brand of brands) {
    if (userinfo.includes(`${brand}.com`) || userinfo.includes(`${brand}:`) || userinfo === brand) {
      return brand;
    }
    for (const tld of BRAND_OFFICIAL[brand] ?? BRAND_OFFICIAL.default) {
      if (userinfo.includes(`${brand}.${tld}`)) return brand;
    }
  }
  return null;
}

export function analyzeUrl(url, { blocklist = [], brands = PROTECTED_BRANDS } = {}) {
  const host = hostOf(url) || '';
  const signals = [];
  const pathObj = (() => {
    const withScheme = SCHEME_RE.test(url) ? url : `http://${url}`;
    try { return new URL(withScheme); } catch { return null; }
  })();
  const pathPart = pathObj ? (pathObj.pathname + pathObj.search) : '';

  if (!host) return { url, host, signals, score: 0 };

  // Check infrastructure allowlist
  if (isInfrastructureHost(host)) return { url, host, signals, score: 0 };

  // Normalize blocklist
  const normalizedBlocklist = blocklist.map(b => b.toLowerCase().trim());
  if (normalizedBlocklist.some(b => host === b || host.endsWith(`.${b}`))) signals.push('blocklisted');

  // Check official domains
  if (brands.some(b => isOfficialDomain(host, b))) return { url, host, signals, score: 0 };

  if (IPV4.test(host)) signals.push('ip_host');
  if (host.split('.').some(p => p.startsWith('xn--'))) signals.push('punycode');
  if (SHORTENERS.includes(host.replace(/^www\./, ''))) signals.push('shortener');

  // Check userinfo
  const userinfo = extractUserinfo(url);
  if (userinfo) {
    signals.push('userinfo');
    const brandInUserinfo = checkBrandInUserinfo(userinfo, brands);
    if (brandInUserinfo) signals.push(`userinfo_brand:${brandInUserinfo}`);
  }

  const { registrable, label, subdomainLabels } = getRegistrableAndLabels(host);
  const glyphed = normalizeGlyphs(label);

  // Check brand signals
  for (const brand of brands) {
    if (label === brand) {
      // Label is the brand on a foreign TLD (e.g., paypal.net, paypal.co.uk)
      signals.push(`brand_on_foreign_tld:${brand}`);
      break;
    }

    // Check brand in subdomain
    const brandInSubdomain = checkBrandInSubdomain(host, [brand]);
    if (brandInSubdomain) {
      signals.push(`brand_in_subdomain:${brand}`);
      break;
    }

    // Check lookalike
    if (glyphed === brand) {
      signals.push(`lookalike:${brand}`);
      break;
    }

    // Plain edit distance (only for certain brands)
    if (brand.length >= 6 && !LEGIT_NEAR.includes(label)) {
      const maxDist = brand.length >= 9 ? 2 : 1;
      const lengthDiff = Math.abs(label.length - brand.length);
      if (lengthDiff <= 1 && label.length > 3 && levenshtein(label, brand) <= maxDist) {
        signals.push(`lookalike:${brand}`);
        break;
      }
    }

    // Lookalike / homoglyph brand in any hyphen-separated token of the registrable label (paypa1-secure.com, secure-amaz0n-login.net)
    if (labelTokens(label).some(t => isLookalike(t, brand))) {
      signals.push(`lookalike:${brand}`);
      break;
    }

    // Brand in domain (token or prefix) - but skip LEGIT_NEAR domains
    if (!LEGIT_NEAR.includes(label)) {
      const tokens = label.split(/[-_.0-9]/);
      if (tokens.includes(brand) || (brand.length >= 5 && label.startsWith(brand))) {
        signals.push(`brand_in_domain:${brand}`);
        break;
      }
    }
  }

  if (signals.length && CREDENTIAL_PATH.test(pathPart)) signals.push('credential_path');

  const base = Math.max(0, ...signals.map(s => {
    const key = s.split(':')[0];
    return SIGNAL_SCORES[key] ?? 0;
  }));
  const score = Math.min(1, base + (signals.includes('credential_path') ? 0.2 : 0));
  return { url, host, signals, score };
}

export function analyzeUrls(text, opts = {}) {
  const urlResults = extractUrls(text);
  const findings = urlResults.map(({ url }) => analyzeUrl(url, opts));
  const truncatedFlag = urlResults.textExceedsMax || urlResults.uniqueHostCount > 100;
  return { findings, maxScore: findings.reduce((m, f) => Math.max(m, f.score), 0), truncated: truncatedFlag };
}

/** URLhaus lookups run on the message send path: never wait longer than this. */
export const URLHAUS_MAX_TIMEOUT_MS = 1000;

export async function checkUrlReputation(url, { fetchFn = fetch, authKey = process.env.URLHAUS_AUTH_KEY, timeoutMs = URLHAUS_MAX_TIMEOUT_MS } = {}) {
  if (!authKey) return { listed: null, source: 'urlhaus' };

  // For schemeless URLs, prefix http:// before sending to URLhaus
  const urlToCheck = SCHEME_RE.test(url) ? url : `http://${url}`;

  try {
    const resp = await fetchFn('https://urlhaus-api.abuse.ch/v1/url/', {
      method: 'POST',
      headers: { 'Auth-Key': authKey, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ url: urlToCheck }).toString(),
      signal: AbortSignal.timeout(Math.min(Math.max(1, Number(timeoutMs) || URLHAUS_MAX_TIMEOUT_MS), URLHAUS_MAX_TIMEOUT_MS))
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
  return { findings: base.findings, maxScore: base.findings.reduce((m, f) => Math.max(m, f.score), 0), truncated: base.truncated };
}
