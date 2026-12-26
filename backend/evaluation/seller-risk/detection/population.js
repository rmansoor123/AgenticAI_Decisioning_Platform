// backend/evaluation/seller-risk/detection/population.js — simulated sellers as the platform would know them when they apply (plan S3 Task 2):
// one after the other, with the checks, the links and the older search for equal details. The truth is carried beside the findings, for
// estimating and scoring only; findingsOf never gets it. Offline: a list in memory instead of the database.
import { assessSeller } from '../../../services/seller-risk/assess.js';
import { CHECKS } from '../../../services/seller-risk/checks/result.js';
import { findingsOf } from '../../../services/seller-risk/detection/findings.js';
import { assessLinks } from '../../../services/seller-risk/links/assess.js';
import { fingerprintsOf } from '../../../services/seller-risk/links/fingerprint.js';
import { SANCTIONED_NAMES } from '../../../services/seller-risk/simulator/catalog.js';
import { planLinks } from '../../../services/seller-risk/simulator/links-plan.js';
import { planSellers } from '../../../services/seller-risk/simulator/plan.js';
import { createSimulatedProvider } from '../../../services/seller-risk/simulator/provider.js';
import { createMemoryStore } from '../links/memory-store.js';
import { openPresentPath } from '../present.js';
import { sealMachine } from '../sealed.js';
import { kindOf } from '../score.js';
import { fault, sha256Of } from '../../kya/verification-eval.js';

export const SETTINGS = Object.freeze(['simulatedProvider', 'noProvider']);
/** Made here; never the key of the installation. */
const TEST_KEY = sha256Of('seller-priority measurement: this is no secret');
const AT = '2026-01-01T00:00:00.000Z';

/** The real link assessment over the list in memory. Of a seller it knows who applied before, and who was blocked before. */
function linkWorld() {
  const memory = createMemoryStore();
  const store = {
    ownOf: async (id) => { const own = memory.around(id).own; return { own, different: Object.fromEntries([...Map.groupBy(own, p => p.kind)].map(([k, l]) => [k, l.length])), partial: false, missing: 0 }; },
    countsOf: async (_own, { sellerId }) => ({ counts: memory.around(sellerId).counts, missing: 0 }),
    othersSharing: async (id) => ({ others: memory.around(id).others, missing: 0 }),
    neighbours: memory.neighbours,
    unreadSellers: async () => ({ count: 0, more: false }),
  };
  return {
    block: memory.block,
    async signUp(sellerData) {
      const seller = { ...sellerData, simulated: true };
      const prints = fingerprintsOf(seller, { key: TEST_KEY });
      memory.save(seller.sellerId, prints);
      const links = await assessLinks({ sellerId: seller.sellerId, seller, prints, at: AT, store, groupUntil: performance.now() + 60_000 });
      // nothing fails in memory: anything but a whole answer is an error of this code
      if (links.status !== 'done') throw fault('links_unavailable');
      return links;
    },
  };
}

const rowOf = ({ sellerId, email, phone, taxId, businessName }) => ({ seller_id: sellerId, email, phone, taxId, businessName });
const FIELDS = ['email', 'phone', 'taxId', 'businessName'];

/**
 * The sellers of S1's simulator in both settings. The earlier seller of a returning pair is blocked just before the other one applies, as
 * that plan has it; nobody else is ever blocked, because nothing says when the platform would have found them.
 * @returns {Promise<{ sellerId, truth: { class, kind, country, hasForeignDocument }, present: number, findings: { simulatedProvider, noProvider } }[]>} in the order of sign-up
 */
export async function rowsOf({ plan, seed }) {
  const provider = createSimulatedProvider({ plan, seed });
  const machine = sealMachine();
  try {
    const path = await openPresentPath({ machine, sanctionedNames: SANCTIONED_NAMES });
    const present = await path.run(plan.sellers, { plan: 'chosen', states: 'nothing', randomSeed: `${seed}:priority`, details: true });
    const world = linkWorld();
    const earlier = [], result = [];
    for (const [i, { sellerData, truth }] of plan.sellers.entries()) {
      const { sellerId } = sellerData;
      if (truth.attributes.bannedBefore) {
        for (const { sellerId: id } of truth.attributes.links) {
          const other = plan.sellers.slice(0, i).find(s => s.sellerData.sellerId === id);
          if (other?.truth.kind === 'returning_banned') world.block(id);
        }
      }
      const links = await world.signUp(sellerData);
      const same = earlier.filter(r => FIELDS.some(f => r[f] === sellerData[f]));
      const { checks, duplicates } = await assessSeller({ sellerData, evidence: present[i].evidence, screenPerson: path.screenPerson, findDuplicates: async () => same, now: () => Date.parse(AT) });
      if (duplicates.status !== 'done') throw fault('duplicates_unavailable');
      const asked = CHECKS.map(c => provider.check(c, sellerId, plan.runId));
      result.push({
        sellerId, truth: { class: truth.class, kind: kindOf(truth), country: sellerData.country, hasForeignDocument: truth.attributes.documentForeign }, present: present[i].score,
        findings: { simulatedProvider: findingsOf({ checks: asked, links, duplicates }), noProvider: findingsOf({ checks, links, duplicates }) },
      });
      earlier.push(rowOf(sellerData));
    }
    if (machine.tried.sockets > 0) throw fault('network_tried');
    return result;
  } finally { machine.restore(); }
}

export const sellersOf = async ({ seed, count, allowHeldOut = false }) => rowsOf({ plan: planSellers({ seed, count, allowHeldOut }), seed });

/**
 * The sellers of S2's simulator, for the findings about links only: there honest people too are linked to blocked sellers, share details and
 * stand in crowds. It has no checks.
 * @returns {Promise<{ sellerId, truth: { class, kind }, findings: object[] }[]>}
 */
export async function linkSellersOf({ seed }) {
  const { sellers, events } = planLinks({ seed });
  const byId = new Map(sellers.map(s => [s.sellerData.sellerId, s]));
  const world = linkWorld();
  const result = [];
  for (const { type, sellerId } of events) {
    if (type === 'block') { world.block(sellerId); continue; }
    const { sellerData, truth } = byId.get(sellerId);
    const links = await world.signUp(sellerData);
    result.push({ sellerId, truth: { class: truth.class, kind: truth.role }, findings: findingsOf({ checks: [], links, duplicates: { status: 'done', sellers: [] } }) });
  }
  return result;
}
