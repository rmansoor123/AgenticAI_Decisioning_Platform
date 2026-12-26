// src/pages/kya/KyaVerifications.jsx — Verifications (plan K2 Task 8a): what KYA found on each agent checkout after it was
// answered. The counts are open; the list needs the admin token and holds codes, never a counterparty, a page or its text.
import { useState } from 'react'
import { ShieldCheck } from 'lucide-react'
import KyaLoadError from '../../components/kya/KyaLoadError'
import KyaStatusCard, { VerificationGrid } from '../../components/kya/KyaStatusCard'
import VerificationTiles from '../../components/kya/VerificationTiles'
import VerificationsTable from '../../components/kya/VerificationsTable'
import VerificationDetail from '../../components/kya/VerificationDetail'
import DetectorFigures from '../../components/kya/DetectorFigures'
import { kyaRequest, kyaAdmin, safetyRequest, hasAdminToken } from '../../components/kya/kyaApi'
import { useKyaLoad } from '../../components/kya/useKyaLoad'
import { VERDICT_CLASS, HIJACK_NOTE, policyModeNote, verificationsPath } from '../../components/kya/kyaFormat'

const WINDOWS = [[1, '1 h'], [6, '6 h'], [24, '24 h'], [168, '7 d'], [720, '30 d']]
const RESULTS = ['all', ...Object.keys(VERDICT_CLASS)]
const LEVELS = [[0, 'any hijack level'], [1, 'level 1 and up'], [2, 'level 2 and up'], [3, 'level 3']]
const FIELD = 'rounded-md border border-gray-700 bg-gray-950 px-2 py-1 text-xs text-gray-200'

function VerificationList({ hours }) {
  const [result, setResult] = useState('all')
  const [minLevel, setMinLevel] = useState(0)
  const [cursors, setCursors] = useState([])   // of the pages after the first one, up to the page on screen
  const [openId, setOpenId] = useState(null)
  const { data, error, loading, reload } = useKyaLoad(verificationsPath({ hours, result, minLevel, cursor: cursors.at(-1) ?? null }), kyaAdmin)
  const show = (next) => { setCursors(next); setOpenId(null) }
  return (
    <>
      <div className="flex flex-wrap items-center gap-2">
        <select aria-label="Result" value={result} onChange={e => { setResult(e.target.value); show([]) }} className={FIELD}>{RESULTS.map(r => <option key={r} value={r}>{r === 'all' ? 'all results' : r}</option>)}</select>
        <select aria-label="Hijack level" value={minLevel} onChange={e => { setMinLevel(Number(e.target.value)); show([]) }} className={FIELD}>{LEVELS.map(([n, label]) => <option key={n} value={n}>{label}</option>)}</select>
        <button type="button" disabled={loading} onClick={reload} className="rounded-md border border-gray-700 px-2 py-1 text-xs text-gray-300 hover:bg-gray-800 disabled:opacity-50">Refresh list</button>
      </div>
      <KyaLoadError error={error} stale={Boolean(data)} busy={loading} onRetry={reload} />
      {!data && !error && <p className="text-sm text-gray-500">Loading verifications…</p>}
      {openId && <VerificationDetail key={openId} verificationId={openId} onClose={() => setOpenId(null)} />}
      {data && (
        <section className="overflow-x-auto rounded-xl border border-gray-800 bg-gray-900/60">
          {data.truncated && <p className="px-3 pt-2 text-xs text-amber-300">Only the newest verifications of this window were read (truncated).</p>}
          <VerificationsTable rows={data.verifications} openId={openId} onOpen={id => setOpenId(id === openId ? null : id)} />
        </section>
      )}
      <div className="flex items-center gap-2 px-3 text-xs text-gray-400">
        <button type="button" disabled={cursors.length === 0} onClick={() => show(cursors.slice(0, -1))} className="rounded-md px-2 py-1 hover:text-white disabled:opacity-40">Newer</button>
        <button type="button" disabled={!data?.nextCursor} onClick={() => show([...cursors, data.nextCursor])} className="rounded-md px-2 py-1 hover:text-white disabled:opacity-40">Older</button>
        {data && <span>page {cursors.length + 1} · {data.total} in this window</span>}
      </div>
    </>
  )
}

export default function KyaVerifications() {
  const [hours, setHours] = useState(24)
  const admin = hasAdminToken()
  const { data, error, loading, reload } = useKyaLoad(`/overview?hours=${hours}`, kyaRequest)
  const policies = useKyaLoad('/policies', safetyRequest)
  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <ShieldCheck aria-hidden="true" className="h-7 w-7 text-rose-400" />
          <div>
            <h1 className="text-2xl font-bold text-white">Agents (KYA) — Verifications</h1>
            <p className="text-sm text-gray-400">Each checkout an AI agent signs is checked again after it was answered: the signature result, the principal&apos;s mandate, the operator&apos;s standing and the pages the agent read. Payments uses the result to raise a score, never to lower one.</p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-1">
          {WINDOWS.map(([h, label]) => <button key={h} type="button" aria-pressed={hours === h} onClick={() => setHours(h)} className={`rounded-md px-2 py-1 text-xs ${hours === h ? 'bg-indigo-500/30 text-white' : 'text-gray-400 hover:text-white'}`}>{label}</button>)}
          <button type="button" disabled={loading} onClick={() => { reload(); policies.reload() }} className="ml-2 rounded-md border border-gray-700 px-2 py-1 text-xs text-gray-300 hover:bg-gray-800 disabled:opacity-50">Refresh counts</button>
        </div>
      </div>
      <div role="note" className="space-y-1 rounded-xl border border-amber-500/30 bg-amber-500/10 p-4 text-sm text-amber-200">
        <p>{HIJACK_NOTE}</p>
        <p>{policyModeNote(policies.error ? null : policies.data)}</p>
      </div>
      <KyaLoadError error={error} stale={Boolean(data)} busy={loading} onRetry={reload} />
      {!data && !error && <p className="text-sm text-gray-500">Loading counts…</p>}
      {data && <VerificationTiles data={data} />}
      {admin ? <VerificationList key={hours} hours={hours} /> : <p className="text-sm text-gray-500">Single verifications need the admin token. Save it on the Review Queue page first.</p>}
      {admin && <DetectorFigures />}
      <KyaStatusCard title="Verification status" Grid={VerificationGrid} />
    </div>
  )
}
