// src/components/trust-safety/lab/SaeBrowserCard.jsx
import { useCallback, useEffect, useState } from 'react'
import { Search, Sparkles } from 'lucide-react'
import { safeJson } from '../../../utils/api'
import { arr, fmt } from './labUtils'


/** SAE feature browser (spec §10 Safety Lab): the active self-trained SAE's live features, their auto-interp labels and
 *  top-activating training contexts (« » marks the activating token). Labels and contexts render as text. */
export default function SaeBrowserCard() {
  const [info, setInfo] = useState(null)
  const [q, setQ] = useState('')
  const [page, setPage] = useState(null)
  const [selected, setSelected] = useState(null)
  const [error, setError] = useState(null)

  const search = useCallback(async (query) => {
    try {
      const res = await safeJson(await fetch(`/api/trust-safety/lab/sae/features?${new URLSearchParams({ q: query, limit: '50' })}`))
      if (!res?.success) throw new Error(res?.error || 'no SAE served')
      setPage(res.data)
      setError(null)
    } catch (err) { setError(err.message); setPage(null) }
  }, [])
  useEffect(() => {
    const t = setTimeout(async () => {
      try {
        const res = await safeJson(await fetch('/api/trust-safety/lab/sae'))
        if (res?.success) setInfo(res.data)
      } catch { /* the list below reports the error */ }
      search('')
    }, 0)
    return () => clearTimeout(t)
  }, [search])
  const open = async (id) => {
    try {
      const res = await safeJson(await fetch(`/api/trust-safety/lab/sae/features/${encodeURIComponent(String(id))}`))
      if (!res?.success) throw new Error(res?.error || 'feature unavailable')
      setSelected(res.data)
    } catch (err) { setError(err.message) }
  }

  const served = info?.served
  return (
    <section className="rounded-xl border border-gray-800 bg-gray-900/60 p-4">
      <h2 className="mb-3 flex items-center gap-2 text-sm font-semibold uppercase tracking-wide text-gray-400"><Sparkles className="h-4 w-4" />SAE feature browser</h2>
      <p className="mb-3 text-xs text-gray-500">
        {served?.modelId ? `${String(served.modelId)} · layer ${String(served.layer ?? '—')} · ${String(served.dSae ?? '—')} latents (top-${String(served.k ?? '—')}) · ${String(served.labelledFeatures ?? 0)} labelled · FVU ${fmt(served.metrics?.fvu, 3)}` : 'No SAE served — npm run safety:sae:train -- --promote'}
        . Features are evidence only; they never change a score.
      </p>
      <form onSubmit={(e) => { e.preventDefault(); search(q) }} className="mb-3 flex gap-2">
        <input value={q} onChange={(e) => setQ(e.target.value)} maxLength={80} placeholder="Search labels or a feature id…" aria-label="Search SAE features"
          className="w-full rounded-lg border border-gray-700 bg-gray-950 px-3 py-1.5 text-sm text-gray-100" />
        <button className="rounded-lg bg-sky-600 px-3 py-1.5 text-sm text-white hover:bg-sky-500" aria-label="Search"><Search className="h-4 w-4" /></button>
      </form>
      {error && <p className="mb-2 text-sm text-red-300">{error}</p>}
      <div className="grid gap-4 lg:grid-cols-2">
        <ul className="max-h-80 space-y-1 overflow-y-auto text-xs">
          {arr(page?.features).filter(f => f && typeof f === 'object').map(f => (
            <li key={String(f.id)}>
              <button type="button" onClick={() => open(f.id)} className={`flex w-full justify-between gap-3 rounded px-2 py-1 text-left hover:bg-gray-800 ${selected?.id === f.id ? 'bg-gray-800' : ''}`}>
                <span className="font-mono text-gray-500">#{String(f.id)}</span>
                <span className="flex-1 truncate text-gray-200">{f.label ? String(f.label) : <span className="text-gray-500">unlabelled</span>}</span>
                <span className="tabular-nums text-gray-500">{fmt(f.frequency, 5)}</span>
              </button>
            </li>
          ))}
          {page && arr(page.features).length === 0 && <li className="text-gray-500">No feature matches.</li>}
        </ul>
        <div className="text-xs">
          {!selected ? <p className="text-gray-500">Select a feature to see where it fires.</p> : (
            <div className="space-y-2">
              <p className="text-sm text-gray-100">#{String(selected.id)} · {selected.label ? String(selected.label) : 'unlabelled'}{typeof selected.confidence === 'number' ? ` (confidence ${fmt(selected.confidence, 2)})` : ''}</p>
              <p className="text-gray-500">fires on {fmt(selected.frequency, 5)} of tokens · max activation {fmt(selected.maxActivation, 3)}</p>
              <ul className="space-y-1">
                {arr(selected.examples).map((e, i) => (
                  <li key={i} className="rounded bg-gray-950 p-2 font-mono text-gray-300 break-words whitespace-pre-wrap">{String(e?.text ?? '')} <span className="text-gray-500">({fmt(e?.activation, 3)})</span></li>
                ))}
              </ul>
            </div>
          )}
        </div>
      </div>
    </section>
  )
}
