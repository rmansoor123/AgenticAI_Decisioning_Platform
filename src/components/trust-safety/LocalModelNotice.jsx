import { Cpu } from 'lucide-react'
import { localLayers } from './localModel'

/** Shown only while a local model answers in place of the calibrated one. */
export default function LocalModelNotice({ layerStatus }) {
  const layers = localLayers(layerStatus)
  if (!layers.length) return null
  return (
    <div className="flex items-start gap-2 rounded-xl border border-amber-500/40 bg-amber-500/10 p-4 text-sm text-amber-100">
      <Cpu className="mt-0.5 h-4 w-4 shrink-0" />
      <div>
        <p className="font-medium">OpenAI does not answer some safety layers now. The thresholds were not calibrated for the local model.</p>
        <p className="mt-1 text-xs text-amber-200/80">Local answers take longer. A decision that has to wait too long goes to a human when its policy fails closed.</p>
        <ul className="mt-2 space-y-0.5 text-xs">
          {layers.map(l => <li key={l.name}><span className="font-mono">{l.name}</span>: {l.note}</li>)}
        </ul>
      </div>
    </div>
  )
}
