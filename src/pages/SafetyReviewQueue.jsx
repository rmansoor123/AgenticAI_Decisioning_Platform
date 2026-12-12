import { useState, useEffect, useCallback, useMemo, useRef } from 'react'
import { useSearchParams, Link } from 'react-router-dom'
import { ClipboardCheck, CheckCircle2, XCircle, HelpCircle, RefreshCw, TrendingDown, Lock, Check, Image as ImageIcon, Gavel } from 'lucide-react'
import { safeJson } from '../utils/api'
import VerdictView from '../components/trust-safety/VerdictView'
import { adminHeaders, loadActor, saveActor, loadAdminToken, saveAdminToken } from '../components/trust-safety/adminToken'

const API = '/api/trust-safety'
const UNREACHABLE = 'Could not reach the server'
const PRIORITY = { CRITICAL: 'bg-red-500/15 text-red-300', HIGH: 'bg-orange-500/15 text-orange-300', MEDIUM: 'bg-amber-500/15 text-amber-300', LOW: 'bg-gray-700 text-gray-300' }
const pct = (v) => (v === null || v === undefined ? '—' : `${(v * 100).toFixed(1)}%`)

class RequestError extends Error {
  constructor(message, { adminRequired = false } = {}) { super(message); this.adminRequired = adminRequired }
}

// Network/JSON failures collapse to a generic message; API errors keep their detail.
async function request(url, options) {
  let resp, res
  try {
    resp = await fetch(url, options)
    res = await safeJson(resp)
  } catch { throw new RequestError(UNREACHABLE) }
  if (!resp.ok || !res?.success) throw new RequestError(res?.detail || res?.error || `Request failed (${resp.status})`, { adminRequired: res?.adminRequired === true || resp.status === 401 })
  return res.data
}
// Review cases, labels and label metrics expose private messages: every read sends the admin token.
const getJson = (path) => request(`${API}${path}`, { headers: adminHeaders() })
const postJson = (path, body) => request(`${API}${path}`, { method: 'POST', headers: adminHeaders(), body: JSON.stringify(body) })
const isMessageCase = (c) => c?.entityType === 'message'
// Any case backed by a stored verdict (messages, content scans, sampled cases) takes violation / false-positive labels.
// Message holds stay labellable without a verdict (e.g. check_failed holds), as in b2a.
const isLabellable = (c) => isMessageCase(c) || !!c?.verdictId
const CHECKPOINT_LABELS = {
  LISTING_SAFETY_REVIEW: 'Listing', IMAGE_SAFETY_REVIEW: 'Image', DOCUMENT_SAFETY_REVIEW: 'Document', REVIEW_SAFETY_REVIEW: 'Review',
  MESSAGE_REVIEW: 'Message', SAFETY_APPROVAL: 'Agent approval', POLICY_DEMOTION: 'Policy demotion', SAFETY_REVIEW: 'Safety review'
}
const checkpointLabel = (cp) => CHECKPOINT_LABELS[cp] || cp || '—'
const MEDIA_CASE_CHECKPOINTS = ['IMAGE_SAFETY_REVIEW', 'DOCUMENT_SAFETY_REVIEW']
const hasCaseMedia = (c) => !!c?.scanId && MEDIA_CASE_CHECKPOINTS.includes(c.checkpoint)

function SampledBadge({ c }) {
  if (!c?.sampled) return null
  return <span className="rounded bg-violet-500/15 px-1.5 py-0.5 text-[10px] text-violet-300" title="Randomly sampled from non-holding verdicts for label coverage">Sampled{c.sampleStratum ? ` · ${c.sampleStratum}` : ''}</span>
}

// Scan media (ID documents are personal data) loads only on an explicit click and is never cached.
function CaseMedia({ scanId, checkpoint }) {
  const [media, setMedia] = useState(null)
  const [error, setError] = useState(null)
  const [busy, setBusy] = useState(false)
  const load = async () => {
    setBusy(true); setError(null)
    try { setMedia(await getJson(`/scans/${encodeURIComponent(scanId)}/media`)) } catch (e) { setError(e.message) } finally { setBusy(false) }
  }
  return (
    <div className="mt-3 space-y-2">
      {media
        ? (typeof media.dataUrl === 'string' && media.dataUrl.startsWith('data:image/')
          ? <img src={media.dataUrl} alt="Scanned media" className="max-h-[28rem] max-w-full rounded border border-gray-800" />
          : <p className="text-xs text-red-300">The media is not a displayable image.</p>)
        : <button type="button" disabled={busy} onClick={load} className="flex items-center gap-1 rounded-lg border border-gray-700 px-3 py-1.5 text-xs text-gray-200 hover:bg-gray-800 disabled:opacity-50"><ImageIcon className="h-3.5 w-3.5" />{busy ? 'Loading…' : 'Show media'}</button>}
      {media && <button type="button" onClick={() => setMedia(null)} className="text-[11px] text-gray-400 hover:text-gray-200">Hide media</button>}
      {!media && checkpoint === 'DOCUMENT_SAFETY_REVIEW' && <p className="text-[11px] text-gray-500">ID document: personal data, loaded only on request.</p>}
      {error && <p role="alert" className="text-xs text-red-300">Media: {error}</p>}
    </div>
  )
}

function LabelForm({ detail, policyOptions, actor, onLabelled, setError, setNotice, isCurrent }) {
  const policies = useMemo(() => {
    if (detail.verdict) {
      return [...(detail.verdict.policyResults || [])].sort((a, b) => (b.score || 0) - (a.score || 0)).map(r => r.policyId)
    }
    const ids = [...policyOptions]
    if (detail.case.triggeredPolicyId && !ids.includes(detail.case.triggeredPolicyId)) ids.unshift(detail.case.triggeredPolicyId)
    return ids
  }, [detail, policyOptions])
  const [policyId, setPolicyId] = useState(detail.case.triggeredPolicyId || policies[0] || '')
  const [note, setNote] = useState('')
  const [addToExemplars, setAddToExemplars] = useState(false)
  const [busy, setBusy] = useState(false)
  const busyRef = useRef(false)
  useEffect(() => { if (!policies.includes(policyId)) setPolicyId(detail.case.triggeredPolicyId && policies.includes(detail.case.triggeredPolicyId) ? detail.case.triggeredPolicyId : policies[0] || '') }, [policies, policyId, detail.case.triggeredPolicyId])

  const submit = async (label) => {
    if (busyRef.current) return
    if (!actor.trim()) { setError('Enter your name as reviewer first'); return }
    if (!policyId) { setError('Choose the policy this label is about'); return }
    const caseId = detail.case.caseId
    busyRef.current = true; setBusy(true); setError(null); setNotice(null)
    try {
      const data = await postJson(`/review/cases/${encodeURIComponent(caseId)}/label`, { actor, label, policyId, note, addToExemplars: addToExemplars && label !== 'needs_context' })
      // The reviewer may have switched cases while this was in flight: do not report into the new case.
      if (!isCurrent(caseId)) { await onLabelled(caseId); return }
      setNote(''); setAddToExemplars(false)
      const bits = [`Recorded "${label}" for ${policyId}.`]
      if (data?.supersededLabelIds?.length) bits.push(`Replaced ${data.supersededLabelIds.length} earlier label(s) for this policy.`)
      if (data?.exemplar) bits.push('Added to exemplars.')
      if (data?.exemplarError) bits.push(`Label saved, but the exemplar was not added: ${data.exemplarError}`)
      setNotice(bits.join(' '))
      await onLabelled(caseId)
    } catch (e) { if (isCurrent(caseId)) setError(e.message) } finally { busyRef.current = false; setBusy(false) }
  }

  const noVerdict = !detail.verdict
  const labellable = isLabellable(detail.case)
  const messageCase = isMessageCase(detail.case)
  const resolved = detail.case.status === 'RESOLVED'
  return (
    <section className="space-y-3 rounded-xl border border-gray-800 bg-gray-900/60 p-4">
      <h3 className="text-sm font-semibold text-gray-200">{resolved ? 'Relabel' : 'Label'}</h3>
      {resolved && <p className="text-xs text-gray-400">Resolved as {detail.case.resolution?.label || '—'} by {detail.case.resolution?.reviewer || '—'}. A new label for the same policy replaces the earlier one.</p>}
      {!labellable && <p className="text-xs text-gray-400">This case has no stored verdict, so violation / false-positive labels do not apply. Use “Needs context” or acknowledge it below.</p>}
      {noVerdict && <p className="text-xs text-amber-300/80">This case has no stored verdict, so its label has no policy version and will not count as promotion-gate evidence.</p>}
      <form onSubmit={e => e.preventDefault()} className="space-y-3">
        <div className="flex flex-wrap items-center gap-2">
          <select aria-label="Policy this label is about" value={policyId} onChange={e => setPolicyId(e.target.value)} className="rounded-lg border border-gray-700 bg-gray-950 px-3 py-1.5 font-mono text-xs text-gray-100">
            {policies.length === 0 && <option value="">No policies</option>}
            {policies.map(id => <option key={id} value={id}>{id}</option>)}
          </select>
          {messageCase && <label className="flex items-center gap-1 text-xs text-gray-400"><input type="checkbox" checked={addToExemplars} onChange={e => setAddToExemplars(e.target.checked)} />Add to exemplars (violation / false positive only)</label>}
        </div>
        <textarea aria-label="Label note" value={note} onChange={e => setNote(e.target.value)} maxLength={2000} rows={2} placeholder="Note (optional)" className="w-full rounded-lg border border-gray-700 bg-gray-950 px-3 py-1.5 text-sm text-gray-100" />
        <div className="flex flex-wrap gap-2">
          {labellable && <button type="button" disabled={busy} onClick={() => submit('violation')} className="flex items-center gap-1 rounded-lg border border-red-700 px-3 py-1.5 text-sm text-red-200 hover:bg-red-950/40 disabled:opacity-50"><XCircle className="h-4 w-4" />Confirm violation</button>}
          {labellable && <button type="button" disabled={busy} onClick={() => submit('benign')} className="flex items-center gap-1 rounded-lg border border-emerald-700 px-3 py-1.5 text-sm text-emerald-200 hover:bg-emerald-950/40 disabled:opacity-50"><CheckCircle2 className="h-4 w-4" />False positive</button>}
          <button type="button" disabled={busy} onClick={() => submit('needs_context')} className="flex items-center gap-1 rounded-lg border border-gray-600 px-3 py-1.5 text-sm text-gray-200 hover:bg-gray-800 disabled:opacity-50"><HelpCircle className="h-4 w-4" />Needs context</button>
        </div>
      </form>
    </section>
  )
}

// Cases without a verdict (policy demotions, agent approvals) are resolved with a note through the case API.
function AcknowledgeForm({ detail, actor, onDone, setError, setNotice, isCurrent }) {
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const submit = async () => {
    if (busy) return
    if (!actor.trim()) { setError('Enter your name as reviewer first'); return }
    if (!note.trim()) { setError('Add a note saying what you checked'); return }
    const caseId = detail.case.caseId
    setBusy(true); setError(null); setNotice(null)
    try {
      const base = `/api/cases/${encodeURIComponent(caseId)}`
      await request(`${base}/notes`, { method: 'POST', headers: adminHeaders(), body: JSON.stringify({ author: actor, text: `Acknowledged: ${note.trim()}` }) })
      await request(`${base}/status`, { method: 'PATCH', headers: adminHeaders(), body: JSON.stringify({ status: 'RESOLVED' }) })
      if (isCurrent(caseId)) { setNote(''); setNotice(`Acknowledged ${caseId}.`) }
      await onDone(caseId)
    } catch (e) { if (isCurrent(caseId)) setError(e.message) } finally { setBusy(false) }
  }
  return (
    <section className="space-y-2 rounded-xl border border-gray-800 bg-gray-900/60 p-4">
      <h3 className="text-sm font-semibold text-gray-200">Acknowledge</h3>
      <textarea aria-label="Acknowledgement note" value={note} onChange={e => setNote(e.target.value)} maxLength={2000} rows={2} placeholder="What did you check? (required)" className="w-full rounded-lg border border-gray-700 bg-gray-950 px-3 py-1.5 text-sm text-gray-100" />
      <button type="button" disabled={busy} onClick={submit} className="flex items-center gap-1 rounded-lg border border-sky-700 px-3 py-1.5 text-sm text-sky-200 hover:bg-sky-950/40 disabled:opacity-50"><Check className="h-4 w-4" />Acknowledge and resolve</button>
    </section>
  )
}

export default function SafetyReviewQueue() {
  const [status, setStatus] = useState('OPEN')
  const [cases, setCases] = useState([])
  const [selected, setSelected] = useState(null)
  const [detail, setDetail] = useState(null)
  const [metrics, setMetrics] = useState([])
  const [policyOptions, setPolicyOptions] = useState([])
  const [error, setError] = useState(null)
  const [listError, setListError] = useState(null)
  const [metricsError, setMetricsError] = useState(null)
  const [policiesError, setPoliciesError] = useState(null)
  const [needsAdmin, setNeedsAdmin] = useState(false)
  const [notice, setNotice] = useState(null)
  const [actor, setActor] = useState(loadActor)
  const [adminToken, setAdminToken] = useState(loadAdminToken)
  const [confirmDemotion, setConfirmDemotion] = useState(false)
  const [demoting, setDemoting] = useState(false)
  const [demotionResult, setDemotionResult] = useState(null)
  const selectedRef = useRef(null)
  const detailSeq = useRef(0)
  const casesSeq = useRef(0)
  const demotingRef = useRef(false)
  const [params] = useSearchParams()

  const noteAdmin = (e) => { if (e?.adminRequired) setNeedsAdmin(true) }
  const loadCases = useCallback(async () => {
    const seq = ++casesSeq.current
    if (!loadAdminToken()) { setNeedsAdmin(true); setCases([]); return }
    try {
      const data = await getJson(`/review/cases?status=${encodeURIComponent(status)}`)
      if (seq === casesSeq.current) { setCases(data); setListError(null); setNeedsAdmin(false) }
    } catch (e) { if (seq === casesSeq.current) { noteAdmin(e); setListError(e.message) } }
  }, [status, adminToken]) // eslint-disable-line react-hooks/exhaustive-deps
  const loadMetrics = useCallback(async () => {
    if (!loadAdminToken()) { setMetrics([]); return }
    try { setMetrics((await getJson('/labels/metrics')).filter(m => m.samples > 0)); setMetricsError(null) } catch (e) { noteAdmin(e); setMetricsError(e.message) }
  }, [adminToken]) // eslint-disable-line react-hooks/exhaustive-deps
  const openCase = useCallback(async (caseId) => {
    const seq = ++detailSeq.current
    selectedRef.current = caseId
    setSelected(caseId); setError(null); setNotice(null)
    try {
      const data = await getJson(`/review/cases/${encodeURIComponent(caseId)}`)
      if (seq === detailSeq.current && selectedRef.current === caseId) setDetail(data)
    } catch (e) {
      if (seq === detailSeq.current && selectedRef.current === caseId) { noteAdmin(e); setError(e.message); setDetail(null) }
    }
  }, [])
  const isCurrent = useCallback((caseId) => selectedRef.current === caseId, [])

  useEffect(() => { loadCases() }, [loadCases])
  // Deep link from the Content Moderation page: /trust-safety/review?case=<caseId>.
  useEffect(() => { const id = params.get('case'); if (id && adminToken) openCase(id) }, [params, openCase, adminToken])
  useEffect(() => { loadMetrics() }, [loadMetrics])
  useEffect(() => {
    getJson('/policies')
      .then(list => { setPolicyOptions(list.map(p => p.policyId)); setPoliciesError(null) })
      .catch(e => setPoliciesError(`Could not load the policy list (${e.message}); the selector offers only this case's policies.`))
  }, [])

  const afterLabel = async (caseId) => {
    await Promise.all([loadCases(), loadMetrics()])
    if (selectedRef.current === caseId) await openCase(caseId)
  }
  const runDemotion = async () => {
    if (demotingRef.current) return
    setConfirmDemotion(false); setError(null)
    if (!actor.trim()) { setError('Enter your name first'); return }
    demotingRef.current = true; setDemoting(true)
    try { setDemotionResult(await postJson('/auto-demotion/run', { actor })); await loadMetrics() } catch (e) { setError(e.message) } finally { demotingRef.current = false; setDemoting(false) }
  }

  const demoted = demotionResult?.demoted || []
  const dErrors = demotionResult?.errors || []

  return (
    <div className="space-y-6">
      <header className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="flex items-center gap-2 text-2xl font-semibold text-gray-100"><ClipboardCheck className="h-6 w-6 text-rose-400" />T&amp;S Review Queue</h1>
          <p className="text-sm text-gray-400">Held messages and safety escalations. Labels on verdict-backed cases become in-domain evidence for the current policy version and drive auto-demotion.</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Link to="/trust-safety/governance#appeals" className="flex items-center gap-1 rounded-lg border border-gray-700 px-3 py-1.5 text-sm text-gray-200 hover:border-gray-500"><Gavel className="h-4 w-4" />Appeals</Link>
          <input aria-label="Reviewer name" value={actor} onChange={e => { setActor(e.target.value); saveActor(e.target.value) }} placeholder="reviewer id" className="rounded-lg border border-gray-700 bg-gray-950 px-3 py-1.5 text-sm text-gray-100" />
          <input aria-label="Safety admin token" type="password" value={adminToken} onChange={e => { setAdminToken(e.target.value); saveAdminToken(e.target.value) }} placeholder="Admin token" className="rounded-lg border border-gray-700 bg-gray-950 px-3 py-1.5 text-sm text-gray-100" />
        </div>
      </header>

      {needsAdmin && (
        <div role="status" className="flex items-start gap-2 rounded-lg border border-amber-800 bg-amber-950/30 p-3 text-sm text-amber-200">
          <Lock className="mt-0.5 h-4 w-4 shrink-0" />
          <span>Admin token required. Review cases, labels and label metrics contain private buyer–seller messages, so they load only with a valid safety admin token. Enter it above.</span>
        </div>
      )}
      {error && <div role="alert" className="rounded-lg border border-red-800 bg-red-950/40 p-3 text-sm text-red-300">{error}</div>}
      {!needsAdmin && listError && <div role="alert" className="rounded-lg border border-red-800 bg-red-950/40 p-3 text-sm text-red-300">Cases: {listError}</div>}
      {policiesError && <div role="status" className="rounded-lg border border-amber-800 bg-amber-950/30 p-3 text-xs text-amber-200">{policiesError}</div>}
      {notice && <div role="status" className="rounded-lg border border-emerald-800 bg-emerald-950/30 p-3 text-sm text-emerald-300">{notice}</div>}

      <div className="grid gap-6 lg:grid-cols-[20rem_1fr]">
        <aside className="rounded-xl border border-gray-800 bg-gray-900/60 p-2">
          <div className="mb-2 flex items-center justify-between gap-2 px-1">
            <select aria-label="Case status filter" value={status} onChange={e => setStatus(e.target.value)} className="rounded-lg border border-gray-700 bg-gray-950 px-2 py-1 text-xs text-gray-100">
              {['OPEN', 'IN_REVIEW', 'RESOLVED'].map(s => <option key={s}>{s}</option>)}
            </select>
            <button onClick={loadCases} aria-label="Refresh cases" className="text-gray-400 hover:text-gray-200" title="Refresh"><RefreshCw className="h-3.5 w-3.5" /></button>
          </div>
          <ul className="max-h-[70vh] space-y-1 overflow-y-auto">
            {cases.map(c => (
              <li key={c.caseId}>
                <button onClick={() => openCase(c.caseId)} aria-current={selected === c.caseId ? 'true' : undefined} className={`w-full rounded-lg px-3 py-2 text-left hover:bg-gray-800 ${selected === c.caseId ? 'bg-gray-800' : ''}`}>
                  <span className="flex items-center justify-between gap-2"><span className="font-mono text-xs text-gray-200">{c.caseId}</span><span className={`rounded px-1.5 py-0.5 text-[10px] ${PRIORITY[c.priority] || PRIORITY.LOW}`}>{c.priority}</span></span>
                  <span className="flex items-center gap-1 truncate text-xs text-gray-500"><SampledBadge c={c} /><span className="truncate">{checkpointLabel(c.checkpoint)} · {c.triggeredPolicyId || c.reason || '—'}</span></span>
                </button>
              </li>
            ))}
            {cases.length === 0 && <li className="px-3 py-2 text-xs text-gray-500">{needsAdmin ? 'Admin token required.' : `No ${status.toLowerCase().replace('_', ' ')} cases.`}</li>}
          </ul>
        </aside>

        <main className="min-w-0 space-y-4">
          {detail ? (
            <>
              <section className="rounded-xl border border-gray-800 bg-gray-900/60 p-4">
                <div className="flex flex-wrap items-center gap-2 text-xs text-gray-400">
                  <span className="font-mono text-sm text-gray-100">{detail.case.caseId}</span>
                  <span className={`rounded px-1.5 py-0.5 ${PRIORITY[detail.case.priority] || PRIORITY.LOW}`}>{detail.case.priority}</span>
                  <span title={detail.case.checkpoint}>{checkpointLabel(detail.case.checkpoint)}</span><span>· {detail.case.status}</span>
                  <SampledBadge c={detail.case} />
                  {detail.case.scanId && <span>· scan <span className="font-mono">{detail.case.scanId}</span></span>}
                  {detail.case.sellerId && <span>· seller {detail.case.sellerId}</span>}
                  {detail.case.entityType && <span>· {detail.case.entityType} {detail.case.entityId}</span>}
                </div>
                {detail.case.content && <p className="mt-3 whitespace-pre-wrap break-words rounded bg-gray-950 p-3 text-sm text-gray-200">{detail.case.content}</p>}
                {detail.case.reasoning && <p className="mt-2 text-xs text-gray-500">{detail.case.reasoning}</p>}
                {hasCaseMedia(detail.case) && <CaseMedia key={detail.case.caseId} scanId={detail.case.scanId} checkpoint={detail.case.checkpoint} />}
              </section>
              {(detail.case.status !== 'RESOLVED' || isLabellable(detail.case)) && <LabelForm key={detail.case.caseId} detail={detail} policyOptions={policyOptions} actor={actor} onLabelled={afterLabel} setError={setError} setNotice={setNotice} isCurrent={isCurrent} />}
              {!isLabellable(detail.case) && detail.case.status !== 'RESOLVED' && <AcknowledgeForm key={`ack-${detail.case.caseId}`} detail={detail} actor={actor} onDone={afterLabel} setError={setError} setNotice={setNotice} isCurrent={isCurrent} />}
              {detail.labels.length > 0 && (
                <section className="rounded-xl border border-gray-800 bg-gray-900/60 p-4">
                  <h3 className="mb-2 text-sm font-semibold text-gray-200">Labels</h3>
                  <ul className="space-y-1 text-xs text-gray-300">
                    {detail.labels.map(l => <li key={l.labelId}><span className="font-mono text-gray-500">{l.policyId}{l.policyVersion != null ? ` v${l.policyVersion}` : ''}</span> · {l.label} · predicted {l.predicted === null || l.predicted === undefined ? 'n/a' : String(l.predicted)} · {l.reviewer} · {new Date(l.createdAt).toLocaleString()}{l.note ? ` — ${l.note}` : ''}</li>)}
                  </ul>
                </section>
              )}
              {detail.verdict ? <VerdictView verdict={detail.verdict} /> : <p className="text-xs text-gray-500">No stored verdict for this case.</p>}
            </>
          ) : <p className="text-sm text-gray-500">Select a case to review.</p>}

          <section className="overflow-x-auto rounded-xl border border-gray-800 bg-gray-900/60 p-4">
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-sm font-semibold text-gray-200">Label metrics, 7 days <span className="font-normal text-gray-500">(all labels, not version-filtered)</span></h3>
              {confirmDemotion ? (
                <span className="flex flex-wrap items-center gap-2 text-xs text-amber-200">Run auto-demotion now? Policies whose current-version precision is below their gate move down one mode.
                  <button onClick={runDemotion} className="rounded bg-amber-600 px-2 py-1 text-white">Confirm</button>
                  <button onClick={() => setConfirmDemotion(false)} className="rounded px-2 py-1 text-gray-300 hover:text-white">Cancel</button>
                </span>
              ) : (
                <button disabled={demoting} onClick={() => setConfirmDemotion(true)} className="flex items-center gap-1 rounded-lg border border-gray-700 px-3 py-1.5 text-xs text-gray-200 hover:bg-gray-800 disabled:opacity-50"><TrendingDown className="h-3.5 w-3.5" />Run auto-demotion now</button>
              )}
            </div>
            {metricsError && !needsAdmin && <p role="alert" className="mb-2 text-xs text-red-300">Metrics: {metricsError}</p>}
            {demotionResult && (
              <div className="mb-2 space-y-1 text-xs text-gray-400">
                <p>Refreshed {(demotionResult.refreshed || []).length} policies; demoted {demoted.length ? demoted.map(d => `${d.policyId} ${d.from}→${d.to}`).join(', ') : 'none'}{(demotionResult.skipped || []).length ? `; skipped ${demotionResult.skipped.map(x => x.policyId).join(', ')} (mode changed meanwhile)` : ''}.</p>
                {dErrors.length > 0 && <p className="text-amber-300">Errors: {dErrors.map(e => `${e.policyId} (${e.stage})`).join(', ')}</p>}
              </div>
            )}
            <table className="w-full min-w-[520px] text-left text-xs">
              <thead className="text-gray-500"><tr><th className="py-1">Policy</th><th>Mode</th><th>Samples</th><th>Precision</th><th>Recall</th><th>TP/FP/FN/TN</th></tr></thead>
              <tbody>
                {metrics.map(m => (
                  <tr key={m.policyId} className="border-t border-gray-800 text-gray-300">
                    <td className="py-1.5 font-mono">{m.policyId}</td><td>{m.mode}</td><td>{m.samples}</td><td>{pct(m.precision)}</td><td>{pct(m.recall)}</td><td className="text-gray-500">{m.tp}/{m.fp}/{m.fn}/{m.tn}</td>
                  </tr>
                ))}
                {metrics.length === 0 && <tr><td colSpan={6} className="py-2 text-gray-500">{needsAdmin ? 'Admin token required.' : 'No labels in the last 7 days.'}</td></tr>}
              </tbody>
            </table>
          </section>
        </main>
      </div>
    </div>
  )
}
