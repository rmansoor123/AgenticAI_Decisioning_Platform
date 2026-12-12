// backend/services/trust-safety/governance/reviewers-cli.js
/**
 * Reviewer identities (plan e ruling 8). Controller-run, free. The token is written to a NEW file with mode 0600 and
 * never printed; hand the file to the reviewer, who pastes it into the Governance page.
 * Usage: npm run safety:reviewers -- --command add --id <id> --out <absolute file> [--actor name]
 *        npm run safety:reviewers -- --command list
 *        npm run safety:reviewers -- --command deactivate --id <id> [--actor name]
 */
import 'dotenv/config';
import { existsSync, unlinkSync, writeFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { initializeDb, getDbOps, getDbBackendType } from '../../../shared/common/database-factory.js';
import { parseFlags } from '../../../evaluation/safety/classifier/cli-args.js';
import { ReviewerStore, REVIEWER_ID_RE } from '../../../agents/core/safety/governance/reviewer-store.js';
import { createAuditLog } from '../../../agents/core/safety/governance/audit-log.js';

export const USAGE = `Usage: npm run safety:reviewers -- --command add --id <id> --out <absolute file> [--actor name]
       npm run safety:reviewers -- --command list
       npm run safety:reviewers -- --command deactivate --id <id> [--actor name]
  add         creates a reviewer identity; the token goes to --out (new file, mode 0600) and is never printed
  list        prints reviewer ids and status (no tokens, no hashes)
  deactivate  disables a reviewer's token
  --help, -h  print this and exit (no DB access)
Free; requires DB_BACKEND=postgres and migration 021.`;
const FLAGS = Object.freeze({ command: 'value', id: 'value', out: 'value', actor: 'value' });
const COMMANDS = ['add', 'list', 'deactivate'];

export async function runReviewersCli({
  argv = process.argv, initDb = initializeDb, backendType = getDbBackendType, getDb = getDbOps, log = console.log,
  writeTokenFile = (file, token) => writeFileSync(file, `${token}\n`, { mode: 0o600, flag: 'wx' }),
  removeFile = (file) => { try { unlinkSync(file); } catch { /* already gone */ } }, exists = existsSync
} = {}) {
  const parsed = parseFlags(argv.slice(2), FLAGS);
  if (parsed.help) { log(USAGE); return 0; }
  const { command, id, out } = parsed.values;
  const actor = parsed.values.actor || process.env.USER || 'controller';
  if (!COMMANDS.includes(command)) throw new Error(`--command must be one of ${COMMANDS.join(', ')}`);
  if (command !== 'list' && !(typeof id === 'string' && REVIEWER_ID_RE.test(id))) throw new Error('--id must match ^[a-z][a-z0-9._-]{1,31}$');
  if (command === 'add') {
    if (!out || !path.isAbsolute(out)) throw new Error('--out must be an absolute path to a new file');
    if (exists(out)) throw new Error(`${out} already exists; refusing to overwrite a token file`);
  }
  await initDb();
  if (backendType() !== 'postgres') throw new Error('safety:reviewers requires DB_BACKEND=postgres (the database factory is not on Postgres)');
  const audit = await createAuditLog({ getDb });
  const store = new ReviewerStore({ getDb, audit });
  if (command === 'list') {
    const rows = await store.list();
    if (!rows.length) log('no reviewers');
    for (const r of rows) log(`${r.reviewerId.padEnd(32)} ${r.active ? 'active' : 'inactive'}  created ${r.createdAt} by ${r.createdBy}${r.deactivatedAt ? `  deactivated ${r.deactivatedAt}` : ''}`);
    return 0;
  }
  if (command === 'deactivate') {
    await store.deactivate(id, { actor });
    await audit?.flush();
    log(`reviewer ${id} deactivated`);
    return 0;
  }
  // add: reserve the file first (wx), then insert; a failed insert removes the file so no orphan token survives.
  let token;
  const tokenFn = store.tokenFn;
  store.tokenFn = () => { const t = tokenFn(); writeTokenFile(out, t); token = t; return t; }; // 'wx': fails if the file exists; token is set only after a successful write so a failure never removes someone else's file
  try {
    await store.add({ reviewerId: id, actor });
  } catch (err) {
    if (token) removeFile(out);
    throw err;
  }
  await audit?.flush();
  log(`reviewer ${id} added; token written to ${out} (mode 0600). Hand the file to the reviewer: the token is not shown again.`);
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runReviewersCli().then((code) => process.exit(code)).catch((err) => { console.error(`safety:reviewers: ${err.message}`); process.exit(1); });
}
