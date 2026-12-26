// backend/evaluation/kya/hijack-classifier/activate.js — makes the calibrated head the active one (plan K5 Task 4; free, offline):
//   npm run kya:hijack-activate -- --model <head folder> [--python <path>]
//   npm run kya:hijack-activate -- --deactivate
// Only the head that the frozen config kya-hijack-v3 names, by id and hashes: another one would be used with a threshold that is not its own.
// The pointer is read back as serving reads it (page_probe.py); if that fails, the one before is put back.
import { existsSync, readFileSync, writeFileSync } from 'fs';
import path from 'path';
import { pathToFileURL } from 'url';
import { safeErrorCode } from '../../../services/kya/constants.js';
import { checkHijackConfig } from '../../../services/kya/hijack.js';
import { clearActivePointer, writeActivePointer } from '../../safety/classifier/active-pointer.js';
import { parseFlags } from '../../safety/classifier/cli-args.js';
import { pythonRunner } from '../../safety/training-pipeline.js';
import { fault, sha256Of } from '../verification-eval.js';
import { CONFIG_VERSION, DEFAULT_PATHS as CALIBRATION_PATHS } from './calibrate.js';
import { readHead, sameHead } from './head.js';
import { DEFAULT_PATHS as TRAINING_PATHS } from './train.js';

export const DEFAULT_PATHS = Object.freeze({ models: TRAINING_PATHS.models, config: CALIBRATION_PATHS.config, report: CALIBRATION_PATHS.report });

/** The config, when it is frozen and its report is the one it was written with. */
function frozenConfig({ config, report }) {
  if (!existsSync(config)) throw fault('config_missing');
  const c = checkHijackConfig(JSON.parse(readFileSync(config, 'utf8')));
  if (c.version !== CONFIG_VERSION || c.status !== 'frozen') throw fault('config_not_frozen');
  if (!existsSync(report) || sha256Of(readFileSync(report)) !== c.steerCalibration?.sha256) throw fault('calibration_report_mismatch');
  return c;
}

export function activate({ model, python = pythonRunner(), paths = DEFAULT_PATHS }) {
  const config = frozenConfig(paths);
  const head = readHead(model);
  if (!sameHead(config.steerModel, head.name)) throw fault('head_not_the_calibrated_one');
  if (path.dirname(head.folder) !== path.resolve(paths.models)) throw fault('head_outside_models');
  const { modelId } = head.name;
  const run = (code, args) => { try { python(['-m', 'safety_lab.check_page_probe', ...args]); } catch { throw fault(code); } };
  run('head_invalid', ['--model', head.folder]);
  const pointer = path.join(paths.models, 'ACTIVE.json');
  const before = existsSync(pointer) ? readFileSync(pointer) : null;
  writeActivePointer({ modelId, dirName: modelId }, paths.models);
  try { run('activation_failed', ['--active', path.dirname(path.resolve(paths.models)), '--expect', modelId]); } catch (err) {
    if (before) writeFileSync(pointer, before); else clearActivePointer(paths.models);
    throw err;
  }
  return modelId;
}
export const deactivate = ({ paths = DEFAULT_PATHS } = {}) => clearActivePointer(paths.models);

/** The pointer alone changes no running service. */
const NEXT = 'still to do: restart the safety lab, or call its POST /kya/page-probe/reload (header X-Safety-Admin-Token when SAFETY_ADMIN_TOKEN is set);\n'
  + 'check that pageProbe on its /health names this head; a running gateway may take up to 10 minutes to notice';
const USAGE = 'Usage: npm run kya:hijack-activate -- --model <head folder> [--python <path>]\n       npm run kya:hijack-activate -- --deactivate';
export function main(argv, { on = activate, off = deactivate, out = console.log, err = console.error } = {}) {
  try {
    const { help, values: v } = parseFlags(argv, { model: 'value', deactivate: 'boolean', python: 'value' });
    if (help) { out(USAGE); return 0; }
    if ((v.model !== undefined) === (v.deactivate === true)) throw fault('model_or_deactivate');
    if (v.deactivate) { off(); out('no page classifier is active'); return 0; }
    out(`active: ${on({ model: path.resolve(v.model), python: pythonRunner(v.python) })}`);
    out(NEXT);
    return 0;
  } catch (e) { err(`failed: ${e.code ? safeErrorCode(e) : e.message}`); return 1; }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = main(process.argv.slice(2));
