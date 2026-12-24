// src/pages/ato/SellerSecurityTimeline.jsx — Seller Security Timeline (spec §11, ATO-1). Admin token only; contact and bank
// values arrive masked; user agents and cities are untrusted text and are rendered as React children only.
import { useEffect, useState } from 'react'
import { useResetOnChange } from '../../hooks/useResetOnChange'
import { Link, useParams } from 'react-router-dom'
import { ArrowLeft, Fingerprint, MonitorSmartphone, KeyRound, ListOrdered, Activity, ShieldCheck, Workflow, Lock } from 'lucide-react'
import { atoRequest, hasAdminToken, BAND_CLASS } from '../../components/ato/atoApi'
import { fmtTime, factorsText, POLICY_LABELS } from '../../components/ato/atoFormat'

// Same shape the API accepts (ENTITY_ID_RE); anything else is never sent to the server.
const SELLER_ID_RE = /^[A-Za-z0-9:_.-]{1,128}$/

const Band = ({ band }) => (band ? <span className={`rounded px-1.5 py-0.5 ${BAND_CLASS[band] || ''}`}>{band}</span> : <span className="text-gray-600">—</span>)
const Section = ({ icon: Icon, title, children }) => (
  <section className="rounded-xl border border-gray-800 bg-gray-900/60 p-4">
    <h2 className="mb-2 flex items-center gap-2 text-sm font-semibold uppercase tracking-wide text-gray-400"><Icon className="h-4 w-4" />{title}</h2>
    {children}
  </section>
)

export default function SellerSecurityTimeline() {
  const { sellerId } = useParams()
  const [data, setData] = useState(null)
  const [error, setError] = useState(null)
  const admin = hasAdminToken()
  const validId = SELLER_ID_RE.test(sellerId || '')
  useResetOnChange([sellerId, admin, validId].join('|'), () => setData(null))
  useEffect(() => {
    if (!admin || !validId) return
    let live = true
    atoRequest(`/sellers/${encodeURIComponent(sellerId)}/timeline`, { admin: true })
      .then(d => { if (live) { setData(d); setError(null) } })
      .catch(e => { if (live) setError(e.status === 404 ? 'This seller is not part of any simulator run.' : e.adminRequired ? 'The admin token was rejected (set it on the Review Queue page).' : e.message) })
    return () => { live = false }
  }, [sellerId, admin, validId])
  const idt = data?.identity
  const maxScore = Math.max(1, ...(data?.scoreHistory || []).map(s => s.value))
  return (
    <div className="space-y-6">
      <div className="flex items-center gap-3">
        <Link to="/ato" className="text-gray-400 hover:text-white" aria-label="Back to the ATO Overview"><ArrowLeft className="h-5 w-5" /></Link>
        <Fingerprint className="h-7 w-7 text-orange-400" />
        <div>
          <h1 className="text-2xl font-bold text-white">Seller Security Timeline</h1>
          <p className="font-mono text-sm text-gray-400">{sellerId}</p>
        </div>
      </div>
      {!validId && <p className="text-sm text-red-300">This is not a valid seller id.</p>}
      {validId && !admin && <p className="text-sm text-gray-400">This page needs the admin token. Save it on the Review Queue page first.</p>}
      {error && <p className="text-sm text-red-300">{error}</p>}
      {idt && (
        <Section icon={KeyRound} title="Identity">
          <div className="grid grid-cols-2 gap-3 text-sm md:grid-cols-4">
            {[['Email', idt.email], ['Phone', idt.phone], ['MFA', idt.mfa?.enabled ? idt.mfa.method : 'none'], ['Bank', idt.bank], ['State', idt.state], ['Password changed', fmtTime(idt.passwordChangedAt)], ['Run', idt.runId], ['Simulated', idt.simulated ? 'yes' : 'no']].map(([k, v]) => (
              <div key={k}><div className="text-xs text-gray-500">{k}</div><div className="text-gray-200">{v ?? '—'}</div></div>
            ))}
          </div>
        </Section>
      )}
      {data && (
        <>
          <Section icon={Activity} title={`Score history (${data.scoreHistory.length})`}>
            {data.scoreHistory.length === 0 ? <p className="text-sm text-gray-500">No scored events.</p> : (
              <div className="flex h-24 items-end gap-px overflow-x-auto" aria-label="Score history">
                {data.scoreHistory.map((s, i) => (
                  <div key={`${s.ts}-${i}`} title={`${fmtTime(s.ts)} ${s.type}: ${s.value} (${s.band})`} className={`w-1.5 shrink-0 rounded-t ${s.band === 'high' ? 'bg-red-500/70' : s.band === 'grey' ? 'bg-amber-500/70' : 'bg-emerald-500/60'}`} style={{ height: `${Math.max(4, Math.round((s.value / maxScore) * 100))}%` }} />
                ))}
              </div>
            )}
          </Section>
          {data.preventionMigrationRequired && <p className="text-sm text-amber-300">Prevention tables are missing: apply migration 023. Actions, kill chain and holds below are empty until then.</p>}
          {data.killChain && (
            <Section icon={Workflow} title={`Kill chain (stage ${data.killChain.stage}, score ${data.killChain.score})`}>
              <div className="flex flex-wrap gap-2 text-xs">
                {(data.killChain.hits || []).map((h, i) => <span key={`${h.stage}-${h.ts}-${i}`} className="rounded bg-gray-800 px-2 py-1 text-gray-300">{h.stage} · {fmtTime(h.ts)}</span>)}
              </div>
              <p className="mt-2 text-xs text-gray-500">Reasons: {(data.killChain.reasons || []).join(', ') || '—'}</p>
            </Section>
          )}
          <Section icon={ShieldCheck} title={`Prevention actions (${(data.actions || []).length}, last 30 days)`}>
            <p className="mb-2 text-xs text-gray-500">Actions in shadow are would-have records: nothing was applied unless the outcome says applied. The agent reviewer can only raise a band.</p>
            {(data.actions || []).length === 0 ? <p className="text-sm text-gray-500">No actions recorded.</p> : (
              <div className="max-h-80 overflow-auto">
                <table className="w-full min-w-[820px] text-left text-xs">
                  <thead className="text-gray-500"><tr><th className="py-1">At</th><th>Policy</th><th>Mode</th><th>Outcome</th><th>Event</th><th className="text-right">Score</th><th>Band</th><th>Stage</th><th>Agent</th><th>Reasons</th></tr></thead>
                  <tbody>
                    {data.actions.map(a => (
                      <tr key={a.actionId} className="border-t border-gray-800 align-top text-gray-300">
                        <td className="whitespace-nowrap py-1">{fmtTime(a.ts)}</td><td>{POLICY_LABELS[a.policyId] ?? a.policyId}</td><td>{a.mode}</td><td>{a.outcome}</td>
                        <td className="font-mono">{a.eventType}</td><td className="text-right tabular-nums">{a.score ?? '—'}</td><td><Band band={a.effectiveBand} /></td><td>{a.killChainStage ?? '—'}</td>
                        <td>{a.agentReview ? (a.agentReview.verdict ?? `skipped: ${a.agentReview.reason ?? '—'}`) : '—'}</td>
                        <td className="max-w-xs text-gray-400">{(a.reasonCodes || []).slice(0, 5).join(', ')}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Section>
          <Section icon={Lock} title={`Payout holds (${(data.holds || []).length}, last 30 days)`}>
            {(data.holds || []).length === 0 ? <p className="text-sm text-gray-500">No payout holds recorded.</p> : (
              <div className="overflow-x-auto">
                <table className="w-full min-w-[720px] text-left text-xs">
                  <thead className="text-gray-500"><tr><th className="py-1">Held at</th><th>Status</th><th className="text-right">Amount</th><th>Expires (effective)</th><th>Initial expiry</th><th>Extended until</th><th>Mode</th><th>Released</th></tr></thead>
                  <tbody>
                    {data.holds.map(h => (
                      <tr key={h.holdId} className="border-t border-gray-800 text-gray-300">
                        <td className="whitespace-nowrap py-1">{fmtTime(h.heldAt)}</td><td>{h.status}</td><td className="text-right tabular-nums">{h.amount ?? '—'}</td>
                        <td className="whitespace-nowrap">{fmtTime(h.expiresAt)}</td><td className="whitespace-nowrap">{fmtTime(h.initialExpiresAt)}</td>
                        <td className="whitespace-nowrap">{h.extendedUntil ? fmtTime(h.extendedUntil) : '—'}</td><td>{h.mode ?? '—'}</td>
                        <td className="whitespace-nowrap">{h.releasedAt ? `${fmtTime(h.releasedAt)}${h.releaseReason ? ` (${h.releaseReason})` : ''}` : '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Section>
          <Section icon={ListOrdered} title={`Events (${data.events.length}, newest first)`}>
            <div className="max-h-[420px] overflow-auto">
              <table className="w-full min-w-[900px] text-left text-xs">
                <thead className="sticky top-0 bg-gray-900 text-gray-500"><tr><th className="py-1">At</th><th>Type</th><th>Session</th><th>Device</th><th>IP / network</th><th>Place</th><th>Change</th><th className="text-right">Score</th><th>Band</th><th>Top factors</th></tr></thead>
                <tbody>
                  {data.events.map(e => (
                    <tr key={e.eventId} className="border-t border-gray-800 align-top text-gray-300">
                      <td className="whitespace-nowrap py-1">{fmtTime(e.ts)}</td><td className="font-mono">{e.type}</td>
                      <td className="font-mono text-gray-500">{e.sessionId ?? '—'}</td><td className="font-mono text-gray-500">{e.deviceId ?? '—'}</td>
                      <td className="whitespace-nowrap">{e.ip ?? '—'} <span className="text-gray-500">{e.networkType ?? ''}</span></td>
                      <td>{[e.city, e.country].filter(Boolean).join(', ') || '—'}</td>
                      <td>{e.change ? `${e.change.field}: ${typeof e.change.after === 'object' && e.change.after ? e.change.after.method : e.change.after}` : '—'}</td>
                      <td className="text-right tabular-nums">{e.score ? e.score.value : '—'}</td><td><Band band={e.score?.band} /></td>
                      <td className="max-w-xs text-gray-400">{factorsText(e.score?.factors)}{e.score?.critical?.length ? ` · critical: ${e.score.critical.join(', ')}` : ''}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Section>
          <Section icon={KeyRound} title={`Change journal (${data.journal.length}, append-only)`}>
            {data.journal.length === 0 ? <p className="text-sm text-gray-500">No changes recorded.</p> : (
              <div className="overflow-x-auto">
                <table className="w-full min-w-[640px] text-left text-xs">
                  <thead className="text-gray-500"><tr><th className="py-1">At</th><th>Field</th><th>Before</th><th>After</th><th>Actor</th><th>Session</th></tr></thead>
                  <tbody>
                    {data.journal.map(j => (
                      <tr key={j.entryId} className="border-t border-gray-800 text-gray-300">
                        <td className="whitespace-nowrap py-1">{fmtTime(j.ts)}</td><td>{j.field}</td>
                        <td>{typeof j.before === 'object' && j.before ? (j.before.enabled ? j.before.method : 'none') : (j.before ?? '—')}</td>
                        <td>{typeof j.after === 'object' && j.after ? (j.after.enabled ? j.after.method : 'none') : (j.after ?? '—')}</td>
                        <td>{j.actor}</td><td className="font-mono text-gray-500">{j.sessionId ?? '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Section>
          <div className="grid gap-6 lg:grid-cols-2">
            <Section icon={Activity} title={`Sessions (${data.sessions.length})`}>
              <div className="max-h-80 overflow-auto">
                <table className="w-full min-w-[560px] text-left text-xs">
                  <thead className="text-gray-500"><tr><th className="py-1">Created</th><th>Status</th><th>Place</th><th>IP</th><th className="text-right">Risk</th><th>Band</th></tr></thead>
                  <tbody>
                    {data.sessions.map(s => (
                      <tr key={s.sessionId} className="border-t border-gray-800 text-gray-300" title={s.userAgent ?? ''}>
                        <td className="whitespace-nowrap py-1">{fmtTime(s.createdAt)}</td><td>{s.status}</td>
                        <td>{[s.city, s.country].filter(Boolean).join(', ') || '—'}</td><td>{s.ip ?? '—'}</td>
                        <td className="text-right tabular-nums">{s.riskScore ?? '—'}</td><td><Band band={s.riskBand} /></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </Section>
            <Section icon={MonitorSmartphone} title={`Devices (${data.devices.length})`}>
              <table className="w-full text-left text-xs">
                <thead className="text-gray-500"><tr><th className="py-1">Device</th><th>Trust</th><th className="text-right">Logins</th><th className="text-right">Failed</th><th className="text-right">MFA prompts</th><th>First seen</th><th>Last seen</th></tr></thead>
                <tbody>
                  {data.devices.map(d => (
                    <tr key={d.deviceId} className="border-t border-gray-800 text-gray-300">
                      <td className="py-1 font-mono">{d.deviceId}</td><td>{d.trust}</td>
                      <td className="text-right tabular-nums">{d.loginCount}</td><td className="text-right tabular-nums">{d.failedLoginCount}</td><td className="text-right tabular-nums">{d.challengeCount}</td>
                      <td className="whitespace-nowrap">{fmtTime(d.firstSeen)}</td><td className="whitespace-nowrap">{fmtTime(d.lastSeen)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </Section>
          </div>
        </>
      )}
    </div>
  )
}
