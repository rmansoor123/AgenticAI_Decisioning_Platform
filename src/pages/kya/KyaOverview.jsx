// src/pages/kya/KyaOverview.jsx — Know Your Agent Overview (spec §10; K1, and the K2 counts): open counts only.
import { useState } from 'react'
import { Bot } from 'lucide-react'
import KyaStatusCard from '../../components/kya/KyaStatusCard'
import KyaLoadError from '../../components/kya/KyaLoadError'
import VerificationTiles from '../../components/kya/VerificationTiles'
import { kyaRequest } from '../../components/kya/kyaApi'
import { useKyaLoad } from '../../components/kya/useKyaLoad'
import { VERDICT_CLASS } from '../../components/kya/kyaFormat'

// The API snaps the requested window up to one of exactly these and reports the value it used.
const WINDOWS = [[1, '1 h'], [6, '6 h'], [24, '24 h'], [168, '7 d'], [720, '30 d']]
const Counts = ({ title, counts, children }) => (
  <section className="rounded-xl border border-gray-800 bg-gray-900/60 p-4">
    <h2 className="mb-2 text-sm font-semibold uppercase tracking-wide text-gray-400">{title}</h2>
    <div className="flex flex-wrap gap-3 text-sm">{Object.entries(counts || {}).map(([k, v]) => <span key={k} className="rounded bg-gray-800/60 px-2 py-1 tabular-nums text-gray-200">{k} <span className="text-white">{v}</span></span>)}</div>
    {children}
  </section>
)

export function OverviewBody({ data }) {
  const r = data.requests
  const queue = Object.fromEntries(Object.entries(data.kybQueue || {}).filter(([k]) => k !== 'awaitingSecondReviewer'))
  return (
    <>
      <section className="rounded-xl border border-gray-800 bg-gray-900/60 p-4">
        <h2 className="mb-2 text-sm font-semibold uppercase tracking-wide text-gray-400">Signed requests (last {data.hours} h){r?.truncated ? ' — window truncated at 20,000' : ''}</h2>
        <div className="flex flex-wrap gap-4 text-sm">{Object.entries(r?.verdicts || {}).map(([v, n]) => <span key={v} className={VERDICT_CLASS[v]}>{v} <span className="tabular-nums text-white">{n}</span></span>)}<span className="text-gray-400">verify p95: checkouts {r?.verifyMs?.checkout?.p95 ?? '—'} ms · all routes {r?.verifyMs?.allRoutes?.p95 ?? '—'} ms</span></div>
        <ul className="mt-3 grid gap-1 text-xs text-gray-300 sm:grid-cols-2">{Object.entries(r?.topCodes || {}).map(([c, n]) => <li key={c} className="flex justify-between rounded bg-gray-800/40 px-2 py-1"><span className="font-mono">{c}</span><span className="tabular-nums">{n}</span></li>)}</ul>
      </section>
      <VerificationTiles data={data} />
      <div className="grid gap-4 md:grid-cols-2">
        <Counts title="Operators" counts={data.operators} />
        <Counts title="KYB queue (pending operators)" counts={queue}>
          <p className="mt-2 text-xs text-gray-300">Waiting for a second reviewer. Activation: <span className="tabular-nums text-white">{data.kybQueue?.awaitingSecondReviewer ?? '—'}</span> · Reinstatement: <span className="tabular-nums text-white">{data.reinstatementsAwaitingSecondReviewer ?? '—'}</span></p>
        </Counts>
        <Counts title="Agents" counts={data.agents} />
        <Counts title="Keys" counts={data.keys} />
        <Counts title="Principal credentials" counts={data.credentials} />
        <Counts title="Mandates" counts={data.mandates} />
        {data.farms && <Counts title="Agent farms (nothing blocked)" counts={{ open: data.farms.ACTIVE, closed: data.farms.CLOSED }} />}
        {data.operatorReputation && <Counts title="Operator reputation" counts={{ rated: data.operatorReputation.rated, unrated: data.operatorReputation.unrated, 'not computed': data.operatorReputation.notComputed }} />}
      </div>
    </>
  )
}

export default function KyaOverview() {
  const [hours, setHours] = useState(24)
  const { data, error, loading, reload } = useKyaLoad(`/overview?hours=${hours}`, kyaRequest)
  const shown = data?.hours ?? hours
  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <Bot aria-hidden="true" className="h-7 w-7 text-rose-400" />
          <div>
            <h1 className="text-2xl font-bold text-white">Agents (KYA) — Overview</h1>
            <p className="text-sm text-gray-400">Simulated AI shopping agents sign every request (Ed25519, RFC 9421 shape); operators are verified (simulated KYB) and activated by analysts; principals sign scoped mandates. Each agent checkout is verified again and can raise its Payments score. Counts only here; details on the admin pages.</p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-1">
          {WINDOWS.map(([h, label]) => <button key={h} type="button" aria-pressed={shown === h} onClick={() => setHours(h)} className={`rounded-md px-2 py-1 text-xs ${shown === h ? 'bg-indigo-500/30 text-white' : 'text-gray-400 hover:text-white'}`}>{label}</button>)}
          <button type="button" disabled={loading} onClick={reload} className="ml-2 rounded-md border border-gray-700 px-2 py-1 text-xs text-gray-300 hover:bg-gray-800 disabled:opacity-50">Refresh counts</button>
        </div>
      </div>
      <KyaStatusCard />
      <KyaLoadError error={error} stale={Boolean(data)} busy={loading} onRetry={reload} />
      {!data && !error && <p className="text-sm text-gray-500">Loading counts…</p>}
      {data && <OverviewBody data={data} />}
    </div>
  )
}
