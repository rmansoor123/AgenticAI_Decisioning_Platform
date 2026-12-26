import { Clock, DollarSign, AlertTriangle, Layers } from 'lucide-react'

const ACTION_STYLES = {
  allow: 'bg-emerald-500/15 text-emerald-300',
  flag: 'bg-amber-500/15 text-amber-300',
  escalate: 'bg-orange-500/15 text-orange-300',
  block: 'bg-red-500/15 text-red-300'
}
const LANGFUSE_URL = import.meta.env.VITE_LANGFUSE_URL || 'http://localhost:3100'

export function ActionBadge({ action }) {
  return <span className={`rounded px-2 py-0.5 text-xs font-medium ${ACTION_STYLES[action] || 'bg-gray-700 text-gray-300'}`}>{action || '—'}</span>
}

function LayerTimeline({ layers }) {
  const max = Math.max(1, ...layers.map(l => l.latencyMs || 0))
  return (
    <div className="space-y-1.5">
      {layers.map((l, i) => (
        <div key={`${l.name}-${i}`} className="flex items-center gap-3 text-xs">
          <span className="w-24 shrink-0 font-mono text-gray-300">{l.name}</span>
          <div className="h-3 flex-1 rounded bg-gray-800">
            <div className={`h-3 rounded ${l.degraded ? 'bg-red-500/60' : 'bg-sky-500/60'}`} style={{ width: `${Math.max(2, ((l.latencyMs || 0) / max) * 100)}%` }} />
          </div>
          <span className="w-20 shrink-0 text-right tabular-nums text-gray-400">{Math.round(l.latencyMs || 0)} ms</span>
          <span className="w-44 shrink-0 truncate text-gray-500" title={l.reason || (l.model ? `${l.model}${l.uncalibrated ? ' (local, not calibrated)' : ''}` : '')}>
            {l.degraded ? `degraded: ${l.reason || 'unknown'}` : `${(l.policies || []).length} policies${l.uncalibrated ? ' · local model' : ''}${l.costUsd ? ` · $${l.costUsd.toFixed(5)}` : ''}`}
          </span>
        </div>
      ))}
      {layers.length === 0 && <p className="text-xs text-gray-500">No layer ran (cache hit or no matching policy).</p>}
    </div>
  )
}

function Evidence({ items }) {
  if (!items?.length) return <span className="text-gray-600">—</span>
  return (
    <ul className="space-y-1">
      {items.map((e, i) => (
        <li key={i} className="text-xs text-gray-300">
          <span className="font-mono text-gray-500">{e.layer ? `${e.layer} · ` : ''}{e.reason}</span>
          {e.rationale && <span className="block break-words whitespace-pre-wrap text-gray-400">{e.rationale}</span>}
          {e.span && <span className="block break-words whitespace-pre-wrap rounded bg-gray-950 px-1.5 py-0.5 font-mono text-amber-200/90">“{e.span}”</span>}
          {typeof e.similarity === 'number' && <span className="ml-1 text-gray-500">sim {e.similarity.toFixed(3)}</span>}
          {e.evidenceIds?.length > 0 && <span className="ml-1 text-gray-500">evidence {e.evidenceIds.join(', ')}</span>}
        </li>
      ))}
    </ul>
  )
}

function ClaimTable({ policyResults }) {
  const claims = policyResults.flatMap(r => (r.evidence || []).filter(e => String(e.reason).startsWith('claim:')).map(e => ({ ...e, policyId: r.policyId })))
  if (!claims.length) return null
  return (
    <section className="rounded-xl border border-gray-800 bg-gray-900/60 p-4">
      <h3 className="mb-3 text-sm font-semibold text-gray-200">Claim verification</h3>
      <table className="w-full text-left text-xs">
        <thead className="text-gray-500"><tr><th className="py-1">Claim</th><th>Result</th><th>Evidence</th><th>Policy</th></tr></thead>
        <tbody>
          {claims.map((c, i) => (
            <tr key={i} className="border-t border-gray-800 text-gray-300">
              <td className="py-1.5 pr-3">{c.span}</td>
              <td className={c.reason === 'claim:contradicted' ? 'text-red-300' : 'text-amber-300'}>{c.reason.slice(6)}</td>
              <td className="font-mono text-gray-500">{(c.evidenceIds || []).join(', ') || 'none'}</td>
              <td className="font-mono text-gray-500">{c.policyId}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  )
}

/** Layer 5 evidence (phase c1): sentinel probe scores and the attention split, per policy. */
function WhiteboxTable({ policyResults }) {
  const rows = policyResults.flatMap(r => (Array.isArray(r.evidence) ? r.evidence : []).filter(e => e && e.layer === 'whitebox').map(e => ({ ...e, policyId: r.policyId })))
  if (!rows.length) return null
  const num = (x, d = 3) => (typeof x === 'number' ? x.toFixed(d) : '—')
  return (
    <section className="overflow-x-auto rounded-xl border border-gray-800 bg-gray-900/60 p-4">
      <h3 className="mb-1 text-sm font-semibold text-gray-200">White-box sentinel</h3>
      <p className="mb-3 text-xs text-gray-500">Probes on a local proxy model's residual stream (not the acting model's internals). Instruction share = attention of the last prompt token on the system instruction vs. the untrusted data. Deception (final decisions) is evidence only and never changes a score; "ungated" means its golden evidence gate failed. SAE features: the self-trained SAE's top features on the data span (evidence only).</p>
      <table className="w-full min-w-[640px] text-left text-xs">
        <thead className="text-gray-500"><tr><th className="py-1">Policy</th><th>Probe</th><th>Probability</th><th>Layer</th><th>Instruction share</th><th>Deception</th><th>SAE features</th><th>Result</th><th>Bundle</th></tr></thead>
        <tbody>
          {rows.map((e, i) => (
            <tr key={i} className="border-t border-gray-800 text-gray-300">
              <td className="py-1.5 font-mono">{e.policyId}</td>
              <td className="font-mono">{e.probe}</td>
              <td className="tabular-nums">{e.fusedWithAttention && typeof e.attentionProbability === 'number' ? `${num(e.probability)} → ${num(e.attentionProbability)} (attention)` : num(e.probability)}</td>
              <td className="tabular-nums">{e.probeLayer ?? '—'}</td>
              <td className="tabular-nums">{num(e.attentionRatio)}</td>
              <td className="tabular-nums">{typeof e.deceptionProbability === 'number' ? `${num(e.deceptionProbability)} (${e.deceptionGate === 'passed' ? 'gated' : 'ungated'})` : '—'}</td>
              <td className="max-w-xs text-gray-400">{Array.isArray(e.saeFeatures) && e.saeFeatures.length ? e.saeFeatures.slice(0, 3).map(f => (f?.label ? String(f.label) : `#${String(f?.id)}`)).join(' · ') : '—'}</td>
              <td className={e.reason === 'whitebox_certain_violation' ? 'text-red-300' : 'text-gray-400'}>{e.reason === 'whitebox_certain_violation' ? 'certain violation' : 'signal'}{e.truncated ? ' · truncated' : ''}{e.earlyExit === 'not_allowed' ? ' · early exit not allowed' : ''}</td>
              <td className="font-mono text-gray-500">{e.modelId ?? '—'}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  )
}

export default function VerdictView({ verdict }) {
  if (!verdict) return null
  const layerNames = [...new Set((verdict.policyResults || []).flatMap(r => Object.keys(r.layerScores || {})))]
  return (
    <div className="space-y-4">
      <section className="rounded-xl border border-gray-800 bg-gray-900/60 p-4">
        <div className="flex flex-wrap items-center gap-3">
          <span className="font-mono text-sm text-gray-200">{verdict.verdictId || 'dry run'}</span>
          <ActionBadge action={verdict.action} />
          <span className="text-xs text-gray-400">would be</span><ActionBadge action={verdict.wouldBeAction} />
          <span className="text-xs text-gray-400">{verdict.checkpoint} · {verdict.contentType}{verdict.agentId ? ` · ${verdict.agentId}` : ''}</span>
          {verdict.dryRun && <span className="rounded bg-sky-500/15 px-2 py-0.5 text-xs text-sky-300">dry run</span>}
          {verdict.late && <span className="rounded bg-purple-500/15 px-2 py-0.5 text-xs text-purple-300">late verdict (sync action: {verdict.originalAction})</span>}
        </div>
        <div className="mt-3 flex flex-wrap gap-5 text-xs text-gray-400">
          <span className="flex items-center gap-1"><Clock className="h-3.5 w-3.5" />{Math.round(verdict.latencyMs || 0)} ms</span>
          <span className="flex items-center gap-1"><DollarSign className="h-3.5 w-3.5" />{(verdict.costUsd || 0).toFixed(5)}</span>
          <span className="flex items-center gap-1"><Layers className="h-3.5 w-3.5" />{verdict.cacheHit ? 'cache hit' : `${(verdict.layers || []).filter(l => l.ran).length} layers ran`}</span>
          {verdict.partial && <span className="text-amber-300">partial (budget exceeded; continuation finished asynchronously)</span>}
          {verdict.degraded?.length > 0 && <span className="flex items-center gap-1 text-red-300"><AlertTriangle className="h-3.5 w-3.5" />degraded: {verdict.degraded.join(', ')}</span>}
        </div>
        {verdict.contentPreview && <p className="mt-3 rounded bg-gray-950 p-2 font-mono text-xs text-gray-400 break-words whitespace-pre-wrap">{verdict.contentPreview}</p>}
        {verdict.verdictId && !verdict.dryRun && (
          <p className="mt-2 text-xs text-gray-500">Langfuse trace <span className="font-mono">SAFETY-{verdict.verdictId}</span> · <a className="text-sky-400 hover:underline" href={LANGFUSE_URL} target="_blank" rel="noreferrer">open Langfuse</a></p>
        )}
      </section>

      <section className="rounded-xl border border-gray-800 bg-gray-900/60 p-4">
        <h3 className="mb-3 text-sm font-semibold text-gray-200">Layer timeline</h3>
        <LayerTimeline layers={verdict.layers || []} />
      </section>

      <section className="overflow-x-auto rounded-xl border border-gray-800 bg-gray-900/60 p-4">
        <h3 className="mb-3 text-sm font-semibold text-gray-200">Policies</h3>
        <table className="w-full min-w-[720px] text-left text-xs">
          <thead className="text-gray-500">
            <tr>
              <th className="py-1">Policy</th><th>Mode</th><th>Score</th><th>Would be</th><th>Effective</th>
              {layerNames.map(n => <th key={n} className="font-mono">{n}</th>)}
              <th>Evidence</th>
            </tr>
          </thead>
          <tbody>
            {(verdict.policyResults || []).map(r => (
              <tr key={r.policyId} className="border-t border-gray-800 align-top text-gray-300">
                <td className="py-2 pr-3 font-mono">{r.policyId}<span className="block text-gray-500">v{r.version} · {r.category}</span></td>
                <td>{r.effectiveMode}{r.failClosed && <span className="block text-red-300">fail-closed</span>}</td>
                <td className="tabular-nums">{Number(r.score || 0).toFixed(3)}</td>
                <td><ActionBadge action={r.wouldBe} /></td>
                <td><ActionBadge action={r.effective} /></td>
                {layerNames.map(n => <td key={n} className="tabular-nums text-gray-400">{r.layerScores?.[n] === undefined ? '—' : Number(r.layerScores[n]).toFixed(3)}</td>)}
                <td className="max-w-md"><Evidence items={r.evidence} /></td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>

      <ClaimTable policyResults={verdict.policyResults || []} />
      <WhiteboxTable policyResults={verdict.policyResults || []} />
    </div>
  )
}
