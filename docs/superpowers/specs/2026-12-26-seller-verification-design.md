# Seller verification by outside services — design

Status: direction from the user (2026-12-25 "keep building 1-4", 2026-12-26 "keep building and complete all"). Provider, account and cost stay the user's decision. Built switched off.

## Why
The honest decision (S1) needs a confirmed identity and bank account. No source of this platform can confirm either, so nearly every seller goes to a person. This stage builds the place where a real service plugs in.

## Goals
1. One contract for outside checks, with an adapter for Stripe Identity (document and selfie) and one for Plaid (ownership of a US bank account).
2. A stored request for each check, because the answer comes minutes or days later.
3. The answer enters the honest assessment as a check result with basis `provider`.
4. With nothing configured the platform behaves exactly as before.

## Non-goals
No sign-up with a provider, no real call in this stage, no company register (Middesk), no automatic start at onboarding, no change of status, score, policy or present decision, no button that starts a check: the onboarding routes have no authentication, and a check costs money.

## Approaches
- **A. A tool of the onboarding agent.** Fits today's code, but a tool answers at once; the seller needs time, and a model would decide on spending. Rejected.
- **B. Stored requests, started by the operator, answered by signed webhook or by asking again (chosen).**
- **C. Only polling.** No public route, but slow, and nobody notices an answer. Kept as the second way in B (`--refresh`).

## Design
**Switches** (all absent = off): `SELLER_VERIFY_IDENTITY=stripe`, `SELLER_VERIFY_BANK=plaid`, their keys, webhook secret, `SELLER_VERIFY_LIVE=true` for live keys, `SELLER_VERIFY_DAILY_LIMIT` (default 20 started checks a day). An unknown value, a missing key or a live key without the live switch is "off" with a reason code. Keys are never logged or shown.

**Adapter contract:** `{ name, check, start(request) -> { providerRef, url, expiresAt }, verifyWebhook({ headers, rawBody, now }) -> { providerRef, eventId } | null, fetchResult(providerRef, stated) -> answer, close(providerRef), forget(providerRef) }`. `answer`: `{ state: 'pending'|'done'|'failed', outcome, reason, facts, live }`. `fetch` and the clock are passed in; every call has a time limit; redirects are refused; only the provider's fixed host is called.

**A webhook is only a hint.** After its signature is right, the result is read from the provider. Nothing in its body decides anything.

**Stripe:** session `type=document`, matching selfie and live capture required, our random reference, no seller data in metadata. Signature: `Stripe-Signature`, HMAC-SHA256 over `t.rawBody`, 5 minutes, any `v1`, `v0` ignored. Stripe does not compare the name with the one stated, so we do: `verified` and same person name → confirmed / `verified`; another name → contradicted / `mismatch`; a name that cannot be compared (other script, no stated name) → unknown. `document_unverified_other`, `document_expired`, `selfie_face_mismatch`, `selfie_manipulated`, `selfie_unverified_other`, `id_number_mismatch` → contradicted / `not_verified` once the session is closed; before that the seller may try again: pending. Declined consent, unsupported country, age or document type → unknown, never a finding against the seller. An error code we do not know → unknown.

**Plaid:** Hosted Link with products `auth` and `identity`, `country_codes` US, a random `client_user_id`. The result: exchange the public token, read `/auth/get` and `/identity/match`, then always `/item/remove`. The access token lives only inside that one call and is never stored. An account whose routing and account number are both the stated ones and with an owner name score of 85 or more → confirmed / `verified` with `ownershipMatch: true`. From 70 up to 85 → unknown / `weak_match`-like code `not_answered`. Below 70 → contradicted / `mismatch`. A substitute account number (`is_tokenized_account_number`) → unknown / `not_supported`, never a mismatch. Other accounts only → contradicted / `mismatch`. No score, institution down → unknown. Webhook: `Plaid-Verification` JWT, ES256 only, key by `kid` from Plaid, `iat` not older than 5 minutes, `request_body_sha256` in constant time.

**Test answers never confirm.** Stripe's test mode runs no checks. An answer that is not live (test key, `livemode` other than true, Plaid sandbox) becomes unknown / `simulated_source`, marked simulated. A seller marked `simulated` is never sent to a provider: refused before any call.

**Bound to what was stated.** The request keeps keyed fingerprints (S2's HMAC) of the name, document, routing and account number at the start. If they differ when the answer comes, or later, the answer counts as unknown / `not_run`, because it was about other details.

**Table** `seller_verifications` (migration 035): id, seller_id, check, provider, provider_ref (unique per provider), state, started_at, answered_at, expires_at, bound (fingerprints), result (check result), live, cleanup, told_at (whether the assessment was renewed). No name, number, address, link, access token or raw answer. `provider_ref` is the session id at Stripe and a keyed hash of the link token at Plaid. The link token itself is needed to read the answer: it is kept only encrypted (AES-256-GCM, key derived with HKDF from `PAYMENTS_HASH_KEY` under its own label, bound to the row id) and the column is emptied when the request ends; it stays up to 30 minutes after an answer while an item still has to be removed, and up to 24 hours after expiry for a last read. There is no timer: `--refresh` empties it. One open request per seller and check.

**Read once.** Plaid's answer can be read only once, within 30 minutes after the seller finished. Webhook and refresh therefore claim the request in the database before they read, a claim ends by itself after two minutes, and the answer is stored at once. What was missed is unknown / `unavailable`; the seller has to start again.

**Service:** start (limits, one open request, reservation written before the call so that a crash cannot start two), answer (idempotent, a late answer never replaces a newer request), refresh, close. After an answer the honest assessment is made again with the stored checks plus the provider results, and recorded beside the present decision; it says that it was renewed.

**Command:** `npm run seller:verify -- --status | --start <seller> --check identity|bank --yes | --refresh`. A start first reads an expired request of the same kind; if that gives a real answer, no new check is paid for. Without `--yes` it says what would be sent, to whom, and that it costs money. The link for the seller is printed once and not stored.

**Webhook route:** `/api/seller-verification/webhook/:provider`, raw body, 64 KiB, 404 while off. Bad signature 400, unknown reference 200 with no effect. The read gets up to 8 seconds: finished or pending 200, failed or still running 503 so that the provider sends it again, while the read goes on.

**Page:** the seller page shows provider, state and time of each check, and test answers as such.

## Limits to state
Adapters are tested against the published documentation with invented answers, not against the real services, until the user has accounts. Plaid covers US accounts only. A verified document does not prove good intent.

## Decisions that belong to the user
Provider and contract; live keys; whether a check starts by itself; whether the honest decision takes effect; the privacy text that sellers see.
