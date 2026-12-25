// src/components/kya/farms/FarmDetail.jsx — one farm for the person who reviews it (plan K3 Task 8a; admin): each value of the
// evidence beside its threshold, who else looks like this, and that nothing was blocked.
import { useEffect, useRef } from 'react'
import KyaLoadError from '../KyaLoadError'
import FarmGraph from './FarmGraph'
import { kyaAdmin } from '../kyaApi'
import { useKyaLoad } from '../useKyaLoad'
import { farmReason, farmNotes, FARM_SHADOW, FARM_EFFECT, FARM_LOOKALIKES, FAMILY_TEXT, conditionLabel, conditionValue, plain } from '../kyaFormat'

function Family({ family, known, conditions }) {
  return (
    <div>
      <h3 className="font-semibold text-gray-200">{FAMILY_TEXT[family] ?? plain(family)}{known ? '' : ' — not known live'}</h3>
      {known && (
        <table className="text-left">
          <thead className="text-gray-500"><tr><th scope="col" className="pr-4">Condition</th><th scope="col" className="pr-4">This farm</th><th scope="col">Threshold</th></tr></thead>
          <tbody>{conditions.map(c => <tr key={c.id}><td className="pr-4">{conditionLabel(c.id)}</td><td className="pr-4 tabular-nums text-white">{conditionValue(c.id, c.value)}</td><td className="tabular-nums">{c.threshold === null ? '—' : `at least ${conditionValue(c.id, c.threshold)}`}</td></tr>)}</tbody>
        </table>
      )}
    </div>
  )
}

export function FarmFacts({ f }) {
  const hidden = f.memberCount - f.members.length
  return (
    <div className="space-y-3">
      <p className="font-semibold text-amber-300">{FARM_SHADOW}</p>
      <p>{FARM_EFFECT}</p>
      <p className="text-sm text-gray-100">{farmReason(f)}</p>
      {farmNotes(f).map(note => <p key={note} className="text-amber-300">{note}</p>)}
      <FarmGraph nodes={f.nodes} />
      <p>A farm needs at least {f.rule.minPrincipals ?? '—'} linked principals; this one has {f.memberCount}.{f.crossOperatorLinks > 0 ? ` ${f.crossOperatorLinks} of the shared values also appear at another operator.` : ''}</p>
      {!f.rule.comparable && <p className="text-amber-300">This farm was found under another version of the rule, so no thresholds are shown beside its values.</p>}
      <p className="text-gray-500">The values are those at the last checkout that met each condition set, counted over the linked principals only.</p>
      {f.conditions.map(c => <Family key={c.family} {...c} />)}
      {Object.keys(f.highest ?? {}).length > 0 && (
        <details>
          <summary className="cursor-pointer text-gray-400">Highest value of each measure at the checkouts that met a condition set (not one principal&apos;s, and not all at the same time)</summary>
          <ul>{Object.entries(f.highest).map(([id, v]) => <li key={id}>{conditionLabel(id)}: <span className="tabular-nums text-white">{conditionValue(id, v)}</span></li>)}</ul>
        </details>
      )}
      <p>Principals (masked): <span className="font-mono">{f.members.join(', ') || '—'}</span>{hidden > 0 ? ` and ${hidden} more not shown` : ''}</p>
      <p>Agents: <span className="font-mono">{f.agentIds.join(', ') || '—'}</span></p>
      <p className="rounded-lg border border-amber-800/60 p-2">{FARM_LOOKALIKES}</p>
    </div>
  )
}

export default function FarmDetail({ campaignId, onClose }) {
  const { data, error, loading, reload } = useKyaLoad(`/farms/${encodeURIComponent(campaignId)}`, kyaAdmin)
  const panel = useRef(null)
  useEffect(() => { panel.current?.focus() }, [])
  return (
    <section ref={panel} tabIndex={-1} aria-label={`Agent farm ${campaignId}`} className="space-y-3 rounded-xl border border-indigo-800/60 bg-gray-950/60 p-4 text-xs text-gray-300">
      <div className="flex items-center justify-between gap-2">
        <h2 className="font-mono text-sm text-white">{campaignId}</h2>
        <button type="button" onClick={onClose} className="rounded-lg border border-gray-700 px-3 py-1 hover:bg-gray-800">Close</button>
      </div>
      <KyaLoadError error={error} stale={Boolean(data)} busy={loading} onRetry={reload} />
      {!data && !error && <p className="text-gray-500">Loading…</p>}
      {data && <FarmFacts f={data} />}
    </section>
  )
}
