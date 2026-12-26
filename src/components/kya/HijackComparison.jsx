// src/components/kya/HijackComparison.jsx — the first and the later assessment of one checkout side by side (plan K5 Task 6). The first one
// stands; the later one is made once, when pages had no result yet.
import { hijackText } from './kyaFormat'
import { SIGNAL_TEXT } from './kyaCodes'
import { FIRST_REASON, flaggedBy, flaggedByText, fullyChecked, laterReason, levelClass, noLaterText } from './detectorFormat'
import { fmtTime } from '../ato/atoFormat'

const ROWS = [
  ['Assessed', (h) => fmtTime(h.at)],
  ['Reason', (h) => (h.reason ? laterReason(h) : FIRST_REASON)],
  ['Level and signals', (h) => <span className={levelClass(h)}>{hijackText({ result: 'verified', hijack: h })}</span>],
  ['Fully checked', (h) => (fullyChecked(h) ? 'yes' : <span className="text-amber-300">no</span>)],
  ['Pages read / flagged', (h) => `${h.pagesRead ?? '—'} / ${h.pagesFlagged ?? '—'}`],
  ['Flagged by', (h) => flaggedByText(flaggedBy(h))],
  ['Not checked by the page classifier', (h) => <span className={h.pagesUnscored > 0 ? 'text-amber-300' : ''}>{`${h.pagesUnscored ?? '—'} of ${h.pagesRead ?? '—'} pages`}</span>],
  ['Of these, awaited', (h) => h.pagesPending ?? '—'],
  ['Highest score of the fast layers', (h) => h.maxScore ?? '—'],
  ['Layers that took part', (h) => h.layers.join(', ') || '—']
]

export default function HijackComparison({ v }) {
  const { hijack: first, hijackLater: later } = v
  return (
    <div className="overflow-x-auto">
      <h3 className="mb-1 font-semibold text-gray-400">Check for manipulation</h3>
      <table className="min-w-full text-left text-gray-200">
        <thead className="text-gray-500"><tr><th scope="col" className="py-1 pr-3"><span className="sr-only">What</span></th><th scope="col" className="pr-3">First assessment</th><th scope="col">Later assessment</th></tr></thead>
        <tbody>
          {ROWS.map(([label, show], i) => (
            <tr key={label} className="border-t border-gray-800 align-top">
              <th scope="row" className="py-1 pr-3 font-normal text-gray-500">{label}</th>
              <td className="py-1 pr-3">{show(first)}</td>
              {later ? <td className="py-1">{show(later)}</td> : i === 0 && <td rowSpan={ROWS.length} className={`py-1 ${fullyChecked(first) ? 'text-gray-400' : 'text-amber-300'}`}>{noLaterText(v)}</td>}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

/** The signals of both assessments in words. */
export function SignalNotes({ v }) {
  const found = Object.keys(SIGNAL_TEXT).filter(s => v.hijack?.signals.includes(s) || v.hijackLater?.signals.includes(s))
  return found.length > 0 && <ul className="space-y-1 text-gray-400">{found.map(s => <li key={s}><span className="font-mono text-gray-200">{s}</span> {SIGNAL_TEXT[s]}</li>)}</ul>
}
