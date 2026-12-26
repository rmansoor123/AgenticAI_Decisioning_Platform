// src/components/kya/VerificationsTable.jsx — one row per agent checkout (admin; codes only). The hijack column never reads as a
// clearance: the note stands above it, and a check that did not run or was incomplete says so.
import { HIJACK_NOTE, VERDICT_CLASS, DECISION_TEXT, codesText, headroomText, hijackText, outcomeText, plain } from './kyaFormat'
import { checkMark, levelClass } from './detectorFormat'
import { fmtTime } from '../ato/atoFormat'

/** A small mark where a later assessment exists or is still open, and where the page classifier did not see every page. */
const Mark = ({ mark }) => mark && <span className={`mt-1 block ${mark.className}`}>{mark.text}</span>
const HEAD = ['Time', 'Result', 'Reasons', 'Mandate check', 'Headroom', 'Operator', 'Hijack level and signals', 'Decision', 'Outcome']

export default function VerificationsTable({ rows, openId = null, onOpen }) {
  return (
    <>
      <p className="px-3 py-2 text-xs text-amber-300">{HIJACK_NOTE}</p>
      <table className="min-w-full text-left text-xs text-gray-300">
        <thead className="text-gray-500"><tr>{HEAD.map(h => <th key={h} scope="col" className="px-3 py-2">{h}</th>)}<th scope="col" className="px-3 py-2"><span className="sr-only">Details</span></th></tr></thead>
        <tbody>
          {rows.map(v => (
            <tr key={v.verificationId} className="border-t border-gray-800 align-top">
              <td className="whitespace-nowrap px-3 py-2">{fmtTime(v.ts)}</td>
              <td className={`px-3 py-2 ${VERDICT_CLASS[v.result] ?? ''}`}>{v.result}</td>
              <td className="px-3 py-2 font-mono">{codesText(v.codes)}</td>
              <td className="px-3 py-2">{plain(v.mandateCheck)}</td>
              <td className="px-3 py-2 tabular-nums">{headroomText(v.headroom)}</td>
              <td className="px-3 py-2">{plain(v.operatorStanding)}</td>
              <td className={`px-3 py-2 ${levelClass(v.hijack)}`}>{hijackText(v)}<Mark mark={checkMark(v)} /></td>
              <td className="px-3 py-2">{DECISION_TEXT[v.decision] ?? '—'}</td>
              <td className="px-3 py-2">{outcomeText(v)}</td>
              <td className="px-3 py-2"><button type="button" aria-label={`Details of verification ${v.verificationId}`} aria-expanded={openId === v.verificationId} onClick={() => onOpen(v.verificationId)} className="rounded-md border border-gray-700 px-2 py-1 text-gray-300 hover:bg-gray-800">Details</button></td>
            </tr>
          ))}
          {rows.length === 0 && <tr><td colSpan={HEAD.length + 1} className="px-3 py-4 text-gray-500">No agent checkouts match in this window.</td></tr>}
        </tbody>
      </table>
    </>
  )
}
