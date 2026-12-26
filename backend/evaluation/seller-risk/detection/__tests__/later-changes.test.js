// The later changes of the frozen files: only those in the list, and for the development sellers the same findings and priorities as at the commit of the
// held-out run. The present score may change alone, when the list says why.
import { readFileSync } from 'node:fs';
import { describe, it, expect, beforeAll } from 'vitest';
import { LATER, digestOf, hashOf, unlisted } from '../later-changes.js';
import { DEVELOPMENT_SEEDS, HELD_OUT_REPORT, POINTS_FILE, codeHashes } from '../measure.js';

const frozen = JSON.parse(readFileSync(POINTS_FILE, 'utf8')).code;
const ASSESS = 'services/seller-risk/assess.js', RULES = 'services/seller-risk/detection/priority.js';

describe('the list of later changes', () => {
  it('starts from the measured files, names commit and reason of each change, and holds what is in this tree', () => {
    expect(JSON.parse(readFileSync(HELD_OUT_REPORT, 'utf8')).commit.startsWith(LATER.measuredCommit)).toBe(true);
    for (const { file, measured, now, commits, reason } of LATER.changes) expect([file, measured, now, commits.length > 0, reason.length > 20]).toEqual([file, frozen[file], hashOf(file), true, true]);
    for (const { file, now, commits, reason } of LATER.imports) expect([file, Object.hasOwn(frozen, file), now, commits.length > 0, reason !== '']).toEqual([file, false, hashOf(file), true, true]);
    expect(LATER.digest.seeds).toEqual([...DEVELOPMENT_SEEDS]);
  });
  it('any other change is found: of a listed file, of one that is not listed, and of an added import', () => {
    const now = codeHashes();
    expect(unlisted(now, frozen)).toEqual([]);
    expect(unlisted({ ...now, [ASSESS]: frozen[ASSESS] }, frozen)).toEqual([]);   // as it was measured
    expect(unlisted({ ...now, [ASSESS]: 'other' }, frozen)).toEqual([ASSESS]);
    expect(unlisted({ ...now, [RULES]: 'other' }, frozen)).toEqual([RULES]);
    expect(unlisted({ ...now, 'new.js': 'x' }, frozen)).toEqual(['new.js']);
    expect(unlisted(now, { ...frozen, [ASSESS]: 'another measurement' })).toEqual([ASSESS]);
    expect(unlisted(now, frozen, { hash: (f) => (f.endsWith('binding.js') ? 'other' : hashOf(f)) })).toEqual(['services/seller-risk/verification/binding.js']);
  });
});

describe('the development sellers', () => {
  let now;
  beforeAll(async () => { now = await digestOf(); }, 120_000);
  it('get the same findings, points and priorities as at the measured commit; a change here needs a v2 with new seeds', () => {
    const { rows, withoutPresentScore } = LATER.digest;
    expect(withoutPresentScore).toBe('57a098fd55f987e979b28c622f27fb6eb711b32955e40a6860b6052b2539796f');   // of d707133; another value needs a v2
    expect([now.rows, now.withoutPresentScore]).toEqual([rows, withoutPresentScore]);
  });
  it('get the present scores of the last listed change', () => {
    expect(now.sha256).toBe(LATER.presentScoreChanges.at(-1).sha256);
  });
  it('the digest of the measured commit stays the record, and each change names its file, which is not frozen, and its commits', () => {
    expect(LATER.digest.sha256).toBe('bf387244e350adc5d2332df9c53114e8d8114f926c3cbea43d8096f4eb0f00de');
    for (const { file, commits, sha256, reason } of LATER.presentScoreChanges) expect([Object.hasOwn(frozen, file), commits.length > 0, sha256 !== LATER.digest.sha256, reason.length > 20]).toEqual([false, true, true, true]);
  });
});
