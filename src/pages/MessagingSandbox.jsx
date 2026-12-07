import { useState, useEffect, useCallback, useRef } from 'react'
import { MessageSquare, Send, PlayCircle, ShieldAlert, Clock, Ban, ExternalLink, UserCircle, RefreshCw } from 'lucide-react'
import { Link } from 'react-router-dom'
import { safeJson } from '../utils/api'
import { adminHeaders, loadAdminToken, saveAdminToken } from '../components/trust-safety/adminToken'

const API = '/api/messaging'
const VERDICT_API = '/api/trust-safety/verdicts'
const WS_URL = 'ws://localhost:3001/ws'
const UNREACHABLE = 'Could not reach the server'
const STATE_STYLES = {
  delivered: 'bg-emerald-500/15 text-emerald-300',
  held: 'bg-amber-500/15 text-amber-300',
  blocked: 'bg-red-500/15 text-red-300',
  pending: 'bg-gray-700 text-gray-300'
}
const ACTION_STYLES = {
  allow: 'bg-emerald-500/15 text-emerald-300',
  flag: 'bg-amber-500/15 text-amber-300',
  escalate: 'bg-orange-500/15 text-orange-300',
  block: 'bg-red-500/15 text-red-300'
}
const sleep = (ms) => new Promise(r => setTimeout(r, ms))

class ApiError extends Error {
  constructor(message, { adminRequired = false } = {}) { super(message); this.adminRequired = adminRequired }
}

// Network/JSON failures collapse to a generic message; API errors keep their detail.
async function request(url, options) {
  let resp, res
  try {
    resp = await fetch(url, options)
    res = await safeJson(resp)
  } catch { throw new Error(UNREACHABLE) }
  if (!resp.ok || !res?.success) throw new ApiError(res?.detail || res?.error || `Request failed (${resp.status})`, { adminRequired: res?.adminRequired === true || resp.status === 401 })
  return res.data
}
const api = (path, options) => request(`${API}${path}`, options)
// Admin headers make the sender's projection include verdictId.
const getAdmin = (path) => api(path, { headers: adminHeaders() })
const postJson = (path, body) => api(path, { method: 'POST', headers: adminHeaders(), body: JSON.stringify(body) })

function VerdictChip({ verdict }) {
  if (!verdict) return null
  if (verdict.error) return <p className="mt-1 text-[10px] text-gray-500">{verdict.adminRequired ? 'Verdict hidden — admin token required' : 'Verdict unavailable (retried on refresh)'}</p>
  const policy = verdict.triggeredPolicyId || null
  const wouldBePolicy = !policy && verdict.wouldBeAction !== 'allow'
    ? [...(verdict.policyResults || [])].filter(r => r.wouldBe === verdict.wouldBeAction).sort((a, b) => (b.score || 0) - (a.score || 0))[0]?.policyId || null
    : null
  const chipCls = (a) => `rounded px-1.5 py-0.5 ${ACTION_STYLES[a] || 'bg-gray-700 text-gray-300'}`
  return (
    <p className="mt-1 flex flex-wrap items-center gap-1 text-[10px] text-gray-400">
      {verdict.originalAction && verdict.originalAction !== verdict.action
        ? <><span className={chipCls(verdict.originalAction)}>{verdict.originalAction}</span><span>→ late</span><span className={chipCls(verdict.action)}>{verdict.action}</span></>
        : <span className={chipCls(verdict.action)}>{verdict.action}</span>}
      <span>· would-be <span className={chipCls(verdict.wouldBeAction)}>{verdict.wouldBeAction}</span></span>
      {policy ? <span className="font-mono">· {policy}</span> : <span>· {verdict.wouldBeAction === 'allow' ? 'no policy triggered' : wouldBePolicy ? <>by <span className="font-mono">{wouldBePolicy}</span> (shadow)</> : 'no policy enforced (shadow)'}</span>}
    </p>
  )
}

function MessageBubble({ m, role, verdict }) {
  const mine = m.senderRole === role
  return (
    <div className={`flex ${mine ? 'justify-end' : 'justify-start'}`}>
      <div className={`max-w-[85%] rounded-xl border px-3 py-2 text-sm ${mine ? 'border-sky-800 bg-sky-950/40' : 'border-gray-800 bg-gray-900'}`}>
        <p className="whitespace-pre-wrap break-words text-gray-100">{m.body}</p>
        {!mine && m.banner && (
          <p className="mt-2 flex items-start gap-1 rounded bg-amber-500/10 px-2 py-1 text-xs text-amber-200"><ShieldAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" />{m.banner.text}</p>
        )}
        {mine && m.deliveryState === 'held' && (
          <p className="mt-2 flex items-center gap-1 text-xs text-amber-300"><Clock className="h-3.5 w-3.5" />{m.holdReason === 'review' ? 'Held for safety review' : 'Checking…'}</p>
        )}
        {mine && m.senderNotice && (
          <p className="mt-2 flex items-start gap-1 text-xs text-red-300"><Ban className="mt-0.5 h-3.5 w-3.5 shrink-0" />{m.senderNotice}</p>
        )}
        {mine && m.verdictId && <VerdictChip verdict={verdict} />}
        <div className="mt-1 flex items-center justify-end gap-2 text-[10px] text-gray-500">
          {mine && <span className={`rounded px-1.5 py-0.5 ${STATE_STYLES[m.deliveryState] || STATE_STYLES.pending}`}>{m.deliveryState}</span>}
          {m.verdictId && <Link to={`/trust-safety/inspector?id=${encodeURIComponent(m.verdictId)}`} className="flex items-center gap-0.5 text-sky-400 hover:underline"><ExternalLink className="h-3 w-3" />Inspect</Link>}
          <span>{new Date(m.createdAt).toLocaleTimeString()}</span>
        </div>
      </div>
    </div>
  )
}

function Pane({ title, role, viewerId, messages, verdicts, onSend, busy, notice }) {
  const [text, setText] = useState('')
  const endRef = useRef(null)
  useEffect(() => { endRef.current?.scrollIntoView({ block: 'end' }) }, [messages])
  const submit = async (e) => {
    e.preventDefault()
    if (busy || !text.trim()) return
    if (await onSend(viewerId, text)) setText('')
  }
  return (
    <section className="flex h-[60vh] flex-col rounded-xl border border-gray-800 bg-gray-900/60">
      <header className="flex items-center gap-2 border-b border-gray-800 px-4 py-2 text-sm text-gray-200"><UserCircle className="h-4 w-4 text-gray-400" />{title}<span className="font-mono text-xs text-gray-500">{viewerId}</span></header>
      {notice && <p className="border-b border-gray-800 px-4 py-1 text-xs text-amber-300">{notice}</p>}
      <div className="flex-1 space-y-2 overflow-y-auto p-3">
        {messages.map(m => <MessageBubble key={m.messageId} m={m} role={role} verdict={m.verdictId ? verdicts[m.verdictId] : null} />)}
        {messages.length === 0 && <p className="text-xs text-gray-500">No messages yet.</p>}
        <div ref={endRef} />
      </div>
      <form onSubmit={submit} className="flex gap-2 border-t border-gray-800 p-3">
        <input aria-label={`${title} message`} value={text} onChange={e => setText(e.target.value)} maxLength={4000} placeholder="Type a message…" className="flex-1 rounded-lg border border-gray-700 bg-gray-950 px-3 py-1.5 text-sm text-gray-100" />
        <button disabled={busy || !text.trim()} className="flex items-center gap-1 rounded-lg bg-sky-600 px-3 py-1.5 text-sm text-white hover:bg-sky-500 disabled:opacity-50"><Send className="h-4 w-4" />Send</button>
      </form>
    </section>
  )
}

export default function MessagingSandbox() {
  const [personas, setPersonas] = useState([])
  const [scenarios, setScenarios] = useState([])
  const [sellerId, setSellerId] = useState('SEL-DEMO-001')
  const [buyerId, setBuyerId] = useState('BUYER-P-004')
  const [conversation, setConversation] = useState(null)
  const [buyerView, setBuyerView] = useState([])
  const [sellerView, setSellerView] = useState([])
  const [verdicts, setVerdicts] = useState({})
  const [error, setError] = useState(null)
  const [opening, setOpening] = useState(false)
  // Sends / scenarios are busy per conversation: a stale scenario in an old conversation never blocks the current one.
  const [busyId, setBusyId] = useState(null)
  const [adminToken, setAdminToken] = useState(loadAdminToken)

  const currentIdRef = useRef(null)
  const convRef = useRef(null)
  const seqRef = useRef(0)
  // Only successful verdict fetches are cached; failures are shown but retried on the next refresh.
  const verdictCache = useRef(new Map())
  const verdictFailures = useRef(new Map())
  const shownVerdictIds = useRef(new Set())

  useEffect(() => {
    api('/personas').then(setPersonas).catch(e => setError(e.message))
    api('/scenarios').then(setScenarios).catch(e => setError(e.message))
  }, [])

  const loadVerdict = useCallback(async (id, force = false) => {
    if (!loadAdminToken()) return
    if (!force && verdictCache.current.has(id)) return
    try {
      const v = await request(`${VERDICT_API}/${encodeURIComponent(id)}`, { headers: adminHeaders() })
      verdictCache.current.set(id, v)
      verdictFailures.current.delete(id)
    } catch (e) { verdictFailures.current.set(id, { error: true, adminRequired: e?.adminRequired === true }) }
    setVerdicts({ ...Object.fromEntries(verdictFailures.current), ...Object.fromEntries(verdictCache.current) })
  }, [])

  const refresh = useCallback(async () => {
    const conv = convRef.current
    if (!conv) return
    const seq = ++seqRef.current
    const id = conv.conversationId
    try {
      const [b, s, c] = await Promise.all([
        getAdmin(`/conversations/${id}/messages?viewerId=${encodeURIComponent(conv.buyerId)}`),
        getAdmin(`/conversations/${id}/messages?viewerId=${encodeURIComponent(conv.sellerId)}`),
        getAdmin(`/conversations/${id}?viewerId=${encodeURIComponent(conv.sellerId)}`)
      ])
      if (seq !== seqRef.current || currentIdRef.current !== id) return // stale response
      setBuyerView(b); setSellerView(s); setConversation(c); convRef.current = c
      shownVerdictIds.current = new Set([...b, ...s].map(m => m.verdictId).filter(Boolean))
      shownVerdictIds.current.forEach(v => loadVerdict(v))
    } catch (e) { if (currentIdRef.current === id) setError(e.message) }
  }, [loadVerdict])

  // Live updates: one socket, reconnect with backoff, debounced refetch for relevant events.
  useEffect(() => {
    let ws, timer, debounce, delay = 1000, closed = false
    const onEvent = (msg) => {
      let raw
      try { raw = JSON.parse(msg.data) } catch { return }
      const event = raw?.data ?? raw
      const type = String(raw?.type ?? '')
      if (!/^(message:|conversation:|safety:verdict:late)/.test(type)) return
      const vid = event?.verdictId
      const mine = event?.conversationId === currentIdRef.current || (vid && shownVerdictIds.current.has(vid))
      if (!mine) return
      if (type === 'safety:verdict:late' && vid) loadVerdict(vid, true)
      clearTimeout(debounce)
      debounce = setTimeout(() => refresh(), 300)
    }
    const connect = () => {
      try {
        ws = new WebSocket(WS_URL)
        ws.onopen = () => { delay = 1000; ws.send(JSON.stringify({ type: 'subscribe', eventTypes: ['message:*', 'conversation:*', 'safety:verdict:late'] })) }
        ws.onmessage = onEvent
        ws.onclose = () => { if (!closed) { timer = setTimeout(connect, delay); delay = Math.min(delay * 2, 10000) } }
      } catch { if (!closed) { timer = setTimeout(connect, delay); delay = Math.min(delay * 2, 10000) } }
    }
    connect()
    return () => { closed = true; clearTimeout(timer); clearTimeout(debounce); try { ws?.close() } catch { /* ignore */ } }
  }, [refresh, loadVerdict])

  const start = async () => {
    setOpening(true); setError(null)
    setBuyerView([]); setSellerView([]); setConversation(null)
    currentIdRef.current = null; convRef.current = null; seqRef.current++
    shownVerdictIds.current = new Set()
    try {
      const list = await api(`/conversations?sellerId=${encodeURIComponent(sellerId)}&buyerId=${encodeURIComponent(buyerId)}`)
      const conv = list.find(c => c.buyerId === buyerId && c.sellerId === sellerId) || await postJson('/conversations', { sellerId, buyerId })
      currentIdRef.current = conv.conversationId; convRef.current = conv
      setConversation(conv)
      await refresh()
    } catch (e) { setError(e.message) } finally { setOpening(false) }
  }

  const sendAs = async (senderId, body) => {
    const id = currentIdRef.current
    if (!id) return false
    setBusyId(id); setError(null)
    try {
      await postJson(`/conversations/${id}/messages`, { senderId, body })
      if (currentIdRef.current === id) await refresh()
      return true
    } catch (e) { if (currentIdRef.current === id) setError(e.message); return false } finally { setBusyId(cur => (cur === id ? null : cur)) }
  }

  const runScenario = async (s) => {
    const id = currentIdRef.current
    const conv = convRef.current
    if (!id || !conv) { setError('Start a conversation first'); return }
    for (const step of s.steps) {
      if (currentIdRef.current !== id) return
      const ok = await sendAs(step.from === 'buyer' ? conv.buyerId : conv.sellerId, step.body)
      if (!ok) return
      await sleep(400)
    }
  }

  const busy = opening || (busyId !== null && busyId === conversation?.conversationId)
  const risk = conversation?.riskState || {}
  const flagCount = (role) => {
    const f = risk.flagTimestamps
    const list = Array.isArray(f) ? (role === 'seller' ? f : []) : (f?.[role] || [])
    return list.filter(t => Date.now() - t < 86_400_000).length
  }
  const sellerHasMessages = sellerView.some(m => m.senderRole === 'seller')
  const buyerHasMessages = buyerView.some(m => m.senderRole === 'buyer')
  const anyVerdict = [...buyerView, ...sellerView].some(m => m.verdictId)
  let tokenNotice = null
  if (!adminToken) tokenNotice = 'Verdict details hidden — add the safety admin token above.'
  else if ((sellerHasMessages || buyerHasMessages) && !anyVerdict) tokenNotice = 'Admin token not accepted'

  return (
    <div className="space-y-6">
      <header className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="flex items-center gap-2 text-2xl font-semibold text-gray-100"><MessageSquare className="h-6 w-6 text-rose-400" />Messaging Sandbox</h1>
          <p className="text-sm text-gray-400">Buyer ↔ seller chat through the real messaging API. Every message is checked by the safety engine.</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <input aria-label="Seller ID" value={sellerId} onChange={e => setSellerId(e.target.value.trim())} placeholder="Seller ID" className="w-40 rounded-lg border border-gray-700 bg-gray-950 px-3 py-1.5 font-mono text-sm text-gray-100" />
          <select aria-label="Buyer persona" value={buyerId} onChange={e => setBuyerId(e.target.value)} className="rounded-lg border border-gray-700 bg-gray-950 px-3 py-1.5 text-sm text-gray-100">
            {personas.map(p => <option key={p.buyerId} value={p.buyerId}>{p.name}</option>)}
          </select>
          <button onClick={start} disabled={opening || !sellerId} className="rounded-lg bg-sky-600 px-3 py-1.5 text-sm text-white hover:bg-sky-500 disabled:opacity-50">Open conversation</button>
          <button onClick={() => refresh()} disabled={!conversation} className="flex items-center gap-1 rounded-lg border border-gray-700 px-3 py-1.5 text-sm text-gray-200 hover:bg-gray-800 disabled:opacity-50"><RefreshCw className="h-3.5 w-3.5" />Refresh</button>
        </div>
      </header>

      <div className="flex flex-wrap items-center gap-2 text-xs text-gray-400">
        <input aria-label="Safety admin token" type="password" value={adminToken} onChange={e => { setAdminToken(e.target.value); saveAdminToken(e.target.value) }} placeholder="Admin token" className="w-48 rounded-lg border border-gray-700 bg-gray-950 px-3 py-1 text-xs text-gray-100" />
        {!adminToken && <span>Inspect links and verdict chips need the safety admin token (shared with the other Trust &amp; Safety pages).</span>}
      </div>

      {error && <div className="rounded-lg border border-red-800 bg-red-950/40 p-3 text-sm text-red-300">{error}</div>}

      {conversation && (
        <div className="flex flex-wrap items-center gap-3 text-xs text-gray-400">
          <span className="font-mono text-gray-300">{conversation.conversationId}</span>
          <span className={`rounded px-2 py-0.5 ${conversation.status === 'restricted' ? 'bg-red-500/15 text-red-300' : 'bg-emerald-500/15 text-emerald-300'}`}>{conversation.status}</span>
          {conversation.status === 'restricted' && risk.restrictedBy && <span>restricted by {risk.restrictedBy} flags</span>}
          {conversation.status === 'open' && risk.liftedBy && <span>restriction lifted ({risk.liftedBy === 'expiry' ? 'expired' : `by ${risk.liftedBy}`})</span>}
          <span>flags (24 h): seller {flagCount('seller')} · buyer {flagCount('buyer')}</span>
          <span>would-be flags (shadow): {risk.wouldBeFlags || 0}</span>
        </div>
      )}

      <section className="rounded-xl border border-gray-800 bg-gray-900/60 p-4">
        <h2 className="mb-3 text-xs uppercase tracking-wide text-gray-400">Scenarios</h2>
        <div className="flex flex-wrap gap-2">
          {scenarios.map(s => (
            <button key={s.id} onClick={() => runScenario(s)} disabled={busy || !conversation} title={s.policyHint || 'benign'}
              className={`flex items-center gap-1 rounded-lg border px-3 py-1.5 text-xs disabled:opacity-50 ${s.policyHint ? 'border-rose-800 text-rose-200 hover:bg-rose-950/40' : 'border-emerald-800 text-emerald-200 hover:bg-emerald-950/40'}`}>
              <PlayCircle className="h-3.5 w-3.5" />{s.title}
            </button>
          ))}
        </div>
      </section>

      {conversation ? (
        <div className="grid gap-4 lg:grid-cols-2">
          <Pane key={`${conversation.conversationId}-buyer`} title="Buyer view" role="buyer" viewerId={conversation.buyerId} messages={buyerView} verdicts={verdicts} onSend={sendAs} busy={busy} notice={buyerHasMessages ? tokenNotice : null} />
          <Pane key={`${conversation.conversationId}-seller`} title="Seller view" role="seller" viewerId={conversation.sellerId} messages={sellerView} verdicts={verdicts} onSend={sendAs} busy={busy} notice={sellerHasMessages ? tokenNotice : null} />
        </div>
      ) : (
        <p className="text-sm text-gray-500">Choose a seller and a buyer persona, then open a conversation.</p>
      )}
    </div>
  )
}
