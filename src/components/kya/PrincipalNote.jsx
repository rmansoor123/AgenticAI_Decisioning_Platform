// src/components/kya/PrincipalNote.jsx — what must stand beside every suggestion of the account holder (plan K4 Task 6): the sentence the
// server builds from the held-out counts, the limit of the check for manipulation, and when nobody is named.
import { HIJACK_NOTE } from './kyaFormat'
import { NO_COUNTS_TEXT, NOBODY_WHEN_TEXT, OTHER_RULES_TEXT, rulesOfCounts } from './liabilityFormat'

export default function PrincipalNote({ evaluation, rulesVersion = null }) {
  const known = evaluation?.available === true
  return (
    <div role="note" className="space-y-1 rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-xs text-amber-100">
      <p className="font-semibold">{known ? evaluation.principal.text : NO_COUNTS_TEXT}</p>
      {known && <p>{rulesOfCounts(evaluation.report.inputs?.rules)}</p>}
      {known && rulesVersion && evaluation.report.inputs?.rules !== rulesVersion && <p>{OTHER_RULES_TEXT}</p>}
      <p>{HIJACK_NOTE}</p>
      <p>{NOBODY_WHEN_TEXT}</p>
    </div>
  )
}
