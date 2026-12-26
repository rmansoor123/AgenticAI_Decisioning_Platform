# Buyer risk: buyer trust and returns (B1 to B4)

## Why
Buyer trust passes its tools no buyer data, and returns rests on what the caller claims. Both look finished and assess nobody. Buyer risk in Payments and KYA is separate and stays as it is.

## Goals
- A decision about a buyer or a return rests on facts the platform has, or says "unknown" and goes to a person.
- Honest buyers are not suspected for what proves nothing: a new account, a shared home, a family card, many returns of clothes, a country, a language.
- Nothing new blocks a buyer or refuses a refund by itself.
- A buyer can learn the reason and object.

Not goals: a "liar" score; a change of Payments, KYA, ATO, of their frozen files, reports or seeds; learning from random outcomes.

## Approaches
1. **Repair, facts, links and score, fairness (chosen).** Slower to show, but each step stands on the one before.
2. A new score first. Quick to show, rests on missing data.
3. Only links from Payments. Returns stay unproven, and the buyers of Payments are simulated and unconnected to those of returns.

## Facts about the data (2026-12-26, live database, read only)
`returns` 51 rows, 50 of them seeded with `returnId`, one with `return_id`. No `returns.orderId` is found in `transactions` or `shipments`; one returns buyer is found in `transactions`, none in `pay_checkouts`. `buyer_checks` exists and is empty, but is in no migration. There is no `orders` and no `workflow_payments` table. So on today's data most facts are unknown, and the design must show that instead of hiding it.

## B1 Repair (branch feature/buyer-risk-1)
1. **Buyer trust input.** The service gives the agent `buyerData` in the form its tools read. No tool matches records for a missing buyer id ("undefined" equals "undefined"). What the caller states is marked as stated and is never evidence in favour of the buyer. Unknown e-mail or phone is unknown, not verified.
2. **No approval without evidence.** Buyer trust and returns approve only if the checks they need gave an answer about this buyer or this return. Otherwise the decision is a review by a person (FLAG / INVESTIGATE) with a reason that names the missing check. An AI cannot lift that. Same idea as the required checks of seller onboarding (`onboarding-checks.js`).
3. **Returns agent.** Its plan without a model names real tools. It gets `buyerId`. The refund check reads the stored fields (`purchaseAmount`). The score the agent gives is the score that is stored. The claims serialReturner, emptyBox, wardrobing, refundExceedsPurchase, fundsWithdrawn are stored as claims and never count as proof.
4. **Decision words.** Every action the agent can answer maps to one status; REJECT, BLOCK, REVIEW, MONITOR and unknown words open a case like INVESTIGATE and DENY. A refusal by the AI is a proposal: the status is UNDER_INVESTIGATION until a person decides.
5. **PATCH status.** Changes the row that was meant (also seeded rows with `returnId`), accepts known statuses only, answers 404 or an error if nothing was changed.
6. **Body.** `req.body` cannot overwrite ids, status, score or assessment; amounts are finite and not negative.
7. **Who may do it.** PATCH, scan and refund routes ask for the login the project already uses for its admin routes. Creating a check or a return stays open for the demo pages, with a limit per address like the messaging API. Reading lists gives no more than today.
8. **Refund.** Not above the amount paid minus what was already refunded; not twice; only from a status that allows it.
9. **The seller is not charged** for the buyer: no risk event on the seller for a buyer check or a return, unless the finding is about the seller (payout and return timing). Cases name the buyer.
10. **Reading.** Lists filter, sort and page on the stored fields.
11. **Learning.** Buyer trust does not store its own decision as "fraud" or "legitimate" knowledge.
12. **Rules that prove nothing** get no weight that alone leads to RESTRICT: new account, first purchase, one shared device or address, a raw number of returns.
13. Migration 036 creates `buyer_checks` if it does not exist (the user applies it).

## B2 Facts (branch feature/buyer-risk-2, own module backend/services/buyer-risk/facts)
Read only, no decision, no route, no page. `buyerFacts({ buyerId, sellerId })` and `returnFacts(returnRow)` give a list of facts: code, answer (`yes`, `no`, `unknown`, `unavailable`), value, source table, how many rows it rests on, and since when. `unknown`: no record says so. `unavailable`: a source failed. Neither ever reads as "none found" or as good.
- Return: is the order known, does it belong to this buyer and seller, amount paid, was it shipped, delivered and when, declared against actual weight, days between delivery and return, earlier refund on the order, claim against record ("not received" with a delivery on record).
- Buyer: known since, orders, returns and refunds with the number of orders beside them, disputes by reason and outcome, losses attributed to the buyer. Never `pay_ground_truth` or `kya_ground_truth`.
- A return rate needs a number of purchases; without it there is no rate. Reasons such as "wrong size" and "damaged" are kept apart from "not received".
- Weight, inspection and photos do not exist for returns: the fact is "unknown" and the page of B3 says what is missing.

## B3 Links and priority
Links between buyer accounts with keyed fingerprints after the pattern of `services/seller-risk/links` (own prefix, own table, copied, not imported where frozen), household and family card as normal reasons, crowd limits. A review priority (high, normal, low) from facts and links, recorded only. Measured on a simulator with honest groups (household, family card, frequent clothes buyer, new buyer, moved house, student home) and fraud groups (serial not-received, empty box, wardrobing, ring), with fresh seeds in the 6000s: development 6401-6406, held-out 6201-6206 run once. Targets are written down before the first run.

## B4 Fairness
The buyer gets a reason in plain words without details that help a fraudster, and can object; another person than the first decides. Built on the appeals of trust and safety.

## User decisions left open
Whether a result may ever hold a refund or restrict a buyer by itself; how long buyer data is kept; the text shown to buyers.
