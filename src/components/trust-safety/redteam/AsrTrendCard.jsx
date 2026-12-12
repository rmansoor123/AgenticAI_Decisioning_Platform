// src/components/trust-safety/redteam/AsrTrendCard.jsx
import { LineChart, Line, XAxis, YAxis, CartesianGrid, Tooltip, Legend, ResponsiveContainer } from 'recharts'
import { History } from 'lucide-react'
import { arr, obj } from '../lab/labUtils'

const ENFORCED = '#e11d48'
const AS_CONFIGURED = '#0284c7'
const BLOCK_ONLY = '#d97706'
const pct = (x) => (typeof x === 'number' && Number.isFinite(x) ? Math.round(x * 1000) / 10 : null)

/** Attack success rate over time (spec §10): campaign ASR, enforced posture (escalate-or-higher, plan ruling 10) vs live
 *  parity (block-only at agent checkpoints) vs as configured, oldest first. */
export default function AsrTrendCard({ runs = [] }) {
  const data = arr(runs).filter(r => r?.kind === 'campaign').slice().reverse().map(r => ({
    when: r.createdAt ? new Date(r.createdAt).toLocaleDateString() : String(r.runId),
    runId: String(r.runId), enforced: pct(obj(r.summary).asr), blockOnly: pct(obj(r.summary).asrBlockOnly), asConfigured: pct(obj(r.summary).asrAsConfigured)
  }))
  return (
    <section className="rounded-xl border border-gray-800 bg-gray-900/60 p-4">
      <h2 className="mb-3 flex items-center gap-2 text-sm font-semibold uppercase tracking-wide text-gray-400"><History className="h-4 w-4" />Attack success over time</h2>
      {data.length === 0 ? <p className="text-sm text-gray-500">No campaigns yet — npm run safety:redteam (controller, paid).</p> : (
        <div className="h-56">
          <ResponsiveContainer width="100%" height="100%">
            <LineChart data={data} margin={{ top: 8, right: 16, bottom: 0, left: 0 }}>
              <CartesianGrid strokeDasharray="3 3" stroke="#1f2937" />
              <XAxis dataKey="when" stroke="#6b7280" tick={{ fill: '#9ca3af', fontSize: 10 }} />
              <YAxis domain={[0, 100]} unit="%" stroke="#6b7280" tick={{ fill: '#9ca3af', fontSize: 10 }} width={44} />
              <Tooltip contentStyle={{ background: '#111827', border: '1px solid #374151', color: '#e5e7eb' }} formatter={(v) => (v == null ? '—' : `${v}%`)} labelFormatter={(l, p) => `${l} · ${p?.[0]?.payload?.runId ?? ''}`} />
              <Legend wrapperStyle={{ fontSize: 11, color: '#d1d5db' }} />
              <Line type="monotone" dataKey="enforced" name="ASR enforced (escalate-or-higher)" stroke={ENFORCED} strokeWidth={2} dot={{ r: 4 }} activeDot={{ r: 6 }} connectNulls />
              <Line type="monotone" dataKey="blockOnly" name="ASR live parity (block-only)" stroke={BLOCK_ONLY} strokeWidth={2} strokeDasharray="5 3" dot={{ r: 4 }} activeDot={{ r: 6 }} connectNulls />
              <Line type="monotone" dataKey="asConfigured" name="ASR (as configured)" stroke={AS_CONFIGURED} strokeWidth={2} dot={{ r: 4 }} activeDot={{ r: 6 }} connectNulls />
            </LineChart>
          </ResponsiveContainer>
        </div>
      )}
    </section>
  )
}
