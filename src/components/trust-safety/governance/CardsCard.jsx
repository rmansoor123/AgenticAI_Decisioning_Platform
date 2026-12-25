// src/components/trust-safety/governance/CardsCard.jsx
import { useEffect, useState } from 'react'
import { FileText } from 'lucide-react'
import { govRequest, hasAdminToken } from './govApi'
import { arr, obj } from '../lab/labUtils'

function Block({ label, value }) {
  if (value === null || value === undefined) return null
  return (
    <div className="mt-2">
      <div className="text-[10px] uppercase tracking-wide text-gray-500">{label}</div>
      {typeof value === 'object'
        ? <pre className="mt-1 max-h-56 overflow-auto rounded bg-gray-950 p-2 text-[11px] text-gray-300">{JSON.stringify(value, null, 2)}</pre>
        : <p className="text-xs text-gray-300">{String(value)}</p>}
    </div>
  )
}

/** Policy cards and model cards (spec §8), generated on request from the registries; missing pieces are listed. */
export default function CardsCard() {
  const [data, setData] = useState(null)
  const [error, setError] = useState(null)
  const [selected, setSelected] = useState(null)
  useEffect(() => {
    let live = true
    govRequest('/cards', { admin: hasAdminToken() }).then(d => { if (live) setData(d) }).catch(e => { if (live) setError(e.message) })
    return () => { live = false }
  }, [])
  const policies = arr(data?.policies)
  const models = arr(obj(data?.models).cards)
  const card = selected
  return (
    <section id="cards" className="rounded-xl border border-gray-800 bg-gray-900/60 p-4">
      <h2 className="mb-3 flex items-center gap-2 text-sm font-semibold uppercase tracking-wide text-gray-400"><FileText className="h-4 w-4" />Policy and model cards</h2>
      {error && <p className="text-sm text-red-300">{error}</p>}
      <div className="grid gap-4 lg:grid-cols-3">
        <div className="space-y-1 lg:col-span-1">
          <div className="text-[10px] uppercase tracking-wide text-gray-500">Policies ({policies.length})</div>
          {policies.map(p => <button key={String(p.policyId)} type="button" onClick={() => setSelected(p)} className="block w-full truncate rounded px-2 py-1 text-left text-xs text-gray-300 hover:bg-gray-800">{String(p.policyId)} <span className="text-gray-500">· {String(p.mode)}</span></button>)}
          <div className="mt-3 text-[10px] uppercase tracking-wide text-gray-500">Models ({models.length})</div>
          {models.map(m => <button key={`${m.kind}:${m.modelId}:${m.reportId ?? ''}`} type="button" onClick={() => setSelected(m)} className="block w-full truncate rounded px-2 py-1 text-left text-xs text-gray-300 hover:bg-gray-800">{String(m.kind)} · {String(m.modelId)} <span className="text-gray-500">· {String(m.status)}</span></button>)}
          {arr(obj(data?.models).unavailable).map(u => <div key={String(u.kind)} className="px-2 text-[11px] text-amber-300">{String(u.kind)}: {String(u.reason)}</div>)}
        </div>
        <div className="rounded-lg border border-gray-800 p-3 lg:col-span-2">
          {!card && <p className="text-xs text-gray-500">Select a card.</p>}
          {card && (
            <>
              <div className="text-sm font-semibold text-gray-100">{String(card.name ?? card.policyId ?? card.modelId)}</div>
              <div className="text-[11px] text-gray-500">{card.kind === 'policy' ? `${String(card.policyId)} · v${card.version} · ${String(card.mode)} · ${String(card.category)} · ${String(card.severity)}` : `${String(card.kind)} · ${String(card.modelId)} · ${String(card.status)}`}</div>
              {arr(card.missing).length > 0 && <div className="mt-1 text-[11px] text-amber-300">Missing: {arr(card.missing).join(', ')}</div>}
              <Block label="Purpose" value={card.purpose} />
              <Block label="Data" value={card.kind === 'policy' ? { scope: card.scope, layers: card.layers, thresholds: card.thresholds, failMode: card.failMode } : card.data} />
              <Block label="Metrics" value={card.metrics} />
              {card.kind === 'policy' && <Block label="Latest golden evaluation" value={card.evaluation} />}
              {card.kind === 'policy' && arr(card.fairness?.alerts).length > 0 && <Block label="Fairness alerts naming this policy (for human review)" value={card.fairness.alerts} />}
              {card.kind === 'policy' && <Block label="Framework coverage" value={arr(card.coverage).map(c => `${c.framework} ${c.id} (${c.level})`).join(', ') || null} />}
              {card.kind !== 'policy' && <Block label={card.kind === 'kya_rules' ? 'Rules, in the order they are read' : 'Details (model_card.json)'} value={card.details} />}
              <div className="mt-2">
                <div className="text-[10px] uppercase tracking-wide text-gray-500">Limitations</div>
                <ul className="list-disc pl-5 text-xs text-gray-300">{arr(card.limitations).map((l, k) => <li key={k}>{String(l)}</li>)}</ul>
              </div>
              {arr(card.notes).length > 0 && (
                <div className="mt-2">
                  <div className="text-[10px] uppercase tracking-wide text-gray-500">Notes</div>
                  <ul className="list-disc pl-5 text-xs text-gray-300">{arr(card.notes).map((l, k) => <li key={k}>{String(l)}</li>)}</ul>
                </div>
              )}
              {card.kind === 'policy' && card.constitution && <Block label="Constitution" value={card.constitution} />}
            </>
          )}
        </div>
      </div>
    </section>
  )
}
