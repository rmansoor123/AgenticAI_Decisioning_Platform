import { Cpu } from 'lucide-react'
import { localLayers } from './localModel'

function Layers({ layers }) {
  return (
    <ul className="mt-2 space-y-0.5 text-xs">
      {layers.map(l => <li key={l.name}><span className="font-mono">{l.name}</span>: {l.note}</li>)}
    </ul>
  )
}

/** Shown only while a local, not calibrated model answers safety layers, or a layer that needs one does not answer. */
export default function LocalModelNotice({ layerStatus }) {
  const { answered, missing } = localLayers(layerStatus)
  if (!answered.length && !missing.length) return null
  return (
    <div className="flex items-start gap-2 rounded-xl border border-amber-500/40 bg-amber-500/10 p-4 text-sm text-amber-100">
      <Cpu className="mt-0.5 h-4 w-4 shrink-0" />
      <div className="space-y-3">
        {answered.length > 0 && (
          <div>
            <p className="font-medium">A local model answers some safety layers. The thresholds were not calibrated for it.</p>
            <p className="mt-1 text-xs text-amber-200/80">Local answers take longer. A decision that has to wait too long goes to a human when its policy fails closed.</p>
            <Layers layers={answered} />
          </div>
        )}
        {missing.length > 0 && (
          <div>
            <p className="font-medium">These safety layers do not answer now.</p>
            <Layers layers={missing} />
          </div>
        )}
      </div>
    </div>
  )
}
