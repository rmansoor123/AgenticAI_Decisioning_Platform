// src/components/trust-safety/SafetyLabCard.jsx
import { Cpu } from 'lucide-react'

const gb = (b) => (typeof b === 'number' ? `${(b / 1024 ** 3).toFixed(1)} GB` : '—')
const mb = (b) => (typeof b === 'number' ? `${Math.round(b / 1024 ** 2)} MB` : '—')
const arr = (v) => (Array.isArray(v) ? v : [])

function Row({ label, children }) {
  return (
    <div className="flex justify-between gap-3">
      <dt className="text-gray-400">{label}</dt>
      <dd className="truncate text-right tabular-nums text-gray-100">{children}</dd>
    </div>
  )
}

/** Safety-lab status from GET /api/trust-safety/status (data.safetyLab). The full Safety Lab page is phase c. */
export default function SafetyLabCard({ lab }) {
  if (!lab) return null
  const stale = [...arr(lab.staleness?.changed), ...arr(lab.staleness?.untrained)]
  return (
    <div className="rounded-xl border border-gray-800 bg-gray-900/60 p-4">
      <h2 className="mb-3 flex items-center gap-2 text-sm font-semibold uppercase tracking-wide text-gray-400">
        <Cpu className="h-4 w-4" />Safety lab
        <span className={`ml-auto h-2 w-2 rounded-full ${lab.reachable ? 'bg-emerald-400' : 'bg-red-400'}`} title={lab.reachable ? 'reachable' : 'unreachable'} />
      </h2>
      {!lab.reachable ? (
        <p className="text-sm text-gray-400">Unreachable — classifier and NLI are degraded. <span className="text-gray-500">{lab.error}</span></p>
      ) : (
        <>
          <dl className="space-y-2 text-sm">
            <Row label="Active classifier">{lab.classifier?.modelId ?? 'none (no_model)'}</Row>
            <Row label="Device">{lab.device}{lab.mpsMemoryFraction ? ` · MPS cap ${Math.round(lab.mpsMemoryFraction * 100)}%` : ''}</Row>
            <Row label="Free memory">{gb(lab.memory?.availableBytes)} of {gb(lab.memory?.totalBytes)}</Row>
            <Row label="MPS allocated">{mb(lab.memory?.mps?.allocatedBytes)}</Row>
            <Row label="Stale labels"><span title={stale.join(', ')} className={stale.length ? 'text-amber-300' : ''}>{stale.length}</span></Row>
          </dl>
          <ul className="mt-3 space-y-1 border-t border-gray-800 pt-3 text-xs">
            {arr(lab.models).filter(m => m && typeof m === 'object').map(m => (
              <li key={m.name} className="flex justify-between text-gray-300">
                <span className="font-mono">{m.name}</span>
                <span className={m.loaded ? 'text-emerald-300' : 'text-gray-500'}>{m.loaded ? `loaded · ${mb(m.sizeBytes)}` : 'unloaded'}</span>
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  )
}
