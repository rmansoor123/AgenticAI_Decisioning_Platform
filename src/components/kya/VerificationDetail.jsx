// src/components/kya/VerificationDetail.jsx — one verification with the policy records it caused (admin). An operator restriction
// is recorded once per operator and day, under the checkout that caused it first.
import { X } from 'lucide-react'
import { kyaAdmin } from './kyaApi'
import { useKyaLoad } from './useKyaLoad'
import KyaLoadError from './KyaLoadError'
import HijackComparison, { SignalNotes } from './HijackComparison'
import { hasPageChecks } from './detectorFormat'
import { OUTCOME_TEXT, codesText, fmtCents, hijackText } from './kyaFormat'
import { fmtTime } from '../ato/atoFormat'

const Fact = ({ label, children }) => <div><dt className="text-gray-500">{label}</dt><dd className="break-all text-gray-200">{children}</dd></div>

export function VerificationFacts({ d }) {
  const { verification: v, actions } = d
  const h = v.hijack
  const compared = v.result === 'verified' && (hasPageChecks(h) || Boolean(v.hijackLater))
  return (
    <div className="space-y-4 text-xs">
      <dl className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Fact label="Checkout"><span className="font-mono">{v.checkoutId}</span></Fact>
        <Fact label="Agent"><span className="font-mono">{v.agentId ?? '—'}</span></Fact>
        <Fact label="Operator"><span className="font-mono">{v.operatorId ?? '—'}</span></Fact>
        <Fact label="Mandate"><span className="font-mono">{v.mandateId ?? '—'}</span></Fact>
        <Fact label="Amount">{fmtCents(v.amountCents, v.currency)}</Fact>
        {!compared && <Fact label="Hijack level and signals">{hijackText(v)}</Fact>}
        {!compared && <Fact label="Pages read / flagged">{h?.pagesRead ?? '—'} / {h?.pagesFlagged ?? '—'}</Fact>}
        {!compared && <Fact label="Highest page score">{h?.maxScore ?? '—'}{h?.layers?.length ? ` (${h.layers.join(', ')})` : ''}</Fact>}
      </dl>
      {compared && <HijackComparison v={v} />}
      {!compared && v.result === 'verified' && h && <p className="text-gray-400">The page classifier did not take part in this check.</p>}
      <SignalNotes v={v} />
      <div>
        <h3 className="mb-1 font-semibold text-gray-400">Policy records</h3>
        {actions.length === 0 && <p className="text-gray-500">No policy fired for this checkout.</p>}
        <ul className="space-y-1">
          {actions.map(a => <li key={a.actionId} className="flex flex-wrap gap-2 rounded bg-gray-800/60 px-2 py-1"><span className="font-mono text-gray-200">{a.policyId}</span><span>{OUTCOME_TEXT[a.outcome] ?? a.outcome} ({a.mode}{a.fallback ? `, ${a.fallback}` : ''}{a.late ? ', after the later assessment' : ''})</span><span className="font-mono text-gray-400">{codesText(a.reasonCodes)}</span><span className="text-gray-500">{fmtTime(a.ts)}</span></li>)}
        </ul>
      </div>
    </div>
  )
}

export default function VerificationDetail({ verificationId, onClose }) {
  const { data, error, loading, reload } = useKyaLoad(`/verifications/${verificationId}`, kyaAdmin)
  return (
    <section aria-label="Verification details" className="space-y-3 rounded-xl border border-gray-700 bg-gray-900 p-4">
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-sm font-semibold text-gray-300">Verification <span className="font-mono">{verificationId}</span></h2>
        <button type="button" aria-label="Close details" onClick={onClose} className="rounded-md p-1 text-gray-400 hover:text-white"><X aria-hidden="true" className="h-4 w-4" /></button>
      </div>
      <KyaLoadError error={error} stale={Boolean(data)} busy={loading} onRetry={reload} />
      {!data && !error && <p className="text-xs text-gray-500">Loading…</p>}
      {data && <VerificationFacts d={data} />}
    </section>
  )
}
