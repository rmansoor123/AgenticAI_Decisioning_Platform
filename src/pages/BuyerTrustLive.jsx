import { useState } from 'react'
import {
  Users, FileText, CheckCircle, XCircle, Clock,
  AlertTriangle, Loader, ArrowRight, Brain, Plus, RotateCcw
} from 'lucide-react'
import AgentFlowViewer from '../components/AgentFlowViewer'
import { useAgentFlow } from '../hooks/useAgentFlow'
import { useSellerForm } from '../hooks/useSellerForm'
import { safeJson } from '../utils/api'

const API_BASE = '/api'


function generateRandom() {
  return {
    sellerId: '',
    buyerId: `BUY-${Math.random().toString(36).substr(2, 8).toUpperCase()}`,
    purchaseAmount: parseFloat((Math.random() * 2990 + 10).toFixed(2)),
    isFirstPurchase: Math.random() > 0.5,
    chargebackHistory: Math.floor(Math.random() * 6),
    disputeCount: Math.floor(Math.random() * 11),
    deviceFingerprint: `FP-${Math.random().toString(36).substr(2, 8).toUpperCase()}`
  }
}

const getDecisionColor = (d) => d === 'APPROVE' ? 'emerald' : d === 'FLAG' ? 'amber' : d === 'RESTRICT' ? 'red' : 'gray'
const getDecisionIcon = (d) => d === 'APPROVE' ? CheckCircle : d === 'FLAG' ? Clock : d === 'RESTRICT' ? XCircle : AlertTriangle

function InputField({ label, field, placeholder, required, form }) {
  const { formData, errors, handleChange } = form
  return (
    <div>
      <label className="block text-sm text-gray-400 mb-1.5">{label}{required && ' *'}</label>
      <input type="text" value={formData[field]} onChange={(e) => handleChange(field, e.target.value)}
        className={`w-full px-3 py-2 bg-gray-800 border rounded-lg text-white text-sm ${errors[field] ? 'border-red-500' : 'border-gray-700'} focus:border-sky-500 focus:outline-none`}
        placeholder={placeholder} />
      {errors[field] && <p className="text-xs text-red-400 mt-1">{errors[field]}</p>}
    </div>
  )
}

export default function BuyerTrustLive() {
  const [isSubmitting, setSubmitting] = useState(false)
  const [result, setResult] = useState(null)
  const [correlationId, setCorrelationId] = useState(null)

  const { events, isConnected, isAgentRunning, agentDecision, pollingDone, clearEvents } = useAgentFlow(correlationId)
  const showDecision = !!(agentDecision && pollingDone)
  const submitting = isSubmitting && !showDecision
  const form = useSellerForm(generateRandom)
  const { formData, setFormData, errors, setErrors, handleChange, sellers } = form

  const validateForm = () => {
    const e = {}
    if (!formData.sellerId) e.sellerId = 'Required'
    if (!formData.buyerId) e.buyerId = 'Required'
    setErrors(e)
    return Object.keys(e).length === 0
  }

  const handleNewSubmission = () => {
    const d = generateRandom(); if (sellers.length) d.sellerId = sellers[Math.floor(Math.random() * sellers.length)].sellerId
    setFormData(d)
    clearEvents()
    setCorrelationId(null)
    setSubmitting(false)
    setResult(null)
    setErrors({})
  }

  const handleSubmit = async (e) => {
    e.preventDefault()
    if (!validateForm()) return
    clearEvents(); setCorrelationId(null); setSubmitting(true); setResult(null)
    try {
      const response = await fetch(`${API_BASE}/buyer-trust/`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sellerId: formData.sellerId,
          buyerId: formData.buyerId,
          purchaseAmount: formData.purchaseAmount,
          isFirstPurchase: formData.isFirstPurchase,
          chargebackHistory: formData.chargebackHistory,
          disputeCount: formData.disputeCount,
          deviceFingerprint: formData.deviceFingerprint
        })
      })
      const data = await safeJson(response)
      if (data.success) {
        if (data.correlationId) setCorrelationId(data.correlationId)
        setResult({ success: true, pending: true, entityId: data.checkId, message: data.message || 'Agent evaluation in progress...' })
      } else {
        setResult({ success: false, error: data.error || 'Failed' })
        setSubmitting(false)
      }
    } catch (error) {
      setResult({ success: false, error: error.message })
      setSubmitting(false)
    }
  }

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-bold text-white flex items-center gap-3">
            <div className="p-2 bg-gradient-to-br from-sky-500 to-blue-500 rounded-xl">
              <Users className="w-6 h-6 text-white" />
            </div>
            Live Buyer Trust
          </h1>
          <p className="text-gray-400 mt-1">Submit buyer data and watch the agent evaluate trust signals in real-time</p>
        </div>
        <div className="flex items-center gap-2">
          <a href="/buyer-trust" className="px-4 py-2 bg-gray-800 hover:bg-gray-700 text-gray-300 text-sm font-medium rounded-lg border border-gray-700 transition-colors flex items-center gap-2">
            <FileText className="w-4 h-4" /> View All Checks
          </a>
          <button onClick={handleNewSubmission} disabled={submitting} className="px-4 py-2 bg-sky-600 hover:bg-sky-500 text-white text-sm font-semibold rounded-lg transition-colors flex items-center gap-2 disabled:opacity-50">
            <Plus className="w-4 h-4" /> New Buyer
          </button>
        </div>
      </div>

      <div className="flex gap-6" style={{ height: 'calc(100vh - 160px)' }}>
        <div className="w-[520px] flex-shrink-0 overflow-y-auto pr-2">
          <form onSubmit={handleSubmit} className="space-y-4">
            <div className="bg-[#12121a] rounded-xl border border-gray-800 p-4">
              <h3 className="font-semibold text-white mb-3 flex items-center gap-2 text-sm">
                <Users className="w-4 h-4 text-sky-400" /> Buyer Details
              </h3>
              <p className="text-xs text-gray-500 mb-3">What you enter is a statement. An approval needs approved, undisputed purchases of this buyer on record, otherwise a person looks at it.</p>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-sm text-gray-400 mb-1.5">Seller *</label>
                  <select value={formData.sellerId} onChange={(e) => handleChange('sellerId', e.target.value)}
                    className={`w-full px-3 py-2 bg-gray-800 border rounded-lg text-white text-sm ${errors.sellerId ? 'border-red-500' : 'border-gray-700'} focus:border-sky-500 focus:outline-none`}>
                    <option value="">Select seller</option>
                    {sellers.map(p => <option key={p.sellerId} value={p.sellerId}>{p.sellerId} — {p.name}</option>)}
                  </select>
                  {errors.sellerId && <p className="text-xs text-red-400 mt-1">{errors.sellerId}</p>}
                </div>
                <InputField form={form} label="Buyer ID" field="buyerId" placeholder="BUY-XXXXX" required />
                <InputField form={form} label="Purchase Amount ($)" field="purchaseAmount" placeholder="10-3000" />
                <div>
                  <label className="block text-sm text-gray-400 mb-1.5">First Purchase</label>
                  <select value={formData.isFirstPurchase.toString()} onChange={(e) => handleChange('isFirstPurchase', e.target.value === 'true')}
                    className="w-full px-3 py-2 bg-gray-800 border border-gray-700 rounded-lg text-white text-sm focus:border-sky-500 focus:outline-none">
                    <option value="true">Yes</option>
                    <option value="false">No</option>
                  </select>
                </div>
                <InputField form={form} label="Chargeback History (0-5)" field="chargebackHistory" placeholder="0-5" />
                <InputField form={form} label="Dispute Count (0-10)" field="disputeCount" placeholder="0-10" />
                <InputField form={form} label="Device Fingerprint" field="deviceFingerprint" placeholder="FP-XXXXX" />
              </div>
            </div>

            <button type="button" onClick={() => { const d = generateRandom(); if (sellers.length) d.sellerId = sellers[Math.floor(Math.random() * sellers.length)].sellerId; setFormData(d) }} className="w-full py-2 bg-gray-800 hover:bg-gray-700 text-gray-300 text-sm rounded-lg border border-gray-700 flex items-center justify-center gap-2 transition-colors">
              <RotateCcw className="w-4 h-4" /> Generate Random Buyer
            </button>

            <button type="submit" disabled={submitting} className="w-full py-3 bg-gradient-to-r from-sky-600 to-blue-600 hover:from-sky-500 hover:to-blue-500 text-white font-semibold rounded-xl flex items-center justify-center gap-2 disabled:opacity-50 disabled:cursor-not-allowed transition-all">
              {submitting ? (<><Loader className="w-5 h-5 animate-spin" /> Agent Evaluating...</>) : (<><Brain className="w-5 h-5" /> Submit for AI Evaluation <ArrowRight className="w-4 h-4" /></>)}
            </button>
          </form>

          {result && !result.success && (
            <div className="mt-4"><div className="bg-red-500/10 border border-red-500/30 rounded-xl p-4">
              <div className="flex items-center gap-2 text-red-400"><XCircle className="w-5 h-5" /><span className="font-semibold">Error</span></div>
              <p className="text-sm text-gray-300 mt-1">{result.error}</p>
            </div></div>
          )}

          {result?.pending && !showDecision && (
            <div className="mt-4"><div className="bg-sky-500/10 border border-sky-500/30 rounded-xl p-4">
              <div className="flex items-center gap-3"><Loader className="w-5 h-5 text-sky-400 animate-spin" /><div>
                <h4 className="font-semibold text-sky-400">Agent Evaluating...</h4>
                <p className="text-xs text-gray-400 mt-0.5">Check: {result.entityId}</p>
              </div></div>
            </div></div>
          )}

          {showDecision && agentDecision.decision !== 'ERROR' && (() => {
            const Icon = getDecisionIcon(agentDecision.decision)
            const color = getDecisionColor(agentDecision.decision)
            return (
              <div className="mt-4"><div className={`bg-[#12121a] rounded-xl border p-4 border-${color}-500/30`}>
                <div className="flex items-center gap-3 mb-3">
                  <Icon className={`w-6 h-6 text-${color}-400`} />
                  <div><h4 className={`font-bold text-${color}-400 text-lg`}>{agentDecision.decision}</h4>
                    {agentDecision.decision !== 'APPROVE' && <p className="text-xs text-gray-400">{agentDecision.decision === 'RESTRICT' ? 'Proposed by the agent. A person decides.' : 'A person has to look at it.'}{result?.entityId && <> <a href={`/buyer-trust?check=${encodeURIComponent(result.entityId)}`} className="text-indigo-300 underline">Look at the facts and decide</a></>}</p>}
                    {agentDecision.confidence != null && <p className="text-xs text-gray-400">Confidence: {(agentDecision.confidence * 100).toFixed(0)}%</p>}</div>
                </div>
                {agentDecision.reasoning && <p className="text-sm text-gray-300 mb-2">{typeof agentDecision.reasoning === 'string' ? agentDecision.reasoning : JSON.stringify(agentDecision.reasoning)}</p>}
                <div className="flex items-center gap-4 text-xs text-gray-500">
                  <span>Risk Score: {agentDecision.riskScore == null ? 'not known' : `${agentDecision.riskScore}/100`}</span>
                  <span>Seller: {agentDecision.sellerId}</span>
                </div>
              </div></div>
            )
          })()}

          {showDecision && agentDecision?.decision === 'ERROR' && (
            <div className="mt-4"><div className="bg-red-500/10 border border-red-500/30 rounded-xl p-4">
              <div className="flex items-center gap-2 text-red-400"><XCircle className="w-5 h-5" /><span className="font-semibold">Agent Error</span></div>
              <p className="text-sm text-gray-300 mt-1">{agentDecision.error}</p>
            </div></div>
          )}
        </div>

        <div className="flex-1 min-w-0">
          <AgentFlowViewer events={correlationId ? events : []} isConnected={isConnected} isRunning={correlationId ? (isAgentRunning || submitting) : false} correlationId={correlationId} />
        </div>
      </div>
    </div>
  )
}
