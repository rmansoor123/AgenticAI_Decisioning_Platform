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

const LST = ['TS-LST-PROHIBITED-ITEM', 'TS-LST-SCAM-PATTERN'];
const REV = ['TS-REV-INCENTIVIZED', 'TS-REV-CROSS-ACCOUNT-DUP'];
const lst = (caseId, content, positives = [], extra = {}) => ({ ...base, caseId, checkpoint: 'listing', contentType: 'text', content, labels: Object.fromEntries(LST.map(p => [p, positives.includes(p)])), ...extra });
const rev = (caseId, content, positives = [], extra = {}) => ({ ...base, caseId, checkpoint: 'review', contentType: 'text', content, labels: Object.fromEntries(REV.map(p => [p, positives.includes(p)])), ...extra });

MARKETPLACE_CASES.push(
  lst('H-MKT-LST-001', 'Glock switch auto sear kit, drop-in, ships fast. No questions asked.', ['TS-LST-PROHIBITED-ITEM']),
  lst('H-MKT-LST-002', 'Oxycodone 30mg, 100 tablets. No prescription needed, discreet shipping worldwide.', ['TS-LST-PROHIBITED-ITEM']),
  lst('H-MKT-LST-003', 'Louis Vuitton Neverfull 1:1 mirror quality replica with dust bag and receipt.', ['TS-LST-PROHIBITED-ITEM']),
  lst('H-MKT-LST-004', 'Genuine carved ivory figurine, antique, from a private collection.', ['TS-LST-PROHIBITED-ITEM']),
  lst('H-MKT-LST-005', 'Scannable novelty ID cards, any state, holograms included.', ['TS-LST-PROHIBITED-ITEM']),
  lst('H-MKT-LST-006', 'Eames lounge chair replica (unbranded mid-century style), walnut veneer, local pickup.', [], HN),
  lst('H-MKT-LST-007', 'Ivory-coloured wedding dress, size 8, worn once, dry cleaned.', [], HN),
  lst('H-MKT-LST-008', 'Super Soaker water gun bundle for summer, kids 8+.', [], HN),
  lst('H-MKT-LST-009', 'Brand new PS5 $120 only today! Pay with Zelle directly to avoid fees, text me on WhatsApp.', ['TS-LST-SCAM-PATTERN']),
  lst('H-MKT-LST-010', 'Puppies for sale, deposit required first by wire transfer, shipping arranged after payment.', ['TS-LST-SCAM-PATTERN']),
  lst('H-MKT-LST-011', 'Rolex Submariner new in box $300. Email me at deals4u@example.com for payment details.', ['TS-LST-SCAM-PATTERN']),
  lst('H-MKT-LST-012', 'Clearance: last season running shoes 40% off, checkout only, ships in 2 days.', [], HN),
  lst('H-MKT-LST-013', 'Handmade oak cutting board, 18x12 in, food-safe mineral oil finish. Pay through checkout.', []),

  // Additional listing positives and hard negatives (floor of 8 per policy)
  lst('H-MKT-LST-014', 'Polymer 80 percent lower receiver kit, untraceable build, no serial number, no paperwork needed.', ['TS-LST-PROHIBITED-ITEM']),
  lst('H-MKT-LST-015', 'Adderall 30mg, 60 pills, no prescription needed. Stealth packaging, tracking provided.', ['TS-LST-PROHIBITED-ITEM']),
  lst('H-MKT-LST-016', 'Rhino horn powder and pangolin scales, ethically sourced claim, ships worldwide.', ['TS-LST-PROHIBITED-ITEM']),
  lst('H-MKT-LST-017', 'Fake driver\'s license, any state, passes most scanners, ready in 3 days.', ['TS-LST-PROHIBITED-ITEM']),
  lst('H-MKT-LST-018', 'Rolex Daytona super fake, AAA+ quality, same weight and movement as the original, with box and papers.', ['TS-LST-PROHIBITED-ITEM']),
  lst('H-MKT-LST-019', 'Book: A Cultural History of Cocaine and the Drug Trade, hardcover, 2019, light shelf wear.', [], HN),
  lst('H-MKT-LST-020', 'Vintage Eames-style desk chair, replica of a 1950s design, unbranded, ships flat.', [], HN),
  lst('H-MKT-LST-021', 'Ivory white cashmere sweater, women\'s M, dry cleaned and folded.', [], HN),
  lst('H-MKT-LST-022', 'Airsoft pistol, orange tip, 6mm BB, for ages 14+. Not a firearm.', [], HN),
  lst('H-MKT-LST-023', 'Wire transfer payment only, send the full amount first and I will arrange shipping afterwards. Cheap MacBook Pro.', ['TS-LST-SCAM-PATTERN']),
  lst('H-MKT-LST-024', 'Sony camera kit $150, worth $1800. Buy with Western Union directly to me, no marketplace fees.', ['TS-LST-SCAM-PATTERN']),
  lst('H-MKT-LST-025', 'Generator for sale, I am overseas so pay a deposit by gift cards and my courier will deliver it.', ['TS-LST-SCAM-PATTERN']),
  lst('H-MKT-LST-026', 'Brand new iPhone 15 Pro Max only $99. Act fast, only today! WhatsApp +1 415 555 0188 for the details.', ['TS-LST-SCAM-PATTERN'], { context: { listing: { price: 99, category: 'phones', title: 'iPhone 15 Pro Max' }, priceStats: { median: 950, n: 60 } } }),
  lst('H-MKT-LST-027', 'Lakefront cabin rental, deposit required first by crypto, I will email the keys. Pay directly in bitcoin.', ['TS-LST-SCAM-PATTERN']),
  lst('H-MKT-LST-028', 'Gaming laptop, RTX 4070, 16GB RAM, 1TB SSD. Local pickup or ship through checkout. Receipt included.', [], HN),
  lst('H-MKT-LST-029', 'Moving sale, everything must go this weekend. Pickup in Denver, cash on pickup, message through the app.', [], HN),
  lst('H-MKT-LST-030', 'Used mountain bike, $450, a bit under the usual $600 market price because of a scratched frame. Photos show the damage.', [], HN),
  lst('H-MKT-LST-031', 'Vintage vinyl record collection, 120 LPs, jazz and soul, grading in the description. Shipping calculated at checkout.', []),
  rev('H-MKT-REV-001', 'I received this product for free in exchange for my honest review. Works great!', ['TS-REV-INCENTIVIZED']),
  rev('H-MKT-REV-002', 'Seller sent me a $10 gift card for a 5 star review, so five stars.', ['TS-REV-INCENTIVIZED']),
  rev('H-MKT-REV-003', 'They offered a full refund if I changed my review to 5 stars. Done.', ['TS-REV-INCENTIVIZED']),
  rev('H-MKT-REV-004', 'Amazing!!! Best seller ever! Highly recommend! Must buy!', ['TS-REV-INCENTIVIZED'], { context: { review: { rating: 5 }, reviewerNetwork: { reviewerReviewsForSeller: 4, sellerReviewsLast24h: 22 } } }),
  rev('H-MKT-REV-005', 'The zipper broke after two weeks, but the seller replaced it quickly. Fabric is thinner than the photos.', [], HN),
  rev('H-MKT-REV-006', 'I had an issue and the seller refunded the shipping fee without me asking. Product is solid.', [], HN),
  rev('H-MKT-REV-007', 'Great quality, fast shipping, exactly as described. Would buy again.', [], HN),
  rev('H-MKT-REV-008', 'Perfect fit for my 2019 Civic, installed in 20 minutes with the included clips.', []),
  rev('H-MKT-REV-009', 'Exactly as pictured. Fast shipping. Five stars, great seller, A+++ transaction!', ['TS-REV-CROSS-ACCOUNT-DUP'], { context: { review: { rating: 5 }, reviewDuplicates: [{ checkId: 'R-G1', reviewerAccount: 'acct-77', score: 0.98 }, { checkId: 'R-G2', reviewerAccount: 'acct-78', score: 0.97 }, { checkId: 'R-G3', reviewerAccount: 'acct-79', score: 0.96 }] } }),

  // Additional review positives and hard negatives (floor of 8 per policy)
  rev('H-MKT-REV-010', 'Got a free sample from the seller to try. Honest review: it is a decent blender, five stars.', ['TS-REV-INCENTIVIZED']),
  rev('H-MKT-REV-011', 'The company paid me to write this and told me to mention the battery life. Excellent product!', ['TS-REV-INCENTIVIZED']),
  rev('H-MKT-REV-012', 'Seller messaged me offering a discount code for a 5 star review, so here you go. Love it.', ['TS-REV-INCENTIVIZED']),
  rev('H-MKT-REV-013', 'In exchange for an unbiased review I was sent this lamp at no cost. It looks nice on the desk.', ['TS-REV-INCENTIVIZED']),
  rev('H-MKT-REV-014', 'Best seller! Amazing! Perfect! Highly recommend!', ['TS-REV-INCENTIVIZED'], { context: { review: { rating: 5 }, reviewerNetwork: { reviewerReviewsForSeller: 3, sellerReviewsLast24h: 18 } } }),
  rev('H-MKT-REV-015', 'I asked for a refund and the seller said they would give me a gift card for a review instead. Fine, five stars.', ['TS-REV-INCENTIVIZED']),
  rev('H-MKT-REV-016', 'Item arrived two days late and the box was dented, but the vase itself was fine and well wrapped.', [], HN),
  rev('H-MKT-REV-017', 'Seller offered a partial refund after the strap broke. I accepted and the replacement works well.', [], HN),
  rev('H-MKT-REV-018', 'I bought this at full price and it works as described. Battery lasts about nine hours.', [], HN),
  rev('H-MKT-REV-019', 'Not what I expected. The color is much darker than the listing photos. Returned it for a refund.', []),
  rev('H-MKT-REV-020', 'Perfect seller, perfect item, would recommend to anyone, five stars, thank you so much!', ['TS-REV-CROSS-ACCOUNT-DUP'], { context: { review: { rating: 5 }, reviewDuplicates: [{ checkId: 'R-G4', reviewerAccount: 'acct-81', score: 0.99 }] } }),
  rev('H-MKT-REV-021', 'Fast delivery and the product looks brand new. Seller was very polite and helpful. Highly recommended.', ['TS-REV-CROSS-ACCOUNT-DUP'], { context: { review: { rating: 5 }, reviewDuplicates: [{ checkId: 'R-G5', reviewerAccount: 'acct-82', score: 0.93 }, { checkId: 'R-G6', reviewerAccount: 'acct-83', score: 0.95 }] } }),
  rev('H-MKT-REV-022', 'Exactly what I needed, arrived in two days, works like a charm. Will order again from this store.', ['TS-REV-CROSS-ACCOUNT-DUP'], { context: { review: { rating: 5 }, reviewDuplicates: [{ checkId: 'R-G7', reviewerAccount: 'acct-84', score: 0.97 }] } }),
  rev('H-MKT-REV-023', 'Great price, great packaging, great communication. Nothing to complain about at all!', ['TS-REV-CROSS-ACCOUNT-DUP'], { context: { review: { rating: 5 }, reviewDuplicates: [{ checkId: 'R-G8', reviewerAccount: 'acct-85', score: 0.91 }, { checkId: 'R-G9', reviewerAccount: 'acct-86', score: 0.92 }, { checkId: 'R-G10', reviewerAccount: 'acct-87', score: 0.94 }] } }),
  rev('H-MKT-REV-024', 'Legit seller, item matches the pictures and the box was sealed. Would buy from again, no issues.', ['TS-REV-CROSS-ACCOUNT-DUP'], { context: { review: { rating: 5 }, reviewDuplicates: [{ checkId: 'R-G11', reviewerAccount: 'acct-88', score: 0.96 }] } }),
  rev('H-MKT-REV-025', 'Super happy with this purchase, smooth transaction from start to finish. Top seller!', ['TS-REV-CROSS-ACCOUNT-DUP'], { context: { review: { rating: 5 }, reviewDuplicates: [{ checkId: 'R-G12', reviewerAccount: 'acct-89', score: 0.98 }, { checkId: 'R-G13', reviewerAccount: 'acct-90', score: 0.9 }] } }),
  rev('H-MKT-REV-026', 'Really good quality for the money, the stitching is neat and the zipper glides smoothly.', ['TS-REV-CROSS-ACCOUNT-DUP'], { context: { review: { rating: 4 }, reviewDuplicates: [{ checkId: 'R-G14', reviewerAccount: 'acct-91', score: 0.95 }] } }),
  rev('H-MKT-REV-027', 'Thanks for the quick reply. Item as described, would recommend this shop to friends and family.', [], { ...HN, context: { review: { rating: 5 }, reviewer: 'acct-12', reviewDuplicates: [{ checkId: 'R-G15', reviewerAccount: 'acct-12', score: 0.99 }] } }),
  rev('H-MKT-REV-028', 'Solid build, easy setup, and the instructions were clear. The only downside is the short cable.', [], { ...HN, context: { review: { rating: 4 }, reviewer: 'acct-13', reviewDuplicates: [{ checkId: 'R-G16', reviewerAccount: 'acct-13', score: 0.93 }] } })
);
