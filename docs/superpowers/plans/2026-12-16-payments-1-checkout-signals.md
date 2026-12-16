# Payments P1 — Checkout Identity & Signals (Migration 026, `PAYMENTS_HASH_KEY`, Seeded Checkout + Issuer Simulator, Private Kafka Ingestion, Domain-Neutral `payment-risk` Core with a Deterministic Scorer, Payments Overview + Checkouts Pages) — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Every simulated checkout is ingested from private Kafka topics, stored without any card number, scored by a deterministic, versioned, calibrated scorer (p95 < 50 ms) into `low | grey | high | critical`, and shown on an open counts-only Overview and an admin-only, masked Checkouts page. **Nothing is challenged, declined, held or reviewed in P1** (no policy is registered; prevention is P2). Paid spend is $0.

**Architecture:**
- `backend/agents/core/payment-risk/` (domain-neutral; never imports `services/`, `evaluation/` or `gateway/`; never contains the words *buyer*, *seller* or *marketplace*; imports only Node built-ins, its own files and three account-security helpers):
  - `hashing.js` — keyed HMAC-SHA256 hashes (`cfp_` card fingerprint, `adr_` address, `dvk_` device, `ipk_` IP) in a digit-free alphabet, `normalizeAddress`.
  - `pan-guard.js` — `luhnValid`, `findPanLike` (any ≥ 13-digit run or number ≥ 1e12 anywhere in a value).
  - `vocabulary.js` — issuer decisions and response codes, 3-D Secure outcomes, liability-shift outcomes, resale classes, card types, network types.
  - `bands.js` — `BANDS`, `BAND_RANK`, `maxBand` (low < grey < high < critical).
  - `event-schema.js` — `normalizeCheckoutEvent`, `normalizeIssuerEvent` (strict key whitelist, PAN guard first, raw IP and device fingerprint returned *beside* the event as `transient`, never inside it).
  - Scoring: `features.json` (`pay-features-v1`, the single definition), `features.js`, `context.js` (`gatherInputs` over an injected history), `scorer.js` (versioned weights, bands, raise-only floors), `score-event.js` (`scoreCheckout`, timed).
  - `weights/pay-weights-v0.json` (domain priors) and `weights/pay-weights-v1.json` (calibrated in Task 10).
- `backend/services/payments/` (the marketplace wiring):
  - `constants.js`, `tables.js`, `hash-key.js`, `bins.js` + `config/synthetic-bins.json`, `mask.js`.
  - `stores.js` (`CheckoutStore`, `ScoreStore`, `CardStore`), `history.js` (`CheckoutHistory`), `ato-linkage.js` (read-only lookup of ATO detection output), `scoring.js`.
  - `ingestion.js` (`PaymentsIngestion`: one serial loop over two consumer groups; checkout and issuer events merged order-independently; idempotent), `risk-events.js`.
  - `boot.js`, `runtime.js`, `status-view.js`, `overview.js`, `api.js` (`/api/payments/risk/*`).
  - `simulator/`: `ids.js`, `ip-pool.js`, `catalog.js`, `personas.js`, `issuer.js`, `plan-builder.js`, `world.js`, `benign.js`, `patterns.js`, `plan.js`, `ground-truth-store.js` (**the** ground-truth module), `ato-linkage-source.js`, `runner.js`, `cleanup.js`, `report.js`, `cli.js`.
- `backend/evaluation/payments/`: `seeds.js`, `ato-fixture.js`, `replay.js`, `datasets.js`, `calibrate.js`, `calibrate-cli.js`, `config/pay-calibration-v1.json`, `reports/`.
- Streaming: `backend/streaming/private-topics.js` gains `payments.checkout`, `payments.issuer`, `payments.disputes` (private: created at connect, never bridged to the WebSocket bus).
- Migration 026 (`026-payments-checkout`): `pay_cards`, `pay_checkouts`, `pay_scores`, `pay_ground_truth`.
- Gateway: `startPaymentsServices` / `stopPaymentsServices`, router at `/api/payments/risk`, CORS like `/api/ato/security`.
- UI: sidebar group **Trust & Safety** gains *Payments Overview* (`/payments`) and *Payment Checkouts* (`/payments/checkouts`).

**Tech Stack:** Node.js ES modules, Express, PostgreSQL 16 via `db_ops` (database factory), KafkaJS through the existing streaming factory, vitest 4; React 19 + Tailwind + lucide-react + react-router-dom 7. No LLM call, no new dependency, no Docker change, no Python.

**Spec:** `docs/superpowers/specs/2026-12-16-payments-risk-design.md`. P1 scope:
- §1 success criteria: every checkout scored, deterministic scorer p95 < 50 ms; no PAN of any kind (non-goals).
- §2 row P1; §3 architecture and layout; §4 data model (P1 tables `pay_cards`, `pay_checkouts`, `pay_scores`, `pay_ground_truth`; card and identity rules; Kafka topics).
- §5 simulator: benign traffic with lookalikes, all six attack patterns, the issuer simulator (auth/decline codes, 3-D Secure outcomes, liability shift). Chargebacks are P3: P1 emits no dispute.
- §6 deterministic scorer only (no `PAYMENTS_PACK`, no agent: P2).
- §9 emitted `risk_events`: `checkout_scored` (high/critical) only.
- §10 Overview and Checkouts pages; §11 testing and rollout; §12 global constraints.

Prior plans whose structure, Global Constraints and Task 0 / final-split conventions are mirrored: `docs/superpowers/plans/2026-12-12-ato-1-identity-signals.md` (identity + simulator + scorer + ingestion + UI) and `docs/superpowers/plans/2026-12-14-ato-4-intelligence.md` (ledger `.superpowers/sdd/2026-12-14-ato-4-intelligence/progress.md`).

**Coverage of the spec:**

| Spec item | Task |
|---|---|
| §4 no PAN; token + HMAC fingerprint; addresses hashed + country; BIN table synthetic; last 4 masked | 1, 4, 6, 8, 11, 12 |
| §4 `PAYMENTS_HASH_KEY` (64 hex, required, no fallback, never printed) | 0, 4, 7, 9 |
| §4 P1 tables, `runId` + `simulated`, idempotent migration, `init-postgres` block, boot without the migration | 3, 7, 11 |
| §4 Kafka topics (private) | 4, 7 |
| §5 simulator: actors, benign lookalikes, six patterns, issuer simulator, label wall | 8, 9 |
| §6 features, deterministic score, bands, versioned weights calibrated on calibration seeds | 2, 5, 10 |
| §1 p95 < 50 ms | 2 (unit), 13b (live) |
| §9 `risk_events` domain `payments`, `checkout_scored` high/critical, no identity data | 6 |
| §10 Overview (open, counts only) and Checkouts (admin, masked); sidebar | 11, 12 |
| §11 unit (no PAN, label wall, failure isolation, boot without migration), adversarial identity paths, integration, live | every task, 13a, 13b |
| §12 global constraints | Global Constraints |

## Controller rulings (binding, from the brief)

- **R1 Modes.** P1 registers no policy. All 30 policies, every containment mode and the controls stay byte-identical. No task and not the controller ever calls `/mode`, `/rollback`, `PATCH`/`POST /policies` or `POST /auto-demotion/run`; never `npm run eval:safety`.
- **R2 Card data.** No PAN of any kind is generated or stored (not even a synthetic Luhn-valid one). A card is a `ctok_` token plus an HMAC-SHA256 fingerprint keyed by `PAYMENTS_HASH_KEY` (`.env`, 64 hex; required, no fallback, never printed). Fail-closed: ingestion and the simulator refuse to run without it and report a code-only reason; the gateway still boots. The synthetic BIN table is committed as data and marked synthetic. Last 4 is stored and displayed masked. Billing and shipping addresses: HMAC hash + country only. A test greps the new code and fixtures for 13–19 digit Luhn-valid strings and fails on any.
- **R3 Core.** `backend/agents/core/payment-risk/` is domain-neutral: it never contains the words buyer, seller or marketplace (test-enforced like account-security) and never imports `services/`, `evaluation/` or the gateway. A single `features.json`, a versioned weights/thresholds file, bands `low/grey/high/critical`. p95 < 50 ms measured in a test (generous CI margin) and live.
- **R4 Simulator.** Seeded, reproducible, compressed clock, `runId` + `simulated` on every row, off by default, cleanup by `runId`. Benign traffic includes lookalikes (travellers, gifts shipped elsewhere, bulk / digital-goods buyers, shared household cards). Attack patterns: card testing, BIN attack, stolen card, reshipping ring, friendly fraud (P1: purchase only; its dispute arrives in P3), ATO-linked spend (linkage represented without modifying ATO code and without reading ATO ground truth). Issuer simulator: approve/decline with codes, 3-D Secure frictionless / challenge passed / failed / abandoned, liability-shift flag. Ground truth only in `pay_ground_truth`; ids and vocabulary never encode the pattern; the label-wall test is extended to payments.
- **R5 Kafka.** Topics `payments.checkout` and `payments.issuer` (`payments.disputes` reserved for P3; decided below), registered the way `auth.events` is (private topics). Ingestion is failure-soft and idempotent on event id. Subagents never run real Kafka; the controller does in 13b.
- **R6 Migration 026** (one migration for the P1 tables; idempotent; `init-postgres` block; boot-without-migration isolation tested). `risk_events` domain `payments`, kind `checkout_scored` for high/critical only, no identity data in the payload. Whether the risk profile gets a payments weight now or in P2 is decided below (existing weights' values unchanged).
- **R7 Calibration.** Weights are calibrated on named calibration seeds; precision / recall / false-decline-equivalent are reported per pattern on distinct, named held-out seeds (offline, evaluation code, memory query db). Reported honestly; no tuning on held-out.
- **R8 UI.** `/payments` Overview (open, counts only, TTL cache, status whitelist) and `/payments/checkouts` (admin token, masked: no token, fingerprint, address hash, and the buyer id only in masked form). Dark Tailwind, lucide-react, React children only, no new WS event, the existing token helpers, sidebar entry under Trust & Safety.
- **R9 Paid $0** for P1. Subagents never run paid, Docker, migration, gateway, real-Kafka or integration commands. Unit tests run offline with stubs.
- **R10 Task 0 (controller):** add `PAYMENTS_HASH_KEY` to `.env` (generated, never printed) after the user approves, confirm services, record BASE. Implementers run strictly one at a time. Every load-bearing claim about existing code carries a file:line. Sizing ≤ 16 tasks.
- Every ATO Global Constraint still holds (production stack, database factory + awaited `db_ops`, ES modules, label wall, secrets never printed, node from the repo root, the commit trailer exactly `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`, never `git add -f` under `.superpowers/`), for branch `feature/payments-1`. No Docker change.

## Plan-writer rulings (for the controller to accept or reject)

1. **Task layout.** Task 0 (controller) + Tasks 1–12 + Task 13 (13a subagent / 13b controller) = 14 numbered units (≤ 16). Order: core primitives (1), core scoring (2), migration 026 (3), event schema + private topics + wiring constants (4), stores / history / ATO linkage / scoring wiring (5), ingestion + risk events (6), boot + gateway start (7), simulator plan (8), simulator runner / cleanup / CLI (9), calibration (10), API (11), UI (12), integration + live (13). Dependencies: 2→1; 4→1; 5→2,3,4; 6→5; 7→6; 8→4; 9→8,6; 10→9; 11→3,5,7; 12→11; 13→all.

2. **Core boundary (R3).** `payment-risk` imports only Node built-ins, files inside `payment-risk/`, and exactly three account-security helpers: `fields.js` (`isIsoTs`, `assertField`, `rowData`; `fields.js:6-16`), `stats.js` (`percentiles`, `stats.js:3-8`) and `event-schema.js` (the shared id grammars `ENTITY_ID_RE` / `RUN_ID_RE`, `event-schema.js:11-12`). A test pins that set. Reason: the helpers are already domain-neutral and defined once (F5); copying them would be the "duplicated helpers" defect. No file under `payment-risk/` (`.js` or `.json`) contains `buyer`, `seller` or `marketplace` (case-insensitive). The wire name of the paying account is injected (`accountField`; the wiring passes `buyerId`), and the core speaks of `accountId` only (ATO precedent: `accountField`, ATO-1 ruling 18).

3. **No PAN anywhere (R2), defence in depth.**
   - The simulator plays the card vault: a card is a per-(card, account) `ctok_` + 24 lowercase letters token plus `cfp_` + 32 letters = HMAC-SHA256(`PAYMENTS_HASH_KEY`, `card:<vault secret>`); the vault secret is a seeded string that is never emitted.
   - **Every keyed hash and every hash-derived id uses a digit-free alphabet** (hex nibble `0–f` → letters `a–p`, `toLetters`), so no identifier can ever contain a PAN-shaped digit run. Sequence numbers are ≤ 6 digits; run ids ≤ 10 + 8 digits separated by `-`.
   - Ingestion rejects, before anything else, any event that contains a run of ≥ 13 digits (single spaces or hyphens between digits allowed) in any string or key, or any number with |n| ≥ 1e12 (`rejected:pan_like_value`; nothing is written; the log carries the code only). Any field outside the strict key whitelist is `rejected:unknown_field` (no smuggled raw address or PAN field).
   - The repository test (`payment-risk/__tests__/no-pan.test.js`) scans every new file of this phase (code, tests, fixtures, configs, reports, the migration) for 13–19 digit runs that are Luhn-valid and fails on any. Its own positive sample is built at runtime. Consequences written into Global Constraints: tests use ISO timestamps, never epoch-millisecond literals; every float written to a committed report is rounded to 4 decimals.

4. **`PAYMENTS_HASH_KEY` (R2, R10).**
   - Exactly 64 hex characters (32 bytes) after trimming; resolved by one function (`services/payments/hash-key.js`). Missing → `hash_key_missing`; malformed → `hash_key_invalid`. No fallback to any other secret (ATO-4 amendment C-F-S1 precedent).
   - Without it: ingestion OFF with that reason (the gateway boots; `/status` and `/overview` answer), the simulator CLI exits 1 printing the code only. `/status.ingestion.keyId` is a non-reversible 8-hex id (HMAC of `key-id`), never the key.
   - Where hashing happens: the simulator (as vault and checkout edge) hashes card secrets and addresses before producing. The raw IP and device fingerprint travel on the **private** topic (exactly as ATO's `auth.events` carries raw IPs and user agents, `private-topics.js:2-4`); ingestion stores only `ipKey` / `deviceKey` (HMAC) and uses the raw IP transiently for the ATO linkage lookup (ruling 9), then drops it.
   - **Verified while writing:** `.env` already contains `PAYMENTS_HASH_KEY` with a 64-hex value (checked with `grep -qE`, value not printed), and it is the only `PAYMENTS_*` variable. Task 0 therefore asks the user to confirm that key is the intended one instead of generating a new one.

5. **Synthetic BIN table.** `services/payments/config/synthetic-bins.json` (`synthetic: true`, `version: synthetic-bins-v1`): 24 BINs in `990001–990024` (ISO/IEC 7812 major industry identifier 9, outside the ranges card brands use), issuer names `Synthetic Issuer NN`, brand, type (credit/debit/prepaid) and issuing country. Ingestion derives brand, type and country from the table and never trusts the event; an unknown BIN is `rejected:unknown_bin`. Last 4 is stored; every view shows `•••• 1234`; the BIN is shown on no page or route.

6. **Kafka (R5).**
   - `payments.checkout`, `payments.issuer` **and** `payments.disputes` join `PRIVATE_TOPICS` now (created at connect with 4 partitions, `kafka-stream-engine.js:54,115-122`; never bridged, `:188`, `:284`; in-process engine topic list `stream-engine.js:402`, bridge guard `:464`). Creating the P3 topic now is fail-safe: if P3 forgot to register it, a Kafka-engine produce to an unregistered topic would be bridged to the WebSocket bus (`kafka-stream-engine.js:188-198`). P1 never produces to it (test).
   - Message key = `buyerId` on both topics (per-account order on one partition).
   - One consumer group id `payments-ingestion` (KafkaJS groups `payments-ingestion-payments-checkout` and `payments-ingestion-payments-issuer`, `kafka-stream-engine.js:266`), polled by **one serial loop**, so a checkout write and an issuer write for the same checkout can never interleave (no lost update on the read-modify-write merge). Single gateway instance (documented, as ATO).
   - Order-independent merge: an issuer event that arrives before its checkout creates a stub `pay_checkouts` row (`pendingCheckout: true`, issuer only, no `ts`); the checkout then merges into it.
   - Idempotency: a checkout is a duplicate when the stored row carries the same `eventId` (the checkout row is the commit marker, written last); an issuer event when the stored `issuer.eventId` matches. A different event for an existing checkout id → `checkout_conflict` / `issuer_conflict`; an issuer event for another account → `issuer_account_mismatch`.
   - Delivery is at-most-once across a crash (the engine commits on buffering; ATO-1 known limit), documented.

7. **Migration 026** (`026-payments-checkout.js` + `.pg.sql`, `init-postgres.sql` block, `migrations/index.js`, `database.js` id map). `pay_scores` is keyed by `checkout_id` (1:1 with a checkout; P2 agent and P4 model scores become sibling fields of the same row). Expression indexes on every history key + `ts`, `ts`, `band + ts` and `runId`. Without the migration: ingestion OFF (`migration_026_missing`), the data routes answer 503 `migrationRequired`, `/status` answers, the gateway boots.

8. **Features (`pay-features-v1`, 19 features, spec §6).** Velocity: `card_velocity_h1`, `card_devices_d7`, `device_cards_h24`, `ip_cards_h1`, `bin_small_m15`, `small_device_h1`. Issuer history: `declines_device_h24`, `declines_card_h24` (fraud-class decline codes only), `three_ds_failed_card_d7`. Addresses: `ship_bill_mismatch` (none / same country / cross border), `ship_accounts_d30`. Account: `account_age_days`, `account_history_d90`, `amount_vs_baseline`. Card / network: `card_type`, `bin_ip_country`, `network_risk`, `resale_class`. Linkage: `ato_linked_ip`.
   - **Deviation from spec §6 wording:** billing–shipping *distance* is represented at country level only (`cross_border`), because addresses are stored as keyed hashes + country (R2) and a distance needs coordinates P1 does not keep.
   - An issuer result of an earlier checkout counts only when its own `ts` is before the scored checkout's `ts`, so offline replays are deterministic; live, an issuer event that arrives late is simply not yet visible (documented).

9. **ATO linkage (R4, spec §6 / §9).**
   - Definition: `ato_linked_ip = 1` when the checkout's IP appeared on an ATO auth event whose **stored score band is `high`** in the 7 days before the checkout. Read-only through the core `EventStore.list({ by: 'ip', ... })` on `auth_events` (`events.js:37-48`; ATO ingestion stores the raw IP on the event, `ingestion.js:132-134`). This is ATO **detection output**, never `ato_ground_truth`.
   - Device linkage is deferred to P4: ATO's device ids are per-seller hashes `sha256(sellerId:fingerprint)` (`event-schema.js` / `devices.js`), not joinable across domains, and ATO's cross-account device keys are keyed with `ATO_INFRA_HASH_KEY`, which payments must not share.
   - Fail-open, chosen explicitly: an unreadable `auth_events` (migration 022 missing, DB error) makes the feature `null` (no points), records `inputsUnavailable: ['ato_linkage']` on the score and counts `linkageUnavailable`. The core history reads of `pay_checkouts` are **not** fail-open: their failure fails the ingest (retried once, then `failed`).
   - The simulator draws ATO-linked attack IPs (and a benign shared-egress lookalike) from the same read-only source (`simulator/ato-linkage-source.js`, live CLI), or from an ATO-shaped fixture written into the in-memory db (offline replays and tests). No source → the pattern is skipped with `no_ato_infrastructure`, reported.

10. **Bands and scorer (R3).** Bands come from the versioned weights file (`bands: { greyFrom, highFrom, criticalFrom }`), not the ThresholdManager (payments has no agent decision in P1). `floors` raise a band when a raw value reaches `rawGte` and never lower one. The score is the weighted sum of signals, rounded half up, capped at 100. `pay-weights-v0.json` holds domain priors; Task 10 calibrates `pay-weights-v1.json`.

11. **Scoring order and storage.** Validate → BIN lookup → duplicate check → card upsert → score (reads prior rows only) → `pay_scores` row → `pay_checkouts` row **last** (commit marker) → risk event. Stored score: `{ value, band, floors, factors (top 8), weightsVersion, featuresVersion, bands, inputsUnavailable, truncated, computedMs }`; `raw` and `signal` are never stored (ATO-2 ruling 4 precedent). p95 < 50 ms: a core unit benchmark over 2,000 checkouts on an in-memory history, and the live number in 13b.

12. **`risk_events` (R6).**
    - Written only for `high` / `critical`, directly through `db_ops` with a deterministic id `RE-PAY-<16 hex of sha256("checkout:" + checkoutId)>` (getById then insert, the ATO-3 pattern `recovery/service.js:425-429`), never through `emitRiskEvent`, which publishes `risk:event` on the WebSocket bus and recalculates the profile (`emit-event.js:131-140`).
    - Row: `{ eventId, sellerId: <merchant seller id>, domain: 'payments', eventType: 'CHECKOUT_SCORED', riskScore, metadata: { checkoutId, band, weightsVersion, featuresVersion }, createdAt: <checkout ts>, runId, simulated }`. The spec's kind `checkout_scored` is written as `eventType: 'CHECKOUT_SCORED'`, the existing upper-case convention (`recovery/service.js:429`). The subject is the merchant because every `risk_events` consumer keys by `sellerId` (`emit-event.js:57-60`, `cross-domain-agent.js:85`). No buyer id, card, address, device or IP.
    - Bounded: at most 1,000 per rolling hour (`riskEventsCapped`), because the cross-domain and policy-enforcement agents read only the newest 10,000 `risk_events` (`cross-domain-agent.js:85`, `policy-enforcement-agent.js:193`); `PAYMENTS_RISK_EVENTS=false` disables them.
    - **No risk-profile weight in P1.** Both weight tables ignore an unknown domain (`emit-event.js:7-30,67-71`; `risk-profile/index.js:20-33`), so the rows are visible to readers and move no composite score. A weight now would change live seller composites from simulated buyer traffic before any merchant-level calibration exists; P2 decides it together with the prevention numbers. No existing weight changes.

13. **Simulator (R4).**
    - Actors: buyers (persona, country, account age, devices, home and mobile IPs, home address, cards), merchants (existing sellers, read-only, ruling 14). Personas: `regular`, `traveller`, `gifter`, `bulk_digital`, `household` (groups of 2–3 sharing an address, a card and sometimes a device), `new_legit`, `privacy` (VPN / hosting / Tor egress), with guaranteed minimum counts so every attack value has a benign counterpart (leakage test).
    - Patterns (all in the live window): `card_testing`, `bin_attack`, `stolen_card`, `reshipping_ring`, `friendly_fraud` (a genuine purchase by a genuine card holder; P1 records only the purchase and its label, P3 adds the dispute), `ato_linked_spend`.
    - **Issuer simulator** depends only on the card's state (valid / invalid / expired / CVV mismatch / reported lost / insufficient funds / do not honour), the holder relation (owner or impostor), the amount and the card country (SCA countries require 3-D Secure above $30) — never on the pattern. Liability shift = 3-D Secure frictionless or challenge passed.
    - Ids: checkout and event ids numbered in ts order (`CHK-<run tag>-<seq>`), buyer ids, tokens and device fingerprints hash-derived and digit-free. No emitted value names a pattern or a persona.
    - **Compressed clock:** every event carries simulated time; a run is produced at once in ts order (history backdated, live window ending at the anchor), as ATO does. P3 adds paced delivery of delayed chargebacks on the same time base.
    - Off by default: only the controller CLI produces; no scheduler in P1.

14. **Merchants and coexistence.** Merchants are existing `sellers` rows, read-only (`getAll('sellers', 1000, 0)`, sorted by id, seeded sample). Buyers need no provisioning, so any number of runs can coexist (unlike ATO, where a seller is in at most one uncleaned run).

15. **Label wall (R4).** The single module is `services/payments/simulator/ground-truth-store.js` (table `pay_ground_truth`). `services/payments/__tests__/label-wall.test.js` scans `agents/**` and `services/payments/**` (simulator excluded), forbids importing that module or naming its table (except `tables.js`), checks the payments detection entry points' import closures, and also proves that no payments file (simulator included) reaches ATO's ground-truth module or names `ato_ground_truth`. `evaluation/payments/**` may read labels.

16. **Calibration (R7).** Seeds named once in `evaluation/payments/seeds.js`: calibration **1101–1106**, reference **1201–1206** (reported, never used for selection), held-out **1301–1306** (fresh; never used by anyone), anchor `2026-12-10T12:00:00.000Z`, 150 buyers, 20 merchants, 14 days of history, 60 live minutes, all six patterns, the ATO-shaped fixture. Objective and acceptance targets are fixed in `config/pay-calibration-v1.json` **before** the run: benign high-or-above ≤ 2.0%, benign critical ≤ 0.2% (false-decline equivalent ≤ 2 per 1,000), card testing and BIN attack label detection ≥ 90%, stolen card / reshipping ring / ATO-linked spend checkout recall at high-or-above ≥ 50%; friendly fraud is reported apart (expected undetectable at checkout). The search optimises against the benign targets scaled by a **train-side margin of 0.5** (headroom; ATO-2 round-1 precedent). The held-out seeds are evaluated once. Adoption: held-out targets met → `ACTIVE_WEIGHTS_FILE = 'pay-weights-v1.json'`; not met → v0 stays active, the report records it, and the controller rules (no second search against held-out).
    - **Why 1201–1206 are reference seeds and the margin is 0.5 (disclosed):** while writing, the plan-writer ran this plan's code in a scratch copy (never committed). With 1201–1206 as held-out and no margin, the candidate met every target except benign critical (0.24% vs 0.20%) while the search sat on that constraint on the calibration seeds (0.18%); with margin 0.75 the reference set still failed benign high-or-above (2.02%) and critical (0.24%); with margin 0.5 it passed (high-or-above 1.33%, critical 0.09%, would-be challenges 213 per 1,000 benign). 1201–1206 have therefore been seen and are reference only; 1301–1306 were never evaluated. Recall on the simulator's attack templates is high (stolen card ≈ 0.95, reshipping ≈ 0.98 at high-or-above on the reference set): it measures separability of the simulator's own patterns, not real-world performance, and the report must say so.

17. **API and Overview (R8).** Base `/api/payments/risk` (`/api/payment` is the existing payment-processing router, `server.js:961`). Open: `/status` (explicit key whitelist), `/overview?hours=` (counts only; TTL 20 s single-flight cache reusing `createSingleFlightCache`, `services/ato/api.js:216-235`). Admin read (`X-Safety-Admin-Token`, `requireSafetyAdminRead`, `admin-auth.js:32-42`): `/checkouts?hours&band&limit&offset`, masked. CORS restricted like `/api/ato/security` (`safety-cors.js:9-15`). ATO's `whitelist` / `componentStatus` are module-private (`services/ato/api.js:178-208`) and ATO code is frozen, so payments carries its own `status-view.js` (one copy, reused by every payments route).

18. **Reuse, not copies (F5).** Imported unchanged: `createRng` / `hashInt` (`services/ato/simulator/rng.js:5-25`), `compactTs` (`services/ato/simulator/plan-builder.js:9`), `parseFlags` (`evaluation/safety/classifier/cli-args.js:7`), `CODE_RE` / `TS_RE` (`services/ato/constants.js:24-25`), `EventStore` (`account-security/events.js:11`), `queryAllByRun` / `queryAllWhere` (`fields.js:33-46`), `createSingleFlightCache`, `requireSafetyAdminRead`, `requestJson` / `hasAdminToken` (`govApi.js:11,26-44`), `fmtTime` / `factorsText` (`atoFormat.js:2-15`), `snapshotSafety` / `countTables` / `stable` (`services/ato/__tests__/helpers/stack.js:6-33`), `createMemoryQueryDb` (`evaluation/shared/memory-query-db.js:32-94`). No ATO file is modified.

19. **UI (R8).** Two entries appended to the **Trust & Safety** sidebar group (`Layout.jsx:135-151`): *Payments Overview* `/payments` and *Payment Checkouts* `/payments/checkouts`. Account Security is untouched. Checkouts: no request without a saved admin token (`hasAdminToken`); columns: time, checkout id, merchant, buyer `BYR-…ABCD`, card brand / type / country / `•••• 1234`, amount, resale class, billing → shipping country, IP country + network type, score / band / top factors, issuer decision + code, 3-D Secure outcome, liability shift.

20. **Env.** Tasks never edit `.env`. `.env.example` documents `PAYMENTS_HASH_KEY=` (empty; required, 64 hex; `openssl rand -hex 32`), `PAYMENTS_INGESTION=true`, `PAYMENTS_RISK_EVENTS=true`.

21. **Paid: none.** P1 total $0.

22. **Snapshot rule (13b).** The 30 policies, every capability manifest and the controls byte-identical before and after; row counts of `sellers`, `payments`, `buyer_checks`, `transactions`, `cases`, `seller_risk_profiles`, `auth_events`, `ato_actions` unchanged; `risk_events` grows only by the kept live run's `CHECKOUT_SCORED` rows (all `simulated`, `domain = 'payments'`); `safety_audit_log` unchanged by P1.

## Global Constraints

- **Code and database:**
  - ES modules only. Database access only through the database factory (`getDbOps`, passed as `getDb`); every `db_ops` call awaited. New code never imports `database.js` for db_ops; the only edit to `database.js` is the id-field map (`database.js:238-250`).
  - No raw SQL in application code: migration files are DDL; `db_ops.query` where-clauses use only the shapes the in-memory double supports (`memory-query-db.js:8-18`) and results are re-filtered in JS.
  - `db_ops.query` orders by `created_at DESC` (`database-pg.js:110-119`): every limited query bounds `ts` in its WHERE clause, or reads exhaustively (`queryAllByRun` / `queryAllWhere`).
  - F5: shared values defined once and imported: hashing kinds and formats (`payment-risk/hashing.js`), vocabulary (`payment-risk/vocabulary.js`), bands (`payment-risk/bands.js`), id grammars (`payment-risk/event-schema.js` + account-security's), topics (`streaming/private-topics.js`), tables (`services/payments/tables.js`), seeds (`evaluation/payments/seeds.js`), patterns (`simulator/ground-truth-store.js`).
- **Boundaries:**
  - `backend/agents/core/payment-risk/` imports only Node built-ins, its own files and `account-security/{fields,stats,event-schema}.js`; never contains `buyer`, `seller` or `marketplace`.
  - `backend/agents/core/safety/` never imports `services/` or `evaluation/`. ATO code (`services/ato/**`, `agents/core/account-security/**`, `evaluation/ato/**`) is not modified.
  - Production code never imports `evaluation/payments`, `evaluation/shared` or test code (`memory-query-db-guard.test.js` extended in Task 10).
  - Label wall: only `services/payments/simulator/**` and `evaluation/payments/**` read `pay_ground_truth`; no payments file reaches ATO ground truth.
- **Card and identity data (R2):** no PAN; digit-free hashes and ids; ingestion PAN guard and key whitelist; addresses as keyed hash + country; raw IP and device fingerprint only on the private topics and in memory; no card token, fingerprint, address hash, device or IP key, raw IP or unmasked buyer id on an open route, the WebSocket bus, a log line, a `risk_events` payload or a report. Logs carry ids of checkouts/events and codes only.
- **Policies and controls (R1):** none registered or changed; never call `/mode`, `/rollback`, `PATCH`/`POST /policies`, `POST /auto-demotion/run`; never `npm run eval:safety`.
- **Simulated data:** every `pay_*` row and every payments `risk_events` row carries `runId` + `simulated: true`; cleanup deletes a run exhaustively and refuses a non-simulated row carrying the run tag.
- **Docker:** no task stops, pauses, restarts or adds a Docker service.
- **Secrets:** never print `.env` values, `PAYMENTS_HASH_KEY`, `SAFETY_ADMIN_TOKEN` or `OPENAI_API_KEY` (`grep -q` only). The hash key never appears in an error message, a status body or a log.
- **Committed numbers:** no epoch-millisecond literals in new files (ISO strings instead); floats in committed reports and weights rounded to 4 decimals (ruling 3).
- **UI:** dark Tailwind, `lucide-react`, `requestJson` through `paymentsApi.js`, the admin token only via the existing helpers, React children only (no `dangerouslySetInnerHTML`), page wrappers add no `p-6`, no new WS event.
- **Tests:**
  - Unit tests offline (stubs through constructors, `vi.fn`, `vi.mock` of `kafkajs` / the event bus; `fakeQueryDb` / `createMemoryQueryDb` for stores).
  - Integration tests (`*.integration.js`) run on the production stack: all Docker services up, `DB_BACKEND=postgres`, `STREAMING_BACKEND=kafka`, migration 026 applied, gateway **stopped**. No SQLite, no in-memory platform fallbacks, no `USE_LLM=false`.
- **Workflow:**
  - Node, vitest and the gateway run from the repo root.
  - Conventional commits ending `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
  - Branch `feature/payments-1` (from main @ `d52bf85`). Implementers commit their own task, never push, run strictly one at a time, never `git add -f` under `.superpowers/`.
  - Subagents never run Docker, migration, gateway, paid, real-Kafka, integration or `payments:simulate` (other than `--help`) commands. Free offline commands they may run: the unit commands, `npx vite build`, `npm run payments:calibrate` (Task 10).
- **Test commands:**
  - Unit: `npx vitest run backend/agents/core/payment-risk backend/services/payments backend/evaluation/payments backend/streaming/__tests__ backend/gateway/__tests__/safety-cors.test.js backend/evaluation/shared/__tests__ backend/services/ato/__tests__/label-wall.test.js backend/services/ato/__tests__/topic-privacy.test.js backend/agents/core/account-security/__tests__/import-boundary.test.js`
  - UI: `npx vite build`
  - Integration: `npm run test:integration:payments`

## File Structure

```
backend/agents/core/payment-risk/
  hashing.js, pan-guard.js, vocabulary.js, bands.js                          # CREATE (Task 1)
  features.json, features.js, context.js, scorer.js, score-event.js          # CREATE (Task 2)
  weights/pay-weights-v0.json                                                # CREATE (Task 2)
  weights/pay-weights-v1.json                                                # CREATE (Task 10, generated by calibration)
  event-schema.js                                                            # CREATE (Task 4)
  __tests__/helpers/luhn.js, primitives.test.js, import-boundary.test.js, no-pan.test.js   # CREATE (Task 1)
  __tests__/helpers/memory-history.js, features.test.js, scorer.test.js, score-benchmark.test.js   # CREATE (Task 2)
  __tests__/event-schema.test.js                                             # CREATE (Task 4)
backend/shared/common/migrations/026-payments-checkout.js, 026-payments-checkout.pg.sql            # CREATE (Task 3)
backend/shared/common/migrations/index.js, init-postgres.sql, database.js                          # MODIFY (Task 3)
backend/services/payments/
  tables.js                                                                  # CREATE (Task 3)
  constants.js, hash-key.js, bins.js, config/synthetic-bins.json, mask.js    # CREATE (Task 4)
  stores.js, history.js, ato-linkage.js, scoring.js                          # CREATE (Task 5)
  ingestion.js, risk-events.js                                               # CREATE (Task 6)
  boot.js, runtime.js                                                        # CREATE (Task 7)
  simulator/ids.js, ip-pool.js, catalog.js, personas.js, issuer.js, plan-builder.js, world.js, benign.js, patterns.js, plan.js, ground-truth-store.js   # CREATE (Task 8)
  simulator/ato-linkage-source.js, runner.js, cleanup.js, report.js, cli.js  # CREATE (Task 9)
  status-view.js, overview.js, api.js                                        # CREATE (Task 11)
  __tests__/migration-026.test.js                                            # CREATE (Task 3)
  __tests__/helpers/events.js, wiring.test.js                                # CREATE (Task 4)
  __tests__/stores.test.js, ato-linkage.test.js, scoring.test.js             # CREATE (Task 5)
  __tests__/ingestion.test.js, risk-events.test.js                           # CREATE (Task 6)
  __tests__/boot.test.js, topic-privacy.test.js                              # CREATE (Task 7)
  __tests__/simulator-plan.test.js, issuer-sim.test.js, simulator-leakage.test.js, label-wall.test.js   # CREATE (Task 8)
  __tests__/simulator-runner.test.js, simulator-cli.test.js                  # CREATE (Task 9)
  __tests__/api.test.js, overview.test.js                                    # CREATE (Task 11)
  __tests__/ui-payments-format.test.js                                       # CREATE (Task 12)
  __tests__/payments-1.integration.js                                        # CREATE (Task 13a)
backend/evaluation/payments/seeds.js, ato-fixture.js, replay.js, datasets.js, calibrate.js, calibrate-cli.js, config/pay-calibration-v1.json   # CREATE (Task 10)
backend/evaluation/payments/reports/pay-weights-v1-calibration.json         # CREATE (Task 10, generated)
backend/evaluation/payments/__tests__/replay.test.js, calibrate.test.js      # CREATE (Task 10)
backend/evaluation/shared/__tests__/memory-query-db-guard.test.js            # MODIFY (Task 10): evaluation/payments is evaluation-only
backend/streaming/private-topics.js, backend/streaming/__tests__/private-topics.test.js            # MODIFY (Task 4)
backend/gateway/server.js                                                    # MODIFY (Tasks 7, 11)
backend/gateway/safety-cors.js, backend/gateway/__tests__/safety-cors.test.js                      # MODIFY (Task 11)
src/components/payments/paymentsApi.js, paymentsFormat.js, PaymentsStatusCard.jsx, PaymentsScoresCard.jsx, IssuerOutcomesCard.jsx, CheckoutsTable.jsx   # CREATE (Task 12)
src/pages/payments/PaymentsOverview.jsx, src/pages/payments/Checkouts.jsx    # CREATE (Task 12)
src/App.jsx, src/components/Layout.jsx                                       # MODIFY (Task 12)
package.json, .env.example, CLAUDE.md                                        # MODIFY (Tasks 7, 9, 10, 13a)
```

## One-time setup (Task 0, controller)

Verified while writing, read-only on `feature/payments-1` @ `d52bf85` (no DB, Kafka or network call was made):
- **Repository:** working tree clean. Migrations end at 025 (`migrations/index.js:30,57`; `init-postgres.sql:714-724` is the last block). No `pay_*` table, `services/payments/`, `agents/core/payment-risk/` or `evaluation/payments/` exists. `/api/payment` is taken by payment-processing (`server.js:417,961`).
- **`.env`:** `PAYMENTS_HASH_KEY` present with a 64-hex value (`grep -qE '^PAYMENTS_HASH_KEY=[0-9a-fA-F]{64}\s*$'`), the only `PAYMENTS_*` variable; `DB_BACKEND=postgres`, `STREAMING_BACKEND=kafka`.
- **db_ops:** `insert` is an upsert replacing `data` (`database-pg.js:84-93`); `query` orders by `created_at DESC` with a LIMIT (`:110-119`); `getAll` likewise (`:102-107`).
- **Streaming:** `PRIVATE_TOPICS = ['auth.events']` (`private-topics.js:6-8`), pinned exactly by `streaming/__tests__/private-topics.test.js:26`; Kafka engine creates `DEFAULT_TOPICS` (incl. private) at connect with 4 partitions (`kafka-stream-engine.js:54,115-122`), never bridges private topics (`:188`, `:284`); consumer group naming `${groupId}-${topic with dots → dashes}` (`:266`); wrapper `poll(consumerId, n)` returns `{ value }` messages (ATO `ingestion.js:340`); the in-process engine lists private topics (`stream-engine.js:402`) and guards the bridge (`:464`).
- **Account-security core reused:** `fields.js` (`assertField:6`, `isIsoTs:12`, `rowData:16`, `queryAllByRun:33`, `queryAllWhere:39`, `errorCode:49`), `stats.js:3-8`, `event-schema.js:11-12` (`ENTITY_ID_RE`, `RUN_ID_RE`), `events.js:37-48` (`list` by ip with a ts-bounded WHERE) and `:62-69` (`listWindow`). The core boundary test pattern: `account-security/__tests__/import-boundary.test.js:32-42`, scanner `__tests__/helpers/import-scan.js:6-31` (`listSourceFiles` skips `__tests__` and `node_modules`).
- **ATO wiring patterns:** boot failure isolation and single-flight start (`services/ato/boot.js:50-110,188-198,341-366`); ingestion loop, backoff and stop (`services/ato/ingestion.js:276-362`); `/status` whitelist (`services/ato/api.js:120-208`, module-private); `createSingleFlightCache` (`:216-235`, exported); simulator `RUN_TABLES` (`simulator/cleanup.js:29-45`); label wall (`__tests__/label-wall.test.js:8-97`); `createRng` (`simulator/rng.js:7-25`); integration helpers (`__tests__/helpers/stack.js:6-51`).
- **Risk profile:** `emitRiskEvent` publishes `risk:event` and recalculates (`emit-event.js:120-145`); both `DOMAIN_WEIGHTS` tables lack `payments` (`emit-event.js:7-30`, `risk-profile/index.js:20-33`); ATO-3 writes `risk_events` directly with a deterministic id (`recovery/service.js:425-429`).
- **Business code (not modified):** `payment-processing` stores `cardBin`/`cardLast4` in `payments` (`payment-processing/index.js:90-118`); `buyer-trust` stores `buyerId` in `buyer_checks` (`buyer-trust/index.js:84-110`); buyer ids are `BYR-…` (`shared/synthetic-data/generators.js:73`). `payment-risk-agent.js` is not touched in P1.
- **UI:** Trust & Safety sidebar group (`src/components/Layout.jsx:135-151`); ATO routes (`src/App.jsx:227-232`); `requestJson` / `hasAdminToken` (`src/components/trust-safety/governance/govApi.js:11,26-44`); `adminHeaders` (`src/components/trust-safety/adminToken.js:10-12`).
- **Plan code dry-run (offline, scratch copy outside the repository, nothing committed):** every code block of Tasks 1–12 plus the described edits to existing files was materialised and run: `backend/agents/core/payment-risk`, `backend/services/payments` and `backend/evaluation/payments` = 27 test files / 138 tests green (scoring benchmark p95 well under 50 ms); `npx vite build` succeeds; the ATO, streaming, gateway and evaluation/shared suites show no new failure (the only failures came from directories the scratch copy omitted: `ml-training/model-repository`, `docker-compose.yml`); `npm run payments:calibrate` took about 2 s. The integration file was syntax-checked only (it needs the stack).

```bash
cd /Users/ranakhan/ClaudeCodeTest/fraud-detection-dashboard
git status --short && git branch --show-current && git log --oneline -1     # clean, feature/payments-1, d52bf85
SCRATCH=<controller scratchpad dir>
PSQL="docker exec fraud-detection-dashboard-postgres-1 psql -U fraud_user -d fraud_detection -At"
# 0) PAYMENTS_HASH_KEY (R2, R10): already present (64 hex). Ask the user to confirm it is the intended key.
#    Only if the user wants a new one (or it is absent): append without printing it.
grep -qE '^PAYMENTS_HASH_KEY=[0-9a-fA-F]{64}\s*$' .env && echo 'PAYMENTS_HASH_KEY present (64 hex)' || echo 'PAYMENTS_HASH_KEY absent or malformed'
#    (after explicit user approval, absent case only)  printf 'PAYMENTS_HASH_KEY=%s\n' "$(openssl rand -hex 32)" >> .env
# 1) Snapshots (compared in 13a/13b)
$PSQL -c "select policy_id, data::text from safety_policies order by 1" > "$SCRATCH/pay1-policies-before.txt"
$PSQL -c "select agent_id, data::text from capability_manifests order by 1" > "$SCRATCH/pay1-containment-before.txt"
$PSQL -c "select data from safety_controls where control_id='global'" > "$SCRATCH/pay1-controls-before.txt"
for t in sellers payments buyer_checks transactions cases seller_risk_profiles risk_events auth_events ato_actions; do
  $PSQL -c "select '$t', count(*) from $t"
done > "$SCRATCH/pay1-rowcounts-before.txt"
$PSQL -c "select coalesce(max((data->>'seq')::bigint),0) from safety_audit_log" > "$SCRATCH/pay1-audit-before.txt"
# 2) Baselines (13a reports only NEW failures)
npx vitest run 2>&1 | tail -6 > "$SCRATCH/pay1-vitest-baseline.txt"
# 3) Services and data the plan relies on (read-only; no values printed)
grep -q '^SAFETY_ADMIN_TOKEN=' .env && echo 'admin token set' || echo 'SAFETY_ADMIN_TOKEN missing'
$PSQL -c "select count(*) from sellers"                                                  # >= 20 merchants needed for the live run
$PSQL -c "select count(*) from auth_events where data->'score'->>'band'='high' and data->>'ts' >= to_char(now() - interval '7 days','YYYY-MM-DD\"T\"HH24:MI:SS')"   # ATO linkage source for ato_linked_spend (0 -> pattern skipped)
KAFKA=$(docker ps --format '{{.Names}}' | grep -i kafka | head -1); echo "kafka container: $KAFKA"
docker exec "$KAFKA" bash -lc 'kafka-topics --bootstrap-server localhost:9092 --list 2>/dev/null || /opt/kafka/bin/kafka-topics.sh --bootstrap-server localhost:9092 --list' | grep -c '^payments\.' # 0 expected
```

Expected:
- 30 policy rows; containment and controls recorded; kill switch off.
- The vitest baseline is about 25 failed files / 6 failed tests (ATO-4 end, CLAUDE.md). Record the actual numbers.
- The `payments.*` topic count is 0 (the gateway creates them at its next connect after Task 7).
- Record BASE = `git rev-parse HEAD` in the ledger.

No `.env` change in Task 0 unless the user asks for a new key.

---
### Task 1: Core primitives — keyed hashing (digit-free), PAN guard, vocabulary, bands, import boundary, repository no-PAN scan

**Files:**
- Create: `backend/agents/core/payment-risk/hashing.js`, `pan-guard.js`, `vocabulary.js`, `bands.js`
- Test: `backend/agents/core/payment-risk/__tests__/helpers/luhn.js`, `primitives.test.js`, `import-boundary.test.js`, `no-pan.test.js`

**Interfaces:**
- Consumes: `listSourceFiles`, `findImports`, `resolveImport`, `BACKEND` (`account-security/__tests__/helpers/import-scan.js:6-31`).
- Produces:
  - `hashing.js`: `HASH_KINDS` (`{ card: 'cfp_', address: 'adr_', device: 'dvk_', ip: 'ipk_' }`), `HASH_SECRET_RE`, `KEYED_HASH_RE`, `toLetters(hex) → string`, `createKeyedHasher(secretHex) → { keyId, hash(kind, value) → string | null }` (throws `{ code: 'hash_key_invalid' }`), `normalizeAddress(text) → string`.
  - `pan-guard.js`: `luhnValid(digits) → boolean`, `PAN_RUN_RE`, `findPanLike(value) → string | null` (a key path such as `card.bin`, never the value).
  - `vocabulary.js`: `ISSUER_DECISIONS`, `APPROVAL_CODE`, `DECLINE_CODES`, `FRAUD_DECLINE_CODES`, `THREE_DS_OUTCOMES`, `FAILED_THREE_DS`, `LIABILITY_SHIFT_OUTCOMES`, `RESALE_CLASSES`, `CARD_TYPES`, `NETWORK_TYPES`, `CHANNELS`, `CURRENCY`, `MAX_AMOUNT`.
  - `bands.js`: `BANDS`, `BAND_RANK`, `maxBand(a, b)`, `atLeast(band, min) → boolean`.

- [ ] **Step 1: Write the failing tests**

`backend/agents/core/payment-risk/__tests__/helpers/luhn.js`:

```js
// A Luhn-valid number built at runtime, so no PAN-shaped literal ever appears in a file (the repository scan would flag it).
import { luhnValid } from '../../pan-guard.js';
export function withCheckDigit(body) {
  for (let d = 0; d <= 9; d++) if (luhnValid(`${body}${d}`)) return `${body}${d}`;
  throw new Error('unreachable');
}
```

`backend/agents/core/payment-risk/__tests__/primitives.test.js`:

```js
// Task 1 (rulings 3, 4): keyed hashing in a digit-free alphabet, the PAN guard and the band order.
import { describe, it, expect } from 'vitest';
import { createKeyedHasher, toLetters, normalizeAddress, HASH_KINDS, KEYED_HASH_RE, HASH_SECRET_RE } from '../hashing.js';
import { luhnValid, findPanLike } from '../pan-guard.js';
import { BANDS, BAND_RANK, maxBand, atLeast } from '../bands.js';
import { withCheckDigit } from './helpers/luhn.js';
import { FRAUD_DECLINE_CODES, DECLINE_CODES, LIABILITY_SHIFT_OUTCOMES, THREE_DS_OUTCOMES, FAILED_THREE_DS } from '../vocabulary.js';

const KEY = 'ab'.repeat(32);

describe('createKeyedHasher', () => {
  it('requires exactly 64 hex characters and never echoes the secret', () => {
    for (const bad of [undefined, '', 'ab'.repeat(31), 'zz'.repeat(32), 'ab'.repeat(33)]) {
      let err = null;
      try { createKeyedHasher(bad); } catch (e) { err = e; }
      expect(err?.code).toBe('hash_key_invalid');
      if (bad) expect(String(err.message)).not.toContain(bad);
    }
    expect(HASH_SECRET_RE.test(KEY)).toBe(true);
    expect(() => createKeyedHasher(` ${KEY.toUpperCase()} `)).not.toThrow();
  });
  it('hashes each kind with its prefix, 32 letters a-p, no digit, deterministically', () => {
    const h = createKeyedHasher(KEY);
    for (const [kind, prefix] of Object.entries(HASH_KINDS)) {
      const v = h.hash(kind, '100.72.0.1');
      expect(v.startsWith(prefix)).toBe(true);
      expect(v).toMatch(KEYED_HASH_RE);
      expect(v.slice(4)).toMatch(/^[a-p]{32}$/);
      expect(v).not.toMatch(/\d/);
      expect(h.hash(kind, '100.72.0.1')).toBe(v);
    }
    expect(h.hash('card', 'x')).not.toBe(h.hash('address', 'x').replace('adr_', 'cfp_'));   // kind is part of the input
    expect(createKeyedHasher('cd'.repeat(32)).hash('ip', '100.72.0.1')).not.toBe(h.hash('ip', '100.72.0.1'));
    expect(h.hash('ip', '')).toBeNull();
    expect(h.hash('ip', null)).toBeNull();
    expect(() => h.hash('pan', 'x')).toThrow(/hash_kind_unknown/);
  });
  it('exposes a non-reversible 8-hex key id', () => {
    const h = createKeyedHasher(KEY);
    expect(h.keyId).toMatch(/^[0-9a-f]{8}$/);
    expect(KEY).not.toContain(h.keyId);
    expect(createKeyedHasher(KEY).keyId).toBe(h.keyId);
  });
  it('toLetters maps every hex nibble to a-p; normalizeAddress folds case and space', () => {
    expect(toLetters('0123456789abcdef')).toBe('abcdefghijklmnop');
    expect(normalizeAddress('  12  Main   ST\n')).toBe('12 main st');
  });
});

describe('PAN guard', () => {
  const pan = withCheckDigit('4' + '1'.repeat(14));           // 16 digits, Luhn-valid, built at runtime
  it('luhnValid accepts the built number and rejects a changed digit and short or non-digit input', () => {
    expect(luhnValid(pan)).toBe(true);
    expect(luhnValid(pan.slice(0, -1) + ((Number(pan.slice(-1)) + 1) % 10))).toBe(false);
    expect(luhnValid('123')).toBe(false);
    expect(luhnValid('abcd'.repeat(4))).toBe(false);
  });
  it('flags any run of 13+ digits (spaces or hyphens allowed), anywhere, by key path only', () => {
    const spaced = pan.replace(/(\d{4})(?=\d)/g, '$1 ');
    const dashed = pan.replace(/(\d{4})(?=\d)/g, '$1-');
    expect(findPanLike({ a: { b: `card ${pan}` } })).toBe('a.b');
    expect(findPanLike({ note: spaced })).toBe('note');
    expect(findPanLike({ list: ['ok', dashed] })).toBe('list.1');
    expect(findPanLike({ n: 2e12 })).toBe('n');                                // |n| >= 1e12
    expect(findPanLike({ [`k${'7'.repeat(13)}`]: 1 })).toBe('<key>');           // keys are checked too
    expect(findPanLike({ x: '1'.repeat(13) })).toBe('x');                     // not Luhn-checked: any 13-digit run
    const found = findPanLike({ secret: pan });
    expect(found).not.toContain(pan);
  });
  it('passes ISO timestamps, 6-digit BINs, last 4, amounts, 12-digit runs and digit-free hashes', () => {
    expect(findPanLike({ ts: '2026-12-16T12:00:00.000Z', bin: '990001', last4: '1234', amount: { value: 49.99 }, id: 'CHK-ABCDEFGH-000123', n: '1'.repeat(12), fp: 'cfp_' + 'a'.repeat(32) })).toBeNull();
  });
});

describe('bands and vocabulary', () => {
  it('orders low < grey < high < critical', () => {
    expect(BANDS).toEqual(['low', 'grey', 'high', 'critical']);
    expect(BAND_RANK.critical).toBeGreaterThan(BAND_RANK.high);
    expect(maxBand('grey', 'high')).toBe('high');
    expect(maxBand('critical', 'low')).toBe('critical');
    expect(atLeast('high', 'high')).toBe(true);
    expect(atLeast('grey', 'high')).toBe(false);
  });
  it('fraud decline codes are decline codes; liability shift needs an authenticated 3-D Secure outcome', () => {
    for (const c of FRAUD_DECLINE_CODES) expect(DECLINE_CODES).toContain(c);
    for (const o of [...LIABILITY_SHIFT_OUTCOMES, ...FAILED_THREE_DS]) expect(THREE_DS_OUTCOMES).toContain(o);
    expect(LIABILITY_SHIFT_OUTCOMES).toEqual(['frictionless', 'challenge_passed']);
  });
});
```

`backend/agents/core/payment-risk/__tests__/import-boundary.test.js`:

```js
// R3 / ruling 2: the payment-risk core is domain-neutral and separable.
import { describe, it, expect } from 'vitest';
import path from 'path';
import { readFileSync, writeFileSync, mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import { BACKEND, listSourceFiles, findImports, resolveImport } from '../../account-security/__tests__/helpers/import-scan.js';

const CORE = path.join(BACKEND, 'agents/core/payment-risk');
const ALLOWED = new Set(['fields.js', 'stats.js', 'event-schema.js'].map(f => path.join(BACKEND, 'agents/core/account-security', f)));
const under = (p, dir) => p === dir || p.startsWith(dir + path.sep);
const outside = (files) => files.flatMap(f => findImports(readFileSync(f, 'utf8'))
  .map(spec => ({ f, spec, to: resolveImport(f, spec) }))
  .filter(x => x.to && !under(x.to, CORE) && !ALLOWED.has(x.to))
  .map(x => `${path.relative(BACKEND, x.f)} -> ${x.spec}`));
const DOMAIN_WORDS = /buyer|seller|marketplace/i;

describe('payment-risk import boundary', () => {
  it('scans real files (not vacuous)', () => {
    expect(listSourceFiles(CORE).length).toBeGreaterThanOrEqual(4);
  });
  it('imports only Node built-ins, its own files and account-security fields/stats/event-schema', () => {
    expect(outside(listSourceFiles(CORE))).toEqual([]);
  });
  it('the check catches a services/ import and passes an allowed helper (self-test)', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'payscan-'));
    const f = path.join(dir, 'x.js');
    writeFileSync(f, `import a from '${path.relative(dir, path.join(BACKEND, 'services/payments/x.js'))}';`);
    expect(findImports(readFileSync(f, 'utf8')).map(s => resolveImport(f, s)).some(to => to && !ALLOWED.has(to))).toBe(true);
    expect(ALLOWED.has(path.join(BACKEND, 'agents/core/account-security/fields.js'))).toBe(true);
  });
  it('never names buyers, sellers or the marketplace (.js and .json)', () => {
    const named = listSourceFiles(CORE).filter(f => DOMAIN_WORDS.test(readFileSync(f, 'utf8'))).map(f => path.relative(BACKEND, f));
    expect(named).toEqual([]);
    expect(DOMAIN_WORDS.test('const Seller = 1')).toBe(true);   // the predicate is not vacuous
  });
});
```

`backend/agents/core/payment-risk/__tests__/no-pan.test.js`:

```js
// R2 / ruling 3: no 13-19 digit Luhn-valid string in any file this phase adds (code, tests, fixtures, configs, reports).
import { describe, it, expect } from 'vitest';
import path from 'path';
import { existsSync, readdirSync, readFileSync, statSync } from 'fs';
import { BACKEND } from '../../account-security/__tests__/helpers/import-scan.js';
import { luhnValid, PAN_RUN_RE } from '../pan-guard.js';
import { withCheckDigit } from './helpers/luhn.js';

const ROOT = path.resolve(BACKEND, '..');
const SCOPE = [
  'backend/agents/core/payment-risk', 'backend/services/payments', 'backend/evaluation/payments',
  'src/components/payments', 'src/pages/payments',
  'backend/shared/common/migrations/026-payments-checkout.js', 'backend/shared/common/migrations/026-payments-checkout.pg.sql'
].map(p => path.join(ROOT, p));
const EXT = /\.(m?js|jsx|json|sql|md)$/;

function walk(p, out = []) {
  if (!existsSync(p)) return out;
  if (statSync(p).isFile()) { if (EXT.test(p)) out.push(p); return out; }
  for (const name of readdirSync(p)) if (name !== 'node_modules') walk(path.join(p, name), out);
  return out;
}
export function luhnRuns(text) {
  const hits = [];
  for (const m of String(text).matchAll(PAN_RUN_RE)) {
    const digits = m[0].replace(/[ -]/g, '');
    if (digits.length >= 13 && digits.length <= 19 && luhnValid(digits)) hits.push(digits.length);
  }
  return hits;
}

describe('no PAN in the payments code base', () => {
  it('the scanner finds a Luhn-valid run, spaced or not, and ignores timestamps and short runs (self-test)', () => {
    const pan = withCheckDigit('5' + '3'.repeat(14));
    expect(luhnRuns(`const x = '${pan}';`)).toEqual([16]);
    expect(luhnRuns(pan.replace(/(\d{4})(?=\d)/g, '$1 '))).toEqual([16]);
    expect(luhnRuns("ts: '2026-12-16T12:00:00.000Z', bin: '990001'")).toEqual([]);
  });
  it('every in-scope file is clean', () => {
    const files = SCOPE.flatMap(p => walk(p));
    expect(files.length).toBeGreaterThan(3);
    const bad = files.filter(f => luhnRuns(readFileSync(f, 'utf8')).length).map(f => path.relative(ROOT, f));
    expect(bad).toEqual([]);
  });
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npx vitest run backend/agents/core/payment-risk`
Expected: FAIL (`Cannot find module '../hashing.js'`).

- [ ] **Step 3: Implement**

`backend/agents/core/payment-risk/hashing.js`:

```js
// backend/agents/core/payment-risk/hashing.js
/** Keyed hashes for card fingerprints, addresses, devices and IPs (plan P1 rulings 3, 4). HMAC-SHA256 under a 64-hex
 *  secret, truncated to 128 bits and written in a DIGIT-FREE alphabet (hex nibble 0-f -> letters a-p), so no stored or
 *  emitted identifier can ever contain a card-number-shaped digit run. A plain hash of an IP or a short value is
 *  reversible by enumeration; a keyed one is not. The secret is required: there is no fallback. Domain-neutral; defined
 *  once (F5). */
import { createHmac } from 'crypto';

export const HASH_KINDS = Object.freeze({ card: 'cfp_', address: 'adr_', device: 'dvk_', ip: 'ipk_' });
export const HASH_SECRET_RE = /^[0-9a-fA-F]{64}$/;
export const KEYED_HASH_RE = /^(cfp|adr|dvk|ipk)_[a-p]{32}$/;
const LETTERS = 'abcdefghijklmnop';

export const toLetters = (hex) => String(hex).toLowerCase().replace(/[0-9a-f]/g, (c) => LETTERS[parseInt(c, 16)]);

export function createKeyedHasher(secretHex) {
  const s = String(secretHex ?? '').trim();
  if (!HASH_SECRET_RE.test(s)) throw Object.assign(new Error('hash_key_invalid: a 64-hex secret is required'), { code: 'hash_key_invalid' });
  const key = Buffer.from(s, 'hex');
  const keyId = createHmac('sha256', key).update('key-id').digest('hex').slice(0, 8);
  return Object.freeze({
    keyId,
    hash(kind, value) {
      const prefix = HASH_KINDS[kind];
      if (!prefix) throw Object.assign(new Error('hash_kind_unknown'), { code: 'hash_kind_unknown' });
      if (value === null || value === undefined || value === '') return null;
      return prefix + toLetters(createHmac('sha256', key).update(`${kind}:${value}`).digest('hex').slice(0, 32));
    }
  });
}

/** The one address normalisation (the hash input): Unicode-folded, lower case, single spaces, trimmed. */
export const normalizeAddress = (text) => String(text ?? '').normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
```

`backend/agents/core/payment-risk/pan-guard.js`:

```js
// backend/agents/core/payment-risk/pan-guard.js
/** No PAN anywhere (plan P1 ruling 3). findPanLike rejects any value that carries a run of 13 or more digits (single
 *  spaces or hyphens between digits allowed) in a string or an object key, or a number whose magnitude is >= 1e12. It
 *  is deliberately stricter than Luhn: no legitimate checkout field holds such a run. It returns the KEY PATH of the
 *  first offending field ('<key>' for a key), never the value. luhnValid serves the repository scan. */
export const PAN_RUN_RE = /\d(?:[ -]?\d){12,}/g;
const MAX_DEPTH = 8;

export function luhnValid(digits) {
  if (!/^\d{13,19}$/.test(String(digits))) return false;
  let sum = 0;
  let dbl = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = digits.charCodeAt(i) - 48;
    if (dbl) { d *= 2; if (d > 9) d -= 9; }
    sum += d;
    dbl = !dbl;
  }
  return sum % 10 === 0;
}

const hasRun = (s) => { PAN_RUN_RE.lastIndex = 0; const hit = PAN_RUN_RE.test(s); PAN_RUN_RE.lastIndex = 0; return hit; };

export function findPanLike(value, path = '', depth = 0) {
  if (typeof value === 'string') return hasRun(value) ? (path || '<value>') : null;
  if (typeof value === 'number') return Number.isFinite(value) && Math.abs(value) >= 1e12 ? (path || '<value>') : null;
  if (!value || typeof value !== 'object' || depth > MAX_DEPTH) return null;
  const entries = Array.isArray(value) ? value.map((v, i) => [String(i), v]) : Object.entries(value);
  for (const [k, v] of entries) {
    if (!Array.isArray(value) && hasRun(k)) return '<key>';
    const hit = findPanLike(v, path ? `${path}.${k}` : k, depth + 1);
    if (hit) return hit;
  }
  return null;
}
```

`backend/agents/core/payment-risk/vocabulary.js`:

```js
// backend/agents/core/payment-risk/vocabulary.js — the checkout, issuer and 3-D Secure vocabulary (defined once, F5).
// Response codes follow the common two-character authorisation codes; in this repository they come from the issuer
// SIMULATOR only (no network connects to a processor).
export const ISSUER_DECISIONS = Object.freeze(['approved', 'declined', 'not_authorized']);   // not_authorized: 3-D Secure failed or abandoned, no authorisation sent
export const APPROVAL_CODE = '00';
export const DECLINE_CODES = Object.freeze(['05', '14', '41', '43', '51', '54', '59', '65', 'N7']);
/** Codes that say something about the card or its holder (invalid, lost, stolen, expired, suspected fraud, CVV), as
 *  opposed to funds / generic declines (05, 51, 65). The velocity-of-declines features count only these. */
export const FRAUD_DECLINE_CODES = Object.freeze(['14', '41', '43', '54', '59', 'N7']);
export const THREE_DS_OUTCOMES = Object.freeze(['not_attempted', 'frictionless', 'challenge_passed', 'challenge_failed', 'abandoned']);
export const FAILED_THREE_DS = Object.freeze(['challenge_failed', 'abandoned']);
/** Liability shifts to the issuer when the cardholder was authenticated (simplified network rule, simulated). */
export const LIABILITY_SHIFT_OUTCOMES = Object.freeze(['frictionless', 'challenge_passed']);
export const RESALE_CLASSES = Object.freeze(['low', 'medium', 'high', 'digital']);
export const CARD_TYPES = Object.freeze(['credit', 'debit', 'prepaid']);
export const NETWORK_TYPES = Object.freeze(['residential', 'mobile', 'vpn', 'hosting', 'tor']);
export const CHANNELS = Object.freeze(['web', 'app']);
export const CURRENCY = 'USD';
export const MAX_AMOUNT = 50000;
```

`backend/agents/core/payment-risk/bands.js`:

```js
// backend/agents/core/payment-risk/bands.js — checkout bands in ascending severity (exported once; loads no config, so
// open routes can import it without the weights).
export const BANDS = Object.freeze(['low', 'grey', 'high', 'critical']);
export const BAND_RANK = Object.freeze({ low: 0, grey: 1, high: 2, critical: 3 });
export const maxBand = (a, b) => (BAND_RANK[a] >= BAND_RANK[b] ? a : b);
export const atLeast = (band, min) => BAND_RANK[band] >= BAND_RANK[min];
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npx vitest run backend/agents/core/payment-risk backend/agents/core/account-security/__tests__/import-boundary.test.js`
Expected: PASS (the account-security boundary test is unaffected).

- [ ] **Step 5: Commit**

```bash
git add backend/agents/core/payment-risk
git commit -m "feat(payments): payment-risk core primitives (digit-free keyed hashing, PAN guard, vocabulary, bands, boundary and no-PAN tests)

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 2: Core scoring — `features.json` (`pay-features-v1`), feature maths, `gatherInputs`, versioned weights with bands and floors, `scoreCheckout`, p95 benchmark

**Files:**
- Create: `backend/agents/core/payment-risk/features.json`, `features.js`, `context.js`, `scorer.js`, `score-event.js`, `weights/pay-weights-v0.json`
- Test: `backend/agents/core/payment-risk/__tests__/helpers/memory-history.js`, `features.test.js`, `scorer.test.js`, `score-benchmark.test.js`

**Interfaces:**
- Consumes: `BAND_RANK`, `maxBand` (Task 1); vocabulary lists (Task 1); `percentiles` (`account-security/stats.js:3-8`).
- Produces:
  - `features.js`: `FEATURES_VERSION`, `FEATURE_DEFS`, `FEATURE_IDS`, `WINDOWS`, `HISTORY_LOOKBACK`, `HISTORY_CAP`, `PARAMS`, `ROUNDING`, `ramp`, `invRamp`, `applyTransform(t, raw)`, `computeFeatures(event, inputs) → { raw, signal }`.
  - `context.js`: `HISTORY_KEYS`, `historyKeyOf(event, by)`, `gatherInputs(event, history, { transient, cap }) → inputs` where `inputs = { byCard, byDevice, byIp, byBin, byShipping, byAccount, linkage: { linked } | null, truncated: string[], unavailable: string[] }`.
  - The **history interface** (implemented by `services/payments/history.js` in Task 5 and by the test helper): `listPrior({ by, key, sinceIso, untilIso, cap }) → { rows, truncated }` with `by ∈ HISTORY_KEYS` and rows ascending by `ts`, shape `{ ts, checkoutId, accountId, cardFingerprint, deviceKey, ipKey, bin, shippingHash, amount, issuer: { eventId, ts, decision, responseCode, threeDS, liabilityShift } | null }`; optional `linkage({ ip, ts }) → { linked: boolean } | null`.
  - `scorer.js`: `validateWeights(w)`, `bandFor(value, bands)`, `scoreFeatures({ raw, signal }, weights) → { value, band, floors, factors }`.
  - `score-event.js`: `scoreCheckout({ event, history, transient, weights, now, onFeatures, onInputs }) → { value, band, floors, factors, weightsVersion, featuresVersion, bands, inputsUnavailable, truncated, computedMs, raw, signal }`.
  - The **normalized checkout event** the core scores (produced by `normalizeCheckoutEvent`, Task 4, plus the wiring's enrichment, Task 6): `{ eventId, checkoutId, ts, runId, simulated, accountId, account: { createdAt, country }, merchantId, card: { token, fingerprint, bin, last4 }, cardInfo: { brand, type, country }, deviceKey, ipKey, network: { ipCountry, networkType }, billing: { hash, country }, shipping: { hash, country }, amount, currency, items: { count, resaleClass }, channel }`.

- [ ] **Step 1: Write the failing tests**

`backend/agents/core/payment-risk/__tests__/helpers/memory-history.js`:

```js
// An in-memory implementation of the payment-risk history interface (tests only).
const FIELD = { card: 'cardFingerprint', device: 'deviceKey', ip: 'ipKey', bin: 'bin', shipping: 'shippingHash', account: 'accountId' };

export class MemoryCheckoutHistory {
  constructor({ rows = [], linked = [], linkageDown = false } = {}) {
    this.rows = [...rows];
    this.linked = new Set(linked);
    this.linkageDown = linkageDown;
    this.calls = [];
  }
  add(row) { this.rows.push(row); }
  async listPrior({ by, key, sinceIso, untilIso, cap }) {
    this.calls.push({ by, key, sinceIso, untilIso, cap });
    const f = FIELD[by];
    const all = this.rows.filter(r => r[f] === key && r.ts >= sinceIso && r.ts < untilIso).sort((a, b) => a.ts.localeCompare(b.ts));
    return { rows: all.slice(-cap), truncated: all.length > cap };
  }
  async linkage({ ip }) { return this.linkageDown ? null : { linked: this.linked.has(ip) }; }
}
```

`backend/agents/core/payment-risk/__tests__/features.test.js`:

```js
// Task 2 (ruling 8): the single feature definition and its maths.
import { describe, it, expect } from 'vitest';
import { FEATURE_DEFS, FEATURE_IDS, FEATURES_VERSION, PARAMS, HISTORY_LOOKBACK, ramp, invRamp, applyTransform, computeFeatures } from '../features.js';
import { gatherInputs, HISTORY_KEYS } from '../context.js';
import { FRAUD_DECLINE_CODES, FAILED_THREE_DS, CARD_TYPES, RESALE_CLASSES, NETWORK_TYPES } from '../vocabulary.js';
import { MemoryCheckoutHistory } from './helpers/memory-history.js';

const T = '2026-12-10T12:00:00.000Z';
const at = (minutesBefore) => new Date(Date.parse(T) - minutesBefore * 60e3).toISOString();
const evt = (over = {}) => ({
  eventId: 'PCE-X-000100', checkoutId: 'CHK-X-000100', ts: T, runId: 'PCAL-1', simulated: true, accountId: 'ACC-1',
  account: { createdAt: '2026-01-01T00:00:00.000Z', country: 'US' }, merchantId: 'M-1',
  card: { token: 'ctok_' + 'a'.repeat(24), fingerprint: 'cfp_' + 'a'.repeat(32), bin: '990001', last4: '1234' },
  cardInfo: { brand: 'visa', type: 'credit', country: 'US' }, deviceKey: 'dvk_' + 'a'.repeat(32), ipKey: 'ipk_' + 'a'.repeat(32),
  network: { ipCountry: 'US', networkType: 'residential' }, billing: { hash: 'adr_' + 'a'.repeat(32), country: 'US' },
  shipping: { hash: 'adr_' + 'a'.repeat(32), country: 'US' }, amount: 40, currency: 'USD', items: { count: 1, resaleClass: 'low' }, channel: 'web', ...over
});
const row = (over) => ({ ts: at(30), checkoutId: 'CHK-X-0', accountId: 'ACC-1', cardFingerprint: 'cfp_' + 'a'.repeat(32), deviceKey: 'dvk_' + 'a'.repeat(32), ipKey: 'ipk_' + 'a'.repeat(32), bin: '990001', shippingHash: 'adr_' + 'a'.repeat(32), amount: 40, issuer: null, ...over });
const fp = (i) => 'cfp_' + String.fromCharCode(98 + (i % 15)).repeat(32);

describe('features.json (pay-features-v1)', () => {
  it('declares 19 unique features with known transforms and the shared vocabulary', () => {
    expect(FEATURES_VERSION).toBe('pay-features-v1');
    expect(FEATURE_IDS).toHaveLength(19);
    expect(new Set(FEATURE_IDS).size).toBe(19);
    for (const d of FEATURE_DEFS) expect(['identity', 'ramp', 'inv_ramp', 'lookup']).toContain(d.transform.kind);
    expect(PARAMS.fraudDeclineCodes).toEqual([...FRAUD_DECLINE_CODES]);
    expect(PARAMS.failedThreeDs).toEqual([...FAILED_THREE_DS]);
    const lookup = (id) => Object.keys(FEATURE_DEFS.find(d => d.id === id).transform.map).sort();
    expect(lookup('card_type')).toEqual([...CARD_TYPES].sort());
    expect(lookup('resale_class')).toEqual([...RESALE_CLASSES].sort());
    expect(lookup('network_risk')).toEqual([...NETWORK_TYPES].sort());
    expect(Object.keys(HISTORY_LOOKBACK).sort()).toEqual([...HISTORY_KEYS].sort());
  });
  it('ramp and invRamp clamp at both ends; lookup misses fall back to the default', () => {
    expect([ramp(1, 2, 6), ramp(4, 2, 6), ramp(9, 2, 6)]).toEqual([0, 0.5, 1]);
    expect([invRamp(0, 1, 30), invRamp(30, 1, 30)]).toEqual([1, 0]);
    expect(applyTransform({ kind: 'lookup', map: { a: 1 }, default: null }, 'b')).toBeNull();
    expect(applyTransform({ kind: 'ramp', from: 0, to: 1 }, null)).toBeNull();
  });
});

describe('computeFeatures', () => {
  it('a card-testing burst: many cards on one device and IP, small amounts, fraud declines before the event', async () => {
    const h = new MemoryCheckoutHistory();
    for (let i = 0; i < 7; i++) h.add(row({ ts: at(10 + i), cardFingerprint: fp(i), amount: 1.5, accountId: 'ACC-9', issuer: { eventId: `I${i}`, ts: at(9 + i), decision: 'declined', responseCode: '14', threeDS: 'not_attempted', liabilityShift: false } }));
    h.add(row({ ts: at(5), cardFingerprint: fp(8), amount: 2, issuer: { eventId: 'late', ts: at(-1), decision: 'declined', responseCode: '14', threeDS: 'not_attempted', liabilityShift: false } }));   // issuer after the event: ignored
    const e = evt({ amount: 2, items: { count: 1, resaleClass: 'digital' } });
    const inputs = await gatherInputs(e, h, { transient: { ip: '100.72.0.9' } });
    const { raw, signal } = computeFeatures(e, inputs);
    expect(raw.device_cards_h24).toBe(9);          // 8 earlier distinct cards (fp 0-6 and fp 8) + this card
    expect(signal.device_cards_h24).toBe(1);
    expect(raw.small_device_h1).toBe(9);           // 8 earlier small + this small one
    expect(raw.declines_device_h24).toBe(7);       // the late issuer result does not count
    expect(raw.ip_cards_h1).toBe(9);
    expect(raw.bin_small_m15).toBe(8);             // earlier small rows within 15 min (at(10)..at(14), at(5)) + this one
    expect(raw.resale_class).toBe('digital');
    expect(raw.ato_linked_ip).toBe(0);
  });
  it('rows outside a window or at/after the event never count; missing keys give null', async () => {
    const h = new MemoryCheckoutHistory({ rows: [row({ ts: at(61) }), row({ ts: T }), row({ ts: at(-5) })] });
    const e = evt();
    const { raw } = computeFeatures(e, await gatherInputs(e, h));
    expect(raw.card_velocity_h1).toBe(0);
    const noKeys = evt({ deviceKey: null, ipKey: null });
    const r2 = computeFeatures(noKeys, await gatherInputs(noKeys, h)).raw;
    expect([r2.device_cards_h24, r2.small_device_h1, r2.declines_device_h24, r2.ip_cards_h1, r2.ato_linked_ip]).toEqual([null, null, null, null, null]);
  });
  it('addresses, account age, history, baseline, country mismatch and linkage', async () => {
    const approved = (m, amount) => row({ ts: at(m), amount, issuer: { eventId: `A${m}`, ts: at(m - 1), decision: 'approved', responseCode: '00', threeDS: 'frictionless', liabilityShift: true } });
    const h = new MemoryCheckoutHistory({ rows: [approved(3000, 40), approved(2000, 60)], linked: ['198.19.0.7'] });
    let e = evt({ shipping: { hash: 'adr_' + 'b'.repeat(32), country: 'DE' }, account: { createdAt: at(60 * 24 * 2), country: 'US' }, network: { ipCountry: 'DE', networkType: 'vpn' } });
    let r = computeFeatures(e, await gatherInputs(e, h, { transient: { ip: '198.19.0.7' } })).raw;
    expect(r.ship_bill_mismatch).toBe('cross_border');
    expect(r.account_age_days).toBe(2);
    expect(r.account_history_d90).toBe(2);
    expect(r.amount_vs_baseline).toBeNull();       // 2 priors < baselineMinPriors (3)
    expect(r.bin_ip_country).toBe('mismatch');
    expect(r.ato_linked_ip).toBe(1);
    h.add(approved(1000, 50));
    e = evt({ amount: 250, shipping: { hash: 'adr_' + 'b'.repeat(32), country: 'US' } });
    r = computeFeatures(e, await gatherInputs(e, h, { transient: { ip: '100.72.0.1' } })).raw;
    expect(r.ship_bill_mismatch).toBe('same_country');
    expect(r.amount_vs_baseline).toBe(5);          // 250 / median(40, 50, 60)
    expect(r.ato_linked_ip).toBe(0);
  });
  it('linkage unavailable -> null feature and an unavailable marker; truncation is recorded', async () => {
    const h = new MemoryCheckoutHistory({ linkageDown: true, rows: Array.from({ length: 3 }, (_, i) => row({ ts: at(5 + i) })) });
    const e = evt();
    const inputs = await gatherInputs(e, h, { transient: { ip: '100.72.0.1' }, cap: 2 });
    expect(inputs.unavailable).toEqual(['ato_linkage']);
    expect(inputs.truncated).toContain('card');
    expect(computeFeatures(e, inputs).raw.ato_linked_ip).toBeNull();
  });
  it('gatherInputs bounds every history read by the lookback window ending at the event ts', async () => {
    const h = new MemoryCheckoutHistory();
    await gatherInputs(evt(), h);
    expect(h.calls.map(c => c.by).sort()).toEqual([...HISTORY_KEYS].sort());
    for (const c of h.calls) { expect(c.untilIso).toBe(T); expect(c.sinceIso < T).toBe(true); }
  });
});
```

`backend/agents/core/payment-risk/__tests__/scorer.test.js`:

```js
// Task 2 (rulings 10, 11): versioned weights, bands, raise-only floors.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { validateWeights, bandFor, scoreFeatures } from '../scorer.js';
import { FEATURE_IDS } from '../features.js';

const V0 = JSON.parse(readFileSync(new URL('../weights/pay-weights-v0.json', import.meta.url), 'utf8'));
const zero = () => Object.fromEntries(FEATURE_IDS.map(id => [id, null]));

describe('weights', () => {
  it('v0 validates and names every feature', () => {
    expect(validateWeights(V0).version).toBe('pay-weights-v0');
    expect(Object.keys(V0.weights).sort()).toEqual([...FEATURE_IDS].sort());
  });
  it('rejects unknown or missing features, negative weights, unordered bands, bad floors and another features version', () => {
    const w = () => structuredClone(V0);
    const bad = [
      (x) => { x.weights.pan = 1; }, (x) => { delete x.weights.card_type; }, (x) => { x.weights.card_type = -1; },
      (x) => { x.bands = { greyFrom: 60, highFrom: 30, criticalFrom: 85 }; }, (x) => { x.bands.criticalFrom = 101; },
      (x) => { x.floors = [{ feature: 'card_type', rawGte: 1, band: 'low' }]; }, (x) => { x.floors = [{ feature: 'nope', rawGte: 1, band: 'high' }]; },
      (x) => { x.featuresVersion = 'pay-features-v0'; }, (x) => { x.version = ''; }
    ];
    for (const mutate of bad) { const x = w(); mutate(x); expect(() => validateWeights(x)).toThrow(); }
  });
});

describe('scoreFeatures', () => {
  const W = { version: 't', featuresVersion: 'pay-features-v1', bands: { greyFrom: 30, highFrom: 60, criticalFrom: 85 }, weights: Object.fromEntries(FEATURE_IDS.map(id => [id, 10])), floors: [{ feature: 'device_cards_h24', rawGte: 6, band: 'high' }] };
  it('bands by thresholds', () => {
    expect([0, 29, 30, 59, 60, 84, 85, 100].map(v => bandFor(v, W.bands))).toEqual(['low', 'low', 'grey', 'grey', 'high', 'high', 'critical', 'critical']);
  });
  it('sums weight x signal, rounds half up, caps at 100 and keeps the top 8 factors sorted', () => {
    const signal = zero(); const raw = zero();
    for (const id of FEATURE_IDS) { signal[id] = 1; raw[id] = 1; }
    const s = scoreFeatures({ raw, signal }, W);
    expect(s.value).toBe(100);
    expect(s.factors).toHaveLength(8);
    const one = zero(); one.card_type = 0.25;
    expect(scoreFeatures({ raw: zero(), signal: one }, W).value).toBe(3);    // 2.5 -> 3 (half up)
  });
  it('a floor raises the band and never lowers it', () => {
    const raw = zero(); raw.device_cards_h24 = 6;
    const low = scoreFeatures({ raw, signal: zero() }, W);
    expect(low).toMatchObject({ value: 0, band: 'high', floors: ['floor:device_cards_h24:high'] });
    const signal = zero(); for (const id of FEATURE_IDS) signal[id] = 1;
    expect(scoreFeatures({ raw, signal }, W).band).toBe('critical');
  });
});
```

`backend/agents/core/payment-risk/__tests__/score-benchmark.test.js`:

```js
// R3 / ruling 11: deterministic per-checkout scoring, p95 < 50 ms over 2,000 checkouts on an in-memory history.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { MemoryCheckoutHistory } from './helpers/memory-history.js';
import { scoreCheckout } from '../score-event.js';
import { percentiles } from '../../account-security/stats.js';

const V0 = JSON.parse(readFileSync(new URL('../weights/pay-weights-v0.json', import.meta.url), 'utf8'));
const T0 = Date.parse('2026-11-20T00:00:00.000Z');
const iso = (ms) => new Date(ms).toISOString();
const L = (n, len) => String.fromCharCode(97 + (n % 16)).repeat(len);

function event(i) {
  const a = i % 200;
  const burst = i % 25 === 0;   // every 25th checkout comes from one shared device with a new card (card-testing shape)
  return {
    eventId: `PCE-B-${i}`, checkoutId: `CHK-B-${i}`, ts: iso(T0 + 20 * 86400e3 + i * 1000), runId: 'BENCH', simulated: true, accountId: `ACC-${a}`,
    account: { createdAt: iso(T0 - 400 * 86400e3), country: 'US' }, merchantId: 'M-1',
    card: { token: 'ctok_' + L(a, 24), fingerprint: burst ? `cfp_${L(i, 30)}${L(i >> 4, 2)}` : 'cfp_' + L(a, 32), bin: '990001', last4: '1234' },
    cardInfo: { brand: 'visa', type: 'credit', country: 'US' }, deviceKey: burst ? 'dvk_' + 'p'.repeat(32) : 'dvk_' + L(a, 32), ipKey: 'ipk_' + L(a, 32),
    network: { ipCountry: 'US', networkType: burst ? 'hosting' : 'residential' }, billing: { hash: 'adr_' + L(a, 32), country: 'US' }, shipping: { hash: 'adr_' + L(a, 32), country: 'US' },
    amount: burst ? 1.5 : 40, currency: 'USD', items: { count: 1, resaleClass: burst ? 'digital' : 'low' }, channel: 'web'
  };
}

describe('scoreCheckout benchmark (in-memory history)', () => {
  it('scores 2,000 checkouts with p95 < 50 ms, deterministically, across bands', async () => {
    const history = new MemoryCheckoutHistory();
    for (let i = 0; i < 4000; i++) history.add({ ts: iso(T0 + i * 400e3), checkoutId: `H${i}`, accountId: `ACC-${i % 200}`, cardFingerprint: 'cfp_' + L(i % 200, 32), deviceKey: 'dvk_' + L(i % 200, 32), ipKey: 'ipk_' + L(i % 200, 32), bin: '990001', shippingHash: 'adr_' + L(i % 200, 32), amount: 40, issuer: { eventId: `HI${i}`, ts: iso(T0 + i * 400e3 + 2000), decision: 'approved', responseCode: '00', threeDS: 'not_attempted', liabilityShift: false } });
    const times = []; const bands = new Set(); const first = []; const second = [];
    for (let i = 0; i < 2000; i++) {
      const e = event(i);
      const s = await scoreCheckout({ event: e, history, transient: { ip: '100.72.0.1' }, weights: V0 });
      times.push(s.computedMs); bands.add(s.band); first.push(s.value);
      second.push((await scoreCheckout({ event: e, history, transient: { ip: '100.72.0.1' }, weights: V0 })).value);
      expect(s).toMatchObject({ weightsVersion: 'pay-weights-v0', featuresVersion: 'pay-features-v1' });
      history.add({ ts: e.ts, checkoutId: e.checkoutId, accountId: e.accountId, cardFingerprint: e.card.fingerprint, deviceKey: e.deviceKey, ipKey: e.ipKey, bin: e.card.bin, shippingHash: e.shipping.hash, amount: e.amount, issuer: null });
    }
    const p = percentiles(times);
    console.log(`[payments-benchmark] scoreCheckout p50 ${p.p50} ms, p95 ${p.p95} ms over ${p.samples} checkouts`);
    expect(p.samples).toBe(2000);
    expect(p.p95).toBeLessThan(50);
    expect(second).toEqual(first);
    expect(bands.has('low')).toBe(true);
    expect([...bands].some(b => b === 'high' || b === 'critical')).toBe(true);   // the shared-device bursts reach the floor
  });
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npx vitest run backend/agents/core/payment-risk`
Expected: FAIL (`Cannot find module '../features.js'`).

- [ ] **Step 3: Implement**

`backend/agents/core/payment-risk/features.json`:

```json
{
  "version": "pay-features-v1",
  "description": "Checkout risk features for per-checkout scoring. One definition for the Node scorer and a later Python trainer (parity test in P4). Times are UTC ISO-8601. A window is seconds and ends at the checkout ts (exclusive); history rows are earlier checkouts sharing the key. An issuer result of an earlier checkout counts only when its own ts is before the checkout ts. Distinct counts include the checkout's own value. The score is the weighted sum of signals, rounded half up and capped at 100. A non-finite raw value counts as missing (null).",
  "rounding": "half_up",
  "windows": { "m15": 900, "h1": 3600, "h24": 86400, "d7": 604800, "d30": 2592000, "d90": 7776000 },
  "historyLookback": { "card": "d7", "device": "h24", "ip": "h1", "bin": "m15", "shipping": "d30", "account": "d90" },
  "historyCap": 500,
  "params": { "smallAmount": 5, "fraudDeclineCodes": ["14", "41", "43", "54", "59", "N7"], "failedThreeDs": ["challenge_failed", "abandoned"], "baselineMinPriors": 3 },
  "features": [
    { "id": "card_velocity_h1", "raw": "earlier checkouts with the same card fingerprint in h1; null without a fingerprint", "transform": { "kind": "ramp", "from": 1, "to": 6 } },
    { "id": "card_devices_d7", "raw": "distinct device keys among earlier checkouts of the card in d7, plus this checkout's device; null without a fingerprint", "transform": { "kind": "ramp", "from": 1, "to": 4 } },
    { "id": "device_cards_h24", "raw": "distinct card fingerprints among earlier checkouts from the device key in h24, plus this card; null without a device key", "transform": { "kind": "ramp", "from": 2, "to": 8 } },
    { "id": "ip_cards_h1", "raw": "distinct card fingerprints among earlier checkouts from the IP key in h1, plus this card; null without an IP key", "transform": { "kind": "ramp", "from": 2, "to": 10 } },
    { "id": "bin_small_m15", "raw": "earlier checkouts in the BIN in m15 with amount <= params.smallAmount, plus 1 when this amount is small; null without a BIN", "transform": { "kind": "ramp", "from": 2, "to": 15 } },
    { "id": "small_device_h1", "raw": "earlier checkouts from the device key in h1 with amount <= params.smallAmount, plus 1 when this amount is small; null without a device key", "transform": { "kind": "ramp", "from": 2, "to": 8 } },
    { "id": "declines_device_h24", "raw": "earlier checkouts from the device key in h24 whose issuer result (ts before the checkout) is a decline with a code in params.fraudDeclineCodes; null without a device key", "transform": { "kind": "ramp", "from": 0, "to": 4 } },
    { "id": "declines_card_h24", "raw": "as declines_device_h24 for the card fingerprint; null without a fingerprint", "transform": { "kind": "ramp", "from": 0, "to": 3 } },
    { "id": "three_ds_failed_card_d7", "raw": "earlier checkouts of the card in d7 whose issuer result (ts before the checkout) has a 3-D Secure outcome in params.failedThreeDs; null without a fingerprint", "transform": { "kind": "ramp", "from": 0, "to": 2 } },
    { "id": "ship_bill_mismatch", "raw": "'none' when the billing and shipping hashes are equal, 'same_country' when they differ within one country, 'cross_border' otherwise; null when either hash is missing (addresses are keyed hashes plus country, so a distance is country level only)", "transform": { "kind": "lookup", "map": { "none": 0, "same_country": 0.3, "cross_border": 1 }, "default": null } },
    { "id": "ship_accounts_d30", "raw": "distinct accounts among earlier checkouts shipping to the same shipping hash in d30, plus this account; null without a shipping hash", "transform": { "kind": "ramp", "from": 1, "to": 4 } },
    { "id": "account_age_days", "raw": "whole days between the account's createdAt and the checkout ts (floored, at least 0); null without createdAt", "transform": { "kind": "inv_ramp", "from": 1, "to": 30 } },
    { "id": "account_history_d90", "raw": "earlier checkouts of the account in d90 whose issuer result (ts before the checkout) is approved", "transform": { "kind": "inv_ramp", "from": 0, "to": 5 } },
    { "id": "card_type", "raw": "the card type from the BIN table (credit, debit, prepaid); null when unknown", "transform": { "kind": "lookup", "map": { "credit": 0, "debit": 0.2, "prepaid": 1 }, "default": null } },
    { "id": "bin_ip_country", "raw": "'match' when the card's issuing country equals the IP country, else 'mismatch'; null when either is unknown", "transform": { "kind": "lookup", "map": { "match": 0, "mismatch": 1 }, "default": null } },
    { "id": "amount_vs_baseline", "raw": "the amount divided by the median amount of the account's earlier approved checkouts in d90; null with fewer than params.baselineMinPriors of them", "transform": { "kind": "ramp", "from": 2, "to": 6 } },
    { "id": "resale_class", "raw": "the items' resale class", "transform": { "kind": "lookup", "map": { "low": 0, "medium": 0.3, "digital": 0.6, "high": 1 }, "default": null } },
    { "id": "network_risk", "raw": "the network type of the IP (edge enrichment); null when unknown", "transform": { "kind": "lookup", "map": { "residential": 0, "mobile": 0.1, "vpn": 0.5, "hosting": 0.7, "tor": 1 }, "default": null } },
    { "id": "ato_linked_ip", "raw": "1 when the domain wiring's linkage source reports the checkout IP as linked (account-security detection output in the previous 7 days), else 0; null when the source is unavailable or there is no IP", "transform": { "kind": "identity" } }
  ]
}
```

`backend/agents/core/payment-risk/features.js`:

```js
// backend/agents/core/payment-risk/features.js
/** Feature maths over features.json (the single definition; P4 ports the same file to Python). Pure: the inputs come
 *  from context.js, so the same event + inputs always give the same raw values and signals. */
import { readFileSync } from 'fs';

const DEFS = JSON.parse(readFileSync(new URL('./features.json', import.meta.url), 'utf8'));
export const FEATURES_VERSION = DEFS.version;
export const FEATURE_DEFS = Object.freeze(DEFS.features.map(f => Object.freeze(f)));
export const FEATURE_IDS = Object.freeze(FEATURE_DEFS.map(f => f.id));
export const WINDOWS = Object.freeze({ ...DEFS.windows });
export const HISTORY_LOOKBACK = Object.freeze({ ...DEFS.historyLookback });
export const HISTORY_CAP = DEFS.historyCap;
export const PARAMS = Object.freeze({ ...DEFS.params });
export const ROUNDING = DEFS.rounding;
const DAY_MS = 86400e3;

export function ramp(x, from, to) {
  if (x <= from) return 0;
  if (x >= to) return 1;
  return (x - from) / (to - from);
}
export const invRamp = (x, from, to) => 1 - ramp(x, from, to);

export function applyTransform(t, raw) {
  if (raw === null || raw === undefined) return null;
  switch (t.kind) {
    case 'identity': return Number(raw);
    case 'ramp': return ramp(Number(raw), t.from, t.to);
    case 'inv_ramp': return invRamp(Number(raw), t.from, t.to);
    case 'lookup': return Object.hasOwn(t.map, raw) ? t.map[raw] : (t.default ?? null);
    default: throw new Error(`unknown transform kind: ${t.kind}`);
  }
}

const isSmall = (amount) => Number.isFinite(amount) && amount <= PARAMS.smallAmount;
const within = (rows, e, w) => {
  const since = new Date(Date.parse(e.ts) - WINDOWS[w] * 1000).toISOString();
  return (rows || []).filter(r => typeof r.ts === 'string' && r.ts >= since && r.ts < e.ts);
};
/** The issuer result of an earlier checkout, only when it is itself earlier than the scored checkout (ruling 8). */
const issuerBefore = (r, e) => (r.issuer && typeof r.issuer.ts === 'string' && r.issuer.ts < e.ts ? r.issuer : null);
const fraudDecline = (i) => Boolean(i) && i.decision === 'declined' && PARAMS.fraudDeclineCodes.includes(i.responseCode);
const failedThreeDs = (i) => Boolean(i) && PARAMS.failedThreeDs.includes(i.threeDS);
const distinct = (values) => new Set(values.filter(v => v !== null && v !== undefined && v !== '')).size;
const median = (xs) => { const s = [...xs].sort((a, b) => a - b); const m = Math.floor(s.length / 2); return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };

function computeRaw(id, e, inp) {
  const fp = e.card?.fingerprint || null;
  switch (id) {
    case 'card_velocity_h1': return fp ? within(inp.byCard, e, 'h1').length : null;
    case 'card_devices_d7': return fp ? distinct([...within(inp.byCard, e, 'd7').map(r => r.deviceKey), e.deviceKey]) : null;
    case 'device_cards_h24': return e.deviceKey ? distinct([...within(inp.byDevice, e, 'h24').map(r => r.cardFingerprint), fp]) : null;
    case 'ip_cards_h1': return e.ipKey ? distinct([...within(inp.byIp, e, 'h1').map(r => r.cardFingerprint), fp]) : null;
    case 'bin_small_m15': return e.card?.bin ? within(inp.byBin, e, 'm15').filter(r => isSmall(r.amount)).length + (isSmall(e.amount) ? 1 : 0) : null;
    case 'small_device_h1': return e.deviceKey ? within(inp.byDevice, e, 'h1').filter(r => isSmall(r.amount)).length + (isSmall(e.amount) ? 1 : 0) : null;
    case 'declines_device_h24': return e.deviceKey ? within(inp.byDevice, e, 'h24').filter(r => fraudDecline(issuerBefore(r, e))).length : null;
    case 'declines_card_h24': return fp ? within(inp.byCard, e, 'h24').filter(r => fraudDecline(issuerBefore(r, e))).length : null;
    case 'three_ds_failed_card_d7': return fp ? within(inp.byCard, e, 'd7').filter(r => failedThreeDs(issuerBefore(r, e))).length : null;
    case 'ship_bill_mismatch': {
      if (!e.billing?.hash || !e.shipping?.hash) return null;
      if (e.billing.hash === e.shipping.hash) return 'none';
      return e.billing.country === e.shipping.country ? 'same_country' : 'cross_border';
    }
    case 'ship_accounts_d30': return e.shipping?.hash ? distinct([...within(inp.byShipping, e, 'd30').map(r => r.accountId), e.accountId]) : null;
    case 'account_age_days': {
      const c = Date.parse(e.account?.createdAt);
      return Number.isFinite(c) ? Math.max(0, Math.floor((Date.parse(e.ts) - c) / DAY_MS)) : null;
    }
    case 'account_history_d90': return within(inp.byAccount, e, 'd90').filter(r => issuerBefore(r, e)?.decision === 'approved').length;
    case 'card_type': return e.cardInfo?.type ?? null;
    case 'bin_ip_country': return e.cardInfo?.country && e.network?.ipCountry ? (e.cardInfo.country === e.network.ipCountry ? 'match' : 'mismatch') : null;
    case 'amount_vs_baseline': {
      const amounts = within(inp.byAccount, e, 'd90').filter(r => issuerBefore(r, e)?.decision === 'approved' && Number.isFinite(r.amount)).map(r => r.amount);
      if (amounts.length < PARAMS.baselineMinPriors) return null;
      const m = median(amounts);
      return m > 0 ? e.amount / m : null;
    }
    case 'resale_class': return e.items?.resaleClass ?? null;
    case 'network_risk': return e.network?.networkType ?? null;
    case 'ato_linked_ip': return inp.linkage && typeof inp.linkage.linked === 'boolean' ? (inp.linkage.linked ? 1 : 0) : null;
    default: return null;
  }
}

export function computeFeatures(event, inputs) {
  const raw = {};
  const signal = {};
  for (const def of FEATURE_DEFS) {
    let r = computeRaw(def.id, event, inputs || {});
    if (typeof r === 'number' && !Number.isFinite(r)) r = null;
    raw[def.id] = r;
    signal[def.id] = applyTransform(def.transform, r);
  }
  return { raw, signal };
}
```

`backend/agents/core/payment-risk/context.js`:

```js
// backend/agents/core/payment-risk/context.js
/** Gathers the inputs of one checkout from an injected history (ruling 8, 9): one ts-bounded read per history key, ending
 *  at the checkout ts (exclusive), and the optional linkage lookup. A history read failure propagates (the caller fails
 *  and retries the ingest); a linkage failure is fail-open (null + 'ato_linkage' in `unavailable`). */
import { WINDOWS, HISTORY_LOOKBACK, HISTORY_CAP } from './features.js';

export const HISTORY_KEYS = Object.freeze(Object.keys(HISTORY_LOOKBACK));
const INPUT_NAME = Object.freeze({ card: 'byCard', device: 'byDevice', ip: 'byIp', bin: 'byBin', shipping: 'byShipping', account: 'byAccount' });

export function historyKeyOf(event, by) {
  switch (by) {
    case 'card': return event.card?.fingerprint || null;
    case 'device': return event.deviceKey || null;
    case 'ip': return event.ipKey || null;
    case 'bin': return event.card?.bin || null;
    case 'shipping': return event.shipping?.hash || null;
    case 'account': return event.accountId || null;
    default: throw new Error(`unknown history key: ${by}`);
  }
}

export async function gatherInputs(event, history, { transient = null, cap = HISTORY_CAP } = {}) {
  const t = Date.parse(event.ts);
  const inputs = { linkage: null, truncated: [], unavailable: [] };
  await Promise.all(HISTORY_KEYS.map(async (by) => {
    const key = historyKeyOf(event, by);
    if (!key) { inputs[INPUT_NAME[by]] = []; return; }
    const sinceIso = new Date(t - WINDOWS[HISTORY_LOOKBACK[by]] * 1000).toISOString();
    const r = await history.listPrior({ by, key, sinceIso, untilIso: event.ts, cap });
    inputs[INPUT_NAME[by]] = Array.isArray(r?.rows) ? r.rows : [];
    if (r?.truncated) inputs.truncated.push(by);
  }));
  inputs.truncated.sort();
  if (typeof history.linkage === 'function' && transient?.ip) {
    let l = null;
    try { l = await history.linkage({ ip: transient.ip, ts: event.ts }); } catch { l = null; }
    if (l && typeof l.linked === 'boolean') inputs.linkage = { linked: l.linked };
    else inputs.unavailable.push('ato_linkage');
  }
  return inputs;
}
```

`backend/agents/core/payment-risk/scorer.js`:

```js
// backend/agents/core/payment-risk/scorer.js
/** Versioned weighted sum over feature signals (0-100), bands from the weights file (low/grey/high/critical) and
 *  raise-only floors (ruling 10). P1 records the band; nothing acts on it. */
import { FEATURE_DEFS, FEATURES_VERSION, ROUNDING } from './features.js';
import { BANDS, maxBand } from './bands.js';

if (ROUNDING !== 'half_up') throw new Error(`unsupported rounding: ${ROUNDING}`);
const roundHalfUp = (x) => Math.floor(x + 0.5);
const round = (x, d) => Math.round(x * 10 ** d) / 10 ** d;
const isInt = (v, lo, hi) => Number.isInteger(v) && v >= lo && v <= hi;
const FLOOR_BANDS = Object.freeze(BANDS.slice(1));

export function validateWeights(w, defs = FEATURE_DEFS) {
  const ids = new Set(defs.map(d => d.id));
  if (!w || typeof w.version !== 'string' || !w.version) throw new Error('weights need a version');
  if (w.featuresVersion !== FEATURES_VERSION) throw new Error(`weights featuresVersion ${w.featuresVersion} does not match ${FEATURES_VERSION}`);
  for (const [id, x] of Object.entries(w.weights || {})) {
    if (!ids.has(id)) throw new Error(`weights name an unknown feature: ${id}`);
    if (!(typeof x === 'number' && Number.isFinite(x) && x >= 0)) throw new Error(`invalid weight for ${id}`);
  }
  for (const d of defs) if (!Object.hasOwn(w.weights || {}, d.id)) throw new Error(`missing weight for ${d.id}`);
  const b = w.bands || {};
  if (!(isInt(b.greyFrom, 1, 100) && isInt(b.highFrom, 1, 100) && isInt(b.criticalFrom, 1, 100) && b.greyFrom < b.highFrom && b.highFrom < b.criticalFrom)) throw new Error('bands must be integers 1-100 with greyFrom < highFrom < criticalFrom');
  for (const f of w.floors || []) {
    if (!ids.has(f?.feature) || !(typeof f.rawGte === 'number' && Number.isFinite(f.rawGte)) || !FLOOR_BANDS.includes(f.band)) throw new Error(`invalid floor: ${JSON.stringify(f)}`);
  }
  return w;
}

export function bandFor(value, bands) {
  if (value >= bands.criticalFrom) return 'critical';
  if (value >= bands.highFrom) return 'high';
  return value >= bands.greyFrom ? 'grey' : 'low';
}

export function scoreFeatures({ raw, signal }, weights) {
  let sum = 0;
  const factors = [];
  for (const [id, w] of Object.entries(weights.weights)) {
    const s = signal[id];
    if (typeof s !== 'number' || !Number.isFinite(s) || !(w > 0)) continue;
    const points = w * s;
    sum += points;
    if (points > 0) factors.push({ feature: id, raw: typeof raw[id] === 'number' ? round(raw[id], 2) : raw[id], signal: round(s, 4), weight: w, points: round(points, 2) });
  }
  factors.sort((a, b) => b.points - a.points || a.feature.localeCompare(b.feature));
  const value = Math.min(100, roundHalfUp(sum));
  const hits = (weights.floors || []).filter(f => typeof raw[f.feature] === 'number' && Number.isFinite(raw[f.feature]) && raw[f.feature] >= f.rawGte);
  const band = hits.reduce((b, f) => maxBand(b, f.band), bandFor(value, weights.bands));
  return { value, band, floors: [...new Set(hits.map(f => `floor:${f.feature}:${f.band}`))], factors: factors.slice(0, 8) };
}
```

`backend/agents/core/payment-risk/score-event.js`:

```js
// backend/agents/core/payment-risk/score-event.js — gather -> features -> score, timed (computedMs) for the p95 budget.
// `raw` and `signal` are returned for offline capture (calibration, the P4 export) and never stored by the wiring.
// `onFeatures` / `onInputs` (optional) receive exactly what the score was computed from, so offline capture goes through
// this function instead of a copy of it.
import { computeFeatures, FEATURES_VERSION } from './features.js';
import { gatherInputs } from './context.js';
import { scoreFeatures } from './scorer.js';

export async function scoreCheckout({ event, history, transient = null, weights, now = () => performance.now(), onFeatures = null, onInputs = null }) {
  const t0 = now();
  const inputs = await gatherInputs(event, history, { transient });
  if (onInputs) onInputs(inputs);
  const features = computeFeatures(event, inputs);
  if (onFeatures) onFeatures(features);
  const s = scoreFeatures(features, weights);
  return {
    ...s, weightsVersion: weights.version, featuresVersion: FEATURES_VERSION, bands: { ...weights.bands },
    inputsUnavailable: [...inputs.unavailable], truncated: [...inputs.truncated],
    computedMs: Math.round((now() - t0) * 100) / 100, raw: features.raw, signal: features.signal
  };
}
```

`backend/agents/core/payment-risk/weights/pay-weights-v0.json`:

```json
{
  "version": "pay-weights-v0",
  "featuresVersion": "pay-features-v1",
  "note": "Domain priors, not calibrated. P1 Task 10 calibrates pay-weights-v1 on the calibration seeds; held-out seeds decide adoption.",
  "bands": { "greyFrom": 30, "highFrom": 60, "criticalFrom": 85 },
  "weights": {
    "card_velocity_h1": 10, "card_devices_d7": 10, "device_cards_h24": 25, "ip_cards_h1": 15, "bin_small_m15": 20, "small_device_h1": 10,
    "declines_device_h24": 15, "declines_card_h24": 10, "three_ds_failed_card_d7": 10, "ship_bill_mismatch": 12, "ship_accounts_d30": 18,
    "account_age_days": 10, "account_history_d90": 6, "card_type": 5, "bin_ip_country": 10, "amount_vs_baseline": 8, "resale_class": 8,
    "network_risk": 10, "ato_linked_ip": 20
  },
  "floors": [
    { "feature": "device_cards_h24", "rawGte": 6, "band": "high" },
    { "feature": "bin_small_m15", "rawGte": 10, "band": "high" },
    { "feature": "device_cards_h24", "rawGte": 12, "band": "critical" }
  ]
}
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npx vitest run backend/agents/core/payment-risk`
Expected: PASS; the benchmark prints p50/p95 (record both in the report).

- [ ] **Step 5: Commit**

```bash
git add backend/agents/core/payment-risk
git commit -m "feat(payments): pay-features-v1, weighted scorer with bands and floors, scoreCheckout, p95 benchmark

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 3: Migration 026 (four P1 tables) and the missing-table helper

**Files:**
- Create: `backend/shared/common/migrations/026-payments-checkout.js`, `026-payments-checkout.pg.sql`, `backend/services/payments/tables.js`
- Modify: `backend/shared/common/migrations/index.js:30,57`, `backend/shared/common/init-postgres.sql` (append after `:724`), `backend/shared/common/database.js:250` (id map)
- Test: `backend/services/payments/__tests__/migration-026.test.js`

**Interfaces:**
- Produces: `PAYMENTS_TABLES` (`{ pay_cards: 'card_token', pay_checkouts: 'checkout_id', pay_scores: 'checkout_id', pay_ground_truth: 'label_id' }`), `isMissingPaymentsTable(err) → boolean` (table-specific; a message-less `42P01` counts).

- [ ] **Step 1: Write the failing test**

```js
// backend/services/payments/__tests__/migration-026.test.js — ruling 7: idempotent, mirrored in init-postgres.sql, registered.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import migration, { TABLES } from '../../../shared/common/migrations/026-payments-checkout.js';
import { PAYMENTS_TABLES, isMissingPaymentsTable } from '../tables.js';

const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const PG = [
  "CREATE TABLE IF NOT EXISTS pay_cards (\n    card_token TEXT PRIMARY KEY,\n    data JSONB NOT NULL DEFAULT '{}',",
  "CREATE TABLE IF NOT EXISTS pay_checkouts (\n    checkout_id TEXT PRIMARY KEY,\n    data JSONB NOT NULL DEFAULT '{}',",
  "CREATE TABLE IF NOT EXISTS pay_scores (\n    checkout_id TEXT PRIMARY KEY,\n    data JSONB NOT NULL DEFAULT '{}',",
  "CREATE TABLE IF NOT EXISTS pay_ground_truth (\n    label_id TEXT PRIMARY KEY,\n    data JSONB NOT NULL DEFAULT '{}',",
  "CREATE INDEX IF NOT EXISTS idx_pay_checkouts_card_ts ON pay_checkouts ((data->>'cardFingerprint'), (data->>'ts'));",
  "CREATE INDEX IF NOT EXISTS idx_pay_checkouts_device_ts ON pay_checkouts ((data->>'deviceKey'), (data->>'ts'));",
  "CREATE INDEX IF NOT EXISTS idx_pay_checkouts_ip_ts ON pay_checkouts ((data->>'ipKey'), (data->>'ts'));",
  "CREATE INDEX IF NOT EXISTS idx_pay_checkouts_bin_ts ON pay_checkouts ((data->>'bin'), (data->>'ts'));",
  "CREATE INDEX IF NOT EXISTS idx_pay_checkouts_ship_ts ON pay_checkouts ((data->>'shippingHash'), (data->>'ts'));",
  "CREATE INDEX IF NOT EXISTS idx_pay_checkouts_buyer_ts ON pay_checkouts ((data->>'buyerId'), (data->>'ts'));",
  "CREATE INDEX IF NOT EXISTS idx_pay_checkouts_ts ON pay_checkouts ((data->>'ts'));",
  "CREATE INDEX IF NOT EXISTS idx_pay_checkouts_run ON pay_checkouts ((data->>'runId'));",
  "CREATE INDEX IF NOT EXISTS idx_pay_scores_ts ON pay_scores ((data->>'ts'));",
  "CREATE INDEX IF NOT EXISTS idx_pay_scores_band_ts ON pay_scores ((data->>'band'), (data->>'ts'));",
  "CREATE INDEX IF NOT EXISTS idx_pay_scores_run ON pay_scores ((data->>'runId'));",
  "CREATE INDEX IF NOT EXISTS idx_pay_cards_run ON pay_cards ((data->>'runId'));",
  "CREATE INDEX IF NOT EXISTS idx_pay_ground_truth_run ON pay_ground_truth ((data->>'runId'));"
];

describe('026-payments-checkout migration', () => {
  it('SQLite twin creates and drops only the four P1 tables', () => {
    const up = []; migration.up({ exec: (s) => up.push(s) });
    expect(TABLES).toEqual(PAYMENTS_TABLES);
    expect(up.filter(s => /CREATE TABLE/.test(s))).toHaveLength(4);
    const down = []; migration.down({ exec: (s) => down.push(s) });
    expect(down.join('\n')).toMatch(/DROP TABLE IF EXISTS pay_ground_truth/);
    expect(down.join('\n')).not.toMatch(/DROP TABLE IF EXISTS (payments|risk_events|auth_events)\b/);
  });
  it('the Postgres twin and init-postgres.sql carry the same DDL; idempotent; no destructive statement; registered; id map', () => {
    for (const text of [read('../../../shared/common/migrations/026-payments-checkout.pg.sql'), read('../../../shared/common/init-postgres.sql')]) for (const s of PG) expect(text).toContain(s);
    expect(read('../../../shared/common/migrations/026-payments-checkout.pg.sql')).not.toMatch(/\bDROP\b|\bTRUNCATE\b|\bDELETE\b/);
    expect(read('../../../shared/common/migrations/index.js')).toMatch(/version: '026', name: 'payments-checkout'/);
    const db = read('../../../shared/common/database.js');
    for (const [t, pk] of Object.entries(PAYMENTS_TABLES)) expect(db).toContain(`${t}: '${pk}'`);
  });
  it('isMissingPaymentsTable is table-specific', () => {
    expect(isMissingPaymentsTable(Object.assign(new Error('relation "pay_checkouts" does not exist'), { code: '42P01' }))).toBe(true);
    expect(isMissingPaymentsTable(Object.assign(new Error(''), { code: '42P01' }))).toBe(true);
    expect(isMissingPaymentsTable(new Error('no such table: pay_scores'))).toBe(true);
    expect(isMissingPaymentsTable(Object.assign(new Error('relation "auth_events" does not exist'), { code: '42P01' }))).toBe(false);
    expect(isMissingPaymentsTable(new Error('connection refused'))).toBe(false);
  });
});
```

- [ ] **Step 2: Run it to verify it fails**

Run: `npx vitest run backend/services/payments/__tests__/migration-026.test.js`
Expected: FAIL (module not found).

- [ ] **Step 3: Implement**

`backend/shared/common/migrations/026-payments-checkout.pg.sql`:

```sql
-- 026 (Postgres): Payments P1 (plan P1 ruling 7) — cards (token + keyed fingerprint, never a PAN), checkouts (keyed
-- hashes + countries), deterministic scores and simulator ground truth. Idempotent (PG >= 14). Every row carries runId
-- and simulated. Apply with:
--   docker exec -i fraud-detection-dashboard-postgres-1 psql -U fraud_user -d fraud_detection < backend/shared/common/migrations/026-payments-checkout.pg.sql
CREATE TABLE IF NOT EXISTS pay_cards (
    card_token TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_pay_cards_fp ON pay_cards ((data->>'fingerprint'));
CREATE INDEX IF NOT EXISTS idx_pay_cards_run ON pay_cards ((data->>'runId'));
CREATE TABLE IF NOT EXISTS pay_checkouts (
    checkout_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_pay_checkouts_card_ts ON pay_checkouts ((data->>'cardFingerprint'), (data->>'ts'));
CREATE INDEX IF NOT EXISTS idx_pay_checkouts_device_ts ON pay_checkouts ((data->>'deviceKey'), (data->>'ts'));
CREATE INDEX IF NOT EXISTS idx_pay_checkouts_ip_ts ON pay_checkouts ((data->>'ipKey'), (data->>'ts'));
CREATE INDEX IF NOT EXISTS idx_pay_checkouts_bin_ts ON pay_checkouts ((data->>'bin'), (data->>'ts'));
CREATE INDEX IF NOT EXISTS idx_pay_checkouts_ship_ts ON pay_checkouts ((data->>'shippingHash'), (data->>'ts'));
CREATE INDEX IF NOT EXISTS idx_pay_checkouts_buyer_ts ON pay_checkouts ((data->>'buyerId'), (data->>'ts'));
CREATE INDEX IF NOT EXISTS idx_pay_checkouts_ts ON pay_checkouts ((data->>'ts'));
CREATE INDEX IF NOT EXISTS idx_pay_checkouts_run ON pay_checkouts ((data->>'runId'));
CREATE TABLE IF NOT EXISTS pay_scores (
    checkout_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_pay_scores_ts ON pay_scores ((data->>'ts'));
CREATE INDEX IF NOT EXISTS idx_pay_scores_band_ts ON pay_scores ((data->>'band'), (data->>'ts'));
CREATE INDEX IF NOT EXISTS idx_pay_scores_run ON pay_scores ((data->>'runId'));
CREATE TABLE IF NOT EXISTS pay_ground_truth (
    label_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_pay_ground_truth_run ON pay_ground_truth ((data->>'runId'));
```

Append the same statements to `init-postgres.sql` after line 724 under the header `-- Payments P1 (migration 026): cards, checkouts, scores, ground truth (keyed hashes only; no PAN)`.

`backend/shared/common/migrations/026-payments-checkout.js` (SQLite twin, the 025 pattern `025-ato-campaigns.js:7-35`):

```js
/**
 * 026 — Payments P1 (plan P1 ruling 7): pay_cards, pay_checkouts, pay_scores, pay_ground_truth. Idempotent. Without it
 * the gateway boots: payments ingestion reports migration_026_missing and the data routes answer 503. The Postgres twin
 * is 026-payments-checkout.pg.sql (also in init-postgres.sql).
 */
export const TABLES = { pay_cards: 'card_token', pay_checkouts: 'checkout_id', pay_scores: 'checkout_id', pay_ground_truth: 'label_id' };

const j = (f) => `json_extract(data, '$.${f}')`;
const SQLITE_INDEXES = [
  `CREATE INDEX IF NOT EXISTS idx_pay_cards_fp ON pay_cards (${j('fingerprint')})`,
  `CREATE INDEX IF NOT EXISTS idx_pay_cards_run ON pay_cards (${j('runId')})`,
  ...['cardFingerprint', 'deviceKey', 'ipKey', 'bin', 'shippingHash', 'buyerId'].map((f, i) => `CREATE INDEX IF NOT EXISTS idx_pay_checkouts_${['card', 'device', 'ip', 'bin', 'ship', 'buyer'][i]}_ts ON pay_checkouts (${j(f)}, ${j('ts')})`),
  `CREATE INDEX IF NOT EXISTS idx_pay_checkouts_ts ON pay_checkouts (${j('ts')})`,
  `CREATE INDEX IF NOT EXISTS idx_pay_checkouts_run ON pay_checkouts (${j('runId')})`,
  `CREATE INDEX IF NOT EXISTS idx_pay_scores_ts ON pay_scores (${j('ts')})`,
  `CREATE INDEX IF NOT EXISTS idx_pay_scores_band_ts ON pay_scores (${j('band')}, ${j('ts')})`,
  `CREATE INDEX IF NOT EXISTS idx_pay_scores_run ON pay_scores (${j('runId')})`,
  `CREATE INDEX IF NOT EXISTS idx_pay_ground_truth_run ON pay_ground_truth (${j('runId')})`
];

export const up = (db) => {
  for (const [table, pk] of Object.entries(TABLES)) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS ${table} (
        ${pk} TEXT PRIMARY KEY,
        data TEXT NOT NULL,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT
      )
    `);
  }
  for (const sql of SQLITE_INDEXES) db.exec(sql);
};

export const down = (db) => {
  for (const sql of SQLITE_INDEXES) db.exec(`DROP INDEX IF EXISTS ${sql.match(/EXISTS (\w+) ON/)[1]}`);
  for (const table of Object.keys(TABLES)) db.exec(`DROP TABLE IF EXISTS ${table}`);
};

export default { up, down };
```

`migrations/index.js`: add `import paymentsCheckout from './026-payments-checkout.js';` after line 30 and `{ version: '026', name: 'payments-checkout', migration: paymentsCheckout }` after line 57.

`database.js` id map (after `ato_campaigns: 'campaign_id'`, line 250): `pay_cards: 'card_token', pay_checkouts: 'checkout_id', pay_scores: 'checkout_id', pay_ground_truth: 'label_id'`.

`backend/services/payments/tables.js`:

```js
// backend/services/payments/tables.js — migration 026 tables (plan P1 ruling 7). Boot never fails without them:
// ingestion reports migration_026_missing, the data routes answer 503 migrationRequired.
export const PAYMENTS_TABLES = Object.freeze({ pay_cards: 'card_token', pay_checkouts: 'checkout_id', pay_scores: 'checkout_id', pay_ground_truth: 'label_id' });
const NAMES = new RegExp(`\\b(${Object.keys(PAYMENTS_TABLES).join('|')})\\b`);

/** A missing-table error naming a payments table (table-specific, never any 42P01); a message-less 42P01 counts. */
export function isMissingPaymentsTable(err) {
  const msg = String(err?.message || '');
  if (err?.code === '42P01' && !msg) return true;
  return NAMES.test(msg) && (err?.code === '42P01' || /(does not exist|no such table)/i.test(msg));
}
```

- [ ] **Step 4: Run it to verify it passes**

Run: `npx vitest run backend/services/payments/__tests__/migration-026.test.js backend/services/ato/__tests__/migration-025.test.js`
Expected: PASS (025's test still passes: its init-postgres expectations are untouched).

- [ ] **Step 5: Commit**

```bash
git add backend/shared/common/migrations/026-payments-checkout.js backend/shared/common/migrations/026-payments-checkout.pg.sql backend/shared/common/migrations/index.js backend/shared/common/init-postgres.sql backend/shared/common/database.js backend/services/payments/tables.js backend/services/payments/__tests__/migration-026.test.js
git commit -m "feat(payments): migration 026 (pay_cards, pay_checkouts, pay_scores, pay_ground_truth)

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---
### Task 4: Event schema (core), private topics, wiring constants, `PAYMENTS_HASH_KEY` resolution, synthetic BIN table, masks

**Files:**
- Create: `backend/agents/core/payment-risk/event-schema.js`; `backend/services/payments/constants.js`, `hash-key.js`, `bins.js`, `config/synthetic-bins.json`, `mask.js`
- Modify: `backend/streaming/private-topics.js:6-8`, `backend/streaming/__tests__/private-topics.test.js:24-29`
- Test: `backend/agents/core/payment-risk/__tests__/event-schema.test.js`; `backend/services/payments/__tests__/helpers/events.js`, `wiring.test.js`

**Interfaces:**
- Consumes: Task 1 (`findPanLike`, vocabulary, `KEYED_HASH_RE`); `ENTITY_ID_RE`, `RUN_ID_RE` (`account-security/event-schema.js:11-12`); `isIsoTs`, `assertField` (`fields.js:6,12`).
- Produces:
  - core `event-schema.js`: `CHECKOUT_ID_RE`, `CARD_TOKEN_RE`, `CARD_FINGERPRINT_RE`, `ADDRESS_HASH_RE`, `DEVICE_FP_RE`, `COUNTRY_RE`, `normalizeCheckoutEvent(value, { accountField }) → { ok: true, event, transient: { ip, deviceFingerprint } } | { ok: false, reason }`, `normalizeIssuerEvent(value, { accountField }) → { ok: true, event: { eventId, checkoutId, ts, runId, simulated, accountId, decision, responseCode, threeDS, liabilityShift } } | { ok: false, reason }`.
  - `private-topics.js`: `PAYMENTS_CHECKOUT_TOPIC`, `PAYMENTS_ISSUER_TOPIC`, `PAYMENTS_DISPUTES_TOPIC`; `PRIVATE_TOPICS` of four.
  - `services/payments/constants.js`: `CHECKOUT_TOPIC`, `ISSUER_TOPIC`, `DISPUTES_TOPIC`, `INGESTION_GROUP = 'payments-ingestion'`, `ACCOUNT_FIELD = 'buyerId'`, `BUYER_ID_RE`, `RUN_ID_RE`, `ENTITY_ID_RE`, `CHECKOUT_ID_RE`, `errorCode`, `CODE_RE`, `TS_RE`, `RISK_EVENT_DOMAIN`, `RISK_EVENT_TYPE`, `RISK_EVENT_BANDS`, `RISK_EVENTS_MAX_PER_HOUR`, `SIM_RUN_PREFIX = 'PSIM-'`.
  - `hash-key.js`: `resolvePaymentsHashKey(env) → { ok: true, secret, keyId } | { ok: false, reason: 'hash_key_missing' | 'hash_key_invalid' }`.
  - `bins.js`: `BIN_TABLE_VERSION`, `BINS`, `binInfo(bin) → { bin, brand, type, country, issuer } | null`, `SCA_COUNTRIES`.
  - `mask.js`: `maskBuyerId(id) → 'BYR-…WXYZ' | null`, `maskLast4(l) → '•••• 1234' | '••••'`.
  - Test helper `__tests__/helpers/events.js`: `TEST_KEY`, `hasher`, `TS`, `checkoutEvent(over)`, `issuerEvent(over)` (wire-format events; reused by Tasks 6, 9, 11).

- [ ] **Step 1: Write the failing tests**

`backend/services/payments/__tests__/helpers/events.js`:

```js
// Wire-format payments events for unit tests (Tasks 4, 6, 9, 11). Hashes use a test-only key.
import { createKeyedHasher } from '../../../../agents/core/payment-risk/hashing.js';

export const TEST_KEY = 'ab'.repeat(32);
export const hasher = createKeyedHasher(TEST_KEY);
export const TS = '2026-12-10T12:00:00.000Z';

export function checkoutEvent(over = {}) {
  return {
    schemaVersion: 1, eventId: 'PCE-TEST-000001', checkoutId: 'CHK-TEST-000001', ts: TS, runId: 'PSIM-TEST', simulated: true,
    buyerId: 'BYR-ABCDEFGHIJ', account: { createdAt: '2026-01-02T00:00:00.000Z', country: 'US' }, merchantId: 'SLR-TESTONE',
    card: { token: 'ctok_' + 'abcdefgh'.repeat(3), fingerprint: hasher.hash('card', 'vault:test:c1'), bin: '990001', last4: '4242' },
    device: { fingerprint: 'dfp_' + 'k'.repeat(24) }, ip: '100.72.0.10', network: { ipCountry: 'US', networkType: 'residential' },
    billing: { hash: hasher.hash('address', 'home one'), country: 'US' }, shipping: { hash: hasher.hash('address', 'home one'), country: 'US' },
    amount: { value: 49.99, currency: 'USD' }, items: { count: 1, resaleClass: 'low' }, channel: 'web', ...over
  };
}

export function issuerEvent(over = {}) {
  return {
    schemaVersion: 1, eventId: 'PIE-TEST-000001', checkoutId: 'CHK-TEST-000001', ts: '2026-12-10T12:00:02.000Z', runId: 'PSIM-TEST', simulated: true,
    buyerId: 'BYR-ABCDEFGHIJ', decision: 'approved', responseCode: '00', threeDS: { outcome: 'frictionless' }, liabilityShift: true, ...over
  };
}
```

`backend/agents/core/payment-risk/__tests__/event-schema.test.js`:

```js
// Task 4 (rulings 3, 6): strict checkout / issuer validation; the PAN guard runs first; raw IP and device fingerprint
// come back beside the event, never inside it.
import { describe, it, expect } from 'vitest';
import { normalizeCheckoutEvent, normalizeIssuerEvent } from '../event-schema.js';
import { createKeyedHasher } from '../hashing.js';
import { withCheckDigit } from './helpers/luhn.js';

const h = createKeyedHasher('ab'.repeat(32));
const TS = '2026-12-10T12:00:00.000Z';
const ok = () => ({
  schemaVersion: 1, eventId: 'PCE-T-000001', checkoutId: 'CHK-T-000001', ts: TS, runId: 'PSIM-T', simulated: true, payer: 'ACC-ONE',
  account: { createdAt: '2026-01-02T00:00:00.000Z', country: 'US' }, merchantId: 'M-ONE',
  card: { token: 'ctok_' + 'a'.repeat(24), fingerprint: h.hash('card', 'v1'), bin: '990001', last4: '4242' },
  device: { fingerprint: 'dfp_' + 'k'.repeat(24) }, ip: '100.72.0.10', network: { ipCountry: 'US', networkType: 'residential' },
  billing: { hash: h.hash('address', 'a'), country: 'US' }, shipping: { hash: h.hash('address', 'b'), country: 'DE' },
  amount: { value: 49.99, currency: 'USD' }, items: { count: 2, resaleClass: 'high' }, channel: 'app'
});
const opts = { accountField: 'payer' };

describe('normalizeCheckoutEvent', () => {
  it('accepts a valid event; the account id comes from the injected field; ip and device stay transient', () => {
    const n = normalizeCheckoutEvent(ok(), opts);
    expect(n.ok).toBe(true);
    expect(n.event.accountId).toBe('ACC-ONE');
    expect(n.event.amount).toBe(49.99);
    expect(n.event.items).toEqual({ count: 2, resaleClass: 'high' });
    expect(JSON.stringify(n.event)).not.toContain('100.72.0.10');
    expect(JSON.stringify(n.event)).not.toContain('dfp_');
    expect(n.transient).toEqual({ ip: '100.72.0.10', deviceFingerprint: 'dfp_' + 'k'.repeat(24) });
  });
  it('rejects each malformed part with its own code', () => {
    const cases = [
      [(e) => { e.extra = 'x'; }, 'unknown_field'], [(e) => { e.schemaVersion = 2; }, 'schema_version'], [(e) => { e.simulated = false; }, 'not_simulated'],
      [(e) => { e.runId = 'bad run'; }, 'run_id'], [(e) => { e.eventId = ''; }, 'event_id'], [(e) => { e.checkoutId = 'X-1'; }, 'checkout_id'],
      [(e) => { e.ts = '2026-12-10'; }, 'ts'], [(e) => { e.payer = 'a b'; }, 'account_id'], [(e) => { e.account.createdAt = '2026-12-11T00:00:00.000Z'; }, 'account'],
      [(e) => { e.account.street = 'x'; }, 'account'], [(e) => { e.merchantId = ''; }, 'merchant_id'], [(e) => { e.card.token = 'tok_1'; }, 'card'],
      [(e) => { e.card.fingerprint = 'cfp_' + 'z'.repeat(32); }, 'card'], [(e) => { e.card.bin = 990001; }, 'card'], [(e) => { e.card.cvv = '123'; }, 'card'],
      [(e) => { e.device = { fingerprint: 'x' }; }, 'device'], [(e) => { e.ip = '999.1.1.1'; }, 'ip'], [(e) => { e.network.networkType = 'cable'; }, 'network'],
      [(e) => { e.billing.street = '1 Main St'; }, 'billing'], [(e) => { e.shipping.hash = 'plain address'; }, 'shipping'],
      [(e) => { e.amount.value = -1; }, 'amount'], [(e) => { e.amount.value = 10.001; }, 'amount'], [(e) => { e.amount.value = 50001; }, 'amount'],
      [(e) => { e.amount.currency = 'EUR'; }, 'amount'], [(e) => { e.items.count = 0; }, 'items'], [(e) => { e.items.resaleClass = 'gift'; }, 'items'],
      [(e) => { e.channel = 'phone'; }, 'channel']
    ];
    for (const [mutate, reason] of cases) { const e = ok(); mutate(e); expect(normalizeCheckoutEvent(e, opts), reason).toEqual({ ok: false, reason }); }
    expect(normalizeCheckoutEvent(null, opts)).toEqual({ ok: false, reason: 'not_an_object' });
  });
  it('a PAN-like value anywhere is rejected FIRST (before unknown_field), and the reason carries no value', () => {
    const pan = withCheckDigit('4' + '0'.repeat(14));
    for (const mutate of [(e) => { e.note = pan; }, (e) => { e.merchantId = `M ${pan}`; }, (e) => { e.card.bin = pan; }, (e) => { e.amount.value = 1e13; }]) {
      const e = ok(); mutate(e);
      const n = normalizeCheckoutEvent(e, opts);
      expect(n).toEqual({ ok: false, reason: 'pan_like_value' });
    }
  });
  it('the account field name must be a safe identifier', () => {
    expect(() => normalizeCheckoutEvent(ok(), { accountField: "x' OR 1" })).toThrow();
  });
});

describe('normalizeIssuerEvent', () => {
  const base = () => ({ schemaVersion: 1, eventId: 'PIE-T-000001', checkoutId: 'CHK-T-000001', ts: TS, runId: 'PSIM-T', simulated: true, payer: 'ACC-ONE', decision: 'approved', responseCode: '00', threeDS: { outcome: 'challenge_passed' }, liabilityShift: true });
  it('accepts approved / declined / not_authorized with consistent codes and liability shift', () => {
    expect(normalizeIssuerEvent(base(), opts)).toMatchObject({ ok: true, event: { accountId: 'ACC-ONE', decision: 'approved', threeDS: 'challenge_passed', liabilityShift: true } });
    expect(normalizeIssuerEvent({ ...base(), decision: 'declined', responseCode: '51', threeDS: { outcome: 'not_attempted' }, liabilityShift: false }, opts).ok).toBe(true);
    expect(normalizeIssuerEvent({ ...base(), decision: 'not_authorized', responseCode: null, threeDS: { outcome: 'abandoned' }, liabilityShift: false }, opts).ok).toBe(true);
  });
  it('rejects inconsistent issuer results', () => {
    const cases = [
      [{ responseCode: '05' }, 'response_code'], [{ decision: 'declined', responseCode: '00', threeDS: { outcome: 'not_attempted' }, liabilityShift: false }, 'response_code'],
      [{ decision: 'not_authorized', responseCode: null, threeDS: { outcome: 'frictionless' } }, 'three_ds'], [{ liabilityShift: false }, 'liability_shift'],
      [{ threeDS: { outcome: 'skipped' } }, 'three_ds'], [{ decision: 'maybe' }, 'decision'], [{ extra: 1 }, 'unknown_field'], [{ checkoutId: 'nope' }, 'checkout_id']
    ];
    for (const [over, reason] of cases) expect(normalizeIssuerEvent({ ...base(), ...over }, opts), reason).toEqual({ ok: false, reason });
  });
});
```

`backend/services/payments/__tests__/wiring.test.js`:

```js
// Task 4 (rulings 4-6): topics derived from the privacy guard, the hash-key rule, the synthetic BIN table, masks.
import { describe, it, expect } from 'vitest';
import { CHECKOUT_TOPIC, ISSUER_TOPIC, DISPUTES_TOPIC, INGESTION_GROUP, ACCOUNT_FIELD, BUYER_ID_RE } from '../constants.js';
import { isPrivateTopic, PRIVATE_TOPICS } from '../../../streaming/private-topics.js';
import { resolvePaymentsHashKey } from '../hash-key.js';
import { BINS, BIN_TABLE_VERSION, binInfo, SCA_COUNTRIES } from '../bins.js';
import { CARD_TYPES } from '../../../agents/core/payment-risk/vocabulary.js';
import { maskBuyerId, maskLast4 } from '../mask.js';
import { TEST_KEY } from './helpers/events.js';

describe('constants', () => {
  it('the three payments topics are private and come from the streaming module', () => {
    expect([CHECKOUT_TOPIC, ISSUER_TOPIC, DISPUTES_TOPIC]).toEqual(['payments.checkout', 'payments.issuer', 'payments.disputes']);
    for (const t of [CHECKOUT_TOPIC, ISSUER_TOPIC, DISPUTES_TOPIC]) expect(isPrivateTopic(t)).toBe(true);
    expect(PRIVATE_TOPICS).toContain('auth.events');
    expect(INGESTION_GROUP).toBe('payments-ingestion');
    expect(ACCOUNT_FIELD).toBe('buyerId');
    expect(BUYER_ID_RE.test('BYR-ABCDEFGHIJ')).toBe(true);
  });
});

describe('resolvePaymentsHashKey (ruling 4)', () => {
  it('missing, blank and malformed keys are refused with a code and no value', () => {
    expect(resolvePaymentsHashKey({})).toEqual({ ok: false, reason: 'hash_key_missing' });
    expect(resolvePaymentsHashKey({ PAYMENTS_HASH_KEY: '   ' })).toEqual({ ok: false, reason: 'hash_key_missing' });
    const bad = resolvePaymentsHashKey({ PAYMENTS_HASH_KEY: 'not-hex-' + 'a'.repeat(56) });
    expect(bad).toEqual({ ok: false, reason: 'hash_key_invalid' });
    expect(resolvePaymentsHashKey({ PAYMENTS_HASH_KEY: 'ab'.repeat(31) })).toEqual({ ok: false, reason: 'hash_key_invalid' });
  });
  it('a 64-hex key resolves with a key id; there is no fallback to other secrets', () => {
    const r = resolvePaymentsHashKey({ PAYMENTS_HASH_KEY: ` ${TEST_KEY}\n` });
    expect(r).toMatchObject({ ok: true, secret: TEST_KEY });
    expect(r.keyId).toMatch(/^[0-9a-f]{8}$/);
    expect(resolvePaymentsHashKey({ SAFETY_ADMIN_TOKEN: 'x'.repeat(64), ATO_INFRA_HASH_KEY: TEST_KEY })).toEqual({ ok: false, reason: 'hash_key_missing' });
  });
});

describe('synthetic BIN table (ruling 5)', () => {
  it('is marked synthetic, uses 99xxxx BINs only, is unique and covers every card type', () => {
    expect(BIN_TABLE_VERSION).toBe('synthetic-bins-v1');
    expect(BINS).toHaveLength(24);
    expect(new Set(BINS.map(b => b.bin)).size).toBe(24);
    for (const b of BINS) { expect(b.bin).toMatch(/^99\d{4}$/); expect(b.issuer).toMatch(/^Synthetic Issuer \d{2}$/); expect(CARD_TYPES).toContain(b.type); }
    for (const t of CARD_TYPES) expect(BINS.some(b => b.type === t)).toBe(true);
    expect(new Set(BINS.map(b => b.country)).size).toBe(14);
    for (const c of SCA_COUNTRIES) expect(BINS.some(b => b.country === c)).toBe(true);
  });
  it('binInfo resolves known BINs only', () => {
    expect(binInfo('990001')).toMatchObject({ brand: 'visa', type: 'credit', country: 'US' });
    expect(binInfo('411111')).toBeNull();
    expect(binInfo(null)).toBeNull();
  });
});

describe('masks', () => {
  it('buyer ids keep the prefix and last four; last 4 is shown behind dots', () => {
    expect(maskBuyerId('BYR-ABCDEFGHIJ')).toBe('BYR-…GHIJ');
    expect(maskBuyerId('SLR-1')).toBeNull();
    expect(maskLast4('4242')).toBe('•••• 4242');
    expect(maskLast4('42')).toBe('••••');
  });
});
```

Extend `backend/streaming/__tests__/private-topics.test.js`: change the first test (`:25-29`) to

```js
  it('auth.events and the three payments topics are private', () => {
    expect(PRIVATE_TOPICS).toEqual(['auth.events', 'payments.checkout', 'payments.issuer', 'payments.disputes']);
    for (const t of PRIVATE_TOPICS) expect(isPrivateTopic(t)).toBe(true);
    expect(isPrivateTopic('risk.events')).toBe(false);
  });
```

and add after the existing KafkaStreamEngine tests:

```js
  it('KafkaStreamEngine creates the payments topics at connect and never bridges them (produce and consume)', async () => {
    const engine = new KafkaStreamEngine();
    await engine.connect();
    for (const t of ['payments.checkout', 'payments.issuer', 'payments.disputes']) expect(kafka.created).toContain(t);
    await engine.produce('payments.checkout', 'BYR-X', { ip: '100.72.0.1' });
    const g = engine.createConsumerGroup('g-pay', 'payments.issuer');
    await tick();
    await kafka.eachMessage['g-pay-payments-issuer']({ topic: 'payments.issuer', ...msg({ decision: 'approved' }) });
    expect(published).toEqual([]);
    expect(g.poll('c', 10).map(m => m.value)).toEqual([{ decision: 'approved' }]);
  });
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npx vitest run backend/agents/core/payment-risk/__tests__/event-schema.test.js backend/services/payments/__tests__/wiring.test.js backend/streaming/__tests__/private-topics.test.js`
Expected: FAIL (modules missing; the private topics list still has one entry).

- [ ] **Step 3: Implement**

`backend/streaming/private-topics.js` (whole file):

```js
// backend/streaming/private-topics.js
/** Topics whose payloads carry identity data: ATO auth events (IPs, geo, user agents) and the Payments checkout / issuer /
 *  dispute topics (raw IPs, device fingerprints, keyed card and address hashes). Both streaming engines create them but
 *  never bridge them to the WebSocket event bus, which the gateway forwards to every connected client.
 *  Single source of truth: services/ato/constants.js and services/payments/constants.js derive their topics from here,
 *  so a rename moves the producer/consumer and the privacy guard together. payments.disputes is registered in P1 (unused
 *  until P3) so that a P3 producer can never publish it unguarded (plan P1 ruling 6). */
export const AUTH_EVENTS_TOPIC = 'auth.events';
export const PAYMENTS_CHECKOUT_TOPIC = 'payments.checkout';
export const PAYMENTS_ISSUER_TOPIC = 'payments.issuer';
export const PAYMENTS_DISPUTES_TOPIC = 'payments.disputes';
export const PRIVATE_TOPICS = Object.freeze([AUTH_EVENTS_TOPIC, PAYMENTS_CHECKOUT_TOPIC, PAYMENTS_ISSUER_TOPIC, PAYMENTS_DISPUTES_TOPIC]);
export const isPrivateTopic = (name) => PRIVATE_TOPICS.includes(name);
```

`backend/agents/core/payment-risk/event-schema.js`:

```js
// backend/agents/core/payment-risk/event-schema.js
/** Validates and normalizes checkout and issuer events (plan P1 rulings 3, 6). The PAN guard runs before anything else;
 *  every object has a strict key whitelist (no smuggled raw address or card field). Card and address arrive as keyed
 *  hashes; the raw IP and device fingerprint are returned BESIDE the event (`transient`) so the domain wiring can key
 *  them and run the linkage lookup; they are never inside the returned event. The paying account's wire field is
 *  injected (`accountField`); the core speaks of `accountId` only. */
import { ENTITY_ID_RE, RUN_ID_RE } from '../account-security/event-schema.js';
import { isIsoTs, assertField } from '../account-security/fields.js';
import { findPanLike } from './pan-guard.js';
import { ISSUER_DECISIONS, APPROVAL_CODE, DECLINE_CODES, THREE_DS_OUTCOMES, FAILED_THREE_DS, LIABILITY_SHIFT_OUTCOMES, RESALE_CLASSES, NETWORK_TYPES, CHANNELS, CURRENCY, MAX_AMOUNT } from './vocabulary.js';

export const CHECKOUT_ID_RE = /^CHK-[A-Za-z0-9-]{1,64}$/;
export const CARD_TOKEN_RE = /^ctok_[a-z]{24}$/;
export const CARD_FINGERPRINT_RE = /^cfp_[a-p]{32}$/;
export const ADDRESS_HASH_RE = /^adr_[a-p]{32}$/;
export const DEVICE_FP_RE = /^[A-Za-z0-9_-]{8,128}$/;
export const COUNTRY_RE = /^[A-Z]{2}$/;
const OCTET = '(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)';
const IPV4 = new RegExp(`^${OCTET}(?:\\.${OCTET}){3}$`);

const fail = (reason) => ({ ok: false, reason });
const isObj = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const only = (o, keys) => Object.keys(o).every(k => keys.includes(k));
const str = (v, re) => typeof v === 'string' && re.test(v);
const money = (v) => typeof v === 'number' && Number.isFinite(v) && v > 0 && v <= MAX_AMOUNT && Math.abs(Math.round(v * 100) - v * 100) < 1e-6;

function common(value, accountField, extraKeys) {
  if (!isObj(value)) return fail('not_an_object');
  if (findPanLike(value)) return fail('pan_like_value');
  if (!only(value, ['schemaVersion', 'eventId', 'checkoutId', 'ts', 'runId', 'simulated', accountField, ...extraKeys])) return fail('unknown_field');
  if (value.schemaVersion !== 1) return fail('schema_version');
  if (value.simulated !== true) return fail('not_simulated');
  if (!str(value.runId, RUN_ID_RE)) return fail('run_id');
  if (!str(value.eventId, ENTITY_ID_RE)) return fail('event_id');
  if (!str(value.checkoutId, CHECKOUT_ID_RE)) return fail('checkout_id');
  if (!isIsoTs(value.ts)) return fail('ts');
  if (!str(value[accountField], ENTITY_ID_RE)) return fail('account_id');
  return null;
}

const CHECKOUT_KEYS = ['account', 'merchantId', 'card', 'device', 'ip', 'network', 'billing', 'shipping', 'amount', 'items', 'channel'];

export function normalizeCheckoutEvent(value, { accountField = 'accountId' } = {}) {
  assertField(accountField);
  const bad = common(value, accountField, CHECKOUT_KEYS);
  if (bad) return bad;
  const a = value.account;
  if (!isObj(a) || !only(a, ['createdAt', 'country']) || !isIsoTs(a.createdAt) || a.createdAt > value.ts || !str(a.country, COUNTRY_RE)) return fail('account');
  if (!str(value.merchantId, ENTITY_ID_RE)) return fail('merchant_id');
  const c = value.card;
  if (!isObj(c) || !only(c, ['token', 'fingerprint', 'bin', 'last4']) || !str(c.token, CARD_TOKEN_RE) || !str(c.fingerprint, CARD_FINGERPRINT_RE) || !str(c.bin, /^\d{6}$/) || !str(c.last4, /^\d{4}$/)) return fail('card');
  const d = value.device;
  if (!isObj(d) || !only(d, ['fingerprint']) || !str(d.fingerprint, DEVICE_FP_RE)) return fail('device');
  if (!str(value.ip, IPV4)) return fail('ip');
  const n = value.network;
  if (!isObj(n) || !only(n, ['ipCountry', 'networkType']) || !(n.ipCountry === null || str(n.ipCountry, COUNTRY_RE)) || !(n.networkType === null || NETWORK_TYPES.includes(n.networkType))) return fail('network');
  for (const side of ['billing', 'shipping']) {
    const s = value[side];
    if (!isObj(s) || !only(s, ['hash', 'country']) || !str(s.hash, ADDRESS_HASH_RE) || !str(s.country, COUNTRY_RE)) return fail(side);
  }
  const m = value.amount;
  if (!isObj(m) || !only(m, ['value', 'currency']) || !money(m.value) || m.currency !== CURRENCY) return fail('amount');
  const it = value.items;
  if (!isObj(it) || !only(it, ['count', 'resaleClass']) || !Number.isInteger(it.count) || it.count < 1 || it.count > 100 || !RESALE_CLASSES.includes(it.resaleClass)) return fail('items');
  if (!CHANNELS.includes(value.channel)) return fail('channel');
  return {
    ok: true,
    event: {
      eventId: value.eventId, checkoutId: value.checkoutId, ts: value.ts, runId: value.runId, simulated: true, accountId: value[accountField],
      account: { createdAt: a.createdAt, country: a.country }, merchantId: value.merchantId,
      card: { token: c.token, fingerprint: c.fingerprint, bin: c.bin, last4: c.last4 },
      network: { ipCountry: n.ipCountry, networkType: n.networkType },
      billing: { hash: value.billing.hash, country: value.billing.country }, shipping: { hash: value.shipping.hash, country: value.shipping.country },
      amount: m.value, currency: m.currency, items: { count: it.count, resaleClass: it.resaleClass }, channel: value.channel
    },
    transient: { ip: value.ip, deviceFingerprint: d.fingerprint }
  };
}

export function normalizeIssuerEvent(value, { accountField = 'accountId' } = {}) {
  assertField(accountField);
  const bad = common(value, accountField, ['decision', 'responseCode', 'threeDS', 'liabilityShift']);
  if (bad) return bad;
  if (!ISSUER_DECISIONS.includes(value.decision)) return fail('decision');
  const t = value.threeDS;
  if (!isObj(t) || !only(t, ['outcome']) || !THREE_DS_OUTCOMES.includes(t.outcome)) return fail('three_ds');
  if (value.decision === 'approved' && value.responseCode !== APPROVAL_CODE) return fail('response_code');
  if (value.decision === 'declined' && !DECLINE_CODES.includes(value.responseCode)) return fail('response_code');
  if (value.decision === 'not_authorized') {
    if (value.responseCode !== null) return fail('response_code');
    if (!FAILED_THREE_DS.includes(t.outcome)) return fail('three_ds');
  }
  if (value.liabilityShift !== LIABILITY_SHIFT_OUTCOMES.includes(t.outcome)) return fail('liability_shift');
  return {
    ok: true,
    event: { eventId: value.eventId, checkoutId: value.checkoutId, ts: value.ts, runId: value.runId, simulated: true, accountId: value[accountField], decision: value.decision, responseCode: value.responseCode, threeDS: t.outcome, liabilityShift: value.liabilityShift }
  };
}
```

`backend/services/payments/constants.js`:

```js
// backend/services/payments/constants.js — Payments wiring constants (defined once, F5). Topics derive from the streaming
// privacy guard, so the producer, the consumer and the "never bridged" rule cannot drift apart.
export { PAYMENTS_CHECKOUT_TOPIC as CHECKOUT_TOPIC, PAYMENTS_ISSUER_TOPIC as ISSUER_TOPIC, PAYMENTS_DISPUTES_TOPIC as DISPUTES_TOPIC } from '../../streaming/private-topics.js';
export { RUN_ID_RE, ENTITY_ID_RE } from '../../agents/core/account-security/event-schema.js';
export { CHECKOUT_ID_RE } from '../../agents/core/payment-risk/event-schema.js';
export { errorCode } from '../../agents/core/account-security/fields.js';
export { CODE_RE, TS_RE } from '../ato/constants.js';

export const INGESTION_GROUP = 'payments-ingestion';    // KafkaJS groups payments-ingestion-payments-checkout / -payments-issuer
export const ACCOUNT_FIELD = 'buyerId';                 // the wire and storage name of the paying account
export const BUYER_ID_RE = /^BYR-[A-Za-z0-9]{4,40}$/;
export const SIM_RUN_PREFIX = 'PSIM-';
export const RISK_EVENT_DOMAIN = 'payments';
export const RISK_EVENT_TYPE = 'CHECKOUT_SCORED';       // spec §9 kind checkout_scored, in the existing upper-case convention
export const RISK_EVENT_BANDS = Object.freeze(['high', 'critical']);
export const RISK_EVENTS_MAX_PER_HOUR = 1000;
```

`backend/services/payments/hash-key.js`:

```js
// backend/services/payments/hash-key.js — the one PAYMENTS_HASH_KEY rule (plan P1 ruling 4): exactly 64 hex characters
// after trimming; missing -> hash_key_missing, malformed -> hash_key_invalid; NO fallback to any other secret. The result
// carries the secret for the caller to pass on; it must never be logged or put in a status body (only keyId is).
import { HASH_SECRET_RE, createKeyedHasher } from '../../agents/core/payment-risk/hashing.js';

export function resolvePaymentsHashKey(env = process.env) {
  const raw = env?.PAYMENTS_HASH_KEY;
  if (raw === undefined || raw === null || String(raw).trim() === '') return { ok: false, reason: 'hash_key_missing' };
  const secret = String(raw).trim();
  if (!HASH_SECRET_RE.test(secret)) return { ok: false, reason: 'hash_key_invalid' };
  return { ok: true, secret, keyId: createKeyedHasher(secret).keyId };
}
```

`backend/services/payments/config/synthetic-bins.json`:

```json
{
  "version": "synthetic-bins-v1",
  "synthetic": true,
  "note": "SYNTHETIC test data for the payments simulator. These six-digit prefixes (990001-990024, ISO/IEC 7812 major industry identifier 9) are not real issuer BINs; the brands, types, countries and issuer names are invented. No card number exists anywhere in this repository.",
  "bins": [
    { "bin": "990001", "brand": "visa", "type": "credit", "country": "US", "issuer": "Synthetic Issuer 01" },
    { "bin": "990002", "brand": "mastercard", "type": "debit", "country": "US", "issuer": "Synthetic Issuer 02" },
    { "bin": "990003", "brand": "visa", "type": "prepaid", "country": "US", "issuer": "Synthetic Issuer 03" },
    { "bin": "990004", "brand": "amex", "type": "credit", "country": "US", "issuer": "Synthetic Issuer 04" },
    { "bin": "990005", "brand": "visa", "type": "credit", "country": "GB", "issuer": "Synthetic Issuer 05" },
    { "bin": "990006", "brand": "mastercard", "type": "debit", "country": "GB", "issuer": "Synthetic Issuer 06" },
    { "bin": "990007", "brand": "visa", "type": "prepaid", "country": "GB", "issuer": "Synthetic Issuer 07" },
    { "bin": "990008", "brand": "mastercard", "type": "credit", "country": "DE", "issuer": "Synthetic Issuer 08" },
    { "bin": "990009", "brand": "visa", "type": "debit", "country": "DE", "issuer": "Synthetic Issuer 09" },
    { "bin": "990010", "brand": "mastercard", "type": "prepaid", "country": "DE", "issuer": "Synthetic Issuer 10" },
    { "bin": "990011", "brand": "visa", "type": "credit", "country": "FR", "issuer": "Synthetic Issuer 11" },
    { "bin": "990012", "brand": "mastercard", "type": "debit", "country": "FR", "issuer": "Synthetic Issuer 12" },
    { "bin": "990013", "brand": "visa", "type": "credit", "country": "CA", "issuer": "Synthetic Issuer 13" },
    { "bin": "990014", "brand": "mastercard", "type": "debit", "country": "CA", "issuer": "Synthetic Issuer 14" },
    { "bin": "990015", "brand": "visa", "type": "credit", "country": "NL", "issuer": "Synthetic Issuer 15" },
    { "bin": "990016", "brand": "mastercard", "type": "credit", "country": "ES", "issuer": "Synthetic Issuer 16" },
    { "bin": "990017", "brand": "visa", "type": "debit", "country": "IT", "issuer": "Synthetic Issuer 17" },
    { "bin": "990018", "brand": "visa", "type": "credit", "country": "AU", "issuer": "Synthetic Issuer 18" },
    { "bin": "990019", "brand": "mastercard", "type": "debit", "country": "AU", "issuer": "Synthetic Issuer 19" },
    { "bin": "990020", "brand": "jcb", "type": "credit", "country": "JP", "issuer": "Synthetic Issuer 20" },
    { "bin": "990021", "brand": "mastercard", "type": "prepaid", "country": "BR", "issuer": "Synthetic Issuer 21" },
    { "bin": "990022", "brand": "visa", "type": "credit", "country": "SG", "issuer": "Synthetic Issuer 22" },
    { "bin": "990023", "brand": "visa", "type": "debit", "country": "IN", "issuer": "Synthetic Issuer 23" },
    { "bin": "990024", "brand": "mastercard", "type": "credit", "country": "MX", "issuer": "Synthetic Issuer 24" }
  ]
}
```

`backend/services/payments/bins.js`:

```js
// backend/services/payments/bins.js — the committed SYNTHETIC BIN table (plan P1 ruling 5), validated at load. Ingestion
// derives brand, type and issuing country from it and never trusts the event; an unknown BIN is rejected.
import { readFileSync } from 'fs';
import { CARD_TYPES } from '../../agents/core/payment-risk/vocabulary.js';

const TABLE = JSON.parse(readFileSync(new URL('./config/synthetic-bins.json', import.meta.url), 'utf8'));
if (TABLE.synthetic !== true) throw new Error('the BIN table must be marked synthetic');
const seen = new Set();
for (const b of TABLE.bins) {
  if (!/^99\d{4}$/.test(b.bin) || seen.has(b.bin) || !CARD_TYPES.includes(b.type) || !/^[A-Z]{2}$/.test(b.country) || !/^[a-z]{2,12}$/.test(b.brand)) throw new Error(`invalid synthetic BIN row ${b.bin}`);
  seen.add(b.bin);
}
export const BIN_TABLE_VERSION = TABLE.version;
export const BINS = Object.freeze(TABLE.bins.map(b => Object.freeze({ ...b })));
const BY_BIN = new Map(BINS.map(b => [b.bin, b]));
export const binInfo = (bin) => BY_BIN.get(String(bin ?? '')) ?? null;
/** Issuing countries whose issuers require 3-D Secure above $30 in the issuer simulator (strong customer authentication). */
export const SCA_COUNTRIES = Object.freeze(['GB', 'DE', 'FR', 'NL', 'ES', 'IT']);
```

`backend/services/payments/mask.js`:

```js
// backend/services/payments/mask.js — every admin view goes through these (R8). Open views carry no ids at all.
export const maskBuyerId = (id) => { const s = String(id ?? ''); return /^BYR-[A-Za-z0-9]{4,40}$/.test(s) ? `BYR-…${s.slice(-4)}` : null; };
export const maskLast4 = (last4) => (/^\d{4}$/.test(String(last4 ?? '')) ? `•••• ${last4}` : '••••');
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npx vitest run backend/agents/core/payment-risk backend/services/payments backend/streaming/__tests__ backend/services/ato/__tests__/topic-privacy.test.js`
Expected: PASS (the ATO topic-privacy test uses `toContain`, unaffected).

- [ ] **Step 5: Commit**

```bash
git add backend/agents/core/payment-risk/event-schema.js backend/agents/core/payment-risk/__tests__/event-schema.test.js backend/services/payments backend/streaming/private-topics.js backend/streaming/__tests__/private-topics.test.js
git commit -m "feat(payments): checkout/issuer event schema, private payments topics, hash-key rule, synthetic BIN table, masks

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 5: Stores, the checkout history, the read-only ATO linkage and the scoring wiring

**Files:**
- Create: `backend/services/payments/stores.js`, `history.js`, `ato-linkage.js`, `scoring.js`
- Test: `backend/services/payments/__tests__/stores.test.js`, `ato-linkage.test.js`, `scoring.test.js`

**Interfaces:**
- Consumes: `rowData`, `assertField`, `queryAllByRun` (`fields.js:6,16,33`); `EventStore` (`account-security/events.js:11-48`); `validateWeights`, `scoreCheckout` (Task 2); `fakeQueryDb` (`agents/core/safety/__tests__/helpers/fake-query-db.js`).
- Produces:
  - `stores.js`: `PRIOR_FIELDS` (`{ card: 'cardFingerprint', device: 'deviceKey', ip: 'ipKey', bin: 'bin', shipping: 'shippingHash', account: 'buyerId' }`); `CheckoutStore({ getDb })` with `get(id)`, `put(row)`, `listPrior({ field, key, sinceIso, untilIso, cap }) → { rows, truncated }`, `listWindow({ sinceIso, untilIso, limit }) → { checkouts (newest first), truncated }`, `listByRun(runId)`; `ScoreStore({ getDb })` with `get`, `put`, `listWindow({ sinceIso, untilIso, band, limit }) → { scores (newest first), truncated }`, `listByRun`; `CardStore({ getDb })` with `get(token)`, `upsert({ cardToken, fingerprint, bin, last4, brand, type, country, ts, runId, simulated })`, `listByRun`.
  - `history.js`: `CheckoutHistory({ checkouts, linkage })` implementing the core history interface (Task 2).
  - `ato-linkage.js`: `ATO_LINKAGE_DAYS = 7`, `ATO_LINKAGE_SCAN = 200`, `AtoLinkage({ getDb })` with `check({ ip, ts }) → { linked } | null` (never throws) and `status() → { linkageChecked, linkageLinked, linkageFailures, linkageLastFailureCode }`.
  - `scoring.js`: `ACTIVE_WEIGHTS_FILE`, `weightsUrl(file)`, `loadPaymentsWeights(file) → frozen weights` (codes `ENOENT` / `weights_parse` / `weights_schema`), `PAYMENTS_WEIGHTS`, `createPaymentsScorer({ weights }) → { weights, score(event, history, transient) }`.

- [ ] **Step 1: Write the failing tests**

`backend/services/payments/__tests__/stores.test.js`:

```js
// Task 5: ts-bounded reads (db_ops.query orders by insertion), caps, card first-seen, history mapping.
import { describe, it, expect } from 'vitest';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';
import { CheckoutStore, ScoreStore, CardStore, PRIOR_FIELDS } from '../stores.js';
import { CheckoutHistory } from '../history.js';

const row = (i, over = {}) => ({ checkoutId: `CHK-S-${String(i).padStart(6, '0')}`, eventId: `PCE-S-${i}`, ts: `2026-12-10T11:${String(i).padStart(2, '0')}:00.000Z`, runId: 'PSIM-S', simulated: true, buyerId: 'BYR-ABCDEFGHIJ', cardFingerprint: 'cfp_' + 'a'.repeat(32), deviceKey: 'dvk_' + 'a'.repeat(32), ipKey: 'ipk_' + 'a'.repeat(32), bin: '990001', shippingHash: 'adr_' + 'a'.repeat(32), amount: 10, issuer: null, ...over });

describe('CheckoutStore', () => {
  it('listPrior bounds ts in the WHERE clause, keeps the newest `cap` rows ascending and flags truncation', async () => {
    const db = fakeQueryDb();
    const s = new CheckoutStore({ getDb: () => db });
    for (let i = 0; i < 6; i++) await s.put(row(i));
    await s.put({ checkoutId: 'CHK-S-STUB', runId: 'PSIM-S', simulated: true, buyerId: 'BYR-ABCDEFGHIJ', pendingCheckout: true, issuer: { eventId: 'x' } });   // stub: no ts
    const r = await s.listPrior({ field: PRIOR_FIELDS.card, key: 'cfp_' + 'a'.repeat(32), sinceIso: '2026-12-10T11:01:00.000Z', untilIso: '2026-12-10T11:05:00.000Z', cap: 2 });
    expect(r.rows.map(x => x.ts)).toEqual(['2026-12-10T11:03:00.000Z', '2026-12-10T11:04:00.000Z']);
    expect(r.truncated).toBe(true);
    const q = db.calls.find(c => c.op === 'query');
    expect(q.where).toBe("data->>'cardFingerprint' = ? AND data->>'ts' >= ? AND data->>'ts' < ?");
    expect(q.limit).toBe(3);
    await expect(s.listPrior({ field: "x' OR 1", key: 'k', sinceIso: 'a', untilIso: 'b', cap: 1 })).rejects.toThrow();
  });
  it('listWindow skips issuer-only stubs and returns newest first', async () => {
    const db = fakeQueryDb();
    const s = new CheckoutStore({ getDb: () => db });
    for (let i = 0; i < 3; i++) await s.put(row(i));
    await s.put({ checkoutId: 'CHK-S-STUB', pendingCheckout: true, runId: 'PSIM-S', simulated: true });
    const w = await s.listWindow({ sinceIso: '2026-12-10T11:00:00.000Z', limit: 10 });
    expect(w.checkouts.map(c => c.checkoutId)).toEqual(['CHK-S-000002', 'CHK-S-000001', 'CHK-S-000000']);
    expect(w.truncated).toBe(false);
  });
});

describe('ScoreStore and CardStore', () => {
  it('scores filter by band within the window', async () => {
    const db = fakeQueryDb();
    const s = new ScoreStore({ getDb: () => db });
    await s.put({ checkoutId: 'CHK-A', ts: '2026-12-10T11:00:00.000Z', band: 'high', value: 70, runId: 'R', simulated: true });
    await s.put({ checkoutId: 'CHK-B', ts: '2026-12-10T11:01:00.000Z', band: 'low', value: 5, runId: 'R', simulated: true });
    expect((await s.listWindow({ sinceIso: '2026-12-10T00:00:00.000Z', band: 'high', limit: 10 })).scores.map(x => x.checkoutId)).toEqual(['CHK-A']);
    expect((await s.get('CHK-B')).value).toBe(5);
  });
  it('a card keeps its first-seen time across upserts', async () => {
    const db = fakeQueryDb();
    const c = new CardStore({ getDb: () => db });
    const card = { cardToken: 'ctok_' + 'a'.repeat(24), fingerprint: 'cfp_' + 'a'.repeat(32), bin: '990001', last4: '4242', brand: 'visa', type: 'credit', country: 'US', runId: 'R', simulated: true };
    await c.upsert({ ...card, ts: '2026-12-10T11:00:00.000Z' });
    await c.upsert({ ...card, ts: '2026-12-10T12:00:00.000Z' });
    await c.upsert({ ...card, ts: '2026-12-10T10:00:00.000Z' });   // an earlier event delivered late
    expect(await c.get(card.cardToken)).toMatchObject({ firstSeenAt: '2026-12-10T10:00:00.000Z', lastSeenAt: '2026-12-10T12:00:00.000Z' });
  });
});

describe('CheckoutHistory', () => {
  it('maps buyerId to the core accountId and passes the linkage through', async () => {
    const db = fakeQueryDb();
    const checkouts = new CheckoutStore({ getDb: () => db });
    await checkouts.put(row(1, { issuer: { eventId: 'I', ts: '2026-12-10T11:01:02.000Z', decision: 'approved', responseCode: '00', threeDS: 'not_attempted', liabilityShift: false } }));
    const h = new CheckoutHistory({ checkouts, linkage: { check: async ({ ip }) => ({ linked: ip === '198.19.0.1' }) } });
    const r = await h.listPrior({ by: 'account', key: 'BYR-ABCDEFGHIJ', sinceIso: '2026-12-10T00:00:00.000Z', untilIso: '2026-12-10T12:00:00.000Z', cap: 10 });
    expect(r.rows[0]).toMatchObject({ accountId: 'BYR-ABCDEFGHIJ', cardFingerprint: 'cfp_' + 'a'.repeat(32), issuer: { decision: 'approved' } });
    expect(r.rows[0].buyerId).toBeUndefined();
    expect(await h.linkage({ ip: '198.19.0.1', ts: 'x' })).toEqual({ linked: true });
    expect(await new CheckoutHistory({ checkouts, linkage: null }).linkage({ ip: '1.1.1.1', ts: 'x' })).toBeNull();
    await expect(h.listPrior({ by: 'pan', key: 'x', sinceIso: 'a', untilIso: 'b', cap: 1 })).rejects.toThrow(/unknown history key/);
  });
});
```

`backend/services/payments/__tests__/ato-linkage.test.js`:

```js
// Ruling 9: ATO linkage = the IP appeared on an ATO auth event scored high in the previous 7 days. Read-only; fail-open.
import { describe, it, expect } from 'vitest';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';
import { AtoLinkage } from '../ato-linkage.js';

const TS = '2026-12-10T12:00:00.000Z';
const ev = (id, ip, ts, band) => ({ eventId: id, sellerId: 'SLR-X', type: 'LOGIN_SUCCESS', ip, ts, score: band ? { value: 80, band } : null });

describe('AtoLinkage', () => {
  it('links only a high-band event on the same IP inside the 7-day window before the checkout', async () => {
    const db = fakeQueryDb();
    await db.insert('auth_events', 'event_id', 'A1', ev('A1', '198.19.0.1', '2026-12-08T00:00:00.000Z', 'high'));
    await db.insert('auth_events', 'event_id', 'A2', ev('A2', '198.19.0.2', '2026-12-08T00:00:00.000Z', 'grey'));
    await db.insert('auth_events', 'event_id', 'A3', ev('A3', '198.19.0.3', '2026-12-01T00:00:00.000Z', 'high'));   // older than 7 days
    await db.insert('auth_events', 'event_id', 'A4', ev('A4', '198.19.0.4', '2026-12-10T13:00:00.000Z', 'high'));   // after the checkout
    const l = new AtoLinkage({ getDb: () => db });
    const linked = async (ip) => (await l.check({ ip, ts: TS })).linked;
    expect([await linked('198.19.0.1'), await linked('198.19.0.2'), await linked('198.19.0.3'), await linked('198.19.0.4'), await linked('100.72.0.1')]).toEqual([true, false, false, false, false]);
    expect(db.calls.filter(c => c.op !== 'query' && c.op !== 'insert')).toEqual([]);
    expect(db.calls.filter(c => c.op === 'insert' && c.table !== 'auth_events')).toEqual([]);   // never writes
    expect(l.status()).toMatchObject({ linkageChecked: 5, linkageLinked: 1, linkageFailures: 0 });
  });
  it('an unreadable auth_events is fail-open: null, counted by code, never thrown', async () => {
    const l = new AtoLinkage({ getDb: () => ({ query: async () => { throw Object.assign(new Error('relation "auth_events" does not exist password=x'), { code: '42P01' }); } }) });
    expect(await l.check({ ip: '198.19.0.1', ts: TS })).toBeNull();
    expect(l.status()).toMatchObject({ linkageFailures: 1, linkageLastFailureCode: '42P01' });
    expect(JSON.stringify(l.status())).not.toContain('password');
  });
  it('no IP -> null without a read', async () => {
    const db = fakeQueryDb();
    expect(await new AtoLinkage({ getDb: () => db }).check({ ip: null, ts: TS })).toBeNull();
    expect(db.calls).toEqual([]);
  });
});
```

`backend/services/payments/__tests__/scoring.test.js`:

```js
// Task 5: the active weights file lives in the core weights directory and validates; bad files carry codes.
import { describe, it, expect } from 'vitest';
import { writeFileSync, mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { pathToFileURL } from 'url';
import { ACTIVE_WEIGHTS_FILE, PAYMENTS_WEIGHTS, loadPaymentsWeights, createPaymentsScorer, weightsUrl } from '../scoring.js';
import { MemoryCheckoutHistory } from '../../../agents/core/payment-risk/__tests__/helpers/memory-history.js';

describe('payments scoring wiring', () => {
  it('loads the active weights from agents/core/payment-risk/weights', () => {
    expect(ACTIVE_WEIGHTS_FILE).toMatch(/^pay-weights-v\d+\.json$/);
    expect(weightsUrl(ACTIVE_WEIGHTS_FILE).pathname).toContain('/agents/core/payment-risk/weights/');
    expect(PAYMENTS_WEIGHTS.version).toBe(ACTIVE_WEIGHTS_FILE.replace('.json', ''));
    expect(Object.isFrozen(PAYMENTS_WEIGHTS)).toBe(true);
  });
  it('bad files fail with a code', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'payw-'));
    writeFileSync(path.join(dir, 'a.json'), '{ nope');
    writeFileSync(path.join(dir, 'b.json'), JSON.stringify({ version: 'x', featuresVersion: 'pay-features-v1', weights: {} }));
    const codeOf = (f) => { try { loadPaymentsWeights(pathToFileURL(path.join(dir, f))); return null; } catch (e) { return e.code; } };
    expect(codeOf('a.json')).toBe('weights_parse');
    expect(codeOf('b.json')).toBe('weights_schema');
    expect(codeOf('missing.json')).toBe('ENOENT');
  });
  it('scores through the core with the transient IP', async () => {
    const s = createPaymentsScorer();
    const e = { eventId: 'E', checkoutId: 'CHK-1', ts: '2026-12-10T12:00:00.000Z', accountId: 'BYR-ABCD', account: { createdAt: '2026-01-01T00:00:00.000Z', country: 'US' }, card: { fingerprint: 'cfp_' + 'a'.repeat(32), bin: '990001' }, cardInfo: { type: 'credit', country: 'US' }, deviceKey: 'dvk_' + 'a'.repeat(32), ipKey: 'ipk_' + 'a'.repeat(32), network: { ipCountry: 'US', networkType: 'residential' }, billing: { hash: 'adr_' + 'a'.repeat(32), country: 'US' }, shipping: { hash: 'adr_' + 'a'.repeat(32), country: 'US' }, amount: 20, items: { count: 1, resaleClass: 'low' } };
    const r = await s.score(e, new MemoryCheckoutHistory({ linked: ['198.19.0.9'] }), { ip: '198.19.0.9' });
    expect(r.raw.ato_linked_ip).toBe(1);
    expect(r.weightsVersion).toBe(PAYMENTS_WEIGHTS.version);
  });
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npx vitest run backend/services/payments/__tests__/stores.test.js backend/services/payments/__tests__/ato-linkage.test.js backend/services/payments/__tests__/scoring.test.js`
Expected: FAIL (modules missing).

- [ ] **Step 3: Implement**

`backend/services/payments/stores.js`:

```js
// backend/services/payments/stores.js — pay_checkouts, pay_scores and pay_cards (plan P1 rulings 7, 11). Every limited read
// bounds ts in its WHERE clause (db_ops.query orders by insertion time, database-pg.js:110-119) and is re-filtered in JS.
// Issuer-only stub rows (pendingCheckout) carry no ts, so window and history reads never see them.
import { assertField, rowData, queryAllByRun } from '../../agents/core/account-security/fields.js';

export const PRIOR_FIELDS = Object.freeze({ card: 'cardFingerprint', device: 'deviceKey', ip: 'ipKey', bin: 'bin', shipping: 'shippingHash', account: 'buyerId' });
const asc = (a, b) => String(a.ts).localeCompare(String(b.ts)) || String(a.checkoutId).localeCompare(String(b.checkoutId));
const desc = (a, b) => asc(b, a);
const hasTs = (r) => r && typeof r.ts === 'string';

async function windowRead(db, table, { sinceIso, untilIso = null, extra = null, limit }) {
  const where = ["data->>'ts' >= ?"];
  const params = [sinceIso];
  if (untilIso) { where.push("data->>'ts' < ?"); params.push(untilIso); }
  if (extra) { where.push(`data->>'${assertField(extra.field)}' = ?`); params.push(extra.value); }
  const rows = (await db.query(table, where.join(' AND '), params, limit + 1)).map(rowData)
    .filter(r => hasTs(r) && r.ts >= sinceIso && (!untilIso || r.ts < untilIso) && (!extra || String(r[extra.field]) === String(extra.value)))
    .sort(desc);
  return { rows: rows.slice(0, limit), truncated: rows.length > limit };
}

export class CheckoutStore {
  constructor({ getDb }) { this.getDb = getDb; }
  async get(checkoutId) { return checkoutId ? rowData(await this.getDb().getById('pay_checkouts', 'checkout_id', checkoutId)) : null; }
  async put(row) { await this.getDb().insert('pay_checkouts', 'checkout_id', row.checkoutId, row); return row; }
  async listPrior({ field, key, sinceIso, untilIso, cap }) {
    assertField(field);
    const rows = (await this.getDb().query('pay_checkouts', `data->>'${field}' = ? AND data->>'ts' >= ? AND data->>'ts' < ?`, [key, sinceIso, untilIso], cap + 1)).map(rowData)
      .filter(r => hasTs(r) && String(r[field]) === String(key) && r.ts >= sinceIso && r.ts < untilIso)
      .sort(asc);
    return { rows: rows.slice(-cap), truncated: rows.length > cap };
  }
  async listWindow({ sinceIso, untilIso = null, limit }) { const { rows, truncated } = await windowRead(this.getDb(), 'pay_checkouts', { sinceIso, untilIso, limit }); return { checkouts: rows, truncated }; }
  listByRun(runId) { return queryAllByRun(this.getDb(), 'pay_checkouts', runId); }
}

export class ScoreStore {
  constructor({ getDb }) { this.getDb = getDb; }
  async get(checkoutId) { return checkoutId ? rowData(await this.getDb().getById('pay_scores', 'checkout_id', checkoutId)) : null; }
  async put(row) { await this.getDb().insert('pay_scores', 'checkout_id', row.checkoutId, row); return row; }
  async listWindow({ sinceIso, untilIso = null, band = null, limit }) { const { rows, truncated } = await windowRead(this.getDb(), 'pay_scores', { sinceIso, untilIso, extra: band ? { field: 'band', value: band } : null, limit }); return { scores: rows, truncated }; }
  listByRun(runId) { return queryAllByRun(this.getDb(), 'pay_scores', runId); }
}

export class CardStore {
  constructor({ getDb }) { this.getDb = getDb; }
  async get(cardToken) { return cardToken ? rowData(await this.getDb().getById('pay_cards', 'card_token', cardToken)) : null; }
  /** One row per token: keyed fingerprint, BIN, last 4, brand, type, issuing country; first/last seen by event time. */
  async upsert({ cardToken, fingerprint, bin, last4, brand, type, country, ts, runId, simulated }) {
    const cur = await this.get(cardToken);
    const firstSeenAt = cur?.firstSeenAt && cur.firstSeenAt < ts ? cur.firstSeenAt : ts;
    const lastSeenAt = cur?.lastSeenAt && cur.lastSeenAt > ts ? cur.lastSeenAt : ts;
    const row = { cardToken, fingerprint, bin, last4, brand, type, country, firstSeenAt, lastSeenAt, runId: cur?.runId ?? runId, simulated: simulated === true };
    await this.getDb().insert('pay_cards', 'card_token', cardToken, row);
    return row;
  }
  listByRun(runId) { return queryAllByRun(this.getDb(), 'pay_cards', runId); }
}
```

`backend/services/payments/history.js`:

```js
// backend/services/payments/history.js — the core history interface (payment-risk/context.js) over pay_checkouts. Maps the
// stored buyerId to the core's accountId; the linkage source is injected (ato-linkage.js in production, null offline).
import { PRIOR_FIELDS } from './stores.js';

const toCoreRow = (r) => ({ ts: r.ts, checkoutId: r.checkoutId, accountId: r.buyerId, cardFingerprint: r.cardFingerprint, deviceKey: r.deviceKey, ipKey: r.ipKey, bin: r.bin, shippingHash: r.shippingHash, amount: r.amount, issuer: r.issuer ?? null });

export class CheckoutHistory {
  constructor({ checkouts, linkage = null }) { this.checkouts = checkouts; this.linkageSource = linkage; }
  async listPrior({ by, key, sinceIso, untilIso, cap }) {
    const field = PRIOR_FIELDS[by];
    if (!field) throw new Error(`unknown history key: ${by}`);
    const { rows, truncated } = await this.checkouts.listPrior({ field, key, sinceIso, untilIso, cap });
    return { rows: rows.map(toCoreRow), truncated };
  }
  async linkage({ ip, ts }) { return this.linkageSource ? this.linkageSource.check({ ip, ts }) : null; }
}
```

`backend/services/payments/ato-linkage.js`:

```js
// backend/services/payments/ato-linkage.js — plan P1 ruling 9. "ATO-linked" = the checkout IP appeared on an ATO auth event
// whose STORED score band is high in the 7 days before the checkout. Read-only, through the core EventStore (indexed by ip
// + ts, events.js:37-48); this is ATO detection output, never ATO ground truth. Fail-open: any read error returns null (the
// feature is then missing and the score records inputsUnavailable) and is counted by code only.
import { EventStore } from '../../agents/core/account-security/events.js';
import { errorCode } from './constants.js';

export const ATO_LINKAGE_DAYS = 7;
export const ATO_LINKAGE_SCAN = 200;

export class AtoLinkage {
  constructor({ getDb }) {
    this.events = new EventStore({ getDb });
    this.stats = { linkageChecked: 0, linkageLinked: 0, linkageFailures: 0, linkageLastFailureCode: null };
  }
  async check({ ip, ts }) {
    if (!ip || !ts) return null;
    this.stats.linkageChecked++;
    try {
      const sinceIso = new Date(Date.parse(ts) - ATO_LINKAGE_DAYS * 86400e3).toISOString();
      const rows = await this.events.list({ by: 'ip', key: ip, sinceIso, untilIso: ts, limit: ATO_LINKAGE_SCAN });
      const linked = rows.some(e => e?.score?.band === 'high');
      if (linked) this.stats.linkageLinked++;
      return { linked };
    } catch (err) {
      this.stats.linkageFailures++;
      this.stats.linkageLastFailureCode = errorCode(err);
      return null;
    }
  }
  status() { return { ...this.stats }; }
}
```

`backend/services/payments/scoring.js`:

```js
// backend/services/payments/scoring.js — the payments wiring of the scoring core: the ACTIVE versioned weights file (in
// agents/core/payment-risk/weights/, plan P1 ruling 10) and the scorer handed to ingestion. A bad file carries a code
// (ENOENT, weights_parse, weights_schema); boot loads this module lazily, so it never stops the gateway.
import { readFileSync } from 'fs';
import { validateWeights } from '../../agents/core/payment-risk/scorer.js';
import { scoreCheckout } from '../../agents/core/payment-risk/score-event.js';

// Switched by Task 10 only when the held-out targets are met (plan ruling 16).
export const ACTIVE_WEIGHTS_FILE = 'pay-weights-v0.json';
export const weightsUrl = (file) => new URL(`../../agents/core/payment-risk/weights/${file}`, import.meta.url);

export function loadPaymentsWeights(url = weightsUrl(ACTIVE_WEIGHTS_FILE)) {
  const text = readFileSync(url, 'utf8');
  let parsed;
  try { parsed = JSON.parse(text); } catch (err) { throw Object.assign(new Error('weights file is not valid JSON', { cause: err }), { code: 'weights_parse' }); }
  try { return Object.freeze(validateWeights(parsed)); } catch (err) { throw Object.assign(err, { code: 'weights_schema' }); }
}
export const PAYMENTS_WEIGHTS = loadPaymentsWeights();

export function createPaymentsScorer({ weights = PAYMENTS_WEIGHTS } = {}) {
  return { weights, score: (event, history, transient) => scoreCheckout({ event, history, transient, weights }) };
}
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npx vitest run backend/services/payments`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add backend/services/payments
git commit -m "feat(payments): checkout/score/card stores, checkout history, read-only ATO linkage, scoring wiring

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 6: Ingestion (checkout + issuer, order-independent merge, idempotent, PAN guard) and `risk_events`

**Files:**
- Create: `backend/services/payments/ingestion.js`, `risk-events.js`
- Test: `backend/services/payments/__tests__/ingestion.test.js`, `risk-events.test.js`

**Interfaces:**
- Consumes: Tasks 1–5; `percentiles`; `ENTITY_ID_RE`; `toLetters`.
- Produces:
  - `ingestion.js`: `toStoredCheckout(event, issuer, ingestedAt) → row`; `PaymentsIngestion` with `ingest(topic, raw) → { status: 'ingested' | 'pending' | 'duplicate' | 'rejected' | 'failed', eventId, checkoutId?, band?, reason? }`, `start({ streaming })`, `stop()`, `status()`, `groups` (`[{ topic, group }]`); `createPaymentsIngestion({ getDb, secret, scorer, weights, groupId, pollMs, log, clock, riskEventsEnabled, linkage })` (throws `hash_key_invalid` for a bad secret).
  - The stored `pay_checkouts` row: `{ checkoutId, eventId, ts, runId, simulated, buyerId, accountCreatedAt, accountCountry, merchantId, cardToken, cardFingerprint, bin, last4, cardBrand, cardType, cardCountry, deviceKey, ipKey, ipCountry, networkType, billingHash, billingCountry, shippingHash, shippingCountry, amount, currency, itemCount, resaleClass, channel, issuer, ingestedAt }`; an issuer-only stub `{ checkoutId, runId, simulated, buyerId, pendingCheckout: true, issuer }`; `issuer = { eventId, ts, decision, responseCode, threeDS, liabilityShift }`.
  - The `pay_scores` row: `{ checkoutId, ts, runId, simulated, merchantId, value, band, floors, factors, weightsVersion, featuresVersion, bands, inputsUnavailable, truncated, computedMs }`.
  - `risk-events.js`: `riskEventIdFor(checkoutId)`, `riskEventRow(eventId, checkout, score)`, `createRiskEventWriter({ getDb, clock, enabled, maxPerHour }) → { write({ checkout, score }) → 'written' | 'exists' | 'skipped_band' | 'capped' | 'disabled' }`.

- [ ] **Step 1: Write the failing tests**

`backend/services/payments/__tests__/risk-events.test.js`:

```js
// Ruling 12: high/critical only, deterministic digit-free id, no identity data, bounded, never through emitRiskEvent.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';
import { createRiskEventWriter, riskEventIdFor } from '../risk-events.js';

const checkout = (id = 'CHK-R-000001') => ({ checkoutId: id, ts: '2026-12-10T12:00:00.000Z', runId: 'PSIM-R', simulated: true, merchantId: 'SLR-ONE', buyerId: 'BYR-ABCDEFGHIJ', cardToken: 'ctok_x', cardFingerprint: 'cfp_x', billingHash: 'adr_x', deviceKey: 'dvk_x', ipKey: 'ipk_x' });
const score = (band) => ({ value: band === 'low' ? 10 : 75, band, weightsVersion: 'pay-weights-v0', featuresVersion: 'pay-features-v1' });

describe('risk events', () => {
  it('writes exactly the whitelisted row for high and critical only', async () => {
    const db = fakeQueryDb();
    const w = createRiskEventWriter({ getDb: () => db });
    expect(await w.write({ checkout: checkout(), score: score('low') })).toBe('skipped_band');
    expect(await w.write({ checkout: checkout(), score: score('grey') })).toBe('skipped_band');
    expect(await w.write({ checkout: checkout(), score: score('high') })).toBe('written');
    expect(await w.write({ checkout: checkout(), score: score('high') })).toBe('exists');
    expect(await w.write({ checkout: checkout('CHK-R-000002'), score: score('critical') })).toBe('written');
    const rows = [...db.tables.get('risk_events').values()].map(r => r.data);
    expect(rows).toHaveLength(2);
    expect(Object.keys(rows[0]).sort()).toEqual(['createdAt', 'domain', 'eventId', 'eventType', 'metadata', 'riskScore', 'runId', 'sellerId', 'simulated']);
    expect(Object.keys(rows[0].metadata).sort()).toEqual(['band', 'checkoutId', 'featuresVersion', 'weightsVersion']);
    expect(rows[0]).toMatchObject({ domain: 'payments', eventType: 'CHECKOUT_SCORED', sellerId: 'SLR-ONE', createdAt: '2026-12-10T12:00:00.000Z', runId: 'PSIM-R', simulated: true });
    expect(JSON.stringify(rows)).not.toMatch(/BYR-|ctok_|cfp_|adr_|dvk_|ipk_/);
    expect(riskEventIdFor('CHK-R-000001')).toMatch(/^RE-PAY-[a-p]{16}$/);
  });
  it('caps at maxPerHour in a rolling hour and can be disabled', async () => {
    let now = Date.parse('2026-12-10T12:00:00.000Z');
    const db = fakeQueryDb();
    const w = createRiskEventWriter({ getDb: () => db, clock: () => now, maxPerHour: 2 });
    const r = [];
    for (let i = 1; i <= 3; i++) r.push(await w.write({ checkout: checkout(`CHK-R-00000${i}`), score: score('high') }));
    expect(r).toEqual(['written', 'written', 'capped']);
    now += 3600e3 + 1;
    expect(await w.write({ checkout: checkout('CHK-R-000009'), score: score('high') })).toBe('written');
    expect(await createRiskEventWriter({ getDb: () => db, enabled: false }).write({ checkout: checkout('CHK-R-000010'), score: score('high') })).toBe('disabled');
  });
  it('never uses emitRiskEvent (it publishes to the WebSocket bus)', () => {
    const src = readFileSync(new URL('../risk-events.js', import.meta.url), 'utf8') + readFileSync(new URL('../ingestion.js', import.meta.url), 'utf8');
    expect(src).not.toMatch(/from\s+['"][^'"]*(emit-event|event-bus)[^'"]*['"]|emitRiskEvent\(/);
  });
});
```

`backend/services/payments/__tests__/ingestion.test.js`:

```js
// Rulings 3, 6, 11: validation (PAN guard first), commit marker last, order-independent issuer merge, idempotency,
// keyed device / IP only, no raw identity anywhere in storage or logs, retry once then failed, fail-open linkage.
import { describe, it, expect, vi } from 'vitest';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';
import { createPaymentsIngestion, PaymentsIngestion } from '../ingestion.js';
import { CHECKOUT_TOPIC, ISSUER_TOPIC, DISPUTES_TOPIC } from '../constants.js';
import { checkoutEvent, issuerEvent, TEST_KEY, hasher } from './helpers/events.js';
import { withCheckDigit } from '../../../agents/core/payment-risk/__tests__/helpers/luhn.js';

const setup = (over = {}) => {
  const db = fakeQueryDb();
  const logs = [];
  const ing = createPaymentsIngestion({ getDb: () => db, secret: TEST_KEY, linkage: null, log: (m) => logs.push(m), clock: () => Date.parse('2026-12-10T12:05:00.000Z'), ...over });
  return { db, ing, logs };
};
const all = (db) => JSON.stringify([...db.tables.entries()].map(([t, m]) => [t, [...m.values()].map(r => r.data)]));

describe('checkout ingestion', () => {
  it('ingests: card, score and the checkout row LAST; keyed device and IP; no raw identity stored', async () => {
    const { db, ing } = setup();
    const r = await ing.ingest(CHECKOUT_TOPIC, checkoutEvent());
    expect(r).toMatchObject({ status: 'ingested', checkoutId: 'CHK-TEST-000001' });
    const inserts = db.calls.filter(c => c.op === 'insert').map(c => c.table);
    expect(inserts).toEqual(['pay_cards', 'pay_scores', 'pay_checkouts']);
    const row = [...db.tables.get('pay_checkouts').values()][0].data;
    expect(row).toMatchObject({ buyerId: 'BYR-ABCDEFGHIJ', cardBrand: 'visa', cardType: 'credit', cardCountry: 'US', deviceKey: hasher.hash('device', 'dfp_' + 'k'.repeat(24)), ipKey: hasher.hash('ip', '100.72.0.10'), issuer: null, amount: 49.99 });
    const dump = all(db);
    expect(dump).not.toContain('100.72.0.10');
    expect(dump).not.toContain('dfp_');
    const score = [...db.tables.get('pay_scores').values()][0].data;
    expect(score.raw).toBeUndefined();
    expect(score.signal).toBeUndefined();
    expect(score).toMatchObject({ checkoutId: 'CHK-TEST-000001', weightsVersion: expect.stringMatching(/^pay-weights-v/), featuresVersion: 'pay-features-v1' });
    expect(ing.status()).toMatchObject({ ingested: 1, received: 1, keyId: hasher.keyId });
  });
  it('a re-delivered event is a duplicate (no write); another event for the same checkout is a conflict', async () => {
    const { db, ing } = setup();
    await ing.ingest(CHECKOUT_TOPIC, checkoutEvent());
    const writes = db.calls.filter(c => c.op === 'insert').length;
    expect(await ing.ingest(CHECKOUT_TOPIC, JSON.stringify(checkoutEvent()))).toMatchObject({ status: 'duplicate' });
    expect(await ing.ingest(CHECKOUT_TOPIC, checkoutEvent({ eventId: 'PCE-TEST-OTHER' }))).toMatchObject({ status: 'rejected', reason: 'checkout_conflict' });
    expect(db.calls.filter(c => c.op === 'insert').length).toBe(writes);
  });
  it('rejects PAN-like values, unknown fields, unknown BINs and unknown topics before writing anything; logs never carry values', async () => {
    const { db, ing, logs } = setup();
    const pan = withCheckDigit('4' + '2'.repeat(14));
    const cases = [
      [CHECKOUT_TOPIC, checkoutEvent({ merchantId: pan }), 'pan_like_value'],
      [CHECKOUT_TOPIC, { ...checkoutEvent(), cardNumber: 'x' }, 'unknown_field'],
      [CHECKOUT_TOPIC, checkoutEvent({ card: { ...checkoutEvent().card, bin: '411111' } }), 'unknown_bin'],
      [DISPUTES_TOPIC, checkoutEvent(), 'unknown_topic'],
      [CHECKOUT_TOPIC, 'not json', 'not_an_object']
    ];
    for (const [topic, value, reason] of cases) expect(await ing.ingest(topic, value)).toMatchObject({ status: 'rejected', reason });
    expect(db.calls.filter(c => c.op === 'insert')).toEqual([]);
    expect(ing.status().rejectedBy).toMatchObject({ pan_like_value: 1, unknown_field: 1, unknown_bin: 1, unknown_topic: 1, not_an_object: 1 });
    expect(JSON.stringify(logs)).not.toContain(pan);
  });
});

describe('issuer merge (ruling 6)', () => {
  it('issuer after checkout merges into the row; a re-delivery is a duplicate; another issuer event conflicts', async () => {
    const { db, ing } = setup();
    await ing.ingest(CHECKOUT_TOPIC, checkoutEvent());
    expect(await ing.ingest(ISSUER_TOPIC, issuerEvent())).toMatchObject({ status: 'ingested' });
    const row = [...db.tables.get('pay_checkouts').values()][0].data;
    expect(row.issuer).toEqual({ eventId: 'PIE-TEST-000001', ts: '2026-12-10T12:00:02.000Z', decision: 'approved', responseCode: '00', threeDS: 'frictionless', liabilityShift: true });
    expect(row.eventId).toBe('PCE-TEST-000001');
    expect(await ing.ingest(ISSUER_TOPIC, issuerEvent())).toMatchObject({ status: 'duplicate' });
    expect(await ing.ingest(ISSUER_TOPIC, issuerEvent({ eventId: 'PIE-TEST-OTHER' }))).toMatchObject({ status: 'rejected', reason: 'issuer_conflict' });
  });
  it('issuer BEFORE checkout creates a stub the checkout merges into (order-independent)', async () => {
    const { db, ing } = setup();
    expect(await ing.ingest(ISSUER_TOPIC, issuerEvent())).toMatchObject({ status: 'pending' });
    expect([...db.tables.get('pay_checkouts').values()][0].data).toMatchObject({ pendingCheckout: true, buyerId: 'BYR-ABCDEFGHIJ' });
    expect(await ing.ingest(CHECKOUT_TOPIC, checkoutEvent())).toMatchObject({ status: 'ingested' });
    const row = [...db.tables.get('pay_checkouts').values()][0].data;
    expect(row.pendingCheckout).toBeUndefined();
    expect(row.issuer.eventId).toBe('PIE-TEST-000001');
  });
  it('an issuer event for another account or run never attaches to a checkout (adversarial)', async () => {
    const { ing } = setup();
    await ing.ingest(CHECKOUT_TOPIC, checkoutEvent());
    expect(await ing.ingest(ISSUER_TOPIC, issuerEvent({ buyerId: 'BYR-ZZZZZZZZZZ' }))).toMatchObject({ status: 'rejected', reason: 'issuer_account_mismatch' });
    expect(await ing.ingest(ISSUER_TOPIC, issuerEvent({ runId: 'PSIM-OTHER' }))).toMatchObject({ status: 'rejected', reason: 'issuer_run_mismatch' });
    const { ing: ing2 } = setup();
    await ing2.ingest(ISSUER_TOPIC, issuerEvent({ buyerId: 'BYR-ZZZZZZZZZZ' }));
    expect(await ing2.ingest(CHECKOUT_TOPIC, checkoutEvent())).toMatchObject({ status: 'rejected', reason: 'issuer_account_mismatch' });
  });
});

describe('failures, risk events, linkage', () => {
  it('a failing write is retried once, then counted as failed with a code-only log line', async () => {
    const { db, ing, logs } = setup();
    const insert = db.insert;
    let n = 0;
    db.insert = async (...a) => { if (a[0] === 'pay_scores' && n++ < 1) throw Object.assign(new Error('boom card=x'), { code: 'ECONNRESET' }); return insert(...a); };
    expect(await ing.ingest(CHECKOUT_TOPIC, checkoutEvent())).toMatchObject({ status: 'ingested' });
    expect(ing.status().retried).toBe(1);
    db.insert = async (...a) => { if (a[0] === 'pay_scores') throw Object.assign(new Error('boom card=x'), { code: 'ECONNRESET' }); return insert(...a); };
    expect(await ing.ingest(CHECKOUT_TOPIC, checkoutEvent({ eventId: 'PCE-TEST-000002', checkoutId: 'CHK-TEST-000002' }))).toMatchObject({ status: 'failed', reason: 'ECONNRESET' });
    expect(logs.at(-1)).toBe('[payments] ingest failed for PCE-TEST-000002: ECONNRESET');
  });
  it('a high-band checkout writes one risk event; a low one none; risk-event failures never fail the ingest', async () => {
    const scorer = { score: vi.fn(async () => ({ value: 90, band: 'critical', floors: [], factors: [], weightsVersion: 'w', featuresVersion: 'pay-features-v1', bands: {}, inputsUnavailable: [], truncated: [], computedMs: 1, raw: {}, signal: {} })) };
    const { db, ing } = setup({ scorer });
    await ing.ingest(CHECKOUT_TOPIC, checkoutEvent());
    expect(db.tables.get('risk_events').size).toBe(1);
    expect(ing.status().riskEvents).toBe(1);
    const broken = setup({ scorer });
    const insert = broken.db.insert;
    broken.db.insert = async (...a) => { if (a[0] === 'risk_events') throw new Error('down'); return insert(...a); };
    expect(await broken.ing.ingest(CHECKOUT_TOPIC, checkoutEvent())).toMatchObject({ status: 'ingested' });
    expect(broken.ing.status().riskEventsFailed).toBe(1);
  });
  it('linkage unavailable is fail-open: scored, recorded and counted', async () => {
    const { db, ing } = setup({ linkage: { check: async () => null, status: () => ({}) } });
    await ing.ingest(CHECKOUT_TOPIC, checkoutEvent());
    expect([...db.tables.get('pay_scores').values()][0].data.inputsUnavailable).toEqual(['ato_linkage']);
    expect(ing.status().linkageUnavailable).toBe(1);
  });
  it('a bad secret refuses to build the ingestion', () => {
    expect(() => createPaymentsIngestion({ getDb: () => fakeQueryDb(), secret: 'short' })).toThrow(/hash_key_invalid/);
  });
});

describe('consumer loop', () => {
  it('polls the checkout and issuer groups in one serial loop and stops cleanly', async () => {
    const polled = [];
    const group = (topic) => ({ addConsumer: vi.fn(), removeConsumer: vi.fn(), poll: vi.fn(async () => { polled.push(topic); return topic === CHECKOUT_TOPIC ? [{ value: checkoutEvent() }] : []; }) });
    const streaming = { createConsumerGroup: vi.fn((_g, topic) => group(topic)) };
    const { ing } = setup();
    ing.pollMs = 5;
    await ing.start({ streaming });
    expect(streaming.createConsumerGroup.mock.calls.map(c => c[1])).toEqual([CHECKOUT_TOPIC, ISSUER_TOPIC]);
    await new Promise(r => setTimeout(r, 30));
    await ing.stop();
    expect(polled.slice(0, 2)).toEqual([CHECKOUT_TOPIC, ISSUER_TOPIC]);
    expect(ing.status().ingested).toBe(1);
    expect(ing.status()).toMatchObject({ consuming: false });
  });
  it('PaymentsIngestion never produces (it only consumes)', () => {
    expect(Object.getOwnPropertyNames(PaymentsIngestion.prototype)).not.toContain('produce');
  });
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npx vitest run backend/services/payments/__tests__/ingestion.test.js backend/services/payments/__tests__/risk-events.test.js`
Expected: FAIL (modules missing).

- [ ] **Step 3: Implement**

`backend/services/payments/risk-events.js`:

```js
// backend/services/payments/risk-events.js — plan P1 ruling 12. high/critical checkouts become risk_events rows written
// DIRECTLY (deterministic digit-free id, getById then insert: the ATO-3 pattern recovery/service.js:425-429), never through
// emitRiskEvent (it publishes risk:event on the WebSocket bus and recalculates the profile). Subject = the merchant's seller
// id (every risk_events reader keys by sellerId); metadata carries ids and versions only. Bounded per rolling hour.
import { createHash } from 'crypto';
import { toLetters } from '../../agents/core/payment-risk/hashing.js';
import { RISK_EVENT_DOMAIN, RISK_EVENT_TYPE, RISK_EVENT_BANDS, RISK_EVENTS_MAX_PER_HOUR } from './constants.js';

export const riskEventIdFor = (checkoutId) => `RE-PAY-${toLetters(createHash('sha256').update(`checkout:${checkoutId}`).digest('hex')).slice(0, 16)}`;

export const riskEventRow = (eventId, checkout, score) => ({
  eventId, sellerId: checkout.merchantId, domain: RISK_EVENT_DOMAIN, eventType: RISK_EVENT_TYPE, riskScore: score.value,
  metadata: { checkoutId: checkout.checkoutId, band: score.band, weightsVersion: score.weightsVersion, featuresVersion: score.featuresVersion },
  createdAt: checkout.ts, runId: checkout.runId, simulated: checkout.simulated === true
});

export function createRiskEventWriter({ getDb, clock = Date.now, enabled = true, maxPerHour = RISK_EVENTS_MAX_PER_HOUR }) {
  const writes = [];   // write times (ms) inside the last hour
  return {
    async write({ checkout, score }) {
      if (!enabled) return 'disabled';
      if (!RISK_EVENT_BANDS.includes(score?.band)) return 'skipped_band';
      const now = clock();
      while (writes.length && writes[0] <= now - 3600e3) writes.shift();
      if (writes.length >= maxPerHour) return 'capped';
      const eventId = riskEventIdFor(checkout.checkoutId);
      const db = getDb();
      if (await db.getById('risk_events', 'event_id', eventId)) return 'exists';
      await db.insert('risk_events', 'event_id', eventId, riskEventRow(eventId, checkout, score));
      writes.push(now);
      return 'written';
    }
  };
}
```

`backend/services/payments/ingestion.js`:

```js
// backend/services/payments/ingestion.js
/**
 * Kafka payments.checkout + payments.issuer -> pay_cards / pay_scores / pay_checkouts (plan P1 rulings 3, 6, 9, 11, 12).
 * Checkout order: validate (PAN guard first, strict keys) -> BIN table -> duplicate / conflict check -> card upsert ->
 * score (reads earlier rows only) -> pay_scores -> pay_checkouts LAST (the commit marker) -> risk event (high/critical).
 * Issuer events merge into the checkout row; one that arrives first creates a stub the checkout merges into. One serial
 * loop polls both consumer groups, so the two writers never interleave. Never throws; a failed attempt is retried once
 * and then counted (failed, lastFailureCode). Logs carry an event id and a code only (no payload, no card or address data,
 * no IP). The raw IP and device fingerprint exist only in memory: they are keyed (HMAC) and dropped.
 */
import { normalizeCheckoutEvent, normalizeIssuerEvent } from '../../agents/core/payment-risk/event-schema.js';
import { createKeyedHasher } from '../../agents/core/payment-risk/hashing.js';
import { percentiles } from '../../agents/core/account-security/stats.js';
import { ENTITY_ID_RE } from '../../agents/core/account-security/event-schema.js';
import { CHECKOUT_TOPIC, ISSUER_TOPIC, INGESTION_GROUP, ACCOUNT_FIELD, errorCode } from './constants.js';
import { binInfo } from './bins.js';
import { CheckoutStore, ScoreStore, CardStore } from './stores.js';
import { CheckoutHistory } from './history.js';
import { AtoLinkage } from './ato-linkage.js';
import { createPaymentsScorer } from './scoring.js';
import { createRiskEventWriter } from './risk-events.js';

const LATENCY_WINDOW = 1000;
const MAX_POLL_BACKOFF_MS = 10000;
const TOPICS = Object.freeze([CHECKOUT_TOPIC, ISSUER_TOPIC]);

function parseValue(raw) {
  if (typeof raw !== 'string') return raw;
  try { return JSON.parse(raw); } catch { return raw; }
}
/** Echo an id only when it is a well-formed, digit-run-free event id (never raw untrusted text). */
const safeEventId = (v) => (typeof v?.eventId === 'string' && ENTITY_ID_RE.test(v.eventId) && !/\d{13,}/.test(v.eventId) ? v.eventId : null);
const storedIssuer = (i) => ({ eventId: i.eventId, ts: i.ts, decision: i.decision, responseCode: i.responseCode, threeDS: i.threeDS, liabilityShift: i.liabilityShift });

export function toStoredCheckout(e, issuer, ingestedAt) {
  return {
    checkoutId: e.checkoutId, eventId: e.eventId, ts: e.ts, runId: e.runId, simulated: true, buyerId: e.accountId,
    accountCreatedAt: e.account.createdAt, accountCountry: e.account.country, merchantId: e.merchantId,
    cardToken: e.card.token, cardFingerprint: e.card.fingerprint, bin: e.card.bin, last4: e.card.last4,
    cardBrand: e.cardInfo.brand, cardType: e.cardInfo.type, cardCountry: e.cardInfo.country,
    deviceKey: e.deviceKey, ipKey: e.ipKey, ipCountry: e.network.ipCountry, networkType: e.network.networkType,
    billingHash: e.billing.hash, billingCountry: e.billing.country, shippingHash: e.shipping.hash, shippingCountry: e.shipping.country,
    amount: e.amount, currency: e.currency, itemCount: e.items.count, resaleClass: e.items.resaleClass, channel: e.channel,
    issuer: issuer ?? null, ingestedAt
  };
}

export class PaymentsIngestion {
  constructor({ stores, history, scorer, hasher, riskEvents, linkage = null, groupId = INGESTION_GROUP, consumerId = `payments-ingestion-${process.pid}`, pollMs = 250, batch = 50, clock = Date.now, log = (m) => console.warn(m) }) {
    Object.assign(this, { stores, history, scorer, hasher, riskEvents, linkage, groupId, consumerId, pollMs, batch, clock, log });
    this.groups = [];
    this.timer = null;
    this.running = false;
    this.inflight = null;
    this.busy = false;
    this.pollBackoffMs = 0;
    this.lastPollErrorCode = null;
    this._loggedStep = null;
    this.latencies = [];
    this.stats = { received: 0, ingested: 0, issuerIngested: 0, issuerPending: 0, duplicates: 0, rejected: 0, failed: 0, retried: 0, riskEvents: 0, riskEventsCapped: 0, riskEventsFailed: 0, linkageUnavailable: 0, rejectedBy: {}, lastEventTs: null, lastIngestedAt: null, lastFailureCode: null };
  }

  _reject(reason, eventId) {
    this.stats.rejected++;
    this.stats.rejectedBy[reason] = (this.stats.rejectedBy[reason] || 0) + 1;
    return { status: 'rejected', eventId, reason };
  }

  _fail(eventId, err) {
    const code = errorCode(err);
    this.stats.failed++;
    this.stats.lastFailureCode = code;
    this.log(`[payments] ingest failed for ${eventId ?? 'an unparsed event'}: ${code}`);
    return { status: 'failed', eventId, reason: code };
  }

  async ingest(topic, raw) {
    this.stats.received++;
    if (!TOPICS.includes(topic)) return this._reject('unknown_topic', null);
    const value = parseValue(raw);
    const isCheckout = topic === CHECKOUT_TOPIC;
    let n;
    try {
      n = isCheckout ? normalizeCheckoutEvent(value, { accountField: ACCOUNT_FIELD }) : normalizeIssuerEvent(value, { accountField: ACCOUNT_FIELD });
    } catch (err) {
      return this._fail(null, err);
    }
    if (!n.ok) return this._reject(n.reason, n.reason === 'pan_like_value' ? null : safeEventId(value));
    const info = isCheckout ? binInfo(n.event.card.bin) : null;
    if (isCheckout && !info) return this._reject('unknown_bin', n.event.eventId);
    const once = () => (isCheckout ? this._checkoutOnce(n, info) : this._issuerOnce(n.event));
    try {
      return await once();
    } catch {
      this.stats.retried++;
    }
    try {
      return await once();   // one retry: every write before the commit marker is safe to repeat
    } catch (err) {
      return this._fail(n.event.eventId, err);
    }
  }

  async _checkoutOnce({ event, transient }, info) {
    const existing = await this.stores.checkouts.get(event.checkoutId);
    if (existing?.eventId) {
      if (existing.eventId === event.eventId) { this.stats.duplicates++; return { status: 'duplicate', eventId: event.eventId }; }
      return this._reject('checkout_conflict', event.eventId);
    }
    if (existing && existing.buyerId !== event.accountId) return this._reject('issuer_account_mismatch', event.eventId);
    if (existing && existing.runId !== event.runId) return this._reject('issuer_run_mismatch', event.eventId);
    const e = { ...event, cardInfo: { brand: info.brand, type: info.type, country: info.country }, deviceKey: this.hasher.hash('device', transient.deviceFingerprint), ipKey: this.hasher.hash('ip', transient.ip) };
    await this.stores.cards.upsert({ cardToken: e.card.token, fingerprint: e.card.fingerprint, bin: e.card.bin, last4: e.card.last4, brand: info.brand, type: info.type, country: info.country, ts: e.ts, runId: e.runId, simulated: true });
    const { raw: _raw, signal: _signal, ...score } = await this.scorer.score(e, this.history, { ip: transient.ip });
    if (score.inputsUnavailable?.includes('ato_linkage')) this.stats.linkageUnavailable++;
    await this.stores.scores.put({ checkoutId: e.checkoutId, ts: e.ts, runId: e.runId, simulated: true, merchantId: e.merchantId, ...score });
    const now = new Date(this.clock()).toISOString();
    const row = toStoredCheckout(e, existing?.issuer ?? null, now);
    await this.stores.checkouts.put(row);   // the commit marker (ruling 11)
    this.stats.ingested++;
    this.stats.lastEventTs = e.ts;
    this.stats.lastIngestedAt = now;
    if (Number.isFinite(score.computedMs)) { this.latencies.push(score.computedMs); if (this.latencies.length > LATENCY_WINDOW) this.latencies.shift(); }
    await this._riskEvent(row, score);
    return { status: 'ingested', eventId: e.eventId, checkoutId: e.checkoutId, band: score.band };
  }

  async _issuerOnce(i) {
    const existing = await this.stores.checkouts.get(i.checkoutId);
    if (existing?.issuer) {
      if (existing.issuer.eventId === i.eventId) { this.stats.duplicates++; return { status: 'duplicate', eventId: i.eventId }; }
      return this._reject('issuer_conflict', i.eventId);
    }
    if (existing && existing.buyerId !== i.accountId) return this._reject('issuer_account_mismatch', i.eventId);
    if (existing && existing.runId !== i.runId) return this._reject('issuer_run_mismatch', i.eventId);
    const next = existing
      ? { ...existing, issuer: storedIssuer(i) }
      : { checkoutId: i.checkoutId, runId: i.runId, simulated: true, buyerId: i.accountId, pendingCheckout: true, issuer: storedIssuer(i) };
    await this.stores.checkouts.put(next);
    if (existing) this.stats.issuerIngested++; else this.stats.issuerPending++;
    return { status: existing ? 'ingested' : 'pending', eventId: i.eventId, checkoutId: i.checkoutId };
  }

  /** Never throws: a risk-event failure is counted and logged by code; the checkout stays committed. */
  async _riskEvent(row, score) {
    try {
      const r = await this.riskEvents.write({ checkout: row, score });
      if (r === 'written') this.stats.riskEvents++;
      else if (r === 'capped') this.stats.riskEventsCapped++;
    } catch (err) {
      this.stats.riskEventsFailed++;
      this.log(`[payments] risk event failed for ${row.checkoutId}: ${errorCode(err)}`);
    }
  }

  async start({ streaming }) {
    await this.stop();
    if (!streaming?.createConsumerGroup) throw Object.assign(new Error('streaming engine unavailable'), { code: 'streaming_unavailable' });
    this.groups = TOPICS.map((topic) => {
      const group = streaming.createConsumerGroup(this.groupId, topic);
      group.addConsumer?.(this.consumerId);
      return { topic, group };
    });
    this.running = true;
    this.pollBackoffMs = 0;
    this.lastPollErrorCode = null;
    this._loggedStep = null;
    this._schedule(this.pollMs);
  }

  _schedule(ms) {
    if (!this.running) return;
    this.timer = setTimeout(() => this._tick(), ms);
    this.timer.unref?.();
  }

  _tick() {
    this.timer = null;
    this.inflight = this._poll().then(
      () => { this.pollBackoffMs = 0; this.lastPollErrorCode = null; this._loggedStep = null; },
      (err) => this._pollFailed(err)
    ).finally(() => {
      this.inflight = null;
      this._schedule(this.pollBackoffMs || this.pollMs);
    });
  }

  _pollFailed(err) {
    const code = errorCode(err);
    this.pollBackoffMs = this.pollBackoffMs ? Math.min(this.pollBackoffMs * 2, MAX_POLL_BACKOFF_MS) : this.pollMs;
    this.lastPollErrorCode = code;
    const step = `${this.pollBackoffMs}:${code}`;
    if (step !== this._loggedStep) { this._loggedStep = step; this.log(`[payments] ingestion poll failed: ${code}`); }
  }

  async stop() {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const groups = this.groups;
    this.groups = [];
    if (this.inflight) await this.inflight;
    for (const { group } of groups) group?.removeConsumer?.(this.consumerId);
  }

  /** One serial pass: checkout group, then issuer group (ruling 6: the two writers never interleave). */
  async _poll() {
    const groups = this.groups;
    if (this.busy || !groups.length) return 0;
    this.busy = true;
    let n = 0;
    try {
      for (const { topic, group } of groups) {
        const messages = (await group.poll(this.consumerId, this.batch)) || [];
        for (const m of messages) { await this.ingest(topic, m.value); n++; }
      }
    } finally {
      this.busy = false;
    }
    return n;
  }

  _consumerReady() {
    if (!this.groups.length) return false;
    return this.groups.every(({ group }) => ('_kafkaConsumer' in group ? Boolean(group._kafkaConsumer) : true));
  }

  status() {
    const consumerReady = this._consumerReady();
    return {
      checkoutTopic: CHECKOUT_TOPIC, issuerTopic: ISSUER_TOPIC, groupId: this.groupId, keyId: this.hasher.keyId,
      consuming: Boolean(this.groups.length && this.running && consumerReady), consumerReady, pollBackoffMs: this.pollBackoffMs, lastPollErrorCode: this.lastPollErrorCode,
      ...this.stats, rejectedBy: { ...this.stats.rejectedBy }, latencyMs: percentiles(this.latencies), ...(this.linkage?.status?.() || {})
    };
  }
}

export function createPaymentsIngestion({ getDb, secret, scorer = null, weights = null, groupId, pollMs, log, clock, riskEventsEnabled = true, linkage } = {}) {
  const hasher = createKeyedHasher(secret);   // throws hash_key_invalid
  const stores = { checkouts: new CheckoutStore({ getDb }), scores: new ScoreStore({ getDb }), cards: new CardStore({ getDb }) };
  const atoLinkage = linkage === undefined ? new AtoLinkage({ getDb }) : linkage;
  return new PaymentsIngestion({
    stores, hasher, linkage: atoLinkage, history: new CheckoutHistory({ checkouts: stores.checkouts, linkage: atoLinkage }),
    scorer: scorer ?? createPaymentsScorer(weights ? { weights } : {}),
    riskEvents: createRiskEventWriter({ getDb, ...(clock ? { clock } : {}), enabled: riskEventsEnabled }),
    ...(groupId ? { groupId } : {}), ...(pollMs ? { pollMs } : {}), ...(log ? { log } : {}), ...(clock ? { clock } : {})
  });
}
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npx vitest run backend/services/payments backend/agents/core/payment-risk`
Expected: PASS (the no-PAN scan now covers the new files).

- [ ] **Step 5: Commit**

```bash
git add backend/services/payments
git commit -m "feat(payments): checkout/issuer ingestion (strict validation, order-independent merge, idempotent) and bounded risk events

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 7: Failure-isolated gateway start (`startPaymentsServices`), runtime, shutdown, `.env.example`

**Files:**
- Create: `backend/services/payments/boot.js`, `runtime.js`
- Modify: `backend/gateway/server.js` (imports near `:379-381`; start after `:1214`; stop after `:1505`), `.env.example` (after the ATO block, `:199-209`)
- Test: `backend/services/payments/__tests__/boot.test.js`, `topic-privacy.test.js`

**Interfaces:**
- Consumes: `createPaymentsIngestion` (Task 6, lazily imported); `resolvePaymentsHashKey` (Task 4); `isMissingPaymentsTable` (Task 3).
- Produces: `startPaymentsServices({ env, getDb, getStreaming, getStreamingBackendType, createIngestion, loadIngestion, log }) → runtime` with `runtime = { ingestion, ingestionStatus: { enabled, reason } }` (reasons: `disabled_by_env | hash_key_missing | hash_key_invalid | migration_026_missing | db_probe_failed:<code> | kafka_unavailable | weights_invalid:<code> | start_failed:<code> | stopped`); `stopPaymentsServices({ timeoutMs, log }) → 'stopped' | 'idle' | 'failed' | 'timeout'`; `getPaymentsRuntime()`, `setPaymentsRuntime(rt)`.

- [ ] **Step 1: Write the failing tests**

`backend/services/payments/__tests__/boot.test.js`:

```js
// R2 / R5 / ruling 7: the gateway boots whatever is missing; reasons are codes; the key is never logged.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readFileSync } from 'fs';
import { startPaymentsServices, stopPaymentsServices } from '../boot.js';
import { getPaymentsRuntime, setPaymentsRuntime } from '../runtime.js';
import { TEST_KEY } from './helpers/events.js';

const okDb = () => ({ count: vi.fn(async () => 0) });
const fakeIngestion = (over = {}) => ({ start: vi.fn(async () => {}), stop: vi.fn(async () => {}), status: () => ({ keyId: 'abcd1234' }), ...over });
const base = (over = {}) => ({ env: { PAYMENTS_HASH_KEY: TEST_KEY }, getDb: okDb, getStreaming: vi.fn(async () => ({ createConsumerGroup: vi.fn() })), getStreamingBackendType: () => 'kafka', createIngestion: vi.fn(() => fakeIngestion()), log: vi.fn(), ...over });

beforeEach(() => setPaymentsRuntime(null));

describe('startPaymentsServices', () => {
  it('starts ingestion with the key on Kafka and logs the key id only', async () => {
    const opts = base();
    const rt = await startPaymentsServices(opts);
    expect(rt.ingestionStatus).toEqual({ enabled: true, reason: null });
    expect(opts.createIngestion).toHaveBeenCalledWith({ getDb: opts.getDb, secret: TEST_KEY, riskEventsEnabled: true });
    expect(getPaymentsRuntime()).toBe(rt);
    const line = opts.log.mock.calls.at(-1)[0];
    expect(line).toBe('[payments] ingestion on (Kafka payments.checkout + payments.issuer, group payments-ingestion, key id abcd1234)');
    expect(line).not.toContain(TEST_KEY);
  });
  it.each([
    [{ env: { PAYMENTS_INGESTION: 'false', PAYMENTS_HASH_KEY: TEST_KEY } }, 'disabled_by_env'],
    [{ env: {} }, 'hash_key_missing'],
    [{ env: { PAYMENTS_HASH_KEY: 'xyz' } }, 'hash_key_invalid'],
    [{ getDb: () => ({ count: async () => { throw Object.assign(new Error('relation "pay_checkouts" does not exist'), { code: '42P01' }); } }) }, 'migration_026_missing'],
    [{ getDb: () => ({ count: async () => { throw Object.assign(new Error(`password=${TEST_KEY}`), { code: 'ECONNREFUSED' }); } }) }, 'db_probe_failed:ECONNREFUSED'],
    [{ getStreamingBackendType: () => 'memory' }, 'kafka_unavailable'],
    [{ createIngestion: null, loadIngestion: async () => { throw Object.assign(new Error('bad'), { code: 'weights_schema' }); } }, 'weights_invalid:weights_schema']
  ])('stays OFF with a code: %#', async (over, reason) => {
    const opts = base(over);
    const rt = await startPaymentsServices(opts);
    expect(rt.ingestionStatus).toEqual({ enabled: false, reason });
    expect(rt.ingestion).toBeNull();
    expect(opts.log).toHaveBeenCalledWith(`[payments] ingestion OFF: ${reason}`);
    expect(JSON.stringify(opts.log.mock.calls)).not.toContain(TEST_KEY);
  });
  it('a missing key touches neither the database nor Kafka (fail-closed before any I/O)', async () => {
    const opts = base({ env: {}, getDb: vi.fn() });
    await startPaymentsServices(opts);
    expect(opts.getDb).not.toHaveBeenCalled();
    expect(opts.getStreaming).not.toHaveBeenCalled();
  });
  it('a start failure stops the half-started ingestion and is reported by code', async () => {
    const ing = fakeIngestion({ start: vi.fn(async () => { throw Object.assign(new Error('x'), { code: 'KAFKA_DOWN' }); }) });
    const rt = await startPaymentsServices(base({ createIngestion: () => ing }));
    expect(rt.ingestionStatus).toEqual({ enabled: false, reason: 'start_failed:KAFKA_DOWN' });
    expect(ing.stop).toHaveBeenCalled();
  });
  it('PAYMENTS_RISK_EVENTS=false reaches the ingestion factory', async () => {
    const opts = base({ env: { PAYMENTS_HASH_KEY: TEST_KEY, PAYMENTS_RISK_EVENTS: 'false' } });
    await startPaymentsServices(opts);
    expect(opts.createIngestion.mock.calls[0][0].riskEventsEnabled).toBe(false);
  });
  it('a second start while running is a no-op; stop is bounded and idempotent', async () => {
    const opts = base();
    const rt = await startPaymentsServices(opts);
    expect(await startPaymentsServices(opts)).toBe(rt);
    expect(opts.createIngestion).toHaveBeenCalledTimes(1);
    expect(await stopPaymentsServices({ log: vi.fn() })).toBe('stopped');
    expect(rt.ingestionStatus).toEqual({ enabled: false, reason: 'stopped' });
    expect(await stopPaymentsServices({ log: vi.fn() })).toBe('idle');
    setPaymentsRuntime({ ingestion: fakeIngestion({ stop: () => new Promise(() => {}) }), ingestionStatus: { enabled: true, reason: null } });
    const log = vi.fn();
    expect(await stopPaymentsServices({ timeoutMs: 20, log })).toBe('timeout');
    expect(log).toHaveBeenCalledWith('[payments] ingestion stop: stop_timeout');
  });
});

describe('gateway wiring', () => {
  const server = readFileSync(new URL('../../../gateway/server.js', import.meta.url), 'utf8');
  it('starts after ATO, stops on SIGTERM, and never imports the payments simulator (label wall)', () => {
    expect(server).toContain("import { startPaymentsServices, stopPaymentsServices } from '../services/payments/boot.js';");
    expect(server).toMatch(/await startPaymentsServices\(\{ getDb: getDbOps, getStreaming: getStreamingBackend, getStreamingBackendType \}\);/);
    expect(server.indexOf('await startPaymentsServices(')).toBeGreaterThan(server.indexOf('await startAtoServices('));
    expect(server).toMatch(/await stopPaymentsServices\(\);/);
    expect(server).not.toMatch(/services\/payments\/simulator/);
  });
});
```

`backend/services/payments/__tests__/topic-privacy.test.js`:

```js
// R5 / ruling 6: the payments topics are the privacy guard's topics; the P1 code never produces to payments.disputes.
import { describe, it, expect } from 'vitest';
import path from 'path';
import { readFileSync } from 'fs';
import { BACKEND, listSourceFiles } from '../../../agents/core/account-security/__tests__/helpers/import-scan.js';
import { CHECKOUT_TOPIC, ISSUER_TOPIC, DISPUTES_TOPIC } from '../constants.js';
import { PAYMENTS_CHECKOUT_TOPIC, PAYMENTS_ISSUER_TOPIC, PAYMENTS_DISPUTES_TOPIC, isPrivateTopic } from '../../../streaming/private-topics.js';

describe('payments topic privacy', () => {
  it('derives every topic from the streaming module and all are private', () => {
    expect([CHECKOUT_TOPIC, ISSUER_TOPIC, DISPUTES_TOPIC]).toEqual([PAYMENTS_CHECKOUT_TOPIC, PAYMENTS_ISSUER_TOPIC, PAYMENTS_DISPUTES_TOPIC]);
    for (const t of [CHECKOUT_TOPIC, ISSUER_TOPIC, DISPUTES_TOPIC]) expect(isPrivateTopic(t)).toBe(true);
  });
  it('no payments source names the disputes topic or restates a topic string (P1 never produces disputes)', () => {
    const files = listSourceFiles(path.join(BACKEND, 'services/payments'));
    expect(files.length).toBeGreaterThan(5);
    const offenders = files.filter(f => !f.endsWith('constants.js')).filter(f => /DISPUTES_TOPIC|'payments\.(checkout|issuer|disputes)'/.test(readFileSync(f, 'utf8')));
    expect(offenders.map(f => path.relative(BACKEND, f))).toEqual([]);
  });
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npx vitest run backend/services/payments/__tests__/boot.test.js backend/services/payments/__tests__/topic-privacy.test.js`
Expected: FAIL (`../boot.js` missing; the gateway does not start payments yet).

- [ ] **Step 3: Implement**

`backend/services/payments/runtime.js`:

```js
// backend/services/payments/runtime.js — the gateway's payments runtime (ingestion and its status) for the API.
let current = null;
export const getPaymentsRuntime = () => current;
export const setPaymentsRuntime = (runtime) => { current = runtime; };
```

`backend/services/payments/boot.js`:

```js
// backend/services/payments/boot.js
/**
 * Starts Payments P1 inside the gateway (plan P1 rulings 4, 6, 7). Never throws and never blocks boot. In order:
 * PAYMENTS_INGESTION=false -> disabled_by_env; PAYMENTS_HASH_KEY missing / malformed -> hash_key_missing / hash_key_invalid
 * (checked BEFORE any database or Kafka I/O: fail-closed, R2); migration 026 missing -> migration_026_missing (other DB
 * failures db_probe_failed:<code>); the streaming factory fell back to the in-process engine -> kafka_unavailable; the
 * ingestion module (which validates the weights at load) is imported lazily, so a bad weights file is weights_invalid:<code>;
 * a start error stops the half-started ingestion -> start_failed:<code>. Reasons are codes only: the key, error messages
 * and payloads are never logged. A second start while running (or in flight) returns the same runtime.
 */
import { isMissingPaymentsTable } from './tables.js';
import { CHECKOUT_TOPIC, ISSUER_TOPIC, INGESTION_GROUP, errorCode } from './constants.js';
import { resolvePaymentsHashKey } from './hash-key.js';
import { getPaymentsRuntime, setPaymentsRuntime } from './runtime.js';

export const STOP_TIMEOUT_MS = 5000;
let pending = null;

export function startPaymentsServices(opts = {}) {
  const running = getPaymentsRuntime();
  if (running?.ingestion) return Promise.resolve(running);
  if (!pending) pending = start(opts).finally(() => { pending = null; });
  return pending;
}

async function ingestionFactory(createIngestion, loadIngestion) {
  if (createIngestion) return createIngestion;
  const create = (await loadIngestion())?.createPaymentsIngestion;
  if (typeof create !== 'function') throw Object.assign(new Error('ingestion module has no createPaymentsIngestion'), { code: 'ingestion_module_invalid' });
  return create;
}

async function start({ env = process.env, getDb, getStreaming, getStreamingBackendType, createIngestion = null, loadIngestion = () => import('./ingestion.js'), log = console.log }) {
  const runtime = { ingestion: null, ingestionStatus: { enabled: false, reason: null } };
  const off = (reason) => { runtime.ingestionStatus = { enabled: false, reason }; };
  try {
    const key = String(env.PAYMENTS_INGESTION ?? 'true').toLowerCase() === 'false' ? null : resolvePaymentsHashKey(env);
    if (!key) off('disabled_by_env');
    else if (!key.ok) off(key.reason);
    else {
      let probeOk = true;
      try { await getDb().count('pay_checkouts'); } catch (err) { probeOk = false; off(isMissingPaymentsTable(err) ? 'migration_026_missing' : `db_probe_failed:${errorCode(err)}`); }
      if (probeOk) {
        const streaming = await getStreaming();
        if (getStreamingBackendType() !== 'kafka') off('kafka_unavailable');
        else {
          let create = null;
          try { create = await ingestionFactory(createIngestion, loadIngestion); } catch (err) { off(`weights_invalid:${errorCode(err)}`); }
          if (create) {
            const ingestion = create({ getDb, secret: key.secret, riskEventsEnabled: String(env.PAYMENTS_RISK_EVENTS ?? 'true').toLowerCase() !== 'false' });
            try {
              await ingestion.start({ streaming });
            } catch (err) {
              try { await ingestion.stop?.(); } catch { /* best effort; the start error is what we report */ }
              throw err;
            }
            runtime.ingestion = ingestion;
            runtime.ingestionStatus = { enabled: true, reason: null };
          }
        }
      }
    }
  } catch (err) {
    runtime.ingestion = null;
    off(`start_failed:${errorCode(err)}`);
  }
  log(runtime.ingestionStatus.enabled
    ? `[payments] ingestion on (Kafka ${CHECKOUT_TOPIC} + ${ISSUER_TOPIC}, group ${INGESTION_GROUP}, key id ${runtime.ingestion.status?.().keyId ?? 'unknown'})`
    : `[payments] ingestion OFF: ${runtime.ingestionStatus.reason}`);
  setPaymentsRuntime(runtime);
  return runtime;
}

export async function stopPaymentsServices({ timeoutMs = STOP_TIMEOUT_MS, log = console.log } = {}) {
  let timer;
  const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve('timeout'), timeoutMs); timer.unref?.(); });
  try {
    if (pending && (await Promise.race([pending.then(() => 'started'), timeout])) === 'timeout') { log('[payments] ingestion stop: stop_timeout'); return 'timeout'; }
    const runtime = getPaymentsRuntime();
    const ingestion = runtime?.ingestion;
    if (!ingestion) return 'idle';
    runtime.ingestion = null;
    runtime.ingestionStatus = { enabled: false, reason: 'stopped' };
    const r = await Promise.race([Promise.resolve().then(() => ingestion.stop()).then(() => 'stopped', (err) => { log(`[payments] ingestion stop failed: ${errorCode(err)}`); return 'failed'; }), timeout]);
    if (r === 'timeout') log('[payments] ingestion stop: stop_timeout');
    return r;
  } finally {
    clearTimeout(timer);
  }
}
```

`backend/gateway/server.js`:
- After line 381 (`import { createAtoSecurityRouter } ...`) add `import { startPaymentsServices, stopPaymentsServices } from '../services/payments/boot.js';`.
- After line 1214 (`await startAtoServices(...)`) add:

```js
// Payments P1 (docs/superpowers/specs/2026-12-16-payments-risk-design.md): Kafka payments.checkout + payments.issuer ingestion
// with deterministic checkout scoring. Never blocks boot: PAYMENTS_HASH_KEY missing, Kafka down, PAYMENTS_INGESTION=false or
// migration 026 missing -> ingestion OFF with a code on GET /api/payments/risk/status. Registers no policy (P2).
await startPaymentsServices({ getDb: getDbOps, getStreaming: getStreamingBackend, getStreamingBackendType });
```

- In the SIGTERM handler, after `await stopAtoServices();` (line 1505) add `await stopPaymentsServices();   // bounded (5 s): waits for an in-flight batch, then releases both consumers`.

`.env.example` — after the ATO block (lines 199-209) add:

```
# --- Payments P1: checkout signals (docs/superpowers/specs/2026-12-16-payments-risk-design.md) ---
# Kafka payments.checkout + payments.issuer ingestion and deterministic checkout scoring inside the gateway (consumer group
# payments-ingestion). Needs STREAMING_BACKEND=kafka, migration 026 and PAYMENTS_HASH_KEY; without any of them the gateway
# still boots and GET /api/payments/risk/status reports why ingestion is off. false = off.
PAYMENTS_INGESTION=true
# REQUIRED for ingestion and the simulator: exactly 64 hex characters (openssl rand -hex 32). No fallback. Never commit a value.
PAYMENTS_HASH_KEY=
# risk_events (domain payments, eventType CHECKOUT_SCORED) for high/critical checkouts, at most 1,000 per hour. false = off.
PAYMENTS_RISK_EVENTS=true
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: the unit command from Global Constraints.
Expected: PASS. (Do not start the gateway: R9.)

- [ ] **Step 5: Commit**

```bash
git add backend/services/payments backend/gateway/server.js .env.example
git commit -m "feat(payments): failure-isolated gateway start and shutdown of payments ingestion; env documentation

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---
### Task 8: Simulator plan (pure, seeded) — world and personas with lookalikes, six attack patterns, the issuer simulator, ts-ordered ids, ground truth, label wall, leakage tests

**Files:**
- Create: `backend/services/payments/simulator/ids.js`, `ip-pool.js`, `catalog.js`, `personas.js`, `issuer.js`, `plan-builder.js`, `world.js`, `benign.js`, `patterns.js`, `plan.js`, `ground-truth-store.js`
- Test: `backend/services/payments/__tests__/issuer-sim.test.js`, `simulator-plan.test.js`, `simulator-leakage.test.js`, `label-wall.test.js`

**Interfaces:**
- Consumes: `createRng`, `hashInt` (`services/ato/simulator/rng.js:5-25`); `MIN`, `HOUR`, `DAY`, `compactTs` (`services/ato/simulator/plan-builder.js:5-9`); `toLetters`, `normalizeAddress`, `createKeyedHasher` (Task 1); `normalizeCheckoutEvent`, `normalizeIssuerEvent`, `COUNTRY_RE` (Task 4); `BINS`, `binInfo`, `SCA_COUNTRIES` (Task 4); topic and id constants (Task 4); vocabulary (Task 1).
- Produces:
  - `ids.js`: `lettersOf(key, n)`, `runTag(runId)`, `buyerIdFor(runId, key)`, `cardTokenFor(runId, cardKey, holderId)`, `deviceFingerprintFor(runId, key)`, `vaultSecretFor(runId, cardKey)`, `addressFor(runId, key)`, `seq6(n)`.
  - `ip-pool.js`: `IP_SPANS`, `ipFor(type, n)`, `networkTypeOf(ip)`, `egressCountry(ip)`, `IpAllocator` (`ip(type, key)`).
  - `issuer.js`: `CARD_STATES`, `issuerOutcome(rng, { state, cardCountry, amount, holder: 'owner' | 'impostor' }) → { decision, responseCode, threeDS, liabilityShift }`.
  - `plan.js`: `PATTERNS`, `MIN_BUYERS_WITH_PATTERNS = 40`, `LIMITS`, `planRun({ runId, seed, hasher, merchants, buyers, anchorMs, minutes, historyDays, patterns, atoLinked }) → plan` with `plan = { runId, seed, windows: { historyFrom, liveFrom, anchor } (ISO), events: [{ topic, key, value }], labels: [{ labelId, runId, pattern, checkoutIds, simulated }], patterns, skipped: [{ pattern, reason }], actors: [{ buyerId, persona }], counts: { buyers, checkouts, events, labels } }`. `atoLinked` items: `{ ip, networkType | null, country | null }`.
  - `ground-truth-store.js` (**the** ground-truth module): `GROUND_TRUTH_TABLE = 'pay_ground_truth'`, `PATTERNS`, `PaymentsGroundTruthStore({ getDb })` with `record(label)` (code `invalid_label`) and `listByRun(runId)`.

- [ ] **Step 1: Write the failing tests**

`backend/services/payments/__tests__/issuer-sim.test.js`:

```js
// Ruling 13: the issuer simulator is a function of card state, holder relation, amount and card country only.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { issuerOutcome, CARD_STATES } from '../simulator/issuer.js';
import { createRng } from '../../ato/simulator/rng.js';
import { normalizeIssuerEvent } from '../../../agents/core/payment-risk/event-schema.js';
import { PATTERNS } from '../simulator/ground-truth-store.js';

const rng = () => createRng('issuer-test');
const asEvent = (o) => ({ schemaVersion: 1, eventId: 'PIE-T-1', checkoutId: 'CHK-T-1', ts: '2026-12-10T12:00:00.000Z', runId: 'PSIM-T', simulated: true, buyerId: 'BYR-ABCD', decision: o.decision, responseCode: o.responseCode, threeDS: { outcome: o.threeDS }, liabilityShift: o.liabilityShift });

describe('issuerOutcome', () => {
  it('maps non-valid card states to their decline codes without 3-D Secure', () => {
    const r = rng();
    const code = (state) => issuerOutcome(r, { state, cardCountry: 'DE', amount: 100, holder: 'owner' });
    expect(code('invalid')).toEqual({ decision: 'declined', responseCode: '14', threeDS: 'not_attempted', liabilityShift: false });
    expect(code('expired').responseCode).toBe('54');
    expect(code('cvv_mismatch').responseCode).toBe('N7');
    expect(code('insufficient').responseCode).toBe('51');
    expect(code('do_not_honor').responseCode).toBe('05');
    expect(['41', '43']).toContain(code('reported_lost').responseCode);
    expect(() => code('stolen')).toThrow(/unknown card state/);
  });
  it('SCA countries above $30 always attempt 3-D Secure; small non-SCA amounts never do', () => {
    const r = rng();
    for (let i = 0; i < 200; i++) expect(issuerOutcome(r, { state: 'valid', cardCountry: 'DE', amount: 80, holder: i % 2 ? 'owner' : 'impostor' }).threeDS).not.toBe('not_attempted');
    for (let i = 0; i < 200; i++) expect(issuerOutcome(r, { state: 'valid', cardCountry: 'US', amount: 40, holder: 'impostor' }).threeDS).toBe('not_attempted');
  });
  it('impostors fail or abandon challenges far more often than owners; liability shifts only when authenticated', () => {
    const r = rng();
    const failRate = (holder) => {
      let f = 0;
      for (let i = 0; i < 1000; i++) {
        const o = issuerOutcome(r, { state: 'valid', cardCountry: 'FR', amount: 120, holder });
        expect(normalizeIssuerEvent(asEvent(o), { accountField: 'buyerId' }).ok).toBe(true);
        expect(o.liabilityShift).toBe(o.threeDS === 'frictionless' || o.threeDS === 'challenge_passed');
        if (o.decision === 'not_authorized') { f++; expect(o.responseCode).toBeNull(); }
      }
      return f / 1000;
    };
    expect(failRate('impostor')).toBeGreaterThan(0.6);
    expect(failRate('owner')).toBeLessThan(0.1);
  });
  it('never sees a pattern name (mechanism only)', () => {
    const src = readFileSync(new URL('../simulator/issuer.js', import.meta.url), 'utf8');
    for (const p of PATTERNS) expect(src).not.toContain(p);
    expect(CARD_STATES).toEqual(['valid', 'invalid', 'expired', 'cvv_mismatch', 'reported_lost', 'insufficient', 'do_not_honor']);
  });
});
```

`backend/services/payments/__tests__/simulator-plan.test.js`:

```js
// Rulings 13-15: a seeded, pure plan; valid events; every pattern labelled; ids in ts order; no PAN; no disputes.
import { describe, it, expect } from 'vitest';
import { planRun, PATTERNS, MIN_BUYERS_WITH_PATTERNS } from '../simulator/plan.js';
import { createKeyedHasher } from '../../../agents/core/payment-risk/hashing.js';
import { normalizeCheckoutEvent, normalizeIssuerEvent } from '../../../agents/core/payment-risk/event-schema.js';
import { findPanLike } from '../../../agents/core/payment-risk/pan-guard.js';
import { CHECKOUT_TOPIC, ISSUER_TOPIC, ACCOUNT_FIELD } from '../constants.js';

const hasher = createKeyedHasher('ab'.repeat(32));
const MERCHANTS = Array.from({ length: 10 }, (_, i) => `SLR-M${String.fromCharCode(65 + i)}`);
const LINKED = [{ ip: '198.19.4.7', networkType: 'hosting', country: 'NL' }, { ip: '100.64.9.9', networkType: 'residential', country: 'US' }];
const ANCHOR = Date.parse('2026-12-10T12:00:00.000Z');
const plan = (over = {}) => planRun({ runId: 'PSIM-7-20261210T1200', seed: 7, hasher, merchants: MERCHANTS, buyers: 80, anchorMs: ANCHOR, minutes: 60, historyDays: 7, atoLinked: LINKED, ...over });

describe('planRun', () => {
  it('is deterministic; merchant input order does not matter; another seed differs', () => {
    const a = plan();
    expect(plan()).toEqual(a);
    expect(plan({ merchants: [...MERCHANTS].reverse() })).toEqual(a);
    expect(plan({ seed: 8, runId: 'PSIM-8-20261210T1200' }).events.length).not.toBe(0);
    expect(JSON.stringify(plan({ seed: 8 }).events)).not.toBe(JSON.stringify(a.events));
  });
  it('every event validates; one issuer event per checkout; events in ts order; checkout ids ascend with ts', () => {
    const p = plan();
    const checkouts = p.events.filter(e => e.topic === CHECKOUT_TOPIC);
    const issuers = p.events.filter(e => e.topic === ISSUER_TOPIC);
    expect(checkouts.length).toBeGreaterThan(200);
    expect(issuers.length).toBe(checkouts.length);
    for (const e of checkouts) expect(normalizeCheckoutEvent(e.value, { accountField: ACCOUNT_FIELD }).ok, e.value.checkoutId).toBe(true);
    for (const e of issuers) expect(normalizeIssuerEvent(e.value, { accountField: ACCOUNT_FIELD }).ok).toBe(true);
    expect(new Set(issuers.map(e => e.value.checkoutId))).toEqual(new Set(checkouts.map(e => e.value.checkoutId)));
    const ts = p.events.map(e => e.value.ts);
    expect([...ts].sort()).toEqual(ts);
    const ids = checkouts.map(e => e.value.checkoutId);
    expect([...ids].sort()).toEqual(ids);
    for (const e of p.events) expect(e.key).toBe(e.value.buyerId);
    expect(p.events.every(e => e.topic === CHECKOUT_TOPIC || e.topic === ISSUER_TOPIC)).toBe(true);   // never payments.disputes
    for (const e of checkouts) expect(e.value.account.createdAt <= e.value.ts).toBe(true);
  });
  it('labels every pattern (with ATO infrastructure), each checkout at most once; skips ato_linked_spend without it', () => {
    const p = plan();
    expect(p.patterns).toEqual([...PATTERNS]);
    expect(new Set(p.labels.map(l => l.pattern))).toEqual(new Set(PATTERNS));
    const all = p.labels.flatMap(l => l.checkoutIds);
    expect(new Set(all).size).toBe(all.length);
    const ids = new Set(p.events.filter(e => e.topic === CHECKOUT_TOPIC).map(e => e.value.checkoutId));
    for (const id of all) expect(ids.has(id)).toBe(true);
    for (const l of p.labels) expect(l).toMatchObject({ runId: 'PSIM-7-20261210T1200', simulated: true, labelId: expect.stringMatching(/^PGT-[A-P]{8}-\d{4}$/) });
    const linkedIps = new Set(LINKED.map(l => l.ip));
    const linked = p.labels.filter(l => l.pattern === 'ato_linked_spend').flatMap(l => l.checkoutIds);
    const linkedCheckouts = p.events.filter(e => e.topic === CHECKOUT_TOPIC && linked.includes(e.value.checkoutId));
    expect(linkedCheckouts.length).toBeGreaterThan(0);
    for (const e of linkedCheckouts) expect(linkedIps.has(e.value.ip)).toBe(true);
    const none = plan({ atoLinked: [] });
    expect(none.skipped).toEqual([{ pattern: 'ato_linked_spend', reason: 'no_ato_infrastructure' }]);
    expect(none.labels.some(l => l.pattern === 'ato_linked_spend')).toBe(false);
  });
  it('contains no PAN-like value, no persona or pattern word, and only digit-free hash-derived ids', () => {
    const p = plan();
    for (const e of p.events) expect(findPanLike(e.value)).toBeNull();
    const json = JSON.stringify(p.events);
    for (const w of [...PATTERNS, 'traveller', 'gifter', 'bulk_digital', 'household', 'new_legit', 'privacy', 'impostor', 'owner', 'victim', 'attack', 'fraud']) expect(json).not.toContain(w);
    for (const e of p.events.filter(x => x.topic === CHECKOUT_TOPIC)) {
      expect(e.value.buyerId).toMatch(/^BYR-[A-P]{10}$/);
      expect(e.value.card.token).toMatch(/^ctok_[a-p]{24}$/);
      expect(e.value.device.fingerprint).toMatch(/^dfp_[a-p]{24}$/);
    }
  });
  it('benign traffic carries the lookalikes (ruling 13)', () => {
    const p = plan();
    const personas = new Set(p.actors.map(a => a.persona));
    for (const x of ['regular', 'traveller', 'gifter', 'bulk_digital', 'household', 'new_legit', 'privacy']) expect(personas.has(x)).toBe(true);
    expect(p.actors.length).toBe(80);
  });
  it('guards its inputs', () => {
    expect(() => plan({ buyers: MIN_BUYERS_WITH_PATTERNS - 1 })).toThrow(/not_enough_buyers/);
    expect(plan({ buyers: 10, patterns: [] }).labels).toEqual([]);
    expect(() => plan({ patterns: ['card_testing', 'nope'] })).toThrow(/unknown_pattern/);
    expect(() => plan({ merchants: [] })).toThrow(/no_merchants/);
    expect(() => plan({ hasher: null })).toThrow(/hash_key_missing/);
    expect(() => plan({ runId: 'bad id' })).toThrow(/invalid_run_id/);
    expect(() => plan({ atoLinked: [{ ip: 'x' }] })).toThrow(/invalid_ato_linkage/);
  });
});
```

`backend/services/payments/__tests__/simulator-leakage.test.js`:

```js
// R4 / ruling 13: no emitted value separates attack from benign by construction. Every value class an attack checkout or
// its issuer result shows also occurs in benign traffic (two seeds), and the event shapes are identical.
import { describe, it, expect } from 'vitest';
import { planRun } from '../simulator/plan.js';
import { createKeyedHasher } from '../../../agents/core/payment-risk/hashing.js';
import { binInfo } from '../bins.js';
import { CHECKOUT_TOPIC, ISSUER_TOPIC } from '../constants.js';

const hasher = createKeyedHasher('cd'.repeat(32));
const MERCHANTS = Array.from({ length: 8 }, (_, i) => `SLR-L${String.fromCharCode(65 + i)}`);
const LINKED = [{ ip: '198.19.4.7', networkType: 'hosting', country: 'NL' }, { ip: '198.18.2.2', networkType: 'vpn', country: 'DE' }];
const DAY = 86400e3;

function classes(seed) {
  const p = planRun({ runId: `PSIM-${seed}-20261210T1200`, seed, hasher, merchants: MERCHANTS, buyers: 80, anchorMs: Date.parse('2026-12-10T12:00:00.000Z'), minutes: 60, historyDays: 7, atoLinked: LINKED });
  const attackIds = new Set(p.labels.filter(l => l.pattern !== 'friendly_fraud').flatMap(l => l.checkoutIds));
  const issuerOf = new Map(p.events.filter(e => e.topic === ISSUER_TOPIC).map(e => [e.value.checkoutId, e.value]));
  const sets = { attack: {}, benign: {} };
  const add = (side, k, v) => { (sets[side][k] ||= new Set()).add(String(v)); };
  const shipCount = new Map();
  for (const e of p.events.filter(x => x.topic === CHECKOUT_TOPIC)) {
    const v = e.value; const side = attackIds.has(v.checkoutId) ? 'attack' : 'benign';
    const set = shipCount.get(v.shipping.hash) || new Set(); set.add(v.buyerId); shipCount.set(v.shipping.hash, set);
    const i = issuerOf.get(v.checkoutId);
    const age = (Date.parse(v.ts) - Date.parse(v.account.createdAt)) / DAY;
    const cls = i.decision === 'approved' ? 'approved' : i.decision === 'not_authorized' ? 'not_authorized' : `declined:${i.responseCode}`;
    const pairs = [['networkType', v.network.networkType], ['resaleClass', v.items.resaleClass], ['cardType', binInfo(v.card.bin).type], ['channel', v.channel],
      ['itemCount', v.items.count], ['small', v.amount.value <= 5], ['ageBucket', age < 3 ? 'lt3' : age < 30 ? 'lt30' : 'old'], ['bin', v.card.bin],
      ['ship', v.billing.hash === v.shipping.hash ? 'none' : v.billing.country === v.shipping.country ? 'same' : 'cross'], ['binIpCountry', binInfo(v.card.bin).country === v.network.ipCountry],
      ['merchant', v.merchantId], ['issuer', cls], ['threeDS', i.threeDS.outcome], ['keys', Object.keys(v).sort().join(',')]];
    for (const [k, val] of pairs) add(side, k, val);
    add(side, 'linkedIp', LINKED.some(l => l.ip === v.ip));
  }
  return { sets, shipCount, p, attackIds };
}

describe('simulator leakage', () => {
  for (const seed of [101, 202]) {
    it(`seed ${seed}: every attack value class also occurs in benign traffic`, () => {
      const { sets } = classes(seed);
      for (const [k, values] of Object.entries(sets.attack)) for (const v of values) expect(sets.benign[k]?.has(v), `${k}=${v}`).toBe(true);
    });
    it(`seed ${seed}: shared shipping addresses also occur among benign accounts (households)`, () => {
      const { shipCount, p, attackIds } = classes(seed);
      const benignShared = [...shipCount.entries()].filter(([hash, buyers]) => buyers.size > 1 && p.events.some(e => e.topic === CHECKOUT_TOPIC && e.value.shipping.hash === hash && !attackIds.has(e.value.checkoutId)));
      expect(benignShared.length).toBeGreaterThan(0);
    });
  }
  it('the issuer event shape is identical for attack and benign checkouts', () => {
    const { p, attackIds } = classes(101);
    const shapes = (side) => new Set(p.events.filter(e => e.topic === ISSUER_TOPIC && attackIds.has(e.value.checkoutId) === side).map(e => Object.keys(e.value).sort().join(',')));
    expect(shapes(true)).toEqual(shapes(false));
  });
});
```

`backend/services/payments/__tests__/label-wall.test.js`:

```js
// R4 / ruling 15: payments ground truth is never visible to detection code; payments never reaches ATO ground truth.
import { describe, it, expect } from 'vitest';
import path from 'path';
import { existsSync, readFileSync } from 'fs';
import { BACKEND, listSourceFiles, findImports, resolveImport } from '../../../agents/core/account-security/__tests__/helpers/import-scan.js';

const GT = path.join(BACKEND, 'services/payments/simulator/ground-truth-store.js');
const ATO_GT = path.join(BACKEND, 'services/ato/simulator/ground-truth-store.js');
const SIM = path.join(BACKEND, 'services/payments/simulator');
const TABLE = 'pay_ground_truth';
const TABLE_NAME_ALLOWED = new Set([path.join(BACKEND, 'services/payments/tables.js')]);
const DETECTION_ENTRIES = ['ingestion.js', 'scoring.js', 'history.js', 'ato-linkage.js', 'risk-events.js', 'stores.js', 'boot.js', 'runtime.js', 'constants.js', 'tables.js', 'hash-key.js', 'bins.js', 'mask.js']
  .map(f => path.join(BACKEND, 'services/payments', f))
  .concat(['features.js', 'context.js', 'scorer.js', 'score-event.js', 'event-schema.js', 'hashing.js', 'pan-guard.js'].map(f => path.join(BACKEND, 'agents/core/payment-risk', f)));
// Task 11 adds api.js, overview.js and status-view.js to this list.

const scanned = () => [...listSourceFiles(path.join(BACKEND, 'agents')), ...listSourceFiles(path.join(BACKEND, 'services/payments'), { exclude: [SIM] })];
const isTarget = (to, target) => to === target || to === target.replace(/\.js$/, '');
const directHits = (files, target) => files.flatMap(f => findImports(readFileSync(f, 'utf8')).filter(s => isTarget(resolveImport(f, s), target)).map(s => `${path.relative(BACKEND, f)} -> ${s}`));
function closure(entry) {
  const seen = new Set();
  const visit = (f) => {
    if (seen.has(f) || !existsSync(f)) return;
    seen.add(f);
    for (const spec of findImports(readFileSync(f, 'utf8'))) { const to = resolveImport(f, spec); if (to) visit(/\.(js|json)$/.test(to) ? to : `${to}.js`); }
  };
  visit(entry);
  return seen;
}

describe('payments label wall', () => {
  it('the ground-truth module is where the wall expects it', () => {
    expect(readFileSync(GT, 'utf8')).toContain("export const GROUND_TRUTH_TABLE = 'pay_ground_truth'");
  });
  it('scans agents/** and services/payments/** without the simulator (not vacuous)', () => {
    const files = scanned();
    expect(files).toContain(path.join(BACKEND, 'services/payments/ingestion.js'));
    expect(files.some(f => f.startsWith(SIM + path.sep))).toBe(false);
  });
  it('no scanned module imports the ground-truth module or names its table', () => {
    expect(directHits(scanned(), GT)).toEqual([]);
    expect(scanned().filter(f => !TABLE_NAME_ALLOWED.has(f) && readFileSync(f, 'utf8').includes(TABLE)).map(f => path.relative(BACKEND, f))).toEqual([]);
  });
  it('the detection entry points do not reach it, even transitively', () => {
    for (const e of DETECTION_ENTRIES) {
      expect(existsSync(e), path.relative(BACKEND, e)).toBe(true);
      expect([...closure(e)].filter(f => isTarget(f, GT))).toEqual([]);
    }
    expect(closure(path.join(BACKEND, 'services/payments/ingestion.js')).size).toBeGreaterThan(10);   // the walk is real
  });
  it('no payments file (simulator included) reaches ATO ground truth or names its table', () => {
    const all = listSourceFiles(path.join(BACKEND, 'services/payments'));
    for (const f of all) expect([...closure(f)].filter(x => isTarget(x, ATO_GT)), path.relative(BACKEND, f)).toEqual([]);
    expect(all.filter(f => readFileSync(f, 'utf8').includes('ato_ground_truth'))).toEqual([]);
  });
  it('self-test: the simulator itself does reach the module', () => {
    expect([...closure(path.join(SIM, 'plan.js'))].some(f => isTarget(f, GT))).toBe(true);
  });
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npx vitest run backend/services/payments/__tests__/issuer-sim.test.js backend/services/payments/__tests__/simulator-plan.test.js backend/services/payments/__tests__/simulator-leakage.test.js backend/services/payments/__tests__/label-wall.test.js`
Expected: FAIL (simulator modules missing).

- [ ] **Step 3: Implement**

`backend/services/payments/simulator/ids.js`:

```js
// backend/services/payments/simulator/ids.js — every simulator identifier (plan P1 rulings 3, 13). Hash-derived parts use
// the digit-free alphabet (toLetters), so no id can contain a card-number-shaped digit run, and no id names a pattern or a
// persona (the hashed keys may; the output never does). Vault secrets and address strings are HMAC inputs, never emitted.
import { createHash } from 'crypto';
import { toLetters } from '../../../agents/core/payment-risk/hashing.js';

const sha = (s) => createHash('sha256').update(String(s)).digest('hex');
export const lettersOf = (key, n) => toLetters(sha(key)).slice(0, n);
export const runTag = (runId) => lettersOf(`run:${runId}`, 8).toUpperCase();
export const buyerIdFor = (runId, key) => `BYR-${lettersOf(`buyer:${runId}:${key}`, 10).toUpperCase()}`;
export const cardTokenFor = (runId, cardKey, holderId) => `ctok_${lettersOf(`token:${runId}:${cardKey}:${holderId}`, 24)}`;
export const deviceFingerprintFor = (runId, key) => `dfp_${lettersOf(`device:${runId}:${key}`, 24)}`;
export const vaultSecretFor = (runId, cardKey) => `vault:${runId}:${cardKey}`;
export const addressFor = (runId, key) => `address:${runId}:${key}`;
export const seq6 = (n) => String(n).padStart(6, '0');
```

`backend/services/payments/simulator/catalog.js`:

```js
// backend/services/payments/simulator/catalog.js — shared simulator constants (defined once).
export { MIN, HOUR, DAY, compactTs } from '../../ato/simulator/plan-builder.js';

export const COUNTRIES = Object.freeze(['US', 'GB', 'DE', 'FR', 'CA', 'NL', 'ES', 'IT', 'AU', 'JP', 'BR', 'SG', 'IN', 'MX']);
export const COUNTRY_WEIGHTS = Object.freeze([['US', 30], ['GB', 12], ['DE', 10], ['FR', 8], ['CA', 6], ['NL', 4], ['ES', 4], ['IT', 4], ['AU', 5], ['JP', 4], ['BR', 4], ['SG', 3], ['IN', 3], ['MX', 3]]);
export const AMOUNT_RANGES = Object.freeze({ low: [10, 60], medium: [40, 250], high: [150, 900], digital: [2, 40], small: [0.5, 5] });
export const amountIn = (rng, [lo, hi]) => Math.round((lo + rng.next() * (hi - lo)) * 100) / 100;
export const iso = (ms) => new Date(ms).toISOString();
```

`backend/services/payments/simulator/ip-pool.js`:

```js
// backend/services/payments/simulator/ip-pool.js — simulated IPs from reserved shared address space (100.64.0.0/10), in
// sub-ranges disjoint from ATO's (ATO: 100.64/16, 100.96/16, 198.18/16, 198.19/16, 203.0.113/24), so a payments IP equals
// an ATO IP only when the plan deliberately uses ATO infrastructure (ato_linked_spend and its benign shared-egress
// lookalike). One allocator per plan; benign and attack addresses come from the same spans.
import { hashInt } from '../../ato/simulator/rng.js';
import { COUNTRIES } from './catalog.js';

const BLOCKS = Object.freeze({ residential: [100, 72], mobile: [100, 104], vpn: [100, 120], hosting: [100, 121], tor: [100, 122] });
export const IP_SPANS = Object.freeze({ residential: 20000, mobile: 10000, vpn: 2000, hosting: 3000, tor: 254 });

export function ipFor(type, n) {
  const block = BLOCKS[type];
  if (!block) throw new Error(`unknown network type: ${type}`);
  const k = Math.abs(Math.trunc(n));
  return `${block[0]}.${block[1]}.${Math.floor(k / 254) % 256}.${(k % 254) + 1}`;
}
export function networkTypeOf(ip) {
  for (const [type, [a, b]] of Object.entries(BLOCKS)) if (String(ip).startsWith(`${a}.${b}.`)) return type;
  return null;
}
/** The deterministic country of an egress address (VPN, hosting, Tor exits; hotels and roaming use the actor's country). */
export const egressCountry = (ip) => COUNTRIES[hashInt(`egress:${ip}`) % COUNTRIES.length];

export class IpAllocator {
  constructor() { this.byKey = new Map(); this.used = new Set(); }
  ip(type, key) {
    const span = IP_SPANS[type];
    if (!span) throw new Error(`unknown network type: ${type}`);
    const k = `${type}|${key}`;
    if (this.byKey.has(k)) return this.byKey.get(k);
    let n = hashInt(`ip:${k}`) % span;
    for (let tries = 0; this.used.has(ipFor(type, n)); tries++) {
      if (tries >= span) throw new Error(`ip span exhausted: ${type}`);
      n = (n + 1) % span;
    }
    const ip = ipFor(type, n);
    this.used.add(ip);
    this.byKey.set(k, ip);
    return ip;
  }
}
```

`backend/services/payments/simulator/personas.js`:

```js
// backend/services/payments/simulator/personas.js — benign personas with guaranteed minimum counts (ruling 13), so every
// attack value class has a benign counterpart on every seed (simulator-leakage.test.js).
export const PERSONAS = Object.freeze(['regular', 'traveller', 'gifter', 'bulk_digital', 'household', 'new_legit', 'privacy']);
const SHARES = Object.freeze({ traveller: 0.10, gifter: 0.10, bulk_digital: 0.08, household: 0.10, new_legit: 0.07, privacy: 0.03 });
const MINIMUM = Object.freeze({ traveller: 2, gifter: 2, bulk_digital: 2, household: 4, new_legit: 2, privacy: 1 });

export function assignPersonas(count, rng) {
  const out = [];
  for (const [p, share] of Object.entries(SHARES)) for (let i = 0, n = Math.max(MINIMUM[p], Math.round(share * count)); i < n; i++) out.push(p);
  while (out.length < count) out.push('regular');
  return rng.shuffle(out.slice(0, count));
}
```

`backend/services/payments/simulator/issuer.js`:

```js
// backend/services/payments/simulator/issuer.js — the issuer simulator (ruling 13). The outcome depends ONLY on the card's
// state, the holder relation (owner or impostor), the amount and the card's issuing country: never on a pattern or label.
// Strong customer authentication: SCA countries require 3-D Secure above $30; elsewhere issuers ask for it on half of the
// checkouts above $500. Liability shifts when the cardholder was authenticated (frictionless or challenge passed).
import { SCA_COUNTRIES } from '../bins.js';
import { LIABILITY_SHIFT_OUTCOMES } from '../../../agents/core/payment-risk/vocabulary.js';

export const CARD_STATES = Object.freeze(['valid', 'invalid', 'expired', 'cvv_mismatch', 'reported_lost', 'insufficient', 'do_not_honor']);
const STATE_CODE = Object.freeze({ invalid: '14', expired: '54', cvv_mismatch: 'N7', insufficient: '51', do_not_honor: '05' });
const OWNER_3DS = Object.freeze([['frictionless', 70], ['challenge_passed', 25], ['abandoned', 4], ['challenge_failed', 1]]);
const IMPOSTOR_3DS = Object.freeze([['frictionless', 15], ['challenge_passed', 5], ['abandoned', 35], ['challenge_failed', 45]]);
const declined = (responseCode) => ({ decision: 'declined', responseCode, threeDS: 'not_attempted', liabilityShift: false });

export function issuerOutcome(rng, { state, cardCountry, amount, holder }) {
  if (!CARD_STATES.includes(state)) throw new Error(`unknown card state: ${state}`);
  if (state === 'reported_lost') return declined(rng.pick(['41', '43']));
  if (STATE_CODE[state]) return declined(STATE_CODE[state]);
  const sca = SCA_COUNTRIES.includes(cardCountry) && amount > 30;
  const asked = sca || (amount > 500 && rng.chance(0.5));
  const threeDS = asked ? rng.weighted(holder === 'owner' ? OWNER_3DS : IMPOSTOR_3DS) : 'not_attempted';
  if (threeDS === 'abandoned' || threeDS === 'challenge_failed') return { decision: 'not_authorized', responseCode: null, threeDS, liabilityShift: false };
  const liabilityShift = LIABILITY_SHIFT_OUTCOMES.includes(threeDS);
  const issuerCheck = holder === 'owner' ? 0.005 : (amount > 300 ? 0.2 : 0.05);   // the issuer's own fraud model (code 59)
  if (rng.chance(issuerCheck)) return { decision: 'declined', responseCode: '59', threeDS, liabilityShift };
  return { decision: 'approved', responseCode: '00', threeDS, liabilityShift };
}
```

`backend/services/payments/simulator/plan-builder.js`:

```js
// backend/services/payments/simulator/plan-builder.js — collects checkouts (each with its issuer result) in generation
// order, then sorts by ts and assigns ids in ts order, so a checkout's number says when it happened, never who made it.
import { CHECKOUT_TOPIC, ISSUER_TOPIC, ACCOUNT_FIELD } from '../constants.js';
import { CURRENCY } from '../../../agents/core/payment-risk/vocabulary.js';
import { runTag, seq6 } from './ids.js';
import { iso } from './catalog.js';

export class PlanBuilder {
  constructor({ runId }) {
    this.runId = runId;
    this.tag = runTag(runId);
    this.items = [];
    this.labels = [];
    this.gen = 0;
  }

  /** c = { tsMs, buyer: { buyerId, country, createdMs }, merchantId, card: { fingerprint, bin, last4, info }, token, device,
   *  net: { ip, type, country }, billing: { hash, country }, shipping: { hash, country }, amount, resaleClass, itemCount,
   *  channel, issuer: { decision, responseCode, threeDS, liabilityShift }, issuerDelayMs }. Returns a ref for labels. */
  checkout(c) {
    const ref = { ...c, gen: this.gen++, checkoutId: null };
    this.items.push(ref);
    return ref;
  }

  label(pattern, refs) { if (refs.length) this.labels.push({ pattern, refs: [...refs] }); }

  finalize() {
    const ordered = [...this.items].sort((a, b) => a.tsMs - b.tsMs || a.gen - b.gen);
    const events = [];
    ordered.forEach((it, i) => {
      const seq = seq6(i + 1);
      it.checkoutId = `CHK-${this.tag}-${seq}`;
      const common = { schemaVersion: 1, checkoutId: it.checkoutId, runId: this.runId, simulated: true, [ACCOUNT_FIELD]: it.buyer.buyerId };
      events.push({ topic: CHECKOUT_TOPIC, key: it.buyer.buyerId, tsMs: it.tsMs, order: 0, gen: it.gen, value: {
        ...common, eventId: `PCE-${this.tag}-${seq}`, ts: iso(it.tsMs), account: { createdAt: iso(it.buyer.createdMs), country: it.buyer.country },
        merchantId: it.merchantId, card: { token: it.token, fingerprint: it.card.fingerprint, bin: it.card.bin, last4: it.card.last4 },
        device: { fingerprint: it.device }, ip: it.net.ip, network: { ipCountry: it.net.country ?? null, networkType: it.net.type ?? null },
        billing: { hash: it.billing.hash, country: it.billing.country }, shipping: { hash: it.shipping.hash, country: it.shipping.country },
        amount: { value: it.amount, currency: CURRENCY }, items: { count: it.itemCount, resaleClass: it.resaleClass }, channel: it.channel
      } });
      const its = it.tsMs + it.issuerDelayMs;
      events.push({ topic: ISSUER_TOPIC, key: it.buyer.buyerId, tsMs: its, order: 1, gen: it.gen, value: {
        ...common, eventId: `PIE-${this.tag}-${seq}`, ts: iso(its), decision: it.issuer.decision, responseCode: it.issuer.responseCode,
        threeDS: { outcome: it.issuer.threeDS }, liabilityShift: it.issuer.liabilityShift
      } });
    });
    events.sort((a, b) => a.tsMs - b.tsMs || a.order - b.order || a.gen - b.gen);
    const labels = this.labels.map((l, i) => ({ labelId: `PGT-${this.tag}-${String(i + 1).padStart(4, '0')}`, runId: this.runId, pattern: l.pattern, checkoutIds: l.refs.map(r => r.checkoutId), simulated: true }));
    return { events: events.map(({ topic, key, value }) => ({ topic, key, value })), labels };
  }
}
```

`backend/services/payments/simulator/world.js`:

```js
// backend/services/payments/simulator/world.js — the seeded actors: accounts with persona, country, account age, devices,
// home and mobile IPs, a home address (keyed hash + country) and a card. Households (2-3 members) share the first member's
// address and card, and sometimes its device. Guaranteed lookalikes: one- and ten-day-old legitimate accounts; two prepaid
// holders. `benignBins` collects the BINs legitimate checkouts actually used (attack cards are drawn from them).
import { createRng } from '../../ato/simulator/rng.js';
import { normalizeAddress } from '../../../agents/core/payment-risk/hashing.js';
import { BINS, binInfo } from '../bins.js';
import { COUNTRIES, COUNTRY_WEIGHTS, DAY, HOUR } from './catalog.js';
import { assignPersonas } from './personas.js';
import { buyerIdFor, deviceFingerprintFor, vaultSecretFor, addressFor } from './ids.js';

export const addressHash = (hasher, runId, key) => hasher.hash('address', normalizeAddress(addressFor(runId, key)));

export function makeCard({ rng, hasher, runId, key, country = null, type = null, bin = null, last4 = null }) {
  let pool = bin ? BINS.filter(b => b.bin === bin) : BINS.filter(b => (!country || b.country === country) && (!type || b.type === type));
  if (!pool.length) pool = BINS.filter(b => !type || b.type === type);
  const pick = rng.pick(pool);
  return { key, bin: pick.bin, info: binInfo(pick.bin), last4: last4 ?? String(rng.int(0, 9999)).padStart(4, '0'), fingerprint: hasher.hash('card', vaultSecretFor(runId, key)) };
}

export function buildWorld({ runId, seed, hasher, count, windows, alloc }) {
  const rng = createRng(`${seed}:world`);
  const personas = assignPersonas(count, rng);
  const buyers = personas.map((persona, i) => {
    const country = rng.weighted(COUNTRY_WEIGHTS);
    const createdMs = persona === 'new_legit' ? windows.anchor - rng.int(1, 6) * DAY - rng.int(0, 20) * HOUR : windows.anchor - rng.int(60, 2000) * DAY;
    const devices = [deviceFingerprintFor(runId, `b${i}:d0`)];
    if (rng.chance(0.4)) devices.push(deviceFingerprintFor(runId, `b${i}:d1`));
    const type = rng.chance(0.08) ? 'prepaid' : rng.chance(0.7) ? 'credit' : 'debit';
    return {
      index: i, buyerId: buyerIdFor(runId, `b${i}`), persona, country, createdMs, devices,
      homeIp: alloc.ip('residential', `home:${i}`), mobileIp: alloc.ip('mobile', `mobile:${i}`),
      home: { hash: addressHash(hasher, runId, `home:${i}`), country },
      abroad: persona === 'traveller' ? rng.pick(COUNTRIES.filter(c => c !== country)) : null,
      cards: [makeCard({ rng, hasher, runId, key: `b${i}:c0`, country, type })], sharedCard: null, n: 0
    };
  });
  const [fresh, fresh2] = buyers.filter(b => b.persona === 'new_legit');
  if (fresh) fresh.createdMs = windows.anchor - DAY - 2 * HOUR;          // a one-day-old legitimate account
  if (fresh2) fresh2.createdMs = windows.anchor - 10 * DAY;               // and a ten-day-old one
  const prepaid = buyers.filter(b => b.cards[0].info.type === 'prepaid').length;
  for (const b of buyers.filter(x => x.persona === 'regular').slice(0, Math.max(0, 2 - prepaid))) b.cards[0] = makeCard({ rng, hasher, runId, key: `b${b.index}:c0`, country: b.country, type: 'prepaid' });
  const hh = buyers.filter(b => b.persona === 'household');
  for (let g = 0; g < hh.length;) {
    const left = hh.length - g;
    let size = left <= 3 ? left : rng.int(2, 3);
    if (left - size === 1) size = 2;
    const [first, ...rest] = hh.slice(g, g + size);
    for (const m of rest) {
      m.country = first.country;
      m.home = first.home;
      m.homeIp = first.homeIp;
      m.sharedCard = first.cards[0];
      if (rng.chance(0.4)) m.devices.push(first.devices[0]);
    }
    g += size;
  }
  return { buyers, victimIds: new Set(), households: hh, benignBins: new Set() };
}
```

`backend/services/payments/simulator/benign.js`:

```js
// backend/services/payments/simulator/benign.js — legitimate checkouts and their lookalikes (ruling 13): travellers abroad
// (foreign IP country, sometimes a VPN), gifts shipped elsewhere (the first one across a border), bulk and digital-goods
// buyers (many small purchases), households sharing an address, a card and sometimes a device, brand-new legitimate
// accounts buying high-resale goods, privacy users on VPN / hosting / Tor egress, retries after insufficient funds, rare
// card typos / expired / lost cards, and a shared egress with ATO-linked infrastructure. ensureCoverage forces one benign
// checkout for every value class an attack can show, so the leakage test holds on every seed.
import { RESALE_CLASSES } from '../../../agents/core/payment-risk/vocabulary.js';
import { AMOUNT_RANGES, amountIn, COUNTRIES, HOUR, MIN } from './catalog.js';
import { issuerOutcome } from './issuer.js';
import { addressHash } from './world.js';
import { cardTokenFor } from './ids.js';
import { egressCountry } from './ip-pool.js';

const REGULAR = [['low', 40], ['medium', 40], ['high', 12], ['digital', 8]];
const RESALE = Object.freeze({ regular: REGULAR, traveller: REGULAR, household: REGULAR, privacy: REGULAR, gifter: [['low', 30], ['medium', 45], ['high', 20], ['digital', 5]], bulk_digital: [['digital', 80], ['low', 20]], new_legit: [['high', 35], ['medium', 40], ['low', 25]] });
const BENIGN_STATES = Object.freeze([['valid', 920], ['insufficient', 40], ['do_not_honor', 20], ['expired', 10], ['cvv_mismatch', 7], ['invalid', 3]]);
const liveTs = (ctx) => ctx.rng.int(ctx.windows.liveFrom, ctx.windows.anchor - 1);

function benignNet(ctx, buyer, live, n) {
  const { rng, alloc } = ctx;
  if (buyer.persona === 'privacy') { const type = ['vpn', 'hosting', 'tor'][n % 3]; const ip = alloc.ip(type, `privacy:${buyer.index}:${type}`); return { ip, type, country: egressCountry(ip) }; }
  if (buyer.persona === 'traveller' && live) {
    if (rng.chance(0.15)) { const ip = alloc.ip('vpn', `travel-vpn:${buyer.index}`); return { ip, type: 'vpn', country: egressCountry(ip) }; }
    const type = rng.chance(0.7) ? 'residential' : 'mobile';
    return { ip: alloc.ip(type, `hotel:${buyer.index}:${type}`), type, country: buyer.abroad };
  }
  return rng.chance(0.3) ? { ip: buyer.mobileIp, type: 'mobile', country: buyer.country } : { ip: buyer.homeIp, type: 'residential', country: buyer.country };
}

function benignShipping(ctx, buyer, n) {
  const { rng, hasher, runId } = ctx;
  if (buyer.persona !== 'gifter' || !(n === 0 || rng.chance(0.4))) return buyer.home;
  const cross = n === 0 || rng.chance(0.3);
  return { hash: addressHash(hasher, runId, `gift:${buyer.index}:${n}`), country: cross ? rng.pick(COUNTRIES.filter(c => c !== buyer.country)) : buyer.country };
}

/** One legitimate checkout (and, after an insufficient-funds decline, sometimes a smaller retry). Options force a value
 *  class (coverage, friendly fraud): resale, amount, net, shipping, state, issuer. */
export function benignCheckout(ctx, buyer, tsMs, { live = false, resale = null, amount = null, net = null, shipping = null, state = null, issuer = null } = {}) {
  const { b, rng, runId } = ctx;
  const n = buyer.n++;
  const resaleClass = resale ?? rng.weighted(RESALE[buyer.persona]);
  const small = amount === null && buyer.persona === 'bulk_digital' && rng.chance(0.3);
  const value = amount ?? amountIn(rng, small ? AMOUNT_RANGES.small : AMOUNT_RANGES[resaleClass]);
  const device = rng.chance(0.85) ? buyer.devices[0] : buyer.devices[buyer.devices.length - 1];
  const network = net ?? benignNet(ctx, buyer, live, n);
  const card = buyer.sharedCard && rng.chance(0.5) ? buyer.sharedCard : buyer.cards[0];
  ctx.world.benignBins.add(card.bin);
  const ship = shipping ?? benignShipping(ctx, buyer, n);
  const cardState = state ?? rng.weighted(BENIGN_STATES);
  const outcome = issuer ?? issuerOutcome(rng, { state: cardState, cardCountry: card.info.country, amount: value, holder: 'owner' });
  const ref = b.checkout({ tsMs, buyer, merchantId: rng.pick(ctx.merchants), card, token: cardTokenFor(runId, card.key, buyer.buyerId), device, net: network, billing: buyer.home, shipping: ship, amount: value, resaleClass, itemCount: rng.int(1, 3), channel: rng.chance(0.7) ? 'web' : 'app', issuer: outcome, issuerDelayMs: rng.int(1000, 4000) });
  if (!issuer && outcome.responseCode === '51' && rng.chance(0.5)) benignCheckout(ctx, buyer, tsMs + rng.int(2, 10) * MIN, { live, resale: resaleClass, amount: Math.max(1, Math.round(value * 60) / 100), net: network, shipping: ship, state: 'valid' });
  return ref;
}

const FORCED_ISSUER = Object.freeze([
  { decision: 'approved', responseCode: '00', threeDS: 'frictionless', liabilityShift: true },
  { decision: 'approved', responseCode: '00', threeDS: 'challenge_passed', liabilityShift: true },
  { decision: 'not_authorized', responseCode: null, threeDS: 'challenge_failed', liabilityShift: false },
  { decision: 'not_authorized', responseCode: null, threeDS: 'abandoned', liabilityShift: false },
  ...['05', '14', '41', '43', '51', '54', '59', 'N7'].map(responseCode => ({ decision: 'declined', responseCode, threeDS: 'not_attempted', liabilityShift: false }))
]);

function ensureCoverage(ctx) {
  const { world, alloc, hasher, runId, rng } = ctx;
  const first = (p) => world.buyers.find(x => x.persona === p);
  const regular = first('regular');
  if (regular) {
    for (const resale of RESALE_CLASSES) benignCheckout(ctx, regular, liveTs(ctx), { live: true, resale });
    for (const issuer of FORCED_ISSUER) benignCheckout(ctx, regular, liveTs(ctx), { live: true, issuer });
    for (const count of [1, 2, 3]) { const ref = benignCheckout(ctx, regular, liveTs(ctx), { live: true }); ref.itemCount = count; }
  }
  const bulk = first('bulk_digital');
  if (bulk) benignCheckout(ctx, bulk, liveTs(ctx), { live: true, resale: 'digital', amount: 2.5 });
  for (const fresh of world.buyers.filter(x => x.persona === 'new_legit').slice(0, 2)) benignCheckout(ctx, fresh, liveTs(ctx), { live: true, resale: 'high' });
  const gifter = first('gifter');
  if (gifter) {
    benignCheckout(ctx, gifter, liveTs(ctx), { live: true, shipping: { hash: addressHash(hasher, runId, `gift:${gifter.index}:abroad`), country: COUNTRIES.find(c => c !== gifter.country) } });
    benignCheckout(ctx, gifter, liveTs(ctx), { live: true, shipping: { hash: addressHash(hasher, runId, `gift:${gifter.index}:home-country`), country: gifter.country } });
  }
  const traveller = first('traveller');
  if (traveller) benignCheckout(ctx, traveller, liveTs(ctx), { live: true });
  const prepaid = world.buyers.find(x => x.cards[0].info.type === 'prepaid');
  if (prepaid) benignCheckout(ctx, prepaid, liveTs(ctx), { live: true });
  const privacy = first('privacy');
  if (privacy) for (const type of ['vpn', 'hosting', 'tor']) { const ip = alloc.ip(type, `privacy:${privacy.index}:${type}`); benignCheckout(ctx, privacy, liveTs(ctx), { live: true, net: { ip, type, country: egressCountry(ip) } }); }
  for (const member of world.households.slice(0, 3)) benignCheckout(ctx, member, liveTs(ctx), { live: true });
  // every merchant, every BIN in use and every channel appear in benign traffic
  if (regular) for (const merchantId of ctx.merchants) { const ref = benignCheckout(ctx, regular, liveTs(ctx), { live: true }); ref.merchantId = merchantId; }
  if (regular) for (const channel of ['web', 'app']) { const ref = benignCheckout(ctx, regular, liveTs(ctx), { live: true }); ref.channel = channel; }
  void rng;
}

export function planBenign(ctx) {
  const { world, rng, windows, atoLinked } = ctx;
  for (const buyer of world.buyers) {
    const from = Math.max(windows.historyFrom, buyer.createdMs + HOUR);
    const history = buyer.persona === 'bulk_digital' ? rng.int(6, 15) : buyer.persona === 'privacy' ? rng.int(3, 6) : rng.int(0, 4);
    for (let k = 0; k < history && from < windows.liveFrom; k++) benignCheckout(ctx, buyer, rng.int(from, windows.liveFrom - 1));
    const live = buyer.persona === 'bulk_digital' ? rng.int(1, 3) : buyer.persona === 'new_legit' ? (rng.chance(0.6) ? 1 : 0) : (rng.chance(0.25) ? 1 : 0) + (buyer.persona === 'traveller' ? 1 : 0);
    for (let k = 0; k < live; k++) benignCheckout(ctx, buyer, liveTs(ctx), { live: true });
  }
  ensureCoverage(ctx);
  // shared egress: legitimate accounts on a VPN / hosting exit that ATO detection also saw (prefer those network types)
  const egressPool = atoLinked.filter(l => l.networkType === 'vpn' || l.networkType === 'hosting');
  const pool = egressPool.length ? egressPool : atoLinked;
  const candidates = world.buyers.filter(x => x.persona === 'regular' || x.persona === 'traveller').slice(0, 2);
  if (pool.length) candidates.forEach((buyer, j) => { const l = pool[j % pool.length]; benignCheckout(ctx, buyer, liveTs(ctx), { live: true, net: { ip: l.ip, type: l.networkType ?? null, country: l.country ?? null } }); });
}
```

Note for the implementer: every attack card's BIN is drawn from `world.benignBins` (BINs legitimate checkouts of the run used), card holders are accounts with legitimate checkouts, and card testing / BIN attack use the `small` amount range bulk buyers also use; the `bin`, `cardType` and `small` leakage classes rely on that.

`backend/services/payments/simulator/patterns.js`:

```js
// backend/services/payments/simulator/patterns.js — the six attack patterns of spec §5 (ruling 13), all in the live window.
// Each adds checkouts through the builder (issuer results from the mechanism-only issuer simulator, holder 'impostor'
// except friendly fraud) and one ground-truth label per instance. Keys passed to the id helpers may name a pattern; the
// emitted ids never do (they are hashes).
import { AMOUNT_RANGES, amountIn, COUNTRIES, DAY, MIN } from './catalog.js';
import { issuerOutcome } from './issuer.js';
import { makeCard, addressHash } from './world.js';
import { benignCheckout } from './benign.js';
import { buyerIdFor, deviceFingerprintFor, cardTokenFor } from './ids.js';
import { egressCountry } from './ip-pool.js';
import { binInfo } from '../bins.js';

const STATES = Object.freeze({
  card_testing: [['valid', 35], ['invalid', 30], ['expired', 15], ['cvv_mismatch', 10], ['reported_lost', 10]],
  bin_attack: [['valid', 10], ['invalid', 60], ['expired', 20], ['cvv_mismatch', 10]]
});

const liveStart = (ctx, spanMs) => ctx.rng.int(ctx.windows.liveFrom, Math.max(ctx.windows.liveFrom, ctx.windows.anchor - spanMs - 1));
function account(ctx, key, firstTsMs, maxAgeDays) {
  return { buyerId: buyerIdFor(ctx.runId, `acct:${key}`), country: ctx.rng.pick(COUNTRIES), createdMs: firstTsMs - ctx.rng.int(0, maxAgeDays) * DAY - ctx.rng.int(10, 600) * MIN };
}
function egress(ctx, key, types) {
  const type = ctx.rng.weighted(types);
  const ip = ctx.alloc.ip(type, key);
  return { ip, type, country: type === 'residential' ? ctx.rng.pick(COUNTRIES) : egressCountry(ip) };
}
/** A BIN that legitimate checkouts of this run already used (optionally of one card type), so a BIN never separates
 *  attack from benign traffic by construction (leakage test). */
function benignBin(ctx, type = null) {
  const bins = [...ctx.world.benignBins].sort();
  const typed = type ? bins.filter(b => binInfo(b)?.type === type) : bins;
  return ctx.rng.pick(typed.length ? typed : bins);
}
/** Distinct legitimate card holders (with legitimate checkouts in this run) whose cards someone else uses (stolen card,
 *  ring, ATO-linked spend). */
function cardHolders(ctx, k) {
  const pool = ctx.world.buyers.filter(x => ['regular', 'gifter', 'traveller'].includes(x.persona) && x.n > 0 && !ctx.world.victimIds.has(x.buyerId));
  const picked = ctx.rng.shuffle(pool).slice(0, k);
  for (const v of picked) ctx.world.victimIds.add(v.buyerId);
  return picked;
}
function attackCheckout(ctx, { tsMs, acct, card, device, net, billing, shipping, amount, resaleClass, state = 'valid', merchantId = null }) {
  const { b, rng, runId } = ctx;
  return b.checkout({
    tsMs, buyer: acct, merchantId: merchantId ?? rng.pick(ctx.merchants), card, token: cardTokenFor(runId, card.key, acct.buyerId), device, net, billing, shipping, amount, resaleClass,
    itemCount: resaleClass === 'digital' ? 1 : rng.int(1, 3), channel: rng.chance(0.8) ? 'web' : 'app',
    issuer: issuerOutcome(rng, { state, cardCountry: card.info.country, amount, holder: 'impostor' }), issuerDelayMs: rng.int(1000, 4000)
  });
}

function cardTesting(ctx) {
  const { rng, b, hasher, runId } = ctx;
  const n = rng.int(18, 35);
  const start = liveStart(ctx, n * 60e3);
  const device = deviceFingerprintFor(runId, 'probe:device');
  const net = egress(ctx, 'probe:net', [['hosting', 5], ['vpn', 2], ['residential', 3]]);
  const accts = Array.from({ length: rng.int(1, 2) }, (_, j) => account(ctx, `probe:${j}`, start, 2));
  const merchantId = rng.pick(ctx.merchants);
  const refs = [];
  let t = start;
  for (let i = 0; i < n; i++) {
    const card = makeCard({ rng, hasher, runId, key: `probe:card:${i}`, bin: benignBin(ctx) });
    const billing = { hash: addressHash(hasher, runId, `probe:bill:${i}`), country: card.info.country };
    for (let k = 0, attempts = rng.chance(0.2) ? 2 : 1; k < attempts; k++) {
      t += rng.int(5, 30) * 1000;
      refs.push(attackCheckout(ctx, { tsMs: t, acct: accts[i % accts.length], card, device, net, billing, shipping: billing, amount: amountIn(rng, AMOUNT_RANGES.small), resaleClass: 'digital', state: rng.weighted(STATES.card_testing), merchantId }));
    }
  }
  b.label('card_testing', refs);
  return {};
}

function binAttack(ctx) {
  const { rng, b, hasher, runId } = ctx;
  const bin = benignBin(ctx);
  const n = rng.int(25, 45);
  const start = liveStart(ctx, n * 20e3);
  const devices = Array.from({ length: rng.int(2, 3) }, (_, j) => deviceFingerprintFor(runId, `enum:device:${j}`));
  const nets = devices.map((_, j) => egress(ctx, `enum:net:${j}`, [['hosting', 6], ['vpn', 4]]));
  const accts = Array.from({ length: rng.int(1, 2) }, (_, j) => account(ctx, `enum:${j}`, start, 1));
  const merchantId = rng.pick(ctx.merchants);
  const base = rng.int(0, 9999 - n);
  const refs = [];
  let t = start;
  for (let i = 0; i < n; i++) {
    const card = makeCard({ rng, hasher, runId, key: `enum:card:${i}`, bin, last4: String(base + i).padStart(4, '0') });
    const j = i % devices.length;
    const billing = { hash: addressHash(hasher, runId, `enum:bill:${i}`), country: card.info.country };
    t += rng.int(3, 20) * 1000;
    refs.push(attackCheckout(ctx, { tsMs: t, acct: accts[i % accts.length], card, device: devices[j], net: nets[j], billing, shipping: billing, amount: amountIn(rng, AMOUNT_RANGES.small), resaleClass: 'digital', state: rng.weighted(STATES.bin_attack), merchantId }));
  }
  b.label('bin_attack', refs);
  return {};
}

function stolenCard(ctx) {
  const { rng, b, hasher, runId } = ctx;
  const holders = cardHolders(ctx, rng.int(3, 5));
  if (!holders.length) return { skipped: 'no_card_holders' };
  holders.forEach((v, k) => {
    const card = v.cards[0];
    const start = liveStart(ctx, 45 * MIN);
    const acct = account(ctx, `taker:${k}`, start, 3);
    const net = rng.chance(0.5)
      ? egress(ctx, `taker:net:${k}`, [['vpn', 1], ['hosting', 1]])
      : { ip: ctx.alloc.ip('residential', `taker:res:${k}`), type: 'residential', country: rng.chance(0.7) ? rng.pick(COUNTRIES.filter(c => c !== card.info.country)) : card.info.country };
    const shipping = { hash: addressHash(hasher, runId, `taker:ship:${k}`), country: rng.chance(0.6) ? rng.pick(COUNTRIES.filter(c => c !== v.home.country)) : v.home.country };
    const state = rng.chance(0.2) ? 'reported_lost' : 'valid';
    const device = deviceFingerprintFor(runId, `taker:device:${k}`);
    const refs = [];
    let t = start;
    for (let i = 0, m = rng.int(1, 3); i < m; i++) { t += rng.int(2, 15) * MIN; refs.push(attackCheckout(ctx, { tsMs: t, acct, card, device, net, billing: v.home, shipping, amount: amountIn(rng, [300, 1500]), resaleClass: rng.chance(0.7) ? 'high' : 'medium', state })); }
    b.label('stolen_card', refs);
  });
  return {};
}

function reshippingRing(ctx) {
  const { rng, b, hasher, runId } = ctx;
  const holders = cardHolders(ctx, rng.int(3, 5));
  if (holders.length < 2) return { skipped: 'no_card_holders' };
  const dropCountry = rng.pick(COUNTRIES);
  const drops = Array.from({ length: rng.int(1, 2) }, (_, j) => ({ hash: addressHash(hasher, runId, `drop:${j}`), country: dropCountry }));
  const start = liveStart(ctx, 50 * MIN);
  const refs = [];
  holders.forEach((v, k) => {
    let t = start + k * rng.int(3, 8) * MIN;
    const acct = account(ctx, `mule:${k}`, t, 20);
    const device = deviceFingerprintFor(runId, `mule:device:${k}`);
    const net = { ip: ctx.alloc.ip('residential', `mule:proxy:${k}`), type: 'residential', country: dropCountry };
    for (let i = 0, n = rng.int(1, 3); i < n; i++) { t += rng.int(1, 6) * MIN; refs.push(attackCheckout(ctx, { tsMs: t, acct, card: v.cards[0], device, net, billing: v.home, shipping: drops[(k + i) % drops.length], amount: amountIn(rng, AMOUNT_RANGES.high), resaleClass: 'high' })); }
  });
  b.label('reshipping_ring', refs);
  return {};
}

/** A genuine purchase by the genuine card holder that will later be disputed (P3). Indistinguishable at checkout. */
function friendlyFraud(ctx) {
  const { rng, b, world } = ctx;
  const pool = world.buyers.filter(x => x.persona === 'regular' && !world.victimIds.has(x.buyerId));
  const picked = rng.shuffle(pool).slice(0, rng.int(2, 4));
  if (!picked.length) return { skipped: 'no_accounts' };
  for (const buyer of picked) {
    world.victimIds.add(buyer.buyerId);
    b.label('friendly_fraud', [benignCheckout(ctx, buyer, rng.int(ctx.windows.liveFrom, ctx.windows.anchor - 1), { live: true, amount: amountIn(rng, [100, 600]), resale: rng.pick(['medium', 'high', 'digital']), state: 'valid' })]);
  }
  return {};
}

/** Spend from infrastructure that ATO detection flagged (ruling 9): new accounts, high-resale goods, a taken card or an own prepaid card. */
function atoLinkedSpend(ctx) {
  const { rng, b, hasher, runId, atoLinked } = ctx;
  if (!atoLinked.length) return { skipped: 'no_ato_infrastructure' };
  const k = rng.int(2, 3);
  const holders = cardHolders(ctx, k);
  for (let i = 0; i < k; i++) {
    const l = atoLinked[i % atoLinked.length];
    const start = liveStart(ctx, 30 * MIN);
    const acct = account(ctx, `linked:${i}`, start, 5);
    const own = !holders[i] || rng.chance(0.4);
    const card = own ? makeCard({ rng, hasher, runId, key: `linked:card:${i}`, bin: benignBin(ctx, 'prepaid') }) : holders[i].cards[0];
    const billing = own ? { hash: addressHash(hasher, runId, `linked:bill:${i}`), country: card.info.country } : holders[i].home;
    const shipping = { hash: addressHash(hasher, runId, `linked:ship:${i}`), country: l.country ?? card.info.country };
    const device = deviceFingerprintFor(runId, `linked:device:${i}`);
    const refs = [];
    let t = start;
    for (let j = 0, n = rng.int(1, 2); j < n; j++) { t += rng.int(2, 12) * MIN; refs.push(attackCheckout(ctx, { tsMs: t, acct, card, device, net: { ip: l.ip, type: l.networkType ?? null, country: l.country ?? null }, billing, shipping, amount: amountIn(rng, [100, 800]), resaleClass: 'high' })); }
    b.label('ato_linked_spend', refs);
  }
  return {};
}

export const PATTERN_IMPL = Object.freeze({ card_testing: cardTesting, bin_attack: binAttack, stolen_card: stolenCard, reshipping_ring: reshippingRing, friendly_fraud: friendlyFraud, ato_linked_spend: atoLinkedSpend });
```

`backend/services/payments/simulator/ground-truth-store.js`:

```js
// backend/services/payments/simulator/ground-truth-store.js
/**
 * THE payments ground-truth module (spec §5 label wall; plan P1 ruling 15). Only the payments simulator (writer, cleanup,
 * CLI report) and backend/evaluation/payments/ may import it. backend/services/payments/__tests__/label-wall.test.js fails
 * if any module under backend/agents/ or backend/services/payments/ (outside simulator/) imports it or names its table.
 */
import { queryAllByRun } from '../../../agents/core/account-security/fields.js';
import { RUN_ID_RE, CHECKOUT_ID_RE } from '../constants.js';

export const GROUND_TRUTH_TABLE = 'pay_ground_truth';
export const PATTERNS = Object.freeze(['card_testing', 'bin_attack', 'stolen_card', 'reshipping_ring', 'friendly_fraud', 'ato_linked_spend']);
const LABEL_ID_RE = /^PGT-[A-Za-z0-9-]{1,64}$/;

export class PaymentsGroundTruthStore {
  constructor({ getDb }) { this.getDb = getDb; }
  async record(label) {
    const ok = label && LABEL_ID_RE.test(String(label.labelId)) && RUN_ID_RE.test(String(label.runId)) && PATTERNS.includes(label.pattern)
      && Array.isArray(label.checkoutIds) && label.checkoutIds.length > 0 && label.checkoutIds.every(id => CHECKOUT_ID_RE.test(String(id))) && label.simulated === true;
    if (!ok) throw Object.assign(new Error('invalid ground-truth label'), { code: 'invalid_label' });
    await this.getDb().insert(GROUND_TRUTH_TABLE, 'label_id', label.labelId, label);
    return label;
  }
  listByRun(runId) { return queryAllByRun(this.getDb(), GROUND_TRUTH_TABLE, runId); }
}
```

`backend/services/payments/simulator/plan.js`:

```js
// backend/services/payments/simulator/plan.js
/**
 * One simulator run as a pure, seeded plan (R4, ruling 13): actors, benign traffic with lookalikes, the six patterns, issuer
 * results and ground-truth labels. Same (seed, runId, key, merchants as a set, buyers, anchor, minutes, historyDays,
 * patterns, atoLinked) -> identical plan. Simulated time ("compressed clock"): history is backdated before a live window
 * that ends at the anchor; the runner produces everything at once in ts order. Nothing here touches the database or Kafka.
 */
import { createRng } from '../../ato/simulator/rng.js';
import { RUN_ID_RE, ENTITY_ID_RE, CHECKOUT_TOPIC } from '../constants.js';
import { NETWORK_TYPES } from '../../../agents/core/payment-risk/vocabulary.js';
import { COUNTRY_RE } from '../../../agents/core/payment-risk/event-schema.js';
import { IpAllocator } from './ip-pool.js';
import { PlanBuilder } from './plan-builder.js';
import { buildWorld } from './world.js';
import { planBenign } from './benign.js';
import { PATTERN_IMPL } from './patterns.js';
import { PATTERNS } from './ground-truth-store.js';
import { MIN, DAY, iso } from './catalog.js';

export { PATTERNS };
export const MIN_BUYERS_WITH_PATTERNS = 40;
export const LIMITS = Object.freeze({ buyers: [5, 1000], minutes: [30, 240], historyDays: [1, 30] });
const IPV4 = /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;
const fail = (code) => { throw Object.assign(new Error(code), { code }); };
const inRange = (v, [lo, hi]) => Number.isInteger(v) && v >= lo && v <= hi;

export function planRun({ runId, seed, hasher, merchants, buyers = 150, anchorMs, minutes = 60, historyDays = 14, patterns = PATTERNS, atoLinked = [] }) {
  if (!RUN_ID_RE.test(String(runId))) fail('invalid_run_id');
  if (!Number.isInteger(seed) || seed < 0) fail('invalid_seed');
  if (typeof hasher?.hash !== 'function') fail('hash_key_missing');
  if (!Array.isArray(merchants) || !merchants.length || !merchants.every(m => ENTITY_ID_RE.test(String(m)))) fail('no_merchants');
  if (!inRange(buyers, LIMITS.buyers) || !inRange(minutes, LIMITS.minutes) || !inRange(historyDays, LIMITS.historyDays) || !Number.isFinite(anchorMs)) fail('invalid_size');
  if (!Array.isArray(patterns) || patterns.some(p => !PATTERNS.includes(p))) fail('unknown_pattern');
  if (patterns.length && buyers < MIN_BUYERS_WITH_PATTERNS) fail('not_enough_buyers');
  if (!Array.isArray(atoLinked) || !atoLinked.every(l => IPV4.test(String(l?.ip)) && (l.networkType === null || l.networkType === undefined || NETWORK_TYPES.includes(l.networkType)) && (l.country === null || l.country === undefined || COUNTRY_RE.test(String(l.country))))) fail('invalid_ato_linkage');
  const windows = { historyFrom: anchorMs - minutes * MIN - historyDays * DAY, liveFrom: anchorMs - minutes * MIN, anchor: anchorMs };
  const b = new PlanBuilder({ runId });
  const alloc = new IpAllocator();
  const world = buildWorld({ runId, seed, hasher, count: buyers, windows, alloc });
  const base = { b, world, windows, alloc, hasher, runId, merchants: [...new Set(merchants)].sort(), atoLinked: atoLinked.map(l => ({ ip: l.ip, networkType: l.networkType ?? null, country: l.country ?? null })) };
  planBenign({ ...base, rng: createRng(`${seed}:benign`) });
  const done = [];
  const skipped = [];
  for (const p of PATTERNS) {
    if (!patterns.includes(p)) continue;
    const r = PATTERN_IMPL[p]({ ...base, rng: createRng(`${seed}:${p}`) });
    if (r?.skipped) skipped.push({ pattern: p, reason: r.skipped }); else done.push(p);
  }
  const { events, labels } = b.finalize();
  return {
    runId, seed, windows: { historyFrom: iso(windows.historyFrom), liveFrom: iso(windows.liveFrom), anchor: iso(windows.anchor) },
    events, labels, patterns: done, skipped,
    actors: world.buyers.map(x => ({ buyerId: x.buyerId, persona: x.persona })),
    counts: { buyers, checkouts: events.filter(e => e.topic === CHECKOUT_TOPIC).length, events: events.length, labels: labels.length }
  };
}
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npx vitest run backend/services/payments backend/agents/core/payment-risk`
Expected: PASS. If a leakage class fails on a seed, extend `ensureCoverage` with a benign counterpart for exactly that class (never change an attack pattern to hide it) and say so in the report.

- [ ] **Step 5: Commit**

```bash
git add backend/services/payments/simulator backend/services/payments/__tests__
git commit -m "feat(payments): seeded checkout simulator (lookalikes, six patterns, mechanism-only issuer), ground truth, label wall, leakage tests

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 9: Simulator runner, ATO linkage source, cleanup by `runId`, run report, controller CLI (`npm run payments:simulate`)

**Files:**
- Create: `backend/services/payments/simulator/ato-linkage-source.js`, `runner.js`, `cleanup.js`, `report.js`, `cli.js`
- Modify: `package.json` (script `payments:simulate`)
- Test: `backend/services/payments/__tests__/simulator-runner.test.js`, `simulator-cli.test.js`

**Interfaces:**
- Consumes: `planRun` (Task 8); `PaymentsGroundTruthStore` (Task 8); stores (Task 5); `resolvePaymentsHashKey` (Task 4); `createKeyedHasher`; `EventStore.listWindow` (`events.js:62-69`); `isMissingTableNamed` (`services/ato/tables.js:30-34`); `parseFlags` (`cli-args.js:7`); database and streaming factories.
- Produces:
  - `ato-linkage-source.js`: `resolveAtoLinkedIps({ getDb, nowMs, days = 7, max = 12 }) → [{ ip, networkType, country }]` (read-only; `[]` without migration 022).
  - `runner.js`: `selectMerchants({ getDb, count, seed }) → sellerId[]` (code `not_enough_merchants`); `writeRun({ plan, getDb, produce }) → { produced, labels }`.
  - `cleanup.js`: `RUN_TABLES`, `countRunRows({ getDb, runId })`, `cleanupRun({ getDb, runId }) → { table: deleted }` (codes `not_simulated`, `cleanup_stuck`).
  - `report.js`: `summarizeRun({ getDb, runId }) → { runId, checkouts, scored, benign: bands, byPattern: { pattern: bands }, issuer, latencyMs }` (counts only).
  - `cli.js`: `HARD_MAX_EVENTS = 50000`, `USAGE`, `parseOptions(values, nowMs)`, `main(argv, { env, out, err, now, deps }) → exit code`.

- [ ] **Step 1: Write the failing tests**

`backend/services/payments/__tests__/simulator-runner.test.js`:

```js
// R4: writeRun (labels then Kafka in plan order), merchant selection, the read-only linkage source, cleanup to zero rows.
import { describe, it, expect } from 'vitest';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';
import { createKeyedHasher } from '../../../agents/core/payment-risk/hashing.js';
import { planRun } from '../simulator/plan.js';
import { selectMerchants, writeRun } from '../simulator/runner.js';
import { cleanupRun, countRunRows, RUN_TABLES } from '../simulator/cleanup.js';
import { resolveAtoLinkedIps } from '../simulator/ato-linkage-source.js';
import { summarizeRun } from '../simulator/report.js';
import { createPaymentsIngestion } from '../ingestion.js';
import { TEST_KEY } from './helpers/events.js';

const ANCHOR = Date.parse('2026-12-10T12:00:00.000Z');
async function seededDb() {
  const db = fakeQueryDb();
  for (let i = 0; i < 12; i++) await db.insert('sellers', 'seller_id', `SLR-R${i}`, { sellerId: `SLR-R${i}` });
  await db.insert('auth_events', 'event_id', 'AEV-1', { eventId: 'AEV-1', ip: '198.19.1.1', ts: '2026-12-08T00:00:00.000Z', networkType: 'hosting', geo: { country: 'NL' }, score: { band: 'high', value: 85 } });
  await db.insert('auth_events', 'event_id', 'AEV-2', { eventId: 'AEV-2', ip: '198.19.1.2', ts: '2026-12-08T00:00:00.000Z', networkType: 'vpn', geo: { country: 'DE' }, score: { band: 'grey', value: 40 } });
  return db;
}

describe('runner', () => {
  it('selects merchants deterministically from existing sellers and refuses too few', async () => {
    const db = await seededDb();
    const a = await selectMerchants({ getDb: () => db, count: 5, seed: 1 });
    expect(a).toHaveLength(5);
    expect(await selectMerchants({ getDb: () => db, count: 5, seed: 1 })).toEqual(a);
    await expect(selectMerchants({ getDb: () => db, count: 50, seed: 1 })).rejects.toMatchObject({ code: 'not_enough_merchants' });
    expect(db.calls.filter(c => c.op === 'insert' && c.table === 'sellers')).toHaveLength(12);   // only the seeding above: sellers are read-only
  });
  it('the linkage source returns high-band ATO IPs only, read-only, and [] without the table', async () => {
    const db = await seededDb();
    expect(await resolveAtoLinkedIps({ getDb: () => db, nowMs: ANCHOR })).toEqual([{ ip: '198.19.1.1', networkType: 'hosting', country: 'NL' }]);
    const missing = { query: async () => { throw Object.assign(new Error('relation "auth_events" does not exist'), { code: '42P01' }); } };
    expect(await resolveAtoLinkedIps({ getDb: () => missing, nowMs: ANCHOR })).toEqual([]);
  });
  it('writes labels, produces every event in plan order, and cleanup leaves zero rows of the run (risk events included)', async () => {
    const db = await seededDb();
    const getDb = () => db;
    const merchants = await selectMerchants({ getDb, count: 6, seed: 3 });
    const plan = planRun({ runId: 'PSIM-3-20261210T1200', seed: 3, hasher: createKeyedHasher(TEST_KEY), merchants, buyers: 60, anchorMs: ANCHOR, minutes: 30, historyDays: 3, atoLinked: await resolveAtoLinkedIps({ getDb, nowMs: ANCHOR }) });
    const produced = [];
    const r = await writeRun({ plan, getDb, produce: async (topic, key, value) => { produced.push({ topic, key, value }); } });
    expect(r).toEqual({ produced: plan.events.length, labels: plan.labels.length });
    expect(produced).toEqual(plan.events);
    const ing = createPaymentsIngestion({ getDb, secret: TEST_KEY, log: () => {}, clock: () => ANCHOR });
    for (const e of produced) await ing.ingest(e.topic, e.value);
    expect(ing.status().rejected).toBe(0);
    await db.insert('risk_events', 'event_id', 'RE-OTHER', { eventId: 'RE-OTHER', domain: 'ato', runId: 'PSIM-3-20261210T1200', simulated: true });   // another domain: untouched
    const before = await countRunRows({ getDb, runId: plan.runId });
    expect(before.pay_checkouts).toBe(plan.counts.checkouts);
    expect(before.pay_ground_truth).toBe(plan.labels.length);
    const summary = await summarizeRun({ getDb, runId: plan.runId });
    expect(summary.scored).toBe(plan.counts.checkouts);
    expect(JSON.stringify(summary)).not.toMatch(/BYR-|CHK-|ctok_|cfp_|adr_/);
    const deleted = await cleanupRun({ getDb, runId: plan.runId });
    expect(deleted.pay_checkouts).toBe(plan.counts.checkouts);
    expect(Object.values(await countRunRows({ getDb, runId: plan.runId })).every(n => n === 0)).toBe(true);
    expect(await db.getById('risk_events', 'event_id', 'RE-OTHER')).not.toBeNull();
    expect(RUN_TABLES.map(t => t[0])).toEqual(['pay_checkouts', 'pay_scores', 'pay_cards', 'pay_ground_truth', 'risk_events']);
  });
  it('refuses to delete anything when a non-simulated row carries the run tag; reports stuck rows', async () => {
    const db = fakeQueryDb();
    await db.insert('pay_checkouts', 'checkout_id', 'CHK-X-1', { checkoutId: 'CHK-X-1', runId: 'PSIM-X', simulated: true });
    await db.insert('pay_scores', 'checkout_id', 'CHK-X-2', { checkoutId: 'CHK-X-2', runId: 'PSIM-X', simulated: false });
    await expect(cleanupRun({ getDb: () => db, runId: 'PSIM-X' })).rejects.toMatchObject({ code: 'not_simulated' });
    expect(db.tables.get('pay_checkouts').size).toBe(1);
    const sticky = fakeQueryDb();
    await sticky.insert('pay_cards', 'card_token', 'ctok_a', { cardToken: 'ctok_a', runId: 'PSIM-Y', simulated: true });
    sticky.delete = async () => {};
    await expect(cleanupRun({ getDb: () => sticky, runId: 'PSIM-Y' })).rejects.toMatchObject({ code: 'cleanup_stuck' });
    await expect(cleanupRun({ getDb: () => sticky, runId: 'bad id' })).rejects.toThrow(/invalid runId/);
  });
});
```

`backend/services/payments/__tests__/simulator-cli.test.js`:

```js
// R2 / R9: the CLI refuses without the key, off Postgres and off Kafka; --help and --dry-run need no Kafka; output carries
// counts and run ids only.
import { describe, it, expect, vi } from 'vitest';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';
import { main, parseOptions, HARD_MAX_EVENTS } from '../simulator/cli.js';
import { TEST_KEY } from './helpers/events.js';

const NOW = Date.parse('2026-12-10T12:00:30.000Z');
async function deps(backend = 'postgres') {
  const db = fakeQueryDb();
  for (let i = 0; i < 25; i++) await db.insert('sellers', 'seller_id', `SLR-C${i}`, { sellerId: `SLR-C${i}` });
  return { initializeDb: vi.fn(async () => backend), getDbOps: () => db, getDbBackendType: () => backend, getStreamingBackend: vi.fn(async () => ({ produce: vi.fn() })), getStreamingBackendType: () => 'kafka' };
}
const run = async (argv, { env = { PAYMENTS_HASH_KEY: TEST_KEY }, d } = {}) => {
  const out = []; const err = [];
  const code = await main(argv, { env, out: (m) => out.push(m), err: (m) => err.push(m), now: () => NOW, deps: d ?? await deps() });
  return { code, out: out.join('\n'), err: err.join('\n') };
};

describe('payments:simulate', () => {
  it('parses and bounds its options', () => {
    expect(parseOptions({ seed: '5' }, NOW)).toMatchObject({ mode: 'run', seed: 5, buyers: 150, merchants: 20, minutes: 60, historyDays: 14, maxEvents: 20000, anchorMs: Date.parse('2026-12-10T12:00:00.000Z') });
    expect(parseOptions({ seed: '5', patterns: 'none', buyers: '10' }, NOW).patterns).toEqual([]);
    expect(() => parseOptions({}, NOW)).toThrow(/--seed/);
    expect(() => parseOptions({ seed: '5', patterns: 'nope' }, NOW)).toThrow(/unknown pattern/);
    expect(() => parseOptions({ seed: '5', 'max-events': String(HARD_MAX_EVENTS + 1) }, NOW)).toThrow();
    expect(() => parseOptions({ seed: '5', anchor: '2027-01-01T00:00:00.000Z' }, NOW)).toThrow(/future/);
    expect(parseOptions({ cleanup: 'PSIM-5-20261210T1200' }, NOW)).toEqual({ mode: 'cleanup', runId: 'PSIM-5-20261210T1200' });
  });
  it('--help needs nothing', async () => {
    const d = await deps();
    const r = await run(['--help'], { env: {}, d });
    expect(r.code).toBe(0);
    expect(r.out).toContain('npm run payments:simulate');
    expect(d.initializeDb).not.toHaveBeenCalled();
  });
  it('refuses a run without PAYMENTS_HASH_KEY (code only) before any I/O', async () => {
    const d = await deps();
    const r = await run(['--seed', '5'], { env: {}, d });
    expect(r.code).toBe(1);
    expect(r.err).toBe('refused: hash_key_missing');
    expect(d.initializeDb).not.toHaveBeenCalled();
  });
  it('refuses off Postgres', async () => {
    const r = await run(['--seed', '5'], { d: await deps('sqlite') });
    expect(r).toMatchObject({ code: 1, err: 'refused: db_backend_not_postgres' });
  });
  it('--dry-run plans with real merchants, prints counts only and never touches Kafka', async () => {
    const d = await deps();
    const r = await run(['--seed', '5', '--buyers', '60', '--merchants', '5', '--dry-run'], { d });
    expect(r.code).toBe(0);
    const summary = JSON.parse(r.out);
    expect(summary).toMatchObject({ runId: 'PSIM-5-20261210T1200', dryRun: true, counts: { buyers: 60 } });
    expect(summary.skipped).toEqual([{ pattern: 'ato_linked_spend', reason: 'no_ato_infrastructure' }]);
    expect(r.out).not.toMatch(/BYR-|CHK-|SLR-|ctok_|cfp_|adr_|dfp_|100\.7/);
    expect(d.getStreamingBackend).not.toHaveBeenCalled();
  });
  it('a run produces every event through the streaming engine', async () => {
    const d = await deps();
    const r = await run(['--seed', '6', '--buyers', '50', '--merchants', '5', '--minutes', '30', '--history-days', '2'], { d });
    expect(r.code).toBe(0);
    const engine = await d.getStreamingBackend.mock.results[0].value;
    expect(engine.produce.mock.calls.length).toBe(JSON.parse(r.out.split('\n')[0]).counts.events);
  });
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npx vitest run backend/services/payments/__tests__/simulator-runner.test.js backend/services/payments/__tests__/simulator-cli.test.js`
Expected: FAIL (modules missing).

- [ ] **Step 3: Implement**

`backend/services/payments/simulator/ato-linkage-source.js`:

```js
// backend/services/payments/simulator/ato-linkage-source.js — plan P1 ruling 9: the infrastructure ATO detection flagged
// (IPs of auth events whose stored score band is high in the last 7 days), read-only through the core EventStore. The
// ato_linked_spend pattern and its benign shared-egress lookalike use these IPs. Never ATO ground truth.
import { EventStore } from '../../../agents/core/account-security/events.js';
import { isMissingTableNamed } from '../../ato/tables.js';
import { NETWORK_TYPES } from '../../../agents/core/payment-risk/vocabulary.js';
import { COUNTRY_RE } from '../../../agents/core/payment-risk/event-schema.js';

const IPV4 = /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;

export async function resolveAtoLinkedIps({ getDb, nowMs, days = 7, max = 12, scan = 20000 }) {
  try {
    const { events } = await new EventStore({ getDb }).listWindow({ sinceIso: new Date(nowMs - days * 86400e3).toISOString(), untilIso: new Date(nowMs).toISOString(), limit: scan });
    const byIp = new Map();
    for (const e of events) {
      if (e?.score?.band !== 'high' || !IPV4.test(String(e.ip)) || byIp.has(e.ip)) continue;
      byIp.set(e.ip, { ip: e.ip, networkType: NETWORK_TYPES.includes(e.networkType) ? e.networkType : null, country: COUNTRY_RE.test(String(e.geo?.country ?? '')) ? e.geo.country : null });
    }
    return [...byIp.values()].sort((a, b) => a.ip.localeCompare(b.ip)).slice(0, max);
  } catch (err) {
    if (isMissingTableNamed(err, ['auth_events'])) return [];
    throw err;
  }
}
```

`backend/services/payments/simulator/runner.js`:

```js
// backend/services/payments/simulator/runner.js — writes a planned run: ground-truth labels, then every event to Kafka in
// plan (ts) order, keyed by the buyer id. Merchants are existing sellers, read only (ruling 14).
import { rowData } from '../../../agents/core/account-security/fields.js';
import { createRng } from '../../ato/simulator/rng.js';
import { ENTITY_ID_RE } from '../constants.js';
import { PaymentsGroundTruthStore } from './ground-truth-store.js';

export const MERCHANT_SCAN = 1000;

export async function selectMerchants({ getDb, count, seed }) {
  const ids = [...new Set((await getDb().getAll('sellers', MERCHANT_SCAN, 0)).map(rowData).filter(s => s && ENTITY_ID_RE.test(String(s.sellerId))).map(s => s.sellerId))]
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  if (ids.length < count) throw Object.assign(new Error(`only ${ids.length} seller(s) can act as merchants; ask for fewer`), { code: 'not_enough_merchants' });
  return createRng(`merchants:${seed}`).shuffle(ids).slice(0, count);
}

export async function writeRun({ plan, getDb, produce }) {
  const gt = new PaymentsGroundTruthStore({ getDb });
  for (const label of plan.labels) await gt.record(label);
  let produced = 0;
  for (const e of plan.events) { await produce(e.topic, e.key, e.value); produced++; }
  return { produced, labels: plan.labels.length };
}
```

`backend/services/payments/simulator/cleanup.js`:

```js
// backend/services/payments/simulator/cleanup.js — --cleanup <runId> (R4): deletes a run's rows from every payments table,
// its ground truth and its payments risk_events, exhaustively (queryAllByRun never truncates). A non-simulated row carrying
// the run tag stops the cleanup before anything is deleted (not_simulated); a row that survives its delete stops it loudly
// (cleanup_stuck). risk_events of other domains are never touched. Run it after ingestion went idle (a late event of the
// run would otherwise re-create rows; re-run the cleanup).
import { queryAllByRun } from '../../../agents/core/account-security/fields.js';
import { RUN_ID_RE, RISK_EVENT_DOMAIN } from '../constants.js';
import { PAYMENTS_TABLES } from '../tables.js';
import { GROUND_TRUTH_TABLE } from './ground-truth-store.js';

export const RUN_TABLES = Object.freeze([
  ['pay_checkouts', PAYMENTS_TABLES.pay_checkouts, 'checkoutId'],
  ['pay_scores', PAYMENTS_TABLES.pay_scores, 'checkoutId'],
  ['pay_cards', PAYMENTS_TABLES.pay_cards, 'cardToken'],
  [GROUND_TRUTH_TABLE, PAYMENTS_TABLES[GROUND_TRUTH_TABLE], 'labelId'],
  ['risk_events', 'event_id', 'eventId']
].map(r => Object.freeze(r)));

function assertRun(runId) { if (!RUN_ID_RE.test(String(runId))) throw new Error('invalid runId'); }
const runRows = async (getDb, table, runId) => (await queryAllByRun(getDb(), table, runId)).filter(r => table !== 'risk_events' || r.domain === RISK_EVENT_DOMAIN);

export async function countRunRows({ getDb, runId }) {
  assertRun(runId);
  const out = {};
  for (const [table] of RUN_TABLES) out[table] = (await runRows(getDb, table, runId)).length;
  return out;
}

export async function cleanupRun({ getDb, runId }) {
  assertRun(runId);
  const rows = {};
  for (const [table] of RUN_TABLES) rows[table] = await runRows(getDb, table, runId);
  const real = Object.values(rows).flat().filter(r => r.simulated !== true).length;
  if (real) throw Object.assign(new Error(`${real} non-simulated row(s) carry run ${runId}; nothing was deleted`), { code: 'not_simulated' });
  const deleted = {};
  for (const [table, pk, idField] of RUN_TABLES) {
    for (const r of rows[table]) await getDb().delete(table, pk, r[idField]);
    deleted[table] = rows[table].length;
  }
  for (const [table] of RUN_TABLES) {
    const left = (await runRows(getDb, table, runId)).length;
    if (left) throw Object.assign(new Error(`cleanup stuck: ${left} ${table} row(s) survived their delete`), { code: 'cleanup_stuck' });
  }
  return deleted;
}
```

`backend/services/payments/simulator/report.js`:

```js
// backend/services/payments/simulator/report.js — a run's scores by band, benign vs each pattern (simulator side: it reads
// ground truth for the controller's CLI). Counts only: no ids, no keys.
import { percentiles } from '../../../agents/core/account-security/stats.js';
import { BANDS } from '../../../agents/core/payment-risk/bands.js';
import { CheckoutStore, ScoreStore } from '../stores.js';
import { PaymentsGroundTruthStore } from './ground-truth-store.js';

const zero = () => Object.fromEntries(BANDS.map(b => [b, 0]));

export async function summarizeRun({ getDb, runId }) {
  const [scores, checkouts, labels] = await Promise.all([new ScoreStore({ getDb }).listByRun(runId), new CheckoutStore({ getDb }).listByRun(runId), new PaymentsGroundTruthStore({ getDb }).listByRun(runId)]);
  const patternOf = new Map(labels.flatMap(l => l.checkoutIds.map(id => [id, l.pattern])));
  const benign = zero();
  const byPattern = {};
  for (const s of scores) {
    const p = patternOf.get(s.checkoutId);
    const t = p ? (byPattern[p] ||= zero()) : benign;
    if (Object.hasOwn(t, s.band)) t[s.band]++;
  }
  const issuer = { approved: 0, declined: 0, not_authorized: 0, pending: 0 };
  for (const c of checkouts.filter(x => x.ts)) issuer[c.issuer?.decision ?? 'pending']++;
  return { runId, checkouts: checkouts.filter(x => x.ts).length, scored: scores.length, benign, byPattern, issuer, latencyMs: percentiles(scores.map(s => s.computedMs)) };
}
```

`backend/services/payments/simulator/cli.js`:

```js
// backend/services/payments/simulator/cli.js
/**
 * Controller CLI (R4): npm run payments:simulate -- --seed N [--buyers 150] [--merchants 20] [--minutes 60] [--history-days 14]
 *   [--patterns a,b|none] [--max-events 20000] [--anchor ISO] [--dry-run] [--wait] | --cleanup <runId> | --status <runId>
 * Free (no LLM). A run needs PAYMENTS_HASH_KEY (the simulator plays the card vault), Postgres with migration 026 and, unless
 * --dry-run, real Kafka; the gateway's payments ingestion consumes the events. Output: counts, bands and run ids only.
 */
import 'dotenv/config';
import { pathToFileURL } from 'url';
import { parseFlags } from '../../../evaluation/safety/classifier/cli-args.js';
import { createKeyedHasher } from '../../../agents/core/payment-risk/hashing.js';
import { RUN_ID_RE, SIM_RUN_PREFIX, errorCode } from '../constants.js';
import { isMissingPaymentsTable } from '../tables.js';
import { resolvePaymentsHashKey } from '../hash-key.js';
import { ScoreStore } from '../stores.js';
import { planRun, PATTERNS, MIN_BUYERS_WITH_PATTERNS } from './plan.js';
import { compactTs } from './catalog.js';
import { selectMerchants, writeRun } from './runner.js';
import { resolveAtoLinkedIps } from './ato-linkage-source.js';
import { cleanupRun, countRunRows } from './cleanup.js';
import { summarizeRun } from './report.js';

export const HARD_MAX_EVENTS = 50000;
const WAIT_MS = 180000;
export const USAGE = `Usage: npm run payments:simulate -- --seed N [--buyers 150] [--merchants 20] [--minutes 60] [--history-days 14] [--patterns a,b|none] [--max-events 20000] [--anchor ISO] [--dry-run] [--wait]
       npm run payments:simulate -- --cleanup <runId>
       npm run payments:simulate -- --status <runId>
  --seed N          integer seed (required for a run); the same inputs give the same events
  --buyers K        simulated accounts (5-1000, default 150; at least ${MIN_BUYERS_WITH_PATTERNS} with patterns)
  --merchants M     existing sellers acting as merchants (1-100, default 20; read only)
  --minutes M       simulated live window ending at --anchor (30-240, default 60); attacks happen inside it
  --history-days D  backdated benign history (1-30, default 14)
  --patterns LIST   comma list of ${PATTERNS.join(', ')}; 'none' = benign only (default: all six)
  --max-events E    refuse a plan above E events (1-${HARD_MAX_EVENTS}, default 20000)
  --anchor ISO      end of the live window (default: now, floored to the minute)
  --dry-run         plan and print the summary; write nothing, no Kafka
  --wait            after producing, wait for the gateway's ingestion and print scores by band and pattern
  --cleanup RUN     delete the run's checkouts, scores, cards, ground truth and payments risk events
  --status RUN      print the run's row counts per table
  --help, -h        print this and exit (no DB, no Kafka)
Free: no LLM. Requires PAYMENTS_HASH_KEY, DB_BACKEND=postgres and migration 026; a run also needs STREAMING_BACKEND=kafka.`;
const FLAGS = Object.freeze({ seed: 'value', buyers: 'value', merchants: 'value', minutes: 'value', 'history-days': 'value', patterns: 'value', 'max-events': 'value', anchor: 'value', 'dry-run': 'boolean', wait: 'boolean', cleanup: 'value', status: 'value' });

function int(v, name, lo, hi, dflt) {
  if (v === undefined) return dflt;
  const n = Number(v);
  if (String(v).trim() === '' || !Number.isInteger(n) || n < lo || n > hi) throw new Error(`--${name} must be an integer ${lo}-${hi}`);
  return n;
}

export function parseOptions(values, nowMs) {
  if (values.cleanup !== undefined || values.status !== undefined) {
    const mode = values.cleanup !== undefined ? 'cleanup' : 'status';
    if (Object.keys(values).length !== 1) throw new Error(`--${mode} takes no other flags`);
    if (!RUN_ID_RE.test(values[mode])) throw new Error(`--${mode} needs a run id`);
    return { mode, runId: values[mode] };
  }
  if (values.seed === undefined) throw new Error('--seed is required (see --help)');
  const seed = int(values.seed, 'seed', 0, 2147483647);
  const patterns = values.patterns === undefined ? [...PATTERNS] : values.patterns === 'none' ? [] : values.patterns.split(',').map(s => s.trim()).filter(Boolean);
  const unknown = patterns.filter(p => !PATTERNS.includes(p));
  if (unknown.length) throw new Error(`unknown pattern(s): ${unknown.join(',')}`);
  const buyers = int(values.buyers, 'buyers', 5, 1000, 150);
  if (patterns.length && buyers < MIN_BUYERS_WITH_PATTERNS) throw new Error(`--buyers must be >= ${MIN_BUYERS_WITH_PATTERNS} with patterns`);
  let anchorMs = Math.floor(nowMs / 60000) * 60000;
  if (values.anchor !== undefined) {
    const t = Date.parse(values.anchor);
    if (!Number.isFinite(t)) throw new Error('--anchor must be an ISO timestamp');
    if (t > nowMs + 60000) throw new Error('--anchor cannot be in the future');
    anchorMs = Math.floor(t / 60000) * 60000;
  }
  return {
    mode: 'run', seed, buyers, patterns, anchorMs,
    merchants: int(values.merchants, 'merchants', 1, 100, 20), minutes: int(values.minutes, 'minutes', 30, 240, 60),
    historyDays: int(values['history-days'], 'history-days', 1, 30, 14), maxEvents: int(values['max-events'], 'max-events', 1, HARD_MAX_EVENTS, 20000),
    dryRun: values['dry-run'] === true, wait: values.wait === true
  };
}

async function defaultDeps() {
  const [db, streaming] = await Promise.all([import('../../../shared/common/database-factory.js'), import('../../../streaming/streaming-factory.js')]);
  return { initializeDb: db.initializeDb, getDbOps: db.getDbOps, getDbBackendType: db.getDbBackendType, getStreamingBackend: streaming.getStreamingBackend, getStreamingBackendType: streaming.getStreamingBackendType };
}

export async function main(argv = process.argv.slice(2), { env = process.env, out = console.log, err = console.error, now = Date.now, deps = null } = {}) {
  let opts;
  try {
    const parsed = parseFlags(argv, FLAGS);
    if (parsed.help) { out(USAGE); return 0; }
    opts = parseOptions(parsed.values, now());
  } catch (e) { err(e.message); return 1; }
  const key = opts.mode === 'run' ? resolvePaymentsHashKey(env) : null;
  if (key && !key.ok) { err(`refused: ${key.reason}`); return 1; }
  try {
    const d = deps ?? await defaultDeps();
    await d.initializeDb();
    if (d.getDbBackendType() !== 'postgres') { err('refused: db_backend_not_postgres'); return 1; }
    const getDb = d.getDbOps;
    try { await getDb().count('pay_checkouts'); } catch (e) { err(`refused: ${isMissingPaymentsTable(e) ? 'migration_026_missing' : `db_probe_failed:${errorCode(e)}`}`); return 1; }
    if (opts.mode === 'cleanup') { out(JSON.stringify({ runId: opts.runId, deleted: await cleanupRun({ getDb, runId: opts.runId }) })); return 0; }
    if (opts.mode === 'status') { out(JSON.stringify({ runId: opts.runId, rows: await countRunRows({ getDb, runId: opts.runId }) })); return 0; }
    const runId = `${SIM_RUN_PREFIX}${opts.seed}-${compactTs(opts.anchorMs)}`;
    const merchants = await selectMerchants({ getDb, count: opts.merchants, seed: opts.seed });
    const atoLinked = opts.patterns.includes('ato_linked_spend') ? await resolveAtoLinkedIps({ getDb, nowMs: opts.anchorMs }) : [];
    const plan = planRun({ runId, seed: opts.seed, hasher: createKeyedHasher(key.secret), merchants, buyers: opts.buyers, anchorMs: opts.anchorMs, minutes: opts.minutes, historyDays: opts.historyDays, patterns: opts.patterns, atoLinked });
    if (plan.events.length > opts.maxEvents) { err(`refused: plan_too_large (${plan.events.length} events > --max-events ${opts.maxEvents})`); return 1; }
    const summary = { runId, dryRun: opts.dryRun, counts: plan.counts, patterns: plan.patterns, skipped: plan.skipped, labelsByPattern: Object.fromEntries(PATTERNS.map(p => [p, plan.labels.filter(l => l.pattern === p).length])) };
    out(JSON.stringify(summary));
    if (opts.dryRun) return 0;
    const streaming = await d.getStreamingBackend();
    if (d.getStreamingBackendType() !== 'kafka') { err('refused: kafka_unavailable'); return 1; }
    const r = await writeRun({ plan, getDb, produce: (topic, k, value) => streaming.produce(topic, k, value) });
    out(JSON.stringify({ runId, produced: r.produced, labels: r.labels }));
    if (opts.wait) {
      const end = now() + WAIT_MS;
      const scores = new ScoreStore({ getDb });
      while ((await scores.listByRun(runId)).length < plan.counts.checkouts && now() < end) await new Promise(res => setTimeout(res, 2000));
      out(JSON.stringify(await summarizeRun({ getDb, runId })));
    }
    return 0;
  } catch (e) {
    err(`failed: ${errorCode(e)}`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().then((code) => process.exit(code));
```

`package.json` — add `"payments:simulate": "node backend/services/payments/simulator/cli.js",` after `"ato:benchmark"`.

- [ ] **Step 4: Run the tests to verify they pass**

Run: the unit command from Global Constraints; then `npm run payments:simulate -- --help` (no DB, no Kafka).
Expected: PASS; the usage text prints.

- [ ] **Step 5: Commit**

```bash
git add backend/services/payments/simulator backend/services/payments/__tests__ package.json
git commit -m "feat(payments): simulator runner, read-only ATO linkage source, cleanup by runId, run report, payments:simulate CLI

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---
### Task 10: Offline replay and calibration — `pay-weights-v1` on calibration seeds 1101–1106, reference 1201–1206, honest held-out report on 1301–1306

**Files:**
- Create: `backend/evaluation/payments/seeds.js`, `ato-fixture.js`, `replay.js`, `datasets.js`, `calibrate.js`, `calibrate-cli.js`, `config/pay-calibration-v1.json`
- Create (generated by the run in Step 6): `backend/agents/core/payment-risk/weights/pay-weights-v1.json`, `backend/evaluation/payments/reports/pay-weights-v1-calibration.json`
- Modify: `backend/evaluation/shared/__tests__/memory-query-db-guard.test.js` (`EVAL_ONLY` gains `evaluation/payments`), `package.json` (script `payments:calibrate`), `backend/services/payments/scoring.js` (`ACTIVE_WEIGHTS_FILE`, only per Step 7)
- Test: `backend/evaluation/payments/__tests__/replay.test.js`, `calibrate.test.js`

**Interfaces:**
- Consumes: `createMemoryQueryDb` (`evaluation/shared/memory-query-db.js:32-94`); `planRun`, `PATTERNS` (Task 8); `writeRun` (Task 9); `createPaymentsIngestion` (Task 6); `scoreCheckout`, `scoreFeatures`, `bandFor`, `validateWeights` (Task 2); `loadPaymentsWeights`, `weightsUrl`, `PAYMENTS_WEIGHTS`, `ACTIVE_WEIGHTS_FILE` (Task 5); `hashInt` (`services/ato/simulator/rng.js:5`); `parseFlags`.
- Produces:
  - `seeds.js`: `PAY_CALIBRATION_SEEDS` (1101–1106), `PAY_REFERENCE_SEEDS` (1201–1206), `PAY_HELD_OUT_SEEDS` (1301–1306), `PAY_DATASET_ANCHOR`, `PAY_DATASET_DEFAULTS`, `EVAL_SECRET` (evaluation-only hash key).
  - `ato-fixture.js`: `atoFixture(seed, anchorMs) → { linked: [{ ip, networkType, country }], rows: auth_events-shaped rows }`.
  - `replay.js`: `createCapturingScorer({ weights, capture })`, `replayPaymentsPlan({ plan, secret, weights, atoRows, capture, clock }) → { db, getDb, ingestion, results }` (throws `replay_incomplete` on any rejected / failed event).
  - `datasets.js`: `syntheticMerchants(count, seed)`, `planFor(seed, opts) → { plan, fixture }`, `buildDataset(seed, opts) → { seed, runId, rows: [{ checkoutId, pattern, labelId, persona, raw, signal }], labels, skipped }`.
  - `calibrate.js`: `OBJECTIVE_PATTERNS`, `rowScore(row, weights) → { value, band }`, `evaluateWeights(weights, datasets) → metrics`, `objective(metrics, targets, margin = 1)`, `meetsTargets(metrics, targets) → { ok, failed }`, `searchWeights(start, datasets, { targets, rounds, steps, bounds, trainMargin }) → { weights, score }`, `toWeightsFile(weights, { version, base, calibrationSeeds, heldOutSeeds })`.
  - `calibrate-cli.js`: `loadCalibrationConfig(name)`, `assertWritable({ candidate, weightsPath, reportPath })`, `main(argv)`; exit 0 = held-out targets met, 2 = not met, 1 = error.

- [ ] **Step 1: Write the failing tests**

`backend/evaluation/payments/__tests__/replay.test.js`:

```js
// R7: offline replay through the REAL ingestion on a private in-memory db; capture is exactly the production scoring path.
import { describe, it, expect } from 'vitest';
import { planFor, buildDataset } from '../datasets.js';
import { replayPaymentsPlan } from '../replay.js';
import { EVAL_SECRET } from '../seeds.js';
import { PAYMENTS_WEIGHTS } from '../../../services/payments/scoring.js';
import { CHECKOUT_TOPIC } from '../../../services/payments/constants.js';

const SMALL = { buyers: 60, merchants: 6, minutes: 30, historyDays: 3 };

describe('replayPaymentsPlan', () => {
  it('ingests every event (nothing rejected) and scores every checkout', async () => {
    const { plan, fixture } = planFor(1101, SMALL);
    const { db, results } = await replayPaymentsPlan({ plan, secret: EVAL_SECRET, weights: PAYMENTS_WEIGHTS, atoRows: fixture.rows });
    expect(results.rejected + results.failed).toBe(0);
    expect(db.tables.get('pay_scores').size).toBe(plan.counts.checkouts);
    expect(db.tables.get('risk_events')?.size ?? 0).toBe(0);   // replays never write risk events
  });
  it('the capturing scorer stores the same scores as the production scorer (parity)', async () => {
    const { plan, fixture } = planFor(1102, SMALL);
    const a = await replayPaymentsPlan({ plan, secret: EVAL_SECRET, weights: PAYMENTS_WEIGHTS, atoRows: fixture.rows });
    const seen = new Map();
    const b = await replayPaymentsPlan({ plan, secret: EVAL_SECRET, weights: PAYMENTS_WEIGHTS, atoRows: fixture.rows, capture: (id, f) => seen.set(id, f) });
    const scores = (db) => [...db.tables.get('pay_scores').values()].map(r => [r.data.checkoutId, r.data.value, r.data.band]).sort();
    expect(scores(b.db)).toEqual(scores(a.db));
    expect(seen.size).toBe(plan.counts.checkouts);
  });
  it('dataset rows carry patterns, personas and the linkage signal (not vacuous)', async () => {
    const ds = await buildDataset(1103, SMALL);
    expect(ds.rows.length).toBeGreaterThan(100);
    expect(new Set(ds.rows.filter(r => r.pattern).map(r => r.pattern)).size).toBe(6);
    expect(ds.rows.some(r => r.pattern === 'ato_linked_spend' && r.raw.ato_linked_ip === 1)).toBe(true);
    expect(ds.rows.filter(r => !r.pattern).every(r => typeof r.persona === 'string')).toBe(true);
    const { plan } = planFor(1103, SMALL);
    expect(ds.rows.length).toBe(plan.events.filter(e => e.topic === CHECKOUT_TOPIC).length);
  });
});
```

`backend/evaluation/payments/__tests__/calibrate.test.js`:

```js
// R7 / ruling 16: rowScore mirrors the production scorer; the search is deterministic and bounded; targets and seeds are
// fixed before the run; the CLI never overwrites a weights file or the active version.
import { describe, it, expect } from 'vitest';
import { readFileSync, mkdtempSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { buildDataset } from '../datasets.js';
import { rowScore, evaluateWeights, searchWeights, meetsTargets, objective, toWeightsFile, OBJECTIVE_PATTERNS } from '../calibrate.js';
import { loadCalibrationConfig, assertWritable } from '../calibrate-cli.js';
import { PAY_CALIBRATION_SEEDS, PAY_REFERENCE_SEEDS, PAY_HELD_OUT_SEEDS } from '../seeds.js';
import { scoreFeatures, validateWeights } from '../../../agents/core/payment-risk/scorer.js';
import { PAYMENTS_WEIGHTS, ACTIVE_WEIGHTS_FILE } from '../../../services/payments/scoring.js';
import { PATTERNS } from '../../../services/payments/simulator/plan.js';

const SMALL = { buyers: 60, merchants: 6, minutes: 30, historyDays: 3 };
let ds;
const data = async () => (ds ||= [await buildDataset(1104, SMALL)]);

describe('calibration', () => {
  it('rowScore equals scoreFeatures on every row', async () => {
    for (const r of (await data())[0].rows) {
      const s = scoreFeatures({ raw: r.raw, signal: r.signal }, PAYMENTS_WEIGHTS);
      expect(rowScore(r, PAYMENTS_WEIGHTS)).toEqual({ value: s.value, band: s.band });
    }
  });
  it('evaluateWeights reports every pattern, benign rates and per-persona rates (not vacuous)', async () => {
    const m = evaluateWeights(PAYMENTS_WEIGHTS, await data());
    for (const p of PATTERNS) expect(m.patterns[p].checkouts).toBeGreaterThan(0);
    expect(m.benign.n).toBeGreaterThan(100);
    expect(Object.keys(m.benign.byPersona).sort()).toEqual(['bulk_digital', 'gifter', 'household', 'new_legit', 'privacy', 'regular', 'traveller']);
    for (const k of ['highPlusRate', 'criticalRate', 'falseDeclinePer1000', 'challengePer1000']) expect(Number.isFinite(m.benign[k])).toBe(true);
    expect(m.precisionHighPlus === null || (m.precisionHighPlus >= 0 && m.precisionHighPlus <= 1)).toBe(true);
    expect(OBJECTIVE_PATTERNS).not.toContain('friendly_fraud');
  });
  it('the margin tightens only the benign terms of the objective', () => {
    const t = { benignHighPlusMax: 0.02, benignCriticalMax: 0.002 };
    const m = { benign: { highPlusRate: 0.015, criticalRate: 0 }, patterns: {} };
    expect(objective(m, t, 1)).toBeCloseTo(0);
    expect(objective(m, t, 0.5)).toBeCloseTo(-100 * 0.005);
  });
  it('the search is deterministic, bounded and never worse than its start', async () => {
    const targets = loadCalibrationConfig('pay-calibration-v1').targets;
    const d = await data();
    const a = searchWeights(PAYMENTS_WEIGHTS, d, { targets, rounds: 2, steps: [8, 4] });
    const b = searchWeights(PAYMENTS_WEIGHTS, d, { targets, rounds: 2, steps: [8, 4] });
    expect(a).toEqual(b);
    expect(a.score).toBeGreaterThanOrEqual(objective(evaluateWeights(PAYMENTS_WEIGHTS, d), targets));
    for (const w of Object.values(a.weights.weights)) { expect(w).toBeGreaterThanOrEqual(0); expect(w).toBeLessThanOrEqual(40); }
    const file = toWeightsFile(a.weights, { version: 'pay-weights-vtest', base: 'pay-weights-v0', calibrationSeeds: [1104], heldOutSeeds: [1204] });
    expect(validateWeights(file).version).toBe('pay-weights-vtest');
    expect(JSON.stringify(file)).not.toMatch(/buyer|seller|marketplace/i);
  });
  it('meetsTargets names every failed target', () => {
    const t = { benignHighPlusMax: 0.02, benignCriticalMax: 0.002, labelDetection: { card_testing: 0.9 }, checkoutRecallHighPlus: { stolen_card: 0.5 } };
    const m = { benign: { highPlusRate: 0.03, criticalRate: 0.001 }, patterns: { card_testing: { labelDetection: 1 }, stolen_card: { recallHighPlus: 0.4 } } };
    expect(meetsTargets(m, t)).toEqual({ ok: false, failed: ['benignHighPlusMax', 'checkoutRecallHighPlus.stolen_card'] });
  });
  it('the config fixes seeds, targets and the margin before the run; the three seed sets are disjoint and named once', () => {
    const c = loadCalibrationConfig('pay-calibration-v1');
    expect(c.calibrationSeeds).toEqual([...PAY_CALIBRATION_SEEDS]);
    expect(c.referenceSeeds).toEqual([...PAY_REFERENCE_SEEDS]);
    expect(c.heldOutSeeds).toEqual([...PAY_HELD_OUT_SEEDS]);
    const all = [...c.calibrationSeeds, ...c.referenceSeeds, ...c.heldOutSeeds];
    expect(new Set(all).size).toBe(all.length);
    expect(c.search.trainMargin).toBe(0.5);
    expect(c).toMatchObject({ candidate: 'pay-weights-v1', base: 'pay-weights-v0' });
    expect(() => loadCalibrationConfig('../x')).toThrow();
  });
  it('assertWritable refuses an existing file and the active version', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'paycal-'));
    const w = path.join(dir, 'w.json'); const r = path.join(dir, 'r.json');
    expect(() => assertWritable({ candidate: 'pay-weights-v9', weightsPath: w, reportPath: r })).not.toThrow();
    writeFileSync(w, '{}');
    expect(() => assertWritable({ candidate: 'pay-weights-v9', weightsPath: w, reportPath: r })).toThrow(/exists/);
    expect(() => assertWritable({ candidate: ACTIVE_WEIGHTS_FILE.replace('.json', ''), weightsPath: path.join(dir, 'n.json'), reportPath: r })).toThrow(/active/);
  });
});
```

In `backend/evaluation/shared/__tests__/memory-query-db-guard.test.js` change the `EVAL_ONLY` line to `const EVAL_ONLY = ['evaluation/shared', 'evaluation/ato', 'evaluation/payments'].map(d => path.join(BACKEND, d));`.

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npx vitest run backend/evaluation/payments backend/evaluation/shared/__tests__`
Expected: FAIL (modules missing).

- [ ] **Step 3: Implement**

`backend/evaluation/payments/seeds.js`:

```js
// backend/evaluation/payments/seeds.js — every seed set Payments P1 uses, defined once (F5) and disjoint (ruling 16).
const range = (a, b) => Object.freeze(Array.from({ length: b - a + 1 }, (_, i) => a + i));
export const PAY_CALIBRATION_SEEDS = range(1101, 1106);
/** Seen by the plan-writer's offline prototype (plan ruling 16): reported, never used for selection. */
export const PAY_REFERENCE_SEEDS = range(1201, 1206);
export const PAY_HELD_OUT_SEEDS = range(1301, 1306);
export const PAY_DATASET_ANCHOR = '2026-12-10T12:00:00.000Z';
export const PAY_DATASET_DEFAULTS = Object.freeze({ buyers: 150, merchants: 20, minutes: 60, historyDays: 14 });
/** Evaluation-only hash key (features depend on hash EQUALITY only, never on the key; never the live key). */
export const EVAL_SECRET = 'e7'.repeat(32);
```

`backend/evaluation/payments/ato-fixture.js`:

```js
// backend/evaluation/payments/ato-fixture.js — an ATO-SHAPED fixture for offline replays (ruling 9): a few auth_events rows
// in ATO's simulated IP ranges whose stored band is high, 1-5 days before the anchor. They exist only in the replay's private
// in-memory db; the plan's ato_linked_spend pattern and its benign shared-egress lookalike use the same IPs. Not ATO data
// and not ATO ground truth.
import { hashInt } from '../../services/ato/simulator/rng.js';

const TYPES = Object.freeze(['hosting', 'hosting', 'vpn', 'vpn', 'residential', 'hosting']);
const BLOCK = Object.freeze({ hosting: '198.19', vpn: '198.18', residential: '100.64' });
const COUNTRIES = Object.freeze(['US', 'GB', 'DE', 'FR', 'NL', 'CA']);

export function atoFixture(seed, anchorMs) {
  const linked = TYPES.map((networkType, i) => {
    const n = hashInt(`atofix:${seed}:${i}`);
    return { ip: `${BLOCK[networkType]}.${Math.floor(n / 256) % 256}.${(n % 254) + 1}`, networkType, country: COUNTRIES[n % COUNTRIES.length] };
  });
  const rows = linked.map((l, i) => ({
    eventId: `AEV-FIX-${seed}-${i}`, type: 'LOGIN_SUCCESS', ip: l.ip, ts: new Date(anchorMs - (1 + (i % 5)) * 86400e3).toISOString(),
    networkType: l.networkType, geo: { country: l.country }, score: { value: 85, band: 'high' }, runId: `ATOFIX-${seed}`, simulated: true
  }));
  return { linked, rows };
}
```

`backend/evaluation/payments/replay.js`:

```js
// backend/evaluation/payments/replay.js
/**
 * Offline replay of a payments simulator plan through the REAL ingestion (validation, BIN table, stores, history, linkage,
 * feature maths, scoring) on a private in-memory query db (ruling 16). Nothing touches Postgres, Kafka or an LLM; risk
 * events are off. Events are ingested in plan order (ts order), exactly as the runner publishes them. Evaluation-only:
 * this tree may read the plan's labels (label wall).
 */
import { createMemoryQueryDb } from '../shared/memory-query-db.js';
import { writeRun } from '../../services/payments/simulator/runner.js';
import { createPaymentsIngestion } from '../../services/payments/ingestion.js';
import { scoreCheckout } from '../../agents/core/payment-risk/score-event.js';

/** Same contract as createPaymentsScorer().score and the same function underneath; it hands { raw, signal } to `capture`. */
export function createCapturingScorer({ weights, capture }) {
  return { weights, score: (event, history, transient) => scoreCheckout({ event, history, transient, weights, onFeatures: (f) => capture(event.checkoutId, f) }) };
}

export async function replayPaymentsPlan({ plan, secret, weights, atoRows = [], capture = null, clock = () => Date.parse(plan.windows.anchor) }) {
  const db = createMemoryQueryDb({ recordCalls: false });
  const getDb = () => db;
  for (const r of atoRows) await db.insert('auth_events', 'event_id', r.eventId, r);
  const queue = [];
  await writeRun({ plan, getDb, produce: async (topic, _key, value) => { queue.push({ topic, value }); } });
  const ingestion = createPaymentsIngestion({ getDb, secret, scorer: capture ? createCapturingScorer({ weights, capture }) : null, weights, clock, log: () => {}, riskEventsEnabled: false });
  const results = { ingested: 0, pending: 0, duplicates: 0, rejected: 0, failed: 0 };
  for (const { topic, value } of queue) {
    const r = await ingestion.ingest(topic, value);
    if (r.status === 'ingested') results.ingested++;
    else if (r.status === 'pending') results.pending++;
    else if (r.status === 'duplicate') results.duplicates++;
    else if (r.status === 'rejected') results.rejected++;
    else results.failed++;
  }
  if (results.rejected || results.failed) throw Object.assign(new Error(`replay of ${plan.runId} incomplete: ${JSON.stringify(results)}`), { code: 'replay_incomplete' });
  return { db, getDb, ingestion, results };
}
```

`backend/evaluation/payments/datasets.js`:

```js
// backend/evaluation/payments/datasets.js — calibration datasets: one seeded plan per seed on synthetic merchants with the
// ATO-shaped fixture, replayed once through the real ingestion; every checkout's { raw, signal } is captured (features do
// not depend on weights). Rows carry the pattern, label id and persona for evaluation only.
import { planRun, PATTERNS } from '../../services/payments/simulator/plan.js';
import { createKeyedHasher } from '../../agents/core/payment-risk/hashing.js';
import { PAYMENTS_WEIGHTS } from '../../services/payments/scoring.js';
import { CHECKOUT_TOPIC } from '../../services/payments/constants.js';
import { replayPaymentsPlan } from './replay.js';
import { atoFixture } from './ato-fixture.js';
import { PAY_DATASET_ANCHOR, PAY_DATASET_DEFAULTS, EVAL_SECRET } from './seeds.js';

export const syntheticMerchants = (count, seed) => Array.from({ length: count }, (_, i) => `SLR-PCAL-${seed}-${String(i + 1).padStart(3, '0')}`);

export function planFor(seed, { buyers = PAY_DATASET_DEFAULTS.buyers, merchants = PAY_DATASET_DEFAULTS.merchants, minutes = PAY_DATASET_DEFAULTS.minutes, historyDays = PAY_DATASET_DEFAULTS.historyDays, anchor = PAY_DATASET_ANCHOR, patterns = PATTERNS } = {}) {
  const anchorMs = Date.parse(anchor);
  const fixture = atoFixture(seed, anchorMs);
  const plan = planRun({ runId: `PCAL-${seed}`, seed, hasher: createKeyedHasher(EVAL_SECRET), merchants: syntheticMerchants(merchants, seed), buyers, anchorMs, minutes, historyDays, patterns: [...patterns], atoLinked: fixture.linked });
  return { plan, fixture };
}

export async function buildDataset(seed, opts = {}) {
  const { plan, fixture } = planFor(seed, opts);
  const features = new Map();
  await replayPaymentsPlan({ plan, secret: EVAL_SECRET, weights: PAYMENTS_WEIGHTS, atoRows: fixture.rows, capture: (id, f) => features.set(id, f) });
  const labelOf = new Map(plan.labels.flatMap(l => l.checkoutIds.map(id => [id, l])));
  const personaOf = new Map(plan.actors.map(a => [a.buyerId, a.persona]));
  const rows = plan.events.filter(e => e.topic === CHECKOUT_TOPIC && features.has(e.value.checkoutId)).map(e => {
    const id = e.value.checkoutId;
    const l = labelOf.get(id) ?? null;
    return { checkoutId: id, pattern: l?.pattern ?? null, labelId: l?.labelId ?? null, persona: personaOf.get(e.value.buyerId) ?? null, raw: features.get(id).raw, signal: features.get(id).signal };
  });
  return { seed, runId: plan.runId, rows, labels: plan.labels.map(l => ({ labelId: l.labelId, pattern: l.pattern })), skipped: plan.skipped };
}
```

`backend/evaluation/payments/calibrate.js`:

```js
// backend/evaluation/payments/calibrate.js
/**
 * Payments weight calibration (R7, ruling 16). Evaluation-only (may read labels). Every candidate is scored on the cached
 * { raw, signal } of each replayed checkout; rowScore mirrors scoreFeatures exactly (parity-tested). Coordinate search over
 * the weights (bands and floors fixed from the base file), deterministic, bounded. The objective is the mean checkout recall
 * at high-or-above over the attack patterns detectable at checkout (friendly fraud excluded and reported apart), penalised
 * when benign high-or-above or benign critical exceed the targets. All reported rates are rounded to 4 decimals.
 */
import { bandFor } from '../../agents/core/payment-risk/scorer.js';
import { FEATURE_IDS, FEATURES_VERSION } from '../../agents/core/payment-risk/features.js';
import { maxBand, atLeast } from '../../agents/core/payment-risk/bands.js';
import { PATTERNS } from '../../services/payments/simulator/plan.js';

export const OBJECTIVE_PATTERNS = Object.freeze(PATTERNS.filter(p => p !== 'friendly_fraud'));
export const WEIGHT_BOUNDS = Object.freeze({ min: 0, max: 40 });
export const STEPS = Object.freeze([8, 4, 2, 1]);
const r4 = (x) => (x === null || !Number.isFinite(x) ? null : Math.round(x * 1e4) / 1e4);
const rate = (a, b) => (b ? r4(a / b) : null);

/** Same value and band as scoreFeatures({ raw, signal }, weights), without the factor list. */
export function rowScore(row, weights) {
  let sum = 0;
  for (const [id, w] of Object.entries(weights.weights)) {
    const s = row.signal[id];
    if (typeof s === 'number' && Number.isFinite(s) && w > 0) sum += w * s;
  }
  const value = Math.min(100, Math.floor(sum + 0.5));
  let band = bandFor(value, weights.bands);
  for (const f of weights.floors || []) { const r = row.raw[f.feature]; if (typeof r === 'number' && Number.isFinite(r) && r >= f.rawGte) band = maxBand(band, f.band); }
  return { value, band };
}

export function evaluateWeights(weights, datasets) {
  const benign = { n: 0, grey: 0, high: 0, critical: 0 };
  const byPersona = {};
  const patterns = Object.fromEntries(PATTERNS.map(p => [p, { checkouts: 0, highPlus: 0, critical: 0, labels: 0, labelsDetected: 0 }]));
  for (const ds of datasets) {
    const detected = new Map(ds.labels.map(l => [l.labelId, false]));
    for (const l of ds.labels) patterns[l.pattern].labels++;
    for (const r of ds.rows) {
      const { band } = rowScore(r, weights);
      const hp = atLeast(band, 'high');
      if (r.pattern) {
        const p = patterns[r.pattern];
        p.checkouts++;
        if (hp) { p.highPlus++; detected.set(r.labelId, true); }
        if (band === 'critical') p.critical++;
      } else {
        benign.n++;
        if (band !== 'low') benign[band]++;
        const q = (byPersona[r.persona ?? 'unknown'] ||= { n: 0, highPlus: 0, critical: 0 });
        q.n++;
        if (hp) q.highPlus++;
        if (band === 'critical') q.critical++;
      }
    }
    for (const l of ds.labels) if (detected.get(l.labelId)) patterns[l.pattern].labelsDetected++;
  }
  const attackHighPlus = Object.values(patterns).reduce((s, p) => s + p.highPlus, 0);
  const attackCritical = Object.values(patterns).reduce((s, p) => s + p.critical, 0);
  const benignHighPlus = benign.high + benign.critical;
  return {
    benign: {
      n: benign.n, grey: benign.grey, high: benign.high, critical: benign.critical,
      highPlusRate: rate(benignHighPlus, benign.n), criticalRate: rate(benign.critical, benign.n),
      falseDeclinePer1000: benign.n ? r4((benign.critical / benign.n) * 1000) : null, challengePer1000: benign.n ? r4((benign.grey / benign.n) * 1000) : null,
      byPersona: Object.fromEntries(Object.entries(byPersona).sort().map(([k, q]) => [k, { n: q.n, highPlusRate: rate(q.highPlus, q.n), criticalRate: rate(q.critical, q.n) }]))
    },
    patterns: Object.fromEntries(Object.entries(patterns).map(([k, p]) => [k, { ...p, recallHighPlus: rate(p.highPlus, p.checkouts), recallCritical: rate(p.critical, p.checkouts), labelDetection: rate(p.labelsDetected, p.labels) }])),
    precisionHighPlus: rate(attackHighPlus, attackHighPlus + benignHighPlus), precisionCritical: rate(attackCritical, attackCritical + benign.critical)
  };
}

export function meetsTargets(m, t) {
  const failed = [];
  if (!(m.benign.highPlusRate <= t.benignHighPlusMax)) failed.push('benignHighPlusMax');
  if (!(m.benign.criticalRate <= t.benignCriticalMax)) failed.push('benignCriticalMax');
  for (const [p, min] of Object.entries(t.labelDetection || {})) if (!(m.patterns[p]?.labelDetection >= min)) failed.push(`labelDetection.${p}`);
  for (const [p, min] of Object.entries(t.checkoutRecallHighPlus || {})) if (!(m.patterns[p]?.recallHighPlus >= min)) failed.push(`checkoutRecallHighPlus.${p}`);
  return { ok: failed.length === 0, failed };
}

/** Mean attack recall at high-or-above, penalised above the benign targets scaled by `margin` (train-side headroom). */
export function objective(m, t, margin = 1) {
  const recalls = OBJECTIVE_PATTERNS.map(p => m.patterns[p]?.recallHighPlus ?? 0);
  const mean = recalls.reduce((s, x) => s + x, 0) / recalls.length;
  const over = Math.max(0, (m.benign.highPlusRate ?? 0) - t.benignHighPlusMax * margin) + Math.max(0, (m.benign.criticalRate ?? 0) - t.benignCriticalMax * margin);
  return mean - 100 * over;
}

export function searchWeights(start, datasets, { targets, rounds = 12, steps = STEPS, bounds = WEIGHT_BOUNDS, trainMargin = 1 } = {}) {
  let best = { ...start, weights: { ...start.weights } };
  let bestScore = objective(evaluateWeights(best, datasets), targets, trainMargin);
  for (let round = 0; round < rounds; round++) {
    let improved = false;
    for (const step of steps) for (const id of FEATURE_IDS) for (const dir of [1, -1]) {
      const w = best.weights[id] + dir * step;
      if (w < bounds.min || w > bounds.max) continue;
      const cand = { ...best, weights: { ...best.weights, [id]: w } };
      const s = objective(evaluateWeights(cand, datasets), targets, trainMargin);
      if (s > bestScore + 1e-9) { best = cand; bestScore = s; improved = true; }
    }
    if (!improved) break;
  }
  return { weights: best, score: bestScore };
}

export function toWeightsFile(weights, { version, base, calibrationSeeds, heldOutSeeds }) {
  return {
    version, featuresVersion: FEATURES_VERSION,
    note: `Calibrated by npm run payments:calibrate from ${base} on calibration seeds ${calibrationSeeds.join(',')}; held-out seeds ${heldOutSeeds.join(',')} decide adoption (plan P1 ruling 16). Bands and floors are the base file's.`,
    bands: { ...weights.bands }, weights: Object.fromEntries(FEATURE_IDS.map(id => [id, weights.weights[id]])), floors: (weights.floors || []).map(f => ({ ...f }))
  };
}
```

`backend/evaluation/payments/config/pay-calibration-v1.json`:

```json
{
  "version": "pay-calibration-v1",
  "candidate": "pay-weights-v1",
  "base": "pay-weights-v0",
  "calibrationSeeds": [1101, 1102, 1103, 1104, 1105, 1106],
  "referenceSeeds": [1201, 1202, 1203, 1204, 1205, 1206],
  "heldOutSeeds": [1301, 1302, 1303, 1304, 1305, 1306],
  "targets": {
    "benignHighPlusMax": 0.02,
    "benignCriticalMax": 0.002,
    "labelDetection": { "card_testing": 0.9, "bin_attack": 0.9 },
    "checkoutRecallHighPlus": { "stolen_card": 0.5, "reshipping_ring": 0.5, "ato_linked_spend": 0.5 }
  },
  "search": { "rounds": 12, "steps": [8, 4, 2, 1], "bounds": { "min": 0, "max": 40 }, "trainMargin": 0.5 }
}
```

`backend/evaluation/payments/calibrate-cli.js`:

```js
// backend/evaluation/payments/calibrate-cli.js
/**
 * npm run payments:calibrate -- [--config pay-calibration-v1] [--write]
 * Free and offline (in-process replays; no database, Kafka or LLM). Tunes the candidate on the calibration seeds only (benign
 * targets scaled by the train-side margin); the reference seeds are reported; the held-out seeds are evaluated ONCE, for the
 * report and the adoption decision (R7, ruling 16). --write stores the candidate
 * weights in agents/core/payment-risk/weights/ and the report in evaluation/payments/reports/; it never overwrites a file and
 * never writes the active version (a version name always means one set of numbers). It never changes which weights are
 * active. Exit: 0 held-out targets met, 2 not met, 1 error. Output: counts and rates only.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { parseFlags } from '../safety/classifier/cli-args.js';
import { ACTIVE_WEIGHTS_FILE, loadPaymentsWeights, weightsUrl } from '../../services/payments/scoring.js';
import { buildDataset } from './datasets.js';
import { evaluateWeights, searchWeights, meetsTargets, toWeightsFile } from './calibrate.js';
import { PAY_CALIBRATION_SEEDS, PAY_REFERENCE_SEEDS, PAY_HELD_OUT_SEEDS } from './seeds.js';

const NAME_RE = /^pay-[a-z0-9-]{1,40}$/;
export const weightsPathFor = (candidate) => fileURLToPath(weightsUrl(`${candidate}.json`));
export const reportPathFor = (candidate) => fileURLToPath(new URL(`./reports/${candidate}-calibration.json`, import.meta.url));

export function loadCalibrationConfig(name) {
  if (!NAME_RE.test(String(name))) throw new Error('--config must name a file in backend/evaluation/payments/config (e.g. pay-calibration-v1)');
  const c = JSON.parse(readFileSync(new URL(`./config/${name}.json`, import.meta.url), 'utf8'));
  const same = (a, b) => JSON.stringify(a) === JSON.stringify([...b]);
  if (c.version !== name || !NAME_RE.test(String(c.candidate)) || !NAME_RE.test(String(c.base)) || !same(c.calibrationSeeds, PAY_CALIBRATION_SEEDS) || !same(c.referenceSeeds, PAY_REFERENCE_SEEDS) || !same(c.heldOutSeeds, PAY_HELD_OUT_SEEDS) || !(c.search?.trainMargin > 0 && c.search.trainMargin <= 1)) throw new Error(`invalid calibration config ${name}`);
  return c;
}

export function assertWritable({ candidate, weightsPath, reportPath }) {
  if (`${candidate}.json` === ACTIVE_WEIGHTS_FILE) throw new Error(`refusing to write the active weights version ${candidate}`);
  for (const p of [weightsPath, reportPath]) if (existsSync(p)) throw new Error(`refusing to overwrite ${path.basename(p)}: it exists (name a new candidate)`);
}

export async function main(argv = process.argv.slice(2), { out = console.log, err = console.error } = {}) {
  try {
    const parsed = parseFlags(argv, { config: 'value', write: 'boolean' });
    if (parsed.help) { out('Usage: npm run payments:calibrate -- [--config pay-calibration-v1] [--write]'); return 0; }
    const config = loadCalibrationConfig(parsed.values.config ?? 'pay-calibration-v1');
    const weightsPath = weightsPathFor(config.candidate);
    const reportPath = reportPathFor(config.candidate);
    if (parsed.values.write) assertWritable({ candidate: config.candidate, weightsPath, reportPath });
    const base = loadPaymentsWeights(weightsUrl(`${config.base}.json`));
    const calibration = [];
    for (const s of config.calibrationSeeds) calibration.push(await buildDataset(s));
    const { weights, score } = searchWeights(base, calibration, { targets: config.targets, rounds: config.search.rounds, steps: config.search.steps, bounds: config.search.bounds, trainMargin: config.search.trainMargin });
    const candidate = toWeightsFile(weights, { version: config.candidate, base: config.base, calibrationSeeds: config.calibrationSeeds, heldOutSeeds: config.heldOutSeeds });
    const reference = [];
    for (const s of config.referenceSeeds) reference.push(await buildDataset(s));   // reported, never searched
    const heldOut = [];
    for (const s of config.heldOutSeeds) heldOut.push(await buildDataset(s));   // evaluated once, never searched
    const heldOutCandidate = evaluateWeights(candidate, heldOut);
    const verdict = meetsTargets(heldOutCandidate, config.targets);
    const report = {
      version: config.candidate, featuresVersion: candidate.featuresVersion, base: config.base, config: config.version,
      calibrationSeeds: config.calibrationSeeds, referenceSeeds: config.referenceSeeds, heldOutSeeds: config.heldOutSeeds, targets: config.targets, trainMargin: config.search.trainMargin, objective: Math.round(score * 1e4) / 1e4,
      calibration: { base: evaluateWeights(base, calibration), candidate: evaluateWeights(candidate, calibration) },
      reference: { base: evaluateWeights(base, reference), candidate: evaluateWeights(candidate, reference) },
      heldOut: { base: evaluateWeights(base, heldOut), candidate: heldOutCandidate },
      limitations: ['Simulated data only: recall measures how separable the simulator\'s own attack templates are, not real-world detection.', 'Friendly fraud is a genuine purchase by the card holder and is undetectable at checkout by construction.', 'Reference seeds 1201-1206 were seen while the plan was written; held-out seeds 1301-1306 decide adoption.'],
      skipped: [...calibration, ...reference, ...heldOut].flatMap(d => d.skipped.map(x => `${d.seed}:${x.pattern}:${x.reason}`)),
      accepted: verdict.ok, failedTargets: verdict.failed
    };
    out(JSON.stringify(report, null, 2));
    if (parsed.values.write) {
      mkdirSync(path.dirname(reportPath), { recursive: true });
      writeFileSync(weightsPath, `${JSON.stringify(candidate, null, 2)}\n`);
      writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`);
      out(`wrote ${path.basename(weightsPath)} and ${path.basename(reportPath)} (the active weights are unchanged: ${ACTIVE_WEIGHTS_FILE})`);
    }
    return verdict.ok ? 0 : 2;
  } catch (e) {
    err(e.message);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().then((code) => process.exit(code));
```

`package.json` — add `"payments:calibrate": "node backend/evaluation/payments/calibrate-cli.js",` after `"payments:simulate"`.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npx vitest run backend/evaluation/payments backend/evaluation/shared/__tests__ backend/services/payments backend/agents/core/payment-risk`
Expected: PASS.

- [ ] **Step 5: Commit the code**

```bash
git add backend/evaluation/payments backend/evaluation/shared/__tests__/memory-query-db-guard.test.js package.json
git commit -m "feat(payments): offline replay, ATO-shaped fixture, calibration search and payments:calibrate CLI

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

- [ ] **Step 6: Run the calibration once (free, offline) and commit its outputs**

Run: `npm run payments:calibrate -- --write` (from the repo root; expect a few minutes).
Record in the task report: the exit code, calibration, reference and held-out metrics for base and candidate (benign high-or-above and critical rates, false-decline and challenge equivalents per 1,000 benign checkouts, per-pattern recall at high-or-above and critical, label detection, precision, per-persona benign rates), and the failed targets if any.

```bash
git add backend/agents/core/payment-risk/weights/pay-weights-v1.json backend/evaluation/payments/reports/pay-weights-v1-calibration.json
git commit -m "feat(payments): pay-weights-v1 calibrated on seeds 1101-1106, held-out report on 1301-1306

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

- [ ] **Step 7: Adoption (ruling 16)**
  - Exit code 0 (held-out targets met): set `ACTIVE_WEIGHTS_FILE = 'pay-weights-v1.json'` in `backend/services/payments/scoring.js`, run the unit command, commit `feat(payments): adopt pay-weights-v1 (held-out targets met)`.
  - Exit code 2 (not met): leave `pay-weights-v0.json` active, do **not** search again or change targets, and report the failed targets to the controller (the controller rules; a second round needs fresh held-out seeds, ATO-2 discipline).

---

### Task 11: API — open `/status` and `/overview` (counts only, cached), admin `/checkouts` (masked), CORS, gateway mount

**Files:**
- Create: `backend/services/payments/status-view.js`, `overview.js`, `api.js`
- Modify: `backend/gateway/safety-cors.js:7-15`, `backend/gateway/__tests__/safety-cors.test.js`, `backend/gateway/server.js` (import near `:381`; mount after `:946`), `backend/services/payments/__tests__/label-wall.test.js` (`DETECTION_ENTRIES` gains `api.js`, `overview.js`, `status-view.js`)
- Test: `backend/services/payments/__tests__/api.test.js`, `overview.test.js`

**Interfaces:**
- Consumes: stores (Task 5), runtime (Task 7), masks (Task 4), `createSingleFlightCache` (`services/ato/api.js:216-235`), `requireSafetyAdminRead` (`admin-auth.js:32-42`), `percentiles`, `BANDS`, vocabulary.
- Produces:
  - `status-view.js`: `INGESTION_STATUS_KEYS`, `whitelist(obj, keys)`, `componentStatus(base, live, keys)`.
  - `overview.js`: `summarizeScores(scores, { truncated }) → { scored, bands, histogram, bandBounds, weightsVersions, runs, latencyMs, inputsUnavailable, truncated }`, `summarizeCheckouts(checkouts, { truncated }) → { checkouts, issuer, threeDS, liabilityShift, resaleClass, crossBorder, amountUsd, truncated }`.
  - `api.js`: `MAX_HOURS = 720`, `OVERVIEW_TTL_MS = 20000`, `CHECKOUTS_PAGE_MAX = 200`, `checkoutView(checkout, score)`, `createPaymentsRiskRouter({ getDb, getRuntime, adminRead, now, overviewTtlMs })`.
  - Routes (base `/api/payments/risk`): `GET /status` (open), `GET /overview?hours=1..720` (open), `GET /checkouts?hours=1..720&band=low|grey|high|critical&limit=1..200&offset=0..10000` (admin read).
  - `safety-cors.js`: `isPaymentsRiskPath(path)`.

- [ ] **Step 1: Write the failing tests**

`backend/services/payments/__tests__/overview.test.js`:

```js
// Ruling 17: open aggregates are counts only; unknown vocabulary is dropped, never echoed.
import { describe, it, expect } from 'vitest';
import { summarizeScores, summarizeCheckouts } from '../overview.js';

describe('overview aggregates', () => {
  it('scores: bands (four), histogram, bounds, versions, runs, latency', () => {
    const s = summarizeScores([
      { value: 5, band: 'low', weightsVersion: 'pay-weights-v0', runId: 'R1', computedMs: 1, bands: { greyFrom: 30, highFrom: 60, criticalFrom: 85 }, inputsUnavailable: [] },
      { value: 95, band: 'critical', weightsVersion: 'pay-weights-v0', runId: 'R1', computedMs: 3, bands: { greyFrom: 30, highFrom: 60, criticalFrom: 85 }, inputsUnavailable: ['ato_linkage'] },
      { value: 50, band: 'weird', weightsVersion: 'v <script>', runId: 'R2', computedMs: 2 }
    ], { truncated: false });
    expect(s.bands).toEqual({ low: 1, grey: 0, high: 0, critical: 1 });
    expect(s.histogram[0].count + s.histogram[9].count).toBe(2);
    expect(s.weightsVersions).toEqual({ 'pay-weights-v0': 2 });
    expect(s).toMatchObject({ scored: 3, runs: 2, inputsUnavailable: 1, bandBounds: { greyFrom: 30, highFrom: 60, criticalFrom: 85 }, truncated: false });
    expect(s.latencyMs.samples).toBe(3);
  });
  it('checkouts: issuer, 3-D Secure, liability shift, resale, cross-border, amount; ids never appear', () => {
    const c = summarizeCheckouts([
      { checkoutId: 'CHK-A', buyerId: 'BYR-ABCD', ts: 't', amount: 10.5, resaleClass: 'high', billingHash: 'adr_a', shippingHash: 'adr_b', billingCountry: 'US', shippingCountry: 'DE', issuer: { decision: 'approved', threeDS: 'frictionless', liabilityShift: true } },
      { checkoutId: 'CHK-B', buyerId: 'BYR-EFGH', ts: 't', amount: 4.5, resaleClass: 'digital', billingHash: 'adr_a', shippingHash: 'adr_a', billingCountry: 'US', shippingCountry: 'US', issuer: null }
    ], { truncated: true });
    expect(c).toMatchObject({ checkouts: 2, issuer: { approved: 1, declined: 0, not_authorized: 0, pending: 1 }, liabilityShift: { shifted: 1, notShifted: 0 }, crossBorder: 1, amountUsd: 15, truncated: true });
    expect(c.threeDS.frictionless).toBe(1);
    expect(c.resaleClass).toMatchObject({ high: 1, digital: 1 });
    expect(JSON.stringify(c)).not.toMatch(/CHK-|BYR-|adr_/);
  });
});
```

`backend/services/payments/__tests__/api.test.js`:

```js
// R8 / ruling 17: open routes carry counts and codes only; /checkouts needs the admin token and is masked; strict query
// validation; migration missing -> 503 on data routes, /status still answers.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import express from 'express';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';
import { requireSafetyAdminRead } from '../../trust-safety/api/admin-auth.js';
import { createPaymentsIngestion } from '../ingestion.js';
import { createPaymentsRiskRouter, CHECKOUTS_PAGE_MAX } from '../api.js';
import { checkoutEvent, issuerEvent, TEST_KEY } from './helpers/events.js';
import { CHECKOUT_TOPIC, ISSUER_TOPIC } from '../constants.js';

const TOKEN = 'test-admin-token';
const NOW = Date.parse('2026-12-10T12:30:00.000Z');
let server, base, ing;

beforeAll(async () => {
  const db = fakeQueryDb();
  ing = createPaymentsIngestion({ getDb: () => db, secret: TEST_KEY, linkage: null, log: () => {}, clock: () => NOW });
  for (let i = 1; i <= 3; i++) {
    const id = `00000${i}`;
    await ing.ingest(CHECKOUT_TOPIC, checkoutEvent({ eventId: `PCE-TEST-${id}`, checkoutId: `CHK-TEST-${id}`, ts: `2026-12-10T12:0${i}:00.000Z` }));
    await ing.ingest(ISSUER_TOPIC, issuerEvent({ eventId: `PIE-TEST-${id}`, checkoutId: `CHK-TEST-${id}`, ts: `2026-12-10T12:0${i}:02.000Z` }));
  }
  const runtime = { ingestionStatus: { enabled: true, reason: null }, ingestion: ing };
  const leaky = { ingestionStatus: { enabled: true, reason: null }, ingestion: { status: () => ({ ingested: 1, keyId: 'abcd1234', secret: TEST_KEY, lastBuyer: 'BYR-ABCDEFGHIJ', rejectedBy: { ok: 1, 'bad <x>': 2 } }) } };
  const missing = { query: async () => { throw Object.assign(new Error('relation "pay_scores" does not exist'), { code: '42P01' }); }, getById: async () => null };
  const app = express();
  const admin = requireSafetyAdminRead({ getToken: () => TOKEN });
  app.use('/p', createPaymentsRiskRouter({ getDb: () => db, getRuntime: () => runtime, adminRead: admin, now: () => NOW }));
  app.use('/leaky', createPaymentsRiskRouter({ getDb: () => db, getRuntime: () => leaky, adminRead: admin, now: () => NOW }));
  app.use('/missing', createPaymentsRiskRouter({ getDb: () => missing, getRuntime: () => null, adminRead: admin, now: () => NOW }));
  await new Promise(r => { server = app.listen(0, r); });
  base = `http://127.0.0.1:${server.address().port}`;
});
afterAll(() => server?.close());

const get = (path, token) => fetch(`${base}${path}`, { headers: token ? { 'X-Safety-Admin-Token': token } : {} }).then(async r => ({ status: r.status, body: await r.json() }));
const LEAK = /CHK-|BYR-|ctok_|cfp_|adr_|dvk_|ipk_|100\.72\.|dfp_|990001|SLR-/;

describe('open routes', () => {
  it('/status is whitelisted: counts, codes and the key id, never the key or an id', async () => {
    const r = await get('/p/status');
    expect(r.status).toBe(200);
    expect(r.body.data.ingestion).toMatchObject({ enabled: true, ingested: 3, issuerIngested: 3, keyId: expect.stringMatching(/^[0-9a-f]{8}$/) });
    expect(JSON.stringify(r.body)).not.toMatch(LEAK);
    const leaky = await get('/leaky/status');
    expect(JSON.stringify(leaky.body)).not.toContain(TEST_KEY);
    expect(JSON.stringify(leaky.body)).not.toMatch(/BYR-|bad <x>/);
    expect(leaky.body.data.ingestion.rejectedBy).toEqual({ ok: 1 });
  });
  it('/overview carries counts only and is cached', async () => {
    const r = await get('/p/overview?hours=24');
    expect(r.status).toBe(200);
    expect(r.body.data.scores.scored).toBe(3);
    expect(r.body.data.checkouts.issuer.approved).toBe(3);
    expect(JSON.stringify(r.body)).not.toMatch(LEAK);
    for (const bad of ['0', '721', 'x', '1e3']) expect((await get(`/p/overview?hours=${bad}`)).status).toBe(400);
  });
  it('a missing migration answers 503 on data routes; /status still answers', async () => {
    expect((await get('/missing/overview')).body).toMatchObject({ success: false, migrationRequired: true });
    expect((await get('/missing/overview')).status).toBe(503);
    expect((await get('/missing/checkouts', TOKEN)).status).toBe(503);
    expect((await get('/missing/status')).status).toBe(200);
  });
});

describe('admin /checkouts', () => {
  it('requires the admin token', async () => {
    expect((await get('/p/checkouts')).status).toBe(401);
    expect((await get('/p/checkouts', 'wrong')).status).toBe(401);
  });
  it('is masked: no token, fingerprint, address hash, device or IP key, BIN or full buyer id', async () => {
    const r = await get('/p/checkouts?hours=24', TOKEN);
    expect(r.status).toBe(200);
    expect(r.body.data.checkouts).toHaveLength(3);
    const c = r.body.data.checkouts[0];
    expect(c).toMatchObject({ checkoutId: 'CHK-TEST-000003', buyer: 'BYR-…GHIJ', card: { brand: 'visa', type: 'credit', country: 'US', last4: '•••• 4242' }, shipping: 'none', issuer: { decision: 'approved', responseCode: '00', threeDS: 'frictionless', liabilityShift: true } });
    expect(c.score).toMatchObject({ band: expect.stringMatching(/^(low|grey|high|critical)$/) });
    const json = JSON.stringify(r.body);
    expect(json).not.toMatch(/ctok_|cfp_|adr_|dvk_|ipk_|dfp_|100\.72\.|990001|BYR-ABCDEFGHIJ/);
  });
  it('validates every parameter and pages', async () => {
    for (const q of ['band=red', `limit=${CHECKOUTS_PAGE_MAX + 1}`, 'offset=-1', 'hours=721', 'limit=0']) expect((await get(`/p/checkouts?${q}`, TOKEN)).status).toBe(400);
    const page = await get('/p/checkouts?limit=1&offset=1', TOKEN);
    expect(page.body.data.checkouts.map(c => c.checkoutId)).toEqual(['CHK-TEST-000002']);
  });
});
```

Extend `backend/gateway/__tests__/safety-cors.test.js`:

```js
describe('isPaymentsRiskPath (Payments P1)', () => {
  it('matches the payments risk API only', () => {
    for (const p of ['/api/payments/risk', '/api/payments/risk/status', '/API/Payments/Risk/checkouts']) expect(isPaymentsRiskPath(p)).toBe(true);
    for (const p of ['/api/payments/riskX', '/api/payment', '/api/payments']) expect(isPaymentsRiskPath(p)).toBe(false);
  });
});
```

(and add `isPaymentsRiskPath` to that file's import from `../safety-cors.js`.)

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npx vitest run backend/services/payments/__tests__/api.test.js backend/services/payments/__tests__/overview.test.js backend/gateway/__tests__/safety-cors.test.js`
Expected: FAIL.

- [ ] **Step 3: Implement**

`backend/services/payments/status-view.js`:

```js
// backend/services/payments/status-view.js — the open /status whitelist (ruling 17): only these keys, each of a declared
// kind, reach the open route; anything a status() grows later is dropped. One copy for every payments route (ATO's helper
// is module-private and ATO code is frozen).
import { CODE_RE, TS_RE } from './constants.js';

const KIND = {
  bool: (v) => typeof v === 'boolean',
  count: (v) => Number.isFinite(v),
  code: (v) => typeof v === 'string' && CODE_RE.test(v),
  ts: (v) => typeof v === 'string' && TS_RE.test(v),
  counts: (v) => v && typeof v === 'object' && !Array.isArray(v),
  latency: (v) => v && typeof v === 'object' && !Array.isArray(v)
};
export const INGESTION_STATUS_KEYS = Object.freeze({
  enabled: 'bool', reason: 'code', statusError: 'code', checkoutTopic: 'code', issuerTopic: 'code', groupId: 'code', keyId: 'code',
  consuming: 'bool', consumerReady: 'bool', pollBackoffMs: 'count', lastPollErrorCode: 'code',
  received: 'count', ingested: 'count', issuerIngested: 'count', issuerPending: 'count', duplicates: 'count', rejected: 'count', failed: 'count', retried: 'count',
  riskEvents: 'count', riskEventsCapped: 'count', riskEventsFailed: 'count', linkageUnavailable: 'count', linkageChecked: 'count', linkageLinked: 'count', linkageFailures: 'count', linkageLastFailureCode: 'code',
  rejectedBy: 'counts', lastEventTs: 'ts', lastIngestedAt: 'ts', lastFailureCode: 'code', latencyMs: 'latency'
});

function pick(kind, v) {
  if (v === null) return null;
  if (!KIND[kind](v)) return undefined;
  if (kind === 'counts') return Object.fromEntries(Object.entries(v).filter(([k, n]) => CODE_RE.test(k) && Number.isFinite(n)));
  if (kind === 'latency') return Object.fromEntries(['p50', 'p95', 'samples'].filter(k => k in v).map(k => [k, Number.isFinite(v[k]) ? v[k] : null]));
  return v;
}
export function whitelist(obj, keys) {
  const out = {};
  for (const [k, kind] of Object.entries(keys)) { if (!(k in obj)) continue; const v = pick(kind, obj[k]); if (v !== undefined) out[k] = v; }
  return out;
}
export function componentStatus(base, live, keys) {
  const out = { ...(base || { enabled: false, reason: 'not_started' }) };
  if (live) {
    try { Object.assign(out, live.status()); } catch (err) { out.statusError = String(err?.code || 'error').replace(/[^A-Za-z0-9_:.-]/g, '_').slice(0, 64); }
  }
  return whitelist(out, keys);
}
```

`backend/services/payments/overview.js`:

```js
// backend/services/payments/overview.js — the Payments Overview's open aggregates (ruling 17): counts only; values outside
// the fixed vocabulary are dropped, never echoed. No id, key, hash, country list or amount per checkout.
import { percentiles } from '../../agents/core/account-security/stats.js';
import { BANDS } from '../../agents/core/payment-risk/bands.js';
import { ISSUER_DECISIONS, THREE_DS_OUTCOMES, RESALE_CLASSES } from '../../agents/core/payment-risk/vocabulary.js';
import { CODE_RE } from './constants.js';

const zero = (keys) => Object.fromEntries(keys.map(k => [k, 0]));
const isBounds = (b) => b && ['greyFrom', 'highFrom', 'criticalFrom'].every(k => Number.isInteger(b[k]));

export function summarizeScores(scores, { truncated = false } = {}) {
  const bands = zero(BANDS);
  const histogram = Array.from({ length: 10 }, (_, i) => ({ from: i * 10, to: i === 9 ? 100 : i * 10 + 9, count: 0 }));
  const weightsVersions = {};
  const runs = new Set();
  const bounds = new Map();
  const ms = [];
  let inputsUnavailable = 0;
  for (const s of scores) {
    if (Object.hasOwn(bands, s.band)) bands[s.band]++;
    if (Number.isFinite(s.value)) histogram[Math.min(9, Math.max(0, Math.floor(s.value / 10)))].count++;
    if (typeof s.weightsVersion === 'string' && CODE_RE.test(s.weightsVersion)) weightsVersions[s.weightsVersion] = (weightsVersions[s.weightsVersion] || 0) + 1;
    if (s.runId) runs.add(s.runId);
    if (Number.isFinite(s.computedMs)) ms.push(s.computedMs);
    if (Array.isArray(s.inputsUnavailable) && s.inputsUnavailable.length) inputsUnavailable++;
    if (isBounds(s.bands)) { const k = `${s.bands.greyFrom}/${s.bands.highFrom}/${s.bands.criticalFrom}`; bounds.set(k, (bounds.get(k) || 0) + 1); }
  }
  let best = null;
  for (const [k, n] of bounds) if (!best || n > best[1]) best = [k, n];
  const bandBounds = best ? Object.fromEntries(['greyFrom', 'highFrom', 'criticalFrom'].map((k, i) => [k, Number(best[0].split('/')[i])])) : null;
  return { scored: scores.length, bands, histogram, bandBounds, weightsVersions, runs: runs.size, latencyMs: percentiles(ms), inputsUnavailable, truncated };
}

export function summarizeCheckouts(checkouts, { truncated = false } = {}) {
  const issuer = { ...zero(ISSUER_DECISIONS), pending: 0 };
  const threeDS = zero(THREE_DS_OUTCOMES);
  const resaleClass = zero(RESALE_CLASSES);
  const liabilityShift = { shifted: 0, notShifted: 0 };
  let crossBorder = 0;
  let cents = 0;
  for (const c of checkouts) {
    const i = c.issuer;
    if (!i) issuer.pending++;
    else {
      if (Object.hasOwn(issuer, i.decision)) issuer[i.decision]++;
      if (Object.hasOwn(threeDS, i.threeDS)) threeDS[i.threeDS]++;
      if (i.liabilityShift === true) liabilityShift.shifted++; else liabilityShift.notShifted++;
    }
    if (Object.hasOwn(resaleClass, c.resaleClass)) resaleClass[c.resaleClass]++;
    if (c.billingHash && c.shippingHash && c.billingHash !== c.shippingHash && c.billingCountry !== c.shippingCountry) crossBorder++;
    if (Number.isFinite(c.amount)) cents += Math.round(c.amount * 100);
  }
  return { checkouts: checkouts.length, issuer, threeDS, liabilityShift, resaleClass, crossBorder, amountUsd: cents / 100, truncated };
}
```

`backend/services/payments/api.js`:

```js
// backend/services/payments/api.js
/**
 * /api/payments/risk (plan P1 ruling 17, R8). Open: /status (whitelisted) and /overview (counts only, TTL single-flight
 * cache). Admin read token: /checkouts (masked: the buyer id as BYR-…WXYZ, last 4 behind dots; never the card token,
 * fingerprint, BIN, address hashes, device or IP keys). Strict query validation (fixed 400 messages; raw input never
 * echoed); errors answer with a code only. Read-only: nothing here changes a row, a policy or a control. No WS event.
 */
import express from 'express';
import { requireSafetyAdminRead } from '../trust-safety/api/admin-auth.js';
import { createSingleFlightCache } from '../ato/api.js';
import { BANDS } from '../../agents/core/payment-risk/bands.js';
import { errorCode } from './constants.js';
import { isMissingPaymentsTable } from './tables.js';
import { CheckoutStore, ScoreStore } from './stores.js';
import { maskBuyerId, maskLast4 } from './mask.js';
import { summarizeScores, summarizeCheckouts } from './overview.js';
import { INGESTION_STATUS_KEYS, componentStatus } from './status-view.js';

export const MAX_HOURS = 720;
export const OVERVIEW_TTL_MS = 20000;
export const CHECKOUTS_PAGE_MAX = 200;
const MAX_OFFSET = 10000;
const WINDOW_SCAN = 20000;
const sinceOf = (hours, nowMs) => new Date(nowMs - hours * 3600e3).toISOString();
const safeCode = (err) => errorCode(err).replace(/[^A-Za-z0-9_:.-]/g, '_');

class BadQuery extends Error {}
function intParam(q, name, dflt, min, max) {
  const v = q[name];
  if (v === undefined) return dflt;
  const n = typeof v === 'string' && /^\d{1,6}$/.test(v) ? Number(v) : NaN;
  if (!(n >= min && n <= max)) throw new BadQuery(`invalid ${name}: expected an integer ${min}..${max}`);
  return n;
}
function enumParam(q, name, allowed) {
  const v = q[name];
  if (v === undefined) return null;
  if (typeof v !== 'string' || !allowed.includes(v)) throw new BadQuery(`invalid ${name}: expected one of the documented values`);
  return v;
}

const shipKind = (c) => (!c.billingHash || !c.shippingHash ? null : c.billingHash === c.shippingHash ? 'none' : c.billingCountry === c.shippingCountry ? 'same_country' : 'cross_border');
export const checkoutView = (c, s) => ({
  checkoutId: c.checkoutId, ts: c.ts, merchantId: c.merchantId, buyer: maskBuyerId(c.buyerId),
  accountAgeDays: Number.isFinite(Date.parse(c.accountCreatedAt)) ? Math.max(0, Math.floor((Date.parse(c.ts) - Date.parse(c.accountCreatedAt)) / 86400e3)) : null,
  card: { brand: c.cardBrand ?? null, type: c.cardType ?? null, country: c.cardCountry ?? null, last4: maskLast4(c.last4) },
  amount: c.amount, currency: c.currency, itemCount: c.itemCount, resaleClass: c.resaleClass, channel: c.channel,
  billingCountry: c.billingCountry, shippingCountry: c.shippingCountry, shipping: shipKind(c), ipCountry: c.ipCountry ?? null, networkType: c.networkType ?? null,
  score: s ? { value: s.value, band: s.band, factors: (s.factors || []).slice(0, 4).map(f => ({ feature: f.feature, points: f.points })), floors: [...(s.floors || [])], weightsVersion: s.weightsVersion, inputsUnavailable: [...(s.inputsUnavailable || [])] } : null,
  issuer: c.issuer ? { decision: c.issuer.decision, responseCode: c.issuer.responseCode, threeDS: c.issuer.threeDS, liabilityShift: c.issuer.liabilityShift } : null,
  runId: c.runId ?? null, simulated: c.simulated === true
});

export function createPaymentsRiskRouter({ getDb, getRuntime, adminRead = requireSafetyAdminRead(), now = Date.now, overviewTtlMs = OVERVIEW_TTL_MS }) {
  const router = express.Router();
  const cache = createSingleFlightCache({ ttlMs: overviewTtlMs, now });
  const checkouts = () => new CheckoutStore({ getDb });
  const scores = () => new ScoreStore({ getDb });
  const fail = (res, err) => {
    if (err instanceof BadQuery) return res.status(400).json({ success: false, error: err.message });
    if (isMissingPaymentsTable(err)) return res.status(503).json({ success: false, error: 'Payments tables missing: apply migration 026', migrationRequired: true });
    return res.status(500).json({ success: false, error: `payments_api_error:${safeCode(err)}` });
  };

  router.get('/status', (_req, res) => {
    const rt = getRuntime?.() || null;
    res.json({ success: true, data: { ingestion: componentStatus(rt?.ingestionStatus, rt?.ingestion, INGESTION_STATUS_KEYS) } });
  });

  router.get('/overview', async (req, res) => {
    try {
      const hours = intParam(req.query, 'hours', 24, 1, MAX_HOURS);
      const data = await cache.get(hours, async () => {
        const since = sinceOf(hours, now());
        const [s, c] = await Promise.all([scores().listWindow({ sinceIso: since, limit: WINDOW_SCAN }), checkouts().listWindow({ sinceIso: since, limit: WINDOW_SCAN })]);
        return { hours, since, scores: summarizeScores(s.scores, { truncated: s.truncated }), checkouts: summarizeCheckouts(c.checkouts, { truncated: c.truncated }) };
      });
      res.json({ success: true, data });
    } catch (err) { fail(res, err); }
  });

  router.get('/checkouts', adminRead, async (req, res) => {
    try {
      const hours = intParam(req.query, 'hours', 24, 1, MAX_HOURS);
      const band = enumParam(req.query, 'band', BANDS);
      const limit = intParam(req.query, 'limit', 50, 1, CHECKOUTS_PAGE_MAX);
      const offset = intParam(req.query, 'offset', 0, 0, MAX_OFFSET);
      const since = sinceOf(hours, now());
      let rows;
      let truncated;
      if (band) {
        const w = await scores().listWindow({ sinceIso: since, band, limit: offset + limit });
        truncated = w.truncated;
        const page = w.scores.slice(offset, offset + limit);
        rows = await Promise.all(page.map(async s => [await checkouts().get(s.checkoutId), s]));
      } else {
        const w = await checkouts().listWindow({ sinceIso: since, limit: offset + limit });
        truncated = w.truncated;
        const page = w.checkouts.slice(offset, offset + limit);
        rows = await Promise.all(page.map(async c => [c, await scores().get(c.checkoutId)]));
      }
      res.json({ success: true, data: { hours, band, limit, offset, truncated, checkouts: rows.filter(([c]) => c && c.ts).map(([c, s]) => checkoutView(c, s)) } });
    } catch (err) { fail(res, err); }
  });

  return router;
}
```

`backend/gateway/safety-cors.js`: add `export const isPaymentsRiskPath = (path) => /^\/api\/payments\/risk(\/|$)/i.test(path || '');` and include `|| isPaymentsRiskPath(req.path)` in the delegate condition; extend the header comment with "and the Payments risk API (admin-gated checkout data)".

`backend/gateway/server.js`: add `import { createPaymentsRiskRouter } from '../services/payments/api.js';` and `import { getPaymentsRuntime } from '../services/payments/runtime.js';` next to the boot import (Task 7), and after line 946 (`app.use('/api/ato/security', ...)`):

```js
app.use('/api/payments/risk', createPaymentsRiskRouter({ getDb: getDbOps, getRuntime: getPaymentsRuntime }));   // Payments P1: open counts, admin masked checkouts
```

`backend/services/payments/__tests__/label-wall.test.js`: add `'api.js', 'overview.js', 'status-view.js'` to the services list of `DETECTION_ENTRIES` and remove the "Task 11 adds" comment.

- [ ] **Step 4: Run the tests to verify they pass**

Run: the unit command from Global Constraints.
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add backend/services/payments backend/gateway/safety-cors.js backend/gateway/__tests__/safety-cors.test.js backend/gateway/server.js
git commit -m "feat(payments): /api/payments/risk (open status and counts-only overview, admin masked checkouts), CORS, gateway mount

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 12: UI — Payments Overview (`/payments`) and Payment Checkouts (`/payments/checkouts`), sidebar under Trust & Safety

**Files:**
- Create: `src/components/payments/paymentsApi.js`, `paymentsFormat.js`, `PaymentsStatusCard.jsx`, `PaymentsScoresCard.jsx`, `IssuerOutcomesCard.jsx`, `CheckoutsTable.jsx`; `src/pages/payments/PaymentsOverview.jsx`, `Checkouts.jsx`
- Modify: `src/App.jsx` (imports near `:12-16`, routes after `:232`), `src/components/Layout.jsx:139-150` (Trust & Safety children)
- Test: `backend/services/payments/__tests__/ui-payments-format.test.js`

**Interfaces:**
- Consumes: `requestJson`, `hasAdminToken` (`govApi.js:11,26-44`); `fmtTime`, `factorsText` (`src/components/ato/atoFormat.js:2-15`); the Task 11 routes and shapes.
- Produces: `paymentsApi.js` (`PAYMENTS_RISK`, `paymentsRequest(path, opts)`, `hasAdminToken`); `paymentsFormat.js` (`BAND_CLASS`, `BAND_BAR`, `fmtUsd`, `paymentsBinBand(bin, bounds)`, `issuerText(issuer)`, `THREE_DS_LABELS`, `shippingText(c)`, `checkoutsQuery({ hours, band, limit, offset })`, re-exported `fmtTime`, `factorsText`).

- [ ] **Step 1: Write the failing test**

```js
// backend/services/payments/__tests__/ui-payments-format.test.js — R8: pure UI helpers; static checks on the pages.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { BAND_CLASS, fmtUsd, paymentsBinBand, issuerText, shippingText, checkoutsQuery, THREE_DS_LABELS } from '../../../../src/components/payments/paymentsFormat.js';

const read = (rel) => readFileSync(new URL(`../../../../src/${rel}`, import.meta.url), 'utf8');
const FILES = ['components/payments/PaymentsStatusCard.jsx', 'components/payments/PaymentsScoresCard.jsx', 'components/payments/IssuerOutcomesCard.jsx', 'components/payments/CheckoutsTable.jsx', 'pages/payments/PaymentsOverview.jsx', 'pages/payments/Checkouts.jsx'];

describe('payments UI helpers', () => {
  it('colours all four bands and histogram bins by the reported bounds', () => {
    expect(Object.keys(BAND_CLASS)).toEqual(['low', 'grey', 'high', 'critical']);
    const b = { greyFrom: 30, highFrom: 60, criticalFrom: 85 };
    const bin = (from) => ({ from, to: from === 90 ? 100 : from + 9 });
    expect([0, 20, 30, 50, 60, 80, 90].map(f => paymentsBinBand(bin(f), b))).toEqual(['low', 'low', 'grey', 'grey', 'high', 'high', 'critical']);
    expect(paymentsBinBand(bin(10), null)).toBeNull();
  });
  it('formats money, issuer results, 3-D Secure and shipping', () => {
    expect(fmtUsd(1234.5)).toBe('$1,234.50');
    expect(fmtUsd(null)).toBe('—');
    expect(issuerText({ decision: 'declined', responseCode: '14' })).toBe('declined (14)');
    expect(issuerText({ decision: 'not_authorized', responseCode: null })).toBe('not authorized');
    expect(issuerText(null)).toBe('pending');
    expect(THREE_DS_LABELS.challenge_failed).toBe('challenge failed');
    expect(shippingText({ shipping: 'cross_border', billingCountry: 'US', shippingCountry: 'DE' })).toBe('US → DE (cross-border)');
    expect(shippingText({ shipping: 'none', billingCountry: 'US', shippingCountry: 'US' })).toBe('US (billing address)');
  });
  it('builds only documented query strings', () => {
    expect(checkoutsQuery({ hours: 24, band: 'high', limit: 50, offset: 0 })).toBe('?hours=24&band=high&limit=50&offset=0');
    expect(checkoutsQuery({ hours: 24, band: 'all', limit: 50, offset: 100 })).toBe('?hours=24&limit=50&offset=100');
  });
});

describe('payments pages (static)', () => {
  it('render text as React children only and never read card or address identifiers', () => {
    for (const f of FILES) {
      const src = read(f);
      expect(src, f).not.toMatch(/dangerouslySetInnerHTML/);
      expect(src, f).not.toMatch(/cardToken|cardFingerprint|billingHash|shippingHash|deviceKey|ipKey|\bbin\b/);
    }
  });
  it('the Checkouts page asks for the admin token before any request; the sidebar and routes exist', () => {
    expect(read('components/payments/CheckoutsTable.jsx')).toMatch(/hasAdminToken\(\)/);
    const layout = read('components/Layout.jsx');
    const ts = layout.slice(layout.indexOf("name: 'Trust & Safety'"), layout.indexOf("name: 'AI Training Lab'"));
    expect(ts).toContain("{ name: 'Payments Overview', href: '/payments' }");
    expect(ts).toContain("{ name: 'Payment Checkouts', href: '/payments/checkouts' }");
    const app = read('App.jsx');
    expect(app).toContain('<Route path="/payments" element={<PaymentsOverview />} />');
    expect(app).toContain('<Route path="/payments/checkouts" element={<Checkouts />} />');
  });
});
```

- [ ] **Step 2: Run it to verify it fails**

Run: `npx vitest run backend/services/payments/__tests__/ui-payments-format.test.js`
Expected: FAIL (modules missing).

- [ ] **Step 3: Implement**

`src/components/payments/paymentsApi.js`:

```js
// src/components/payments/paymentsApi.js — requests for the Payments pages (checkout data only with the saved admin token).
import { requestJson, hasAdminToken } from '../trust-safety/governance/govApi'

export const PAYMENTS_RISK = '/api/payments/risk'
export const paymentsRequest = (path, opts) => requestJson(PAYMENTS_RISK, path, opts)
export { hasAdminToken }
```

`src/components/payments/paymentsFormat.js`:

```js
// src/components/payments/paymentsFormat.js — pure helpers for the Payments pages (tested from the backend suite).
export { fmtTime, factorsText } from '../ato/atoFormat.js'

export const BAND_CLASS = {
  low: 'bg-emerald-500/15 text-emerald-300',
  grey: 'bg-amber-500/15 text-amber-300',
  high: 'bg-red-500/15 text-red-300',
  critical: 'bg-fuchsia-500/20 text-fuchsia-200'
}
export const BAND_BAR = { low: 'bg-emerald-500/60', grey: 'bg-amber-500/60', high: 'bg-red-500/60', critical: 'bg-fuchsia-500/70' }
export const THREE_DS_LABELS = { not_attempted: 'not attempted', frictionless: 'frictionless', challenge_passed: 'challenge passed', challenge_failed: 'challenge failed', abandoned: 'abandoned' }

export function fmtUsd(n) {
  return Number.isFinite(n) ? n.toLocaleString('en-US', { style: 'currency', currency: 'USD' }) : '—'
}

/** The band most of a histogram bin's scores fall in, by the bounds the API reports; null without bounds. */
export function paymentsBinBand(bin, bounds) {
  if (!bounds || !['greyFrom', 'highFrom', 'criticalFrom'].every(k => Number.isFinite(bounds[k]))) return null
  const mid = (bin.from + bin.to) / 2
  if (mid >= bounds.criticalFrom) return 'critical'
  if (mid >= bounds.highFrom) return 'high'
  return mid >= bounds.greyFrom ? 'grey' : 'low'
}

export function issuerText(issuer) {
  if (!issuer) return 'pending'
  if (issuer.decision === 'not_authorized') return 'not authorized'
  return issuer.decision === 'declined' ? `declined (${issuer.responseCode})` : 'approved'
}

export function shippingText(c) {
  if (c.shipping === 'none') return `${c.billingCountry} (billing address)`
  return c.shipping === 'cross_border' ? `${c.billingCountry} → ${c.shippingCountry} (cross-border)` : `${c.shippingCountry} (other address)`
}

export function checkoutsQuery({ hours, band, limit, offset }) {
  const q = new URLSearchParams({ hours: String(hours) })
  if (band && band !== 'all') q.set('band', band)
  q.set('limit', String(limit))
  q.set('offset', String(offset))
  return `?${q.toString()}`
}
```

`src/components/payments/PaymentsStatusCard.jsx`:

```jsx
// src/components/payments/PaymentsStatusCard.jsx — ingestion status (open, whitelisted counts and codes).
import { useEffect, useState } from 'react'
import { Activity } from 'lucide-react'
import { paymentsRequest } from './paymentsApi'

export default function PaymentsStatusCard() {
  const [status, setStatus] = useState(null)
  const [error, setError] = useState(null)
  useEffect(() => {
    let live = true
    paymentsRequest('/status').then(d => { if (live) setStatus(d.ingestion) }).catch(e => { if (live) setError(e.message) })
    return () => { live = false }
  }, [])
  const s = status
  return (
    <section className="rounded-xl border border-gray-800 bg-gray-900/60 p-4">
      <h2 className="mb-3 flex items-center gap-2 text-sm font-semibold uppercase tracking-wide text-gray-400"><Activity className="h-4 w-4" />Ingestion</h2>
      {error && <p className="text-xs text-red-300">{error}</p>}
      {s && (
        <div className="grid grid-cols-2 gap-3 text-sm sm:grid-cols-4">
          <div className="rounded-lg bg-gray-800/60 p-3"><div className="text-xs text-gray-500">State</div><div className={s.enabled ? 'text-emerald-300' : 'text-amber-300'}>{s.enabled ? 'on' : `off: ${s.reason ?? 'unknown'}`}</div></div>
          <div className="rounded-lg bg-gray-800/60 p-3"><div className="text-xs text-gray-500">Checkouts / issuer results</div><div className="tabular-nums text-white">{s.ingested ?? 0} / {s.issuerIngested ?? 0}</div></div>
          <div className="rounded-lg bg-gray-800/60 p-3"><div className="text-xs text-gray-500">Rejected / failed</div><div className="tabular-nums text-white">{s.rejected ?? 0} / {s.failed ?? 0}</div></div>
          <div className="rounded-lg bg-gray-800/60 p-3"><div className="text-xs text-gray-500">Scoring p50 / p95</div><div className="tabular-nums text-white">{s.latencyMs?.p50 ?? '—'} / {s.latencyMs?.p95 ?? '—'} ms</div></div>
          <p className="col-span-full text-xs text-gray-500">Key id {s.keyId ?? '—'} · ATO linkage unavailable {s.linkageUnavailable ?? 0} · risk events {s.riskEvents ?? 0}{s.riskEventsCapped ? ` (capped ${s.riskEventsCapped})` : ''}</p>
        </div>
      )}
    </section>
  )
}
```

`src/components/payments/PaymentsScoresCard.jsx`:

```jsx
// src/components/payments/PaymentsScoresCard.jsx — score distribution (open counts from /overview, passed in by the page).
import { BarChart3 } from 'lucide-react'
import { BAND_CLASS, BAND_BAR, paymentsBinBand } from './paymentsFormat'

export default function PaymentsScoresCard({ data }) {
  const s = data?.scores
  const max = Math.max(1, ...(s?.histogram || []).map(b => b.count))
  return (
    <section className="rounded-xl border border-gray-800 bg-gray-900/60 p-4">
      <h2 className="mb-3 flex items-center gap-2 text-sm font-semibold uppercase tracking-wide text-gray-400"><BarChart3 className="h-4 w-4" />Checkout scores</h2>
      {!s && <p className="text-sm text-gray-500">Loading…</p>}
      {s && s.scored === 0 && <p className="text-sm text-gray-500">No scored checkouts in this window. Run the simulator (npm run payments:simulate -- --help).</p>}
      {s && s.scored > 0 && (
        <>
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            {['low', 'grey', 'high', 'critical'].map(b => (
              <div key={b} className="rounded-lg bg-gray-800/60 p-3"><div className="text-xs text-gray-500">Band {b}</div><div className={`inline-block rounded px-2 text-lg font-semibold tabular-nums ${BAND_CLASS[b]}`}>{s.bands?.[b] ?? 0}</div></div>
            ))}
          </div>
          <div className="mt-4 flex h-32 items-end gap-1" aria-label="Score histogram">
            {s.histogram.map(b => (
              <div key={b.from} className="flex h-full flex-1 flex-col items-center justify-end gap-1">
                <div className={`w-full rounded-t ${BAND_BAR[paymentsBinBand(b, s.bandBounds)] || 'bg-indigo-500/60'}`} style={{ height: `${Math.round((b.count / max) * 100)}%` }} title={`${b.from}-${b.to}: ${b.count}`} />
                <span className="text-[10px] text-gray-500">{b.from}</span>
              </div>
            ))}
          </div>
          <div className="mt-3 space-y-1 text-xs text-gray-400">
            <p>Weights: {Object.entries(s.weightsVersions).map(([v, n]) => `${v} (${n})`).join(', ') || '—'} · runs in window: {s.runs}</p>
            <p>Scoring latency p50 {s.latencyMs?.p50 ?? '—'} ms, p95 {s.latencyMs?.p95 ?? '—'} ms ({s.latencyMs?.samples ?? 0} samples) · ATO linkage unavailable on {s.inputsUnavailable} checkouts</p>
            <p>Bands come from the versioned weights file{s.bandBounds ? `: grey from ${s.bandBounds.greyFrom}, high from ${s.bandBounds.highFrom}, critical from ${s.bandBounds.criticalFrom}` : ''}. Nothing is challenged or declined in P1.</p>
            {s.truncated && <p className="text-amber-300">Window truncated at 20,000 scores.</p>}
          </div>
        </>
      )}
    </section>
  )
}
```

`src/components/payments/IssuerOutcomesCard.jsx`:

```jsx
// src/components/payments/IssuerOutcomesCard.jsx — issuer decisions, 3-D Secure outcomes and liability shift (open counts).
import { CreditCard } from 'lucide-react'
import { THREE_DS_LABELS, fmtUsd } from './paymentsFormat'

const Tile = ({ label, value }) => <div className="rounded-lg bg-gray-800/60 p-3"><div className="text-xs text-gray-500">{label}</div><div className="text-lg font-semibold tabular-nums text-white">{value}</div></div>

export default function IssuerOutcomesCard({ data }) {
  const c = data?.checkouts
  return (
    <section className="rounded-xl border border-gray-800 bg-gray-900/60 p-4">
      <h2 className="mb-3 flex items-center gap-2 text-sm font-semibold uppercase tracking-wide text-gray-400"><CreditCard className="h-4 w-4" />Issuer and 3-D Secure (simulated)</h2>
      {!c && <p className="text-sm text-gray-500">Loading…</p>}
      {c && (
        <div className="space-y-3">
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <Tile label="Approved" value={c.issuer.approved} />
            <Tile label="Declined" value={c.issuer.declined} />
            <Tile label="Not authorized (3-D Secure)" value={c.issuer.not_authorized} />
            <Tile label="Awaiting issuer" value={c.issuer.pending} />
          </div>
          <table className="w-full text-left text-xs">
            <thead className="text-gray-500"><tr><th className="py-1">3-D Secure outcome</th><th className="text-right">Checkouts</th></tr></thead>
            <tbody>{Object.entries(c.threeDS).map(([k, n]) => <tr key={k} className="border-t border-gray-800 text-gray-300"><td className="py-1">{THREE_DS_LABELS[k] ?? k}</td><td className="text-right tabular-nums">{n}</td></tr>)}</tbody>
          </table>
          <p className="text-xs text-gray-400">Liability shifted to the issuer on {c.liabilityShift.shifted} checkouts ({c.liabilityShift.notShifted} not shifted) · cross-border shipping {c.crossBorder} · volume {fmtUsd(c.amountUsd)}{c.truncated ? ' · window truncated' : ''}</p>
        </div>
      )}
    </section>
  )
}
```

`src/components/payments/CheckoutsTable.jsx`:

```jsx
// src/components/payments/CheckoutsTable.jsx — admin-only, masked checkout list (R8). No request without a saved token.
import { useEffect, useState } from 'react'
import { ListChecks, Lock } from 'lucide-react'
import { paymentsRequest, hasAdminToken } from './paymentsApi'
import { BAND_CLASS, fmtTime, fmtUsd, issuerText, shippingText, checkoutsQuery, factorsText, THREE_DS_LABELS } from './paymentsFormat'

const PAGE = 50
const WINDOWS = [[24, '24 h'], [168, '7 d'], [720, '30 d']]

export default function CheckoutsTable() {
  const [hours, setHours] = useState(24)
  const [band, setBand] = useState('all')
  const [offset, setOffset] = useState(0)
  const [data, setData] = useState(null)
  const [error, setError] = useState(null)
  const allowed = hasAdminToken()
  useEffect(() => {
    if (!allowed) return
    let live = true
    setData(null)
    paymentsRequest(`/checkouts${checkoutsQuery({ hours, band, limit: PAGE, offset })}`, { admin: true }).then(d => { if (live) { setData(d); setError(null) } }).catch(e => { if (live) setError(e.message) })
    return () => { live = false }
  }, [allowed, hours, band, offset])
  if (!allowed) return <section className="rounded-xl border border-gray-800 bg-gray-900/60 p-4 text-sm text-gray-400"><Lock className="mr-2 inline h-4 w-4" />Checkout details need the admin token. Save it in the Trust &amp; Safety Command Center, then reload.</section>
  return (
    <section className="rounded-xl border border-gray-800 bg-gray-900/60 p-4">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <h2 className="flex items-center gap-2 text-sm font-semibold uppercase tracking-wide text-gray-400"><ListChecks className="h-4 w-4" />Checkouts</h2>
        <div className="flex flex-wrap gap-1">
          {WINDOWS.map(([h, label]) => <button key={h} type="button" onClick={() => { setHours(h); setOffset(0) }} className={`rounded-md px-2 py-1 text-xs ${hours === h ? 'bg-indigo-500/30 text-white' : 'text-gray-400 hover:text-white'}`}>{label}</button>)}
          {['all', 'low', 'grey', 'high', 'critical'].map(b => <button key={b} type="button" onClick={() => { setBand(b); setOffset(0) }} className={`rounded-md px-2 py-1 text-xs ${band === b ? 'bg-indigo-500/30 text-white' : 'text-gray-400 hover:text-white'}`}>{b}</button>)}
        </div>
      </div>
      {error && <p className="text-xs text-red-300">{error}</p>}
      {data && data.checkouts.length === 0 && <p className="text-sm text-gray-500">No checkouts in this window.</p>}
      {data && data.checkouts.length > 0 && (
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className="text-gray-500"><tr><th className="py-1">Time</th><th>Checkout</th><th>Merchant</th><th>Buyer</th><th>Card</th><th className="text-right">Amount</th><th>Items</th><th>Shipping</th><th>Network</th><th>Score</th><th>Top factors</th><th>Issuer</th><th>3-D Secure</th><th>Liability</th></tr></thead>
            <tbody>
              {data.checkouts.map(c => (
                <tr key={c.checkoutId} className="border-t border-gray-800 align-top text-gray-300">
                  <td className="py-1 whitespace-nowrap">{fmtTime(c.ts)}</td>
                  <td className="font-mono">{c.checkoutId}</td>
                  <td className="font-mono">{c.merchantId}</td>
                  <td className="font-mono">{c.buyer ?? '—'}{c.accountAgeDays !== null && <span className="text-gray-500"> · {c.accountAgeDays} d</span>}</td>
                  <td>{c.card.brand} {c.card.type} · {c.card.country} · {c.card.last4}</td>
                  <td className="text-right tabular-nums">{fmtUsd(c.amount)}</td>
                  <td>{c.itemCount} × {c.resaleClass}</td>
                  <td>{shippingText(c)}</td>
                  <td>{c.ipCountry ?? '—'} · {c.networkType ?? '—'}</td>
                  <td>{c.score ? <span className={`rounded px-1.5 ${BAND_CLASS[c.score.band] || ''}`}>{c.score.value} {c.score.band}</span> : '—'}</td>
                  <td className="max-w-xs">{c.score ? factorsText(c.score.factors) : '—'}</td>
                  <td>{issuerText(c.issuer)}</td>
                  <td>{c.issuer ? (THREE_DS_LABELS[c.issuer.threeDS] ?? c.issuer.threeDS) : '—'}</td>
                  <td>{c.issuer ? (c.issuer.liabilityShift ? 'issuer' : 'merchant') : '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {data && (
        <div className="mt-3 flex items-center gap-2 text-xs text-gray-400">
          <button type="button" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - PAGE))} className="rounded-md px-2 py-1 hover:text-white disabled:opacity-40">Previous</button>
          <button type="button" disabled={data.checkouts.length < PAGE} onClick={() => setOffset(offset + PAGE)} className="rounded-md px-2 py-1 hover:text-white disabled:opacity-40">Next</button>
          <span>Masked: no card token, fingerprint, BIN or address is ever sent to this page.</span>
        </div>
      )}
    </section>
  )
}
```

`src/pages/payments/PaymentsOverview.jsx`:

```jsx
// src/pages/payments/PaymentsOverview.jsx — Payments Overview (spec §10, P1): open counts only.
import { useEffect, useState } from 'react'
import { CreditCard } from 'lucide-react'
import PaymentsStatusCard from '../../components/payments/PaymentsStatusCard'
import PaymentsScoresCard from '../../components/payments/PaymentsScoresCard'
import IssuerOutcomesCard from '../../components/payments/IssuerOutcomesCard'
import { paymentsRequest } from '../../components/payments/paymentsApi'

const WINDOWS = [[24, '24 h'], [72, '3 d'], [168, '7 d'], [720, '30 d']]

export default function PaymentsOverview() {
  const [hours, setHours] = useState(24)
  const [data, setData] = useState(null)
  const [error, setError] = useState(null)
  useEffect(() => {
    let live = true
    setData(null)
    paymentsRequest(`/overview?hours=${hours}`).then(d => { if (live) { setData(d); setError(null) } }).catch(e => { if (live) setError(e.message) })
    return () => { live = false }
  }, [hours])
  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <CreditCard className="h-7 w-7 text-rose-400" />
          <div>
            <h1 className="text-2xl font-bold text-white">Payments — Overview</h1>
            <p className="text-sm text-gray-400">Every simulated checkout is scored deterministically (low, grey, high, critical). P1 records scores only: nothing is challenged, declined, held or reviewed. No card number exists anywhere; cards are tokens and keyed fingerprints.</p>
          </div>
        </div>
        <div className="flex gap-1">
          {WINDOWS.map(([h, label]) => <button key={h} type="button" onClick={() => setHours(h)} className={`rounded-md px-2 py-1 text-xs ${hours === h ? 'bg-indigo-500/30 text-white' : 'text-gray-400 hover:text-white'}`}>{label}</button>)}
        </div>
      </div>
      {error && <p className="text-sm text-red-300">{error}</p>}
      <PaymentsStatusCard />
      <PaymentsScoresCard data={data} />
      <IssuerOutcomesCard data={data} />
    </div>
  )
}
```

`src/pages/payments/Checkouts.jsx`:

```jsx
// src/pages/payments/Checkouts.jsx — Payment Checkouts (spec §10, P1): admin token, masked.
import { ListChecks } from 'lucide-react'
import CheckoutsTable from '../../components/payments/CheckoutsTable'

export default function Checkouts() {
  return (
    <div className="space-y-6">
      <div className="flex items-center gap-3">
        <ListChecks className="h-7 w-7 text-rose-400" />
        <div>
          <h1 className="text-2xl font-bold text-white">Payment Checkouts</h1>
          <p className="text-sm text-gray-400">Scored checkouts with the issuer's simulated result. Buyer ids are shortened and card details masked; ground truth is never shown here.</p>
        </div>
      </div>
      <CheckoutsTable />
    </div>
  )
}
```

`src/App.jsx`: add `import PaymentsOverview from './pages/payments/PaymentsOverview'` and `import Checkouts from './pages/payments/Checkouts'` after line 16; after line 232 add

```jsx
          <Route path="/payments" element={<PaymentsOverview />} />
          <Route path="/payments/checkouts" element={<Checkouts />} />
```

`src/components/Layout.jsx`: append to the Trust & Safety `children` (after `{ name: 'Governance', href: '/trust-safety/governance' }`, line 149):

```js
        { name: 'Payments Overview', href: '/payments' },
        { name: 'Payment Checkouts', href: '/payments/checkouts' }
```

- [ ] **Step 4: Run the tests and the build**

Run: `npx vitest run backend/services/payments/__tests__/ui-payments-format.test.js` and `npx vite build`.
Expected: PASS; the build succeeds.

- [ ] **Step 5: Commit**

```bash
git add src/components/payments src/pages/payments src/App.jsx src/components/Layout.jsx backend/services/payments/__tests__/ui-payments-format.test.js
git commit -m "feat(payments): Payments Overview and Payment Checkouts pages under Trust & Safety

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 13a (subagent): Live integration test, docs, unit verification

**Files:**
- Create: `backend/services/payments/__tests__/payments-1.integration.js`
- Modify: `package.json` (script `test:integration:payments`), `CLAUDE.md` (new section after the ATO-4 section, before `## Documentation`)

**Interfaces:**
- Consumes: everything above; `snapshotSafety`, `countTables` (`services/ato/__tests__/helpers/stack.js:20-33`); `getEventBus().subscribe('*', fn)` (`gateway/websocket/event-bus.js:76`).
- Produces: the P1 integration file (run by the controller in 13b) and the P1 docs section.

- [ ] **Step 1: The integration test** — `backend/services/payments/__tests__/payments-1.integration.js`:

```js
// backend/services/payments/__tests__/payments-1.integration.js
/**
 * Payments P1 on the production stack: Postgres with migration 026 (and 022 for the ATO linkage source), real Kafka, the
 * gateway STOPPED (own consumer group). One simulator run (60 accounts, 5 existing sellers as merchants, 3 days of history,
 * 30 live minutes, all six patterns; ato_linked_spend only when ATO detection has flagged infrastructure in the last 7 days)
 * under a TEST-ONLY hash key (hashes never collide with live ones) is produced to payments.checkout / payments.issuer and
 * ingested. Asserts: every checkout scored and merged with its issuer result; live p95 < 50 ms; re-delivery deduped; keyed
 * hashes only at rest; risk events high/critical only with the whitelisted payload; open routes carry no ids; the admin
 * route is masked; nothing reached the WebSocket bus; policies / containment / controls and eight production tables
 * unchanged; cleanup to zero rows. Free: no LLM. This file reads ground truth (tests are outside the label wall).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomBytes } from 'crypto';
import express from 'express';
import { initializeDb, getDbOps, getDbBackendType } from '../../../shared/common/database-factory.js';
import { getStreamingBackend, getStreamingBackendType } from '../../../streaming/streaming-factory.js';
import { getEventBus } from '../../../gateway/websocket/event-bus.js';
import { requireSafetyAdminRead } from '../../trust-safety/api/admin-auth.js';
import { createKeyedHasher, KEYED_HASH_RE } from '../../../agents/core/payment-risk/hashing.js';
import { findPanLike } from '../../../agents/core/payment-risk/pan-guard.js';
import { queryAllByRun } from '../../../agents/core/account-security/fields.js';
import { PAYMENTS_TABLES } from '../tables.js';
import { createPaymentsIngestion } from '../ingestion.js';
import { createPaymentsRiskRouter } from '../api.js';
import { CheckoutStore, ScoreStore, CardStore } from '../stores.js';
import { CHECKOUT_TOPIC } from '../constants.js';
import { planRun } from '../simulator/plan.js';
import { selectMerchants, writeRun } from '../simulator/runner.js';
import { resolveAtoLinkedIps } from '../simulator/ato-linkage-source.js';
import { cleanupRun, countRunRows } from '../simulator/cleanup.js';
import { snapshotSafety, countTables, stripProductionEvidence } from '../../ato/__tests__/helpers/stack.js';

const tag = randomBytes(3).toString('hex');
const SEED = parseInt(tag, 16);
const RUN_ID = `PSIM-IT-${tag}`;
const GROUP = `payments-ingestion-it-${tag}`;
const TEST_SECRET = randomBytes(32).toString('hex');
const TOKEN = `it-${randomBytes(8).toString('hex')}`;
const OTHER_TABLES = ['sellers', 'payments', 'buyer_checks', 'transactions', 'cases', 'seller_risk_profiles', 'auth_events', 'ato_actions'];
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const db = () => getDbOps();
const bus = [];
let streaming, ing, plan, before, countsBefore, unsubscribe, server, base;

async function waitReady(ingestion, ms = 45000) {
  const end = Date.now() + ms;
  for (const { group } of ingestion.groups) {
    for (;;) {
      if (Date.now() > end) throw new Error(`consumer group ${GROUP} did not become Stable`);
      const consumer = group._kafkaConsumer;
      if (consumer) { try { const g = await consumer.describeGroup(); if (g?.state === 'Stable' && g.members?.length) break; } catch { /* forming */ } }
      await sleep(500);
    }
  }
  await sleep(2000);
}
const runCheckouts = async () => (await new CheckoutStore({ getDb: getDbOps }).listByRun(RUN_ID)).filter(c => c.ts);

beforeAll(async () => {
  await initializeDb();
  if (getDbBackendType() !== 'postgres') throw new Error('payments-1.integration requires DB_BACKEND=postgres');
  for (const t of Object.keys(PAYMENTS_TABLES)) await db().count(t);   // throws if 026 is missing
  before = await snapshotSafety(db());
  countsBefore = await countTables(db(), OTHER_TABLES);
  streaming = await getStreamingBackend();
  if (getStreamingBackendType() !== 'kafka') throw new Error('payments-1.integration requires STREAMING_BACKEND=kafka with Kafka reachable');
  unsubscribe = getEventBus().subscribe('*', (event) => { bus.push(event); });
  ing = createPaymentsIngestion({ getDb: getDbOps, secret: TEST_SECRET, groupId: GROUP, log: (m) => console.warn(m) });
  await ing.start({ streaming });
  await waitReady(ing);
  const anchorMs = Math.floor(Date.now() / 60000) * 60000;
  const merchants = await selectMerchants({ getDb: getDbOps, count: 5, seed: SEED });
  const atoLinked = await resolveAtoLinkedIps({ getDb: getDbOps, nowMs: anchorMs });
  plan = planRun({ runId: RUN_ID, seed: SEED, hasher: createKeyedHasher(TEST_SECRET), merchants, buyers: 60, anchorMs, minutes: 30, historyDays: 3, atoLinked });
  await writeRun({ plan, getDb: getDbOps, produce: (topic, key, value) => streaming.produce(topic, key, value) });
  const end = Date.now() + 180000;
  while (Date.now() < end) {
    const rows = await runCheckouts();
    if (rows.length >= plan.counts.checkouts && rows.every(r => r.issuer)) break;
    await sleep(2000);
  }
  const app = express();
  app.use('/p', createPaymentsRiskRouter({ getDb: getDbOps, getRuntime: () => ({ ingestionStatus: { enabled: true, reason: null }, ingestion: ing }), adminRead: requireSafetyAdminRead({ getToken: () => TOKEN }) }));
  await new Promise(r => { server = app.listen(0, r); });
  base = `http://127.0.0.1:${server.address().port}`;
}, 300000);

afterAll(async () => {
  await ing?.stop();
  unsubscribe?.();
  server?.close();
});

const get = (path, token) => fetch(`${base}${path}`, { headers: token ? { 'X-Safety-Admin-Token': token } : {} }).then(async r => ({ status: r.status, body: await r.json() }));

describe('Payments P1 on the production stack', () => {
  it('every checkout is scored and merged with its issuer result; live p95 < 50 ms', async () => {
    const rows = await runCheckouts();
    expect(rows.length).toBe(plan.counts.checkouts);
    expect(rows.every(r => r.issuer)).toBe(true);
    expect((await new ScoreStore({ getDb: getDbOps }).listByRun(RUN_ID)).length).toBe(plan.counts.checkouts);
    const s = ing.status();
    console.log(`[payments-1] ingested ${s.ingested}, issuer ${s.issuerIngested}+${s.issuerPending} pending-first, scoring p50 ${s.latencyMs.p50} ms p95 ${s.latencyMs.p95} ms, linkage unavailable ${s.linkageUnavailable}, patterns ${plan.patterns.join(',')}, skipped ${JSON.stringify(plan.skipped)}`);
    expect(s.rejected).toBe(0);
    expect(s.latencyMs.p95).toBeLessThan(50);
  });
  it('re-delivery is deduped', async () => {
    const dupBefore = ing.status().duplicates;
    const replay = plan.events.slice(0, 10);
    for (const e of replay) await streaming.produce(e.topic, e.key, e.value);
    const end = Date.now() + 60000;
    while (ing.status().duplicates < dupBefore + replay.length && Date.now() < end) await sleep(1000);
    expect(ing.status().duplicates).toBeGreaterThanOrEqual(dupBefore + replay.length);
    expect((await runCheckouts()).length).toBe(plan.counts.checkouts);
  });
  it('stores keyed hashes only: no raw IP, device fingerprint or PAN-like value at rest', async () => {
    const rows = [...await runCheckouts(), ...await new ScoreStore({ getDb: getDbOps }).listByRun(RUN_ID), ...await new CardStore({ getDb: getDbOps }).listByRun(RUN_ID)];
    const json = JSON.stringify(rows);
    for (const e of plan.events.filter(x => x.topic === CHECKOUT_TOPIC)) { expect(json).not.toContain(`"${e.value.ip}"`); expect(json).not.toContain(e.value.device.fingerprint); }
    for (const r of rows) expect(findPanLike(r)).toBeNull();
    for (const c of await runCheckouts()) { expect(c.deviceKey).toMatch(KEYED_HASH_RE); expect(c.ipKey).toMatch(KEYED_HASH_RE); }
  });
  it('risk events: high/critical only, whitelisted payload, run-tagged', async () => {
    const events = (await queryAllByRun(getDbOps(), 'risk_events', RUN_ID)).filter(r => r.domain === 'payments');
    const scores = new Map((await new ScoreStore({ getDb: getDbOps }).listByRun(RUN_ID)).map(s => [s.checkoutId, s]));
    for (const r of events) {
      expect(Object.keys(r).sort()).toEqual(['createdAt', 'domain', 'eventId', 'eventType', 'metadata', 'riskScore', 'runId', 'sellerId', 'simulated']);
      expect(['high', 'critical']).toContain(r.metadata.band);
      expect(scores.get(r.metadata.checkoutId)?.band).toBe(r.metadata.band);
      expect(r).toMatchObject({ eventType: 'CHECKOUT_SCORED', simulated: true });
    }
    const highPlus = [...scores.values()].filter(s => s.band === 'high' || s.band === 'critical').length;
    expect(events.length).toBe(highPlus);
    expect(JSON.stringify(events)).not.toMatch(/BYR-|ctok_|cfp_|adr_|dvk_|ipk_/);
  });
  it('open routes carry no ids; the admin route needs the token and is masked', async () => {
    const LEAK = /CHK-|BYR-|ctok_|cfp_|adr_|dvk_|ipk_|dfp_|SLR-|990\d{3}/;
    const overview = await get('/p/overview?hours=720');
    expect(overview.status).toBe(200);
    expect(JSON.stringify(overview.body)).not.toMatch(LEAK);
    expect(JSON.stringify((await get('/p/status')).body)).not.toMatch(LEAK);
    expect(JSON.stringify((await get('/p/status')).body)).not.toContain(TEST_SECRET);
    expect((await get('/p/checkouts')).status).toBe(401);
    const admin = await get('/p/checkouts?hours=720&limit=200', TOKEN);
    expect(admin.status).toBe(200);
    expect(admin.body.data.checkouts.length).toBeGreaterThan(0);
    expect(JSON.stringify(admin.body)).not.toMatch(/ctok_|cfp_|adr_|dvk_|ipk_|dfp_|BYR-[A-P]{10}/);
  });
  it('nothing reached the WebSocket bus', () => {
    const json = JSON.stringify(bus);
    expect(json).not.toMatch(/payments[.:](checkout|issuer|disputes)/);
    expect(json).not.toContain(RUN_ID);
    for (const e of plan.events.slice(0, 200)) { expect(json).not.toContain(e.value.checkoutId); expect(json).not.toContain(e.value.buyerId); }
  });
  it('safety state and production tables unchanged', async () => {
    const now = await snapshotSafety(db());
    expect(stripProductionEvidence(now.policies)).toEqual(stripProductionEvidence(before.policies));   // the stopped gateway runs no demoter; stripped as ATO-4 does
    expect(now.manifests).toBe(before.manifests);
    expect(now.controls).toBe(before.controls);
    expect(await countTables(db(), OTHER_TABLES)).toEqual(countsBefore);
  });
  it('cleanup leaves zero rows of the run (risk events included)', async () => {
    await ing.stop();
    await sleep(1000);
    const deleted = await cleanupRun({ getDb: getDbOps, runId: RUN_ID });
    console.log(`[payments-1] cleanup ${JSON.stringify(deleted)}`);
    expect(Object.values(await countRunRows({ getDb: getDbOps, runId: RUN_ID })).every(n => n === 0)).toBe(true);
  });
});
```

`package.json` — add `"test:integration:payments": "vitest run --config vitest.integration.config.js backend/services/payments",` after `"test:integration:ato"`.

- [ ] **Step 2: Docs** — add to `CLAUDE.md`, after the ATO-4 section and before `## Documentation`, a section `## Payments — checkout identity & signals (P1)` following the ATO sections' structure:
  - Spec / plan / briefs path; scope (scores only; no policy, no action; $0).
  - Card data rules (no PAN; `ctok_` token per card and account; `cfp_` HMAC fingerprint; digit-free keyed hashes `cfp_`/`adr_`/`dvk_`/`ipk_`; addresses hash + country; BIN table synthetic `990001–990024`; last 4 masked; ingestion PAN guard and strict key whitelist; repository no-PAN test).
  - `PAYMENTS_HASH_KEY` (64 hex, required, no fallback; missing → ingestion OFF `hash_key_missing`, CLI refuses; key id in `/status`).
  - Migration 026 (four tables, indexes; without it ingestion OFF `migration_026_missing`, data routes 503).
  - Core `payment-risk` (domain-neutral; allowed imports; `pay-features-v1` 19 features; versioned weights with bands low/grey/high/critical and floors; active weights file and its calibration numbers).
  - Kafka (`payments.checkout`, `payments.issuer`, `payments.disputes` private; group `payments-ingestion`; one serial loop; order-independent merge; idempotency; at-most-once across a crash).
  - ATO linkage (definition, read-only, fail-open; device linkage deferred to P4).
  - `risk_events` (`CHECKOUT_SCORED`, high/critical, merchant subject, 1,000 per hour, `PAYMENTS_RISK_EVENTS`; no risk-profile weight in P1).
  - Simulator (personas and lookalikes, six patterns, mechanism-only issuer, ids, compressed clock, CLI usage `npm run payments:simulate -- --help`, cleanup / status, merchants read-only).
  - Calibration (`npm run payments:calibrate`, seeds 1101–1106 / reference 1201–1206 / held-out 1301–1306, train-side margin 0.5, targets, adoption rule, the numbers from Task 10's report, and its limitations).
  - API (`/api/payments/risk`: open `/status`, `/overview`; admin `/checkouts`; CORS) and UI (`/payments`, `/payments/checkouts` under Trust & Safety).
  - Known limits (at least): simulated data only; friendly fraud undetectable at checkout by construction; billing–shipping distance is country level; ATO linkage by IP only (device in P4) and "ATO case" approximated by a high-band ATO auth event; late issuer events are not yet visible to the next checkout's features live (offline replays are ordered); a single gateway instance (serial loop, in-memory risk-event cap and latency window); cross-partition interleaving can change velocity counts slightly between runs; the overview reads at most 20,000 rows per window (truncated flag); risk events are bounded per hour and can crowd the cross-domain agent's 10,000-row window only up to that cap; the cleanup must run after ingestion went idle; the synthetic BIN table and IP ranges are invented.
  - Tests: unit command; integration (`npm run test:integration:payments`; gateway stopped; migration 026; Kafka).
  - Leave a `**Real results (13b):**` heading with `(to be recorded by the controller)`.

- [ ] **Step 3: Unit verification**

Run:
- the unit command from Global Constraints;
- `npx vite build`;
- the full `npx vitest run`, compared with Task 0's baseline (report only NEW failures);
- `npm run payments:simulate -- --help`;
- `npm run payments:calibrate` (no `--write`): the printed numbers must equal the committed report's.

Expected: all targeted suites green; the full run equals the baseline failures.

- [ ] **Step 4: Commit**

```bash
git add backend/services/payments/__tests__/payments-1.integration.js package.json CLAUDE.md
git commit -m "test(payments): P1 production-stack integration (Kafka ingestion, masking, WS privacy, cleanup) and docs

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 13b (controller only): migration 026, gateway restart, live run, verification, integration, results commit

Paid: **$0** (no LLM path exists in P1).

- [ ] **Step 1: Migration 026**

```bash
cd /Users/ranakhan/ClaudeCodeTest/fraud-detection-dashboard
docker exec -i fraud-detection-dashboard-postgres-1 psql -U fraud_user -d fraud_detection < backend/shared/common/migrations/026-payments-checkout.pg.sql
docker exec -i fraud-detection-dashboard-postgres-1 psql -U fraud_user -d fraud_detection < backend/shared/common/migrations/026-payments-checkout.pg.sql   # idempotent
PSQL="docker exec fraud-detection-dashboard-postgres-1 psql -U fraud_user -d fraud_detection -At"
for t in pay_cards pay_checkouts pay_scores pay_ground_truth; do $PSQL -c "select '$t', count(*) from $t"; done      # all 0
$PSQL -c "select tablename, count(*) from pg_indexes where tablename like 'pay_%' group by 1 order by 1"                 # cards 3, checkouts 9, scores 4, ground truth 2 (incl. pkeys)
```

- [ ] **Step 2: Restart the gateway from the repo root**

Expect in the log: `[payments] ingestion on (Kafka payments.checkout + payments.issuer, group payments-ingestion, key id <8 hex>)` and the unchanged ATO and safety lines (`[safety] Initialized: 30 policies …`).
- `curl -s localhost:3001/api/payments/risk/status | jq '.data.ingestion | {enabled, consuming, keyId}'` → enabled, consuming.
- The three topics exist: `docker exec "$KAFKA" … --list | grep '^payments\.'` → 3 lines.
- Snapshot rule (ruling 22): `$PSQL -c "select policy_id, data::text from safety_policies order by 1" | diff - "$SCRATCH/pay1-policies-before.txt" && echo 'policies byte-identical'`; the same for capability manifests and controls.

- [ ] **Step 3: Live run (kept for the UI)**

```bash
npm run payments:simulate -- --seed 1616 --buyers 150 --merchants 20 --minutes 60 --history-days 14 --wait
```

Record: the summary (checkouts, labels by pattern, skipped), scores by band for benign and each pattern, issuer counts, and from `/status`: ingested, issuer merged / pending-first, rejected (expect 0), duplicates, `latencyMs` p50/p95 (target p95 < 50 ms), `linkageChecked` / `linkageLinked` / `linkageUnavailable`.

```bash
RUN=<runId printed above>
$PSQL -c "select data->>'band', count(*) from pay_scores where data->>'runId'='$RUN' group by 1 order by 1"
$PSQL -c "select data->'issuer'->>'decision', data->'issuer'->>'threeDS', count(*) from pay_checkouts where data->>'runId'='$RUN' and data ? 'ts' group by 1,2 order by 1,2"
$PSQL -c "select data->'metadata'->>'band', count(*) from risk_events where data->>'runId'='$RUN' and data->>'domain'='payments' group by 1"
$PSQL -c "select count(*) from risk_events where data->>'runId'='$RUN' and data->>'domain'='payments' and (data::text ~ 'BYR-|ctok_|cfp_|adr_|dvk_|ipk_')"   # 0
$PSQL -c "select count(*) from pay_checkouts where data->>'runId'='$RUN' and data::text ~ '(dfp_|\"ip\":)'"                                     # 0 (no raw device fingerprint or IP field)
```

- [ ] **Step 4: Routes and privacy**

```bash
curl -s 'localhost:3001/api/payments/risk/overview?hours=720' | grep -cE 'CHK-|BYR-|ctok_|cfp_|adr_|dvk_|ipk_|SLR-'                 # 0
curl -s -o /dev/null -w '%{http_code}\n' 'localhost:3001/api/payments/risk/checkouts'                                                # 401
TOKEN=$(grep '^SAFETY_ADMIN_TOKEN=' .env | cut -d= -f2-)   # never echoed
curl -s -H "X-Safety-Admin-Token: $TOKEN" 'localhost:3001/api/payments/risk/checkouts?hours=720&limit=5' | jq '.data.checkouts[0] | {checkoutId, buyer, card, shipping, score: .score.band, issuer}'
curl -s -H "X-Safety-Admin-Token: $TOKEN" 'localhost:3001/api/payments/risk/checkouts?hours=720&limit=200' | grep -cE 'ctok_|cfp_|adr_|dvk_|ipk_|BYR-[A-P]{10}'   # 0
```

WebSocket: subscribe a client to `*` during a second small run (`npm run payments:simulate -- --seed 1617 --buyers 40 --merchants 5 --minutes 30 --history-days 2 --wait`) and count messages matching `payments\.|CHK-|BYR-|PSIM-|ctok_|cfp_` → 0. Then `npm run payments:simulate -- --cleanup <that runId>` and `--status <that runId>` → all zero.

- [ ] **Step 5: UI** (headless browser; the admin token only in the browser's localStorage as the existing pages use it): `/payments` shows status, four band tiles, the histogram and issuer / 3-D Secure counts; `/payments/checkouts` asks for the token without a request, then lists masked rows; the Trust & Safety sidebar shows both entries. If the Playwright profile is still locked (ATO-4 15b), record it and rely on the build plus the API checks.

- [ ] **Step 6: Integration** — stop the gateway; `npm run test:integration:payments`; report the `[payments-1]` lines; restart the gateway.

- [ ] **Step 7: Snapshots at the end** (ruling 22): policies, manifests and controls byte-identical with Task 0; row counts of the eight listed tables equal Task 0's; `risk_events` grew only by the kept run's payments rows; `safety_audit_log` max seq unchanged.

- [ ] **Step 8: Record results and commit** — fill the "Real results (13b)" block of the P1 section in `CLAUDE.md` (migration, boot line, snapshot verdicts, live run with bands per pattern and benign, latency, issuer / 3-D Secure / liability counts, risk events, linkage counts, routes and privacy checks, WS check, UI, integration, calibration numbers adopted, spend $0):

```bash
git add CLAUDE.md
git commit -m "docs(payments): record P1 real results (migration 026, live run, latency, privacy checks, integration)

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

## Open questions and spec conflicts (recommended rulings)

1. **Risk-profile weight for `payments`** (ruling 12). *Recommended:* none in P1; the rows exist for readers, no composite moves. *Alternative:* add `payments: 0.0x` to both `DOMAIN_WEIGHTS` tables now (an additive key; existing values unchanged), which would let simulated buyer fraud at a merchant raise that seller's live composite before any merchant-level calibration.
2. **ATO linkage definition** (ruling 9). *Recommended:* an IP seen on an ATO auth event with stored band `high` in the previous 7 days. *Alternatives:* ATO `ato_actions` (no IP on the record; would need a join through `auth_events`), `account_security` cases (none exist while every ATO policy is shadow), or `ato_campaigns` infrastructure (keyed with `ATO_INFRA_HASH_KEY`; payments would have to share that secret).
3. **Where raw IPs live** (ruling 4). *Recommended:* raw IP and device fingerprint on the private topics, keyed at ingestion (ATO precedent). *Alternative:* key them in the simulator; Kafka would then carry no raw IP at all, but the IP linkage to ATO (whose `auth_events` hold raw IPs) would become impossible.
4. **`payments.disputes` now** (ruling 6). Registered as private in P1 (fail-safe); the alternative is to add it in P3.
5. **Billing–shipping distance** (ruling 8): country level only, because addresses are keyed hashes. The alternative (storing coarse coordinates per address) would add location data that R2 does not allow.
6. **`risk_events` subject** (ruling 12): the merchant's seller id (all readers key by `sellerId`). The alternative (a buyer-keyed row) has no reader today.
7. **Status whitelist copy** (ruling 17): one payments copy because ATO's is module-private and ATO code is frozen. The alternative is a later shared extraction into a neutral module (touches ATO).

## Self-review (writing-plans checklist)

**Spec coverage:**

| Spec / brief item | Task |
|---|---|
| §1 every checkout scored; p95 < 50 ms | 2 (unit benchmark), 6, 13a (live assertion), 13b |
| §1 non-goal: no PAN of any kind | 1 (guard, repo scan), 3–4 (schema, digit-free ids), 6 (ingestion rejects), 8 (simulator), 13a/b (at rest) |
| §2 P1 row: migrations, key, simulator + issuer, Kafka ingestion, core features + deterministic scorer, two pages, $0 | 1–12, ruling 21 |
| §3 layout: core `payment-risk`, `services/payments`, `evaluation/payments`, UI dirs | File Structure; 1–12 |
| §4 P1 tables, `runId` + `simulated`, idempotent migration, init block, boot without migration, cleanup | 3, 7, 9, 11, 13 |
| §4 card / identity data rules | rulings 3–5; 1, 4, 6, 11, 12 |
| §4 Kafka topics | ruling 6; 4, 6, 7 |
| §5 actors, lookalikes, six patterns, issuer simulator, label wall | rulings 13–15; 8, 9 |
| §6 features list, score, bands, versioned weights calibrated on calibration seeds | rulings 8, 10, 16; 2, 10 |
| §9 `checkout_scored` high/critical, no identity data | ruling 12; 6 |
| §10 Overview (open, counts), Checkouts (admin, masked), sidebar, no WS event | rulings 17, 19; 11, 12 |
| §11 unit (no PAN, label wall, failure isolation, boot without migration), adversarial identity paths, integration, live | every task; 13a, 13b |
| §12 global constraints | Global Constraints |
| R1 no policy / mode change | Global Constraints; 13a snapshot test; 13b snapshot rule |
| R2 key required, fail-closed, gateway boots; Luhn grep test | rulings 3–4; 1, 4, 7, 9 |
| R3 domain-neutral core, single features file, versioned weights, four bands, p95 | ruling 2; 1, 2 |
| R4 seeded, compressed clock, run tags, off by default, cleanup; lookalikes; six patterns; ATO linkage without ATO code or ground truth; issuer; label wall extended | rulings 9, 13–15; 8, 9 |
| R5 topics registered like `auth.events`; idempotent; failure-soft | ruling 6; 4, 6, 7 |
| R6 one migration 026; `risk_events` domain `payments`; weight decision | rulings 7, 12; 3, 6 |
| R7 calibration seeds named, held-out distinct, precision / recall / false-decline per pattern, no tuning on held-out | ruling 16; 10 |
| R8 UI rules | ruling 19; 12 |
| R9 $0; subagents offline | Global Constraints |
| R10 Task 0; serial implementers; file:line; ≤ 16 tasks | Task 0; ruling 1 |
| Lessons: open-route / WS / Kafka / log leaks | whitelists (11), masks (11), private topics (4), log lines code-only (6, 7), WS check (13a/b) |
| Lessons: failure isolation, boot without migration | 7 (boot test), 11 (503 vs `/status`), 5 (linkage fail-open) |
| Lessons: vacuous tests | non-vacuity checks in 1 (scanner self-tests), 2 (bands reached), 8 (every pattern labelled), 10 (patterns and personas present), 13a (counts > 0) |
| Lessons: duplicated helpers | ruling 18 (imports, not copies); the one stated exception (ruling 17) |
| Lessons: interfaces drifting from real code | Task 0 list with file:line; every Interfaces block names the producing task |
| Lessons: label leakage through ids / vocabulary | ruling 13; leakage and vocabulary tests in 8 |
| Lessons: insertion-order reads | every limited read bounds `ts` (5); exhaustive run reads (9) |
| Lessons: fail-closed vs fail-open explicit | key missing → closed (4, 7); linkage → open (5, 9); history reads → fail the ingest (2, 6) |
| Lessons: adversarial money / identity tests | PAN in any field, unknown fields, foreign issuer events, wrong run, amount bounds (4, 6); masked admin and open routes (11) |
| Lessons: simulator without lookalikes overstates precision | ruling 13; per-persona benign rates in the calibration report (10) |

**Placeholder scan:** numbers that only a run can produce (calibration metrics, live latency, live band counts) are recorded by the implementer of Task 10 and by the controller in 13b; every code step carries its code. The adoption of `pay-weights-v1` is conditional by design (ruling 16), with both branches spelled out.

**Type and name consistency:**
- The normalized event (`accountId`, `card.{token,fingerprint,bin,last4}`, `network`, `billing`, `shipping`, `amount` number, `items`) is produced by `normalizeCheckoutEvent` (4), enriched with `cardInfo`, `deviceKey`, `ipKey` by ingestion (6), and read by `features.js` / `context.js` (2).
- History rows `{ ts, checkoutId, accountId, cardFingerprint, deviceKey, ipKey, bin, shippingHash, amount, issuer }` come from `CheckoutHistory` (5) mapping the stored row of `toStoredCheckout` (6); the test double (2) has the same shape.
- `issuer` is stored flat `{ eventId, ts, decision, responseCode, threeDS, liabilityShift }` (6) and read by features (2), overview (11), the report (9) and the admin view (11).
- `scoreCheckout` (2) is called by `createPaymentsScorer` (5) and `createCapturingScorer` (10) with `(event, history, transient)`.
- `PRIOR_FIELDS` (5) matches the migration's indexes (3) and `HISTORY_KEYS` (2).
- `PATTERNS` (8) is used by plan (8), CLI (9), calibration (10) and the label wall tests; `RUN_TABLES` (9) by the CLI and integration (13a).
- `INGESTION_STATUS_KEYS` (11) covers every key `PaymentsIngestion.status()` (6) and `AtoLinkage.status()` (5) return.
