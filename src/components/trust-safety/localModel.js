const ANSWERED = /^local model, not calibrated \((.*)\)$/
const MISSING = /^not available: (.*)$/

/** From `layerStatus` of GET /api/trust-safety/status: the installed layers that a local, not calibrated model answers, and those that
 *  do not answer. `note` is the rest of the status text: the model and the reason. */
export function localLayers(layerStatus) {
  const pick = (pattern) => (Array.isArray(layerStatus) ? layerStatus : [])
    .map(l => ({ name: l?.name, note: l?.installed ? pattern.exec(l.reason ?? '')?.[1] : undefined }))
    .filter(l => l.note !== undefined)
  return { answered: pick(ANSWERED), missing: pick(MISSING) }
}
