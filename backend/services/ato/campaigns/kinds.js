// backend/services/ato/campaigns/kinds.js — constants only (no imports, no config load; F5): the campaign edge kinds and the
// network types a stored infrastructure row or a graph node may carry. config.js re-exports them; store.js and
// neo4j-graph.js import them from here, so neither loads the JSON config at import.
/** The seed edge kinds (account -> infrastructure). */
export const EDGE_KINDS = Object.freeze(['login', 'fail', 'bank', 'payout']);
export const EDGES = new Set(EDGE_KINDS);
/** Network types (an IP / ASN edge's networkType); null means unknown or not an IP. */
export const NETWORK_KINDS = Object.freeze(['residential', 'mobile', 'hosting', 'vpn', 'tor']);
