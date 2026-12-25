// plan K2 Task 7, fix 1: the seal on a real git, in a repository made for the test.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFileSync } from 'child_process';
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { createGit } from '../verification-eval.js';

const root = mkdtempSync(path.join(tmpdir(), 'kyagit-'));
const run = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
const write = (file, text) => { mkdirSync(path.dirname(path.join(root, file)), { recursive: true }); writeFileSync(path.join(root, file), text); };
const commit = () => { run('add', '-A'); run('commit', '-qm', 'x', '--no-verify'); return run('rev-parse', 'HEAD'); };
const git = createGit(root);
let first;
beforeAll(() => { run('init', '-q'); write('backend/a.js', 'one\ntwo\nthree\n'); write('package.json', '{}'); write('docs/x.md', 'x'); first = commit(); });
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe('git state', () => {
  it('a clean tree; then changed and untracked files by name, in new folders and with odd names too', () => {
    expect(git.state()).toEqual({ commit: first, changed: [] });
    write('backend/a.js', 'changed'); write('new/dir/ü b.js', '1');
    expect(git.state().changed.sort()).toEqual(['backend/a.js', 'new/dir/ü b.js']);
    run('checkout', '-q', '--', '.'); rmSync(path.join(root, 'new'), { recursive: true });
  });
  it('what changed since a commit, in backend and the package files only; a moved file counts under its old name too', () => {
    expect(git.changedSince(first)).toEqual([]);
    write('docs/x.md', 'y'); commit();
    expect(git.changedSince(first)).toEqual([]);
    renameSync(path.join(root, 'backend/a.js'), path.join(root, 'backend/b.js')); write('package.json', '{"a":1}'); commit();
    expect(git.changedSince(first).sort()).toEqual(['backend/a.js', 'backend/b.js', 'package.json']);
  });
  it('fails closed: no repository, an unknown commit, something that is no commit id', () => {
    expect(() => createGit(path.join(root, 'nowhere')).state()).toThrow('git_unavailable');
    for (const c of ['b'.repeat(40), '--output=x', 'HEAD', undefined]) expect(() => git.changedSince(c), String(c)).toThrow('git_unavailable');
  });
});
