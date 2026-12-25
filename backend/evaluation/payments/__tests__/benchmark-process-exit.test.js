// 14b live defect: the paid run exited 0 mid-episode with no report. The benchmark's polling sleep was unref'd, so once the
// last provider call settled nothing kept Node alive and the process ended while waitForReviews was still pending. vitest
// keeps its own event loop alive, so this can only be seen in a child process.
import { describe, it, expect } from 'vitest';
import { spawnSync } from 'child_process';
import path from 'path';
import { fileURLToPath } from 'url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const run = (code) => spawnSync(process.execPath, ['--input-type=module', '-e', code], { cwd: root, encoding: 'utf8', timeout: 30000, env: { ...process.env, USE_LLM: 'false' } });

describe('benchmark process lifetime', () => {
  it('a pending wait keeps the process alive until it settles', () => {
    const r = run(`import('./backend/evaluation/payments/benchmark.js').then(m => m.waitForAgentIdle({ agentBusy: true }, 200)).then(v => console.log('SETTLED ' + v));`);
    expect(r.stdout).toContain('SETTLED false');
  }, 40000);

  it('the command exits non-zero when the event loop drains before main() settles', () => {
    const r = run(`import('./backend/evaluation/payments/benchmark-cli.js').then(m => { m.failOnEarlyExit(); return new Promise(() => {}); });`);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('exited_early');
  }, 40000);
});
