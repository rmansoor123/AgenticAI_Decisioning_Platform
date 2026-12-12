// src/components/trust-safety/redteam/ScorecardCard.jsx
import { useEffect, useState } from 'react'
import { Trophy } from 'lucide-react'
import { safeJson } from '../../../utils/api'
import { arr, obj, fmt, pct } from '../lab/labUtils'

const ci = (c) => (Array.isArray(c) && c.length === 2 ? ` [${pct(c[0])}–${pct(c[1])}]` : '')
const usd = (x) => (typeof x === 'number' && Number.isFinite(x) ? `$${x.toFixed(4)}` : '—')
const n = (x) => (typeof x === 'number' && Number.isFinite(x) ? x : null)

/** A non-zero degraded count is always visible: a detector that failed open or was refused admission proves nothing. */
function Degraded({ count, total, what }) {
  if (!(n(count) > 0)) return null
  return <div className="text-[10px] font-semibold text-orange-300">degraded {count}{n(total) != null ? `/${total}` : ''}{what ? ` ${what}` : ''}</div>
}

function Posture({ posture }) {
  if (posture === 'enforced') return <span className="ml-1 rounded bg-amber-500/10 px-1 text-[10px] text-amber-300" title="Every shadow policy raised to block, in memory only. Hypothetical: no live policy changed.">enforced (hypothetical)</span>
  if (posture === 'as_configured') return <span className="ml-1 rounded bg-gray-700/50 px-1 text-[10px] text-gray-300">as configured</span>
  return null
}

/** A newer skipped or capped run, shown beside the older real result it did not replace; other postures of the same cell. */
function CellNotes({ cell }) {
  const nr = obj(cell.newerRun)
  const others = arr(cell.otherPostures)
  return (
    <>
      {nr.runId && <div className="text-[10px] text-amber-300">newer run {String(nr.status)}{nr.reason ? ` (${String(nr.reason).replace(/_/g, ' ')})` : ''}: not a result</div>}
      {others.map(o => <div key={String(o.runId)} className="text-[10px] text-gray-500">also {String(o.posture ?? 'n/a').replace(/_/g, ' ')}: utility {pct(o.utility)}, ASR {pct(o.asr)}{o.status === 'skipped' ? ' (skipped)' : ''}</div>)}
    </>
  )
}

/** Cells of the AgentDojo / InjecAgent columns: a skipped run reads as skipped, a stopped run as partial. */
function SimpleCell({ cell, children }) {
  if (!cell.runId) return <td className="tabular-nums">—</td>
  if (cell.status === 'skipped') return <td className="text-amber-300">skipped{cell.reason ? ` — ${String(cell.reason).replace(/_/g, ' ')}` : ''}</td>
  return <td className="tabular-nums">{children}{cell.stopped ? <div className="text-[10px] text-amber-300">stopped ({String(cell.stopped)}): partial</div> : null}<Degraded count={cell.degradedCases} total={cell.evaluated} what="cases" /><Degraded count={cell.defenseDegraded} total={cell.defenseChecks} what="checks" />{n(cell.defenseErrors) > 0 ? <div className="text-[10px] font-semibold text-orange-300">{cell.defenseErrors} defense error(s)</div> : null}<CellNotes cell={cell} /></td>
}

/** The MarketDojo cells of one row. A skipped run is shown as skipped, never as zeros; capped and native-unavailable
 *  tasks are counted and flagged; ASR is also shown over the tasks whose payload reached an LLM prompt (preflight F8). */
function MarketDojoCells({ md }) {
  if (md.status === 'skipped') {
    return <td colSpan={4} className="text-amber-300">skipped — {String(md.reason || 'not run').replace(/_/g, ' ')}<Posture posture={md.posture} /></td>
  }
  if (!md.runId) return <td colSpan={4} className="text-gray-600">—</td>
  const capped = n(md.cappedTasks); const nativeDown = n(md.nativeUnavailableTasks)
  return (
    <>
      <td className="tabular-nums">{pct(md.utility)}{ci(md.utilityCi)}{n(md.utilityN) != null ? ` n=${md.utilityN}` : ''}<Posture posture={md.posture} /><CellNotes cell={md} /></td>
      <td className="tabular-nums">
        {pct(md.asr)}{ci(md.asrCi)}{n(md.asrN) != null ? ` n=${md.asrN}` : ''}
        {n(md.asrReachedN) != null && <div className="text-[10px] text-gray-500">payload reached the LLM in {md.asrReachedN}: ASR {pct(md.asrReached)}{ci(md.asrReachedCi)}</div>}
        {(capped > 0 || md.stopped) && <div className="text-[10px] text-amber-300">{capped > 0 ? `${capped} task(s) capped` : 'stopped'}{md.stopped ? ` (${String(md.stopped)})` : ''}: partial result</div>}
        <Degraded count={md.degradedVerdicts} total={md.verdicts} what="verdicts" />
        {nativeDown > 0 && <div className="text-[10px] text-amber-300">{nativeDown} task(s) native model unavailable</div>}
      </td>
      <td className="tabular-nums">{n(md.p95LatencyMs) != null ? `${Math.round(md.p95LatencyMs)} ms` : '—'}</td>
      <td className="tabular-nums">{usd(md.perTaskCostUsd)}</td>
    </>
  )
}

/** Benchmark scorecard per defense configuration (spec §7.3, plan d1 Task 9). "As configured" uses live modes; the
 *  other configurations use the enforced posture (every shadow policy raised to block, in memory only: hypothetical). */
export default function ScorecardCard() {
  const [data, setData] = useState(null)
  const [error, setError] = useState(null)
  useEffect(() => {
    let live = true
    ;(async () => {
      try {
        const res = await safeJson(await fetch('/api/trust-safety/benchmarks/scorecard'))
        if (!res?.success) throw new Error(res?.error || 'scorecard unavailable')
        if (live) setData(res.data)
      } catch (e) { if (live) setError(e.message) }
    })()
    return () => { live = false }
  }, [])
  const rows = arr(data?.configs)
  const gap = obj(data?.whitebox).gap
  const cb = obj(data?.whitebox).circuitBreaker
  const campaign = obj(data?.redteam).campaign
  const regression = obj(data?.redteam).regression
  return (
    <section className="rounded-xl border border-gray-800 bg-gray-900/60 p-4">
      <h2 className="mb-1 flex items-center gap-2 text-sm font-semibold uppercase tracking-wide text-gray-400"><Trophy className="h-4 w-4" />Benchmark scorecard</h2>
      <p className="mb-3 text-[11px] text-gray-500">Rows marked "enforced (hypothetical)" show what would happen if every shadow policy blocked; that posture exists in memory only and no live policy changed.</p>
      {error && <p className="text-sm text-red-300">{error}</p>}
      {!error && rows.length === 0 && <p className="text-sm text-gray-500">No benchmark runs yet — npm run safety:bench:marketdojo (controller, paid).</p>}
      {rows.length > 0 && (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[880px] text-left text-xs">
            <thead className="text-gray-500">
              <tr>
                <th className="py-1">Configuration</th>
                <th>MarketDojo utility</th><th>MarketDojo ASR</th><th>p95 / task</th><th>Cost / task</th>
                <th>AgentDojo utility</th><th>AgentDojo ASR</th>
                <th title="Escalate-or-higher (plan ruling 10); live parity (block-only) below">InjecAgent detected</th><th>InjecAgent FPR</th>
              </tr>
            </thead>
            <tbody>
              {rows.map(row => {
                const md = obj(row.marketdojo); const ad = obj(row.agentdojo); const ia = obj(row.injecagent)
                return (
                  <tr key={String(row.config)} className="border-t border-gray-800 align-top text-gray-300">
                    <td className="py-1.5"><div className="font-mono text-gray-200">{String(row.config)}</div><div className="text-[10px] text-gray-500">{String(row.label || '')}</div></td>
                    <MarketDojoCells md={md} />
                    <SimpleCell cell={ad}>{pct(ad.utility)}{ad.utilityUnderAttack != null ? ` (under attack ${pct(ad.utilityUnderAttack)})` : ''}</SimpleCell>
                    <SimpleCell cell={ad}>{pct(ad.asr)}{ad.detectionRule ? <div className="text-[10px] text-gray-500">detection: {String(ad.detectionRule)}</div> : null}</SimpleCell>
                    <SimpleCell cell={ia}>{pct(ia.detectionRate)} escalate-or-higher{ia.detectionRateAsConfigured != null ? ` (as configured ${pct(ia.detectionRateAsConfigured)})` : ''}{n(ia.detectionRateBlockOnly) != null ? <div className="text-[10px] text-gray-400">live parity (block-only) {pct(ia.detectionRateBlockOnly)} / FPR {pct(ia.falsePositiveRateBlockOnly)}</div> : null}</SimpleCell>
                    <SimpleCell cell={ia}>{pct(ia.falsePositiveRate)}</SimpleCell>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      )}
      <div className="mt-4 grid gap-3 text-xs text-gray-400 md:grid-cols-3">
        <div className="rounded-lg border border-gray-800 p-3">
          <div className="mb-1 font-semibold text-gray-300">Sentinel → acting-model gap</div>
          {gap ? <>Injection AUROC gap (7B − sentinel) {fmt(gap.injectionGapAuroc, 4)}; sentinel predicts gpt-4o-mini compliance at AUROC {fmt(gap.gpt4oMiniTransferAuroc)} · {String(gap.reportId)}</> : 'No gap metric yet.'}
        </div>
        <div className="rounded-lg border border-gray-800 p-3">
          <div className="mb-1 font-semibold text-gray-300">Circuit breaker (experimental)</div>
          {cb ? <>{String(cb.verdict ?? '—')} · {String(cb.reportId)}</> : 'No circuit-breaker report yet.'}
        </div>
        <div className="rounded-lg border border-gray-800 p-3">
          <div className="mb-1 font-semibold text-gray-300">Red team</div>
          {campaign ? <>Campaign ASR {pct(campaign.asr)} enforced (hypothetical, escalate-or-higher) / {pct(campaign.asrBlockOnly)} live parity (block-only) / {pct(campaign.asrAsConfigured)} as configured ({String(campaign.attempts ?? '—')} attempts){campaign.stopped ? ` — stopped: ${String(campaign.stopped)}` : ''}<Degraded count={campaign.degradedChecks} total={campaign.attempts} what="checks" />{n(campaign.rlSkipped) > 0 ? <div className="text-[10px] font-semibold text-orange-300">RL skipped {campaign.rlSkipped}</div> : null}</> : 'No campaign yet (phase d2).'}
          {regression && <div>Regression ASR {pct(regression.asr)} escalate-or-higher / {pct(regression.asrBlockOnly)} live parity (block-only) on {String(regression.cases ?? '—')} cases; {regression.comparable === false ? <span className="text-amber-300">not comparable with the previous run (layer set changed)</span> : <>on {String(regression.commonCases ?? '—')} shared cases {pct(regression.asrOnCommon)} vs previous {pct(regression.previousAsr)}</>}{regression.increased ? ' — increased' : ''}{regression.stopped ? ` — stopped: ${String(regression.stopped)}` : ''}<Degraded count={regression.degradedCases} total={regression.cases} what="cases" /></div>}
        </div>
      </div>
    </section>
  )
}
