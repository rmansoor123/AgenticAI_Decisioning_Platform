// backend/evaluation/safety/__tests__/bundle-activation.test.js
import { describe, it, expect, vi } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { activateBundle, ACTIVE_CHANGED_EXIT_CODE, RELOAD_PENDING_EXIT_CODE } from '../bundle-activation.js';
import { readActivePointer, writeActivePointer } from '../classifier/active-pointer.js';

const setup = () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'act-'));
  mkdirSync(path.join(dir, 'B-OLD'));
  writeActivePointer({ modelId: 'B-OLD', dirName: 'B-OLD' }, dir);
  const calls = [];
  const registry = { transition: vi.fn(async (_g, id, { status }) => { calls.push(`${id}:${status}`); }) };
  const logs = [];
  const args = { getDb: () => ({}), registry, pointerDir: dir, pointerName: 'ACTIVE.json', modelId: 'B-NEW', startPointer: readActivePointer(dir), registered: { modelId: 'B-OLD' },
    actor: 't', now: () => 'n', reason: 'r', reload: async () => 'B-NEW', reloadHint: 'POST /x', log: (m) => logs.push(m), warn: (m) => logs.push(`WARN ${m}`), tag: 'x' };
  return { dir, calls, registry, logs, args };
};

describe('activateBundle', () => {
  it('CANARY -> pointer -> PRODUCTION, retires the previous, reloads', async () => {
    const s = setup();
    expect(await activateBundle(s.args)).toEqual({ activated: true, exitCode: 0 });
    expect(s.calls).toEqual(['B-NEW:CANARY', 'B-NEW:PRODUCTION', 'B-OLD:RETIRED']);
    expect(readActivePointer(s.dir).modelId).toBe('B-NEW');
  });

  it('exit 3 when the pointer changed; exit 4 when the lab serves another bundle', async () => {
    const s = setup();
    writeActivePointer({ modelId: 'B-RACE', dirName: 'B-RACE' }, s.dir);
    expect(await activateBundle(s.args)).toEqual({ activated: false, exitCode: ACTIVE_CHANGED_EXIT_CODE });
    expect(s.calls).toEqual([]);
    const t = setup();
    expect((await activateBundle({ ...t.args, reload: async () => 'B-OTHER' })).exitCode).toBe(RELOAD_PENDING_EXIT_CODE);
    expect(t.logs.join('\n')).toMatch(/WARN \[x\] .*serves B-OTHER.*POST \/x/);
  });

  it('a failed PRODUCTION write restores the pointer; a failing restore never masks the PRODUCTION error', async () => {
    const s = setup();
    s.registry.transition.mockImplementation(async (_g, _id, { status }) => { if (status === 'PRODUCTION') throw new Error('db down'); });
    await expect(activateBundle(s.args)).rejects.toThrow('db down');
    expect(readActivePointer(s.dir).modelId).toBe('B-OLD');
    const t = setup();
    t.registry.transition.mockImplementation(async (_g, _id, { status }) => { if (status === 'PRODUCTION') { rmSync(t.dir, { recursive: true }); writeFileSync(t.dir, 'not a dir'); throw new Error('db down'); } });
    await expect(activateBundle(t.args)).rejects.toThrow('db down');
    expect(t.logs.join('\n')).toMatch(/could NOT restore ACTIVE.json to B-OLD/);
  });
});
