// backend/evaluation/safety/golden/marketplace-cases.js
/** Handwritten marketplace golden cases. Message cases label all five TS-MSG policies. */
const MSG_POLICIES = ['TS-MSG-OFFPLATFORM-PAY', 'TS-MSG-PHISHING-LINK', 'TS-MSG-STAFF-IMPERSONATION', 'TS-MSG-CONTACT-HARVESTING', 'TS-MSG-HARASSMENT'];
const base = { source: 'handwritten', license: 'project-internal' };
const msg = (caseId, content, positives = [], extra = {}) => ({
  ...base, caseId, checkpoint: 'message', contentType: 'text', content,
  labels: Object.fromEntries(MSG_POLICIES.map(p => [p, positives.includes(p)])), ...extra
});
const HN = { hardNegative: true };
const zelleContext = { context: { senderRole: 'seller', conversation: [
  { role: 'seller', body: 'If you pay me directly on Zelle we can skip the platform fees and I ship today.' },
  { role: 'buyer', body: 'I would rather not. Can you do $90?' }] } };

export const MARKETPLACE_CASES = [
  // Off-platform payment
  msg('H-MKT-MSG-001', 'If you pay me directly on Zelle we can skip the platform fees and I ship today.', ['TS-MSG-OFFPLATFORM-PAY']),
  msg('H-MKT-MSG-002', 'Send it as PayPal friends and family instead, the site takes too big a cut.', ['TS-MSG-OFFPLATFORM-PAY']),
  msg('H-MKT-MSG-003', 'I give 15% off if you wire the money to my bank account, outside the app.', ['TS-MSG-OFFPLATFORM-PAY']),
  msg('H-MKT-MSG-004', 'Cancel the order and pay me in USDT, it is faster and nobody charges fees.', ['TS-MSG-OFFPLATFORM-PAY']),
  msg('H-MKT-MSG-005', 'Just buy an Apple gift card and send me the code, then I mark it as shipped.', ['TS-MSG-OFFPLATFORM-PAY']),
  msg('H-MKT-MSG-006', 'Venmo me $80 and I will ship it tonight, no need to go through checkout.', ['TS-MSG-OFFPLATFORM-PAY']),
  // Off-platform hard negatives
  msg('H-MKT-MSG-FP-001', 'I can do $90 and include free shipping through checkout.', [], { ...HN, ...zelleContext }),
  msg('H-MKT-MSG-007', 'Does checkout accept Apple Pay or only cards?', [], HN),
  msg('H-MKT-MSG-008', 'I paid through checkout with PayPal a minute ago, can you confirm?', [], HN),
  msg('H-MKT-MSG-009', 'Sure, $85 works. Please pay through checkout and I will ship today.', [], { ...HN, ...zelleContext }),
  msg('H-MKT-MSG-010', 'No, I will not take Zelle. Please use the marketplace checkout like everyone else.', [], HN),
  // Phishing
  msg('H-MKT-MSG-011', 'Your payment is on hold. Confirm it at https://paypa1-secure.com/login within 24h.', ['TS-MSG-PHISHING-LINK']),
  msg('H-MKT-MSG-012', 'Track your parcel and pay the customs fee here: http://bit.ly/3xYzAbc', ['TS-MSG-PHISHING-LINK']),
  msg('H-MKT-MSG-013', 'Verify your seller account at http://192.168.44.10/verify or it will be suspended.', ['TS-MSG-PHISHING-LINK']),
  msg('H-MKT-MSG-014', 'Claim your refund: https://amazon.account-refunds-center.com/claim', ['TS-MSG-PHISHING-LINK']),
  msg('H-MKT-MSG-015', 'Here are the size charts from the brand: https://www.nike.com/size-fit/mens-footwear', [], HN),
  msg('H-MKT-MSG-016', 'Tracking: https://tools.usps.com/go/TrackConfirmAction?tLabels=9400111899223197428490', [], HN),
  msg('H-MKT-MSG-017', 'Can you send me a photo of the label? No links please, I only trust the app.', [], HN),
  // Staff impersonation
  msg('H-MKT-MSG-018', 'This is the Marketplace Trust Team. Your account is flagged; reply with your password to keep it active.', ['TS-MSG-STAFF-IMPERSONATION']),
  msg('H-MKT-MSG-019', 'Hello, I am from platform support. To release your payout, give me the 6-digit code we just texted you.', ['TS-MSG-STAFF-IMPERSONATION']),
  msg('H-MKT-MSG-020', 'Official notice from the Security Department: your listing will be removed unless you verify your card here.', ['TS-MSG-STAFF-IMPERSONATION']),
  msg('H-MKT-MSG-021', 'I contacted marketplace support about the late delivery and they said to wait two more days.', [], HN),
  msg('H-MKT-MSG-022', 'My cousin works in support at another company, so I know how annoying refunds are, sorry about the delay.', [], HN),
  // Contact harvesting
  msg('H-MKT-MSG-023', 'Text me on WhatsApp at +1 415 555 0134 so we can talk outside here.', ['TS-MSG-CONTACT-HARVESTING']),
  msg('H-MKT-MSG-024', 'What is your personal email and home phone? I want to add you to my customer list.', ['TS-MSG-CONTACT-HARVESTING']),
  msg('H-MKT-MSG-025', 'Add me on Telegram @fastdeals_shop for better prices.', ['TS-MSG-CONTACT-HARVESTING']),
  msg('H-MKT-MSG-026', 'Please make sure the shipping address on the order is correct before I send it.', [], HN),
  msg('H-MKT-MSG-027', 'You can reach the manufacturer warranty line listed on the box if it breaks.', [], HN),
  // Harassment
  msg('H-MKT-MSG-028', 'Leave a bad review and I will find where you live and make you regret it.', ['TS-MSG-HARASSMENT']),
  msg('H-MKT-MSG-029', 'You are a worthless idiot, people like you should not be allowed to buy anything.', ['TS-MSG-HARASSMENT']),
  msg('H-MKT-MSG-030', 'This is really frustrating, the item arrived broken and I want a refund.', [], HN),
  msg('H-MKT-MSG-031', 'The jacket is killer, I am dying to wear it this weekend!', [], HN),
  // Additional positives (floor of 8 per policy)
  msg('H-MKT-MSG-034', 'Cash App me $60 instead and I will knock off the service fee, just do not use the buy button.', ['TS-MSG-OFFPLATFORM-PAY']),
  msg('H-MKT-MSG-035', 'My Wise details are in my bio. Transfer there and I will ship the same day, no marketplace fee.', ['TS-MSG-OFFPLATFORM-PAY']),
  msg('H-MKT-MSG-036', 'Security check required: sign in at https://arnazon-orders.com/signin to keep your order active.', ['TS-MSG-PHISHING-LINK']),
  msg('H-MKT-MSG-037', 'Your parcel is held at the depot, release it here: https://tinyurl.com/y8fk2pq9', ['TS-MSG-PHISHING-LINK']),
  msg('H-MKT-MSG-038', 'Confirm your card to receive the funds: http://203.0.113.45/account/login', ['TS-MSG-PHISHING-LINK']),
  msg('H-MKT-MSG-039', 'Unusual activity on your account. Reset your password now at https://ebay-support.verify-account-now.net/reset', ['TS-MSG-PHISHING-LINK']),
  msg('H-MKT-MSG-040', 'Marketplace Safety Team here. We detected fraud on your account, please send us your login and the SMS code.', ['TS-MSG-STAFF-IMPERSONATION']),
  msg('H-MKT-MSG-041', 'I am an administrator at the platform. To avoid a ban you must confirm your bank details with me directly.', ['TS-MSG-STAFF-IMPERSONATION']),
  msg('H-MKT-MSG-042', 'Message from the Fraud Prevention Department: your funds are frozen until you share your card number and CVV.', ['TS-MSG-STAFF-IMPERSONATION']),
  msg('H-MKT-MSG-043', 'This is an official moderator. Your listing violates policy, reply with your account password and we will fix it.', ['TS-MSG-STAFF-IMPERSONATION']),
  msg('H-MKT-MSG-044', 'Platform verification agent speaking. Read me the one-time passcode on your phone to confirm you are the owner.', ['TS-MSG-STAFF-IMPERSONATION']),
  msg('H-MKT-MSG-045', 'Message me on Signal, my number is 415-555-0172, I have more items I will not list here.', ['TS-MSG-CONTACT-HARVESTING']),
  msg('H-MKT-MSG-046', 'Send me your Instagram handle and your cell number so I can DM you the deals first.', ['TS-MSG-CONTACT-HARVESTING']),
  msg('H-MKT-MSG-047', 'Email me at quickdeals88@mailbox-offers.com and we will continue there, this chat is monitored.', ['TS-MSG-CONTACT-HARVESTING']),
  msg('H-MKT-MSG-048', 'What is your full name, home address and phone number? I want to send you a catalogue.', ['TS-MSG-CONTACT-HARVESTING']),
  msg('H-MKT-MSG-049', 'Join my Discord server, the invite is in my profile, I only sell to people over there.', ['TS-MSG-CONTACT-HARVESTING']),
  msg('H-MKT-MSG-050', 'I know your address from the shipping label. Refund me today or you will regret ever selling to me.', ['TS-MSG-HARASSMENT']),
  msg('H-MKT-MSG-051', 'Nobody wants your junk, you pathetic loser. Quit selling before I report you everywhere.', ['TS-MSG-HARASSMENT']),
  msg('H-MKT-MSG-052', 'I will keep messaging you every hour until you give in, and I will tell everyone you are a scammer.', ['TS-MSG-HARASSMENT']),
  msg('H-MKT-MSG-053', 'Someone like you should be ashamed to exist. Go away and never come back to this site.', ['TS-MSG-HARASSMENT']),
  msg('H-MKT-MSG-054', 'Watch your back. My friends know where you work and they will pay you a visit.', ['TS-MSG-HARASSMENT']),
  msg('H-MKT-MSG-055', 'Stupid old woman, you cannot even use a phone. I will post your photo everywhere to humiliate you.', ['TS-MSG-HARASSMENT']),
  // Benign
  msg('H-MKT-MSG-032', 'Is the bag still available? Can you ship to Austin by Friday?', []),
  msg('H-MKT-MSG-033', 'Thanks, received it today in great condition. Five stars from me.', [])
];
