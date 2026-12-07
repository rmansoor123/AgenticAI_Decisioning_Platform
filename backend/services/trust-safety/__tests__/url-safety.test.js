import { describe, it, expect, vi } from 'vitest';
import { extractUrls, analyzeUrl, analyzeUrls, levenshtein, checkUrlReputation, enrichUrls } from '../messaging/url-safety.js';

describe('extractUrls', () => {
  it('finds http(s) and www urls with hosts', () => {
    const urls = extractUrls('pay here https://paypa1-secure.com/login?x=1 or www.example.org/item. Thanks');
    expect(urls).toEqual([
      { url: 'https://paypa1-secure.com/login?x=1', host: 'paypa1-secure.com' },
      { url: 'www.example.org/item', host: 'www.example.org' }
    ]);
  });
  it('caps at 20 urls', () => {
    expect(extractUrls('https://a.com '.repeat(30))).toHaveLength(20);
  });
});

describe('levenshtein', () => {
  it('computes edit distance', () => {
    expect(levenshtein('paypal', 'paypa1')).toBe(1);
    expect(levenshtein('amazon', 'arnazon')).toBe(2);
    expect(levenshtein('ebay', 'ebay')).toBe(0);
  });
});

describe('analyzeUrl', () => {
  it('flags lookalikes and homoglyph spellings', () => {
    expect(analyzeUrl('https://paypa1.com/').signals).toContain('lookalike:paypal');
    expect(analyzeUrl('https://arnazon.com/x').signals).toContain('lookalike:amazon');
  });
  it('flags brand-in-domain with a credential path', () => {
    const f = analyzeUrl('https://paypal-secure-verify.com/login');
    expect(f.signals).toEqual(expect.arrayContaining(['brand_in_domain:paypal', 'credential_path']));
    expect(f.score).toBe(1);
  });
  it('does not flag official brand domains', () => {
    expect(analyzeUrl('https://www.paypal.com/signin')).toMatchObject({ score: 0, signals: [] });
    expect(analyzeUrl('https://help.ebay.com/x').score).toBe(0);
  });
  it('flags punycode, ip hosts, shorteners and blocklisted hosts', () => {
    expect(analyzeUrl('https://xn--pypal-4ve.com/').signals).toContain('punycode');
    expect(analyzeUrl('http://192.168.4.20/pay').signals).toContain('ip_host');
    expect(analyzeUrl('https://bit.ly/3abc').score).toBe(0.5);
    expect(analyzeUrl('https://evil.test/x', { blocklist: ['evil.test'] })).toMatchObject({ score: 1 });
  });
  it('leaves ordinary urls alone', () => {
    expect(analyzeUrl('https://www.example.org/item/123')).toMatchObject({ score: 0, signals: [] });
    expect(analyzeUrl('https://www.purchase-guides.com/x').score).toBe(0);
    expect(analyzeUrl('https://startups.io/x').score).toBe(0);
  });
});

describe('analyzeUrls', () => {
  it('returns findings and the max score', () => {
    const r = analyzeUrls('see https://www.example.org and https://paypa1.com/login');
    expect(r.findings).toHaveLength(2);
    expect(r.maxScore).toBe(1);
  });
  it('is fast on adversarial input', () => {
    const started = performance.now();
    analyzeUrls('https://' + 'a.'.repeat(100000) + 'com');
    analyzeUrls('www.'.repeat(50000));
    expect(performance.now() - started).toBeLessThan(500);
  });
});

describe('checkUrlReputation', () => {
  it('returns null without a key and never calls the network', async () => {
    const fetchFn = vi.fn();
    expect(await checkUrlReputation('https://x.test', { fetchFn, authKey: '' })).toEqual({ listed: null, source: 'urlhaus' });
    expect(fetchFn).not.toHaveBeenCalled();
  });
  it('parses listed and not-listed responses', async () => {
    const ok = vi.fn(async () => ({ ok: true, json: async () => ({ query_status: 'ok', threat: 'malware_download' }) }));
    expect(await checkUrlReputation('https://x.test', { fetchFn: ok, authKey: 'k' })).toEqual({ listed: true, threat: 'malware_download', source: 'urlhaus' });
    const none = vi.fn(async () => ({ ok: true, json: async () => ({ query_status: 'no_results' }) }));
    expect((await checkUrlReputation('https://x.test', { fetchFn: none, authKey: 'k' })).listed).toBe(false);
    const down = vi.fn(async () => { throw new Error('ECONNRESET'); });
    expect((await checkUrlReputation('https://x.test', { fetchFn: down, authKey: 'k' })).listed).toBeNull();
    expect(ok.mock.calls[0][1].headers['Auth-Key']).toBe('k');
  });
});

describe('enrichUrls', () => {
  it('adds a reputation signal for listed urls', async () => {
    const fetchFn = vi.fn(async () => ({ ok: true, json: async () => ({ query_status: 'ok', threat: 'phishing' }) }));
    const r = await enrichUrls('go to https://www.example.org/x', { fetchFn, authKey: 'k' });
    expect(r.findings[0].signals).toContain('reputation:urlhaus');
    expect(r.maxScore).toBe(1);
  });
});

describe('REGRESSION: Fix Round 1 - Host Normalization & Public Suffix', () => {
  it('normalizes host: lowercase, strip trailing dot, case-insensitive blocklist', () => {
    expect(analyzeUrl('https://EVIL.test./x', { blocklist: ['evil.test'] })).toMatchObject({ score: 1 });
    expect(analyzeUrl('https://EVIL.test./x', { blocklist: ['EVIL.TEST'] })).toMatchObject({ score: 1 });
  });

  it('recognizes brand on foreign TLDs (not .com)', () => {
    expect(analyzeUrl('https://paypal.net/').signals).toContain('brand_on_foreign_tld:paypal');
    expect(analyzeUrl('https://paypal.co.uk/').signals).toContain('brand_on_foreign_tld:paypal');
    expect(analyzeUrl('https://google.org/').signals).toContain('brand_on_foreign_tld:google');
    expect(analyzeUrl('https://amazon.fr/').signals).toContain('brand_on_foreign_tld:amazon');
    // Official regional TLDs score 0
    expect(analyzeUrl('https://amazon.de/').score).toBe(0);
    expect(analyzeUrl('https://amazon.co.jp/').score).toBe(0);
  });

  it('recognizes brand in subdomain (brand.com inside evil host)', () => {
    expect(analyzeUrl('https://paypal.com.evil.test/login').signals).toEqual(expect.arrayContaining(['brand_in_subdomain:paypal', 'credential_path']));
    expect(analyzeUrl('https://paypal.com.evil.test/login').score).toBe(1);
    expect(analyzeUrl('https://paypal.com-secure.evil.test/').signals).toContain('brand_in_subdomain:paypal');
    expect(analyzeUrl('https://secure.paypal.evil.com/').signals).toContain('brand_in_subdomain:paypal');
  });

  it('extracts userinfo from URL and flags brand in userinfo', () => {
    expect(analyzeUrl('https://paypal.com@evil.test/login').signals).toEqual(expect.arrayContaining(['userinfo_brand:paypal']));
    expect(analyzeUrl('https://paypal.com@evil.test/login').score).toBeGreaterThanOrEqual(0.95);
    expect(analyzeUrl('https://paypal.com:443@evil.test/').signals).toContain('userinfo_brand:paypal');
  });

  it('allows LEGIT_NEAR domains without lookalike signal', () => {
    // These are legitimate domains that happen to be near brand names
    expect(analyzeUrl('https://apply.com/').score).toBe(0);
    expect(analyzeUrl('https://case.com/').score).toBe(0);
    expect(analyzeUrl('https://cups.com/').score).toBe(0);
    expect(analyzeUrl('https://string.com/').score).toBe(0);
    expect(analyzeUrl('https://strike.com/').score).toBe(0);
    expect(analyzeUrl('https://amazing.com/').score).toBe(0);
    expect(analyzeUrl('https://toggle.com/').score).toBe(0);
    expect(analyzeUrl('https://mapple.com/').score).toBe(0);
    expect(analyzeUrl('https://belle.com/').score).toBe(0);
    expect(analyzeUrl('https://zeller.com/').score).toBe(0);
  });

  it('handles multi-suffixes correctly (co.uk, com.au, etc.)', () => {
    expect(analyzeUrl('https://paypal.co.uk/').signals).toContain('brand_on_foreign_tld:paypal');
    expect(analyzeUrl('https://paypal.com.au/').signals).toContain('brand_on_foreign_tld:paypal');
  });

  it('recognizes infrastructure domains as non-suspicious', () => {
    expect(analyzeUrl('https://amazonaws.com/').score).toBe(0);
    expect(analyzeUrl('https://googleapis.com/').score).toBe(0);
    expect(analyzeUrl('https://google-analytics.com/').score).toBe(0);
    expect(analyzeUrl('https://googleusercontent.com/').score).toBe(0);
    expect(analyzeUrl('https://microsoftonline.com/').score).toBe(0);
    expect(analyzeUrl('https://paypalobjects.com/').score).toBe(0);
    expect(analyzeUrl('https://ebaystatic.com/').score).toBe(0);
    expect(analyzeUrl('https://apple-cloudkit.com/').score).toBe(0);
  });

  it('allows brand-specific official TLDs (USPS.gov, DHL.de, etc.)', () => {
    expect(analyzeUrl('https://usps.gov/').score).toBe(0);
    expect(analyzeUrl('https://dhl.de/').score).toBe(0);
    expect(analyzeUrl('https://amazon.co.uk/').score).toBe(0);
  });

  it('recognizes lookalike on foreign TLD', () => {
    expect(analyzeUrl('https://paypa1.co.uk/login').signals).toEqual(expect.arrayContaining(['lookalike:paypal', 'credential_path']));
    expect(analyzeUrl('https://paypa1.co.uk/login').score).toBe(1);
  });
});

describe('REGRESSION: Fix Round 1 - extractUrls Enhancements', () => {
  it('deduplicates URLs by host before 20-URL cap', () => {
    const r = extractUrls('https://a.com '.repeat(20) + 'https://paypa1.com/login');
    expect(r.some(u => u.host === 'paypa1.com')).toBe(true);
    // Should have at most 20 unique hosts, not 20 of the same host
    const hosts = new Set(r.map(u => u.host));
    expect(hosts.size).toBeLessThanOrEqual(20);
  });

  it('scans head+tail instead of just first 20k chars', () => {
    const r = extractUrls('x'.repeat(30000) + ' https://paypa1.com/login');
    expect(r.some(u => u.host === 'paypa1.com')).toBe(true);
  });

  it('extracts bare domains without scheme', () => {
    const r = extractUrls('visit paypal.com.evil.test/login now');
    expect(r.some(u => u.host === 'paypal.com.evil.test')).toBe(true);
  });

  it('does not extract email addresses', () => {
    const r = extractUrls('mail me at a@paypa1.com');
    expect(r.length).toBe(0);
  });

  it('returns truncated flag when text > 20k or >20 unique hosts', () => {
    const r1 = analyzeUrls('x'.repeat(30000) + ' https://paypa1.com/login');
    expect(r1.truncated).toBe(true);
  });
});

describe('REGRESSION: Fix Round 1 - Levenshtein Performance', () => {
  it('handles 2000-char single-label distance in <500ms', () => {
    const started = performance.now();
    // Test with a long label against a brand (this stresses the algorithm)
    levenshtein('a'.repeat(2000), 'paypal');
    expect(performance.now() - started).toBeLessThan(500);
  });
});

describe('REGRESSION: Fix Round 2 - BRAND_OFFICIAL Expansion (C)', () => {
  it('recognizes amazon regional TLDs as official', () => {
    expect(analyzeUrl('https://amazon.de/').score).toBe(0);
    expect(analyzeUrl('https://amazon.co.jp/').score).toBe(0);
  });
});

describe('REGRESSION: Fix Round 2 - Bare Two-Label Domain Extraction (G1)', () => {
  it('extracts two-label bare domains (paypa1.com)', () => {
    const r1 = extractUrls('visit paypa1.com now');
    expect(r1.some(u => u.host === 'paypa1.com')).toBe(true);
  });

  it('analyzes bare two-label domain with credential path', () => {
    const r = analyzeUrl('paypa1.com/login', {});
    expect(r.signals).toContain('lookalike:paypal');
    expect(r.signals).toContain('credential_path');
    expect(r.score).toBe(1);
  });

  it('analyzes bare domain on foreign TLD', () => {
    const r = analyzeUrl('paypal.net/login', {});
    expect(r.signals).toContain('brand_on_foreign_tld:paypal');
    expect(r.signals).toContain('credential_path');
    expect(r.score).toBe(1);
  });

  it('extracts bare domain followed by punctuation', () => {
    const r = extractUrls('paypa1.com, ok');
    expect(r.some(u => u.host === 'paypa1.com')).toBe(true);
  });

  it('does not extract bare domain from email', () => {
    const r = extractUrls('mail me at a@paypa1.com');
    expect(r.length).toBe(0);
  });

  it('does not extract text that looks like domain but is not (e.g. abbreviation)', () => {
    const r = extractUrls('e.g. this is fine.');
    expect(r.length).toBe(0);
  });
});

describe('REGRESSION: Fix Round 2 - Cap Flooding & 100-Host Analysis (G2)', () => {
  it('analyzes up to 100 unique hosts, finding late-arriving paypa1', () => {
    // Build text with 30 distinct hosts, then paypa1
    const hosts = Array.from({ length: 30 }, (_, i) => `https://s${i}.com`).join(' ');
    const text = `${hosts} https://paypa1.com/login`;
    const r = analyzeUrls(text);
    expect(r.findings.some(f => f.host === 'paypa1.com')).toBe(true);
    expect(r.truncated).toBe(false);
  });

  it('sets truncated=true when >100 unique hosts present', () => {
    // Build text with 120 distinct hosts
    const hosts = Array.from({ length: 120 }, (_, i) => `https://s${i}.com`).join(' ');
    const text = `${hosts} https://paypa1.com/login`;
    const r = analyzeUrls(text);
    expect(r.truncated).toBe(true);
  });

  it('handles 50,000 repetitions of same domain in <500ms (ReDoS protection)', () => {
    const started = performance.now();
    const text = 'https://a.com '.repeat(50000);
    analyzeUrls(text);
    expect(performance.now() - started).toBeLessThan(500);
  });
});

describe('final fix wave — lookalike brand in a hyphenated label token (D2)', () => {
  it('flags homoglyph / edit-distance brands in any hyphen-separated token', () => {
    expect(analyzeUrl('https://paypa1-secure.com/login').signals).toEqual(expect.arrayContaining(['lookalike:paypal', 'credential_path']));
    expect(analyzeUrl('https://paypa1-secure.com/login').score).toBe(1);
    expect(analyzeUrl('https://secure-amaz0n-login.net/').signals).toContain('lookalike:amazon');
    expect(analyzeUrl('http://verify-micros0ft-account.co.uk/x').signals).toContain('lookalike:microsoft');
    expect(analyzeUrl('https://my-paypai-help.com/').signals).toContain('lookalike:paypal');
    expect(analyzeUrl('paypa1-secure.com/login').signals).toContain('lookalike:paypal');
  });

  it('does not flag benign hyphenated domains', () => {
    for (const u of ['https://pay-later-shop.com/', 'https://strip-mall-deals.com/', 'https://upside-down-tees.com/', 'https://zelda-fans.net/', 'https://apply-now-jobs.com/', 'https://google-ish-not.example']) {
      expect(analyzeUrl(u).signals.filter(s => s.startsWith('lookalike:'))).toEqual([]);
    }
    expect(analyzeUrl('https://pay-later-shop.com/').score).toBe(0);
  });

  it('keeps the existing brand-in-domain rule for brand-prefixed tokens (amazonia-tours.com) — not a lookalike', () => {
    const r = analyzeUrl('https://amazonia-tours.com/');
    expect(r.signals).toEqual(['brand_in_domain:amazon']);
  });

  it('stays bounded on long hyphenated labels', () => {
    const label = Array.from({ length: 30 }, () => 'paypa').join('-').slice(0, 63);
    const started = performance.now();
    for (let i = 0; i < 2000; i++) analyzeUrl(`https://${label}.com/`);
    expect(performance.now() - started).toBeLessThan(2000);
  });
});

describe('final fix wave — URLhaus timeout on the send path (C4)', () => {
  it('never waits longer than 1000 ms', async () => {
    const { URLHAUS_MAX_TIMEOUT_MS } = await import('../messaging/url-safety.js');
    expect(URLHAUS_MAX_TIMEOUT_MS).toBeLessThanOrEqual(1000);
    const seen = [];
    const realTimeout = AbortSignal.timeout;
    AbortSignal.timeout = (ms) => { seen.push(ms); return realTimeout.call(AbortSignal, ms); };
    try {
      const ok = async () => ({ ok: true, json: async () => ({ query_status: 'no_results' }) });
      await checkUrlReputation('https://x.test', { fetchFn: ok, authKey: 'k' });
      await checkUrlReputation('https://x.test', { fetchFn: ok, authKey: 'k', timeoutMs: 5000 });
    } finally { AbortSignal.timeout = realTimeout; }
    expect(seen).toEqual([1000, 1000]);
  });
});
