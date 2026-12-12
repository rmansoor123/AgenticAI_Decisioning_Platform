// src/components/trust-safety/governance/AppealsCard.jsx
import { useEffect, useState } from 'react'
import { Gavel } from 'lucide-react'
import { govRequest, hasAdminToken } from './govApi'
import { maskToken } from './govFormat'
import { reviewerHeaders, loadReviewerToken, saveReviewerToken } from '../adminToken'
import { arr, pct } from '../lab/labUtils'

/**
 * Seller appeals (spec §8). The queue, appeal text and metrics need the admin token; a decision also needs the per-reviewer
 * token (issued by `npm run safety:reviewers`). The server refuses reviewers who already reviewed the content. Appeal text
 * is seller-written: rendered as plain React children only. The reviewer token is shown masked and never logged.
 */
export default function AppealsCard() {
  const [token, setToken] = useState(loadReviewerToken())
  const [draft, setDraft] = useState('')
  const [status, setStatus] = useState('open')
  const [list, setList] = useState(null)
  const [metrics, setMetrics] = useState([])
  const [detail, setDetail] = useState(null)
  const [form, setForm] = useState({ outcome: '', note: '', applyToHold: false })
  const [confirming, setConfirming] = useState(false)
  const [message, setMessage] = useState(null)
  const [error, setError] = useState(null)
  const [reloadKey, setReloadKey] = useState(0)

  useEffect(() => {
    let live = true
    ;(async () => {
      try {
        const l = await govRequest(`/appeals?status=${encodeURIComponent(status)}`, { admin: true })
        if (live) { setList(l); setError(null) }
      } catch (e) {
        if (live) { setList(null); setError(e.adminRequired ? 'The appeals queue needs the admin token (set it on the Review Queue page).' : e.message) }
      }
      if (!hasAdminToken()) { if (live) setMetrics([]); return }
      try {
        const m = arr(await govRequest('/appeals/metrics', { admin: true })).filter(x => x.filed > 0)
        if (live) setMetrics(m)
      } catch { if (live) setMetrics([]) }
    })()
    return () => { live = false }
  }, [status, reloadKey])

  const saveToken = () => { const v = draft.trim(); if (!v) return; saveReviewerToken(v); setToken(v); setDraft('') }
  const clearToken = () => { saveReviewerToken(''); setToken(''); setDraft(''); setConfirming(false) }

  const open = async (appealId) => {
    setMessage(null); setError(null); setConfirming(false); setForm({ outcome: '', note: '', applyToHold: false })
    try { setDetail(await govRequest(`/appeals/${encodeURIComponent(appealId)}`, { admin: true })) } catch (e) { setError(e.message) }
  }
  const submit = async () => {
    const a = detail.appeal
    try {
      const decided = await govRequest(`/appeals/${encodeURIComponent(a.appealId)}/decision`, { method: 'POST', admin: true, headers: reviewerHeaders(), body: form })
      setDetail({ ...detail, appeal: decided })
      setMessage(`Decided: ${decided.decision.outcome} by ${decided.decision.reviewerId}${decided.decision.labelId ? `; label ${decided.decision.labelId}` : ' (no policy: no label)'}.`)
      setError(null)
      setConfirming(false)
      setReloadKey(k => k + 1)
    } catch (e) {
      setConfirming(false)
      setError(e.reviewerRequired ? 'A valid reviewer token is required.' : e.message === 'second_reviewer_required' ? 'You already reviewed this content: a different reviewer must decide the appeal.' : e.message)
    }
  }
  const a = detail?.appeal
  const canApply = a && a.targetType === 'message' && a.enforcement === 'held' && a.status === 'open'
  const isListing = a && a.targetType === 'listing'
  const windowDays = metrics[0]?.windowDays ?? 30
  return (
    <section id="appeals" className="rounded-xl border border-gray-800 bg-gray-900/60 p-4">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <h2 className="flex items-center gap-2 text-sm font-semibold uppercase tracking-wide text-gray-400"><Gavel className="h-4 w-4" />Seller appeals</h2>
        <div className="flex flex-wrap items-center gap-2">
          <select aria-label="Appeal status" value={status} onChange={e => setStatus(e.target.value)} className="rounded border border-gray-700 bg-gray-950 px-2 py-1 text-xs text-gray-200"><option value="open">open</option><option value="decided">decided</option></select>
          {token
            ? (
              <span className="flex items-center gap-2 text-xs text-gray-400">
                Reviewer token <span className="font-mono text-gray-300">{maskToken(token)}</span>
                <button type="button" onClick={clearToken} className="rounded border border-gray-700 px-2 py-0.5 text-gray-300 hover:border-gray-500">Clear</button>
              </span>
            )
            : (
              <span className="flex items-center gap-1">
                <input aria-label="Reviewer token" type="password" autoComplete="off" value={draft} onChange={e => setDraft(e.target.value)} placeholder="Reviewer token" className="rounded-lg border border-gray-700 bg-gray-950 px-3 py-1 text-xs text-gray-100" />
                <button type="button" disabled={!draft.trim()} onClick={saveToken} className="rounded border border-gray-700 px-2 py-1 text-xs text-gray-300 hover:border-gray-500 disabled:opacity-50">Save</button>
              </span>
            )}
        </div>
      </div>
      <p className="mb-2 text-[10px] text-gray-500">The reviewer token is stored in this browser only (localStorage), shown masked, and sent only as a request header on a decision.</p>
      {error && <p className="mb-2 text-xs text-red-300">{error}</p>}
      <div className="grid gap-4 lg:grid-cols-3">
        <div className="space-y-1">
          {list && list.length === 0 && <p className="text-xs text-gray-500">No {status} appeals.</p>}
          {arr(list).map(x => (
            <button key={String(x.appealId)} type="button" onClick={() => open(x.appealId)} className="block w-full rounded px-2 py-1 text-left text-xs text-gray-300 hover:bg-gray-800">
              <span className="font-mono">{String(x.appealId)}</span> · {String(x.targetType)} · {String(x.policyId ?? 'no policy')}<div className="text-[10px] text-gray-500">{String(x.filedAt)}</div>
            </button>
          ))}
        </div>
        <div className="rounded-lg border border-gray-800 p-3 lg:col-span-2">
          {!a && <p className="text-xs text-gray-500">Select an appeal.</p>}
          {a && (
            <>
              <div className="text-xs text-gray-400"><span className="font-mono text-gray-200">{String(a.appealId)}</span> · {String(a.targetType)} {String(a.targetId)} · {String(a.enforcement)} · seller {String(a.sellerId)} · policy {String(a.policyId ?? '—')}</div>
              <p className="mt-2 whitespace-pre-wrap break-words rounded bg-gray-950 p-2 text-sm text-gray-200">{String(a.text)}</p>
              {detail.verdict && <div className="mt-2 text-[11px] text-gray-500">Verdict {String(detail.verdict.verdictId)}: action {String(detail.verdict.action)}, would-be {String(detail.verdict.wouldBeAction)}, triggered {String(detail.verdict.triggeredPolicyId ?? '—')}</div>}
              <div className="mt-1 text-[11px] text-gray-500">Earlier reviewers (cannot decide; the server re-checks): {arr(a.priorReviewersAtFiling).join(', ') || 'none (automated enforcement)'}</div>
              {a.status === 'decided' && (
                <div className="mt-2 text-xs text-gray-300">
                  Decided {String(a.decision?.outcome)} by {String(a.decision?.reviewerId)} at {String(a.decision?.at)}{a.decision?.note ? <> — <span className="text-gray-400">{String(a.decision.note)}</span></> : null}
                  {a.decision?.applied?.kind === 'message_hold' && <div className="text-emerald-300">Applied to the held message through the existing review-label path.</div>}
                  {a.decision?.nextStep?.kind === 'human_route' && (
                    <div className="text-amber-300">
                      Not applied automatically. Existing route: {String(a.decision.nextStep.route)}.
                      {a.decision.nextStep.caveat ? <> Caveat: {String(a.decision.nextStep.caveat)}.</> : null}
                    </div>
                  )}
                  {a.decision?.nextStep?.kind === 'none' && <div className="text-amber-300">{String(a.decision.nextStep.reason)}</div>}
                </div>
              )}
              {a.status === 'open' && (
                <div className="mt-3 space-y-2 text-xs text-gray-300">
                  <div className="flex gap-4">
                    {['overturned', 'upheld'].map(o => <label key={o} className="flex items-center gap-1"><input type="radio" name="outcome" checked={form.outcome === o} onChange={() => setForm({ ...form, outcome: o })} />{o === 'overturned' ? 'Overturn (false positive)' : 'Uphold (violation)'}</label>)}
                  </div>
                  <textarea aria-label="Decision note" value={form.note} maxLength={1000} onChange={e => setForm({ ...form, note: e.target.value })} placeholder="Note (optional, stored PII-redacted)" className="h-16 w-full rounded border border-gray-700 bg-gray-950 p-2 text-xs text-gray-100" />
                  {canApply && (
                    <label className="flex items-start gap-2">
                      <input type="checkbox" className="mt-0.5" checked={form.applyToHold} onChange={e => setForm({ ...form, applyToHold: e.target.checked })} />
                      <span>Also apply this outcome to the held message (off by default). Uses the existing review-label path: overturn delivers it, uphold blocks it.</span>
                    </label>
                  )}
                  {isListing && <p className="text-[11px] text-amber-300/80">Listings are never changed by a decision. If overturned, the existing status route can restore it, but the scanner safety record stays and later system writes re-suspend the listing (no route clears it).</p>}
                  {!token && <p className="text-[11px] text-gray-500">Save a reviewer token above to decide.</p>}
                  {!confirming
                    ? <button type="button" disabled={!form.outcome || !token} onClick={() => setConfirming(true)} className="rounded-lg border border-gray-700 px-3 py-1.5 hover:border-gray-500 disabled:opacity-50">Review decision</button>
                    : (
                      <div className="rounded border border-amber-500/40 bg-amber-500/5 p-2">
                        <div>Record "{form.outcome}" as a label{form.applyToHold ? ' and apply it to the held message' : ''}? Policy and containment modes are not changed.</div>
                        <div className="mt-2 flex gap-2">
                          <button type="button" onClick={submit} className="rounded bg-amber-600 px-3 py-1 text-white">Confirm</button>
                          <button type="button" onClick={() => setConfirming(false)} className="rounded border border-gray-700 px-3 py-1">Cancel</button>
                        </div>
                      </div>
                    )}
                </div>
              )}
              {message && <p className="mt-2 text-xs text-emerald-300">{message}</p>}
            </>
          )}
        </div>
      </div>
      {metrics.length > 0 && (
        <div className="mt-4 overflow-x-auto">
          <div className="text-[10px] uppercase tracking-wide text-gray-500">Appeal outcomes by policy (appeals filed in the last {windowDays} days; precision uses labels from the same {windowDays}-day window)</div>
          <table className="w-full min-w-[600px] text-left text-xs">
            <thead className="text-gray-500"><tr><th className="py-1">Policy</th><th>Filed</th><th>Open</th><th>Upheld</th><th>Overturned</th><th>Overturn rate</th><th>Precision (appeal-adjusted)</th><th>Precision (review only)</th></tr></thead>
            <tbody>{metrics.map(m => <tr key={String(m.policyId)} className="border-t border-gray-800 text-gray-300"><td className="py-1 font-mono">{String(m.policyId)}</td><td>{m.filed}</td><td>{m.open}</td><td>{m.upheld}</td><td>{m.overturned}</td><td>{pct(m.overturnRate)}</td><td>{pct(m.precisionAppealAdjusted)}</td><td>{pct(m.precisionReviewOnly)}</td></tr>)}</tbody>
          </table>
          <p className="mt-1 text-[10px] text-gray-500">Counts cover the most recent appeals the server loads (up to 500), restricted to the window above.</p>
        </div>
      )}
    </section>
  )
}
