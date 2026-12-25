// src/components/kya/KyaPager.jsx — Previous / Next over a list read with the API's `offset` (as CheckoutsTable does). It
// stays on screen while a page loads or after it failed (`shown` and `total` undefined, the last total still counts), so the
// buttons keep the keyboard focus and a failed page can be left. Give it a `key` per filter: another list has another total.
import { useState } from 'react'
import { useResetOnChange } from '../../hooks/useResetOnChange'
import { pageInfo } from './kyaFormat'

/** aria-disabled, not disabled: a browser takes the focus from a disabled button. */
function PageButton({ to, onPage, children }) {
  return <button type="button" aria-disabled={to === null} onClick={() => { if (to !== null) onPage(to) }} className="rounded-md px-2 py-1 hover:text-white aria-disabled:cursor-default aria-disabled:opacity-40">{children}</button>
}

export default function KyaPager({ offset, shown, total, onPage }) {
  const [lastTotal, setLastTotal] = useState(total)
  useResetOnChange(total, () => { if (total !== undefined) setLastTotal(total) })
  if (lastTotal === undefined) return null
  const { text, prev, next } = pageInfo({ offset, shown, total: total ?? lastTotal })
  return (
    <div className="flex items-center gap-2 px-3 py-2 text-xs text-gray-400">
      <PageButton to={prev} onPage={onPage}>Previous</PageButton>
      <PageButton to={next} onPage={onPage}>Next</PageButton>
      <span>{text}</span>
    </div>
  )
}
