// backend/evaluation/safety/__tests__/safety-lab-profile.test.js
/** scripts/safety-lab-profile.sh with fake docker / ollama / python executables: no real container is touched. */
import { describe, it, expect } from 'vitest';
import { spawn, execSync } from 'child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

const SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../scripts/safety-lab-profile.sh');
const SERVICES = 'pinot weaviate chromadb letta phoenix';

function fakes({ upRc = 0, stopRc = 0 } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'profile-'));
  const log = path.join(dir, 'calls.log');
  const exe = (name, body) => { const f = path.join(dir, name); writeFileSync(f, `#!/bin/sh\n${body}\n`); chmodSync(f, 0o755); return f; };
  const docker = exe('docker', [
    `echo "docker $*" >> "${log}"`,
    'case "$*" in',
    `  *" ps --status running --services"*) printf 'pinot\\nweaviate\\nchromadb\\nletta\\nphoenix\\npostgres\\n' ;;`,
    `  *" stop "*) exit ${stopRc} ;;`,
    `  *" up "*) ps -o pgid= -p $$ | tr -d ' ' > "${path.join(dir, 'up-pgid')}"; exit "$(cat "${path.join(dir, 'up-rc')}")" ;;`,
    'esac'
  ].join('\n'));
  writeFileSync(path.join(dir, 'up-rc'), String(upRc));
  const ollama = exe('ollama', [
    `echo "ollama $*" >> "${log}"`,
    `[ "$1" = ps ] && printf 'NAME ID SIZE PROCESSOR CONTEXT UNTIL\\nqwen2.5:7b 845d 4.7GB 100%%GPU 4096 4m\\nllama-guard3:8b 46f2 5.7GB 100%%GPU 4096 4m\\n'`,
    'exit 0'
  ].join('\n'));
  const python = exe('python', 'echo 12345');
  const env = { ...process.env, SAFETY_PROFILE_DOCKER: docker, SAFETY_PROFILE_OLLAMA: ollama, SAFETY_PROFILE_PYTHON: python,
    SAFETY_PROFILE_STATE_DIR: dir, SAFETY_PROFILE_WAIT_TIMEOUT: '5' };
  return { dir, log, env, marker: path.join(dir, '.safety-lab-profile'), calls: () => (existsSync(log) ? readFileSync(log, 'utf8') : ''),
    setUpRc: (rc) => writeFileSync(path.join(dir, 'up-rc'), String(rc)) };
}

function run(args, env) {
  const child = spawn('bash', [SCRIPT, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', d => { out += d; });
  child.stderr.on('data', d => { out += d; });
  const done = new Promise(resolve => child.on('exit', (code, signal) => resolve({ code, signal, out })));
  return { child, done };
}

const waitFor = async (pred, ms = 5000) => {
  const t0 = Date.now();
  while (!pred()) {
    if (Date.now() - t0 > ms) throw new Error('timed out waiting');
    await new Promise(r => setTimeout(r, 25));
  }
};

describe('safety-lab profile script', () => {
  it('--help prints usage and touches nothing', async () => {
    const f = fakes();
    const { code, out } = await run(['--help'], f.env).done;
    expect(code).toBe(0);
    expect(out).toContain('run -- <command');
    expect(f.calls()).toBe('');
  });

  it('an unknown command is a usage error with no side effect', async () => {
    const f = fakes();
    expect((await run(['pause'], f.env).done).code).toBe(2);
    expect((await run(['run'], f.env).done).code).toBe(2);
    expect(f.calls()).toBe('');
  });

  it('stops the five services and Ollama models, runs the job, always resumes, keeps the job exit code', async () => {
    const f = fakes();
    const { code } = await run(['run', '--', 'sh', '-c', 'exit 7'], f.env).done;
    expect(code).toBe(7);
    const calls = f.calls();
    const compose = path.resolve(path.dirname(SCRIPT), '..', 'docker-compose.yml');
    const lines = calls.split('\n').filter(Boolean);
    expect(lines.filter(l => l.startsWith('docker') && / stop /.test(l))).toEqual([`docker compose -f ${compose} stop ${SERVICES}`]);
    expect(lines.filter(l => / up /.test(l))).toEqual([`docker compose -f ${compose} up -d --no-recreate --wait --wait-timeout 5 ${SERVICES}`]);
    for (const l of lines.filter(l => l.startsWith('docker'))) expect(l).not.toMatch(/postgres|redis|qdrant|kafka|neo4j|ollama|grafana/);
    expect(calls).toContain('ollama stop qwen2.5:7b');
    expect(calls).toContain('ollama stop llama-guard3:8b');
    expect(calls).toContain(`up -d --no-recreate --wait --wait-timeout 5 ${SERVICES}`);
    expect(calls.indexOf(' stop ')).toBeLessThan(calls.indexOf(' up '));
    expect(calls).not.toMatch(/\bpause\b/);
    expect(existsSync(f.marker)).toBe(false);
  });

  const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  const signalCase = (sig, expected, ignoreTerm = false) => async () => {
    const f = fakes();
    const jobPid = path.join(f.dir, 'job.pid');
    const gcPid = path.join(f.dir, 'gc.pid');
    const trapPart = ignoreTerm ? "trap '' TERM; " : '';
    const jobSh = `${trapPart}sleep 60 & echo $! > ${gcPid}; echo $$ > ${jobPid}; wait`;
    const { child, done } = run(['run', '--', 'sh', '-c', jobSh], f.env);
    await waitFor(() => existsSync(jobPid) && existsSync(gcPid));
    const t0 = Date.now();
    child.kill(sig);
    const { code } = await done;
    expect(code).toBe(expected);
    expect(code).not.toBe(0);
    if (!ignoreTerm) expect(Date.now() - t0).toBeLessThan(5000);
    expect(f.calls()).toContain(`up -d --no-recreate --wait --wait-timeout 5 ${SERVICES}`);
    expect(existsSync(f.marker)).toBe(false);
    await waitFor(() => !alive(Number(readFileSync(jobPid, 'utf8'))) && !alive(Number(readFileSync(gcPid, 'utf8'))), 3000);
  };
  it('resumes and kills the whole job group when the script is terminated mid-job (143)', signalCase('SIGTERM', 143));
  it('resumes and kills the whole job group on interrupt (130)', signalCase('SIGINT', 130));
  it('escalates to KILL when the job ignores TERM, then still resumes', async () => {
    const f = fakes();
    f.env.SAFETY_PROFILE_KILL_GRACE = '1';
    const jobPid = path.join(f.dir, 'job.pid');
    const { child, done } = run(['run', '--', 'sh', '-c', `trap '' TERM; echo $$ > ${jobPid}; while :; do sleep 1; done`], f.env);
    await waitFor(() => existsSync(jobPid));
    child.kill('SIGTERM');
    const { code } = await done;
    expect(code).toBe(143);
    expect(f.calls()).toContain(' up ');
    await waitFor(() => !alive(Number(readFileSync(jobPid, 'utf8'))), 3000);
  });

  it('a successful job exits 0; `run --` with no command is a usage error', async () => {
    const f = fakes();
    expect((await run(['run', '--', 'true'], f.env).done).code).toBe(0);
    const g = fakes();
    expect((await run(['run', '--'], g.env).done).code).toBe(2);
    expect(g.calls()).toBe('');
  });

  it('refuses to start while a marker exists (a job is active or was interrupted)', async () => {
    const f = fakes();
    writeFileSync(f.marker, 'pid=1\n');
    const { code, out } = await run(['run', '--', 'true'], f.env).done;
    expect(code).toBe(3);
    expect(out).toContain('resume');
    expect(f.calls()).not.toContain(' stop ');
  });

  it('a failed resume exits 5 and keeps the marker; a later `resume` clears it', async () => {
    const f = fakes({ upRc: 1 });
    const { code } = await run(['run', '--', 'true'], f.env).done;
    expect(code).toBe(5);
    expect(existsSync(f.marker)).toBe(true);
    f.setUpRc(0);
    expect((await run(['resume'], f.env).done).code).toBe(0);
    expect(existsSync(f.marker)).toBe(false);
  });

  it('a failed stop still resumes and exits 4 without running the job', async () => {
    const f = fakes({ stopRc: 1 });
    const flag = path.join(f.dir, 'ran');
    const { code } = await run(['run', '--', 'sh', '-c', `touch ${flag}`], f.env).done;
    expect(code).toBe(4);
    expect(existsSync(flag)).toBe(false);
    expect(f.calls()).toContain(' up ');
  });

  it('status reports a stale marker when the recorded pid is not running, and a live job otherwise', async () => {
    const f = fakes();
    writeFileSync(f.marker, 'pid=999999\nstartedAt=x\ncommand=y\n');
    const stale = await run(['status'], f.env).done;
    expect(stale.out).toContain('stale marker (pid 999999 not running)');
    expect(stale.out).toContain('run resume');
    writeFileSync(f.marker, `pid=${process.pid}\nstartedAt=x\ncommand=y\n`);
    const live = await run(['status'], f.env).done;
    expect(live.out).toContain(`job running (pid ${process.pid})`);
    expect(live.out).not.toContain('stale marker');
  });

  it('usage documents that SIGKILL cannot be trapped, detached runs and resume', async () => {
    const { out } = await run(['--help'], fakes().env).done;
    expect(out).toMatch(/SIGKILL cannot be trapped/);
    expect(out).toContain('nohup');
    expect(out).toContain('resume');
  });

  it('runs the restart `compose up` in its own process group (Ctrl-C cannot reach it)', async () => {
    const f = fakes();
    expect((await run(['run', '--', 'true'], f.env).done).code).toBe(0);
    const upPgid = readFileSync(path.join(f.dir, 'up-pgid'), 'utf8').trim();
    const ownPgid = execSync(`ps -o pgid= -p ${process.pid}`).toString().trim();
    expect(upPgid).toMatch(/^\d+$/);
    expect(upPgid).not.toBe(ownPgid);
  });
});
