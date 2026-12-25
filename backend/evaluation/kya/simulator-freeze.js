// backend/evaluation/kya/simulator-freeze.js — the simulator files as they were frozen before any detector was measured on them (plan
// K3 ruling S16). Data for training, calibration or an evaluation is made only while they are unchanged.
import { createHash } from 'crypto';
import { readFileSync } from 'fs';

/** File under backend/ -> sha256. */
export const SIMULATOR_FREEZE = Object.freeze({
  'services/kya/simulator/commerce-world.js': 'ebbe15fc738bc4f1d8c0f903ef3c589f3dbc8924a5eba8d69e18b2815a20331e',
  'services/kya/simulator/farm-plan.js': '211243a4dabb9edda686eff038b1ddb6ebb473fc681a5db37e31feb8f7c989e9',
  'services/kya/simulator/plan.js': '2fdd5d14052c91e7d97739504ca94a0431cdc6e63af13fd173e2f4101f2370ae',
  'services/kya/simulator/plan-k2.js': 'fabc9ed197816cfc66e711467c7ab893cc45f389d2176164d70c5f66d1655fec',
  'services/kya/simulator/payment-event.js': '77261e76a3397f9629531741146d56d1d99ef8573db9b4ed9029122de06dde24',
  'services/kya/simulator/catalog.js': '273c51b3ec0add93739fef86e2edf070bd7645061922292808947351ce0ebe54',
  'services/kya/simulator/ids.js': '6be27223cc5b2600e4de10ae16da7f1e85a6edf5f7b59b2818df6b3146276923',
  'services/kya/simulator/runner.js': '48acf1b0a740790a952f4da29da2514a7f6b6bc4adf56b4c711167955204836f'
});

/** The hashes themselves; throws simulator_changed, with the file as `detail`. */
export function assertSimulatorFrozen(freeze = SIMULATOR_FREEZE) {
  for (const [file, sha] of Object.entries(freeze)) {
    let found = null;
    try { found = createHash('sha256').update(readFileSync(new URL(`../../${file}`, import.meta.url))).digest('hex'); } catch { /* counts as changed */ }
    if (found !== sha) throw Object.assign(new Error('simulator_changed'), { code: 'simulator_changed', detail: file });
  }
  return freeze;
}
