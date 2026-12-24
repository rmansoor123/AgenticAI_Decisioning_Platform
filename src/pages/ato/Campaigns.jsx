// src/pages/ato/Campaigns.jsx — Campaigns (spec §11, ATO-4): accounts sharing infrastructure, admin-only.
import { useEffect, useState } from 'react'
import { useResetOnChange } from '../../hooks/useResetOnChange'
import { Network } from 'lucide-react'
import { atoRequest, hasAdminToken } from '../../components/ato/atoApi'
import { CAMPAIGN_STATUS_CLASS, infraLabel, fmtTime, campaignClosedText } from '../../components/ato/atoFormat'
import CampaignGraph from '../../components/ato/CampaignGraph'

const errorText = (e) => (e.migrationRequired ? 'Apply migration 025 first.' : e.adminRequired ? 'The admin token was rejected (set it on the Review Queue page).' : e.message)

export default function Campaigns() {
  const admin = hasAdminToken()
  const [status, setStatus] = useState('ACTIVE')
  const [list, setList] = useState(null)
  const [selected, setSelected] = useState(null)
  const [detail, setDetail] = useState(null)
  const [graph, setGraph] = useState(null)
  const [error, setError] = useState(null)
  useEffect(() => {
    if (!admin) return
    let live = true
    atoRequest(`/campaigns?hours=720&limit=100${status ? `&status=${status}` : ''}`, { admin: true })
      .then(d => { if (live) { setList(d.campaigns); setError(null) } })
      .catch(e => { if (live) setError(errorText(e)) })
    return () => { live = false }
  }, [admin, status])
  // a new selection never shows the previous campaign, graph or error while loading
  useResetOnChange(selected, () => { if (selected) { setDetail(null); setGraph(null); setError(null) } })
  useEffect(() => {
    if (!selected) return
    let live = true
    Promise.all([atoRequest(`/campaigns/${selected}`, { admin: true }), atoRequest(`/campaigns/${selected}/graph`, { admin: true })])
      .then(([d, g]) => { if (live) { setDetail(d); setGraph(g) } })
      .catch(e => { if (live) setError(errorText(e)) })
    return () => { live = false }
  }, [selected])
  return (
    <div className="space-y-6">
      <div className="flex items-center gap-3">
        <Network className="h-7 w-7 text-red-400" />
        <div>
          <h1 className="text-2xl font-bold text-white">Campaigns</h1>
          <p className="text-sm text-gray-400">Accounts clustered by shared infrastructure: one payout account, one device, or an anonymising IP failing logins across accounts. Infrastructure is shown only as keyed-hash prefixes. Detection never reads ground truth; in shadow the score boost changes would-have records only.</p>
        </div>
      </div>
      {!admin ? <p className="text-sm text-gray-500">Campaigns need the admin token. Save it on the Review Queue page first.</p> : (
        <div className="grid gap-6 xl:grid-cols-[minmax(0,1fr)_minmax(0,2fr)]">
          <section className="rounded-xl border border-gray-800 bg-gray-900/60 p-4">
            <div className="mb-3 flex items-center gap-2 text-xs">
              {['ACTIVE', 'CLOSED', ''].map(s => <button key={s || 'all'} onClick={() => setStatus(s)} className={`rounded px-2 py-1 ${status === s ? 'bg-gray-700 text-white' : 'text-gray-400 hover:text-white'}`}>{s || 'All'}</button>)}
            </div>
            {error && <p className="text-xs text-red-300">{error}</p>}
            {list && !list.length && <p className="text-sm text-gray-500">No campaigns in the last 30 days.</p>}
            <ul className="space-y-2">
              {(list || []).map(c => (
                <li key={c.campaignId}>
                  <button onClick={() => setSelected(c.campaignId)} className={`w-full rounded-lg border p-2 text-left text-sm ${selected === c.campaignId ? 'border-red-500/60 bg-gray-800' : 'border-gray-800 hover:bg-gray-800/60'}`}>
                    <div className="flex items-center justify-between"><span className="font-mono text-gray-200">{c.campaignId}</span><span className={`rounded px-1.5 py-0.5 text-xs ${CAMPAIGN_STATUS_CLASS[c.status] ?? ''}`}>{c.status}</span></div>
                    <div className="mt-1 text-xs text-gray-400">{c.memberCount} accounts · {c.seedKinds.join(', ')} · last seen {fmtTime(c.lastSeenAt)}</div>
                    {c.status === 'CLOSED' && <div className="mt-1 text-xs text-gray-500">{campaignClosedText(c)}</div>}
                  </button>
                </li>
              ))}
            </ul>
          </section>
          <section className="rounded-xl border border-gray-800 bg-gray-900/60 p-4">
            {!detail ? <p className="text-sm text-gray-500">Select a campaign.</p> : (
              <div className="space-y-4">
                {detail.status === 'CLOSED' && (
                  <p className="rounded border border-gray-700 bg-gray-800/60 p-2 text-sm text-gray-300">
                    {campaignClosedText(detail)}
                    {detail.supersededBy && <> · <button className="underline hover:text-white" onClick={() => setSelected(detail.supersededBy)}>open {detail.supersededBy}</button></>}
                  </p>
                )}
                <div className="grid gap-2 text-sm text-gray-300 md:grid-cols-2">
                  <div>Detected {fmtTime(detail.detectedAt)}</div><div>First seen {fmtTime(detail.firstSeenAt)}</div>
                  <div>{detail.memberCount} accounts{detail.unresolvedMembers ? ` (+${detail.unresolvedMembers} outside the read window)` : ''}</div><div>Version {detail.version}</div>
                </div>
                <div>
                  <h3 className="mb-1 text-xs font-semibold uppercase text-gray-500">Shared infrastructure</h3>
                  <ul className="text-sm text-gray-300">{detail.infrastructure.map(i => <li key={i.key}>{infraLabel(i)}</li>)}</ul>
                </div>
                <div>
                  <h3 className="mb-1 text-xs font-semibold uppercase text-gray-500">Accounts</h3>
                  <p className="text-xs text-gray-400">{detail.members.join(', ')}</p>
                </div>
                <CampaignGraph graph={graph} />
              </div>
            )}
          </section>
        </div>
      )}
    </div>
  )
}
