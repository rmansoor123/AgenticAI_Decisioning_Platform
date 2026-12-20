// src/components/payments/intelligence/CampaignGraph.jsx — one campaign's shared infrastructure (admin). Labels are key prefixes;
// react-force-graph-2d renders nodeLabel as HTML, so every label is escaped.
import { useMemo } from 'react'
import ForceGraph2D from 'react-force-graph-2d'
import { toGraphData, INFRA_KIND_LABEL, escapeHtml } from './intelligenceFormat'

const COLOR = { account: '#60a5fa', card: '#f472b6', device: '#fbbf24', ip: '#a78bfa', shipping: '#34d399' }
export default function CampaignGraph({ graph }) {
  const data = useMemo(() => toGraphData(graph), [graph])
  if (!data.nodes.length) return <p className="text-sm text-gray-500">No graph for this campaign.</p>
  return (
    <div className="h-[420px] overflow-hidden rounded-lg border border-gray-800">
      <ForceGraph2D graphData={data} backgroundColor="#0b0f19" nodeLabel={n => escapeHtml(`${INFRA_KIND_LABEL[n.kind] ?? n.kind} ${n.label}…`)} nodeColor={n => COLOR[n.kind] ?? '#9ca3af'} nodeVal={n => (n.kind === 'account' ? 4 : 8)} linkColor={() => '#4b5563'} />
    </div>
  )
}
