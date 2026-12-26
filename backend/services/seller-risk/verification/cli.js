// backend/services/seller-risk/verification/cli.js — the command of the operator for outside verification (seller verification Task 3). Only
// here a check is started, because each one costs money. Prints codes, numbers and seller ids, never a key, a detail or a reference; the link for the
// seller is printed once and is stored nowhere, so it has to be passed on by hand.
import 'dotenv/config';
import path from 'path';
import { fileURLToPath } from 'url';
import { parseArgs } from 'node:util';
import { getDbOps, initializeDb } from '../../../shared/common/database-factory.js';
import { onPostgres } from '../assess.js';
import { createVerificationRuntime } from './boot.js';
import { CHECK_NAMES, MAX_OPEN } from './store.js';

export const USAGE = `Usage: npm run seller:verify -- --status | --start <seller> --check identity|bank [--yes] [--print-link] | --refresh
  --status      what is switched on, with test or live keys, and which requests wait, and the ids of the sellers
                whose answer is not in the assessment
  --start       says what would be sent, to whom, and that it costs money; starts nothing
    --yes         starts the check and prints the link for the seller, once and on the terminal only
    --print-link  prints the link also when the output is no terminal (it is then in that file or pipe)
  --refresh     asks for every open answer, ends what is over and renews assessments that lack an answer
  --help, -h    prints this
Exit code 0: done, 1: refused or failed, 2: wrong usage. Needs DB_BACKEND=postgres, PAYMENTS_HASH_KEY and migration 035.`;

const OPTIONS = { status: { type: 'boolean' }, start: { type: 'string', multiple: true }, check: { type: 'string', multiple: true }, yes: { type: 'boolean' }, 'print-link': { type: 'boolean' }, refresh: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } };
/** @returns the values, or null when they do not make one command */
function read(argv) {
  let values;
  try { ({ values } = parseArgs({ args: argv, options: OPTIONS })); } catch { return null; }
  const { start, check, ...flags } = values, given = Object.keys(flags);
  if (start === undefined) return check === undefined && given.length === 1 && ['status', 'refresh', 'help'].includes(given[0]) ? values : null;
  const isStart = start.length === 1 && start[0].trim() !== '' && !start[0].startsWith('-') && check?.length === 1 && CHECK_NAMES.includes(check[0]) && given.every(f => ['yes', 'print-link'].includes(f));
  return isStart ? { ...values, start: start[0], check: check[0] } : null;
}

const codeOf = (error) => (typeof error?.code === 'string' && /^\w{1,40}$/.test(error.code) ? error.code : 'failed');
const keysOf = ({ live }) => (live ? 'live keys' : 'test keys: its answers never confirm');
const SENT = { random_reference: 'a random reference', person_name: 'the stated name of the person', business_name: 'the stated name of the business' };
const TYPED = { identity: 'a picture of the document and a selfie', bank: 'the sign-in at the bank' };
const list = (codes) => codes.map(c => SENT[c] ?? c).join(', ') || 'nothing';
const amount = (rows) => (rows.length >= MAX_OPEN ? `${MAX_OPEN} or more` : rows.length);

const MAX_SHOWN = 50;
/** Ids come from the applications: one that is not plain is quoted, so that it cannot write to the terminal. */
export function idLines(ids) {
  const all = [...new Set(ids)];
  const plain = (id) => (/^[\w.:@-]+$/.test(id) ? id : JSON.stringify(id).replace(/[^\x20-\x7e]/g, c => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`));
  return [...all.slice(0, MAX_SHOWN).map(id => `  ${plain(id)}`), ...(all.length > MAX_SHOWN ? [`  and ${all.length - MAX_SHOWN} more`] : [])];
}

async function status({ config, keyReason, store, lacking }, { log, now }) {
  for (const check of CHECK_NAMES) {
    const c = config[check];
    log(`${check}: ${c.status === 'on' ? `on, ${c.provider}, ${keysOf(c)}` : `off (${c.reason})`}`);
  }
  const isSetupWrong = keyReason !== null && CHECK_NAMES.some(c => config[c].status === 'on');
  if (isSetupWrong) log(`setup error: ${keyReason} (PAYMENTS_HASH_KEY); no check can be started or read`);
  const at = new Date(now()).toISOString();
  const [open, cleanups, untold, started] = [await store.openRequests(), await store.openCleanups(), await store.untold(), await store.startedToday(at)];
  const over = open.filter(r => r.expiresAt <= at);
  log(`started today: ${started} of ${config.dailyLimit}`);
  log(`open: ${amount(open)}, of these over: ${over.length}`);
  log(`left to remove at a provider: ${amount(cleanups)}`);
  log(`answered, not yet in the assessment: ${amount(untold)}`);
  idLines(untold.map(r => r.sellerId)).forEach(line => log(line));
  // without the key no answer can be compared with an assessment
  const missing = keyReason === null ? await lacking() : [];
  log(`told, but missing in the assessment: ${keyReason === null ? missing.length : 'not known without the key'}`);
  idLines(missing).forEach(line => log(line));
  if (over.length + cleanups.length + untold.length + missing.length > 0) log('due: run --refresh');
  return isSetupWrong ? 1 : 0;
}

async function start({ config, keyReason, service }, { start: sellerId, check, yes, 'print-link': isLinkWanted }, { log, printLink, isTerminal }) {
  const refused = (reason, code) => {
    log(reason === 'hash_key_missing' ? `setup error: ${keyReason} (PAYMENTS_HASH_KEY)` : `refused: ${reason}${code ? ` (${code})` : ''}`);
    return 1;
  };
  if (!yes) {
    const said = await service.preview({ sellerId, check });
    if (!said.possible) return refused(said.reason);
    log(`${check} check by ${said.provider}, ${keysOf(said)}`);
    log(`sent now: ${list(said.sentAtStart)}; sent when the answer is read: ${list(said.sentWithAnswer)}`);
    log(`the seller gives ${said.provider}: ${TYPED[check]}`);
    if (said.readsFirst) log('an earlier request is over: it is read first, and when it has an answer nothing new is started');
    log(`it costs money; started today: ${said.startedToday} of ${said.dailyLimit}`);
    log('nothing was started; add --yes to start it');
    return 0;
  }
  // before anything is paid for
  if (!isTerminal && !isLinkWanted) { log('refused: the output is no terminal, and the link for the seller would stay in it; add --print-link to allow that'); return 1; }
  const said = await service.start({ sellerId, check });
  if (said.status !== 'started') return refused(said.reason, said.code);
  log(`started with ${config[check].provider}, ${keysOf(config[check])}; the link holds until ${said.expiresAt}, is for the seller only and is not shown again:`);
  printLink(said.url);
  return 0;
}

async function refresh({ keyReason, service }, { log }) {
  if (keyReason !== null) { log(`setup error: ${keyReason} (PAYMENTS_HASH_KEY); nothing was read`); return 1; }
  const counts = await service.refresh();
  log(Object.entries(counts).map(([name, n]) => `${name} ${n}`).join(', '));
  return counts.retry + counts.untold + counts.unrestored > 0 ? 1 : 0;
}

export async function runVerifyCli({
  argv = process.argv.slice(2), env = process.env, initDb = initializeDb, getDb = getDbOps, isPostgres = onPostgres, fetch, now = Date.now, log = console.log,
  printLink = (link) => { process.stdout.write(`${link}\n`); }, isTerminal = process.stdout.isTTY === true,
} = {}) {
  const asked = read(argv);
  if (asked === null || asked.help) { log(USAGE); return asked === null ? 2 : 0; }
  try {
    await initDb();
    if (!isPostgres()) { log('refused: not_postgres'); return 1; }
    const runtime = createVerificationRuntime({ env, getDb, fetch, now, isPostgres });
    if (asked.status) return await status(runtime, { log, now });
    if (asked.refresh) return await refresh(runtime, { log });
    return await start(runtime, asked, { log, printLink, isTerminal });
  } catch (error) { log(`failed: ${codeOf(error)}`); return 1; }   // a database message can carry values
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exit(await runVerifyCli());
