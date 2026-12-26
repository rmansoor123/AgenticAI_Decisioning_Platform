// The name and the login of the person who decides (pattern of the reviewer bars): saved in this browser, the token shown masked and sent only
// as a header.
import { useState } from 'react'
import { KeyRound } from 'lucide-react'
import { loadAdminToken, saveActor, saveAdminToken } from '../trust-safety/adminToken'
import { maskToken } from '../ato/atoFormat'
import { NAME_MAX } from './reviewFormat'

const FIELD = 'w-full rounded-lg border border-gray-700 bg-gray-950 px-3 py-1.5 text-gray-100 sm:w-48'

/** onLogin: a token was saved or cleared. */
export default function AccessBar({ name, onName, onLogin }) {
  const [token, setToken] = useState(loadAdminToken)
  const [draft, setDraft] = useState('')
  const keep = (value) => { saveAdminToken(value); setToken(value); setDraft(''); onLogin() }
  return (
    <form onSubmit={e => e.preventDefault()} className="flex flex-wrap items-center gap-3 rounded-xl border border-gray-800 bg-gray-900/60 p-3 text-xs text-gray-300">
      <KeyRound aria-hidden="true" className="h-4 w-4 text-gray-400" />
      <input aria-label="Your name" value={name} maxLength={NAME_MAX} onChange={e => { onName(e.target.value); saveActor(e.target.value) }} placeholder="Your name" className={FIELD} />
      <span>{token ? <>Admin token <span className="font-mono text-gray-100">{maskToken(token)}</span></> : 'No admin token saved'}</span>
      <input aria-label="Safety admin token" type="password" autoComplete="off" value={draft} onChange={e => setDraft(e.target.value)} placeholder="Safety admin token" className={FIELD} />
      <button type="submit" onClick={() => { if (draft.trim()) keep(draft.trim()) }} className="rounded-lg bg-indigo-600 px-3 py-1.5 font-medium text-white hover:bg-indigo-500">Save token</button>
      {token && <button type="button" onClick={() => keep('')} className="rounded-lg border border-gray-700 px-3 py-1.5 hover:bg-gray-800">Clear token</button>}
    </form>
  )
}
