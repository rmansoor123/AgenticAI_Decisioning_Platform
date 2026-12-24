// src/components/kya/KyaPager.jsx — Previous / Next over a list read with the API's `offset` (as CheckoutsTable does).
import { pageInfo } from './kyaFormat'

const button = 'rounded-md px-2 py-1 hover:text-white disabled:opacity-40'

export default function KyaPager({ offset, shown, total, onPage }) {
  const { text, prev, next } = pageInfo({ offset, shown, total })
  return (
    <div className="flex items-center gap-2 px-3 py-2 text-xs text-gray-400">
      <button type="button" disabled={prev === null} onClick={() => onPage(prev)} className={button}>Previous</button>
      <button type="button" disabled={next === null} onClick={() => onPage(next)} className={button}>Next</button>
      <span>{text}</span>
    </div>
  )
}
