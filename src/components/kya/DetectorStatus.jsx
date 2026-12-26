// src/components/kya/DetectorStatus.jsx — the page classifier and the later assessments in the status card (open: counts, codes and names
// only). Counts since the gateway started. What the server did not report shows a dash, never a zero.
import Stat from './KyaStat'
import { codeText } from './kyaCodes'
import { STATE_TEXT } from './detectorFormat'
import { fmtTime } from '../ato/atoFormat'

const sum = (...counts) => (counts.every(Number.isFinite) ? counts.reduce((a, b) => a + b, 0) : '—')

export default function DetectorStatus({ hijack: h }) {
  const s = h?.steer
  const l = h?.later
  const failures = [s?.lastFailureCode, l?.lastFailureCode].filter(Boolean)
  return (
    <>
      <Stat label="Detector / model"><span className="break-all font-mono text-xs">{s?.version ?? '—'} / {s?.modelId ?? '—'}</span></Stat>
      <Stat label="Page classifier">{s?.state ? <span className={s.state === 'ready' ? 'text-emerald-300' : 'text-amber-300'}>{STATE_TEXT[s.state] ?? s.state}</span> : '—'}</Stat>
      <Stat label="Pages queued">{s?.queued ?? '—'}</Stat>
      <Stat label="Pages scored / flagged">{s?.scored ?? '—'} / {s?.flagged ?? '—'}</Stat>
      <Stat label="Pages failed / dropped">{s?.failed ?? '—'} / {s?.dropped ?? '—'}</Stat>
      <Stat label="Last batch">{s?.lastBatch ? <span className="text-xs">{fmtTime(s.lastBatch.at)}: {s.lastBatch.pages} pages, {s.lastBatch.windows} windows, {(s.lastBatch.ms / 1000).toFixed(1)} s</span> : '—'}</Stat>
      <Stat label="Checkouts not fully checked">{h?.notFullyChecked ?? '—'} of {h?.assessed ?? '—'}</Stat>
      <Stat label="Second checks">
        <span className="text-xs">{l ? `waiting ${l.waiting ?? '—'} · complete ${l.scored ?? '—'} · with pages missing ${l.waited ?? '—'} · raised to a review ${l.raised ?? '—'} · never made ${sum(l.expired, l.dropped)} · failed attempts ${l.failed ?? '—'}` : '—'}</span>
      </Stat>
      {failures.length > 0 && <p className="col-span-full text-xs text-amber-300">Last failure: {[...new Set(failures)].map(codeText).join(' ')}</p>}
    </>
  )
}
