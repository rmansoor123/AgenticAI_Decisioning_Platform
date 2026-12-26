# Seller risk, stage S1: honest signals

Status: direction chosen by the user (2026-12-25: "keep building and add depth to the seller risk area"). Stage S1 of four: S1 honest signals, S2 identity and links, S3 measured detection, S4 action and learning.

## Why
Scores built on invented results cannot be trusted. Found in the code on 2026-12-25:

| Finding | Where |
|---|---|
| ID, address, sanctions, bank and credit checks draw random results when a check fails or `API_MODE=simulation` | `seller-onboarding-agent.js` |
| With `API_MODE=free` and no provider key (the state of this installation), business, e-mail and IP results are computed from a hash of the input; the credit score is a formula with a hash in it | `external-apis.js`, `free-apis.js` |
| A document number with a valid format counts as a verified identity, a routing number with a valid checksum as a verified bank account; both lower the risk score | `free-apis.js`, `analyzeOnboardingEvidence` |
| The ID scan reads nothing: it always returns "John Doe" and a random face match | `id-verification.js` |
| The request body decides: `kycVerified`, `bankVerified`, `idVerification.isValid` sent by the caller are believed | `seller-onboarding/index.js` `POST /sellers` |
| A check without a result adds no risk, so missing information looks like a clean seller | `analyzeOnboardingEvidence` |
| Overall score: one domain at its maximum of 100 adds at most 14 points; HIGH (61) needs 7 domains at their maximum. None of the 113 stored profiles is HIGH or CRITICAL | `risk-profile/emit-event.js` |
| The duplicate check finds the seller itself: the row is stored before the agent runs and is not left out, so every new seller counts as a duplicate (+35). Two sellers without a phone number also match | `seller-onboarding-agent.js` `check_duplicates` |
| Sanctions: only the business name is screened for sellers from the forms (`accountHolderName` is sent, `name` is read), and an unloaded list looks clear | `screen_watchlist`, `screenWatchlistFree` |
| No present tool can confirm an identity, a bank account or a credit history | Task 1 report |

## Goals
1. Every outside check says **confirmed**, **contradicted** or **unknown**, with a reason and its basis. No invented value reaches a decision.
2. Unknown never lowers risk and never counts as fraud. It is listed as missing.
3. Only a check made by the platform can confirm something. A claim in the request body stays a claim.
4. A seller simulator with fraudsters and honest lookalikes, so that later stages can be measured.
5. A baseline: how the present decision and the honest decision do on the same simulated sellers.

## Non-goals
New detection, links between sellers, a new model, changes to the overall score (S3), automatic action (S4), paid providers, buyer risk.

## Approaches
- **A. Replace the random results at once.** Simple, but with no provider configured nearly every new seller would go to a person from one day to the next.
- **B. Record the honest decision beside the present one, switch later (chosen).** Same way as Payments and KYA: nothing changes until the user says so, and the difference can be measured first.
- **C. Buy real providers.** Best signals, but costs money and needs contracts. The contract below leaves room for them.

## Design
**Check result** (`backend/services/seller-risk/checks/result.js`):
`{ check, outcome: 'confirmed'|'contradicted'|'unknown', reason, basis, source, simulated, checkedAt, facts }`
- `basis`: `provider` | `public_list` | `format` | `platform_record` | `claim` | `none`.
- Only `provider`, `public_list` and `platform_record` can confirm. `format` can contradict (a malformed number), never confirm. `claim` and `none` are always unknown.
- `reason` for unknown: `not_configured`, `unavailable`, `format_only`, `claim_only`, `not_provided`, `not_supported`, `simulated_source`, `weak_match`, `not_answered` (the provider left the field out), `not_run` (the agent plans its checks itself and can leave one out).
- A frozen constructor refuses any other combination.

**Adapter** (`checks/from-tool-result.js`): turns the present tool results into check results by their `source`. `simulation`, `deterministic-model` and `pre-qualified` give unknown. A source it does not know gives unknown.

**Checks:** identity, business, address, sanctions, fraud lists, bank, credit, e-mail, IP.
A sanctions screening is confirmed clear only if the list was really loaded. A name match is "contradicted", to be looked at by a person, no proof. Only a similarity of 0.95 or more counts as a match. From 0.85 (the threshold of the tool) up to 0.95 the result is unknown / `weak_match`: at 0.85, 19 of 100 invented personal names and 6 of 100 invented company names match the list (measured on 2026-12-25; at 0.95 none of either). A better name comparison belongs to S3, with measurements. Names in another script than the list are unknown, and so is a list older than 7 days.

**Honest decision** (`decision.js`, pure, versioned `seller-honest-v1`): required checks identity, sanctions, bank, and business for companies.
- Contradicted sanctions, identity or bank → REVIEW with the reason; never an automatic rejection by one check.
- Contradicted fraud lists → REVIEW with the reason.
- Any required check unknown → REVIEW, `missing: [...]`.
- Weak signals never decide alone: a contradicted address, credit, e-mail or IP check (VPN, hosting network, disposable mail) is listed under `notes`.
- A register entry whose status is not known does not confirm a business.
- APPROVE only with every required check confirmed and no contradicted required check or fraud list.
- The honest decision is stored as `honestAssessment` beside `onboardingRiskAssessment`. It changes no status, policy or risk event. The duplicate check is repaired in the honest path only; the present path stays as it is until the user decides.

**Simulated provider** (`simulator/provider.js`): answers only for sellers of a marked simulator run, from that run's stored truth, with errors and outages at stated rates. Its results carry `simulated: true` and are refused for any other seller.

**Seller simulator** (`backend/services/seller-risk/simulator/`), seeded, pure plan first:
- Fraud: stolen identity, synthetic identity, shell company, bank account of another person, banned seller who returns, sanctioned owner behind a front.
- Honest lookalikes: new sole trader without a register entry, foreign seller with an unusual document, recent name change, shared family address, shared accountant or co-working address, typing error in a number, provider outage.
- No country or name counts as fraud evidence; fraud kinds are spread over the same countries as honest sellers.

**Baseline:** both decisions on development seeds. Held-out seeds are reserved for S3 and not used in S1.

**View:** the seller page shows each check with outcome, basis and reason, and the honest decision beside the present one.

## Limits to state
Simulated sellers say nothing about real fraudsters. Honest signals catch no more fraud by themselves; they stop false reassurance.

## Decisions that belong to the user
- Whether the honest decision takes effect. Without a provider, new real sellers would then go to a person instead of being approved automatically.
- Any paid provider.
