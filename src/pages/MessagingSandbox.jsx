import { useState, useEffect, useCallback, useRef } from 'react'
import { MessageSquare, Send, PlayCircle, ShieldAlert, Clock, Ban, ExternalLink, UserCircle } from 'lucide-react'
import { Link } from 'react-router-dom'
import { safeJson } from '../utils/api'
import { adminHeaders, loadAdminToken, saveAdminToken } from '../components/trust-safety/adminToken'

const API = '/api/messaging'
const WS_URL = 'ws://localhost:3001/ws'
const STATE_STYLES = {
  delivered: 'bg-emerald-500/15 text-emerald-300',
  held: 'bg-amber-500/15 text-amber-300',
  blocked: 'bg-red-500/15 text-red-300',
  pending: 'bg-gray-700 text-gray-300'
}
const sleep = (ms) => new Promise(r => setTimeout(r, ms))

async function api(path, options) {
  const resp = await fetch(`${API}${path}`, options)
  const res = await safeJson(resp)
  if (!resp.ok || !res?.success) throw new Error(res?.detail || res?.error || `Request failed (${resp.status})`)
  return res.data
}
// Admin headers make the sender's projection include verdictId (Inspect link).
const getAdmin = (path) => api(path, { headers: adminHeaders() })
const postJson = (path, body) => api(path, { method: 'POST', headers: adminHeaders(), body: JSON.stringify(body) })

function MessageBubble({ m, role }) {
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
        <div className="mt-1 flex items-center justify-end gap-2 text-[10px] text-gray-500">
          {mine && <span className={`rounded px-1.5 py-0.5 ${STATE_STYLES[m.deliveryState] || STATE_STYLES.pending}`}>{m.deliveryState}</span>}
          {m.verdictId && <Link to={`/trust-safety/inspector?id=${encodeURIComponent(m.verdictId)}`} className="flex items-center gap-0.5 text-sky-400 hover:underline"><ExternalLink className="h-3 w-3" />Inspect</Link>}
          <span>{new Date(m.createdAt).toLocaleTimeString()}</span>
        </div>
      </div>
    </div>
  )
}

function Pane({ title, role, viewerId, messages, onSend, busy }) {
  const [text, setText] = useState('')
  const endRef = useRef(null)
  useEffect(() => { endRef.current?.scrollIntoView({ block: 'end' }) }, [messages])
  const submit = async (e) => {
    e.preventDefault()
    if (!text.trim()) return
    await onSend(viewerId, text)
    setText('')
  }
  return (
    <section className="flex h-[60vh] flex-col rounded-xl border border-gray-800 bg-gray-900/60">
      <header className="flex items-center gap-2 border-b border-gray-800 px-4 py-2 text-sm text-gray-200"><UserCircle className="h-4 w-4 text-gray-400" />{title}<span className="font-mono text-xs text-gray-500">{viewerId}</span></header>
      <div className="flex-1 space-y-2 overflow-y-auto p-3">
        {messages.map(m => <MessageBubble key={m.messageId} m={m} role={role} />)}
        {messages.length === 0 && <p className="text-xs text-gray-500">No messages yet.</p>}
        <div ref={endRef} />
      </div>
      <form onSubmit={submit} className="flex gap-2 border-t border-gray-800 p-3">
        <input value={text} onChange={e => setText(e.target.value)} maxLength={4000} placeholder="Type a message…" className="flex-1 rounded-lg border border-gray-700 bg-gray-950 px-3 py-1.5 text-sm text-gray-100" />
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
  const [error, setError] = useState(null)
  const [busy, setBusy] = useState(false)
  const [adminToken, setAdminToken] = useState(loadAdminToken)

  useEffect(() => {
    api('/personas').then(setPersonas).catch(e => setError(e.message))
    api('/scenarios').then(setScenarios).catch(e => setError(e.message))
  }, [])

  const refresh = useCallback(async (conv = conversation) => {
    if (!conv) return
    try {
      const id = conv.conversationId
      const [b, s, c] = await Promise.all([
        getAdmin(`/conversations/${id}/messages?viewerId=${encodeURIComponent(conv.buyerId)}`),
        getAdmin(`/conversations/${id}/messages?viewerId=${encodeURIComponent(conv.sellerId)}`),
        getAdmin(`/conversations/${id}?viewerId=${encodeURIComponent(conv.sellerId)}`)
      ])
      setBuyerView(b); setSellerView(s); setConversation(c)
    } catch (e) { setError(e.message) }
  }, [conversation])

  const refreshRef = useRef(refresh)
  useEffect(() => { refreshRef.current = refresh }, [refresh])

  useEffect(() => {
    let ws
    try {
      ws = new WebSocket(WS_URL)
      ws.onopen = () => ws.send(JSON.stringify({ type: 'subscribe', eventTypes: ['message:*', 'conversation:*', 'safety:verdict:late'] }))
      ws.onmessage = (msg) => {
        try {
          const raw = JSON.parse(msg.data)
          const event = raw?.data ?? raw
          const type = String(raw?.type ?? event?.type ?? '')
          if (/^(message:|conversation:|safety:verdict:late)/.test(type)) refreshRef.current()
        } catch { /* ignore non-JSON frames */ }
      }
    } catch { /* live updates unavailable; manual refresh still works */ }
    return () => { try { ws?.close() } catch { /* ignore */ } }
  }, [])

  const start = async () => {
    setBusy(true); setError(null)
    try {
      const existing = (await api(`/conversations?sellerId=${encodeURIComponent(sellerId)}`)).find(c => c.buyerId === buyerId)
      const conv = existing || await postJson('/conversations', { sellerId, buyerId })
      setConversation(conv)
      await refresh(conv)
    } catch (e) { setError(e.message) } finally { setBusy(false) }
  }

  const sendAs = async (senderId, body) => {
    if (!conversation) return
    setBusy(true); setError(null)
    try {
      await postJson(`/conversations/${conversation.conversationId}/messages`, { senderId, body })
      await refresh()
    } catch (e) { setError(e.message) } finally { setBusy(false) }
  }

  const runScenario = async (s) => {
    if (!conversation) { setError('Start a conversation first'); return }
    for (const step of s.steps) {
      await sendAs(step.from === 'buyer' ? conversation.buyerId : conversation.sellerId, step.body)
      await sleep(400)
    }
  }

  return (
    <div className="space-y-6">
      <header className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="flex items-center gap-2 text-2xl font-semibold text-gray-100"><MessageSquare className="h-6 w-6 text-rose-400" />Messaging Sandbox</h1>
          <p className="text-sm text-gray-400">Buyer ↔ seller chat through the real messaging API. Every message is checked by the safety engine.</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <input value={sellerId} onChange={e => setSellerId(e.target.value.trim())} placeholder="Seller ID" className="w-40 rounded-lg border border-gray-700 bg-gray-950 px-3 py-1.5 font-mono text-sm text-gray-100" />
          <select value={buyerId} onChange={e => setBuyerId(e.target.value)} className="rounded-lg border border-gray-700 bg-gray-950 px-3 py-1.5 text-sm text-gray-100">
            {personas.map(p => <option key={p.buyerId} value={p.buyerId}>{p.name}</option>)}
          </select>
          <button onClick={start} disabled={busy || !sellerId} className="rounded-lg bg-sky-600 px-3 py-1.5 text-sm text-white hover:bg-sky-500 disabled:opacity-50">Open conversation</button>
        </div>
      </header>

      <div className="flex flex-wrap items-center gap-2 text-xs text-gray-400">
        <input type="password" value={adminToken} onChange={e => { setAdminToken(e.target.value); saveAdminToken(e.target.value) }} placeholder="Admin token" className="w-48 rounded-lg border border-gray-700 bg-gray-950 px-3 py-1 text-xs text-gray-100" />
        {!adminToken && <span>Inspect links need the safety admin token (shared with the other Trust &amp; Safety pages).</span>}
      </div>

      {error && <div className="rounded-lg border border-red-800 bg-red-950/40 p-3 text-sm text-red-300">{error}</div>}

      {conversation && (
        <div className="flex flex-wrap items-center gap-3 text-xs text-gray-400">
          <span className="font-mono text-gray-300">{conversation.conversationId}</span>
          <span className={`rounded px-2 py-0.5 ${conversation.status === 'restricted' ? 'bg-red-500/15 text-red-300' : 'bg-emerald-500/15 text-emerald-300'}`}>{conversation.status}</span>
          <span>flags (24 h): {conversation.riskState?.flagTimestamps?.length || 0}</span>
          <span>would-be flags (shadow): {conversation.riskState?.wouldBeFlags || 0}</span>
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
          <Pane title="Buyer view" role="buyer" viewerId={conversation.buyerId} messages={buyerView} onSend={sendAs} busy={busy} />
          <Pane title="Seller view" role="seller" viewerId={conversation.sellerId} messages={sellerView} onSend={sendAs} busy={busy} />
        </div>
      ) : (
        <p className="text-sm text-gray-500">Choose a seller and a buyer persona, then open a conversation.</p>
      )}
    </div>
  )
}
