// src/components/payments/disputes/agentPacket.js — a packet of an agent dispute as a list of approved sentences to pick and order (plan
// K4 Task 6). Pure; the server checks the result again. State: [{ heading, fallback, openedBy, rows: [{ id, kind, agent, adverse,
// sentences, sentence, picked }] }].
import { factName } from './disputesFormat.js'

/** Mirrors PACKET_LIMITS.claims of agents/core/payment-risk/representment.js (pinned by the test). */
export const MAX_CLAIMS = 8

/** Every fact that has a sentence, under its heading; picked, worded and ordered as in the packet on screen. */
export function initialSections({ facts, template, packet }) {
  const claims = (packet?.sections || []).flatMap(s => s.claims || [])
  const place = (id) => { const at = claims.findIndex(c => (c.cites || []).includes(id)); return at < 0 ? Infinity : at }
  const first = (s) => Math.min(...s.rows.map(r => place(r.id)))
  const byPlace = (a, b) => (a === b ? 0 : a - b)   // Infinity - Infinity is no number; sort is stable
  return template.map(s => ({
    heading: s.heading, fallback: s.fallback, openedBy: s.openedBy,
    rows: s.kinds.map(kind => facts.find(f => f.kind === kind)).filter(f => f?.sentences?.length).map(f => {
      const claim = claims[place(f.id)]
      return { id: f.id, kind: f.kind, agent: f.agent, adverse: f.adverse, sentences: f.sentences, sentence: f.sentences.includes(claim?.text) ? claim.text : f.sentences[0], picked: Boolean(claim) }
    }).sort((a, b) => byPlace(place(a.id), place(b.id)))
  })).filter(s => s.rows.length).sort((a, b) => byPlace(first(a), first(b)))
}

const swap = (list, i, by) => { const out = [...list]; [out[i], out[i + by]] = [out[i + by], out[i]]; return out }
const outside = (list, i) => i < 0 || i >= list.length
export const moveSection = (state, i, by) => (outside(state, i + by) ? state : swap(state, i, by))
export const moveRow = (state, si, i, by) => (outside(state[si].rows, i + by) ? state : state.map((s, j) => (j === si ? { ...s, rows: swap(s.rows, i, by) } : s)))
export const changeRow = (state, si, id, change) => state.map((s, j) => (j === si ? { ...s, rows: s.rows.map(r => (r.id === id ? { ...r, ...change } : r)) } : s))

/** The heading of what is picked: "Cardholder authentication" needs a fact that supports it, else the neutral one. */
export const headingOf = (s) => (s.rows.some(r => r.picked && s.openedBy.includes(r.id)) ? s.heading : s.fallback)
/** The sections as the server takes them. */
export const packetOf = (state) => state.map(s => ({ heading: headingOf(s), claims: s.rows.filter(r => r.picked).map(r => ({ text: r.sentence, cites: [r.id] })) })).filter(s => s.claims.length)

/** Why the server would refuse this packet. */
export function packetProblems(state) {
  const rows = state.flatMap(s => s.rows)
  const picked = rows.filter(r => r.picked)
  const omitted = picked.some(r => r.agent && !r.adverse) ? rows.filter(r => r.adverse && !r.picked) : []
  return [
    !picked.length && 'Pick at least one sentence.',
    omitted.length > 0 && `The packet names agent facts for the purchase, so it must also state what speaks against it: ${omitted.map(r => factName(r.kind)).join(', ')}.`,
    ...state.filter(s => s.rows.filter(r => r.picked).length > MAX_CLAIMS).map(s => `Pick at most ${MAX_CLAIMS} sentences under "${s.heading}".`)
  ].filter(Boolean)
}

/** The dispute that a link names (?dispute=PDS-…), or null. */
export const disputeFromSearch = (params) => (/^PDS-[a-z]{20}$/.test(params.get('dispute') ?? '') ? params.get('dispute') : null)
