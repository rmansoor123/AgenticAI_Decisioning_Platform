// Representment packet editor (spec §10): sections of claims; every claim must cite available fact ids (the server re-runs the
// cited-field check and answers with its codes). React children only.
import { useState } from 'react'
import { Plus, Trash2, Save, X } from 'lucide-react'
import { toEditable, fromEditable } from './disputesFormat'

export default function PacketEditor({ packet, facts, busy, onSave, onCancel }) {
  const [rows, setRows] = useState(() => toEditable(packet))
  const update = (fn) => setRows(r => fn(r.map(s => ({ ...s, claims: s.claims.map(c => ({ ...c })) }))))
  const available = (facts || []).filter(f => f.available)
  return (
    <div className="space-y-3 rounded-lg border border-indigo-800/60 bg-gray-950/60 p-3">
      <p className="text-xs text-gray-400">Cite facts by id (comma separated). Available: {available.map(f => `${f.id} ${f.kind.replace(/_/g, ' ')}`).join(' · ') || 'none'}.</p>
      {rows.map((s, si) => (
        <div key={si} className="space-y-2 rounded-md border border-gray-800 p-2">
          <div className="flex items-center gap-2">
            <input aria-label="Section heading" value={s.heading} onChange={e => update(r => { r[si].heading = e.target.value; return r })} className="flex-1 rounded border border-gray-700 bg-gray-950 px-2 py-1 text-xs text-gray-100" />
            <button type="button" aria-label="Remove section" onClick={() => update(r => r.filter((_, i) => i !== si))} className="text-gray-500 hover:text-red-300"><Trash2 className="h-4 w-4" /></button>
          </div>
          {s.claims.map((c, ci) => (
            <div key={ci} className="flex flex-wrap items-start gap-2">
              <textarea aria-label="Claim" value={c.text} onChange={e => update(r => { r[si].claims[ci].text = e.target.value; return r })} rows={2} className="min-w-[16rem] flex-1 rounded border border-gray-700 bg-gray-950 px-2 py-1 text-xs text-gray-100" />
              <input aria-label="Cited facts" value={c.cites} onChange={e => update(r => { r[si].claims[ci].cites = e.target.value; return r })} placeholder="F1, F3" className="w-28 rounded border border-gray-700 bg-gray-950 px-2 py-1 font-mono text-xs text-gray-100" />
              <button type="button" aria-label="Remove claim" onClick={() => update(r => { r[si].claims = r[si].claims.filter((_, j) => j !== ci); return r })} className="text-gray-500 hover:text-red-300"><Trash2 className="h-4 w-4" /></button>
            </div>
          ))}
          <button type="button" onClick={() => update(r => { r[si].claims.push({ text: '', cites: '' }); return r })} className="flex items-center gap-1 text-xs text-indigo-300 hover:text-indigo-200"><Plus className="h-3 w-3" />Claim</button>
        </div>
      ))}
      <div className="flex flex-wrap gap-2">
        <button type="button" onClick={() => update(r => [...r, { heading: 'Section', claims: [{ text: '', cites: '' }] }])} className="flex items-center gap-1 rounded-md border border-gray-700 px-2 py-1 text-xs text-gray-300 hover:bg-gray-800"><Plus className="h-3 w-3" />Section</button>
        <button type="button" disabled={busy} onClick={() => onSave(fromEditable(rows))} className="flex items-center gap-1 rounded-md bg-indigo-600 px-3 py-1 text-xs font-medium text-white hover:bg-indigo-500 disabled:opacity-50"><Save className="h-3 w-3" />Save as a new version</button>
        <button type="button" onClick={onCancel} className="flex items-center gap-1 rounded-md border border-gray-700 px-3 py-1 text-xs text-gray-300 hover:bg-gray-800"><X className="h-3 w-3" />Cancel</button>
      </div>
    </div>
  )
}
