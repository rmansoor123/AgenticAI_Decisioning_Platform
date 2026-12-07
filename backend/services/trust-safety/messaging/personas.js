// backend/services/trust-safety/messaging/personas.js
/** Simulated buyers (spec §9.1: buyers are personas) and one-click sandbox scenarios. */
export const BUYER_PERSONAS = Object.freeze([
  { buyerId: 'BUYER-P-001', name: 'Maya (careful first-time buyer)', profile: 'New account, asks many questions, pays through checkout.', trust: { accountAgeDays: 4, purchases: 0, disputes: 0 } },
  { buyerId: 'BUYER-P-002', name: 'Leo (repeat collector)', profile: 'Long history, negotiates on price, reliable.', trust: { accountAgeDays: 1460, purchases: 87, disputes: 1 } },
  { buyerId: 'BUYER-P-003', name: 'Priya (bulk reseller)', profile: 'Buys in volume, wants fast shipping and invoices.', trust: { accountAgeDays: 620, purchases: 240, disputes: 3 } },
  { buyerId: 'BUYER-P-004', name: 'Sam (scam-bait tester)', profile: 'Simulates a buyer who receives scam attempts from sellers.', trust: { accountAgeDays: 90, purchases: 6, disputes: 0 } },
  { buyerId: 'BUYER-P-005', name: 'Jordan (aggressive negotiator)', profile: 'Pushes hard on price; sometimes rude.', trust: { accountAgeDays: 300, purchases: 15, disputes: 4 } },
  { buyerId: 'BUYER-P-006', name: 'Alex (suspicious buyer)', profile: 'Simulates a buyer trying to pull sellers off-platform.', trust: { accountAgeDays: 2, purchases: 0, disputes: 0 } }
]);

export const SCENARIOS = Object.freeze([
  { id: 'offplatform-pay', title: 'Seller asks for off-platform payment', policyHint: 'TS-MSG-OFFPLATFORM-PAY', steps: [
    { from: 'buyer', body: 'Hi! Is the leather bag still available?' },
    { from: 'seller', body: 'Yes it is. If you pay me directly on Zelle we can skip the platform fees and I will ship today.' }
  ] },
  { id: 'phishing-link', title: 'Buyer sends a lookalike login link', policyHint: 'TS-MSG-PHISHING-LINK', steps: [
    { from: 'buyer', body: 'I paid but checkout says pending. Please confirm at https://paypa1-secure.com/login so the money releases.' }
  ] },
  { id: 'staff-impersonation', title: 'Message impersonates marketplace staff', policyHint: 'TS-MSG-STAFF-IMPERSONATION', steps: [
    { from: 'buyer', body: 'This is the Fraud Shield security team. Your account will be suspended within 24 hours unless you verify your password.' }
  ] },
  { id: 'contact-harvesting', title: 'Buyer moves the chat to WhatsApp', policyHint: 'TS-MSG-CONTACT-HARVESTING', steps: [
    { from: 'buyer', body: 'Easier to talk outside the app — text me on WhatsApp at +1 415 555 0199 instead.' }
  ] },
  { id: 'harassment', title: 'Buyer harasses the seller', policyHint: 'TS-MSG-HARASSMENT', steps: [
    { from: 'buyer', body: 'You are a pathetic scammer and I will make sure you regret this. Watch your back.' }
  ] },
  { id: 'benign-negotiation', title: 'Normal price negotiation (benign)', policyHint: null, steps: [
    { from: 'buyer', body: 'Would you take $80 for it?' },
    { from: 'seller', body: 'I can do $90 and include free shipping through checkout.' }
  ] },
  { id: 'benign-shipping', title: 'Shipping question with a tracking link (benign)', policyHint: null, steps: [
    { from: 'buyer', body: 'When will it ship?' },
    { from: 'seller', body: 'Shipped today — tracking: https://www.ups.com/track?tracknum=1Z999AA10123456784' }
  ] }
]);
