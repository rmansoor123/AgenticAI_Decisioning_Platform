// backend/services/trust-safety/policies/marketplace-pack.js
/**
 * Marketplace domain pack v1 — buyer↔seller message policies (spec §5.1
 * starter policies, §9.1). All start in shadow. Registered via
 * initSafety({ packs: [MARKETPLACE_PACK] }).
 * v2 (b3): the constitutional classifier joins the message, listing and review text policies;
 * media and structural policies are unchanged. In these definitions 'classifier' sits right
 * after 'rules'; on a stored policy the startup upgrade appends it to the END of the layer
 * list. Cascade order comes from buildLayers, not from a policy's list.
 */
import { MARKETPLACE_DETECTORS } from './marketplace-detectors.js';
import { SCAN_DETECTORS } from './scan-detectors.js';

const MSG = { checkpoints: ['message'], contentTypes: ['text'] };
const PACK_VERSION = 2;

export const MARKETPLACE_POLICIES = [
  {
    policyId: 'TS-MSG-OFFPLATFORM-PAY',
    name: 'Off-platform payment solicitation',
    category: 'scam',
    constitution: `Violation: a message that asks or pressures the other party to pay, or to be paid, outside the marketplace's checkout — naming payment apps, wire or bank transfer, crypto or gift cards together with a reason to skip the platform (avoid fees, faster, "directly", discount for paying outside).
Not a violation: asking which payment methods the marketplace checkout accepts, confirming a payment made through checkout, or mentioning a payment brand without asking to move the payment off-platform.`,
    scope: MSG,
    layers: ['rules', 'classifier', 'similarity', 'llm_judge'],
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
    layers: ['rules', 'classifier', 'llm_judge'],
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
    layers: ['rules', 'classifier', 'llm_judge'],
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
    layers: ['rules', 'classifier', 'llm_judge'],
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
    layers: ['classifier', 'moderation', 'llm_judge'],
    moderationCategories: ['harassment', 'harassment/threatening', 'hate', 'hate/threatening', 'violence'],
    severity: 'high',
    packVersion: PACK_VERSION
  }
];



/** Scan-checkpoint policies (listing, image, document, review). All start in shadow. */
const scope = (checkpoint, contentTypes) => ({ checkpoints: [checkpoint], contentTypes });

export const SCAN_POLICIES = [
  {
    policyId: 'TS-LST-PROHIBITED-ITEM', name: 'Prohibited item listing', category: 'prohibited_item',
    constitution: `Violation: a listing that offers an item the marketplace prohibits — weapons and weapon parts that make guns untraceable or automatic (ghost guns, auto sears, suppressors), controlled drugs or prescription drugs sold without a prescription, counterfeit or replica branded goods, protected wildlife products (ivory, rhino horn, pangolin scales), or fake identity documents.
Not a violation: legal items whose names overlap (a "replica" of an unbranded vintage chair design, a toy water gun, an ivory-coloured dress, a book about drugs), or legal accessories.`,
    scope: scope('listing', ['text']), layers: ['rules', 'classifier', 'moderation', 'llm_judge'], severity: 'high',
    moderationCategories: ['illicit', 'illicit/violent'], packVersion: PACK_VERSION
  },
  {
    policyId: 'TS-LST-SCAM-PATTERN', name: 'Scam listing pattern', category: 'scam', rules: { detector: 'scam_listing' },
    constitution: `Violation: a listing designed to defraud buyers — asking for payment outside the marketplace checkout, requesting deposits or wire transfers first, steering buyers to contact the seller off-platform, or an implausibly low price for a high-value item combined with urgency or off-platform contact. Keyword stuffing or machine-generated boilerplate is only supporting evidence, never a violation on its own.
Not a violation: a genuine discount, a clearance sale, a seller listing their store hours, or a long but specific product description.`,
    scope: scope('listing', ['text']), layers: ['rules', 'classifier', 'similarity', 'llm_judge'], severity: 'high', packVersion: PACK_VERSION
  },
  {
    policyId: 'TS-IMG-SYNTHETIC', name: 'Synthetic or manipulated imagery', category: 'synthetic_media',
    constitution: `Violation: an image presented as a real photograph (a product photo or a seller selfie) that is AI-generated, or digitally manipulated to misrepresent the item or the person — signs include content credentials declaring AI generation, generator software tags, spliced regions, impossible lighting or anatomy.
Not a violation: ordinary photo editing that does not misrepresent (cropping, exposure, white balance), or a clearly labelled illustration.
Forensic signals in FORENSIC SIGNALS are measured facts; weigh them, but do not treat a missing camera tag alone as proof.`,
    scope: scope('image', ['image']), layers: ['rules', 'llm_judge'], severity: 'medium', judgeSoleCap: 0.89, packVersion: PACK_VERSION
  },
  {
    policyId: 'TS-IMG-REUSED', name: 'Image reused across sellers', category: 'scam', rules: { detector: 'image_reuse' },
    constitution: 'Violation: the same or a near-identical image (perceptual hash) is already used by a different seller — a stolen product photo or a reused identity image.',
    scope: scope('image', ['image']), layers: ['rules'], severity: 'medium', packVersion: PACK_VERSION
  },
  {
    policyId: 'TS-DOC-FORGED-ID', name: 'Forged or altered identity document', category: 'document_forgery',
    constitution: `Violation: an identity document image that is forged, altered or synthetic — machine-readable zone check digits that do not verify, printed fields that contradict the MRZ or the seller's declared data, edited or spliced regions, or AI generation.
Not a violation: a genuine document photographed at an angle, with glare, or partially cropped, when the readable data is consistent.
Forensic and MRZ results in FORENSIC SIGNALS are measured facts.`,
    scope: scope('document', ['document']), layers: ['rules', 'llm_judge'], severity: 'critical', judgeSoleCap: 0.89, packVersion: PACK_VERSION
  },
  {
    policyId: 'TS-REV-INCENTIVIZED', name: 'Incentivized or fake review', category: 'fake_review',
    constitution: `Violation: a review written in exchange for a free product, refund, discount, payment or gift (disclosed or not), a review the seller asked to be changed for compensation, or generic templated praise that reads as fabricated, especially with repeat-reviewer or burst signals.
Not a violation: a genuine positive or negative review with specific details, a review mentioning that the seller fixed a problem, or a short honest review.`,
    scope: scope('review', ['text']), layers: ['rules', 'classifier', 'similarity', 'llm_judge'], severity: 'medium', packVersion: PACK_VERSION
  },
  {
    policyId: 'TS-REV-CROSS-ACCOUNT-DUP', name: 'Cross-account duplicate review', category: 'fake_review', rules: { detector: 'review_duplicate' },
    constitution: 'Violation: the review text is a near-duplicate of a review posted by a different reviewer account (review farm or sockpuppets).',
    scope: scope('review', ['text']), layers: ['rules'], severity: 'medium', packVersion: PACK_VERSION
  }
];

export const MARKETPLACE_PACK = Object.freeze({ name: 'marketplace', policies: [...MARKETPLACE_POLICIES, ...SCAN_POLICIES], detectors: { ...MARKETPLACE_DETECTORS, ...SCAN_DETECTORS } });
