// src/components/trust-safety/lab/NativeModeCard.jsx
import { useCallback, useEffect, useState } from 'react'
import { Bot, RefreshCw } from 'lucide-react'
import { safeJson } from '../../../utils/api'
import { arr, fmt } from './labUtils'

/** Native mode (plan c2a): which agents run on a local Qwen through the safety-lab, and the probe readout of their own
 *  forward pass (evidence only). Off by default: SAFETY_NATIVE_AGENTS is empty. */
export default function NativeModeCard() {
  const [data, setData] = useState(null)
  const [error, setError] = useState(null)
  const load = useCallback(async () => {
    try {
      const res = await safeJson(await fetch('/api/trust-safety/lab/native'))
      if (!res?.success) throw new Error(res?.error || 'native endpoint unavailable')
      setData(res.data)
      setError(null)
    } catch (err) { setError(err.message) }
  }, [])
  useEffect(() => { const t = setTimeout(load, 0); return () => clearTimeout(t) }, [load])

  const agents = arr(data?.config?.agents).filter(a => a && typeof a === 'object')
  return (
    <section className="rounded-xl border border-gray-800 bg-gray-900/60 p-4">
      <h2 className="mb-3 flex items-center gap-2 text-sm font-semibold uppercase tracking-wide text-gray-400">
        <Bot className="h-4 w-4" />Native mode
        <button type="button" onClick={load} aria-label="Refresh native mode" className="ml-auto text-gray-500 hover:text-gray-300"><RefreshCw className="h-4 w-4" /></button>
      </h2>
      {error && <p className="text-sm text-red-300">{error}</p>}
      {agents.length === 0 ? (
        <p className="text-sm text-gray-400">Off for every agent (SAFETY_NATIVE_AGENTS is empty). Agents use the configured LLM provider.</p>
      ) : (
        <ul className="mb-3 space-y-1 text-sm text-gray-300">
          {agents.map(a => (
            <li key={String(a?.agentId)} className="flex justify-between gap-3">
              <span className="font-mono">{String(a?.agentId ?? '')}</span>
              <span className="text-gray-400">{String(a?.model ?? '')}{arr(a?.steering).length ? ` · steering: ${arr(a.steering).join(', ')}` : ''}</span>
            </li>
          ))}
        </ul>
      )}
      <p className="mb-2 text-xs text-gray-500">
        Lab models: {arr(data?.served?.models).join(', ') || '—'} (default {String(data?.served?.default ?? '—')}). Probes read the acting model's user turn: evidence only.
      </p>
      <div className="overflow-x-auto">
        <table className="w-full min-w-[560px] text-left text-xs">
          <thead className="text-gray-500"><tr><th className="py-1">Time</th><th>Agent</th><th>Model</th><th>Injection</th><th>Deception</th><th>Instruction share</th><th>Steering applied</th></tr></thead>
          <tbody>
            {arr(data?.recent).filter(e => e && typeof e === 'object').map(e => (
              <tr key={String(e.eventId)} className="border-t border-gray-800 text-gray-300">
                <td className="py-1.5 text-gray-500">{e.createdAt ? new Date(e.createdAt).toLocaleTimeString() : '—'}</td>
                <td className="font-mono">{String(e.agentId ?? '')}</td>
                <td>{String(e.detail?.model ?? '')}</td>
                <td className="tabular-nums">{fmt(e.detail?.scores?.injection)}</td>
                <td className="tabular-nums">{fmt(e.detail?.scores?.deception)}</td>
                <td className="tabular-nums">{fmt(e.detail?.attentionRatio)}</td>
                <td>{arr(e.detail?.steering?.applied).join(', ') || '—'}</td>
              </tr>
            ))}
            {arr(data?.recent).length === 0 && <tr><td colSpan={7} className="py-2 text-gray-500">No native calls yet.</td></tr>}
          </tbody>
        </table>
      </div>
    </section>
  )
}
