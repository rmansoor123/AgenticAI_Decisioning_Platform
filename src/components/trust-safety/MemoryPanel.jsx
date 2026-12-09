// src/components/trust-safety/MemoryPanel.jsx
import { useCallback, useEffect, useState } from 'react'
import { MemoryStick, RefreshCw } from 'lucide-react'
import { safeJson } from '../../utils/api'

const gb = (b) => (typeof b === 'number' && Number.isFinite(b) ? `${(b / 1024 ** 3).toFixed(2)} GB` : '—')
const arr = (v) => (Array.isArray(v) ? v : [])

/** safety-lab and Ollama footprints (spec §6.5) from GET /api/trust-safety/lab/memory. Polls every 15 s. */
export default function MemoryPanel({ compact = false }) {
  const [data, setData] = useState(null)
  const [error, setError] = useState(null)
  const load = useCallback(async () => {
    try {
      const res = await safeJson(await fetch('/api/trust-safety/lab/memory'))
      if (!res?.success) throw new Error(res?.error || res?.data?.error || 'memory endpoint unavailable')
      setData(res.data)
      setError(null)
    } catch (err) { setError(err.message) }
  }, [])
  useEffect(() => {
    const first = setTimeout(load, 0)
    const t = setInterval(load, 15000)
    return () => { clearTimeout(first); clearInterval(t) }
  }, [load])

  const lab = data?.safetyLab
  const ollama = data?.ollama
  const total = lab?.memory?.totalBytes
  const available = lab?.memory?.availableBytes
  const rows = [
    ...arr(lab?.models).filter(m => m && m.loaded).map(m => ({ key: `lab:${m.name}`, owner: 'safety-lab', name: m.name, bytes: m.sizeBytes, note: m.large ? 'large' : m.kind })),
    ...arr(ollama?.models).filter(m => m && typeof m === 'object').map(m => ({ key: `ollama:${m.name}`, owner: 'Ollama', name: m.name, bytes: m.sizeVramBytes || m.sizeBytes, note: m.quantization || '' }))
  ]
  return (
    <div className="rounded-xl border border-gray-800 bg-gray-900/60 p-4">
      <h2 className="mb-3 flex items-center gap-2 text-sm font-semibold uppercase tracking-wide text-gray-400">
        <MemoryStick className="h-4 w-4" />Model memory
        <button type="button" onClick={load} className="ml-auto text-gray-500 hover:text-gray-300" aria-label="Refresh memory"><RefreshCw className="h-4 w-4" /></button>
      </h2>
      {error && <p className="mb-2 text-sm text-red-300">{error}</p>}
      {data && (
        <>
          <dl className="grid grid-cols-2 gap-3 text-sm sm:grid-cols-4">
            <div><dt className="text-gray-500">Free (host)</dt><dd className="tabular-nums text-gray-100">{gb(available)} of {gb(total)}</dd></div>
            <div><dt className="text-gray-500">safety-lab resident</dt><dd className="tabular-nums text-gray-100">{lab?.reachable ? gb(lab.residentBytes) : 'unreachable'}</dd></div>
            <div><dt className="text-gray-500">MPS allocated</dt><dd className="tabular-nums text-gray-100">{gb(lab?.memory?.mps?.allocatedBytes)}{lab?.mpsMemoryFraction ? ` · cap ${Math.round(lab.mpsMemoryFraction * 100)}%` : ''}</dd></div>
            <div><dt className="text-gray-500">Ollama resident</dt><dd className="tabular-nums text-gray-100">{ollama?.reachable ? gb(ollama.residentBytes) : 'unreachable'}</dd></div>
          </dl>
          {!compact && (
            <table className="mt-3 w-full text-left text-xs">
              <thead className="text-gray-500"><tr><th className="py-1">Owner</th><th>Model</th><th>Resident</th><th>Note</th></tr></thead>
              <tbody>
                {rows.map(r => (
                  <tr key={r.key} className="border-t border-gray-800 text-gray-300">
                    <td className="py-1.5">{r.owner}</td><td className="font-mono">{r.name}</td><td className="tabular-nums">{gb(r.bytes)}</td><td className="text-gray-500">{r.note}</td>
                  </tr>
                ))}
                {rows.length === 0 && <tr><td colSpan={4} className="py-2 text-gray-500">No model is resident.</td></tr>}
              </tbody>
            </table>
          )}
        </>
      )}
    </div>
  )
}
