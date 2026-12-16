# Payments Risk — Card Fraud, Disputes, Losses — Design

**Date:** 2026-12-16
**Status:** Approved in brainstorming (sections 1–6), pending spec review
**Branches:** `feature/payments-1` … `feature/payments-4` (one per phase, each merged on the user's decision)
**Program context:** Third of three deep sub-projects:
1. AI Trust & Safety — `docs/superpowers/specs/2026-12-05-ai-trust-safety-design.md` (phases a–e, merged)
2. ATO — `docs/superpowers/specs/2026-12-12-ato-design.md` (ATO-1 … ATO-4, merged)
3. **Payments Risk** (this spec, phases P1 … P4; consumes ATO's `funds_lost` signal)

---

## 1. Goals

Protect the marketplace against **buyer card-not-present fraud** and manage the **chargeback lifecycle and its losses**:

| Stage | Question it answers |
|---|---|
| **Detection** | Is this checkout a stolen card, a card-testing probe, a BIN attack, a reshipping ring or a legitimate buyer? |
| **Prevention** | Which reversible checkout friction (3-D Secure challenge, decline, velocity hold, manual review) stops the fraud, and what does it cost legitimate buyers? |
| **Disputes** | When a chargeback arrives, can an analyst answer it before its deadline with evidence the platform actually holds? |
| **Losses** | What did fraud cost, by pattern, across chargebacks, write-offs and ATO funds lost? |

There is no real payment processor. Payments Risk protects a **simulated, production-shaped checkout and issuer layer**: real tables, real Kafka topics, real services and the real ledger, fed by a seeded simulator of buyers, cards, checkouts, issuer responses and later chargebacks with ground-truth labels. Offline, reproducible, $0 by default.

### Success criteria
- Every checkout is scored; the deterministic scorer's p95 is < 50 ms.
- The checkout actions are policies in the existing policy registry, start in `shadow`, and are promoted only by the user. Refunds, write-offs and representment submission are never automatic.
- Every would-have action records who would carry the loss under the 3-D Secure liability shift, so policy evaluation prices friction against fraud avoided.
- A chargeback opens a dispute case with its reason code and deadline; an analyst approves, edits or declines an agent-drafted representment in which every claim cites a stored field; win/loss outcomes become labels.
- Lost and accepted chargebacks and write-offs post balanced journal entries through the existing ledger; ATO `funds_lost` appears in the same loss view (read-only).
- A trained model and attack-pattern detection are measured on held-out seeds and whole held-out campaigns, with an honest benchmark (detection by pattern, fraud dollars blocked, 3-D Secure challenges per 1,000 legitimate checkouts, false declines, chargeback rate, dispute win rate).

### Non-goals
- A real processor, gateway, issuer or card network; real card numbers of any kind (including synthetic Luhn-valid PANs).
- Seller-side fraud (covered by ATO and existing agents) and refund/return abuse beyond the "credit not processed" reason code.
- Automatic refunds, write-offs or representment submission.
- Modifying ATO code (Payments only reads ATO's `risk_events`).

---

## 2. Phases

| Phase | Delivers | Paid budget |
|---|---|---|
| **P1 Checkout identity & signals** | Migrations (checkout, card, score tables); `PAYMENTS_HASH_KEY`; simulator (buyers, card tokens, devices, IPs, addresses, benign lookalikes, attack patterns) and issuer simulator (auth/decline codes, 3-D Secure outcomes, liability shift); Kafka ingestion; core `payment-risk` features and deterministic scorer; Payments Overview and Checkouts pages | $0 |
| **P2 Prevention** | `PAYMENTS_PACK` (TS-PAY-3DS, TS-PAY-DECLINE, TS-PAY-VELOCITY-HOLD, TS-PAY-REVIEW, all `shadow`); executor with mode semantics and liability-shift pricing; grey-zone agent via adapter around `payment-risk-agent`; prevention evaluation; actions on the Overview | ≤ $2 (controller-only, capped) |
| **P3 Disputes & losses** | Delayed chargebacks with reason codes and deadlines; dispute state machine and deadline scheduler; case-queue integration; representment drafter with cited-field check; analyst approval via per-reviewer tokens; simulated issuer decision; ledger postings; ATO `funds_lost` loss reader; Disputes and Losses pages | ≤ $2 (controller-only, capped) |
| **P4 Intelligence** | `pay-risk-v1` model (scikit-learn → ONNX → Triton), shadow; TS-PAY-MODEL; Redis card-testing/BIN counters and Neo4j ring graph; campaign boost capped at grey; isolated benchmark; fairness, coverage and cards; Campaigns and Benchmark pages | ≤ $2 (controller-only, capped) |

Total paid ≤ $6. Each phase gets its own implementation plan, task-by-task subagent build with reviews, a final whole-branch review, controller-run live verification with real numbers recorded in CLAUDE.md, and a merge decision by the user.

---

## 3. Architecture

Payments Risk is a new domain module on the existing safety core (approach A, mirroring ATO). Shared pieces already proven by ATO are reused as they are; ATO is not refactored.

```
simulator ──► Kafka payments.checkout ──► ingestion ──► pay_checkouts ──► scorer ──► pay_scores
     │                                                                        │
     ├──► issuer simulator ──► Kafka payments.issuer (auth, 3-D Secure)       ▼
     │                                                          executor (PAYMENTS_PACK, shadow) ──► pay_actions
     └──► (delayed) Kafka payments.disputes ──► dispute service ──► case queue ──► representment drafter
                                                     │                                  │ analyst approval
                                                     ▼                                  ▼
                                              loss service ──► ledger journal ◄── issuer decision (won/lost)
                                                     ▲
                                  ATO risk_events (domain ato, kind funds_lost; read-only)
```

| Location | Contents |
|---|---|
| `backend/agents/core/payment-risk/` | Domain-neutral: `features.json`, `features.js`, scorer, bands, versioned weights file, velocity-counter interface, dispute state machine with deadlines. Never contains the words "buyer", "seller" or "marketplace"; never imports `services/`, `evaluation/` or the gateway. |
| `backend/services/payments/` | Ingestion, executor, `policies/payments-pack.js`, dispute service, representment drafter, loss service and ledger adapter, agent adapter, simulator (with ground-truth store), API, Overview (TTL cache, status whitelist), boot, cleanup. |
| `backend/evaluation/payments/` | Replay, calibration, prevention evaluation, training-data export, benchmark (P4). |
| `backend/ml-training/payments/` | Python trainer (P4); may read labels. |
| `src/pages/payments/`, `src/components/payments/` | UI (§10). |

**Reused unchanged:** policy registry and pack bootstrap (shadow, kill switch, fail-closed controls); audit log and `notifyAudit`; case queue; per-reviewer tokens; Triton client pattern; Redis/Neo4j campaign pattern with HMAC keys; benchmark harness and `capLlmClient`; governance cards, fairness and coverage.

**Existing code touched:** `payment-risk-agent.js` is wrapped, not rewritten — the adapter supplies bounded, database-factory reads instead of its 10,000-row scans. `financial-platform/services/ledger.js` is called through its existing API (accounts `SUSPENSE`, `SELLER_RESERVE`); any missing account (e.g. a chargeback-loss expense account) is added additively.

---

## 4. Data model (P1–P4, migrations 026 onward)

Every table carries `runId` and `simulated`; migrations are idempotent, have an `init-postgres` block, and the gateway boots and runs (failure-isolated) when a migration is not applied. Cleanup removes a run's rows by `runId`.

| Table | Phase | Holds |
|---|---|---|
| `pay_cards` | P1 | `ctok_` token, HMAC fingerprint, BIN (6), last 4, brand, type (incl. prepaid), issuing country |
| `pay_checkouts` | P1 | Checkout event, buyer/merchant ids, card token, device/IP, billing/shipping hashes + countries, amount, items' resale class, issuer response code, 3-D Secure outcome, liability-shift flag |
| `pay_scores` | P1 | Deterministic score/band/reasons (versioned); model score (P4) and agent score (P2) beside it, each versioned |
| `pay_actions` | P2 | Executed and would-have actions per policy, mode at decision time, liability carrier, amount at risk |
| `pay_disputes` | P3 | Network, reason code, amount, opened/due timestamps, state, outcome |
| `pay_dispute_evidence` | P3 | Draft packet, cited fields, reviewer decisions, submission, issuer decision |
| `pay_losses` | P3 | One row per lost/accepted chargeback, write-off or ATO `funds_lost`: amount, source, attribution, journal entry ids |
| `pay_campaigns` | P4 | Detected campaigns (own id prefix), members, hashed infrastructure, status |
| `pay_ground_truth` | P1 | Simulator labels; readable only by simulator, evaluation and trainer |

**Card and identity data:**
- No PAN is ever generated or stored. A card is a `ctok_` token plus an HMAC fingerprint keyed by `PAYMENTS_HASH_KEY` (`.env`, 64 hex, required, no fallback, never printed).
- BINs come from a fixed synthetic BIN table; last 4 is displayed masked.
- Billing and shipping addresses are stored as HMAC hashes plus country only.
- No card, address or buyer identity data on open routes, Kafka logs, the WebSocket or application logs.

**Kafka topics:** `payments.checkout`, `payments.issuer`, `payments.disputes`.

---

## 5. Simulator (P1; disputes added in P3)

Seeded, reproducible, on a compressed simulated clock so a chargeback weeks after purchase arrives in minutes. Off by default; started per run with a `runId`.

- **Actors:** buyers (persona, country, account age, history), cards (tokens), devices, IPs, shipping addresses; existing marketplace sellers act as merchants.
- **Benign traffic with lookalikes:** travellers, gifts shipped elsewhere, legitimate bulk and digital-goods buyers, shared household cards.
- **Attack patterns:** card testing (small-auth bursts across many cards from one device/IP); BIN attack (enumeration within a BIN); stolen card (new account, billing/shipping mismatch, high-value resellable items); reshipping ring (shared drop addresses across buyers); friendly fraud (genuine purchase later disputed as not recognised); ATO-linked spend (buyers sharing infrastructure with ATO cases).
- **Issuer simulator:** approve/decline with codes; 3-D Secure frictionless / challenge passed / failed / abandoned; liability shift; later chargebacks with reason codes and deadlines, at pattern-dependent rates (friendly fraud and stolen cards dispute; card-testing probes mostly decline).
- **Label wall:** ground truth goes only to `pay_ground_truth`; ids and vocabulary never encode the pattern. A label-wall test asserts detection code never reads it.

---

## 6. Detection and prevention (P1 scoring, P2 actions and agent)

**Deterministic scorer** (core): `features.json` vector → score 0–100 → band (`low`, `grey`, `high`, `critical`). Features: card/BIN/device/IP velocity; cards per device or IP and devices per card; billing–shipping mismatch and distance; account age and history; prepaid; BIN country vs IP country; amount vs buyer baseline; item resale class; issuer decline-code mix; prior 3-D Secure outcomes; ATO linkage (shared device/IP with an ATO case). Weights and thresholds live in a versioned file calibrated on calibration seeds only; held-out seeds are separate and named.

**`PAYMENTS_PACK`** (registered through the existing pack bootstrap; all created in `shadow`; total policies 30 → 34 in P2, 35 with TS-PAY-MODEL in P4):

| Policy | Action |
|---|---|
| TS-PAY-3DS | Require a 3-D Secure challenge (grey band) |
| TS-PAY-DECLINE | Decline (critical band) |
| TS-PAY-VELOCITY-HOLD | Time-boxed hold on a card, device or BIN |
| TS-PAY-REVIEW | Send the order to manual review before fulfilment |
| TS-PAY-MODEL (P4) | Raise-only model score blend |

In `shadow` the executor writes only would-have records. Kill switch, null or unreadable controls force `shadow`. Only the user promotes. Each record carries the liability carrier and amount at risk.

**Grey-zone agent** (P2): the existing `payment-risk-agent` behind an adapter, invoked only for grey-band checkouts; real LLM, paid, capped; raise-only; private scope; code-only fail-open (deterministic score stands); bounded reads through the database factory.

---

## 7. Disputes, representment and losses (P3)

- **Lifecycle** (core state machine): `opened → evidence_due → submitted → won | lost`, plus `accepted` (decline to fight). A deadline scheduler escalates cases near their due date; a missed deadline records `lost`. Dispute cases appear in the existing case queue.
- **Representment drafter:** builds a reason-code-specific packet from stored data only — 3-D Secure result, AVS/CVV match, delivery proof, device continuity, prior undisputed orders. Schema check plus a "no invented facts" check: every claim must cite a stored field, or the draft is rejected. Real LLM, paid, capped; failure leaves the case for a manual packet.
- **Approval:** an analyst approves, edits or declines through per-reviewer tokens; submission is always analyst-initiated. The simulated issuer decides win/loss from evidence strength plus a seeded random factor; the outcome becomes a training label.
- **Losses:** dispute opened → amount to `SUSPENSE`; won → reversal; lost or accepted → loss posting; write-offs and refunds are analyst-only. Every posting is a balanced journal entry through the existing ledger, idempotent per dispute and state. A read-only loss reader ingests ATO `risk_events` (domain `ato`, kind `funds_lost`), giving one loss view with attribution by pattern and source.

---

## 8. Intelligence (P4)

- **Model `pay-risk-v1`:** HistGradientBoosting → ONNX (skl2onnx, target opset 17, zipmap off) → Triton (`TRITON_URL`, port 8010), shadow. Training data from an offline export of simulator replays (never live tables); Node↔Python feature parity test; whole campaigns held out; leave-one-pattern-out AUC per pattern; labels from ground truth plus dispute outcomes; MLflow via REST. Raise-only blend; fail-open with code-only reason; PSI drift per feature on an admin route.
- **Attack patterns:** Redis counters (HMAC-hashed keys, TTL, bounded, failure-soft) for card testing and BIN attacks across cards per device, IP and BIN; Neo4j graph of buyer–card fingerprint–device–IP–shipping hash (hashed ids only, idempotent MERGE, bounded batches) for reshipping rings. Campaign boost capped at the grey band, measured on benign lookalikes on held-out seeds (ATO's campaign precision was ~52%; report it honestly).
- **Benchmark:** fresh seeded episode in an isolated namespace (never live tables), frozen configuration; configurations rules / rules + model / rules + agent / all. Metrics: detection by pattern; fraud dollars blocked; 3-D Secure challenges per 1,000 legitimate checkouts; false declines; chargeback rate (with network monitoring thresholds marked `unverified`); dispute win rate. Paid configurations controller-only, hard cap $1.00 per run via `capLlmClient`; a cap breach stops the run and writes no report.
- **Governance:** fairness adds decline and 3-D Secure rates by country, card type and account-age band (ATO's bucketing and minimum-cell rules); coverage maps to PCI DSS and network rules with every identifier verified against a repo source or marked `unverified`; model and policy cards from the pack.

---

## 9. Signals consumed and emitted

- **Consumed:** ATO `risk_events` (domain `ato`, kind `funds_lost`) — read-only, for the loss view; ATO case infrastructure (device/IP) for the linkage feature, through hashed keys.
- **Emitted:** `risk_events` with domain `payments` (kinds: `checkout_scored` high/critical only, `dispute_lost`, `loss_posted`) for the risk profile; no identity data in payloads.

---

## 10. UI

Sidebar group "Trust & Safety" gains **Payments**: Overview (open, counts only), Checkouts (admin, masked), Disputes queue and representment editor (admin), Losses (admin), Campaigns (P4, admin), Benchmark (P4). Dark Tailwind, `lucide-react`, React children only, existing token helpers, no new WebSocket event, no card, address or identity data on open routes.

---

## 11. Testing and rollout

- **Unit (offline, stubs):** feature maths; score versioning; mode semantics (shadow, kill switch, fail-closed controls); dispute state machine and deadlines; representment cited-field check; ledger postings balanced and idempotent; write-off analyst-only; token/fingerprint handling (no PAN anywhere); label wall; Node↔Python parity; failure isolation and boot-without-migration.
- **Adversarial:** money paths (double posting, posting after reversal, negative/over-amount, forged reviewer) and identity paths (leaks via open routes, logs, Kafka, WebSocket).
- **Integration per phase (production stack):** Postgres, Kafka, Redis, Neo4j, Triton, real LLM for agent paths; asserts no policy, containment or control change; no live-table change for the benchmark; runs cleaned up by `runId`.
- **Live verification per phase** by the controller; real numbers in CLAUDE.md.
- **Rollout:** simulator off by default; every Payments policy starts in `shadow`; only the user promotes.

---

## 12. Global constraints (all phases)

- Production stack only (Postgres via the database factory, awaited `db_ops`; Kafka; Redis); never SQLite, in-memory or `USE_LLM=false`; respect `.env`.
- Real LLM calls; paid runs controller-only with hard caps; subagents never run paid, Docker, migration, gateway, real-model, real-Kafka or integration commands.
- No policy, containment or control mode changes by any task or the controller; no `/mode`, `/rollback`, `PATCH`/`POST /policies`, `POST /auto-demotion/run`; never `npm run eval:safety`.
- `backend/agents/core/payment-risk/` never imports `services/`, `evaluation/` or the gateway, and never names buyers, sellers or the marketplace; `agents/core/safety/` never imports `services/` or `evaluation/`. ATO code is not modified.
- Secrets and tokens never printed; `.env` checked with `grep -q` only; `PAYMENTS_HASH_KEY` required with no fallback.
- ES modules; node and the gateway run from the repo root.
- No Docker changes beyond the 16 running services without asking.
- Ground truth never visible to detection code (label wall).
- Implementers run strictly one at a time; never `git add -f` under `.superpowers/`.
- Commits end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`; merges and pushes only on the user's explicit choice.

---

## 13. Decisions made in brainstorming

1. Scope: buyer card-not-present fraud plus the chargeback/dispute lifecycle and losses, building on `payment-risk-agent`.
2. Source: simulated, production-shaped checkout and issuer layer with ground truth; offline, reproducible, $0 by default.
3. Disputes: full lifecycle with agent-drafted representment, always analyst-approved; outcomes feed back as labels.
4. Autonomy: graduated, shadow-first; refunds, write-offs and representment submission are analyst-only.
5. Detection: deterministic scoring, trained model, attack-pattern detection and grey-zone agent — all in scope.
6. ATO linkage: one loss record across chargebacks, write-offs and ATO `funds_lost` (read-only).
7. Architecture: new domain module on the safety core (approach A), four phases; shared pieces reused, ATO not refactored.
8. Card data: tokens plus HMAC fingerprints only; no PAN of any kind.
