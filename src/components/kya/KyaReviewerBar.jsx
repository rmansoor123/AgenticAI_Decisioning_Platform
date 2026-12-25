// src/components/kya/KyaReviewerBar.jsx — the per-reviewer token for KYA analyst actions (phase e pattern): saved once in this
// browser, shown masked, sent only as a header.
import { useState } from 'react'
import { KeyRound } from 'lucide-react'
import { loadReviewerToken, saveReviewerToken } from '../trust-safety/adminToken'
import { maskToken } from '../ato/atoFormat'

const OPERATOR_STEPS = 'activating, restricting, suspending, reinstating an operator and revoking a key each need one'
const OPERATOR_RULES = 'Activation without a KYB approve or of a company related to a suspended one, and reinstatement from suspended, need a second, different reviewer.'

/** `needs`: which actions of the page need a token; `rules`: which need a second person. */
export default function KyaReviewerBar({ needs = OPERATOR_STEPS, rules = OPERATOR_RULES }) {
  const [token, setToken] = useState(loadReviewerToken())
  const [draft, setDraft] = useState('')
  const save = () => { const v = draft.trim(); if (!v) return; saveReviewerToken(v); setToken(v); setDraft('') }
  const clear = () => { saveReviewerToken(''); setToken(''); setDraft('') }
  return (
    <section className="flex flex-wrap items-center gap-3 rounded-xl border border-gray-800 bg-gray-900/60 p-3 text-xs text-gray-300">
      <KeyRound aria-hidden="true" className="h-4 w-4 text-amber-300" />
      {token ? <span>Your reviewer token <span className="font-mono text-gray-100">{maskToken(token)}</span></span> : <span className="text-gray-500">No reviewer token saved: {needs} (issued by <span className="font-mono">npm run safety:reviewers</span>). {rules}</span>}
      <input aria-label="Reviewer token" type="password" autoComplete="off" value={draft} onChange={e => setDraft(e.target.value)} placeholder="Reviewer token" className="rounded-lg border border-gray-700 bg-gray-950 px-3 py-1 text-gray-100" />
      <button type="button" onClick={save} className="rounded-lg bg-indigo-600 px-3 py-1 font-medium text-white hover:bg-indigo-500">Save</button>
      {token && <button type="button" onClick={clear} className="rounded-lg border border-gray-700 px-3 py-1 hover:bg-gray-800">Clear</button>}
    </section>
  )
}
