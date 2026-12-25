// src/components/kya/farms/FarmGraph.jsx — a farm drawn from its counts by kind (plan K3 Task 8a): operator, agents,
// principals, and what the principals share. No node is named; at most DOTS are drawn per kind and the number says how many
// there are.
import { NODE_KINDS, nodeText } from '../kyaFormat'

const DOTS = 12
const COLOUR = { operator: 'bg-rose-400', agents: 'bg-indigo-400', principals: 'bg-sky-400', instrument: 'bg-amber-400', device: 'bg-emerald-400', destination: 'bg-fuchsia-400' }
const COLUMNS = [['operator'], ['agents'], ['principals'], ['instrument', 'device', 'destination']]

function Kind({ kind, label, n }) {
  return (
    <div className="space-y-1">
      <div className="flex max-w-32 flex-wrap gap-1">{Array.from({ length: Math.min(n, DOTS) }, (_, i) => <span key={i} className={`h-3 w-3 rounded-full ${COLOUR[kind]}`} />)}{n > DOTS && <span className="text-gray-500">+{n - DOTS}</span>}</div>
      <div className="text-gray-400"><span className="tabular-nums text-white">{n}</span> {label}</div>
    </div>
  )
}

export default function FarmGraph({ nodes }) {
  const labels = Object.fromEntries(NODE_KINDS.map(([key, one, many]) => [key, (n) => (n === 1 ? one : many ?? `${one}s`)]))
  return (
    <div role="img" aria-label={nodeText(nodes)} className="flex flex-wrap items-center gap-3 rounded-lg bg-gray-900/60 p-3 text-xs">
      {COLUMNS.map((kinds, i) => (
        <div key={kinds[0]} className="flex items-center gap-3">
          {i > 0 && <span aria-hidden="true" className="h-px w-6 bg-gray-600" />}
          <div className="space-y-2">{kinds.map(kind => <Kind key={kind} kind={kind} n={nodes?.[kind] ?? 0} label={labels[kind](nodes?.[kind] ?? 0)} />)}</div>
        </div>
      ))}
    </div>
  )
}
