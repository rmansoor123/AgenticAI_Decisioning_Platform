// src/pages/kya/KyaLiability.jsx — who should carry the loss of a disputed agent purchase (plan K4 Task 6; admin). Rules suggest, people
// decide. Actions and their answers belong to the page (kyaActions.js); every answer, a refusal too, reads the case, the list and the sums again.
import { useRef, useState } from 'react'
import { Scale } from 'lucide-react'
import KyaReviewerBar from '../../components/kya/KyaReviewerBar'
import KyaActionNotes from '../../components/kya/KyaActionNote'
import KyaLoadError from '../../components/kya/KyaLoadError'
import LiabilitySummary from '../../components/kya/LiabilitySummary'
import LiabilityTable from '../../components/kya/LiabilityTable'
import LiabilityDetail from '../../components/kya/LiabilityDetail'
import LiabilityEvaluation from '../../components/kya/LiabilityEvaluation'
import { kyaAdmin, hasAdminToken } from '../../components/kya/kyaApi'
import { useKyaLoad } from '../../components/kya/useKyaLoad'
import { useKyaActions } from '../../components/kya/kyaActions'
import { STATUS_TEXT, liabilityPath } from '../../components/kya/liabilityFormat'

const FILTERS = [['all', 'all cases'], ...Object.entries(STATUS_TEXT)]
const TOKEN_NEEDS = 'confirming, recovering, reversing, reopening and booking a deposit each need one'
const TOKEN_RULES = 'Two or three different people are needed for some steps; each case says which. Give each person one token: two tokens of one person look like two people here.'
const button = 'rounded-md border border-gray-700 px-2 py-1 text-xs text-gray-300 hover:bg-gray-800 disabled:opacity-50'

function Cases() {
  const [status, setStatus] = useState('proposed')
  const [flagged, setFlagged] = useState(false)
  const [cursors, setCursors] = useState([])   // of the pages after the first one, up to the page on screen
  const [selected, setSelected] = useState(null)
  const filters = useRef(null)
  const summary = useKyaLoad('/liability/summary', kyaAdmin)
  const evaluation = useKyaLoad('/liability/evaluation', kyaAdmin)
  const { data, error, loading, reload } = useKyaLoad(liabilityPath({ status, attention: flagged, cursor: cursors.at(-1) ?? null }), kyaAdmin)
  const { records, run, dismiss } = useKyaActions()
  const [reads, setReads] = useState(0)   // how often the open case was asked for again by hand; an answer to an action does it too
  const readLists = () => { reload(); summary.reload() }
  const refresh = () => { readLists(); setReads(n => n + 1) }
  const onAction = async (key, job) => { if (await run(key, job)) readLists() }
  const mine = Object.values(records).filter(r => r.group === selected)
  const close = () => {
    const opener = document.getElementById(`kya-liability-${selected}`) ?? filters.current?.querySelector('[aria-pressed="true"]')
    setSelected(null)
    opener?.focus()
  }
  return (
    <>
      <KyaReviewerBar needs={TOKEN_NEEDS} rules={TOKEN_RULES} />
      <KyaLoadError error={summary.error} stale={Boolean(summary.data)} busy={summary.loading} onRetry={summary.reload} />
      {!summary.data && !summary.error && <p className="text-sm text-gray-500">Loading the sums…</p>}
      {summary.data && <LiabilitySummary data={summary.data} evaluation={evaluation.data} />}
      <div ref={filters} className="flex flex-wrap items-center gap-1">
        {FILTERS.map(([value, label]) => <button key={value} type="button" aria-pressed={status === value} onClick={() => { setStatus(value); setCursors([]) }} className={`rounded-md px-2 py-1 text-xs ${status === value ? 'bg-indigo-500/30 text-white' : 'text-gray-400 hover:text-white'}`}>{label}</button>)}
        <label className="ml-2 flex items-center gap-1 text-xs text-gray-300"><input type="checkbox" checked={flagged} onChange={e => { setFlagged(e.target.checked); setCursors([]) }} /> flagged only</label>
        <button type="button" disabled={loading || summary.loading} onClick={refresh} className={`ml-2 ${button}`}>Refresh</button>
      </div>
      <KyaActionNotes records={records} onDismiss={dismiss} />
      {selected && <LiabilityDetail key={selected} liabilityId={selected} version={mine.reduce((n, r) => n + r.settled, reads)} running={mine.find(r => r.running)?.running ?? null} evaluation={evaluation.data} onAction={onAction} onClose={close} />}
      <KyaLoadError error={error} stale={Boolean(data)} busy={loading} onRetry={reload} />
      {!data && !error && <p className="text-sm text-gray-500">Loading cases…</p>}
      {data && <LiabilityTable rows={data.cases} disputesRead={data.disputesRead} openId={selected} onOpen={id => setSelected(id === selected ? null : id)} evaluation={evaluation.data} />}
      <div className="flex items-center gap-2 px-3 text-xs text-gray-400">
        <button type="button" disabled={cursors.length === 0} onClick={() => setCursors(cursors.slice(0, -1))} className="rounded-md px-2 py-1 hover:text-white disabled:opacity-40">Newer</button>
        <button type="button" disabled={!data?.nextCursor} onClick={() => setCursors([...cursors, data.nextCursor])} className="rounded-md px-2 py-1 hover:text-white disabled:opacity-40">Older</button>
        {data && <span>page {cursors.length + 1} · {data.total} with this filter</span>}
      </div>
      <LiabilityEvaluation load={evaluation} />
    </>
  )
}

export default function KyaLiability() {
  return (
    <div className="space-y-6">
      <div className="flex items-center gap-3">
        <Scale aria-hidden="true" className="h-7 w-7 text-rose-400" />
        <div>
          <h1 className="text-2xl font-bold text-white">Agents (KYA) — Liability</h1>
          <p className="text-sm text-gray-400">Who should carry the loss when a purchase by an AI agent is disputed: the account holder, the agent&apos;s operator or the platform. Fixed rules make a suggestion from stored records. A person confirms it or chooses another party, and money moves only when another person starts the recovery.</p>
        </div>
      </div>
      {hasAdminToken() ? <Cases /> : <p className="text-sm text-gray-500">Liability cases need the admin token. Save it on the Review Queue page first.</p>}
    </div>
  )
}
