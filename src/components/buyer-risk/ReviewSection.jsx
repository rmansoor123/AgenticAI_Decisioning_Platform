// The part of a list page that opens one row: who decides, and the details. `selected`: the id in the address, so a row can be linked to.
import { useState } from 'react'
import { loadActor } from '../trust-safety/adminToken'
import AccessBar from './AccessBar'
import ReviewDetail from './ReviewDetail'

export default function ReviewSection({ kind, selected, onClose, onChanged }) {
  const [name, setName] = useState(loadActor)
  const [login, setLogin] = useState(0)
  return (
    <div className="space-y-4">
      <AccessBar name={name} onName={setName} onLogin={() => setLogin(n => n + 1)} />
      {selected && <ReviewDetail key={selected} kind={kind} id={selected} name={name} login={login} onClose={onClose} onChanged={onChanged} />}
    </div>
  )
}
