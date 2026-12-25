// The packet editor of a dispute about an agent purchase (plan K4 Task 6): approved sentences to pick and order, no free text. The server
// checks the result again.
import { useState } from 'react'
import { ArrowDown, ArrowUp, Save, X } from 'lucide-react'
import { changeRow, headingOf, initialSections, moveRow, moveSection, packetOf, packetProblems } from './agentPacket'
import { NO_FREE_TEXT, factName } from './disputesFormat'

function Moves({ name, busy, first, last, onMove }) {
  const btn = 'rounded border border-gray-700 p-0.5 text-gray-300 hover:bg-gray-800 disabled:opacity-30'
  return (
    <span className="flex gap-1">
      <button type="button" aria-label={`Move up: ${name}`} disabled={busy || first} onClick={() => onMove(-1)} className={btn}><ArrowUp aria-hidden="true" className="h-3 w-3" /></button>
      <button type="button" aria-label={`Move down: ${name}`} disabled={busy || last} onClick={() => onMove(1)} className={btn}><ArrowDown aria-hidden="true" className="h-3 w-3" /></button>
    </span>
  )
}

export default function AgentPacketEditor({ evidence, busy, onSave, onCancel }) {
  const [state, setState] = useState(() => initialSections(evidence))
  const problems = packetProblems(state)
  return (
    <div className="space-y-3 rounded-lg border border-indigo-800/60 bg-gray-950/60 p-3 text-xs">
      <p className="text-gray-400">{NO_FREE_TEXT}</p>
      {state.map((s, si) => (
        <fieldset key={s.heading} className="space-y-1 rounded-md border border-gray-800 p-2">
          <legend className="flex items-center gap-2 px-1 font-semibold text-gray-300">{headingOf(s)}<Moves name={s.heading} busy={busy} first={si === 0} last={si === state.length - 1} onMove={by => setState(x => moveSection(x, si, by))} /></legend>
          {s.rows.map((r, i) => (
            <div key={r.id} className="flex flex-wrap items-center gap-2">
              <label className="flex flex-1 items-center gap-2 text-gray-200">
                <input type="checkbox" checked={r.picked} disabled={busy} onChange={e => setState(x => changeRow(x, si, r.id, { picked: e.target.checked }))} />
                <span>{r.sentence} <span className="font-mono text-gray-500">[{r.id}]</span>{r.adverse && <span className="ml-1 text-amber-300">speaks against the purchase</span>}</span>
              </label>
              {r.sentences.length > 1 && <select aria-label={`Wording: ${factName(r.kind)}`} value={r.sentence} disabled={busy} onChange={e => setState(x => changeRow(x, si, r.id, { sentence: e.target.value }))} className="max-w-xs rounded border border-gray-700 bg-gray-950 px-2 py-1 text-gray-100">{r.sentences.map(t => <option key={t} value={t}>{t}</option>)}</select>}
              <Moves name={factName(r.kind)} busy={busy} first={i === 0} last={i === s.rows.length - 1} onMove={by => setState(x => moveRow(x, si, i, by))} />
            </div>
          ))}
        </fieldset>
      ))}
      {problems.map(p => <p key={p} role="alert" className="text-amber-300">{p}</p>)}
      <div className="flex flex-wrap gap-2">
        <button type="button" disabled={busy || problems.length > 0} onClick={() => onSave(packetOf(state))} className="flex items-center gap-1 rounded-md bg-indigo-600 px-3 py-1 font-medium text-white hover:bg-indigo-500 disabled:opacity-50"><Save aria-hidden="true" className="h-3 w-3" />Save as a new version</button>
        <button type="button" disabled={busy} onClick={onCancel} className="flex items-center gap-1 rounded-md border border-gray-700 px-3 py-1 text-gray-300 hover:bg-gray-800 disabled:opacity-50"><X aria-hidden="true" className="h-3 w-3" />Cancel</button>
      </div>
    </div>
  )
}
