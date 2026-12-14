// src/components/ato/CampaignGraph.jsx — shared-infrastructure graph of one campaign (admin). Labels are seller ids and
// hashed-key prefixes from the API. react-force-graph-2d shows nodeLabel through an HTML tooltip, so every label is escaped.
import { useMemo } from 'react'
import ForceGraph2D from 'react-force-graph-2d'
import { toGraphData, INFRA_KIND_LABEL, escapeHtml } from './atoFormat'

const COLOR = { account: '#60a5fa', bank: '#f87171', device: '#fbbf24', ip: '#a78bfa', asn: '#9ca3af' }
export default function CampaignGraph({ graph }) {
  // memoised: a new object every render would re-heat the force layout
  const data = useMemo(() => toGraphData(graph), [graph])
  if (!data.nodes.length) return <p className="text-sm text-gray-500">No graph for this campaign.</p>
  return (
    <div className="h-[420px] overflow-hidden rounded-lg border border-gray-800">
      <ForceGraph2D
        graphData={data}
        backgroundColor="#0b0f19"
        nodeLabel={n => escapeHtml(n.kind === 'account' ? n.label : `${INFRA_KIND_LABEL[n.kind] ?? n.kind} ${n.label}`)}
        nodeColor={n => COLOR[n.kind] ?? '#9ca3af'}
        nodeVal={n => (n.kind === 'account' ? 4 : 8)}
        linkColor={() => '#4b5563'}
      />
    </div>
  )
}
