// What the lists of returns and buyer checks have in common. A status is a word without a colour: most rows wait only because a record is missing.
import { statusText } from './reviewFormat'

export function ListHead({ title, count, total, error, filters, status, onStatus }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 border-b border-gray-800 px-4 py-3">
      <h2 className="font-semibold text-white">{title}</h2>
      <div className="flex flex-wrap items-center gap-3 text-xs text-gray-400">
        <span role="status">{error ? 'The list could not be loaded.' : `${count} of ${total}, newest first`}</span>
        <select aria-label="Show status" value={status} onChange={e => onStatus(e.target.value)} className="rounded-lg border border-gray-700 bg-gray-950 px-2 py-1 text-sm text-gray-100">
          <option value="">All</option>
          {filters.map(s => <option key={s} value={s}>{s === 'REJECTED' ? 'Refused (older word)' : statusText(s)}</option>)}
        </select>
      </div>
    </div>
  )
}

export function RowStatus({ row }) {
  return (
    <>
      <span className="rounded bg-gray-700/60 px-2 py-1 text-xs text-gray-200">{statusText(row.status)}</span>
      {row.stuck && <div className="mt-1 text-xs text-gray-300">Stuck: the check did not end. A person has to decide.</div>}
      {row.caseMissing && <div className="mt-1 text-xs text-gray-300">The case could not be confirmed. A person has to look at it here.</div>}
    </>
  )
}

export function OpenButton({ id, selected, onOpen }) {
  if (!id) return null
  return <button type="button" aria-label={`Look at ${id}`} aria-expanded={selected === id} onClick={() => onOpen(id)} className="whitespace-nowrap rounded-lg border border-gray-600 px-3 py-1.5 text-xs text-gray-100 hover:bg-gray-800">Look at it</button>
}
