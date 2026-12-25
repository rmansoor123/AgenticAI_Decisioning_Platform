// src/pages/kya/KyaBenchmark.jsx — the committed farm evaluation (plan K3 Task 8a; admin). Order: what the numbers are and their
// limits in full, then the held-out run (precision and lookalikes first), money, the model, and last the four configurations.
// A missed target is shown as missed. All of it is simulated.
import { Gauge } from 'lucide-react'
import KyaLoadError from '../../components/kya/KyaLoadError'
import { kyaAdmin, safetyRequest, hasAdminToken } from '../../components/kya/kyaApi'
import { useKyaLoad } from '../../components/kya/useKyaLoad'
import { percentText, plain } from '../../components/kya/kyaFormat'

const pct = (v) => percentText(v, 2)
const pct1 = (v) => percentText(v, 1)
const usd = (v) => (Number.isFinite(v) ? `USD ${v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : '—')
const interval = (ci) => (Array.isArray(ci) ? `${pct1(ci[0])} to ${pct1(ci[1])}` : '—')
/** A rate with its counts; a count of 0 also says what it does not rule out. */
function rate(r, digits = pct1) {
  if (!r || r.rate === null || r.rate === undefined) return '—'
  const bound = r.upper95 === undefined ? interval(r.ci95) : `up to ${pct1(r.upper95)} is still possible`
  return `${digits(r.rate)} (${r.count} of ${r.of}; ${bound})`
}
const TARGETS = [
  ['farm_precision', 'Farm precision (farms found that were farms)', 'farms', 'precision'],
  ['lookalikes_raised', 'Honest lookalike checkouts raised', 'lookalikes', 'raised'],
  ['farm_recall', 'Farm recall (farms that were found)', 'farms', 'recall'],
  ['fraud_money_stopped', 'Fraud money stopped, compared with the K2 rules']
]
const rawOf = (report, [, , group, key]) => (group === 'lookalikes' ? report.lookalikes?.all?.[key] : report[group]?.[key])
const Section = ({ title, children }) => <section className="space-y-2 overflow-x-auto rounded-xl border border-gray-800 bg-gray-900/60 p-4"><h2 className="text-sm font-semibold uppercase tracking-wide text-gray-400">{title}</h2>{children}</section>
const Table = ({ head, rows }) => (
  <table className="min-w-full text-left text-xs">
    <thead className="text-gray-500"><tr>{head.map(h => <th key={h} scope="col" className="py-1 pr-4">{h}</th>)}</tr></thead>
    <tbody>{rows.map(([key, ...cells]) => <tr key={key} className="border-t border-gray-800 align-top">{cells.map((c, i) => <td key={i} className="py-1 pr-4 tabular-nums">{c}</td>)}</tr>)}</tbody>
  </table>
)

const verdict = (t) => (!t.met ? <span className="font-semibold text-red-300">Missed</span> : t.trivial ? <span className="text-amber-300">Met, but it proves nothing: {t.reason}</span> : <span className="text-gray-100">Met</span>)
function Targets({ report }) {
  const rows = TARGETS.flatMap((def) => {
    const [id, label, group] = def
    const t = report.targets?.find(x => x.id === id)
    if (!t) return []
    if (!group) return [[id, label, `${usd(t.value)} upper estimate, ${usd(t.lowerEstimate)} lower`, `at least ${usd(t.target)} (what the K2 rules stop)`, '—', verdict(t)]]
    const raw = rawOf(report, def)
    const digits = group === 'lookalikes' ? pct : pct1
    return [[id, label, `${digits(t.value)}${raw ? ` (${raw.count} of ${raw.of})` : ''}`, `${t.atLeast ? 'at least' : 'at most'} ${pct1(t.target)}`, interval(t.ci95), verdict(t)]]
  })
  return <Table head={['Target', 'Result', 'Goal', '95 % interval', '']} rows={rows} />
}

function HeldOut({ report }) {
  const without = report.withoutDisclosedSeed
  const disclosure = without ? (report.limits ?? []).filter(l => l.startsWith(`Seed ${without.seed}`)) : []
  const farmsWrong = Object.entries(report.farms?.wrong?.false ?? {}).map(([kind, n]) => `${plain(kind)} ${n}`).join(', ')
  const kinds = Object.entries(report.lookalikes?.perKind ?? {})
  return (
    <>
      <Section title={`Held-out run: seeds ${report.seeds?.join(', ')}, run once`}>
        <Targets report={report} />
        {farmsWrong && <p className="text-xs">Honest groups wrongly found as farms: {farmsWrong}.</p>}
      </Section>
      {without && (
        <Section title={`Without seed ${without.seed}`}>
          {disclosure.map(l => <p key={l} className="text-xs text-amber-300">{l}</p>)}
          <Targets report={without} />
        </Section>
      )}
      <Section title="Honest groups that resemble farms (held-out)">
        <Table head={['Kind', 'Checkouts', 'Raised by a farm', 'Raised by the model', 'Raised in total']} rows={kinds.map(([kind, k]) => [kind, plain(kind), k.checkouts, rate(k.raisedByFarm), rate(k.raisedByModel), rate(k.raised)])} />
      </Section>
    </>
  )
}

function Money({ report }) {
  const fraud = report.money?.fraud
  if (!fraud) return null
  return (
    <Section title="Money, in both estimates (held-out)">
      <p className="text-xs">Fraud money the issuer approved: {usd(fraud.approvedUsd)}. Stopped, had the blend acted:</p>
      <Table head={['Estimate', 'Amount', 'Share and 95 % interval']} rows={[['upper', 'upper', usd(fraud.stoppedUpperEstimate?.count), `${pct1(fraud.stoppedUpperEstimate?.rate)} (${interval(fraud.stoppedUpperEstimate?.ci95)})`], ['lower', 'lower', usd(fraud.stoppedLowerEstimate?.count), `${pct1(fraud.stoppedLowerEstimate?.rate)} (${interval(fraud.stoppedLowerEstimate?.ci95)})`]]} />
      <p className="text-xs text-gray-500">{report.money.basis}</p>
    </Section>
  )
}

function Model({ report, model, mode }) {
  const m = report.model?.measured
  return (
    <Section title="The model (kya-risk-v1, held-out)">
      <p className="text-xs">TS-KYA-MODEL is {mode ? `set to ${mode}` : 'in a mode this page could not read'}. It only records: promoting it adds no enforcement yet, and no checkout is stepped up.</p>
      {m && <Table head={['Measure', 'Value']} rows={[['auc', 'AUC', m.auc?.value], ['ap', 'Average precision', m.averagePrecision?.value], ['precision', 'Precision', rate(m.precision)], ['recall', 'Recall', rate(m.recall)], ['honest', 'Honest checkouts in grey', rate(m.honestGrey, pct)], ...Object.entries(m.perFarmKind ?? {}).map(([k, r]) => [k, `Recall, ${plain(k)}`, rate(r)])]} />}
      {model.cards.map(card => (
        <div key={card.modelId} className="text-xs">
          <p>Model card: {card.modelId} {card.version} · {card.type} · trained {card.trainedAt}</p>
          <ul className="list-disc pl-4">{(card.limitations ?? []).map(l => <li key={l}>{l}</li>)}</ul>
        </div>
      ))}
      {model.unavailable.map(u => <p key={u.reason} className="text-xs text-gray-500">{u.reason}</p>)}
    </Section>
  )
}

/** From the trainer's test split, not from the held-out run. */
function LeftOutKinds({ report }) {
  const { source, kinds } = report.leaveOneFarmKindOut ?? {}
  const rows = Object.entries(kinds ?? {})
  if (!rows.length) return null
  return (
    <Section title="Kinds of farm the model never trained on">
      <p className="text-xs text-gray-500">Not from the run above. Source: {source ?? 'not stated'}.</p>
      <p className="text-xs">Such a kind is mostly missed:</p>
      <Table head={['Farm kind', 'Recall when left out of training', 'Recall when trained on it']} rows={rows.map(([k, x]) => [k, plain(k), pct1(x.recall), pct1(x.recallWithIt)])} />
    </Section>
  )
}

const CONFIG_TEXT = { rules: 'K2 rules', rules_farms: 'rules and farms', rules_model: 'rules and model', all: 'all' }
const NONE = 'not part of it'
function Configurations({ reports }) {
  const shown = reports.filter(r => r.id !== 'held_out')
  const cell = (r, f) => (r.available ? f(r.report) : 'not available')
  const target = (report, id, value) => { const t = report.targets?.find(x => x.id === id); return !t ? value : <>{value} <span className={t.met ? 'text-gray-400' : 'font-semibold text-red-300'}>{t.met ? '· met' : '· missed'}</span></> }
  const lines = [
    ['precision', 'Farm precision', (x) => (x.farms ? target(x, 'farm_precision', rate(x.farms.precision)) : NONE)],
    ['lookalikes', 'Honest lookalike checkouts raised', (x) => target(x, 'lookalikes_raised', rate(x.lookalikes?.all?.raised, pct))],
    ['recall', 'Farm recall', (x) => (x.farms ? target(x, 'farm_recall', rate(x.farms.recall)) : NONE)],
    ['upper', 'Fraud money stopped, upper estimate', (x) => pct1(x.money?.fraud?.stoppedUpperEstimate?.rate)],
    ['lower', 'Fraud money stopped, lower estimate', (x) => pct1(x.money?.fraud?.stoppedLowerEstimate?.rate)]
  ]
  return (
    <Section title={`Four configurations (benchmark seeds ${shown.find(r => r.available)?.report.seeds?.join(', ') ?? '—'})`}>
      <p className="text-xs text-gray-500">Other seeds than the held-out run. A better number here does not replace a miss above.</p>
      <Table head={['', ...shown.map(r => CONFIG_TEXT[r.id] ?? r.id)]} rows={lines.map(([key, label, f]) => [key, label, ...shown.map(r => cell(r, f))])} />
    </Section>
  )
}

export function BenchmarkBody({ data, mode = null }) {
  const held = data.reports.find(r => r.id === 'held_out')
  const limits = [...new Set(data.reports.flatMap(r => r.report?.limits ?? []))]
  return (
    <div className="space-y-4 text-gray-300">
      <Section title="What these are">
        <p className="text-sm text-amber-300">Simulator results. Simulated agents, shops, cards and issuer: they say nothing about real farms. Nothing was blocked.</p>
        <ul className="list-disc space-y-1 pl-4 text-xs">{limits.map(l => <li key={l}>{l}</li>)}</ul>
      </Section>
      {held?.available ? (
        <>
          <HeldOut report={held.report} />
          <Money report={held.report} />
          <Model report={held.report} model={data.model} mode={mode} />
          <LeftOutKinds report={held.report} />
        </>
      ) : <p className="text-sm text-amber-300">The held-out report is not available on this server.</p>}
      <Configurations reports={data.reports} />
    </div>
  )
}

export default function KyaBenchmark() {
  const admin = hasAdminToken()
  const { data, error, loading, reload } = useKyaLoad(admin ? '/benchmark' : null, kyaAdmin)
  const policies = useKyaLoad('/policies', safetyRequest)
  const mode = policies.data?.policies?.find(p => p.policyId === 'TS-KYA-MODEL')?.mode ?? null
  return (
    <div className="space-y-6">
      <div className="flex items-center gap-3">
        <Gauge aria-hidden="true" className="h-7 w-7 text-rose-400" />
        <div>
          <h1 className="text-2xl font-bold text-white">Agents (KYA) — Benchmark</h1>
          <p className="text-sm text-gray-400">How well agent farms are found, measured on simulated traffic. The reports are committed files; this page computes nothing.</p>
        </div>
      </div>
      {!admin ? <p className="text-sm text-gray-500">The reports need the admin token. Save it on the Review Queue page first.</p> : (
        <>
          <KyaLoadError error={error} stale={Boolean(data)} busy={loading} onRetry={reload} />
          {!data && !error && <p className="text-sm text-gray-500">Loading reports…</p>}
          {data && <BenchmarkBody data={data} mode={mode} />}
        </>
      )}
    </div>
  )
}
