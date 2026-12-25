// src/components/kya/KyaStatusCard.jsx — open status (whitelisted counts and codes; never a key or an id). A component the
// server did not report shows a dash, never a zero.
import { Activity } from 'lucide-react'
import { kyaRequest } from './kyaApi'
import { useKyaLoad } from './useKyaLoad'
import KyaLoadError from './KyaLoadError'

const Stat = ({ label, children }) => <div className="rounded-lg bg-gray-800/60 p-3"><div className="text-xs text-gray-500">{label}</div><div className="tabular-nums text-white">{children}</div></div>
const OnOff = ({ part }) => {
  if (!part) return '—'
  return part.enabled ? <span className="text-emerald-300">on</span> : <span className="text-amber-300">off <span className="font-mono text-xs text-gray-300">{part.reason}</span></span>
}
const Ready = ({ store }) => {
  if (typeof store?.available !== 'boolean') return '—'
  return store.available ? <span className="text-emerald-300">ready</span> : <span className="text-amber-300">not ready</span>
}
const PARTS = [['core', 'core'], ['ingress', 'ingress'], ['verifier', 'verifier'], ['replayStore', 'replay store'], ['rateLimits', 'rate limits'], ['events', 'events'], ['monitor', 'monitor']]
const K2_PARTS = [['verification', 'verification'], ['settlement', 'settlement'], ['hijack', 'hijack']]
function Problems({ s, parts }) {
  const problems = parts.flatMap(([key, label]) => [
    s[key]?.statusError ? `${label}: status error ${s[key].statusError}` : null,
    s[key]?.lastFailureCode ? `${label}: last failure ${s[key].lastFailureCode}` : null
  ]).filter(Boolean)
  return problems.length > 0 && <p className="col-span-full text-xs text-amber-300">{problems.join(' · ')}</p>
}

export function StatusGrid({ s }) {
  const v = s.verifier
  return (
    <div className="grid grid-cols-2 gap-3 text-sm sm:grid-cols-4">
      <Stat label="KYA core"><OnOff part={s.core} /></Stat>
      <Stat label="Signed ingress"><OnOff part={s.ingress} /></Stat>
      <Stat label="Replay store"><Ready store={s.replayStore} /></Stat>
      <Stat label="Verify p50 / p95 (ms)">{v?.verifyMs?.p50 ?? '—'} / {v?.verifyMs?.p95 ?? '—'}</Stat>
      <Stat label="Verified / unverified / invalid">{v?.verified ?? '—'} / {v?.unverified ?? '—'} / {v?.invalid ?? '—'}</Stat>
      <Stat label="Rate limited">{v?.rateLimited ?? '—'}</Stat>
      <Stat label="Monitor"><OnOff part={s.monitor} />{s.monitor?.enabled ? <span className="ml-1 text-xs text-gray-400">matched {s.monitor.matched ?? '—'} · unmatched {s.monitor.unmatched ?? '—'}</span> : null}</Stat>
      <Stat label="Events published / failed">{s.events?.published ?? '—'} / {s.events?.failed ?? '—'}</Stat>
      <Stat label="Verification"><OnOff part={s.verification} /></Stat>
      <Problems s={s} parts={[...PARTS, ...K2_PARTS]} />
    </div>
  )
}

/** Verification, settlement and the hijack checks (plan K2). Counts since the gateway started. */
export function VerificationGrid({ s }) {
  const { verification: v, settlement: p, hijack: h } = s
  return (
    <div className="grid grid-cols-2 gap-3 text-sm sm:grid-cols-4">
      <Stat label="Verification"><OnOff part={v} /></Stat>
      <Stat label="Written / failed attempts">{v?.written ?? '—'} / {v?.failed ?? '—'}</Stat>
      <Stat label="Action writes pending">{v?.actionWritePending ?? '—'}</Stat>
      <Stat label="Sweeps cut short (verification / settlement)">{v?.sweepTruncated ?? '—'} / {p?.sweepTruncated ?? '—'}</Stat>
      <Stat label="Issuer events">{typeof p?.issuerReady !== 'boolean' ? '—' : p.issuerReady ? <span className="text-emerald-300">ready</span> : <span className="text-amber-300">not ready</span>}</Stat>
      <Stat label="Issuer events kept for a retry">{p?.retryPending ?? '—'}</Stat>
      <Stat label="Settled / released / conflicts">{p?.settled ?? '—'} / {p?.released ?? '—'} / {p?.conflict ?? '—'}</Stat>
      <Stat label="Hijack checks">{h?.assessed ?? '—'}{h?.degraded > 0 && <span className="ml-1 text-xs text-amber-300">{h.degraded} incomplete</span>}</Stat>
      <Stat label="Page scans incomplete / unavailable">{h?.incomplete ?? '—'} / {h?.unavailable ?? '—'}</Stat>
      <Problems s={s} parts={K2_PARTS} />
    </div>
  )
}

export default function KyaStatusCard({ title = 'Status', Grid = StatusGrid }) {
  const { data, error, loading, reload } = useKyaLoad('/status', kyaRequest)
  return (
    <section className="rounded-xl border border-gray-800 bg-gray-900/60 p-4">
      <div className="mb-3 flex items-center justify-between gap-2">
        <h2 className="flex items-center gap-2 text-sm font-semibold uppercase tracking-wide text-gray-400"><Activity aria-hidden="true" className="h-4 w-4" />{title}</h2>
        <button type="button" disabled={loading} onClick={reload} className="rounded-md px-2 py-1 text-xs text-gray-400 hover:text-white disabled:opacity-50">Refresh status</button>
      </div>
      <KyaLoadError error={error} stale={Boolean(data)} busy={loading} onRetry={reload} />
      {!data && !error && <p className="text-xs text-gray-500">Loading…</p>}
      {data && <Grid s={data} />}
    </section>
  )
}
