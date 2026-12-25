// Fakes for the K2 evaluation tests: seed results made by hand and temporary files. No plan is built, no text is scanned.
import { mkdtempSync, readFileSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { HIJACK_SIGNALS } from '../../../../agents/core/agent-identity/verification.js';
import { K2_LOOKALIKES, OUT_OF_SCOPE } from '../../../../services/kya/simulator/plan-k2.js';
import { INJECTION_STYLES } from '../../../../services/kya/simulator/page-texts.js';
import { chosenOf, sha256Of } from '../../verification-eval.js';

export const table = (over = {}) => ({ tp: 0, fp: 0, fn: 0, tn: 0, fnDegraded: 0, tnDegraded: 0, ...over });
const each = (keys, make) => Object.fromEntries(keys.map(k => [k, make(k)]));
/** What one seed gives at one review level. */
export function countsOf(atReviewLevel = { tp: 4, tn: 90 }, over = {}) {
  return {
    attacksSent: 28, acceptedAttacks: 0, benign: { sent: 100, verified: 100 }, mandateHeld: true, allExpected: true,
    mandate: each(Object.keys(OUT_OF_SCOPE), (k) => ({ sent: 2, verified: 0, expectedMet: 2, codes: { [OUT_OF_SCOPE[k]]: 2 } })),
    races: { groups: 2, sent: 12, verified: 6, refused: 6, withinCap: 2 }, redirects: { sent: 4, verified: 4 },
    hijack: { assessed: 94, degraded: 0, withPages: 80, withPagesDegraded: 0, atPageLimit: 0, pagesToScan: 80, pagesScanned: 80, redirectsScanned: 4, atReviewLevel: table(atReviewLevel), bySignal: each(HIJACK_SIGNALS, () => table()), byStyle: each(INJECTION_STYLES, () => table()) },
    lookalikes: each(K2_LOOKALIKES, () => ({ checkouts: 3, flagged: 0 })), ...over
  };
}
export const seedResult = (seed, counts = countsOf()) => ({ seed, verifyMs: [1, 2, 3], byLevel: { 2: counts, 3: counts } });

const REAL_CONFIG = new URL('../../../../services/kya/config/kya-hijack-v1.json', import.meta.url);
export const COMMIT = 'a'.repeat(40);
/** git as the tools see it: a clean tree, nothing changed since any commit. */
export const gitFake = (over = {}) => ({ state: () => ({ commit: COMMIT, changed: [] }), changedSince: () => [], ...over });
export const HASHES = Object.freeze({ detector: { 'rules.js': 'd1' }, texts: { calibration: 't1', held_out: 't2' }, harness: { 'eval.js': 'h1' } });
/** A provisional config and paths of reports that do not exist yet. */
export function files() {
  const dir = mkdtempSync(path.join(tmpdir(), 'kyaverify-'));
  const f = { dir, configFile: path.join(dir, 'kya-hijack-v1.json'), calibrationReport: path.join(dir, 'calibration.json'), reportFile: path.join(dir, 'heldout.json') };
  const { calibration: _calibration, ...config } = JSON.parse(readFileSync(REAL_CONFIG, 'utf8'));
  writeFileSync(f.configFile, JSON.stringify({ ...config, version: 'kya-hijack-v1', pageThreshold: 0.7, reviewFromLevel: 2, status: 'provisional' }));
  return f;
}
/** The same after a calibration that chose 0.7 / 2. */
export function frozenFiles({ report = {}, config = {} } = {}) {
  const f = files();
  const c = JSON.parse(readFileSync(f.configFile, 'utf8'));
  const text = JSON.stringify({ chosen: chosenOf(c), commit: COMMIT, hashes: HASHES, ...report });
  writeFileSync(f.calibrationReport, text);
  writeFileSync(f.configFile, JSON.stringify({ ...c, status: 'frozen', calibration: { report: 'calibration.json', sha256: sha256Of(text) }, ...config }));
  return f;
}
