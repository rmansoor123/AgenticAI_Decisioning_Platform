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
