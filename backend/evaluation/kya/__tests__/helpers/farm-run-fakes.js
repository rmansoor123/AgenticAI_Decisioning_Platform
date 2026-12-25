// Fakes for the refusals of the farm evaluation and the benchmark: hand-made seeds, temporary folders, a git that is clean.
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { COMMIT, gitFake as cleanGit } from './verification-fakes.js';
import { loadRuleConfigs } from '../../farm-dev.js';
import { goodEpisode } from './farm-episodes.js';

/** A clean git whose history knows nothing of a report. */
export const gitFake = (over = {}) => cleanGit({ linesEver: () => [], everHad: () => false, fileAt: () => 'loader', ...over });
export const SHA = 'b'.repeat(64);
export const META = Object.freeze({ version: 'kya-risk-v1', sha256: SHA, bands: { greyFrom: 0.5 } });
export const CONFIGS = Object.freeze({ 'backend/services/kya/config/kya-farm-v2.json': 'c1', 'backend/services/kya/config/kya-behaviour-v2.json': 'c2' });
export const SIMULATOR = Object.freeze({ 'commerce-world.js': 's1' });
/** What a calibration ran with, and what round 2 compares. */
export const IN_USE = Object.freeze({ ...structuredClone(loadRuleConfigs()), weights: { version: 'agent-weights-v1', weights: { kya_result: 40 }, floors: [], behaviour: { maxPoints: 15, weights: { kya_behaviour_risk: 10, kya_operator_reputation: 5 } } } });
export const card = { sha256: SHA,  leaveOneFarmKindOut: { farm_scalping: { recall: { count: 1, of: 2, rate: 0.5 } } } };
/** What every run is given: nothing is played, nothing is read but `dir`. `played`: the seeds. */
export function fakes(over = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'kyafarm-'));
  const played = [];
  return {
    dir, played,
    options: {
      dir, git: gitFake(), configHashes: () => ({ ...CONFIGS }), simulator: () => SIMULATOR, openModel: () => META, modelCard: () => card, inUse: () => structuredClone(IN_USE), scoreAll: () => {}, log: () => {},
      play: async ({ seed }) => { played.push(seed); return goodEpisode(seed); }, ...over
    }
  };
}
export const CALIBRATION = Object.freeze({ kind: 'calibration', round: 1, commit: COMMIT, configs: CONFIGS, simulator: SIMULATOR, model: { sha256: SHA, greyFrom: 0.5 }, changeProposed: false, inUse: IN_USE });
export const calibrated = (f, over = {}, name = 'kya-farm-calibration-3101-3106.json') => { writeFileSync(path.join(f.dir, name), JSON.stringify({ ...CALIBRATION, ...over })); return f; };
export const filesOf = (dir) => readdirSync(dir, { recursive: true }).filter(n => n.endsWith('.json') || n.endsWith('.jsonl') || n.endsWith('.tmp')).sort();
export const attemptsOf = (dir) => { const f = path.join(dir, 'kya-farm-attempts.jsonl'); return existsSync(f) ? readFileSync(f, 'utf8').trim().split('\n').map(l => JSON.parse(l)) : []; };
