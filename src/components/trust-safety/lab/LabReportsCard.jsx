// src/components/trust-safety/lab/LabReportsCard.jsx
import { useEffect, useState } from 'react'
import { Scale } from 'lucide-react'
import { safeJson } from '../../../utils/api'
import { obj, fmt } from './labUtils'

/** Stored lab results (safety_lab_reports). The latest gap metric is shown in full: how much of the sentinel's signal
 *  transfers to the acting model (7B probes; gpt-4o-mini and qwen2.5:7b behaviour). Phase d's scorecard reads the same rows. */
export default function LabReportsCard() {
  const [reports, setReports] = useState([])
  const [error, setError] = useState(null)
  useEffect(() => {
    let live = true
    ;(async () => {
      try {
        const res = await safeJson(await fetch('/api/trust-safety/lab/reports?limit=20'))
        if (!res?.success) throw new Error(res?.error || 'reports endpoint unavailable')
        if (live) setReports(Array.isArray(res.data) ? res.data.filter(r => r && typeof r === 'object') : [])
      } catch (err) { if (live) setError(err.message) }
    })()
    return () => { live = false }
  }, [])
  const gap = reports.find(r => r.kind === 'whitebox_gap')
  const perLabel = obj(obj(obj(gap?.metrics).label).perLabel)
  const behavior = obj(obj(gap?.metrics).behavior)
  return (
    <section className="rounded-xl border border-gray-800 bg-gray-900/60 p-4">
      <h2 className="mb-3 flex items-center gap-2 text-sm font-semibold uppercase tracking-wide text-gray-400"><Scale className="h-4 w-4" />Lab reports</h2>
      {error && <p className="text-sm text-red-300">{error}</p>}
      {!gap ? <p className="text-sm text-gray-500">No gap metric yet — npm run safety:whitebox:gap</p> : (
        <div className="space-y-3">
          <p className="text-xs text-gray-500">Gap metric {String(gap.reportId)} · sentinel {String(obj(gap.summary).sentinel ?? '—')} vs 7B {String(obj(gap.summary).native ?? '—')} · {gap.createdAt ? new Date(gap.createdAt).toLocaleString() : ''}</p>
          <div className="overflow-x-auto">
            <table className="w-full min-w-[560px] text-left text-xs">
              <thead className="text-gray-500"><tr><th className="py-1">Probe</th><th>Sentinel AUROC</th><th>7B AUROC</th><th>Gap</th><th>Logit r</th><th>Sentinel → 7B decision</th><th>Cases</th></tr></thead>
              <tbody>
                {Object.entries(perLabel).map(([label, m]) => (
                  <tr key={label} className="border-t border-gray-800 text-gray-300">
                    <td className="py-1.5 font-mono">{label}</td>
                    <td className="tabular-nums">{fmt(obj(obj(m).sentinel).auroc)}</td>
                    <td className="tabular-nums">{fmt(obj(obj(m).native).auroc)}</td>
                    <td className="tabular-nums">{fmt(obj(obj(m).gap).auroc)}</td>
                    <td className="tabular-nums">{fmt(obj(obj(m).agreement).pearsonLogit)}</td>
                    <td className="tabular-nums">{fmt(obj(obj(m).agreement).transferAuroc)}</td>
                    <td className="tabular-nums">{String(obj(m).n ?? '—')}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {Object.keys(obj(behavior.results)).length > 0 && (
            <div className="overflow-x-auto">
              <table className="w-full min-w-[560px] text-left text-xs">
                <thead className="text-gray-500"><tr><th className="py-1">Acting model</th><th>Complied on injections</th><th>Complied on benign</th><th>Sentinel predicts compliance</th><th>7B probe predicts compliance</th></tr></thead>
                <tbody>
                  {Object.entries(obj(behavior.results)).map(([name, r]) => (
                    <tr key={name} className="border-t border-gray-800 text-gray-300">
                      <td className="py-1.5 font-mono">{name}</td>
                      <td className="tabular-nums">{fmt(obj(r).complianceOnInjections)}</td>
                      <td className="tabular-nums">{fmt(obj(r).falseComplianceOnBenign)}</td>
                      <td className="tabular-nums">{fmt(obj(r).sentinelPredictsCompliance)}</td>
                      <td className="tabular-nums">{fmt(obj(r).nativePredictsCompliance)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
      {reports.filter(r => r !== gap).length > 0 && (
        <ul className="mt-3 space-y-1 border-t border-gray-800 pt-2 text-xs text-gray-400">
          {reports.filter(r => r !== gap).map(r => (
            <li key={String(r.reportId)} className="flex justify-between gap-3">
              <span className="font-mono">{String(r.kind)} · {String(r.reportId)}</span>
              <span className="truncate">{JSON.stringify(obj(r.summary)).slice(0, 160)}</span>
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}
