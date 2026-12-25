// src/components/kya/farms/FarmTable.jsx — the farms with the reason of each in words (plan K3 Task 8a; admin).
import { farmReason, farmNotes, FAMILY_TEXT, plain } from '../kyaFormat'
import { fmtTime } from '../../ato/atoFormat'

export default function FarmTable({ farms, selected, onSelect }) {
  return (
    <section className="overflow-x-auto rounded-xl border border-gray-800 bg-gray-900/60">
      <table className="min-w-full text-left text-xs text-gray-300">
        <thead className="text-gray-500"><tr><th scope="col" className="px-3 py-2">Farm</th><th scope="col">Why</th><th scope="col">Status</th><th scope="col">Operator</th><th scope="col">Principals</th><th scope="col">Checkouts</th><th scope="col">First seen</th><th scope="col">Last seen</th></tr></thead>
        <tbody>
          {farms.map(f => (
            <tr key={f.campaignId} className={`border-t border-gray-800 align-top ${selected === f.campaignId ? 'bg-indigo-500/10' : ''}`}>
              <td className="px-3 py-2"><button type="button" id={`kya-farm-${f.campaignId}`} aria-expanded={selected === f.campaignId} onClick={() => onSelect(f.campaignId)} className="font-mono text-indigo-300 underline hover:text-indigo-200">{f.campaignId}</button></td>
              <td className="max-w-md py-2 pr-3">
                <div>{farmReason(f)}</div>
                <div className="text-gray-500">{f.families.map(x => FAMILY_TEXT[x] ?? plain(x)).join(', ')}{f.simulated ? ' · simulated' : ''}</div>
                {farmNotes(f).map(note => <div key={note} className="text-amber-300">{note}</div>)}
              </td>
              <td className="py-2">{f.status === 'ACTIVE' ? 'open' : 'closed'}</td>
              <td className="py-2 font-mono">{f.operatorId}</td>
              <td className="py-2 tabular-nums">{f.memberCount}</td>
              <td className="py-2 tabular-nums">{f.checkoutCount}</td>
              <td className="py-2">{fmtTime(f.firstSeenAt)}</td>
              <td className="py-2">{fmtTime(f.lastSeenAt)}</td>
            </tr>
          ))}
          {farms.length === 0 && <tr><td colSpan={8} className="px-3 py-4 text-gray-500">No agent farms with this status. That is not proof that there is none: farms with one address mostly escape the rule.</td></tr>}
        </tbody>
      </table>
    </section>
  )
}
