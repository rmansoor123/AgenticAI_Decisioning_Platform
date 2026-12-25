// One dispute (spec §10 representment editor): facts, the current packet with its check result and strength, the draft as
// produced (with its codes), reviews, postings, outcome. Every action sends the admin token and the reviewer token; money
// moves (submit, accept) ask for an in-page confirmation. Nothing here is automatic. On a dispute about an agent purchase the packet is
// made of approved sentences only, and its facts can be read again (reassemble).
import { useEffect, useRef, useState } from 'react'
import { FileCheck2, Send, Ban, Pencil, CheckCircle2, AlertTriangle, Undo2, RefreshCw } from 'lucide-react'
import { paymentsRequest } from '../paymentsApi'
import { reviewerHeaders } from '../../trust-safety/adminToken'
import { errorText, fmtUsd } from '../paymentsFormat'
import { STATE_CLASS, STATE_LABELS, DECIDED_BY_LABELS, ACCEPT_REASON_LABELS, DRAFT_STATUS_TEXT, DISCLOSURE_TEXT, REASSEMBLE_TEXT, factValueText, agentFactText, factName, checkCodeText, reviewText, strengthText, deadlineText, actionErrorText } from './disputesFormat'
import PacketEditor from './PacketEditor'
import AgentPacketEditor from './AgentPacketEditor'
import AgentEvidenceNotes from './AgentEvidenceNotes'

const Packet = ({ packet }) => (
  <div className="space-y-2">
    {(packet?.sections || []).map((s, i) => (
      <div key={i}>
        <p className="text-xs font-semibold text-gray-300">{s.heading}</p>
        <ul className="ml-4 list-disc text-xs text-gray-300">{(s.claims || []).map((c, j) => <li key={j}>{c.text} <span className="font-mono text-gray-500">[{(c.cites || []).join(', ')}]</span></li>)}</ul>
      </div>
    ))}
  </div>
)

/** Said by name, with the focus on Cancel: it replaces an edited packet and its approval. */
function ReassembleConfirm({ busy, btn, onConfirm, onCancel }) {
  return (
    <div role="group" aria-label="Confirm: Reassemble the evidence" className="flex flex-wrap items-center gap-2 rounded-md border border-amber-700/60 bg-amber-900/20 p-2 text-xs text-amber-100">
      <span>{REASSEMBLE_TEXT}</span>
      <button type="button" disabled={busy} onClick={onConfirm} className={`${btn} bg-amber-600 text-white hover:bg-amber-500`}>Confirm</button>
      <button type="button" autoFocus disabled={busy} onClick={onCancel} className={`${btn} border border-gray-700 text-gray-200`}>Cancel</button>
    </div>
  )
}

export default function DisputeDetail({ disputeId, onChanged }) {
  const [d, setD] = useState(null)
  const [error, setError] = useState(null)
  const [notice, setNotice] = useState(null)   // why the last action was refused: it stays while the dispute is read again
  const [busy, setBusy] = useState(false)
  const [editing, setEditing] = useState(false)
  const [confirming, setConfirming] = useState(null)
  const [reason, setReason] = useState('not_worth_contesting')
  const [tick, setTick] = useState(0)
  useEffect(() => {
    let live = true
    setD(null)
    paymentsRequest(`/disputes/${encodeURIComponent(disputeId)}`, { admin: true }).then(x => { if (live) { setD(x); setError(null) } }).catch(e => { if (live) setError(errorText(e)) })
    return () => { live = false }
  }, [disputeId, tick])
  const act = async (path, body) => {
    setBusy(true)
    try {
      await paymentsRequest(`/disputes/${encodeURIComponent(disputeId)}/${path}`, { method: 'POST', admin: true, headers: reviewerHeaders(), body })
      setNotice(null); setEditing(false); setConfirming(null); setTick(n => n + 1); onChanged?.()
    } catch (e) {
      setNotice({ code: e?.message ?? null, text: actionErrorText(e) })
      if (['agent_evidence_changed', 'agent_evidence_missing'].includes(e?.message)) { setEditing(false); setConfirming(null) }   // the next step is to reassemble
      if (e?.message === 'agent_evidence_changed') setTick(n => n + 1)   // the server may have stored what it saw
    } finally { setBusy(false) }
  }
  if (!d) return <section className="rounded-xl border border-gray-800 bg-gray-900/60 p-4 text-sm text-gray-500">{notice && <p className="text-xs text-red-300">{notice.text}</p>}{error || 'Loading…'}</section>
  return <DisputeBody d={d} error={error} notice={notice} busy={busy} editing={editing} confirming={confirming} reason={reason} act={act} setEditing={setEditing} setConfirming={setConfirming} setReason={setReason} />
}

export function DisputeBody({ d, error = null, notice, busy, editing, confirming, reason, act, setEditing, setConfirming, setReason }) {
  const ev = d.evidence
  const p = ev?.packet
  const open = d.state === 'opened' || d.state === 'evidence_due'
  const agent = Boolean(ev?.agentVerdict)
  const factsMissing = notice?.code === 'agent_evidence_missing'   // an agent dispute after all: no free text on it either
  const outdated = factsMissing || (ev?.adverseSeen?.length ?? 0) > 0   // the server refuses these actions until the evidence is reassembled
  const canReassemble = d.state === 'evidence_due' && p && (agent || factsMissing)
  const reassembleButton = useRef(null)
  const btn = 'flex items-center gap-1 rounded-md px-3 py-1 text-xs font-medium disabled:opacity-50'
  return (
    <section className="space-y-4 rounded-xl border border-gray-800 bg-gray-900/60 p-4">
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <span className={`rounded px-1.5 py-0.5 ${STATE_CLASS[d.state] ?? ''}`}>{STATE_LABELS[d.state] ?? d.state}</span>
        <span className="font-mono text-gray-400">{d.disputeId}</span>
        <span className="text-gray-300">{d.reasonCategory.replace(/_/g, ' ')} · {d.network} {d.reasonCode}</span>
        <span className="font-medium text-gray-100">{fmtUsd(d.amount)}</span>
        <span className="text-gray-400">{deadlineText(d)}</span>
        {d.caseId && <span className="font-mono text-gray-500">{d.caseId}</span>}
      </div>
      {d.attention && <p className="flex items-center gap-1 text-xs text-amber-300"><AlertTriangle className="h-4 w-4" />Needs attention: {d.attention}</p>}
      {error && <p className="text-xs text-red-300">{error}</p>}
      {notice && <p role="alert" className="text-xs text-red-300">{notice.text}</p>}
      {agent && <AgentEvidenceNotes evidence={ev} />}
      {ev && (
        <div className="grid gap-4 lg:grid-cols-2">
          <div>
            <h3 className="mb-1 text-xs font-semibold uppercase tracking-wide text-gray-400">Stored facts</h3>
            <table className="w-full text-left text-xs"><tbody>{ev.facts.map(f => <tr key={f.id} className={f.available ? 'text-gray-300' : 'text-gray-600'}><td className="py-0.5 pr-2 font-mono">{f.id}</td><td className="pr-2">{f.agent ? factName(f.kind) : f.kind.replace(/_/g, ' ')}</td><td className={f.adverse ? 'text-amber-300' : ''}>{f.agent ? agentFactText(f) : factValueText(f)}{f.adverse ? ' · speaks against the purchase' : ''}</td></tr>)}</tbody></table>
          </div>
          <div className="space-y-2">
            <h3 className="text-xs font-semibold uppercase tracking-wide text-gray-400">Packet v{p.version} ({p.source}) · strength {strengthText(ev.packetStrength)}</h3>
            {editing && agent ? <AgentPacketEditor evidence={ev} busy={busy} onSave={(sections) => act('packet/edit', { packetVersion: p.version, sections })} onCancel={() => setEditing(false)} /> : editing ? <PacketEditor packet={p} facts={ev.facts} busy={busy} onSave={(sections) => act('packet/edit', { packetVersion: p.version, sections })} onCancel={() => setEditing(false)} /> : <Packet packet={p} />}
            <p className={`text-xs ${ev.packetCheck.length ? 'text-red-300' : 'text-emerald-300'}`}>{ev.packetCheck.length ? `Check: ${ev.packetCheck.map(checkCodeText).join(', ')}` : 'Every claim cites an available stored fact.'}{p.approvedBy ? ` · approved by ${p.approvedBy}` : ''}</p>
            <div className="rounded-md border border-gray-800 p-2 text-xs text-gray-400">
              <p>Draft: {DRAFT_STATUS_TEXT[ev.draft.status] ?? ev.draft.status}{ev.draft.reason ? ` (${ev.draft.reason})` : ''}{ev.draft.codes.length ? ` · codes ${ev.draft.codes.join(', ')}` : ''}{ev.draft.applied ? ' · applied as the packet' : ev.draft.notAppliedReason ? ` · not applied (${ev.draft.notAppliedReason})` : ''}</p>
              {ev.draft.output && !ev.draft.applied && <div className="mt-2 opacity-80"><Packet packet={ev.draft.output} /></div>}
            </div>
          </div>
        </div>
      )}
      {d.state === 'evidence_due' && p && !editing && (
        <div className="flex flex-wrap gap-2">
          {!p.approvedBy && <button type="button" disabled={busy || outdated || ev.packetCheck.length > 0} onClick={() => act('packet/approve', { packetVersion: p.version })} className={`${btn} bg-emerald-700 text-white hover:bg-emerald-600`}><CheckCircle2 className="h-3 w-3" />Approve v{p.version}</button>}
          <button type="button" disabled={busy || outdated} onClick={() => setEditing(true)} className={`${btn} border border-gray-700 text-gray-200 hover:bg-gray-800`}><Pencil className="h-3 w-3" />Edit</button>
          {p.source === 'draft' && <button type="button" disabled={busy} onClick={() => act('packet/decline', { packetVersion: p.version })} className={`${btn} border border-gray-700 text-gray-200 hover:bg-gray-800`}><Undo2 className="h-3 w-3" />Decline draft</button>}
          {p.approvedBy && <button type="button" disabled={busy || outdated} onClick={() => setConfirming('submit')} className={`${btn} bg-indigo-600 text-white hover:bg-indigo-500`}><Send className="h-3 w-3" />Submit to issuer</button>}
          {canReassemble && <button type="button" ref={reassembleButton} disabled={busy} onClick={() => setConfirming('reassemble')} className={`${btn} border border-amber-700 text-amber-200 hover:bg-amber-900/40`}><RefreshCw className="h-3 w-3" />Reassemble the evidence</button>}
        </div>
      )}
      {open && (
        <div className="flex flex-wrap items-center gap-2">
          <select aria-label="Accept reason" value={reason} onChange={e => setReason(e.target.value)} className="rounded-md border border-gray-700 bg-gray-950 px-2 py-1 text-xs text-gray-200">{Object.entries(ACCEPT_REASON_LABELS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select>
          <button type="button" disabled={busy} onClick={() => setConfirming('accept')} className={`${btn} border border-red-800 text-red-200 hover:bg-red-900/40`}><Ban className="h-3 w-3" />Accept the chargeback</button>
        </div>
      )}
      {confirming === 'reassemble' && <ReassembleConfirm busy={busy} btn={btn} onConfirm={() => act('evidence/reassemble', { packetVersion: p.version })} onCancel={() => { setConfirming(null); reassembleButton.current?.focus() }} />}
      {confirming && confirming !== 'reassemble' && (
        <div className="flex flex-wrap items-center gap-2 rounded-md border border-amber-700/60 bg-amber-900/20 p-2 text-xs text-amber-100">
          <span>{confirming === 'submit' ? `Submit packet v${p?.version} to the (simulated) issuer? This cannot be undone.` : `Accept the chargeback (${ACCEPT_REASON_LABELS[reason]})? ${fmtUsd(d.amount)} moves to fraud loss.`}</span>
          <button type="button" disabled={busy} onClick={() => (confirming === 'submit' ? act('submit', { packetVersion: p.version }) : act('accept', { reasonCode: reason }))} className={`${btn} bg-amber-600 text-white hover:bg-amber-500`}>Confirm</button>
          <button type="button" disabled={busy} onClick={() => setConfirming(null)} className={`${btn} border border-gray-700 text-gray-200`}>Cancel</button>
        </div>
      )}
      <div className="grid gap-2 text-xs text-gray-400 md:grid-cols-2">
        <div><FileCheck2 className="mr-1 inline h-3 w-3" />Postings: {Object.entries(d.postings).filter(([, v]) => v).map(([k, v]) => `${k} ${v.status}`).join(' · ') || 'none'}</div>
        {d.submission && <div>Submitted by {d.submission.reviewerId} · v{d.submission.packetVersion} ({d.submission.packetSource}) · strength {strengthText(d.submission.strength)}</div>}
        {d.outcome && <div>Outcome: {d.outcome.state} — {DECIDED_BY_LABELS[d.outcome.decidedBy] ?? d.outcome.decidedBy}{d.outcome.decidedBy === 'simulated_issuer' ? ` (${DISCLOSURE_TEXT.issuer_decisions_simulated})` : ''}</div>}
        {ev?.reviews?.length > 0 && <div>Reviews: {ev.reviews.map(reviewText).join(' · ')}</div>}
      </div>
    </section>
  )
}
