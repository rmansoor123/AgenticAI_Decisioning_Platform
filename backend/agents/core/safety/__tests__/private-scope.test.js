// Domain-neutral private scope (ATO-2 final fix I1-I3): work started inside runPrivate (including fire-and-forget
// continuations) sees inPrivateScope() === true; work outside never does.
import { describe, it, expect } from 'vitest';
import { runPrivate, inPrivateScope } from '../../private-scope.js';

describe('private scope', () => {
  it('is off by default and on inside runPrivate, across awaits, timers and fire-and-forget work', async () => {
    expect(inPrivateScope()).toBe(false);
    const seen = [];
    let late;
    const result = await runPrivate(async () => {
      seen.push(inPrivateScope());
      await new Promise(r => setTimeout(r, 1));
      seen.push(inPrivateScope());
      late = new Promise(r => setTimeout(() => r(inPrivateScope()), 5));   // not awaited inside the scope
      return 'done';
    });
    expect(result).toBe('done');
    expect(seen).toEqual([true, true]);
    expect(inPrivateScope()).toBe(false);
    expect(await late).toBe(true);
  });
  it('a concurrent run outside the scope stays public', async () => {
    const outside = new Promise(r => setTimeout(() => r(inPrivateScope()), 2));
    const inside = runPrivate(() => new Promise(r => setTimeout(() => r(inPrivateScope()), 2)));
    expect(await Promise.all([outside, inside])).toEqual([false, true]);
  });
  it('propagates a thrown error and leaves the caller public', async () => {
    await expect(runPrivate(async () => { throw new Error('x'); })).rejects.toThrow('x');
    expect(inPrivateScope()).toBe(false);
  });
});
