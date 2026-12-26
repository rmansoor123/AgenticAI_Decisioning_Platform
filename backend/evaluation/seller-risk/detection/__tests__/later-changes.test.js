// The later changes of the frozen files: only those in the list, and the same answers for the development sellers as at the commit of the held-out run.
import { readFileSync } from 'node:fs';
import { describe, it, expect } from 'vitest';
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

it('the development sellers get the same findings, priorities and present scores as at the measured commit', async () => {
  const { rows, sha256 } = LATER.digest;
  expect(await digestOf()).toEqual({ rows, sha256 });
}, 120_000);
