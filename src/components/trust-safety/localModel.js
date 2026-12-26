/** Installed layers that a local, not calibrated model answers for now, or that cannot answer: from `layerStatus` of
 *  GET /api/trust-safety/status. */
export function localLayers(layerStatus) {
  return (Array.isArray(layerStatus) ? layerStatus : [])
    .filter(l => l?.installed && /^(local model, not calibrated|not available:)/.test(l.reason ?? ''))
    .map(l => ({ name: l.name, note: l.reason }))
}
