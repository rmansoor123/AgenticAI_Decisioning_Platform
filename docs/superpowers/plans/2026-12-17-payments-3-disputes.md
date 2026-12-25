# Payments P3 — Disputes & Losses (Delayed Chargebacks, Dispute State Machine and Deadline Scheduler, Disputes in the Case Queue, Cited-Field Representment Drafter, Analyst Approval via Per-Reviewer Tokens, Simulated Issuer Decision, Balanced Ledger Postings, ATO `funds_lost` Loss Reader, Disputes and Losses Pages) — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A simulated chargeback arrives days (compressed to minutes) after its checkout with a network reason code and a response deadline, opens a dispute case in the existing case queue and moves its amount to `SUSPENSE` through the existing ledger; a deterministic evidence builder gathers stored facts and a reason-code-specific manual packet, an optional capped LLM drafter proposes a packet in which every claim must cite a stored fact or the draft is rejected; an analyst approves, edits or declines the packet and submits it (or accepts the chargeback) with a per-reviewer token; a seeded simulated issuer decides win or loss from the cited evidence; won disputes reverse the `SUSPENSE` posting, lost or accepted ones post a balanced loss, missed deadlines lose automatically; analyst-only write-offs and refunds post losses; ATO `funds_lost` is mirrored read-only into one loss view with attribution; outcomes are stored as training labels. Nothing is automatic that moves money on an analyst's behalf, and no policy, containment or control mode changes.

**Architecture:**
- `backend/agents/core/payment-risk/` (domain-neutral, pure): `disputes.js` (states, transitions with their only allowed actor, deadlines on a per-dispute day length, reason-table validation), `dispute-event.js` (strict `payments.disputes` event normalizer), `representment.js` (fact kinds, reason-category templates, deterministic manual packet, the schema + cited-field "no invented facts" check, evidence strength).
- `backend/services/payments/disputes/`: `reasons.js` (+ `config/dispute-reasons-v1.json`), `ids.js`, `ledger-adapter.js` (`PaymentsLedger`: idempotent, balanced postings through `financial-platform/services/ledger.js`), `stores.js`, `losses.js` (`LossService`: chargeback losses, analyst write-offs and refunds), `risk-events.js` (`DISPUTE_LOST`, `LOSS_POSTED`), `ato-loss-reader.js` (read-only mirror of ATO `FUNDS_LOST`), `loss-summary.js`, `case-sync.js`, `dispute-service.js` (`DisputeService`: intake, transitions, postings, follow-ups, deadline sweep, analyst actions, draft application), `evidence.js` (+ `evidence-config.js`, `config/dispute-evidence-v1.json`), `drafter-prompt.js`, `drafter-client.js`, `drafter.js` (`RepresentmentDrafter`, capped, off by default), `dispute-ingestion.js` (Kafka `payments.disputes`), `boot.js`, `views.js`, `overview.js`, `api.js` (admin disputes and losses routers).
- `backend/services/payments/simulator/`: `disputes.js` (delayed chargebacks planned per pattern), `dispute-writer.js` (compressed-clock producer), `issuer-decision.js` (seeded simulated issuer, injected by the gateway).
- Existing code touched additively: `financial-platform/services/ledger.js` (one account, four transaction types, two exports), `financial-platform/api/financial-routes.js` (admin token on the four ledger mutation routes), `case-queue/index.js` (gated `payments_dispute` cases), `agents/core/safety/governance/audit-log.js` (five `payments.*` audit types), `services/payments/{tables,constants,boot,status-view,api}.js`, `simulator/{plan,plan-builder,cleanup,cli}.js`, `gateway/server.js`.
- Migration 028 (`028-payments-disputes`): `pay_disputes`, `pay_dispute_evidence`, `pay_losses`, and the ledger's own `financial_ledger` table (never created by any migration before).
- `backend/evaluation/payments/`: `dispute-eval.js`, `dispute-eval-cli.js`, `memory-ledger.js`; seeds gain the fresh held-out set **1601–1606** (write-once report).
- UI: `/payments/disputes` (Disputes queue + representment editor, admin + reviewer token), `/payments/losses` (Losses, admin + reviewer token for write-off/refund), a disputes card on the Payments Overview (open, counts only).

**Tech Stack:** Node.js ES modules, Express, PostgreSQL 16 via `db_ops` (database factory), KafkaJS through the existing streaming factory, the existing `FinancialLedger`, case queue, `ReviewerStore` / `requireReviewer`, audit log / `notifyAudit`, `SafetyBudget` / `SafetyRateLimiter`, cost tracker and `LLMClient`; vitest 4; React 19 + Tailwind + lucide-react. No new dependency, no Docker change, no Python.

**Spec:** `docs/superpowers/specs/2026-12-16-payments-risk-design.md`. P3 scope:
- §1 success criteria: "A chargeback opens a dispute case with its reason code and deadline; an analyst approves, edits or declines an agent-drafted representment in which every claim cites a stored field; win/loss outcomes become labels." "Lost and accepted chargebacks and write-offs post balanced journal entries through the existing ledger; ATO `funds_lost` appears in the same loss view (read-only)." "Refunds, write-offs and representment submission are never automatic."
- §2 row P3 (paid ≤ $2, controller-only, capped); §3 (`financial-platform/services/ledger.js` called through its existing API, accounts `SUSPENSE`, `SELLER_RESERVE`; a missing account added additively); §4 tables `pay_disputes`, `pay_dispute_evidence`, `pay_losses`; §5 simulator disputes; §7 (lifecycle, drafter, approval, losses); §9 signals (`dispute_lost`, `loss_posted` emitted; ATO `funds_lost` consumed read-only); §10 Disputes queue + representment editor, Losses page (admin); §11 unit, adversarial money paths, integration, live; §12 global constraints.
- Not in P3: the model, Redis/Neo4j campaigns, the benchmark and `TS-PAY-MODEL` (P4).

Prior plans whose structure is mirrored: `docs/superpowers/plans/2026-12-16-payments-2-prevention.md` (Global Constraints, Task 0, capped paid component, write-once held-out report, 12a/12b split) and `docs/superpowers/plans/2026-12-13-ato-3-recovery-notifications.md` (analyst-only money moves behind admin token + per-reviewer token, case-queue integration, simulated verifier injected by the gateway). P1/P2 lessons come from the CLAUDE.md sections "Payments — checkout identity & signals (P1)" and "Payments — prevention (P2)".

**Coverage of the spec:**

| Spec item | Task |
|---|---|
| §4 `pay_disputes`, `pay_dispute_evidence`, `pay_losses` (runId, simulated, idempotent migration, init block, boot without it, cleanup by runId) | 1, 10 |
| §5 delayed chargebacks with reason codes and deadlines, pattern-dependent rates, label wall | 2, 3 |
| §7 lifecycle `opened → evidence_due → submitted → won \| lost` + `accepted`; deadline scheduler (escalate near due, missed → lost) | 2, 6 |
| §7 dispute cases in the existing case queue | 6 |
| §7 representment drafter: stored data only, reason-code-specific, schema + cited-field check, real LLM paid capped, failure → manual packet | 7, 8, 14b |
| §7 analyst approve / edit / decline via per-reviewer tokens; submission analyst-initiated | 9, 11 |
| §7 simulated issuer decision (evidence strength + seeded random); outcome becomes a training label | 6, 9 |
| §7 / §1 ledger postings: opened → `SUSPENSE`, won → reversal, lost / accepted → loss; balanced; idempotent per dispute and state; write-offs and refunds analyst-only | 4, 5, 6, 9 |
| §7 / §9 ATO `funds_lost` read-only loss reader; one loss view with attribution by pattern and source | 5, 11, 12 |
| §9 `risk_events` `dispute_lost`, `loss_posted` (no identity data) | 5, 6 |
| §10 Disputes queue + representment editor, Losses page (admin); Overview counts (open) | 11, 12 |
| Measurement: dispute rates, strength and simulated win rates by pattern and category on calibration seeds and fresh held-out 1601–1606 (write-once), simulated vs deterministic split | 13, 14b |
| §11 unit, adversarial money paths (double posting, posting after reversal, negative / over-amount, forged reviewer), identity paths, integration, live | every task, 14a, 14b |
| §12 global constraints | Global Constraints |

## Controller rulings (binding, from the brief and the P2 lessons)

- **R1 Modes.** P3 adds no policy (no automatic action exists to govern: submission, acceptance, write-offs and refunds are analyst-only). The registry stays at 34 rows; the 30 existing policies, the 4 `TS-PAY-*` rows (shadow), every containment mode and the controls stay byte-identical. Nobody calls `/mode`, `/rollback`, `PATCH`/`POST /policies`, `POST /auto-demotion/run` or `npm run eval:safety`.
- **R2 Money.** Every posting is a balanced pair through the existing `FinancialLedger.record`, idempotent per (dispute, state) or (checkout, kind), refused before any write when the amount is not integer cents in (0, max], when a terminal posting has no posted `opened`, when a second terminal posting would follow a first (posting after reversal), or when the reversal amount differs from the opened amount. Losses per checkout never exceed the checkout amount. Write-offs, refunds, acceptance and submission need the admin token AND a per-reviewer token; the reviewer id comes from the token only (a body field naming a reviewer is rejected).
- **R3 Drafter (P2 lesson L1, L2).** The drafter is NOT an agent: one structured LLM call through a private `LLMClient` instance, so no learning, feedback, messenger, threshold, active-learning, policy-engine (POL-004, degraded calibrator) or judge path exists to suppress; nothing of the live agents is mutated. Deterministic evidence gathering and the manual packet are produced for every dispute before and independent of the LLM. Whatever the drafter produced is stored with its check codes (a rejected draft is kept, never discarded); a failure, skip, timeout or rejection leaves the manual packet.
- **R4 Paid (P2 lesson L3).** Off by default (`PAYMENTS_DISPUTE_DRAFTER` exactly `true`). Hard caps: per simulator run, per process-hour, a Redis-backed daily dollar budget (own partition `safety:spend:payments_drafter`), a per-draft worst-case dollar cap enforced on every provider attempt, at most 2 attempts per draft, SDK retries off; a $0.01 reserve per draft reconciled 30 s after the call settles against the cost tracker's `PAYMENTS_DRAFTER` entry (exact attribution: the private client records under its own id). No agent judge exists; the platform `llm_output` safety checkpoint stays on and is capped by the existing safety budgets. Total paid for P3 ≤ $2, controller-only (14b).
- **R5 Late writes (P2 lesson L4).** A draft attempt carries an attempt id written before the call; a timeout settles the attempt as `timeout` at once and a later result is discarded (the drafter never settles twice, and the service refuses any result whose attempt id is not the pending one). Drafter enablement and caps are read once at construction; each dispute decides "draft or not" once, at assembly.
- **R6 Disclosure (P2 lesson L5).** Every outcome decided by the simulated issuer is labelled `decidedBy: 'simulated_issuer'`; loss summaries and the evaluation split simulated-decision amounts from deterministic ones (deadline missed, analyst acceptance, write-off, refund, ATO recovery) and carry a `disclosures` list; the UI shows it.
- **R7 Integration key sets (P2 lesson L6).** Every task that grows the cleanup key set updates the exact key-set assertions in `migration-027.test.js`, `simulator-runner.test.js`, `payments-1.integration.js` and `payments-2.integration.js` in the same commit.
- **R8 Boundaries.** ATO code unmodified; `payment-risk-agent.js` unmodified (P3 does not use it); `agents/core/payment-risk/` never imports `services/`, `evaluation/` or the gateway; the simulated issuer decider lives under `simulator/` and is injected by the gateway (label wall: production modules never import the simulator).

## Plan-writer rulings (spec ambiguities ruled; for the controller to accept or reject)

1. **The ledger's table does not exist.** `FinancialLedger.record` writes `financial_ledger` (`ledger.js:103-104`), but no migration, `init-postgres.sql` block or id-map entry creates it (verified by `grep -rl financial_ledger backend src scripts docs`: only `ledger.js`), so every `record` call fails on Postgres today. Migration 028 creates it (`entry_id` + JSONB, indexes on `reference` and `ledgerEntryGroup`) and the id map gains `financial_ledger: 'entry_id'`. That activates the open, unauthenticated `POST /api/financial-platform/ledger/{record,reverse,hold,release}` routes (`financial-routes.js:156-194`), which could then reverse payments postings; Task 4 puts `requireSafetyAdmin()` on those four mutation routes (they never worked, so nothing working regresses). Reads and the other financial routes are unchanged.
2. **Accounts and transaction types.** The spec's "chargeback-loss expense account" is `FRAUD_LOSS` (added to `ACCOUNT_TYPES`). New types: `DISPUTE_OPENED` (debit `SUSPENSE`, credit `SETTLEMENT`), `DISPUTE_LOSS` (debit `FRAUD_LOSS`, credit `SUSPENSE`), `FRAUD_WRITE_OFF` (debit `FRAUD_LOSS`, credit `PLATFORM_ESCROW`), `FRAUD_REFUND` (debit `FRAUD_LOSS`, credit `SETTLEMENT`). "Won → reversal" uses `record({ type: 'REVERSAL', metadata: { debitAccount: 'SETTLEMENT', creditAccount: 'SUSPENSE', originalEntryId } })` — exactly the pair `ledger.reverse()` writes (`ledger.js:140-153`) — because `reverse()` scans 50,000 rows and cannot carry the posting reference. Entries use the ledger's default subject `PLATFORM` (the platform is merchant of record, P2 ruling 5; real sellers' balances never see simulated losses). Ledger rows carry only the opaque posting key (`reference`) and `{ source: 'payments', postingKind, simulated }` metadata — no checkout, dispute, account or run id — because the ledger's read routes are open.
3. **Intake state `received`.** A chargeback whose checkout is not stored yet is stored as `received` (no posting, no case) and opened by the sweep once the checkout arrives; the spec's lifecycle starts at `opened`. A chargeback that fails the checkout checks (run mismatch, unauthorised checkout, network ≠ card brand, amount above the checkout amount) is refused with a code and never moves money.
4. **Compressed clock.** Each dispute event carries `openedAt`, `dueAt` and `dayMs` (the length of one simulated day in ms; 86,400,000 for real time). The simulator CLI produces chargebacks with `--disputes` only (opt-in, so P1/P2 commands are unchanged), at `start + delayDays × dayMs` (`--dispute-day-ms`, default 60,000: one simulated day per minute). Deadlines, escalation (3 simulated days before due) and the issuer decision delay (5 simulated days) are computed with the dispute's own `dayMs`.
5. **Representment facts.** P1/P2 store no fulfilment data, AVS or CVV result. Facts are only what is stored: 3-D Secure outcome and liability shift; CVV `match` derived from an approved `00` response (the issuer simulator declines a CVV mismatch with `N7`); AVS at country level (billing country vs card issuing country); device and shipping continuity and prior undisputed orders as counts over the account's earlier approved checkouts; account age; item class; refunds already posted; amount and order date. **Delivery proof is `unavailable`** for physical goods (a fact the analyst sees; it lowers evidence strength for not-received codes); digital goods are `digital_goods`. Facts carry no identifier or hash.
6. **"No invented facts" check** (`checkPacket`): exact schema (sections 1–6, claims 1–8, text ≤ 300, heading ≤ 80 without digits); every claim cites ≥ 1 fact id that exists and is available; every number in a claim equals a number of a cited fact (the phrase "3-D Secure" excepted); topic words (authentication / 3-D Secure, CVV, AVS / billing address, delivery / tracking / carrier / signature, refund, liability) require a cited fact of that kind; no identifier, e-mail, IP or PAN-like run in text. Analyst edits pass the same check (a submitted packet is always fully cited).
7. **Simulated issuer decision.** `simulator/issuer-decision.js`, injected by the gateway (ATO-3 `createSimulatedIdentityVerifier` precedent, `server.js:387`): `p(win) = min(0.9, 0.05 + 0.85 × strength)`, `roll = sha256("issuer-decision:v1:" + disputeId)` as a uniform [0, 1) number; won iff `roll < p(win)`. Strength is recomputed from the stored facts and the submitted packet's cited fact ids (never from a field the analyst sends). Simulated disputes only; it never reads ground truth.
8. **Attribution "by pattern".** Production code cannot read ground truth (label wall), so the loss view attributes by observable signals: reason category, the checkout's band at scoring, its top factor, the liability carrier, and the source. Attribution by simulator pattern exists only in the offline evaluation (Task 13), which may read labels.
9. **`pay_losses` sources:** `chargeback_lost`, `chargeback_accepted`, `write_off`, `refund` (refunds of fraudulent checkouts are analyst-only losses too) and `ato_funds_lost` (mirror). Bases: `simulated_issuer`, `deadline_missed`, `analyst`, `ato_recovery`.
10. **ATO mirror.** `AtoLossReader` reads `risk_events` (domain `ato`, `eventType` `FUNDS_LOST`, ATO-3 `recovery/service.js:429`) and upserts one `pay_losses` row per event (no ledger posting: ATO never posted one); every sync removes mirror rows whose source event is gone (so an ATO run cleanup propagates within one interval, 60 s). It writes `pay_losses` only.
11. **Risk events.** `DISPUTE_LOST` (lost, including a missed deadline) and `LOSS_POSTED` (each payments loss row) are written directly like P1's rows: domain `payments`, subject `merchantId` (never `sellerId`), `riskScore: null`, whitelisted metadata (ids of payments rows, category, source, basis, amount), deterministic ids, hourly cap. **Risk-profile wiring stays deferred** (P2 ruling 19 deferred it to P3): wiring would let simulated buyer fraud move real sellers' composite tiers (CRITICAL suspends a seller), and a domain filter in the seller-level readers changes non-payments agents — both need the user's decision. `risk-events-subject.test.js` proves the seller-level tools still count zero payments rows.
12. **Case queue.** Dispute cases are written directly (`cases`, id `CASE-PAY-<12 letters>`, type `payments_dispute`, checkpoint `PAYMENTS_DISPUTE`, `sellerId: null`) — never through `POST /api/cases`, which would start the paid AlertTriageAgent. `case-queue/index.js` gates the type like `account_security` (admin-only mutations, redacted reads with day-only timestamps) and answers 409 `dispute_case_managed` on the generic status/assign routes (ATO-3 ruling 2 precedent). The P2 escalate-mode `review_queued` case write stays parked (never exercised while every `TS-PAY-*` policy is shadow).
13. **Open routes are counts only** for everything P3 adds (no amounts, no ids); amounts are on the admin Losses routes.
14. **Over-cap terminal posting.** If a lost/accepted posting would push a checkout's payment losses above its amount (e.g. a refund was posted first), the posting is refused (`over_amount`), the dispute is flagged `attention: posting_refused:over_amount`, and nothing is written to the ledger.
15. **Audit.** Five types: `payments.dispute_packet_reviewed`, `payments.dispute_submitted`, `payments.dispute_accepted`, `payments.loss_written_off`, `payments.loss_refunded` (actor = reviewer id; codes, amounts and payments ids only; summary keys avoid the sanitiser's `key$` rule). Entries of simulated runs are permanent (ATO-2 m14 precedent).
16. **Offline evaluation.** No threshold is selected in P3 (evidence weights and the decision model are fixed a priori and versioned). `npm run payments:evaluate-disputes` reports dispute rates, reason mix, strength and simulated win rates by pattern and category under two analyst policies on calibration seeds; the controller runs it once on fresh seeds **1601–1606** (`--held-out`, write-once).

## Global Constraints

Copied verbatim from spec §12 (every task's requirements include them):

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

P3-specific:

- **Code and database:** database access only through `getDb` (the factory's `getDbOps`), every `db_ops` call awaited; new code never imports `database.js` (the only edit to `database.js` is the id map); `db_ops.query` clauses only in the shapes `evaluation/shared/memory-query-db.js:7-17` supports (`=`, `>=`, `<`, `IN`, …) on top-level `data->>'field'`, results re-filtered in JS; every limited query bounds its window in the WHERE clause or reads exhaustively (`queryAllWhere` / `queryAllByRun`). Money in integer cents (`centsOf` / `usdOf`, `payment-risk/actions.js:31-36`); USD only at the ledger boundary (`cents / 100`).
- **Boundaries:** `agents/core/payment-risk/` imports only Node built-ins, its own files and `account-security/{fields,stats,event-schema}.js` (`payment-risk/__tests__/import-boundary.test.js`). ATO code (`services/ato/**`, `agents/core/account-security/**`, `evaluation/ato/**`, `agents/specialized/ato-detection-agent.js`) and `agents/specialized/payment-risk-agent.js` are not modified. Production code never imports `evaluation/**`, test code or `services/payments/simulator/**` (the decider is injected by `server.js`). Every new production module joins `DETECTION_ENTRIES` in `services/payments/__tests__/label-wall.test.js`.
- **Identity:** no PAN; ids digit-free where hash-derived (`PDS-`, `PEV-`, `PLS-`, `PLG-` + 20 letters a–p; `CASE-PAY-` + 12 letters; `RE-PAY-` + 16 letters); facts, packets, prompts, ledger rows, risk events, audit summaries and logs carry no buyer id, card token, fingerprint, last 4, BIN, address hash, device key, IP key or raw IP; open routes carry counts only; admin routes are masked as P1/P2 views are.
- **Policies and controls:** none added or changed (R1). Never change a containment mode, quarantine, release or the kill switch; never write `safety_labels`.
- **Simulated data:** every new row carries `runId` + `simulated`; `payments:simulate -- --cleanup` deletes a run's disputes, evidence, losses, their ledger rows (by posting key, verified `source: 'payments'` + `simulated: true`) and their dispute cases, exhaustively, and refuses a non-simulated row.
- **Paid:** unit tests stub every LLM (a recording fake `LLMClient` class is injected; `PAYMENTS_DISPUTE_DRAFTER` unset). Subagents never run paid, Docker, migration, gateway, real-model, real-Kafka, integration or `payments:simulate` (other than `--help` / `--dry-run` through unit tests) commands. Free offline commands they may run: the unit command, `npx vite build`, `npm run payments:evaluate-disputes` without `--held-out`.
- **Committed numbers:** no epoch-millisecond literals in new files (ISO strings); floats in committed reports rounded (USD 2 decimals, rates 4); no 13+ digit runs (`payment-risk/__tests__/no-pan.test.js` scans the new files; Task 1 adds the 028 migration files to its scope).
- **UI:** dark Tailwind, `lucide-react`, requests through `paymentsRequest` (`src/components/payments/paymentsApi.js`), the admin token and reviewer token only via `src/components/trust-safety/adminToken.js`, React children only (no `dangerouslySetInnerHTML`), page wrappers add no `p-6`, no new WebSocket event.
- **Tests:** unit tests offline (fake query db `fakeQueryDb`, stubs through constructors, `vi.mock` / `vi.hoisted` for module singletons); integration tests (`*.integration.js`) on the production stack with the gateway **stopped**: Postgres with 026–028, Kafka, Redis; no SQLite, no in-memory platform fallback, no `USE_LLM=false`.
- **Workflow:** branch `feature/payments-3` (stacked on `feature/payments-2` @ `e4ca595`); implementers commit their own task, never push, run strictly one at a time, never `git add -f` under `.superpowers/`, and run the **full** unit command before reporting.
- **Test commands:**
  - Unit: `npx vitest run backend/agents/core/payment-risk backend/services/payments backend/evaluation/payments backend/streaming/__tests__ backend/gateway/__tests__/safety-cors.test.js backend/evaluation/shared/__tests__ backend/services/ato/__tests__/label-wall.test.js backend/services/ato/__tests__/topic-privacy.test.js backend/services/ato/__tests__/ato-pack.test.js backend/agents/core/account-security/__tests__/import-boundary.test.js backend/agents/core/safety/__tests__/audit-log.test.js backend/agents/core/safety/__tests__/private-scope.test.js backend/agents/core/safety/__tests__/private-agent-view.test.js backend/agents/core/safety/__tests__/budget.test.js backend/agents/core/safety/__tests__/llm-rate-limiter.test.js backend/agents/specialized/__tests__ backend/services/trust-safety/__tests__/api-governance.test.js backend/services/case-queue backend/services/financial-platform/__tests__`
  - UI: `npx vite build`
  - Integration (controller only): `npm run test:integration:payments`

## Model tiers and who runs what

| Task | Implementer | Why |
|---|---|---|
| 0 | controller | snapshots, `.env` checks |
| 1 Migration 028, tables, cleanup | sonnet | DDL + cleanup mechanics |
| 2 Core dispute machine, event normalizer, reason table | sonnet | pure code |
| 3 Simulator delayed chargebacks | sonnet | seeded generator + label wall tests |
| 4 Ledger adapter (+ ledger additions, route gate, ledger cleanup) | **opus** | money / ledger |
| 5 Loss service, risk events, ATO mirror, loss summary | **opus** | money, privacy, measurement |
| 6 Dispute service, deadline sweep, case queue | **opus** | money transitions, idempotency |
| 7 Evidence facts, manual packet, cited-field check | **opus** | privacy (facts feed a prompt), correctness of the check |
| 8 Representment drafter (paid, capped) | **opus** | paid caps, late-write guard, privacy |
| 9 Analyst actions, simulated issuer decision, label | **opus** | money, reviewer identity, measurement |
| 10 Kafka intake, boot, status | sonnet | wiring + isolation |
| 11 Admin and open API | **opus** | privacy of routes, reviewer gate |
| 12 UI | sonnet | pages |
| 13 Offline dispute evaluation | **opus** | measurement, disclosure |
| 14a Integration test + docs | **opus** | money and privacy invariants on the real stack |
| 14b Live verification | **controller only** | paid, Docker, migration, gateway |

## File Structure

```
backend/shared/common/migrations/028-payments-disputes.js, 028-payments-disputes.pg.sql          # CREATE (Task 1)
backend/shared/common/migrations/index.js, init-postgres.sql, database.js                           # MODIFY (Task 1)
backend/services/payments/tables.js, simulator/cleanup.js                                            # MODIFY (Tasks 1, 4, 6)
backend/services/payments/__tests__/migration-028.test.js                                            # CREATE (Task 1)
backend/services/payments/__tests__/{migration-027,simulator-runner}.test.js, payments-{1,2}.integration.js   # MODIFY (Tasks 1, 4, 6): key sets
backend/agents/core/payment-risk/__tests__/no-pan.test.js                                           # MODIFY (Task 1): scope
backend/agents/core/payment-risk/disputes.js, dispute-event.js                                       # CREATE (Task 2)
backend/agents/core/payment-risk/__tests__/disputes.test.js, dispute-event.test.js                   # CREATE (Task 2)
backend/services/payments/config/dispute-reasons-v1.json, disputes/reasons.js                        # CREATE (Task 2)
backend/services/payments/__tests__/dispute-reasons.test.js, helpers/dispute-events.js               # CREATE (Task 2)
backend/services/payments/simulator/disputes.js, simulator/dispute-writer.js                         # CREATE (Task 3)
backend/services/payments/simulator/plan.js, plan-builder.js, cli.js                                 # MODIFY (Task 3)
backend/services/payments/__tests__/simulator-disputes.test.js                                       # CREATE (Task 3)
backend/services/payments/__tests__/simulator-cli.test.js                                            # MODIFY (Task 3)
backend/services/financial-platform/services/ledger.js, api/financial-routes.js                       # MODIFY (Task 4)
backend/services/financial-platform/__tests__/ledger-routes.test.js                                  # CREATE (Task 4)
backend/services/payments/disputes/ids.js, disputes/ledger-adapter.js                                # CREATE (Task 4)
backend/services/payments/__tests__/ledger-adapter.test.js                                         # CREATE (Task 4)
backend/services/payments/disputes/{stores,losses,risk-events,ato-loss-reader,loss-summary}.js       # CREATE (Task 5)
backend/services/payments/constants.js                                                               # MODIFY (Tasks 5, 6, 10)
backend/agents/core/safety/governance/audit-log.js                                                   # MODIFY (Task 5)
backend/services/payments/__tests__/{losses,ato-loss-reader,loss-summary}.test.js                    # CREATE (Task 5)
backend/services/payments/__tests__/risk-events-subject.test.js, label-wall.test.js                  # MODIFY (Tasks 5-11)
backend/services/payments/disputes/case-sync.js, disputes/dispute-service.js                         # CREATE (Task 6)
backend/services/case-queue/index.js                                                                 # MODIFY (Task 6)
backend/services/case-queue/__tests__/dispute-cases.test.js                                          # CREATE (Task 6)
backend/services/payments/__tests__/dispute-service.test.js                                         # CREATE (Task 6)
backend/services/payments/__tests__/helpers/dispute-world.js                                        # CREATE (Task 5), MODIFY (Task 6)
backend/agents/core/payment-risk/representment.js, __tests__/representment.test.js                   # CREATE (Task 7)
backend/services/payments/config/dispute-evidence-v1.json, disputes/evidence-config.js, disputes/evidence.js   # CREATE (Task 7)
backend/services/payments/__tests__/dispute-evidence.test.js                                         # CREATE (Task 7)
backend/services/payments/disputes/drafter-prompt.js, drafter-client.js, drafter.js                  # CREATE (Task 8)
backend/services/payments/disputes/dispute-service.js                                                # MODIFY (Tasks 7, 8, 9)
backend/services/payments/__tests__/drafter.test.js, drafter-apply.test.js                           # CREATE (Task 8)
backend/services/payments/simulator/issuer-decision.js                                               # CREATE (Task 9)
backend/services/payments/__tests__/dispute-analyst.test.js, issuer-decision.test.js                 # CREATE (Task 9)
backend/services/payments/disputes/dispute-ingestion.js, disputes/boot.js                            # CREATE (Task 10)
backend/services/payments/boot.js, status-view.js, api.js, .env.example, backend/gateway/server.js   # MODIFY (Tasks 10, 11)
backend/services/payments/__tests__/dispute-ingestion.test.js, disputes-boot.test.js                 # CREATE (Task 10)
backend/services/payments/__tests__/boot.test.js                                                     # MODIFY (Task 10): base() stubs loadDisputes
backend/services/payments/disputes/views.js, disputes/overview.js, disputes/api.js                   # CREATE (Task 11)
backend/services/payments/__tests__/api-disputes.test.js                                             # CREATE (Task 11)
src/pages/payments/Disputes.jsx, src/pages/payments/Losses.jsx                                       # CREATE (Task 12)
src/components/payments/disputes/*.jsx, disputesFormat.js                                            # CREATE (Task 12)
src/App.jsx, src/components/Layout.jsx, src/pages/payments/PaymentsOverview.jsx                      # MODIFY (Task 12)
src/components/trust-safety/governance/govApi.js                                                    # MODIFY (Task 12): GovError.codes (additive)
backend/services/payments/__tests__/ui-disputes-format.test.js                                       # CREATE (Task 12)
backend/evaluation/payments/dispute-eval.js, dispute-eval-cli.js, memory-ledger.js, seeds.js         # CREATE / MODIFY (Task 13)
backend/evaluation/payments/__tests__/dispute-eval.test.js                                           # CREATE (Task 13)
package.json                                                                                         # MODIFY (Task 13)
backend/services/payments/__tests__/payments-3.integration.js                                        # CREATE (Task 14a)
CLAUDE.md                                                                                            # MODIFY (Task 14a, 14b)
```

## One-time setup (Task 0, controller)

Verified while writing, read-only on `feature/payments-3` @ `e4ca595` (no DB, Kafka or network call; `.env` checked with `grep -q` only):
- **Repository:** migrations end at 027 (`migrations/index.js:32,61`; the 027 block ends `init-postgres.sql:785`); id map ends `pay_holds: 'hold_id'` (`database.js:256`). No `pay_disputes`, `pay_dispute_evidence`, `pay_losses`, `services/payments/disputes/` or `financial_ledger` DDL exists. `payments.disputes` is already a private topic (`services/payments/constants.js:3`, P1).
- **Ledger:** `FinancialLedger.record({ type, sellerId, amount, currency, reference, metadata, description })` (`ledger.js:58-124`; `REVERSAL` takes its accounts from `metadata.debitAccount` / `creditAccount`, `:72,:89`); `getLedger()` singleton (`:323`); `reconcile()` (`:239`); the module imports `getDbOps` from the database factory (`:22`). `ACCOUNT_TYPES` has `SUSPENSE` (`:24-27`).
- **Case queue:** `GATED_CASE_TYPES` and redaction (`case-queue/index.js:12-37`); recovery cases answer 409 on status/assign (`:214`, `:252`); notes fresh-merge path (`:283-291`); `POST /` starts AlertTriageAgent (`:81`).
- **Reviewer identity:** `requireReviewer({ getStore })` → `req.reviewer` (`trust-safety/api/reviewer-auth.js:8-25`); `ReviewerStore.resolve` (`reviewer-store.js:37`), `REVIEWER_ID_RE` (`:10`); the gateway passes `governanceFor(getSafetyRuntime())?.reviewers` (`server.js:952`).
- **ATO funds lost:** `risk_events` row `{ eventId: 'RE-ATO-FL-…', sellerId, domain: 'ato', eventType: 'FUNDS_LOST', riskScore: 100, metadata: { amountUsd, currency, caseId, journalEntryIds, payoutEventIds }, createdAt, runId, simulated }` (`services/ato/recovery/service.js:425-429`).
- **Payments wiring:** `startPaymentsServices` (`boot.js:23`, `start` `:37`), `stopPaymentsServices` (`:157`); router `createPaymentsRiskRouter` (`api.js:76`); `/status` (`api.js:87`); status whitelists (`status-view.js`); cleanup `RUN_TABLES` (`simulator/cleanup.js:11-19`); `planRun` (`simulator/plan.js:26`), `PlanBuilder.finalize` (`plan-builder.js:28`); CLI (`simulator/cli.js`); gateway mount `server.js:954`, boot call `:1228`, shutdown `:1520`, injected ATO verifier `:387`.
- **Cost mechanism:** `SafetyBudget` (`budget.js:10-48`), `SafetyRateLimiter` (`llm-rate-limiter.js:6-25`), `getCostTracker().getAgentCost(id)?.totalCostUsd` (`cost-tracker.js:142`), `modelPricing(model)` (`cost-tracker.js:42`); `LLMClient({ agentId })` records cost under its own `agentId` (`llm-client.js:189,229`) and has per-instance `promptTracking` / `logErrorDetail` switches (`:251`, `:282`); `MAX_RETRIES` 5 (`:52`).
- **`.env` (grep -q):** `PAYMENTS_HASH_KEY` (64 hex), `USE_LLM=true`, `LLM_PROVIDER=openai`, `OPENAI_API_KEY`, `SAFETY_ADMIN_TOKEN`, `LLM_MODEL` present; no `PAYMENTS_DISPUTES`, `PAYMENTS_DISPUTE_DRAFTER` or `PAYMENTS_DRAFTER_*` line (code defaults: disputes on, drafter off).

```bash
cd /Users/ranakhan/ClaudeCodeTest/fraud-detection-dashboard
git status --short && git branch --show-current && git log --oneline -1     # clean, feature/payments-3, e4ca595
SCRATCH=<controller scratchpad dir>
PSQL="docker exec fraud-detection-dashboard-postgres-1 psql -U fraud_user -d fraud_detection -At"
# 1) Services
docker ps --format '{{.Names}}' | wc -l
# 2) Snapshots (compared in 14b)
$PSQL -c "select policy_id, data::text from safety_policies order by 1" > "$SCRATCH/pay3-policies-before.txt"     # expect 34 rows (4 TS-PAY shadow)
$PSQL -c "select policy_id, data->>'mode' from safety_policies order by 1" > "$SCRATCH/pay3-modes-before.txt"
$PSQL -c "select agent_id, data::text from capability_manifests order by 1" > "$SCRATCH/pay3-containment-before.txt"
$PSQL -c "select data from safety_controls where control_id='global'" > "$SCRATCH/pay3-controls-before.txt"
$PSQL -c "select coalesce(max((data->>'seq')::bigint),0) from safety_audit_log" > "$SCRATCH/pay3-audit-before.txt"
for t in sellers payments buyer_checks transactions cases seller_risk_profiles risk_events auth_events ato_actions safety_verdicts pay_checkouts pay_scores pay_actions pay_holds; do
  $PSQL -c "select '$t', count(*) from $t"
done > "$SCRATCH/pay3-rowcounts-before.txt"
$PSQL -c "select to_regclass('public.financial_ledger')" > "$SCRATCH/pay3-ledger-before.txt"   # expect empty (table absent)
$PSQL -c "select data->>'domain', data->>'eventType', count(*) from risk_events group by 1,2 order by 1,2" > "$SCRATCH/pay3-risk-events-before.txt"
$PSQL -c "select data->>'type', count(*) from cases group by 1 order by 1" > "$SCRATCH/pay3-cases-before.txt"
# 3) Baselines (14a reports only NEW failures)
npx vitest run 2>&1 | tail -6 > "$SCRATCH/pay3-vitest-baseline.txt"
# 4) .env prerequisites (no values printed)
for p in '^PAYMENTS_HASH_KEY=[0-9a-fA-F]{64}\s*$' '^USE_LLM=true' '^OPENAI_API_KEY=.' '^SAFETY_ADMIN_TOKEN=.' '^DB_BACKEND=postgres' '^STREAMING_BACKEND=kafka'; do grep -qE "$p" .env && echo "ok $p" || echo "MISSING $p"; done
grep -qE '^(PAYMENTS_DISPUTES|PAYMENTS_DISPUTE_DRAFTER|PAYMENTS_DRAFTER_[A-Z_]+)=' .env && echo 'payments P3 vars present in .env (respect them)' || echo 'no P3 vars in .env (code defaults: disputes on, drafter off)'
```

Expected: 34 policy rows (`TS-PAY-*` shadow), kill switch off; `financial_ledger` absent; the kept runs `PSIM-1616_20261216T2231` and `PSIM-2626_20261217T0337` in `pay_checkouts`; record BASE = `git rev-parse HEAD` and the vitest baseline numbers in the ledger. No `.env` change in Task 0.

---
### Task 1: Migration 028 (`pay_disputes`, `pay_dispute_evidence`, `pay_losses`, `financial_ledger`), missing-table detection, cleanup by runId

**Implementer:** sonnet.

**Files:**
- Create: `backend/shared/common/migrations/028-payments-disputes.js`, `backend/shared/common/migrations/028-payments-disputes.pg.sql`
- Modify: `backend/shared/common/migrations/index.js:32,61` (import + `{ version: '028', name: 'payments-disputes', … }`), `backend/shared/common/init-postgres.sql` (append the 028 block after line 785), `backend/shared/common/database.js:256` (id map: `pay_disputes`, `pay_dispute_evidence`, `pay_losses`, `financial_ledger`)
- Modify: `backend/services/payments/tables.js` (append `DISPUTE_TABLES`, `LEDGER_TABLE`, `isMissingDisputeTable`; earlier exports byte-identical), `backend/services/payments/simulator/cleanup.js:8,11-29` (import, `RUN_TABLES`, tolerant `runRows`)
- Modify: `backend/agents/core/payment-risk/__tests__/no-pan.test.js:14-15` (scope gains the two 028 files)
- Test: `backend/services/payments/__tests__/migration-028.test.js` (create); exact key sets in `backend/services/payments/__tests__/migration-027.test.js:58`, `simulator-runner.test.js:63`, `payments-1.integration.js:201`, `payments-2.integration.js:464` (R7)

**Interfaces:**
- Consumes: `queryAllByRun` (`account-security/fields.js:33`); `RUN_TABLES` row shape `[table, pk, idField]`.
- Produces: `DISPUTE_TABLES = { pay_disputes: 'dispute_id', pay_dispute_evidence: 'evidence_id', pay_losses: 'loss_id' }`; `LEDGER_TABLE = { financial_ledger: 'entry_id' }`; `isMissingDisputeTable(err) → boolean` (true for a 42P01 / SQLite "no such table" naming one of the four 028 tables); `RUN_TABLES` ending with `['pay_disputes','dispute_id','disputeId']`, `['pay_dispute_evidence','evidence_id','evidenceId']`, `['pay_losses','loss_id','lossId']`; `countRunRows` / `cleanupRun` count a missing 027 or 028 table as 0 rows.

- [ ] **Step 1: Write the failing test** `backend/services/payments/__tests__/migration-028.test.js`

```js
// backend/services/payments/__tests__/migration-028.test.js — plan P3 Task 1 (ruling 1): idempotent, mirrored in
// init-postgres.sql, registered, id map; missing-table detection is table-specific; cleanup covers the new tables and
// tolerates their absence.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import migration, { TABLES } from '../../../shared/common/migrations/028-payments-disputes.js';
import { DISPUTE_TABLES, LEDGER_TABLE, PAYMENTS_TABLES, PREVENTION_TABLES, isMissingDisputeTable, isMissingPreventionTable, isMissingPaymentsTable } from '../tables.js';
import { RUN_TABLES, countRunRows, cleanupRun } from '../simulator/cleanup.js';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';

const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const table = (name, pk) => `CREATE TABLE IF NOT EXISTS ${name} (\n    ${pk} TEXT PRIMARY KEY,\n    data JSONB NOT NULL DEFAULT '{}',`;
const PG = [
  table('pay_disputes', 'dispute_id'), table('pay_dispute_evidence', 'evidence_id'), table('pay_losses', 'loss_id'), table('financial_ledger', 'entry_id'),
  "CREATE INDEX IF NOT EXISTS idx_pay_disputes_checkout ON pay_disputes ((data->>'checkoutId'));",
  "CREATE INDEX IF NOT EXISTS idx_pay_disputes_state ON pay_disputes ((data->>'state'));",
  "CREATE INDEX IF NOT EXISTS idx_pay_disputes_opened ON pay_disputes ((data->>'openedAt'));",
  "CREATE INDEX IF NOT EXISTS idx_pay_disputes_followups ON pay_disputes ((data->>'followUpsDone'));",
  "CREATE INDEX IF NOT EXISTS idx_pay_disputes_run ON pay_disputes ((data->>'runId'));",
  "CREATE INDEX IF NOT EXISTS idx_pay_dispute_evidence_dispute ON pay_dispute_evidence ((data->>'disputeId'));",
  "CREATE INDEX IF NOT EXISTS idx_pay_dispute_evidence_run ON pay_dispute_evidence ((data->>'runId'));",
  "CREATE INDEX IF NOT EXISTS idx_pay_losses_ts ON pay_losses ((data->>'ts'));",
  "CREATE INDEX IF NOT EXISTS idx_pay_losses_checkout ON pay_losses ((data->>'checkoutId'));",
  "CREATE INDEX IF NOT EXISTS idx_pay_losses_source ON pay_losses ((data->>'source'));",
  "CREATE INDEX IF NOT EXISTS idx_pay_losses_run ON pay_losses ((data->>'runId'));",
  "CREATE INDEX IF NOT EXISTS idx_financial_ledger_reference ON financial_ledger ((data->>'reference'));",
  "CREATE INDEX IF NOT EXISTS idx_financial_ledger_group ON financial_ledger ((data->>'ledgerEntryGroup'));"
];
const missing = (t) => Object.assign(new Error(`relation "${t}" does not exist`), { code: '42P01' });

describe('028-payments-disputes migration', () => {
  it('SQLite twin creates and drops only the four 028 tables', () => {
    const up = []; migration.up({ exec: (s) => up.push(s) });
    expect(TABLES).toEqual({ ...DISPUTE_TABLES, ...LEDGER_TABLE });
    expect(up.filter(s => /CREATE TABLE/.test(s))).toHaveLength(4);
    const down = []; migration.down({ exec: (s) => down.push(s) });
    expect(down.join('\n')).toMatch(/DROP TABLE IF EXISTS pay_losses/);
    expect(down.join('\n')).not.toMatch(/DROP TABLE IF EXISTS (pay_checkouts|pay_scores|pay_actions|pay_holds|risk_events|cases)\b/);
  });
  it('the Postgres twin and init-postgres.sql carry the same DDL; idempotent; no destructive statement; registered; id map', () => {
    const pg = read('../../../shared/common/migrations/028-payments-disputes.pg.sql');
    for (const text of [pg, read('../../../shared/common/init-postgres.sql')]) for (const s of PG) expect(text).toContain(s);
    const norm = (x) => x.replace(/\s+/g, ' ').trim();
    const body = pg.split('\n').filter(l => !l.startsWith('--')).join('\n');
    expect(norm(read('../../../shared/common/init-postgres.sql'))).toContain(norm(body));
    expect(body.match(/created_at TIMESTAMPTZ NOT NULL DEFAULT NOW\(\),\s+updated_at TIMESTAMPTZ/g)).toHaveLength(4);
    expect(pg).not.toMatch(/\bDROP\b|\bTRUNCATE\b|\bDELETE\b|\bALTER\b/);
    expect(read('../../../shared/common/migrations/index.js')).toMatch(/version: '028', name: 'payments-disputes'/);
    const db = read('../../../shared/common/database.js');
    for (const [t, pk] of Object.entries({ ...DISPUTE_TABLES, ...LEDGER_TABLE })) expect(db).toContain(`${t}: '${pk}'`);
  });
  it('P1 and P2 helpers are unchanged; isMissingDisputeTable names only the 028 tables', () => {
    expect(Object.keys(PAYMENTS_TABLES)).toEqual(['pay_cards', 'pay_checkouts', 'pay_scores', 'pay_ground_truth']);
    expect(Object.keys(PREVENTION_TABLES)).toEqual(['pay_actions', 'pay_holds']);
    for (const t of ['pay_disputes', 'pay_dispute_evidence', 'pay_losses', 'financial_ledger']) {
      expect(isMissingDisputeTable(missing(t))).toBe(true);
      expect(isMissingPaymentsTable(missing(t))).toBe(false);
      expect(isMissingPreventionTable(missing(t))).toBe(false);
    }
    expect(isMissingDisputeTable(new Error('no such table: pay_losses'))).toBe(true);
    expect(isMissingDisputeTable(Object.assign(new Error(''), { code: '42P01' }))).toBe(true);
    expect(isMissingDisputeTable(missing('pay_actions'))).toBe(false);
    expect(isMissingDisputeTable(Object.assign(new Error('column "x" of relation "pay_disputes" does not exist'), { code: '42703' }))).toBe(false);
    expect(isMissingDisputeTable(new Error('connection refused'))).toBe(false);
    expect(isMissingDisputeTable(null)).toBe(false);
  });
  it('cleanup covers the three run-tagged 028 tables by runId and counts them as 0 when migration 028 is missing', async () => {
    expect(RUN_TABLES.map(t => t[0])).toEqual(['pay_checkouts', 'pay_scores', 'pay_cards', 'pay_ground_truth', 'risk_events', 'pay_actions', 'pay_holds', 'pay_disputes', 'pay_dispute_evidence', 'pay_losses']);
    const db = fakeQueryDb();
    await db.insert('pay_disputes', 'dispute_id', 'PDS-a', { disputeId: 'PDS-a', runId: 'PSIM-C', simulated: true });
    await db.insert('pay_dispute_evidence', 'evidence_id', 'PEV-a', { evidenceId: 'PEV-a', runId: 'PSIM-C', simulated: true });
    await db.insert('pay_losses', 'loss_id', 'PLS-a', { lossId: 'PLS-a', runId: 'PSIM-C', simulated: true });
    await db.insert('pay_losses', 'loss_id', 'PLS-b', { lossId: 'PLS-b', runId: 'PSIM-D', simulated: true });
    expect(await countRunRows({ getDb: () => db, runId: 'PSIM-C' })).toMatchObject({ pay_disputes: 1, pay_dispute_evidence: 1, pay_losses: 1 });
    expect(await cleanupRun({ getDb: () => db, runId: 'PSIM-C' })).toMatchObject({ pay_disputes: 1, pay_dispute_evidence: 1, pay_losses: 1 });
    expect(await countRunRows({ getDb: () => db, runId: 'PSIM-C' })).toMatchObject({ pay_disputes: 0, pay_dispute_evidence: 0, pay_losses: 0 });
    expect(await countRunRows({ getDb: () => db, runId: 'PSIM-D' })).toMatchObject({ pay_losses: 1 });
    const no028 = { ...db, query: async (t, ...a) => { if (Object.hasOwn(DISPUTE_TABLES, t)) throw missing(t); return db.query(t, ...a); } };
    expect(await countRunRows({ getDb: () => no028, runId: 'PSIM-D' })).toMatchObject({ pay_disputes: 0, pay_dispute_evidence: 0, pay_losses: 0 });
    const broken = { ...db, query: async (t, ...a) => { if (t === 'pay_losses') throw new Error('connection refused'); return db.query(t, ...a); } };
    await expect(countRunRows({ getDb: () => broken, runId: 'PSIM-D' })).rejects.toThrow(/connection refused/);
  });
  it('cleanup refuses a non-simulated loss row carrying the run tag before deleting anything', async () => {
    const db = fakeQueryDb();
    await db.insert('pay_disputes', 'dispute_id', 'PDS-x', { disputeId: 'PDS-x', runId: 'PSIM-E', simulated: true });
    await db.insert('pay_losses', 'loss_id', 'PLS-real', { lossId: 'PLS-real', runId: 'PSIM-E', simulated: false });
    await expect(cleanupRun({ getDb: () => db, runId: 'PSIM-E' })).rejects.toMatchObject({ code: 'not_simulated' });
    expect(await countRunRows({ getDb: () => db, runId: 'PSIM-E' })).toMatchObject({ pay_disputes: 1, pay_losses: 1 });
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `npx vitest run backend/services/payments/__tests__/migration-028.test.js`
Expected: FAIL — `Cannot find module '../../../shared/common/migrations/028-payments-disputes.js'`.

- [ ] **Step 3: Implement the migration, the table helpers and the cleanup**

`backend/shared/common/migrations/028-payments-disputes.pg.sql`:

```sql
-- 028 (Postgres): Payments P3 (plan P3 Task 1, ruling 1) — chargeback disputes (state, deadlines, postings), their evidence
-- (facts, packets, drafts, reviews), losses (chargebacks, write-offs, refunds, the ATO funds_lost mirror) and the existing
-- ledger's own table financial_ledger (financial-platform/services/ledger.js writes it; no migration created it before).
-- Idempotent (PG >= 14). Every payments row carries runId and simulated. Apply with:
--   docker exec -i fraud-detection-dashboard-postgres-1 psql -U fraud_user -d fraud_detection < backend/shared/common/migrations/028-payments-disputes.pg.sql
CREATE TABLE IF NOT EXISTS pay_disputes (
    dispute_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_pay_disputes_checkout ON pay_disputes ((data->>'checkoutId'));
CREATE INDEX IF NOT EXISTS idx_pay_disputes_state ON pay_disputes ((data->>'state'));
CREATE INDEX IF NOT EXISTS idx_pay_disputes_opened ON pay_disputes ((data->>'openedAt'));
CREATE INDEX IF NOT EXISTS idx_pay_disputes_followups ON pay_disputes ((data->>'followUpsDone'));
CREATE INDEX IF NOT EXISTS idx_pay_disputes_run ON pay_disputes ((data->>'runId'));
CREATE TABLE IF NOT EXISTS pay_dispute_evidence (
    evidence_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_pay_dispute_evidence_dispute ON pay_dispute_evidence ((data->>'disputeId'));
CREATE INDEX IF NOT EXISTS idx_pay_dispute_evidence_run ON pay_dispute_evidence ((data->>'runId'));
CREATE TABLE IF NOT EXISTS pay_losses (
    loss_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_pay_losses_ts ON pay_losses ((data->>'ts'));
CREATE INDEX IF NOT EXISTS idx_pay_losses_checkout ON pay_losses ((data->>'checkoutId'));
CREATE INDEX IF NOT EXISTS idx_pay_losses_source ON pay_losses ((data->>'source'));
CREATE INDEX IF NOT EXISTS idx_pay_losses_run ON pay_losses ((data->>'runId'));
CREATE TABLE IF NOT EXISTS financial_ledger (
    entry_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_financial_ledger_reference ON financial_ledger ((data->>'reference'));
CREATE INDEX IF NOT EXISTS idx_financial_ledger_group ON financial_ledger ((data->>'ledgerEntryGroup'));
```

Append the same statements (without the header comment lines) to `backend/shared/common/init-postgres.sql` after line 785, preceded by `-- Payments P3 (migration 028): disputes, evidence, losses and the ledger table (no PAN, keyed hashes only)`.

`backend/shared/common/migrations/028-payments-disputes.js`:

```js
/**
 * 028 — Payments P3 (plan P3 Task 1, ruling 1): pay_disputes, pay_dispute_evidence, pay_losses and the existing ledger's
 * financial_ledger table. Idempotent. Without it the gateway boots: payments disputes report migration_028_missing
 * (ingestion, scoring and prevention are unaffected). The Postgres twin is 028-payments-disputes.pg.sql (also in
 * init-postgres.sql).
 */
export const TABLES = { pay_disputes: 'dispute_id', pay_dispute_evidence: 'evidence_id', pay_losses: 'loss_id', financial_ledger: 'entry_id' };

const j = (f) => `json_extract(data, '$.${f}')`;
const SQLITE_INDEXES = [
  `CREATE INDEX IF NOT EXISTS idx_pay_disputes_checkout ON pay_disputes (${j('checkoutId')})`,
  `CREATE INDEX IF NOT EXISTS idx_pay_disputes_state ON pay_disputes (${j('state')})`,
  `CREATE INDEX IF NOT EXISTS idx_pay_disputes_opened ON pay_disputes (${j('openedAt')})`,
  `CREATE INDEX IF NOT EXISTS idx_pay_disputes_followups ON pay_disputes (${j('followUpsDone')})`,
  `CREATE INDEX IF NOT EXISTS idx_pay_disputes_run ON pay_disputes (${j('runId')})`,
  `CREATE INDEX IF NOT EXISTS idx_pay_dispute_evidence_dispute ON pay_dispute_evidence (${j('disputeId')})`,
  `CREATE INDEX IF NOT EXISTS idx_pay_dispute_evidence_run ON pay_dispute_evidence (${j('runId')})`,
  `CREATE INDEX IF NOT EXISTS idx_pay_losses_ts ON pay_losses (${j('ts')})`,
  `CREATE INDEX IF NOT EXISTS idx_pay_losses_checkout ON pay_losses (${j('checkoutId')})`,
  `CREATE INDEX IF NOT EXISTS idx_pay_losses_source ON pay_losses (${j('source')})`,
  `CREATE INDEX IF NOT EXISTS idx_pay_losses_run ON pay_losses (${j('runId')})`,
  `CREATE INDEX IF NOT EXISTS idx_financial_ledger_reference ON financial_ledger (${j('reference')})`,
  `CREATE INDEX IF NOT EXISTS idx_financial_ledger_group ON financial_ledger (${j('ledgerEntryGroup')})`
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

`backend/shared/common/migrations/index.js`: add `import paymentsDisputes from './028-payments-disputes.js';` after line 32 and `{ version: '028', name: 'payments-disputes', migration: paymentsDisputes }` after the 027 entry (line 61; add the comma to line 61).

`backend/shared/common/database.js`: after `pay_holds: 'hold_id'` (line 256) add `,\n    pay_disputes: 'dispute_id',\n    pay_dispute_evidence: 'evidence_id',\n    pay_losses: 'loss_id',\n    financial_ledger: 'entry_id'`.

`backend/services/payments/tables.js` — append (earlier lines byte-identical):

```js
/** Migration 028 (plan P3 Task 1). Boot never fails without them: payments disputes report migration_028_missing. */
export const DISPUTE_TABLES = Object.freeze({ pay_disputes: 'dispute_id', pay_dispute_evidence: 'evidence_id', pay_losses: 'loss_id' });
/** The existing ledger's own table (financial-platform/services/ledger.js); 028 creates it (plan P3 ruling 1). */
export const LEDGER_TABLE = Object.freeze({ financial_ledger: 'entry_id' });
const DSP_ALT = [...Object.keys(DISPUTE_TABLES), ...Object.keys(LEDGER_TABLE)].join('|');
const DSP_NAMES = new RegExp(`\\b(${DSP_ALT})\\b`);
const DSP_SQLITE_MISSING = new RegExp(`no such table:\\s*(${DSP_ALT})\\b`, 'i');

/** Missing 028 table: Postgres 42P01 naming one of the four 028 tables (a message-less 42P01 counts), or SQLite "no such
 *  table". Same rules as isMissingPaymentsTable. */
export function isMissingDisputeTable(err) {
  const msg = String(err?.message || '');
  if (err?.code === '42P01') return !msg || DSP_NAMES.test(msg);
  return DSP_SQLITE_MISSING.test(msg);
}
```

`backend/services/payments/simulator/cleanup.js` — replace the `tables.js` import (line 8), `RUN_TABLES` (lines 11-19) and the tolerant read (`OPTIONAL_TABLES` + `runRows`, lines 22-30); `assertRun` and everything below stay unchanged. Update the header comment: "deletes a run's rows from every payments table (P1 tables, `pay_actions`, `pay_holds`, `pay_disputes`, `pay_dispute_evidence`, `pay_losses`), …".

```js
import { PAYMENTS_TABLES, PREVENTION_TABLES, DISPUTE_TABLES, isMissingPreventionTable, isMissingDisputeTable } from '../tables.js';

export const RUN_TABLES = Object.freeze([
  ['pay_checkouts', PAYMENTS_TABLES.pay_checkouts, 'checkoutId'],
  ['pay_scores', PAYMENTS_TABLES.pay_scores, 'checkoutId'],
  ['pay_cards', PAYMENTS_TABLES.pay_cards, 'cardToken'],
  [GROUND_TRUTH_TABLE, PAYMENTS_TABLES[GROUND_TRUTH_TABLE], 'labelId'],
  ['risk_events', 'event_id', 'eventId'],
  ['pay_actions', PREVENTION_TABLES.pay_actions, 'actionId'],
  ['pay_holds', PREVENTION_TABLES.pay_holds, 'holdId'],
  ['pay_disputes', DISPUTE_TABLES.pay_disputes, 'disputeId'],
  ['pay_dispute_evidence', DISPUTE_TABLES.pay_dispute_evidence, 'evidenceId'],
  ['pay_losses', DISPUTE_TABLES.pay_losses, 'lossId']
].map(r => Object.freeze(r)));

// Migrations 027 / 028 may be absent (prevention / disputes OFF): their tables then hold no rows of any run. Any other read
// error propagates.
const OPTIONAL_TABLES = new Map([
  ...Object.keys(PREVENTION_TABLES).map(t => [t, isMissingPreventionTable]),
  ...Object.keys(DISPUTE_TABLES).map(t => [t, isMissingDisputeTable])
]);
async function runRows(getDb, table, runId) {
  try {
    return (await queryAllByRun(getDb(), table, runId)).filter(r => table !== 'risk_events' || r.domain === RISK_EVENT_DOMAIN);
  } catch (err) {
    if (OPTIONAL_TABLES.get(table)?.(err)) return [];
    throw err;
  }
}
```

Key sets (R7): `migration-027.test.js:58` and `simulator-runner.test.js:63` expect `['pay_checkouts', 'pay_scores', 'pay_cards', 'pay_ground_truth', 'risk_events', 'pay_actions', 'pay_holds', 'pay_disputes', 'pay_dispute_evidence', 'pay_losses']`; `payments-1.integration.js:201` and `payments-2.integration.js:464` expect the sorted keys `['pay_actions', 'pay_cards', 'pay_checkouts', 'pay_dispute_evidence', 'pay_disputes', 'pay_ground_truth', 'pay_holds', 'pay_losses', 'pay_scores', 'risk_events']`.

`no-pan.test.js` SCOPE (lines 14-15): add `'backend/shared/common/migrations/028-payments-disputes.js', 'backend/shared/common/migrations/028-payments-disputes.pg.sql'`.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npx vitest run backend/services/payments/__tests__/migration-028.test.js backend/services/payments/__tests__/migration-027.test.js backend/services/payments/__tests__/migration-026.test.js backend/services/payments/__tests__/simulator-runner.test.js backend/agents/core/payment-risk/__tests__/no-pan.test.js`
Expected: PASS (026 and 027 tests green with the updated key set).

- [ ] **Step 5: Run the full unit command (Global Constraints) and commit**

```bash
git add backend/shared/common/migrations/028-payments-disputes.js backend/shared/common/migrations/028-payments-disputes.pg.sql backend/shared/common/migrations/index.js backend/shared/common/init-postgres.sql backend/shared/common/database.js backend/services/payments/tables.js backend/services/payments/simulator/cleanup.js backend/services/payments/__tests__/migration-028.test.js backend/services/payments/__tests__/migration-027.test.js backend/services/payments/__tests__/simulator-runner.test.js backend/services/payments/__tests__/payments-1.integration.js backend/services/payments/__tests__/payments-2.integration.js backend/agents/core/payment-risk/__tests__/no-pan.test.js
git commit -m "feat(payments): migration 028 (pay_disputes, pay_dispute_evidence, pay_losses, financial_ledger), cleanup by runId

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---
### Task 2: Core dispute state machine and deadlines, the `payments.disputes` event normalizer, the reason-code table

**Implementer:** sonnet.

**Files:**
- Create: `backend/agents/core/payment-risk/disputes.js`, `backend/agents/core/payment-risk/dispute-event.js`
- Create: `backend/services/payments/config/dispute-reasons-v1.json`, `backend/services/payments/disputes/reasons.js`
- Create: `backend/services/payments/__tests__/helpers/dispute-events.js`
- Test: `backend/agents/core/payment-risk/__tests__/disputes.test.js`, `backend/agents/core/payment-risk/__tests__/dispute-event.test.js`, `backend/services/payments/__tests__/dispute-reasons.test.js` (create); `backend/services/payments/__tests__/label-wall.test.js:12-14` (DETECTION_ENTRIES gain `disputes/reasons.js`; core list gains `disputes.js`, `dispute-event.js`)

**Interfaces:**
- Consumes: `canonicalInstant`, `centsOf` (`payment-risk/actions.js:31,102`); `findPanLike` (`pan-guard.js`); `CHECKOUT_ID_RE` (`event-schema.js:13`); `RUN_ID_RE` (`account-security/event-schema.js:13`); `CURRENCY` (`vocabulary.js`).
- Produces (core `disputes.js`): `DISPUTE_STATES`, `TERMINAL_STATES`, `DEADLINE_STATES`, `REASON_CATEGORIES`, `DISPUTE_TRANSITIONS`, `transition(state, action, { actor }) → { ok: true, from, to, action } | { ok: false, code: 'unknown_action'|'actor_mismatch'|'invalid_transition' }`, `isTerminal(state) → boolean`, `DAY_MS_MIN = 100`, `DAY_MS_MAX = 86400000`, `validDayMs(v) → boolean`, `instantPlusDays(iso, days, dayMs) → iso|null`, `deadlineStatus({ state, nowMs, dueAt, dayMs, escalateDays }) → 'none'|'invalid'|'ok'|'near'|'missed'`, `validateReasonTable(table, { networks }) → frozen table` (throws code `reason_table_invalid`).
- Produces (core `dispute-event.js`): `NETWORKS = ['visa','mastercard','amex','jcb']`, `DISPUTE_EVENT_ID_RE`, `DISPUTE_REF_RE`, `MAX_RESPONSE_DAYS = 60`, `DISPUTE_EVENT_KEYS`, `normalizeDisputeEvent(value, { isKnownReason }) → { ok: true, event: { eventId, disputeRef, checkoutId, runId, simulated: true, network, reasonCode, amount, amountCents, currency, openedAt, dueAt, dayMs } } | { ok: false, reason }`.
- Produces (services `disputes/reasons.js`): `REASONS` (frozen: `version`, `verified: false`, `responseDays`, `escalateDays: 3`, `decisionDays: 5`, `networks`), `REASONS_VERSION`, `reasonCategoryOf(network, code) → category|null`, `isKnownReason(network, code) → boolean`, `responseDaysOf(category) → int|null`, `reasonCodesFor(network, category) → string[]` (sorted).
- Produces (test helper): `disputeEvent(over) → wire event` (fraud `10.4` on visa, $49.99, opened `2026-12-20T12:00:00.000Z`, due 20 simulated days later at `dayMs` 60,000).

- [ ] **Step 1: Write the failing tests**

`backend/agents/core/payment-risk/__tests__/disputes.test.js`:

```js
// Plan P3 Task 2 (rulings 3, 4): the dispute lifecycle as a pure machine; only the named actor may make a transition;
// deadlines on the dispute's own day length.
import { describe, it, expect } from 'vitest';
import { DISPUTE_STATES, TERMINAL_STATES, DISPUTE_TRANSITIONS, transition, isTerminal, deadlineStatus, instantPlusDays, validDayMs, validateReasonTable, REASON_CATEGORIES } from '../disputes.js';

describe('dispute state machine', () => {
  it('has the spec lifecycle plus the intake state', () => {
    expect(DISPUTE_STATES).toEqual(['received', 'opened', 'evidence_due', 'submitted', 'won', 'lost', 'accepted']);
    expect(TERMINAL_STATES).toEqual(['won', 'lost', 'accepted']);
    expect(Object.keys(DISPUTE_TRANSITIONS).sort()).toEqual(['accept', 'assemble', 'deadline_missed', 'decide_lost', 'decide_won', 'open', 'submit']);
  });
  it('allows exactly the documented moves', () => {
    expect(transition('received', 'open', { actor: 'system' })).toEqual({ ok: true, from: 'received', to: 'opened', action: 'open' });
    expect(transition('opened', 'assemble', { actor: 'system' }).to).toBe('evidence_due');
    expect(transition('evidence_due', 'submit', { actor: 'analyst' }).to).toBe('submitted');
    expect(transition('submitted', 'decide_won', { actor: 'system' }).to).toBe('won');
    expect(transition('submitted', 'decide_lost', { actor: 'system' }).to).toBe('lost');
    for (const s of ['opened', 'evidence_due']) {
      expect(transition(s, 'accept', { actor: 'analyst' }).to).toBe('accepted');
      expect(transition(s, 'deadline_missed', { actor: 'system' }).to).toBe('lost');
    }
  });
  it('submission and acceptance are analyst-only; system moves are never analyst moves', () => {
    expect(transition('evidence_due', 'submit', { actor: 'system' })).toEqual({ ok: false, code: 'actor_mismatch' });
    expect(transition('opened', 'accept', { actor: 'system' })).toEqual({ ok: false, code: 'actor_mismatch' });
    expect(transition('submitted', 'decide_won', { actor: 'analyst' })).toEqual({ ok: false, code: 'actor_mismatch' });
    expect(transition('evidence_due', 'submit', {})).toEqual({ ok: false, code: 'actor_mismatch' });
  });
  it('refuses moves out of terminal states, skipped steps and unknown actions', () => {
    for (const s of TERMINAL_STATES) {
      expect(isTerminal(s)).toBe(true);
      for (const [a, t] of Object.entries(DISPUTE_TRANSITIONS)) expect(transition(s, a, { actor: t.actor })).toEqual({ ok: false, code: 'invalid_transition' });
    }
    expect(transition('opened', 'submit', { actor: 'analyst' })).toEqual({ ok: false, code: 'invalid_transition' });
    expect(transition('submitted', 'accept', { actor: 'analyst' })).toEqual({ ok: false, code: 'invalid_transition' });
    expect(transition('submitted', 'deadline_missed', { actor: 'system' })).toEqual({ ok: false, code: 'invalid_transition' });
    expect(transition('opened', 'toString', { actor: 'system' })).toEqual({ ok: false, code: 'unknown_action' });
    expect(isTerminal('submitted')).toBe(false);
  });
});

describe('deadlines on the dispute day length', () => {
  const dueAt = '2026-12-20T12:20:00.000Z';
  const at = (iso) => Date.parse(iso);
  it('ok, near (escalateDays before due), missed (at or after due); none outside the deadline states', () => {
    const base = { dueAt, dayMs: 60000, escalateDays: 3, state: 'evidence_due' };
    expect(deadlineStatus({ ...base, nowMs: at('2026-12-20T12:00:00.000Z') })).toBe('ok');
    expect(deadlineStatus({ ...base, nowMs: at('2026-12-20T12:17:00.000Z') })).toBe('near');
    expect(deadlineStatus({ ...base, nowMs: at('2026-12-20T12:20:00.000Z') })).toBe('missed');
    expect(deadlineStatus({ ...base, state: 'opened', nowMs: at('2026-12-20T13:00:00.000Z') })).toBe('missed');
    for (const state of ['received', 'submitted', 'won', 'lost', 'accepted']) expect(deadlineStatus({ ...base, state, nowMs: at('2026-12-21T00:00:00.000Z') })).toBe('none');
    expect(deadlineStatus({ ...base, dueAt: 'tomorrow', nowMs: 0 })).toBe('invalid');
    expect(deadlineStatus({ ...base, dayMs: 5, nowMs: 0 })).toBe('invalid');
  });
  it('instantPlusDays adds simulated days in canonical ISO; bad inputs give null', () => {
    expect(instantPlusDays('2026-12-20T12:00:00.000Z', 5, 60000)).toBe('2026-12-20T12:05:00.000Z');
    expect(instantPlusDays('2026-12-20T12:00:00.000Z', 1, 86400000)).toBe('2026-12-21T12:00:00.000Z');
    expect(instantPlusDays('2026-02-31T00:00:00.000Z', 1, 60000)).toBeNull();
    expect(instantPlusDays('2026-12-20T12:00:00.000Z', -1, 60000)).toBeNull();
    expect(instantPlusDays('2026-12-20T12:00:00.000Z', 1, 99)).toBeNull();
    expect(validDayMs(100)).toBe(true);
    expect(validDayMs(86400001)).toBe(false);
    expect(validDayMs(60000.5)).toBe(false);
  });
});

describe('reason table validation', () => {
  const good = () => ({
    version: 'dispute-reasons-test', verified: false, escalateDays: 3, decisionDays: 5,
    responseDays: { fraud: 20, not_received: 30, not_as_described: 30, credit_not_processed: 30 },
    networks: { visa: { '10.4': 'fraud', '13.1': 'not_received', '13.3': 'not_as_described', '13.6': 'credit_not_processed' } }
  });
  it('accepts a complete table and freezes it', () => {
    const t = validateReasonTable(good(), { networks: ['visa'] });
    expect(Object.isFrozen(t.networks.visa)).toBe(true);
    expect(REASON_CATEGORIES).toEqual(['fraud', 'not_received', 'not_as_described', 'credit_not_processed']);
  });
  it.each([
    ['verified must stay false', (t) => { t.verified = true; }],
    ['missing response days', (t) => { delete t.responseDays.fraud; }],
    ['escalation not shorter than every window', (t) => { t.escalateDays = 20; }],
    ['unknown category', (t) => { t.networks.visa['10.5'] = 'chargeback'; }],
    ['a network without every category', (t) => { delete t.networks.visa['13.6']; }],
    ['an unknown network', (t) => { t.networks.discover = { ...t.networks.visa }; }],
    ['a missing listed network', (t) => { delete t.networks.visa; }],
    ['a malformed code', (t) => { t.networks.visa['10 4'] = 'fraud'; }]
  ])('refuses: %s', (_name, mutate) => {
    const t = good(); mutate(t);
    expect(() => validateReasonTable(t, { networks: ['visa'] })).toThrow(expect.objectContaining({ code: 'reason_table_invalid' }));
  });
});
```

`backend/agents/core/payment-risk/__tests__/dispute-event.test.js`:

```js
// Plan P3 Task 2: the payments.disputes wire format is strict (exact keys, PAN guard first, canonical instants, a
// positive whole-cent amount, a known reason code, a bounded response window on the event's own day length).
import { describe, it, expect } from 'vitest';
import { normalizeDisputeEvent, NETWORKS, DISPUTE_EVENT_KEYS } from '../dispute-event.js';
import { withCheckDigit } from './helpers/luhn.js';

const PAN = withCheckDigit('4' + '1'.repeat(14));   // Luhn-valid, built at runtime: no PAN literal in the file

const known = (n, c) => n === 'visa' && ['10.4', '13.1'].includes(c);
const ev = (over = {}) => ({
  schemaVersion: 1, eventId: 'PDE-TEST-000001', disputeRef: 'PDR-TEST-000001', checkoutId: 'CHK-TEST-000001', runId: 'PSIM-TEST', simulated: true,
  network: 'visa', reasonCode: '10.4', amount: { value: 49.99, currency: 'USD' }, openedAt: '2026-12-20T12:00:00.000Z', dueAt: '2026-12-20T12:20:00.000Z', dayMs: 60000, ...over
});
const norm = (v) => normalizeDisputeEvent(v, { isKnownReason: known });

describe('normalizeDisputeEvent', () => {
  it('normalizes a valid event (cents computed, instants canonical)', () => {
    expect(norm(ev({ openedAt: '2026-12-20T12:00:00Z' }))).toEqual({ ok: true, event: {
      eventId: 'PDE-TEST-000001', disputeRef: 'PDR-TEST-000001', checkoutId: 'CHK-TEST-000001', runId: 'PSIM-TEST', simulated: true,
      network: 'visa', reasonCode: '10.4', amount: 49.99, amountCents: 4999, currency: 'USD',
      openedAt: '2026-12-20T12:00:00.000Z', dueAt: '2026-12-20T12:20:00.000Z', dayMs: 60000
    } });
    expect(NETWORKS).toEqual(['visa', 'mastercard', 'amex', 'jcb']);
    expect(DISPUTE_EVENT_KEYS).toHaveLength(12);
  });
  it.each([
    ['not an object', 'x', 'not_an_object'],
    ['PAN-like value anywhere', ev({ disputeRef: `PDR-${PAN}` }), 'pan_like_value'],
    ['unknown key', ev({ buyerId: 'BYR-AAAA' }), 'unknown_field'],
    ['missing key', (() => { const e = ev(); delete e.dayMs; return e; })(), 'unknown_field'],
    ['schema version', ev({ schemaVersion: 2 }), 'schema_version'],
    ['not simulated', ev({ simulated: false }), 'not_simulated'],
    ['run id', ev({ runId: 'bad run' }), 'run_id'],
    ['event id', ev({ eventId: 'XYZ-1' }), 'event_id'],
    ['dispute ref', ev({ disputeRef: 'REF-1' }), 'dispute_ref'],
    ['checkout id', ev({ checkoutId: 'ORDER-1' }), 'checkout_id'],
    ['network', ev({ network: 'diners' }), 'network'],
    ['reason code', ev({ reasonCode: '99.9' }), 'reason_code'],
    ['negative amount', ev({ amount: { value: -5, currency: 'USD' } }), 'amount'],
    ['zero amount', ev({ amount: { value: 0, currency: 'USD' } }), 'amount'],
    ['fraction of a cent', ev({ amount: { value: 10.005, currency: 'USD' } }), 'amount'],
    ['over the maximum', ev({ amount: { value: 50000.01, currency: 'USD' } }), 'amount'],
    ['currency', ev({ amount: { value: 5, currency: 'EUR' } }), 'amount'],
    ['amount extra key', ev({ amount: { value: 5, currency: 'USD', fx: 1 } }), 'amount'],
    ['opened at', ev({ openedAt: '2026-02-31T00:00:00.000Z' }), 'opened_at'],
    ['due at', ev({ dueAt: 'soon' }), 'due_at'],
    ['day length', ev({ dayMs: 50 }), 'day_ms'],
    ['due before open', ev({ dueAt: '2026-12-20T11:00:00.000Z' }), 'due_before_open'],
    ['window longer than 60 simulated days', ev({ dueAt: '2026-12-20T13:01:00.000Z' }), 'window_too_long']
  ])('rejects %s', (_n, value, reason) => {
    expect(norm(value)).toEqual({ ok: false, reason });
  });
  it('requires the reason predicate (a caller bug fails loudly)', () => {
    expect(() => normalizeDisputeEvent(ev(), {})).toThrow(/isKnownReason/);
  });
});
```

`backend/services/payments/__tests__/dispute-reasons.test.js`:

```js
// Plan P3 Task 2: the committed reason table is valid, unverified (spec §8 rule), covers every network of the synthetic BIN
// table and every category per network.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { REASONS, REASONS_VERSION, reasonCategoryOf, isKnownReason, responseDaysOf, reasonCodesFor } from '../disputes/reasons.js';
import { NETWORKS } from '../../../agents/core/payment-risk/dispute-event.js';
import { REASON_CATEGORIES } from '../../../agents/core/payment-risk/disputes.js';

describe('dispute-reasons-v1', () => {
  it('is unverified, versioned and complete', () => {
    expect(REASONS_VERSION).toBe('dispute-reasons-v1');
    expect(REASONS.verified).toBe(false);
    expect(REASONS.escalateDays).toBe(3);
    expect(REASONS.decisionDays).toBe(5);
    const brands = new Set(JSON.parse(readFileSync(new URL('../config/synthetic-bins.json', import.meta.url), 'utf8')).bins.map(b => b.brand));
    expect([...brands].sort()).toEqual([...NETWORKS].sort());
    for (const n of NETWORKS) for (const c of REASON_CATEGORIES) expect(reasonCodesFor(n, c).length).toBeGreaterThan(0);
  });
  it('looks codes up per network only', () => {
    expect(reasonCategoryOf('visa', '10.4')).toBe('fraud');
    expect(reasonCategoryOf('mastercard', '4837')).toBe('fraud');
    expect(reasonCategoryOf('visa', '4837')).toBeNull();
    expect(reasonCategoryOf('visa', 'constructor')).toBeNull();
    expect(isKnownReason('amex', 'C08')).toBe(true);
    expect(isKnownReason('diners', '10.4')).toBe(false);
    expect(responseDaysOf('fraud')).toBe(20);
    expect(responseDaysOf('nope')).toBeNull();
  });
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npx vitest run backend/agents/core/payment-risk/__tests__/disputes.test.js backend/agents/core/payment-risk/__tests__/dispute-event.test.js backend/services/payments/__tests__/dispute-reasons.test.js`
Expected: FAIL — `Cannot find module '../disputes.js'` (and the two others).

- [ ] **Step 3: Implement**

`backend/agents/core/payment-risk/disputes.js`:

```js
// backend/agents/core/payment-risk/disputes.js
/**
 * The dispute lifecycle (spec §7; plan P3 rulings 3, 4): a pure state machine with deadlines. Domain-neutral: no I/O and
 * no wall clock (callers pass nowMs). `received` is the intake state (the disputed order is not stored yet); the spec's
 * lifecycle opened -> evidence_due -> submitted -> won | lost, plus accepted, starts at `opened`. Every transition names
 * the only actor allowed to make it: submission and acceptance are analyst-only, never automatic; deadlines and decisions
 * are system-only. Deadlines use the dispute's own simulated day length (dayMs; 86,400,000 = real time).
 */
import { canonicalInstant } from './actions.js';

export const DISPUTE_STATES = Object.freeze(['received', 'opened', 'evidence_due', 'submitted', 'won', 'lost', 'accepted']);
export const TERMINAL_STATES = Object.freeze(['won', 'lost', 'accepted']);
/** States in which the response deadline runs (a submitted dispute answered in time). */
export const DEADLINE_STATES = Object.freeze(['opened', 'evidence_due']);
export const REASON_CATEGORIES = Object.freeze(['fraud', 'not_received', 'not_as_described', 'credit_not_processed']);

const move = (from, to, actor) => Object.freeze({ from: Object.freeze(from), to, actor });
export const DISPUTE_TRANSITIONS = Object.freeze({
  open: move(['received'], 'opened', 'system'),
  assemble: move(['opened'], 'evidence_due', 'system'),
  submit: move(['evidence_due'], 'submitted', 'analyst'),
  accept: move(['opened', 'evidence_due'], 'accepted', 'analyst'),
  deadline_missed: move(['opened', 'evidence_due'], 'lost', 'system'),
  decide_won: move(['submitted'], 'won', 'system'),
  decide_lost: move(['submitted'], 'lost', 'system')
});

export const isTerminal = (state) => TERMINAL_STATES.includes(state);

export function transition(state, action, { actor } = {}) {
  const t = Object.hasOwn(DISPUTE_TRANSITIONS, action) ? DISPUTE_TRANSITIONS[action] : null;
  if (!t) return { ok: false, code: 'unknown_action' };
  if (actor !== t.actor) return { ok: false, code: 'actor_mismatch' };
  if (!t.from.includes(state)) return { ok: false, code: 'invalid_transition' };
  return { ok: true, from: state, to: t.to, action };
}

export const DAY_MS_MIN = 100;
export const DAY_MS_MAX = 86400000;
export const validDayMs = (v) => Number.isInteger(v) && v >= DAY_MS_MIN && v <= DAY_MS_MAX;

/** iso + days x dayMs as a canonical UTC ISO instant; null for a bad instant, day count (0..365) or day length. */
export function instantPlusDays(iso, days, dayMs) {
  const c = canonicalInstant(iso);
  if (c === null || !validDayMs(dayMs) || !(Number.isFinite(days) && days >= 0 && days <= 365)) return null;
  return new Date(Date.parse(c) + Math.round(days * dayMs)).toISOString();
}

/** 'none' outside the deadline states; 'invalid' for an unreadable deadline or day length; 'missed' at or after dueAt;
 *  'near' from escalateDays simulated days before dueAt; else 'ok'. */
export function deadlineStatus({ state, nowMs, dueAt, dayMs, escalateDays }) {
  if (!DEADLINE_STATES.includes(state)) return 'none';
  const c = canonicalInstant(dueAt);
  if (c === null || !validDayMs(dayMs) || !Number.isFinite(nowMs)) return 'invalid';
  const due = Date.parse(c);
  if (nowMs >= due) return 'missed';
  return nowMs >= due - escalateDays * dayMs ? 'near' : 'ok';
}

const deepFreeze = (o) => { if (o && typeof o === 'object' && !Object.isFrozen(o)) { Object.values(o).forEach(deepFreeze); Object.freeze(o); } return o; };

/** Validates a reason-code table: unverified (spec §8: identifiers are marked unverified until checked against a repository
 *  source), response days 1..60 per category, escalation shorter than every window, decision delay 1..60, and for each
 *  listed network a code map covering every category with codes of 2-8 characters [A-Z0-9.-]. */
export function validateReasonTable(t, { networks }) {
  const fail = (m) => { throw Object.assign(new Error(`dispute reason table invalid: ${m}`), { code: 'reason_table_invalid' }); };
  if (!t || typeof t !== 'object') fail('not an object');
  if (typeof t.version !== 'string' || !/^[a-z0-9-]{1,40}$/.test(t.version)) fail('version');
  if (t.verified !== false) fail('verified must be false');
  for (const c of REASON_CATEGORIES) if (!(Number.isInteger(t.responseDays?.[c]) && t.responseDays[c] >= 1 && t.responseDays[c] <= 60)) fail(`responseDays.${c}`);
  if (!(Number.isInteger(t.escalateDays) && t.escalateDays >= 1 && t.escalateDays < Math.min(...REASON_CATEGORIES.map(c => t.responseDays[c])))) fail('escalateDays');
  if (!(Number.isInteger(t.decisionDays) && t.decisionDays >= 1 && t.decisionDays <= 60)) fail('decisionDays');
  if (!t.networks || typeof t.networks !== 'object') fail('networks');
  for (const n of Object.keys(t.networks)) if (!networks.includes(n)) fail(`unknown network ${n}`);
  for (const n of networks) {
    const codes = t.networks[n];
    if (!codes || typeof codes !== 'object') fail(`networks.${n}`);
    for (const [code, cat] of Object.entries(codes)) if (!/^[A-Z0-9.-]{2,8}$/.test(code) || !REASON_CATEGORIES.includes(cat)) fail(`networks.${n}.${code}`);
    for (const c of REASON_CATEGORIES) if (!Object.values(codes).includes(c)) fail(`networks.${n} lacks ${c}`);
  }
  return deepFreeze(structuredClone(t));
}
```

`backend/agents/core/payment-risk/dispute-event.js`:

```js
// backend/agents/core/payment-risk/dispute-event.js
/**
 * The payments.disputes wire format (plan P3 rulings 3, 4): one chargeback per event, keyed by the checkout id. Strict:
 * the PAN guard runs first over every value and key, then the exact key set, canonical instants, a positive whole-cent
 * amount (<= MAX_AMOUNT, USD), a reason code the caller's table knows for that network, and a response window
 * (dueAt - openedAt) of at most MAX_RESPONSE_DAYS of the event's own simulated day length. Domain-neutral.
 */
import { findPanLike } from './pan-guard.js';
import { canonicalInstant, centsOf } from './actions.js';
import { CHECKOUT_ID_RE } from './event-schema.js';
import { CURRENCY } from './vocabulary.js';
import { validDayMs } from './disputes.js';
import { RUN_ID_RE } from '../account-security/event-schema.js';

export const NETWORKS = Object.freeze(['visa', 'mastercard', 'amex', 'jcb']);
export const DISPUTE_EVENT_ID_RE = /^PDE-[A-Za-z0-9-]{1,64}$/;
export const DISPUTE_REF_RE = /^PDR-[A-Za-z0-9-]{1,64}$/;
export const MAX_RESPONSE_DAYS = 60;
export const DISPUTE_EVENT_KEYS = Object.freeze(['schemaVersion', 'eventId', 'disputeRef', 'checkoutId', 'runId', 'simulated', 'network', 'reasonCode', 'amount', 'openedAt', 'dueAt', 'dayMs']);

const fail = (reason) => ({ ok: false, reason });
const isObj = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const str = (v, re) => typeof v === 'string' && re.test(v);

export function normalizeDisputeEvent(value, { isKnownReason } = {}) {
  if (typeof isKnownReason !== 'function') throw new Error('normalizeDisputeEvent needs isKnownReason(network, code)');
  if (!isObj(value)) return fail('not_an_object');
  if (findPanLike(value)) return fail('pan_like_value');
  const keys = Object.keys(value);
  if (keys.length !== DISPUTE_EVENT_KEYS.length || !keys.every(k => DISPUTE_EVENT_KEYS.includes(k))) return fail('unknown_field');
  if (value.schemaVersion !== 1) return fail('schema_version');
  if (value.simulated !== true) return fail('not_simulated');
  if (!str(value.runId, RUN_ID_RE)) return fail('run_id');
  if (!str(value.eventId, DISPUTE_EVENT_ID_RE)) return fail('event_id');
  if (!str(value.disputeRef, DISPUTE_REF_RE)) return fail('dispute_ref');
  if (!str(value.checkoutId, CHECKOUT_ID_RE)) return fail('checkout_id');
  if (!NETWORKS.includes(value.network)) return fail('network');
  if (typeof value.reasonCode !== 'string' || !isKnownReason(value.network, value.reasonCode)) return fail('reason_code');
  const m = value.amount;
  const cents = isObj(m) ? centsOf(m.value) : null;
  if (!isObj(m) || Object.keys(m).length !== 2 || cents === null || Math.abs(cents - m.value * 100) > 1e-6 || m.currency !== CURRENCY) return fail('amount');
  const openedAt = canonicalInstant(value.openedAt);
  if (!openedAt) return fail('opened_at');
  const dueAt = canonicalInstant(value.dueAt);
  if (!dueAt) return fail('due_at');
  if (!validDayMs(value.dayMs)) return fail('day_ms');
  const span = Date.parse(dueAt) - Date.parse(openedAt);
  if (!(span > 0)) return fail('due_before_open');
  if (span > MAX_RESPONSE_DAYS * value.dayMs) return fail('window_too_long');
  return {
    ok: true,
    event: {
      eventId: value.eventId, disputeRef: value.disputeRef, checkoutId: value.checkoutId, runId: value.runId, simulated: true,
      network: value.network, reasonCode: value.reasonCode, amount: m.value, amountCents: cents, currency: CURRENCY, openedAt, dueAt, dayMs: value.dayMs
    }
  };
}
```

`backend/services/payments/config/dispute-reasons-v1.json`:

```json
{
  "version": "dispute-reasons-v1",
  "verified": false,
  "note": "Reason codes follow the public naming of the card networks where known (Visa 10.4 / 13.x, Mastercard 48xx, Amex F/C codes); the JCB codes are invented placeholders. None is verified against a repository source (spec §8 coverage rule). Response and decision windows are in SIMULATED days (each dispute event carries its own day length).",
  "responseDays": { "fraud": 20, "not_received": 30, "not_as_described": 30, "credit_not_processed": 30 },
  "escalateDays": 3,
  "decisionDays": 5,
  "networks": {
    "visa": { "10.4": "fraud", "13.1": "not_received", "13.3": "not_as_described", "13.6": "credit_not_processed" },
    "mastercard": { "4837": "fraud", "4855": "not_received", "4853": "not_as_described", "4860": "credit_not_processed" },
    "amex": { "F29": "fraud", "C08": "not_received", "C32": "not_as_described", "C02": "credit_not_processed" },
    "jcb": { "J-FR": "fraud", "J-NR": "not_received", "J-ND": "not_as_described", "J-CR": "credit_not_processed" }
  }
}
```

`backend/services/payments/disputes/reasons.js`:

```js
// backend/services/payments/disputes/reasons.js — the committed reason-code table (plan P3 Task 2), validated at load by the
// core (a bad file fails the import: disputes boot reports config_invalid:<code>, ingestion and prevention are unaffected).
import { readFileSync } from 'fs';
import { validateReasonTable } from '../../../agents/core/payment-risk/disputes.js';
import { NETWORKS } from '../../../agents/core/payment-risk/dispute-event.js';

export const REASONS = validateReasonTable(JSON.parse(readFileSync(new URL('../config/dispute-reasons-v1.json', import.meta.url), 'utf8')), { networks: NETWORKS });
export const REASONS_VERSION = REASONS.version;
export const reasonCategoryOf = (network, code) => (typeof network === 'string' && typeof code === 'string' && Object.hasOwn(REASONS.networks, network) && Object.hasOwn(REASONS.networks[network], code) ? REASONS.networks[network][code] : null);
export const isKnownReason = (network, code) => reasonCategoryOf(network, code) !== null;
export const responseDaysOf = (category) => (Object.hasOwn(REASONS.responseDays, category) ? REASONS.responseDays[category] : null);
export const reasonCodesFor = (network, category) => Object.entries(REASONS.networks[network] || {}).filter(([, c]) => c === category).map(([code]) => code).sort();
```

`backend/services/payments/__tests__/helpers/dispute-events.js`:

```js
// Wire-format payments.disputes events for unit tests (plan P3 Tasks 2, 6-11). A fraud chargeback (visa 10.4) on the
// helpers/events.js checkout: $49.99, opened 2026-12-20T12:00Z, due 20 simulated days later at one simulated day per minute.
export const DISPUTE_OPENED = '2026-12-20T12:00:00.000Z';
export const DISPUTE_DUE = '2026-12-20T12:20:00.000Z';
export function disputeEvent(over = {}) {
  return {
    schemaVersion: 1, eventId: 'PDE-TEST-000001', disputeRef: 'PDR-TEST-000001', checkoutId: 'CHK-TEST-000001', runId: 'PSIM-TEST', simulated: true,
    network: 'visa', reasonCode: '10.4', amount: { value: 49.99, currency: 'USD' }, openedAt: DISPUTE_OPENED, dueAt: DISPUTE_DUE, dayMs: 60000, ...over
  };
}
```

`label-wall.test.js` (line 12-14): `DETECTION_ENTRIES` gains `'disputes/reasons.js'`; the core list gains `'disputes.js', 'dispute-event.js'`.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npx vitest run backend/agents/core/payment-risk backend/services/payments/__tests__/dispute-reasons.test.js backend/services/payments/__tests__/label-wall.test.js`
Expected: PASS (including `import-boundary.test.js`: the two core files import only core modules and `account-security/event-schema.js`; `no-pan.test.js`).

- [ ] **Step 5: Run the full unit command and commit**

```bash
git add backend/agents/core/payment-risk/disputes.js backend/agents/core/payment-risk/dispute-event.js backend/agents/core/payment-risk/__tests__/disputes.test.js backend/agents/core/payment-risk/__tests__/dispute-event.test.js backend/services/payments/config/dispute-reasons-v1.json backend/services/payments/disputes/reasons.js backend/services/payments/__tests__/dispute-reasons.test.js backend/services/payments/__tests__/helpers/dispute-events.js backend/services/payments/__tests__/label-wall.test.js
git commit -m "feat(payments): core dispute state machine with deadlines, payments.disputes normalizer, reason-code table

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---
### Task 3: Simulator — delayed chargebacks with reason codes and deadlines on a compressed clock (label wall intact)

**Implementer:** sonnet.

**Files:**
- Create: `backend/services/payments/simulator/disputes.js`, `backend/services/payments/simulator/dispute-writer.js`
- Modify: `backend/services/payments/simulator/plan-builder.js:28-51` (`finalize` also returns `checkouts`), `backend/services/payments/simulator/plan.js:26-55` (`disputes` option and plan key), `backend/services/payments/simulator/cli.js` (`--disputes`, `--dispute-day-ms`, injectable `sleep`)
- Test: `backend/services/payments/__tests__/simulator-disputes.test.js` (create); `backend/services/payments/__tests__/simulator-cli.test.js` (two cases added)

**Interfaces:**
- Consumes: `reasonCodesFor`, `responseDaysOf` (Task 2), `REASON_CATEGORIES`, `validDayMs` (Task 2 core), `NETWORKS`, `normalizeDisputeEvent` (tests), `createRng` (`services/ato/simulator/rng.js:7`, imported unchanged), `runTag`, `seq6` (`simulator/ids.js`), `DISPUTES_TOPIC` (`constants.js:3`).
- Produces: `PlanBuilder.finalize() → { events, labels, checkouts: [{ checkoutId, tsMs, amount, brand, issuer: { decision, liabilityShift } }] }`; `planRun({ …, disputes = true }) → { …, disputes: [{ eventId, disputeRef, checkoutId, network, reasonCode, amount, delayDays, responseDays }] }` (events, labels, counts unchanged); `DISPUTE_RATES`, `REASON_MIX`, `DELAY_DAYS = [2, 25]`, `planDisputes({ runId, seed, checkouts, labels })`, `ensureDisputeCoverage({ rng, picked, benignFree })`; `writeDisputes({ plan, produce, dayMs, now, sleep }) → { produced }` producing to `payments.disputes` keyed by checkout id; CLI flags `--disputes` (opt-in) and `--dispute-day-ms N` (100–86,400,000, default 60,000).

- [ ] **Step 1: Write the failing test** `backend/services/payments/__tests__/simulator-disputes.test.js`

```js
// Plan P3 Task 3 (rulings 3, 4): delayed chargebacks are seeded, pattern-dependent, mechanism-consistent (approved only;
// no fraud chargeback after a liability shift), leave the P1/P2 events byte-identical, and never encode the pattern.
import { describe, it, expect } from 'vitest';
import { planRun, PATTERNS } from '../simulator/plan.js';
import { DISPUTE_RATES, DELAY_DAYS } from '../simulator/disputes.js';
import { writeDisputes } from '../simulator/dispute-writer.js';
import { createKeyedHasher } from '../../../agents/core/payment-risk/hashing.js';
import { normalizeDisputeEvent } from '../../../agents/core/payment-risk/dispute-event.js';
import { REASON_CATEGORIES } from '../../../agents/core/payment-risk/disputes.js';
import { isKnownReason, reasonCategoryOf } from '../disputes/reasons.js';
import { CHECKOUT_TOPIC, ISSUER_TOPIC, DISPUTES_TOPIC } from '../constants.js';
import { TEST_KEY } from './helpers/events.js';

const ANCHOR = Date.parse('2026-12-10T12:00:00.000Z');
const merchants = Array.from({ length: 8 }, (_, i) => `SLR-DSP-${i + 1}`);
const plan = (seed, over = {}) => planRun({ runId: `PSIM-${seed}_20261210T1200`, seed, hasher: createKeyedHasher(TEST_KEY), merchants, buyers: 150, anchorMs: ANCHOR, minutes: 60, historyDays: 14, patterns: [...PATTERNS], ...over });
const checkoutsOf = (p) => new Map(p.events.filter(e => e.topic === CHECKOUT_TOPIC).map(e => [e.value.checkoutId, e.value]));
const issuersOf = (p) => new Map(p.events.filter(e => e.topic === ISSUER_TOPIC).map(e => [e.value.checkoutId, e.value]));
const patternOf = (p) => new Map(p.labels.flatMap(l => l.checkoutIds.map(id => [id, l.pattern])));

describe('planned chargebacks', () => {
  const p = plan(1101);
  it('are deterministic and leave the checkout and issuer events and the labels byte-identical', () => {
    expect(plan(1101).disputes).toEqual(p.disputes);
    const without = plan(1101, { disputes: false });
    expect(without.disputes).toEqual([]);
    expect(without.events).toEqual(p.events);
    expect(without.labels).toEqual(p.labels);
    expect(without.counts).toEqual(p.counts);
    expect(p.disputes.length).toBeGreaterThan(5);
  });
  it('only approved checkouts are charged back, for their full amount, on their card brand; no fraud code after a liability shift', () => {
    const co = checkoutsOf(p); const iss = issuersOf(p);
    for (const d of p.disputes) {
      expect(iss.get(d.checkoutId).decision).toBe('approved');
      expect(d.amount).toBe(co.get(d.checkoutId).amount.value);
      expect(isKnownReason(d.network, d.reasonCode)).toBe(true);
      if (iss.get(d.checkoutId).liabilityShift === true) expect(reasonCategoryOf(d.network, d.reasonCode)).not.toBe('fraud');
    }
    expect(new Set(p.disputes.map(d => d.checkoutId)).size).toBe(p.disputes.length);
  });
  it('rates follow the pattern (friendly fraud and stolen cards dispute, legitimate checkouts rarely)', () => {
    const pat = patternOf(p);
    const disputed = new Set(p.disputes.map(d => d.checkoutId));
    const approved = [...issuersOf(p).values()].filter(i => i.decision === 'approved').map(i => i.checkoutId);
    const rate = (group) => { const ids = approved.filter(id => (pat.get(id) ?? 'benign') === group); return ids.length ? ids.filter(id => disputed.has(id)).length / ids.length : null; };
    expect(rate('friendly_fraud')).toBeGreaterThanOrEqual(0.6);   // 1.0 minus liability-shift suppression is impossible for owners: they switch code
    expect(rate('benign')).toBeLessThan(0.05);
    expect(DISPUTE_RATES.benign).toBeLessThan(DISPUTE_RATES.stolen_card);
  });
  it.each([1101, 1102, 1103])('label wall (seed %i): every reason category occurs on legitimate checkouts; one delay range for all; ids name no pattern', (seed) => {
    const q = plan(seed);
    const pat = patternOf(q);
    const benignCats = new Set(q.disputes.filter(d => !pat.has(d.checkoutId)).map(d => reasonCategoryOf(d.network, d.reasonCode)));
    expect([...benignCats].sort()).toEqual([...REASON_CATEGORIES].sort());
    for (const d of q.disputes) {
      expect(d.delayDays).toBeGreaterThanOrEqual(DELAY_DAYS[0]);
      expect(d.delayDays).toBeLessThanOrEqual(DELAY_DAYS[1]);
      expect(JSON.stringify(d)).not.toMatch(new RegExp(PATTERNS.join('|') + '|benign|friendly|stolen|ring', 'i'));
    }
    const delays = q.disputes.map(d => d.delayDays);
    expect([...delays].sort((a, b) => a - b)).toEqual(delays);   // ids are numbered in delay order, never by pattern
  });
});

describe('writeDisputes (compressed clock)', () => {
  it('produces each chargeback at start + delayDays x dayMs with openedAt / dueAt on that clock; every event is valid', async () => {
    const p = plan(1102);
    let t = Date.parse('2026-12-20T12:00:00.000Z');
    const start = t;
    const produced = [];
    const r = await writeDisputes({ plan: p, dayMs: 1000, now: () => t, sleep: async (ms) => { t += ms; }, produce: async (topic, key, value) => { produced.push({ topic, key, value, at: t }); } });
    expect(r.produced).toBe(p.disputes.length);
    produced.forEach((x, i) => {
      const d = p.disputes[i];
      expect(x.topic).toBe(DISPUTES_TOPIC);
      expect(x.key).toBe(d.checkoutId);
      expect(x.at).toBe(start + d.delayDays * 1000);
      expect(x.value.openedAt).toBe(new Date(x.at).toISOString());
      expect(Date.parse(x.value.dueAt) - x.at).toBe(d.responseDays * 1000);
      expect(normalizeDisputeEvent(x.value, { isKnownReason })).toMatchObject({ ok: true });
    });
  });
  it('refuses a bad day length before producing anything', async () => {
    const produce = async () => { throw new Error('must not produce'); };
    await expect(writeDisputes({ plan: plan(1103), dayMs: 5, produce })).rejects.toMatchObject({ code: 'invalid_day_ms' });
  });
});
```

Add to `backend/services/payments/__tests__/simulator-cli.test.js` (inside `describe('payments:simulate', …)`):

```js
  it('P3: --disputes is opt-in, --dispute-day-ms is bounded and needs --disputes', () => {
    expect(parseOptions({ seed: '5' }, NOW)).toMatchObject({ disputes: false, disputeDayMs: 60000 });
    expect(parseOptions({ seed: '5', disputes: true, 'dispute-day-ms': '2000' }, NOW)).toMatchObject({ disputes: true, disputeDayMs: 2000 });
    expect(() => parseOptions({ seed: '5', disputes: true, 'dispute-day-ms': '50' }, NOW)).toThrow(/--dispute-day-ms/);
    expect(() => parseOptions({ seed: '5', 'dispute-day-ms': '2000' }, NOW)).toThrow(/needs --disputes/);
  });
  it('P3: a run with --disputes produces the planned chargebacks after the checkouts (sleep injected)', async () => {
    const d = await deps();
    const produce = vi.fn(async () => {});
    d.getStreamingBackend = vi.fn(async () => ({ produce }));
    const out = []; const err = [];
    const code = await main(['--seed', '5', '--disputes', '--dispute-day-ms', '100'], { env: { PAYMENTS_HASH_KEY: TEST_KEY }, out: (m) => out.push(m), err: (m) => err.push(m), now: () => NOW, deps: d, sleep: async () => {} });
    expect(code).toBe(0);
    const topics = produce.mock.calls.map(c => c[0]);
    const first = topics.indexOf('payments.disputes');
    expect(first).toBeGreaterThan(0);
    expect(topics.slice(first).every(t => t === 'payments.disputes')).toBe(true);
    expect(out.join('\n')).toMatch(/"disputesProduced":\d+/);
  });
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npx vitest run backend/services/payments/__tests__/simulator-disputes.test.js backend/services/payments/__tests__/simulator-cli.test.js`
Expected: FAIL — `Cannot find module '../simulator/disputes.js'`; the CLI cases fail on the missing options.

- [ ] **Step 3: Implement**

`backend/services/payments/simulator/disputes.js`:

```js
// backend/services/payments/simulator/disputes.js
/**
 * Delayed chargebacks (spec §5 "disputes added in P3"; plan P3 rulings 3, 4). Pure and seeded: planned from the finalized
 * checkouts and labels of one plan with their own random stream, so the checkout and issuer events (and every P1/P2
 * calibration or evaluation result) are byte-identical with or without disputes. Rates are pattern-dependent (the
 * simulator may know the truth); the emitted event never names a pattern: reason codes are network vocabulary shared with
 * legitimate disputes, every reason category also occurs on legitimate checkouts on every plan (ensureDisputeCoverage),
 * the delay range is the same for every checkout and ids are numbered in delay order. Only approved checkouts can be
 * charged back. A fraud-category chargeback is not raised on a checkout whose liability shifted to the issuer
 * (authenticated cardholder); a card owner (legitimate or friendly fraud) files a not-received claim instead.
 */
import { createRng } from '../../ato/simulator/rng.js';
import { reasonCodesFor, responseDaysOf } from '../disputes/reasons.js';
import { REASON_CATEGORIES } from '../../../agents/core/payment-risk/disputes.js';
import { NETWORKS } from '../../../agents/core/payment-risk/dispute-event.js';
import { runTag, seq6 } from './ids.js';

export const DISPUTE_RATES = Object.freeze({ benign: 0.006, friendly_fraud: 1, stolen_card: 0.9, reshipping_ring: 0.8, ato_linked_spend: 0.85, card_testing: 0.25, bin_attack: 0.25 });
export const REASON_MIX = Object.freeze({
  benign: Object.freeze([['not_received', 40], ['not_as_described', 30], ['credit_not_processed', 20], ['fraud', 10]]),
  friendly_fraud: Object.freeze([['fraud', 60], ['not_received', 30], ['not_as_described', 10]]),
  impostor: Object.freeze([['fraud', 100]])
});
export const DELAY_DAYS = Object.freeze([2, 25]);
const OWNER_GROUPS = new Set(['benign', 'friendly_fraud']);

function categoryFor(rng, group, checkout) {
  const mix = group === 'benign' ? REASON_MIX.benign : group === 'friendly_fraud' ? REASON_MIX.friendly_fraud : REASON_MIX.impostor;
  const cat = rng.weighted(mix);
  if (cat !== 'fraud' || checkout.issuer.liabilityShift !== true) return cat;
  return OWNER_GROUPS.has(group) ? 'not_received' : null;
}

/** Every reason category has at least one legitimate chargeback on every plan (leakage gate): a missing category goes to a
 *  random undisputed legitimate approved checkout (fraud needs one whose liability did not shift). Mutates `picked`. */
export function ensureDisputeCoverage({ rng, picked, benignFree }) {
  for (const category of REASON_CATEGORIES) {
    if (picked.some(p => p.group === 'benign' && p.category === category)) continue;
    const taken = new Set(picked.map(p => p.c.checkoutId));
    const pool = benignFree.filter(c => !taken.has(c.checkoutId) && (category !== 'fraud' || c.issuer.liabilityShift !== true));
    const c = rng.pick(pool);
    if (c) picked.push({ c, category, group: 'benign' });
  }
  return picked;
}

export function planDisputes({ runId, seed, checkouts, labels }) {
  const rng = createRng(`${seed}:disputes`);
  const patternOf = new Map(labels.flatMap(l => l.checkoutIds.map(id => [id, l.pattern])));
  const picked = [];
  const benignFree = [];
  for (const c of checkouts) {   // ts order (finalize)
    if (c.issuer?.decision !== 'approved' || !NETWORKS.includes(c.brand)) continue;
    const group = patternOf.get(c.checkoutId) ?? 'benign';
    if (!rng.chance(DISPUTE_RATES[group] ?? 0)) { if (group === 'benign') benignFree.push(c); continue; }
    const category = categoryFor(rng, group, c);
    if (category) picked.push({ c, category, group });
  }
  ensureDisputeCoverage({ rng, picked, benignFree });
  const timed = picked.map(p => ({ ...p, delayDays: rng.int(DELAY_DAYS[0], DELAY_DAYS[1]), reasonCode: rng.pick(reasonCodesFor(p.c.brand, p.category)) }));
  timed.sort((a, b) => a.delayDays - b.delayDays || a.c.tsMs - b.c.tsMs || a.c.checkoutId.localeCompare(b.c.checkoutId));
  const tag = runTag(runId);
  return timed.map((p, i) => ({
    eventId: `PDE-${tag}-${seq6(i + 1)}`, disputeRef: `PDR-${tag}-${seq6(i + 1)}`, checkoutId: p.c.checkoutId, network: p.c.brand,
    reasonCode: p.reasonCode, amount: p.c.amount, delayDays: p.delayDays, responseDays: responseDaysOf(p.category)
  }));
}
```

`backend/services/payments/simulator/dispute-writer.js`:

```js
// backend/services/payments/simulator/dispute-writer.js — produces a plan's chargebacks on the compressed clock (plan P3
// ruling 4): each at start + delayDays x dayMs, stamped openedAt = its production time and dueAt = openedAt + responseDays x
// dayMs, keyed by the checkout id. The process must stay alive until the last one (the CLI prints when that is); an
// interrupted run leaves the remaining chargebacks unproduced (re-run with a new seed, or clean the run up).
import { DISPUTES_TOPIC } from '../constants.js';
import { validDayMs } from '../../../agents/core/payment-risk/disputes.js';
import { CURRENCY } from '../../../agents/core/payment-risk/vocabulary.js';

export async function writeDisputes({ plan, produce, dayMs, now = Date.now, sleep = (ms) => new Promise(r => setTimeout(r, ms)) }) {
  if (!validDayMs(dayMs)) throw Object.assign(new Error('invalid_day_ms'), { code: 'invalid_day_ms' });
  const start = now();
  let produced = 0;
  for (const d of plan.disputes) {   // already in delay order
    const wait = start + d.delayDays * dayMs - now();
    if (wait > 0) await sleep(wait);
    const openedMs = now();
    await produce(DISPUTES_TOPIC, d.checkoutId, {
      schemaVersion: 1, eventId: d.eventId, disputeRef: d.disputeRef, checkoutId: d.checkoutId, runId: plan.runId, simulated: true,
      network: d.network, reasonCode: d.reasonCode, amount: { value: d.amount, currency: CURRENCY },
      openedAt: new Date(openedMs).toISOString(), dueAt: new Date(openedMs + d.responseDays * dayMs).toISOString(), dayMs
    });
    produced++;
  }
  return { produced };
}
```

`backend/services/payments/simulator/plan-builder.js` — in `finalize()` replace the final `return` (line 50) with:

```js
    // P3: the finalized checkouts (ids assigned) for the dispute planner; mechanism fields only, never a label.
    const checkouts = ordered.map(it => ({ checkoutId: it.checkoutId, tsMs: it.tsMs, amount: it.amount, brand: it.card.info?.brand ?? null, issuer: { decision: it.issuer.decision, liabilityShift: it.issuer.liabilityShift === true } }));
    return { events: events.map(({ topic, key, value }) => ({ topic, key, value })), labels, checkouts };
```

`backend/services/payments/simulator/plan.js` — signature gains `disputes = true`; replace line 48 `const { events, labels } = b.finalize();` with `const { events, labels, checkouts } = b.finalize();`; add `import { planDisputes } from './disputes.js';`; the returned object gains `disputes: disputes ? planDisputes({ runId, seed, checkouts, labels }) : []` (after `labels`); update the header comment ("… patterns, atoLinked, disputes) -> identical plan; P3 adds `disputes`, planned after finalize from their own random stream").

`backend/services/payments/simulator/cli.js`:
- imports: `import { writeDisputes } from './dispute-writer.js';` and `import { DAY_MS_MIN, DAY_MS_MAX } from '../../../agents/core/payment-risk/disputes.js';`
- `FLAGS` gains `disputes: 'boolean', 'dispute-day-ms': 'value'`.
- `USAGE` gains, after `--wait`: `  --disputes        also produce the planned chargebacks on the compressed clock (opt-in; the process stays up until the last one)` and `  --dispute-day-ms N one simulated day in ms for --disputes (${DAY_MS_MIN}-${DAY_MS_MAX}, default 60000)`; the first line gains `[--disputes [--dispute-day-ms N]]`.
- `parseOptions` (run mode) — before the `return`:

```js
  if (values['dispute-day-ms'] !== undefined && values.disputes !== true) throw new Error('--dispute-day-ms needs --disputes');
  const disputeDayMs = int(values['dispute-day-ms'], 'dispute-day-ms', DAY_MS_MIN, DAY_MS_MAX, 60000);
```

  and the returned object gains `disputes: values.disputes === true, disputeDayMs`.
- `main(argv, { env, out, err, now, deps, sleep = (ms) => new Promise(r => setTimeout(r, ms)) })`; after the `--wait` block (before `return 0`):

```js
    if (opts.disputes) {
      const last = plan.disputes.at(-1);
      out(JSON.stringify({ runId, disputesPlanned: plan.disputes.length, dayMs: opts.disputeDayMs, lastInMs: last ? last.delayDays * opts.disputeDayMs : 0 }));
      const w = await writeDisputes({ plan, dayMs: opts.disputeDayMs, now, sleep, produce: (topic, k, value) => streaming.produce(topic, k, value) });
      out(JSON.stringify({ runId, disputesProduced: w.produced }));
    }
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npx vitest run backend/services/payments/__tests__/simulator-disputes.test.js backend/services/payments/__tests__/simulator-cli.test.js backend/services/payments/__tests__/simulator-plan.test.js backend/services/payments/__tests__/simulator-leakage.test.js backend/services/payments/__tests__/simulator-validity.test.js backend/evaluation/payments`
Expected: PASS — the P1 plan/leakage/validity tests and every `evaluation/payments` test (calibration, prevention selection reproduction) unchanged, because the checkout and issuer events are byte-identical.

- [ ] **Step 5: Run the full unit command and commit**

```bash
git add backend/services/payments/simulator/disputes.js backend/services/payments/simulator/dispute-writer.js backend/services/payments/simulator/plan-builder.js backend/services/payments/simulator/plan.js backend/services/payments/simulator/cli.js backend/services/payments/__tests__/simulator-disputes.test.js backend/services/payments/__tests__/simulator-cli.test.js
git commit -m "feat(payments): simulator plans delayed chargebacks with reason codes and deadlines (opt-in compressed clock)

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---
### Task 4: Ledger adapter — idempotent, balanced postings through the existing ledger; ledger additions; admin gate on the ledger mutation routes; ledger rows in run cleanup

**Implementer:** opus (money / ledger).

**Files:**
- Modify: `backend/services/financial-platform/services/ledger.js:7-15,24-44,302-327` (account `FRAUD_LOSS`, four transaction types, its description, named exports `ACCOUNT_TYPES`, `TRANSACTION_TYPES`)
- Modify: `backend/services/financial-platform/api/financial-routes.js:19,156,166,176,186` (import `requireSafetyAdmin`; gate the four mutation routes)
- Create: `backend/services/payments/disputes/ids.js`, `backend/services/payments/disputes/ledger-adapter.js`
- Modify: `backend/services/payments/simulator/cleanup.js` (ledger rows of a run by posting key; `financial_ledger` in the counts)
- Test: `backend/services/payments/__tests__/ledger-adapter.test.js`, `backend/services/financial-platform/__tests__/ledger-routes.test.js` (create); `label-wall.test.js` (DETECTION_ENTRIES gain `disputes/ids.js`, `disputes/ledger-adapter.js`); exact key sets (R7): `RUN_TABLES` is unchanged in Task 4 (the ledger is not a run-tagged table), so `migration-027/028.test.js` and `simulator-runner.test.js` stay as Task 1 left them; the `countRunRows` key sets in `payments-1.integration.js:201` and `payments-2.integration.js:464` gain `'financial_ledger'`

**Interfaces:**
- Consumes: `FinancialLedger.record({ type, amount, currency, reference, metadata, description }) → { entryId, debit: { entryId, account }, credit: { entryId, account } }` (`ledger.js:58-124`); `toLetters` (`hashing.js`); `rowData`, `queryAllWhere` (`account-security/fields.js`); `isMissingDisputeTable` (Task 1); `requireSafetyAdmin` (`trust-safety/api/admin-auth.js:12`).
- Produces (`disputes/ids.js`): `disputeIdFor(disputeRef)`, `evidenceIdFor(disputeId)`, `lossIdFor(source, ref)`, `postingKeyFor(kind, ref)`, `disputeCaseIdFor(disputeId)`, `disputeRiskEventIdFor(kind, ref)`, `DISPUTE_ID_RE = /^PDS-[a-p]{20}$/`, `LOSS_ID_RE = /^PLS-[a-p]{20}$/`, `POSTING_KEY_RE = /^PLG-[a-p]{20}$/`, `createKeyedLock() → withLock(key, fn)`.
- Produces (`disputes/ledger-adapter.js`): `LEDGER_SOURCE = 'payments'`, `POSTING_KINDS` (`opened`, `won`, `lost`, `accepted`, `write_off`, `refund`), `TERMINAL_POSTINGS = ['won','lost','accepted']`, `FINAL_POSTING_STATUSES = ['posted','imbalanced','refused']`, `class PostingRefused extends Error { code }`, `postingRefusal({ kind, amountCents, maxCents, prior }) → null|code`, `class PaymentsLedger { constructor({ getDb, ledger?, clock? }); post({ kind, ref, amountCents, maxCents, prior?, simulated }) → Promise<{ status: 'posted'|'exists'|'imbalanced', record: { kind, postingKey, status, amountCents, entryId, entryIds, at } }>; rowsOf(postingKey) → rows; status() }`. Refusal codes: `unknown_kind`, `amount_invalid`, `max_invalid`, `over_amount`, `opened_not_posted`, `already_reversed`, `already_terminal`, `reversal_mismatch`, `ref_invalid`.
- Produces (`ledger.js`): `export { ACCOUNT_TYPES, TRANSACTION_TYPES }`; new account `FRAUD_LOSS`; types `DISPUTE_OPENED`, `DISPUTE_LOSS`, `FRAUD_WRITE_OFF`, `FRAUD_REFUND`.
- Produces (`cleanup.js`): `countRunRows` / `cleanupRun` results gain `financial_ledger`; cleanup refuses (`not_simulated`) a ledger row of a run's posting key unless `metadata.source === 'payments'` and `metadata.simulated === true`.

- [ ] **Step 1: Write the failing tests**

`backend/services/payments/__tests__/ledger-adapter.test.js`:

```js
// Plan P3 Task 4 (R2, rulings 1, 2, 14): payments postings through the REAL FinancialLedger (its database-factory import is
// pointed at a fake query db). Balanced pairs, idempotent per (subject, kind), refused before any write on every
// adversarial money path, no identifier in ledger rows.
import { describe, it, expect, vi, beforeEach } from 'vitest';
const { dbRef } = vi.hoisted(() => ({ dbRef: { current: null } }));
vi.mock('../../../shared/common/database-factory.js', () => ({ getDbOps: () => dbRef.current }));
import ledgerModule, { ACCOUNT_TYPES, TRANSACTION_TYPES } from '../../financial-platform/services/ledger.js';
import { PaymentsLedger, PostingRefused, postingRefusal, POSTING_KINDS } from '../disputes/ledger-adapter.js';
import { postingKeyFor, POSTING_KEY_RE, disputeIdFor, DISPUTE_ID_RE, createKeyedLock } from '../disputes/ids.js';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';
import { findPanLike } from '../../../agents/core/payment-risk/pan-guard.js';

const { FinancialLedger } = ledgerModule;
const D = disputeIdFor('PDR-TEST-000001');
let db, pl;
beforeEach(() => {
  db = fakeQueryDb();
  dbRef.current = db;
  pl = new PaymentsLedger({ getDb: () => db, ledger: new FinancialLedger(), clock: () => Date.parse('2026-12-20T12:00:00.000Z') });
});
const rows = () => [...(db.tables.get('financial_ledger')?.values() || [])].map(r => r.data);
const net = (account) => rows().filter(r => r.accountType === account).reduce((s, r) => s + (r.entryType === 'CREDIT' ? 1 : -1) * Math.round(r.amount * 100), 0);
const opened = async (cents = 4999) => (await pl.post({ kind: 'opened', ref: D, amountCents: cents, maxCents: cents, simulated: true })).record;

describe('ledger additions (ruling 2)', () => {
  it('adds FRAUD_LOSS and four balanced dispute / loss types; existing types unchanged', () => {
    expect(ACCOUNT_TYPES).toEqual(['SELLER_WALLET', 'SELLER_ESCROW', 'SELLER_RESERVE', 'PLATFORM_REVENUE', 'PLATFORM_ESCROW', 'SETTLEMENT', 'SUSPENSE', 'FRAUD_LOSS']);
    expect(TRANSACTION_TYPES.DISPUTE_OPENED).toMatchObject({ debit: 'SUSPENSE', credit: 'SETTLEMENT' });
    expect(TRANSACTION_TYPES.DISPUTE_LOSS).toMatchObject({ debit: 'FRAUD_LOSS', credit: 'SUSPENSE' });
    expect(TRANSACTION_TYPES.FRAUD_WRITE_OFF).toMatchObject({ debit: 'FRAUD_LOSS', credit: 'PLATFORM_ESCROW' });
    expect(TRANSACTION_TYPES.FRAUD_REFUND).toMatchObject({ debit: 'FRAUD_LOSS', credit: 'SETTLEMENT' });
    expect(TRANSACTION_TYPES.CHARGEBACK).toMatchObject({ debit: 'SELLER_RESERVE', credit: 'SETTLEMENT' });
    expect(TRANSACTION_TYPES.REVERSAL).toMatchObject({ debit: null, credit: null });
    expect(new FinancialLedger().getAccountTypes().find(a => a.type === 'FRAUD_LOSS').description).toMatch(/loss/i);
  });
});

describe('balanced postings', () => {
  it('opened then lost: two pairs; SUSPENSE nets to zero; FRAUD_LOSS carries the loss; the ledger reconciles', async () => {
    const o = await opened();
    expect(o).toMatchObject({ kind: 'opened', status: 'posted', amountCents: 4999, postingKey: postingKeyFor('opened', D) });
    const l = await pl.post({ kind: 'lost', ref: D, amountCents: 4999, maxCents: 4999, prior: { opened: o }, simulated: true });
    expect(l.status).toBe('posted');
    expect(rows()).toHaveLength(4);
    expect(net('SUSPENSE')).toBe(0);
    expect(net('FRAUD_LOSS')).toBe(-4999);
    expect(net('SETTLEMENT')).toBe(4999);
    const rec = await new FinancialLedger().reconcile();
    expect(rec).toMatchObject({ balanced: true, orphanedEntries: [] });
  });
  it('opened then won: the reversal swaps the accounts of the opened pair (what ledger.reverse writes) and nets every account to zero', async () => {
    const o = await opened();
    const w = await pl.post({ kind: 'won', ref: D, amountCents: 4999, maxCents: 4999, prior: { opened: o }, simulated: true });
    expect(w.status).toBe('posted');
    const reversal = rows().filter(r => r.transactionType === 'REVERSAL');
    expect(reversal.map(r => [r.entryType, r.accountType]).sort()).toEqual([['CREDIT', 'SUSPENSE'], ['DEBIT', 'SETTLEMENT']]);
    expect(reversal[0].metadata).toMatchObject({ originalEntryId: o.entryId, reversalReason: 'dispute_won' });
    for (const a of ['SUSPENSE', 'SETTLEMENT']) expect(net(a)).toBe(0);
  });
  it('write-off and refund are balanced losses keyed by checkout', async () => {
    await pl.post({ kind: 'write_off', ref: 'CHK-TEST-000001', amountCents: 1000, maxCents: 4999, simulated: true });
    await pl.post({ kind: 'refund', ref: 'CHK-TEST-000002', amountCents: 2500, maxCents: 2500, simulated: true });
    expect(net('FRAUD_LOSS')).toBe(-3500);
    expect((await new FinancialLedger().reconcile()).balanced).toBe(true);
  });
});

describe('idempotency per (subject, kind) — double posting', () => {
  it('a stored posted record answers exists without touching the ledger', async () => {
    const o = await opened();
    const again = await pl.post({ kind: 'opened', ref: D, amountCents: 4999, maxCents: 4999, prior: { opened: o }, simulated: true });
    expect(again).toEqual({ status: 'exists', record: o });
    expect(rows()).toHaveLength(2);
  });
  it('a crash after the write (no stored record) adopts the pair found by reference instead of writing a second one', async () => {
    const o = await opened();
    const again = await pl.post({ kind: 'opened', ref: D, amountCents: 4999, maxCents: 4999, prior: {}, simulated: true });
    expect(again.status).toBe('exists');
    expect(again.record).toMatchObject({ status: 'posted', entryId: o.entryId, amountCents: 4999 });
    expect(rows()).toHaveLength(2);
    expect(pl.status().adopted).toBe(1);
  });
  it('a half-written pair (partial ledger write) is imbalanced and never re-posted', async () => {
    let n = 0;
    const real = db.insert;
    db.insert = async (t, ...a) => { if (t === 'financial_ledger' && ++n === 2) throw new Error('connection lost'); return real(t, ...a); };
    await expect(opened()).rejects.toThrow(/partial write/);
    db.insert = real;
    expect(rows()).toHaveLength(1);
    const retry = await pl.post({ kind: 'opened', ref: D, amountCents: 4999, maxCents: 4999, simulated: true });
    expect(retry.status).toBe('imbalanced');
    expect(retry.record).toMatchObject({ status: 'imbalanced', entryId: null });
    expect(rows()).toHaveLength(1);
  });
});

describe('adversarial money paths are refused before any ledger write', () => {
  it.each([
    ['negative', { amountCents: -100 }, 'amount_invalid'],
    ['zero', { amountCents: 0 }, 'amount_invalid'],
    ['fractional cents', { amountCents: 10.5 }, 'amount_invalid'],
    ['NaN', { amountCents: NaN }, 'amount_invalid'],
    ['Infinity', { amountCents: Infinity }, 'amount_invalid'],
    ['a string', { amountCents: '4999' }, 'amount_invalid'],
    ['over the maximum', { amountCents: 5000, maxCents: 4999 }, 'over_amount'],
    ['no maximum', { maxCents: 0 }, 'max_invalid'],
    ['unknown kind', { kind: 'bonus' }, 'unknown_kind']
  ])('%s', async (_n, over, code) => {
    await expect(pl.post({ kind: 'opened', ref: D, amountCents: 4999, maxCents: 4999, simulated: true, ...over })).rejects.toMatchObject({ name: 'PostingRefused', code });
    expect(rows()).toHaveLength(0);
    expect(pl.status().refused).toBe(1);
  });
  it('terminal postings need a posted opened; posting after a reversal or a second terminal posting is refused; the reversal amount is exact', async () => {
    await expect(pl.post({ kind: 'lost', ref: D, amountCents: 4999, maxCents: 4999, prior: {}, simulated: true })).rejects.toMatchObject({ code: 'opened_not_posted' });
    const o = await opened();
    const won = (await pl.post({ kind: 'won', ref: D, amountCents: 4999, maxCents: 4999, prior: { opened: o }, simulated: true })).record;
    for (const kind of ['lost', 'accepted']) await expect(pl.post({ kind, ref: D, amountCents: 4999, maxCents: 4999, prior: { opened: o, won }, simulated: true })).rejects.toMatchObject({ code: 'already_reversed' });
    const lost = { kind: 'lost', postingKey: postingKeyFor('lost', D), status: 'pending', amountCents: 4999 };
    await expect(pl.post({ kind: 'won', ref: D, amountCents: 4999, maxCents: 4999, prior: { opened: o, lost }, simulated: true })).rejects.toMatchObject({ code: 'already_terminal' });
    await expect(pl.post({ kind: 'accepted', ref: D, amountCents: 4999, maxCents: 4999, prior: { opened: o, lost }, simulated: true })).rejects.toMatchObject({ code: 'already_terminal' });
    expect(postingRefusal({ kind: 'won', amountCents: 4000, maxCents: 4999, prior: { opened: o } })).toBe('reversal_mismatch');
    expect(postingRefusal({ kind: 'lost', amountCents: 4999, maxCents: 4999, prior: { opened: o, won: { status: 'refused' } } })).toBeNull();
    expect(rows()).toHaveLength(4);   // opened + won only
  });
  it('refuses an empty subject reference', async () => {
    await expect(pl.post({ kind: 'opened', ref: '', amountCents: 1, maxCents: 1, simulated: true })).rejects.toMatchObject({ code: 'ref_invalid' });
  });
});

describe('ledger rows carry no identifier (the ledger read routes are open)', () => {
  it('reference = opaque posting key; metadata = source, kind, simulated (+ reversal fields); subject PLATFORM', async () => {
    const o = await opened();
    await pl.post({ kind: 'won', ref: D, amountCents: 4999, maxCents: 4999, prior: { opened: o }, simulated: true });
    for (const r of rows()) {
      expect(r.reference).toMatch(POSTING_KEY_RE);
      expect(r.sellerId).toBe('PLATFORM');
      expect(Object.keys(r.metadata).sort()).toEqual(r.transactionType === 'REVERSAL'
        ? ['creditAccount', 'debitAccount', 'originalEntryId', 'postingKind', 'reversalReason', 'simulated', 'source']
        : ['postingKind', 'simulated', 'source']);
      expect(r.metadata.source).toBe('payments');
    }
    const text = JSON.stringify(rows());
    expect(text).not.toMatch(/CHK-|PDS-|PDR-|PSIM-|BYR-|SLR-|ctok_|cfp_|adr_|dvk_|ipk_/);
    expect(findPanLike(rows())).toBeNull();
  });
  it('ids are digit-free and deterministic; the keyed lock serialises per key', async () => {
    expect(D).toMatch(DISPUTE_ID_RE);
    expect(postingKeyFor('opened', D)).toBe(postingKeyFor('opened', D));
    expect(postingKeyFor('opened', D)).not.toBe(postingKeyFor('won', D));
    expect(Object.keys(POSTING_KINDS)).toEqual(['opened', 'won', 'lost', 'accepted', 'write_off', 'refund']);
    const withLock = createKeyedLock();
    const order = [];
    await Promise.all([
      withLock('a', async () => { order.push('a1'); await new Promise(r => setTimeout(r, 5)); order.push('a1-end'); }),
      withLock('a', async () => { order.push('a2'); }),
      withLock('b', async () => { order.push('b1'); })
    ]);
    expect(order.indexOf('a2')).toBeGreaterThan(order.indexOf('a1-end'));
    expect(order.indexOf('b1')).toBeLessThan(order.indexOf('a1-end'));
  });
});

describe('run cleanup removes a run ledger rows by posting key', () => {
  it('counts and deletes the ledger rows of the run disputes; refuses a row that is not a simulated payments row', async () => {
    const { countRunRows, cleanupRun } = await import('../simulator/cleanup.js');
    const o = await opened();
    await db.insert('pay_disputes', 'dispute_id', D, { disputeId: D, runId: 'PSIM-L', simulated: true, postings: { opened: o } });
    expect(await countRunRows({ getDb: () => db, runId: 'PSIM-L' })).toMatchObject({ pay_disputes: 1, financial_ledger: 2 });
    expect(await cleanupRun({ getDb: () => db, runId: 'PSIM-L' })).toMatchObject({ pay_disputes: 1, financial_ledger: 2 });
    expect(rows()).toHaveLength(0);
    const o2 = await opened();
    await db.insert('pay_disputes', 'dispute_id', D, { disputeId: D, runId: 'PSIM-M', simulated: true, postings: { opened: o2 } });
    const tampered = rows()[0];
    await db.insert('financial_ledger', 'entry_id', tampered.entryId, { ...tampered, metadata: { ...tampered.metadata, simulated: false } });
    await expect(cleanupRun({ getDb: () => db, runId: 'PSIM-M' })).rejects.toMatchObject({ code: 'not_simulated' });
    expect(rows()).toHaveLength(2);
  });
});
```

`backend/services/financial-platform/__tests__/ledger-routes.test.js`:

```js
// Plan P3 ruling 1: migration 028 creates financial_ledger, which activates the open ledger mutation routes; they now need
// the admin token (they never worked before, so nothing working regresses). Reads stay open.
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import express from 'express';
const { dbRef } = vi.hoisted(() => ({ dbRef: { current: null } }));
vi.mock('../../../shared/common/database-factory.js', () => ({ getDbOps: () => dbRef.current, initializeDb: async () => 'postgres', getDbBackendType: () => 'postgres' }));
const { fakeQueryDb } = await import('../../../agents/core/safety/__tests__/helpers/fake-query-db.js');
const { default: router } = await import('../api/financial-routes.js');

const TOKEN = 'ledger-routes-token';
let server, base;
beforeAll(() => {
  dbRef.current = fakeQueryDb();
  process.env.SAFETY_ADMIN_TOKEN = TOKEN;
  const app = express();
  app.use(express.json());
  app.use('/fp', router);
  server = app.listen(0);
  base = `http://127.0.0.1:${server.address().port}/fp`;
});
afterAll(() => { server.close(); delete process.env.SAFETY_ADMIN_TOKEN; });
const post = (path, body, token) => fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { 'x-safety-admin-token': token } : {}) }, body: JSON.stringify(body) });

describe('ledger mutation routes', () => {
  it.each(['/ledger/record', '/ledger/reverse', '/ledger/hold', '/ledger/release'])('%s needs the admin token', async (path) => {
    expect((await post(path, { type: 'ADJUSTMENT', amount: 5 })).status).toBe(401);
    expect((await post(path, { type: 'ADJUSTMENT', amount: 5 }, 'wrong')).status).toBe(401);
    expect(dbRef.current.tables.get('financial_ledger')?.size ?? 0).toBe(0);
  });
  it('with the token a record lands (the gate is the only change); reads stay open', async () => {
    const r = await post('/ledger/record', { type: 'ADJUSTMENT', amount: 5 }, TOKEN);
    expect(r.status).toBe(200);
    expect(dbRef.current.tables.get('financial_ledger').size).toBe(2);
    expect((await fetch(`${base}/ledger/types`)).status).toBe(200);
  });
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npx vitest run backend/services/payments/__tests__/ledger-adapter.test.js backend/services/financial-platform/__tests__/ledger-routes.test.js`
Expected: FAIL — `Cannot find module '../disputes/ledger-adapter.js'`; the route test answers 200 without a token.

- [ ] **Step 3: Implement**

`backend/services/financial-platform/services/ledger.js` (additive):
- header comment: after the `SUSPENSE` line add `   *   FRAUD_LOSS        — fraud and chargeback losses (expense; payments disputes, write-offs, refunds)`.
- `ACCOUNT_TYPES` (lines 24-27): append `'FRAUD_LOSS'` after `'SUSPENSE'`.
- `TRANSACTION_TYPES` (before `REVERSAL`, line 43):

```js
  DISPUTE_OPENED:      { debit: 'SUSPENSE',          credit: 'SETTLEMENT',       description: 'Chargeback amount withdrawn by the issuer, held in suspense pending the dispute' },
  DISPUTE_LOSS:        { debit: 'FRAUD_LOSS',        credit: 'SUSPENSE',         description: 'Lost or accepted chargeback moved from suspense to fraud loss' },
  FRAUD_WRITE_OFF:     { debit: 'FRAUD_LOSS',        credit: 'PLATFORM_ESCROW',  description: 'Analyst write-off of an unrecoverable fraud amount' },
  FRAUD_REFUND:        { debit: 'FRAUD_LOSS',        credit: 'SETTLEMENT',       description: 'Analyst refund of a fraudulent checkout' },
```

- `getAccountTypes` descriptions: add `FRAUD_LOSS: 'Fraud and chargeback losses (expense)'`.
- after the class, before `let instance`: `export { ACCOUNT_TYPES, TRANSACTION_TYPES };`

`backend/services/financial-platform/api/financial-routes.js`: add `import { requireSafetyAdmin } from '../../trust-safety/api/admin-auth.js';` after line 21 and, after `const router = express.Router();`:

```js
// Plan P3 ruling 1: migration 028 created financial_ledger (no migration had); the four ledger mutation routes below were
// failing until then and are now admin-only, so nobody can reverse or forge a payments posting through an open route.
const ledgerWrite = requireSafetyAdmin();
```

and insert `ledgerWrite, ` as the first handler of `router.post('/ledger/record'`, `'/ledger/reverse'`, `'/ledger/hold'`, `'/ledger/release'` (lines 156, 166, 176, 186).

`backend/services/payments/disputes/ids.js`:

```js
// backend/services/payments/disputes/ids.js — every P3 identifier (plan P3 Global Constraints): hash-derived parts use the
// digit-free alphabet (toLetters), so no id can carry a card-number-shaped digit run, and each id is a pure function of
// its subject (idempotent writes). Also the in-process keyed lock shared by the dispute and loss services (single gateway).
import { createHash } from 'crypto';
import { toLetters } from '../../../agents/core/payment-risk/hashing.js';

const letters = (s, n) => toLetters(createHash('sha256').update(String(s)).digest('hex')).slice(0, n);
export const disputeIdFor = (disputeRef) => `PDS-${letters(`dispute:${disputeRef}`, 20)}`;
export const evidenceIdFor = (disputeId) => `PEV-${letters(`evidence:${disputeId}`, 20)}`;
export const lossIdFor = (source, ref) => `PLS-${letters(`loss:${source}:${ref}`, 20)}`;
export const postingKeyFor = (kind, ref) => `PLG-${letters(`posting:${kind}:${ref}`, 20)}`;
export const disputeCaseIdFor = (disputeId) => `CASE-PAY-${letters(`case:${disputeId}`, 12).toUpperCase()}`;
export const disputeRiskEventIdFor = (kind, ref) => `RE-PAY-${letters(`${kind}:${ref}`, 16)}`;
export const DISPUTE_ID_RE = /^PDS-[a-p]{20}$/;
export const LOSS_ID_RE = /^PLS-[a-p]{20}$/;
export const POSTING_KEY_RE = /^PLG-[a-p]{20}$/;

/** withLock(key, fn): runs fn after every earlier fn of the same key settled (FIFO per key); different keys run freely. */
export function createKeyedLock() {
  const tails = new Map();
  return async function withLock(key, fn) {
    const prev = tails.get(key) ?? Promise.resolve();
    let release;
    const gate = new Promise((r) => { release = r; });
    const tail = prev.then(() => gate);
    tails.set(key, tail);
    await prev;
    try { return await fn(); } finally { release(); if (tails.get(key) === tail) tails.delete(key); }
  };
}
```

`backend/services/payments/disputes/ledger-adapter.js`:

```js
// backend/services/payments/disputes/ledger-adapter.js
/**
 * Payments postings through the EXISTING ledger API (spec §3, §7; plan P3 R2, rulings 1, 2, 14). One balanced pair per
 * posting (FinancialLedger.record writes a DEBIT and a CREDIT of the same amount). Kinds: opened (chargeback amount to
 * SUSPENSE), won (the opened pair reversed: a REVERSAL record with the swapped accounts, i.e. what ledger.reverse() writes,
 * plus our reference; reverse() itself scans 50,000 rows and cannot carry it), lost / accepted (SUSPENSE to FRAUD_LOSS),
 * write_off and refund (analyst-only losses, posted by the loss service). Idempotent per posting key = (kind, subject):
 * a stored 'posted' record answers exists; otherwise the ledger is searched by reference (the posting key): one complete
 * pair -> adopted (a crash after the write), anything else -> imbalanced (never re-posted: a second write would double the
 * surviving side; the caller flags it for an analyst), nothing -> written. Guards run BEFORE any write (PostingRefused with
 * a code): integer cents in (0, max]; won / lost / accepted need a posted opened; at most one of won / lost / accepted per
 * dispute (a pending or posted one blocks the others: no posting after a reversal); won reverses exactly the opened amount.
 * Ledger rows carry no checkout, dispute, account or run id (the ledger's read routes are open): reference = the opaque
 * posting key; metadata = source, postingKind, simulated (+ the swapped accounts and the original group of a reversal).
 */
import { getLedger } from '../../financial-platform/services/ledger.js';
import { rowData } from '../../../agents/core/account-security/fields.js';
import { errorCode } from '../constants.js';
import { postingKeyFor } from './ids.js';

export const LEDGER_SOURCE = 'payments';
export const POSTING_KINDS = Object.freeze({
  opened: Object.freeze({ type: 'DISPUTE_OPENED' }),
  won: Object.freeze({ type: 'REVERSAL', debitAccount: 'SETTLEMENT', creditAccount: 'SUSPENSE' }),
  lost: Object.freeze({ type: 'DISPUTE_LOSS' }),
  accepted: Object.freeze({ type: 'DISPUTE_LOSS' }),
  write_off: Object.freeze({ type: 'FRAUD_WRITE_OFF' }),
  refund: Object.freeze({ type: 'FRAUD_REFUND' })
});
export const TERMINAL_POSTINGS = Object.freeze(['won', 'lost', 'accepted']);
/** Statuses a sweep never retries (pending is the only retryable one). */
export const FINAL_POSTING_STATUSES = Object.freeze(['posted', 'imbalanced', 'refused']);

export class PostingRefused extends Error {
  constructor(code) { super(code); this.name = 'PostingRefused'; this.code = code; }
}

/** Pure guard (no I/O): null when the posting may go ahead, else a refusal code. `prior` = the subject's stored postings by kind. */
export function postingRefusal({ kind, amountCents, maxCents, prior = {} }) {
  if (!Object.hasOwn(POSTING_KINDS, kind)) return 'unknown_kind';
  if (!Number.isInteger(amountCents) || amountCents < 1) return 'amount_invalid';
  if (!Number.isInteger(maxCents) || maxCents < 1) return 'max_invalid';
  if (amountCents > maxCents) return 'over_amount';
  if (TERMINAL_POSTINGS.includes(kind)) {
    if (prior.opened?.status !== 'posted') return 'opened_not_posted';
    const other = TERMINAL_POSTINGS.find(k => k !== kind && prior[k] && prior[k].status !== 'refused');
    if (other === 'won') return 'already_reversed';
    if (other) return 'already_terminal';
    if (kind === 'won' && amountCents !== prior.opened.amountCents) return 'reversal_mismatch';
  }
  return null;
}

const centsOfLedgerAmount = (a) => Math.round(Number(a) * 100);

export class PaymentsLedger {
  constructor({ getDb, ledger = null, clock = Date.now }) {
    this.getDb = getDb;
    this.ledger = ledger;
    this.clock = clock;
    this.stats = { posted: 0, adopted: 0, exists: 0, imbalanced: 0, refused: 0, failed: 0, lastFailureCode: null };
  }

  _ledger() { return this.ledger ?? (this.ledger = getLedger()); }

  /** The ledger rows written for one posting key (a pair at most; read with a small bound and re-filtered). */
  async rowsOf(postingKey) {
    return (await this.getDb().query('financial_ledger', "data->>'reference' = ?", [postingKey], 10)).map(rowData).filter(r => r && r.reference === postingKey);
  }

  async post({ kind, ref, amountCents, maxCents, prior = {}, simulated }) {
    const code = postingRefusal({ kind, amountCents, maxCents, prior });
    if (code) { this.stats.refused++; throw new PostingRefused(code); }
    if (typeof ref !== 'string' || !ref) { this.stats.refused++; throw new PostingRefused('ref_invalid'); }
    const postingKey = postingKeyFor(kind, ref);
    const at = new Date(this.clock()).toISOString();
    const stored = prior[kind];
    if (stored?.status === 'posted' && stored.postingKey === postingKey) { this.stats.exists++; return { status: 'exists', record: stored }; }
    const found = await this.rowsOf(postingKey);
    if (found.length) {
      const debit = found.find(r => r.entryType === 'DEBIT');
      const credit = found.find(r => r.entryType === 'CREDIT');
      const pair = found.length === 2 && debit && credit && debit.ledgerEntryGroup === credit.ledgerEntryGroup && debit.amount === credit.amount;
      if (pair) {
        this.stats.adopted++;
        return { status: 'exists', record: { kind, postingKey, status: 'posted', amountCents: centsOfLedgerAmount(debit.amount), entryId: debit.ledgerEntryGroup, entryIds: [debit.entryId, credit.entryId], at } };
      }
      this.stats.imbalanced++;
      return { status: 'imbalanced', record: { kind, postingKey, status: 'imbalanced', amountCents, entryId: null, entryIds: found.map(r => r.entryId).sort(), at } };
    }
    const spec = POSTING_KINDS[kind];
    const metadata = { source: LEDGER_SOURCE, postingKind: kind, simulated: simulated === true };
    if (kind === 'won') Object.assign(metadata, { debitAccount: spec.debitAccount, creditAccount: spec.creditAccount, originalEntryId: prior.opened.entryId, reversalReason: 'dispute_won' });
    let res;
    try {
      res = await this._ledger().record({ type: spec.type, amount: amountCents / 100, currency: 'USD', reference: postingKey, metadata, description: `Payments ${kind} posting` });
    } catch (err) {
      this.stats.failed++;
      this.stats.lastFailureCode = errorCode(err);
      throw err;   // the caller keeps its pending record; the next attempt adopts or flags what landed
    }
    this.stats.posted++;
    return { status: 'posted', record: { kind, postingKey, status: 'posted', amountCents, entryId: res.entryId, entryIds: [res.debit.entryId, res.credit.entryId], at } };
  }

  status() { return { ...this.stats }; }
}
```

`backend/services/payments/simulator/cleanup.js` — add after `runRows`:

```js
import { rowData } from '../../../agents/core/account-security/fields.js';   // (merge into the existing fields.js import)

/** Ledger rows of a run (plan P3 ruling 2): the ledger rows carry no run id, so they are found by the posting keys the
 *  run's disputes and losses recorded. A missing 028 table holds none. */
function postingKeysOf(rows) {
  const keys = new Set();
  for (const d of rows.pay_disputes || []) for (const p of Object.values(d.postings || {})) if (typeof p?.postingKey === 'string') keys.add(p.postingKey);
  for (const l of rows.pay_losses || []) if (typeof l.posting?.postingKey === 'string') keys.add(l.posting.postingKey);
  return [...keys].sort();
}
async function ledgerRows(getDb, keys) {
  const out = [];
  try {
    for (const k of keys) out.push(...(await getDb().query('financial_ledger', "data->>'reference' = ?", [k], 10)).map(rowData).filter(r => r && r.reference === k));
  } catch (err) {
    if (isMissingDisputeTable(err)) return [];
    throw err;
  }
  return out;
}
const isSimulatedPaymentsEntry = (r) => r.metadata?.source === 'payments' && r.metadata?.simulated === true;
```

In `countRunRows`, collect `rows` per table first (`const rows = {}; for (const [table] of RUN_TABLES) rows[table] = await runRows(getDb, table, runId);`), return the counts plus `financial_ledger: (await ledgerRows(getDb, postingKeysOf(rows))).length`. In `cleanupRun`, after reading `rows`: `const ledger = await ledgerRows(getDb, postingKeysOf(rows));`; the `not_simulated` check also counts `ledger.filter(r => !isSimulatedPaymentsEntry(r)).length`; delete the ledger rows FIRST (`for (const r of ledger) await getDb().delete('financial_ledger', 'entry_id', r.entryId);`, `deleted.financial_ledger = ledger.length`), then the tables as before; the final stuck-check also re-reads `ledgerRows(getDb, postingKeysOf(rows))` and throws `cleanup_stuck` when any remain.

Key sets (R7): `payments-1.integration.js:201` and `payments-2.integration.js:464` expect `['financial_ledger', 'pay_actions', 'pay_cards', 'pay_checkouts', 'pay_dispute_evidence', 'pay_disputes', 'pay_ground_truth', 'pay_holds', 'pay_losses', 'pay_scores', 'risk_events']`.

`label-wall.test.js`: `DETECTION_ENTRIES` gains `'disputes/ids.js', 'disputes/ledger-adapter.js'`.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npx vitest run backend/services/payments/__tests__/ledger-adapter.test.js backend/services/financial-platform/__tests__/ledger-routes.test.js backend/services/payments/__tests__/migration-028.test.js backend/services/payments/__tests__/migration-027.test.js backend/services/payments/__tests__/label-wall.test.js`
Expected: PASS.

- [ ] **Step 5: Run the full unit command and commit**

```bash
git add backend/services/financial-platform/services/ledger.js backend/services/financial-platform/api/financial-routes.js backend/services/financial-platform/__tests__/ledger-routes.test.js backend/services/payments/disputes/ids.js backend/services/payments/disputes/ledger-adapter.js backend/services/payments/simulator/cleanup.js backend/services/payments/__tests__/ledger-adapter.test.js backend/services/payments/__tests__/label-wall.test.js backend/services/payments/__tests__/payments-1.integration.js backend/services/payments/__tests__/payments-2.integration.js
git commit -m "feat(payments): idempotent balanced dispute and loss postings through the existing ledger; admin-gated ledger mutation routes

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---
### Task 5: Loss service — chargeback losses, analyst write-offs and refunds, `DISPUTE_LOST` / `LOSS_POSTED` risk events, the read-only ATO `funds_lost` mirror, the loss summary

**Implementer:** opus (money, privacy, measurement).

**Files:**
- Create: `backend/services/payments/disputes/stores.js`, `backend/services/payments/disputes/losses.js`, `backend/services/payments/disputes/risk-events.js`, `backend/services/payments/disputes/ato-loss-reader.js`, `backend/services/payments/disputes/loss-summary.js`
- Create: `backend/services/payments/__tests__/helpers/dispute-world.js`
- Modify: `backend/services/payments/constants.js` (append `DISPUTE_RISK_EVENT_TYPES`), `backend/agents/core/safety/governance/audit-log.js:19-29` (five `payments.*` types)
- Test: `backend/services/payments/__tests__/losses.test.js`, `ato-loss-reader.test.js`, `loss-summary.test.js` (create); `risk-events-subject.test.js` (one describe added); `label-wall.test.js` (DETECTION_ENTRIES gain the five modules)

**Interfaces:**
- Consumes: `PaymentsLedger`, `PostingRefused` (Task 4); `lossIdFor`, `disputeRiskEventIdFor`, `createKeyedLock` (Task 4); `CheckoutStore`, `ScoreStore` (`services/payments/stores.js`); `centsOf`, `usdOf`, `liabilityOf`, `canonicalInstant` (`actions.js`); `isTerminal` (Task 2); `REVIEWER_ID_RE` (`reviewer-store.js:10`); `notifyAudit` (`governance/notify.js`); `RISK_EVENT_DOMAIN`, `RISK_EVENTS_MAX_PER_HOUR` (`constants.js`).
- Produces (`disputes/stores.js`): `DisputeStore { get(id), put(row), update(row) → 'updated'|'missing', listByStates(states, { limit }) → { rows, truncated }, listPendingFollowUps({ limit }) → { rows, truncated }, listByCheckout(checkoutId), listByCheckouts(ids), listWindow({ sinceIso, state?, limit }) → { disputes, truncated }, listByRun(runId) }`; `EvidenceStore { get(evidenceId), put(row), update(row) → 'updated'|'missing', listByRun(runId) }`; `LossStore { get(lossId), put(row), update(row) → 'updated'|'missing', listByCheckout(checkoutId), listBySource(source), listWindow({ sinceIso, source?, limit }) → { losses, truncated }, listByRun(runId) }`.
- Produces (`disputes/losses.js`): `LOSS_SOURCES`, `PAYMENT_LOSS_SOURCES`, `LOSS_BASES`, `ANALYST_LOSS_REASONS = ['confirmed_fraud','unrecoverable','goodwill']`, `class LossError { code, status }`, `attributionOf({ checkout, score, dispute }) → { reasonCategory, band, topFactor, carrier }`, `class LossService { capacityCents({ checkout, exceptLossId? }) → int; recordChargebackLoss({ dispute }) → { status: 'recorded'|'exists', loss }; writeOff({ checkoutId, amountUsd, reasonCode, reviewer }); refund({ … }) → { status: 'recorded'|'exists', loss }; status() }`. Loss row: `{ lossId, source, basis, amountCents, amountUsd, currency, checkoutId, disputeId, merchantId, analystReason, reviewerId, attribution, posting, journalEntryIds, sourceRef, subjectKind, ts, runId, simulated, recordedAt, riskEvent? }`.
- Produces (`disputes/risk-events.js`): `disputeRiskEventRow(kind, { ref, merchantId, at, runId, simulated, metadata })`, `createDisputeRiskEventWriter({ getDb, clock?, enabled?, maxPerHour? }) → { write(kind, input) → 'written'|'exists'|'capped'|'disabled'|'invalid' }`; metadata whitelists `DISPUTE_LOST: [disputeId, reasonCategory, amountUsd, decidedBy]`, `LOSS_POSTED: [lossId, source, basis, amountUsd, reasonCategory]`.
- Produces (`disputes/ato-loss-reader.js`): `ATO_SYNC_DEFAULTS = { lookbackDays: 30, maxRows: 5000 }`, `mirrorRowOf(event, { now }) → row|null`, `class AtoLossReader { sync() → { mirrored, unchanged, invalid, removed, truncated }; status() }`.
- Produces (`disputes/loss-summary.js`): `LOSS_DISCLOSURES`, `summarizeLosses({ losses, disputes?, truncated? }) → { count, totalUsd, bySource, byBasis, byReasonCategory, byBand, byTopFactor, byCarrier, split: { simulatedDecisionUsd, deterministicUsd }, recovered: { count, usd, basis: 'simulated_issuer' }, truncated, disclosures }` (each `by*` value `{ count, usd }`).
- Produces (`constants.js`): `DISPUTE_RISK_EVENT_TYPES = { DISPUTE_LOST: 'DISPUTE_LOST', LOSS_POSTED: 'LOSS_POSTED' }`.
- Produces (test helper `helpers/dispute-world.js`): `CHECKOUT_TS`, `seedCheckout(db, over?, scoreOver?) → stored checkout row` (realistic identity values for leak tests: `BYR-`, `ctok_`, `cfp_`, `dvk_`, `ipk_`, `adr_`, BIN `990001`).

- [ ] **Step 1: Write the failing tests**

`backend/services/payments/__tests__/helpers/dispute-world.js`:

```js
// A stored checkout + score for P3 dispute and loss tests (plan P3 Tasks 5-11). Identity-shaped values are deliberate: leak
// tests assert none of them reaches facts, prompts, packets, ledger rows, risk events, audit summaries or open routes.
export const CHECKOUT_TS = '2026-12-10T12:00:00.000Z';
export const IDENTITY_RE = /BYR-|SLR-|ctok_|cfp_|adr_|dvk_|ipk_|990001|4242|100\.72\./;

export async function seedCheckout(db, over = {}, scoreOver = {}) {
  const c = {
    checkoutId: 'CHK-TEST-000001', eventId: 'PCE-TEST-000001', ts: CHECKOUT_TS, runId: 'PSIM-TEST', simulated: true, buyerId: 'BYR-ABCDEFGHIJ',
    accountCreatedAt: '2026-01-02T00:00:00.000Z', accountCountry: 'US', merchantId: 'SLR-TESTONE', cardToken: 'ctok_' + 'abcdefgh'.repeat(3),
    cardFingerprint: 'cfp_' + 'a'.repeat(32), bin: '990001', last4: '4242', cardBrand: 'visa', cardType: 'credit', cardCountry: 'US',
    deviceKey: 'dvk_' + 'b'.repeat(32), ipKey: 'ipk_' + 'c'.repeat(32), ipCountry: 'US', networkType: 'residential',
    billingHash: 'adr_' + 'd'.repeat(32), billingCountry: 'US', shippingHash: 'adr_' + 'd'.repeat(32), shippingCountry: 'US',
    amount: 49.99, currency: 'USD', itemCount: 1, resaleClass: 'low', channel: 'web',
    issuer: { eventId: 'PIE-TEST-000001', ts: '2026-12-10T12:00:02.000Z', decision: 'approved', responseCode: '00', threeDS: 'challenge_passed', liabilityShift: false },
    ingestedAt: CHECKOUT_TS, ...over
  };
  await db.insert('pay_checkouts', 'checkout_id', c.checkoutId, c);
  await db.insert('pay_scores', 'checkout_id', c.checkoutId, {
    checkoutId: c.checkoutId, ts: c.ts, runId: c.runId, simulated: true, merchantId: c.merchantId, value: 72, band: 'high',
    factors: [{ feature: 'device_cards_h24', raw: 7, signal: 1, weight: 30, points: 30 }], floors: [], weightsVersion: 'pay-weights-v0', featuresVersion: 'pay-features-v1', ...scoreOver
  });
  return c;
}
```

`backend/services/payments/__tests__/losses.test.js`:

```js
// Plan P3 Task 5 (R2, rulings 8, 9, 11, 14, 15): chargeback losses reference the dispute's posting; write-offs and refunds
// are analyst-only (reviewer from the token), capped at the checkout amount, refused while a dispute is open, idempotent,
// audited, balanced in the REAL ledger; attribution is observable; LOSS_POSTED is merchant-keyed with a whitelist.
import { describe, it, expect, vi, beforeEach } from 'vitest';
const { dbRef } = vi.hoisted(() => ({ dbRef: { current: null } }));
vi.mock('../../../shared/common/database-factory.js', () => ({ getDbOps: () => dbRef.current }));
import ledgerModule from '../../financial-platform/services/ledger.js';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';
import { PaymentsLedger } from '../disputes/ledger-adapter.js';
import { LossService, LossError, attributionOf, ANALYST_LOSS_REASONS } from '../disputes/losses.js';
import { createDisputeRiskEventWriter } from '../disputes/risk-events.js';
import { disputeIdFor, lossIdFor, LOSS_ID_RE } from '../disputes/ids.js';
import { seedCheckout, IDENTITY_RE } from './helpers/dispute-world.js';

const NOW = Date.parse('2026-12-20T12:00:00.000Z');
const R = { reviewerId: 'ana' };
let db, ledger, losses, audit;
beforeEach(async () => {
  db = fakeQueryDb();
  dbRef.current = db;
  ledger = new PaymentsLedger({ getDb: () => db, ledger: new ledgerModule.FinancialLedger(), clock: () => NOW });
  audit = { record: vi.fn(async () => {}) };
  losses = new LossService({ getDb: () => db, ledger, riskEvents: createDisputeRiskEventWriter({ getDb: () => db, clock: () => NOW }), getAudit: () => audit, clock: () => NOW, log: () => {} });
  await seedCheckout(db);
});
const table = (t) => [...(db.tables.get(t)?.values() || [])].map(r => r.data);

describe('analyst write-offs and refunds (R2)', () => {
  it('a write-off posts a balanced loss, stores attribution, writes LOSS_POSTED and an audit entry with the reviewer as actor', async () => {
    const r = await losses.writeOff({ checkoutId: 'CHK-TEST-000001', amountUsd: 20, reasonCode: 'confirmed_fraud', reviewer: R });
    expect(r.status).toBe('recorded');
    expect(r.loss).toMatchObject({ lossId: lossIdFor('write_off', 'CHK-TEST-000001'), source: 'write_off', basis: 'analyst', amountCents: 2000, amountUsd: 20, reviewerId: 'ana', analystReason: 'confirmed_fraud', posting: { status: 'posted', kind: 'write_off' }, runId: 'PSIM-TEST', simulated: true });
    expect(r.loss.lossId).toMatch(LOSS_ID_RE);
    expect(r.loss.attribution).toEqual({ reasonCategory: null, band: 'high', topFactor: 'device_cards_h24', carrier: 'merchant' });
    expect(table('financial_ledger')).toHaveLength(2);
    expect((await new ledgerModule.FinancialLedger().reconcile()).balanced).toBe(true);
    const ev = table('risk_events');
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({ domain: 'payments', eventType: 'LOSS_POSTED', merchantId: 'SLR-TESTONE', riskScore: null });
    expect(Object.keys(ev[0])).not.toContain('sellerId');
    expect(Object.keys(ev[0].metadata).sort()).toEqual(['amountUsd', 'basis', 'lossId', 'reasonCategory', 'source']);
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ type: 'payments.loss_written_off', actor: 'ana', subject: { kind: 'checkout', id: 'CHK-TEST-000001' } }));
    expect(JSON.stringify(audit.record.mock.calls)).not.toMatch(IDENTITY_RE);
  });
  it('forged reviewer: no reviewer, a malformed id or a body-shaped object without a token-resolved id is refused before any write', async () => {
    for (const reviewer of [undefined, null, {}, { reviewerId: '' }, { reviewerId: 'Robert; DROP' }, { id: 'ana' }]) {
      await expect(losses.writeOff({ checkoutId: 'CHK-TEST-000001', amountUsd: 5, reasonCode: 'confirmed_fraud', reviewer })).rejects.toMatchObject({ code: 'reviewer_required', status: 401 });
    }
    expect(table('pay_losses')).toHaveLength(0);
    expect(table('financial_ledger')).toHaveLength(0);
  });
  it.each([
    ['negative', -5, 'amount_invalid'], ['zero', 0, 'amount_invalid'], ['fraction of a cent', 1.005, 'amount_invalid'], ['NaN', NaN, 'amount_invalid'],
    ['a string', '5', 'amount_invalid'], ['over the checkout amount', 50, 'over_checkout_amount']
  ])('refuses %s', async (_n, amountUsd, code) => {
    await expect(losses.refund({ checkoutId: 'CHK-TEST-000001', amountUsd, reasonCode: 'goodwill', reviewer: R })).rejects.toMatchObject({ code });
    expect(table('financial_ledger')).toHaveLength(0);
  });
  it('refuses an unknown reason, an unknown checkout and a checkout with an open dispute', async () => {
    await expect(losses.refund({ checkoutId: 'CHK-TEST-000001', amountUsd: 5, reasonCode: 'because', reviewer: R })).rejects.toMatchObject({ code: 'invalid_reason', status: 400 });
    await expect(losses.refund({ checkoutId: 'CHK-NOPE-000001', amountUsd: 5, reasonCode: 'goodwill', reviewer: R })).rejects.toMatchObject({ code: 'checkout_not_found', status: 404 });
    await db.insert('pay_disputes', 'dispute_id', 'PDS-open', { disputeId: 'PDS-open', checkoutId: 'CHK-TEST-000001', state: 'evidence_due' });
    await expect(losses.writeOff({ checkoutId: 'CHK-TEST-000001', amountUsd: 5, reasonCode: 'confirmed_fraud', reviewer: R })).rejects.toMatchObject({ code: 'dispute_open', status: 409 });
    expect(ANALYST_LOSS_REASONS).toEqual(['confirmed_fraud', 'unrecoverable', 'goodwill']);
  });
  it('double submit: the same write-off again is exists (no second posting); another amount is a conflict', async () => {
    await losses.writeOff({ checkoutId: 'CHK-TEST-000001', amountUsd: 10, reasonCode: 'confirmed_fraud', reviewer: R });
    expect((await losses.writeOff({ checkoutId: 'CHK-TEST-000001', amountUsd: 10, reasonCode: 'confirmed_fraud', reviewer: { reviewerId: 'bob' } })).status).toBe('exists');
    await expect(losses.writeOff({ checkoutId: 'CHK-TEST-000001', amountUsd: 11, reasonCode: 'confirmed_fraud', reviewer: R })).rejects.toMatchObject({ code: 'loss_exists_conflict' });
    expect(table('financial_ledger')).toHaveLength(2);
  });
  it('write-off + refund together never exceed the checkout amount (over-amount across sources)', async () => {
    await losses.writeOff({ checkoutId: 'CHK-TEST-000001', amountUsd: 40, reasonCode: 'confirmed_fraud', reviewer: R });
    await expect(losses.refund({ checkoutId: 'CHK-TEST-000001', amountUsd: 10, reasonCode: 'goodwill', reviewer: R })).rejects.toMatchObject({ code: 'over_checkout_amount' });
    expect((await losses.refund({ checkoutId: 'CHK-TEST-000001', amountUsd: 9.99, reasonCode: 'goodwill', reviewer: R })).status).toBe('recorded');
    expect(await losses.capacityCents({ checkout: { checkoutId: 'CHK-TEST-000001', amount: 49.99 } })).toBe(0);
  });
  it('a crash after the ledger write resumes the pending row (the adapter adopts the pair) instead of posting twice', async () => {
    const realUpdate = db.update;
    let fail = true;
    db.update = async (t, ...a) => { if (t === 'pay_losses' && fail) { fail = false; throw new Error('crash'); } return realUpdate(t, ...a); };
    await expect(losses.writeOff({ checkoutId: 'CHK-TEST-000001', amountUsd: 10, reasonCode: 'confirmed_fraud', reviewer: R })).rejects.toThrow(/crash/);
    db.update = realUpdate;
    expect(table('pay_losses')[0].posting.status).toBe('pending');
    const r = await losses.writeOff({ checkoutId: 'CHK-TEST-000001', amountUsd: 10, reasonCode: 'confirmed_fraud', reviewer: R });
    expect(r.status).toBe('recorded');
    expect(table('financial_ledger')).toHaveLength(2);
  });
});

describe('chargeback losses', () => {
  it('reference the dispute terminal posting, carry the decision basis and are idempotent', async () => {
    const disputeId = disputeIdFor('PDR-TEST-000001');
    const posting = { kind: 'lost', postingKey: 'PLG-' + 'a'.repeat(20), status: 'posted', amountCents: 4999, entryId: 'LED-X', entryIds: ['LED-X-D', 'LED-X-C'] };
    const dispute = { disputeId, checkoutId: 'CHK-TEST-000001', merchantId: 'SLR-TESTONE', reasonCategory: 'fraud', state: 'lost', postings: { lost: posting }, outcome: { state: 'lost', decidedBy: 'simulated_issuer', at: '2026-12-20T12:10:00.000Z' }, runId: 'PSIM-TEST', simulated: true };
    const r = await losses.recordChargebackLoss({ dispute });
    expect(r.loss).toMatchObject({ source: 'chargeback_lost', basis: 'simulated_issuer', amountCents: 4999, disputeId, journalEntryIds: ['LED-X-D', 'LED-X-C'], ts: '2026-12-20T12:10:00.000Z', attribution: { reasonCategory: 'fraud' } });
    expect((await losses.recordChargebackLoss({ dispute })).status).toBe('exists');
    expect((await losses.recordChargebackLoss({ dispute: { ...dispute, state: 'accepted', postings: { accepted: { ...posting, kind: 'accepted' } }, outcome: { decidedBy: 'analyst_accepted', at: '2026-12-20T12:11:00.000Z' } } })).loss).toMatchObject({ source: 'chargeback_accepted', basis: 'analyst' });
    await expect(losses.recordChargebackLoss({ dispute: { ...dispute, state: 'won' } })).rejects.toMatchObject({ code: 'not_a_loss_state' });
    await expect(losses.recordChargebackLoss({ dispute: { ...dispute, postings: { lost: { ...posting, status: 'pending' } } } })).rejects.toMatchObject({ code: 'posting_not_posted' });
  });
  it('attribution uses observable fields only', () => {
    expect(attributionOf({ checkout: { issuer: { decision: 'approved', liabilityShift: true, threeDS: 'frictionless' } }, score: { band: 'grey', factors: [] }, dispute: { reasonCategory: 'not_received' } })).toEqual({ reasonCategory: 'not_received', band: 'grey', topFactor: null, carrier: 'issuer' });
    expect(attributionOf({ checkout: null, score: null })).toEqual({ reasonCategory: null, band: null, topFactor: null, carrier: null });
  });
  it('no loss row carries an identity value beyond the payments ids and the merchant', async () => {
    await losses.writeOff({ checkoutId: 'CHK-TEST-000001', amountUsd: 10, reasonCode: 'confirmed_fraud', reviewer: R });
    expect(JSON.stringify(table('pay_losses'))).not.toMatch(/BYR-|ctok_|cfp_|adr_|dvk_|ipk_|990001|4242/);
  });
});
```

`backend/services/payments/__tests__/ato-loss-reader.test.js`:

```js
// Plan P3 ruling 10: the ATO funds_lost reader is read-only towards ATO (it writes pay_losses only), mirrors each valid
// FUNDS_LOST event once, and removes mirror rows whose source event is gone.
import { describe, it, expect } from 'vitest';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';
import { AtoLossReader, mirrorRowOf } from '../disputes/ato-loss-reader.js';
import { lossIdFor } from '../disputes/ids.js';

const NOW = Date.parse('2026-12-20T12:00:00.000Z');
const fl = (id, over = {}) => ({ eventId: id, sellerId: 'SLR-VICTIM', domain: 'ato', eventType: 'FUNDS_LOST', riskScore: 100, metadata: { amountUsd: 1234.5, currency: 'USD', caseId: 'CASE-ATO-AAAAAAAAAAAA', journalEntryIds: ['JRN-1'], payoutEventIds: ['AEV-1'] }, createdAt: '2026-12-19T10:00:00.000Z', runId: 'SIM-1', simulated: true, ...over });
function recording(db) {
  const writes = [];
  const wrap = (op) => async (t, ...a) => { writes.push({ op, t }); return db[op](t, ...a); };
  return { proxy: { ...db, insert: wrap('insert'), update: wrap('update'), delete: wrap('delete') }, writes };
}

describe('AtoLossReader', () => {
  it('mirrors valid FUNDS_LOST events only, once; writes pay_losses only', async () => {
    const db = fakeQueryDb();
    await db.insert('risk_events', 'event_id', 'RE-ATO-FL-aaaa', fl('RE-ATO-FL-aaaa'));
    await db.insert('risk_events', 'event_id', 'RE-ATO-FL-old', fl('RE-ATO-FL-old', { createdAt: '2026-10-01T00:00:00.000Z' }));
    await db.insert('risk_events', 'event_id', 'RE-ATO-FL-bad', fl('RE-ATO-FL-bad', { metadata: { amountUsd: -3 } }));
    await db.insert('risk_events', 'event_id', 'RE-OTHER', { eventId: 'RE-OTHER', domain: 'ato', eventType: 'LOGIN_SCORED', createdAt: '2026-12-19T00:00:00.000Z' });
    await db.insert('risk_events', 'event_id', 'RE-PAY-x', { eventId: 'RE-PAY-x', domain: 'payments', eventType: 'FUNDS_LOST', createdAt: '2026-12-19T00:00:00.000Z' });
    const { proxy, writes } = recording(db);
    const reader = new AtoLossReader({ getDb: () => proxy, clock: () => NOW });
    expect(await reader.sync()).toMatchObject({ mirrored: 1, unchanged: 0, invalid: 1, removed: 0, truncated: false });
    expect(new Set(writes.map(w => w.t))).toEqual(new Set(['pay_losses']));
    const row = (await db.getById('pay_losses', 'loss_id', lossIdFor('ato_funds_lost', 'RE-ATO-FL-aaaa'))).data;
    expect(row).toMatchObject({ source: 'ato_funds_lost', basis: 'ato_recovery', amountCents: 123450, amountUsd: 1234.5, journalEntryIds: [], posting: null, subjectKind: 'seller', caseRef: 'CASE-ATO-AAAAAAAAAAAA', runId: 'SIM-1', simulated: true, attribution: { reasonCategory: 'account_takeover', carrier: 'platform' } });
    expect(await reader.sync()).toMatchObject({ mirrored: 0, unchanged: 1 });
    expect((await db.getById('risk_events', 'event_id', 'RE-ATO-FL-aaaa')).data).toEqual(fl('RE-ATO-FL-aaaa'));   // ATO row untouched
  });
  it('an ATO cleanup propagates: a mirror row whose source event is gone is removed', async () => {
    const db = fakeQueryDb();
    await db.insert('risk_events', 'event_id', 'RE-ATO-FL-aaaa', fl('RE-ATO-FL-aaaa'));
    const reader = new AtoLossReader({ getDb: () => db, clock: () => NOW });
    await reader.sync();
    await db.delete('risk_events', 'event_id', 'RE-ATO-FL-aaaa');
    expect(await reader.sync()).toMatchObject({ removed: 1 });
    expect(db.tables.get('pay_losses').size).toBe(0);
  });
  it('mirrorRowOf rejects malformed events', () => {
    const now = '2026-12-20T12:00:00.000Z';
    expect(mirrorRowOf(fl('X-1'), { now })).toBeNull();
    expect(mirrorRowOf(fl('RE-ATO-FL-a', { createdAt: 'yesterday' }), { now })).toBeNull();
    expect(mirrorRowOf(fl('RE-ATO-FL-a', { metadata: {} }), { now })).toBeNull();
  });
});
```

`backend/services/payments/__tests__/loss-summary.test.js`:

```js
// Plan P3 R6: the loss view splits simulated-decision amounts from deterministic ones and says so.
import { describe, it, expect } from 'vitest';
import { summarizeLosses, LOSS_DISCLOSURES } from '../disputes/loss-summary.js';

const l = (lossId, source, basis, cents, attribution = {}) => ({ lossId, source, basis, amountCents: cents, attribution: { reasonCategory: null, band: null, topFactor: null, carrier: null, ...attribution } });
describe('summarizeLosses', () => {
  it('sums in cents, by source / basis / category / band / factor / carrier, splits simulated decisions, reports recoveries', () => {
    const s = summarizeLosses({
      losses: [
        l('a', 'chargeback_lost', 'simulated_issuer', 4999, { reasonCategory: 'fraud', band: 'high', topFactor: 'device_cards_h24', carrier: 'merchant' }),
        l('b', 'chargeback_lost', 'deadline_missed', 1001, { reasonCategory: 'not_received', band: 'low', carrier: 'merchant' }),
        l('c', 'write_off', 'analyst', 2000, { band: 'grey' }),
        l('d', 'ato_funds_lost', 'ato_recovery', 123450, { reasonCategory: 'account_takeover', carrier: 'platform' })
      ],
      disputes: [{ state: 'won', amountCents: 700, outcome: { decidedBy: 'simulated_issuer' } }, { state: 'lost', amountCents: 4999 }]
    });
    expect(s.count).toBe(4);
    expect(s.totalUsd).toBe(1314.5);
    expect(s.bySource).toMatchObject({ chargeback_lost: { count: 2, usd: 60 }, write_off: { count: 1, usd: 20 }, ato_funds_lost: { count: 1, usd: 1234.5 }, refund: { count: 0, usd: 0 }, chargeback_accepted: { count: 0, usd: 0 } });
    expect(s.split).toEqual({ simulatedDecisionUsd: 49.99, deterministicUsd: 1264.51 });
    expect(s.byReasonCategory.fraud).toEqual({ count: 1, usd: 49.99 });
    expect(s.byCarrier.platform).toEqual({ count: 1, usd: 1234.5 });
    expect(s.byTopFactor).toEqual({ device_cards_h24: { count: 1, usd: 49.99 }, none: { count: 3, usd: 1264.51 } });
    expect(s.recovered).toEqual({ count: 1, usd: 7, basis: 'simulated_issuer' });
    expect(s.disclosures).toEqual(LOSS_DISCLOSURES);
    expect(LOSS_DISCLOSURES).toContain('issuer_decisions_simulated');
  });
});
```

Add to `backend/services/payments/__tests__/risk-events-subject.test.js` (end of file):

```js
describe('P3 dispute and loss risk events stay merchant-keyed (plan P3 ruling 11)', () => {
  it('DISPUTE_LOST and LOSS_POSTED rows carry merchantId, no seller key, and the seller-level tools count zero', async () => {
    const { disputeRiskEventRow } = await import('../disputes/risk-events.js');
    const at = now;
    const lost = disputeRiskEventRow('DISPUTE_LOST', { ref: 'PDS-a', merchantId: MERCHANT, at, runId: 'PSIM-S', simulated: true, metadata: { disputeId: 'PDS-a', reasonCategory: 'fraud', amountUsd: 10, decidedBy: 'deadline_missed', extra: 'dropped' } });
    const posted = disputeRiskEventRow('LOSS_POSTED', { ref: 'PLS-a', merchantId: MERCHANT, at, runId: 'PSIM-S', simulated: true, metadata: { lossId: 'PLS-a', source: 'chargeback_lost', basis: 'deadline_missed', amountUsd: 10, reasonCategory: 'fraud' } });
    for (const r of [lost, posted]) {
      expect(r).toMatchObject({ merchantId: MERCHANT, domain: 'payments', riskScore: null });
      expect(Object.keys(r)).not.toContain('sellerId');
    }
    expect(lost.metadata).toEqual({ disputeId: 'PDS-a', reasonCategory: 'fraud', amountUsd: 10, decidedBy: 'deadline_missed' });
    rows.length = 0;
    rows.push(lost, posted);
    const r = await readings();
    expect([r.repeat, r.correlation, r.timeline]).toEqual([0, 0, 0]);
  });
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npx vitest run backend/services/payments/__tests__/losses.test.js backend/services/payments/__tests__/ato-loss-reader.test.js backend/services/payments/__tests__/loss-summary.test.js backend/services/payments/__tests__/risk-events-subject.test.js`
Expected: FAIL — `Cannot find module '../disputes/losses.js'` (and the others).

- [ ] **Step 3: Implement**

`backend/services/payments/constants.js` — append:

```js
/** Plan P3 ruling 11: dispute and loss risk events, merchant-keyed like CHECKOUT_SCORED; no risk-profile weight (deferred). */
export const DISPUTE_RISK_EVENT_TYPES = Object.freeze({ DISPUTE_LOST: 'DISPUTE_LOST', LOSS_POSTED: 'LOSS_POSTED' });
```

`backend/agents/core/safety/governance/audit-log.js` — `AUDIT_EVENT_TYPES` (line 28) gains, after `'payments.would_have_rollup'`: `'payments.dispute_packet_reviewed', 'payments.dispute_submitted', 'payments.dispute_accepted', 'payments.loss_written_off', 'payments.loss_refunded'`.

`backend/services/payments/disputes/stores.js`:

```js
// backend/services/payments/disputes/stores.js — pay_disputes, pay_dispute_evidence, pay_losses (plan P3 Task 5). Every
// limited read bounds its window or state in the WHERE clause (db_ops.query orders by insertion time) and is re-filtered in
// JS; per-subject reads are exhaustive (queryAllWhere never truncates). update() is update-only: a row a cleanup deleted
// stays deleted (P2 final fix M3 pattern).
import { rowData, queryAllByRun, queryAllWhere } from '../../../agents/core/account-security/fields.js';
import { DISPUTE_TABLES } from '../tables.js';

const PK = DISPUTE_TABLES;
const updateOnly = async (store, table, idField, row) => {
  if (!(await store.get(row[idField]))) return 'missing';
  await store.getDb().update(table, PK[table], row[idField], row);
  return 'updated';
};
const desc = (field, id) => (a, b) => String(b[field]).localeCompare(String(a[field])) || String(a[id]).localeCompare(String(b[id]));
const placeholders = (n) => Array.from({ length: n }, () => '?').join(', ');

export class DisputeStore {
  constructor({ getDb }) { this.getDb = getDb; }
  async get(id) { return id ? rowData(await this.getDb().getById('pay_disputes', PK.pay_disputes, id)) : null; }
  async put(row) { await this.getDb().insert('pay_disputes', PK.pay_disputes, row.disputeId, row); return row; }
  update(row) { return updateOnly(this, 'pay_disputes', 'disputeId', row); }
  async listByStates(states, { limit }) {
    const rows = (await this.getDb().query('pay_disputes', `data->>'state' IN (${placeholders(states.length)})`, [...states], limit + 1)).map(rowData).filter(r => r && states.includes(r.state));
    return { rows: rows.slice(0, limit), truncated: rows.length > limit };
  }
  async listPendingFollowUps({ limit }) {
    const rows = (await this.getDb().query('pay_disputes', "data->>'followUpsDone' = ?", ['false'], limit + 1)).map(rowData).filter(r => r && r.followUpsDone === false);
    return { rows: rows.slice(0, limit), truncated: rows.length > limit };
  }
  listByCheckout(checkoutId) { return queryAllWhere(this.getDb(), 'pay_disputes', "data->>'checkoutId' = ?", [checkoutId], r => r.checkoutId === checkoutId, 50); }
  async listByCheckouts(ids) {
    const out = [];
    for (let i = 0; i < ids.length; i += 50) {
      const chunk = ids.slice(i, i + 50);
      out.push(...await queryAllWhere(this.getDb(), 'pay_disputes', `data->>'checkoutId' IN (${placeholders(chunk.length)})`, chunk, r => chunk.includes(r.checkoutId), 100));
    }
    return out;
  }
  async listWindow({ sinceIso, state = null, limit }) {
    const where = ["data->>'openedAt' >= ?"];
    const params = [sinceIso];
    if (state) { where.push("data->>'state' = ?"); params.push(state); }
    const rows = (await this.getDb().query('pay_disputes', where.join(' AND '), params, limit + 1)).map(rowData)
      .filter(r => r && typeof r.openedAt === 'string' && r.openedAt >= sinceIso && (!state || r.state === state)).sort(desc('openedAt', 'disputeId'));
    return { disputes: rows.slice(0, limit), truncated: rows.length > limit };
  }
  listByRun(runId) { return queryAllByRun(this.getDb(), 'pay_disputes', runId); }
}

export class EvidenceStore {
  constructor({ getDb }) { this.getDb = getDb; }
  async get(id) { return id ? rowData(await this.getDb().getById('pay_dispute_evidence', PK.pay_dispute_evidence, id)) : null; }
  async put(row) { await this.getDb().insert('pay_dispute_evidence', PK.pay_dispute_evidence, row.evidenceId, row); return row; }
  update(row) { return updateOnly(this, 'pay_dispute_evidence', 'evidenceId', row); }
  listByRun(runId) { return queryAllByRun(this.getDb(), 'pay_dispute_evidence', runId); }
}

export class LossStore {
  constructor({ getDb }) { this.getDb = getDb; }
  async get(id) { return id ? rowData(await this.getDb().getById('pay_losses', PK.pay_losses, id)) : null; }
  async put(row) { await this.getDb().insert('pay_losses', PK.pay_losses, row.lossId, row); return row; }
  update(row) { return updateOnly(this, 'pay_losses', 'lossId', row); }
  listByCheckout(checkoutId) { return queryAllWhere(this.getDb(), 'pay_losses', "data->>'checkoutId' = ?", [checkoutId], r => r.checkoutId === checkoutId, 50); }
  listBySource(source) { return queryAllWhere(this.getDb(), 'pay_losses', "data->>'source' = ?", [source], r => r.source === source, 500); }
  async listWindow({ sinceIso, source = null, limit }) {
    const where = ["data->>'ts' >= ?"];
    const params = [sinceIso];
    if (source) { where.push("data->>'source' = ?"); params.push(source); }
    const rows = (await this.getDb().query('pay_losses', where.join(' AND '), params, limit + 1)).map(rowData)
      .filter(r => r && typeof r.ts === 'string' && r.ts >= sinceIso && (!source || r.source === source)).sort(desc('ts', 'lossId'));
    return { losses: rows.slice(0, limit), truncated: rows.length > limit };
  }
  listByRun(runId) { return queryAllByRun(this.getDb(), 'pay_losses', runId); }
}
```

`backend/services/payments/disputes/risk-events.js`:

```js
// backend/services/payments/disputes/risk-events.js — DISPUTE_LOST and LOSS_POSTED (spec §9; plan P3 ruling 11). Written
// DIRECTLY like P1's CHECKOUT_SCORED rows (risk-events.js): no emitRiskEvent (no WebSocket publish, no profile recalculation),
// subject `merchantId` (never `sellerId`: the seller-level readers filter by sellerId only), riskScore null, metadata from a
// fixed whitelist (payments ids, category, source, basis, amount), deterministic id (idempotent), per-process hourly cap.
import { RISK_EVENT_DOMAIN, RISK_EVENTS_MAX_PER_HOUR, DISPUTE_RISK_EVENT_TYPES } from '../constants.js';
import { disputeRiskEventIdFor } from './ids.js';

const METADATA_KEYS = Object.freeze({
  [DISPUTE_RISK_EVENT_TYPES.DISPUTE_LOST]: Object.freeze(['disputeId', 'reasonCategory', 'amountUsd', 'decidedBy']),
  [DISPUTE_RISK_EVENT_TYPES.LOSS_POSTED]: Object.freeze(['lossId', 'source', 'basis', 'amountUsd', 'reasonCategory'])
});

export function disputeRiskEventRow(kind, { ref, merchantId, at, runId, simulated, metadata }) {
  const keys = METADATA_KEYS[kind];
  if (!keys) throw Object.assign(new Error('risk_event_kind'), { code: 'risk_event_kind' });
  return {
    eventId: disputeRiskEventIdFor(kind, ref), merchantId, domain: RISK_EVENT_DOMAIN, eventType: kind, riskScore: null,
    metadata: Object.fromEntries(keys.map(k => [k, metadata?.[k] ?? null])), createdAt: at, runId: runId ?? null, simulated: simulated === true
  };
}

export function createDisputeRiskEventWriter({ getDb, clock = Date.now, enabled = true, maxPerHour = RISK_EVENTS_MAX_PER_HOUR }) {
  const writes = [];   // write times inside the last hour (per process; resets on restart, as P1's cap)
  return {
    async write(kind, input) {
      if (!enabled) return 'disabled';
      const row = disputeRiskEventRow(kind, input);
      if (typeof row.merchantId !== 'string' || !row.merchantId || typeof row.createdAt !== 'string') return 'invalid';
      const db = getDb();
      if (await db.getById('risk_events', 'event_id', row.eventId)) return 'exists';
      const now = clock();
      while (writes.length && writes[0] <= now - 3600e3) writes.shift();
      if (writes.length >= maxPerHour) return 'capped';
      await db.insert('risk_events', 'event_id', row.eventId, row);
      writes.push(now);
      return 'written';
    }
  };
}
```

`backend/services/payments/disputes/losses.js`:

```js
// backend/services/payments/disputes/losses.js
/**
 * Payments losses (spec §7 "Losses"; plan P3 R2, rulings 8, 9, 11, 14, 15). One pay_losses row per lost or accepted
 * chargeback, analyst write-off or analyst refund (the ATO funds_lost mirror is ato-loss-reader.js). A chargeback loss row
 * references the dispute's terminal posting (posted by the dispute service). Write-offs and refunds are posted here and are
 * analyst-only: a token-resolved reviewer ({ reviewerId }; the route never takes a reviewer from the body), a reason from
 * ANALYST_LOSS_REASONS, a checkout without an open dispute, and integer cents within the checkout's remaining capacity
 * (losses of every payments source on one checkout never exceed its amount). Idempotent: one write-off and one refund per
 * checkout (deterministic ids); the same amount again answers `exists`, another amount `loss_exists_conflict`. Write-ahead:
 * the loss row is stored with a pending posting before the ledger write and settled after it, so a crash in between resumes
 * (the adapter adopts a pair already written). Attribution is observable only (category, band and top factor at scoring,
 * liability carrier), never ground truth. Every loss writes one LOSS_POSTED risk event; analyst losses are audited with the
 * reviewer as actor (codes, amounts, payments ids). Per-checkout in-process lock (single gateway).
 */
import { REVIEWER_ID_RE } from '../../../agents/core/safety/governance/reviewer-store.js';
import { notifyAudit } from '../../../agents/core/safety/governance/notify.js';
import { centsOf, usdOf, liabilityOf } from '../../../agents/core/payment-risk/actions.js';
import { isTerminal } from '../../../agents/core/payment-risk/disputes.js';
import { errorCode, DISPUTE_RISK_EVENT_TYPES } from '../constants.js';
import { CheckoutStore, ScoreStore } from '../stores.js';
import { DisputeStore, LossStore } from './stores.js';
import { lossIdFor, createKeyedLock } from './ids.js';
import { PostingRefused } from './ledger-adapter.js';

export const LOSS_SOURCES = Object.freeze(['chargeback_lost', 'chargeback_accepted', 'write_off', 'refund', 'ato_funds_lost']);
export const PAYMENT_LOSS_SOURCES = Object.freeze(LOSS_SOURCES.filter(s => s !== 'ato_funds_lost'));
export const LOSS_BASES = Object.freeze(['simulated_issuer', 'deadline_missed', 'analyst', 'ato_recovery']);
export const ANALYST_LOSS_REASONS = Object.freeze(['confirmed_fraud', 'unrecoverable', 'goodwill']);
const BASIS_OF_DECISION = Object.freeze({ simulated_issuer: 'simulated_issuer', deadline_missed: 'deadline_missed', analyst_accepted: 'analyst' });
const AUDIT_TYPE = Object.freeze({ write_off: 'payments.loss_written_off', refund: 'payments.loss_refunded' });

export class LossError extends Error {
  constructor(code, status = 409) { super(code); this.name = 'LossError'; this.code = code; this.status = status; }
}

export function attributionOf({ checkout, score, dispute = null }) {
  return {
    reasonCategory: dispute?.reasonCategory ?? null,
    band: score?.band ?? null,
    topFactor: Array.isArray(score?.factors) && typeof score.factors[0]?.feature === 'string' ? score.factors[0].feature : null,
    carrier: checkout ? liabilityOf(checkout.issuer).carrier : null
  };
}

export class LossService {
  constructor({ getDb, ledger, riskEvents = null, getAudit = () => null, clock = Date.now, log = (m) => console.warn(m) }) {
    Object.assign(this, { getDb, ledger, riskEvents, getAudit, clock, log });
    this.checkouts = new CheckoutStore({ getDb });
    this.scores = new ScoreStore({ getDb });
    this.disputes = new DisputeStore({ getDb });
    this.losses = new LossStore({ getDb });
    this.withLock = createKeyedLock();
    this.stats = { recorded: 0, exists: 0, refused: 0, failed: 0, riskEvents: 0, riskEventsCapped: 0, lastFailureCode: null };
  }

  _now() { return new Date(this.clock()).toISOString(); }
  _fail(err) { this.stats.failed++; this.stats.lastFailureCode = errorCode(err); }

  /** Remaining loss capacity of a checkout in cents: its amount minus every payments loss row on it that is not refused
   *  (pending counts: it may still land). exceptLossId leaves one row out (resuming that row's own posting). */
  async capacityCents({ checkout, exceptLossId = null }) {
    const total = centsOf(checkout?.amount);
    if (total === null) return 0;
    const used = (await this.losses.listByCheckout(checkout.checkoutId))
      .filter(l => PAYMENT_LOSS_SOURCES.includes(l.source) && l.lossId !== exceptLossId && l.posting?.status !== 'refused')
      .reduce((s, l) => s + (Number.isInteger(l.amountCents) ? l.amountCents : 0), 0);
    return Math.max(0, total - used);
  }

  async _riskEvent(loss) {
    if (!this.riskEvents || !loss.merchantId) return null;
    try {
      const r = await this.riskEvents.write(DISPUTE_RISK_EVENT_TYPES.LOSS_POSTED, { ref: loss.lossId, merchantId: loss.merchantId, at: loss.ts, runId: loss.runId, simulated: loss.simulated, metadata: { lossId: loss.lossId, source: loss.source, basis: loss.basis, amountUsd: loss.amountUsd, reasonCategory: loss.attribution?.reasonCategory ?? null } });
      if (r === 'written') this.stats.riskEvents++;
      else if (r === 'capped') this.stats.riskEventsCapped++;
      return r;
    } catch (err) { this._fail(err); return 'failed'; }
  }

  /** The loss row of a lost or accepted dispute whose terminal posting is posted. Idempotent by loss id. */
  async recordChargebackLoss({ dispute }) {
    const kind = dispute?.state;
    if (kind !== 'lost' && kind !== 'accepted') throw new LossError('not_a_loss_state');
    const posting = dispute.postings?.[kind];
    if (posting?.status !== 'posted') throw new LossError('posting_not_posted');
    const source = kind === 'accepted' ? 'chargeback_accepted' : 'chargeback_lost';
    const lossId = lossIdFor(source, dispute.disputeId);
    return this.withLock(`checkout:${dispute.checkoutId}`, async () => {
      const existing = await this.losses.get(lossId);
      if (existing) { this.stats.exists++; return { status: 'exists', loss: existing }; }
      const [checkout, score] = await Promise.all([this.checkouts.get(dispute.checkoutId), this.scores.get(dispute.checkoutId)]);
      const now = this._now();
      let loss = {
        lossId, source, basis: BASIS_OF_DECISION[dispute.outcome?.decidedBy] ?? 'analyst', amountCents: posting.amountCents, amountUsd: usdOf(posting.amountCents), currency: 'USD',
        checkoutId: dispute.checkoutId, disputeId: dispute.disputeId, merchantId: dispute.merchantId ?? checkout?.merchantId ?? null,
        analystReason: dispute.outcome?.analystReason ?? null, reviewerId: dispute.outcome?.reviewerId ?? null,
        attribution: attributionOf({ checkout, score, dispute }), posting, journalEntryIds: [...(posting.entryIds || [])], sourceRef: null, subjectKind: null,
        ts: dispute.outcome?.at ?? now, runId: dispute.runId ?? null, simulated: dispute.simulated === true, recordedAt: now
      };
      await this.losses.put(loss);
      this.stats.recorded++;
      loss = { ...loss, riskEvent: await this._riskEvent(loss) };
      await this.losses.update(loss);
      return { status: 'recorded', loss };
    });
  }

  writeOff(input) { return this._analystLoss('write_off', input); }
  refund(input) { return this._analystLoss('refund', input); }

  async _analystLoss(kind, { checkoutId, amountUsd, reasonCode, reviewer } = {}) {
    const reviewerId = reviewer && typeof reviewer.reviewerId === 'string' && REVIEWER_ID_RE.test(reviewer.reviewerId) ? reviewer.reviewerId : null;
    if (!reviewerId) throw new LossError('reviewer_required', 401);
    if (!ANALYST_LOSS_REASONS.includes(reasonCode)) throw new LossError('invalid_reason', 400);
    const cents = typeof amountUsd === 'number' ? centsOf(amountUsd) : null;
    if (cents === null || Math.abs(cents - amountUsd * 100) > 1e-6) throw new LossError('amount_invalid', 422);
    if (typeof checkoutId !== 'string' || !checkoutId) throw new LossError('checkout_not_found', 404);
    const lossId = lossIdFor(kind, checkoutId);
    return this.withLock(`checkout:${checkoutId}`, async () => {
      const checkout = await this.checkouts.get(checkoutId);
      if (!checkout?.ts) throw new LossError('checkout_not_found', 404);
      if ((await this.disputes.listByCheckout(checkoutId)).some(d => !isTerminal(d.state) && !d.refused)) throw new LossError('dispute_open', 409);
      let loss = await this.losses.get(lossId);
      if (loss && loss.amountCents !== cents) throw new LossError('loss_exists_conflict', 409);
      if (loss?.posting?.status === 'posted') { this.stats.exists++; return { status: 'exists', loss }; }
      if (loss && loss.posting?.status !== 'pending') throw new LossError('loss_exists_conflict', 409);   // refused / imbalanced: an analyst matter, never a silent retry
      const capacity = await this.capacityCents({ checkout, exceptLossId: lossId });
      if (cents > capacity) { this.stats.refused++; throw new LossError('over_checkout_amount', 422); }
      const now = this._now();
      if (!loss) {
        const score = await this.scores.get(checkoutId);
        loss = {
          lossId, source: kind, basis: 'analyst', amountCents: cents, amountUsd: usdOf(cents), currency: 'USD', checkoutId, disputeId: null, merchantId: checkout.merchantId ?? null,
          analystReason: reasonCode, reviewerId, attribution: attributionOf({ checkout, score }), posting: { kind, status: 'pending', amountCents: cents, at: now },
          journalEntryIds: [], sourceRef: null, subjectKind: null, ts: now, runId: checkout.runId ?? null, simulated: checkout.simulated === true, recordedAt: now
        };
        await this.losses.put(loss);   // write-ahead
      }
      let r;
      try {
        r = await this.ledger.post({ kind, ref: checkoutId, amountCents: cents, maxCents: capacity, simulated: loss.simulated });
      } catch (err) {
        if (err instanceof PostingRefused) {
          await this.losses.update({ ...loss, posting: { ...loss.posting, status: 'refused', code: err.code } });
          this.stats.refused++;
          throw new LossError(err.code, 422);
        }
        this._fail(err);
        throw err;
      }
      loss = { ...loss, posting: r.record, journalEntryIds: r.record.status === 'posted' ? [...r.record.entryIds] : [] };
      await this.losses.update(loss);
      if (r.status === 'imbalanced') { this.stats.failed++; throw new LossError('ledger_imbalanced', 409); }
      this.stats.recorded++;
      loss = { ...loss, riskEvent: await this._riskEvent(loss) };
      await this.losses.update(loss);
      notifyAudit(this.getAudit(), { type: AUDIT_TYPE[kind], actor: reviewerId, subject: { kind: 'checkout', id: checkoutId }, summary: { lossId, source: kind, amountUsd: loss.amountUsd, reason: reasonCode, postingRef: r.record.postingKey }, refs: [lossId, checkoutId] });
      return { status: 'recorded', loss };
    });
  }

  status() { return { ...this.stats }; }
}
```

`backend/services/payments/disputes/ato-loss-reader.js`:

```js
// backend/services/payments/disputes/ato-loss-reader.js
/**
 * Read-only ATO funds_lost reader (spec §7, §9; plan P3 ruling 10). Reads ATO's risk_events rows (domain 'ato', eventType
 * 'FUNDS_LOST', written by services/ato/recovery/service.js:429; ATO code is not modified) in a bounded window and mirrors
 * each into one pay_losses row (source ato_funds_lost, basis ato_recovery; no ledger posting: ATO never posted one). Every
 * sync also removes mirror rows whose source event no longer exists, so an ATO run cleanup propagates within one interval.
 * It writes pay_losses only (never risk_events, cases or an ATO table). Admin views show the subject's kind only.
 */
import { rowData } from '../../../agents/core/account-security/fields.js';
import { centsOf, usdOf, canonicalInstant } from '../../../agents/core/payment-risk/actions.js';
import { errorCode } from '../constants.js';
import { LossStore } from './stores.js';
import { lossIdFor } from './ids.js';

export const ATO_DOMAIN = 'ato';
export const ATO_FUNDS_LOST = 'FUNDS_LOST';
export const ATO_SYNC_DEFAULTS = Object.freeze({ lookbackDays: 30, maxRows: 5000 });
const ATO_EVENT_ID_RE = /^RE-ATO-FL-[A-Za-z0-9]{1,64}$/;

export function mirrorRowOf(event, { now }) {
  const cents = centsOf(Number(event?.metadata?.amountUsd));
  const ts = canonicalInstant(event?.createdAt);
  if (!ATO_EVENT_ID_RE.test(String(event?.eventId)) || cents === null || !ts) return null;
  return {
    lossId: lossIdFor('ato_funds_lost', event.eventId), source: 'ato_funds_lost', basis: 'ato_recovery', amountCents: cents, amountUsd: usdOf(cents), currency: 'USD',
    checkoutId: null, disputeId: null, merchantId: null, analystReason: null, reviewerId: null,
    attribution: { reasonCategory: 'account_takeover', band: null, topFactor: null, carrier: 'platform' },
    posting: null, journalEntryIds: [], sourceRef: event.eventId, subjectKind: 'seller', subjectId: typeof event.sellerId === 'string' ? event.sellerId : null,
    caseRef: typeof event.metadata?.caseId === 'string' ? event.metadata.caseId : null,
    ts, runId: typeof event.runId === 'string' ? event.runId : null, simulated: event.simulated === true, recordedAt: now
  };
}

export class AtoLossReader {
  constructor({ getDb, clock = Date.now, config = ATO_SYNC_DEFAULTS }) {
    Object.assign(this, { getDb, clock, config });
    this.losses = new LossStore({ getDb });
    this.stats = { syncs: 0, mirrored: 0, removed: 0, invalid: 0, truncated: 0, syncFailed: 0, lastSyncAt: null, lastFailureCode: null };
  }

  async sync() {
    const now = new Date(this.clock()).toISOString();
    const since = new Date(this.clock() - this.config.lookbackDays * 86400000).toISOString();
    try {
      const db = this.getDb();
      const read = (await db.query('risk_events', "data->>'domain' = ? AND data->>'eventType' = ? AND data->>'createdAt' >= ?", [ATO_DOMAIN, ATO_FUNDS_LOST, since], this.config.maxRows + 1))
        .map(rowData).filter(e => e && e.domain === ATO_DOMAIN && e.eventType === ATO_FUNDS_LOST && typeof e.createdAt === 'string' && e.createdAt >= since);
      const truncated = read.length > this.config.maxRows;
      const out = { mirrored: 0, unchanged: 0, invalid: 0, removed: 0, truncated };
      const seen = new Set();
      for (const e of read.slice(0, this.config.maxRows)) {
        const row = mirrorRowOf(e, { now });
        if (!row) { out.invalid++; continue; }
        seen.add(row.sourceRef);
        const cur = await this.losses.get(row.lossId);
        if (cur && cur.amountCents === row.amountCents && cur.ts === row.ts && cur.runId === row.runId) { out.unchanged++; continue; }
        await this.losses.put(cur ? { ...row, recordedAt: cur.recordedAt } : row);
        out.mirrored++;
      }
      for (const m of await this.losses.listBySource('ato_funds_lost')) {
        if (seen.has(m.sourceRef)) continue;
        if (await db.getById('risk_events', 'event_id', m.sourceRef)) continue;   // outside the window but still there
        await db.delete('pay_losses', 'loss_id', m.lossId);
        out.removed++;
      }
      this.stats.syncs++;
      this.stats.mirrored += out.mirrored;
      this.stats.removed += out.removed;
      this.stats.invalid += out.invalid;
      if (truncated) this.stats.truncated++;
      this.stats.lastSyncAt = now;
      return out;
    } catch (err) {
      this.stats.syncFailed++;
      this.stats.lastFailureCode = errorCode(err);
      throw err;
    }
  }

  status() { return { ...this.stats }; }
}
```

`backend/services/payments/disputes/loss-summary.js`:

```js
// backend/services/payments/disputes/loss-summary.js — the unified loss view (spec §7 "one loss view with attribution by
// pattern and source"; plan P3 R6, ruling 8). Sums in integer cents; attribution by observable fields only; outcomes decided
// by the SIMULATED issuer are split from deterministic ones (deadline missed, analyst, ATO recovery) and disclosed.
import { LOSS_SOURCES, LOSS_BASES } from './losses.js';

export const LOSS_DISCLOSURES = Object.freeze(['simulated_runs', 'issuer_decisions_simulated', 'ato_funds_lost_mirrored_read_only', 'attribution_observable_only']);
const usd = (c) => Math.round(c) / 100;
const TOP_FACTORS = 8;

function group(losses, keyOf, seed = []) {
  const acc = Object.fromEntries(seed.map(k => [k, 0]));
  const n = Object.fromEntries(seed.map(k => [k, 0]));
  for (const l of losses) { const k = keyOf(l) ?? 'none'; acc[k] = (acc[k] || 0) + l.amountCents; n[k] = (n[k] || 0) + 1; }
  return Object.fromEntries(Object.keys(acc).map(k => [k, { count: n[k], usd: usd(acc[k]) }]));
}

export function summarizeLosses({ losses, disputes = [], truncated = false }) {
  const valid = losses.filter(l => Number.isInteger(l?.amountCents) && l.amountCents > 0);
  const total = valid.reduce((s, l) => s + l.amountCents, 0);
  const simulated = valid.filter(l => l.basis === 'simulated_issuer').reduce((s, l) => s + l.amountCents, 0);
  const factors = Object.entries(group(valid, l => l.attribution?.topFactor)).sort((a, b) => b[1].usd - a[1].usd || a[0].localeCompare(b[0])).slice(0, TOP_FACTORS);
  const won = disputes.filter(d => d?.state === 'won' && Number.isInteger(d.amountCents));
  return {
    count: valid.length, totalUsd: usd(total),
    bySource: group(valid, l => l.source, LOSS_SOURCES), byBasis: group(valid, l => l.basis, LOSS_BASES),
    byReasonCategory: group(valid, l => l.attribution?.reasonCategory), byBand: group(valid, l => l.attribution?.band),
    byTopFactor: Object.fromEntries(factors), byCarrier: group(valid, l => l.attribution?.carrier),
    split: { simulatedDecisionUsd: usd(simulated), deterministicUsd: usd(total - simulated) },
    recovered: { count: won.length, usd: usd(won.reduce((s, d) => s + d.amountCents, 0)), basis: 'simulated_issuer' },
    truncated: truncated === true, disclosures: LOSS_DISCLOSURES
  };
}
```

`label-wall.test.js`: `DETECTION_ENTRIES` gains `'disputes/stores.js', 'disputes/losses.js', 'disputes/risk-events.js', 'disputes/ato-loss-reader.js', 'disputes/loss-summary.js'`.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npx vitest run backend/services/payments/__tests__/losses.test.js backend/services/payments/__tests__/ato-loss-reader.test.js backend/services/payments/__tests__/loss-summary.test.js backend/services/payments/__tests__/risk-events-subject.test.js backend/services/payments/__tests__/label-wall.test.js backend/agents/core/safety/__tests__/audit-log.test.js`
Expected: PASS.

- [ ] **Step 5: Run the full unit command and commit**

```bash
git add backend/services/payments/disputes/stores.js backend/services/payments/disputes/losses.js backend/services/payments/disputes/risk-events.js backend/services/payments/disputes/ato-loss-reader.js backend/services/payments/disputes/loss-summary.js backend/services/payments/constants.js backend/agents/core/safety/governance/audit-log.js backend/services/payments/__tests__/helpers/dispute-world.js backend/services/payments/__tests__/losses.test.js backend/services/payments/__tests__/ato-loss-reader.test.js backend/services/payments/__tests__/loss-summary.test.js backend/services/payments/__tests__/risk-events-subject.test.js backend/services/payments/__tests__/label-wall.test.js
git commit -m "feat(payments): loss service (chargeback losses, analyst write-offs and refunds), dispute risk events, read-only ATO funds_lost mirror, loss summary

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---
### Task 6: Dispute service — intake, opening (SUSPENSE posting + case), transitions, idempotent follow-ups, deadline sweep (escalate near due, missed → lost), decision application; disputes in the case queue

**Implementer:** opus (money transitions, idempotency).

**Files:**
- Create: `backend/services/payments/disputes/case-sync.js`, `backend/services/payments/disputes/dispute-service.js`
- Modify: `backend/services/payments/constants.js` (append `DISPUTE_CASE_TYPE`, `DISPUTE_CASE_CHECKPOINT`, `isDisputeCase`), `backend/services/case-queue/index.js:1-37,212-214,250-252,283` (gated `payments_dispute` cases), `backend/services/payments/simulator/cleanup.js` (a run's dispute cases)
- Modify: `backend/services/payments/__tests__/helpers/dispute-world.js` (append `buildDisputeService`)
- Test: `backend/services/payments/__tests__/dispute-service.test.js`, `backend/services/case-queue/__tests__/dispute-cases.test.js` (create); `label-wall.test.js` (DETECTION_ENTRIES gain `disputes/case-sync.js`, `disputes/dispute-service.js`); key sets (R7) in `payments-1.integration.js:201`, `payments-2.integration.js:464` gain `'cases'`

**Interfaces:**
- Consumes: Task 2 (`transition`, `isTerminal`, `deadlineStatus`, `reasonCategoryOf`, `REASONS`), Task 4 (`PaymentsLedger`, `PostingRefused`, `FINAL_POSTING_STATUSES`, `postingKeyFor`, `disputeIdFor`, `evidenceIdFor`, `disputeCaseIdFor`, `createKeyedLock`), Task 5 (`DisputeStore`, `EvidenceStore`, `LossService.capacityCents` / `recordChargebackLoss`, `createDisputeRiskEventWriter`, `DISPUTE_RISK_EVENT_TYPES`), `CheckoutStore` (`stores.js`), `centsOf`.
- Injected (later tasks): `evidence = { assemble({ dispute }) → Promise<evidence row> }` (Task 7 `EvidenceBuilder`), `decider = { decide({ dispute, evidence }) → { outcome: 'won'|'lost', strength, roll, model } | null }` (Task 9 `createSimulatedIssuerDecider`), `drafter` (Task 8).
- Produces (`dispute-service.js`): `SERVICE_DEFAULTS = { sweepMs: 15000, maxScan: 5000, maxAssembleAttempts: 5 }`, `LABEL_VERSION = 'pay-dispute-label-v1'`, `OPEN_SCAN_STATES`, `class DisputeError extends Error { code, status }`, `class DisputeService { constructor({ getDb, ledger, losses, riskEvents?, evidence?, decider?, drafter?, getAudit?, reasons?, clock?, log?, config? }); intake(event) → Promise<{ status: 'opened'|'received'|'duplicate'|'rejected', disputeId?, code? }>; sweep() → Promise<{ scanned, relinked, escalated, missed, decided, followUps, failed, truncated }>; get(disputeId); status(); start(); stop({ timeoutMs }) }` and the internal steps later tasks call: `withLock(key, fn)`, `_terminal(d, action, { actor, outcome, extra })`, `_followUps(d)`, `_syncCase(d)`, `_afterAssemble(dispute, evidence)` (no-op hook until Task 8).
- Dispute row: `{ disputeId, disputeRef, eventId, checkoutId, runId, simulated, merchantId, network, reasonCode, reasonCategory, amount, amountCents, currency, openedAt, dueAt, dayMs, receivedAt, state, stateHistory: [{ from, to, action, actor, at }], caseId, caseResolved, escalatedAt, reviewedAt, submission, outcome: { state, decidedBy: 'simulated_issuer'|'deadline_missed'|'analyst_accepted', at, … }, label, postings: { opened?, won?, lost?, accepted? }, lossId, riskEvent, followUpsDone, assembleAttempts, attention, refused, lastFailureCode }`.
- Produces (`case-sync.js`): `RESOLUTION_OF = { won: 'DISPUTE_WON', lost: 'DISPUTE_LOST', accepted: 'DISPUTE_ACCEPTED' }`, `caseFieldsFor(dispute)`, `syncCase({ getDb, dispute, now }) → { caseId, resolved }`.
- Produces (`constants.js`): `DISPUTE_CASE_TYPE = 'payments_dispute'`, `DISPUTE_CASE_CHECKPOINT = 'PAYMENTS_DISPUTE'`, `isDisputeCase(c) → boolean`.
- Produces (test helper): `buildDisputeService({ db, clock, evidence?, decider?, drafter?, audit?, config? }) → { service, ledger, losses }` (real `FinancialLedger` — the test file mocks the database factory).

- [ ] **Step 1: Write the failing tests**

Append to `backend/services/payments/__tests__/helpers/dispute-world.js`:

```js
import ledgerModule from '../../../financial-platform/services/ledger.js';
import { PaymentsLedger } from '../../disputes/ledger-adapter.js';
import { LossService } from '../../disputes/losses.js';
import { createDisputeRiskEventWriter } from '../../disputes/risk-events.js';
import { DisputeService } from '../../disputes/dispute-service.js';

/** The dispute service on a fake query db with the REAL FinancialLedger (the calling test file must vi.mock the database
 *  factory so the ledger writes to the same db). */
export function buildDisputeService({ db, clock, evidence = null, decider = null, drafter = null, audit = null, config = {} }) {
  const getDb = () => db;
  const ledger = new PaymentsLedger({ getDb, ledger: new ledgerModule.FinancialLedger(), clock });
  const riskEvents = createDisputeRiskEventWriter({ getDb, clock });
  const losses = new LossService({ getDb, ledger, riskEvents, getAudit: () => audit, clock, log: () => {} });
  const service = new DisputeService({ getDb, ledger, losses, riskEvents, evidence, decider, drafter, getAudit: () => audit, clock, log: () => {}, config });
  return { service, ledger, losses };
}
```

`backend/services/payments/__tests__/dispute-service.test.js`:

```js
// Plan P3 Task 6 (R2, rulings 3, 4, 11, 12, 14): intake opens a dispute (SUSPENSE posting + gated case), refusals never move
// money, the sweep relinks, escalates, loses missed deadlines and applies issuer decisions, follow-ups are idempotent and
// recover from a crash, posting after a reversal or above the checkout amount is impossible.
import { describe, it, expect, vi, beforeEach } from 'vitest';
const { dbRef } = vi.hoisted(() => ({ dbRef: { current: null } }));
vi.mock('../../../shared/common/database-factory.js', () => ({ getDbOps: () => dbRef.current }));
import ledgerModule from '../../financial-platform/services/ledger.js';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';
import { normalizeDisputeEvent } from '../../../agents/core/payment-risk/dispute-event.js';
import { isKnownReason } from '../disputes/reasons.js';
import { disputeIdFor, evidenceIdFor, disputeCaseIdFor, lossIdFor } from '../disputes/ids.js';
import { DisputeError, LABEL_VERSION } from '../disputes/dispute-service.js';
import { disputeEvent } from './helpers/dispute-events.js';
import { seedCheckout, buildDisputeService } from './helpers/dispute-world.js';

const T = (iso) => Date.parse(iso);
const D = disputeIdFor('PDR-TEST-000001');
let db, clock, service, evidence, decider;
const now = () => clock.t;
const ev = (over) => normalizeDisputeEvent(disputeEvent(over), { isKnownReason }).event;
const table = (t) => [...(db.tables.get(t)?.values() || [])].map(r => r.data);
const net = (account) => table('financial_ledger').filter(r => r.accountType === account).reduce((s, r) => s + (r.entryType === 'CREDIT' ? 1 : -1) * Math.round(r.amount * 100), 0);
const dispute = () => db.tables.get('pay_disputes').get(D).data;

beforeEach(async () => {
  db = fakeQueryDb();
  dbRef.current = db;
  clock = { t: T('2026-12-20T12:00:30.000Z') };
  evidence = { assemble: vi.fn(async ({ dispute: d }) => ({ evidenceId: evidenceIdFor(d.disputeId), disputeId: d.disputeId, facts: [] })) };
  decider = { decide: vi.fn(() => ({ outcome: 'won', strength: 0.8, roll: 0.1, model: 'test-decider' })) };
  ({ service } = buildDisputeService({ db, clock: now, evidence, decider }));
  await seedCheckout(db);
});

describe('intake', () => {
  it('opens: SUSPENSE posting, a gated case, evidence assembled -> evidence_due; follow-ups done; no risk event yet', async () => {
    expect(await service.intake(ev())).toEqual({ status: 'opened', disputeId: D });
    const d = dispute();
    expect(d).toMatchObject({ state: 'evidence_due', merchantId: 'SLR-TESTONE', reasonCategory: 'fraud', amountCents: 4999, caseId: disputeCaseIdFor(D), followUpsDone: true, postings: { opened: { status: 'posted', amountCents: 4999 } } });
    expect(d.stateHistory.map(h => h.action)).toEqual(['receive', 'open', 'assemble']);
    expect(net('SUSPENSE')).toBe(-4999);
    expect(net('SETTLEMENT')).toBe(4999);
    const c = table('cases')[0];
    expect(c).toMatchObject({ caseId: disputeCaseIdFor(D), type: 'payments_dispute', checkpoint: 'PAYMENTS_DISPUTE', priority: 'HIGH', status: 'OPEN', sellerId: null, entityId: D, disputeId: D, runId: 'PSIM-TEST', simulated: true });
    expect(table('risk_events')).toHaveLength(0);
    expect(evidence.assemble).toHaveBeenCalledTimes(1);
  });
  it('a redelivered event is a duplicate; another event for the same network dispute is a conflict', async () => {
    await service.intake(ev());
    expect(await service.intake(ev())).toEqual({ status: 'duplicate', disputeId: D });
    expect(await service.intake(ev({ eventId: 'PDE-TEST-000009' }))).toEqual({ status: 'rejected', code: 'dispute_conflict' });
    expect(table('financial_ledger')).toHaveLength(2);
  });
  it.each([
    ['run mismatch', () => ev({ runId: 'PSIM-OTHER' }), 'run_mismatch'],
    ['network other than the card brand', () => ev({ network: 'mastercard', reasonCode: '4837' }), 'network_mismatch'],
    ['amount above the checkout amount (over-amount)', () => ev({ amount: { value: 50, currency: 'USD' } }), 'amount_exceeds_checkout']
  ])('refuses %s without moving money', async (_n, build, code) => {
    expect(await service.intake(build())).toEqual({ status: 'rejected', code });
    expect(table('financial_ledger')).toHaveLength(0);
    expect(table('pay_disputes')).toHaveLength(0);
    expect(table('cases')).toHaveLength(0);
  });
  it('refuses a chargeback on a checkout the issuer never authorised', async () => {
    db = fakeQueryDb(); dbRef.current = db;
    ({ service } = buildDisputeService({ db, clock: now, evidence, decider }));
    await seedCheckout(db, { issuer: { decision: 'declined', responseCode: '05', threeDS: 'not_attempted', liabilityShift: false } });
    expect(await service.intake(ev())).toEqual({ status: 'rejected', code: 'checkout_not_authorized' });
  });
  it('a chargeback before its checkout is stored waits as received (no money) and opens on the sweep once it arrives', async () => {
    db = fakeQueryDb(); dbRef.current = db;
    ({ service } = buildDisputeService({ db, clock: now, evidence, decider }));
    expect(await service.intake(ev())).toEqual({ status: 'received', disputeId: D });
    await service.sweep();
    expect(dispute().state).toBe('received');
    expect(table('financial_ledger')).toHaveLength(0);
    await seedCheckout(db);
    expect((await service.sweep()).relinked).toBe(1);
    expect(dispute().state).toBe('evidence_due');
    expect(net('SUSPENSE')).toBe(-4999);
  });
});

describe('deadline sweep', () => {
  it('near due escalates the case to CRITICAL once; a missed deadline loses with a balanced loss, a loss row, both risk events, a label and a resolved case', async () => {
    await service.intake(ev());
    clock.t = T('2026-12-20T12:17:00.000Z');
    expect((await service.sweep()).escalated).toBe(1);
    expect(dispute().escalatedAt).toBe('2026-12-20T12:17:00.000Z');
    expect(table('cases')[0].priority).toBe('CRITICAL');
    expect((await service.sweep()).escalated).toBe(0);
    clock.t = T('2026-12-20T12:20:00.000Z');
    expect((await service.sweep()).missed).toBe(1);
    const d = dispute();
    expect(d).toMatchObject({ state: 'lost', outcome: { state: 'lost', decidedBy: 'deadline_missed' }, postings: { lost: { status: 'posted', amountCents: 4999 } }, lossId: lossIdFor('chargeback_lost', D), riskEvent: 'written', caseResolved: true, followUpsDone: true });
    expect(d.label).toEqual({ version: LABEL_VERSION, outcome: 'lost', reasonCategory: 'fraud', fraudReason: true, decidedBy: 'deadline_missed', labeledAt: '2026-12-20T12:20:00.000Z' });
    expect(net('SUSPENSE')).toBe(0);
    expect(net('FRAUD_LOSS')).toBe(-4999);
    expect((await new ledgerModule.FinancialLedger().reconcile()).balanced).toBe(true);
    expect(table('pay_losses')).toEqual([expect.objectContaining({ source: 'chargeback_lost', basis: 'deadline_missed', amountCents: 4999 })]);
    expect(table('risk_events').map(r => r.eventType).sort()).toEqual(['DISPUTE_LOST', 'LOSS_POSTED']);
    for (const r of table('risk_events')) { expect(r.merchantId).toBe('SLR-TESTONE'); expect(Object.keys(r)).not.toContain('sellerId'); }
    expect(table('cases')[0]).toMatchObject({ status: 'RESOLVED', resolution: 'DISPUTE_LOST' });
    await service.sweep();
    await service.sweep();
    expect(table('financial_ledger')).toHaveLength(4);   // no second posting, ever
  });
  it('applies the injected issuer decision after the decision delay: won reverses SUSPENSE with no loss and no DISPUTE_LOST', async () => {
    await service.intake(ev());
    await db.update('pay_disputes', 'dispute_id', D, { ...dispute(), state: 'submitted', submission: { reviewerId: 'ana', at: '2026-12-20T12:05:00.000Z', citedFactIds: [], decisionDueAt: '2026-12-20T12:10:00.000Z' } });
    clock.t = T('2026-12-20T12:09:00.000Z');
    expect((await service.sweep()).decided).toBe(0);
    clock.t = T('2026-12-20T12:10:00.000Z');
    expect((await service.sweep()).decided).toBe(1);
    expect(decider.decide).toHaveBeenCalledWith(expect.objectContaining({ dispute: expect.objectContaining({ disputeId: D }) }));
    expect(dispute()).toMatchObject({ state: 'won', outcome: { decidedBy: 'simulated_issuer', strength: 0.8, roll: 0.1, model: 'test-decider' }, postings: { won: { status: 'posted' } }, label: { outcome: 'won', fraudReason: true } });
    for (const a of ['SUSPENSE', 'SETTLEMENT']) expect(net(a)).toBe(0);
    expect(table('pay_losses')).toHaveLength(0);
    expect(table('risk_events')).toHaveLength(0);
    expect(table('cases')[0]).toMatchObject({ status: 'RESOLVED', resolution: 'DISPUTE_WON' });
  });
  it('a lost decision posts the loss with the simulated basis', async () => {
    decider.decide.mockReturnValue({ outcome: 'lost', strength: 0.1, roll: 0.9, model: 'test-decider' });
    await service.intake(ev());
    await db.update('pay_disputes', 'dispute_id', D, { ...dispute(), state: 'submitted', submission: { decisionDueAt: '2026-12-20T12:00:00.000Z', citedFactIds: [] } });
    await service.sweep();
    expect(dispute()).toMatchObject({ state: 'lost', outcome: { decidedBy: 'simulated_issuer' } });
    expect(table('pay_losses')[0]).toMatchObject({ basis: 'simulated_issuer' });
  });
  it('without a decider a submitted dispute waits (counted), money untouched', async () => {
    ({ service } = buildDisputeService({ db, clock: now, evidence, decider: null }));
    await service.intake(ev());
    await db.update('pay_disputes', 'dispute_id', D, { ...dispute(), state: 'submitted', submission: { decisionDueAt: '2026-12-20T12:00:00.000Z', citedFactIds: [] } });
    await service.sweep();
    expect(dispute().state).toBe('submitted');
    expect(service.status().awaitingIssuer).toBe(1);
    expect(table('financial_ledger')).toHaveLength(2);
  });
});

describe('money safety through the service', () => {
  it('a ledger failure leaves the posting pending; the next sweep posts it exactly once', async () => {
    await service.intake(ev());
    const real = db.insert;
    let fail = true;
    db.insert = async (t, ...a) => { if (t === 'financial_ledger' && fail) { fail = false; throw new Error('db down'); } return real(t, ...a); };
    clock.t = T('2026-12-20T12:21:00.000Z');
    await service.sweep();
    db.insert = real;
    expect(dispute()).toMatchObject({ state: 'lost', followUpsDone: false, postings: { lost: { status: 'pending' } } });
    await service.sweep();
    expect(dispute()).toMatchObject({ followUpsDone: true, postings: { lost: { status: 'posted' } } });
    expect(table('financial_ledger')).toHaveLength(4);
    expect(net('SUSPENSE')).toBe(0);
  });
  it('posting after a reversal is impossible: a won dispute cannot be lost, and a forced loss posting is refused', async () => {
    await service.intake(ev());
    await db.update('pay_disputes', 'dispute_id', D, { ...dispute(), state: 'submitted', submission: { decisionDueAt: '2026-12-20T12:00:00.000Z', citedFactIds: [] } });
    await service.sweep();
    const won = dispute();
    expect(won.state).toBe('won');
    await expect(service._terminal(won, 'deadline_missed', { actor: 'system', outcome: {} })).rejects.toMatchObject({ code: 'invalid_transition' });
    const forced = await service._ensurePosting({ ...won, state: 'lost' }, 'lost');
    expect(forced.postings.lost).toMatchObject({ status: 'refused', code: 'already_reversed' });
    expect(table('financial_ledger')).toHaveLength(4);
    expect(net('FRAUD_LOSS')).toBe(0);
  });
  it('over-amount across sources: a refund already posted makes the chargeback loss posting refused (flagged), never posted', async () => {
    await service.intake(ev());
    await db.insert('pay_losses', 'loss_id', 'PLS-refund', { lossId: 'PLS-refund', source: 'refund', checkoutId: 'CHK-TEST-000001', amountCents: 4999, posting: { status: 'posted' }, runId: 'PSIM-TEST', simulated: true });
    clock.t = T('2026-12-20T12:21:00.000Z');
    await service.sweep();
    expect(dispute()).toMatchObject({ state: 'lost', attention: 'posting_refused:over_amount', postings: { lost: { status: 'refused', code: 'over_amount' } }, followUpsDone: true });
    expect(net('FRAUD_LOSS')).toBe(0);
    expect(table('pay_losses')).toHaveLength(1);
  });
  it('an analyst-only move by the system is refused (actor mismatch)', async () => {
    await service.intake(ev());
    await expect(service._terminal(dispute(), 'accept', { actor: 'system', outcome: {} })).rejects.toBeInstanceOf(DisputeError);
  });
  it('sweep is single-flight', async () => {
    const a = service.sweep();
    const b = service.sweep();
    expect(a).toBe(b);
    await a;
  });
});
```

`backend/services/case-queue/__tests__/dispute-cases.test.js`:

```js
// Plan P3 ruling 12: payments dispute cases are admin-gated like account_security cases; without the token the list and
// single reads drop ids, amounts, reason and deadline and keep the day only; the generic status / assign routes refuse them
// (409 dispute_case_managed); notes are merged into a fresh read.
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import express from 'express';

const rows = new Map();
vi.mock('../../../shared/common/database.js', () => ({
  db_ops: {
    getAll: async () => [...rows.values()].map(data => ({ data })),
    getById: async (_t, _pk, id) => (rows.has(id) ? { data: rows.get(id) } : null),
    update: async (_t, _pk, id, data) => { rows.set(id, data); },
    insert: async (_t, _pk, id, data) => { rows.set(id, data); }
  }
}));
const { default: router } = await import('../index.js');
const TOKEN = 'dispute-case-token';
const ID = 'CASE-PAY-ABCDEFGHIJKL';
let server, base;
beforeAll(() => {
  process.env.SAFETY_ADMIN_TOKEN = TOKEN;
  const app = express();
  app.use(express.json());
  app.use('/api/cases', router);
  server = app.listen(0);
  base = `http://127.0.0.1:${server.address().port}/api/cases`;
});
afterAll(() => { server.close(); delete process.env.SAFETY_ADMIN_TOKEN; });
beforeEach(() => { rows.clear(); rows.set(ID, { caseId: ID, type: 'payments_dispute', checkpoint: 'PAYMENTS_DISPUTE', priority: 'HIGH', status: 'OPEN', sellerId: null, entityId: 'PDS-abcdefghijabcdefghij', disputeId: 'PDS-abcdefghijabcdefghij', checkoutId: 'CHK-TEST-000001', merchantId: 'SLR-TESTONE', reasonCategory: 'fraud', amount: 49.99, dueAt: '2026-12-20T12:20:00.000Z', resolution: null, runId: 'PSIM-TEST', simulated: true, createdAt: '2026-12-20T12:00:31.000Z', updatedAt: '2026-12-20T12:00:31.000Z' }); });
const send = (method, path, body, token) => fetch(base + path, { method, headers: { 'content-type': 'application/json', ...(token ? { 'x-safety-admin-token': token } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });

describe('payments_dispute cases', () => {
  it('open reads drop ids, amounts, reason, deadline and run; times keep the day; the admin read keeps them', async () => {
    const list = (await (await send('GET', '/')).json()).data.find(c => c.caseId === ID);
    const one = (await (await send('GET', `/${ID}`)).json()).data;
    for (const v of [list, one]) {
      for (const k of ['entityId', 'disputeId', 'checkoutId', 'merchantId', 'reasonCategory', 'amount', 'dueAt', 'runId', 'resolution']) expect(v, k).not.toHaveProperty(k);
      expect(v).toMatchObject({ redacted: true, type: 'payments_dispute', priority: 'HIGH', status: 'OPEN', createdAt: '2026-12-20T00:00:00.000Z' });
    }
    expect(JSON.stringify(list)).not.toMatch(/PDS-|CHK-|SLR-|PSIM-|49\.99/);
    const admin = (await (await send('GET', `/${ID}`, undefined, TOKEN)).json()).data;
    expect(admin).toMatchObject({ disputeId: 'PDS-abcdefghijabcdefghij', checkoutId: 'CHK-TEST-000001', amount: 49.99 });
    expect(admin.redacted).toBeUndefined();
  });
  it('status and assign: 401 without the token, 409 dispute_case_managed with it (disputes move only through the disputes API)', async () => {
    expect((await send('PATCH', `/${ID}/status`, { status: 'RESOLVED' })).status).toBe(401);
    expect((await send('PATCH', `/${ID}/assign`, { assignee: 'x' })).status).toBe(401);
    const s = await send('PATCH', `/${ID}/status`, { status: 'RESOLVED' }, TOKEN);
    expect(s.status).toBe(409);
    expect((await s.json()).error).toBe('dispute_case_managed');
    expect((await send('PATCH', `/${ID}/assign`, { assignee: 'x' }, TOKEN)).status).toBe(409);
    expect(rows.get(ID).status).toBe('OPEN');
  });
  it('notes need the token and merge into the latest row', async () => {
    expect((await send('POST', `/${ID}/notes`, { author: 'ana', text: 'asked for delivery proof' })).status).toBe(401);
    rows.set(ID, { ...rows.get(ID), priority: 'CRITICAL' });   // a service update between the route's two reads
    expect((await send('POST', `/${ID}/notes`, { author: 'ana', text: 'asked for delivery proof' }, TOKEN)).status).toBe(200);
    expect(rows.get(ID)).toMatchObject({ priority: 'CRITICAL', notes: [expect.objectContaining({ author: 'ana' })] });
  });
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npx vitest run backend/services/payments/__tests__/dispute-service.test.js backend/services/case-queue/__tests__/dispute-cases.test.js`
Expected: FAIL — `Cannot find module '../../disputes/dispute-service.js'`; the case-queue test fails (no redaction, status 200).

- [ ] **Step 3: Implement**

`backend/services/payments/constants.js` — append:

```js
/** Plan P3 ruling 12: dispute cases in the existing case queue (written directly, gated, moved only by the disputes API). */
export const DISPUTE_CASE_TYPE = 'payments_dispute';
export const DISPUTE_CASE_CHECKPOINT = 'PAYMENTS_DISPUTE';
export const isDisputeCase = (c) => c?.type === DISPUTE_CASE_TYPE;
```

`backend/services/payments/disputes/case-sync.js`:

```js
// backend/services/payments/disputes/case-sync.js — one case-queue row per dispute (spec §7 "Dispute cases appear in the
// existing case queue"; plan P3 ruling 12). Written directly to `cases` (never POST /api/cases, which starts the paid
// AlertTriageAgent), id CASE-PAY-<12 letters> (a pure function of the dispute: idempotent), sellerId null (the merchant is
// a seller; the case must not count as the merchant's own case or pull its profile into the case view). Updates re-read the
// row right before writing and keep notes / assignee (ATO-3 F-m6 pattern); the case-queue routes gate the type.
import { rowData } from '../../../agents/core/account-security/fields.js';
import { isTerminal } from '../../../agents/core/payment-risk/disputes.js';
import { DISPUTE_CASE_TYPE, DISPUTE_CASE_CHECKPOINT } from '../constants.js';
import { disputeCaseIdFor } from './ids.js';

export const RESOLUTION_OF = Object.freeze({ won: 'DISPUTE_WON', lost: 'DISPUTE_LOST', accepted: 'DISPUTE_ACCEPTED' });

export function caseFieldsFor(d) {
  const terminal = isTerminal(d.state);
  const status = terminal ? 'RESOLVED' : (d.state === 'submitted' || d.reviewedAt) ? 'IN_REVIEW' : 'OPEN';
  return {
    type: DISPUTE_CASE_TYPE, checkpoint: DISPUTE_CASE_CHECKPOINT, priority: d.escalatedAt ? 'CRITICAL' : 'HIGH', status,
    sellerId: null, entityId: d.disputeId, entityType: DISPUTE_CASE_TYPE, disputeId: d.disputeId, checkoutId: d.checkoutId, merchantId: d.merchantId ?? null,
    reasonCategory: d.reasonCategory, amount: d.amount, dueAt: d.dueAt, decision: null, riskScore: 0, reasoning: null, agentId: null,
    resolution: terminal ? RESOLUTION_OF[d.state] : null, runId: d.runId ?? null, simulated: d.simulated === true
  };
}

export async function syncCase({ getDb, dispute, now }) {
  const caseId = dispute.caseId ?? disputeCaseIdFor(dispute.disputeId);
  const db = getDb();
  const fields = caseFieldsFor(dispute);
  const resolved = fields.status === 'RESOLVED';
  const cur = rowData(await db.getById('cases', 'case_id', caseId));
  if (!cur) {
    await db.insert('cases', 'case_id', caseId, { caseId, ...fields, createdAt: now, updatedAt: now, resolvedAt: resolved ? now : null });
    return { caseId, resolved };
  }
  const same = Object.entries(fields).every(([k, v]) => JSON.stringify(cur[k] ?? null) === JSON.stringify(v ?? null));
  if (same) return { caseId, resolved };
  const fresh = rowData(await db.getById('cases', 'case_id', caseId)) ?? cur;
  await db.update('cases', 'case_id', caseId, { ...fresh, ...fields, updatedAt: now, resolvedAt: resolved ? (fresh.resolvedAt ?? now) : null });
  return { caseId, resolved };
}
```

`backend/services/payments/disputes/dispute-service.js`:

```js
// backend/services/payments/disputes/dispute-service.js
/**
 * The dispute service (spec §7; plan P3 R2, R5, rulings 3, 4, 7, 11, 12, 14).
 * Intake: a normalized payments.disputes event becomes one pay_disputes row (id from the network's dispute reference:
 * a redelivery is a duplicate, another event for the same reference a conflict). With its checkout stored, the chargeback
 * is checked against it (same run, authorised, network = card brand, amount <= checkout amount; any failure is refused with
 * a code and never moves money) and opened; without it, it waits as `received` and the sweep opens it once the checkout
 * arrives. Opening posts the amount to SUSPENSE, writes the gated case and assembles the deterministic evidence (injected
 * EvidenceBuilder): opened -> evidence_due.
 * Transitions go through the core machine with their only allowed actor. Every money step is a follow-up run under the
 * dispute's lock and is idempotent: postings are write-ahead (a pending record is stored before the ledger call; the
 * adapter adopts a pair that already landed), the loss row and the risk events have deterministic ids, the case is synced
 * by value. A failed step leaves followUpsDone false and the sweep retries it; refused or imbalanced postings are final and
 * flag the dispute (`attention`) for an analyst. A terminal loss posting that would push the checkout's losses above its
 * amount is refused (over_amount) without a ledger call.
 * The sweep (every SERVICE_DEFAULTS.sweepMs, single-flight, bounded scan) relinks received disputes, escalates the case to
 * CRITICAL once when the deadline is near (escalateDays before due), loses a missed deadline (deadline_missed -> lost,
 * decidedBy deadline_missed), applies the injected issuer decision once the decision delay passed (decide_won / decide_lost,
 * decidedBy simulated_issuer; without a decider the dispute waits, counted) and re-runs unfinished follow-ups. Every
 * terminal outcome stores a training label. Single gateway: the lock is in-process.
 */
import { transition, isTerminal, deadlineStatus } from '../../../agents/core/payment-risk/disputes.js';
import { centsOf } from '../../../agents/core/payment-risk/actions.js';
import { errorCode, DISPUTE_RISK_EVENT_TYPES } from '../constants.js';
import { CheckoutStore } from '../stores.js';
import { DisputeStore, EvidenceStore } from './stores.js';
import { REASONS, reasonCategoryOf } from './reasons.js';
import { disputeIdFor, evidenceIdFor, postingKeyFor, createKeyedLock } from './ids.js';
import { PostingRefused, FINAL_POSTING_STATUSES } from './ledger-adapter.js';
import { syncCase } from './case-sync.js';

export const SERVICE_DEFAULTS = Object.freeze({ sweepMs: 15000, maxScan: 5000, maxAssembleAttempts: 5 });
export const LABEL_VERSION = 'pay-dispute-label-v1';
export const OPEN_SCAN_STATES = Object.freeze(['received', 'opened', 'evidence_due', 'submitted']);

export class DisputeError extends Error {
  constructor(code, status = 409, extra = {}) { super(code); this.name = 'DisputeError'; this.code = code; this.status = status; Object.assign(this, extra); }
}

const finalPosting = (p) => Boolean(p) && FINAL_POSTING_STATUSES.includes(p.status);

export class DisputeService {
  constructor({ getDb, ledger, losses, riskEvents = null, evidence = null, decider = null, drafter = null, getAudit = () => null, reasons = REASONS, clock = Date.now, log = (m) => console.warn(m), config = {} }) {
    Object.assign(this, { getDb, ledger, losses, riskEvents, evidence, decider, drafter, getAudit, reasons, clock, log });
    this.config = { ...SERVICE_DEFAULTS, ...config };
    this.checkouts = new CheckoutStore({ getDb });
    this.disputes = new DisputeStore({ getDb });
    this.evidenceStore = new EvidenceStore({ getDb });
    this.withLock = createKeyedLock();
    this.timer = null;
    this._sweeping = null;
    this.stats = {
      received: 0, opened: 0, intakeReceived: 0, duplicates: 0, rejected: 0, rejectedBy: {}, relinked: 0, assembled: 0, assembleFailed: 0,
      escalated: 0, deadlineMissed: 0, decided: 0, awaitingIssuer: 0, submitted: 0, won: 0, lost: 0, accepted: 0,
      postingsPosted: 0, postingsRefused: 0, postingsImbalanced: 0, attention: 0, lossesRecorded: 0, riskEvents: 0, riskEventsCapped: 0, labels: 0,
      followUpFailed: 0, sweeps: 0, sweepFailed: 0, sweepTruncated: 0, lastSweepAt: null, lastFailureCode: null
    };
  }

  _nowIso() { return new Date(this.clock()).toISOString(); }
  _fail(step, err) { this.stats.followUpFailed++; this.stats.lastFailureCode = `${step}:${errorCode(err)}`.slice(0, 80); this.log(`[payments] dispute ${step} failed: ${errorCode(err)}`); }
  _reject(code) { this.stats.rejected++; this.stats.rejectedBy[code] = (this.stats.rejectedBy[code] || 0) + 1; return { status: 'rejected', code }; }
  _moved(row, t, actor, extra = {}) {
    return { ...row, ...extra, state: t.to, stateHistory: [...(row.stateHistory || []), { from: t.from, to: t.to, action: t.action, actor, at: this._nowIso() }], followUpsDone: false };
  }

  get(disputeId) { return this.disputes.get(disputeId); }

  _checkoutRefusal(d, checkout) {
    if (checkout.runId !== d.runId) return 'run_mismatch';
    if (checkout.issuer?.decision !== 'approved') return 'checkout_not_authorized';
    if (checkout.cardBrand !== d.network) return 'network_mismatch';
    const cents = centsOf(checkout.amount);
    if (cents === null || d.amountCents > cents) return 'amount_exceeds_checkout';
    return null;
  }

  async intake(event) {
    const disputeId = disputeIdFor(event.disputeRef);
    return this.withLock(disputeId, async () => {
      const existing = await this.disputes.get(disputeId);
      if (existing) {
        if (existing.eventId === event.eventId) { this.stats.duplicates++; return { status: 'duplicate', disputeId }; }
        return this._reject('dispute_conflict');
      }
      const reasonCategory = reasonCategoryOf(event.network, event.reasonCode);
      if (!reasonCategory) return this._reject('reason_code');
      const now = this._nowIso();
      const row = {
        disputeId, disputeRef: event.disputeRef, eventId: event.eventId, checkoutId: event.checkoutId, runId: event.runId, simulated: event.simulated === true,
        merchantId: null, network: event.network, reasonCode: event.reasonCode, reasonCategory, amount: event.amount, amountCents: event.amountCents, currency: event.currency,
        openedAt: event.openedAt, dueAt: event.dueAt, dayMs: event.dayMs, receivedAt: now, state: 'received',
        stateHistory: [{ from: null, to: 'received', action: 'receive', actor: 'system', at: now }],
        caseId: null, caseResolved: false, escalatedAt: null, reviewedAt: null, submission: null, outcome: null, label: null, postings: {},
        lossId: null, riskEvent: null, followUpsDone: false, assembleAttempts: 0, attention: null, refused: null, lastFailureCode: null
      };
      const checkout = await this.checkouts.get(event.checkoutId);
      if (checkout?.ts) { const code = this._checkoutRefusal(row, checkout); if (code) return this._reject(code); }
      await this.disputes.put(row);
      this.stats.received++;
      if (!checkout?.ts) { this.stats.intakeReceived++; return { status: 'received', disputeId }; }
      await this._open(row, checkout);
      return { status: 'opened', disputeId };
    });
  }

  async _open(row, checkout) {
    const t = transition(row.state, 'open', { actor: 'system' });
    if (!t.ok) return row;
    const opened = this._moved(row, t, 'system', { merchantId: checkout.merchantId ?? null });
    await this.disputes.update(opened);
    this.stats.opened++;
    return this._followUps(opened);
  }

  /** Idempotent follow-ups of the dispute's current state (caller holds the dispute lock). */
  async _followUps(d) {
    let cur = d;
    let ok = true;
    const step = async (name, fn) => { try { const next = await fn(cur); if (next) cur = next; } catch (err) { ok = false; this._fail(name, err); } };
    if (cur.state === 'received' || cur.refused) return cur;
    await step('posting_opened', (x) => this._ensurePosting(x, 'opened'));
    await step('case', (x) => this._syncCase(x));
    if (cur.state === 'opened') await step('assemble', (x) => this._assemble(x));
    if (isTerminal(cur.state)) {
      const kind = cur.state;
      await step(`posting_${kind}`, (x) => this._ensurePosting(x, kind));
      if (kind !== 'won' && cur.postings?.[kind]?.status === 'posted') await step('loss', (x) => this._ensureLoss(x));
      if (kind === 'lost') await step('risk_event', (x) => this._ensureRiskEvent(x));
      await step('label', (x) => this._ensureLabel(x));
      await step('case_resolve', (x) => this._syncCase(x));
    }
    const done = ok && this._complete(cur);
    if (cur.followUpsDone !== done) { cur = { ...cur, followUpsDone: done }; await this.disputes.update(cur); }
    return cur;
  }

  _complete(d) {
    if (!finalPosting(d.postings?.opened) || !d.caseId) return false;
    if (d.state === 'opened') return !this.evidence || (d.assembleAttempts || 0) >= this.config.maxAssembleAttempts;
    if (!isTerminal(d.state)) return true;
    const p = d.postings?.[d.state];
    if (!finalPosting(p)) return false;
    if (d.state !== 'won' && p.status === 'posted' && !d.lossId) return false;
    if (d.state === 'lost' && !d.riskEvent) return false;
    return Boolean(d.label) && d.caseResolved === true;
  }

  async _ensurePosting(d, kind) {
    const cur = d.postings?.[kind];
    if (finalPosting(cur)) return d;
    const amountCents = kind === 'won' ? d.postings?.opened?.amountCents : d.amountCents;
    const intent = cur ?? { kind, postingKey: postingKeyFor(kind, d.disputeId), status: 'pending', amountCents, at: this._nowIso() };
    let row = cur ? d : { ...d, postings: { ...(d.postings || {}), [kind]: intent } };
    const refuse = (code) => {
      row = { ...row, postings: { ...row.postings, [kind]: { ...intent, status: 'refused', code } }, attention: `posting_refused:${code}` };
      this.stats.postingsRefused++;
      this.stats.attention++;
    };
    if (!cur) await this.disputes.update(row);   // write-ahead intent
    let capOk = true;
    if (kind === 'lost' || kind === 'accepted') {
      const checkout = await this.checkouts.get(d.checkoutId);
      if ((await this.losses.capacityCents({ checkout })) < amountCents) { refuse('over_amount'); capOk = false; }
    }
    if (capOk) {
      try {
        const r = await this.ledger.post({ kind, ref: d.disputeId, amountCents, maxCents: d.amountCents, prior: row.postings, simulated: d.simulated });
        row = { ...row, postings: { ...row.postings, [kind]: r.record } };
        if (r.status === 'imbalanced') { row.attention = 'ledger_imbalanced'; this.stats.postingsImbalanced++; this.stats.attention++; }
        else if (r.status === 'posted') this.stats.postingsPosted++;
      } catch (err) {
        if (!(err instanceof PostingRefused)) throw err;   // a ledger error: the intent stays pending, the sweep retries
        refuse(err.code);
      }
    }
    await this.disputes.update(row);
    return row;
  }

  async _syncCase(d) {
    const r = await syncCase({ getDb: this.getDb, dispute: d, now: this._nowIso() });
    if (d.caseId === r.caseId && d.caseResolved === r.resolved) return d;
    const row = { ...d, caseId: r.caseId, caseResolved: r.resolved };
    await this.disputes.update(row);
    return row;
  }

  async _assemble(d) {
    if (!this.evidence) return d;
    const attempts = (d.assembleAttempts || 0) + 1;
    let row = { ...d, assembleAttempts: attempts };
    let evidence;
    try {
      evidence = await this.evidence.assemble({ dispute: row });
    } catch (err) {
      this.stats.assembleFailed++;
      row = { ...row, lastFailureCode: `assemble:${errorCode(err)}`.slice(0, 80), ...(attempts >= this.config.maxAssembleAttempts ? { attention: 'assemble_failed' } : {}) };
      await this.disputes.update(row);
      return row;
    }
    const t = transition(row.state, 'assemble', { actor: 'system' });
    if (!t.ok) return row;
    row = this._moved(row, t, 'system');
    await this.disputes.update(row);
    this.stats.assembled++;
    await this._afterAssemble(row, evidence);
    return row;
  }

  /** Plan P3 Task 8 wires the drafter here; a no-op until then. */
  async _afterAssemble(_dispute, _evidence) {}

  async _terminal(d, action, { actor, outcome, extra = {} }) {
    const t = transition(d.state, action, { actor });
    if (!t.ok) throw new DisputeError(t.code, 409);
    const row = this._moved(d, t, actor, { ...extra, outcome });
    await this.disputes.update(row);
    this.stats[t.to]++;
    return this._followUps(row);
  }

  async _ensureLoss(d) {
    if (d.lossId) return d;
    const r = await this.losses.recordChargebackLoss({ dispute: d });
    if (r.status === 'recorded') this.stats.lossesRecorded++;
    const row = { ...d, lossId: r.loss.lossId };
    await this.disputes.update(row);
    return row;
  }

  async _ensureRiskEvent(d) {
    if (d.riskEvent) return d;
    let r = 'disabled';
    if (this.riskEvents) {
      r = await this.riskEvents.write(DISPUTE_RISK_EVENT_TYPES.DISPUTE_LOST, { ref: d.disputeId, merchantId: d.merchantId, at: d.outcome?.at ?? this._nowIso(), runId: d.runId, simulated: d.simulated, metadata: { disputeId: d.disputeId, reasonCategory: d.reasonCategory, amountUsd: d.amount, decidedBy: d.outcome?.decidedBy ?? null } });
      if (r === 'written') this.stats.riskEvents++;
      else if (r === 'capped') this.stats.riskEventsCapped++;
    }
    const row = { ...d, riskEvent: r };
    await this.disputes.update(row);
    return row;
  }

  async _ensureLabel(d) {
    if (d.label) return d;
    const row = { ...d, label: { version: LABEL_VERSION, outcome: d.state, reasonCategory: d.reasonCategory, fraudReason: d.reasonCategory === 'fraud', decidedBy: d.outcome?.decidedBy ?? null, labeledAt: this._nowIso() } };
    await this.disputes.update(row);
    this.stats.labels++;
    return row;
  }

  sweep() {
    if (!this._sweeping) this._sweeping = this._sweep().finally(() => { this._sweeping = null; });
    return this._sweeping;
  }

  async _sweep() {
    const out = { scanned: 0, relinked: 0, escalated: 0, missed: 0, decided: 0, followUps: 0, failed: 0, truncated: false };
    try {
      const open = await this.disputes.listByStates(OPEN_SCAN_STATES, { limit: this.config.maxScan });
      const pending = await this.disputes.listPendingFollowUps({ limit: this.config.maxScan });
      out.truncated = open.truncated || pending.truncated;
      const ids = [...new Set([...open.rows, ...pending.rows].map(r => r.disputeId))].sort();
      for (const id of ids) {
        out.scanned++;
        try { await this.withLock(id, () => this._sweepOne(id, out)); } catch (err) { out.failed++; this._fail('sweep_one', err); }
      }
      this.stats.sweeps++;
      if (out.truncated) this.stats.sweepTruncated++;
    } catch (err) {
      this.stats.sweepFailed++;
      this._fail('sweep', err);
    }
    this.stats.lastSweepAt = this._nowIso();
    return out;
  }

  async _sweepOne(id, out) {
    let d = await this.disputes.get(id);   // re-read under the lock
    if (!d || d.refused) return;
    if (d.state === 'received') {
      const checkout = await this.checkouts.get(d.checkoutId);
      if (!checkout?.ts) return;
      const code = this._checkoutRefusal(d, checkout);
      if (code) { await this.disputes.update({ ...d, refused: code, followUpsDone: true }); this._reject(code); return; }
      out.relinked++;
      this.stats.relinked++;
      await this._open(d, checkout);
      return;
    }
    if (!d.followUpsDone) { d = await this._followUps(d); out.followUps++; }
    const deadline = deadlineStatus({ state: d.state, nowMs: this.clock(), dueAt: d.dueAt, dayMs: d.dayMs, escalateDays: this.reasons.escalateDays });
    if (deadline === 'missed') {
      out.missed++;
      this.stats.deadlineMissed++;
      await this._terminal(d, 'deadline_missed', { actor: 'system', outcome: { state: 'lost', decidedBy: 'deadline_missed', at: this._nowIso() } });
      return;
    }
    if (deadline === 'near' && !d.escalatedAt) {
      out.escalated++;
      this.stats.escalated++;
      const row = { ...d, escalatedAt: this._nowIso() };
      await this.disputes.update(row);
      await this._syncCase(row);
      return;
    }
    if (d.state === 'submitted' && typeof d.submission?.decisionDueAt === 'string' && this.clock() >= Date.parse(d.submission.decisionDueAt)) {
      if (!this.decider) { this.stats.awaitingIssuer++; return; }
      const evidence = await this.evidenceStore.get(evidenceIdFor(d.disputeId));
      const decision = await this.decider.decide({ dispute: d, evidence });
      if (!decision || (decision.outcome !== 'won' && decision.outcome !== 'lost')) { this.stats.awaitingIssuer++; return; }
      out.decided++;
      this.stats.decided++;
      await this._terminal(d, decision.outcome === 'won' ? 'decide_won' : 'decide_lost', {
        actor: 'system', outcome: { state: decision.outcome, decidedBy: 'simulated_issuer', at: this._nowIso(), strength: decision.strength, roll: decision.roll, model: decision.model }
      });
    }
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => { this.sweep().catch(() => {}); }, this.config.sweepMs);
    this.timer.unref?.();
  }

  async stop({ timeoutMs = 5000 } = {}) {
    clearInterval(this.timer);
    this.timer = null;
    const running = this._sweeping;
    if (!running) return;
    let t;
    await Promise.race([running.catch(() => {}), new Promise(r => { t = setTimeout(r, timeoutMs); t.unref?.(); })]);
    clearTimeout(t);
  }

  status() { return { ...this.stats, rejectedBy: { ...this.stats.rejectedBy } }; }
}
```

`backend/services/case-queue/index.js`:
- line 5: add `import { isDisputeCase } from '../payments/constants.js';`
- line 12: `const GATED_CASE_TYPES = new Set(['trust_safety', 'account_security', 'payments_dispute']);`
- after line 22 (`ACCOUNT_SECURITY_TIMES`):

```js
// Payments P3 (plan P3 ruling 12): dispute cases lose their payments ids, amount, reason, deadline, resolution and run
// without the token (open routes carry counts only); timestamps keep the day.
const PAYMENTS_DISPUTE_FIELDS = ['entityId', 'disputeId', 'checkoutId', 'merchantId', 'reasonCategory', 'amount', 'dueAt', 'resolution', 'runId', 'notes', 'reasoning'];
```

- in `redactSafetyCase`, after the `account_security` block:

```js
  if (c.type === 'payments_dispute') {
    for (const f of PAYMENTS_DISPUTE_FIELDS) delete out[f];
    for (const f of ACCOUNT_SECURITY_TIMES) if (f in out) out[f] = dayOnly(out[f]);
  }
```

- `PATCH /:caseId/status` (after line 214) and `PATCH /:caseId/assign` (after line 252): `if (isDisputeCase(record.data)) return res.status(409).json({ success: false, error: 'dispute_case_managed' });`
- `POST /:caseId/notes` (line 283): `if (isRecoveryCase(record.data) || isDisputeCase(record.data)) {` (the fresh-merge path).

`backend/services/payments/simulator/cleanup.js` — a run's dispute cases (rows of `cases` with `type: 'payments_dispute'` and the run id; `idx_cases_run` exists, `init-postgres.sql:705`):

```js
import { DISPUTE_CASE_TYPE } from '../constants.js';   // (merge into the existing constants import)
async function disputeCases(getDb, runId) {
  return (await queryAllByRun(getDb(), 'cases', runId)).filter(c => c.type === DISPUTE_CASE_TYPE);
}
```

`countRunRows` gains `cases: (await disputeCases(getDb, runId)).length`; `cleanupRun` reads them with the other rows, counts a non-simulated one into the `not_simulated` refusal, deletes them (`getDb().delete('cases', 'case_id', c.caseId)`, `deleted.cases`), and includes them in the stuck check. Key sets (R7): `payments-1.integration.js:201` and `payments-2.integration.js:464` expect `['cases', 'financial_ledger', 'pay_actions', 'pay_cards', 'pay_checkouts', 'pay_dispute_evidence', 'pay_disputes', 'pay_ground_truth', 'pay_holds', 'pay_losses', 'pay_scores', 'risk_events']`.

`label-wall.test.js`: `DETECTION_ENTRIES` gains `'disputes/case-sync.js', 'disputes/dispute-service.js'`.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npx vitest run backend/services/payments/__tests__/dispute-service.test.js backend/services/case-queue backend/services/payments/__tests__/ledger-adapter.test.js backend/services/payments/__tests__/losses.test.js backend/services/payments/__tests__/label-wall.test.js`
Expected: PASS (the existing `ato-cases`, `recovery-cases` and `safety-gate` case-queue tests stay green).

- [ ] **Step 5: Run the full unit command and commit**

```bash
git add backend/services/payments/disputes/case-sync.js backend/services/payments/disputes/dispute-service.js backend/services/payments/constants.js backend/services/case-queue/index.js backend/services/case-queue/__tests__/dispute-cases.test.js backend/services/payments/simulator/cleanup.js backend/services/payments/__tests__/helpers/dispute-world.js backend/services/payments/__tests__/dispute-service.test.js backend/services/payments/__tests__/label-wall.test.js backend/services/payments/__tests__/payments-1.integration.js backend/services/payments/__tests__/payments-2.integration.js
git commit -m "feat(payments): dispute service with SUSPENSE posting, gated case-queue disputes, deadline sweep and idempotent follow-ups

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---
### Task 7: Evidence — stored facts only, the reason-code-specific manual packet, the schema + cited-field "no invented facts" check, evidence strength

**Implementer:** opus (privacy: facts feed a prompt; correctness of the check).

**Files:**
- Create: `backend/agents/core/payment-risk/representment.js`
- Create: `backend/services/payments/config/dispute-evidence-v1.json`, `backend/services/payments/disputes/evidence-config.js`, `backend/services/payments/disputes/evidence.js`
- Test: `backend/agents/core/payment-risk/__tests__/representment.test.js`, `backend/services/payments/__tests__/dispute-evidence.test.js` (create); `label-wall.test.js` (DETECTION_ENTRIES gain `disputes/evidence-config.js`, `disputes/evidence.js`; core list gains `representment.js`)

**Interfaces:**
- Consumes: `findPanLike` (`pan-guard.js`), `REASON_CATEGORIES` (Task 2), `accountAgeDays` (`features.js:29`), `usdOf` (`actions.js`), `CheckoutStore.listPrior({ field, key, sinceIso, untilIso, cap }) → { rows, truncated }` (`stores.js`), `DisputeStore.listByCheckouts`, `EvidenceStore`, `LossStore.listByCheckout` (Task 5), `evidenceIdFor` (Task 4).
- Produces (core `representment.js`): `FACT_KINDS` (13 kinds, fixed order), `FACT_FIELDS` (kind → stored field path), `CATEGORY_TEMPLATES` (category → `[{ heading, kinds }]`), `PACKET_LIMITS = { sections: 6, claims: 8, text: 300, heading: 80, cites: 6 }`, `TOPIC_RULES`, `IDENTITY_TEXT_RE`, `claimTextFor(fact) → string|null`, `manualPacket(facts, category) → { sections }`, `checkPacket(packet, facts) → { ok, codes: string[], claims: [{ section, claim, codes }] }`, `citedFactIds(packet) → string[]`, `isFavorable(fact) → boolean`, `evidenceStrength({ facts, citedIds, category, weights }) → number in [0, 1] (4 dp)`, `sanitizePacket(value) → { sections } | null`, `validateEvidenceWeights(cfg) → frozen cfg` (code `evidence_weights_invalid`). Check codes: `schema_invalid`, `heading_has_number`, `uncited_claim`, `unknown_fact`, `cites_unavailable_fact`, `invented_number`, `identity_in_text`, `unsupported_authentication_claim`, `unsupported_cvv_claim`, `unsupported_avs_claim`, `unsupported_delivery_claim`, `unsupported_refund_claim`, `unsupported_liability_claim`.
- Fact: `{ id: 'F1'…'F13', kind, field, value, available }` — values: `three_ds` (3-D Secure outcome), `liability_shift` (bool), `cvv_result` (`'match'`, available only for an approved `00`), `avs_country` (`'match'|'mismatch'`), `device_continuity` / `shipping_continuity` / `prior_undisputed` (counts over the account's earlier approved checkouts in 180 days, at most 200), `account_age` (days), `delivery` (`'digital_goods'` available, else `'unavailable'` not available), `item_class`, `refund_processed` (USD posted refunds), `amount` (USD), `order_date` (`YYYY-MM-DD`).
- Produces (`disputes/evidence-config.js`): `EVIDENCE_WEIGHTS` (category → kind → weight), `EVIDENCE_WEIGHTS_VERSION = 'dispute-evidence-v1'`.
- Produces (`disputes/evidence.js`): `EVIDENCE_VERSION = 'pay-dispute-evidence-v1'`, `HISTORY_DAYS = 180`, `HISTORY_CAP = 200`, `buildFacts({ checkout, prior, disputedIds, refundedCents }) → facts`, `class EvidenceBuilder { constructor({ getDb, weights?, clock? }); gather({ dispute }) → facts; assemble({ dispute }) → evidence row (idempotent per dispute) }`. Evidence row: `{ evidenceId, disputeId, runId, simulated, version, weightsVersion, category, facts, manualPacket, manualStrength, packet: { version: 1, source: 'manual', sections, approvedBy: null, approvedAt: null, editedBy: null, updatedAt }, draft: { status: 'not_requested', reason: null, codes: [], output: null, attemptId: null, version: null, costUsd: null, at: null }, reviews: [], createdAt }`.

- [ ] **Step 1: Write the failing tests**

`backend/agents/core/payment-risk/__tests__/representment.test.js`:

```js
// Plan P3 rulings 5, 6: the manual packet is built from available facts only and passes the check; the check rejects every
// invented-fact shape (uncited, unknown or unavailable fact, invented number, a delivery / refund / CVV / AVS / 3-D Secure
// claim without its fact, identifiers, schema drift); strength counts cited favorable facts only.
import { describe, it, expect } from 'vitest';
import { FACT_KINDS, CATEGORY_TEMPLATES, manualPacket, checkPacket, citedFactIds, evidenceStrength, isFavorable, sanitizePacket, validateEvidenceWeights, claimTextFor } from '../representment.js';
import { REASON_CATEGORIES } from '../disputes.js';
import { withCheckDigit } from './helpers/luhn.js';

const PAN = withCheckDigit('4' + '1'.repeat(14)).replace(/(\d{4})(?=\d)/g, '$1 ');   // spaced, built at runtime
const VALUES = { three_ds: ['challenge_passed', true], liability_shift: [true, true], cvv_result: ['match', true], avs_country: ['match', true], device_continuity: [3, true], shipping_continuity: [2, true], prior_undisputed: [4, true], account_age: [342, true], delivery: ['unavailable', false], item_class: ['low', true], refund_processed: [12.5, true], amount: [49.99, true], order_date: ['2026-12-10', true] };
const facts = (over = {}) => FACT_KINDS.map((kind, i) => { const [value, available] = over[kind] ?? VALUES[kind]; return { id: `F${i + 1}`, kind, field: `x.${kind}`, value, available }; });
const F = Object.fromEntries(facts().map(f => [f.kind, f.id]));
const one = (text, cites) => ({ sections: [{ heading: 'Order', claims: [{ text, cites }] }] });
const WEIGHTS = { fraud: { three_ds: 3, liability_shift: 2, cvv_result: 1, avs_country: 1, device_continuity: 2, shipping_continuity: 1, prior_undisputed: 2, account_age: 1 }, not_received: { delivery: 4, device_continuity: 1, prior_undisputed: 1, shipping_continuity: 1 }, not_as_described: { prior_undisputed: 2, device_continuity: 1, account_age: 1 }, credit_not_processed: { refund_processed: 5, prior_undisputed: 1 } };

describe('manual packet', () => {
  it.each(REASON_CATEGORIES)('%s: every claim cites one available fact and the packet passes the check', (category) => {
    const p = manualPacket(facts(), category);
    expect(checkPacket(p, facts())).toEqual({ ok: true, codes: [], claims: expect.any(Array) });
    for (const s of p.sections) for (const c of s.claims) expect(c.cites).toHaveLength(1);
    expect(p.sections.map(s => s.heading)).toEqual(CATEGORY_TEMPLATES[category].map(s => s.heading).filter(h => !(h === 'Delivery')));
  });
  it('never cites an unavailable fact (delivery proof for physical goods); digital goods cite the delivery fact', () => {
    expect(citedFactIds(manualPacket(facts(), 'not_received'))).not.toContain(F.delivery);
    const digital = facts({ delivery: ['digital_goods', true] });
    expect(citedFactIds(manualPacket(digital, 'not_received'))).toContain(F.delivery);
    expect(checkPacket(manualPacket(digital, 'not_received'), digital).ok).toBe(true);
  });
  it('claim texts carry only their fact value', () => {
    expect(claimTextFor({ kind: 'amount', value: 49.99 })).toBe('Order amount: $49.99.');
    expect(claimTextFor({ kind: 'device_continuity', value: 1 })).toBe('1 earlier approved order from the same device.');
    expect(claimTextFor({ kind: 'refund_processed', value: 12.5 })).toBe('Refund already processed: $12.50.');
  });
});

describe('checkPacket rejects invented facts', () => {
  it.each([
    ['an uncited claim', one('The order looks legitimate.', []), 'uncited_claim'],
    ['an unknown fact id', one('Order amount: $49.99.', ['F99']), 'unknown_fact'],
    ['a cited unavailable fact', one('Proof of delivery is attached.', [F.delivery]), 'cites_unavailable_fact'],
    ['an invented number', one('The customer ordered 7 times before.', [F.prior_undisputed]), 'invented_number'],
    ['an invented amount', one('Order amount: $99.00.', [F.amount]), 'invented_number'],
    ['invented delivery proof', one('The parcel was delivered with tracking and a signature.', [F.amount]), 'unsupported_delivery_claim'],
    ['an invented refund', one('A refund was issued to the cardholder.', [F.amount]), 'unsupported_refund_claim'],
    ['an invented CVV result', one('The CVV matched.', [F.amount]), 'unsupported_cvv_claim'],
    ['an invented AVS result', one('The billing address matched (AVS).', [F.amount]), 'unsupported_avs_claim'],
    ['an invented authentication', one('The cardholder was authenticated with 3-D Secure.', [F.amount]), 'unsupported_authentication_claim'],
    ['an invented liability shift', one('Liability sits with the issuer.', [F.amount]), 'unsupported_liability_claim'],
    ['an order id', one('Order CHK-TEST-000001 was approved.', [F.amount]), 'identity_in_text'],
    ['an account id', one('Account BYR-ABCDEFGHIJ placed it.', [F.amount]), 'identity_in_text'],
    ['an e-mail address', one('Contact cardholder at someone@example.test.', [F.amount]), 'identity_in_text'],
    ['a PAN-like run', one(`Card ${PAN} was used.`, [F.amount]), 'identity_in_text']
  ])('%s', (_n, packet, code) => {
    const r = checkPacket(packet, facts());
    expect(r.ok).toBe(false);
    expect(r.codes).toContain(code);
  });
  it.each([
    ['an extra top-level key', { sections: [{ heading: 'Order', claims: [{ text: 'Order amount: $49.99.', cites: [F.amount] }] }], confidence: 0.9 }],
    ['an extra claim key', { sections: [{ heading: 'Order', claims: [{ text: 'Order amount: $49.99.', cites: [F.amount], source: 'llm' }] }] }],
    ['no sections', { sections: [] }],
    ['seven sections', { sections: Array.from({ length: 7 }, () => ({ heading: 'Order', claims: [{ text: 'Order amount: $49.99.', cites: [F.amount] }] })) }],
    ['a claim over 300 characters', one('a'.repeat(301), [F.amount])],
    ['not an object', 'sections']
  ])('schema: %s', (_n, packet) => {
    expect(checkPacket(packet, facts()).codes).toContain('schema_invalid');
  });
  it('headings carry no digits; the 3-D Secure phrase is not a number; equal numbers in other forms are accepted', () => {
    expect(checkPacket({ sections: [{ heading: 'Order 1', claims: [{ text: 'Order amount: $49.99.', cites: [F.amount] }] }] }, facts()).codes).toEqual(['heading_has_number']);
    expect(checkPacket(one('3-D Secure result: challenge passed.', [F.three_ds]), facts()).ok).toBe(true);
    expect(checkPacket(one('Refund already processed: $12.50 on 2026-12-10.', [F.refund_processed, F.order_date]), facts()).ok).toBe(true);
  });
});

describe('evidence strength', () => {
  it('counts cited, available, favorable facts of the category, once per kind', () => {
    const fs = facts();
    expect(evidenceStrength({ facts: fs, citedIds: [], category: 'fraud', weights: WEIGHTS })).toBe(0);
    expect(evidenceStrength({ facts: fs, citedIds: [F.three_ds], category: 'fraud', weights: WEIGHTS })).toBe(0.2308);
    expect(evidenceStrength({ facts: fs, citedIds: citedFactIds(manualPacket(fs, 'fraud')), category: 'fraud', weights: WEIGHTS })).toBe(1);
    const weak = facts({ three_ds: ['not_attempted', true], liability_shift: [false, true], device_continuity: [0, true], prior_undisputed: [1, true], account_age: [3, true] });
    expect(evidenceStrength({ facts: weak, citedIds: citedFactIds(manualPacket(weak, 'fraud')), category: 'fraud', weights: WEIGHTS })).toBe(0.2308);   // cvv + avs + shipping = 3 of 13
    expect(evidenceStrength({ facts: fs, citedIds: [F.amount], category: 'fraud', weights: WEIGHTS })).toBe(0);
    expect(isFavorable({ kind: 'delivery', value: 'unavailable', available: false })).toBe(false);
  });
  it('weights validation', () => {
    expect(() => validateEvidenceWeights({ version: 'v', weights: { ...WEIGHTS, fraud: { teleport: 1 } } })).toThrow(expect.objectContaining({ code: 'evidence_weights_invalid' }));
    expect(() => validateEvidenceWeights({ version: 'v', weights: { fraud: WEIGHTS.fraud } })).toThrow(expect.objectContaining({ code: 'evidence_weights_invalid' }));
    expect(validateEvidenceWeights({ version: 'dispute-evidence-test', weights: WEIGHTS }).weights.fraud.three_ds).toBe(3);
  });
  it('sanitizePacket keeps the schema shape, bounds strings and redacts identifiers', () => {
    const s = sanitizePacket({ sections: [{ heading: 'Order', claims: [{ text: 'See CHK-TEST-000001 ' + 'x'.repeat(400), cites: ['F1', 7, 'F2'], extra: 1 }], note: 'x' }], confidence: 1 });
    expect(Object.keys(s)).toEqual(['sections']);
    expect(Object.keys(s.sections[0])).toEqual(['heading', 'claims']);
    expect(s.sections[0].claims[0].text.length).toBeLessThanOrEqual(300);
    expect(s.sections[0].claims[0].text).not.toMatch(/CHK-/);
    expect(s.sections[0].claims[0].cites).toEqual(['F1', 'F2']);
    expect(sanitizePacket('nope')).toBeNull();
  });
});
```

`backend/services/payments/__tests__/dispute-evidence.test.js`:

```js
// Plan P3 Task 7 (R3, ruling 5): facts come from stored rows only, carry no identifier, are deterministic and identity-free;
// assembly is idempotent and moves the dispute to evidence_due without any LLM.
import { describe, it, expect, vi, beforeEach } from 'vitest';
const { dbRef } = vi.hoisted(() => ({ dbRef: { current: null } }));
vi.mock('../../../shared/common/database-factory.js', () => ({ getDbOps: () => dbRef.current }));
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';
import { findPanLike } from '../../../agents/core/payment-risk/pan-guard.js';
import { normalizeDisputeEvent } from '../../../agents/core/payment-risk/dispute-event.js';
import { checkPacket } from '../../../agents/core/payment-risk/representment.js';
import { isKnownReason } from '../disputes/reasons.js';
import { EvidenceBuilder, buildFacts, EVIDENCE_VERSION } from '../disputes/evidence.js';
import { EVIDENCE_WEIGHTS_VERSION } from '../disputes/evidence-config.js';
import { disputeIdFor, evidenceIdFor } from '../disputes/ids.js';
import { disputeEvent } from './helpers/dispute-events.js';
import { seedCheckout, buildDisputeService, IDENTITY_RE } from './helpers/dispute-world.js';

let db;
const D = disputeIdFor('PDR-TEST-000001');
const prior = (n, over = {}) => seedCheckout(db, { checkoutId: `CHK-TEST-00010${n}`, eventId: `PCE-TEST-00010${n}`, ts: `2026-11-0${n}T10:00:00.000Z`, ...over });
beforeEach(async () => {
  db = fakeQueryDb();
  dbRef.current = db;
  await prior(1);                                                   // same device and address, approved, undisputed
  await prior(2);                                                   // same device and address, approved, later disputed
  await prior(3, { issuer: { decision: 'declined', responseCode: '05', threeDS: 'not_attempted', liabilityShift: false } });
  await prior(4, { deviceKey: 'dvk_' + 'z'.repeat(32), shippingHash: 'adr_' + 'y'.repeat(32) });
  await db.insert('pay_disputes', 'dispute_id', 'PDS-prior', { disputeId: 'PDS-prior', checkoutId: 'CHK-TEST-000102', state: 'lost' });
  await seedCheckout(db);
});

describe('facts', () => {
  it('are computed from stored rows only, in fixed order, with honest availability', async () => {
    const facts = await new EvidenceBuilder({ getDb: () => db }).gather({ dispute: { checkoutId: 'CHK-TEST-000001' } });
    const v = Object.fromEntries(facts.map(f => [f.kind, [f.value, f.available]]));
    expect(facts.map(f => f.id)).toEqual(Array.from({ length: 13 }, (_, i) => `F${i + 1}`));
    expect(v).toEqual({
      three_ds: ['challenge_passed', true], liability_shift: [false, true], cvv_result: ['match', true], avs_country: ['match', true],
      device_continuity: [2, true], shipping_continuity: [2, true], prior_undisputed: [2, true], account_age: [342, true],
      delivery: ['unavailable', false], item_class: ['low', true], refund_processed: [0, true], amount: [49.99, true], order_date: ['2026-12-10', true]
    });
  });
  it('carry no identifier, hash, BIN, last 4 or PAN-like value', async () => {
    const facts = await new EvidenceBuilder({ getDb: () => db }).gather({ dispute: { checkoutId: 'CHK-TEST-000001' } });
    const text = JSON.stringify(facts);
    expect(text).not.toMatch(IDENTITY_RE);
    expect(text).not.toMatch(/CHK-|PSIM-|PDS-/);
    expect(findPanLike(facts)).toBeNull();
  });
  it('buildFacts: no issuer result means no 3-D Secure, liability or CVV fact; digital goods are a delivery fact; a missing account age is unavailable', () => {
    const f = buildFacts({ checkout: { checkoutId: 'CHK-A', ts: '2026-12-10T00:00:00.000Z', issuer: null, resaleClass: 'digital', amount: 5, accountCreatedAt: null }, prior: [], disputedIds: new Set(), refundedCents: 250 });
    const v = Object.fromEntries(f.map(x => [x.kind, [x.value, x.available]]));
    expect(v.three_ds).toEqual([null, false]);
    expect(v.liability_shift[1]).toBe(false);
    expect(v.cvv_result[1]).toBe(false);
    expect(v.delivery).toEqual(['digital_goods', true]);
    expect(v.account_age).toEqual([null, false]);
    expect(v.refund_processed).toEqual([2.5, true]);
  });
});

describe('assembly', () => {
  it('writes one evidence row with the manual packet (passing the check) and is idempotent', async () => {
    const b = new EvidenceBuilder({ getDb: () => db, clock: () => Date.parse('2026-12-20T12:00:30.000Z') });
    const dispute = { disputeId: D, checkoutId: 'CHK-TEST-000001', reasonCategory: 'fraud', runId: 'PSIM-TEST', simulated: true };
    const ev = await b.assemble({ dispute });
    expect(ev).toMatchObject({ evidenceId: evidenceIdFor(D), disputeId: D, version: EVIDENCE_VERSION, weightsVersion: EVIDENCE_WEIGHTS_VERSION, category: 'fraud', packet: { version: 1, source: 'manual', approvedBy: null }, draft: { status: 'not_requested' }, reviews: [] });
    expect(checkPacket({ sections: ev.packet.sections }, ev.facts).ok).toBe(true);
    expect(ev.manualStrength).toBeGreaterThan(0.5);
    expect(await b.assemble({ dispute })).toEqual(ev);
    expect(db.tables.get('pay_dispute_evidence').size).toBe(1);
  });
  it('through the service: intake assembles deterministically with no LLM involved', async () => {
    const { service } = buildDisputeService({ db, clock: () => Date.parse('2026-12-20T12:00:30.000Z'), evidence: new EvidenceBuilder({ getDb: () => db }) });
    await service.intake(normalizeDisputeEvent(disputeEvent(), { isKnownReason }).event);
    expect((await service.get(D)).state).toBe('evidence_due');
    expect((await db.getById('pay_dispute_evidence', 'evidence_id', evidenceIdFor(D))).data.packet.source).toBe('manual');
  });
  it('a missing checkout fails the assembly (the service retries; nothing is invented)', async () => {
    await expect(new EvidenceBuilder({ getDb: () => db }).assemble({ dispute: { disputeId: 'PDS-x', checkoutId: 'CHK-NOPE-000001', reasonCategory: 'fraud' } })).rejects.toMatchObject({ code: 'checkout_missing' });
  });
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npx vitest run backend/agents/core/payment-risk/__tests__/representment.test.js backend/services/payments/__tests__/dispute-evidence.test.js`
Expected: FAIL — `Cannot find module '../representment.js'`, `'../disputes/evidence.js'`.

- [ ] **Step 3: Implement**

`backend/agents/core/payment-risk/representment.js`:

```js
// backend/agents/core/payment-risk/representment.js
/**
 * Representment packets (spec §7; plan P3 rulings 5, 6). Pure and domain-neutral. A packet is
 * { sections: [{ heading, claims: [{ text, cites: [factId] }] }] }. Facts are stored values only (the services layer builds
 * them); the manual packet states one available fact per claim with a fixed sentence. checkPacket is the "no invented
 * facts" gate applied to every draft AND every analyst edit: exact schema and bounds; every claim cites at least one
 * existing, available fact; every number in a claim equals a number of a cited fact (the phrase "3-D Secure" excepted);
 * topic words (authentication, CVV, AVS / billing, delivery / tracking / carrier / signature, refund, liability) need a
 * cited fact of that kind; no identifier, e-mail address, IP address or PAN-like run anywhere. Evidence strength counts
 * the category's weights of cited, available, favorable facts (once per kind) over the category total.
 */
import { findPanLike } from './pan-guard.js';
import { REASON_CATEGORIES } from './disputes.js';

export const FACT_KINDS = Object.freeze(['three_ds', 'liability_shift', 'cvv_result', 'avs_country', 'device_continuity', 'shipping_continuity', 'prior_undisputed', 'account_age', 'delivery', 'item_class', 'refund_processed', 'amount', 'order_date']);
export const FACT_FIELDS = Object.freeze({
  three_ds: 'checkout.issuer.threeDS', liability_shift: 'checkout.issuer.liabilityShift', cvv_result: 'checkout.issuer.responseCode',
  avs_country: 'checkout.billingCountry~checkout.cardCountry', device_continuity: 'history.sameDeviceOrders', shipping_continuity: 'history.sameShippingOrders',
  prior_undisputed: 'history.priorUndisputedOrders', account_age: 'checkout.accountCreatedAt', delivery: 'fulfilment.delivery', item_class: 'checkout.resaleClass',
  refund_processed: 'losses.refundedUsd', amount: 'checkout.amount', order_date: 'checkout.ts'
});
const section = (heading, kinds) => Object.freeze({ heading, kinds: Object.freeze(kinds) });
const HISTORY = ['device_continuity', 'shipping_continuity', 'prior_undisputed', 'account_age'];
const ORDER = ['amount', 'order_date', 'item_class'];
export const CATEGORY_TEMPLATES = Object.freeze({
  fraud: Object.freeze([section('Cardholder authentication', ['three_ds', 'liability_shift', 'cvv_result', 'avs_country']), section('Account history', HISTORY), section('Order', ORDER)]),
  not_received: Object.freeze([section('Delivery', ['delivery']), section('Account history', HISTORY), section('Order', ORDER)]),
  not_as_described: Object.freeze([section('Order', ['item_class', 'amount', 'order_date']), section('Account history', ['prior_undisputed', 'device_continuity'])]),
  credit_not_processed: Object.freeze([section('Refund', ['refund_processed']), section('Order', ['amount', 'order_date'])])
});
export const PACKET_LIMITS = Object.freeze({ sections: 6, claims: 8, text: 300, heading: 80, cites: 6 });
export const TOPIC_RULES = Object.freeze([
  { re: /3-?D[ -]?S(?:ecure)?|authenticat/i, kind: 'three_ds', code: 'unsupported_authentication_claim' },
  { re: /\b(?:cvv|cvc|security code)\b/i, kind: 'cvv_result', code: 'unsupported_cvv_claim' },
  { re: /\bavs\b|\bbilling (?:address|country)\b/i, kind: 'avs_country', code: 'unsupported_avs_claim' },
  { re: /\bdeliver(?:ed|y|s)?\b|\btracking\b|\bcarrier\b|\bsignature\b/i, kind: 'delivery', code: 'unsupported_delivery_claim' },
  { re: /\brefund(?:ed|s)?\b/i, kind: 'refund_processed', code: 'unsupported_refund_claim' },
  { re: /\bliability\b/i, kind: 'liability_shift', code: 'unsupported_liability_claim' }
].map(r => Object.freeze(r)));
export const IDENTITY_TEXT_RE = /\b(?:CHK|BYR|SLR|PSIM|PDS|PDR|PDE|PEV|PLS|PLG|PCE|PIE|PAC|PHD|CASE)-|RE-PAY|ctok_|cfp_|adr_|dvk_|ipk_|@|\b\d{1,3}(?:\.\d{1,3}){3}\b/i;

const THREE_DS_TEXT = Object.freeze({ not_attempted: 'not attempted', frictionless: 'frictionless authentication', challenge_passed: 'challenge passed', challenge_failed: 'challenge failed', abandoned: 'abandoned' });
const count = (n, one, many) => `${n} ${n === 1 ? one : many}`;
const money = (v) => `$${Number(v).toFixed(2)}`;

export function claimTextFor(f) {
  switch (f?.kind) {
    case 'three_ds': return `3-D Secure result: ${THREE_DS_TEXT[f.value] ?? 'unknown'}.`;
    case 'liability_shift': return `Liability shifted to the issuer: ${f.value === true ? 'yes' : 'no'}.`;
    case 'cvv_result': return 'Card security code (CVV) check: match.';
    case 'avs_country': return f.value === 'match' ? 'Billing country matches the card issuing country (AVS, country level).' : 'Billing country differs from the card issuing country (AVS, country level).';
    case 'device_continuity': return `${count(f.value, 'earlier approved order', 'earlier approved orders')} from the same device.`;
    case 'shipping_continuity': return `${count(f.value, 'earlier approved order', 'earlier approved orders')} to the same shipping address.`;
    case 'prior_undisputed': return `${count(f.value, 'earlier approved order', 'earlier approved orders')} with no dispute.`;
    case 'account_age': return `Account age at the time of the order: ${count(f.value, 'day', 'days')}.`;
    case 'delivery': return 'Digital goods: delivered electronically, no physical delivery.';
    case 'item_class': return `Item category: ${f.value}.`;
    case 'refund_processed': return `Refund already processed: ${money(f.value)}.`;
    case 'amount': return `Order amount: ${money(f.value)}.`;
    case 'order_date': return `Order date: ${f.value}.`;
    default: return null;
  }
}

export function manualPacket(facts, category) {
  const tpl = CATEGORY_TEMPLATES[category];
  if (!tpl) throw Object.assign(new Error('unknown_category'), { code: 'unknown_category' });
  const byKind = new Map(facts.map(f => [f.kind, f]));
  const sections = tpl.map(s => ({
    heading: s.heading,
    claims: s.kinds.map(k => byKind.get(k)).filter(f => f && f.available === true).map(f => ({ text: claimTextFor(f), cites: [f.id] })).slice(0, PACKET_LIMITS.claims)
  })).filter(s => s.claims.length);
  if (sections.length) return { sections };
  const amount = byKind.get('amount');
  return { sections: [{ heading: 'Order', claims: [{ text: claimTextFor(amount), cites: [amount.id] }] }] };
}

const isObj = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const onlyKeys = (o, keys) => Object.keys(o).every(k => keys.includes(k));
const NUMBER_RE = /\d+(?:\.\d+)?/g;
const SAFE_PHRASES = /3-?D[ -]?S(?:ecure)?/gi;
const numbersOf = (v) => (typeof v === 'number' && Number.isFinite(v) ? [v] : typeof v === 'string' ? (v.match(NUMBER_RE) || []).map(Number) : []);
const identityIn = (t) => IDENTITY_TEXT_RE.test(t) || findPanLike(t) !== null;

function inventedNumber(text, usable) {
  const allowed = usable.flatMap(f => numbersOf(f.value));
  return (text.replace(SAFE_PHRASES, '').match(NUMBER_RE) || []).map(Number).some(n => !allowed.some(a => Math.abs(a - n) < 1e-9));
}

export function checkPacket(packet, facts) {
  const byId = new Map((facts || []).map(f => [f.id, f]));
  const codes = new Set();
  const claims = [];
  if (!isObj(packet) || !onlyKeys(packet, ['sections']) || !Array.isArray(packet.sections) || packet.sections.length < 1 || packet.sections.length > PACKET_LIMITS.sections) return { ok: false, codes: ['schema_invalid'], claims };
  packet.sections.forEach((s, si) => {
    if (!isObj(s) || !onlyKeys(s, ['heading', 'claims']) || typeof s.heading !== 'string' || s.heading.length < 1 || s.heading.length > PACKET_LIMITS.heading
      || !Array.isArray(s.claims) || s.claims.length < 1 || s.claims.length > PACKET_LIMITS.claims) { codes.add('schema_invalid'); return; }
    if (/\d/.test(s.heading)) codes.add('heading_has_number');
    if (identityIn(s.heading)) codes.add('identity_in_text');
    s.claims.forEach((c, ci) => {
      const own = new Set();
      if (!isObj(c) || !onlyKeys(c, ['text', 'cites']) || typeof c.text !== 'string' || c.text.length < 1 || c.text.length > PACKET_LIMITS.text || !Array.isArray(c.cites)) {
        own.add('schema_invalid');
      } else {
        if (c.cites.length === 0) own.add('uncited_claim');
        if (c.cites.length > PACKET_LIMITS.cites || !c.cites.every(x => typeof x === 'string')) own.add('schema_invalid');
        const cited = c.cites.map(id => byId.get(id));
        if (cited.some(f => !f)) own.add('unknown_fact');
        if (cited.some(f => f && f.available !== true)) own.add('cites_unavailable_fact');
        const usable = cited.filter(f => f && f.available === true);
        if (inventedNumber(c.text, usable)) own.add('invented_number');
        for (const rule of TOPIC_RULES) if (rule.re.test(c.text) && !usable.some(f => f.kind === rule.kind)) own.add(rule.code);
        if (identityIn(c.text)) own.add('identity_in_text');
      }
      for (const x of own) codes.add(x);
      claims.push({ section: si, claim: ci, codes: [...own].sort() });
    });
  });
  return { ok: codes.size === 0, codes: [...codes].sort(), claims };
}

export const citedFactIds = (packet) => [...new Set((packet?.sections || []).flatMap(s => (s.claims || []).flatMap(c => (Array.isArray(c.cites) ? c.cites : []))))].filter(x => typeof x === 'string').sort();

export function isFavorable(f) {
  if (!f || f.available !== true) return false;
  switch (f.kind) {
    case 'three_ds': return f.value === 'frictionless' || f.value === 'challenge_passed';
    case 'liability_shift': return f.value === true;
    case 'cvv_result':
    case 'avs_country': return f.value === 'match';
    case 'device_continuity':
    case 'shipping_continuity': return Number(f.value) >= 1;
    case 'prior_undisputed': return Number(f.value) >= 2;
    case 'account_age': return Number(f.value) >= 90;
    case 'delivery': return f.value === 'digital_goods';
    case 'refund_processed': return Number(f.value) > 0;
    default: return false;
  }
}

export function evidenceStrength({ facts, citedIds, category, weights }) {
  const w = weights?.[category];
  if (!w) return 0;
  const total = Object.values(w).reduce((s, x) => s + x, 0);
  if (!(total > 0)) return 0;
  const cited = citedIds instanceof Set ? citedIds : new Set(citedIds || []);
  const kinds = new Set((facts || []).filter(f => cited.has(f.id) && isFavorable(f)).map(f => f.kind));
  return Math.round(([...kinds].reduce((s, k) => s + (w[k] || 0), 0) / total) * 1e4) / 1e4;
}

/** A draft as stored for the analyst: only the schema's keys, strings cut to the limits, identifiers redacted. */
export function sanitizePacket(value) {
  if (!isObj(value) || !Array.isArray(value.sections)) return null;
  const clean = (t, max) => String(t ?? '').slice(0, max * 2).replace(new RegExp(IDENTITY_TEXT_RE.source, 'gi'), '[redacted]').slice(0, max);
  return {
    sections: value.sections.slice(0, PACKET_LIMITS.sections).filter(isObj).map(s => ({
      heading: clean(s.heading, PACKET_LIMITS.heading),
      claims: (Array.isArray(s.claims) ? s.claims : []).slice(0, PACKET_LIMITS.claims).filter(isObj).map(c => ({ text: clean(c.text, PACKET_LIMITS.text), cites: (Array.isArray(c.cites) ? c.cites : []).filter(x => typeof x === 'string' && /^F\d{1,2}$/.test(x)).slice(0, PACKET_LIMITS.cites) }))
    }))
  };
}

export function validateEvidenceWeights(cfg) {
  const fail = (m) => { throw Object.assign(new Error(`evidence weights invalid: ${m}`), { code: 'evidence_weights_invalid' }); };
  if (!isObj(cfg) || typeof cfg.version !== 'string' || !isObj(cfg.weights)) fail('shape');
  for (const c of REASON_CATEGORIES) {
    const w = cfg.weights[c];
    if (!isObj(w)) fail(`missing ${c}`);
    for (const [k, v] of Object.entries(w)) if (!FACT_KINDS.includes(k) || !(Number.isFinite(v) && v >= 0)) fail(`${c}.${k}`);
    if (!(Object.values(w).reduce((s, x) => s + x, 0) > 0)) fail(`${c} total`);
  }
  if (Object.keys(cfg.weights).some(c => !REASON_CATEGORIES.includes(c))) fail('unknown category');
  return Object.freeze({ version: cfg.version, weights: Object.freeze(Object.fromEntries(Object.entries(cfg.weights).map(([c, w]) => [c, Object.freeze({ ...w })]))) });
}
```

`backend/services/payments/config/dispute-evidence-v1.json`:

```json
{
  "version": "dispute-evidence-v1",
  "note": "Fixed a priori (plan P3 ruling 16): how much each cited, favorable stored fact strengthens a representment per reason category. Used for the analyst's strength indicator and by the SIMULATED issuer decision; never tuned on evaluation seeds.",
  "weights": {
    "fraud": { "three_ds": 3, "liability_shift": 2, "cvv_result": 1, "avs_country": 1, "device_continuity": 2, "shipping_continuity": 1, "prior_undisputed": 2, "account_age": 1 },
    "not_received": { "delivery": 4, "device_continuity": 1, "prior_undisputed": 1, "shipping_continuity": 1 },
    "not_as_described": { "prior_undisputed": 2, "device_continuity": 1, "account_age": 1 },
    "credit_not_processed": { "refund_processed": 5, "prior_undisputed": 1 }
  }
}
```

`backend/services/payments/disputes/evidence-config.js`:

```js
// backend/services/payments/disputes/evidence-config.js — the committed evidence weights (plan P3 Task 7), validated at load.
import { readFileSync } from 'fs';
import { validateEvidenceWeights } from '../../../agents/core/payment-risk/representment.js';

const CFG = validateEvidenceWeights(JSON.parse(readFileSync(new URL('../config/dispute-evidence-v1.json', import.meta.url), 'utf8')));
export const EVIDENCE_WEIGHTS_VERSION = CFG.version;
export const EVIDENCE_WEIGHTS = CFG.weights;
```

`backend/services/payments/disputes/evidence.js`:

```js
// backend/services/payments/disputes/evidence.js
/**
 * Deterministic representment evidence (spec §7 "from stored data only"; plan P3 R3, ruling 5). For every dispute,
 * independent of and before any LLM: the facts (stored values of the disputed checkout, counts over the same account's
 * earlier approved checkouts in HISTORY_DAYS (at most HISTORY_CAP rows), posted refunds), the reason-category manual
 * packet (it always passes the check) and its strength. Facts carry no identifier, hash, BIN, last 4 or address: counts,
 * outcomes, countries compared, amounts and a date. Assembly is idempotent per dispute (one evidence row).
 */
import { FACT_KINDS, FACT_FIELDS, manualPacket, checkPacket, evidenceStrength, citedFactIds } from '../../../agents/core/payment-risk/representment.js';
import { accountAgeDays } from '../../../agents/core/payment-risk/features.js';
import { usdOf } from '../../../agents/core/payment-risk/actions.js';
import { CheckoutStore } from '../stores.js';
import { DisputeStore, EvidenceStore, LossStore } from './stores.js';
import { evidenceIdFor } from './ids.js';
import { EVIDENCE_WEIGHTS, EVIDENCE_WEIGHTS_VERSION } from './evidence-config.js';

export const EVIDENCE_VERSION = 'pay-dispute-evidence-v1';
export const HISTORY_DAYS = 180;
export const HISTORY_CAP = 200;
const DAY = 86400000;

export function buildFacts({ checkout, prior, disputedIds, refundedCents }) {
  const issuer = checkout.issuer ?? null;
  const approved = prior.filter(r => r?.issuer?.decision === 'approved' && r.checkoutId !== checkout.checkoutId);
  const age = accountAgeDays(checkout.accountCreatedAt, checkout.ts);
  const values = {
    three_ds: { value: typeof issuer?.threeDS === 'string' ? issuer.threeDS : null, available: typeof issuer?.threeDS === 'string' },
    liability_shift: { value: issuer?.liabilityShift === true, available: Boolean(issuer) },
    cvv_result: { value: 'match', available: issuer?.decision === 'approved' && issuer?.responseCode === '00' },
    avs_country: { value: checkout.billingCountry === checkout.cardCountry ? 'match' : 'mismatch', available: typeof checkout.billingCountry === 'string' && typeof checkout.cardCountry === 'string' },
    device_continuity: { value: approved.filter(r => r.deviceKey && r.deviceKey === checkout.deviceKey).length, available: true },
    shipping_continuity: { value: approved.filter(r => r.shippingHash && r.shippingHash === checkout.shippingHash).length, available: true },
    prior_undisputed: { value: approved.filter(r => !disputedIds.has(r.checkoutId)).length, available: true },
    account_age: { value: age, available: Number.isFinite(age) },
    delivery: checkout.resaleClass === 'digital' ? { value: 'digital_goods', available: true } : { value: 'unavailable', available: false },
    item_class: { value: checkout.resaleClass ?? null, available: typeof checkout.resaleClass === 'string' },
    refund_processed: { value: usdOf(refundedCents) ?? 0, available: true },
    amount: { value: checkout.amount, available: true },
    order_date: { value: String(checkout.ts).slice(0, 10), available: true }
  };
  return FACT_KINDS.map((kind, i) => ({ id: `F${i + 1}`, kind, field: FACT_FIELDS[kind], value: values[kind].value, available: values[kind].available }));
}

export class EvidenceBuilder {
  constructor({ getDb, weights = EVIDENCE_WEIGHTS, clock = Date.now }) {
    Object.assign(this, { getDb, weights, clock });
    this.checkouts = new CheckoutStore({ getDb });
    this.disputes = new DisputeStore({ getDb });
    this.evidenceStore = new EvidenceStore({ getDb });
    this.losses = new LossStore({ getDb });
  }

  async gather({ dispute }) {
    const checkout = await this.checkouts.get(dispute.checkoutId);
    if (!checkout?.ts) throw Object.assign(new Error('checkout_missing'), { code: 'checkout_missing' });
    const since = new Date(Date.parse(checkout.ts) - HISTORY_DAYS * DAY).toISOString();
    const { rows: prior } = await this.checkouts.listPrior({ field: 'buyerId', key: checkout.buyerId, sinceIso: since, untilIso: checkout.ts, cap: HISTORY_CAP });
    const approvedIds = prior.filter(r => r.issuer?.decision === 'approved').map(r => r.checkoutId);
    const disputedIds = new Set((await this.disputes.listByCheckouts(approvedIds)).map(d => d.checkoutId));
    const refundedCents = (await this.losses.listByCheckout(checkout.checkoutId)).filter(l => l.source === 'refund' && l.posting?.status === 'posted').reduce((s, l) => s + (l.amountCents || 0), 0);
    return buildFacts({ checkout, prior, disputedIds, refundedCents });
  }

  async assemble({ dispute }) {
    const evidenceId = evidenceIdFor(dispute.disputeId);
    const existing = await this.evidenceStore.get(evidenceId);
    if (existing) return existing;
    const facts = await this.gather({ dispute });
    const packet = manualPacket(facts, dispute.reasonCategory);
    if (!checkPacket(packet, facts).ok) throw Object.assign(new Error('manual_packet_invalid'), { code: 'manual_packet_invalid' });
    const now = new Date(this.clock()).toISOString();
    const row = {
      evidenceId, disputeId: dispute.disputeId, runId: dispute.runId ?? null, simulated: dispute.simulated === true, version: EVIDENCE_VERSION, weightsVersion: EVIDENCE_WEIGHTS_VERSION,
      category: dispute.reasonCategory, facts, manualPacket: packet,
      manualStrength: evidenceStrength({ facts, citedIds: citedFactIds(packet), category: dispute.reasonCategory, weights: this.weights }),
      packet: { version: 1, source: 'manual', sections: packet.sections, approvedBy: null, approvedAt: null, editedBy: null, updatedAt: now },
      draft: { status: 'not_requested', reason: null, codes: [], output: null, attemptId: null, version: null, costUsd: null, at: null },
      reviews: [], createdAt: now
    };
    await this.evidenceStore.put(row);
    return row;
  }
}
```

`label-wall.test.js`: `DETECTION_ENTRIES` gains `'disputes/evidence-config.js', 'disputes/evidence.js'`; the core list gains `'representment.js'`.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npx vitest run backend/agents/core/payment-risk backend/services/payments/__tests__/dispute-evidence.test.js backend/services/payments/__tests__/dispute-service.test.js backend/services/payments/__tests__/label-wall.test.js`
Expected: PASS (`import-boundary.test.js` and `no-pan.test.js` include the new core file).

- [ ] **Step 5: Run the full unit command and commit**

```bash
git add backend/agents/core/payment-risk/representment.js backend/agents/core/payment-risk/__tests__/representment.test.js backend/services/payments/config/dispute-evidence-v1.json backend/services/payments/disputes/evidence-config.js backend/services/payments/disputes/evidence.js backend/services/payments/__tests__/dispute-evidence.test.js backend/services/payments/__tests__/label-wall.test.js
git commit -m "feat(payments): deterministic representment evidence from stored facts, manual packet, cited-field check, evidence strength

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---
### Task 8: Representment drafter — one capped, structured LLM call (not an agent), off by default; stored with its check codes; late results discarded

**Implementer:** opus (paid caps, late-write guard, privacy).

**Files:**
- Create: `backend/services/payments/disputes/drafter-prompt.js`, `backend/services/payments/disputes/drafter-client.js`, `backend/services/payments/disputes/drafter.js`
- Modify: `backend/services/payments/disputes/dispute-service.js` (`_afterAssemble`, `_markDraftPending`, `applyDraftResult`, draft counters)
- Test: `backend/services/payments/__tests__/drafter.test.js`, `backend/services/payments/__tests__/drafter-apply.test.js` (create); `label-wall.test.js` (DETECTION_ENTRIES gain the three modules)

**Interfaces:**
- Consumes: `checkPacket`, `sanitizePacket`, `CATEGORY_TEMPLATES` (Task 7); `LLMClient` (`agents/core/llm-client.js:56`, a PRIVATE instance per draft); `modelPricing` (`cost-tracker.js:42`); `SafetyBudget`, `SafetyRateLimiter`; `getRedisClient`, `isRedisAvailable` (`shared/common/redis-client.js`, as `review.js:36`); `DisputeService.withLock`, `evidenceStore` (Task 6).
- Produces (`drafter-prompt.js`): `DRAFTER_VERSION = 'pay-representment-drafter-v1'`, `buildDraftPrompt({ category, facts }) → { system, user }` (facts as `{ id, kind, value, available }`, the category template; no reason code, network or id), `parseDraftOutput(content) → { ok: true, packet } | { ok: false, code: 'invalid_json' }`.
- Produces (`drafter-client.js`): `class DraftCapReached extends Error { code }` (no `status`, so `LLMClient` never retries it), `createDraftClient({ agentId, capUsd, maxAttempts, LLMClientClass? }) → { llm, cap: { capUsd, spentUsd, attempts, refused, failed } }` (SDK retries off, `promptTracking` false, `logErrorDetail` false, every provider attempt reserved at its worst case and settled to usage).
- Produces (`drafter.js`): `DRAFTER_AGENT_ID = 'PAYMENTS_DRAFTER'`, `DRAFTER_BUDGET_PREFIX = 'safety:spend:payments_drafter'`, `DRAFTER_DEFAULTS = { maxPerRun: 5, maxPerHour: 10, dailyBudgetUsd: 0.25, callsPerMinute: 6, reserveUsd: 0.01, perDraftCapUsd: 0.02, maxAttempts: 2, maxTokens: 900, timeoutMs: 45000, lateReconcileMs: 30000, queueMax: 25 }`, `DRAFTER_LIMITS`, `class RepresentmentDrafter { enqueue(job: { disputeId, runId, prompt, facts }, { onStart(attemptId) → Promise<boolean>, onSettled(result) }); status(); stop({ timeoutMs }) }`, `createRepresentmentDrafter({ env, log?, clock?, redisProvider?, costProbe?, createClient? })`. Results: `{ status: 'passed'|'rejected', codes, output, attemptId, costUsd }`, `{ status: 'failed', reason: 'llm_failed'|'cap_reached', attemptId, costUsd }`, `{ status: 'timeout', reason: 'timeout', attemptId }`, `{ status: 'skipped', reason }` (no attemptId: `disabled_by_env`, `stopped`, `run_cap`, `hourly_cap`, `queue_full`, `budget_exhausted`, `rate_limited`, `not_needed`; with attemptId: `llm_disabled`, `stopped`).
- Produces (service): `applyDraftResult(disputeId, result) → 'applied'|'stored'|'skipped'|'stale'|'missing'`; draft states on the evidence row `not_requested → queued → pending → passed|rejected|failed|timeout` or `skipped`; a passed draft becomes packet v2 (`source: 'draft'`) only when packet v1 is still the unapproved manual packet and the dispute is `evidence_due`; status counters `draftsQueued`, `draftsSkipped`, `draftsApplied`, `draftsStored`, `draftsLateDiscarded`.

- [ ] **Step 1: Write the failing tests**

`backend/services/payments/__tests__/drafter.test.js`:

```js
// Plan P3 Task 8 (R3, R4, R5): the drafter is one private, capped LLM call; off by default; every cap skips before the
// call and refunds its slots; reserve + late reconcile on the drafter's own cost entry; a timeout settles once and a late
// result is never settled; the prompt carries facts only.
import { describe, it, expect, vi } from 'vitest';
import { RepresentmentDrafter, DRAFTER_DEFAULTS, createRepresentmentDrafter } from '../disputes/drafter.js';
import { createDraftClient, DraftCapReached } from '../disputes/drafter-client.js';
import { buildDraftPrompt, parseDraftOutput } from '../disputes/drafter-prompt.js';
import { FACT_KINDS } from '../../../agents/core/payment-risk/representment.js';
import { findPanLike } from '../../../agents/core/payment-risk/pan-guard.js';

const facts = FACT_KINDS.map((kind, i) => ({ id: `F${i + 1}`, kind, field: `x.${kind}`, value: kind === 'amount' ? 49.99 : kind === 'three_ds' ? 'challenge_passed' : kind === 'delivery' ? 'unavailable' : 1, available: kind !== 'delivery' }));
const GOOD = { sections: [{ heading: 'Order', claims: [{ text: 'Order amount: $49.99.', cites: ['F12'] }, { text: '3-D Secure result: challenge passed.', cites: ['F1'] }] }] };
const BAD = { sections: [{ heading: 'Delivery', claims: [{ text: 'The parcel was delivered with tracking.', cites: ['F12'] }] }] };
const job = (over = {}) => ({ disputeId: 'PDS-a', runId: 'PSIM-T', prompt: buildDraftPrompt({ category: 'fraud', facts }), facts, ...over });
const okBudget = () => ({ canSpend: vi.fn(async () => true), record: vi.fn(async () => {}) });
const client = (content, cap = { refused: 0, spentUsd: 0.0012 }) => () => ({ llm: { enabled: true, complete: vi.fn(async () => (content === null ? null : { content })) }, cap });
function drafter(over = {}) {
  return new RepresentmentDrafter({ createClient: client(JSON.stringify(GOOD)), budget: okBudget(), limiter: { tryAcquire: () => true }, costProbe: null, enabled: true, config: { ...DRAFTER_DEFAULTS, lateReconcileMs: 0 }, log: () => {}, ...over });
}
const run = (d, j = job()) => new Promise((resolve) => {
  const seen = { started: [], settled: [] };
  d.enqueue(j, { onStart: async (id) => { seen.started.push(id); return true; }, onSettled: (r) => { seen.settled.push(r); resolve(seen); } });
});

describe('caps and skips (no call, slots refunded)', () => {
  it('is off unless enabled; a disabled drafter never starts', async () => {
    const d = drafter({ enabled: false });
    const seen = await run(d);
    expect(seen.started).toEqual([]);
    expect(seen.settled).toEqual([{ status: 'skipped', reason: 'disabled_by_env' }]);
    expect(createRepresentmentDrafter({ env: {} }).status().enabled).toBe(false);
    expect(createRepresentmentDrafter({ env: { PAYMENTS_DISPUTE_DRAFTER: 'TRUE' } }).status().enabled).toBe(false);
    expect(createRepresentmentDrafter({ env: { PAYMENTS_DISPUTE_DRAFTER: 'true' }, redisProvider: () => null }).status()).toMatchObject({ enabled: true, caps: { maxPerRun: 5, maxPerHour: 10, dailyBudgetUsd: 0.25, reserveUsd: 0.01, perDraftCapUsd: 0.02, maxAttempts: 2 } });
  });
  it('per-run and hourly caps', async () => {
    const d = drafter({ config: { ...DRAFTER_DEFAULTS, lateReconcileMs: 0, maxPerRun: 1, maxPerHour: 2 } });
    expect((await run(d)).settled[0].status).toBe('passed');
    expect((await run(d)).settled[0]).toEqual({ status: 'skipped', reason: 'run_cap' });
    expect((await run(d, job({ runId: 'PSIM-U' }))).settled[0].status).toBe('passed');
    expect((await run(d, job({ runId: 'PSIM-V' }))).settled[0]).toEqual({ status: 'skipped', reason: 'hourly_cap' });
  });
  it('budget exhausted and rate limited skip before the call and refund the slots; onStart refusing means not needed', async () => {
    const budget = { canSpend: vi.fn(async () => false), record: vi.fn() };
    const d = drafter({ budget });
    expect((await run(d)).settled[0]).toEqual({ status: 'skipped', reason: 'budget_exhausted' });
    expect(d.status().hourlyUsed).toBe(0);
    expect(budget.record).not.toHaveBeenCalled();
    const r = drafter({ limiter: { tryAcquire: () => false } });
    expect((await run(r)).settled[0]).toEqual({ status: 'skipped', reason: 'rate_limited' });
    const n = drafter();
    const settled = await new Promise((res) => n.enqueue(job(), { onStart: async () => false, onSettled: res }));
    expect(settled).toEqual({ status: 'skipped', reason: 'not_needed' });
    expect(n.status().runsTracked).toBe(0);
  });
});

describe('a draft', () => {
  it('passing the check settles passed with the sanitized output; the reserve is charged; the attempt id is the one onStart saw', async () => {
    const budget = okBudget();
    const d = drafter({ budget });
    const seen = await run(d);
    expect(seen.settled[0]).toMatchObject({ status: 'passed', codes: [], attemptId: seen.started[0], costUsd: 0.0012 });
    expect(seen.settled[0].output.sections[0].claims).toHaveLength(2);
    expect(budget.record).toHaveBeenCalledWith(0.01);
  });
  it('failing the check is still stored: rejected with its codes and the output', async () => {
    const seen = await run(drafter({ createClient: client(JSON.stringify(BAD)) }));
    expect(seen.settled[0]).toMatchObject({ status: 'rejected', reason: 'checks_failed', codes: ['unsupported_delivery_claim'] });
    expect(seen.settled[0].output.sections[0].claims[0].text).toMatch(/parcel/);
  });
  it('invalid JSON is rejected (invalid_json); a failed call is failed; a cap refusal is cap_reached', async () => {
    expect((await run(drafter({ createClient: client('not json') }))).settled[0]).toMatchObject({ status: 'rejected', codes: ['invalid_json'], output: null });
    expect((await run(drafter({ createClient: client(null) }))).settled[0]).toMatchObject({ status: 'failed', reason: 'llm_failed' });
    expect((await run(drafter({ createClient: client(null, { refused: 1, spentUsd: 0 }) }))).settled[0]).toMatchObject({ status: 'failed', reason: 'cap_reached' });
  });
  it('late reconcile charges the drafter cost entry delta above the reserve', async () => {
    let cost = 1;
    const budget = okBudget();
    const d = drafter({ budget, costProbe: async () => cost, createClient: () => ({ llm: { enabled: true, complete: async () => { cost = 1.05; return { content: JSON.stringify(GOOD) }; } }, cap: { refused: 0, spentUsd: 0.05 } }) });
    await run(d);
    await vi.waitFor(() => expect(d.status().chargedUsd).toBe(0.05));
    expect(budget.record.mock.calls.map(c => c[0])).toEqual([0.01, 0.04]);
  });
});

describe('timeouts never land late (R5)', () => {
  it('a timeout settles once; the late result is not settled again; the next draft waits for the old call', async () => {
    let release;
    const slow = new Promise((r) => { release = r; });
    const calls = [];
    const d = drafter({ config: { ...DRAFTER_DEFAULTS, lateReconcileMs: 0, timeoutMs: 20 }, createClient: () => ({ llm: { enabled: true, complete: async () => { calls.push('call'); await slow; return { content: JSON.stringify(GOOD) }; } }, cap: { refused: 0, spentUsd: 0 } }) });
    const settled = [];
    const first = new Promise((res) => d.enqueue(job(), { onStart: async () => true, onSettled: (r) => { settled.push(r); res(); } }));
    await first;
    expect(settled).toEqual([expect.objectContaining({ status: 'timeout' })]);
    const second = new Promise((res) => d.enqueue(job({ disputeId: 'PDS-b' }), { onStart: async () => true, onSettled: (r) => { settled.push(r); res(); } }));
    await new Promise(r => setTimeout(r, 30));
    expect(calls).toHaveLength(1);   // concurrency 1: the second draft has not started
    release();
    await second;
    expect(settled.filter(r => r.attemptId === settled[0].attemptId)).toHaveLength(1);
    expect(d.status().timeouts).toBe(1);
  });
});

describe('the private, capped client', () => {
  class FakeLLM {
    constructor({ agentId }) { this.agentId = agentId; this.enabled = true; this.client = { maxRetries: 2, timeout: 600000 }; this.calls = 0; }
    async _callOpenAI() { this.calls++; return { content: '{}', inputTokens: 100, outputTokens: 50 }; }
  }
  it('switches retries and prompt tracking off and caps every attempt (worst case, then actual)', async () => {
    const { llm, cap } = createDraftClient({ agentId: 'PAYMENTS_DRAFTER', capUsd: 0.02, maxAttempts: 2, LLMClientClass: FakeLLM });
    expect(llm.agentId).toBe('PAYMENTS_DRAFTER');
    expect(llm.client.maxRetries).toBe(0);
    expect(llm.promptTracking).toBe(false);
    expect(llm.logErrorDetail).toBe(false);
    await llm._callOpenAI('gpt-4o-mini', 0.2, 'system', 'user', { maxTokens: 900 });
    expect(cap.spentUsd).toBeCloseTo((100 * 0.15 + 50 * 0.6) / 1e6, 10);
    await llm._callOpenAI('gpt-4o-mini', 0.2, 'system', 'user', { maxTokens: 900 });
    await expect(llm._callOpenAI('gpt-4o-mini', 0.2, 'system', 'user', { maxTokens: 900 })).rejects.toBeInstanceOf(DraftCapReached);
    expect(cap).toMatchObject({ attempts: 2, refused: 1 });
    const tiny = createDraftClient({ agentId: 'PAYMENTS_DRAFTER', capUsd: 1e-7, maxAttempts: 2, LLMClientClass: FakeLLM });
    await expect(tiny.llm._callOpenAI('gpt-4o-mini', 0.2, 'system', 'user', { maxTokens: 900 })).rejects.toMatchObject({ code: 'cap_reached' });
    await expect(tiny.llm._callOpenAI('no-such-model', 0.2, 's', 'u', {})).rejects.toMatchObject({ code: 'pricing_unknown' });
    expect(new DraftCapReached('cap_reached').status).toBeUndefined();
  });
});

describe('the prompt', () => {
  it('carries the facts and the template only (no reason code, network, id or identity value)', () => {
    const p = buildDraftPrompt({ category: 'fraud', facts });
    expect(p.system).toMatch(/cite/i);
    expect(p.user).toMatch(/"F1"/);
    expect(JSON.parse(p.user)).toMatchObject({ reasonCategory: 'fraud', facts: expect.any(Array), sections: expect.any(Array) });
    expect(`${p.system}\n${p.user}`).not.toMatch(/CHK-|PDS-|PSIM-|BYR-|SLR-|ctok_|cfp_|adr_|dvk_|ipk_|10\.4|visa/);
    expect(findPanLike(p)).toBeNull();
  });
  it('parses JSON with or without a code fence', () => {
    expect(parseDraftOutput('```json\n{"sections":[]}\n```')).toEqual({ ok: true, packet: { sections: [] } });
    expect(parseDraftOutput('{"sections":[]}')).toEqual({ ok: true, packet: { sections: [] } });
    expect(parseDraftOutput('Sure! Here it is')).toEqual({ ok: false, code: 'invalid_json' });
  });
});
```

`backend/services/payments/__tests__/drafter-apply.test.js`:

```js
// Plan P3 Task 8 (R3, R5): the service records what the drafter produced (passed or rejected, with codes), applies a
// passing draft only while the manual packet is untouched, discards a stale or late attempt, and the prompt built from a
// real stored checkout carries no identity value.
import { describe, it, expect, vi, beforeEach } from 'vitest';
const { dbRef } = vi.hoisted(() => ({ dbRef: { current: null } }));
vi.mock('../../../shared/common/database-factory.js', () => ({ getDbOps: () => dbRef.current }));
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';
import { normalizeDisputeEvent } from '../../../agents/core/payment-risk/dispute-event.js';
import { findPanLike } from '../../../agents/core/payment-risk/pan-guard.js';
import { isKnownReason } from '../disputes/reasons.js';
import { EvidenceBuilder } from '../disputes/evidence.js';
import { disputeIdFor, evidenceIdFor } from '../disputes/ids.js';
import { disputeEvent } from './helpers/dispute-events.js';
import { seedCheckout, buildDisputeService, IDENTITY_RE } from './helpers/dispute-world.js';

const D = disputeIdFor('PDR-TEST-000001');
const GOOD = { sections: [{ heading: 'Order', claims: [{ text: 'Order amount: $49.99.', cites: ['F12'] }] }] };
let db, service, jobs;
const evidence = () => db.tables.get('pay_dispute_evidence').get(evidenceIdFor(D)).data;
const settle = async (i, r) => { await jobs[i].cbs.onSettled(r); };
beforeEach(async () => {
  db = fakeQueryDb();
  dbRef.current = db;
  jobs = [];
  const drafter = { enqueue: (job, cbs) => { jobs.push({ job, cbs }); } };
  ({ service } = buildDisputeService({ db, clock: () => Date.parse('2026-12-20T12:00:30.000Z'), evidence: new EvidenceBuilder({ getDb: () => db }), drafter }));
  await seedCheckout(db);
  await service.intake(normalizeDisputeEvent(disputeEvent(), { isKnownReason }).event);
});

describe('draft application', () => {
  it('assembly queues exactly one draft whose prompt carries no identity value', () => {
    expect(jobs).toHaveLength(1);
    expect(evidence().draft.status).toBe('queued');
    const text = `${jobs[0].job.prompt.system}\n${jobs[0].job.prompt.user}`;
    expect(text).not.toMatch(IDENTITY_RE);
    expect(text).not.toMatch(/CHK-|PDS-|PSIM-/);
    expect(findPanLike(jobs[0].job)).toBeNull();
    expect(text).toMatch(/"F12"/);
  });
  it('a passing draft becomes packet v2 (source draft) once onStart marked the attempt pending', async () => {
    expect(await jobs[0].cbs.onStart('a1')).toBe(true);
    expect(evidence().draft).toMatchObject({ status: 'pending', attemptId: 'a1' });
    await settle(0, { status: 'passed', codes: [], output: GOOD, attemptId: 'a1', costUsd: 0.001 });
    expect(evidence().packet).toMatchObject({ version: 2, source: 'draft', approvedBy: null, sections: GOOD.sections });
    expect(evidence().draft).toMatchObject({ status: 'passed', applied: true, version: 'pay-representment-drafter-v1', costUsd: 0.001 });
    expect(service.status().draftsApplied).toBe(1);
  });
  it('a rejected draft is stored with its codes and output; the manual packet stays', async () => {
    await jobs[0].cbs.onStart('a1');
    const bad = { sections: [{ heading: 'Delivery', claims: [{ text: 'Delivered with tracking.', cites: ['F12'] }] }] };
    await settle(0, { status: 'rejected', reason: 'checks_failed', codes: ['unsupported_delivery_claim'], output: bad, attemptId: 'a1' });
    expect(evidence().packet).toMatchObject({ version: 1, source: 'manual' });
    expect(evidence().draft).toMatchObject({ status: 'rejected', codes: ['unsupported_delivery_claim'], output: bad, applied: false });
  });
  it('R5: after a timeout the late result of the same attempt is discarded; a forged attempt id too', async () => {
    await jobs[0].cbs.onStart('a1');
    await settle(0, { status: 'timeout', reason: 'timeout', attemptId: 'a1' });
    expect(evidence().draft.status).toBe('timeout');
    await settle(0, { status: 'passed', codes: [], output: GOOD, attemptId: 'a1' });
    await settle(0, { status: 'passed', codes: [], output: GOOD, attemptId: 'zz' });
    expect(evidence().packet.version).toBe(1);
    expect(service.status().draftsLateDiscarded).toBe(2);
  });
  it('an analyst who already approved the manual packet keeps it; the passing draft is stored, not applied', async () => {
    await jobs[0].cbs.onStart('a1');
    const ev = evidence();
    await db.update('pay_dispute_evidence', 'evidence_id', ev.evidenceId, { ...ev, packet: { ...ev.packet, approvedBy: 'ana', approvedAt: '2026-12-20T12:00:40.000Z' } });
    await settle(0, { status: 'passed', codes: [], output: GOOD, attemptId: 'a1' });
    expect(evidence().packet).toMatchObject({ version: 1, approvedBy: 'ana' });
    expect(evidence().draft).toMatchObject({ status: 'passed', applied: false, notAppliedReason: 'analyst_already_acted' });
  });
  it('a skip before the call is recorded with its reason; onStart refuses once the packet moved on', async () => {
    await settle(0, { status: 'skipped', reason: 'budget_exhausted' });
    expect(evidence().draft).toMatchObject({ status: 'skipped', reason: 'budget_exhausted' });
    expect(await jobs[0].cbs.onStart('late')).toBe(false);
  });
  it('without a drafter the draft is skipped drafter_off and the manual packet stands', async () => {
    const db2 = fakeQueryDb();
    dbRef.current = db2;
    const { service: s2 } = buildDisputeService({ db: db2, clock: () => Date.parse('2026-12-20T12:00:30.000Z'), evidence: new EvidenceBuilder({ getDb: () => db2 }) });
    await seedCheckout(db2);
    await s2.intake(normalizeDisputeEvent(disputeEvent(), { isKnownReason }).event);
    expect(db2.tables.get('pay_dispute_evidence').get(evidenceIdFor(D)).data.draft).toMatchObject({ status: 'skipped', reason: 'drafter_off' });
  });
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npx vitest run backend/services/payments/__tests__/drafter.test.js backend/services/payments/__tests__/drafter-apply.test.js`
Expected: FAIL — `Cannot find module '../disputes/drafter.js'`; the apply tests fail (no draft queued).

- [ ] **Step 3: Implement**

`backend/services/payments/disputes/drafter-prompt.js`:

```js
// backend/services/payments/disputes/drafter-prompt.js — the drafter's prompt and output parsing (plan P3 R3). The prompt
// holds the reason category, the template and the stored facts ({ id, kind, value, available }) only: no reason code,
// network, dispute / checkout / account id, hash or amount outside the facts.
import { CATEGORY_TEMPLATES, PACKET_LIMITS } from '../../../agents/core/payment-risk/representment.js';

export const DRAFTER_VERSION = 'pay-representment-drafter-v1';
const SYSTEM = [
  'You draft a chargeback representment packet that a merchant analyst will review before anything is sent to a card issuer.',
  'Use ONLY the facts provided. Every claim must cite at least one fact id from the list, for example "F1".',
  'Never cite a fact whose "available" is false. Never state a number, date or amount that is not the value of a fact the claim cites.',
  'Do not mention delivery, tracking, carriers, signatures, refunds, liability, the CVV, AVS or 3-D Secure unless the claim cites the fact of that kind.',
  'Do not include any identifier, name, e-mail address, postal address, card number or account number.',
  `Answer with JSON only, no prose: {"sections":[{"heading":"...","claims":[{"text":"...","cites":["F1"]}]}]}. At most ${PACKET_LIMITS.sections} sections, ${PACKET_LIMITS.claims} claims per section, ${PACKET_LIMITS.text} characters per claim and ${PACKET_LIMITS.heading} per heading; headings contain no digits.`
].join('\n');

export function buildDraftPrompt({ category, facts }) {
  const template = CATEGORY_TEMPLATES[category];
  if (!template) throw Object.assign(new Error('unknown_category'), { code: 'unknown_category' });
  const user = JSON.stringify({
    task: 'representment_packet', reasonCategory: category,
    sections: template.map(s => ({ heading: s.heading, factKinds: [...s.kinds] })),
    facts: facts.map(f => ({ id: f.id, kind: f.kind, value: f.value, available: f.available === true }))
  });
  return { system: SYSTEM, user };
}

export function parseDraftOutput(content) {
  const text = String(content ?? '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  try {
    const packet = JSON.parse(text);
    return packet && typeof packet === 'object' && !Array.isArray(packet) ? { ok: true, packet } : { ok: false, code: 'invalid_json' };
  } catch {
    return { ok: false, code: 'invalid_json' };
  }
}
```

`backend/services/payments/disputes/drafter-client.js`:

```js
// backend/services/payments/disputes/drafter-client.js — a PRIVATE LLMClient per draft (plan P3 R3, R4). Not the shared
// singleton: its wrappers, switches and cost id touch nobody else. The client records cost under its own agentId
// (llm-client.js:192,229), so the drafter's reconcile reads an exact delta. Provider SDK retries are off; prompt tracking
// (PromptLayer) and provider error text are off; every provider attempt reserves its worst case (prompt bytes as a token
// bound x input price + max tokens x output price) against the per-draft cap before it starts and settles to the reported
// usage afterwards (a failed attempt stays charged); at most maxAttempts attempts. A refusal throws DraftCapReached, which
// has no `status`, so LLMClient.complete never retries it and returns null. The platform llm_output safety checkpoint
// (LLMClient._guardOutput) stays on: its paid layers are capped by the existing safety budgets.
import { LLMClient } from '../../../agents/core/llm-client.js';
import { modelPricing } from '../../../agents/core/cost-tracker.js';

const DEFAULT_MAX_TOKENS = 2048;
const MESSAGE_OVERHEAD_TOKENS = 64;
const SDK_TIMEOUT_MS = 45000;

export class DraftCapReached extends Error {
  constructor(code = 'cap_reached') { super(code); this.name = 'DraftCapReached'; this.code = code; }
}

export function createDraftClient({ agentId, capUsd, maxAttempts, LLMClientClass = LLMClient }) {
  const llm = new LLMClientClass({ agentId });
  llm.promptTracking = false;
  llm.logErrorDetail = false;
  if (llm.client && typeof llm.client.maxRetries === 'number') { llm.client.maxRetries = 0; llm.client.timeout = SDK_TIMEOUT_MS; }
  const cap = { capUsd, spentUsd: 0, attempts: 0, refused: 0, failed: 0 };
  for (const name of ['_callOpenAI', '_callAnthropic']) {
    const original = llm[name];
    if (typeof original !== 'function') continue;
    llm[name] = async function cappedAttempt(model, temperature, system, user, options = {}) {
      const pricing = modelPricing(model);
      if (!pricing) { cap.refused++; throw new DraftCapReached('pricing_unknown'); }
      const worst = ((Buffer.byteLength(String(system ?? ''), 'utf8') + Buffer.byteLength(String(user ?? ''), 'utf8') + MESSAGE_OVERHEAD_TOKENS) * pricing.input
        + (Number(options?.maxTokens) || DEFAULT_MAX_TOKENS) * pricing.output) / 1e6;
      if (cap.attempts >= maxAttempts || cap.spentUsd + worst > capUsd) { cap.refused++; throw new DraftCapReached('cap_reached'); }
      cap.attempts++;
      cap.spentUsd += worst;
      let out;
      try {
        out = await original.call(llm, model, temperature, system, user, options);
      } catch (err) {
        cap.failed++;
        const e = new Error('provider call failed');
        e.name = 'ProviderCallError';
        if (err?.status !== undefined) e.status = err.status;
        throw e;
      }
      const inTok = Number(out?.inputTokens) || 0;
      const outTok = Number(out?.outputTokens) || 0;
      if (inTok > 0 || outTok > 0) cap.spentUsd += (inTok * pricing.input + outTok * pricing.output) / 1e6 - worst;
      return out;
    };
  }
  return { llm, cap };
}
```

`backend/services/payments/disputes/drafter.js`:

```js
// backend/services/payments/disputes/drafter.js
/**
 * The representment drafter (spec §7 "Real LLM, paid, capped; failure leaves the case for a manual packet"; plan P3 R3-R5).
 * NOT an agent: one structured call through a private, attempt-capped LLMClient (drafter-client.js), so no learning,
 * feedback, messenger, threshold, active-learning, policy-engine or judge path exists. Off unless PAYMENTS_DISPUTE_DRAFTER is
 * exactly 'true' (read once, at construction). Caps: per simulator run, per process-hour (both in-process), a Redis-backed
 * daily dollar budget (own partition safety:spend:payments_drafter), a rate limiter, a per-draft worst-case cap on every
 * provider attempt and at most maxAttempts attempts; a $0.01 reserve per started draft reconciled lateReconcileMs after the
 * call settles against the cost tracker's PAYMENTS_DRAFTER entry (exact). Every skip before the call refunds the run and
 * hourly slots. Concurrency 1: a new draft starts only after the previous call settled and was reconciled. The attempt id is
 * handed to onStart (the service writes it before the call); a timeout settles the attempt at once as `timeout` and the
 * late result is never settled (R5). The result carries the sanitized output and the check codes whether it passed or not.
 */
import { randomBytes } from 'crypto';
import { SafetyBudget } from '../../../agents/core/safety/budget.js';
import { SafetyRateLimiter } from '../../../agents/core/safety/llm-rate-limiter.js';
import { getRedisClient, isRedisAvailable } from '../../../shared/common/redis-client.js';
import { checkPacket, sanitizePacket } from '../../../agents/core/payment-risk/representment.js';
import { parseDraftOutput } from './drafter-prompt.js';
import { createDraftClient } from './drafter-client.js';

export const DRAFTER_AGENT_ID = 'PAYMENTS_DRAFTER';
export const DRAFTER_BUDGET_PREFIX = 'safety:spend:payments_drafter';
export const DRAFTER_DEFAULTS = Object.freeze({ maxPerRun: 5, maxPerHour: 10, dailyBudgetUsd: 0.25, callsPerMinute: 6, reserveUsd: 0.01, perDraftCapUsd: 0.02, maxAttempts: 2, maxTokens: 900, timeoutMs: 45000, lateReconcileMs: 30000, queueMax: 25 });
export const DRAFTER_LIMITS = Object.freeze({ maxPerRun: [0, 50], maxPerHour: [0, 100], dailyBudgetUsd: [0, 1], callsPerMinute: [1, 60] });
const HOUR = 3600000;
const round6 = (n) => Math.round(n * 1e6) / 1e6;

export class RepresentmentDrafter {
  constructor({ createClient, budget, limiter, costProbe = null, enabled = false, config = DRAFTER_DEFAULTS, clock = Date.now, log = (m) => console.warn(m) }) {
    Object.assign(this, { createClient, budget, limiter, costProbe, enabled: enabled === true, config: { ...DRAFTER_DEFAULTS, ...config }, clock, log });
    this.queue = [];
    this.busy = false;
    this.current = null;
    this.hourly = [];
    this.perRun = new Map();
    this.stopped = false;
    this._wakeLate = null;
    this.stats = { queuedTotal: 0, done: 0, passed: 0, rejected: 0, failed: 0, timeouts: 0, skipped: 0, skippedBy: {}, reservedUsd: 0, chargedUsd: 0 };
  }

  _settle(fn, result) { try { const r = fn?.(result); if (r && typeof r.then === 'function') r.then(undefined, () => {}); } catch { /* the service counts its own failures */ } }
  _skip(cbs, reason) {
    this.stats.skipped++;
    this.stats.skippedBy[reason] = (this.stats.skippedBy[reason] || 0) + 1;
    this._settle(cbs.onSettled, { status: 'skipped', reason });
  }
  _refund(item) {
    const i = this.hourly.indexOf(item.at);
    if (i >= 0) this.hourly.splice(i, 1);
    const n = this.perRun.get(item.runKey) || 0;
    if (n <= 1) this.perRun.delete(item.runKey); else this.perRun.set(item.runKey, n - 1);
  }
  _abort(item, reason) { this._refund(item); this._skip(item.cbs, reason); }

  enqueue(job, cbs) {
    if (!this.enabled) return this._skip(cbs, 'disabled_by_env');
    if (this.stopped) return this._skip(cbs, 'stopped');
    const now = this.clock();
    const runKey = typeof job?.runId === 'string' ? job.runId : 'none';
    if ((this.perRun.get(runKey) || 0) >= this.config.maxPerRun) return this._skip(cbs, 'run_cap');
    this.hourly = this.hourly.filter(t => now - t < HOUR);
    if (this.hourly.length >= this.config.maxPerHour) return this._skip(cbs, 'hourly_cap');
    if (this.queue.length >= this.config.queueMax) return this._skip(cbs, 'queue_full');
    this.perRun.set(runKey, (this.perRun.get(runKey) || 0) + 1);
    this.hourly.push(now);
    this.queue.push({ job, cbs, at: now, runKey, settled: false });
    this.stats.queuedTotal++;
    this._pump();
  }

  _pump() {
    if (this.busy || !this.queue.length || this.stopped) return;
    const item = this.queue.shift();
    this.busy = true;
    this.current = this._run(item).catch((err) => this.log(`[payments] drafter run failed: ${err?.code || err?.name || 'error'}`))
      .finally(() => { this.busy = false; this.current = null; this._pump(); });
  }

  async _probe() {
    if (typeof this.costProbe !== 'function') return null;
    try { const v = Number(await this.costProbe()); return Number.isFinite(v) && v >= 0 ? v : null; } catch { return null; }
  }

  async _reconcile(before) {
    const after = before === null ? null : await this._probe();
    const actual = before !== null && after !== null && after >= before ? after - before : this.config.reserveUsd;
    const extra = round6(Math.max(0, actual - this.config.reserveUsd));
    this.stats.chargedUsd = round6(this.stats.chargedUsd + this.config.reserveUsd + extra);
    if (extra > 0) { try { await this.budget.record(extra); } catch { /* best effort */ } }
  }

  _lateWait() {
    const ms = Number(this.config.lateReconcileMs) || 0;
    if (ms <= 0 || this.stopped) return Promise.resolve();
    return new Promise((resolve) => {
      const t = setTimeout(done, ms);
      t.unref?.();
      const self = this;
      function done() { clearTimeout(t); self._wakeLate = null; resolve(); }
      this._wakeLate = done;
    });
  }

  _settleAttempt(item, result) {
    if (item.settled) return;
    item.settled = true;
    this._settle(item.cbs.onSettled, result);
  }

  async _run(item) {
    if (this.stopped) return this._abort(item, 'stopped');
    let canSpend = false;
    try { canSpend = await this.budget.canSpend(this.config.reserveUsd); } catch { canSpend = false; }
    if (!canSpend) return this._abort(item, 'budget_exhausted');
    if (!this.limiter.tryAcquire()) return this._abort(item, 'rate_limited');
    const attemptId = randomBytes(6).toString('hex');
    let started = false;
    try { started = (await item.cbs.onStart?.(attemptId)) === true; } catch { started = false; }
    if (!started) return this._abort(item, 'not_needed');
    if (this.stopped) { this._refund(item); return this._settleAttempt(item, { status: 'skipped', reason: 'stopped', attemptId }); }
    const before = await this._probe();
    try { await this.budget.record(this.config.reserveUsd); this.stats.reservedUsd = round6(this.stats.reservedUsd + this.config.reserveUsd); } catch { /* best effort */ }
    const { llm, cap } = this.createClient({ capUsd: this.config.perDraftCapUsd, maxAttempts: this.config.maxAttempts });
    if (!llm?.enabled) { await this._reconcile(before); return this._settleAttempt(item, { status: 'skipped', reason: 'llm_disabled', attemptId }); }
    const { system, user } = item.job.prompt;
    const call = Promise.resolve().then(() => llm.complete(system, user, { maxTokens: this.config.maxTokens, temperature: 0.2, skipCache: true, phase: 'payments_representment' }));
    const finish = call.then(() => {}, () => {}).then(() => this._lateWait()).then(() => this._reconcile(before));
    let timer;
    const timeout = new Promise((r) => { timer = setTimeout(() => r('timeout'), this.config.timeoutMs); timer.unref?.(); });
    let res;
    try { res = await Promise.race([call, timeout]); } catch { res = null; } finally { clearTimeout(timer); }
    const costUsd = round6(cap?.spentUsd ?? 0);
    if (res === 'timeout') {
      this.stats.timeouts++;
      this._settleAttempt(item, { status: 'timeout', reason: 'timeout', attemptId, costUsd });
    } else if (!res || typeof res.content !== 'string') {
      this.stats.failed++;
      this._settleAttempt(item, { status: 'failed', reason: (cap?.refused ?? 0) > 0 ? 'cap_reached' : 'llm_failed', attemptId, costUsd });
    } else {
      this.stats.done++;
      const parsed = parseDraftOutput(res.content);
      if (!parsed.ok) {
        this.stats.rejected++;
        this._settleAttempt(item, { status: 'rejected', reason: 'checks_failed', codes: [parsed.code], output: null, attemptId, costUsd });
      } else {
        const check = checkPacket(parsed.packet, item.job.facts);
        this.stats[check.ok ? 'passed' : 'rejected']++;
        this._settleAttempt(item, { status: check.ok ? 'passed' : 'rejected', reason: check.ok ? null : 'checks_failed', codes: check.codes, output: sanitizePacket(parsed.packet), attemptId, costUsd });
      }
    }
    await finish;   // the next draft starts only after this call settled and was reconciled
  }

  async stop({ timeoutMs = 5000 } = {}) {
    this.stopped = true;
    for (const item of this.queue.splice(0)) this._abort(item, 'stopped');
    this._wakeLate?.();
    if (this.current) {
      let t;
      await Promise.race([this.current, new Promise(r => { t = setTimeout(r, timeoutMs); t.unref?.(); })]);
      clearTimeout(t);
    }
  }

  status() {
    const now = this.clock();
    return {
      enabled: this.enabled, queued: this.queue.length, inFlight: this.busy ? 1 : 0, done: this.stats.done, passed: this.stats.passed, rejected: this.stats.rejected,
      failed: this.stats.failed, timeouts: this.stats.timeouts, skipped: this.stats.skipped, skippedBy: { ...this.stats.skippedBy },
      reservedUsd: this.stats.reservedUsd, chargedUsd: this.stats.chargedUsd, hourlyUsed: this.hourly.filter(t => now - t < HOUR).length, runsTracked: this.perRun.size,
      caps: { maxPerRun: this.config.maxPerRun, maxPerHour: this.config.maxPerHour, dailyBudgetUsd: this.config.dailyBudgetUsd, reserveUsd: this.config.reserveUsd, perDraftCapUsd: this.config.perDraftCapUsd, maxAttempts: this.config.maxAttempts }
    };
  }
}

const bounded = (v, dflt, [min, max]) => { const n = Number(v); return v !== undefined && v !== '' && Number.isFinite(n) && n >= min && n <= max ? n : dflt; };
export const drafterCostProbe = () => async () => (await import('../../../agents/core/cost-tracker.js')).getCostTracker().getAgentCost(DRAFTER_AGENT_ID)?.totalCostUsd ?? 0;

export function createRepresentmentDrafter({ env = process.env, log = (m) => console.warn(m), clock = Date.now, redisProvider = () => (isRedisAvailable() ? getRedisClient() : null), costProbe = drafterCostProbe(), createClient = null } = {}) {
  const config = {
    ...DRAFTER_DEFAULTS,
    maxPerRun: bounded(env.PAYMENTS_DRAFTER_MAX_PER_RUN, DRAFTER_DEFAULTS.maxPerRun, DRAFTER_LIMITS.maxPerRun),
    maxPerHour: bounded(env.PAYMENTS_DRAFTER_MAX_PER_HOUR, DRAFTER_DEFAULTS.maxPerHour, DRAFTER_LIMITS.maxPerHour),
    dailyBudgetUsd: bounded(env.PAYMENTS_DRAFTER_DAILY_BUDGET_USD, DRAFTER_DEFAULTS.dailyBudgetUsd, DRAFTER_LIMITS.dailyBudgetUsd),
    callsPerMinute: bounded(env.PAYMENTS_DRAFTER_CALLS_PER_MINUTE, DRAFTER_DEFAULTS.callsPerMinute, DRAFTER_LIMITS.callsPerMinute)
  };
  const budget = new SafetyBudget({ dailyCapUsd: config.dailyBudgetUsd, redisProvider, keyPrefix: DRAFTER_BUDGET_PREFIX, defaultCapUsd: DRAFTER_DEFAULTS.dailyBudgetUsd, clock });
  const limiter = new SafetyRateLimiter({ perMinute: config.callsPerMinute, clock });
  return new RepresentmentDrafter({
    createClient: createClient ?? ((o) => createDraftClient({ agentId: DRAFTER_AGENT_ID, ...o })),
    budget, limiter, costProbe, enabled: env.PAYMENTS_DISPUTE_DRAFTER === 'true', config, clock, log
  });
}
```

`backend/services/payments/disputes/dispute-service.js` — add `import { buildDraftPrompt, DRAFTER_VERSION } from './drafter-prompt.js';` and `import { checkPacket } from '../../../agents/core/payment-risk/representment.js';`; the `stats` object gains `draftsQueued: 0, draftsSkipped: 0, draftsApplied: 0, draftsStored: 0, draftsLateDiscarded: 0`; replace the `_afterAssemble` no-op with:

```js
  /** Plan P3 R3/R5: one draft request per dispute, decided once at assembly. Without a drafter the manual packet stands. */
  async _afterAssemble(d, ev) {
    if (!ev || ev.draft?.status !== 'not_requested') return;
    const now = this._nowIso();
    if (!this.drafter) {
      await this.evidenceStore.update({ ...ev, draft: { ...ev.draft, status: 'skipped', reason: 'drafter_off', at: now } });
      this.stats.draftsSkipped++;
      return;
    }
    await this.evidenceStore.update({ ...ev, draft: { ...ev.draft, status: 'queued', at: now } });
    this.stats.draftsQueued++;
    const prompt = buildDraftPrompt({ category: d.reasonCategory, facts: ev.facts });
    this.drafter.enqueue({ disputeId: d.disputeId, runId: d.runId, prompt, facts: ev.facts }, {
      onStart: (attemptId) => this.withLock(d.disputeId, () => this._markDraftPending(d.disputeId, attemptId)),
      onSettled: (r) => this.withLock(d.disputeId, () => this.applyDraftResult(d.disputeId, r)).catch((err) => this._fail('draft_apply', err))
    });
  }

  /** The attempt id is written BEFORE the call; false when the manual packet already moved on (the call is not made). */
  async _markDraftPending(disputeId, attemptId) {
    const [d, ev] = await Promise.all([this.disputes.get(disputeId), this.evidenceStore.get(evidenceIdFor(disputeId))]);
    if (!d || !ev || d.state !== 'evidence_due' || ev.packet?.version !== 1 || ev.packet?.approvedBy || ev.draft?.status !== 'queued') return false;
    await this.evidenceStore.update({ ...ev, draft: { ...ev.draft, status: 'pending', attemptId, at: this._nowIso() } });
    return true;
  }

  /** Stores what the drafter produced (R3) and applies a passing draft only while the manual packet is untouched; a result
   *  whose attempt is not the pending one (a timeout already settled it, or it was never started) is discarded (R5). */
  async applyDraftResult(disputeId, r) {
    const [d, ev] = await Promise.all([this.disputes.get(disputeId), this.evidenceStore.get(evidenceIdFor(disputeId))]);
    if (!d || !ev) return 'missing';
    const now = this._nowIso();
    if (!r?.attemptId) {
      if (ev.draft?.status !== 'queued') return 'stale';
      await this.evidenceStore.update({ ...ev, draft: { ...ev.draft, status: 'skipped', reason: typeof r?.reason === 'string' ? r.reason : 'skipped', at: now } });
      this.stats.draftsSkipped++;
      return 'skipped';
    }
    if (ev.draft?.status !== 'pending' || ev.draft?.attemptId !== r.attemptId) { this.stats.draftsLateDiscarded++; return 'stale'; }
    const draft = { status: r.status, reason: r.reason ?? null, codes: [...(r.codes || [])], output: r.output ?? null, attemptId: r.attemptId, version: DRAFTER_VERSION, costUsd: Number.isFinite(r.costUsd) ? r.costUsd : null, applied: false, at: now };
    let packet = ev.packet;
    if (r.status === 'passed' && r.output) {
      const recheck = checkPacket(r.output, ev.facts);
      if (recheck.ok && d.state === 'evidence_due' && packet.version === 1 && packet.source === 'manual' && !packet.approvedBy) {
        packet = { version: 2, source: 'draft', sections: r.output.sections, approvedBy: null, approvedAt: null, editedBy: null, updatedAt: now };
        draft.applied = true;
      } else draft.notAppliedReason = recheck.ok ? 'analyst_already_acted' : 'checks_failed_after_sanitize';
    }
    await this.evidenceStore.update({ ...ev, draft, packet });
    this.stats[draft.applied ? 'draftsApplied' : 'draftsStored']++;
    return draft.applied ? 'applied' : 'stored';
  }
```

`label-wall.test.js`: `DETECTION_ENTRIES` gains `'disputes/drafter-prompt.js', 'disputes/drafter-client.js', 'disputes/drafter.js'`.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npx vitest run backend/services/payments/__tests__/drafter.test.js backend/services/payments/__tests__/drafter-apply.test.js backend/services/payments/__tests__/dispute-service.test.js backend/services/payments/__tests__/dispute-evidence.test.js backend/services/payments/__tests__/label-wall.test.js`
Expected: PASS (unit tests run with `USE_LLM=false` from `backend/__tests__/setup.js` and inject fake clients: no network call).

- [ ] **Step 5: Run the full unit command and commit**

```bash
git add backend/services/payments/disputes/drafter-prompt.js backend/services/payments/disputes/drafter-client.js backend/services/payments/disputes/drafter.js backend/services/payments/disputes/dispute-service.js backend/services/payments/__tests__/drafter.test.js backend/services/payments/__tests__/drafter-apply.test.js backend/services/payments/__tests__/label-wall.test.js
git commit -m "feat(payments): capped representment drafter (private client, off by default), drafts stored with check codes, late results discarded

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---
### Task 9: Analyst actions (approve / edit / decline / submit / accept with a token-resolved reviewer), the seeded simulated issuer decision, the training label end to end

**Implementer:** opus (money, reviewer identity, measurement).

**Files:**
- Modify: `backend/services/payments/disputes/dispute-service.js` (`ACCEPT_REASONS`, `weights` option, `approvePacket`, `editPacket`, `declineDraft`, `submit`, `accept`, helpers)
- Create: `backend/services/payments/simulator/issuer-decision.js`
- Test: `backend/services/payments/__tests__/dispute-analyst.test.js`, `backend/services/payments/__tests__/issuer-decision.test.js` (create)

**Interfaces:**
- Consumes: `checkPacket`, `citedFactIds`, `evidenceStrength` (Task 7), `EVIDENCE_WEIGHTS` (Task 7), `instantPlusDays`, `deadlineStatus`, `transition` (Task 2), `REVIEWER_ID_RE` (`reviewer-store.js:10`), `notifyAudit`, `DisputeService` internals (Task 6).
- Produces (service): `ACCEPT_REASONS = ['not_worth_contesting','confirmed_fraud','evidence_insufficient']`; `approvePacket({ disputeId, packetVersion, reviewer }) → { packetVersion, approvedBy }`; `editPacket({ disputeId, packetVersion, sections, reviewer }) → { packetVersion }`; `declineDraft({ disputeId, packetVersion, reviewer }) → { packetVersion }`; `submit({ disputeId, packetVersion, reviewer }) → { state: 'submitted', decisionDueAt }`; `accept({ disputeId, reasonCode, reviewer }) → { state: 'accepted', postingStatus, lossId }`. Errors (`DisputeError` code / status): `reviewer_required` 401, `invalid_reason` 400, `dispute_not_found` 404, `invalid_state` / `evidence_missing` / `packet_version_mismatch` / `packet_already_approved` / `packet_not_approved` / `not_a_draft` / `deadline_passed` / `invalid_transition` 409, `packet_check_failed` 422 (with `codes`). Submission record: `{ reviewerId, at, packetVersion, packetSource, approvedBy, citedFactIds, strength, decisionDueAt }`.
- Produces (`simulator/issuer-decision.js`, injected by the gateway, Task 10): `ISSUER_DECISION_MODEL = { version: 'sim-issuer-decision-v1', base: 0.05, slope: 0.85, max: 0.9 }`, `decisionRoll(disputeId) → [0, 1)`, `winProbability(strength, model?) → number`, `createSimulatedIssuerDecider({ model?, weights? }) → { model, decide({ dispute, evidence }) → { outcome: 'won'|'lost', strength, roll, model } | null }` (null for a non-simulated dispute, a missing submission or missing evidence).

- [ ] **Step 1: Write the failing tests**

`backend/services/payments/__tests__/dispute-analyst.test.js`:

```js
// Plan P3 Task 9 (R2, rulings 6, 7, 15): analyst actions need a token-resolved reviewer, an exact packet version and a
// passing packet; submission is analyst-initiated and before the deadline; the simulated issuer decides from the submitted
// packet's cited facts; acceptance posts the loss; every action is audited with codes only; outcomes become labels.
import { describe, it, expect, vi, beforeEach } from 'vitest';
const { dbRef } = vi.hoisted(() => ({ dbRef: { current: null } }));
vi.mock('../../../shared/common/database-factory.js', () => ({ getDbOps: () => dbRef.current }));
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';
import { normalizeDisputeEvent } from '../../../agents/core/payment-risk/dispute-event.js';
import { citedFactIds } from '../../../agents/core/payment-risk/representment.js';
import { isKnownReason } from '../disputes/reasons.js';
import { EvidenceBuilder } from '../disputes/evidence.js';
import { ACCEPT_REASONS } from '../disputes/dispute-service.js';
import { createSimulatedIssuerDecider, decisionRoll, winProbability } from '../simulator/issuer-decision.js';
import { disputeIdFor, evidenceIdFor } from '../disputes/ids.js';
import { disputeEvent } from './helpers/dispute-events.js';
import { seedCheckout, buildDisputeService, IDENTITY_RE } from './helpers/dispute-world.js';

const ANA = { reviewerId: 'ana' };
const D = disputeIdFor('PDR-TEST-000001');
let db, clock, service, audit;
const now = () => clock.t;
const at = (iso) => { clock.t = Date.parse(iso); };
const dispute = () => db.tables.get('pay_disputes').get(D).data;
const evidence = () => db.tables.get('pay_dispute_evidence').get(evidenceIdFor(D)).data;
const table = (t) => [...(db.tables.get(t)?.values() || [])].map(r => r.data);
beforeEach(async () => {
  db = fakeQueryDb();
  dbRef.current = db;
  clock = { t: Date.parse('2026-12-20T12:00:30.000Z') };
  audit = { record: vi.fn(async () => {}) };
  ({ service } = buildDisputeService({ db, clock: now, evidence: new EvidenceBuilder({ getDb: () => db }), decider: createSimulatedIssuerDecider(), audit }));
  await seedCheckout(db);
  await service.intake(normalizeDisputeEvent(disputeEvent(), { isKnownReason }).event);
});

describe('approve and submit, then the simulated issuer decides', () => {
  it('records the reviewer from the token, recomputes strength from the cited facts and labels the outcome', async () => {
    expect(await service.approvePacket({ disputeId: D, packetVersion: 1, reviewer: ANA })).toEqual({ packetVersion: 1, approvedBy: 'ana' });
    expect(table('cases')[0].status).toBe('IN_REVIEW');
    at('2026-12-20T12:02:00.000Z');
    const s = await service.submit({ disputeId: D, packetVersion: 1, reviewer: { reviewerId: 'bob' } });
    expect(s).toEqual({ state: 'submitted', decisionDueAt: '2026-12-20T12:07:00.000Z' });
    const sub = dispute().submission;
    expect(sub).toMatchObject({ reviewerId: 'bob', approvedBy: 'ana', packetVersion: 1, packetSource: 'manual', citedFactIds: citedFactIds(evidence().packet) });
    expect(sub.strength).toBe(evidence().manualStrength);
    at('2026-12-20T12:07:00.000Z');
    await service.sweep();
    const d = dispute();
    const expectWin = decisionRoll(D) < winProbability(sub.strength);
    expect(d.state).toBe(expectWin ? 'won' : 'lost');
    expect(d.outcome).toMatchObject({ decidedBy: 'simulated_issuer', strength: sub.strength, model: 'sim-issuer-decision-v1' });
    expect(d.label).toMatchObject({ outcome: d.state, decidedBy: 'simulated_issuer', fraudReason: true });
    expect(audit.record.mock.calls.map(c => c[0].type)).toEqual(['payments.dispute_packet_reviewed', 'payments.dispute_submitted']);
    expect(audit.record.mock.calls.map(c => c[0].actor)).toEqual(['ana', 'bob']);
    expect(JSON.stringify(audit.record.mock.calls)).not.toMatch(IDENTITY_RE);
  });
  it('the decision uses the SUBMITTED packet: citing nothing favorable gives strength 0', async () => {
    const amountOnly = { sections: [{ heading: 'Order', claims: [{ text: 'Order amount: $49.99.', cites: ['F12'] }] }] };
    expect(await service.editPacket({ disputeId: D, packetVersion: 1, sections: amountOnly.sections, reviewer: ANA })).toEqual({ packetVersion: 2 });
    await service.approvePacket({ disputeId: D, packetVersion: 2, reviewer: ANA });
    await service.submit({ disputeId: D, packetVersion: 2, reviewer: ANA });
    expect(dispute().submission).toMatchObject({ strength: 0, citedFactIds: ['F12'], packetSource: 'edit' });
  });
});

describe('guards', () => {
  it.each(['approvePacket', 'editPacket', 'declineDraft', 'submit', 'accept'])('forged reviewer: %s refuses a missing or malformed reviewer before any change', async (m) => {
    for (const reviewer of [undefined, null, {}, { reviewerId: '' }, { reviewerId: 'Admin Token' }, { id: 'ana' }]) {
      await expect(service[m]({ disputeId: D, packetVersion: 1, sections: [], reasonCode: 'confirmed_fraud', reviewer })).rejects.toMatchObject({ code: 'reviewer_required', status: 401 });
    }
    expect(dispute().state).toBe('evidence_due');
    expect(evidence().packet).toMatchObject({ version: 1, approvedBy: null });
    expect(audit.record).not.toHaveBeenCalled();
  });
  it('exact packet version; one approval; submit needs an approved packet; unknown dispute is 404', async () => {
    await expect(service.approvePacket({ disputeId: D, packetVersion: 2, reviewer: ANA })).rejects.toMatchObject({ code: 'packet_version_mismatch', status: 409 });
    await expect(service.submit({ disputeId: D, packetVersion: 1, reviewer: ANA })).rejects.toMatchObject({ code: 'packet_not_approved' });
    await service.approvePacket({ disputeId: D, packetVersion: 1, reviewer: ANA });
    await expect(service.approvePacket({ disputeId: D, packetVersion: 1, reviewer: ANA })).rejects.toMatchObject({ code: 'packet_already_approved' });
    await expect(service.approvePacket({ disputeId: 'PDS-' + 'a'.repeat(20), packetVersion: 1, reviewer: ANA })).rejects.toMatchObject({ code: 'dispute_not_found', status: 404 });
  });
  it('an edit must pass the same no-invented-facts check; an edit resets the approval', async () => {
    const invented = [{ heading: 'Delivery', claims: [{ text: 'Delivered with tracking to the cardholder.', cites: ['F12'] }] }];
    await expect(service.editPacket({ disputeId: D, packetVersion: 1, sections: invented, reviewer: ANA })).rejects.toMatchObject({ code: 'packet_check_failed', status: 422, codes: ['unsupported_delivery_claim'] });
    await expect(service.editPacket({ disputeId: D, packetVersion: 1, sections: [{ heading: 'Order', claims: [{ text: 'Trust us.', cites: [] }] }], reviewer: ANA })).rejects.toMatchObject({ codes: ['uncited_claim'] });
    await service.approvePacket({ disputeId: D, packetVersion: 1, reviewer: ANA });
    await service.editPacket({ disputeId: D, packetVersion: 1, sections: evidence().packet.sections.slice(0, 1), reviewer: ANA });
    expect(evidence().packet).toMatchObject({ version: 2, source: 'edit', approvedBy: null, editedBy: 'ana' });
    await expect(service.submit({ disputeId: D, packetVersion: 2, reviewer: ANA })).rejects.toMatchObject({ code: 'packet_not_approved' });
  });
  it('decline applies to a draft only and restores the manual packet as a new version', async () => {
    await expect(service.declineDraft({ disputeId: D, packetVersion: 1, reviewer: ANA })).rejects.toMatchObject({ code: 'not_a_draft' });
    const ev = evidence();
    await db.update('pay_dispute_evidence', 'evidence_id', ev.evidenceId, { ...ev, packet: { version: 2, source: 'draft', sections: [{ heading: 'Order', claims: [{ text: 'Order amount: $49.99.', cites: ['F12'] }] }], approvedBy: null } });
    expect(await service.declineDraft({ disputeId: D, packetVersion: 2, reviewer: ANA })).toEqual({ packetVersion: 3 });
    expect(evidence().packet).toMatchObject({ version: 3, source: 'manual', sections: ev.manualPacket.sections });
    expect(evidence().reviews.map(r => r.action)).toEqual(['decline']);
  });
  it('submission after the deadline is refused; the sweep then loses the dispute', async () => {
    await service.approvePacket({ disputeId: D, packetVersion: 1, reviewer: ANA });
    at('2026-12-20T12:20:00.000Z');
    await expect(service.submit({ disputeId: D, packetVersion: 1, reviewer: ANA })).rejects.toMatchObject({ code: 'deadline_passed' });
    await service.sweep();
    expect(dispute()).toMatchObject({ state: 'lost', outcome: { decidedBy: 'deadline_missed' } });
  });
});

describe('accept (decline to fight)', () => {
  it('posts the loss, writes LOSS_POSTED (no DISPUTE_LOST), labels accepted and audits the reason', async () => {
    expect(ACCEPT_REASONS).toEqual(['not_worth_contesting', 'confirmed_fraud', 'evidence_insufficient']);
    await expect(service.accept({ disputeId: D, reasonCode: 'because', reviewer: ANA })).rejects.toMatchObject({ code: 'invalid_reason', status: 400 });
    const r = await service.accept({ disputeId: D, reasonCode: 'confirmed_fraud', reviewer: ANA });
    expect(r).toMatchObject({ state: 'accepted', postingStatus: 'posted' });
    expect(dispute()).toMatchObject({ outcome: { decidedBy: 'analyst_accepted', reviewerId: 'ana', analystReason: 'confirmed_fraud' }, label: { outcome: 'accepted', decidedBy: 'analyst_accepted' } });
    expect(table('pay_losses')).toEqual([expect.objectContaining({ source: 'chargeback_accepted', basis: 'analyst', reviewerId: 'ana', analystReason: 'confirmed_fraud' })]);
    expect(table('risk_events').map(e => e.eventType)).toEqual(['LOSS_POSTED']);
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ type: 'payments.dispute_accepted', actor: 'ana', subject: { kind: 'dispute', id: D } }));
    await expect(service.accept({ disputeId: D, reasonCode: 'confirmed_fraud', reviewer: ANA })).rejects.toMatchObject({ code: 'invalid_transition' });
    expect(table('financial_ledger')).toHaveLength(4);
  });
  it('a submitted dispute can no longer be accepted', async () => {
    await service.approvePacket({ disputeId: D, packetVersion: 1, reviewer: ANA });
    await service.submit({ disputeId: D, packetVersion: 1, reviewer: ANA });
    await expect(service.accept({ disputeId: D, reasonCode: 'confirmed_fraud', reviewer: ANA })).rejects.toMatchObject({ code: 'invalid_transition' });
  });
});
```

`backend/services/payments/__tests__/issuer-decision.test.js`:

```js
// Plan P3 ruling 7: the simulated issuer decides from evidence strength plus a seeded roll, deterministically, for simulated
// disputes only, from the submitted packet's cited facts; it never reads ground truth.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { createSimulatedIssuerDecider, decisionRoll, winProbability, ISSUER_DECISION_MODEL } from '../simulator/issuer-decision.js';
import { FACT_KINDS } from '../../../agents/core/payment-risk/representment.js';
import { disputeIdFor } from '../disputes/ids.js';

const facts = (favorable) => FACT_KINDS.map((kind, i) => ({ id: `F${i + 1}`, kind, value: kind === 'three_ds' ? (favorable ? 'frictionless' : 'not_attempted') : kind === 'liability_shift' ? favorable : kind === 'cvv_result' || kind === 'avs_country' ? 'match' : favorable ? 5 : 0, available: kind !== 'delivery' }));
const all = FACT_KINDS.map((_, i) => `F${i + 1}`);
const dispute = (id, over = {}) => ({ disputeId: id, simulated: true, reasonCategory: 'fraud', submission: { citedFactIds: all }, ...over });

describe('simulated issuer decision', () => {
  it('is deterministic per dispute and bounded', () => {
    const id = disputeIdFor('PDR-X-000001');
    const d = createSimulatedIssuerDecider();
    expect(d.decide({ dispute: dispute(id), evidence: { facts: facts(true) } })).toEqual(d.decide({ dispute: dispute(id), evidence: { facts: facts(true) } }));
    expect(decisionRoll(id)).toBeGreaterThanOrEqual(0);
    expect(decisionRoll(id)).toBeLessThan(1);
    expect(winProbability(0)).toBe(0.05);
    expect(winProbability(1)).toBeCloseTo(0.9, 10);
    expect(winProbability(7)).toBe(0.9);
    expect(ISSUER_DECISION_MODEL.version).toBe('sim-issuer-decision-v1');
  });
  it('strong cited evidence wins far more often than weak (200 disputes each)', () => {
    const d = createSimulatedIssuerDecider();
    const rate = (favorable) => Array.from({ length: 200 }, (_, i) => d.decide({ dispute: dispute(disputeIdFor(`PDR-R-${i}`)), evidence: { facts: facts(favorable) } })).filter(x => x.outcome === 'won').length / 200;
    expect(rate(true)).toBeGreaterThan(0.75);
    expect(rate(false)).toBeLessThan(0.45);
  });
  it('only cited facts count; non-simulated, unsubmitted or evidence-less disputes get no decision', () => {
    const d = createSimulatedIssuerDecider();
    const id = disputeIdFor('PDR-X-000002');
    expect(d.decide({ dispute: dispute(id, { submission: { citedFactIds: [] } }), evidence: { facts: facts(true) } }).strength).toBe(0);
    expect(d.decide({ dispute: dispute(id, { simulated: false }), evidence: { facts: facts(true) } })).toBeNull();
    expect(d.decide({ dispute: dispute(id, { submission: null }), evidence: { facts: facts(true) } })).toBeNull();
    expect(d.decide({ dispute: dispute(id), evidence: null })).toBeNull();
  });
  it('never imports the ground-truth store (label wall)', () => {
    const src = readFileSync(new URL('../simulator/issuer-decision.js', import.meta.url), 'utf8');
    expect(src).not.toMatch(/ground-truth|pay_ground_truth|labels/);
  });
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npx vitest run backend/services/payments/__tests__/dispute-analyst.test.js backend/services/payments/__tests__/issuer-decision.test.js`
Expected: FAIL — `Cannot find module '../simulator/issuer-decision.js'`; `service.approvePacket is not a function`.

- [ ] **Step 3: Implement**

`backend/services/payments/simulator/issuer-decision.js`:

```js
// backend/services/payments/simulator/issuer-decision.js
/**
 * The SIMULATED issuer's representment decision (spec §7 "from evidence strength plus a seeded random factor"; plan P3
 * ruling 7). Injected by the gateway (server.js) like ATO-3's simulated identity verifier, so production modules never import
 * the simulator. Mechanism only: strength = the evidence weights of the favorable stored facts the SUBMITTED packet cites
 * (recomputed here; never a value the analyst sends), p(win) = min(max, base + slope x strength), roll = a uniform number
 * from sha256("issuer-decision:v1:" + disputeId); won iff roll < p(win). Simulated disputes only. Never reads ground truth.
 */
import { createHash } from 'crypto';
import { evidenceStrength } from '../../../agents/core/payment-risk/representment.js';
import { EVIDENCE_WEIGHTS } from '../disputes/evidence-config.js';

export const ISSUER_DECISION_MODEL = Object.freeze({ version: 'sim-issuer-decision-v1', base: 0.05, slope: 0.85, max: 0.9 });
export const decisionRoll = (disputeId) => parseInt(createHash('sha256').update(`issuer-decision:v1:${disputeId}`).digest('hex').slice(0, 12), 16) / 2 ** 48;
export const winProbability = (strength, m = ISSUER_DECISION_MODEL) => Math.min(m.max, m.base + m.slope * Math.max(0, Math.min(1, Number(strength) || 0)));

export function createSimulatedIssuerDecider({ model = ISSUER_DECISION_MODEL, weights = EVIDENCE_WEIGHTS } = {}) {
  return {
    model: model.version,
    decide({ dispute, evidence }) {
      if (dispute?.simulated !== true || !dispute.submission || !Array.isArray(evidence?.facts)) return null;
      const strength = evidenceStrength({ facts: evidence.facts, citedIds: new Set(dispute.submission.citedFactIds || []), category: dispute.reasonCategory, weights });
      const roll = decisionRoll(dispute.disputeId);
      return { outcome: roll < winProbability(strength, model) ? 'won' : 'lost', strength, roll: Math.round(roll * 1e4) / 1e4, model: model.version };
    }
  };
}
```

`backend/services/payments/disputes/dispute-service.js` — additions:
- imports: `import { REVIEWER_ID_RE } from '../../../agents/core/safety/governance/reviewer-store.js';`, `import { notifyAudit } from '../../../agents/core/safety/governance/notify.js';`, extend the representment import to `checkPacket, citedFactIds, evidenceStrength`, extend the disputes import with `instantPlusDays`, `import { EVIDENCE_WEIGHTS } from './evidence-config.js';`.
- after `OPEN_SCAN_STATES`: `export const ACCEPT_REASONS = Object.freeze(['not_worth_contesting', 'confirmed_fraud', 'evidence_insufficient']);`
- constructor option `weights = EVIDENCE_WEIGHTS` (stored as `this.weights`).
- methods (inside the class):

```js
  /** The reviewer id comes from the per-reviewer token (the route passes req.reviewer); anything else is refused. */
  _reviewer(reviewer) {
    const id = reviewer && typeof reviewer.reviewerId === 'string' && REVIEWER_ID_RE.test(reviewer.reviewerId) ? reviewer.reviewerId : null;
    if (!id) throw new DisputeError('reviewer_required', 401);
    return id;
  }
  async _forAction(disputeId) {
    const d = await this.disputes.get(disputeId);
    if (!d) throw new DisputeError('dispute_not_found', 404);
    return { d, ev: await this.evidenceStore.get(evidenceIdFor(disputeId)) };
  }
  _packetAction(d, ev, packetVersion) {
    if (d.state !== 'evidence_due') throw new DisputeError('invalid_state', 409);
    if (!ev) throw new DisputeError('evidence_missing', 409);
    if (ev.packet?.version !== packetVersion) throw new DisputeError('packet_version_mismatch', 409);
  }
  _checked(sections, facts) {
    const r = checkPacket({ sections }, facts);
    if (!r.ok) throw new DisputeError('packet_check_failed', 422, { codes: r.codes });
  }
  _audit(type, reviewerId, d, summary) {
    notifyAudit(this.getAudit(), { type, actor: reviewerId, subject: { kind: 'dispute', id: d.disputeId }, summary, refs: [d.disputeId, d.checkoutId] });
  }
  async _reviewed(d) {
    if (d.reviewedAt) return d;
    const row = { ...d, reviewedAt: this._nowIso() };
    await this.disputes.update(row);
    return this._syncCase(row);
  }

  async approvePacket({ disputeId, packetVersion, reviewer }) {
    const reviewerId = this._reviewer(reviewer);
    return this.withLock(disputeId, async () => {
      const { d, ev } = await this._forAction(disputeId);
      this._packetAction(d, ev, packetVersion);
      if (ev.packet.approvedBy) throw new DisputeError('packet_already_approved', 409);
      this._checked(ev.packet.sections, ev.facts);
      const now = this._nowIso();
      await this.evidenceStore.update({ ...ev, packet: { ...ev.packet, approvedBy: reviewerId, approvedAt: now }, reviews: [...(ev.reviews || []), { reviewerId, action: 'approve', packetVersion, at: now }] });
      await this._reviewed(d);
      this._audit('payments.dispute_packet_reviewed', reviewerId, d, { action: 'approve', packetVersion, source: ev.packet.source });
      return { packetVersion, approvedBy: reviewerId };
    });
  }

  async editPacket({ disputeId, packetVersion, sections, reviewer }) {
    const reviewerId = this._reviewer(reviewer);
    return this.withLock(disputeId, async () => {
      const { d, ev } = await this._forAction(disputeId);
      this._packetAction(d, ev, packetVersion);
      this._checked(sections, ev.facts);   // an edit passes the same check as a draft (ruling 6)
      const now = this._nowIso();
      const packet = { version: ev.packet.version + 1, source: 'edit', sections, approvedBy: null, approvedAt: null, editedBy: reviewerId, updatedAt: now };
      await this.evidenceStore.update({ ...ev, packet, reviews: [...(ev.reviews || []), { reviewerId, action: 'edit', packetVersion: packet.version, at: now }] });
      await this._reviewed(d);
      this._audit('payments.dispute_packet_reviewed', reviewerId, d, { action: 'edit', packetVersion: packet.version, source: 'edit' });
      return { packetVersion: packet.version };
    });
  }

  async declineDraft({ disputeId, packetVersion, reviewer }) {
    const reviewerId = this._reviewer(reviewer);
    return this.withLock(disputeId, async () => {
      const { d, ev } = await this._forAction(disputeId);
      this._packetAction(d, ev, packetVersion);
      if (ev.packet.source !== 'draft') throw new DisputeError('not_a_draft', 409);
      const now = this._nowIso();
      const packet = { version: ev.packet.version + 1, source: 'manual', sections: ev.manualPacket.sections, approvedBy: null, approvedAt: null, editedBy: null, updatedAt: now };
      await this.evidenceStore.update({ ...ev, packet, draft: { ...ev.draft, declinedBy: reviewerId, declinedAt: now }, reviews: [...(ev.reviews || []), { reviewerId, action: 'decline', packetVersion: packet.version, at: now }] });
      await this._reviewed(d);
      this._audit('payments.dispute_packet_reviewed', reviewerId, d, { action: 'decline', packetVersion: packet.version, source: 'manual' });
      return { packetVersion: packet.version };
    });
  }

  /** Analyst-initiated only (R2): an approved, passing packet of the exact version, before the deadline. */
  async submit({ disputeId, packetVersion, reviewer }) {
    const reviewerId = this._reviewer(reviewer);
    return this.withLock(disputeId, async () => {
      const { d, ev } = await this._forAction(disputeId);
      this._packetAction(d, ev, packetVersion);
      if (!ev.packet.approvedBy) throw new DisputeError('packet_not_approved', 409);
      const deadline = deadlineStatus({ state: d.state, nowMs: this.clock(), dueAt: d.dueAt, dayMs: d.dayMs, escalateDays: this.reasons.escalateDays });
      if (deadline === 'missed' || deadline === 'invalid') throw new DisputeError('deadline_passed', 409);
      this._checked(ev.packet.sections, ev.facts);
      const t = transition(d.state, 'submit', { actor: 'analyst' });
      if (!t.ok) throw new DisputeError(t.code, 409);
      const now = this._nowIso();
      const cited = citedFactIds(ev.packet);
      const submission = {
        reviewerId, at: now, packetVersion, packetSource: ev.packet.source, approvedBy: ev.packet.approvedBy, citedFactIds: cited,
        strength: evidenceStrength({ facts: ev.facts, citedIds: cited, category: d.reasonCategory, weights: this.weights }),
        decisionDueAt: instantPlusDays(now, this.reasons.decisionDays, d.dayMs)
      };
      const row = this._moved(d, t, 'analyst', { submission, reviewedAt: d.reviewedAt ?? now });
      await this.disputes.update(row);
      this.stats.submitted++;
      await this._followUps(row);
      this._audit('payments.dispute_submitted', reviewerId, d, { packetVersion, source: ev.packet.source, strength: submission.strength, citedFacts: cited.length });
      return { state: 'submitted', decisionDueAt: submission.decisionDueAt };
    });
  }

  /** Decline to fight (analyst-only): the chargeback amount moves from SUSPENSE to FRAUD_LOSS. */
  async accept({ disputeId, reasonCode, reviewer }) {
    const reviewerId = this._reviewer(reviewer);
    if (!ACCEPT_REASONS.includes(reasonCode)) throw new DisputeError('invalid_reason', 400);
    return this.withLock(disputeId, async () => {
      const d = await this.disputes.get(disputeId);
      if (!d) throw new DisputeError('dispute_not_found', 404);
      const now = this._nowIso();
      const row = await this._terminal(d, 'accept', { actor: 'analyst', outcome: { state: 'accepted', decidedBy: 'analyst_accepted', at: now, reviewerId, analystReason: reasonCode }, extra: { reviewedAt: d.reviewedAt ?? now } });
      this._audit('payments.dispute_accepted', reviewerId, d, { reason: reasonCode, amountUsd: d.amount, postingStatus: row.postings?.accepted?.status ?? null });
      return { state: row.state, postingStatus: row.postings?.accepted?.status ?? null, lossId: row.lossId ?? null };
    });
  }
```

Note: the five methods are `async`, so a refused reviewer or reason is a rejection; both are checked before the lock is taken (no read, no write, no audit).

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npx vitest run backend/services/payments/__tests__/dispute-analyst.test.js backend/services/payments/__tests__/issuer-decision.test.js backend/services/payments/__tests__/dispute-service.test.js backend/services/payments/__tests__/drafter-apply.test.js`
Expected: PASS.

- [ ] **Step 5: Run the full unit command and commit**

```bash
git add backend/services/payments/disputes/dispute-service.js backend/services/payments/simulator/issuer-decision.js backend/services/payments/__tests__/dispute-analyst.test.js backend/services/payments/__tests__/issuer-decision.test.js
git commit -m "feat(payments): analyst approve/edit/decline/submit/accept with token-resolved reviewers, seeded simulated issuer decision, outcome labels

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---
### Task 10: Kafka `payments.disputes` intake, failure-isolated boot (works without migration 028), `/status` components, gateway injection of the simulated issuer

**Implementer:** sonnet.

**Files:**
- Create: `backend/services/payments/disputes/dispute-ingestion.js`, `backend/services/payments/disputes/boot.js`
- Modify: `backend/services/payments/constants.js` (append `DISPUTES_GROUP`, `ATO_LOSS_SYNC_MS`), `backend/services/payments/boot.js:37-81,157-182` (disputes after prevention; stop), `backend/services/payments/status-view.js` (append `DISPUTES_STATUS_KEYS`, `DRAFTER_STATUS_KEYS`), `backend/services/payments/api.js:87-91` (two `/status` components), `backend/gateway/server.js:387,1228` (inject the decider), `.env.example` (after line 236)
- Test: `backend/services/payments/__tests__/dispute-ingestion.test.js`, `backend/services/payments/__tests__/disputes-boot.test.js` (create); `backend/services/payments/__tests__/boot.test.js:13` (`base()` stubs `loadDisputes`); `label-wall.test.js` (DETECTION_ENTRIES gain `disputes/dispute-ingestion.js`, `disputes/boot.js`)

**Interfaces:**
- Consumes: `normalizeDisputeEvent` (Task 2), `isKnownReason` (Task 2), `createSerialPollLoop` (`payment-risk/poll-loop.js`), `DISPUTES_TOPIC` (`constants.js:3`), every Task 4–9 class, `createRepresentmentDrafter` (Task 8), `isMissingDisputeTable` (Task 1), `componentStatus`, `whitelist` (`status-view.js`).
- Produces (`dispute-ingestion.js`): `class PaymentsDisputeIngestion { constructor({ service, groupId?, consumerId?, pollMs?, batch?, log? }); start({ streaming }); stop(); ingest(raw) → { status, code? }; status() }` (keys `consuming`, `consumerReady`, `pollBackoffMs`, `lastPollErrorCode`, `eventsReceived`, `eventsRejected`, `eventsRejectedBy`, `eventsFailed`, `lastEventAt`).
- Produces (`disputes/boot.js`): `startDisputes({ env, getDb, streaming, getSafetyRuntime?, createIssuerDecider?, createDrafter?, log?, clock? }) → { status, drafterStatus, component: { service, ingestion, losses, ledger, atoReader, drafter, status(), stop({ timeoutMs }) } }`.
- Produces (`boot.js`): `startPaymentsServices({ …, loadDisputes?, createIssuerDecider? })`; runtime keys `disputes`, `disputesStatus`, `drafterStatus`; reasons `disabled_by_env` (`PAYMENTS_DISPUTES=false`), `ingestion_off`, `migration_028_missing`, `db_probe_failed:<code>`, `config_invalid:<code>`, `start_failed:<code>`, `stopped`; logs `[payments] disputes on (Kafka payments.disputes, group payments-disputes; drafter on|off)` or `[payments] disputes OFF: <reason>`.
- Produces (`status-view.js`): `DISPUTES_STATUS_KEYS`, `DRAFTER_STATUS_KEYS`; open `/status` gains `disputes` and `drafter`.
- Produces (`constants.js`): `DISPUTES_GROUP = 'payments-disputes'`, `ATO_LOSS_SYNC_MS = 60000`.

- [ ] **Step 1: Write the failing tests**

`backend/services/payments/__tests__/dispute-ingestion.test.js`:

```js
// Plan P3 Task 10: the payments.disputes consumer validates strictly (code-only rejections, payload never logged), hands a
// normalized event to the service, retries a failed intake once, and polls one serial loop.
import { describe, it, expect, vi } from 'vitest';
import { PaymentsDisputeIngestion } from '../disputes/dispute-ingestion.js';
import { DISPUTES_GROUP } from '../constants.js';
import { disputeEvent } from './helpers/dispute-events.js';
import { withCheckDigit } from '../../../agents/core/payment-risk/__tests__/helpers/luhn.js';

const PAN = withCheckDigit('4' + '1'.repeat(14));   // built at runtime: no PAN literal in the file
const mk = (intake) => { const log = vi.fn(); return { ing: new PaymentsDisputeIngestion({ service: { intake }, log, pollMs: 5 }), log }; };

describe('PaymentsDisputeIngestion', () => {
  it('hands a valid event (object or JSON string) to the service and counts by outcome', async () => {
    const intake = vi.fn(async (e) => ({ status: 'opened', disputeId: 'PDS-x', e }));
    const { ing } = mk(intake);
    expect(await ing.ingest(disputeEvent())).toMatchObject({ status: 'opened' });
    expect(await ing.ingest(JSON.stringify(disputeEvent({ eventId: 'PDE-TEST-000002', disputeRef: 'PDR-TEST-000002' })))).toMatchObject({ status: 'opened' });
    expect(intake.mock.calls[0][0]).toMatchObject({ disputeRef: 'PDR-TEST-000001', amountCents: 4999, dayMs: 60000 });
    expect(ing.status()).toMatchObject({ eventsReceived: 2, eventsRejected: 0, eventsFailed: 0 });
    expect(DISPUTES_GROUP).toBe('payments-disputes');
  });
  it('rejects malformed events by code without calling the service or logging the payload', async () => {
    const intake = vi.fn();
    const { ing, log } = mk(intake);
    expect(await ing.ingest(disputeEvent({ reasonCode: '99.9' }))).toEqual({ status: 'rejected', code: 'reason_code' });
    expect(await ing.ingest(disputeEvent({ disputeRef: `PDR-${PAN}` }))).toEqual({ status: 'rejected', code: 'pan_like_value' });
    expect(await ing.ingest('{not json')).toEqual({ status: 'rejected', code: 'not_an_object' });
    expect(intake).not.toHaveBeenCalled();
    expect(ing.status().eventsRejectedBy).toEqual({ reason_code: 1, pan_like_value: 1, not_an_object: 1 });
    expect(JSON.stringify(log.mock.calls)).not.toContain(PAN);
    expect(JSON.stringify(log.mock.calls)).not.toMatch(/PDR-/);
  });
  it('retries a failed intake once, then counts the failure by code', async () => {
    const intake = vi.fn().mockRejectedValueOnce(Object.assign(new Error('x'), { code: 'ECONNRESET' })).mockResolvedValueOnce({ status: 'opened' });
    const { ing } = mk(intake);
    expect((await ing.ingest(disputeEvent())).status).toBe('opened');
    const always = vi.fn(async () => { throw Object.assign(new Error('boom PDR-TEST-000001'), { code: 'EDB' }); });
    const b = mk(always);
    expect(await b.ing.ingest(disputeEvent())).toEqual({ status: 'failed', code: 'EDB' });
    expect(always).toHaveBeenCalledTimes(2);
    expect(b.ing.status()).toMatchObject({ eventsFailed: 1 });
    expect(JSON.stringify(b.log.mock.calls)).not.toMatch(/PDR-|boom/);
  });
  it('consumes its own group on payments.disputes through one serial loop', async () => {
    const messages = [{ value: disputeEvent() }];
    const group = { addConsumer: vi.fn(), removeConsumer: vi.fn(), poll: vi.fn(async () => messages.splice(0)) };
    const streaming = { createConsumerGroup: vi.fn(() => group) };
    const intake = vi.fn(async () => ({ status: 'opened' }));
    const { ing } = mk(intake);
    await ing.start({ streaming });
    await vi.waitFor(() => expect(intake).toHaveBeenCalledTimes(1));
    expect(streaming.createConsumerGroup).toHaveBeenCalledWith('payments-disputes', 'payments.disputes');
    expect(ing.status().consuming).toBe(true);
    await ing.stop();
    expect(group.removeConsumer).toHaveBeenCalled();
  });
});
```

`backend/services/payments/__tests__/disputes-boot.test.js`:

```js
// Plan P3 Task 10: disputes start after ingestion and prevention, never stop them, report a code for every failure, boot
// without migration 028, and stop within the shared bound; the real startDisputes wires a full component.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { startPaymentsServices, stopPaymentsServices } from '../boot.js';
import { setPaymentsRuntime, getPaymentsRuntime } from '../runtime.js';
import { startDisputes } from '../disputes/boot.js';
import { DISPUTES_STATUS_KEYS, DRAFTER_STATUS_KEYS } from '../status-view.js';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';
import { TEST_KEY } from './helpers/events.js';

const fakeIngestion = () => ({ start: vi.fn(async () => {}), stop: vi.fn(async () => {}), status: () => ({ keyId: 'abcd1234' }), setPrevention: vi.fn() });
const fakePrevention = () => ({ start: vi.fn(), stop: vi.fn(async () => {}), status: () => ({}) });
const component = (over = {}) => ({ service: {}, drafter: null, status: () => ({ opened: 0 }), stop: vi.fn(async () => {}), ...over });
const opts = (over = {}) => ({
  env: { PAYMENTS_HASH_KEY: TEST_KEY }, getDb: () => ({ count: vi.fn(async () => 0) }), getStreaming: vi.fn(async () => ({ createConsumerGroup: vi.fn() })), getStreamingBackendType: () => 'kafka',
  createIngestion: vi.fn(() => fakeIngestion()), loadPrevention: async () => ({ createPaymentsPrevention: () => fakePrevention() }),
  loadDisputes: async () => ({ startDisputes: async () => ({ status: { enabled: true, reason: null }, drafterStatus: { enabled: false, reason: 'disabled_by_env' }, component: component() }) }),
  log: vi.fn(), ...over
});
beforeEach(() => setPaymentsRuntime(null));

describe('disputes boot', () => {
  it('starts after ingestion and prevention and logs the drafter state', async () => {
    const o = opts();
    const rt = await startPaymentsServices(o);
    expect(rt.disputesStatus).toEqual({ enabled: true, reason: null });
    expect(rt.drafterStatus).toEqual({ enabled: false, reason: 'disabled_by_env' });
    expect(rt.disputes).toBeTruthy();
    expect(o.log).toHaveBeenCalledWith('[payments] disputes on (Kafka payments.disputes, group payments-disputes; drafter off)');
  });
  it.each([
    [{ env: { PAYMENTS_HASH_KEY: TEST_KEY, PAYMENTS_DISPUTES: 'false' } }, 'disabled_by_env'],
    [{ getDb: () => ({ count: async (t) => { if (t === 'pay_disputes') throw Object.assign(new Error('relation "pay_disputes" does not exist'), { code: '42P01' }); return 0; } }) }, 'migration_028_missing'],
    [{ getDb: () => ({ count: async (t) => { if (t === 'financial_ledger') throw Object.assign(new Error('relation "financial_ledger" does not exist'), { code: '42P01' }); return 0; } }) }, 'migration_028_missing'],
    [{ getDb: () => ({ count: async (t) => { if (t === 'pay_losses') throw Object.assign(new Error('x'), { code: 'ECONNRESET' }); return 0; } }) }, 'db_probe_failed:ECONNRESET'],
    [{ loadDisputes: async () => { throw Object.assign(new Error('bad'), { code: 'reason_table_invalid' }); } }, 'config_invalid:reason_table_invalid'],
    [{ loadDisputes: async () => ({ startDisputes: async () => { throw Object.assign(new Error('x'), { code: 'KAFKA_DOWN' }); } }) }, 'start_failed:KAFKA_DOWN']
  ])('stays OFF with a code while ingestion and prevention stay on: %#', async (over, reason) => {
    const o = opts(over);
    const rt = await startPaymentsServices(o);
    expect(rt.ingestionStatus).toEqual({ enabled: true, reason: null });
    expect(rt.preventionStatus).toEqual({ enabled: true, reason: null });
    expect(rt.disputesStatus).toEqual({ enabled: false, reason });
    expect(rt.disputes).toBeNull();
    expect(o.log).toHaveBeenCalledWith(`[payments] disputes OFF: ${reason}`);
  });
  it('ingestion OFF -> disputes ingestion_off (nothing loaded)', async () => {
    const loadDisputes = vi.fn();
    const rt = await startPaymentsServices(opts({ env: { PAYMENTS_HASH_KEY: TEST_KEY, PAYMENTS_INGESTION: 'false' }, loadDisputes }));
    expect(rt.disputesStatus).toEqual({ enabled: false, reason: 'ingestion_off' });
    expect(loadDisputes).not.toHaveBeenCalled();
  });
  it('the decider factory reaches startDisputes; stop stops the component within the shared bound', async () => {
    const createIssuerDecider = vi.fn(() => ({ decide: () => null }));
    const comp = component();
    const startD = vi.fn(async () => ({ status: { enabled: true, reason: null }, drafterStatus: { enabled: false, reason: 'disabled_by_env' }, component: comp }));
    await startPaymentsServices(opts({ createIssuerDecider, loadDisputes: async () => ({ startDisputes: startD }) }));
    expect(startD.mock.calls[0][0].createIssuerDecider).toBe(createIssuerDecider);
    expect(await stopPaymentsServices({ log: vi.fn() })).toBe('stopped');
    expect(comp.stop).toHaveBeenCalledWith({ timeoutMs: 1000 });
    expect(getPaymentsRuntime().disputesStatus).toEqual({ enabled: false, reason: 'stopped' });
  });
  it('a hung disputes stop is bounded', async () => {
    await startPaymentsServices(opts({ loadDisputes: async () => ({ startDisputes: async () => ({ status: { enabled: true, reason: null }, drafterStatus: { enabled: false, reason: 'disabled_by_env' }, component: component({ stop: () => new Promise(() => {}) }) }) }) }));
    const log = vi.fn();
    expect(await stopPaymentsServices({ timeoutMs: 30, log })).toBe('timeout');
    expect(log).toHaveBeenCalledWith('[payments] disputes stop: stop_timeout');
  });
});

describe('startDisputes (real wiring, fakes for Kafka and the db)', () => {
  it('builds a full component; drafter off by default; every status key is whitelisted', async () => {
    const db = fakeQueryDb();
    const group = { addConsumer: vi.fn(), removeConsumer: vi.fn(), poll: vi.fn(async () => []) };
    const r = await startDisputes({ env: {}, getDb: () => db, streaming: { createConsumerGroup: () => group }, createIssuerDecider: () => ({ decide: () => null }), log: () => {} });
    expect(r.status).toEqual({ enabled: true, reason: null });
    expect(r.drafterStatus).toEqual({ enabled: false, reason: 'disabled_by_env' });
    expect(r.component.drafter).toBeNull();
    expect(r.component.service.decider).toBeTruthy();
    const keys = Object.keys(r.component.status());
    expect(keys.filter(k => !(k in DISPUTES_STATUS_KEYS))).toEqual([]);
    expect(Object.keys(DRAFTER_STATUS_KEYS)).toContain('chargedUsd');
    await r.component.stop({ timeoutMs: 1000 });
    expect(group.removeConsumer).toHaveBeenCalled();
  });
});
```

In `backend/services/payments/__tests__/boot.test.js` line 13, `base()` gains (so the P1/P2 boot tests stay hermetic):

```js
  loadDisputes: async () => ({ startDisputes: async () => ({ status: { enabled: false, reason: 'test_stub' }, drafterStatus: { enabled: false, reason: 'disabled_by_env' }, component: null }) }),
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npx vitest run backend/services/payments/__tests__/dispute-ingestion.test.js backend/services/payments/__tests__/disputes-boot.test.js`
Expected: FAIL — `Cannot find module '../disputes/dispute-ingestion.js'`, `'../disputes/boot.js'`.

- [ ] **Step 3: Implement**

`backend/services/payments/constants.js` — append:

```js
/** Plan P3 Task 10: the payments.disputes consumer group and the ATO funds_lost mirror interval. */
export const DISPUTES_GROUP = 'payments-disputes';   // KafkaJS group payments-disputes-payments-disputes
export const ATO_LOSS_SYNC_MS = 60000;
```

`backend/services/payments/disputes/dispute-ingestion.js`:

```js
// backend/services/payments/disputes/dispute-ingestion.js — Kafka payments.disputes -> DisputeService.intake (plan P3 Task 10).
// One serial poll loop (the domain-neutral createSerialPollLoop), its own consumer group. Strict validation first (the core
// normalizer: PAN guard, exact keys, known reason code); a rejection is counted by code and never logged with its payload.
// A failed intake is retried once (intake is idempotent per dispute reference), then counted by code. Never throws.
import { normalizeDisputeEvent } from '../../../agents/core/payment-risk/dispute-event.js';
import { createSerialPollLoop, DEFAULT_MAX_BACKOFF_MS } from '../../../agents/core/payment-risk/poll-loop.js';
import { DISPUTES_TOPIC, DISPUTES_GROUP, errorCode } from '../constants.js';
import { isKnownReason } from './reasons.js';

function parseValue(raw) {
  if (typeof raw !== 'string') return raw;
  try { return JSON.parse(raw); } catch { return null; }
}

export class PaymentsDisputeIngestion {
  constructor({ service, groupId = DISPUTES_GROUP, consumerId = `payments-disputes-${process.pid}`, pollMs = 500, batch = 50, log = (m) => console.warn(m) }) {
    Object.assign(this, { service, groupId, consumerId, pollMs, batch, log });
    this.group = null;
    this.loop = createSerialPollLoop({ tick: () => this._poll(), backoff: { maxMs: DEFAULT_MAX_BACKOFF_MS }, logPrefix: '[payments] disputes', log: (m) => this.log(m) });
    this.stats = { eventsReceived: 0, eventsRejected: 0, eventsRejectedBy: {}, eventsFailed: 0, lastEventAt: null, lastFailureCode: null };
  }

  async start({ streaming }) {
    await this.stop();
    if (!streaming?.createConsumerGroup) throw Object.assign(new Error('streaming engine unavailable'), { code: 'streaming_unavailable' });
    this.group = streaming.createConsumerGroup(this.groupId, DISPUTES_TOPIC);
    this.group?.addConsumer?.(this.consumerId);
    this.loop.start(this.pollMs);
  }

  async stop() {
    await this.loop.stop();
    const g = this.group;
    this.group = null;
    g?.removeConsumer?.(this.consumerId);
  }

  async _poll() {
    if (!this.group) return 0;
    const messages = (await this.group.poll(this.consumerId, this.batch)) || [];
    for (const m of messages) { try { await this.ingest(m?.value); } catch { this.stats.eventsFailed++; } }
    return messages.length;
  }

  async ingest(raw) {
    this.stats.eventsReceived++;
    const n = normalizeDisputeEvent(parseValue(raw), { isKnownReason });
    if (!n.ok) {
      this.stats.eventsRejected++;
      this.stats.eventsRejectedBy[n.reason] = (this.stats.eventsRejectedBy[n.reason] || 0) + 1;
      return { status: 'rejected', code: n.reason };
    }
    this.stats.lastEventAt = new Date().toISOString();
    for (let attempt = 0; attempt < 2; attempt++) {
      try { return await this.service.intake(n.event); } catch (err) {
        if (attempt === 1) {
          const code = errorCode(err);
          this.stats.eventsFailed++;
          this.stats.lastFailureCode = code;
          this.log(`[payments] dispute intake failed: ${code}`);
          return { status: 'failed', code };
        }
      }
    }
    return { status: 'failed', code: 'unreachable' };
  }

  status() {
    const { running, backoffMs, lastErrorCode } = this.loop.status();
    const consumerReady = Boolean(this.group) && ('_kafkaConsumer' in (this.group || {}) ? Boolean(this.group._kafkaConsumer) : true);
    return { consuming: Boolean(this.group && running && consumerReady), consumerReady, pollBackoffMs: backoffMs, lastPollErrorCode: lastErrorCode, ...this.stats, eventsRejectedBy: { ...this.stats.eventsRejectedBy } };
  }
}
```

`backend/services/payments/disputes/boot.js`:

```js
// backend/services/payments/disputes/boot.js — builds and starts the P3 component (plan P3 Task 10): ledger adapter, loss
// service, risk-event writer, evidence builder, the drafter (only when PAYMENTS_DISPUTE_DRAFTER is exactly 'true'), the
// dispute service with the INJECTED simulated issuer decider, the payments.disputes consumer, the deadline sweep and the
// read-only ATO funds_lost mirror (every ATO_LOSS_SYNC_MS). Called by services/payments/boot.js only after ingestion runs
// and migration 028 was probed; a throw here is reported by the caller as start_failed:<code> (what started is stopped).
import { errorCode, ATO_LOSS_SYNC_MS } from '../constants.js';
import { PaymentsLedger } from './ledger-adapter.js';
import { LossService } from './losses.js';
import { createDisputeRiskEventWriter } from './risk-events.js';
import { EvidenceBuilder } from './evidence.js';
import { DisputeService } from './dispute-service.js';
import { PaymentsDisputeIngestion } from './dispute-ingestion.js';
import { AtoLossReader } from './ato-loss-reader.js';
import { createRepresentmentDrafter } from './drafter.js';

const prefixed = (prefix, obj, keys) => Object.fromEntries(keys.filter(k => k in obj).map(k => [`${prefix}${k[0].toUpperCase()}${k.slice(1)}`, obj[k]]));

export async function startDisputes({ env = process.env, getDb, streaming, getSafetyRuntime = null, createIssuerDecider = null, createDrafter = createRepresentmentDrafter, log = console.log, clock = Date.now }) {
  const audit = () => { try { return (typeof getSafetyRuntime === 'function' ? getSafetyRuntime()?.audit : null) ?? null; } catch { return null; } };
  const ledger = new PaymentsLedger({ getDb, clock });
  const riskEvents = createDisputeRiskEventWriter({ getDb, clock, enabled: String(env.PAYMENTS_RISK_EVENTS ?? 'true').toLowerCase() !== 'false' });
  const losses = new LossService({ getDb, ledger, riskEvents, getAudit: audit, clock, log });
  let drafter = null;
  let drafterStatus = { enabled: false, reason: 'disabled_by_env' };
  if (env.PAYMENTS_DISPUTE_DRAFTER === 'true') {
    try { drafter = await createDrafter({ env, log, clock }); drafterStatus = { enabled: true, reason: null }; } catch (err) { drafterStatus = { enabled: false, reason: `start_failed:${errorCode(err)}` }; }
  }
  const decider = typeof createIssuerDecider === 'function' ? createIssuerDecider() : null;
  const service = new DisputeService({ getDb, ledger, losses, riskEvents, evidence: new EvidenceBuilder({ getDb, clock }), decider, drafter, getAudit: audit, clock, log });
  const ingestion = new PaymentsDisputeIngestion({ service, log });
  const atoReader = new AtoLossReader({ getDb, clock });
  let atoTimer = null;
  try {
    await ingestion.start({ streaming });
    service.start();
    atoTimer = setInterval(() => { atoReader.sync().catch(() => {}); }, ATO_LOSS_SYNC_MS);
    atoTimer.unref?.();
    atoReader.sync().catch(() => {});
  } catch (err) {
    clearInterval(atoTimer);
    await Promise.allSettled([ingestion.stop(), service.stop({ timeoutMs: 1000 }), drafter?.stop?.({ timeoutMs: 1000 })]);
    throw err;
  }
  const component = {
    service, ingestion, losses, ledger, atoReader, drafter,
    status: () => ({
      ...ingestion.status(), ...service.status(),
      ...prefixed('ledger', ledger.status(), ['posted', 'adopted', 'exists', 'imbalanced', 'refused', 'failed']),
      ...prefixed('loss', losses.status(), ['exists', 'refused', 'failed', 'riskEvents']), lossRows: losses.status().recorded,
      ...prefixed('ato', atoReader.status(), ['syncs', 'mirrored', 'removed', 'invalid', 'truncated', 'syncFailed']), lastAtoSyncAt: atoReader.status().lastSyncAt
    }),
    async stop({ timeoutMs = 1000 } = {}) {
      clearInterval(atoTimer);
      await ingestion.stop();
      await Promise.allSettled([service.stop({ timeoutMs }), drafter?.stop?.({ timeoutMs })]);
    }
  };
  return { status: { enabled: true, reason: null }, drafterStatus, component };
}
```

`backend/services/payments/boot.js`:
- import `isMissingDisputeTable` from `./tables.js` and `DISPUTES_TOPIC, DISPUTES_GROUP` from `./constants.js`.
- `start({ …, loadDisputes = () => import('./disputes/boot.js'), createIssuerDecider = null, … })`; the `runtime` literal gains `disputes: null, disputesStatus: { enabled: false, reason: 'not_started' }, drafterStatus: { enabled: false, reason: 'disabled_by_env' }`; declare `let streamingRef = null;` next to `prepared`, and set `streamingRef = streaming;` right after `const streaming = await getStreaming();` (line 50).
- after `await finishPrevention(runtime, prepared, { env, log });` add `await startDisputesComponent(runtime, { env, getDb, streaming: streamingRef, getSafetyRuntime, loadDisputes, createIssuerDecider, log });`
- new function (after `finishPrevention`):

```js
/** Plan P3 Task 10: disputes start after ingestion (and prevention), never stop either, and report a code for every failure. */
async function startDisputesComponent(runtime, { env, getDb, streaming, getSafetyRuntime, loadDisputes, createIssuerDecider, log }) {
  const off = (reason) => { runtime.disputes = null; runtime.disputesStatus = { enabled: false, reason }; log(`[payments] disputes OFF: ${reason}`); };
  if (!runtime.ingestion) { runtime.disputesStatus = { enabled: false, reason: 'ingestion_off' }; return; }
  if (String(env.PAYMENTS_DISPUTES ?? 'true').toLowerCase() === 'false') return off('disabled_by_env');
  try { for (const t of ['pay_disputes', 'pay_dispute_evidence', 'pay_losses', 'financial_ledger']) await getDb().count(t); } catch (err) { return off(isMissingDisputeTable(err) ? 'migration_028_missing' : `db_probe_failed:${errorCode(err)}`); }
  let mod;
  try {
    mod = await loadDisputes();
    if (typeof mod?.startDisputes !== 'function') throw Object.assign(new Error('disputes module has no startDisputes'), { code: 'disputes_module_invalid' });
  } catch (err) { return off(`config_invalid:${errorCode(err)}`); }
  try {
    const r = await mod.startDisputes({ env, getDb, streaming, getSafetyRuntime, createIssuerDecider, log });
    runtime.disputes = r.component ?? null;
    runtime.disputesStatus = r.status;
    runtime.drafterStatus = r.drafterStatus ?? runtime.drafterStatus;
    if (runtime.disputes) log(`[payments] disputes on (Kafka ${DISPUTES_TOPIC}, group ${DISPUTES_GROUP}; drafter ${runtime.drafterStatus.enabled ? 'on' : 'off'})`);
  } catch (err) { off(`start_failed:${errorCode(err)}`); }
}
```

- `stopPaymentsServices`: replace everything from `// Prevention after ingestion` (the comment line) to the `return r;` before `} finally {` with:

```js
    // Prevention, then disputes, after ingestion (no hook runs once the loop stopped), within the same bounded wait; a runtime
    // without them (P1 / P2 shape) behaves as before. After an ingestion stop timeout they are started but not awaited.
    const prevention = runtime.prevention;
    const disputes = runtime.disputes;
    if (runtime.preventionStatus || prevention) { runtime.prevention = null; runtime.preventionStatus = { enabled: false, reason: 'stopped' }; }
    if (disputes) { runtime.disputes = null; runtime.disputesStatus = { enabled: false, reason: 'stopped' }; }
    if (!prevention && !disputes) return r;
    let phase = 'prevention';
    const stopOne = (x, name) => (x ? Promise.resolve().then(() => x.stop({ timeoutMs: 1000 })).catch((err) => { log(`[payments] ${name} stop failed: ${errorCode(err)}`); }) : null);
    const stopping = Promise.resolve().then(() => stopOne(prevention, 'prevention')).then(() => { phase = 'disputes'; return stopOne(disputes, 'disputes'); }).then(() => 'stopped');
    if (r === 'timeout') return r;
    const p = await Promise.race([stopping, timeout]);
    if (p === 'timeout') { log(`[payments] ${prevention && phase === 'prevention' ? 'prevention' : 'disputes'} stop: stop_timeout`); return 'timeout'; }
    return r;
```

`backend/services/payments/status-view.js` — append:

```js
/** Plan P3 Task 10: the disputes component (consumer + service + ledger + losses + ATO mirror; counts, codes, instants). */
export const DISPUTES_STATUS_KEYS = Object.freeze({
  enabled: 'bool', reason: 'code', statusError: 'code', consuming: 'bool', consumerReady: 'bool', pollBackoffMs: 'count', lastPollErrorCode: 'code',
  eventsReceived: 'count', eventsRejected: 'count', eventsRejectedBy: 'counts', eventsFailed: 'count', lastEventAt: 'ts',
  received: 'count', opened: 'count', intakeReceived: 'count', duplicates: 'count', rejected: 'count', rejectedBy: 'counts', relinked: 'count',
  assembled: 'count', assembleFailed: 'count', escalated: 'count', deadlineMissed: 'count', decided: 'count', awaitingIssuer: 'count', submitted: 'count',
  won: 'count', lost: 'count', accepted: 'count', postingsPosted: 'count', postingsRefused: 'count', postingsImbalanced: 'count', attention: 'count',
  lossesRecorded: 'count', riskEvents: 'count', riskEventsCapped: 'count', labels: 'count', followUpFailed: 'count',
  sweeps: 'count', sweepFailed: 'count', sweepTruncated: 'count', lastSweepAt: 'ts', lastFailureCode: 'code',
  draftsQueued: 'count', draftsSkipped: 'count', draftsApplied: 'count', draftsStored: 'count', draftsLateDiscarded: 'count',
  ledgerPosted: 'count', ledgerAdopted: 'count', ledgerExists: 'count', ledgerImbalanced: 'count', ledgerRefused: 'count', ledgerFailed: 'count',
  lossRows: 'count', lossExists: 'count', lossRefused: 'count', lossFailed: 'count', lossRiskEvents: 'count',
  atoSyncs: 'count', atoMirrored: 'count', atoRemoved: 'count', atoInvalid: 'count', atoTruncated: 'count', atoSyncFailed: 'count', lastAtoSyncAt: 'ts'
});
/** The representment drafter: counts, codes, spend counters and its caps (numeric operational data, like the P2 reviewer). */
export const DRAFTER_STATUS_KEYS = Object.freeze({
  enabled: 'bool', reason: 'code', statusError: 'code', queued: 'count', inFlight: 'count', done: 'count', passed: 'count', rejected: 'count',
  failed: 'count', timeouts: 'count', skipped: 'count', skippedBy: 'counts', reservedUsd: 'count', chargedUsd: 'count', hourlyUsed: 'count', runsTracked: 'count', caps: 'counts'
});
```

`backend/services/payments/api.js` — import `DISPUTES_STATUS_KEYS, DRAFTER_STATUS_KEYS` from `./status-view.js`; the `/status` payload (lines 87-91) gains `disputes: componentStatus(rt?.disputesStatus, rt?.disputes ?? null, DISPUTES_STATUS_KEYS)` and `drafter: componentStatus(rt?.drafterStatus, rt?.disputes?.drafter ?? null, DRAFTER_STATUS_KEYS)`.

`backend/gateway/server.js`:
- after line 387: `import { createSimulatedIssuerDecider } from '../services/payments/simulator/issuer-decision.js';   // injected: production payments modules never import the simulator (label wall)`
- line 1228: `await startPaymentsServices({ getDb: getDbOps, getStreaming: getStreamingBackend, getStreamingBackendType, getSafetyRuntime, createIssuerDecider: createSimulatedIssuerDecider });` and extend the comment above it: `// P3: disputes (Kafka payments.disputes, deadline sweep, ledger postings, ATO funds_lost mirror; PAYMENTS_DISPUTES=false or migration 028 missing -> OFF). The representment drafter runs only with PAYMENTS_DISPUTE_DRAFTER=true.`

`.env.example` — after line 236:

```
# Payments P3 disputes & losses (Kafka payments.disputes; deadline sweep; ledger postings; read-only ATO funds_lost mirror).
# Needs migration 028. false = off.
PAYMENTS_DISPUTES=true
# Representment drafter (paid, real LLM through a private capped client; OFF unless exactly true). One structured call per
# dispute; every claim must cite a stored fact or the draft is rejected (kept with its codes); failure leaves the manual
# packet. Hard caps: per simulator run, per hour, daily dollars (Redis safety:spend:payments_drafter; $0.01 reserve per
# draft, reconciled against the PAYMENTS_DRAFTER cost entry 30 s later), $0.02 worst case per draft, 2 attempts per draft.
PAYMENTS_DISPUTE_DRAFTER=false
PAYMENTS_DRAFTER_DAILY_BUDGET_USD=0.25
PAYMENTS_DRAFTER_MAX_PER_HOUR=10
PAYMENTS_DRAFTER_MAX_PER_RUN=5
PAYMENTS_DRAFTER_CALLS_PER_MINUTE=6
```

`label-wall.test.js`: `DETECTION_ENTRIES` gains `'disputes/dispute-ingestion.js', 'disputes/boot.js'` (neither imports the simulator: the decider arrives as a factory argument).

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npx vitest run backend/services/payments/__tests__/dispute-ingestion.test.js backend/services/payments/__tests__/disputes-boot.test.js backend/services/payments/__tests__/boot.test.js backend/services/payments/__tests__/prevention-boot-isolation.test.js backend/services/payments/__tests__/api.test.js backend/services/payments/__tests__/api-prevention.test.js backend/services/payments/__tests__/label-wall.test.js && node --check backend/gateway/server.js`
Expected: PASS; `node --check` prints nothing.

- [ ] **Step 5: Run the full unit command and commit**

```bash
git add backend/services/payments/disputes/dispute-ingestion.js backend/services/payments/disputes/boot.js backend/services/payments/constants.js backend/services/payments/boot.js backend/services/payments/status-view.js backend/services/payments/api.js backend/gateway/server.js .env.example backend/services/payments/__tests__/dispute-ingestion.test.js backend/services/payments/__tests__/disputes-boot.test.js backend/services/payments/__tests__/boot.test.js backend/services/payments/__tests__/label-wall.test.js
git commit -m "feat(payments): payments.disputes intake, failure-isolated disputes boot, status components, injected simulated issuer

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---
### Task 11: Admin disputes and losses routes (admin token for reads; admin token + per-reviewer token for every money or packet action) and open counts on the Overview

**Implementer:** opus (privacy of routes, reviewer gate).

**Files:**
- Create: `backend/services/payments/disputes/views.js`, `backend/services/payments/disputes/overview.js`, `backend/services/payments/disputes/api.js`
- Modify: `backend/services/payments/api.js` (open `/overview` gains `disputes`), `backend/gateway/server.js:954` (mount the two routers before the risk router)
- Test: `backend/services/payments/__tests__/api-disputes.test.js` (create); `label-wall.test.js` (DETECTION_ENTRIES gain the three modules)

**Interfaces:**
- Consumes: `requireSafetyAdmin`, `requireSafetyAdminRead` (`admin-auth.js`), `requireReviewer` (`reviewer-auth.js:8`), the runtime component (Task 10: `component.service`, `component.losses`), `DisputeStore` / `LossStore`, `checkPacket`, `evidenceStrength`, `deadlineStatus`, `summarizeLosses` (Task 5), `REASONS`, `LOSS_SOURCES`, `DISPUTE_STATES`, `REASON_CATEGORIES`, `usdOf`.
- Produces (`views.js`): `disputeListView(d, { nowMs, escalateDays })`, `postingView(p)`, `disputeDetailView(d, ev, { nowMs, escalateDays, weights })`, `lossView(l)` — no buyer id, card, hash, address, BIN, IP or ATO seller id.
- Produces (`overview.js`): `DISPUTE_DISCLOSURES`, `summarizeDisputesOpen({ disputes, losses, nowMs, escalateDays, truncated }) → { total, byState, byCategory, deadline: { near, overdue }, outcomes, decidedBy, simulatedWinRate, attention, losses: { count, bySource }, truncated, disclosures }` (counts only).
- Produces (`api.js`): `createPaymentsDisputesRouter({ getRuntime, getReviewerStore, adminRead?, adminWrite?, now? })` — `GET /` (`hours`, `state`, `limit`, `offset`), `GET /:disputeId`, `POST /:disputeId/packet/approve|edit|decline`, `POST /:disputeId/submit` (body `{ packetVersion }` or `{ packetVersion, sections }`), `POST /:disputeId/accept` (body `{ reasonCode }`); `createPaymentsLossesRouter({ getRuntime, getReviewerStore, adminRead?, adminWrite?, now? })` — `GET /` (`hours`, `source`, `limit`, `offset`), `GET /summary` (`hours`), `POST /write-off`, `POST /refund` (body `{ checkoutId, amountUsd, reasonCode }`). Errors: 400 fixed messages / `invalid_request`, 401 (admin or reviewer; `reviewerRequired: true` for the latter), 404, 409, 422 (`codes` for a failed packet check), 503 `disputes_unavailable` / `migrationRequired`. Mounted at `/api/payments/risk/disputes` and `/api/payments/risk/losses` (CORS through `isPaymentsRiskPath`, `safety-cors.js:12`).

- [ ] **Step 1: Write the failing test** `backend/services/payments/__tests__/api-disputes.test.js`

```js
// Plan P3 Task 11 (R2, ruling 13): reads need the admin token and are masked; every packet or money action needs the admin
// token AND a per-reviewer token, and a reviewer named in the body is rejected; open /overview carries counts only.
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import express from 'express';
const { dbRef } = vi.hoisted(() => ({ dbRef: { current: null } }));
vi.mock('../../../shared/common/database-factory.js', () => ({ getDbOps: () => dbRef.current }));
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';
import { requireSafetyAdmin, requireSafetyAdminRead } from '../../trust-safety/api/admin-auth.js';
import { normalizeDisputeEvent } from '../../../agents/core/payment-risk/dispute-event.js';
import { isKnownReason } from '../disputes/reasons.js';
import { EvidenceBuilder } from '../disputes/evidence.js';
import { createSimulatedIssuerDecider } from '../simulator/issuer-decision.js';
import { createPaymentsDisputesRouter, createPaymentsLossesRouter } from '../disputes/api.js';
import { createPaymentsRiskRouter } from '../api.js';
import { disputeIdFor } from '../disputes/ids.js';
import { disputeEvent } from './helpers/dispute-events.js';
import { seedCheckout, buildDisputeService, IDENTITY_RE } from './helpers/dispute-world.js';

const ADMIN = 'disputes-admin-token';
const RTOKEN = 'reviewer-token-ana-0123456789abcdef';
const NOW = Date.parse('2026-12-20T12:00:30.000Z');
const D1 = disputeIdFor('PDR-TEST-000001');
const D2 = disputeIdFor('PDR-TEST-000002');
const LEAK = /BYR-|ctok_|cfp_|adr_|dvk_|ipk_|990001|4242|100\.72\.|SLR-VICTIM/;
let server, base, db, runtime;
beforeAll(async () => {
  db = fakeQueryDb();
  dbRef.current = db;
  const { service, ledger, losses } = buildDisputeService({ db, clock: () => NOW, evidence: new EvidenceBuilder({ getDb: () => db }), decider: createSimulatedIssuerDecider() });
  await seedCheckout(db);
  await seedCheckout(db, { checkoutId: 'CHK-TEST-000002', eventId: 'PCE-TEST-000002' });
  await seedCheckout(db, { checkoutId: 'CHK-TEST-000003', eventId: 'PCE-TEST-000003' });
  await service.intake(normalizeDisputeEvent(disputeEvent(), { isKnownReason }).event);
  await service.intake(normalizeDisputeEvent(disputeEvent({ eventId: 'PDE-TEST-000002', disputeRef: 'PDR-TEST-000002', checkoutId: 'CHK-TEST-000002' }), { isKnownReason }).event);
  await db.insert('pay_losses', 'loss_id', 'PLS-ato', { lossId: 'PLS-ato', source: 'ato_funds_lost', basis: 'ato_recovery', amountCents: 10000, ts: '2026-12-19T00:00:00.000Z', subjectKind: 'seller', subjectId: 'SLR-VICTIM', attribution: { reasonCategory: 'account_takeover', carrier: 'platform' }, runId: 'SIM-1', simulated: true });
  runtime = { disputesStatus: { enabled: true, reason: null }, disputes: { service, losses, ledger, drafter: null, status: () => service.status() }, ingestionStatus: { enabled: true, reason: null }, preventionStatus: { enabled: false, reason: 'disabled_by_env' }, reviewStatus: { enabled: false, reason: 'disabled_by_env' }, drafterStatus: { enabled: false, reason: 'disabled_by_env' } };
  const reviewers = { resolve: async (t) => (t === RTOKEN ? { reviewerId: 'ana', active: true } : null) };
  const opts = { getRuntime: () => runtime, getReviewerStore: () => reviewers, adminRead: requireSafetyAdminRead({ getToken: () => ADMIN }), adminWrite: requireSafetyAdmin({ getToken: () => ADMIN }), now: () => NOW };
  const app = express();
  app.use(express.json());
  app.use('/d', createPaymentsDisputesRouter(opts));
  app.use('/l', createPaymentsLossesRouter(opts));
  app.use('/p', createPaymentsRiskRouter({ getDb: () => db, getRuntime: () => runtime, adminRead: requireSafetyAdminRead({ getToken: () => ADMIN }), now: () => NOW }));
  app.use('/off', createPaymentsDisputesRouter({ ...opts, getRuntime: () => ({}) }));
  await new Promise(r => { server = app.listen(0, r); });
  base = `http://127.0.0.1:${server.address().port}`;
});
afterAll(() => server?.close());
const call = (method, path, { admin = false, reviewer = false, body } = {}) => fetch(`${base}${path}`, { method, headers: { 'content-type': 'application/json', ...(admin ? { 'x-safety-admin-token': ADMIN } : {}), ...(reviewer ? { 'x-safety-reviewer-token': RTOKEN } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) }).then(async r => ({ status: r.status, body: await r.json() }));

describe('admin reads', () => {
  it('list and detail need the admin token; they carry facts, packet and postings but no identity value', async () => {
    expect((await call('GET', '/d/')).status).toBe(401);
    const list = await call('GET', '/d/?hours=24', { admin: true });
    expect(list.status).toBe(200);
    expect(list.body.data.disputes.map(d => d.disputeId).sort()).toEqual([D1, D2].sort());
    expect(list.body.data.disputes[0]).toMatchObject({ state: 'evidence_due', reasonCategory: 'fraud', deadline: 'ok', network: 'visa' });
    const one = await call('GET', `/d/${D1}`, { admin: true });
    expect(one.body.data.evidence).toMatchObject({ packet: { version: 1, source: 'manual' }, packetCheck: [], draft: { status: 'skipped', reason: 'drafter_off' } });
    expect(one.body.data.postings.opened).toMatchObject({ status: 'posted', amountUsd: 49.99 });
    for (const r of [list, one]) expect(JSON.stringify(r.body)).not.toMatch(LEAK);
    expect((await call('GET', '/d/not-an-id', { admin: true })).status).toBe(400);
    expect((await call('GET', `/d/PDS-${'p'.repeat(20)}`, { admin: true })).status).toBe(404);
    expect((await call('GET', '/d/?state=nope', { admin: true })).status).toBe(400);
  });
});

describe('packet and money actions need both tokens; the reviewer comes from the token only', () => {
  it('approve: 401 without admin, 401 reviewerRequired without reviewer, 400 for a body reviewer, 200 with both', async () => {
    expect((await call('POST', `/d/${D1}/packet/approve`, { reviewer: true, body: { packetVersion: 1 } })).status).toBe(401);
    const noReviewer = await call('POST', `/d/${D1}/packet/approve`, { admin: true, body: { packetVersion: 1 } });
    expect(noReviewer.status).toBe(401);
    expect(noReviewer.body.reviewerRequired).toBe(true);
    expect((await call('POST', `/d/${D1}/packet/approve`, { admin: true, reviewer: true, body: { packetVersion: 1, reviewerId: 'mallory' } })).status).toBe(400);
    const ok = await call('POST', `/d/${D1}/packet/approve`, { admin: true, reviewer: true, body: { packetVersion: 1 } });
    expect(ok.body).toEqual({ success: true, data: { packetVersion: 1, approvedBy: 'ana' } });
  });
  it('an edit with an invented fact is 422 with the check codes; submit and accept answer the new state', async () => {
    const bad = await call('POST', `/d/${D2}/packet/edit`, { admin: true, reviewer: true, body: { packetVersion: 1, sections: [{ heading: 'Delivery', claims: [{ text: 'Delivered with tracking.', cites: ['F12'] }] }] } });
    expect(bad.status).toBe(422);
    expect(bad.body).toMatchObject({ error: 'packet_check_failed', codes: ['unsupported_delivery_claim'] });
    const sub = await call('POST', `/d/${D1}/submit`, { admin: true, reviewer: true, body: { packetVersion: 1 } });
    expect(sub.body.data).toMatchObject({ state: 'submitted' });
    const acc = await call('POST', `/d/${D2}/accept`, { admin: true, reviewer: true, body: { reasonCode: 'confirmed_fraud' } });
    expect(acc.body.data).toMatchObject({ state: 'accepted', postingStatus: 'posted' });
    expect((await call('POST', `/d/${D2}/accept`, { admin: true, reviewer: true, body: { reasonCode: 'confirmed_fraud' } })).status).toBe(409);
    expect((await call('POST', `/d/${D1}/packet/approve`, { admin: true, reviewer: true, body: { packetVersion: '1' } })).status).toBe(400);
  });
  it('write-off and refund: both tokens, strict body, analyst errors mapped', async () => {
    expect((await call('POST', '/l/write-off', { admin: true, body: { checkoutId: 'CHK-TEST-000003', amountUsd: 5, reasonCode: 'confirmed_fraud' } })).status).toBe(401);
    expect((await call('POST', '/l/write-off', { admin: true, reviewer: true, body: { checkoutId: 'CHK-TEST-000003', amountUsd: 5, reasonCode: 'confirmed_fraud', reviewerId: 'mallory' } })).status).toBe(400);
    const w = await call('POST', '/l/write-off', { admin: true, reviewer: true, body: { checkoutId: 'CHK-TEST-000003', amountUsd: 5, reasonCode: 'confirmed_fraud' } });
    expect(w.body.data).toMatchObject({ status: 'recorded', loss: { source: 'write_off', reviewerId: 'ana', amountUsd: 5 } });
    const over = await call('POST', '/l/refund', { admin: true, reviewer: true, body: { checkoutId: 'CHK-TEST-000003', amountUsd: 45, reasonCode: 'goodwill' } });
    expect(over.status).toBe(422);
    expect(over.body.error).toBe('over_checkout_amount');
    expect((await call('POST', '/l/refund', { admin: true, reviewer: true, body: { checkoutId: 'CHK-TEST-000001', amountUsd: 1, reasonCode: 'goodwill' } })).body.error).toBe('dispute_open');
  });
});

describe('losses reads and the open overview', () => {
  it('losses list and summary are admin-only, include the ATO mirror without the seller id, and disclose simulated decisions', async () => {
    expect((await call('GET', '/l/summary')).status).toBe(401);
    const s = await call('GET', '/l/summary?hours=720', { admin: true });
    expect(s.body.data.bySource.ato_funds_lost).toEqual({ count: 1, usd: 100 });
    expect(s.body.data.disclosures).toContain('issuer_decisions_simulated');
    expect(s.body.data.split).toHaveProperty('simulatedDecisionUsd');
    const l = await call('GET', '/l/?hours=720', { admin: true });
    expect(l.body.data.losses.find(x => x.source === 'ato_funds_lost')).toMatchObject({ subjectKind: 'seller' });
    expect(JSON.stringify(l.body)).not.toMatch(LEAK);
  });
  it('open /overview gains disputes counts only (no ids, no amounts); disputes OFF answers 503', async () => {
    const o = await call('GET', '/p/overview?hours=24');
    const d = o.body.data.disputes;
    expect(d).toMatchObject({ total: 2, byState: { evidence_due: 0, submitted: 1, accepted: 1 }, byCategory: { fraud: 2 }, outcomes: { won: 0, lost: 0, accepted: 1 } });
    expect(d.losses.bySource).toMatchObject({ chargeback_accepted: 1, write_off: 1 });
    expect(JSON.stringify(d)).not.toMatch(/PDS-|PLS-|CHK-|SLR-|PSIM-|Usd|usd|49\.99/);
    expect(d.disclosures).toContain('issuer_decisions_simulated');
    expect((await call('GET', '/off/', { admin: true })).status).toBe(503);
  });
  it('/status carries the disputes and drafter components through their whitelists', async () => {
    const s = await call('GET', '/p/status');
    expect(s.body.data.disputes).toMatchObject({ enabled: true, opened: 2, submitted: 1, accepted: 1 });
    expect(s.body.data.drafter).toEqual({ enabled: false, reason: 'disabled_by_env' });
    expect(JSON.stringify(s.body)).not.toMatch(LEAK);
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `npx vitest run backend/services/payments/__tests__/api-disputes.test.js`
Expected: FAIL — `Cannot find module '../disputes/api.js'`.

- [ ] **Step 3: Implement**

`backend/services/payments/disputes/views.js`:

```js
// backend/services/payments/disputes/views.js — admin views (plan P3 Task 11). Payments ids, codes, amounts, facts (already
// identity-free) and reviewer ids; never a buyer id, card token, fingerprint, last 4, BIN, address hash, device / IP key or
// the ATO victim's seller id (its kind only, with the ATO case reference).
import { deadlineStatus } from '../../../agents/core/payment-risk/disputes.js';
import { checkPacket, citedFactIds, evidenceStrength } from '../../../agents/core/payment-risk/representment.js';
import { usdOf } from '../../../agents/core/payment-risk/actions.js';
import { EVIDENCE_WEIGHTS } from './evidence-config.js';

export const disputeListView = (d, { nowMs, escalateDays }) => ({
  disputeId: d.disputeId, checkoutId: d.checkoutId, merchantId: d.merchantId ?? null, network: d.network, reasonCode: d.reasonCode, reasonCategory: d.reasonCategory,
  amount: d.amount, currency: d.currency, openedAt: d.openedAt, dueAt: d.dueAt, state: d.state,
  deadline: deadlineStatus({ state: d.state, nowMs, dueAt: d.dueAt, dayMs: d.dayMs, escalateDays }), escalated: Boolean(d.escalatedAt), caseId: d.caseId ?? null,
  outcome: d.outcome ? { state: d.outcome.state, decidedBy: d.outcome.decidedBy, at: d.outcome.at } : null,
  attention: d.attention ?? null, refused: d.refused ?? null, runId: d.runId ?? null, simulated: d.simulated === true
});

export const postingView = (p) => (p ? { status: p.status, amountUsd: usdOf(p.amountCents), code: p.code ?? null, entryId: p.entryId ?? null, at: p.at ?? null } : null);

export function disputeDetailView(d, ev, { nowMs, escalateDays, weights = EVIDENCE_WEIGHTS }) {
  return {
    ...disputeListView(d, { nowMs, escalateDays }),
    stateHistory: (d.stateHistory || []).map(h => ({ from: h.from, to: h.to, action: h.action, actor: h.actor, at: h.at })),
    escalatedAt: d.escalatedAt ?? null, reviewedAt: d.reviewedAt ?? null,
    submission: d.submission ? { reviewerId: d.submission.reviewerId ?? null, at: d.submission.at ?? null, packetVersion: d.submission.packetVersion ?? null, packetSource: d.submission.packetSource ?? null, approvedBy: d.submission.approvedBy ?? null, citedFactIds: [...(d.submission.citedFactIds || [])], strength: d.submission.strength ?? null, decisionDueAt: d.submission.decisionDueAt ?? null } : null,
    outcome: d.outcome ? { state: d.outcome.state, decidedBy: d.outcome.decidedBy, at: d.outcome.at, strength: d.outcome.strength ?? null, roll: d.outcome.roll ?? null, model: d.outcome.model ?? null, reviewerId: d.outcome.reviewerId ?? null, analystReason: d.outcome.analystReason ?? null } : null,
    label: d.label ?? null,
    postings: Object.fromEntries(['opened', 'won', 'lost', 'accepted'].map(k => [k, postingView(d.postings?.[k])])), lossId: d.lossId ?? null,
    evidence: ev ? {
      facts: ev.facts.map(f => ({ id: f.id, kind: f.kind, value: f.value, available: f.available === true })), manualStrength: ev.manualStrength,
      packet: { version: ev.packet.version, source: ev.packet.source, sections: ev.packet.sections, approvedBy: ev.packet.approvedBy ?? null, approvedAt: ev.packet.approvedAt ?? null, editedBy: ev.packet.editedBy ?? null, updatedAt: ev.packet.updatedAt ?? null },
      packetCheck: checkPacket({ sections: ev.packet.sections }, ev.facts).codes,
      packetStrength: evidenceStrength({ facts: ev.facts, citedIds: citedFactIds(ev.packet), category: d.reasonCategory, weights }),
      draft: { status: ev.draft?.status ?? null, reason: ev.draft?.reason ?? null, codes: [...(ev.draft?.codes || [])], output: ev.draft?.output ?? null, version: ev.draft?.version ?? null, applied: ev.draft?.applied === true, notAppliedReason: ev.draft?.notAppliedReason ?? null, costUsd: ev.draft?.costUsd ?? null, at: ev.draft?.at ?? null },
      reviews: (ev.reviews || []).map(r => ({ reviewerId: r.reviewerId, action: r.action, packetVersion: r.packetVersion, at: r.at }))
    } : null
  };
}

export const lossView = (l) => ({
  lossId: l.lossId, source: l.source, basis: l.basis, amountUsd: usdOf(l.amountCents), currency: l.currency ?? 'USD', ts: l.ts,
  checkoutId: l.checkoutId ?? null, disputeId: l.disputeId ?? null, merchantId: l.merchantId ?? null, analystReason: l.analystReason ?? null, reviewerId: l.reviewerId ?? null,
  attribution: { reasonCategory: l.attribution?.reasonCategory ?? null, band: l.attribution?.band ?? null, topFactor: l.attribution?.topFactor ?? null, carrier: l.attribution?.carrier ?? null },
  postingStatus: l.posting?.status ?? null, journalEntryIds: [...(l.journalEntryIds || [])], caseRef: l.caseRef ?? null, subjectKind: l.subjectKind ?? null,
  runId: l.runId ?? null, simulated: l.simulated === true
});
```

`backend/services/payments/disputes/overview.js`:

```js
// backend/services/payments/disputes/overview.js — the open /overview disputes block (plan P3 ruling 13): counts only (no id,
// no amount); outcomes decided by the simulated issuer are counted apart and disclosed.
import { DISPUTE_STATES, REASON_CATEGORIES, TERMINAL_STATES, deadlineStatus } from '../../../agents/core/payment-risk/disputes.js';
import { LOSS_SOURCES } from './losses.js';

export const DISPUTE_DISCLOSURES = Object.freeze(['simulated_runs', 'issuer_decisions_simulated']);
const zeros = (keys) => Object.fromEntries(keys.map(k => [k, 0]));

export function summarizeDisputesOpen({ disputes, losses, nowMs, escalateDays, truncated = false }) {
  const byState = zeros(DISPUTE_STATES);
  const byCategory = zeros(REASON_CATEGORIES);
  const outcomes = zeros(TERMINAL_STATES);
  const decidedBy = zeros(['simulated_issuer', 'deadline_missed', 'analyst_accepted']);
  const deadline = { near: 0, overdue: 0 };
  let attention = 0;
  let simWon = 0;
  let simLost = 0;
  for (const d of disputes) {
    if (d.state in byState) byState[d.state]++;
    if (d.reasonCategory in byCategory) byCategory[d.reasonCategory]++;
    if (d.state in outcomes) outcomes[d.state]++;
    if (d.outcome?.decidedBy in decidedBy) decidedBy[d.outcome.decidedBy]++;
    if (d.outcome?.decidedBy === 'simulated_issuer') { if (d.state === 'won') simWon++; else if (d.state === 'lost') simLost++; }
    const dl = deadlineStatus({ state: d.state, nowMs, dueAt: d.dueAt, dayMs: d.dayMs, escalateDays });
    if (dl === 'near') deadline.near++;
    if (dl === 'missed') deadline.overdue++;
    if (d.attention) attention++;
  }
  const bySource = zeros(LOSS_SOURCES);
  for (const l of losses) if (l.source in bySource) bySource[l.source]++;
  return {
    total: disputes.length, byState, byCategory, deadline, outcomes, decidedBy,
    simulatedWinRate: simWon + simLost > 0 ? Math.round((simWon / (simWon + simLost)) * 1e4) / 1e4 : null,
    attention, losses: { count: losses.length, bySource }, truncated: truncated === true, disclosures: DISPUTE_DISCLOSURES
  };
}
```

`backend/services/payments/disputes/api.js`:

```js
// backend/services/payments/disputes/api.js
/**
 * /api/payments/risk/disputes and /api/payments/risk/losses (spec §10 "Disputes queue and representment editor (admin)",
 * "Losses (admin)"; plan P3 R2, ruling 13). Reads need the admin read token and return masked views. Every packet action,
 * submission, acceptance, write-off and refund needs the admin token AND a per-reviewer token (requireReviewer -> req.reviewer,
 * the ATO-3 recovery pattern); bodies are strict (a reviewer named in the body is an unknown key: 400), so the acting
 * reviewer is always the token's. Service errors map to their codes; nothing here posts money itself. No WebSocket event.
 */
import express from 'express';
import { requireSafetyAdmin, requireSafetyAdminRead } from '../../trust-safety/api/admin-auth.js';
import { requireReviewer } from '../../trust-safety/api/reviewer-auth.js';
import { DISPUTE_STATES } from '../../../agents/core/payment-risk/disputes.js';
import { CHECKOUT_ID_RE, errorCode } from '../constants.js';
import { isMissingDisputeTable } from '../tables.js';
import { LOSS_SOURCES } from './losses.js';
import { REASONS } from './reasons.js';
import { DISPUTE_ID_RE, evidenceIdFor } from './ids.js';
import { disputeListView, disputeDetailView, lossView } from './views.js';
import { summarizeLosses } from './loss-summary.js';

const MAX_HOURS = 720;
const PAGE_MAX = 200;
const MAX_OFFSET = 10000;
const WINDOW_SCAN = 20000;
const safeCode = (err) => errorCode(err).replace(/[^A-Za-z0-9_:.-]/g, '_');
class BadRequest extends Error {}
const unavailable = () => Object.assign(new Error('disputes_unavailable'), { name: 'DisputeError', code: 'disputes_unavailable', status: 503 });

function intParam(q, name, dflt, min, max) {
  const v = q[name];
  if (v === undefined) return dflt;
  const n = typeof v === 'string' && /^\d{1,6}$/.test(v) ? Number(v) : NaN;
  if (!(n >= min && n <= max)) throw new BadRequest(`invalid ${name}: expected an integer ${min}..${max}`);
  return n;
}
function enumParam(q, name, allowed) {
  const v = q[name];
  if (v === undefined) return null;
  if (typeof v !== 'string' || !allowed.includes(v)) throw new BadRequest(`invalid ${name}: expected one of the documented values`);
  return v;
}
function strictBody(req, keys) {
  const b = req.body;
  if (!b || typeof b !== 'object' || Array.isArray(b) || Object.keys(b).some(k => !keys.includes(k))) throw new BadRequest('invalid_request');
  return b;
}
const packetVersionOf = (b) => { if (!Number.isInteger(b.packetVersion) || b.packetVersion < 1) throw new BadRequest('invalid packetVersion'); return b.packetVersion; };
const sinceOf = (hours, nowMs) => new Date(nowMs - hours * 3600e3).toISOString();

function fail(res, err) {
  if (err instanceof BadRequest) return res.status(400).json({ success: false, error: err.message });
  if (err?.name === 'DisputeError' || err?.name === 'LossError') {
    const status = err.status || 409;
    return res.status(status).json({ success: false, error: err.code, ...(Array.isArray(err.codes) ? { codes: err.codes } : {}), ...(status === 401 ? { reviewerRequired: true } : {}) });
  }
  if (isMissingDisputeTable(err)) return res.status(503).json({ success: false, error: 'Payments dispute tables missing: apply migration 028', migrationRequired: true });
  return res.status(500).json({ success: false, error: `payments_disputes_error:${safeCode(err)}` });
}

const componentOf = (getRuntime) => { const c = getRuntime?.()?.disputes ?? null; if (!c?.service || !c?.losses) throw unavailable(); return c; };

export function createPaymentsDisputesRouter({ getRuntime, getReviewerStore, adminRead = requireSafetyAdminRead(), adminWrite = requireSafetyAdmin(), now = Date.now }) {
  const router = express.Router();
  const write = [adminWrite, requireReviewer({ getStore: getReviewerStore })];
  const opts = () => ({ nowMs: now(), escalateDays: REASONS.escalateDays });

  router.get('/', adminRead, async (req, res) => {
    try {
      const hours = intParam(req.query, 'hours', 168, 1, MAX_HOURS);
      const state = enumParam(req.query, 'state', DISPUTE_STATES);
      const limit = intParam(req.query, 'limit', 50, 1, PAGE_MAX);
      const offset = intParam(req.query, 'offset', 0, 0, MAX_OFFSET);
      const { service } = componentOf(getRuntime);
      const w = await service.disputes.listWindow({ sinceIso: sinceOf(hours, now()), state, limit: offset + limit });
      res.json({ success: true, data: { hours, state, limit, offset, truncated: w.truncated, disputes: w.disputes.slice(offset, offset + limit).map(d => disputeListView(d, opts())) } });
    } catch (err) { fail(res, err); }
  });

  router.get('/:disputeId', adminRead, async (req, res) => {
    try {
      if (!DISPUTE_ID_RE.test(req.params.disputeId)) throw new BadRequest('invalid disputeId');
      const { service } = componentOf(getRuntime);
      const d = await service.disputes.get(req.params.disputeId);
      if (!d) return res.status(404).json({ success: false, error: 'dispute_not_found' });
      const ev = await service.evidenceStore.get(evidenceIdFor(d.disputeId));
      res.json({ success: true, data: disputeDetailView(d, ev, opts()) });
    } catch (err) { fail(res, err); }
  });

  const action = (path, keys, run) => router.post(path, ...write, async (req, res) => {
    try {
      if (!DISPUTE_ID_RE.test(req.params.disputeId)) throw new BadRequest('invalid disputeId');
      const body = strictBody(req, keys);
      const { service } = componentOf(getRuntime);
      res.json({ success: true, data: await run(service, req.params.disputeId, body, req.reviewer) });
    } catch (err) { fail(res, err); }
  });
  action('/:disputeId/packet/approve', ['packetVersion'], (s, disputeId, b, reviewer) => s.approvePacket({ disputeId, packetVersion: packetVersionOf(b), reviewer }));
  action('/:disputeId/packet/edit', ['packetVersion', 'sections'], (s, disputeId, b, reviewer) => s.editPacket({ disputeId, packetVersion: packetVersionOf(b), sections: b.sections, reviewer }));
  action('/:disputeId/packet/decline', ['packetVersion'], (s, disputeId, b, reviewer) => s.declineDraft({ disputeId, packetVersion: packetVersionOf(b), reviewer }));
  action('/:disputeId/submit', ['packetVersion'], (s, disputeId, b, reviewer) => s.submit({ disputeId, packetVersion: packetVersionOf(b), reviewer }));
  action('/:disputeId/accept', ['reasonCode'], (s, disputeId, b, reviewer) => s.accept({ disputeId, reasonCode: b.reasonCode, reviewer }));
  return router;
}

export function createPaymentsLossesRouter({ getRuntime, getReviewerStore, adminRead = requireSafetyAdminRead(), adminWrite = requireSafetyAdmin(), now = Date.now }) {
  const router = express.Router();
  const write = [adminWrite, requireReviewer({ getStore: getReviewerStore })];

  router.get('/', adminRead, async (req, res) => {
    try {
      const hours = intParam(req.query, 'hours', 720, 1, MAX_HOURS);
      const source = enumParam(req.query, 'source', LOSS_SOURCES);
      const limit = intParam(req.query, 'limit', 50, 1, PAGE_MAX);
      const offset = intParam(req.query, 'offset', 0, 0, MAX_OFFSET);
      const { losses } = componentOf(getRuntime);
      const w = await losses.losses.listWindow({ sinceIso: sinceOf(hours, now()), source, limit: offset + limit });
      res.json({ success: true, data: { hours, source, limit, offset, truncated: w.truncated, losses: w.losses.slice(offset, offset + limit).map(lossView) } });
    } catch (err) { fail(res, err); }
  });

  router.get('/summary', adminRead, async (req, res) => {
    try {
      const hours = intParam(req.query, 'hours', 720, 1, MAX_HOURS);
      const { losses, service } = componentOf(getRuntime);
      const since = sinceOf(hours, now());
      const [l, d] = await Promise.all([losses.losses.listWindow({ sinceIso: since, limit: WINDOW_SCAN }), service.disputes.listWindow({ sinceIso: since, limit: WINDOW_SCAN })]);
      res.json({ success: true, data: { hours, since, ...summarizeLosses({ losses: l.losses, disputes: d.disputes, truncated: l.truncated || d.truncated }) } });
    } catch (err) { fail(res, err); }
  });

  const analyst = (path, method) => router.post(path, ...write, async (req, res) => {
    try {
      const b = strictBody(req, ['checkoutId', 'amountUsd', 'reasonCode']);
      if (typeof b.checkoutId !== 'string' || !CHECKOUT_ID_RE.test(b.checkoutId)) throw new BadRequest('invalid checkoutId');
      const { losses } = componentOf(getRuntime);
      res.json({ success: true, data: await losses[method]({ checkoutId: b.checkoutId, amountUsd: b.amountUsd, reasonCode: b.reasonCode, reviewer: req.reviewer }) });
    } catch (err) { fail(res, err); }
  });
  analyst('/write-off', 'writeOff');
  analyst('/refund', 'refund');
  return router;
}
```

`backend/services/payments/api.js` — imports `DisputeStore, LossStore` (`./disputes/stores.js`), `summarizeDisputesOpen` (`./disputes/overview.js`), `REASONS` (`./disputes/reasons.js`), `isMissingDisputeTable` (`./tables.js`); inside the cached `/overview` function, after the prevention block:

```js
        let disputes = null;
        let disputesMigrationRequired = false;
        try {
          const [dw, lw] = await Promise.all([new DisputeStore({ getDb }).listWindow({ sinceIso: since, limit: WINDOW_SCAN }), new LossStore({ getDb }).listWindow({ sinceIso: since, limit: WINDOW_SCAN })]);
          disputes = summarizeDisputesOpen({ disputes: dw.disputes, losses: lw.losses, nowMs: now(), escalateDays: REASONS.escalateDays, truncated: dw.truncated || lw.truncated });
        } catch (err) {
          disputesMigrationRequired = isMissingDisputeTable(err);   // any other error: disputes null, never a 500
        }
```

and the returned object gains `disputes, ...(disputesMigrationRequired ? { disputesMigrationRequired: true } : {})`.

`backend/gateway/server.js` — import after line 383: `import { createPaymentsDisputesRouter, createPaymentsLossesRouter } from '../services/payments/disputes/api.js';`; before line 954 (mounted first so their admin gates apply):

```js
// Payments P3: disputes queue + representment actions and losses (admin read token; every action also needs a per-reviewer token).
app.use('/api/payments/risk/disputes', createPaymentsDisputesRouter({ getRuntime: getPaymentsRuntime, getReviewerStore: () => governanceFor(getSafetyRuntime())?.reviewers ?? null }));
app.use('/api/payments/risk/losses', createPaymentsLossesRouter({ getRuntime: getPaymentsRuntime, getReviewerStore: () => governanceFor(getSafetyRuntime())?.reviewers ?? null }));
```

`label-wall.test.js`: `DETECTION_ENTRIES` gains `'disputes/views.js', 'disputes/overview.js', 'disputes/api.js'`.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npx vitest run backend/services/payments/__tests__/api-disputes.test.js backend/services/payments/__tests__/api.test.js backend/services/payments/__tests__/api-prevention.test.js backend/services/payments/__tests__/overview.test.js backend/gateway/__tests__/safety-cors.test.js backend/services/payments/__tests__/label-wall.test.js && node --check backend/gateway/server.js`
Expected: PASS.

- [ ] **Step 5: Run the full unit command and commit**

```bash
git add backend/services/payments/disputes/views.js backend/services/payments/disputes/overview.js backend/services/payments/disputes/api.js backend/services/payments/api.js backend/gateway/server.js backend/services/payments/__tests__/api-disputes.test.js backend/services/payments/__tests__/label-wall.test.js
git commit -m "feat(payments): admin disputes and losses routes (reviewer token on every action), open dispute counts on the Overview

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---
### Task 12: UI — Disputes queue and representment editor, Losses page, disputes card on the Overview

**Implementer:** sonnet.

**Files:**
- Create: `src/components/payments/disputes/disputesFormat.js`, `src/components/payments/disputes/ReviewerBar.jsx`, `src/components/payments/disputes/DisputesQueue.jsx`, `src/components/payments/disputes/DisputeDetail.jsx`, `src/components/payments/disputes/PacketEditor.jsx`, `src/components/payments/disputes/LossesSummaryCard.jsx`, `src/components/payments/disputes/LossesTable.jsx`, `src/components/payments/disputes/LossActionForm.jsx`, `src/components/payments/disputes/DisputesOverviewCard.jsx`, `src/pages/payments/Disputes.jsx`, `src/pages/payments/Losses.jsx`
- Modify: `src/App.jsx:18,236` (two routes), `src/components/Layout.jsx:151` (two sidebar entries), `src/pages/payments/PaymentsOverview.jsx` (the disputes card; subtitle), `src/components/trust-safety/governance/govApi.js:14-23,42` (`GovError` carries `codes`, additive)
- Test: `backend/services/payments/__tests__/ui-disputes-format.test.js` (create)

**Interfaces:**
- Consumes: `paymentsRequest`, `hasAdminToken` (`src/components/payments/paymentsApi.js`), `reviewerHeaders`, `loadReviewerToken`, `saveReviewerToken` (`src/components/trust-safety/adminToken.js:16-20`), `fmtUsd`, `fmtTime`, `errorText` (`paymentsFormat.js`), `maskToken` (`src/components/ato/atoFormat.js`, imported unchanged); routes of Task 11 (`/disputes…`, `/losses…` under `/api/payments/risk`) and the open `/overview` `disputes` block.
- Produces (`disputesFormat.js`, pure): `STATE_CLASS`, `STATE_LABELS`, `DEADLINE_CLASS`, `DECIDED_BY_LABELS`, `SOURCE_LABELS`, `BASIS_LABELS`, `ACCEPT_REASON_LABELS`, `LOSS_REASON_LABELS`, `DRAFT_STATUS_TEXT`, `DISCLOSURE_TEXT`, `query(params) → string`, `deadlineText({ deadline, dueAt }) → string`, `parseCites(text) → string[]`, `toEditable(packet)`, `fromEditable(rows)`, `factValueText(fact)`, `strengthText(n)`, `amountUsdOk(v) → boolean`, `actionErrorText(e) → string`.
- Produces (`govApi.js`): `GovError.codes` (array or undefined) from the response body's `codes`.

- [ ] **Step 1: Write the failing test** `backend/services/payments/__tests__/ui-disputes-format.test.js`

```js
// Plan P3 Task 12: pure UI helpers for the Disputes and Losses pages; static checks on the new files (no raw HTML, no
// browser dialogs, the reviewer token only through the shared helper, the simulated-decision disclosure shown).
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { STATE_CLASS, STATE_LABELS, query, deadlineText, parseCites, toEditable, fromEditable, factValueText, strengthText, amountUsdOk, actionErrorText, DISCLOSURE_TEXT, SOURCE_LABELS } from '../../../../src/components/payments/disputes/disputesFormat.js';

const read = (rel) => readFileSync(new URL(`../../../../src/${rel}`, import.meta.url), 'utf8');
const FILES = ['components/payments/disputes/ReviewerBar.jsx', 'components/payments/disputes/DisputesQueue.jsx', 'components/payments/disputes/DisputeDetail.jsx', 'components/payments/disputes/PacketEditor.jsx', 'components/payments/disputes/LossesSummaryCard.jsx', 'components/payments/disputes/LossesTable.jsx', 'components/payments/disputes/LossActionForm.jsx', 'components/payments/disputes/DisputesOverviewCard.jsx', 'pages/payments/Disputes.jsx', 'pages/payments/Losses.jsx'];

describe('disputes UI helpers', () => {
  it('labels and colours every state; builds queries without empty or "all" values', () => {
    expect(Object.keys(STATE_CLASS)).toEqual(['received', 'opened', 'evidence_due', 'submitted', 'won', 'lost', 'accepted']);
    expect(Object.keys(STATE_LABELS)).toEqual(Object.keys(STATE_CLASS));
    expect(query({ hours: 24, state: 'all', limit: 50, source: null })).toBe('?hours=24&limit=50');
    expect(query({})).toBe('');
    expect(Object.keys(SOURCE_LABELS)).toEqual(['chargeback_lost', 'chargeback_accepted', 'write_off', 'refund', 'ato_funds_lost']);
  });
  it('deadline, facts, strength and amounts', () => {
    expect(deadlineText({ deadline: 'near', dueAt: '2026-12-20T12:20:00.000Z' })).toBe('deadline near · due 2026-12-20 12:20 UTC');
    expect(deadlineText({ deadline: 'none', dueAt: '2026-12-20T12:20:00.000Z' })).toBe('—');
    expect(factValueText({ value: true, available: true })).toBe('yes');
    expect(factValueText({ value: 'unavailable', available: false })).toBe('not available');
    expect(factValueText({ value: 49.99, available: true })).toBe('49.99');
    expect(strengthText(0.8462)).toBe('85%');
    expect(strengthText(null)).toBe('—');
    expect([amountUsdOk('20'), amountUsdOk('20.5'), amountUsdOk('0'), amountUsdOk('-1'), amountUsdOk('1.005'), amountUsdOk('x')]).toEqual([true, true, false, false, false, false]);
  });
  it('round-trips a packet through the editor rows; cites are parsed strictly', () => {
    const packet = { sections: [{ heading: 'Order', claims: [{ text: 'Order amount: $49.99.', cites: ['F12'] }, { text: 'Order date: 2026-12-10.', cites: ['F12', 'F13'] }] }] };
    const rows = toEditable(packet);
    expect(rows[0].claims[1].cites).toBe('F12, F13');
    expect(fromEditable(rows)).toEqual(packet);
    expect(parseCites(' f1, F2 F2;F3 x9 F100')).toEqual(['F1', 'F2', 'F3']);
  });
  it('action errors explain a missing reviewer token and list check codes', () => {
    expect(actionErrorText({ reviewerRequired: true })).toMatch(/reviewer token/);
    expect(actionErrorText({ message: 'packet_check_failed', codes: ['uncited_claim', 'invented_number'] })).toBe('packet_check_failed: uncited_claim, invented_number');
    expect(actionErrorText({ message: 'deadline_passed' })).toBe('deadline_passed');
    expect(DISCLOSURE_TEXT.issuer_decisions_simulated).toMatch(/simulated issuer/);
  });
});

describe('static checks on the pages', () => {
  it.each(FILES)('%s: React children only, no browser dialogs, no page padding wrapper, no raw token header', (f) => {
    const src = read(f);
    expect(src).not.toMatch(/dangerouslySetInnerHTML|window\.confirm|\balert\(|\bprompt\(|\bconfirm\(/);
    expect(src).not.toMatch(/X-Safety-Reviewer-Token|x-safety-reviewer-token/);
    expect(src).not.toMatch(/buyerId|cardToken|fingerprint|targetRef/);
  });
  it('pages are wired: routes, sidebar, overview card, disclosure on the Losses and Disputes pages', () => {
    expect(read('App.jsx')).toMatch(/path="\/payments\/disputes" element={<Disputes \/>}/);
    expect(read('App.jsx')).toMatch(/path="\/payments\/losses" element={<Losses \/>}/);
    expect(read('components/Layout.jsx')).toMatch(/Payment Disputes', href: '\/payments\/disputes'/);
    expect(read('pages/payments/PaymentsOverview.jsx')).toMatch(/DisputesOverviewCard/);
    for (const f of ['components/payments/disputes/LossesSummaryCard.jsx', 'components/payments/disputes/DisputeDetail.jsx', 'components/payments/disputes/DisputesOverviewCard.jsx']) expect(read(f)).toMatch(/DISCLOSURE_TEXT/);
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `npx vitest run backend/services/payments/__tests__/ui-disputes-format.test.js`
Expected: FAIL — `Cannot find module '…/disputesFormat.js'`.

- [ ] **Step 3: Implement**

`src/components/trust-safety/governance/govApi.js` (additive): the `GovError` constructor options gain `codes = undefined` and set `this.codes = Array.isArray(codes) ? codes : undefined`; in `requestJson` the thrown error passes `codes: res?.codes`.

`src/components/payments/disputes/disputesFormat.js`:

```js
// src/components/payments/disputes/disputesFormat.js — pure helpers for the Disputes and Losses pages (tested from the backend suite).
export const STATE_CLASS = {
  received: 'bg-gray-700/60 text-gray-300', opened: 'bg-sky-500/15 text-sky-300', evidence_due: 'bg-amber-500/15 text-amber-300',
  submitted: 'bg-indigo-500/20 text-indigo-200', won: 'bg-emerald-500/15 text-emerald-300', lost: 'bg-red-500/15 text-red-300', accepted: 'bg-fuchsia-500/20 text-fuchsia-200'
}
export const STATE_LABELS = { received: 'received', opened: 'opened', evidence_due: 'evidence due', submitted: 'submitted', won: 'won', lost: 'lost', accepted: 'accepted' }
export const DEADLINE_CLASS = { ok: 'text-gray-400', near: 'text-amber-300', missed: 'text-red-300', none: 'text-gray-500', invalid: 'text-red-300' }
export const DECIDED_BY_LABELS = { simulated_issuer: 'simulated issuer', deadline_missed: 'deadline missed', analyst_accepted: 'accepted by an analyst' }
export const SOURCE_LABELS = { chargeback_lost: 'Chargeback lost', chargeback_accepted: 'Chargeback accepted', write_off: 'Write-off', refund: 'Refund', ato_funds_lost: 'ATO funds lost' }
export const BASIS_LABELS = { simulated_issuer: 'Simulated issuer decision', deadline_missed: 'Deadline missed', analyst: 'Analyst', ato_recovery: 'ATO recovery' }
export const ACCEPT_REASON_LABELS = { not_worth_contesting: 'Not worth contesting', confirmed_fraud: 'Confirmed fraud', evidence_insufficient: 'Evidence insufficient' }
export const LOSS_REASON_LABELS = { confirmed_fraud: 'Confirmed fraud', unrecoverable: 'Unrecoverable', goodwill: 'Goodwill' }
export const DRAFT_STATUS_TEXT = { not_requested: 'not requested', queued: 'queued', pending: 'drafting', passed: 'passed the cited-field check', rejected: 'rejected by the cited-field check', failed: 'failed (manual packet stands)', timeout: 'timed out (manual packet stands)', skipped: 'skipped (manual packet stands)' }
export const DISCLOSURE_TEXT = {
  simulated_runs: 'All disputes and losses here come from simulated runs.',
  issuer_decisions_simulated: 'Won / lost outcomes are decided by a simulated issuer (evidence strength plus a seeded random factor), not by a card network.',
  ato_funds_lost_mirrored_read_only: 'ATO funds lost are mirrored read-only from ATO account recovery.',
  attribution_observable_only: 'Attribution uses what was observable at checkout (reason, band, top factor, liability), never simulator truth.'
}

export const query = (params) => {
  const q = Object.entries(params).filter(([, v]) => v !== null && v !== undefined && v !== '' && v !== 'all').map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
  return q.length ? `?${q.join('&')}` : ''
}
export function deadlineText({ deadline, dueAt }) {
  if (!deadline || deadline === 'none' || typeof dueAt !== 'string') return '—'
  return `deadline ${deadline} · due ${dueAt.slice(0, 16).replace('T', ' ')} UTC`
}
export const parseCites = (text) => [...new Set(String(text ?? '').split(/[\s,;]+/).map(s => s.trim().toUpperCase()).filter(s => /^F\d{1,2}$/.test(s)))]
export const toEditable = (packet) => (packet?.sections || []).map(s => ({ heading: s.heading, claims: (s.claims || []).map(c => ({ text: c.text, cites: (c.cites || []).join(', ') })) }))
export const fromEditable = (rows) => rows.map(s => ({ heading: s.heading.trim(), claims: s.claims.map(c => ({ text: c.text.trim(), cites: parseCites(c.cites) })) }))
export const factValueText = (f) => (f?.available !== true ? 'not available' : typeof f.value === 'boolean' ? (f.value ? 'yes' : 'no') : String(f.value))
export const strengthText = (s) => (Number.isFinite(s) ? `${Math.round(s * 100)}%` : '—')
export function amountUsdOk(v) {
  const n = Number(v)
  return String(v).trim() !== '' && Number.isFinite(n) && n > 0 && Math.abs(Math.round(n * 100) - n * 100) < 1e-6
}
export function actionErrorText(e) {
  if (e?.reviewerRequired) return 'A reviewer token is required: save yours in the bar above.'
  if (Array.isArray(e?.codes) && e.codes.length) return `${e.message}: ${e.codes.join(', ')}`
  return e?.message || 'Request failed'
}
```

`src/components/payments/disputes/ReviewerBar.jsx`:

```jsx
// Reviewer identity for dispute and loss actions (phase e pattern): saved once in this browser, shown masked, sent only as a header.
import { useState } from 'react'
import { KeyRound } from 'lucide-react'
import { loadReviewerToken, saveReviewerToken } from '../../trust-safety/adminToken'
import { maskToken } from '../../ato/atoFormat'

export default function ReviewerBar() {
  const [token, setToken] = useState(loadReviewerToken())
  const [draft, setDraft] = useState('')
  const save = () => { const v = draft.trim(); if (!v) return; saveReviewerToken(v); setToken(v); setDraft('') }
  const clear = () => { saveReviewerToken(''); setToken(''); setDraft('') }
  return (
    <section className="flex flex-wrap items-center gap-3 rounded-xl border border-gray-800 bg-gray-900/60 p-3 text-xs text-gray-300">
      <KeyRound className="h-4 w-4 text-amber-300" />
      {token ? <span>Your reviewer token <span className="font-mono text-gray-100">{maskToken(token)}</span></span> : <span className="text-gray-500">No reviewer token saved: approving, editing, submitting, accepting, writing off and refunding each need one (issued by <span className="font-mono">npm run safety:reviewers</span>).</span>}
      <input aria-label="Reviewer token" type="password" autoComplete="off" value={draft} onChange={e => setDraft(e.target.value)} placeholder="Reviewer token" className="rounded-lg border border-gray-700 bg-gray-950 px-3 py-1 text-gray-100" />
      <button type="button" onClick={save} className="rounded-lg bg-indigo-600 px-3 py-1 font-medium text-white hover:bg-indigo-500">Save</button>
      {token && <button type="button" onClick={clear} className="rounded-lg border border-gray-700 px-3 py-1 hover:bg-gray-800">Clear</button>}
    </section>
  )
}
```

`src/components/payments/disputes/DisputesQueue.jsx`:

```jsx
// Disputes queue (spec §10, P3): admin token; newest first; state, deadline, reason and amount. No buyer or card data exists here.
import { useEffect, useState } from 'react'
import { Scale } from 'lucide-react'
import { paymentsRequest } from '../paymentsApi'
import { errorText, fmtUsd } from '../paymentsFormat'
import { STATE_CLASS, STATE_LABELS, DEADLINE_CLASS, deadlineText, query } from './disputesFormat'

const STATES = ['all', 'evidence_due', 'opened', 'received', 'submitted', 'won', 'lost', 'accepted']
const WINDOWS = [[24, '24 h'], [168, '7 d'], [720, '30 d']]

export default function DisputesQueue({ selected, onSelect, refresh }) {
  const [hours, setHours] = useState(168)
  const [state, setState] = useState('all')
  const [data, setData] = useState(null)
  const [error, setError] = useState(null)
  useEffect(() => {
    let live = true
    paymentsRequest(`/disputes${query({ hours, state, limit: 200 })}`, { admin: true }).then(d => { if (live) { setData(d); setError(null) } }).catch(e => { if (live) setError(errorText(e)) })
    return () => { live = false }
  }, [hours, state, refresh])
  return (
    <section className="rounded-xl border border-gray-800 bg-gray-900/60 p-4">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <h2 className="flex items-center gap-2 text-sm font-semibold uppercase tracking-wide text-gray-400"><Scale className="h-4 w-4" />Disputes</h2>
        <div className="flex flex-wrap gap-1">
          {WINDOWS.map(([h, label]) => <button key={h} type="button" onClick={() => setHours(h)} className={`rounded-md px-2 py-1 text-xs ${hours === h ? 'bg-indigo-500/30 text-white' : 'text-gray-400 hover:text-white'}`}>{label}</button>)}
          <select aria-label="State" value={state} onChange={e => setState(e.target.value)} className="rounded-md border border-gray-700 bg-gray-950 px-2 py-1 text-xs text-gray-200">
            {STATES.map(s => <option key={s} value={s}>{s === 'all' ? 'all states' : STATE_LABELS[s]}</option>)}
          </select>
        </div>
      </div>
      {error && <p className="text-xs text-red-300">{error}</p>}
      {data && data.disputes.length === 0 && <p className="text-sm text-gray-500">No disputes in this window.</p>}
      {data?.truncated && <p className="mb-2 text-xs text-amber-300">Showing the newest disputes only (window truncated).</p>}
      <ul className="divide-y divide-gray-800">
        {(data?.disputes || []).map(d => (
          <li key={d.disputeId}>
            <button type="button" onClick={() => onSelect(d.disputeId)} className={`w-full rounded-md px-2 py-2 text-left text-xs ${selected === d.disputeId ? 'bg-indigo-500/10' : 'hover:bg-gray-800/50'}`}>
              <div className="flex flex-wrap items-center gap-2">
                <span className={`rounded px-1.5 py-0.5 ${STATE_CLASS[d.state] ?? 'text-gray-300'}`}>{STATE_LABELS[d.state] ?? d.state}</span>
                <span className="text-gray-300">{d.reasonCategory.replace(/_/g, ' ')}</span>
                <span className="text-gray-500">{d.network} {d.reasonCode}</span>
                <span className="ml-auto font-medium text-gray-100">{fmtUsd(d.amount)}</span>
              </div>
              <div className={`mt-1 ${DEADLINE_CLASS[d.deadline] ?? 'text-gray-500'}`}>{deadlineText(d)}{d.escalated ? ' · escalated' : ''}{d.attention ? ` · needs attention (${d.attention})` : ''}</div>
            </button>
          </li>
        ))}
      </ul>
    </section>
  )
}
```

`src/components/payments/disputes/PacketEditor.jsx`:

```jsx
// Representment packet editor (spec §10): sections of claims; every claim must cite available fact ids (the server re-runs the
// cited-field check and answers with its codes). React children only.
import { useState } from 'react'
import { Plus, Trash2, Save, X } from 'lucide-react'
import { toEditable, fromEditable } from './disputesFormat'

export default function PacketEditor({ packet, facts, busy, onSave, onCancel }) {
  const [rows, setRows] = useState(() => toEditable(packet))
  const update = (fn) => setRows(r => fn(r.map(s => ({ ...s, claims: s.claims.map(c => ({ ...c })) }))))
  const available = (facts || []).filter(f => f.available)
  return (
    <div className="space-y-3 rounded-lg border border-indigo-800/60 bg-gray-950/60 p-3">
      <p className="text-xs text-gray-400">Cite facts by id (comma separated). Available: {available.map(f => `${f.id} ${f.kind.replace(/_/g, ' ')}`).join(' · ') || 'none'}.</p>
      {rows.map((s, si) => (
        <div key={si} className="space-y-2 rounded-md border border-gray-800 p-2">
          <div className="flex items-center gap-2">
            <input aria-label="Section heading" value={s.heading} onChange={e => update(r => { r[si].heading = e.target.value; return r })} className="flex-1 rounded border border-gray-700 bg-gray-950 px-2 py-1 text-xs text-gray-100" />
            <button type="button" aria-label="Remove section" onClick={() => update(r => r.filter((_, i) => i !== si))} className="text-gray-500 hover:text-red-300"><Trash2 className="h-4 w-4" /></button>
          </div>
          {s.claims.map((c, ci) => (
            <div key={ci} className="flex flex-wrap items-start gap-2">
              <textarea aria-label="Claim" value={c.text} onChange={e => update(r => { r[si].claims[ci].text = e.target.value; return r })} rows={2} className="min-w-[16rem] flex-1 rounded border border-gray-700 bg-gray-950 px-2 py-1 text-xs text-gray-100" />
              <input aria-label="Cited facts" value={c.cites} onChange={e => update(r => { r[si].claims[ci].cites = e.target.value; return r })} placeholder="F1, F3" className="w-28 rounded border border-gray-700 bg-gray-950 px-2 py-1 font-mono text-xs text-gray-100" />
              <button type="button" aria-label="Remove claim" onClick={() => update(r => { r[si].claims = r[si].claims.filter((_, j) => j !== ci); return r })} className="text-gray-500 hover:text-red-300"><Trash2 className="h-4 w-4" /></button>
            </div>
          ))}
          <button type="button" onClick={() => update(r => { r[si].claims.push({ text: '', cites: '' }); return r })} className="flex items-center gap-1 text-xs text-indigo-300 hover:text-indigo-200"><Plus className="h-3 w-3" />Claim</button>
        </div>
      ))}
      <div className="flex flex-wrap gap-2">
        <button type="button" onClick={() => update(r => [...r, { heading: 'Section', claims: [{ text: '', cites: '' }] }])} className="flex items-center gap-1 rounded-md border border-gray-700 px-2 py-1 text-xs text-gray-300 hover:bg-gray-800"><Plus className="h-3 w-3" />Section</button>
        <button type="button" disabled={busy} onClick={() => onSave(fromEditable(rows))} className="flex items-center gap-1 rounded-md bg-indigo-600 px-3 py-1 text-xs font-medium text-white hover:bg-indigo-500 disabled:opacity-50"><Save className="h-3 w-3" />Save as a new version</button>
        <button type="button" onClick={onCancel} className="flex items-center gap-1 rounded-md border border-gray-700 px-3 py-1 text-xs text-gray-300 hover:bg-gray-800"><X className="h-3 w-3" />Cancel</button>
      </div>
    </div>
  )
}
```

`src/components/payments/disputes/DisputeDetail.jsx`:

```jsx
// One dispute (spec §10 representment editor): facts, the current packet with its check result and strength, the draft as
// produced (with its codes), reviews, postings, outcome. Every action sends the admin token and the reviewer token; money
// moves (submit, accept) ask for an in-page confirmation. Nothing here is automatic.
import { useEffect, useState } from 'react'
import { FileCheck2, Send, Ban, Pencil, CheckCircle2, AlertTriangle, Undo2 } from 'lucide-react'
import { paymentsRequest } from '../paymentsApi'
import { reviewerHeaders } from '../../trust-safety/adminToken'
import { errorText, fmtUsd } from '../paymentsFormat'
import { STATE_CLASS, STATE_LABELS, DECIDED_BY_LABELS, ACCEPT_REASON_LABELS, DRAFT_STATUS_TEXT, DISCLOSURE_TEXT, factValueText, strengthText, deadlineText, actionErrorText } from './disputesFormat'
import PacketEditor from './PacketEditor'

const Packet = ({ packet }) => (
  <div className="space-y-2">
    {(packet?.sections || []).map((s, i) => (
      <div key={i}>
        <p className="text-xs font-semibold text-gray-300">{s.heading}</p>
        <ul className="ml-4 list-disc text-xs text-gray-300">{(s.claims || []).map((c, j) => <li key={j}>{c.text} <span className="font-mono text-gray-500">[{(c.cites || []).join(', ')}]</span></li>)}</ul>
      </div>
    ))}
  </div>
)

export default function DisputeDetail({ disputeId, onChanged }) {
  const [d, setD] = useState(null)
  const [error, setError] = useState(null)
  const [busy, setBusy] = useState(false)
  const [editing, setEditing] = useState(false)
  const [confirming, setConfirming] = useState(null)
  const [reason, setReason] = useState('not_worth_contesting')
  const [tick, setTick] = useState(0)
  useEffect(() => {
    let live = true
    setD(null)
    paymentsRequest(`/disputes/${encodeURIComponent(disputeId)}`, { admin: true }).then(x => { if (live) { setD(x); setError(null) } }).catch(e => { if (live) setError(errorText(e)) })
    return () => { live = false }
  }, [disputeId, tick])
  const act = async (path, body) => {
    setBusy(true)
    try {
      await paymentsRequest(`/disputes/${encodeURIComponent(disputeId)}/${path}`, { method: 'POST', admin: true, headers: reviewerHeaders(), body })
      setError(null); setEditing(false); setConfirming(null); setTick(n => n + 1); onChanged?.()
    } catch (e) { setError(actionErrorText(e)) } finally { setBusy(false) }
  }
  if (!d) return <section className="rounded-xl border border-gray-800 bg-gray-900/60 p-4 text-sm text-gray-500">{error || 'Loading…'}</section>
  const ev = d.evidence
  const p = ev?.packet
  const open = d.state === 'opened' || d.state === 'evidence_due'
  const btn = 'flex items-center gap-1 rounded-md px-3 py-1 text-xs font-medium disabled:opacity-50'
  return (
    <section className="space-y-4 rounded-xl border border-gray-800 bg-gray-900/60 p-4">
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <span className={`rounded px-1.5 py-0.5 ${STATE_CLASS[d.state] ?? ''}`}>{STATE_LABELS[d.state] ?? d.state}</span>
        <span className="font-mono text-gray-400">{d.disputeId}</span>
        <span className="text-gray-300">{d.reasonCategory.replace(/_/g, ' ')} · {d.network} {d.reasonCode}</span>
        <span className="font-medium text-gray-100">{fmtUsd(d.amount)}</span>
        <span className="text-gray-400">{deadlineText(d)}</span>
        {d.caseId && <span className="font-mono text-gray-500">{d.caseId}</span>}
      </div>
      {d.attention && <p className="flex items-center gap-1 text-xs text-amber-300"><AlertTriangle className="h-4 w-4" />Needs attention: {d.attention}</p>}
      {error && <p className="text-xs text-red-300">{error}</p>}
      {ev && (
        <div className="grid gap-4 lg:grid-cols-2">
          <div>
            <h3 className="mb-1 text-xs font-semibold uppercase tracking-wide text-gray-400">Stored facts</h3>
            <table className="w-full text-left text-xs"><tbody>{ev.facts.map(f => <tr key={f.id} className={f.available ? 'text-gray-300' : 'text-gray-600'}><td className="py-0.5 pr-2 font-mono">{f.id}</td><td className="pr-2">{f.kind.replace(/_/g, ' ')}</td><td>{factValueText(f)}</td></tr>)}</tbody></table>
          </div>
          <div className="space-y-2">
            <h3 className="text-xs font-semibold uppercase tracking-wide text-gray-400">Packet v{p.version} ({p.source}) · strength {strengthText(ev.packetStrength)}</h3>
            {editing ? <PacketEditor packet={p} facts={ev.facts} busy={busy} onSave={(sections) => act('packet/edit', { packetVersion: p.version, sections })} onCancel={() => setEditing(false)} /> : <Packet packet={p} />}
            <p className={`text-xs ${ev.packetCheck.length ? 'text-red-300' : 'text-emerald-300'}`}>{ev.packetCheck.length ? `Check: ${ev.packetCheck.join(', ')}` : 'Every claim cites an available stored fact.'}{p.approvedBy ? ` · approved by ${p.approvedBy}` : ''}</p>
            <div className="rounded-md border border-gray-800 p-2 text-xs text-gray-400">
              <p>Draft: {DRAFT_STATUS_TEXT[ev.draft.status] ?? ev.draft.status}{ev.draft.reason ? ` (${ev.draft.reason})` : ''}{ev.draft.codes.length ? ` · codes ${ev.draft.codes.join(', ')}` : ''}{ev.draft.applied ? ' · applied as the packet' : ev.draft.notAppliedReason ? ` · not applied (${ev.draft.notAppliedReason})` : ''}</p>
              {ev.draft.output && !ev.draft.applied && <div className="mt-2 opacity-80"><Packet packet={ev.draft.output} /></div>}
            </div>
          </div>
        </div>
      )}
      {d.state === 'evidence_due' && p && !editing && (
        <div className="flex flex-wrap gap-2">
          {!p.approvedBy && <button type="button" disabled={busy || ev.packetCheck.length > 0} onClick={() => act('packet/approve', { packetVersion: p.version })} className={`${btn} bg-emerald-700 text-white hover:bg-emerald-600`}><CheckCircle2 className="h-3 w-3" />Approve v{p.version}</button>}
          <button type="button" disabled={busy} onClick={() => setEditing(true)} className={`${btn} border border-gray-700 text-gray-200 hover:bg-gray-800`}><Pencil className="h-3 w-3" />Edit</button>
          {p.source === 'draft' && <button type="button" disabled={busy} onClick={() => act('packet/decline', { packetVersion: p.version })} className={`${btn} border border-gray-700 text-gray-200 hover:bg-gray-800`}><Undo2 className="h-3 w-3" />Decline draft</button>}
          {p.approvedBy && <button type="button" disabled={busy} onClick={() => setConfirming('submit')} className={`${btn} bg-indigo-600 text-white hover:bg-indigo-500`}><Send className="h-3 w-3" />Submit to issuer</button>}
        </div>
      )}
      {open && (
        <div className="flex flex-wrap items-center gap-2">
          <select aria-label="Accept reason" value={reason} onChange={e => setReason(e.target.value)} className="rounded-md border border-gray-700 bg-gray-950 px-2 py-1 text-xs text-gray-200">{Object.entries(ACCEPT_REASON_LABELS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select>
          <button type="button" disabled={busy} onClick={() => setConfirming('accept')} className={`${btn} border border-red-800 text-red-200 hover:bg-red-900/40`}><Ban className="h-3 w-3" />Accept the chargeback</button>
        </div>
      )}
      {confirming && (
        <div className="flex flex-wrap items-center gap-2 rounded-md border border-amber-700/60 bg-amber-900/20 p-2 text-xs text-amber-100">
          <span>{confirming === 'submit' ? `Submit packet v${p?.version} to the (simulated) issuer? This cannot be undone.` : `Accept the chargeback (${ACCEPT_REASON_LABELS[reason]})? ${fmtUsd(d.amount)} moves to fraud loss.`}</span>
          <button type="button" disabled={busy} onClick={() => (confirming === 'submit' ? act('submit', { packetVersion: p.version }) : act('accept', { reasonCode: reason }))} className={`${btn} bg-amber-600 text-white hover:bg-amber-500`}>Confirm</button>
          <button type="button" onClick={() => setConfirming(null)} className={`${btn} border border-gray-700 text-gray-200`}>Cancel</button>
        </div>
      )}
      <div className="grid gap-2 text-xs text-gray-400 md:grid-cols-2">
        <div><FileCheck2 className="mr-1 inline h-3 w-3" />Postings: {Object.entries(d.postings).filter(([, v]) => v).map(([k, v]) => `${k} ${v.status}`).join(' · ') || 'none'}</div>
        {d.submission && <div>Submitted by {d.submission.reviewerId} · v{d.submission.packetVersion} ({d.submission.packetSource}) · strength {strengthText(d.submission.strength)}</div>}
        {d.outcome && <div>Outcome: {d.outcome.state} — {DECIDED_BY_LABELS[d.outcome.decidedBy] ?? d.outcome.decidedBy}{d.outcome.decidedBy === 'simulated_issuer' ? ` (${DISCLOSURE_TEXT.issuer_decisions_simulated})` : ''}</div>}
        {ev?.reviews?.length > 0 && <div>Reviews: {ev.reviews.map(r => `${r.action} v${r.packetVersion} by ${r.reviewerId}`).join(' · ')}</div>}
      </div>
    </section>
  )
}
```

`src/components/payments/disputes/LossesSummaryCard.jsx`:

```jsx
// Unified loss view (spec §7, §10): chargebacks, write-offs, refunds and ATO funds lost, by source, basis and observable
// attribution; amounts decided by the simulated issuer are shown apart and disclosed.
import { useEffect, useState } from 'react'
import { PiggyBank } from 'lucide-react'
import { paymentsRequest } from '../paymentsApi'
import { errorText, fmtUsd } from '../paymentsFormat'
import { SOURCE_LABELS, BASIS_LABELS, DISCLOSURE_TEXT, query } from './disputesFormat'

const Group = ({ title, rows, labels = {} }) => (
  <div>
    <h3 className="mb-1 text-xs font-semibold uppercase tracking-wide text-gray-400">{title}</h3>
    <table className="w-full text-xs"><tbody>{Object.entries(rows || {}).map(([k, v]) => <tr key={k} className="text-gray-300"><td className="py-0.5">{labels[k] ?? k.replace(/_/g, ' ')}</td><td className="text-right text-gray-500">{v.count}</td><td className="text-right">{fmtUsd(v.usd)}</td></tr>)}</tbody></table>
  </div>
)

export default function LossesSummaryCard({ hours, refresh }) {
  const [s, setS] = useState(null)
  const [error, setError] = useState(null)
  useEffect(() => {
    let live = true
    paymentsRequest(`/losses/summary${query({ hours })}`, { admin: true }).then(x => { if (live) { setS(x); setError(null) } }).catch(e => { if (live) setError(errorText(e)) })
    return () => { live = false }
  }, [hours, refresh])
  return (
    <section className="space-y-4 rounded-xl border border-gray-800 bg-gray-900/60 p-4">
      <h2 className="flex items-center gap-2 text-sm font-semibold uppercase tracking-wide text-gray-400"><PiggyBank className="h-4 w-4" />Losses</h2>
      {error && <p className="text-xs text-red-300">{error}</p>}
      {s && (
        <>
          <div className="flex flex-wrap gap-6 text-sm">
            <div><p className="text-xs text-gray-500">Total</p><p className="text-xl font-semibold text-white">{fmtUsd(s.totalUsd)}</p><p className="text-xs text-gray-500">{s.count} losses</p></div>
            <div><p className="text-xs text-gray-500">Decided by the simulated issuer</p><p className="text-lg text-amber-200">{fmtUsd(s.split.simulatedDecisionUsd)}</p></div>
            <div><p className="text-xs text-gray-500">Deterministic (deadline, analyst, ATO)</p><p className="text-lg text-gray-100">{fmtUsd(s.split.deterministicUsd)}</p></div>
            <div><p className="text-xs text-gray-500">Recovered (disputes won)</p><p className="text-lg text-emerald-300">{fmtUsd(s.recovered.usd)}</p><p className="text-xs text-gray-500">{s.recovered.count} disputes</p></div>
          </div>
          <div className="grid gap-4 md:grid-cols-3">
            <Group title="By source" rows={s.bySource} labels={SOURCE_LABELS} />
            <Group title="By basis" rows={s.byBasis} labels={BASIS_LABELS} />
            <Group title="By reason" rows={s.byReasonCategory} />
            <Group title="By band at checkout" rows={s.byBand} />
            <Group title="By top factor at checkout" rows={s.byTopFactor} />
            <Group title="By liability carrier" rows={s.byCarrier} />
          </div>
          {s.truncated && <p className="text-xs text-amber-300">Window truncated: totals cover the newest rows only.</p>}
          <ul className="list-disc space-y-0.5 pl-4 text-xs text-gray-500">{s.disclosures.map(k => <li key={k}>{DISCLOSURE_TEXT[k] ?? k}</li>)}</ul>
        </>
      )}
    </section>
  )
}
```

`src/components/payments/disputes/LossesTable.jsx`:

```jsx
// Loss rows (admin): payments ids, amounts, source, basis, attribution, posting status; ATO rows show the subject kind only.
import { useEffect, useState } from 'react'
import { ListOrdered } from 'lucide-react'
import { paymentsRequest } from '../paymentsApi'
import { errorText, fmtUsd, fmtTime } from '../paymentsFormat'
import { SOURCE_LABELS, BASIS_LABELS, query } from './disputesFormat'

export default function LossesTable({ hours, refresh }) {
  const [source, setSource] = useState('all')
  const [data, setData] = useState(null)
  const [error, setError] = useState(null)
  useEffect(() => {
    let live = true
    paymentsRequest(`/losses${query({ hours, source, limit: 200 })}`, { admin: true }).then(x => { if (live) { setData(x); setError(null) } }).catch(e => { if (live) setError(errorText(e)) })
    return () => { live = false }
  }, [hours, source, refresh])
  return (
    <section className="rounded-xl border border-gray-800 bg-gray-900/60 p-4">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <h2 className="flex items-center gap-2 text-sm font-semibold uppercase tracking-wide text-gray-400"><ListOrdered className="h-4 w-4" />Loss records</h2>
        <select aria-label="Source" value={source} onChange={e => setSource(e.target.value)} className="rounded-md border border-gray-700 bg-gray-950 px-2 py-1 text-xs text-gray-200">
          <option value="all">all sources</option>{Object.entries(SOURCE_LABELS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
        </select>
      </div>
      {error && <p className="text-xs text-red-300">{error}</p>}
      {data && data.losses.length === 0 && <p className="text-sm text-gray-500">No losses in this window.</p>}
      {data && data.losses.length > 0 && (
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className="text-gray-500"><tr><th className="py-1">Time</th><th>Source</th><th>Basis</th><th className="text-right">Amount</th><th>Reason</th><th>Band</th><th>Top factor</th><th>Liability</th><th>Posting</th><th>Reviewer</th><th>Reference</th></tr></thead>
            <tbody className="text-gray-300">
              {data.losses.map(l => (
                <tr key={l.lossId} className="border-t border-gray-800">
                  <td className="py-1">{fmtTime(l.ts)}</td><td>{SOURCE_LABELS[l.source] ?? l.source}</td><td>{BASIS_LABELS[l.basis] ?? l.basis}</td><td className="text-right">{fmtUsd(l.amountUsd)}</td>
                  <td>{l.attribution.reasonCategory ?? l.analystReason ?? '—'}</td><td>{l.attribution.band ?? '—'}</td><td>{l.attribution.topFactor ?? '—'}</td><td>{l.attribution.carrier ?? '—'}</td>
                  <td>{l.postingStatus ?? (l.source === 'ato_funds_lost' ? 'ATO (no posting)' : '—')}</td><td>{l.reviewerId ?? '—'}</td>
                  <td className="font-mono text-gray-500">{l.disputeId ?? l.checkoutId ?? (l.subjectKind ? `${l.subjectKind} · ${l.caseRef ?? ''}` : '—')}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  )
}
```

`src/components/payments/disputes/LossActionForm.jsx`:

```jsx
// Analyst-only write-off or refund of a checkout (never automatic): admin token + reviewer token, in-page confirmation.
import { useState } from 'react'
import { HandCoins } from 'lucide-react'
import { paymentsRequest } from '../paymentsApi'
import { reviewerHeaders } from '../../trust-safety/adminToken'
import { fmtUsd } from '../paymentsFormat'
import { LOSS_REASON_LABELS, amountUsdOk, actionErrorText } from './disputesFormat'

export default function LossActionForm({ onDone }) {
  const [kind, setKind] = useState('write-off')
  const [checkoutId, setCheckoutId] = useState('')
  const [amount, setAmount] = useState('')
  const [reasonCode, setReasonCode] = useState('confirmed_fraud')
  const [confirming, setConfirming] = useState(false)
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState(null)
  const valid = /^CHK-[A-Za-z0-9-]{1,64}$/.test(checkoutId.trim()) && amountUsdOk(amount)
  const submit = async () => {
    setBusy(true)
    try {
      const r = await paymentsRequest(`/losses/${kind}`, { method: 'POST', admin: true, headers: reviewerHeaders(), body: { checkoutId: checkoutId.trim(), amountUsd: Number(amount), reasonCode } })
      setMsg(`${r.status === 'exists' ? 'Already recorded' : 'Recorded'}: ${fmtUsd(r.loss.amountUsd)} (${r.loss.postingStatus ?? r.loss.posting?.status ?? 'posted'})`)
      setConfirming(false); onDone?.()
    } catch (e) { setMsg(actionErrorText(e)) } finally { setBusy(false) }
  }
  return (
    <section className="space-y-3 rounded-xl border border-gray-800 bg-gray-900/60 p-4 text-xs">
      <h2 className="flex items-center gap-2 text-sm font-semibold uppercase tracking-wide text-gray-400"><HandCoins className="h-4 w-4" />Write-off or refund (analyst only)</h2>
      <div className="flex flex-wrap items-center gap-2">
        <select aria-label="Kind" value={kind} onChange={e => setKind(e.target.value)} className="rounded-md border border-gray-700 bg-gray-950 px-2 py-1 text-gray-200"><option value="write-off">Write-off</option><option value="refund">Refund</option></select>
        <input aria-label="Checkout id" value={checkoutId} onChange={e => setCheckoutId(e.target.value)} placeholder="CHK-…" className="w-56 rounded-md border border-gray-700 bg-gray-950 px-2 py-1 font-mono text-gray-100" />
        <input aria-label="Amount (USD)" value={amount} onChange={e => setAmount(e.target.value)} placeholder="Amount USD" className="w-28 rounded-md border border-gray-700 bg-gray-950 px-2 py-1 text-gray-100" />
        <select aria-label="Reason" value={reasonCode} onChange={e => setReasonCode(e.target.value)} className="rounded-md border border-gray-700 bg-gray-950 px-2 py-1 text-gray-200">{Object.entries(LOSS_REASON_LABELS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select>
        <button type="button" disabled={!valid || busy} onClick={() => setConfirming(true)} className="rounded-md bg-indigo-600 px-3 py-1 font-medium text-white hover:bg-indigo-500 disabled:opacity-50">Review</button>
      </div>
      {confirming && (
        <div className="flex flex-wrap items-center gap-2 rounded-md border border-amber-700/60 bg-amber-900/20 p-2 text-amber-100">
          <span>{kind === 'refund' ? 'Refund' : 'Write off'} {fmtUsd(Number(amount))} on {checkoutId.trim()}? This posts a balanced loss to the ledger and cannot be undone here.</span>
          <button type="button" disabled={busy} onClick={submit} className="rounded-md bg-amber-600 px-3 py-1 font-medium text-white hover:bg-amber-500 disabled:opacity-50">Confirm</button>
          <button type="button" onClick={() => setConfirming(false)} className="rounded-md border border-gray-700 px-3 py-1 text-gray-200">Cancel</button>
        </div>
      )}
      {msg && <p className="text-gray-300">{msg}</p>}
    </section>
  )
}
```

`src/components/payments/disputes/DisputesOverviewCard.jsx`:

```jsx
// Overview disputes card (open route, counts only; spec §10).
import { Scale } from 'lucide-react'
import { STATE_LABELS, DECIDED_BY_LABELS, SOURCE_LABELS, DISCLOSURE_TEXT } from './disputesFormat'

export default function DisputesOverviewCard({ data, error }) {
  const d = data?.disputes
  return (
    <section className="rounded-xl border border-gray-800 bg-gray-900/60 p-4">
      <h2 className="mb-3 flex items-center gap-2 text-sm font-semibold uppercase tracking-wide text-gray-400"><Scale className="h-4 w-4" />Disputes and losses</h2>
      {!data && !error && <p className="text-sm text-gray-500">Loading…</p>}
      {data && !d && <p className="text-sm text-gray-500">{data.disputesMigrationRequired ? 'Apply migration 028 to see disputes.' : 'Dispute counts are unavailable right now.'}</p>}
      {d && (
        <div className="space-y-3 text-xs text-gray-300">
          <div className="flex flex-wrap gap-4">
            <div><p className="text-gray-500">Disputes</p><p className="text-xl font-semibold text-white">{d.total}</p></div>
            <div><p className="text-gray-500">Deadline near</p><p className="text-lg text-amber-300">{d.deadline.near}</p></div>
            <div><p className="text-gray-500">Overdue (sweep pending)</p><p className="text-lg text-red-300">{d.deadline.overdue}</p></div>
            <div><p className="text-gray-500">Simulated win rate</p><p className="text-lg text-gray-100">{d.simulatedWinRate === null ? '—' : `${Math.round(d.simulatedWinRate * 100)}%`}</p></div>
            <div><p className="text-gray-500">Need attention</p><p className="text-lg text-gray-100">{d.attention}</p></div>
          </div>
          <p>By state: {Object.entries(d.byState).filter(([, n]) => n).map(([k, n]) => `${STATE_LABELS[k] ?? k} ${n}`).join(' · ') || 'none'}</p>
          <p>Decided by: {Object.entries(d.decidedBy).filter(([, n]) => n).map(([k, n]) => `${DECIDED_BY_LABELS[k] ?? k} ${n}`).join(' · ') || 'none yet'}</p>
          <p>Loss records: {d.losses.count}{d.losses.count ? ` (${Object.entries(d.losses.bySource).filter(([, n]) => n).map(([k, n]) => `${SOURCE_LABELS[k] ?? k} ${n}`).join(' · ')})` : ''}</p>
          <p className="text-gray-500">{d.disclosures.map(k => DISCLOSURE_TEXT[k] ?? k).join(' ')}</p>
        </div>
      )}
    </section>
  )
}
```

`src/pages/payments/Disputes.jsx`:

```jsx
// src/pages/payments/Disputes.jsx — Payment Disputes (spec §10, P3): queue + representment editor; admin token, reviewer token for actions.
import { useState } from 'react'
import { Scale } from 'lucide-react'
import { hasAdminToken } from '../../components/payments/paymentsApi'
import ReviewerBar from '../../components/payments/disputes/ReviewerBar'
import DisputesQueue from '../../components/payments/disputes/DisputesQueue'
import DisputeDetail from '../../components/payments/disputes/DisputeDetail'

export default function Disputes() {
  const [selected, setSelected] = useState(null)
  const [refresh, setRefresh] = useState(0)
  return (
    <div className="space-y-6">
      <div className="flex items-center gap-3">
        <Scale className="h-7 w-7 text-rose-400" />
        <div>
          <h1 className="text-2xl font-bold text-white">Payment Disputes</h1>
          <p className="text-sm text-gray-400">Chargebacks with their reason code and deadline. Every representment claim must cite a stored fact; an analyst approves, edits or declines the packet and submits it. Nothing is submitted, accepted or refunded automatically.</p>
        </div>
      </div>
      {!hasAdminToken() ? <p className="text-sm text-gray-500">Disputes need the admin token. Save it on the Review Queue page first.</p> : (
        <>
          <ReviewerBar />
          <div className="grid gap-6 xl:grid-cols-[minmax(0,1fr)_minmax(0,2fr)]">
            <DisputesQueue selected={selected} onSelect={setSelected} refresh={refresh} />
            {selected ? <DisputeDetail disputeId={selected} onChanged={() => setRefresh(n => n + 1)} /> : <section className="rounded-xl border border-gray-800 bg-gray-900/60 p-4 text-sm text-gray-500">Select a dispute.</section>}
          </div>
        </>
      )}
    </div>
  )
}
```

`src/pages/payments/Losses.jsx`:

```jsx
// src/pages/payments/Losses.jsx — Payment Losses (spec §10, P3): one loss view (chargebacks, write-offs, refunds, ATO funds lost); admin.
import { useState } from 'react'
import { PiggyBank } from 'lucide-react'
import { hasAdminToken } from '../../components/payments/paymentsApi'
import ReviewerBar from '../../components/payments/disputes/ReviewerBar'
import LossesSummaryCard from '../../components/payments/disputes/LossesSummaryCard'
import LossesTable from '../../components/payments/disputes/LossesTable'
import LossActionForm from '../../components/payments/disputes/LossActionForm'

const WINDOWS = [[24, '24 h'], [168, '7 d'], [720, '30 d']]

export default function Losses() {
  const [hours, setHours] = useState(720)
  const [refresh, setRefresh] = useState(0)
  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <PiggyBank className="h-7 w-7 text-rose-400" />
          <div>
            <h1 className="text-2xl font-bold text-white">Payment Losses</h1>
            <p className="text-sm text-gray-400">Lost and accepted chargebacks, analyst write-offs and refunds (each a balanced ledger posting) and ATO funds lost (read-only), attributed by what was observable at checkout.</p>
          </div>
        </div>
        <div className="flex gap-1">{WINDOWS.map(([h, label]) => <button key={h} type="button" onClick={() => setHours(h)} className={`rounded-md px-2 py-1 text-xs ${hours === h ? 'bg-indigo-500/30 text-white' : 'text-gray-400 hover:text-white'}`}>{label}</button>)}</div>
      </div>
      {!hasAdminToken() ? <p className="text-sm text-gray-500">Losses need the admin token. Save it on the Review Queue page first.</p> : (
        <>
          <LossesSummaryCard hours={hours} refresh={refresh} />
          <ReviewerBar />
          <LossActionForm onDone={() => setRefresh(n => n + 1)} />
          <LossesTable hours={hours} refresh={refresh} />
        </>
      )}
    </div>
  )
}
```

`src/App.jsx`: after line 18 add `import Disputes from './pages/payments/Disputes'` and `import Losses from './pages/payments/Losses'`; after line 236 add `<Route path="/payments/disputes" element={<Disputes />} />` and `<Route path="/payments/losses" element={<Losses />} />`.

`src/components/Layout.jsx` line 151: `{ name: 'Payment Checkouts', href: '/payments/checkouts' },` then `{ name: 'Payment Disputes', href: '/payments/disputes' },` and `{ name: 'Payment Losses', href: '/payments/losses' }`.

`src/pages/payments/PaymentsOverview.jsx`: import `DisputesOverviewCard` from `'../../components/payments/disputes/DisputesOverviewCard'`, render `<DisputesOverviewCard data={data} error={error} />` after `<PreventionCard … />`; the subtitle gains " P3 adds chargeback disputes and losses (counts here; details on the admin pages)."

- [ ] **Step 4: Run the tests and the build**

Run: `npx vitest run backend/services/payments/__tests__/ui-disputes-format.test.js backend/services/payments/__tests__/ui-payments-format.test.js && npx vite build`
Expected: PASS; the build completes without errors.

- [ ] **Step 5: Run the full unit command and commit**

```bash
git add src/components/payments/disputes src/pages/payments/Disputes.jsx src/pages/payments/Losses.jsx src/App.jsx src/components/Layout.jsx src/pages/payments/PaymentsOverview.jsx src/components/trust-safety/governance/govApi.js backend/services/payments/__tests__/ui-disputes-format.test.js
git commit -m "feat(payments): Disputes queue with representment editor, Losses page, disputes card on the Overview

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---
### Task 13: Offline dispute evaluation (free, deterministic) and the write-once held-out report on fresh seeds 1601–1606

**Implementer:** opus (measurement, disclosure).

**Files:**
- Create: `backend/evaluation/payments/memory-ledger.js`, `backend/evaluation/payments/dispute-eval.js`, `backend/evaluation/payments/dispute-eval-cli.js`
- Modify: `backend/evaluation/payments/seeds.js` (append the dispute seed sets), `package.json:39` (`payments:evaluate-disputes`)
- Test: `backend/evaluation/payments/__tests__/dispute-eval.test.js` (create)
- Generated by the controller in 14b (never by an implementer): `backend/evaluation/payments/reports/disputes/pay-disputes-calibration.json`, `backend/evaluation/payments/reports/disputes/pay-disputes-held-out-1601-1606.json`

**Interfaces:**
- Consumes: `planFor` (`datasets.js:14`; plans now carry `disputes`), `replayPaymentsPlan` (`replay.js:42`), `PAYMENTS_WEIGHTS`, `EVAL_SECRET`, `PAY_CALIBRATION_SEEDS` (`seeds.js`), and the REAL Task 4–9 modules (`PaymentsLedger`, `LossService`, `EvidenceBuilder`, `DisputeService`, `createSimulatedIssuerDecider`), `TRANSACTION_TYPES` (Task 4), `normalizeDisputeEvent`, `isKnownReason`, `EVIDENCE_WEIGHTS_VERSION`, `ISSUER_DECISION_MODEL`, `REASONS_VERSION`.
- Produces (`seeds.js`): `PAY_DISPUTE_SEEDS = PAY_CALIBRATION_SEEDS`, `PAY_DISPUTE_HELD_OUT_SEEDS = [1601…1606]`.
- Produces (`memory-ledger.js`): `createMemoryLedger(getDb) → { record(args) }` (the `FinancialLedger.record` contract on a private memory db; evaluation only).
- Produces (`dispute-eval.js`): `ANALYST_POLICIES = ['submit_manual','accept_all']`, `DISPUTE_EVAL_DISCLOSURES`, `EVAL_DAY_MS = 60000`, `runDisputeEpisode({ seed, policy, dataset? }) → { seed, runId, policy, approvedByPattern, rows, losses, ledgerBalanced, refused }`, `disputeMetrics(episodes) → { byPattern, byCategory, losses: { totalUsd, bySource, byBasis }, split: { simulatedDecisionUsd, deterministicUsd }, ledgerBalanced }`, `runDisputeEvaluation({ seeds, dataset? }) → report`.
- Produces (`dispute-eval-cli.js`): `npm run payments:evaluate-disputes -- [--seeds a,b] [--write] | --held-out`; `heldOutDisputeReportPath`, `calibrationDisputeReportPath`, `assertDisputeHeldOutUnspent(path)`, `main(argv, { out, err, run, paths })`.

- [ ] **Step 1: Write the failing test** `backend/evaluation/payments/__tests__/dispute-eval.test.js`

```js
// Plan P3 Task 13 (R6, ruling 16): the offline dispute evaluation runs the REAL dispute pipeline on a private memory db with
// the real simulated issuer, is deterministic, keeps the ledger balanced, discloses that outcomes are simulated, and the
// held-out report is write-once.
import { describe, it, expect } from 'vitest';
import { mkdtempSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { runDisputeEpisode, disputeMetrics, ANALYST_POLICIES, DISPUTE_EVAL_DISCLOSURES } from '../dispute-eval.js';
import { main, assertDisputeHeldOutUnspent } from '../dispute-eval-cli.js';
import { PAY_DISPUTE_HELD_OUT_SEEDS, PAY_DISPUTE_SEEDS, PAY_CALIBRATION_SEEDS, PAY_REFERENCE_SEEDS, PAY_SPENT_HELD_OUT_SEEDS, PAY_HELD_OUT_SEEDS, PAY_PREVENTION_HELD_OUT_SEEDS } from '../seeds.js';
import { createMemoryLedger } from '../memory-ledger.js';
import { fakeQueryDb } from '../../shared/memory-query-db.js';

describe('dispute seeds', () => {
  it('held-out 1601-1606 are fresh and disjoint from every earlier set', () => {
    expect([...PAY_DISPUTE_HELD_OUT_SEEDS]).toEqual([1601, 1602, 1603, 1604, 1605, 1606]);
    expect(PAY_DISPUTE_SEEDS).toBe(PAY_CALIBRATION_SEEDS);
    const others = new Set([...PAY_CALIBRATION_SEEDS, ...PAY_REFERENCE_SEEDS, ...PAY_SPENT_HELD_OUT_SEEDS, ...PAY_HELD_OUT_SEEDS, ...PAY_PREVENTION_HELD_OUT_SEEDS]);
    for (const s of PAY_DISPUTE_HELD_OUT_SEEDS) expect(others.has(s)).toBe(false);
  });
});

describe('memory ledger double', () => {
  it('writes one balanced pair per record with the live ledger account rules', async () => {
    const db = fakeQueryDb();
    const l = createMemoryLedger(() => db);
    const r = await l.record({ type: 'REVERSAL', amount: 5, reference: 'PLG-x', metadata: { debitAccount: 'SETTLEMENT', creditAccount: 'SUSPENSE' } });
    const rows = [...db.tables.get('financial_ledger').values()].map(x => x.data);
    expect(rows.map(x => [x.entryType, x.accountType]).sort()).toEqual([['CREDIT', 'SUSPENSE'], ['DEBIT', 'SETTLEMENT']]);
    expect(r.debit.entryId).toBe(`${r.entryId}-D`);
    await expect(l.record({ type: 'NOPE', amount: 1 })).rejects.toThrow(/Invalid transaction type/);
  });
});

describe('episodes (seed 1101, the real pipeline offline)', () => {
  it('submit_manual: every chargeback ends decided by the simulated issuer; deterministic; balanced', async () => {
    const a = await runDisputeEpisode({ seed: 1101, policy: 'submit_manual' });
    const b = await runDisputeEpisode({ seed: 1101, policy: 'submit_manual' });
    expect(a).toEqual(b);
    expect(a.rows.length).toBeGreaterThan(5);
    expect(a.refused).toEqual({});
    expect(a.rows.every(r => ['won', 'lost'].includes(r.state) && r.decidedBy === 'simulated_issuer')).toBe(true);
    expect(a.ledgerBalanced).toBe(true);
    const m = disputeMetrics([a]);
    expect(m.split.deterministicUsd).toBe(0);
    expect(m.byPattern.benign.approved).toBeGreaterThan(0);
  });
  it('accept_all: every chargeback is accepted by the analyst, no simulated decision', async () => {
    const e = await runDisputeEpisode({ seed: 1101, policy: 'accept_all' });
    expect(e.rows.every(r => r.state === 'accepted' && r.decidedBy === 'analyst_accepted')).toBe(true);
    const m = disputeMetrics([e]);
    expect(m.split.simulatedDecisionUsd).toBe(0);
    expect(m.losses.bySource.chargeback_accepted).toBeGreaterThan(0);
    expect(ANALYST_POLICIES).toEqual(['submit_manual', 'accept_all']);
    expect(DISPUTE_EVAL_DISCLOSURES).toContain('issuer_decisions_simulated');
  });
});

describe('CLI', () => {
  const dir = () => mkdtempSync(path.join(tmpdir(), 'paydsp-'));
  const fakeRun = async ({ seeds }) => ({ reportVersion: 'pay-dispute-eval-v1', seeds, policies: {} });
  it('held-out is write-once and takes no --seeds; --write writes the calibration report only once', async () => {
    const d = dir();
    const paths = { heldOut: path.join(d, 'h.json'), calibration: path.join(d, 'c.json') };
    const out = []; const err = [];
    expect(await main(['--held-out', '--seeds', '1601'], { out: (m) => out.push(m), err: (m) => err.push(m), run: fakeRun, paths })).toBe(1);
    expect(await main(['--held-out'], { out: (m) => out.push(m), err: (m) => err.push(m), run: fakeRun, paths })).toBe(0);
    expect(await main(['--held-out'], { out: (m) => out.push(m), err: (m) => err.push(m), run: fakeRun, paths })).toBe(1);
    expect(err.join('\n')).toMatch(/already evaluated/);
    expect(await main(['--write'], { out: () => {}, err: () => {}, run: fakeRun, paths })).toBe(0);
    expect(await main(['--write'], { out: () => {}, err: (m) => err.push(m), run: fakeRun, paths })).toBe(1);
    const spent = path.join(d, 'x.json');
    writeFileSync(spent, '{}');
    expect(() => assertDisputeHeldOutUnspent(spent)).toThrow(/already evaluated/);
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `npx vitest run backend/evaluation/payments/__tests__/dispute-eval.test.js`
Expected: FAIL — `Cannot find module '../dispute-eval.js'`.

- [ ] **Step 3: Implement**

`backend/evaluation/payments/seeds.js` — append:

```js
/** P3 disputes (plan P3 ruling 16): nothing is selected in P3; the calibration seeds give the reported baseline and the fresh
 *  held-out seeds 1601-1606 are evaluated ONCE (write-once report). */
export const PAY_DISPUTE_SEEDS = PAY_CALIBRATION_SEEDS;
export const PAY_DISPUTE_HELD_OUT_SEEDS = range(1601, 1606);
```

`backend/evaluation/payments/memory-ledger.js`:

```js
// backend/evaluation/payments/memory-ledger.js — evaluation-only double of FinancialLedger.record (plan P3 Task 13): the
// same balanced-pair contract and account rules (TRANSACTION_TYPES, REVERSAL accounts from metadata) on a PRIVATE memory
// db. The live ledger reads the database factory, which an offline evaluation must never touch.
import { TRANSACTION_TYPES } from '../../services/financial-platform/services/ledger.js';

export function createMemoryLedger(getDb) {
  let seq = 0;
  return {
    async record({ type, amount, currency = 'USD', reference, metadata = {}, description }) {
      const t = TRANSACTION_TYPES[type];
      if (!t) throw new Error(`Invalid transaction type: ${type}`);
      if (!(amount > 0)) throw new Error('Amount must be positive');
      const entryId = `LED-EVAL-${String(++seq).padStart(6, '0')}`;
      const base = { ledgerEntryGroup: entryId, sellerId: 'PLATFORM', amount, currency, transactionType: type, description: description || t.description, reference, metadata, createdAt: 'evaluation', immutable: true };
      const debit = { ...base, entryId: `${entryId}-D`, accountType: t.debit || metadata.debitAccount || 'SUSPENSE', entryType: 'DEBIT' };
      const credit = { ...base, entryId: `${entryId}-C`, accountType: t.credit || metadata.creditAccount || 'SUSPENSE', entryType: 'CREDIT' };
      await getDb().insert('financial_ledger', 'entry_id', debit.entryId, debit);
      await getDb().insert('financial_ledger', 'entry_id', credit.entryId, credit);
      return { entryId, type, debit: { account: debit.accountType, amount, entryId: debit.entryId }, credit: { account: credit.accountType, amount, entryId: credit.entryId }, balanced: true };
    }
  };
}
```

`backend/evaluation/payments/dispute-eval.js`:

```js
// backend/evaluation/payments/dispute-eval.js
/**
 * Offline dispute evaluation (plan P3 Task 13, R6, ruling 16). Per seed: the plan's checkouts are replayed through the REAL
 * ingestion on a private memory db (replay.js); its planned chargebacks then go through the REAL dispute service (intake,
 * evidence, manual packet, sweep) with the REAL simulated issuer decider, the memory ledger double, no risk events, no
 * drafter, no audit, on a controlled clock (EVAL_DAY_MS per simulated day, chargebacks from one day after the anchor). Two
 * analyst policies: submit_manual (approve + submit the manual packet at once) and accept_all. Metrics by simulator pattern
 * (evaluation code may read labels; production attribution never does) and by reason category. Every won / lost outcome is
 * decided by the SIMULATED issuer; the report says so. Nothing touches Postgres, Kafka or an LLM.
 */
import { planFor } from './datasets.js';
import { replayPaymentsPlan } from './replay.js';
import { EVAL_SECRET } from './seeds.js';
import { createMemoryLedger } from './memory-ledger.js';
import { PAYMENTS_WEIGHTS } from '../../services/payments/scoring.js';
import { ISSUER_TOPIC } from '../../services/payments/constants.js';
import { normalizeDisputeEvent } from '../../agents/core/payment-risk/dispute-event.js';
import { REASON_CATEGORIES } from '../../agents/core/payment-risk/disputes.js';
import { isKnownReason, REASONS_VERSION } from '../../services/payments/disputes/reasons.js';
import { PaymentsLedger } from '../../services/payments/disputes/ledger-adapter.js';
import { LossService, LOSS_SOURCES, LOSS_BASES } from '../../services/payments/disputes/losses.js';
import { EvidenceBuilder } from '../../services/payments/disputes/evidence.js';
import { EVIDENCE_WEIGHTS_VERSION } from '../../services/payments/disputes/evidence-config.js';
import { DisputeService } from '../../services/payments/disputes/dispute-service.js';
import { EvidenceStore, LossStore } from '../../services/payments/disputes/stores.js';
import { createSimulatedIssuerDecider, ISSUER_DECISION_MODEL } from '../../services/payments/simulator/issuer-decision.js';

export const ANALYST_POLICIES = Object.freeze(['submit_manual', 'accept_all']);
export const DISPUTE_EVAL_DISCLOSURES = Object.freeze(['simulated_data_only', 'issuer_decisions_simulated', 'manual_packet_only_no_drafter', 'delivery_proof_unavailable_physical_goods', 'evidence_weights_and_decision_model_fixed_a_priori']);
export const EVAL_DAY_MS = 60000;
const EVAL_ANALYST = Object.freeze({ reviewerId: 'eval-analyst' });
const DAY = 86400000;
const iso = (ms) => new Date(ms).toISOString();
const usd = (c) => Math.round(c) / 100;
const r4 = (x) => Math.round(x * 1e4) / 1e4;

export async function runDisputeEpisode({ seed, policy, dataset = {} }) {
  if (!ANALYST_POLICIES.includes(policy)) throw new Error(`unknown analyst policy ${policy}`);
  const { plan, fixture } = planFor(seed, dataset);
  const anchorMs = Date.parse(plan.windows.anchor);
  const clock = { t: anchorMs };
  const now = () => clock.t;
  const { getDb } = await replayPaymentsPlan({ plan, secret: EVAL_SECRET, weights: PAYMENTS_WEIGHTS, atoRows: fixture.rows, clock: now });
  const ledger = new PaymentsLedger({ getDb, ledger: createMemoryLedger(getDb), clock: now });
  const losses = new LossService({ getDb, ledger, riskEvents: null, clock: now, log: () => {} });
  const service = new DisputeService({ getDb, ledger, losses, riskEvents: null, evidence: new EvidenceBuilder({ getDb, clock: now }), decider: createSimulatedIssuerDecider(), drafter: null, clock: now, log: () => {} });
  const start = anchorMs + DAY;
  const refused = {};
  for (const d of plan.disputes) {
    const at = start + d.delayDays * EVAL_DAY_MS;
    clock.t = at;
    const n = normalizeDisputeEvent({ schemaVersion: 1, eventId: d.eventId, disputeRef: d.disputeRef, checkoutId: d.checkoutId, runId: plan.runId, simulated: true, network: d.network, reasonCode: d.reasonCode, amount: { value: d.amount, currency: 'USD' }, openedAt: iso(at), dueAt: iso(at + d.responseDays * EVAL_DAY_MS), dayMs: EVAL_DAY_MS }, { isKnownReason });
    if (!n.ok) throw new Error(`planned chargeback ${d.eventId} is invalid: ${n.reason}`);
    const r = await service.intake(n.event);
    if (r.status !== 'opened') { refused[r.code ?? r.status] = (refused[r.code ?? r.status] || 0) + 1; continue; }
    if (policy === 'accept_all') await service.accept({ disputeId: r.disputeId, reasonCode: 'not_worth_contesting', reviewer: EVAL_ANALYST });
    else {
      await service.approvePacket({ disputeId: r.disputeId, packetVersion: 1, reviewer: EVAL_ANALYST });
      await service.submit({ disputeId: r.disputeId, packetVersion: 1, reviewer: EVAL_ANALYST });
    }
  }
  clock.t = start + 120 * EVAL_DAY_MS;   // past every decision delay and deadline
  await service.sweep();
  await service.sweep();
  const patternOf = new Map(plan.labels.flatMap(l => l.checkoutIds.map(id => [id, l.pattern])));
  const pat = (checkoutId) => patternOf.get(checkoutId) ?? 'benign';
  const evidence = new Map((await new EvidenceStore({ getDb }).listByRun(plan.runId)).map(e => [e.disputeId, e]));
  const rows = (await service.disputes.listByRun(plan.runId)).sort((a, b) => a.disputeId.localeCompare(b.disputeId)).map(d => ({
    pattern: pat(d.checkoutId), category: d.reasonCategory, state: d.state, decidedBy: d.outcome?.decidedBy ?? null, amountCents: d.amountCents,
    strength: d.submission?.strength ?? evidence.get(d.disputeId)?.manualStrength ?? null
  }));
  const approvedByPattern = {};
  for (const e of plan.events) if (e.topic === ISSUER_TOPIC && e.value.decision === 'approved') { const p = pat(e.value.checkoutId); approvedByPattern[p] = (approvedByPattern[p] || 0) + 1; }
  const lossRows = (await new LossStore({ getDb }).listByRun(plan.runId)).sort((a, b) => a.lossId.localeCompare(b.lossId)).map(l => ({ source: l.source, basis: l.basis, amountCents: l.amountCents, pattern: pat(l.checkoutId) }));
  const ledgerRows = [...(getDb().tables.get('financial_ledger')?.values() || [])].map(x => x.data);
  const sum = (type) => ledgerRows.filter(r => r.entryType === type).reduce((s, r) => s + Math.round(r.amount * 100), 0);
  return { seed, runId: plan.runId, policy, approvedByPattern, rows, losses: lossRows, ledgerBalanced: sum('DEBIT') === sum('CREDIT'), refused };
}

export function disputeMetrics(episodes) {
  const byPattern = {};
  const byCategory = Object.fromEntries(REASON_CATEGORIES.map(c => [c, { chargebacks: 0, decided: 0, won: 0, strengthSum: 0, strengthN: 0 }]));
  for (const e of episodes) for (const [p, n] of Object.entries(e.approvedByPattern)) (byPattern[p] ??= { approved: 0, chargebacks: 0, decided: 0, won: 0, strengthSum: 0, strengthN: 0, lostCents: 0, acceptedCents: 0 }).approved += n;
  for (const e of episodes) for (const r of e.rows) {
    const p = (byPattern[r.pattern] ??= { approved: 0, chargebacks: 0, decided: 0, won: 0, strengthSum: 0, strengthN: 0, lostCents: 0, acceptedCents: 0 });
    const c = byCategory[r.category];
    for (const x of [p, c]) {
      x.chargebacks++;
      if (r.decidedBy === 'simulated_issuer') { x.decided++; if (r.state === 'won') x.won++; }
      if (Number.isFinite(r.strength)) { x.strengthSum += r.strength; x.strengthN++; }
    }
    if (r.state === 'lost') p.lostCents += r.amountCents;
    if (r.state === 'accepted') p.acceptedCents += r.amountCents;
  }
  const finish = (x) => ({
    ...(x.approved !== undefined ? { approved: x.approved, perThousandApproved: x.approved ? r4((x.chargebacks / x.approved) * 1000) : null, lostUsd: usd(x.lostCents), acceptedUsd: usd(x.acceptedCents) } : {}),
    chargebacks: x.chargebacks, decided: x.decided, won: x.won, winRate: x.decided ? r4(x.won / x.decided) : null, meanStrength: x.strengthN ? r4(x.strengthSum / x.strengthN) : null
  });
  const losses = episodes.flatMap(e => e.losses);
  const total = (pred) => losses.filter(pred).reduce((s, l) => s + l.amountCents, 0);
  return {
    byPattern: Object.fromEntries(Object.entries(byPattern).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, finish(v)])),
    byCategory: Object.fromEntries(Object.entries(byCategory).map(([k, v]) => [k, finish(v)])),
    losses: { totalUsd: usd(total(() => true)), bySource: Object.fromEntries(LOSS_SOURCES.map(s => [s, usd(total(l => l.source === s))])), byBasis: Object.fromEntries(LOSS_BASES.map(b => [b, usd(total(l => l.basis === b))])) },
    split: { simulatedDecisionUsd: usd(total(l => l.basis === 'simulated_issuer')), deterministicUsd: usd(total(l => l.basis !== 'simulated_issuer')) },
    ledgerBalanced: episodes.every(e => e.ledgerBalanced),
    refused: episodes.reduce((m, e) => { for (const [k, n] of Object.entries(e.refused)) m[k] = (m[k] || 0) + n; return m; }, {})
  };
}

export async function runDisputeEvaluation({ seeds, dataset = {} }) {
  const policies = {};
  for (const policy of ANALYST_POLICIES) {
    const episodes = [];
    for (const seed of seeds) episodes.push(await runDisputeEpisode({ seed, policy, dataset }));
    policies[policy] = disputeMetrics(episodes);
  }
  return {
    reportVersion: 'pay-dispute-eval-v1', seeds: [...seeds], dayMs: EVAL_DAY_MS,
    models: { reasons: REASONS_VERSION, evidenceWeights: EVIDENCE_WEIGHTS_VERSION, issuerDecision: ISSUER_DECISION_MODEL.version },
    policies, disclosures: [...DISPUTE_EVAL_DISCLOSURES]
  };
}
```

`backend/evaluation/payments/dispute-eval-cli.js`:

```js
// backend/evaluation/payments/dispute-eval-cli.js
/**
 * npm run payments:evaluate-disputes -- [--seeds a,b] [--write] | --held-out
 * Free and offline (plan P3 Task 13). Default: the calibration seeds 1101-1106 (or --seeds), both analyst policies, printed;
 * --write stores reports/disputes/pay-disputes-calibration.json (refuses to overwrite). --held-out: the fresh seeds 1601-1606,
 * ONCE (write-once: refuses when the report exists; takes no --seeds). Nothing is selected from either. Exit 0 ok, 1 error.
 */
import { pathToFileURL, fileURLToPath } from 'url';
import path from 'path';
import { existsSync, mkdirSync, writeFileSync } from 'fs';
import { parseFlags } from '../safety/classifier/cli-args.js';
import { runDisputeEvaluation } from './dispute-eval.js';
import { PAY_DISPUTE_SEEDS, PAY_DISPUTE_HELD_OUT_SEEDS } from './seeds.js';

export const heldOutDisputeReportPath = fileURLToPath(new URL('./reports/disputes/pay-disputes-held-out-1601-1606.json', import.meta.url));
export const calibrationDisputeReportPath = fileURLToPath(new URL('./reports/disputes/pay-disputes-calibration.json', import.meta.url));
const DEFAULT_PATHS = Object.freeze({ heldOut: heldOutDisputeReportPath, calibration: calibrationDisputeReportPath });
const USAGE = 'Usage: npm run payments:evaluate-disputes -- [--seeds 1101,1102] [--write] | --held-out';

export function assertDisputeHeldOutUnspent(p = heldOutDisputeReportPath) {
  if (existsSync(p)) throw new Error('held-out seeds 1601-1606 were already evaluated (the report exists); they are spent');
}
const parseSeeds = (v) => {
  const seeds = v.split(',').map(s => Number(s.trim()));
  if (!seeds.length || !seeds.every(s => Number.isInteger(s) && s >= 0 && s <= 9999)) throw new Error('--seeds must be a comma list of integers 0-9999');
  return seeds;
};

export async function main(argv = process.argv.slice(2), { out = console.log, err = console.error, run = runDisputeEvaluation, paths = DEFAULT_PATHS } = {}) {
  try {
    const parsed = parseFlags(argv, { seeds: 'value', write: 'boolean', 'held-out': 'boolean' });
    if (parsed.help) { out(USAGE); return 0; }
    const v = parsed.values;
    if (v['held-out'] && (v.seeds || v.write)) throw new Error('--held-out takes no --seeds or --write (it always writes its report once)');
    if (v['held-out']) {
      assertDisputeHeldOutUnspent(paths.heldOut);
      const report = { ...(await run({ seeds: PAY_DISPUTE_HELD_OUT_SEEDS })), evaluatedOnce: true };
      assertDisputeHeldOutUnspent(paths.heldOut);
      mkdirSync(path.dirname(paths.heldOut), { recursive: true });
      writeFileSync(paths.heldOut, `${JSON.stringify(report, null, 2)}\n`, { flag: 'wx' });
      out(JSON.stringify(report, null, 2));
      return 0;
    }
    const report = await run({ seeds: v.seeds ? parseSeeds(v.seeds) : PAY_DISPUTE_SEEDS });
    out(JSON.stringify(report, null, 2));
    if (v.write) {
      if (existsSync(paths.calibration)) throw new Error('refusing to overwrite the calibration dispute report');
      mkdirSync(path.dirname(paths.calibration), { recursive: true });
      writeFileSync(paths.calibration, `${JSON.stringify(report, null, 2)}\n`, { flag: 'wx' });
    }
    return 0;
  } catch (e) {
    err(e.message);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().then((code) => process.exit(code));
```

`package.json` — after line 39: `"payments:evaluate-disputes": "node backend/evaluation/payments/dispute-eval-cli.js",`

- [ ] **Step 4: Run the test and the free calibration evaluation (no write)**

Run: `npx vitest run backend/evaluation/payments && npm run payments:evaluate-disputes -- --seeds 1101 | head -40`
Expected: PASS; the printed report has `policies.submit_manual.byPattern` with `friendly_fraud` and `stolen_card` rows, `ledgerBalanced: true`, `refused: {}` and the disclosures. Record in the task report (no file written): chargebacks per 1,000 approved checkouts and mean strength for `benign`, `friendly_fraud`, `stolen_card`. Expected direction (not a gate): friendly fraud carries device continuity and prior orders, so its mean strength is above stolen cards'.

- [ ] **Step 5: Run the full unit command and commit**

```bash
git add backend/evaluation/payments/memory-ledger.js backend/evaluation/payments/dispute-eval.js backend/evaluation/payments/dispute-eval-cli.js backend/evaluation/payments/seeds.js backend/evaluation/payments/__tests__/dispute-eval.test.js package.json
git commit -m "eval(payments): offline dispute evaluation through the real pipeline, write-once held-out seeds 1601-1606

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---
### Task 14a: Integration test on the production stack (free cases + one capped paid case), CLAUDE.md "Payments — disputes & losses (P3)"

**Implementer:** opus (money and privacy invariants on the real stack). Writes and commits the files; does NOT run the integration test (controller, 14b).

**Files:**
- Create: `backend/services/payments/__tests__/payments-3.integration.js`
- Modify: `CLAUDE.md` (new section after "Payments — prevention (P2)")

**Interfaces:**
- Consumes: every Task 1–13 export; `snapshotSafety`, `countTables`, `stripProductionEvidence` (`services/ato/__tests__/helpers/stack.js`); `getEventBus` (`gateway/websocket/event-bus.js`); `initializeDb`, `getDbOps`, `getDbBackendType`; `getStreamingBackend`, `getStreamingBackendType`; `SafetyBudget`.
- Produces: `npm run test:integration:payments` runs `payments-1`, `payments-2` and `payments-3`. Env: `PAYMENTS_IT_SEED` (payments-3 default 1636), `PAYMENTS_IT_DRAFTER=1` (paid case, controller only).

- [ ] **Step 1: Write the integration test** `backend/services/payments/__tests__/payments-3.integration.js`

```js
// backend/services/payments/__tests__/payments-3.integration.js
// Payments P3 on the production stack (plan P3 Task 14a): checkouts through REAL Kafka + Postgres, chargebacks through the
// payments.disputes topic on its own consumer group, the REAL dispute service with the REAL FinancialLedger (Postgres
// financial_ledger, migration 028), evidence, case-queue rows, analyst actions with an in-process reviewer, the seeded
// simulated issuer, losses, risk events and the read-only ATO mirror; balanced postings; no identity value at rest, on open
// routes or on the WebSocket; no policy / containment / control change; cleanup to zero rows. Free by default;
// PAYMENTS_IT_DRAFTER=1 adds at most 2 paid drafts under a private in-memory $0.05 budget (controller only, 14b).
/**
 * Prerequisites (14b): all Docker services up, DB_BACKEND=postgres, STREAMING_BACKEND=kafka, migrations 026-028 applied,
 * the gateway STOPPED. Time is driven by a test clock: chargebacks are produced on that clock (writeDisputes with an injected
 * now/sleep), so deadlines and decisions are reached without waiting. Audit is off (getAudit null): no permanent entry.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomBytes } from 'crypto';
import express from 'express';
import { initializeDb, getDbOps, getDbBackendType } from '../../../shared/common/database-factory.js';
import { getStreamingBackend, getStreamingBackendType } from '../../../streaming/streaming-factory.js';
import { getEventBus } from '../../../gateway/websocket/event-bus.js';
import { SafetyBudget } from '../../../agents/core/safety/budget.js';
import { createKeyedHasher } from '../../../agents/core/payment-risk/hashing.js';
import { findPanLike } from '../../../agents/core/payment-risk/pan-guard.js';
import { queryAllByRun, rowData } from '../../../agents/core/account-security/fields.js';
import { requireSafetyAdmin, requireSafetyAdminRead } from '../../trust-safety/api/admin-auth.js';
import { DISPUTE_TABLES, LEDGER_TABLE } from '../tables.js';
import { createPaymentsIngestion } from '../ingestion.js';
import { CheckoutStore } from '../stores.js';
import { PaymentsLedger } from '../disputes/ledger-adapter.js';
import { LossService } from '../disputes/losses.js';
import { createDisputeRiskEventWriter } from '../disputes/risk-events.js';
import { EvidenceBuilder } from '../disputes/evidence.js';
import { DisputeService } from '../disputes/dispute-service.js';
import { PaymentsDisputeIngestion } from '../disputes/dispute-ingestion.js';
import { AtoLossReader } from '../disputes/ato-loss-reader.js';
import { createRepresentmentDrafter } from '../disputes/drafter.js';
import { createPaymentsDisputesRouter } from '../disputes/api.js';
import { createPaymentsRiskRouter } from '../api.js';
import { lossIdFor, evidenceIdFor } from '../disputes/ids.js';
import { planRun } from '../simulator/plan.js';
import { selectMerchants, writeRun } from '../simulator/runner.js';
import { writeDisputes } from '../simulator/dispute-writer.js';
import { createSimulatedIssuerDecider } from '../simulator/issuer-decision.js';
import { cleanupRun, countRunRows } from '../simulator/cleanup.js';
import { simRunIdFor } from '../simulator/ids.js';
import { snapshotSafety, countTables } from '../../ato/__tests__/helpers/stack.js';

const tag = randomBytes(3).toString('hex');
const SEED = Number(process.env.PAYMENTS_IT_SEED ?? 1636);
if (!Number.isInteger(SEED) || SEED < 0 || SEED > 9999) throw new Error('PAYMENTS_IT_SEED must be an integer 0-9999');
const ANCHOR_MS = Math.floor(Date.now() / 60000) * 60000;
const RUN_ID = simRunIdFor(SEED, ANCHOR_MS);
const PAID = process.env.PAYMENTS_IT_DRAFTER === '1';
const PAID_CAP_USD = 0.05;
const DAY_MS = 60000;
const TEST_SECRET = randomBytes(32).toString('hex');
const ADMIN = `it3-admin-${tag}-0123456789`;
const RTOKEN = `it3-reviewer-${tag}-0123456789abcdef`;
const ANALYST = { reviewerId: 'it3-analyst' };
const IDENTITY_RE = /BYR-|ctok_|cfp_|adr_|dvk_|ipk_|\b\d{1,3}(?:\.\d{1,3}){3}\b/;
const OTHER_TABLES = ['sellers', 'payments', 'buyer_checks', 'transactions', 'seller_risk_profiles', 'auth_events', 'ato_actions', 'pay_actions'];
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const db = () => getDbOps();
const bus = [];
const clock = { t: ANCHOR_MS + 86400000 };
const now = () => clock.t;
let streaming, ing, disputeIng, service, losses, plan, before, countsBefore, unsubscribe, cleaned = false, router;

const runDisputes = () => queryAllByRun(db(), 'pay_disputes', RUN_ID);
const runLosses = () => queryAllByRun(db(), 'pay_losses', RUN_ID);
const ledgerRowsOf = async (disputes, lossRows) => {
  const keys = new Set([...disputes.flatMap(d => Object.values(d.postings || {}).map(p => p?.postingKey)), ...lossRows.map(l => l.posting?.postingKey)].filter(Boolean));
  const out = [];
  for (const k of keys) out.push(...(await db().query('financial_ledger', "data->>'reference' = ?", [k], 10)).map(rowData).filter(r => r.reference === k));
  return out;
};
const net = (rows, account) => rows.filter(r => r.accountType === account).reduce((s, r) => s + (r.entryType === 'CREDIT' ? 1 : -1) * Math.round(r.amount * 100), 0);
async function waitGroup(group, ms = 45000) {
  const end = Date.now() + ms;
  for (;;) {
    if (Date.now() > end) throw new Error('consumer group did not become Stable');
    const c = group?._kafkaConsumer;
    if (c) { try { const g = await c.describeGroup(); if (g?.state === 'Stable' && g.members?.length) break; } catch { /* forming */ } }
    await sleep(500);
  }
  await sleep(2000);
}

beforeAll(async () => {
  await initializeDb();
  if (getDbBackendType() !== 'postgres') throw new Error('payments-3.integration requires DB_BACKEND=postgres');
  for (const t of [...Object.keys(DISPUTE_TABLES), ...Object.keys(LEDGER_TABLE)]) await db().count(t);   // throws if 028 is missing
  before = await snapshotSafety(db());
  countsBefore = await countTables(db(), OTHER_TABLES);
  streaming = await getStreamingBackend();
  if (getStreamingBackendType() !== 'kafka') throw new Error('payments-3.integration requires STREAMING_BACKEND=kafka');
  unsubscribe = getEventBus().subscribe('*', (event) => { bus.push(event); });

  const ledger = new PaymentsLedger({ getDb: getDbOps, clock: now });   // the REAL FinancialLedger (getLedger) on Postgres
  const riskEvents = createDisputeRiskEventWriter({ getDb: getDbOps, clock: now });
  losses = new LossService({ getDb: getDbOps, ledger, riskEvents, getAudit: () => null, clock: now, log: (m) => console.warn(m) });
  let drafter = null;
  if (PAID) {
    drafter = createRepresentmentDrafter({ env: { PAYMENTS_DISPUTE_DRAFTER: 'true', PAYMENTS_DRAFTER_MAX_PER_RUN: '2', PAYMENTS_DRAFTER_MAX_PER_HOUR: '2', PAYMENTS_DRAFTER_DAILY_BUDGET_USD: String(PAID_CAP_USD) }, redisProvider: () => null, log: (m) => console.warn(m) });
    drafter.budget = new SafetyBudget({ dailyCapUsd: PAID_CAP_USD, redisProvider: () => null, keyPrefix: 'safety:spend:payments_drafter_it', defaultCapUsd: PAID_CAP_USD });   // private, in-memory
  }
  service = new DisputeService({ getDb: getDbOps, ledger, losses, riskEvents, evidence: new EvidenceBuilder({ getDb: getDbOps, clock: now }), decider: createSimulatedIssuerDecider(), drafter, getAudit: () => null, clock: now, log: (m) => console.warn(m) });
  const reviewers = { resolve: async (t) => (t === RTOKEN ? { reviewerId: 'it3-reviewer', active: true } : null) };
  const runtime = { disputes: { service, losses, drafter, status: () => service.status() }, disputesStatus: { enabled: true, reason: null } };
  const app = express();
  app.use(express.json());
  app.use('/d', createPaymentsDisputesRouter({ getRuntime: () => runtime, getReviewerStore: () => reviewers, adminRead: requireSafetyAdminRead({ getToken: () => ADMIN }), adminWrite: requireSafetyAdmin({ getToken: () => ADMIN }), now }));
  app.use('/p', createPaymentsRiskRouter({ getDb: getDbOps, getRuntime: () => runtime, adminRead: requireSafetyAdminRead({ getToken: () => ADMIN }), now }));
  await new Promise(r => { router = app.listen(0, r); });

  ing = createPaymentsIngestion({ getDb: getDbOps, secret: TEST_SECRET, groupId: `payments-ingestion-it3-${tag}`, log: (m) => console.warn(m) });
  await ing.start({ streaming });
  for (const { group } of ing.groups) await waitGroup(group);
  disputeIng = new PaymentsDisputeIngestion({ service, groupId: `payments-disputes-it3-${tag}`, log: (m) => console.warn(m) });
  await disputeIng.start({ streaming });
  await waitGroup(disputeIng.group);

  const merchants = await selectMerchants({ getDb: getDbOps, count: 5, seed: SEED });
  plan = planRun({ runId: RUN_ID, seed: SEED, hasher: createKeyedHasher(TEST_SECRET), merchants, buyers: 60, anchorMs: ANCHOR_MS, minutes: 30, historyDays: 3 });
  await writeRun({ plan, getDb: getDbOps, produce: (topic, key, value) => streaming.produce(topic, key, value) });
  const store = new CheckoutStore({ getDb: getDbOps });
  for (const end = Date.now() + 180000; Date.now() < end;) {
    const rows = (await store.listByRun(RUN_ID)).filter(c => c.ts);
    if (rows.length >= plan.counts.checkouts && rows.every(r => r.issuer)) break;
    await sleep(2000);
  }
  await writeDisputes({ plan, dayMs: DAY_MS, now, sleep: async (ms) => { clock.t += ms; }, produce: (topic, key, value) => streaming.produce(topic, key, value) });
  for (const end = Date.now() + 120000; Date.now() < end;) {
    if (disputeIng.status().eventsReceived >= plan.disputes.length) break;
    await sleep(1000);
  }
}, 600000);

afterAll(async () => {
  try { await disputeIng?.stop(); } catch { /* best effort */ }
  try { await ing?.stop(); } catch { /* best effort */ }
  try { await service?.stop({ timeoutMs: PAID ? 120000 : 5000 }); } catch { /* best effort */ }
  try { await service?.drafter?.stop({ timeoutMs: PAID ? 120000 : 5000 }); } catch { /* best effort */ }
  if (!cleaned) { try { await sleep(1000); await cleanupRun({ getDb: getDbOps, runId: RUN_ID }); console.warn(`[payments-3] safety-net cleanup of ${RUN_ID}`); } catch (err) { console.warn(`[payments-3] safety-net cleanup failed: ${err?.code || err?.message}`); } }
  unsubscribe?.();
  router?.close();
}, 300000);

describe('payments-3 (production stack)', () => {
  it('every planned chargeback was ingested and opened with a balanced SUSPENSE posting and a gated case', async () => {
    const ds = await runDisputes();
    expect(plan.disputes.length).toBeGreaterThan(3);
    expect(ds).toHaveLength(plan.disputes.length);
    expect(service.status().rejected).toBe(0);
    for (const d of ds) {
      expect(d.state).not.toBe('received');
      expect(d.postings.opened).toMatchObject({ status: 'posted', amountCents: d.amountCents });
      const c = rowData(await db().getById('cases', 'case_id', d.caseId));
      expect(c).toMatchObject({ type: 'payments_dispute', sellerId: null, entityId: d.disputeId, runId: RUN_ID });
    }
    const ledger = await ledgerRowsOf(ds, []);
    expect(ledger).toHaveLength(ds.length * 2);
    expect(net(ledger, 'SUSPENSE') + net(ledger, 'SETTLEMENT')).toBe(0);
    for (const r of ledger) expect(r.metadata).toMatchObject({ source: 'payments', simulated: true });
    expect(JSON.stringify(ledger)).not.toMatch(/CHK-|PDS-|PSIM-|SLR-|BYR-/);
  });

  // Runs second (file order), while the drafted disputes are still evidence_due.
  it('paid: at most 2 drafts under the private cap; each stored with its status and codes, identity-free', async () => {
    if (!PAID) return;
    const end = Date.now() + 240000;
    while (Date.now() < end && (service.drafter.status().queued > 0 || service.drafter.status().inFlight > 0)) await sleep(2000);
    const s = service.drafter.status();
    expect(s.done + s.failed + s.timeouts).toBeLessThanOrEqual(2);
    expect(s.chargedUsd).toBeLessThanOrEqual(PAID_CAP_USD + 0.02);
    const evs = await queryAllByRun(db(), 'pay_dispute_evidence', RUN_ID);
    const drafted = evs.filter(e => ['passed', 'rejected', 'failed', 'timeout'].includes(e.draft?.status));
    expect(drafted.length).toBeGreaterThan(0);
    for (const e of drafted) {
      expect(Array.isArray(e.draft.codes)).toBe(true);
      expect(JSON.stringify(e.draft)).not.toMatch(IDENTITY_RE);
    }
    console.warn(`[payments-3] drafts: ${JSON.stringify(drafted.map(e => ({ status: e.draft.status, codes: e.draft.codes, applied: e.draft.applied })))}; charged $${s.chargedUsd}`);
  }, 300000);

  it('analyst walk: approve + submit, edit + approve + submit, accept; a forged reviewer is refused; write-off and refund', async () => {
    const open = (await runDisputes()).filter(d => d.state === 'evidence_due' && Date.parse(d.dueAt) - now() > 4 * DAY_MS).slice(0, 3);
    expect(open.length).toBeGreaterThanOrEqual(2);
    const [a, b, c] = open;
    const versionOf = async (id) => (await service.evidenceStore.get(evidenceIdFor(id))).packet.version;   // a paid draft may have made it v2
    const va = await versionOf(a.disputeId);
    await service.approvePacket({ disputeId: a.disputeId, packetVersion: va, reviewer: ANALYST });
    await service.submit({ disputeId: a.disputeId, packetVersion: va, reviewer: ANALYST });
    const evB = await service.evidenceStore.get(evidenceIdFor(b.disputeId));
    const vb = (await service.editPacket({ disputeId: b.disputeId, packetVersion: evB.packet.version, sections: evB.manualPacket.sections.slice(0, 1), reviewer: ANALYST })).packetVersion;
    await service.approvePacket({ disputeId: b.disputeId, packetVersion: vb, reviewer: ANALYST });
    await service.submit({ disputeId: b.disputeId, packetVersion: vb, reviewer: ANALYST });
    if (c) await service.accept({ disputeId: c.disputeId, reasonCode: 'confirmed_fraud', reviewer: ANALYST });
    const call = (path, body, headers) => fetch(`http://127.0.0.1:${router.address().port}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
    expect((await call(`/d/${a.disputeId}/accept`, { reasonCode: 'confirmed_fraud', reviewerId: 'mallory' }, { 'x-safety-admin-token': ADMIN, 'x-safety-reviewer-token': RTOKEN })).status).toBe(400);
    expect((await call(`/d/${a.disputeId}/accept`, { reasonCode: 'confirmed_fraud' }, { 'x-safety-admin-token': ADMIN })).status).toBe(401);
    const disputed = new Set((await runDisputes()).map(d => d.checkoutId));
    const free = (await new CheckoutStore({ getDb: getDbOps }).listByRun(RUN_ID)).filter(x => x.issuer?.decision === 'approved' && !disputed.has(x.checkoutId));
    const w = await losses.writeOff({ checkoutId: free[0].checkoutId, amountUsd: Math.min(1, free[0].amount), reasonCode: 'confirmed_fraud', reviewer: ANALYST });
    const r = await losses.refund({ checkoutId: free[1].checkoutId, amountUsd: Math.min(1, free[1].amount), reasonCode: 'goodwill', reviewer: ANALYST });
    expect([w.status, r.status]).toEqual(['recorded', 'recorded']);
  });

  it('after the decision delays and deadlines every dispute is terminal; postings balanced; losses, risk events and labels complete', async () => {
    clock.t += 70 * DAY_MS;
    await service.sweep();
    await service.sweep();
    const ds = await runDisputes();
    const ls = await runLosses();
    expect(ds.every(d => ['won', 'lost', 'accepted'].includes(d.state) && d.followUpsDone === true && d.label)).toBe(true);
    for (const d of ds) {
      if (d.state === 'won') expect(d.postings.won.status).toBe('posted');
      else expect(['posted', 'refused']).toContain(d.postings[d.state].status);
      if (d.state !== 'won' && d.postings[d.state].status === 'posted') expect(ls.map(l => l.lossId)).toContain(lossIdFor(d.state === 'accepted' ? 'chargeback_accepted' : 'chargeback_lost', d.disputeId));
    }
    const ledger = await ledgerRowsOf(ds, ls);
    expect(net(ledger, 'SUSPENSE')).toBe(0);
    const debit = ledger.filter(x => x.entryType === 'DEBIT').reduce((s, x) => s + Math.round(x.amount * 100), 0);
    const credit = ledger.filter(x => x.entryType === 'CREDIT').reduce((s, x) => s + Math.round(x.amount * 100), 0);
    expect(debit).toBe(credit);
    const events = (await queryAllByRun(db(), 'risk_events', RUN_ID)).filter(e => e.domain === 'payments' && e.eventType !== 'CHECKOUT_SCORED');
    expect(events.filter(e => e.eventType === 'DISPUTE_LOST')).toHaveLength(ds.filter(d => d.state === 'lost').length);
    expect(events.filter(e => e.eventType === 'LOSS_POSTED')).toHaveLength(ls.length);
    for (const e of events) { expect(e.merchantId).toMatch(/^SLR-/); expect(Object.keys(e)).not.toContain('sellerId'); }
    for (const d of ds.filter(x => x.outcome?.decidedBy === 'simulated_issuer')) expect(d.outcome.model).toBe('sim-issuer-decision-v1');
  });

  // Note: the reader also mirrors any live FUNDS_LOST rows in its window (what the gateway would do anyway); it never writes ATO rows.
  it('the ATO funds_lost mirror is read-only and follows its source', async () => {
    const id = `RE-ATO-FL-it3${tag}`;
    await db().insert('risk_events', 'event_id', id, { eventId: id, sellerId: 'SLR-IT3-NOPE', domain: 'ato', eventType: 'FUNDS_LOST', riskScore: 100, metadata: { amountUsd: 12.34, currency: 'USD', caseId: 'CASE-ATO-IT3', journalEntryIds: [], payoutEventIds: [] }, createdAt: new Date(Date.now() - 60000).toISOString(), runId: `${RUN_ID}-ato`, simulated: true });
    const reader = new AtoLossReader({ getDb: getDbOps });
    try {
      expect((await reader.sync()).mirrored).toBeGreaterThanOrEqual(1);
      expect(rowData(await db().getById('pay_losses', 'loss_id', lossIdFor('ato_funds_lost', id)))).toMatchObject({ amountCents: 1234, source: 'ato_funds_lost', posting: null });
    } finally {
      await db().delete('risk_events', 'event_id', id);
      await reader.sync();
    }
    expect(await db().getById('pay_losses', 'loss_id', lossIdFor('ato_funds_lost', id))).toBeNull();
  });

  it('privacy: no identity value at rest in P3 rows; open overview counts only; nothing on the WebSocket', async () => {
    const rows = [...await runDisputes(), ...await queryAllByRun(db(), 'pay_dispute_evidence', RUN_ID), ...await runLosses()];
    const text = JSON.stringify(rows);
    expect(text).not.toMatch(IDENTITY_RE);
    expect(findPanLike(rows)).toBeNull();
    const o = await (await fetch(`http://127.0.0.1:${router.address().port}/p/overview?hours=720`)).json();
    expect(JSON.stringify(o.data.disputes)).not.toMatch(/PDS-|PLS-|CHK-|SLR-|PSIM-/);
    const leaks = bus.filter(e => /payments\.disputes|PDS-|PDR-|PLS-|PLG-|CASE-PAY-/.test(JSON.stringify(e)) || JSON.stringify(e).includes(RUN_ID));
    expect(leaks).toEqual([]);
  });

  it('no policy, containment or control change; production tables unchanged', async () => {
    const after = await snapshotSafety(db());
    expect(after.policies).toEqual(before.policies);
    expect(after.manifests).toEqual(before.manifests);
    expect(after.controls).toEqual(before.controls);
    expect(await countTables(db(), OTHER_TABLES)).toEqual(countsBefore);
  });

  it('cleanup by runId leaves zero rows (P3 tables, ledger rows by posting key, dispute cases, payments risk events)', async () => {
    await disputeIng.stop();
    await ing.stop();
    await sleep(1000);
    const pre = await countRunRows({ getDb: getDbOps, runId: RUN_ID });
    expect(pre.pay_disputes).toBe(plan.disputes.length);
    expect(pre.financial_ledger).toBeGreaterThan(0);
    expect(pre.cases).toBe(plan.disputes.length);
    await cleanupRun({ getDb: getDbOps, runId: RUN_ID });
    cleaned = true;
    const left = await countRunRows({ getDb: getDbOps, runId: RUN_ID });
    expect(Object.keys(left).sort()).toEqual(['cases', 'financial_ledger', 'pay_actions', 'pay_cards', 'pay_checkouts', 'pay_dispute_evidence', 'pay_disputes', 'pay_ground_truth', 'pay_holds', 'pay_losses', 'pay_scores', 'risk_events']);
    expect(Object.values(left).every(n => n === 0)).toBe(true);
  });
});
```

- [ ] **Step 2: Syntax check and the unit command**

Run: `node --check backend/services/payments/__tests__/payments-3.integration.js && npx vitest run backend/services/payments --exclude '**/*.integration.js'`
Expected: no syntax error; unit tests green. (The integration test is NOT run here: it needs the stack; 14b runs it.)

- [ ] **Step 3: Write the CLAUDE.md section** — insert after the "Payments — prevention (P2)" section (before `## Documentation`):

```markdown
## Payments — disputes & losses (P3)

- **Spec / plan / ledger:** `docs/superpowers/specs/2026-12-16-payments-risk-design.md` (§7) · `docs/superpowers/plans/2026-12-17-payments-3-disputes.md`. Task briefs, reports, reviews and the controller ledger in `.superpowers/sdd/2026-12-17-payments-3-disputes/`.
- **Scope:** delayed chargebacks (simulated) open disputes with a network reason code and a response deadline; each dispute is a case in the existing case queue and moves its amount to `SUSPENSE` through the existing ledger; deterministic evidence + a reason-code-specific manual packet for every dispute; an optional capped LLM drafter (off by default) whose claims must each cite a stored fact; an analyst approves / edits / declines and submits (or accepts) with a per-reviewer token; a seeded SIMULATED issuer decides; won reverses, lost / accepted / missed deadlines post balanced losses; analyst-only write-offs and refunds; ATO `funds_lost` mirrored read-only into one loss view. **No policy was added and no mode, containment or control changed** (registry stays 34).
- **Migration 028** (`028-payments-disputes.pg.sql`, also in `init-postgres.sql`): `pay_disputes`, `pay_dispute_evidence`, `pay_losses`, and the existing ledger's own `financial_ledger` table (no migration had created it; every `ledger.record` failed before). Without it disputes are OFF `migration_028_missing`; ingestion, scoring and prevention are unaffected; `/overview.disputes` is `null` with `disputesMigrationRequired: true`.
- **Ledger:** `FinancialLedger` gains account `FRAUD_LOSS` and types `DISPUTE_OPENED` (SUSPENSE ← SETTLEMENT), `DISPUTE_LOSS` (FRAUD_LOSS ← SUSPENSE), `FRAUD_WRITE_OFF`, `FRAUD_REFUND`; a won dispute writes the `REVERSAL` pair `ledger.reverse()` would write. Postings are idempotent per (dispute, state) or (checkout, kind): a write-ahead pending record, a reference lookup that adopts a pair already written, and `imbalanced` (never re-posted) for a half pair. Refused before any write: non-integer / non-positive / over-maximum cents, a terminal posting without a posted `opened`, a second terminal posting (no posting after a reversal), a reversal of another amount, losses above the checkout amount. Ledger rows carry only an opaque posting key and `{ source: 'payments', postingKind, simulated }` (the ledger read routes are open). The four ledger mutation routes of `/api/financial-platform/ledger/*` now need the admin token.
- **Lifecycle** (core `payment-risk/disputes.js`): `received` (checkout not stored yet) → `opened` → `evidence_due` → `submitted` → `won` | `lost`, plus `accepted`; submission and acceptance are analyst-only, deadlines and decisions system-only. The sweep (15 s) relinks received disputes, escalates the case to CRITICAL 3 simulated days before due, loses a missed deadline, applies the issuer decision 5 simulated days after submission and retries unfinished follow-ups. Each dispute event carries its own simulated day length (`dayMs`).
- **Representment:** facts are stored values only (3-D Secure, liability shift, CVV from an approved `00`, AVS at country level, device / shipping continuity and prior undisputed orders as counts, account age, item class, refunds, amount, date); **delivery proof is `unavailable`** (no fulfilment data exists). `checkPacket` rejects uncited claims, unknown or unavailable facts, invented numbers, delivery / refund / CVV / AVS / 3-D Secure / liability claims without their fact, identifiers and schema drift; analyst edits pass the same check.
- **Drafter:** not an agent — one structured call through a private `LLMClient` (`PAYMENTS_DRAFTER` cost id; no learning, policy engine, POL-004 or judge path). Off unless `PAYMENTS_DISPUTE_DRAFTER` is exactly `true`. Caps: 5 per run, 10 per hour, $0.25/day (Redis `safety:spend:payments_drafter`), $0.02 worst case per draft, 2 attempts, 45 s timeout, $0.01 reserve reconciled 30 s later. A rejected draft is stored with its codes; a timed-out attempt's late result is discarded; failure leaves the manual packet.
- **Simulated issuer:** `simulator/issuer-decision.js` (injected by `server.js`): `p(win) = min(0.9, 0.05 + 0.85 × strength)`, strength recomputed from the submitted packet's cited facts (`config/dispute-evidence-v1.json`), roll = sha256 of the dispute id. Outcomes are labels (`pay-dispute-label-v1`) and are always marked `decidedBy: 'simulated_issuer'`.
- **Losses and signals:** `pay_losses` sources `chargeback_lost`, `chargeback_accepted`, `write_off`, `refund`, `ato_funds_lost` (mirror; basis `ato_recovery`, no posting). Attribution is observable only (reason, band, top factor, liability carrier). `risk_events` `DISPUTE_LOST` and `LOSS_POSTED` are merchant-keyed (no `sellerId`, `riskScore: null`); **risk-profile wiring stays deferred** (user decision). Audit: `payments.dispute_packet_reviewed`, `.dispute_submitted`, `.dispute_accepted`, `.loss_written_off`, `.loss_refunded` (actor = reviewer).
- **API:** admin read `/api/payments/risk/disputes` (`?hours&state&limit&offset`), `/disputes/:id`, `/api/payments/risk/losses`, `/losses/summary`; admin token + `X-Safety-Reviewer-Token` on `POST /disputes/:id/packet/{approve,edit,decline}`, `/disputes/:id/submit`, `/disputes/:id/accept`, `/losses/write-off`, `/losses/refund` (a reviewer named in the body is a 400). Open `/overview.disputes` (counts only) and `/status.disputes` / `/status.drafter` (whitelists). Case queue: `payments_dispute` cases are redacted without the token and refuse the generic status / assign routes (409 `dispute_case_managed`).
- **UI:** `/payments/disputes` (queue + representment editor), `/payments/losses` (loss view, write-off / refund form), a disputes card on `/payments`.
- **Simulator:** `npm run payments:simulate -- --seed N … --disputes [--dispute-day-ms 60000]` produces the planned chargebacks on the compressed clock (the process stays up until the last one); plans are unchanged without `--disputes`. Cleanup also removes the run's disputes, evidence, losses, their ledger rows and dispute cases.
- **Evaluation:** `npm run payments:evaluate-disputes -- [--seeds …] [--write] | --held-out` (free, offline, the real pipeline on a memory db; held-out 1601–1606 write-once).
- **Env:** `PAYMENTS_DISPUTES` (default on), `PAYMENTS_DISPUTE_DRAFTER` (default off), `PAYMENTS_DRAFTER_DAILY_BUDGET_USD` (0.25), `PAYMENTS_DRAFTER_MAX_PER_HOUR` (10), `PAYMENTS_DRAFTER_MAX_PER_RUN` (5), `PAYMENTS_DRAFTER_CALLS_PER_MINUTE` (6). Integration only: `PAYMENTS_IT_SEED` (payments-3 default 1636), `PAYMENTS_IT_DRAFTER=1` (paid case, controller only).
- **Known limits:**
  - Simulated data only; reason codes unverified (JCB invented); the issuer decision is a model, not a network.
  - Single gateway: dispute / loss locks, the sweep, caps and the risk-event hourly cap are per process.
  - No fulfilment data: not-received disputes on physical goods have no delivery fact and mostly lose.
  - A refund posted before a chargeback is lost makes the loss posting refused (`attention: posting_refused:over_amount`): the SUSPENSE amount stays until an analyst resolves it.
  - A received dispute whose checkout never arrives stays `received` (scanned by every sweep).
  - Evidence facts are a snapshot at assembly (a later refund is not in the packet).
  - Audit entries of simulated runs are permanent; the drafter's safety-checkpoint spend is on the shared safety budgets.
  - The integration test publishes to the shared `payments.*` topics while the gateway is stopped: after a run, restart the gateway, let `/status` settle, then `payments:simulate -- --cleanup <the test's PSIM run id>` (its disputes too).
- **Tests:**
  - Unit: the Global Constraints command of the P3 plan (adds `backend/services/case-queue` and `backend/services/financial-platform/__tests__`); UI `npx vite build`.
  - Integration (gateway stopped; Postgres with 026–028; Kafka): `npm run test:integration:payments` runs `payments-1`, `-2`, `-3`.
```

- [ ] **Step 4: Commit**

```bash
git add backend/services/payments/__tests__/payments-3.integration.js CLAUDE.md
git commit -m "test(payments): P3 production-stack integration (free + capped paid draft case); docs: disputes & losses (P3)

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---
### Task 14b: Live verification (controller only — paid, Docker, migration, gateway, Kafka, integration)

**Implementer:** controller only. No subagent runs any step here. Paid budget for P3 ≤ $2 (expected well under $0.20: ≤ 5 live drafts + ≤ 2 integration drafts at ≤ $0.02 worst case each, plus the safety checkpoint on their outputs).

- [ ] **Step 1: Migration 028 (twice, idempotent) and the ledger table**

```bash
cd /Users/ranakhan/ClaudeCodeTest/fraud-detection-dashboard
PSQL="docker exec fraud-detection-dashboard-postgres-1 psql -U fraud_user -d fraud_detection -At"
for i in 1 2; do docker exec -i fraud-detection-dashboard-postgres-1 psql -U fraud_user -d fraud_detection < backend/shared/common/migrations/028-payments-disputes.pg.sql; done
$PSQL -c "select tablename from pg_tables where tablename in ('pay_disputes','pay_dispute_evidence','pay_losses','financial_ledger') order by 1"
$PSQL -c "select count(*) from pg_indexes where tablename in ('pay_disputes','pay_dispute_evidence','pay_losses','financial_ledger')"   # 13 + 4 primary keys = 17
```

Expected: 4 tables, 17 indexes; the second apply prints only "already exists, skipping" notices.

- [ ] **Step 2: Boot with the drafter on the command line (not in `.env`)**

```bash
PAYMENTS_DISPUTE_DRAFTER=true PAYMENTS_DRAFTER_DAILY_BUDGET_USD=0.25 node backend/gateway/server.js > "$SCRATCH/pay3-gateway.log" 2>&1 &
grep -E '^\[(payments|safety)\]' "$SCRATCH/pay3-gateway.log"
```

Expected: `[safety] Initialized: 30 policies …`, `[payments] PAYMENTS_PACK: 4 policies (0 new, shadow), registry now 34`, `[payments] ingestion on …`, `[payments] prevention on …`, `[payments] disputes on (Kafka payments.disputes, group payments-disputes; drafter on)`. Then compare policies / modes / manifests / controls with the Task 0 snapshots (byte-identical; `TS-ATO-*` may differ only in `metrics.production`, compared with `stripProductionEvidence`). `curl -s -o /dev/null -w '%{http_code}' -X POST localhost:3001/api/financial-platform/ledger/record` → 401.

- [ ] **Step 3: Reviewer identity (token to a 0600 file, never printed)**

```bash
npm run safety:reviewers -- --command add --id pay3-a --out "$SCRATCH/pay3-a.token"
```

- [ ] **Step 4: Live run with chargebacks (background; ≈ 13 minutes at 30 s per simulated day)**

```bash
npm run payments:simulate -- --seed 3636 --buyers 150 --merchants 20 --minutes 60 --history-days 14 --disputes --dispute-day-ms 30000 --wait
```

Run it with `run_in_background`. Poll `curl -s localhost:3001/api/payments/risk/status | jq '.data.disputes, .data.drafter'` until `eventsReceived` equals the CLI's `disputesPlanned`. Record: chargebacks by category, drafts by status (≤ 5), `chargedUsd`.

- [ ] **Step 5: Analyst walk through the gateway** (admin token read into a shell variable without echo; reviewer token from the file)

```bash
read -r ADMIN < <(grep -E '^SAFETY_ADMIN_TOKEN=' .env | cut -d= -f2-)
REV=$(cat "$SCRATCH/pay3-a.token")
H=(-H "content-type: application/json" -H "x-safety-admin-token: $ADMIN" -H "x-safety-reviewer-token: $REV")
curl -s -H "x-safety-admin-token: $ADMIN" 'localhost:3001/api/payments/risk/disputes?hours=24&state=evidence_due' | jq '.data.disputes[] | {disputeId, reasonCategory, deadline}'
# per chosen dispute D (read its packet version from GET /disputes/D first):
curl -s "${H[@]}" -X POST "localhost:3001/api/payments/risk/disputes/$D/packet/approve" -d '{"packetVersion":1}'
curl -s "${H[@]}" -X POST "localhost:3001/api/payments/risk/disputes/$D/submit" -d '{"packetVersion":1}'
```

Walk: approve + submit 2 disputes (one whose packet is a passing draft, if any), edit + approve + submit 1, decline a draft 1 (if any draft was applied), accept 1, one write-off and one refund on undisputed approved checkouts of the run (`POST /losses/write-off|refund`). Adversarial checks: a body `reviewerId` → 400; no reviewer header → 401 `reviewerRequired`; an edit with an uncited claim → 422 with codes; a second accept → 409. Unset `ADMIN` and `REV` afterwards.

- [ ] **Step 6: Wait for deadlines and decisions; verify the money**

After the last `dueAt` plus 5 simulated days (`/status.disputes.awaitingIssuer` 0 and no non-terminal dispute of the run):

```bash
RUN=<PSIM-3636_… run id>
$PSQL -c "select data->>'state', count(*) from pay_disputes where data->>'runId'='$RUN' group by 1"
$PSQL -c "with keys as (select p.value->>'postingKey' k from pay_disputes d, jsonb_each(d.data->'postings') p where d.data->>'runId'='$RUN' union select data->'posting'->>'postingKey' from pay_losses where data->>'runId'='$RUN') select data->>'accountType', sum(case when data->>'entryType'='CREDIT' then (data->>'amount')::numeric else -(data->>'amount')::numeric end) from financial_ledger where data->>'reference' in (select k from keys) group by 1 order by 1"
$PSQL -c "select count(*) from financial_ledger where data::text ~ '(CHK-|PDS-|PSIM-|BYR-|SLR-)'"   # 0
```

Expected: `SUSPENSE` nets to 0 (every dispute terminal), `FRAUD_LOSS` equals minus the run's posted losses, every posting balanced; 0 identifier matches. Record `GET /losses/summary?hours=24` (split simulated vs deterministic, recovered), the dispute win rate (simulated), deadline misses, and the ATO mirror count (`/status.disputes.atoMirrored`; equals the `FUNDS_LOST` rows in the lookback window).

- [ ] **Step 7: Privacy checks** — open `/overview` and `/status` contain no `PDS-`, `PLS-`, `CHK-`, `BYR-`, `SLR-`, `PSIM-` or `ctok_`/`cfp_`/`adr_`/`dvk_`/`ipk_`; `GET /api/cases/<CASE-PAY-…>` without the token is redacted; a WebSocket `*` subscriber during a second, small run (seed 3637, `--buyers 60 --merchants 5 --minutes 30 --history-days 3 --disputes --dispute-day-ms 2000`) receives 0 matches for `payments.disputes`, `PDS-`, `PDR-`, `PLS-`, `PLG-`, `CASE-PAY-`, the run id; clean that run with `payments:simulate -- --cleanup`.

- [ ] **Step 8: Offline evaluation reports (free)**

```bash
npm run payments:evaluate-disputes -- --write          # calibration seeds 1101-1106 -> reports/disputes/pay-disputes-calibration.json
npm run payments:evaluate-disputes -- --held-out       # ONCE -> reports/disputes/pay-disputes-held-out-1601-1606.json
git add backend/evaluation/payments/reports/disputes && git commit -m "eval(payments): P3 dispute evaluation, calibration seeds and held-out 1601-1606 (run once, write-once)

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

- [ ] **Step 9: Integration (gateway stopped)**

Stop the gateway; `npm run test:integration:payments` (3 files; the paid case skipped); then `PAYMENTS_IT_DRAFTER=1 npx vitest run --config vitest.integration.config.js backend/services/payments/__tests__/payments-3.integration.js -t "paid"`. Restart the gateway, wait for `/status` `lastIngestedAt` to settle, and clean every re-ingested integration run (`payments:simulate -- --cleanup <PSIM id>`; it also removes their disputes, ledger rows and dispute cases), leaving only the kept runs.

- [ ] **Step 10: Final snapshots and spend**

Compare with Task 0: policies (34, byte-identical apart from `metrics.production` on `TS-ATO-*`), modes, manifests, controls; row counts of `sellers`, `payments`, `buyer_checks`, `transactions`, `seller_risk_profiles`, `auth_events`, `ato_actions`, `pay_actions` unchanged except the kept run's own rows; `cases` grows only by the kept run's dispute cases; `risk_events` only by the kept run's payments rows; `safety_audit_log` by `reviewer.added` (1) + the walk's `payments.*` entries. Spend: `/status.drafter.chargedUsd`, `agent_costs` for `PAYMENTS_DRAFTER`, the integration paid case's charged figure, and the `/api/trust-safety/status` `budget.partitions` deltas; total must be ≤ $2.

- [ ] **Step 11: Record real results in CLAUDE.md and commit**

Append "- **Real results (14b, <date>):**" to the P3 section: migration, boot lines, the kept run (chargebacks by category, drafts by status and codes, chargedUsd), the walk (each action and its outcome), money (SUSPENSE / FRAUD_LOSS nets, balanced, 0 identifiers), losses summary with the simulated / deterministic split, simulated win rate, deadline misses, ATO mirror count, the evaluation numbers (calibration and held-out, both policies, with the disclosures), privacy checks, integration results, snapshots and the total spend. Commit (`docs(payments): record P3 real results …` with the trailer).

---

## Self-review (done while writing; fixed inline)

- **Spec coverage:** every row of the coverage table maps to a task; §7's "dispute cases appear in the existing case queue" (Task 6), "every claim must cite a stored field, or the draft is rejected" (Tasks 7, 8), "submission is always analyst-initiated" (Tasks 2, 9, 11), "the outcome becomes a training label" (Tasks 6, 9), "idempotent per dispute and state" (Tasks 4, 6), "write-offs and refunds are analyst-only" (Tasks 5, 11), "ATO `funds_lost` … one loss view with attribution by pattern and source" (Tasks 5, 11, 12; pattern = observable, ruling 8), §9 emitted kinds (Tasks 5, 6), §10 pages (Task 12), §11 adversarial money paths (Tasks 4, 5, 6, 9, 11) and identity paths (Tasks 7, 8, 11, 14a), §12 constraints (Global Constraints).
- **P2 lessons:** L1/L2 drafter is not an agent and evidence never depends on the LLM (Tasks 7, 8); L3 caps per run / hour / Redis day / per draft / attempts, late reconcile on an exact cost id, failure-open to the manual packet (Task 8); L4 attempt id guard and settle-once (Task 8), enablement read once (Tasks 8, 10); L5 simulated decisions split and disclosed (Tasks 5, 11, 12, 13); L6 key-set assertions updated in Tasks 1, 4, 6; budget ≤ $2 controller-only (14b).
- **Placeholders:** none (every code step carries its code; 14b's measured numbers are recorded at run time by design).
- **Type consistency:** `PaymentsLedger.post({ kind, ref, amountCents, maxCents, prior, simulated })` (Tasks 4, 5, 6); `LossService.capacityCents({ checkout, exceptLossId })` (Tasks 5, 6); `DisputeService` methods and `withLock` (Tasks 6, 8, 9, 11, 13, 14a); `EvidenceBuilder.assemble({ dispute })` (Tasks 7, 6 injection, 10, 13); drafter `enqueue(job, { onStart, onSettled })` (Task 8 both sides); decider `decide({ dispute, evidence })` (Tasks 6, 9, 13); `DISPUTES_STATUS_KEYS` cover `component.status()` (Task 10 test); `postingKeyFor`, `lossIdFor`, `evidenceIdFor`, `disputeCaseIdFor` (Task 4) used unchanged downstream.
