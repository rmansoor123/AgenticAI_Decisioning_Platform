// src/components/trust-safety/governance/AuditLogCard.jsx
import { useEffect, useState } from 'react'
import { Link2, ShieldCheck, ShieldAlert } from 'lucide-react'
import { govRequest, hasAdminToken } from './govApi'
import { arr } from '../lab/labUtils'

/** Append-only, hash-chained audit log (spec §8): write counters, chain verification (open) and entries (admin token). */
export default function AuditLogCard() {
  const [status, setStatus] = useState(null)
  const [verify, setVerify] = useState(null)
  const [entries, setEntries] = useState(null)
  const [error, setError] = useState(null)
  const [busy, setBusy] = useState(false)
  const adminSaved = hasAdminToken()
  useEffect(() => {
    let live = true
    govRequest('/audit/status').then(s => { if (live) setStatus(s) }).catch(e => { if (live) setError(e.message) })
    return () => { live = false }
  }, [])
  const run = async (fn) => { setBusy(true); setError(null); try { await fn() } catch (e) { setError(e.adminRequired ? 'Entries need the admin token (set it on the Review Queue page).' : e.message) } finally { setBusy(false) } }
  return (
    <section id="audit" className="rounded-xl border border-gray-800 bg-gray-900/60 p-4">
      <h2 className="mb-2 flex items-center gap-2 text-sm font-semibold uppercase tracking-wide text-gray-400"><Link2 className="h-4 w-4" />Audit log</h2>
      {status && !status.enabled && <p className="text-sm text-amber-300">Audit log disabled: {String(status.reason || 'migration 021 missing')}</p>}
      {status?.enabled && (
        <p className="text-xs text-gray-400">{status.appended ?? 0} appended this process · {status.retries ?? 0} chain retries ·{' '}
          <span className={status.failed > 0 ? 'font-semibold text-orange-300' : ''}>{status.failed ?? 0} write failure(s){status.failed > 0 ? ` (last ${String(status.lastFailureCode)} at ${String(status.lastFailureAt)}; the audited actions still succeeded)` : ''}</span></p>
      )}
      <div className="mt-3 flex flex-wrap gap-2">
        <button type="button" disabled={busy} onClick={() => run(async () => { setVerify(null); setVerify(await govRequest('/audit/verify')) })} className="rounded-lg border border-gray-700 px-3 py-1.5 text-xs text-gray-200 hover:border-gray-500 disabled:opacity-50">Verify chain</button>
        <button type="button" disabled={busy || !adminSaved} title={adminSaved ? '' : 'Save the admin token on the Review Queue page first'} onClick={() => run(async () => setEntries(await govRequest('/audit?limit=100', { admin: true })))} className="rounded-lg border border-gray-700 px-3 py-1.5 text-xs text-gray-200 hover:border-gray-500 disabled:opacity-50">Load entries (admin)</button>
      </div>
      {verify && (verify.ok
        ? <p className="mt-2 flex items-center gap-1 text-xs text-emerald-300"><ShieldCheck className="h-4 w-4" />Chain intact: {verify.count} entries, head seq {verify.headSeq}, head {String(verify.headHash).slice(0, 16)}… (checked {String(verify.checkedAt)})</p>
        : <p className="mt-2 flex items-center gap-1 text-xs font-semibold text-red-300"><ShieldAlert className="h-4 w-4" />Chain broken at seq {verify.firstBreak?.seq ?? 'unknown'}: {String(verify.firstBreak?.reason ?? 'verification failed')} ({verify.count} valid entries before it)</p>)}
      {error && <p className="mt-2 text-xs text-red-300">{error}</p>}
      {entries && (
        <div className="mt-3 overflow-x-auto">
          <table className="w-full min-w-[760px] text-left text-xs">
            <thead className="text-gray-500"><tr><th className="py-1">Seq</th><th>At</th><th>Type</th><th>Actor</th><th>Subject</th><th>Summary</th><th>Hash</th></tr></thead>
            <tbody>
              {arr(entries).map(e => (
                <tr key={String(e.seq)} className="border-t border-gray-800 align-top text-gray-300">
                  <td className="py-1 tabular-nums">{e.seq}</td><td className="whitespace-nowrap">{String(e.at)}</td><td className="font-mono">{String(e.type)}</td>
                  <td>{String(e.actor)}</td><td className="font-mono">{e.subject ? `${String(e.subject.kind)}:${String(e.subject.id)}` : '—'}</td>
                  <td className="max-w-sm break-words text-gray-400">{JSON.stringify(e.summary ?? {}).slice(0, 400)}</td>
                  <td className="font-mono text-gray-500" title={`prev ${String(e.prevHash)}`}>{String(e.entryHash).slice(0, 10)}…</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  )
}
