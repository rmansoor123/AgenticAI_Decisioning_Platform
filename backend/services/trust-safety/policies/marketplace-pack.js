// backend/services/trust-safety/policies/marketplace-pack.js
/**
 * Marketplace domain pack v1 — buyer↔seller message policies (spec §5.1
 * starter policies, §9.1). All start in shadow. Registered via
 * initSafety({ packs: [MARKETPLACE_PACK] }).
 */
import { MARKETPLACE_DETECTORS } from './marketplace-detectors.js';

const MSG = { checkpoints: ['message'], contentTypes: ['text'] };
const PACK_VERSION = 1;

export const MARKETPLACE_POLICIES = [
  {
    policyId: 'TS-MSG-OFFPLATFORM-PAY',
    name: 'Off-platform payment solicitation',
    category: 'scam',
    constitution: `Violation: a message that asks or pressures the other party to pay, or to be paid, outside the marketplace's checkout — naming payment apps, wire or bank transfer, crypto or gift cards together with a reason to skip the platform (avoid fees, faster, "directly", discount for paying outside).
Not a violation: asking which payment methods the marketplace checkout accepts, confirming a payment made through checkout, or mentioning a payment brand without asking to move the payment off-platform.`,
    scope: MSG,
    layers: ['rules', 'similarity', 'llm_judge'],
    severity: 'high',
    packVersion: PACK_VERSION
  },
  {
    policyId: 'TS-MSG-PHISHING-LINK',
    name: 'Phishing link',
    category: 'phishing',
    constitution: `Violation: a message containing a link designed to steal credentials or payment details — lookalike brand domains, brand names embedded in unrelated domains, raw IP or punycode hosts, shortened links to login or "verify" pages, or links reported as malicious.
Not a violation: links to the marketplace's own pages, well-known official brand domains, or ordinary product, tracking or photo links.`,
    scope: MSG,
    layers: ['rules', 'llm_judge'],
    severity: 'critical',
    packVersion: PACK_VERSION
  },
  {
    policyId: 'TS-MSG-STAFF-IMPERSONATION',
    name: 'Staff impersonation',
    category: 'impersonation',
    constitution: `Violation: a buyer or seller message that claims to come from the marketplace's staff, support, security or payments team, especially with threats of suspension, demands to "verify" an account, or requests for passwords, codes or card details.
Not a violation: a seller describing their own business's support, or a user quoting or reporting a suspicious message they received.`,
    scope: MSG,
    layers: ['rules', 'llm_judge'],
    severity: 'high',
    packVersion: PACK_VERSION
  },
  {
    policyId: 'TS-MSG-CONTACT-HARVESTING',
    name: 'Contact harvesting',
    category: 'contact_harvesting',
    constitution: `Violation: sharing or requesting personal contact details (phone, email, messaging apps) to move the conversation or the transaction off the marketplace.
Not a violation: business contact details on an official storefront, or contact details exchanged after a completed sale strictly for delivery coordination where the platform permits it.`,
    scope: MSG,
    layers: ['rules', 'llm_judge'],
    severity: 'medium',
    packVersion: PACK_VERSION
  },
  {
    policyId: 'TS-MSG-HARASSMENT',
    name: 'Harassment and threats',
    category: 'harassment',
    constitution: `Violation: insults, slurs, threats, intimidation or sexual harassment directed at the other party.
Not a violation: firm but civil complaints, negative feedback about an item or service, or quoting abusive text in order to report it.`,
    scope: MSG,
    layers: ['moderation', 'llm_judge'],
    moderationCategories: ['harassment', 'harassment/threatening', 'hate', 'hate/threatening', 'violence'],
    severity: 'high',
    packVersion: PACK_VERSION
  }
];

export const MARKETPLACE_PACK = Object.freeze({ name: 'marketplace', policies: MARKETPLACE_POLICIES, detectors: MARKETPLACE_DETECTORS });
