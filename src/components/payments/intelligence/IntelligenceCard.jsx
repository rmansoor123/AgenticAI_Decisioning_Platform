// src/components/payments/intelligence/IntelligenceCard.jsx — Overview counts for the P4 model and campaigns (open, counts only).
import { BrainCircuit } from 'lucide-react'

export default function IntelligenceCard({ intelligence, migrationRequired }) {
  const model = intelligence?.model
  const campaigns = intelligence?.campaigns
  return (
    <section className="rounded-xl border border-gray-800 bg-gray-900/60 p-4">
      <h2 className="mb-2 flex items-center gap-2 text-sm font-semibold uppercase tracking-wide text-gray-400"><BrainCircuit className="h-4 w-4" />Intelligence (shadow)</h2>
      {migrationRequired ? <p className="text-sm text-gray-500">Apply migration 029 to see campaigns.</p> : !model || !campaigns ? <p className="text-sm text-gray-500">Not available.</p> : (
        <div className="grid grid-cols-2 gap-3 text-sm text-gray-300 md:grid-cols-4">
          <div><div className="text-xs text-gray-500">Model scored</div><div className="text-lg text-white">{model.scored}</div></div>
          <div><div className="text-xs text-gray-500">Model grey / high</div><div className="text-lg text-white">{model.byBand?.grey ?? 0} / {model.byBand?.high ?? 0}</div></div>
          <div><div className="text-xs text-gray-500">Active campaigns</div><div className="text-lg text-white">{campaigns.active}</div></div>
          <div><div className="text-xs text-gray-500">Accounts in active campaigns</div><div className="text-lg text-white">{campaigns.accountsInActive}</div></div>
          <p className="col-span-full text-[11px] text-gray-500">TS-PAY-MODEL is in shadow: the model score is recorded beside the deterministic score and changes no decision; the campaign boost is capped at grey and changes would-have records only. Model unavailable: {model.unavailable}.</p>
        </div>
      )}
    </section>
  )
}
