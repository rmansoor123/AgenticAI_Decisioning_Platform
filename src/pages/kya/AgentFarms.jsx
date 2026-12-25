// src/pages/kya/AgentFarms.jsx — Agent farms: one operator behind many principals (plan K3 Task 8a; admin). Read only: a farm
// is a finding for a person to check; nothing is blocked by it.
import { useState } from 'react'
import { Network } from 'lucide-react'
import FarmTable from '../../components/kya/farms/FarmTable'
import FarmDetail from '../../components/kya/farms/FarmDetail'
import KyaLoadError from '../../components/kya/KyaLoadError'
import { kyaAdmin, hasAdminToken } from '../../components/kya/kyaApi'
import { useKyaLoad } from '../../components/kya/useKyaLoad'
import { FARM_SHADOW, FARM_EFFECT } from '../../components/kya/kyaFormat'

const FILTERS = [['all', 'all'], ['ACTIVE', 'open'], ['CLOSED', 'closed']]
const LIMIT = 200

export default function AgentFarms() {
  const [filter, setFilter] = useState('all')
  const [selected, setSelected] = useState(null)
  const admin = hasAdminToken()
  const { data, error, loading, reload } = useKyaLoad(admin ? `/farms?limit=${LIMIT}${filter === 'all' ? '' : `&status=${filter}`}` : null, kyaAdmin)
  const close = () => { const opener = document.getElementById(`kya-farm-${selected}`); setSelected(null); opener?.focus() }
  return (
    <div className="space-y-6">
      <div className="flex items-center gap-3">
        <Network aria-hidden="true" className="h-7 w-7 text-rose-400" />
        <div>
          <h1 className="text-2xl font-bold text-white">Agents (KYA) — Agent Farms</h1>
          <p className="text-sm text-gray-400">A farm is one operator&apos;s agents buying for several principals who are linked by a shared card, device or address and behave like an abuse pattern. A check runs every 5 minutes. Simulated data only.</p>
        </div>
      </div>
      <p className="rounded-lg border border-amber-800/60 bg-amber-500/5 p-3 text-sm text-gray-200"><span className="font-semibold text-amber-300">{FARM_SHADOW}</span> {FARM_EFFECT}</p>
      {!admin ? <p className="text-sm text-gray-500">Agent farms need the admin token. Save it on the Review Queue page first.</p> : (
        <>
          <div className="flex flex-wrap items-center gap-1">
            {FILTERS.map(([value, label]) => <button key={value} type="button" aria-pressed={filter === value} onClick={() => setFilter(value)} className={`rounded-md px-2 py-1 text-xs ${filter === value ? 'bg-indigo-500/30 text-white' : 'text-gray-400 hover:text-white'}`}>{label}</button>)}
            <button type="button" disabled={loading} onClick={reload} className="ml-2 rounded-md border border-gray-700 px-2 py-1 text-xs text-gray-300 hover:bg-gray-800 disabled:opacity-50">Refresh list</button>
          </div>
          {selected && <FarmDetail key={selected} campaignId={selected} onClose={close} />}
          <KyaLoadError error={error} stale={Boolean(data)} busy={loading} onRetry={reload} />
          {!data && !error && <p className="text-sm text-gray-500">Loading farms…</p>}
          {data && data.total > data.farms.length && <p className="text-xs text-gray-500">Showing {data.farms.length} of {data.total}, open farms and the latest evidence first.</p>}
          {data && <FarmTable farms={data.farms} selected={selected} onSelect={(id) => setSelected(selected === id ? null : id)} />}
        </>
      )}
    </div>
  )
}
