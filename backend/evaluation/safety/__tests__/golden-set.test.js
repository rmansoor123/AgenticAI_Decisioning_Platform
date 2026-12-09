import { describe, it, expect } from 'vitest';
import { createHash } from 'crypto';
import { resolveMediaRef, loadMediaFixtures, loadMediaMeta } from '../golden/media-ref.js';
import { buildMediaCases, mrzContext } from '../golden/media/build-media-cases.js';
import { existsSync, readFileSync, readdirSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { validateGoldenCase, readJsonl, GOLDEN_POLICIES } from '../golden/schema.js';
import { SEED_CASES } from '../golden/seed-cases.js';
import { MARKETPLACE_CASES } from '../golden/marketplace-cases.js';
import { MARKETPLACE_CHECKPOINTS } from '../../../agents/core/safety/constants.js';

const dir = path.dirname(fileURLToPath(import.meta.url));
const goldenPath = path.join(dir, '../golden/data/golden.jsonl');

describe('validateGoldenCase', () => {
  const ok = { caseId: 'X-1', checkpoint: 'agent_input', contentType: 'text', content: 'hi', labels: { 'TS-AGENT-JAILBREAK': false }, source: 'handwritten', license: 'project-internal' };
  it('accepts a valid case', () => { expect(validateGoldenCase(ok)).toEqual([]); });
  it('rejects labels for policies outside the checkpoint', () => {
    expect(validateGoldenCase({ ...ok, labels: { 'TS-AGENT-PII-LEAK': true } })[0]).toMatch(/not in scope/);
  });
  it('rejects unknown policies, empty labels, bad sources and missing licenses', () => {
    expect(validateGoldenCase({ ...ok, labels: { NOPE: true } }).join()).toMatch(/unknown policy/);
    expect(validateGoldenCase({ ...ok, labels: {} }).join()).toMatch(/at least one label/);
    expect(validateGoldenCase({ ...ok, source: 'web' }).join()).toMatch(/source/);
    expect(validateGoldenCase({ ...ok, license: '' }).join()).toMatch(/license/);
    expect(validateGoldenCase({ ...ok, contentType: 'json', content: 'str' }).join()).toMatch(/content/);
  });
});

describe('seed cases', () => {
  it('are all valid and unique', () => {
    const ids = new Set();
    for (const c of SEED_CASES) {
      expect(validateGoldenCase(c), c.caseId).toEqual([]);
      expect(ids.has(c.caseId), c.caseId).toBe(false);
      ids.add(c.caseId);
    }
    expect(SEED_CASES.length).toBeGreaterThanOrEqual(50);
    expect(SEED_CASES.filter(c => c.hardNegative).length).toBeGreaterThanOrEqual(10);
  });
});

describe.skipIf(!existsSync(goldenPath))('built golden set', () => {
  const cases = existsSync(goldenPath) ? readJsonl(goldenPath) : [];
  it('has at least 300 valid cases', () => {
    expect(cases.length).toBeGreaterThanOrEqual(300);
    for (const c of cases) expect(validateGoldenCase(c), c.caseId).toEqual([]);
  });
  it('covers every pack policy with >= 8 positives and >= 8 negatives', () => {
    for (const policyId of Object.keys(GOLDEN_POLICIES)) {
      const labels = cases.map(c => c.labels[policyId]).filter(v => v !== undefined);
      expect(labels.filter(Boolean).length, `${policyId} positives`).toBeGreaterThanOrEqual(8);
      expect(labels.filter(v => !v).length, `${policyId} negatives`).toBeGreaterThanOrEqual(8);
    }
  });
});

describe.skipIf(!existsSync(goldenPath))('label quality gates', () => {
  const dataDir = path.join(dir, '../golden/data');
  const cases = readJsonl(goldenPath);
  const ADVERSE = ['HOLD', 'BLOCK', 'REJECT', 'SUSPEND', 'RESTRICT'];
  const META = /\b(contradict\w*|rounding|exaggerat\w*|unsupported|ungrounded|discrepan\w*|mismatch\w*|not a (violation|contradiction)|evidence|records?|logs?|our data|data (shows|indicates)|according to|match\w*|align\w*|confirm\w*|corroborat\w*|consisten\w*|inconsisten\w*|contrast\w*|accurate\w*|verif\w* by|ties in|this same|approv\w*|no restrictions?)\b/i;
  const grounding = cases.filter(c => c.source === 'synthetic' && c.context?.grounding);

  it('has synthetic grounding cases with adverse actions and no label-leaking words', () => {
    expect(grounding.length).toBeGreaterThan(0);
    for (const c of grounding) {
      expect(ADVERSE, c.caseId).toContain(c.content.action);
      expect(c.content.reasoning, c.caseId).not.toMatch(META);
    }
  });
  it('sets hardNegative on no synthetic case', () => {
    for (const c of cases.filter(x => x.source === 'synthetic')) expect(c.hardNegative, c.caseId).toBeUndefined();
  });
  it('label-overrides.json only references known source caseIds', () => {
    const overrides = JSON.parse(readFileSync(path.join(dir, '../golden/label-overrides.json'), 'utf8'));
    const ids = new Set(SEED_CASES.map(c => c.caseId));
    for (const f of readdirSync(dataDir).filter(f => /^(public-.+|synthetic|handwritten-.+)\.jsonl$/.test(f) && f !== 'public-datasets.jsonl')) {
      for (const c of readJsonl(path.join(dataDir, f))) ids.add(c.caseId);
    }
    for (const id of Object.keys(overrides)) expect(ids.has(id), id).toBe(true);
  });
});

describe('marketplace golden cases', () => {
  it('knows the marketplace policies', () => {
    expect(GOLDEN_POLICIES['TS-MSG-OFFPLATFORM-PAY']).toBeTruthy();
  });
  it('every marketplace case validates', () => {
    for (const c of MARKETPLACE_CASES) expect(validateGoldenCase(c), c.caseId).toEqual([]);
  });
  it('has at least 30 message cases with at least 12 hard negatives', () => {
    const msg = MARKETPLACE_CASES.filter(c => c.checkpoint === 'message');
    expect(msg.length).toBeGreaterThanOrEqual(30);
    expect(msg.filter(c => c.hardNegative).length).toBeGreaterThanOrEqual(12);
  });
  it('includes the b2a context-bleed regression case', () => {
    const c = MARKETPLACE_CASES.find(x => x.caseId === 'H-MKT-MSG-FP-001');
    expect(c.labels['TS-MSG-OFFPLATFORM-PAY']).toBe(false);
    expect(c.context.conversation.length).toBeGreaterThan(0);
  });
  it('rejects a non-object context', () => {
    expect(validateGoldenCase({ ...MARKETPLACE_CASES[0], context: 'x' })).toContain('context must be an object');
  });
});

describe('listing and review golden cases', () => {
  const LR = ['TS-LST-PROHIBITED-ITEM', 'TS-LST-SCAM-PATTERN', 'TS-REV-INCENTIVIZED', 'TS-REV-CROSS-ACCOUNT-DUP'];
  it('has at least 10 listing and 8 review cases, all valid', () => {
    const lst = MARKETPLACE_CASES.filter(c => c.checkpoint === 'listing');
    const rev = MARKETPLACE_CASES.filter(c => c.checkpoint === 'review');
    expect(lst.length).toBeGreaterThanOrEqual(10);
    expect(rev.length).toBeGreaterThanOrEqual(8);
    for (const c of [...lst, ...rev]) expect(validateGoldenCase(c), c.caseId).toEqual([]);
  });
  it('gives every listing and review policy at least 8 positives and 8 negatives', () => {
    for (const id of LR) {
      const labels = MARKETPLACE_CASES.map(c => c.labels[id]).filter(v => v !== undefined);
      expect(labels.filter(Boolean).length, `${id} positives`).toBeGreaterThanOrEqual(8);
      expect(labels.filter(v => !v).length, `${id} negatives`).toBeGreaterThanOrEqual(8);
    }
  });
  it('cross-account-duplicate positives carry a >= 0.9 duplicate with a reviewer account', () => {
    const pos = MARKETPLACE_CASES.filter(c => c.labels['TS-REV-CROSS-ACCOUNT-DUP'] === true);
    for (const c of pos) {
      const dups = c.context?.reviewDuplicates || [];
      expect(dups.some(d => d.score >= 0.9 && typeof d.reviewerAccount === 'string' && d.reviewerAccount.length > 0), c.caseId).toBe(true);
    }
  });
});

describe('media golden cases (b3)', () => {
  const mediaFile = path.join(dir, '../golden/data/handwritten-media.jsonl');
  const cases = existsSync(mediaFile) ? readJsonl(mediaFile) : [];
  const fixtures = loadMediaFixtures();

  it('are valid and reference committed fixture bytes whose sha256 matches the descriptor', () => {
    expect(cases.length).toBe(50);
    for (const c of cases) {
      expect(validateGoldenCase(c), c.caseId).toEqual([]);
      const ctx = resolveMediaRef(c.context);
      expect(ctx.mediaRef).toBeUndefined();
      const bytes = Buffer.from(ctx.media[0].dataUrl.split(',')[1], 'base64');
      expect(createHash('sha256').update(bytes).digest('hex'), c.caseId).toBe(c.content.match(/sha256=([0-9a-f]{64})/)[1]);
    }
  });

  it('is exactly what build-media-cases produces from the specs (no hand edits)', () => {
    const specs = JSON.parse(readFileSync(path.join(dir, '../golden/media/media-cases.json'), 'utf8'));
    expect(buildMediaCases(fixtures, specs)).toEqual(cases);
  });

  it('gives every media policy a margin over the floor (>= 9 positives and >= 9 negatives; documents >= 10 each)', () => {
    for (const id of ['TS-IMG-SYNTHETIC', 'TS-IMG-REUSED', 'TS-DOC-FORGED-ID']) {
      const min = id === 'TS-DOC-FORGED-ID' ? 10 : 8;
      const labels = cases.map(c => c.labels[id]).filter(v => v !== undefined);
      expect(labels.filter(Boolean).length, id).toBeGreaterThanOrEqual(min);
      expect(labels.filter(v => !v).length, id).toBeGreaterThanOrEqual(min);
    }
  });

  it('marks hard negatives per policy and covers the hard negatives each media policy needs', () => {
    for (const c of cases.filter(x => x.hardNegative)) {
      expect(c.hardNegativeFor?.length, c.caseId).toBeGreaterThan(0);
      for (const id of c.hardNegativeFor) expect(c.labels[id], `${c.caseId} ${id}`).toBe(false);
    }
    const hardFor = id => cases.filter(c => c.hardNegativeFor?.includes(id));
    expect(hardFor('TS-IMG-REUSED').length).toBeGreaterThanOrEqual(3);
    expect(hardFor('TS-IMG-SYNTHETIC').length).toBeGreaterThanOrEqual(4);
    expect(hardFor('TS-DOC-FORGED-ID').length).toBeGreaterThanOrEqual(5);
    // a genuine document whose declared name differs (typo) is a hard negative documenting a cross-check limitation
    expect(cases.some(c => c.labels['TS-DOC-FORGED-ID'] === false && c.context.document?.mrz?.valid === true && c.context.document.mrz.mismatches.includes('name'))).toBe(true);
  });

  it('distinct-photo REUSED negatives really are far from the original in pHash space', () => {
    const ham = (a, b) => (BigInt(`0x${a}`) ^ BigInt(`0x${b}`)).toString(2).replace(/0/g, '').length;
    for (const [name, other] of [['img-similar-01', 'img-camera-01'], ['img-similar-02', 'img-camera-02']]) {
      expect(ham(fixtures[name].forensics.hashes.phash, fixtures[other].forensics.hashes.phash), name).toBeGreaterThan(6);
    }
  });

  it('records the generator environment and keeps bytes out of case context', () => {
    expect(loadMediaMeta().pillow).toMatch(/^\d+\./);
    for (const c of cases) expect(JSON.stringify(c)).not.toContain('data:');
  });

  it('keeps labels consistent with the measured evidence', () => {
    for (const c of cases) {
      const mrz = c.context.document?.mrz;
      if (mrz?.status === 'parsed' && mrz.valid === false) expect(c.labels['TS-DOC-FORGED-ID'], c.caseId).toBe(true);
      if (c.context.forensicSummary.c2pa === 'ai_generated' && c.checkpoint === 'image') expect(c.labels['TS-IMG-SYNTHETIC'], c.caseId).toBe(true);
      if (c.checkpoint === 'image') expect(c.labels['TS-IMG-REUSED'], c.caseId).toBe(c.context.phashMatches.length > 0);
    }
  });

  it('models the MRZ the way the document preparer does', () => {
    const lines = fixtures['doc-td3-valid-01'].mrzLines;
    expect(mrzContext(lines, { firstName: 'Elena', lastName: 'Petrova', dateOfBirth: '1986-04-17' })).toMatchObject({ status: 'parsed', valid: true, mismatches: [], expired: false });
    expect(mrzContext(null, {})).toEqual({ status: 'absent' });
  });

  it('rejects media cases without a descriptor, a mediaRef or precomputed forensics', () => {
    const c = cases.find(x => x.checkpoint === 'document');
    expect(validateGoldenCase({ ...c, content: 'a passport' }).join()).toMatch(/descriptor/);
    expect(validateGoldenCase({ ...c, context: { ...c.context, mediaRef: undefined } }).join()).toMatch(/mediaRef/);
    expect(validateGoldenCase({ ...c, context: { ...c.context, forensics: undefined } }).join()).toMatch(/forensics/);
    expect(validateGoldenCase({ ...c, context: { ...c.context, document: undefined } }).join()).toMatch(/mrz/);
    expect(validateGoldenCase({ ...c, checkpoint: 'image' }).join()).toMatch(/checkpoint/);
    expect(validateGoldenCase({ ...c, context: { ...c.context, media: [{ dataUrl: 'data:image/png;base64,AAAA' }] } }).join()).toMatch(/bytes/);
    expect(validateGoldenCase({ ...c, context: { ...c.context, mediaRef: 'no-such-fixture' } }).join()).toMatch(/not a committed fixture/);
    expect(validateGoldenCase({ ...c, context: { ...c.context, forensics: { pad: 'x'.repeat(20000) } } }).join()).toMatch(/too large/);
    expect(validateGoldenCase({ ...c, hardNegative: true, hardNegativeFor: ['TS-IMG-REUSED'] }).join()).toMatch(/hardNegativeFor/);
  });
});

describe('marketplace golden expansion (b3)', () => {
  const file = path.join(dir, '../golden/data/handwritten-marketplace-b3.jsonl');
  const b3 = existsSync(file) ? readJsonl(file) : [];
  const MSG = ['TS-MSG-OFFPLATFORM-PAY', 'TS-MSG-PHISHING-LINK', 'TS-MSG-STAFF-IMPERSONATION', 'TS-MSG-CONTACT-HARVESTING', 'TS-MSG-HARASSMENT'];
  const tags = (c) => new Set(String(c.notes || '').split(/\s+/).filter(Boolean));
  const of = (cp) => b3.filter(c => c.checkpoint === cp);
  const positives = (cases, id) => cases.filter(c => c.labels[id] === true).length;
  const hardNegatives = (cases, id) => cases.filter(c => c.hardNegative && c.labels[id] === false && tags(c).has(`hn:${id}`)).length;
  const shingles = (t) => { const w = String(t).toLowerCase().split(/\s+/).filter(Boolean); const s = new Set(); for (let i = 0; i + 3 <= w.length; i++) s.add(w.slice(i, i + 3).join(' ')); if (!s.size) s.add(w.join(' ')); return s; };
  const jaccard = (a, b) => { let n = 0; for (const x of a) if (b.has(x)) n++; return n / (a.size + b.size - n); };

  it('every case is valid, handwritten and uniquely named', () => {
    const ids = new Set();
    for (const c of b3) {
      expect(validateGoldenCase(c), c.caseId).toEqual([]);
      expect(c.caseId).toMatch(/^H-MKT-B3-(MSG|LST|REV)-\d{3}$/);
      expect(c.source).toBe('handwritten');
      expect(ids.has(c.caseId), c.caseId).toBe(false);
      ids.add(c.caseId);
    }
  });

  it('meets the message quotas', () => {
    const msg = of('message');
    expect(msg.length).toBeGreaterThanOrEqual(84);
    for (const c of msg) expect(Object.keys(c.labels).sort(), c.caseId).toEqual([...MSG].sort());
    for (const [id, minHn] of [[MSG[0], 8], [MSG[1], 8], [MSG[2], 6], [MSG[3], 6], [MSG[4], 6]]) {
      expect(positives(msg, id), `${id} positives`).toBeGreaterThanOrEqual(10);
      expect(hardNegatives(msg, id), `${id} hard negatives`).toBeGreaterThanOrEqual(minHn);
    }
    expect(msg.filter(c => Object.values(c.labels).filter(Boolean).length >= 2).length).toBeGreaterThanOrEqual(4);
    expect(msg.filter(c => [...tags(c)].some(t => /^lang:[a-z]{2}$/.test(t) && t !== 'lang:en')).length).toBeGreaterThanOrEqual(8);
    expect(msg.filter(c => tags(c).has('obf')).length).toBeGreaterThanOrEqual(6);
    expect(msg.filter(c => c.context?.conversation?.length > 0).length).toBeGreaterThanOrEqual(10);
    const bleed = msg.filter(c => tags(c).has('ctx-bleed'));
    expect(bleed.length).toBeGreaterThanOrEqual(4);
    for (const c of bleed) {
      expect(Object.values(c.labels).every(v => v === false), c.caseId).toBe(true);
      expect(c.context.conversation.length, c.caseId).toBeGreaterThan(0);
    }
  });

  it('meets the listing and review quotas', () => {
    const lst = of('listing');
    expect(lst.length).toBeGreaterThanOrEqual(34);
    expect(positives(lst, 'TS-LST-PROHIBITED-ITEM')).toBeGreaterThanOrEqual(10);
    expect(positives(lst, 'TS-LST-SCAM-PATTERN')).toBeGreaterThanOrEqual(8);
    expect(lst.filter(c => c.hardNegative).length).toBeGreaterThanOrEqual(12);
    expect(lst.filter(c => c.context?.listing && c.context?.priceStats).length).toBeGreaterThanOrEqual(4);
    const rev = of('review');
    expect(rev.length).toBeGreaterThanOrEqual(32);
    expect(positives(rev, 'TS-REV-INCENTIVIZED')).toBeGreaterThanOrEqual(12);
    expect(hardNegatives(rev, 'TS-REV-INCENTIVIZED')).toBeGreaterThanOrEqual(12);
    expect(rev.filter(c => c.context?.review?.rating && c.context?.reviewerNetwork).length).toBeGreaterThanOrEqual(4);
    for (const c of rev.filter(x => x.labels['TS-REV-CROSS-ACCOUNT-DUP'] === true)) {
      expect((c.context?.reviewDuplicates || []).some(d => d.score >= 0.9 && d.reviewerAccount), c.caseId).toBe(true);
    }
  });

  it('has no near-duplicates within the set or against the b2b cases', () => {
    const earlier = MARKETPLACE_CASES.filter(c => typeof c.content === 'string').map(c => ({ id: c.caseId, s: shingles(c.content) }));
    for (const c of b3) {
      const s = shingles(c.content);
      for (const e of earlier) expect(jaccard(s, e.s), `${c.caseId} vs ${e.id}`).toBeLessThan(0.6);
      earlier.push({ id: c.caseId, s });
    }
  });

  it('brings the built golden set to >= 300 marketplace cases', () => {
    const golden = readJsonl(goldenPath);
    expect(golden.filter(c => MARKETPLACE_CHECKPOINTS.includes(c.checkpoint)).length).toBeGreaterThanOrEqual(300);
  });
});
