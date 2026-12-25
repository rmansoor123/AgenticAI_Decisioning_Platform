// src/pages/payments/PaymentsBenchmark.jsx — Payments Benchmark (P4): the stored, held-out reports only (open; no identity).
import { useEffect, useState } from 'react'
import { Gauge } from 'lucide-react'
import { paymentsRequest } from '../../components/payments/paymentsApi'
import { errorText, fmtUsd } from '../../components/payments/paymentsFormat'
import { METRIC_COLUMNS, benchmarkRows, patternRows, thresholdBadge, thresholdClass, reportLabel, TONE_CLASS, pct, num } from '../../components/payments/intelligence/intelligenceFormat'

const Section = ({ title, children }) => (
  <section className="rounded-xl border border-gray-800 bg-gray-900/60 p-4">
    <h2 className="mb-2 text-sm font-semibold uppercase tracking-wide text-gray-400">{title}</h2>
    {children}
  </section>
)
const Table = ({ head, rows }) => (
  <div className="overflow-x-auto">
    <table className="w-full min-w-[640px] text-left text-sm">
      <thead className="text-xs text-gray-500"><tr>{head.map(h => <th key={h} className="py-1 pr-3 font-medium">{h}</th>)}</tr></thead>
      <tbody>{rows.map(r => <tr key={r[0]} className="border-t border-gray-800 text-gray-300">{r.map((c, i) => <td key={i} className="py-1 pr-3 tabular-nums">{c}</td>)}</tr>)}</tbody>
    </table>
  </div>
)
const ReportBadge = ({ report, kind, k }) => { const l = reportLabel(report, kind, k); return <span className={`rounded px-1.5 py-0.5 text-xs ${TONE_CLASS[l.tone]}`}>{l.text}</span> }

// One failing report never hides the others: each failure is kept as an error row for that report only.
async function loadAll() {
  const [bench, evals] = await Promise.all([paymentsRequest('/intelligence/benchmark/reports'), paymentsRequest('/intelligence/evaluation/reports')])
  const settle = (keys, path, tag) => Promise.all((keys || []).map(r => paymentsRequest(`${path}/${r.key}`).then(d => ({ ok: true, key: r.key, report: { ...d, config: d.config ?? r.key, key: r.key } })).catch(e => ({ ok: false, key: r.key, tag, error: errorText(e) }))))
  const [b, e] = await Promise.all([settle(bench.reports, '/intelligence/benchmark/reports', 'benchmark'), settle(evals.reports, '/intelligence/evaluation/reports', 'evaluation')])
  return { benchmark: b.filter(x => x.ok).map(x => x.report), evaluation: e.filter(x => x.ok).map(x => x.report), failures: [...b, ...e].filter(x => !x.ok), listed: (bench.reports || []).length + (evals.reports || []).length }
}

function BenchmarkDetails({ reports }) {
  const first = reports[0]
  const thresholds = reports.flatMap(r => r.networkThresholds || []).filter((t, i, all) => all.findIndex(x => x.program === t.program && x.metric === t.metric) === i)
  const paid = reports.filter(r => r.paid && Object.keys(r.paid).length)
  const disclosures = [...new Set(reports.flatMap(r => r.disclosures || []))]
  const limitations = [...new Set(reports.flatMap(r => r.limitations || []))]
  return (
    <>
      <Section title={<>Configurations {reports.map(r => <span key={r.config} className="mr-1">{r.config} <ReportBadge report={r} kind="benchmark" /></span>)}</>}>
        <Table head={['Configuration', ...METRIC_COLUMNS.map(([h]) => h)]} rows={benchmarkRows(reports).map(r => [r.config, ...r.cells])} />
        <p className="mt-2 text-[11px] text-gray-500">Seeds {(first.seeds || []).join(', ')} · {reports.every(r => r.complete) ? 'complete' : 'incomplete'} · report {first.version ?? '—'}</p>
      </Section>
      <Section title="Detection by pattern">
        <Table head={['Pattern', ...reports.map(r => r.config)]} rows={patternRows(reports).map(r => [r.pattern, ...r.cells])} />
      </Section>
      <Section title="Network thresholds">
        {thresholds.length === 0 ? <p className="text-sm text-gray-500">None listed.</p> : (
          <ul className="space-y-2 text-sm text-gray-300">
            {thresholds.map((t, k) => (
              <li key={`${t.program}-${t.metric}-${k}`}>
                <span className="font-medium text-white">{t.program ?? '—'}</span> · {t.metric ?? '—'} · {Object.entries(t.threshold || {}).map(([a, b]) => `${a} ${b}`).join(', ')}{' '}
                <span className={`rounded px-1.5 py-0.5 text-xs ${thresholdClass(t)}`}>{thresholdBadge(t)}</span>
                {t.note && <div className="text-xs text-gray-400">{t.note}</div>}
              </li>
            ))}
          </ul>
        )}
      </Section>
      <Section title="Frozen versions and cost">
        <ul className="space-y-1 text-sm text-gray-300">
          <li>Weights {first.weightsVersion ?? '—'} · actions {first.actionsVersion ?? '—'} · campaign config {first.campaignConfigVersion ?? '—'}</li>
          <li>Model sha {first.modelSha256 ? first.modelSha256.slice(0, 12) : String(first.frozen?.modelSha256 ?? '—').slice(0, 12)}</li>
          {paid.length === 0 ? <li className="text-gray-500">No paid configuration stored.</li> : paid.map(r => <li key={r.config}>{r.config}: spent {fmtUsd(r.paid.spentUsd)} of {fmtUsd(r.paid.maxUsd)} · cap refused {r.paid.capRefused ?? 0}</li>)}
        </ul>
      </Section>
      <Section title="Disclosures and limitations">
        <ul className="list-disc space-y-1 pl-5 text-sm text-gray-300">{[...disclosures, ...limitations].map((s, k) => <li key={k}>{s}</li>)}</ul>
        {reports.some(r => r.limitationsTruncated) && <p className="mt-2 text-xs text-gray-500">More limitations in the report file.</p>}
      </Section>
    </>
  )
}

function EvaluationDetails({ report }) {
  const perPattern = Object.entries(report.model?.perPattern || {})
  const personas = Object.entries(report.boost?.asConfigured?.benignBoostedByPersona || {})
  const c = report.campaigns || {}
  return (
    <Section title={<>Intelligence evaluation ({report.key}) <ReportBadge report={report} kind="evaluation" k={report.key} /></>}>
      <p className="mb-2 text-[11px] text-gray-500">Seeds {(report.seeds || []).join(', ')} · {report.complete ? 'complete' : 'incomplete'} · labels {report.labels ?? '—'} · model sha {report.modelSha256 ? report.modelSha256.slice(0, 12) : '—'}</p>
      {perPattern.length > 0 && <Table head={['Pattern', 'Model AUC', 'Checkouts', 'Labels']} rows={perPattern.map(([p, v]) => [p, num(v.auc, 4), v.checkouts ?? '—', v.labels ?? '—'])} />}
      <p className="mt-3 text-sm text-gray-300">Campaigns detected {c.detected ?? '—'}: attack {c.attack ?? '—'}, false {c.falseCampaigns ?? '—'}, mixed {c.mixed ?? '—'} (precision {pct(c.precision)}).</p>
      <p className="mt-2 text-xs uppercase text-gray-500">Benign checkouts boosted, by persona</p>
      {personas.length === 0 ? <p className="text-sm text-gray-500">None.</p> : <ul className="text-sm text-gray-300">{personas.map(([p, v]) => <li key={p}>{p}: {v.checkouts} checkouts, {v.accounts} accounts</li>)}</ul>}
      {(report.limitations || []).length > 0 && <ul className="mt-3 list-disc space-y-1 pl-5 text-xs text-gray-400">{report.limitations.map((s, k) => <li key={k}>{s}</li>)}</ul>}
    </Section>
  )
}

export default function PaymentsBenchmark() {
  const [data, setData] = useState(null)
  const [error, setError] = useState(null)
  useEffect(() => {
    let live = true
    loadAll().then(d => { if (live) { setData(d); setError(null) } }).catch(e => { if (live) setError(errorText(e)) })
    return () => { live = false }
  }, [])
  const none = data && data.listed === 0
  return (
    <div className="space-y-6">
      <div className="flex items-center gap-3">
        <Gauge className="h-7 w-7 text-rose-400" />
        <div>
          <h1 className="text-2xl font-bold text-white">Payments Benchmark</h1>
          <p className="text-sm text-gray-400">Stored reports only: this page never runs a benchmark. Held-out results come from seeds spent once and are labelled held-out; calibration results are not. No identifier appears in any report.</p>
        </div>
      </div>
      {error && <p className="text-sm text-red-300">{error}</p>}
      {!data && !error && <p className="text-sm text-gray-500">Loading…</p>}
      {data && data.failures.map(f => <p key={`${f.tag}-${f.key}`} className="text-sm text-red-300">Report {f.key} ({f.tag}) could not be loaded: {f.error}</p>)}
      {none && <p className="rounded-xl border border-gray-800 bg-gray-900/60 p-4 text-sm text-gray-400">Not yet run: no stored benchmark or evaluation reports. Reports appear after the controller's live step writes them.</p>}
      {data && data.benchmark.length > 0 && <BenchmarkDetails reports={data.benchmark} />}
      {data && data.evaluation.map(r => <EvaluationDetails key={r.key} report={r} />)}
    </div>
  )
}
