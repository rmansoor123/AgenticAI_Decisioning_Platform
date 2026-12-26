// src/components/kya/LiabilityTable.jsx — one page of liability cases: what the rules suggest and what a person confirmed stand in
// different columns. The note about the account holder stands above the rows whenever one of them suggests that.
import PrincipalNote from './PrincipalNote'
import { plain, fmtCents } from './kyaFormat'
import { LIABILITY_STATUS_CLASS, RULE_TEXT, STATUS_TEXT, flagText, partyText } from './liabilityFormat'

function DisputeCell({ dispute, disputesRead }) {
  if (!dispute) return <span className="text-gray-500">{disputesRead ? 'dispute not found' : 'not read'}</span>
  return <>{plain(dispute.state)} <span className="tabular-nums">{fmtCents(dispute.amountCents, dispute.currency)}</span>{!dispute.settled && <span className="block text-gray-500">not settled</span>}</>
}

export default function LiabilityTable({ rows, disputesRead, openId, onOpen, evaluation }) {
  return (
    <div className="space-y-2">
      {rows.some(c => c.proposed.party === 'principal') && <PrincipalNote evaluation={evaluation} />}
      {!disputesRead && <p role="alert" className="text-xs text-amber-300">The disputes of Payments could not be read: their state and amount are missing below.</p>}
      <section className="overflow-x-auto rounded-xl border border-gray-800 bg-gray-900/60">
        <table className="min-w-full text-left text-xs text-gray-300">
          <thead className="text-gray-500"><tr><th scope="col" className="px-3 py-2">Case</th><th scope="col">Dispute</th><th scope="col">Suggested by the rules</th><th scope="col">Confirmed by a person</th><th scope="col">Status</th><th scope="col">Flag</th></tr></thead>
          <tbody>
            {rows.map(c => (
              <tr key={c.liabilityId} className={`border-t border-gray-800 align-top ${openId === c.liabilityId ? 'bg-indigo-500/10' : ''}`}>
                <td className="px-3 py-2"><button type="button" id={`kya-liability-${c.liabilityId}`} aria-expanded={openId === c.liabilityId} onClick={() => onOpen(c.liabilityId)} className="font-mono text-indigo-300 underline hover:text-indigo-200">{c.liabilityId}</button></td>
                <td className="py-2 pr-3"><DisputeCell dispute={c.dispute} disputesRead={disputesRead} /></td>
                <td className="max-w-xs py-2 pr-3">{partyText(c.proposed.party)}{c.proposed.party === 'platform' && ' (policy choice)'}<span className="block text-gray-500">{RULE_TEXT[c.proposed.rule] ?? plain(c.proposed.rule)}</span></td>
                <td className="py-2 pr-3">{c.confirmedParty ? partyText(c.confirmedParty) : <span className="text-gray-500">not yet</span>}</td>
                <td className="py-2 pr-3"><span className={`rounded px-2 py-0.5 ${LIABILITY_STATUS_CLASS[c.status] ?? ''}`}>{STATUS_TEXT[c.status] ?? plain(c.status)}</span>{c.recoveryStatus === 'pending' && <span className="block pt-1 text-amber-300">recovery not finished</span>}{c.reopened && c.status === 'proposed' && <span className="block pt-1 text-gray-500">reopened</span>}</td>
                <td className="max-w-xs py-2 pr-3 text-amber-300">{c.attention ? flagText(c.attention, c.status) : <span className="text-gray-500">—</span>}</td>
              </tr>
            ))}
            {rows.length === 0 && <tr><td colSpan={6} className="px-3 py-4 text-gray-500">No liability cases with this filter.</td></tr>}
          </tbody>
        </table>
      </section>
    </div>
  )
}
