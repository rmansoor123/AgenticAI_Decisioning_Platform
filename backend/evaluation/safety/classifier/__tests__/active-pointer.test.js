// backend/evaluation/safety/classifier/__tests__/active-pointer.test.js
import { describe, it, expect } from 'vitest';
import { mkdtempSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { readActivePointer, writeActivePointer } from '../active-pointer.js';

describe('ACTIVE.json pointer', () => {
  it('round-trips atomically and resolves the model dir', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'sclf-'));
    expect(readActivePointer(root)).toBe(null);
    writeActivePointer({ modelId: 'SCLF-1', dirName: 'SCLF-1' }, root);
    expect(readActivePointer(root)).toMatchObject({ modelId: 'SCLF-1', dir: 'SCLF-1', absDir: path.join(root, 'SCLF-1') });
  });
  it('rejects traversal and unsafe directory names', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'sclf-'));
    expect(() => writeActivePointer({ modelId: 'X', dirName: '../etc' }, root)).toThrow(/invalid/);
    writeFileSync(path.join(root, 'ACTIVE.json'), JSON.stringify({ modelId: 'X', dir: '../../etc' }));
    expect(() => readActivePointer(root)).toThrow(/outside/);
  });
});
