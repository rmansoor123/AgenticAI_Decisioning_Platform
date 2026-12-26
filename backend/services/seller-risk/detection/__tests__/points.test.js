// seller plan S3 Task 3: the points are the measured ones, or there are none; and the measured code is still the one in this tree, but for listed changes.
import { describe, it, expect } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { codeHashes, DEVELOPMENT_REPORT, HELD_OUT_REPORT, POINTS_FILE } from '../../../../evaluation/seller-risk/detection/measure.js';
import { unlisted } from '../../../../evaluation/seller-risk/detection/later-changes.js';
import { POINTS_HASH, pointsNow, readPoints } from '../points.js';

const text = readFileSync(POINTS_FILE, 'utf8');
const frozen = JSON.parse(text);

describe('the points', () => {
  it('are those of both measurements', () => {
    for (const file of [DEVELOPMENT_REPORT, HELD_OUT_REPORT]) expect(JSON.parse(readFileSync(file, 'utf8')).pointsHash).toBe(POINTS_HASH);
    expect(readPoints()).toEqual({ version: 'seller-priority-v1', points: frozen.points, limits: frozen.limits });
    expect(pointsNow()).toBe(pointsNow());
  });
  it('a file that is missing, changed or wrong gives a code', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'points-'));
    const file = path.join(dir, 'p.json');
    const write = (content) => { writeFileSync(file, content); return createHash('sha256').update(content).digest('hex'); };
    try {
      expect(() => readPoints({ file })).toThrow('points_unreadable');
      write(text.replace('"high": 4', '"high": 5'));
      expect(() => readPoints({ file })).toThrow('points_changed');
      for (const [content, code] of [
        ['{', 'points_unreadable'], ['null', 'points_invalid'], [JSON.stringify({ ...frozen, version: 'seller-priority-v2' }), 'points_invalid'],
        [JSON.stringify({ ...frozen, points: { ...frozen.points, bank_confirmed: 3 } }), 'points_invalid'], [JSON.stringify({ ...frozen, limits: {} }), 'points_invalid'],
      ]) { const hash = write(content); expect(() => readPoints({ file, hash })).toThrow(code); }
    } finally { rmSync(dir, { recursive: true }); }
  });
});

it('the measured code is unchanged, but for the listed later changes (later-changes.json)', () => { expect(unlisted(codeHashes(), frozen.code)).toEqual([]); });
