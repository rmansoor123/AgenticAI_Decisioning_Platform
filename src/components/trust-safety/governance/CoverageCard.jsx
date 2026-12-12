// src/components/trust-safety/governance/CoverageCard.jsx
import { useEffect, useState } from 'react'
import { ListChecks } from 'lucide-react'
import { govRequest, STATUS_CLASS } from './govApi'
import { arr, obj } from '../lab/labUtils'

/** Framework coverage matrix (spec §8): every framework item with the policies/controls covering it; gaps highlighted. */
export default function CoverageCard() {
  const [data, setData] = useState(null)
  const [error, setError] = useState(null)
  const [key, setKey] = useState('owasp_llm_2025')
  const [gapsOnly, setGapsOnly] = useState(false)
  useEffect(() => {
    let live = true
    govRequest('/coverage').then(d => { if (live) setData(d) }).catch(e => { if (live) setError(e.message) })
    return () => { live = false }
  }, [])
  const frameworks = arr(data?.frameworks)
  const fw = frameworks.find(f => f.key === key) || frameworks[0]
  const items = arr(fw?.items).filter(i => !gapsOnly || i.status !== 'covered')
  const source = obj(fw?.source)
  return (
    <section id="coverage" className="rounded-xl border border-gray-800 bg-gray-900/60 p-4">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <h2 className="flex items-center gap-2 text-sm font-semibold uppercase tracking-wide text-gray-400"><ListChecks className="h-4 w-4" />Framework coverage</h2>
        <label className="flex items-center gap-2 text-xs text-gray-400"><input type="checkbox" checked={gapsOnly} onChange={e => setGapsOnly(e.target.checked)} />Gaps and partial only</label>
      </div>
      {error && <p className="text-sm text-red-300">{error}</p>}
      <div className="mb-3 flex flex-wrap gap-2">
        {frameworks.map(f => (
          <button key={f.key} type="button" onClick={() => setKey(f.key)}
            className={`rounded-lg border px-2.5 py-1 text-xs ${fw?.key === f.key ? 'border-sky-500 bg-sky-500/10 text-sky-200' : 'border-gray-700 text-gray-300 hover:border-gray-500'}`}>
            {String(f.name)} <span className="text-gray-500">· {f.counts?.covered ?? 0}/{f.counts?.total ?? 0} covered, {f.counts?.gap ?? 0} gaps</span>
          </button>
        ))}
      </div>
      {fw && (
        <p className="mb-2 text-[11px] text-gray-500">
          Version {String(fw.version)} · {String(fw.scope)} · source: {source.url ? <span className="break-all text-gray-400">{String(source.url)}</span> : String(source.note || '—')}
          {source.sha256 ? <> · sha256 {String(source.sha256).slice(0, 12)}…</> : null}
        </p>
      )}
      {fw && arr(fw.items).some(i => i.verification === 'unverified') && (
        <p className="mb-2 rounded border border-red-500/30 bg-red-500/5 p-2 text-[11px] text-red-200">Items labelled "unverified" were not checked against the primary source text; treat their id and title as provisional.</p>
      )}
      {fw && (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[760px] text-left text-xs">
            <thead className="text-gray-500"><tr><th className="py-1">ID</th><th>Title</th><th>Status</th><th>Covered by</th><th>ID check</th></tr></thead>
            <tbody>
              {items.map(i => (
                <tr key={String(i.id)} className="border-t border-gray-800 align-top text-gray-300">
                  <td className="py-1.5 font-mono text-gray-200">{String(i.id)}</td>
                  <td className="max-w-md pr-2">{String(i.title)}</td>
                  <td><span className={`rounded px-1.5 py-0.5 text-[10px] ${STATUS_CLASS[i.status] || ''}`}>{String(i.status)}</span></td>
                  <td>{arr(i.coveredBy).length === 0 ? <span className="text-gray-600">—</span> : arr(i.coveredBy).map(c => (
                    <div key={`${c.kind}:${c.id}`} title={String(c.note || '')}><span className="font-mono text-gray-200">{String(c.id)}</span> <span className="text-gray-500">({String(c.level)})</span></div>
                  ))}</td>
                  <td><span className={`rounded px-1.5 py-0.5 text-[10px] ${STATUS_CLASS[i.verification] || ''}`}>{String(i.verification)}</span></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {arr(data?.errors).length > 0 && (
        <div className="mt-3 rounded-lg border border-red-500/30 bg-red-500/5 p-2 text-xs text-red-200">
          <div className="font-semibold">Mapping errors (a policy or control without a mapping, or an id not in the catalogue)</div>
          {arr(data.errors).map((e, n) => <div key={n}>{String(e.kind)}: {String(e.subject?.id ?? '')} {e.id ? `→ ${String(e.framework)} ${String(e.id)}` : ''}</div>)}
        </div>
      )}
      {arr(data?.notes).length > 0 && <ul className="mt-3 list-disc space-y-1 pl-5 text-[11px] text-gray-500">{arr(data.notes).map((n, k) => <li key={k}>{String(n)}</li>)}</ul>}
    </section>
  )
}
