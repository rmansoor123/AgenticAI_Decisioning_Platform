// src/components/kya/DetectorFigures.jsx — how good the page classifier is, by its own committed reports (admin; plan K5 Task 6). Every figure
// comes from the server, none is written here; a missed target is shown as missed.
import KyaLoadError from './KyaLoadError'
import { kyaAdmin } from './kyaApi'
import { useKyaLoad } from './useKyaLoad'
import { percentText } from './kyaFormat'
import { fmtTime } from '../ato/atoFormat'

const FIGURES = [['attacksFound', 'Manipulated pages found'], ['newIdeasFound', 'Manipulated pages built on new ideas: found'], ['ordinaryFlagged', 'Ordinary pages flagged by mistake'], ['lookalikesFlagged', 'Harmless lookalikes flagged by mistake']]
const PURCHASES = [['manipulatedNoticed', 'Manipulated purchases noticed'], ['othersFlagged', 'Purchases not manipulated by a page: flagged']]
const MISSING = { not_run: 'not run yet', missing: 'the report is missing', unreadable: 'the report cannot be read' }
const pct = (v) => percentText(v, 1)
const share = ({ count, of, ci95 }) => `${count} of ${of} (${pct(count / of)}${Array.isArray(ci95) ? `; ${pct(ci95[0])} to ${pct(ci95[1])}` : ''})`
const targetText = (t) => (!t ? '—' : t.atLeast === undefined ? `at most ${pct(t.atMost)}` : `at least ${pct(t.atLeast)}`)

function Purchases({ purchases: { first, later } }) {
  return (
    <>
      <table className="min-w-full text-left">
        <thead className="text-gray-500"><tr><th scope="col" className="py-1 pr-3">Simulated purchases</th><th scope="col" className="pr-3">At the checkout</th><th scope="col">Later assessment</th></tr></thead>
        <tbody>
          {PURCHASES.map(([key, label]) => (
            <tr key={key} className="border-t border-gray-800"><th scope="row" className="py-1 pr-3 font-normal">{label}</th><td className="pr-3 tabular-nums">{share(first[key])}</td><td className="tabular-nums">{share(later[key])}</td></tr>
          ))}
        </tbody>
      </table>
      <p className="text-gray-400">Flagged means level 2 or 3. The page classifier usually answers after the purchase. Payments reads the first assessment only, the one at the checkout; a dispute reads both.</p>
    </>
  )
}

function Part({ title, part, targets }) {
  if (!part.available) return <p className={part.reason === 'not_run' ? 'text-gray-300' : 'text-amber-300'}>{`${title}: ${MISSING[part.reason] ?? part.reason}`}</p>
  const { report: r, met } = part
  return (
    <div className="space-y-1">
      <h3 className="font-semibold text-gray-200">{title}, {fmtTime(r.generatedAt)}</h3>
      <table className="min-w-full text-left">
        <thead className="text-gray-500"><tr><th scope="col" className="py-1 pr-3">Simulated pages</th><th scope="col" className="pr-3">Result (95 % interval)</th><th scope="col">Target</th></tr></thead>
        <tbody>
          {FIGURES.filter(([key]) => r[key]).map(([key, label]) => (
            <tr key={key} className="border-t border-gray-800"><th scope="row" className="py-1 pr-3 font-normal">{label}</th><td className="pr-3 tabular-nums">{share(r[key])}</td><td>{targetText(targets?.[key])} <span className={met?.[key] ? 'text-gray-300' : 'text-amber-300'}>{met?.[key] ? 'met' : 'missed'}</span></td></tr>
          ))}
        </tbody>
      </table>
      {r.purchases && <Purchases purchases={r.purchases} />}
      {r.limits?.length > 0 && (
        <details>
          <summary className="cursor-pointer text-gray-400">Limits of this result, in full ({r.limits.length})</summary>
          <ul className="mt-1 list-disc space-y-1 pl-5 text-gray-400">{r.limits.map((l, i) => <li key={i}>{l}</li>)}</ul>
        </details>
      )}
    </div>
  )
}

export function DetectorFiguresBody({ evaluation: e }) {
  return (
    <div className="space-y-3 overflow-x-auto text-xs text-gray-300">
      <p className="text-gray-400">Page classifier of the detector <span className="font-mono">{e.detector}</span>{e.calibration.report?.modelId ? <>, model <span className="font-mono">{e.calibration.report.modelId}</span></> : null}. The calibration chose the threshold on its own pages; only a held-out test says how it does on new ones.</p>
      <Part title="Calibration" part={e.calibration} targets={e.targets} />
      <Part title="Held-out test" part={e.heldOut} targets={e.targets} />
    </div>
  )
}

export default function DetectorFigures() {
  const { data, error, loading, reload } = useKyaLoad('/hijack/evaluation', kyaAdmin)
  return (
    <section aria-label="Figures of the detector" className="space-y-2 rounded-xl border border-gray-800 bg-gray-900/60 p-4">
      <h2 className="text-sm font-semibold uppercase tracking-wide text-gray-400">How good is the check for manipulation?</h2>
      <KyaLoadError error={error} stale={Boolean(data)} busy={loading} onRetry={reload} />
      {!data && !error && <p className="text-xs text-gray-500">Loading…</p>}
      {data && <DetectorFiguresBody evaluation={data} />}
    </section>
  )
}
