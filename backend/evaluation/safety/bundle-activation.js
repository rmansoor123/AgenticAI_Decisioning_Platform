// backend/evaluation/safety/bundle-activation.js
/** Activation of a gated model bundle: the shared tail of the training CLIs (classifier, probes, steering, SAE).
 *  Refuse (exit 3) if the pointer changed during the run; SHADOW -> CANARY -> pointer -> PRODUCTION (a failed PRODUCTION
 *  write puts the previous pointer back; a failing restore is warned about and never masks the PRODUCTION error); the
 *  previous PRODUCTION / pointer bundle -> RETIRED; lab reload (exit 4 when it does not serve the bundle). */
import { readActivePointer, writeActivePointer, clearActivePointer } from './classifier/active-pointer.js';

export const ACTIVE_CHANGED_EXIT_CODE = 3;
export const RELOAD_PENDING_EXIT_CODE = 4;

/** reason: the CANARY reason; productionNote is appended to the PRODUCTION reason; tag: warning prefix ('sae' -> "[sae]");
 *  noun: 'version' | 'bundle'; reload() -> the modelId the lab serves afterwards (may throw). */
export async function activateBundle({ getDb, registry, pointerDir, pointerName, modelId, startPointer, registered, actor, now, reason, productionNote = '',
  reload, reloadHint, log = console.log, warn = console.warn, tag, noun = 'bundle', nothingServed = `no ${noun}` }) {
  const prefix = `[${tag}]`;
  const current = readActivePointer(pointerDir);
  if ((current?.modelId ?? null) !== (startPointer?.modelId ?? null)) {
    log(`not activated: the active ${noun} changed during this run (${startPointer?.modelId ?? 'none'} -> ${current?.modelId ?? 'none'}); ${modelId} stays SHADOW. Re-run to compare against ${current?.modelId ?? `no active ${noun}`}.`);
    return { activated: false, exitCode: ACTIVE_CHANGED_EXIT_CODE };
  }
  await registry.transition(getDb, modelId, { status: 'CANARY', reason, actor, now: now() });
  writeActivePointer({ modelId, dirName: modelId }, pointerDir);
  try {
    await registry.transition(getDb, modelId, { status: 'PRODUCTION', reason: `activated: ${pointerName} points at this ${noun}${productionNote}`, actor, now: now() });
  } catch (err) {
    // Keep the pointer and ml_models consistent: put the pointer back as it was before this activation. A failing
    // restore is warned about but never replaces the original PRODUCTION error.
    try {
      if (startPointer) writeActivePointer({ modelId: startPointer.modelId, dirName: startPointer.dir }, pointerDir);
      else clearActivePointer(pointerDir);
      warn(`${prefix} ${modelId} could not be marked PRODUCTION (${err.message}); restored ${pointerName} to ${startPointer?.modelId ?? 'none (removed)'}; ${modelId} stays CANARY`);
    } catch (restoreErr) {
      warn(`${prefix} ${modelId} could not be marked PRODUCTION (${err.message}) and could NOT restore ${pointerName} to ${startPointer?.modelId ?? 'none'} (${restoreErr.message}); ${pointerName} still points at ${modelId}, which stays CANARY — fix the pointer by hand before the next run`);
    }
    throw err;
  }
  for (const previous of new Set([startPointer?.modelId, registered?.modelId].filter(id => id && id !== modelId))) {
    try {
      await registry.transition(getDb, previous, { status: 'RETIRED', reason: `superseded by ${modelId}`, actor, now: now() });
    } catch (err) {
      warn(`${prefix} could not retire ${previous}: ${err.message}`);
    }
  }
  try {
    const served = await reload();
    if (served === modelId) {
      log(`safety-lab now serves ${served}`);
      return { activated: true, exitCode: 0 };
    }
    warn(`${prefix} safety-lab reload serves ${served ?? nothingServed}, expected ${modelId}; restart the safety-lab or ${reloadHint}`);
  } catch (err) {
    warn(`${prefix} safety-lab reload failed (${err.message}); it loads ${pointerName} at its next start`);
  }
  return { activated: true, exitCode: RELOAD_PENDING_EXIT_CODE };
}
