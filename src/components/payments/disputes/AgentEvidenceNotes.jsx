// What the agent facts of a dispute say, and what they do not (plan K4 Task 6).
import { AGENT_UNAVAILABLE_TEXT, AGENT_VERDICT_TEXT, agentFactText, factName } from './disputesFormat'
import { fmtTime } from '../paymentsFormat'

export default function AgentEvidenceNotes({ evidence: ev }) {
  return (
    <div role="note" className="space-y-1 rounded-md border border-amber-700/50 bg-amber-900/10 p-2 text-xs text-amber-100">
      {ev.agentEvidence === 'unavailable'
        ? <p>{AGENT_UNAVAILABLE_TEXT}</p>
        : <p>{AGENT_VERDICT_TEXT[ev.agentVerdict] ?? ev.agentVerdict} <span className="text-gray-400">As of {fmtTime(ev.agentVerdictAsOf)}; asked again when the packet is submitted.</span></p>}
      {(ev.adverseSeen || []).length > 0 && (
        <p role="alert" className="text-red-300">New facts speak against the purchase and are not in this packet yet: {ev.adverseSeen.map(f => `${factName(f.kind)}: ${agentFactText({ ...f, available: true })} (seen ${fmtTime(f.at)})`).join('; ')}. Reassemble the evidence before you edit, approve or submit it.</p>
      )}
    </div>
  )
}
