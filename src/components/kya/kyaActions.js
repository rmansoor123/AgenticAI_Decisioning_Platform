// src/components/kya/kyaActions.js — the analyst actions of one page: what is in flight and what each answered. It lives in
// the page, not in the panel or row that started an action, so closing that neither loses the answer nor allows a second send.
import { useEffect, useState } from 'react'
import { actionErrorNote } from './kyaFormat'

/** `run(key, { label, subject, request, describe, group })`: one request at a time per `group` (default: the key). A record is
 *  { running, note, subject, group, started, settled }; its note stays until dismissed or until the key's next answer.
 *  `run` resolves to true when an answer was applied: false when nothing was sent, or the page has unmounted. */
export function createActionRunner(onChange) {
  let records = {}
  let live = false
  const set = (key, record) => { records = { ...records, [key]: record }; if (live) onChange(records) }
  return {
    attach() { live = true },
    detach() { live = false },
    async run(key, { label, subject, request, describe, group = key }) {
      if (Object.values(records).some(r => r.group === group && r.running)) return false
      const before = records[key] ?? { note: null, started: 0, settled: 0 }
      set(key, { ...before, running: label, subject, group, started: before.started + 1 })
      let note
      try {
        note = { ok: true, text: `${subject}: ${describe(await request())}` }
      } catch (e) { note = { ok: false, text: `${subject}: ${actionErrorNote(label, e)}` } }
      set(key, { ...records[key], running: null, note, settled: records[key].settled + 1 })
      return live
    },
    dismiss(key) { if (records[key] && !records[key].running) set(key, { ...records[key], note: null }) }
  }
}

/** { records, run, dismiss } for a page; `run` and `dismiss` are stable. */
export function useKyaActions() {
  const [records, setRecords] = useState({})
  const [runner] = useState(() => createActionRunner(setRecords))
  useEffect(() => { runner.attach(); return () => runner.detach() }, [runner])
  return { records, run: runner.run, dismiss: runner.dismiss }
}
