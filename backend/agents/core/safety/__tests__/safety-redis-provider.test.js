import { describe, it, expect, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { createSafetyRedisProvider } from '../bootstrap.js';

function fake() {
  const client = new EventEmitter();
  const state = { up: false };
  return { client, state, isAvailable: () => state.up, getClient: vi.fn(() => client) };
}

describe('createSafetyRedisProvider', () => {
  it('returns null when no client is configured', async () => {
    const p = createSafetyRedisProvider({ getClient: () => null, isAvailable: () => false, waitMs: 10 });
    expect(await p()).toBeNull();
  });

  it('returns the client immediately when available', async () => {
    const f = fake(); f.state.up = true;
    const p = createSafetyRedisProvider({ getClient: f.getClient, isAvailable: f.isAvailable, waitMs: 10 });
    expect(await p()).toBe(f.client);
  });

  it('waits for ready on the first call', async () => {
    const f = fake();
    const p = createSafetyRedisProvider({ getClient: f.getClient, isAvailable: f.isAvailable, waitMs: 1000 });
    const pending = p();
    setTimeout(() => { f.state.up = true; f.client.emit('ready'); }, 10);
    expect(await pending).toBe(f.client);
  });

  it('gives up after waitMs and does not wait again', async () => {
    const f = fake();
    const p = createSafetyRedisProvider({ getClient: f.getClient, isAvailable: f.isAvailable, waitMs: 30 });
    expect(await p()).toBeNull();
    const spy = vi.spyOn(f.client, 'once');
    expect(await p()).toBeNull();
    expect(spy).not.toHaveBeenCalled();
  });

  it('concurrent first calls share one wait', async () => {
    const f = fake();
    const spy = vi.spyOn(f.client, 'once');
    const p = createSafetyRedisProvider({ getClient: f.getClient, isAvailable: f.isAvailable, waitMs: 1000 });
    const all = Promise.all([p(), p(), p()]);
    setTimeout(() => { f.state.up = true; f.client.emit('ready'); }, 10);
    expect(await all).toEqual([f.client, f.client, f.client]);
    expect(spy).toHaveBeenCalledOnce();
  });

  it('warns once when Redis stays unavailable', async () => {
    const f = fake();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const p = createSafetyRedisProvider({ getClient: f.getClient, isAvailable: f.isAvailable, waitMs: 10 });
    await p(); await p();
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });
});
