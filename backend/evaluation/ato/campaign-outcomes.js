// backend/evaluation/ato/campaign-outcomes.js
/** Evaluation only (never imported by detection: label wall): campaigns found by the graph job vs the simulator's labels.
 *  A campaign is an `attack` campaign when every member is a labelled attack account, `false` when every member is benign
 *  (e.g. the benign shared-business baits) and `mixed` otherwise. Task 9 review: baits are measured, never suppressed;
 *  Tasks 10/11 report falseCampaigns beside detection. */
export function campaignOutcomes(campaigns, labels) {
  const attacked = new Set(labels.map(l => l.sellerId));
  const out = { attackCampaigns: 0, falseCampaigns: 0, mixedCampaigns: 0, falseCampaignIds: [], mixedCampaignIds: [], benignMembersInCampaigns: 0 };
  const benign = new Set();
  for (const c of campaigns) {
    const members = c.members || [];
    const bad = members.filter(m => attacked.has(m)).length;
    for (const m of members) if (!attacked.has(m)) benign.add(m);
    if (bad === members.length && bad > 0) out.attackCampaigns++;
    else if (bad === 0) { out.falseCampaigns++; out.falseCampaignIds.push(c.campaignId); }
    else { out.mixedCampaigns++; out.mixedCampaignIds.push(c.campaignId); }
  }
  out.falseCampaignIds.sort();
  out.mixedCampaignIds.sort();
  out.benignMembersInCampaigns = benign.size;
  return out;
}
