# ATO-3 — Recovery & Notifications (Recovery Cases with a Guarded Checklist, Journal Rollback, Second Reviewer, Case-Bound Payout Holds, `funds_lost`, Seller Notifications via Mailpit, `ato_lock` Appeals, Watch Boost, Recovery Cases Page) — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let an analyst return a taken-over seller account to its owner through a server-enforced checklist (freeze → re-verify → reset → roll back → release → unlock). Unlock and bank rollback need a second reviewer. Every step goes to the phase e audit log. Sellers are told about security events by real email delivered to a local Mailpit container, and every message is recorded in `seller_notifications`. Nothing in ATO-3 changes a policy, containment mode or control: recovery is analyst-driven, not a policy action.

The work has six parts:
- A domain-neutral recovery state machine and delivery queue in the account-security core.
- Seller wiring: the recovery service, case-bound payout holds, settlement and `funds_lost`, rollback by compensating journal entries, and analyst labels for promotion evidence.
- Notifications: templates, recipient guard, retry queue, nodemailer transport and Mailpit as the 13th Docker service.
- Ingestion changes: sensitive changes are blocked while an account is `RECOVERING`, the notifier hook, and a declarative 14-day watch boost after unlock.
- An `ato_lock` appeals target, plus three ATO-2 carry-over fixes.
- A Recovery Cases page, an integration test on the production stack and the controller's live verification.

**Architecture:**
- `backend/agents/core/account-security/` (domain-neutral, never names the seller domain):
  - `recovery-machine.js`: pure, guarded transitions (`planTransition`), steps, actions and second-reviewer rules.
  - `delivery-queue.js`: `DeliveryQueue`, a bounded retry queue with backoff, an attempt timeout and failure counters. `enqueue()` never blocks and never throws.
  - `sessions.js` gains `listActive`. `devices.js` gains `listAll`. `fields.js` becomes the single home of `errorCode` (F5).
- `backend/services/ato/` (seller wiring):
  - `recovery/case-store.js` (`RecoveryCaseStore` over `cases`), `recovery/service.js` (`RecoveryService`), `recovery/views.js`.
  - `settlement.js` (pure payout classification) and `config/ato-recovery-v1.json`.
  - `payout-holds.js` gains case-bound holds: bind, create, release and list by case, plus a shared hold-audit helper.
  - `notifications/` holds `templates.js`, `recipients.js`, `store.js`, `transport.js` (nodemailer, loaded lazily), `notifier.js` (`SellerNotifier`) and `mailpit.js` (the API client used for cleanup).
  - `watch.js` + `config/ato-watch-v1.json`: the boost after unlock, capped at grey.
  - `recovery-api.js`, mounted at `/api/ato/security/recovery`.
  - `boot.js` attaches notifications and recovery, both failure-isolated.
- `backend/services/ato/simulator/identity-verifier.js`: the simulated re-verification. It is simulator-side, may read ground truth, and the gateway injects it.
- `backend/services/trust-safety/appeals/`: new target type `ato_lock`.
- Migration 024: `seller_notifications`, plus indexes for recovery cases, case-bound holds, funds-lost risk events and recovery labels (all cleanup by runId).
- Core safety (additive only):
  - `AUDIT_EVENT_TYPES` gains `account_security.recovery_step` and `account_security.funds_lost`.
  - `LabelStore.add` accepts an optional `runId`/`simulated`.
- `docker-compose.yml`: `mailpit` service (pinned tag, 127.0.0.1-bound, healthcheck).

**Tech Stack:** Node.js ES modules, Express, PostgreSQL 16 via `db_ops` (database factory), KafkaJS through the streaming factory, vitest 4, `nodemailer@10.6.6` (already installed and committed by the controller: `787d7a6`), Mailpit (SMTP 1025 / UI and API 8025); React 19 + Tailwind + lucide-react. No LLM call anywhere in ATO-3 ($0).

**Spec:** `docs/superpowers/specs/2026-12-12-ato-design.md`. Scope:
- §1: the success criteria for recovery and notifications.
- §2: the ATO-3 row.
- §8 in full.
- §11: the Recovery Cases page.
- §12 and §13.

ATO-4 (model, campaigns, benchmark, fairness/coverage) is out of scope.

Prior plan whose structure, Global Constraints and Task 0 / final-split conventions are mirrored: `docs/superpowers/plans/2026-12-13-ato-2-prevention-kill-chain.md` (ledger `.superpowers/sdd/2026-12-13-ato-2-prevention-kill-chain/progress.md`, final review `final-review.md`).

**Coverage of the spec:**

| Spec item | Task |
|---|---|
| §8 recovery case `OPEN → IN_REVIEW → RESOLVED`, guarded checklist, every step audited | 2, 8, 9, 11 |
| §8 freeze (RECOVERING, revoke sessions, hold payouts, block sensitive changes) | 5, 7, 8 |
| §8 re-verify (simulator decides; attacker-initiated fails) | 8, 10 |
| §8 reset (password, MFA, devices except confirmed) | 8 |
| §8 rollback (grouped by session, analyst selects, compensating entries, `funds_lost`) | 7, 9 |
| §8 release to the restored bank account | 7, 9 |
| §8 unlock (`ACTIVE`, `watchUntil` + 14 d, boosted scoring, step-up on sensitive changes) | 6, 9 |
| §8 second reviewer on unlock and bank rollback (per-reviewer tokens) | 2, 9, 11 |
| §8 `ato_lock` appeals target | 12 |
| §8 notifications (Mailpit, nodemailer, `seller_notifications`, events, previous contact, retry queue, failure counter, no secrets/links, `@example.test` only) | 1, 3, 4, 5, 8, 9, 14 |
| §7 promotion evidence from analyst outcomes (deferred from ATO-2) | 9 |
| §11 Recovery Cases page | 11, 15 |
| §12 unit + integration + live verification | every task, 16a, 16b |
| ATO-2 carry-overs (REVIEW mapping, KB namespace, holds by case) | 7, 13 |

## Controller rulings (binding, from the brief)

- **R1 Modes untouched.**
  - ATO-3 adds **no policy rows**: recovery is analyst-driven, not a policy action (plan-writer ruling 20).
  - The 29 existing policies, every containment mode and the controls stay byte-identical. The one exception, the evidence refresh on the 4 `TS-ATO-*` rows, is set out in plan-writer ruling 16.
  - No task, and not the controller, ever calls `/mode`, `/rollback`, `PATCH`/`POST /policies` or `POST /auto-demotion/run`.
- **R2 Recovery state machine per spec §8.**
  - The steps are freeze → re-verify → reset → roll back → release → unlock. Transitions are guarded server-side in a domain-neutral core module (`account-security/recovery-machine.js`, no seller naming). The seller wiring lives in `services/ato/recovery/`.
  - The case lives in the existing case queue (`OPEN → IN_REVIEW → RESOLVED`); its representation is in plan-writer ruling 2.
  - Every step is an audit entry via `notifyAudit` (never awaited, failure-isolated, no PII).
  - Analyst-only: every mutating recovery route needs the admin token **and** a per-reviewer token (phase e).
  - Unlock and bank rollback need a second reviewer distinct from the case's first reviewer, enforced server-side. Tests cover same-reviewer rejection, a missing reviewer token, and the admin token alone (it never counts as a reviewer: ruling 4).
  - Freeze uses the existing `PayoutHoldStore`. Freeze holds are **case-bound**: they never expire at 72 h while the case is open (ruling 5).
  - Ingestion blocks sensitive changes while the account is `RECOVERING` (ruling 12).
- **R3 Rollback.**
  - Journal entries in the suspect window are grouped by session, and the analyst selects which to undo.
  - Each undo appends a compensating entry (`compensates` → the original id). The journal stays append-only (tested).
  - A bank change with a settled payout records `funds_lost` on the case and emits one `risk_events` row (domain `ato`, `FUNDS_LOST`, amount + ids only).
  - "Settled" is defined against the real payout data model (ruling 6).
  - A double rollback of the same entry is rejected; a same-case retry is idempotent (ruling 8). Both are tested.
- **R4 Re-verify is simulated.**
  - A simulator-side verifier (`backend/services/ato/simulator/identity-verifier.js`, which may read ground truth) decides: the owner passes ~98%, and attacker-initiated recovery fails.
  - Recovery code never reads ground truth: the label wall entries are extended to every new module.
  - Live traffic with no verifier uses analyst attestation with a reason code (ruling 9).
- **R5 Unlock.**
  - Unlock sets state `ACTIVE` and `watchUntil = now + 14 days`, which brings boosted scoring and step-up on sensitive changes.
  - The boost is declarative (`config/ato-watch-v1.json`, versioned) and the scoring core stays label-blind.
  - The boost can raise low to grey but never to high, so it **cannot** raise benign high above what calibration v4 accepted. Task 6 measures this on held-out seeds 401–406.
  - In shadow the boost only changes would-have records.
- **R6 Appeals.** Phase e appeals gain the target type `ato_lock`. The appeals model has no DB constraint on target types (verified: `021-ai-trust-safety-e.pg.sql`), so no migration is needed. An appeal on an `ato_lock` routes to the seller's open recovery case, else to the lock case (ruling 18). Tested.
- **R7 Notifications.**
  - Mailpit is the 13th Docker service: SMTP 1025 and UI 8025, both bound to 127.0.0.1, a pinned tag and a healthcheck.
  - `nodemailer` is already installed (controller, `787d7a6`); no subagent installs anything.
  - `seller_notifications` (migration 024: idempotent, init-postgres block, boot without the migration isolated) records every message and its delivery status.
  - Events follow spec §8. Email changes are also sent to the **previous** address.
  - Sends go through a bounded retry queue with backoff and a visible failure counter, and never block the security action (tested with a hung and a failing transport).
  - Templates carry no secrets and no account-acting links. The sender rejects any recipient outside `@example.test` (tested).
  - SMTP config comes from env with safe local defaults (`SMTP_HOST=127.0.0.1`, `SMTP_PORT=1025`), documented in `.env.example` only.
  - Unit tests use a stub transport. Only the controller sends real mail (16b).
- **R8 Notifications in shadow.**
  - Identity events that actually happened send. Every real recovery step sends.
  - Would-have actions never send (ruling 13).
  - Simulated runs: notification rows carry `runId` and are removed by cleanup (`RUN_TABLES`). The run's Mailpit messages are deleted through the Mailpit API during cleanup.
- **R9 Promotion evidence.** Recovery outcomes label the related action records (confirmed ATO → `violation`, false positive → `benign`) through the existing label store, from the analyst's outcome only, never from ground truth (ruling 16).
- **R10 Carry-overs.**
  - (a) The `/evaluate` router maps agent `REVIEW` to a pending-review outcome and opens a review case.
  - (b) The invalid `ato` knowledge write is removed (it never succeeded), so the unhandled rejection is gone.
  - (c) The recovery API reads holds by case, and the timeline merges case-bound holds.
  - Each behaviour change is pinned by tests (Tasks 7, 13).
- **R11 UI.**
  - `/ato/recovery` in the Account Security sidebar group shows the queue, a checklist with guarded step buttons, a rollback picker grouped by session, the second-reviewer gate, and a notification log with masked recipients.
  - Dark Tailwind and lucide-react. Seller-provided text is rendered only as React children.
  - Admin data sits behind the token. Open routes serve aggregates only, keeping the status whitelist and the overview cache.
  - The reviewer token follows the existing phase e pattern (`adminToken.js` `loadReviewerToken`/`reviewerHeaders`). The second reviewer pastes their token into a one-time field that is never stored.
- **R12 Integration (16a) + live (16b).**
  - The integration test runs on the production stack with Mailpit. It covers:
    - a simulator run with attacks;
    - opening a recovery case and walking every step with two reviewer tokens;
    - journal compensations and `funds_lost`;
    - notifications delivered to Mailpit (checked through its API) with no secrets and no links;
    - audit entries;
    - no policy, containment or control change;
    - cleanup to zero rows.
  - 16b is controller-only: Mailpit up, migration 024, gateway restart, real mail.
  - $0 paid budget: no ATO-3 path calls an LLM (ruling 24).
- **R13 Sizing:** 16 numbered units (ruling 1), so no ATO-3a/3b split.
- Everything in the ATO-1/2 Global Constraints still holds, updated for branch `feature/ato-3`. Adding the Mailpit service is approved by the spec; no other Docker change is made.

## Plan-writer rulings (for the controller to accept or reject)

1. **Task layout.** Task 0 (controller) + Tasks 1–15 + Task 16 (16a subagent / 16b controller) = 16 numbered units (R13).
   - The order is: storage (1), the two core primitives (2, 3), notifications (4), ingestion hooks (5), watch boost (6), holds and settlement (7), the recovery service (8, 9), the verifier (10), API and boot (11), appeals (12), carry-overs (13), Mailpit (14), UI (15).
   - Tasks 2, 3, 12, 13 and 14 have no dependency on each other.
2. **Recovery case representation (R2).** A recovery case is a `cases` row with:
   - `type: 'account_security'` (the existing `ACCOUNT_SECURITY_CASE_TYPE`), `checkpoint: 'ATO_RECOVERY'`, `caseKind: 'ATO_RECOVERY'`;
   - id `CASE-ATO-<12 upper-case hex>`, which matches `ATO_CASE_ID_RE`.

   Why:
   - The existing admin gate and redaction (`case-queue` `GATED_CASE_TYPES`) and the `PayoutHoldStore` case validation (`type === 'account_security'`, id format, same seller) apply unchanged.
   - The queue already filters by checkpoint (`GET /api/cases?checkpoint=ATO_RECOVERY`).

   Guards in `case-queue/index.js`:
   - The generic `PATCH /:caseId/status` and `/assign` answer **409 `recovery_case_managed`** for `checkpoint === 'ATO_RECOVERY'`, so only the recovery API moves a recovery case. Notes stay allowed.
   - Without the token, recovery cases also lose `recovery`, `firstReviewer`, `reviewers`, `resolution`, `sourceCaseId` and `sourceAppealId`.

   *Alternative:* a new `type: 'ato_recovery'`. It would need a second gate, redaction and hold-validation change.
3. **State machine (R2; core `recovery-machine.js`).**
   - Steps: `OPENED → FROZEN → REVERIFIED → RESET → ROLLED_BACK → RELEASED → UNLOCKED`, plus terminal `CLOSED`.
   - Actions and their source steps:
     - `freeze` OPENED;
     - `reverify` FROZEN;
     - `reset` REVERIFIED;
     - `rollback` RESET (second reviewer when the selection is sensitive, i.e. contains a bank entry);
     - `release` ROLLED_BACK;
     - `unlock` RELEASED (second reviewer, outcome `recovered`);
     - `close_false_positive` from OPENED / FROZEN / REVERIFIED (second reviewer when the account is frozen, because it unlocks; outcome `false_positive`);
     - `abort` from any non-terminal step (outcome `aborted`).
   - A failed re-verification stays `FROZEN`. The analyst may retry up to `maxReverifyAttempts` (5) or abort.
   - Case status: `OPEN` until freeze, `IN_REVIEW` from freeze, `RESOLVED` at `UNLOCKED`/`CLOSED`.
   - A case cannot skip, repeat or reverse a step. A second `rollback` is `invalid_transition` (409).
4. **Reviewer identity (R2).**
   - Every mutation needs `X-Safety-Admin-Token` (authorisation) **and** `X-Safety-Reviewer-Token`, resolved through the phase e `ReviewerStore`. The token gives the identity; an inactive or unknown token is 401.
   - The **admin token alone never counts as a reviewer**, first or second. It is one shared secret held by every operator, so it cannot show that two distinct people acted.
   - The opener is the case's `firstReviewer`.
   - Second-reviewer actions need `normalizeReviewer(actor) !== normalizeReviewer(firstReviewer)`, where `normalizeReviewer` is reused from `governance/reviewer-store.js` (F5). They are: unlock, a rollback with a bank entry, and a false-positive close after freeze.
   - A case without a `firstReviewer` fails closed (`second_reviewer_unverifiable`, 403).
   - The case accumulates `reviewers` (normalised), the field the appeals second-reviewer check reads.
5. **Freeze holds are case-bound (R2).**
   - Freeze binds every `HELD` hold of the seller to the case (`bindToCase`). It also creates a case hold (`createCaseHold`, id `HLD-<sha(chld:caseId:eventId)>`) for every **pending** payout in the window that has no `HELD` hold.
   - A case-bound hold has `caseBound: true` and the sentinel `expiresAt = '9999-12-31T23:59:59.999Z'` (`CASE_BOUND_EXPIRES_AT`). The sweeper's `(status, expiresAt < now)` scan therefore never sees it and it never expires while the case lives. This keeps controller ruling m3: no extra read per row, nothing crowds the scan.
   - The release step releases every hold bound to the case (`releaseByCase`, reason `recovery_release`, `releasedToLast4` = the restored bank's last4). A false-positive close releases them too (`recovery_false_positive`).
   - An aborted case keeps its holds bound; a later recovery case of the seller re-binds them.
   - The ATO-2 `extend()` (30-day cap, `account_security` case) is unchanged.
6. **"Settled" (R3), against the real data model.** ATO never touches the live `payouts` table (ATO-2 ruling 10): simulated payouts are `PAYOUT_REQUESTED` auth events with an `amount`. At time `at`, a payout event is:
   - `blocked` if ingestion marked it `blocked` (requested while `RECOVERING`, ruling 12): never paid;
   - `held` if a hold on it (`holdIdFor(eventId)` or a case hold) is `HELD`;
   - `settled` if `releaseTs + settlementDelayMs ≤ at`, where `releaseTs` is the latest `releasedAt` of an `EXPIRED`/`RELEASED` hold on it, else the request `ts`;
   - `pending` otherwise.

   The details:
   - `settlementDelayMs` = 24 h (`config/ato-recovery-v1.json`, versioned).
   - Freeze classifies the window's payouts at the freeze time and stores the snapshot on the case (≤ 500). Pending payouts are then held.
   - For a bank journal entry B, the funds at risk are the payouts with `B.ts ≤ ts <` the next bank entry's ts (or the window end). Only the settled ones are lost.
7. **Bank rollback and `funds_lost` (R3).**
   - The bank **details** are always restored, even when money already settled. Leaving the attacker's account in place would route the next payout to the attacker.
   - The money that settled to the attacker's account cannot be rolled back, and that is the meaning of spec §8's "cannot be rolled back". The case records `recovery.fundsLost = { amountUsd, journalEntryIds, payoutEventIds, riskEventId }`.
   - One `risk_events` row per case (`RE-ATO-FL-<sha(caseId)>`, idempotent) is written **directly through the database factory**: `{ domain: 'ato', eventType: 'FUNDS_LOST', riskScore: 100, metadata: { amountUsd, currency: 'USD', caseId, journalEntryIds, payoutEventIds }, runId, simulated }`.
   - `emitRiskEvent` is **not** used. It publishes the full event to the open WS bus (`risk:event`) and recalculates the seller's risk profile through the legacy `database.js`. A later recalculation triggered by any other event of the seller includes the row, which is the intended Payments Risk signal.
   - Audit `account_security.funds_lost` (amount + ids).
   - *Alternative:* skip compensating the bank entry. Rejected: the attacker would keep the payout destination.
8. **Compensation ids (R3).**
   - `JRN-RB-<sha256(entryId)[0..20]>`: one compensation per original entry, ever.
   - A same-case retry after a partial failure finds the compensation with its own `caseId` and skips it (idempotent).
   - Anything else is `already_compensated` (409), checked for every selected entry before any write.
   - The journal trigger / `journal_entry_exists` backs this at storage level.
   - Entries are compensated newest first, so the final value of a field changed twice is the oldest entry's `before`.
9. **Re-verify (R4).**
   - `RecoveryService` receives an optional `verifier` with `verify({ caseId, accountId, attempt, claimantDeviceId, identity }) → { status: 'passed'|'failed'|'unavailable', reason, confirmedDeviceIds }`.
   - The gateway injects `createSimulatedIdentityVerifier` (boot never imports the simulator: label wall, the scheduler pattern). It answers only for `simulated` identities:
     - a claimant device among the attacker devices (derived from the label's **event** ids → `auth_events.deviceId`, so a hijacked victim session does not taint the owner's device) fails;
     - otherwise the owner passes with a deterministic 98% roll.
   - Both failures use the same reason (`claimant_not_verified`), so the reason never separates an attacker from an unlucky owner (no label leakage).
   - `unavailable` (no verifier, or not a simulated identity) → the analyst path: `attestation.reasonCode ∈ ['id_document_checked', 'support_callback_verified', 'kyc_provider_verified']`, `method: 'analyst_attestation'`.
   - The claimant device is given as the 12-character device prefix the timeline shows. It must match exactly one of the seller's devices.
10. **Reset.**
    - `passwordChangedAt = now`, `passwordResetRequired: true`.
    - MFA `{ enabled: false, method: null, resetAt }`, with one analyst journal entry `JRN-RS-<sha(caseId)>` (field `mfa`).
    - Every device of the seller except the confirmed ones gets `loginCount: 0`, `trust: 'new'`, `trustResetAt`, `trustResetCase`.
    - `identityFieldValue(field, identity)` moves from `ingestion.js` (`journalValue`) to `identity-store.js` (F5).
11. **Watch boost (R5).**
    - `config/ato-watch-v1.json`: `{ boostPoints: 15, capBand: 'grey', stepUpTypes: [PASSWORD_RESET_COMPLETED, EMAIL_CHANGED, PHONE_CHANGED, MFA_RESET, BANK_CHANGED] }`.
    - While `event.ts < identity.watchUntil`, prevention's effective band becomes `max(band, min(bandFor(score + boost), capBand))`, and a step-up type is raised to at least grey (the step-up rule fires when there is a session). The reason codes gain `watch_active` / `watch_boost`, and the action record gains `watchVersion`.
    - The boost is applied in `_decide` only, so it never routes an event to the paid grey-zone reviewer.
    - Ingestion hands `identity.watchUntil` to prevention (no extra read).
    - Benign high is unchanged by construction. Task 6 measures it (benign effective-high rate, grey rate, step-ups per 1,000 benign logins) with every seller watched, on held-out 401–406.
12. **Blocking while `RECOVERING`.**
    - Ingestion marks `blocked: 'account_recovering'` on `EMAIL_CHANGED`, `PHONE_CHANGED`, `MFA_RESET`, `BANK_CHANGED`, `PASSWORD_RESET_COMPLETED` and `PAYOUT_REQUESTED`. It writes no journal entry or identity change for them, and a blocked payout is never paid (ruling 6).
    - A `LOGIN_SUCCESS` creates its session as `REVOKED` (`revokedReason: 'account_recovering'`).
    - Detection continues: scoring, kill chain and would-have records are unchanged.
    - This is the only ingestion behaviour change, and it applies only to identities an analyst froze.
13. **Notifications and shadow (R8).** The decision table:

    | Kind | Trigger | Sends while every ATO policy is shadow |
    |---|---|---|
    | `new_device_sign_in` | `LOGIN_SUCCESS` on a device first seen by this event | yes (it happened) |
    | `email_changed` | an applied change | yes: current **and previous** address |
    | `phone_changed` | an applied change | yes: email on file (no SMS: spec non-goal) |
    | `mfa_changed` | an applied change | yes |
    | `bank_changed` | an applied change | yes |
    | `step_up_issued` | a challenge actually issued (`applied`, block mode) | **never in shadow** (no challenge exists) |
    | `account_locked` | recovery freeze (analyst action) | yes |
    | `recovery_step` | reverify (passed or failed), reset, rollback, release | yes |
    | `recovery_complete` | unlock, false-positive close after freeze | yes |

    - Would-have actions (step-up, revoke, hold, lock) **never** send.
    - Identity events older than 1 h at ingestion are not notified (`maxEventAgeMs`), so simulator history days do not flood the mailbox.
    - Recovery notifications go only to the identity's email **after** the step, never to a contact being rolled back.
14. **Delivery (R7).** Core `DeliveryQueue` defaults:
    - max 500 queued, 3 attempts, backoff 2 s / 10 s / 60 s, a 10 s attempt timeout, concurrency 2.
    - `enqueue()` is synchronous and returns a boolean; a full queue drops the job (`dropped` + a `DROPPED` row).

    Rows:
    - Statuses `QUEUED | SENT | FAILED | REJECTED | DROPPED`.
    - Id `NTF-<sha256(kind:sourceRef:recipient)[0..20]>`, idempotent under re-delivery: a `SENT` row is never sent again.
    - The queue is in memory. A row still `QUEUED` when the gateway crashes stays `QUEUED` (documented limit).
15. **Status visibility.** `/status.notifications` and `/status.recovery` are on the **open** `/status` whitelist: counts and codes only, no ids.
    - Precedent: the ATO-2 controller ruling that kept the reviewer counters open.
    - The brief says "admin status". The controller may move both components behind the token (one route change). Recipients, ids and subjects are admin-only (`/recovery/notifications`).
16. **Labels (R9) and their one policy-row consequence.**
    - At `unlock` (`recovered`) and `close_false_positive`, every ATO action record of the seller in the suspect window (≤ 500) gets one label:
      - `verdictId = actionId` (`label-metrics` keys "latest wins" on verdictId, so each action counts once);
      - `caseId`, `policyId`, `policyVersion`, `predicted: true`;
      - `label` `violation` | `benign`;
      - `checkpoint: 'account_action'`, `source: 'ato_recovery'`;
      - `reviewer` = the acting reviewer, plus `runId`/`simulated`.
    - `aborted` writes none. Labelling is idempotent, failure-isolated, and never blocks the step; it is recorded as `recovery.labels`.
    - **Consequence:** the gateway's scheduled auto-demoter calls `recordProductionEvidence` for every policy with labels. It will add or refresh `metrics.production` on the 4 `TS-ATO-*` rows. No mode can change: they are `shadow`, and `DEMOTE_ONE` has no step below shadow.
    - Snapshot rule (16a/16b): the 25 non-ATO rows stay byte-identical. The 4 `TS-ATO-*` rows are identical **after stripping `metrics.production`**.
    - *Alternative:* label only non-simulated cases. Rejected: no evidence would ever accrue on this platform.
17. **Cleanup (R8).** `RUN_TABLES` gains:
    - `seller_notifications` (missing table → 0, like the 023 tables);
    - the run-tagged rows of `safety_labels`, `risk_events` and `cases`. Only `simulated === true` rows are deleted; a non-simulated row tagged with the run stops the cleanup before anything is deleted (`shared_row_not_simulated`).

    This also closes the ATO-2 m9 gap for executor cases. `cleanupRun({ ..., mailbox })` deletes the run's Mailpit messages (Mailpit tag `ato-run-<runid lower-case>` from the `X-Tags` header). Failure-isolated: reported as `mailpit: { deleted } | { error }`.
18. **`ato_lock` appeals (R6).**
    - `targetId` is a `CASE-ATO-…` case id: the lock case or a recovery case. It appears in the `account_locked` email as a case reference, which is not an account-acting link.
    - The target resolves only for an `account_security` case of that seller that is still enforcing:
      - a recovery case whose identity is `RECOVERING` and that is not resolved; or
      - an unresolved lock case (`recommendedAction: 'LOCK'`).
    - Routing: `appeal.caseId` = the seller's open recovery case if one exists, else the target case.
    - The appeal's `priorReviewers` also include that case's `firstReviewer`, `reviewers` and `resolution.reviewer`, so a reviewer who worked the case cannot decide the appeal.
    - An overturned `ato_lock` appeal returns `nextStep: { kind: 'human_route', route: 'POST /api/ato/security/recovery/cases/:caseId/close or /unlock' }`. Nothing is unlocked automatically (spec: lock, rollback and unlock are analyst-only).
19. **Carry-overs (R10).**
    - (a) Agent `REVIEW` → `outcome: 'PENDING_REVIEW'`, risk event `ATO_REVIEW`, and a case with `decision: 'REVIEW'`. That is the agent contract: base-agent downgrades to `REVIEW` for human review. `ALLOW`/`CHALLENGE`/`BLOCK` and the missing-decision fallback to `BLOCK` are unchanged.
    - (b) The `addKnowledge('ato', …)` block in `ATODetectionAgent.observe` is removed. `ato` is not a valid namespace, so the write always threw (an unhandled rejection) and never stored anything. Removing it keeps the knowledge base byte-identical. Using `decisions` instead would start writing new live KB rows.
    - (c) The recovery case detail reads holds by case (`listByCase`). The timeline merges the seller's case-bound holds (`listCaseBoundBySeller`, bounded by the sentinel `expiresAt`), so a hold kept by a recovery case never falls out of the 30-day window.
20. **Recovery is outside the policy layer.** Recovery actions are human analyst actions:
    - They are not policy modes, and the safety kill switch (which forces every *policy* to shadow) does not gate them.
    - No policy row is added: a `TS-ATO-RECOVERY` policy would have no automatic action and would only show as an unmapped coverage error.
    - Freeze and reset mutate live sessions, identities and devices only for the seller an analyst chose. That is why both tokens are required.
21. **Privacy.**
    - No new WS event, and nothing recovery-related is published to the bus.
    - Admin routes return masked identity values (`mask.js`) and masked recipients.
    - Open routes return counts only: `/overview.recovery` (cached, degrades to null) and `/status`.
    - Audit summaries carry codes, counts and booleans; keys never contain `session`, `auth`, `passw` or a `…key` suffix.
22. **Env.** `.env` is untouched. `.env.example` documents `ATO_NOTIFICATIONS=true`, `SMTP_HOST=127.0.0.1`, `SMTP_PORT=1025`, `ATO_NOTIFY_FROM=security@marketplace.example.test`, `MAILPIT_API_URL=http://127.0.0.1:8025`, `ATO_RECOVERY=true` and `ATO_RECOVERY_SIM_VERIFIER=true`.
23. **Mailpit details not verifiable offline.** Task 0 verifies these against the registry and the docs; 16b confirms them live:
    - the image tag (`axllent/mailpit:v1.27.10` is the placeholder pin);
    - `/mailpit readyz` as the healthcheck;
    - the API routes `GET /api/v1/search?query=`, `GET /api/v1/message/{ID}` and `DELETE /api/v1/messages` (body `{ IDs }`);
    - `X-Tags` tagging.

    If the tag header is unsupported, cleanup falls back to deleting by the Mailpit message ids found with `search?query=to:<recipient>` for the run's recipients (the client implements both).
24. **$0.**
    - Recovery cases are inserted directly, so the case-queue `POST /` path, which triggers the AlertTriage agent (an LLM call), is not used.
    - Appeals, notifications and the verifier make no LLM call.
25. **Snapshot rule (16b):**
    - Policies: 25 rows byte-identical; 4 `TS-ATO-*` rows identical without `metrics.production` (ruling 16).
    - Containment and controls are identical.
    - Row counts after cleanup equal the baseline for `sellers`, `ato_events`, `profile_updates`, `payouts` and `seller_risk_profiles`. `cases`, `risk_events`, `safety_labels` and `seller_notifications` may grow only by the rows of the **kept** live run's recovery walk (counted and reported).
    - `safety_audit_log` grows by `account_security.recovery_step` / `funds_lost` / `payout_hold_changed` entries (and any `reviewer.added`).

## Global Constraints

- **Code and database:**
  - ES modules only.
  - Database access only through the database factory (`getDbOps`, passed as `getDb`), with every `db_ops` call awaited. New code never imports `database.js` for db_ops. The only edit to `database.js` is the id-field map. `case-queue/index.js` and the seller-ato router already import `database.js` and keep doing so.
  - No new raw SQL in application code: migration files are DDL, and `db_ops.query` where-clauses follow the `scan-store.js` pattern, with results re-filtered in JS.
  - Every limited query bounds ts (or `createdAt`/`heldAt`/`expiresAt`) in its WHERE clause, or reads exhaustively with `queryAllWhere`, because `db_ops.query` orders by insertion time.
  - F5: shared values are defined once and imported:
    - `constants.js` for the seller domain (incl. `RECOVERY_CHECKPOINT`, `RECOVERY_LABEL_SOURCE`, `RECOVERING_BLOCK`, `BLOCKED_WHILE_RECOVERING`);
    - core `fields.js` for `errorCode`;
    - `governance/reviewer-store.js` for `normalizeReviewer`.
- **Boundaries:**
  - `backend/agents/core/account-security/` never imports `services/`, `evaluation/`, `gateway/`, `agents/specialized/` or `shared/synthetic-data/`, and never contains the word "seller". It may import `agents/core/safety/governance/reviewer-store.js`.
  - `backend/agents/core/safety/` never imports `services/` or `evaluation/`.
  - Label wall: only `backend/services/ato/simulator/**` and `backend/evaluation/ato/**` may import `simulator/ground-truth-store.js`. Every new detection or recovery module is added to `DETECTION_ENTRIES` in `label-wall.test.js`. The gateway injects the simulated verifier.
  - No id, reason code or vocabulary in recovery output may name an attack type, campaign or role.
- **Policies and controls (R1):**
  - No policy row added.
  - Never call `/mode`, `/rollback`, `PATCH /policies`, `POST /policies` or `POST /auto-demotion/run`.
  - Never change a containment mode, quarantine, release or kill switch.
  - `safety_labels` is written only by the recovery service's labelling (ruling 16), never by a task's script.
- **Simulated data:**
  - Every new row (`seller_notifications`, recovery cases, case holds, compensations, FUNDS_LOST risk events, recovery labels) carries `runId` + `simulated` from the identity.
  - Integration tests clean up their run and assert zero rows remain.
- **Docker:**
  - Task 14 edits `docker-compose.yml` (adding `mailpit`). No task runs a Docker command.
  - Only the controller starts Mailpit (`docker compose up -d mailpit`) and verifies the image, in Task 0 and 16b. No other service is stopped, paused, restarted or added.
- **Secrets and PII:**
  - Never print `.env` values, `OPENAI_API_KEY`, `SAFETY_ADMIN_TOKEN` or reviewer tokens (`grep -q` only).
  - No email, phone, bank token, IP or user agent in any log line, audit summary, reason code or open route.
  - Emails carry masked values only (`mask.js`) and no URL.
  - Logs carry codes and counts only.
- **UI:**
  - Dark Tailwind, `lucide-react`, `requestJson` through `atoApi.js`.
  - The admin token only via the existing helpers. React children only, no `dangerouslySetInnerHTML`. Page wrappers add no `p-6`.
  - No new WS event. Reviewer tokens are never rendered in full.
- **Paid:**
  - $0. Unit tests stub every transport and verifier.
  - Subagents never run paid, Docker, migration, gateway, `ato:simulate` (other than `--help`/`--dry-run`), integration or real-SMTP commands.
  - `npm run ato:evaluate-prevention` is free and offline; subagents may run it.
- **Tests:**
  - Unit tests run offline (stubs through constructors, `vi.fn`, `vi.mock`; `fakeQueryDb` for stores).
  - Integration tests (`*.integration.js`) run on the production stack: all Docker services up incl. Mailpit, `DB_BACKEND=postgres`, `STREAMING_BACKEND=kafka`, migrations 022–024 applied, gateway **stopped**. No SQLite, no in-memory platform fallbacks, no `USE_LLM=false`.
- **Workflow:**
  - Node, vitest and the gateway run from the repo root.
  - Conventional commits ending `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
  - Branch `feature/ato-3` (from main @ `13fd41a`, plus the controller's `787d7a6` nodemailer commit).
  - Implementers commit their own task and never push.
- **Test commands:**
  - Unit (Node): `npx vitest run backend/agents/core/account-security backend/services/ato backend/evaluation/ato backend/evaluation/shared backend/streaming/__tests__ backend/services/business/__tests__/seller-ato-router.test.js backend/agents/specialized/__tests__ backend/agents/core/safety/__tests__/audit-log.test.js backend/agents/core/safety/__tests__/label-store.test.js backend/agents/core/safety/__tests__/label-metrics.test.js backend/services/case-queue backend/services/trust-safety/__tests__/appeal-service.test.js backend/services/trust-safety/__tests__/api-appeals.test.js backend/gateway/__tests__/safety-cors.test.js`
  - UI: `npx vite build`
  - Integration: `npm run test:integration:ato`

## File Structure

```
backend/shared/common/migrations/024-ato-recovery.js, 024-ato-recovery.pg.sql, migrations/index.js   # CREATE/MODIFY (Task 1)
backend/shared/common/init-postgres.sql, database.js                     # MODIFY (Task 1): 024 block, id map
backend/services/ato/tables.js, constants.js                             # MODIFY (Task 1): NOTIFICATION_TABLES, SHARED_RUN_TABLES, recovery constants
backend/services/ato/simulator/cleanup.js                                # MODIFY (Tasks 1, 14): new run tables, shared-row guard, mailbox
backend/agents/core/safety/label-store.js                                # MODIFY (Task 1): optional runId/simulated
backend/services/ato/__tests__/migration-024.test.js                     # CREATE (Task 1)
backend/services/ato/__tests__/simulator-runner.test.js                  # MODIFY (Task 1): exact key sets
backend/agents/core/safety/__tests__/label-store.test.js                 # MODIFY (Task 1)
backend/agents/core/account-security/recovery-machine.js                 # CREATE (Task 2)
backend/agents/core/account-security/__tests__/recovery-machine.test.js  # CREATE (Task 2)
backend/agents/core/account-security/delivery-queue.js, fields.js        # CREATE/MODIFY (Task 3): queue; errorCode moves here
backend/agents/core/account-security/__tests__/delivery-queue.test.js    # CREATE (Task 3)
backend/services/ato/notifications/templates.js, recipients.js, store.js, transport.js, notifier.js   # CREATE (Task 4)
backend/services/ato/__tests__/notifications.test.js                     # CREATE (Task 4)
backend/services/ato/ingestion.js, identity-store.js, executor.js, prevention.js   # MODIFY (Tasks 5, 6, 8)
backend/services/ato/__tests__/ingestion-recovery.test.js                # CREATE (Task 5)
backend/services/ato/config/ato-watch-v1.json, watch.js                  # CREATE (Task 6)
backend/services/ato/__tests__/watch.test.js                             # CREATE (Task 6)
backend/evaluation/ato/prevention-eval.js, prevention-eval-cli.js        # MODIFY (Task 6): --watch
backend/evaluation/ato/__tests__/prevention-eval.test.js                 # MODIFY (Task 6)
backend/services/ato/payout-holds.js, settlement.js, config/ato-recovery-v1.json   # MODIFY/CREATE (Task 7)
backend/services/ato/__tests__/case-holds.test.js, settlement.test.js    # CREATE (Task 7)
backend/agents/core/account-security/sessions.js, devices.js             # MODIFY (Task 8): listActive, listAll
backend/agents/core/safety/governance/audit-log.js                       # MODIFY (Task 8): two account_security.* types
backend/services/ato/recovery/case-store.js, service.js, views.js        # CREATE (Tasks 8, 9)
backend/services/ato/__tests__/recovery-service.test.js, recovery-rollback.test.js   # CREATE (Tasks 8, 9)
backend/services/ato/simulator/identity-verifier.js                      # CREATE (Task 10)
backend/services/ato/__tests__/identity-verifier.test.js, label-wall.test.js   # CREATE/MODIFY (Tasks 5-11)
backend/services/ato/recovery-api.js, api.js, overview.js, boot.js       # CREATE/MODIFY (Task 11)
backend/gateway/server.js                                                # MODIFY (Task 11)
backend/services/case-queue/index.js, __tests__/recovery-cases.test.js   # MODIFY/CREATE (Task 11)
backend/services/ato/__tests__/recovery-api.test.js, boot.test.js        # CREATE/MODIFY (Task 11)
backend/services/trust-safety/appeals/appeal-targets.js, appeal-service.js   # MODIFY (Task 12)
backend/services/trust-safety/__tests__/appeal-ato-lock.test.js          # CREATE (Task 12)
backend/services/business/seller-ato/index.js, agents/specialized/ato-detection-agent.js   # MODIFY (Task 13)
backend/services/business/__tests__/seller-ato-router.test.js, agents/specialized/__tests__/ato-kb-write.test.js   # MODIFY/CREATE (Task 13)
docker-compose.yml, .env.example                                         # MODIFY (Task 14)
backend/services/ato/notifications/mailpit.js, simulator/cli.js          # CREATE/MODIFY (Task 14)
backend/services/ato/__tests__/mailpit.test.js, compose-mailpit.test.js  # CREATE (Task 14)
src/pages/ato/RecoveryCases.jsx, src/components/ato/recovery/*.jsx, atoFormat.js, App.jsx, Layout.jsx   # CREATE/MODIFY (Task 15)
backend/services/ato/__tests__/ui-ato-format.test.js                     # MODIFY (Task 15)
backend/services/ato/__tests__/ato-3.integration.js, helpers/stack.js    # CREATE/MODIFY (Task 16a)
CLAUDE.md                                                                # MODIFY (Task 16a, 16b)
```

## One-time setup (Task 0, controller)

Verified while writing, read-only on `feature/ato-3` @ `787d7a6` (main @ `13fd41a` + nodemailer). No DB reads, no network.

- **Repository:**
  - Migrations end at 023 (`migrations/index.js` lines 27–28, 52–53).
  - `package.json` pins `"nodemailer": "10.6.6"`, and `node_modules/nodemailer` is 10.6.6.
  - No `seller_notifications`, `recovery/`, `notifications/`, `recovery-machine.js` or `delivery-queue.js` exists.
- **Core account-security:**
  - `ChangeJournal({ getDb, accountField, actors })`:
    - `append(entry)` validates `entryId`, account, field ∈ `email|phone|mfa|bank`, actor, ISO `ts`, bank `{ token, last4 } | null` and `compensates`;
    - a duplicate id throws `journal_entry_exists` (also on P0001/23505);
    - `list(accountId, { sinceIso, untilIso, limit })` returns ascending, newest kept.
  - `JOURNAL_ACTORS = ['seller','analyst','system']` (seller wiring). Ingestion writes `JRN-<eventId>` with actor `seller` (session) or `system`.
  - `SessionStore.get/save/previous/listByAccount`. `listByAccount` is a limited query without a ts bound, so freeze must not use it (Task 8 adds `listActive` via `queryAllWhere`).
  - `DeviceStore.get/save/listByAccount` (`SCAN_CAP`) and `trustOf(loginCount)`.
  - `fields.js`: `queryAllByRun`, `queryAllWhere`, `rowData`, `isIsoTs`, `lastAscending`. `errorCode` lives in `services/ato/constants.js`.
  - `StepUpService.issue` mutates the session only when created.
  - `import-boundary.test.js` bans `/seller/i` in every core source file.
- **Seller wiring:**
  - `IdentityStore.get/provision/applyChange/setPasswordChangedAt/listByRun` (`_update` uses `db.update`, no upsert).
  - `mask.js` (`maskEmail`, `maskPhone`, `maskBank`, `maskMfa`, `maskChangeValue`, `maskIdentity`).
  - `PayoutHoldStore`:
    - `create`, idempotent per event via `holdIdFor`;
    - `extend(holdId, until, { caseId })` checks `ATO_CASE_ID_RE`, the case exists, `type === 'account_security'`, the same seller, ≤ 30 d;
    - `release`;
    - `expireDue` bounds on `(status, expiresAt < now)`;
    - `listBySeller` bounds `heldAt` (30 d window);
    - `listByRun`.
  - `ActionExecutor`:
    - `_openCase` writes `CASE-ATO-<12 hex>` cases with `type: 'account_security'`;
    - `auditHoldChange(hold)` summary `{ holdStatus, releaseReason, policyVersion }`, refs `[actionId, holdId]`;
    - options `onChallengeIssued`, `stepUp`, `sessions`, `identities`, `holds`.
  - `AtoPrevention`:
    - `handle(event, { raw })` with a per-seller serial queue;
    - `_decide(event, chain, base, review)`;
    - the reviewer branch runs before `_decide`.
  - `createAtoPrevention({ getDb, getRegistry, getAudit, getControls, reviewer, onChallengeIssued, clock, log })`.
  - `ActionStore.listBySeller(sellerId, sinceIso, limit)`.
  - `KillChainStore.get(accountId)` (`KC-<id>`).
  - `ATO_ACTION_CHECKPOINT = 'account_action'` (`policies/ato-pack.js:12`).
  - `constants-once.test.js` forbids restating `= 'account_security'` (and the other shared values) in `services/ato` or `evaluation/ato`.
- **Ingestion:** `_ingestOnce` runs validate → duplicate → identity (unknown → `unknown_identity`) → score → `_applyState` (devices) → `_applyRest` (sessions, journal + `identities.applyChange`, password) → `auth_events` row last → `_prevent(stored, raw)` (bounded 2 s).
- **API (`/api/ato/security`):**
  - The `/status` whitelist kinds are `bool|count|code|ts|counts|latency`, and `componentStatus(base, live, keys)` builds each component.
  - `/overview` uses `createSingleFlightCache` (20 s).
  - The admin read gate is `requireSafetyAdminRead()`.
  - CORS: `safety-cors.js` covers `/api/ato/security/**`, including the `X-Safety-Reviewer-Token` header.
- **Phase e:**
  - `ReviewerStore.add({ reviewerId, actor }) → { reviewer, token }`, `resolve(token) → view|null` (active only), `deactivate`.
  - `requireReviewer({ getStore })` (`trust-safety/api/reviewer-auth.js`): 401 `reviewerRequired`, 503 without a store.
  - `governanceFor(rt).reviewers / .appeals`. `normalizeReviewer` is exported by `reviewer-store.js`.
  - `AppealService`:
    - `_file` (`resolveTarget`, one open appeal per target);
    - `priorReviewers({ verdictId, targetId, targetKey })`, which reads only `trust_safety` cases;
    - `_decide` (label when `policyId`, source `appeal`).
  - `TARGET_TYPES = ['message','listing','seller_image']`. `ID_RE = /^[A-Za-z0-9_-]{1,64}$/` admits `CASE-ATO-…`.
- **Labels:**
  - `LabelStore.add({ verdictId, caseId, policyId, policyVersion, label, predicted, checkpoint, reviewer, source, note, supersededReviewers })`.
  - `label-metrics.currentLabels` keys "latest wins" per `(verdictId || caseId, policyId)`.
  - `AutoDemoter` filters out `source === 'appeal'` only, runs hourly in the gateway (first run 5 min after boot) and calls `recordProductionEvidence` for every policy with samples.
- **Audit:**
  - `AUDIT_EVENT_TYPES` is closed. It includes the five ATO-2 `account_security.*` types.
  - Summary keys matching `/secret|token|passw(or)?d|pwd|auth|cookie|credential|bearer|session|api[-_]?key|key$/i` are dropped. Refs must match `^[A-Za-z0-9_:-]{1,128}$`.
  - `notifyAudit` never awaits and never throws.
- **Case queue:**
  - `GATED_CASE_TYPES = {trust_safety, account_security}`; account_security redaction drops `sellerId, entityId, actionId, reasonCodes, reasoning`.
  - `PATCH /status` and `/assign` are admin-gated for gated types and accept any valid status.
  - `POST /` triggers the AlertTriage LLM.
- **Risk events:** `emitRiskEvent` inserts through legacy `database.js`, publishes `risk:event` (the full event) to the WS bus, and recalculates the seller profile.
- **Seller-ato router:** `decision = rec?.action || 'BLOCK'`; outcome ALLOWED/CHALLENGED/BLOCKED (REVIEW → BLOCKED, `index.js:141`); a case only on BLOCK/CHALLENGE (`:159`).
- **ATO agent:** `observe()` calls `this.knowledgeBase.addKnowledge('ato', …)` outside grey reviews (`ato-detection-agent.js:490-497`). `VALID_NAMESPACES` (`knowledge-base.js:17`) has no `ato`, so it throws inside an async function, giving an unhandled rejection.
- **Simulator:**
  - Labels carry `eventIds` and `sessionIds`. A **session-hijack label's `sessionIds` is the victim's own session** (`campaigns.js:110`), which is why ruling 9 derives attacker devices from event ids.
  - Attacker emails are `@example.test` (`plan-builder.js:121`).
  - `cleanup.js` `RUN_TABLES` / `COUNT_ORDER` (10 tables) are pinned by `simulator-runner.test.js:72,74,102,168`.
- **Docker:** `docker-compose.yml` defines 16 service blocks (`ollama` behind a profile), and none binds to 127.0.0.1. The brief's "12 services" is the set the user keeps running; it is not checkable from the file. Mailpit is added as one more service.
- **UI:**
  - The sidebar group "Account Security" is `Layout.jsx:62-71`, routes are `App.jsx:224-226`, and `atoApi.js` `atoRequest` uses `ATO_SECURITY`.
  - `AppealsCard.jsx` shows the reviewer-token pattern (saved masked token, `reviewerHeaders()`).
- **Baseline:** the targeted unit run on this branch (ato + account-security + case-queue + appeal-service) passes 41 files / 490 tests.

```bash
cd /Users/ranakhan/ClaudeCodeTest/fraud-detection-dashboard
git status --short && git branch --show-current && git log --oneline -2   # clean, feature/ato-3, 787d7a6 on 13fd41a
node -e "console.log(require('./node_modules/nodemailer/package.json').version)"   # 10.6.6 (installed by the controller; verify only)
SCRATCH=<controller scratchpad dir>
PSQL="docker exec fraud-detection-dashboard-postgres-1 psql -U fraud_user -d fraud_detection -At"
# 1) Snapshots (compared in 16a/16b)
$PSQL -c "select policy_id, data::text from safety_policies order by 1" > "$SCRATCH/ato3-policies-before.txt"
$PSQL -c "select policy_id, data->>'mode' from safety_policies order by 1" > "$SCRATCH/ato3-modes-before.txt"
$PSQL -c "select agent_id, data::text from capability_manifests order by 1" > "$SCRATCH/ato3-containment-before.txt"
$PSQL -c "select data from safety_controls where control_id='global'" > "$SCRATCH/ato3-controls-before.txt"
for t in sellers ato_events profile_updates risk_events seller_risk_profiles cases payouts safety_labels safety_reviewers; do
  $PSQL -c "select '$t', count(*) from $t"
done > "$SCRATCH/ato3-rowcounts-before.txt"
$PSQL -c "select coalesce(max((data->>'seq')::bigint),0) from safety_audit_log" > "$SCRATCH/ato3-audit-before.txt"
# 2) Baselines (16a reports only NEW failures)
npx vitest run 2>&1 | tail -6 > "$SCRATCH/ato3-vitest-baseline.txt"
# 3) Mailpit image (read-only registry query; pin the exact tag in Task 14's brief)
docker manifest inspect axllent/mailpit:v1.27.10 > /dev/null && echo 'tag exists' || echo 'pick the newest v1.x tag and pass it to Task 14'
# 4) Stack prerequisites (no values printed)
grep -q '^SAFETY_ADMIN_TOKEN=' .env && echo 'admin token set' || echo 'SAFETY_ADMIN_TOKEN missing'
grep -q '^DB_BACKEND=postgres' .env && echo 'postgres ok' || echo 'DB_BACKEND is not postgres'
grep -q '^STREAMING_BACKEND=kafka' .env && echo 'kafka ok' || echo 'STREAMING_BACKEND is not kafka'
grep -q '^SMTP_' .env && echo 'SMTP_ vars present in .env (respect them)' || echo 'no SMTP_ vars in .env (code defaults 127.0.0.1:1025 apply)'
grep -q '^ATO_NOTIFICATIONS=false' .env && echo 'NOTIFICATIONS DISABLED in .env' || echo 'notifications default on'
$PSQL -c "select count(*) from safety_reviewers where data->>'active' = 'true'"   # existing active reviewers (phase e)
```

Expected:
- 29 policy rows (25 + 4 `TS-ATO-*` shadow).
- 3 containment rows; the kill switch off.
- The vitest baseline is about 25 failed files / 6 failed tests / 2206 passed (ATO-2 end). Record the actual numbers.

No `.env` change in Task 0.

---
### Task 1: Migration 024 (`seller_notifications` + recovery indexes), run-scoped cleanup of the new and shared rows, optional `runId` on labels

**Files:**
- Create: `backend/shared/common/migrations/024-ato-recovery.js`, `backend/shared/common/migrations/024-ato-recovery.pg.sql`, `backend/services/ato/__tests__/migration-024.test.js`
- Modify: `backend/shared/common/migrations/index.js`, `backend/shared/common/init-postgres.sql`, `backend/shared/common/database.js` (id map), `backend/services/ato/tables.js`, `backend/services/ato/constants.js`, `backend/services/ato/simulator/cleanup.js`, `backend/agents/core/safety/label-store.js`, `backend/agents/core/safety/__tests__/label-store.test.js`, `backend/services/ato/__tests__/simulator-runner.test.js` (lines 72, 74, 102, 168), `backend/services/ato/__tests__/constants-once.test.js`

**Interfaces:**
- Consumes: `queryAllByRun` (core `fields.js`), `isMissingAtoTable`, `GROUND_TRUTH_TABLE`.
- Produces:
  - `NOTIFICATION_TABLES = { seller_notifications: 'notification_id' }` and `SHARED_RUN_TABLES = { safety_labels: 'label_id', risk_events: 'event_id', cases: 'case_id' }` (`tables.js`).
  - `RECOVERY_CHECKPOINT = 'ATO_RECOVERY'`, `RECOVERY_LABEL_SOURCE = 'ato_recovery'`, `RECOVERING_BLOCK = 'account_recovering'` and `BLOCKED_WHILE_RECOVERING` (frozen array) in `constants.js`.
  - `RUN_TABLES` gains `seller_notifications`, `safety_labels`, `risk_events` and `cases`. `cleanupRun` throws `shared_row_not_simulated` before any delete when a non-simulated shared row carries the run.
  - `LabelStore.add({ ..., runId = null, simulated = null })` stores the two fields only when given.

- [ ] **Step 1: Write the failing tests** — `backend/services/ato/__tests__/migration-024.test.js`:

```js
// Migration 024 (plan ATO-3 rulings 14, 17): seller_notifications + recovery indexes, idempotent, mirrored in
// init-postgres.sql; cleanup by runId covers the notification table and the run-tagged simulated rows of the shared tables.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import migration, { TABLES } from '../../../shared/common/migrations/024-ato-recovery.js';
import { NOTIFICATION_TABLES, SHARED_RUN_TABLES, isMissingAtoTable } from '../tables.js';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';
import { cleanupRun, countRunRows, RUN_TABLES } from '../simulator/cleanup.js';

const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const PG_INDEXES = [
  "CREATE INDEX IF NOT EXISTS idx_seller_notifications_seller_created ON seller_notifications ((data->>'sellerId'), (data->>'createdAt'));",
  "CREATE INDEX IF NOT EXISTS idx_seller_notifications_created ON seller_notifications ((data->>'createdAt'));",
  "CREATE INDEX IF NOT EXISTS idx_seller_notifications_case ON seller_notifications ((data->>'caseId'));",
  "CREATE INDEX IF NOT EXISTS idx_seller_notifications_run ON seller_notifications ((data->>'runId'));",
  "CREATE INDEX IF NOT EXISTS idx_ato_payout_holds_case ON ato_payout_holds ((data->>'caseId'));",
  "CREATE INDEX IF NOT EXISTS idx_cases_checkpoint_created ON cases ((data->>'checkpoint'), (data->>'createdAt'));",
  "CREATE INDEX IF NOT EXISTS idx_cases_seller_checkpoint ON cases ((data->>'sellerId'), (data->>'checkpoint'));",
  "CREATE INDEX IF NOT EXISTS idx_cases_run ON cases ((data->>'runId'));",
  "CREATE INDEX IF NOT EXISTS idx_risk_events_run ON risk_events ((data->>'runId'));",
  "CREATE INDEX IF NOT EXISTS idx_safety_labels_run ON safety_labels ((data->>'runId'));"
];

describe('024-ato-recovery migration', () => {
  it('creates seller_notifications with its indexes (SQLite twin) and drops only what it created', () => {
    const sql = [];
    migration.up({ exec: (s) => sql.push(s) });
    expect(TABLES).toEqual({ seller_notifications: 'notification_id' });
    expect(NOTIFICATION_TABLES).toEqual(TABLES);
    expect(sql.join('\n')).toMatch(/CREATE TABLE IF NOT EXISTS seller_notifications\s*\(\s*notification_id TEXT PRIMARY KEY/);
    expect(sql.join('\n')).toContain("CREATE INDEX IF NOT EXISTS idx_cases_run ON cases (json_extract(data, '$.runId'))");
    const down = [];
    migration.down({ exec: (s) => down.push(s) });
    expect(down.join('\n')).toContain('DROP TABLE IF EXISTS seller_notifications');
    expect(down.join('\n')).not.toMatch(/DROP TABLE IF EXISTS (cases|risk_events|safety_labels|ato_payout_holds)\b/);
  });

  it('the Postgres twin and init-postgres.sql carry the same table and indexes; idempotent, no destructive statement', () => {
    const pg = read('../../../shared/common/migrations/024-ato-recovery.pg.sql');
    const init = read('../../../shared/common/init-postgres.sql');
    for (const text of [pg, init]) {
      expect(text).toContain("CREATE TABLE IF NOT EXISTS seller_notifications (\n    notification_id TEXT PRIMARY KEY,\n    data JSONB NOT NULL DEFAULT '{}',");
      for (const idx of PG_INDEXES) expect(text).toContain(idx);
    }
    expect(pg).not.toMatch(/\bDROP\b|\bTRUNCATE\b|\bDELETE\b/);
    // 024 indexes ato_payout_holds (023): the init block must come after the 023 block
    expect(init.indexOf('idx_ato_payout_holds_case')).toBeGreaterThan(init.indexOf('CREATE TABLE IF NOT EXISTS ato_payout_holds'));
    expect(read('../../../shared/common/migrations/index.js')).toMatch(/version: '024', name: 'ato-recovery'/);
    expect(read('../../../shared/common/database.js')).toContain("seller_notifications: 'notification_id'");
  });

  it('isMissingAtoTable recognises seller_notifications', () => {
    expect(isMissingAtoTable(new Error('relation "seller_notifications" does not exist'))).toBe(true);
    expect(isMissingAtoTable(new Error('seller_notifications: connection reset'))).toBe(false);
  });
});

describe('cleanup covers notifications and the run-tagged shared rows (ruling 17)', () => {
  const seed = (db, runId, { realLabel = false } = {}) => Promise.all([
    db.insert('seller_notifications', 'notification_id', 'NTF-1', { notificationId: 'NTF-1', runId, simulated: true }),
    db.insert('safety_labels', 'label_id', 'LBL-1', { labelId: 'LBL-1', runId, simulated: !realLabel }),
    db.insert('risk_events', 'event_id', 'RE-ATO-FL-1', { eventId: 'RE-ATO-FL-1', runId, simulated: true }),
    db.insert('cases', 'case_id', 'CASE-ATO-000000000001', { caseId: 'CASE-ATO-000000000001', runId, simulated: true }),
    db.insert('cases', 'case_id', 'CASE-OTHER', { caseId: 'CASE-OTHER' })   // untagged: never touched
  ]);

  it('RUN_TABLES lists the new tables with their primary keys', () => {
    for (const [t, pk] of Object.entries({ ...NOTIFICATION_TABLES, ...SHARED_RUN_TABLES })) expect(RUN_TABLES).toContainEqual([t, pk, expect.any(String)]);
  });

  it('counts and deletes them by runId; untagged rows stay', async () => {
    const db = fakeQueryDb();
    await seed(db, 'SIM-3-C');
    expect(await countRunRows({ getDb: () => db, runId: 'SIM-3-C' })).toMatchObject({ seller_notifications: 1, safety_labels: 1, risk_events: 1, cases: 1 });
    await cleanupRun({ getDb: () => db, runId: 'SIM-3-C' });
    expect(Object.values(await countRunRows({ getDb: () => db, runId: 'SIM-3-C' })).every(n => n === 0)).toBe(true);
    expect(await db.getById('cases', 'case_id', 'CASE-OTHER')).not.toBeNull();
  });

  it('a non-simulated shared row tagged with the run stops the cleanup before anything is deleted', async () => {
    const db = fakeQueryDb();
    await seed(db, 'SIM-3-D', { realLabel: true });
    await expect(cleanupRun({ getDb: () => db, runId: 'SIM-3-D' })).rejects.toMatchObject({ code: 'shared_row_not_simulated' });
    expect(await db.getById('seller_notifications', 'notification_id', 'NTF-1')).not.toBeNull();
  });

  it('a missing seller_notifications table (024 not applied) counts as 0 rows', async () => {
    const inner = fakeQueryDb();
    const db = { ...inner, query: async (t, ...r) => { if (t === 'seller_notifications') throw Object.assign(new Error('relation "seller_notifications" does not exist'), { code: '42P01' }); return inner.query(t, ...r); } };
    expect(await countRunRows({ getDb: () => db, runId: 'SIM-3-E' })).toMatchObject({ seller_notifications: 0 });
  });
});
```

Append to `backend/agents/core/safety/__tests__/label-store.test.js`:

```js
describe('optional run tag (plan ATO-3 ruling 16)', () => {
  it('stores runId/simulated only when given; existing records keep their exact shape', async () => {
    const db = fakeQueryDb();
    const store = new LabelStore({ getDb: () => db, now: () => '2026-12-13T00:00:00.000Z', idFn: () => 'LBL-A' });
    const plain = await store.add({ policyId: 'P', label: 'benign', reviewer: 'r1' });
    expect(Object.keys(plain)).not.toContain('runId');
    expect(Object.keys(plain)).not.toContain('simulated');
    const store2 = new LabelStore({ getDb: () => db, now: () => '2026-12-13T00:00:00.000Z', idFn: () => 'LBL-B' });
    const tagged = await store2.add({ policyId: 'P', label: 'violation', reviewer: 'r1', runId: 'SIM-1-X', simulated: true });
    expect(tagged).toMatchObject({ runId: 'SIM-1-X', simulated: true });
  });
});
```

(If `label-store.test.js` does not import `fakeQueryDb`, add `import { fakeQueryDb } from './helpers/fake-query-db.js';`.)

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npx vitest run backend/services/ato/__tests__/migration-024.test.js backend/agents/core/safety/__tests__/label-store.test.js`
Expected: FAIL. The 024 module is not found, and the tagged label has no `runId`.

- [ ] **Step 3: Implement**

`backend/shared/common/migrations/024-ato-recovery.pg.sql`:

```sql
-- 024 (Postgres): ATO recovery + notifications — seller_notifications; indexes for recovery cases, case-bound holds, FUNDS_LOST risk events and recovery labels (cleanup by runId). Needs 023 (ato_payout_holds). Idempotent (PG >= 14).
CREATE TABLE IF NOT EXISTS seller_notifications (
    notification_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_seller_notifications_seller_created ON seller_notifications ((data->>'sellerId'), (data->>'createdAt'));
CREATE INDEX IF NOT EXISTS idx_seller_notifications_created ON seller_notifications ((data->>'createdAt'));
CREATE INDEX IF NOT EXISTS idx_seller_notifications_case ON seller_notifications ((data->>'caseId'));
CREATE INDEX IF NOT EXISTS idx_seller_notifications_status ON seller_notifications ((data->>'status'));
CREATE INDEX IF NOT EXISTS idx_seller_notifications_run ON seller_notifications ((data->>'runId'));
CREATE INDEX IF NOT EXISTS idx_ato_payout_holds_case ON ato_payout_holds ((data->>'caseId'));
CREATE INDEX IF NOT EXISTS idx_cases_checkpoint_created ON cases ((data->>'checkpoint'), (data->>'createdAt'));
CREATE INDEX IF NOT EXISTS idx_cases_seller_checkpoint ON cases ((data->>'sellerId'), (data->>'checkpoint'));
CREATE INDEX IF NOT EXISTS idx_cases_run ON cases ((data->>'runId'));
CREATE INDEX IF NOT EXISTS idx_risk_events_run ON risk_events ((data->>'runId'));
CREATE INDEX IF NOT EXISTS idx_safety_labels_run ON safety_labels ((data->>'runId'));
```

Append the same statements to `init-postgres.sql` **after** the 023 block, before `CREATE TABLE IF NOT EXISTS schema_migrations`, under the comment line `-- ATO recovery + notifications (migration 024): seller notifications; recovery case, case-hold, funds-lost and label indexes`.

`backend/shared/common/migrations/024-ato-recovery.js`:

```js
/**
 * 024 — ATO recovery + notifications (docs/superpowers/specs/2026-12-12-ato-design.md §8; plan ATO-3 rulings 14, 17):
 * seller_notifications, plus indexes for recovery cases (cases checkpoint/createdAt, seller/checkpoint, runId), case-bound
 * holds (ato_payout_holds caseId), FUNDS_LOST risk events (risk_events runId) and recovery labels (safety_labels runId).
 * Idempotent. Without it the gateway boots: notifications report migration_024_missing; recovery works but notification
 * rows are not written. The Postgres twin is 024-ato-recovery.pg.sql (also in init-postgres.sql); apply it with:
 *   docker exec -i fraud-detection-dashboard-postgres-1 psql -U fraud_user -d fraud_detection < backend/shared/common/migrations/024-ato-recovery.pg.sql
 */
export const TABLES = { seller_notifications: 'notification_id' };

const j = (f) => `json_extract(data, '$.${f}')`;
const SQLITE_INDEXES = [
  `CREATE INDEX IF NOT EXISTS idx_seller_notifications_seller_created ON seller_notifications (${j('sellerId')}, ${j('createdAt')})`,
  `CREATE INDEX IF NOT EXISTS idx_seller_notifications_created ON seller_notifications (${j('createdAt')})`,
  `CREATE INDEX IF NOT EXISTS idx_seller_notifications_case ON seller_notifications (${j('caseId')})`,
  `CREATE INDEX IF NOT EXISTS idx_seller_notifications_status ON seller_notifications (${j('status')})`,
  `CREATE INDEX IF NOT EXISTS idx_seller_notifications_run ON seller_notifications (${j('runId')})`,
  `CREATE INDEX IF NOT EXISTS idx_ato_payout_holds_case ON ato_payout_holds (${j('caseId')})`,
  `CREATE INDEX IF NOT EXISTS idx_cases_checkpoint_created ON cases (${j('checkpoint')}, ${j('createdAt')})`,
  `CREATE INDEX IF NOT EXISTS idx_cases_seller_checkpoint ON cases (${j('sellerId')}, ${j('checkpoint')})`,
  `CREATE INDEX IF NOT EXISTS idx_cases_run ON cases (${j('runId')})`,
  `CREATE INDEX IF NOT EXISTS idx_risk_events_run ON risk_events (${j('runId')})`,
  `CREATE INDEX IF NOT EXISTS idx_safety_labels_run ON safety_labels (${j('runId')})`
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

`migrations/index.js`: add `import atoRecovery from './024-ato-recovery.js';` after line 28, and `{ version: '024', name: 'ato-recovery', migration: atoRecovery }` after the 023 entry (add the comma to the 023 line). `database.js` id map: add `seller_notifications: 'notification_id'` after `ato_payout_holds: 'hold_id'` (add the comma).

`backend/services/ato/tables.js`: add the two maps after `PREVENTION_TABLES` and extend `NAMES`:

```js
/** Migration 024 (plan ATO-3): every seller notification and its delivery status. */
export const NOTIFICATION_TABLES = Object.freeze({ seller_notifications: 'notification_id' });
/** Shared platform tables that hold run-tagged simulated rows written by ATO-3 (recovery labels, FUNDS_LOST risk events,
 *  recovery and executor cases). Cleanup deletes only their simulated rows of the run (ruling 17). */
export const SHARED_RUN_TABLES = Object.freeze({ safety_labels: 'label_id', risk_events: 'event_id', cases: 'case_id' });
const NAMES = new RegExp(`\\b(${[...Object.keys(ATO_TABLES), ...Object.keys(PREVENTION_TABLES), ...Object.keys(NOTIFICATION_TABLES)].join('|')})\\b`);
```

(Replace the existing `const NAMES = …` line. Shared tables always exist and are deliberately not in `NAMES`.)

`backend/services/ato/constants.js`: append

```js
// ATO-3 (plan ATO-3 rulings 2, 12, 16; F5): recovery constants, defined once and imported everywhere else.
/** Recovery cases are account_security cases with this checkpoint (and caseKind). */
export const RECOVERY_CHECKPOINT = 'ATO_RECOVERY';
/** The label source of analyst recovery outcomes (promotion evidence; never 'appeal', so AutoDemoter reads them). */
export const RECOVERY_LABEL_SOURCE = 'ato_recovery';
/** The marker ingestion writes on an event blocked while the account is RECOVERING. */
export const RECOVERING_BLOCK = 'account_recovering';
/** Auth event types blocked (no journal entry, no identity change, never paid) while the account is RECOVERING. */
export const BLOCKED_WHILE_RECOVERING = Object.freeze(['EMAIL_CHANGED', 'PHONE_CHANGED', 'MFA_RESET', 'BANK_CHANGED', 'PASSWORD_RESET_COMPLETED', 'PAYOUT_REQUESTED']);
```

`backend/services/ato/simulator/cleanup.js`: replace the imports, `PK`, `PREVENTION`, `RUN_TABLES`, `COUNT_ORDER` and `runRows`, and add the shared-row guard:

```js
import { queryAllByRun, queryAllWhere } from '../../../agents/core/account-security/fields.js';
import { RUN_ID_RE } from '../constants.js';
import { ATO_TABLES, PREVENTION_TABLES, NOTIFICATION_TABLES, SHARED_RUN_TABLES, isMissingAtoTable } from '../tables.js';
import { GROUND_TRUTH_TABLE } from './ground-truth-store.js';

const JOURNAL = 'account_change_journal';
const PK = Object.freeze({ ...ATO_TABLES, ...PREVENTION_TABLES, ...NOTIFICATION_TABLES, ...SHARED_RUN_TABLES });
// Tables a missing migration leaves out (023, 024): they hold no rows of any run.
const OPTIONAL = new Set([...Object.keys(PREVENTION_TABLES), ...Object.keys(NOTIFICATION_TABLES)]);
const SHARED = Object.freeze(Object.keys(SHARED_RUN_TABLES));
// [table, primary-key column (from the one table map in tables.js), id field]. seller_identities first (in-flight
// events of the run are then rejected before they write); prevention rows after the events; ATO-3 rows last (labels
// and risk events reference cases, so cases go last).
export const RUN_TABLES = Object.freeze([
  ['seller_identities', 'sellerId'],
  ['auth_events', 'eventId'],
  ['auth_sessions', 'sessionId'],
  ['auth_devices', 'deviceId'],
  [JOURNAL, 'entryId'],
  [GROUND_TRUTH_TABLE, 'labelId'],
  ['ato_actions', 'actionId'],
  ['kill_chain_states', 'chainId'],
  ['step_up_challenges', 'challengeId'],
  ['ato_payout_holds', 'holdId'],
  ['seller_notifications', 'notificationId'],
  ['safety_labels', 'labelId'],
  ['risk_events', 'eventId'],
  ['cases', 'caseId']
].map(([table, idField]) => Object.freeze([table, PK[table], idField])));
const COUNT_ORDER = Object.freeze(['auth_events', 'auth_sessions', 'auth_devices', JOURNAL, 'seller_identities', GROUND_TRUTH_TABLE, 'ato_actions', 'kill_chain_states', 'step_up_challenges', 'ato_payout_holds', 'seller_notifications', 'safety_labels', 'risk_events', 'cases']);

function assertRun(runId) {
  if (!RUN_ID_RE.test(String(runId))) throw new Error('invalid runId');
}
// A table of a migration not yet applied (023, 024) holds no rows of any run; anything else is rethrown.
async function runRows(getDb, table, runId) {
  try {
    return await queryAllByRun(getDb(), table, runId);
  } catch (err) {
    if (OPTIONAL.has(table) && isMissingAtoTable(err)) return [];
    throw err;
  }
}
```

In `cleanupRun`, directly after the journal guard (the `if (real.length) { throw … }` block), add:

```js
  // Ruling 17: the shared platform tables are cleaned only of SIMULATED rows of the run; a real row carrying the run tag
  // stops the cleanup before anything is deleted (like the journal guard above).
  for (const table of SHARED) {
    const realShared = (await runRows(getDb, table, runId)).filter(r => r.simulated !== true);
    if (realShared.length) {
      throw Object.assign(new Error(`${table}: ${realShared.length} non-simulated row(s) carry run ${runId}; nothing was deleted`), { code: 'shared_row_not_simulated' });
    }
  }
```

Update the module comment's first line to mention the ATO-3 tables.

`backend/agents/core/safety/label-store.js` `add`: add `runId = null, simulated = null` to the destructured parameters. After the `supersededReviewers` line, add:

```js
    // Run tag (plan ATO-3 ruling 16): ATO recovery labels of simulated runs are removable by runId; other callers pass
    // nothing, so their records keep their exact shape.
    if (runId !== null && runId !== undefined) record.runId = String(runId);
    if (simulated !== null && simulated !== undefined) record.simulated = simulated === true;
```

`simulator-runner.test.js`:
- In the expected objects at lines 72 and 74, add `seller_notifications: 0, safety_labels: 0, risk_events: 0, cases: 0` after `ato_payout_holds: 0`.
- Line 102 becomes `expect(RUN_TABLES.map(([t]) => t).sort()).toEqual(['account_change_journal', 'ato_actions', 'ato_ground_truth', 'ato_payout_holds', 'auth_devices', 'auth_events', 'auth_sessions', 'cases', 'kill_chain_states', 'risk_events', 'safety_labels', 'seller_identities', 'seller_notifications', 'step_up_challenges']);`
- Line 168 maps over `({ ...ATO_TABLES, ...PREVENTION_TABLES, ...NOTIFICATION_TABLES, ...SHARED_RUN_TABLES })`. Import the two maps from `../tables.js`.

`constants-once.test.js`: add these assertions to the second `it`:

```js
    expect(restating(/=\s*'ATO_RECOVERY'/)).toEqual([]);
    expect(restating(/=\s*'ato_recovery'/)).toEqual([]);
    expect(restating(/=\s*'account_recovering'/)).toEqual([]);
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npx vitest run backend/services/ato/__tests__/migration-024.test.js backend/services/ato/__tests__/migration-023.test.js backend/services/ato/__tests__/simulator-runner.test.js backend/services/ato/__tests__/constants-once.test.js backend/agents/core/safety/__tests__/label-store.test.js backend/agents/core/safety/__tests__/label-metrics.test.js`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add backend/shared/common/migrations/024-ato-recovery.js backend/shared/common/migrations/024-ato-recovery.pg.sql backend/shared/common/migrations/index.js backend/shared/common/init-postgres.sql backend/shared/common/database.js backend/services/ato/tables.js backend/services/ato/constants.js backend/services/ato/simulator/cleanup.js backend/agents/core/safety/label-store.js backend/agents/core/safety/__tests__/label-store.test.js backend/services/ato/__tests__/migration-024.test.js backend/services/ato/__tests__/simulator-runner.test.js backend/services/ato/__tests__/constants-once.test.js
git commit -m "feat(ato): migration 024 (seller_notifications, recovery indexes); cleanup by runId covers notifications and simulated shared rows; optional label run tag

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 2: Core recovery state machine (domain-neutral, pure)

**Files:**
- Create: `backend/agents/core/account-security/recovery-machine.js`, `backend/agents/core/account-security/__tests__/recovery-machine.test.js`

**Interfaces:**
- Consumes: `normalizeReviewer` (`agents/core/safety/governance/reviewer-store.js`).
- Produces:
  - `RECOVERY_STEPS`, `TERMINAL_STEPS`, `RECOVERY_OUTCOMES`, `RECOVERY_ACTIONS`.
  - `RecoveryTransitionError` (`code`, `status`).
  - `isTerminalStep(step)` and `caseStatusFor(step) -> 'OPEN'|'IN_REVIEW'|'RESOLVED'`.
  - `needsSecondReviewer(action, { step, sensitive })`.
  - `planTransition({ step, action, actor, firstReviewer, sensitive }) -> { action, from, to, outcome, secondReviewer, status }`. It throws `unknown_action` 400, `reviewer_required` 401, `invalid_transition` 409, `second_reviewer_unverifiable` 403 and `second_reviewer_required` 403.

- [ ] **Step 1: Write the failing test** — `backend/agents/core/account-security/__tests__/recovery-machine.test.js`:

```js
// Plan ATO-3 rulings 3, 4: guarded recovery transitions and the second-reviewer rule, pure and domain-neutral.
import { describe, it, expect } from 'vitest';
import { RECOVERY_STEPS, RECOVERY_ACTIONS, RECOVERY_OUTCOMES, planTransition, needsSecondReviewer, caseStatusFor, isTerminalStep, RecoveryTransitionError } from '../recovery-machine.js';

const run = (step, action, extra = {}) => planTransition({ step, action, actor: 'bob', firstReviewer: 'alice', ...extra });
const code = (fn) => { try { fn(); return null; } catch (e) { expect(e).toBeInstanceOf(RecoveryTransitionError); return [e.code, e.status]; } };

describe('recovery state machine', () => {
  it('walks the spec checklist in order: freeze -> reverify -> reset -> rollback -> release -> unlock', () => {
    let step = 'OPENED';
    const seen = [];
    for (const action of ['freeze', 'reverify', 'reset', 'rollback', 'release', 'unlock']) {
      const t = run(step, action);
      seen.push([t.from, t.to, t.status]);
      step = t.to;
    }
    expect(seen).toEqual([
      ['OPENED', 'FROZEN', 'IN_REVIEW'], ['FROZEN', 'REVERIFIED', 'IN_REVIEW'], ['REVERIFIED', 'RESET', 'IN_REVIEW'],
      ['RESET', 'ROLLED_BACK', 'IN_REVIEW'], ['ROLLED_BACK', 'RELEASED', 'IN_REVIEW'], ['RELEASED', 'UNLOCKED', 'RESOLVED']
    ]);
    expect(run('RELEASED', 'unlock').outcome).toBe('recovered');
  });

  it('refuses to skip, repeat or reverse a step, and anything after a terminal step', () => {
    expect(code(() => run('OPENED', 'reset'))).toEqual(['invalid_transition', 409]);         // skip
    expect(code(() => run('ROLLED_BACK', 'rollback'))).toEqual(['invalid_transition', 409]); // repeat (double rollback)
    expect(code(() => run('RESET', 'reverify'))).toEqual(['invalid_transition', 409]);       // reverse
    for (const terminal of ['UNLOCKED', 'CLOSED']) for (const a of Object.keys(RECOVERY_ACTIONS)) expect(code(() => run(terminal, a))).toEqual(['invalid_transition', 409]);
  });

  it('unlock always needs a second reviewer distinct from the first (normalised)', () => {
    expect(code(() => planTransition({ step: 'RELEASED', action: 'unlock', actor: 'alice', firstReviewer: 'alice' }))).toEqual(['second_reviewer_required', 403]);
    expect(code(() => planTransition({ step: 'RELEASED', action: 'unlock', actor: ' ALICE ', firstReviewer: 'alice' }))).toEqual(['second_reviewer_required', 403]);
    expect(run('RELEASED', 'unlock').secondReviewer).toBe(true);
  });

  it('rollback needs a second reviewer only when the selection is sensitive (a bank entry)', () => {
    expect(planTransition({ step: 'RESET', action: 'rollback', actor: 'alice', firstReviewer: 'alice', sensitive: false }).secondReviewer).toBe(false);
    expect(code(() => planTransition({ step: 'RESET', action: 'rollback', actor: 'alice', firstReviewer: 'alice', sensitive: true }))).toEqual(['second_reviewer_required', 403]);
    expect(run('RESET', 'rollback', { sensitive: true }).secondReviewer).toBe(true);
  });

  it('a false-positive close needs a second reviewer once the account is frozen; abort never does', () => {
    expect(planTransition({ step: 'OPENED', action: 'close_false_positive', actor: 'alice', firstReviewer: 'alice' })).toMatchObject({ to: 'CLOSED', outcome: 'false_positive', secondReviewer: false });
    expect(code(() => planTransition({ step: 'FROZEN', action: 'close_false_positive', actor: 'alice', firstReviewer: 'alice' }))).toEqual(['second_reviewer_required', 403]);
    expect(code(() => run('RESET', 'close_false_positive'))).toEqual(['invalid_transition', 409]);
    for (const s of ['OPENED', 'FROZEN', 'REVERIFIED', 'RESET', 'ROLLED_BACK', 'RELEASED']) expect(planTransition({ step: s, action: 'abort', actor: 'alice', firstReviewer: 'alice' })).toMatchObject({ to: 'CLOSED', outcome: 'aborted', secondReviewer: false });
  });

  it('no actor -> reviewer_required (the admin token is not an identity); no first reviewer -> fails closed', () => {
    expect(code(() => planTransition({ step: 'OPENED', action: 'freeze', actor: null, firstReviewer: 'alice' }))).toEqual(['reviewer_required', 401]);
    expect(code(() => planTransition({ step: 'OPENED', action: 'freeze', actor: '   ', firstReviewer: 'alice' }))).toEqual(['reviewer_required', 401]);
    expect(code(() => planTransition({ step: 'RELEASED', action: 'unlock', actor: 'bob', firstReviewer: null }))).toEqual(['second_reviewer_unverifiable', 403]);
    expect(code(() => run('OPENED', 'delete_everything'))).toEqual(['unknown_action', 400]);
  });

  it('exports frozen definitions and status helpers', () => {
    expect(RECOVERY_STEPS).toEqual(['OPENED', 'FROZEN', 'REVERIFIED', 'RESET', 'ROLLED_BACK', 'RELEASED', 'UNLOCKED', 'CLOSED']);
    expect(RECOVERY_OUTCOMES).toEqual(['recovered', 'false_positive', 'aborted']);
    expect(Object.isFrozen(RECOVERY_ACTIONS) && Object.isFrozen(RECOVERY_ACTIONS.unlock) && Object.isFrozen(RECOVERY_ACTIONS.unlock.from)).toBe(true);
    expect([caseStatusFor('OPENED'), caseStatusFor('FROZEN'), caseStatusFor('CLOSED')]).toEqual(['OPEN', 'IN_REVIEW', 'RESOLVED']);
    expect(isTerminalStep('UNLOCKED') && !isTerminalStep('RELEASED')).toBe(true);
    expect(needsSecondReviewer('freeze', { step: 'OPENED' })).toBe(false);
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `npx vitest run backend/agents/core/account-security/__tests__/recovery-machine.test.js`
Expected: FAIL (module not found).

- [ ] **Step 3: Implement** — `backend/agents/core/account-security/recovery-machine.js`:

```js
// backend/agents/core/account-security/recovery-machine.js
/**
 * Account recovery checklist (ATO spec §8; plan ATO-3 rulings 3, 4): a pure, domain-neutral state machine. The caller
 * (domain wiring) loads the case, asks planTransition whether an action may run now and whether it needs a second
 * reviewer, performs the effects, then saves the returned `to` step. Nothing here reads or writes storage.
 *   OPENED -freeze-> FROZEN -reverify-> REVERIFIED -reset-> RESET -rollback-> ROLLED_BACK -release-> RELEASED -unlock-> UNLOCKED
 *   close_false_positive (OPENED | FROZEN | REVERIFIED) -> CLOSED; abort (any non-terminal step) -> CLOSED.
 * Second reviewer: unlock always; rollback when the selection is sensitive; close_false_positive once the account is
 * frozen (it unlocks). The second reviewer is any reviewer other than the case's first reviewer (normalised). A shared
 * admin credential is not an identity: callers pass only a resolved per-reviewer id as `actor`.
 */
import { normalizeReviewer } from '../safety/governance/reviewer-store.js';

export const RECOVERY_STEPS = Object.freeze(['OPENED', 'FROZEN', 'REVERIFIED', 'RESET', 'ROLLED_BACK', 'RELEASED', 'UNLOCKED', 'CLOSED']);
export const TERMINAL_STEPS = Object.freeze(['UNLOCKED', 'CLOSED']);
export const RECOVERY_OUTCOMES = Object.freeze(['recovered', 'false_positive', 'aborted']);
const LIVE_STEPS = Object.freeze(['OPENED', 'FROZEN', 'REVERIFIED', 'RESET', 'ROLLED_BACK', 'RELEASED']);
const action = (from, to, extra = {}) => Object.freeze({ from: Object.freeze([...from]), to, ...extra });
export const RECOVERY_ACTIONS = Object.freeze({
  freeze: action(['OPENED'], 'FROZEN'),
  reverify: action(['FROZEN'], 'REVERIFIED'),
  reset: action(['REVERIFIED'], 'RESET'),
  rollback: action(['RESET'], 'ROLLED_BACK', { secondReviewer: 'when_sensitive' }),
  release: action(['ROLLED_BACK'], 'RELEASED'),
  unlock: action(['RELEASED'], 'UNLOCKED', { secondReviewer: 'always', outcome: 'recovered' }),
  close_false_positive: action(['OPENED', 'FROZEN', 'REVERIFIED'], 'CLOSED', { secondReviewer: 'when_frozen', outcome: 'false_positive' }),
  abort: action(LIVE_STEPS, 'CLOSED', { outcome: 'aborted' })
});

export class RecoveryTransitionError extends Error {
  constructor(code, status) {
    super(code);
    this.name = 'RecoveryTransitionError';
    this.code = code;
    this.status = status;
  }
}

export const isTerminalStep = (step) => TERMINAL_STEPS.includes(step);
/** The case-queue status of a step: OPEN until freeze, IN_REVIEW while recovering, RESOLVED at a terminal step. */
export const caseStatusFor = (step) => (step === 'OPENED' ? 'OPEN' : isTerminalStep(step) ? 'RESOLVED' : 'IN_REVIEW');

export function needsSecondReviewer(name, { step, sensitive = false }) {
  const rule = RECOVERY_ACTIONS[name]?.secondReviewer;
  if (rule === 'always') return true;
  if (rule === 'when_sensitive') return sensitive === true;
  if (rule === 'when_frozen') return step !== 'OPENED';
  return false;
}

/** Validates one action against the current step and the reviewers; returns the transition or throws. */
export function planTransition({ step, action: name, actor, firstReviewer, sensitive = false }) {
  const def = RECOVERY_ACTIONS[name];
  if (!def) throw new RecoveryTransitionError('unknown_action', 400);
  const who = normalizeReviewer(actor);
  if (!who) throw new RecoveryTransitionError('reviewer_required', 401);
  if (!def.from.includes(step)) throw new RecoveryTransitionError('invalid_transition', 409);
  const second = needsSecondReviewer(name, { step, sensitive });
  if (second) {
    const first = normalizeReviewer(firstReviewer);
    if (!first) throw new RecoveryTransitionError('second_reviewer_unverifiable', 403);
    if (first === who) throw new RecoveryTransitionError('second_reviewer_required', 403);
  }
  return { action: name, from: step, to: def.to, outcome: def.outcome ?? null, secondReviewer: second, status: caseStatusFor(def.to) };
}
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npx vitest run backend/agents/core/account-security/__tests__/recovery-machine.test.js backend/agents/core/account-security/__tests__/import-boundary.test.js`
Expected: PASS. The import boundary allows `agents/core/safety`, and the file never names the seller domain.

- [ ] **Step 5: Commit**

```bash
git add backend/agents/core/account-security/recovery-machine.js backend/agents/core/account-security/__tests__/recovery-machine.test.js
git commit -m "feat(account-security): pure recovery state machine with guarded transitions and the second-reviewer rule

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 3: Core delivery queue (bounded retries, backoff, attempt timeout; never blocks) and `errorCode` defined once in core

**Files:**
- Create: `backend/agents/core/account-security/delivery-queue.js`, `backend/agents/core/account-security/__tests__/delivery-queue.test.js`
- Modify: `backend/agents/core/account-security/fields.js` (add `errorCode`), `backend/services/ato/constants.js` (re-export it)

**Interfaces:**
- Consumes: nothing beyond `fields.js`.
- Produces:
  - `errorCode(err)` (core `fields.js`; `services/ato/constants.js` re-exports the same function).
  - `DELIVERY_DEFAULTS` and `DeliveryQueue({ deliver(job, { attempt }), onSettled(job, outcome), config, setTimer, clearTimer })`.
  - Methods: `enqueue(job) -> boolean` (synchronous), `drain({ timeoutMs }) -> 'drained'|'timeout'`, `stop()` and `status()`.
  - `status()` returns `{ queued, inFlight, waitingRetry, accepted, delivered, failed, retried, dropped, duplicates, timeouts, settleFailed, lastFailureCode }`.
  - `outcome` is `{ ok: true, attempts, result }` or `{ ok: false, attempts, code }`; `attempts: 0` means the job never started (dropped or stopped).

- [ ] **Step 1: Write the failing test** — `backend/agents/core/account-security/__tests__/delivery-queue.test.js`:

```js
// Plan ATO-3 ruling 14 / R7: deliveries retry with backoff, are bounded per attempt and in number, and never block or
// throw into the caller.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { DeliveryQueue, DELIVERY_DEFAULTS } from '../delivery-queue.js';
import { errorCode } from '../fields.js';
import { errorCode as atoErrorCode } from '../../../../services/ato/constants.js';

afterEach(() => vi.useRealTimers());
const job = (id) => ({ id, payload: 'x' });

describe('DeliveryQueue', () => {
  it('delivers and settles once (ok); enqueue is synchronous', async () => {
    const settled = [];
    const q = new DeliveryQueue({ deliver: async () => 'r1', onSettled: (j, o) => settled.push([j.id, o]) });
    expect(q.enqueue(job('a'))).toBe(true);
    expect(settled).toEqual([]);   // nothing ran before enqueue returned
    expect(await q.drain({ timeoutMs: 1000 })).toBe('drained');
    expect(settled).toEqual([['a', { ok: true, attempts: 1, result: 'r1' }]]);
    expect(q.status()).toMatchObject({ delivered: 1, failed: 0, queued: 0, inFlight: 0 });
  });

  it('retries a failing delivery with backoff, then fails with the error code after maxAttempts', async () => {
    vi.useFakeTimers();
    const deliver = vi.fn(async () => { throw Object.assign(new Error('nope'), { code: 'ECONNREFUSED' }); });
    const settled = [];
    const q = new DeliveryQueue({ deliver, onSettled: (j, o) => settled.push(o), config: { maxAttempts: 3, backoffMs: [100, 500] } });
    q.enqueue(job('b'));
    await vi.advanceTimersByTimeAsync(0);
    expect(deliver).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(100);
    expect(deliver).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(499);
    expect(deliver).toHaveBeenCalledTimes(2);   // second backoff not yet over
    await vi.advanceTimersByTimeAsync(1);
    expect(deliver).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toEqual([{ ok: false, attempts: 3, code: 'ECONNREFUSED' }]);
    expect(q.status()).toMatchObject({ retried: 2, failed: 1, lastFailureCode: 'ECONNREFUSED' });
  });

  it('a hung delivery times out per attempt (delivery_timeout) and never holds the caller', async () => {
    vi.useFakeTimers();
    const settled = [];
    const q = new DeliveryQueue({ deliver: () => new Promise(() => {}), onSettled: (j, o) => settled.push(o), config: { maxAttempts: 2, attemptTimeoutMs: 50, backoffMs: [10] } });
    const t0 = Date.now();
    expect(q.enqueue(job('c'))).toBe(true);
    expect(Date.now() - t0).toBe(0);
    await vi.advanceTimersByTimeAsync(50 + 10 + 50);
    expect(settled).toEqual([{ ok: false, attempts: 2, code: 'delivery_timeout' }]);
    expect(q.status().timeouts).toBe(2);
  });

  it('a full queue drops the job (queue_full, attempts 0); a duplicate id is refused', async () => {
    const settled = [];
    const q = new DeliveryQueue({ deliver: () => new Promise(() => {}), onSettled: (j, o) => settled.push([j.id, o]), config: { maxQueued: 2, concurrency: 1, attemptTimeoutMs: 60000 } });
    expect(q.enqueue(job('d1'))).toBe(true);
    expect(q.enqueue(job('d1'))).toBe(false);
    expect(q.enqueue(job('d2'))).toBe(true);
    expect(q.enqueue(job('d3'))).toBe(false);
    await Promise.resolve();
    expect(settled).toEqual([['d3', { ok: false, attempts: 0, code: 'queue_full' }]]);
    expect(q.status()).toMatchObject({ dropped: 1, duplicates: 1, inFlight: 1, queued: 1 });
    q.stop();
  });

  it('respects concurrency', async () => {
    let active = 0;
    let peak = 0;
    const q = new DeliveryQueue({ deliver: async () => { active++; peak = Math.max(peak, active); await new Promise(r => setTimeout(r, 5)); active--; }, config: { concurrency: 2 } });
    for (const id of ['e1', 'e2', 'e3', 'e4', 'e5']) q.enqueue(job(id));
    expect(await q.drain({ timeoutMs: 2000 })).toBe('drained');
    expect(peak).toBe(2);
  });

  it('a throwing onSettled is counted, never thrown; stop settles waiting retries and queued jobs as stopped', async () => {
    vi.useFakeTimers();
    const q = new DeliveryQueue({ deliver: async () => { throw new Error('x'); }, onSettled: () => { throw new Error('boom'); }, config: { maxAttempts: 1 } });
    q.enqueue(job('f'));
    await vi.advanceTimersByTimeAsync(0);
    expect(q.status()).toMatchObject({ failed: 1, settleFailed: 1 });
    const settled = [];
    const q2 = new DeliveryQueue({ deliver: async () => { throw new Error('x'); }, onSettled: (j, o) => settled.push(o), config: { maxAttempts: 3, backoffMs: [10000] } });
    q2.enqueue(job('g'));
    await vi.advanceTimersByTimeAsync(0);
    q2.stop();
    expect(settled).toEqual([{ ok: false, attempts: 1, code: 'stopped' }]);
    expect(q2.enqueue(job('h'))).toBe(false);
  });

  it('defaults match ruling 14; errorCode is defined once (core) and re-exported by the seller wiring', () => {
    expect(DELIVERY_DEFAULTS).toEqual({ maxQueued: 500, maxAttempts: 3, backoffMs: [2000, 10000, 60000], attemptTimeoutMs: 10000, concurrency: 2 });
    expect(atoErrorCode).toBe(errorCode);
    expect(errorCode(Object.assign(new Error('secret@example.test'), { code: 'EAUTH' }))).toBe('EAUTH');
    expect(errorCode(new TypeError('x'))).toBe('TypeError');
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `npx vitest run backend/agents/core/account-security/__tests__/delivery-queue.test.js`
Expected: FAIL (module not found).

- [ ] **Step 3: Implement**

Append to `backend/agents/core/account-security/fields.js`:

```js
/** A code-only label for an error (never its message: no PII, no secrets). Defined once here (F5); the seller wiring
 *  re-exports it from services/ato/constants.js. */
export const errorCode = (err) => String(err?.code || err?.name || 'error').slice(0, 64);
```

In `backend/services/ato/constants.js`, replace `export const errorCode = (err) => String(err?.code || err?.name || 'error').slice(0, 64);` with:

```js
export { errorCode } from '../../agents/core/account-security/fields.js';   // F5: one definition (core), re-exported
```

(Keep the comment above it. `constants.js` still loads no config.)

`backend/agents/core/account-security/delivery-queue.js`:

```js
// backend/agents/core/account-security/delivery-queue.js
/**
 * Bounded retry queue for outbound deliveries (ATO spec §8; plan ATO-3 ruling 14). Domain-neutral: `deliver(job, {
 * attempt })` does the work and may throw or hang; neither ever reaches the caller.
 *   enqueue(job) is synchronous: false when the queue is full (dropped: onSettled gets { ok: false, attempts: 0, code:
 *   'queue_full' }), when the job id is already queued / in flight / waiting (duplicate), or after stop(). The action
 *   that triggered the delivery never waits for it.
 *   Each attempt is bounded by attemptTimeoutMs (code delivery_timeout). A failed attempt is retried after
 *   backoffMs[attempt - 1] (the last value repeats) up to maxAttempts; then onSettled(job, { ok: false, attempts, code }).
 *   Success: onSettled(job, { ok: true, attempts, result }). onSettled runs once per job; its failure is counted
 *   (settleFailed), never thrown. status() holds counters and codes only, never payloads.
 */
import { errorCode } from './fields.js';

export const DELIVERY_DEFAULTS = Object.freeze({ maxQueued: 500, maxAttempts: 3, backoffMs: Object.freeze([2000, 10000, 60000]), attemptTimeoutMs: 10000, concurrency: 2 });
const TIMEOUT = Symbol('delivery_timeout');

export class DeliveryQueue {
  constructor({ deliver, onSettled = () => {}, config = {}, setTimer = setTimeout, clearTimer = clearTimeout }) {
    this.deliver = deliver;
    this.onSettled = onSettled;
    this.config = { ...DELIVERY_DEFAULTS, ...config };
    this.setTimer = setTimer;
    this.clearTimer = clearTimer;
    this.ready = [];              // { job, attempt } waiting for a worker
    this.ids = new Set();         // ids queued, in flight or waiting for a retry
    this.retries = new Map();     // timer -> { job, attempt }
    this.inFlight = 0;
    this.stopped = false;
    this.idleWaiters = [];
    this.stats = { accepted: 0, delivered: 0, failed: 0, retried: 0, dropped: 0, duplicates: 0, timeouts: 0, settleFailed: 0, lastFailureCode: null };
  }

  get size() { return this.ready.length + this.inFlight + this.retries.size; }

  enqueue(job) {
    try {
      if (!job || typeof job.id !== 'string' || !job.id) return false;
      if (this.stopped) { this.stats.dropped++; this._settle(job, { ok: false, attempts: 0, code: 'stopped' }); return false; }
      if (this.ids.has(job.id)) { this.stats.duplicates++; return false; }
      if (this.size >= this.config.maxQueued) {
        this.stats.dropped++;
        this.stats.lastFailureCode = 'queue_full';
        this._settle(job, { ok: false, attempts: 0, code: 'queue_full' });
        return false;
      }
      this.ids.add(job.id);
      this.stats.accepted++;
      this.ready.push({ job, attempt: 1 });
      queueMicrotask(() => this._pump());   // never run delivery code inside enqueue
      return true;
    } catch {
      return false;
    }
  }

  _pump() {
    while (!this.stopped && this.inFlight < this.config.concurrency && this.ready.length) {
      const item = this.ready.shift();
      this.inFlight++;
      void this._run(item);
    }
    this._checkIdle();
  }

  async _run({ job, attempt }) {
    let timer;
    try {
      const timeout = new Promise((resolve) => { timer = this.setTimer(() => resolve(TIMEOUT), this.config.attemptTimeoutMs); timer?.unref?.(); });
      const work = Promise.resolve().then(() => this.deliver(job, { attempt }));
      work.catch(() => {});   // a late failure after a timeout stays isolated
      const result = await Promise.race([work, timeout]);
      if (result === TIMEOUT) {
        this.stats.timeouts++;
        throw Object.assign(new Error('delivery timed out'), { code: 'delivery_timeout' });
      }
      this.stats.delivered++;
      this._done(job, { ok: true, attempts: attempt, result });
    } catch (err) {
      const code = errorCode(err);
      this.stats.lastFailureCode = code;
      if (attempt < this.config.maxAttempts && !this.stopped) {
        this.stats.retried++;
        this._retryLater({ job, attempt: attempt + 1 });
      } else {
        this.stats.failed++;
        this._done(job, { ok: false, attempts: attempt, code });
      }
    } finally {
      this.clearTimer(timer);
      this.inFlight--;
      this._pump();
    }
  }

  _backoff(failedAttempt) {
    const b = this.config.backoffMs;
    return b[Math.min(failedAttempt - 1, b.length - 1)];
  }

  _retryLater(item) {
    const t = this.setTimer(() => {
      this.retries.delete(t);
      this.ready.push(item);
      this._pump();
    }, this._backoff(item.attempt - 1));
    t?.unref?.();
    this.retries.set(t, item);
  }

  _done(job, outcome) {
    this.ids.delete(job.id);
    this._settle(job, outcome);
  }

  _settle(job, outcome) {
    try {
      const p = this.onSettled(job, outcome);
      if (p && typeof p.then === 'function') p.then(undefined, () => { this.stats.settleFailed++; });
    } catch {
      this.stats.settleFailed++;
    }
  }

  _checkIdle() {
    if (this.size === 0 && this.idleWaiters.length) for (const w of this.idleWaiters.splice(0)) w('drained');
  }

  /** Resolves 'drained' once nothing is queued, in flight or waiting for a retry, or 'timeout' after timeoutMs. */
  drain({ timeoutMs = 30000 } = {}) {
    if (this.size === 0) return Promise.resolve('drained');
    return new Promise((resolve) => {
      let t;
      const done = (v) => { this.clearTimer(t); resolve(v); };
      t = this.setTimer(() => {
        const i = this.idleWaiters.indexOf(done);
        if (i >= 0) this.idleWaiters.splice(i, 1);
        resolve('timeout');
      }, timeoutMs);
      t?.unref?.();
      this.idleWaiters.push(done);
    });
  }

  /** Stops new work: waiting retries and not-yet-started jobs settle as failed ('stopped'); in-flight attempts finish
   *  (each bounded by attemptTimeoutMs). Later enqueues are refused. */
  stop() {
    this.stopped = true;
    for (const [t, item] of this.retries) {
      this.clearTimer(t);
      this.stats.failed++;
      this.ids.delete(item.job.id);
      this._settle(item.job, { ok: false, attempts: item.attempt - 1, code: 'stopped' });
    }
    this.retries.clear();
    for (const { job } of this.ready.splice(0)) {
      this.stats.failed++;
      this._done(job, { ok: false, attempts: 0, code: 'stopped' });
    }
    this._checkIdle();
  }

  status() {
    return { queued: this.ready.length, inFlight: this.inFlight, waitingRetry: this.retries.size, ...this.stats };
  }
}
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npx vitest run backend/agents/core/account-security backend/services/ato/__tests__/constants-once.test.js backend/services/ato/__tests__/ingestion.test.js`
Expected: PASS. `errorCode` keeps its behaviour for every existing importer.

- [ ] **Step 5: Commit**

```bash
git add backend/agents/core/account-security/delivery-queue.js backend/agents/core/account-security/__tests__/delivery-queue.test.js backend/agents/core/account-security/fields.js backend/services/ato/constants.js
git commit -m "feat(account-security): bounded delivery queue (retries, backoff, attempt timeout, never blocks); errorCode defined once in core

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 4: Seller notifications — templates, recipient guard, `seller_notifications` store, nodemailer transport, `SellerNotifier`

**Files:**
- Create: `backend/services/ato/notifications/templates.js`, `backend/services/ato/notifications/recipients.js`, `backend/services/ato/notifications/store.js`, `backend/services/ato/notifications/transport.js`, `backend/services/ato/notifications/notifier.js`, `backend/services/ato/__tests__/notifications.test.js`

**Interfaces:**
- Consumes: `DeliveryQueue` (Task 3), `CHANGE_EVENT_FIELDS`, `mask.js`, `queryAllByRun` / `queryAllWhere`, `errorCode`.
- Produces:
  - `templates.js`: `NOTIFY_TEMPLATE_VERSION = 'ato-notify-v1'`, `NOTIFICATION_KINDS`, `RECOVERY_STEP_KEYS` and `renderNotification(kind, ctx) -> { subject, text }`.
  - `recipients.js`: `RECIPIENT_DOMAIN = 'example.test'` and `isAllowedRecipient(address)`.
  - `store.js`: `NOTIFICATION_STATUSES`, `notificationIdFor(kind, sourceRef, recipient)`, `NotificationStore({ getDb })` with `get`, `save`, `listBySeller(sellerId, { sinceIso, limit })`, `listByCase(caseId, limit)`, `listSince(sinceIso, limit)` and `listByRun(runId)`.
  - `transport.js`: `smtpConfigFromEnv(env) -> { host, port, from }` and `createSmtpTransport({ host, port, loadNodemailer }) -> { send(message) -> { messageId }, close() }`.
  - `notifier.js`:
    - `NOTIFY_MAX_EVENT_AGE_MS`, `runTagFor(runId)`;
    - `SellerNotifier({ store, transport, from, queueConfig, clock, log, maxEventAgeMs })` with the synchronous, never-throwing hooks `notify(spec)`, `onAuthEvent(event, { identityBefore, deviceNew })`, `onStepUpIssued({ challenge, identity })` and `onRecovery({ kind, step, sourceRef, caseId, identity, at, caseRef, watch })`, plus `drain`, `stop` and `status()`;
    - `createSellerNotifier({ getDb, env, transport, clock, log })` (async: it lazy-loads nodemailer).
  - `status()` returns `{ requested, sent, failed, rejected, skipped, persistFailed, lastFailureCode, queued, inFlight, waitingRetry, retried, dropped, duplicates, timeouts }`.

- [ ] **Step 1: Write the failing test** — `backend/services/ato/__tests__/notifications.test.js`:

```js
// Plan ATO-3 rulings 13, 14 / R7, R8: templates carry no secrets or links; only @example.test recipients; every message is
// recorded; sends go through the retry queue and never block the caller (hung and failing transports); previous contact.
import { describe, it, expect, vi } from 'vitest';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';
import { renderNotification, NOTIFICATION_KINDS, RECOVERY_STEP_KEYS } from '../notifications/templates.js';
import { isAllowedRecipient } from '../notifications/recipients.js';
import { NotificationStore, notificationIdFor } from '../notifications/store.js';
import { smtpConfigFromEnv, createSmtpTransport } from '../notifications/transport.js';
import { SellerNotifier, runTagFor, NOTIFY_MAX_EVENT_AGE_MS } from '../notifications/notifier.js';

const NOW = Date.parse('2026-12-13T12:00:00.000Z');
const at = (minAgo) => new Date(NOW - minAgo * 60e3).toISOString();
const identity = { sellerId: 'SLR-N1', email: 'slr-n1@example.test', phone: '+1-555-0101', bank: { token: 'btok_n1_00000001', last4: '4242' }, mfa: { enabled: true, method: 'sms' }, runId: 'SIM-3-N', simulated: true };
const LINKISH = /https?:|www\.|:\/\/|href|<a\b/i;
const SECRETISH = /btok_|password:|code:\s*\d|\b\d{6}\b/i;

function setup({ transport, queueConfig } = {}) {
  const db = fakeQueryDb();
  const sent = [];
  const t = transport ?? { send: vi.fn(async (m) => { sent.push(m); return { messageId: `<m${sent.length}@local>` }; }) };
  const notifier = new SellerNotifier({ store: new NotificationStore({ getDb: () => db }), transport: t, from: 'security@marketplace.example.test', clock: () => NOW, log: () => {}, queueConfig: { backoffMs: [5], attemptTimeoutMs: 50, ...queueConfig } });
  const rows = () => [...db.tables.get('seller_notifications')?.values() ?? []].map(r => r.data);
  return { db, sent, t, notifier, rows };
}

describe('templates', () => {
  it('every kind renders plain text with no link, URL or secret, and ends with the dashboard advice', () => {
    const ctx = { at: at(1), maskedAfter: 'x***@example.test', caseRef: 'CASE-ATO-0123456789AB', watch: true };
    for (const kind of NOTIFICATION_KINDS) {
      const steps = kind === 'recovery_step' ? RECOVERY_STEP_KEYS : [null];
      for (const step of steps) {
        const { subject, text } = renderNotification(kind, { ...ctx, step });
        expect(subject.length).toBeGreaterThan(5);
        expect(`${subject}\n${text}`).not.toMatch(LINKISH);
        expect(`${subject}\n${text}`).not.toMatch(SECRETISH);
        expect(text).toContain('seller dashboard');
      }
    }
    expect(() => renderNotification('recovery_step', { at: at(1), step: 'nope' })).toThrow();
    expect(() => renderNotification('wire_money', {})).toThrow();
  });
});

describe('recipients and config', () => {
  it('only @example.test addresses are allowed', () => {
    expect(isAllowedRecipient('slr-n1@example.test')).toBe(true);
    for (const bad of ['a@example.com', 'a@example.test.evil.com', 'a@sub.example.test', 'example.test', null, '', 'a b@example.test']) expect(isAllowedRecipient(bad)).toBe(false);
  });
  it('SMTP config defaults to 127.0.0.1:1025 and respects env', () => {
    expect(smtpConfigFromEnv({})).toEqual({ host: '127.0.0.1', port: 1025, from: 'security@marketplace.example.test' });
    expect(smtpConfigFromEnv({ SMTP_HOST: 'mailpit', SMTP_PORT: '2525', ATO_NOTIFY_FROM: 'sec@example.test' })).toEqual({ host: 'mailpit', port: 2525, from: 'sec@example.test' });
    expect(smtpConfigFromEnv({ SMTP_PORT: 'abc' }).port).toBe(1025);
  });
  it('the transport is nodemailer, created lazily without TLS for the local catcher', async () => {
    const sendMail = vi.fn(async () => ({ messageId: '<x@y>' }));
    const createTransport = vi.fn(() => ({ sendMail, close: () => {} }));
    const t = await createSmtpTransport({ host: '127.0.0.1', port: 1025, loadNodemailer: async () => ({ default: { createTransport } }) });
    expect(createTransport).toHaveBeenCalledWith(expect.objectContaining({ host: '127.0.0.1', port: 1025, secure: false, ignoreTLS: true }));
    expect(await t.send({ to: 'a@example.test' })).toEqual({ messageId: '<x@y>' });
  });
});

describe('SellerNotifier', () => {
  it('identity events that happened send to the current address; an email change also to the previous one', async () => {
    const { notifier, sent, rows } = setup();
    notifier.onAuthEvent({ eventId: 'AEV-1', type: 'EMAIL_CHANGED', sellerId: 'SLR-N1', ts: at(2), change: { field: 'email', after: 'new.addr@example.test' }, runId: 'SIM-3-N', simulated: true }, { identityBefore: identity });
    expect(await notifier.drain({ timeoutMs: 1000 })).toBe('drained');
    expect(sent.map(m => m.to).sort()).toEqual(['new.addr@example.test', 'slr-n1@example.test']);
    for (const m of sent) {
      expect(m.text).not.toMatch(LINKISH);
      expect(m.text).not.toContain('new.addr@example.test');   // contact values are masked in the body
      expect(m.headers['X-Tags']).toContain(runTagFor('SIM-3-N'));
    }
    expect(rows().map(r => [r.recipientRole, r.status, r.kind]).sort()).toEqual([['current', 'SENT', 'email_changed'], ['previous', 'SENT', 'email_changed']]);
    expect(rows().every(r => !('text' in r) && r.runId === 'SIM-3-N' && r.simulated === true)).toBe(true);
  });

  it('new-device sign-in only for a device first seen; stale (> 1 h) and blocked events never send', async () => {
    const { notifier, sent } = setup();
    notifier.onAuthEvent({ eventId: 'AEV-2', type: 'LOGIN_SUCCESS', sellerId: 'SLR-N1', ts: at(1) }, { identityBefore: identity, deviceNew: false });
    notifier.onAuthEvent({ eventId: 'AEV-3', type: 'LOGIN_SUCCESS', sellerId: 'SLR-N1', ts: at(NOTIFY_MAX_EVENT_AGE_MS / 60e3 + 1) }, { identityBefore: identity, deviceNew: true });
    notifier.onAuthEvent({ eventId: 'AEV-4', type: 'BANK_CHANGED', sellerId: 'SLR-N1', ts: at(1), blocked: 'account_recovering', change: { field: 'bank', after: { token: 'btok_x_0000000', last4: '9999' } } }, { identityBefore: identity });
    notifier.onAuthEvent({ eventId: 'AEV-5', type: 'LOGIN_SUCCESS', sellerId: 'SLR-N1', ts: at(1) }, { identityBefore: identity, deviceNew: true });
    await notifier.drain({ timeoutMs: 1000 });
    expect(sent).toHaveLength(1);
    expect(sent[0].subject).toMatch(/new sign-in/);
  });

  it('a recipient outside @example.test is rejected and recorded (REJECTED), never sent', async () => {
    const { notifier, t, rows } = setup();
    notifier.onRecovery({ kind: 'account_locked', sourceRef: 'CASE-ATO-0123456789AB:freeze', caseId: 'CASE-ATO-0123456789AB', identity: { ...identity, email: 'victim@gmail.com' }, at: at(0) });
    await notifier.drain({ timeoutMs: 1000 });
    await new Promise(r => setTimeout(r, 0));
    expect(t.send).not.toHaveBeenCalled();
    expect(rows()).toEqual([expect.objectContaining({ status: 'REJECTED', lastErrorCode: 'recipient_domain_rejected', caseId: 'CASE-ATO-0123456789AB' })]);
    expect(notifier.status().rejected).toBe(1);
  });

  it('a hung transport never blocks the caller; attempts time out, retry, then FAILED with the code', async () => {
    const { notifier, rows } = setup({ transport: { send: () => new Promise(() => {}) }, queueConfig: { maxAttempts: 2 } });
    const t0 = performance.now();
    notifier.onRecovery({ kind: 'account_locked', sourceRef: 'CASE-ATO-0123456789AB:freeze', caseId: 'CASE-ATO-0123456789AB', identity, at: at(0) });
    expect(performance.now() - t0).toBeLessThan(20);   // returned at once
    expect(await notifier.drain({ timeoutMs: 2000 })).toBe('drained');
    await new Promise(r => setTimeout(r, 5));
    expect(rows()).toEqual([expect.objectContaining({ status: 'FAILED', attempts: 2, lastErrorCode: 'delivery_timeout' })]);
    expect(notifier.status()).toMatchObject({ failed: 1, timeouts: 2, retried: 1 });
  });

  it('a failing transport retries and records FAILED; a later identical notification of a SENT row is never re-sent', async () => {
    let calls = 0;
    const flaky = { send: vi.fn(async () => { calls++; if (calls === 1) throw Object.assign(new Error('x'), { code: 'ECONNREFUSED' }); return { messageId: '<ok@local>' }; }) };
    const { notifier, rows } = setup({ transport: flaky });
    const spec = { kind: 'recovery_step', step: 'reset', sourceRef: 'CASE-ATO-0123456789AB:reset', caseId: 'CASE-ATO-0123456789AB', identity, at: at(0) };
    notifier.onRecovery(spec);
    await notifier.drain({ timeoutMs: 1000 });
    expect(rows()).toEqual([expect.objectContaining({ status: 'SENT', attempts: 2, smtpMessageId: '<ok@local>' })]);
    notifier.onRecovery(spec);
    await notifier.drain({ timeoutMs: 1000 });
    expect(flaky.send).toHaveBeenCalledTimes(2);
    expect(notifier.status().skipped).toBe(1);
  });

  it('a full queue records DROPPED; a step-up notification is sent only through onStepUpIssued (no would-have path exists)', async () => {
    const { notifier, rows } = setup({ transport: { send: () => new Promise(() => {}) }, queueConfig: { maxQueued: 1, concurrency: 1, attemptTimeoutMs: 60000 } });
    notifier.onRecovery({ kind: 'recovery_step', step: 'reset', sourceRef: 'C:reset', caseId: null, identity, at: at(0) });
    notifier.onRecovery({ kind: 'recovery_step', step: 'release', sourceRef: 'C:release', caseId: null, identity, at: at(0) });
    await new Promise(r => setTimeout(r, 5));
    expect(rows().map(r => r.status).sort()).toEqual(['DROPPED', 'QUEUED']);
    notifier.stop();
    expect(typeof SellerNotifier.prototype.onStepUpIssued).toBe('function');
    expect(Object.getOwnPropertyNames(SellerNotifier.prototype).filter(n => /would|shadow/i.test(n))).toEqual([]);
  });

  it('notification ids are deterministic per (kind, source, recipient) and carry no address in clear', () => {
    const id = notificationIdFor('email_changed', 'AEV-1', 'slr-n1@example.test');
    expect(id).toMatch(/^NTF-[0-9a-f]{20}$/);
    expect(notificationIdFor('email_changed', 'AEV-1', 'slr-n1@example.test')).toBe(id);
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `npx vitest run backend/services/ato/__tests__/notifications.test.js`
Expected: FAIL (modules not found).

- [ ] **Step 3: Implement**

`backend/services/ato/notifications/templates.js`:

```js
// backend/services/ato/notifications/templates.js
/** Seller security notification templates (plan ATO-3 rulings 13, 21; spec §8). Plain text only: no URL or link, no
 *  secret, no IP or device detail. Contact values arrive already masked (mask.js). Every message ends with the same advice
 *  to review the account in the dashboard (never a link that acts on the account). Versioned: ato-notify-v1. */
export const NOTIFY_TEMPLATE_VERSION = 'ato-notify-v1';
export const NOTIFICATION_KINDS = Object.freeze(['new_device_sign_in', 'email_changed', 'phone_changed', 'mfa_changed', 'bank_changed', 'step_up_issued', 'account_locked', 'recovery_step', 'recovery_complete']);
const STEP_TEXT = Object.freeze({
  reverify_passed: 'Your identity was verified.',
  reverify_failed: 'An identity verification attempt for your account did not succeed. Your account stays protected.',
  reset: 'Your password and two-step verification were reset. You will set new ones at your next sign-in.',
  rollback: 'Changes made to your account during the incident were reviewed and reversed where needed.',
  release: 'Held payouts were released to the payout account on file.'
});
export const RECOVERY_STEP_KEYS = Object.freeze(Object.keys(STEP_TEXT));
const FIELD_TEXT = Object.freeze({ email_changed: 'email address', phone_changed: 'phone number', mfa_changed: 'two-step verification method', bank_changed: 'payout bank account' });
const FOOTER = 'If you did not expect this message, review your account security in your seller dashboard. We will never ask for your password or a verification code by email.';
const when = (iso) => `${String(iso).slice(0, 16).replace('T', ' ')} UTC`;
const bad = (code) => Object.assign(new Error(code), { code });

export function renderNotification(kind, ctx = {}) {
  switch (kind) {
    case 'new_device_sign_in':
      return { subject: 'Security alert: new sign-in to your seller account', text: `We noticed a sign-in to your seller account from a device we had not seen before, at ${when(ctx.at)}.\n\nIf this was you, no action is needed.\n\n${FOOTER}` };
    case 'email_changed': case 'phone_changed': case 'mfa_changed': case 'bank_changed': {
      const what = FIELD_TEXT[kind];
      const now = ctx.maskedAfter ? ` It is now ${ctx.maskedAfter}.` : '';
      const previous = ctx.recipientRole === 'previous' ? ' You are receiving this at the previous address on file.' : '';
      return { subject: `Security alert: your ${what} was changed`, text: `The ${what} on your seller account was changed at ${when(ctx.at)}.${now}${previous}\n\n${FOOTER}` };
    }
    case 'step_up_issued':
      return { subject: 'Security check requested on your seller account', text: `We asked for an extra verification step on your seller account at ${when(ctx.at)} to keep it safe.\n\n${FOOTER}` };
    case 'account_locked':
      return { subject: 'Your seller account is temporarily locked', text: `We temporarily locked your seller account at ${when(ctx.at)} while our team secures it. Payouts are held and account changes are paused until the review is complete.${ctx.caseRef ? ` Case reference: ${ctx.caseRef}.` : ''}\n\n${FOOTER}` };
    case 'recovery_step': {
      const t = STEP_TEXT[ctx.step];
      if (!t) throw bad('unknown_recovery_step');
      return { subject: 'Update on the security review of your seller account', text: `${t} (${when(ctx.at)})\n\n${FOOTER}` };
    }
    case 'recovery_complete':
      return { subject: 'Your seller account is restored', text: `The security review of your seller account is complete and the account is unlocked (${when(ctx.at)}).${ctx.watch ? ' For the next 14 days we will ask for extra verification on sensitive changes.' : ''}\n\n${FOOTER}` };
    default:
      throw bad('unknown_notification_kind');
  }
}
```

`backend/services/ato/notifications/recipients.js`:

```js
// backend/services/ato/notifications/recipients.js — R7: the sender refuses every recipient outside the synthetic domain.
export const RECIPIENT_DOMAIN = 'example.test';
const RECIPIENT_RE = /^[A-Za-z0-9._+-]{1,64}@example\.test$/i;
export const isAllowedRecipient = (address) => typeof address === 'string' && RECIPIENT_RE.test(address);
```

`backend/services/ato/notifications/store.js`:

```js
// backend/services/ato/notifications/store.js — seller_notifications (migration 024): every message and its delivery
// status. Rows hold the recipient (synthetic @example.test), kind, subject, status and ids; never the body. Every limited
// query bounds createdAt in its WHERE clause (db_ops.query orders by insertion) or reads exhaustively.
import { createHash } from 'crypto';
import { rowData, queryAllByRun, queryAllWhere } from '../../../agents/core/account-security/fields.js';

const TABLE = 'seller_notifications';
const PK = 'notification_id';
export const NOTIFICATION_STATUSES = Object.freeze(['QUEUED', 'SENT', 'FAILED', 'REJECTED', 'DROPPED']);
export const notificationIdFor = (kind, sourceRef, recipient) => `NTF-${createHash('sha256').update(`${kind}:${sourceRef}:${recipient}`).digest('hex').slice(0, 20)}`;
const byCreatedDesc = (a, b) => String(b.createdAt).localeCompare(String(a.createdAt)) || String(b.notificationId).localeCompare(String(a.notificationId));

export class NotificationStore {
  constructor({ getDb }) { this.getDb = getDb; }

  async get(id) { return id ? rowData(await this.getDb().getById(TABLE, PK, id)) : null; }

  async save(row) {
    await this.getDb().insert(TABLE, PK, row.notificationId, row);
    return row;
  }

  async listBySeller(sellerId, { sinceIso, limit = 100 } = {}) {
    const rows = (await this.getDb().query(TABLE, "data->>'sellerId' = ? AND data->>'createdAt' >= ?", [sellerId, sinceIso], limit * 2)).map(rowData)
      .filter(r => r && r.sellerId === sellerId && String(r.createdAt) >= sinceIso);
    return rows.sort(byCreatedDesc).slice(0, limit);
  }

  async listByCase(caseId, limit = 200) {
    const rows = await queryAllWhere(this.getDb(), TABLE, "data->>'caseId' = ?", [caseId], (r) => r.caseId === caseId, limit);
    return rows.sort(byCreatedDesc).slice(0, limit);
  }

  async listSince(sinceIso, limit = 500) {
    const rows = (await this.getDb().query(TABLE, "data->>'createdAt' >= ?", [sinceIso], limit + 1)).map(rowData).filter(r => r && String(r.createdAt) >= sinceIso);
    return rows.sort(byCreatedDesc).slice(0, limit);
  }

  listByRun(runId, limit = 1000) { return queryAllByRun(this.getDb(), TABLE, runId, limit); }
}
```

`backend/services/ato/notifications/transport.js`:

```js
// backend/services/ato/notifications/transport.js — SMTP through nodemailer (R7). Config from env with safe local
// defaults (Mailpit on 127.0.0.1:1025); nodemailer is imported lazily so a missing package never stops the gateway (boot
// reports notifications OFF with a code). No TLS: the only target is the local catcher.
export function smtpConfigFromEnv(env = process.env) {
  const port = Number(env.SMTP_PORT);
  return {
    host: env.SMTP_HOST || '127.0.0.1',
    port: Number.isInteger(port) && port > 0 && port < 65536 ? port : 1025,
    from: env.ATO_NOTIFY_FROM || 'security@marketplace.example.test'
  };
}

export async function createSmtpTransport({ host, port, loadNodemailer = () => import('nodemailer') }) {
  const mod = await loadNodemailer();
  const nodemailer = mod?.default ?? mod;
  const t = nodemailer.createTransport({ host, port, secure: false, ignoreTLS: true, connectionTimeout: 5000, greetingTimeout: 5000, socketTimeout: 10000 });
  return {
    async send(message) {
      const info = await t.sendMail(message);
      return { messageId: typeof info?.messageId === 'string' ? info.messageId.slice(0, 200) : null };
    },
    close() { try { t.close?.(); } catch { /* best effort */ } }
  };
}
```

`backend/services/ato/notifications/notifier.js`:

```js
// backend/services/ato/notifications/notifier.js
/**
 * Seller security notifications (spec §8; plan ATO-3 rulings 13, 14, 21). Every hook is synchronous and never throws: the
 * security action that triggered it continues at once. Messages go through the core DeliveryQueue (bounded, retries with
 * backoff, attempt timeout) to the SMTP transport. Every message is recorded in seller_notifications (QUEUED -> SENT |
 * FAILED; REJECTED for a recipient outside @example.test; DROPPED when the queue is full). A SENT row is never sent again
 * (ids are deterministic per kind, source and recipient). Bodies are not stored. Logs carry codes only.
 * Shadow (ruling 13): only identity events that happened and real recovery steps notify; step_up_issued is sent only for
 * a challenge that was actually issued (onStepUpIssued); there is no path for would-have actions.
 */
import { DeliveryQueue } from '../../../agents/core/account-security/delivery-queue.js';
import { CHANGE_EVENT_FIELDS } from '../../../agents/core/account-security/event-types.js';
import { errorCode } from '../constants.js';
import { maskEmail, maskPhone, maskBank } from '../mask.js';
import { NotificationStore, notificationIdFor } from './store.js';
import { renderNotification, NOTIFY_TEMPLATE_VERSION } from './templates.js';
import { isAllowedRecipient } from './recipients.js';
import { createSmtpTransport, smtpConfigFromEnv } from './transport.js';

export const NOTIFY_MAX_EVENT_AGE_MS = 3600000;
const FUTURE_SLACK_MS = 300000;
const CHANGE_KIND = Object.freeze({ email: 'email_changed', phone: 'phone_changed', mfa: 'mfa_changed', bank: 'bank_changed' });
/** Mailpit tag of a run's messages (X-Tags header; cleanup deletes by it). */
export const runTagFor = (runId) => `ato-run-${String(runId).toLowerCase().replace(/[^a-z0-9._-]/g, '-')}`;
const maskedText = (field, after) => (field === 'email' ? maskEmail(after) : field === 'phone' ? maskPhone(after) : field === 'bank' ? maskBank(after) : (after?.method ?? null));

export class SellerNotifier {
  constructor({ store, transport, from, queueConfig = {}, clock = Date.now, log = (m) => console.warn(m), maxEventAgeMs = NOTIFY_MAX_EVENT_AGE_MS }) {
    Object.assign(this, { store, transport, from, clock, log, maxEventAgeMs });
    this.stats = { requested: 0, sent: 0, failed: 0, rejected: 0, skipped: 0, persistFailed: 0, lastFailureCode: null };
    this.queue = new DeliveryQueue({ deliver: (job, { attempt }) => this._deliver(job, attempt), onSettled: (job, r) => this._settled(job, r), config: queueConfig });
  }

  _now() { return new Date(this.clock()).toISOString(); }

  _fail(err) {
    this.stats.lastFailureCode = errorCode(err);
    this.log(`[ato] notification failed: ${errorCode(err)}`);
  }

  _persist(row) {
    return Promise.resolve().then(() => this.store.save(row)).catch((err) => { this.stats.persistFailed++; this._fail(err); });
  }

  /** recipients: [{ address, role: 'current' | 'previous' }]. Never throws, never awaits. */
  notify({ kind, sellerId, recipients, ctx = {}, sourceRef, caseId = null, runId = null, simulated = false }) {
    try {
      const createdAt = this._now();
      const seen = new Set();
      for (const { address, role } of recipients || []) {
        if (!address || seen.has(address)) continue;
        seen.add(address);
        this.stats.requested++;
        let rendered;
        try { rendered = renderNotification(kind, { ...ctx, recipientRole: role }); } catch (err) { this._fail(err); continue; }
        const id = notificationIdFor(kind, sourceRef, address);
        const row = {
          notificationId: id, sellerId, kind, templateVersion: NOTIFY_TEMPLATE_VERSION, recipient: address, recipientRole: role,
          subject: rendered.subject, status: 'QUEUED', attempts: 0, lastErrorCode: null, smtpMessageId: null, sourceRef, caseId,
          createdAt, updatedAt: createdAt, sentAt: null, runId: runId ?? null, simulated: simulated === true
        };
        if (!isAllowedRecipient(address)) {
          this.stats.rejected++;
          void this._persist({ ...row, status: 'REJECTED', lastErrorCode: 'recipient_domain_rejected' });
          continue;
        }
        this.queue.enqueue({ id, row, text: rendered.text });   // false: duplicate (ignored) or dropped (onSettled records DROPPED)
      }
    } catch (err) {
      this._fail(err);
    }
  }

  async _deliver(job, attempt) {
    const existing = await this.store.get(job.id);
    if (existing?.status === 'SENT') { this.stats.skipped++; return { skipped: true }; }
    const row = { ...job.row, createdAt: existing?.createdAt ?? job.row.createdAt, status: 'QUEUED', attempts: attempt, updatedAt: this._now() };
    await this.store.save(row);
    const headers = { 'X-ATO-Notification': job.id, 'X-Tags': ['ato-notify', ...(row.runId ? [runTagFor(row.runId)] : [])].join(',') };
    const info = await this.transport.send({ from: this.from, to: row.recipient, subject: row.subject, text: job.text, headers });
    this.stats.sent++;
    // The message is out: a failed status write must not trigger a retry (that would send it twice); it is counted.
    await this._persist({ ...row, status: 'SENT', sentAt: this._now(), updatedAt: this._now(), smtpMessageId: info?.messageId ?? null, lastErrorCode: null });
    return { sent: true };
  }

  async _settled(job, r) {
    if (r.ok) return;
    const status = r.attempts === 0 ? 'DROPPED' : 'FAILED';
    if (status === 'FAILED') this.stats.failed++;
    this.stats.lastFailureCode = r.code;
    this.log(`[ato] notification ${status.toLowerCase()}: ${r.code}`);
    const existing = await this.store.get(job.id).catch(() => null);
    await this._persist({ ...(existing ?? job.row), status, attempts: r.attempts, lastErrorCode: r.code, updatedAt: this._now() });
  }

  /** Ingestion hook (ruling 13): `identityBefore` is the identity as read before the event applied. */
  onAuthEvent(event, { identityBefore = null, deviceNew = false } = {}) {
    try {
      if (!event || !identityBefore || event.blocked) return;
      const age = this.clock() - Date.parse(event.ts);
      if (!(age <= this.maxEventAgeMs && age >= -FUTURE_SLACK_MS)) return;
      const base = { sellerId: event.sellerId, sourceRef: event.eventId, runId: event.runId ?? null, simulated: event.simulated === true };
      const current = identityBefore.email ?? null;
      if (event.type === 'LOGIN_SUCCESS') {
        if (deviceNew) this.notify({ ...base, kind: 'new_device_sign_in', recipients: [{ address: current, role: 'current' }], ctx: { at: event.ts } });
        return;
      }
      const field = CHANGE_EVENT_FIELDS[event.type];
      if (!field) return;
      const after = field === 'mfa' ? { enabled: true, method: event.change?.after?.method ?? null } : (event.change?.after ?? null);
      const recipients = field === 'email' ? [{ address: after, role: 'current' }, { address: current, role: 'previous' }] : [{ address: current, role: 'current' }];
      this.notify({ ...base, kind: CHANGE_KIND[field], recipients, ctx: { at: event.ts, maskedAfter: maskedText(field, after) } });
    } catch (err) {
      this._fail(err);
    }
  }

  /** Executor hook: a step-up challenge that was actually issued (block mode). Never called for would-have records. */
  onStepUpIssued({ challenge, identity }) {
    try {
      if (!challenge || !identity) return;
      this.notify({ kind: 'step_up_issued', sellerId: identity.sellerId, recipients: [{ address: identity.email, role: 'current' }], ctx: { at: challenge.issuedAt }, sourceRef: challenge.challengeId, runId: challenge.runId ?? null, simulated: challenge.simulated === true });
    } catch (err) {
      this._fail(err);
    }
  }

  /** Recovery hook: always to the identity's email AFTER the step (never to a contact being rolled back). */
  onRecovery({ kind, step = null, sourceRef, caseId = null, identity, at, caseRef = null, watch = false }) {
    try {
      if (!identity) return;
      this.notify({ kind, sellerId: identity.sellerId, recipients: [{ address: identity.email, role: 'current' }], ctx: { at, step, caseRef, watch }, sourceRef, caseId, runId: identity.runId ?? null, simulated: identity.simulated === true });
    } catch (err) {
      this._fail(err);
    }
  }

  drain(opts) { return this.queue.drain(opts); }

  stop() {
    this.queue.stop();
    try { this.transport?.close?.(); } catch { /* best effort */ }
  }

  status() {
    const q = this.queue.status();
    return { ...this.stats, queued: q.queued, inFlight: q.inFlight, waitingRetry: q.waitingRetry, retried: q.retried, dropped: q.dropped, duplicates: q.duplicates, timeouts: q.timeouts };
  }
}

/** Production wiring: SMTP from env (Mailpit by default), the seller_notifications store. */
export async function createSellerNotifier({ getDb, env = process.env, transport = null, clock, log } = {}) {
  const cfg = smtpConfigFromEnv(env);
  const t = transport ?? await createSmtpTransport({ host: cfg.host, port: cfg.port });
  const notifier = new SellerNotifier({ store: new NotificationStore({ getDb }), transport: t, from: cfg.from, ...(clock ? { clock } : {}), ...(log ? { log } : {}) });
  notifier.smtp = { host: cfg.host, port: cfg.port };
  return notifier;
}
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npx vitest run backend/services/ato/__tests__/notifications.test.js backend/services/ato/__tests__/mask.test.js`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add backend/services/ato/notifications backend/services/ato/__tests__/notifications.test.js
git commit -m "feat(ato): seller notifications (templates without links or secrets, @example.test guard, seller_notifications store, nodemailer transport, retry queue)

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 5: Ingestion — block sensitive changes while `RECOVERING`, the notifier hook (new device, changes, previous contact), `watchUntil` to prevention; executor `step_up_issued` hook

**Files:**
- Create: `backend/services/ato/__tests__/ingestion-recovery.test.js`
- Modify: `backend/services/ato/ingestion.js`, `backend/services/ato/executor.js`, `backend/services/ato/prevention.js` (factory option only), `backend/services/ato/api.js` (`INGESTION_STATUS_KEYS.notifyFailed`)

**Interfaces:**
- Consumes: `RECOVERING_BLOCK`, `BLOCKED_WHILE_RECOVERING` (Task 1), and `SellerNotifier.onAuthEvent` / `onStepUpIssued` (Task 4: synchronous, never throw).
- Produces:
  - `AtoIngestion.setNotifier(notifier)`.
  - Stored events while `RECOVERING` carry `blocked: 'account_recovering'` for the six blocked types.
  - New devices carry `firstEventId`.
  - Prevention is called as `prevention.handle(stored, { raw, watchUntil })` (Task 6 consumes `watchUntil`).
  - `ingestion.status().notifyFailed`.
  - `ActionExecutor({ ..., notifier })` calls `notifier.onStepUpIssued({ challenge, identity })` only for a challenge created by an `applied` STEP_UP.
  - `createAtoPrevention({ ..., notifier })` passes it to the executor.

- [ ] **Step 1: Write the failing test** — `backend/services/ato/__tests__/ingestion-recovery.test.js`:

```js
// Plan ATO-3 rulings 12, 13: while an analyst holds the account in RECOVERING, sensitive changes, password-reset
// completions and payout requests are recorded and scored but never applied; logins get revoked sessions. Notifications
// fire after the commit marker, never block, and an executor sends step_up_issued only for an applied challenge.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';
import { IpReputationStore } from '../../../agents/core/account-security/ip-reputation.js';
import { createAtoIngestion } from '../ingestion.js';
import { ATO_WEIGHTS_V1 } from '../scoring.js';
import { IdentityStore } from '../identity-store.js';
import { ActionExecutor } from '../executor.js';
import { BLOCKED_WHILE_RECOVERING } from '../constants.js';

const RUN = 'SIM-3-ING';
const raw = (n, over = {}) => ({ schemaVersion: 1, eventId: `AEV-R-${String(n).padStart(6, '0')}`, type: 'LOGIN_SUCCESS', sellerId: 'SLR-R1', sessionId: 'SES-R-1', deviceFingerprint: `fp:${RUN}:0`, ip: '198.19.0.7', geo: { city: 'Amsterdam', country: 'NL' }, userAgent: 'Mozilla/5.0 test', outcome: 'success', mfaMethod: null, channel: 'web', change: null, amount: null, ts: '2026-12-11T23:50:00.000Z', simulated: true, runId: RUN, ...over });
const identity = { sellerId: 'SLR-R1', country: 'NL', email: 'slr-r1@example.test', phone: '+1-555-0102', mfa: { enabled: true, method: 'sms', enrolledAt: null }, bank: { token: 'btok_owner_00001', last4: '1111' }, passwordChangedAt: '2026-10-01T00:00:00.000Z', state: 'ACTIVE', lockReason: null, watchUntil: null, runId: RUN, simulated: true };
const rows = (db, t) => [...(db.tables.get(t)?.values() || [])].map(r => r.data);
let db, ing, notifier, prevention;

beforeEach(async () => {
  db = fakeQueryDb({ appendOnly: [{ table: 'account_change_journal', allowDelete: (d) => d.simulated === true }] });
  ing = createAtoIngestion({ weights: ATO_WEIGHTS_V1, getDb: () => db, getThresholds: () => ({ AUTO_APPROVE_MAX_RISK: 30, AUTO_REJECT_MIN_RISK: 80 }), log: () => {}, clock: () => Date.parse('2026-12-12T00:00:00.000Z') });
  notifier = { onAuthEvent: vi.fn() };
  prevention = { handle: vi.fn(async () => null) };
  ing.setNotifier(notifier);
  ing.setPrevention(prevention);
  await new IpReputationStore({ getDb: () => db }).save({ ip: '198.19.0.7', asn: 'AS64503', networkType: 'residential', abuseScore: 0, source: 'simulated', runIds: [RUN], runId: RUN, simulated: true });
});
const provision = (over = {}) => new IdentityStore({ getDb: () => db }).provision({ ...identity, ...over });

describe('ingestion while RECOVERING', () => {
  it('blocks every sensitive type: no journal entry, no identity change, the event is stored, scored and marked', async () => {
    await provision({ state: 'RECOVERING' });
    await ing.ingest(raw(1));
    const changes = [
      ['EMAIL_CHANGED', { field: 'email', after: 'attacker.x@example.test' }],
      ['PHONE_CHANGED', { field: 'phone', after: '+1-555-0999' }],
      ['MFA_RESET', { field: 'mfa', after: { method: 'totp' } }],
      ['BANK_CHANGED', { field: 'bank', after: { token: 'btok_attacker_0001', last4: '9999' } }]
    ];
    let n = 2;
    for (const [type, change] of changes) expect((await ing.ingest(raw(n++, { type, change, ts: `2026-12-11T23:5${n}:00.000Z` }))).status).toBe('ingested');
    await ing.ingest(raw(n++, { type: 'PASSWORD_RESET_COMPLETED', ts: '2026-12-11T23:58:00.000Z' }));
    await ing.ingest(raw(n++, { type: 'PAYOUT_REQUESTED', amount: 900, ts: '2026-12-11T23:59:00.000Z' }));
    expect(rows(db, 'account_change_journal')).toEqual([]);
    expect(rows(db, 'seller_identities')[0]).toMatchObject({ email: identity.email, phone: identity.phone, bank: identity.bank, mfa: { method: 'sms' }, passwordChangedAt: identity.passwordChangedAt });
    const events = rows(db, 'auth_events');
    for (const t of BLOCKED_WHILE_RECOVERING) expect(events.find(e => e.type === t)).toMatchObject({ blocked: 'account_recovering', score: expect.objectContaining({ band: expect.any(String) }) });
    expect(events.find(e => e.type === 'LOGIN_SUCCESS').blocked).toBeUndefined();
  });

  it('a login while RECOVERING creates a REVOKED session; ACTIVE accounts are unchanged (control)', async () => {
    await provision({ state: 'RECOVERING' });
    await ing.ingest(raw(1));
    expect(rows(db, 'auth_sessions')[0]).toMatchObject({ status: 'REVOKED', revokedReason: 'account_recovering' });
    db.tables.clear();
    await new IpReputationStore({ getDb: () => db }).save({ ip: '198.19.0.7', asn: 'AS64503', networkType: 'residential', abuseScore: 0, source: 'simulated', runIds: [RUN], runId: RUN, simulated: true });
    await provision();
    await ing.ingest(raw(1));
    await ing.ingest(raw(2, { type: 'EMAIL_CHANGED', change: { field: 'email', after: 'new.r1@example.test' }, ts: '2026-12-11T23:55:00.000Z' }));
    expect(rows(db, 'auth_sessions')[0].status).toBe('ACTIVE');
    expect(rows(db, 'account_change_journal')).toHaveLength(1);
    expect(rows(db, 'auth_events').every(e => e.blocked === undefined)).toBe(true);
  });
});

describe('notifier hook and watchUntil', () => {
  it('runs after the commit marker with the identity as it was before the event and the new-device flag', async () => {
    await provision({ watchUntil: '2026-12-20T00:00:00.000Z' });
    await ing.ingest(raw(1));
    await ing.ingest(raw(2, { type: 'EMAIL_CHANGED', change: { field: 'email', after: 'new.r1@example.test' }, ts: '2026-12-11T23:55:00.000Z' }));
    expect(notifier.onAuthEvent).toHaveBeenCalledTimes(2);
    const [[first, a], [second, b]] = notifier.onAuthEvent.mock.calls;
    expect(first).toMatchObject({ eventId: 'AEV-R-000001', ingestedAt: expect.any(String) });
    expect(a).toEqual({ identityBefore: expect.objectContaining({ email: 'slr-r1@example.test' }), deviceNew: true });
    expect(second.type).toBe('EMAIL_CHANGED');
    expect(b.identityBefore.email).toBe('slr-r1@example.test');   // the previous address, for the "previous contact" copy
    expect(b.deviceNew).toBe(false);
    expect(prevention.handle).toHaveBeenCalledWith(expect.objectContaining({ eventId: 'AEV-R-000001' }), expect.objectContaining({ watchUntil: '2026-12-20T00:00:00.000Z' }));
  });

  it('a throwing notifier never fails the ingest (counted, code-only log)', async () => {
    await provision();
    notifier.onAuthEvent.mockImplementation(() => { throw new Error('slr-r1@example.test leaked'); });
    expect((await ing.ingest(raw(1))).status).toBe('ingested');
    expect(ing.status().notifyFailed).toBe(1);
  });

  it('a retried first attempt still reports the device as new (firstEventId)', async () => {
    await provision();
    await ing.ingest(raw(1));
    expect(rows(db, 'auth_devices')[0].firstEventId).toBe('AEV-R-000001');
  });
});

describe('executor step-up notification', () => {
  const event = { eventId: 'AEV-X', type: 'LOGIN_SUCCESS', sellerId: 'SLR-R1', sessionId: 'SES-X', ts: '2026-12-12T00:00:00.000Z', runId: RUN, simulated: true };
  const decision = { score: 60, effectiveBand: 'grey', chain: { stage: 'ACCESS', score: 20 }, reasonCodes: ['event_grey'], weightsVersion: 'w' };
  const rule = { policyId: 'TS-ATO-STEP-UP', action: 'STEP_UP' };
  const make = (mode, notifier2) => new ActionExecutor({
    getDb: () => db, getRegistry: () => ({ get: () => ({ policyId: rule.policyId, mode, version: 1 }) }), getControls: () => ({ isKillSwitchOn: () => false }),
    identities: new IdentityStore({ getDb: () => db }),
    stepUp: { issue: async () => ({ challenge: { challengeId: 'CHL-1', issuedAt: event.ts, runId: RUN, simulated: true }, created: true }) },
    notifier: notifier2, log: () => {}
  });
  it('only an applied (block) step-up notifies; shadow never does; a throwing notifier never fails the action', async () => {
    await provision();
    const n = { onStepUpIssued: vi.fn() };
    expect((await make('shadow', n).execute({ rule, event, decision })).outcome).toBe('would_have');
    expect(n.onStepUpIssued).not.toHaveBeenCalled();
    expect((await make('block', n).execute({ rule, event: { ...event, eventId: 'AEV-Y', sessionId: 'SES-Y' }, decision })).outcome).toBe('applied');
    expect(n.onStepUpIssued).toHaveBeenCalledWith({ challenge: expect.objectContaining({ challengeId: 'CHL-1' }), identity: expect.objectContaining({ sellerId: 'SLR-R1' }) });
    const bad = { onStepUpIssued: () => { throw new Error('x'); } };
    expect((await make('block', bad).execute({ rule, event: { ...event, eventId: 'AEV-Z', sessionId: 'SES-Z' }, decision })).outcome).toBe('applied');
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `npx vitest run backend/services/ato/__tests__/ingestion-recovery.test.js`
Expected: FAIL. `setNotifier` is not a function, and no `blocked` marker is written.

- [ ] **Step 3: Implement**

`backend/services/ato/ingestion.js`:
- Import: change the constants import to `import { ACCOUNT_FIELD, AUTH_TOPIC, INGESTION_GROUP, JOURNAL_ACTORS, RECOVERING_BLOCK, BLOCKED_WHILE_RECOVERING, errorCode } from './constants.js';` and add `const BLOCKED = new Set(BLOCKED_WHILE_RECOVERING);` below `PREVENTION_TIMEOUT`.
- Header comment: add `ATO-3: while the identity is RECOVERING (an analyst froze it) the six sensitive types are stored and scored with blocked: 'account_recovering' and never applied; logins create REVOKED sessions. The seller notifier (setNotifier) is called after the commit marker, synchronously, and its failure is counted (notifyFailed).`
- Constructor: add `notifyFailed: 0` to `this.stats`, and `this.notifier = null;` after `this.prevention = null;`. Add the method:

```js
  /** Plan ATO-3: seller notifications after the commit marker (synchronous hook; it never blocks or fails the ingest). */
  setNotifier(notifier) { this.notifier = notifier; }
```

- `_ingestOnce`: after `e.networkType = rep?.networkType ?? null;` insert:

```js
    // Plan ATO-3 ruling 12: an account an analyst froze (RECOVERING) records and scores sensitive changes, password-reset
    // completions and payout requests but never applies them (a blocked payout is never paid).
    if (identity.state === 'RECOVERING' && BLOCKED.has(e.type)) e.blocked = RECOVERING_BLOCK;
```

  Replace `await this._applyState(e, sellerId, identity);` with `const { deviceNew } = await this._applyState(e, sellerId, identity);`. Replace the prevention line `if (this.prevention && e.score) await this._prevent(stored, raw, eventId);` with:

```js
    this._notify(stored, identity, deviceNew);
    if (this.prevention && e.score) await this._prevent(stored, raw, eventId, identity.watchUntil ?? null);
```

- `_prevent(stored, raw, eventId, watchUntil = null)`: change the handle call to `this.prevention.handle(stored, { raw, watchUntil })`.
- Add:

```js
  /** Never throws: the notifier hook is synchronous by contract; a throw is counted and logged by code. */
  _notify(stored, identity, deviceNew) {
    if (!this.notifier) return;
    try {
      this.notifier.onAuthEvent(stored, { identityBefore: identity, deviceNew });
    } catch (err) {
      this.stats.notifyFailed++;
      this.log(`[ato] notification hook failed for ${stored.eventId}: ${errorCode(err)}`);
    }
  }
```

- `_applyState`: return `{ deviceNew }`. A device is new when this event created it; a retry of the same event still reports it (via `firstEventId`):

```js
  async _applyState(e, sellerId, identity) {
    const { devices } = this.stores;
    const ts = e.ts;
    let deviceNew = false;
    if (e.deviceId) {
      const existing = await devices.get(e.deviceId);
      const d = existing || { deviceId: e.deviceId, sellerId, firstSeen: ts, lastSeen: ts, loginCount: 0, failedLoginCount: 0, challengeCount: 0, blockCount: 0, firstEventId: e.eventId, runId: e.runId, simulated: e.simulated };
      deviceNew = d.firstEventId === e.eventId;
      if (d.lastEventId === e.eventId) { await this._applyRest(e, sellerId, identity); return { deviceNew }; }   // already counted by an earlier attempt
      const next = { ...d, lastEventId: e.eventId };
      if (e.type === 'LOGIN_SUCCESS') next.loginCount += 1;
      if (e.type === 'LOGIN_FAILED') next.failedLoginCount += 1;
      if (e.type === 'MFA_CHALLENGE_ISSUED') next.challengeCount += 1;
      if (ts > next.lastSeen) next.lastSeen = ts;
      if (ts < next.firstSeen) next.firstSeen = ts;
      next.trust = DeviceStore.trustOf(next);
      await devices.save(next);
    }
    await this._applyRest(e, sellerId, identity);
    return { deviceNew };
  }
```

- `_applyRest`: in the `LOGIN_SUCCESS` branch, compute `const recovering = identity.state === 'RECOVERING';` and save `status: recovering ? 'REVOKED' : 'ACTIVE'`, plus `...(recovering ? { revokedReason: RECOVERING_BLOCK, revokedAt: ts } : {})`. Change `if (field) {` to `if (field && !e.blocked) {`, and `if (e.type === 'PASSWORD_RESET_COMPLETED')` to `if (e.type === 'PASSWORD_RESET_COMPLETED' && !e.blocked)`.

`backend/services/ato/executor.js`:
- Add `notifier = null` to the constructor's destructured options and to the `Object.assign` list. Add `notifyFailed: 0` to `this.stats`.
- In `_apply`'s STEP_UP branch, after `record.challengeId = challenge.challengeId;`, add `if (created) this._notifyStepUp(challenge, identity);`. Add the method:

```js
  /** Plan ATO-3 ruling 13: the seller hears about a step-up only when a challenge was actually issued (block mode). */
  _notifyStepUp(challenge, identity) {
    try { this.notifier?.onStepUpIssued?.({ challenge, identity }); } catch { this.stats.notifyFailed++; }
  }
```

- Update the header: add `A created challenge notifies the seller (notifier.onStepUpIssued); would-have records never notify.`

`backend/services/ato/prevention.js` `createAtoPrevention`: add `notifier = null` to the options and pass `notifier` into `new ActionExecutor({ …, notifier })`.

`backend/services/ato/api.js` `INGESTION_STATUS_KEYS`: add `notifyFailed: 'count'` after `preventionTimeouts: 'count'`.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npx vitest run backend/services/ato/__tests__/ingestion-recovery.test.js backend/services/ato/__tests__/ingestion.test.js backend/services/ato/__tests__/executor.test.js backend/services/ato/__tests__/prevention.test.js backend/services/ato/__tests__/api-security.test.js backend/services/ato/__tests__/api-prevention.test.js backend/evaluation/ato`
Expected: PASS. If an existing ingestion test pins an exact device row with `toEqual` (not `objectContaining`), add `firstEventId` to that expectation. No other ATO-1/2 expectation changes.

- [ ] **Step 5: Commit**

```bash
git add backend/services/ato/ingestion.js backend/services/ato/executor.js backend/services/ato/prevention.js backend/services/ato/api.js backend/services/ato/__tests__/ingestion-recovery.test.js
git commit -m "feat(ato): block sensitive changes while RECOVERING; notifier hook after the commit marker; step_up_issued only for applied challenges; watchUntil to prevention

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 6: Watch boost after unlock (declarative, capped at grey) and its measurement on held-out seeds

**Files:**
- Create: `backend/services/ato/config/ato-watch-v1.json`, `backend/services/ato/watch.js`, `backend/services/ato/__tests__/watch.test.js`
- Modify: `backend/services/ato/prevention.js`, `backend/services/ato/executor.js` (record `watchVersion`), `backend/evaluation/ato/prevention-eval.js`, `backend/evaluation/ato/prevention-eval-cli.js`, `backend/evaluation/ato/__tests__/prevention-eval.test.js`

**Interfaces:**
- Consumes: `bandFor` (core scorer), `BAND_RANK`, `AUTH_EVENT_TYPES`, `deepFreeze`, and `handle(event, { raw, watchUntil })` (Task 5).
- Produces:
  - `WATCH_CONFIG`, `loadWatchConfig(url)`, `validateWatchConfig(cfg)`, `isWatched(watchUntil, ts)`.
  - `applyWatch({ band, reasons }, { watched, type, score, bands, config }) -> { band, reasons, watchVersion }`.
  - `AtoPrevention({ ..., watchConfig, onDecision })`, where `onDecision(event, { band, watched })` is an evaluation-only hook.
  - Action records gain `watchVersion` (null when not watched).
  - `evaluatePrevention({ ..., watch: 'none'|'all' })` returns `report.effectiveBands = { watch, benignDecided, benignHigh, benignHighRate, benignGrey, benignGreyRate }`.
  - CLI `--watch none|all|both`.

- [ ] **Step 1: Write the failing tests** — `backend/services/ato/__tests__/watch.test.js`:

```js
// Plan ATO-3 ruling 11 / R5: during watchUntil the effective band is boosted but capped at grey (benign high cannot rise);
// sensitive changes step up (>= grey); the boost never routes an event to the paid reviewer; shadow only changes records.
import { describe, it, expect, vi } from 'vitest';
import { WATCH_CONFIG, applyWatch, isWatched, validateWatchConfig } from '../watch.js';
import { AtoPrevention } from '../prevention.js';
import { ACTION_RULES } from '../decide.js';

const bands = { greyFrom: 31, highFrom: 80 };
const at = '2026-12-12T00:00:00.000Z';

describe('applyWatch', () => {
  it('not watched: unchanged, no version', () => {
    expect(applyWatch({ band: 'low', reasons: ['event_low'] }, { watched: false, type: 'LOGIN_SUCCESS', score: 25, bands })).toEqual({ band: 'low', reasons: ['event_low'], watchVersion: null });
  });
  it('boosts low to grey when score + boost reaches grey; never creates high from the boost', () => {
    expect(applyWatch({ band: 'low', reasons: [] }, { watched: true, type: 'LOGIN_SUCCESS', score: 20, bands })).toMatchObject({ band: 'grey', reasons: ['watch_active', 'watch_boost'], watchVersion: WATCH_CONFIG.version });
    expect(applyWatch({ band: 'low', reasons: [] }, { watched: true, type: 'LOGIN_SUCCESS', score: 10, bands }).band).toBe('low');
    expect(applyWatch({ band: 'grey', reasons: [] }, { watched: true, type: 'LOGIN_SUCCESS', score: 79, bands }).band).toBe('grey');   // 79 + 15 >= 80 but capped
    expect(applyWatch({ band: 'high', reasons: [] }, { watched: true, type: 'LOGIN_SUCCESS', score: 95, bands })).toMatchObject({ band: 'high', reasons: ['watch_active'] });
  });
  it('sensitive changes step up during the watch (at least grey); payouts are not a step-up type', () => {
    for (const type of WATCH_CONFIG.stepUpTypes) expect(applyWatch({ band: 'low', reasons: [] }, { watched: true, type, score: 0, bands }).band).toBe('grey');
    expect(applyWatch({ band: 'low', reasons: [] }, { watched: true, type: 'PAYOUT_REQUESTED', score: 0, bands }).band).toBe('low');
  });
  it('isWatched compares ISO strings; the config refuses a cap that would allow high', () => {
    expect(isWatched('2026-12-20T00:00:00.000Z', at)).toBe(true);
    expect(isWatched('2026-12-01T00:00:00.000Z', at)).toBe(false);
    expect(isWatched(null, at)).toBe(false);
    expect(() => validateWatchConfig({ ...WATCH_CONFIG, capBand: 'high' })).toThrow(/capBand/);
    expect(() => validateWatchConfig({ ...WATCH_CONFIG, stepUpTypes: ['NOPE'] })).toThrow(/stepUpTypes/);
    expect(Object.isFrozen(WATCH_CONFIG)).toBe(true);
  });
});

describe('prevention with a watch', () => {
  const event = (over = {}) => ({ eventId: 'AEV-W1', type: 'EMAIL_CHANGED', sellerId: 'SLR-W1', sessionId: 'SES-W1', ts: at, score: { value: 5, band: 'low', bands, factors: [], critical: [], weightsVersion: 'w' }, ...over });
  const make = (reviewer = null) => {
    const executed = [];
    const p = new AtoPrevention({ tracker: { advance: async () => ({ stage: 'NONE', score: 0, band: 'low', reasons: [], startedAt: null }) }, executor: { execute: async (x) => { executed.push(x); return { ok: true }; }, status: () => ({}) }, rules: ACTION_RULES, reviewer, log: () => {} });
    return { p, executed };
  };
  it('a watched sensitive change fires the step-up rule with watch reasons and version; unwatched does not', async () => {
    const { p, executed } = make();
    await p.handle(event(), { raw: null, watchUntil: '2026-12-26T00:00:00.000Z' });
    expect(executed.map(x => x.rule.policyId)).toEqual(['TS-ATO-STEP-UP']);
    expect(executed[0].decision).toMatchObject({ effectiveBand: 'grey', watchVersion: WATCH_CONFIG.version, reasonCodes: expect.arrayContaining(['watch_active', 'watch_boost']) });
    const { p: p2, executed: e2 } = make();
    await p2.handle(event({ eventId: 'AEV-W2' }), { raw: null, watchUntil: null });
    expect(e2).toEqual([]);
  });
  it('the watch boost never sends an event to the paid reviewer', async () => {
    const reviewer = { enqueue: vi.fn() };
    const { p } = make(reviewer);
    await p.handle(event({ eventId: 'AEV-W3', type: 'LOGIN_SUCCESS', score: { value: 20, band: 'low', bands, factors: [], critical: [], weightsVersion: 'w' } }), { raw: null, watchUntil: '2026-12-26T00:00:00.000Z' });
    expect(reviewer.enqueue).not.toHaveBeenCalled();
  });
});
```

Append to `backend/evaluation/ato/__tests__/prevention-eval.test.js`:

```js
describe('watch measurement (plan ATO-3 ruling 11)', () => {
  it('watching every seller leaves benign effective-high unchanged and only raises grey', async () => {
    const none = await evaluatePrevention({ seed: 401, posture: 'as_configured', sellers: 8, minutes: 30, historyDays: 6, watch: 'none' });
    const all = await evaluatePrevention({ seed: 401, posture: 'as_configured', sellers: 8, minutes: 30, historyDays: 6, watch: 'all' });
    expect(none.effectiveBands).toMatchObject({ watch: 'none', benignDecided: expect.any(Number) });
    expect(all.effectiveBands.benignDecided).toBe(none.effectiveBands.benignDecided);
    expect(all.effectiveBands.benignHigh).toBe(none.effectiveBands.benignHigh);
    expect(all.effectiveBands.benignGrey).toBeGreaterThanOrEqual(none.effectiveBands.benignGrey);
  }, 60000);
});
```

(Import `evaluatePrevention` at the top if the file does not already.)

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npx vitest run backend/services/ato/__tests__/watch.test.js backend/evaluation/ato/__tests__/prevention-eval.test.js -t "watch"`
Expected: FAIL (`watch.js` not found; no `effectiveBands`).

- [ ] **Step 3: Implement**

`backend/services/ato/config/ato-watch-v1.json`:

```json
{
  "version": "ato-watch-v1",
  "description": "Post-recovery watch (spec §8 unlock; plan ATO-3 ruling 11). While event.ts < identity.watchUntil (unlock + 14 days), prevention's effective band becomes max(band, min(bandFor(score + boostPoints), capBand)); step-up types are raised to at least grey (the step-up rule then fires when there is a session). capBand must stay below high, so the boost can never make a benign event high. Applied at decision time only (never routes to the paid reviewer). In shadow it changes would-have records only.",
  "boostPoints": 15,
  "capBand": "grey",
  "stepUpTypes": ["PASSWORD_RESET_COMPLETED", "EMAIL_CHANGED", "PHONE_CHANGED", "MFA_RESET", "BANK_CHANGED"]
}
```

`backend/services/ato/watch.js`:

```js
// backend/services/ato/watch.js
/** Post-recovery watch boost (plan ATO-3 ruling 11; spec §8 unlock). Declarative (config/ato-watch-v1.json, versioned),
 *  label-blind, applied by prevention at decision time. The boost is capped below high by validation, so benign high
 *  cannot rise above what calibration v4 accepted; sensitive changes step up. */
import { readFileSync } from 'fs';
import { BAND_RANK } from '../../agents/core/account-security/bands.js';
import { bandFor } from '../../agents/core/account-security/scorer.js';
import { AUTH_EVENT_TYPES } from '../../agents/core/account-security/event-types.js';
import { deepFreeze } from './constants.js';

const CONFIG_URL = new URL('./config/ato-watch-v1.json', import.meta.url);
const bad = (why) => Object.assign(new Error(`invalid watch config: ${why}`), { code: 'watch_config_invalid' });

export function validateWatchConfig(c) {
  if (!c || typeof c.version !== 'string' || !c.version) throw bad('version');
  if (!(Number.isFinite(c.boostPoints) && c.boostPoints >= 0 && c.boostPoints <= 30)) throw bad('boostPoints');
  if (!Object.hasOwn(BAND_RANK, c.capBand) || BAND_RANK[c.capBand] >= BAND_RANK.high) throw bad('capBand must be below high');
  if (!Array.isArray(c.stepUpTypes) || c.stepUpTypes.some(t => !AUTH_EVENT_TYPES.includes(t))) throw bad('stepUpTypes');
  return c;
}

export function loadWatchConfig(url = CONFIG_URL) {
  let parsed;
  try { parsed = JSON.parse(readFileSync(url, 'utf8')); } catch (err) { throw Object.assign(new Error('watch config is not readable JSON', { cause: err }), { code: 'watch_config_parse' }); }
  return deepFreeze(validateWatchConfig(parsed));
}
export const WATCH_CONFIG = loadWatchConfig();

export const isWatched = (watchUntil, ts) => typeof watchUntil === 'string' && typeof ts === 'string' && ts < watchUntil;

export function applyWatch({ band, reasons }, { watched, type, score, bands, config = WATCH_CONFIG }) {
  if (!watched) return { band, reasons, watchVersion: null };
  const boosted = bandFor(Math.min(100, (Number(score) || 0) + config.boostPoints), false, bands);
  const capped = BAND_RANK[boosted] > BAND_RANK[config.capBand] ? config.capBand : boosted;
  let next = BAND_RANK[capped] > BAND_RANK[band] ? capped : band;
  if (config.stepUpTypes.includes(type) && BAND_RANK[next] < BAND_RANK.grey) next = 'grey';
  return { band: next, reasons: [...reasons, 'watch_active', ...(next !== band ? ['watch_boost'] : [])], watchVersion: config.version };
}
```

`backend/services/ato/prevention.js`:
- `import { WATCH_CONFIG, applyWatch, isWatched } from './watch.js';`
- The constructor gains `watchConfig = WATCH_CONFIG, onDecision = null` (destructured and assigned).
- `handle(event, { raw = null, watchUntil = null } = {})` passes `watchUntil` through `_serial(key, () => this._handle(event, raw, watchUntil))`.
- In `_handle(event, raw, watchUntil = null)`, compute `const watched = isWatched(watchUntil, event.ts);` after `this.stats.handled++`. Pass `watched` as the 5th argument to both `_decide` calls, including the deferred one inside `settledOnce`. The reviewer condition (`effectiveBandOf(base).band === 'grey'`) is unchanged, so the watch never routes to review.
- `_decide(event, chain, base, review, watched = false)`: replace `const eff = effectiveBandOf({ ...base, review });` with:

```js
      const eff = applyWatch(effectiveBandOf({ ...base, review }), { watched, type: event.type, score: event.score.value, bands: event.score.bands, config: this.watchConfig });
      if (this.onDecision) { try { this.onDecision(event, { band: eff.band, watched }); } catch { /* evaluation hook: never affects a decision */ } }
```

  Add `watchVersion: eff.watchVersion` to the `decision` object.
- `createAtoPrevention`: accept `onDecision = null` and pass `{ …, onDecision }` to `new AtoPrevention`.

`backend/services/ato/executor.js` record: add `watchVersion: d.watchVersion ?? null,` after `weightsVersion: d.weightsVersion ?? null,`.

`backend/evaluation/ato/prevention-eval.js`:
- `export const WATCH_MODES = Object.freeze(['none', 'all']);`
- `summarizePrevention({ plan, db, posture, decisions = null, watch = 'none' })`: when `decisions` is given, add `effectiveBands`:

```js
  let effectiveBands = null;
  if (decisions) {
    const benignDecisions = decisions.filter(d => !isEval(d.eventId) && benign(d.eventId));
    const high = benignDecisions.filter(d => d.band === 'high').length;
    const grey = benignDecisions.filter(d => d.band === 'grey').length;
    effectiveBands = { watch, benignDecided: benignDecisions.length, benignHigh: high, benignHighRate: benignDecisions.length ? round(high / benignDecisions.length) : null, benignGrey: grey, benignGreyRate: benignDecisions.length ? round(grey / benignDecisions.length) : null };
  }
```

  Return it as `effectiveBands`.
- `evaluatePrevention({ …, watch = 'none' })`: validate `WATCH_MODES.includes(watch)`. Collect `const decisions = [];`, pass `onDecision: (event, { band }) => decisions.push({ eventId: event.eventId, band })` to `createAtoPrevention`, and when `watch === 'all'` mark every identity before ingest:

```js
    beforeIngest: async ({ getDb, ingestion }) => {
      if (watch === 'all') {
        const until = new Date(Date.parse(plan.windows.anchor) + 14 * 86400000).toISOString();
        for (const r of await getDb().getAll('seller_identities', 100000, 0)) await getDb().update('seller_identities', 'seller_id', r.data.sellerId, { ...r.data, watchUntil: until });
      }
      const prevention = createAtoPrevention({ …existing options…, onDecision: (event, { band }) => decisions.push({ eventId: event.eventId, band }) });
      ingestion.setPrevention(prevention);
    }
```

  Then call `summarizePrevention({ plan, db, posture, decisions, watch })`.

`backend/evaluation/ato/prevention-eval-cli.js`:
- Add `watch: 'value'` to `FLAGS`.
- Parse `const watches = v.watch === undefined ? ['none'] : v.watch === 'both' ? ['none', 'all'] : [v.watch];` and validate it against `WATCH_MODES`.
- Loop `for (const watch of watches)` inside the posture loop, passing `watch` to `evaluatePrevention`.
- In `mergeReports`, sum `effectiveBands` counts and recompute the rates.
- Print `  effective bands (watch=${watch}): benign high ${m.effectiveBands.benignHigh}/${m.effectiveBands.benignDecided} (${rate}), grey ${…}`.
- `USAGE` gains `[--watch none|all|both]`.

- [ ] **Step 4: Run the tests and the measurement**

Run: `npx vitest run backend/services/ato/__tests__/watch.test.js backend/services/ato/__tests__/prevention.test.js backend/services/ato/__tests__/executor.test.js backend/evaluation/ato`
Expected: PASS.

Then the measurement (free, offline; held-out seeds per ATO-2 m11):

Run: `npm run ato:evaluate-prevention -- --seeds 401,402,403,404,405,406 --posture as_configured --watch both`
Expected:
- `watch=none` and `watch=all` print the **same** benign high count, and benign high rate ≤ 0.02 (calibration v4 accepted 0.38% event-level high).
- Grey and would-be step-ups rise under `watch=all`.

Paste both lines into the task report (16b copies them into CLAUDE.md).

- [ ] **Step 5: Commit**

```bash
git add backend/services/ato/config/ato-watch-v1.json backend/services/ato/watch.js backend/services/ato/prevention.js backend/services/ato/executor.js backend/services/ato/__tests__/watch.test.js backend/evaluation/ato/prevention-eval.js backend/evaluation/ato/prevention-eval-cli.js backend/evaluation/ato/__tests__/prevention-eval.test.js
git commit -m "feat(ato): post-recovery watch boost (ato-watch-v1, capped at grey, step-up on sensitive changes); --watch measurement on held-out seeds

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 7: Case-bound payout holds, payout settlement (pure), shared hold-audit helper, timeline merge (R10c)

**Files:**
- Create: `backend/services/ato/settlement.js`, `backend/services/ato/config/ato-recovery-v1.json`, `backend/services/ato/__tests__/case-holds.test.js`, `backend/services/ato/__tests__/settlement.test.js`
- Modify: `backend/services/ato/payout-holds.js`, `backend/services/ato/executor.js` (`auditHoldChange` uses the helper), `backend/services/ato/api.js` (`holdView`, timeline holds), `backend/services/ato/__tests__/api-prevention.test.js` (line 163: the exact hold view gains `caseBound: false, releasedToLast4: null`)

**Interfaces:**
- Consumes: `ATO_CASE_ID_RE`, `ACCOUNT_SECURITY_CASE_TYPE`, `queryAllWhere`, `rowData`, `isIsoTs`, `deepFreeze`.
- Produces:
  - `payout-holds.js`:
    - `CASE_BOUND_EXPIRES_AT`, `caseHoldIdFor(caseId, eventId)`;
    - `PayoutHoldStore` methods `bindToCase(holdId, { caseId, atIso })`, `createCaseHold({ caseId, sellerId, eventId, amount, atIso, runId, simulated }) -> { hold, created }`, `releaseByCase(caseId, { reason, atIso, releasedToLast4 }) -> hold[]`, `listByCase(caseId, limit)`, `listHeldBySeller(sellerId)` and `listCaseBoundBySeller(sellerId, limit)`;
    - `holdChangeAuditEvent(hold, { actor })`.
  - `settlement.js`:
    - `RECOVERY_CONFIG` (`ato-recovery-v1`), `loadRecoveryConfig`, `validateRecoveryConfig`;
    - `classifyPayouts({ payouts, holdsByEvent, atIso, settlementDelayMs }) -> [{ eventId, amount, ts, status, settledAt }]`;
    - `payoutsUnderBank(entry, bankEntries, classified, windowEnd)`.
  - `holdView` gains `caseBound` and `releasedToLast4`. A case-bound hold shows `expiresAt: null`.

- [ ] **Step 1: Write the failing tests**

`backend/services/ato/__tests__/case-holds.test.js`:

```js
// Plan ATO-3 ruling 5 / R2: freeze holds are case-bound (never expire at 72 h while the case lives), released by case;
// the 72 h scan never sees them; the hold-audit helper keeps the ATO-2 entries byte-identical; the timeline shows them.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import express from 'express';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';
import { requireSafetyAdminRead } from '../../trust-safety/api/admin-auth.js';
import { PayoutHoldStore, CASE_BOUND_EXPIRES_AT, caseHoldIdFor, holdChangeAuditEvent, holdIdFor } from '../payout-holds.js';
import { IdentityStore } from '../identity-store.js';
import { createAtoSecurityRouter } from '../api.js';

const NOW = Date.parse('2026-12-13T12:00:00.000Z');
const ago = (h) => new Date(NOW - h * 3600e3).toISOString();
const CASE = 'CASE-ATO-0123456789AB';
const seedCase = (db, over = {}) => db.insert('cases', 'case_id', CASE, { caseId: CASE, type: 'account_security', checkpoint: 'ATO_RECOVERY', sellerId: 'SLR-H1', status: 'IN_REVIEW', ...over });

describe('case-bound holds', () => {
  it('createCaseHold is idempotent, HELD, case-bound with the sentinel expiry, never in the 72 h expiry scan', async () => {
    const db = fakeQueryDb();
    await seedCase(db);
    const store = new PayoutHoldStore({ getDb: () => db, clock: () => NOW });
    const a = await store.createCaseHold({ caseId: CASE, sellerId: 'SLR-H1', eventId: 'AEV-P1', amount: 500, atIso: ago(0), runId: 'SIM-3-H', simulated: true });
    expect(a.created).toBe(true);
    expect(a.hold).toMatchObject({ holdId: caseHoldIdFor(CASE, 'AEV-P1'), status: 'HELD', caseBound: true, caseId: CASE, expiresAt: CASE_BOUND_EXPIRES_AT, reasonCodes: ['recovery_freeze'], runId: 'SIM-3-H', simulated: true });
    expect((await store.createCaseHold({ caseId: CASE, sellerId: 'SLR-H1', eventId: 'AEV-P1', amount: 500, atIso: ago(0) })).created).toBe(false);
    expect(await store.expireDue('2030-01-01T00:00:00.000Z')).toEqual([]);
  });

  it('bindToCase adopts a HELD policy hold (72 h) so it no longer expires; refuses a foreign or wrong-type case', async () => {
    const db = fakeQueryDb();
    await seedCase(db);
    const store = new PayoutHoldStore({ getDb: () => db, clock: () => NOW });
    const { hold } = await store.create({ sellerId: 'SLR-H1', eventId: 'AEV-P2', amount: 700, ts: ago(1) });
    const bound = await store.bindToCase(hold.holdId, { caseId: CASE, atIso: ago(0) });
    expect(bound).toMatchObject({ caseBound: true, caseId: CASE, expiresAt: CASE_BOUND_EXPIRES_AT, initialExpiresAt: hold.expiresAt });
    expect(await store.expireDue('2030-01-01T00:00:00.000Z')).toEqual([]);
    await expect(store.extend(hold.holdId, '2027-01-01T00:00:00.000Z', { caseId: CASE })).rejects.toMatchObject({ reason: 'extend' });
    await db.insert('cases', 'case_id', 'CASE-ATO-AAAAAAAAAAAA', { caseId: 'CASE-ATO-AAAAAAAAAAAA', type: 'account_security', sellerId: 'SLR-OTHER' });
    const { hold: h2 } = await store.create({ sellerId: 'SLR-H1', eventId: 'AEV-P3', amount: 1, ts: ago(1) });
    await expect(store.bindToCase(h2.holdId, { caseId: 'CASE-ATO-AAAAAAAAAAAA', atIso: ago(0) })).rejects.toMatchObject({ reason: 'case_seller_mismatch' });
    await expect(store.bindToCase(h2.holdId, { caseId: 'CASE-12345678', atIso: ago(0) })).rejects.toMatchObject({ reason: 'case_id_format' });
  });

  it('releaseByCase releases only that case\'s HELD holds, recording the restored payout account last4', async () => {
    const db = fakeQueryDb();
    await seedCase(db);
    const store = new PayoutHoldStore({ getDb: () => db, clock: () => NOW });
    await store.createCaseHold({ caseId: CASE, sellerId: 'SLR-H1', eventId: 'AEV-P4', amount: 100, atIso: ago(0) });
    await store.create({ sellerId: 'SLR-H1', eventId: 'AEV-P5', amount: 200, ts: ago(1) });   // not bound
    const released = await store.releaseByCase(CASE, { reason: 'recovery_release', atIso: ago(0), releasedToLast4: '1111' });
    expect(released.map(h => [h.eventId, h.status, h.releaseReason, h.releasedToLast4])).toEqual([['AEV-P4', 'RELEASED', 'recovery_release', '1111']]);
    expect((await store.get(holdIdFor('AEV-P5'))).status).toBe('HELD');
    expect(await store.releaseByCase(CASE, { reason: 'recovery_release', atIso: ago(0) })).toEqual([]);
    expect((await store.listHeldBySeller('SLR-H1')).map(h => h.eventId)).toEqual(['AEV-P5']);
  });

  it('listCaseBoundBySeller bounds its query on the sentinel expiry (no unbounded seller scan)', async () => {
    const db = fakeQueryDb();
    await seedCase(db);
    const store = new PayoutHoldStore({ getDb: () => db, clock: () => NOW });
    await store.createCaseHold({ caseId: CASE, sellerId: 'SLR-H1', eventId: 'AEV-P6', amount: 1, atIso: ago(24 * 45) });
    db.calls.length = 0;
    expect((await store.listCaseBoundBySeller('SLR-H1')).map(h => h.eventId)).toEqual(['AEV-P6']);
    expect(db.calls.find(c => c.op === 'query')).toMatchObject({ where: "data->>'sellerId' = ? AND data->>'expiresAt' >= ?", params: ['SLR-H1', CASE_BOUND_EXPIRES_AT] });
  });

  it('holdChangeAuditEvent: ATO-2 entries unchanged; case-bound entries add caseBound and the case ref', () => {
    const policyHold = { holdId: 'HLD-1', sellerId: 'SLR-H1', status: 'EXPIRED', releaseReason: 'expired', policyVersion: 1, actionId: 'ACT-1', caseId: 'CASE-ATO-0123456789AB' };
    expect(holdChangeAuditEvent(policyHold, { actor: 'ato-prevention' })).toEqual({ type: 'account_security.payout_hold_changed', actor: 'ato-prevention', subject: { kind: 'account', id: 'SLR-H1' }, summary: { holdStatus: 'EXPIRED', releaseReason: 'expired', policyVersion: 1 }, refs: ['ACT-1', 'HLD-1'] });
    expect(holdChangeAuditEvent({ ...policyHold, actionId: null, caseBound: true, status: 'RELEASED', releaseReason: 'recovery_release' }, { actor: 'alice' })).toMatchObject({ summary: { caseBound: true }, refs: ['HLD-1', CASE] });
  });
});

describe('timeline shows a case-bound hold placed more than 30 days ago (R10c)', () => {
  let server, base;
  beforeAll(async () => {
    const db = fakeQueryDb();
    await seedCase(db);
    await new IdentityStore({ getDb: () => db }).provision({ sellerId: 'SLR-H1', email: 'slr-h1@example.test', phone: '+1-555-0100', mfa: { enabled: false, method: null }, bank: { token: 'btok_h1_0000001', last4: '1111' }, state: 'RECOVERING', runId: 'SIM-3-H', simulated: true });
    await new PayoutHoldStore({ getDb: () => db, clock: () => NOW }).createCaseHold({ caseId: CASE, sellerId: 'SLR-H1', eventId: 'AEV-OLD', amount: 9, atIso: ago(24 * 40) });
    const app = express();
    app.use('/s', createAtoSecurityRouter({ getDb: () => db, getRuntime: () => null, adminRead: requireSafetyAdminRead({ getToken: () => 't' }), now: () => NOW }));
    server = app.listen(0);
    base = `http://127.0.0.1:${server.address().port}/s`;
  });
  afterAll(() => server.close());
  it('merges case-bound holds into the 30-day window, with expiresAt null and caseBound true', async () => {
    const body = await (await fetch(`${base}/sellers/SLR-H1/timeline`, { headers: { 'x-safety-admin-token': 't' } })).json();
    expect(body.data.holds).toEqual([expect.objectContaining({ holdId: caseHoldIdFor(CASE, 'AEV-OLD'), caseBound: true, expiresAt: null, caseId: CASE })]);
  });
});
```

`backend/services/ato/__tests__/settlement.test.js`:

```js
// Plan ATO-3 ruling 6: payout classification against the real model (PAYOUT_REQUESTED auth events + ato_payout_holds).
import { describe, it, expect } from 'vitest';
import { classifyPayouts, payoutsUnderBank, RECOVERY_CONFIG, validateRecoveryConfig } from '../settlement.js';

const DAY = 86400000;
const at = '2026-12-13T12:00:00.000Z';
const ts = (h) => new Date(Date.parse(at) - h * 3600e3).toISOString();
const holds = (entries) => new Map(entries);

describe('classifyPayouts', () => {
  it('held / settled / pending / blocked', () => {
    const payouts = [
      { eventId: 'P-held', amount: 100, ts: ts(1) },
      { eventId: 'P-old', amount: 200, ts: ts(30) },
      { eventId: 'P-new', amount: 300, ts: ts(2) },
      { eventId: 'P-blocked', amount: 400, ts: ts(40), blocked: 'account_recovering' },
      { eventId: 'P-expired', amount: 500, ts: ts(100) }
    ];
    const byEvent = holds([
      ['P-held', [{ status: 'HELD' }]],
      ['P-expired', [{ status: 'EXPIRED', releasedAt: ts(10) }]]   // released 10 h ago: settles 24 h later -> pending
    ]);
    const out = Object.fromEntries(classifyPayouts({ payouts, holdsByEvent: byEvent, atIso: at, settlementDelayMs: DAY }).map(p => [p.eventId, p.status]));
    expect(out).toEqual({ 'P-held': 'held', 'P-old': 'settled', 'P-new': 'pending', 'P-blocked': 'blocked', 'P-expired': 'pending' });
    const zero = classifyPayouts({ payouts: [{ eventId: 'P-now', amount: 1, ts: at }], holdsByEvent: new Map(), atIso: at, settlementDelayMs: 0 });
    expect(zero[0]).toMatchObject({ status: 'settled', settledAt: at });
  });

  it('payoutsUnderBank: from the bank change up to the next bank change (or the window end)', () => {
    const banks = [{ entryId: 'B1', ts: ts(10) }, { entryId: 'B2', ts: ts(5) }];
    const classified = [{ eventId: 'A', ts: ts(11) }, { eventId: 'B', ts: ts(9) }, { eventId: 'C', ts: ts(4) }];
    expect(payoutsUnderBank(banks[0], banks, classified, at).map(p => p.eventId)).toEqual(['B']);
    expect(payoutsUnderBank(banks[1], banks, classified, at).map(p => p.eventId)).toEqual(['C']);
  });

  it('the recovery config is versioned and validated', () => {
    expect(RECOVERY_CONFIG).toMatchObject({ version: 'ato-recovery-v1', settlementDelayMs: DAY, watchDays: 14, maxReverifyAttempts: 5 });
    expect(Object.isFrozen(RECOVERY_CONFIG)).toBe(true);
    expect(() => validateRecoveryConfig({ ...RECOVERY_CONFIG, watchDays: 0 })).toThrow(/watchDays/);
  });
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npx vitest run backend/services/ato/__tests__/case-holds.test.js backend/services/ato/__tests__/settlement.test.js`
Expected: FAIL. `createCaseHold` is not a function, and `settlement.js` is not found.

- [ ] **Step 3: Implement**

`backend/services/ato/config/ato-recovery-v1.json`:

```json
{
  "version": "ato-recovery-v1",
  "description": "Recovery (spec §8; plan ATO-3 rulings 3, 5, 6, 16). settlementDelayMs: a payout request (PAYOUT_REQUESTED auth event) with no HELD hold settles this long after its request (or after its last hold was released/expired); freeze holds the pending ones. watchDays: unlock sets watchUntil = now + watchDays. Bounds keep every read and write per case finite.",
  "settlementDelayMs": 86400000,
  "watchDays": 14,
  "maxReverifyAttempts": 5,
  "defaultWindowDays": 7,
  "maxWindowDays": 30,
  "maxRollbackEntries": 50,
  "maxLabelsPerCase": 500,
  "maxPayoutsPerCase": 500
}
```

`backend/services/ato/settlement.js`:

```js
// backend/services/ato/settlement.js
/** Payout settlement against the real data model (plan ATO-3 ruling 6). ATO never touches the live payouts table: a
 *  simulated payout is a PAYOUT_REQUESTED auth event (amount). At `atIso` a payout is blocked (requested while
 *  RECOVERING: never paid), held (a HELD hold on it), settled (releaseTs + settlementDelayMs <= at, where releaseTs is the
 *  latest release/expiry of a hold on it, else its request ts) or pending. Pure; the config is versioned. */
import { readFileSync } from 'fs';
import { deepFreeze } from './constants.js';

const CONFIG_URL = new URL('./config/ato-recovery-v1.json', import.meta.url);
const bad = (why) => Object.assign(new Error(`invalid recovery config: ${why}`), { code: 'recovery_config_invalid' });
const int = (v, lo, hi) => Number.isInteger(v) && v >= lo && v <= hi;

export function validateRecoveryConfig(c) {
  if (!c || typeof c.version !== 'string' || !c.version) throw bad('version');
  if (!int(c.settlementDelayMs, 0, 30 * 86400000)) throw bad('settlementDelayMs');
  if (!int(c.watchDays, 1, 90)) throw bad('watchDays');
  if (!int(c.maxReverifyAttempts, 1, 10)) throw bad('maxReverifyAttempts');
  if (!int(c.defaultWindowDays, 1, 30) || !int(c.maxWindowDays, c.defaultWindowDays, 90)) throw bad('window days');
  if (!int(c.maxRollbackEntries, 1, 200) || !int(c.maxLabelsPerCase, 1, 2000) || !int(c.maxPayoutsPerCase, 1, 2000)) throw bad('bounds');
  return c;
}

export function loadRecoveryConfig(url = CONFIG_URL) {
  let parsed;
  try { parsed = JSON.parse(readFileSync(url, 'utf8')); } catch (err) { throw Object.assign(new Error('recovery config is not readable JSON', { cause: err }), { code: 'recovery_config_parse' }); }
  return deepFreeze(validateRecoveryConfig(parsed));
}
export const RECOVERY_CONFIG = loadRecoveryConfig();

export function classifyPayouts({ payouts, holdsByEvent, atIso, settlementDelayMs }) {
  const at = Date.parse(atIso);
  return payouts.map((p) => {
    const base = { eventId: p.eventId, amount: Number.isFinite(p.amount) ? p.amount : 0, ts: p.ts };
    if (p.blocked) return { ...base, status: 'blocked', settledAt: null };
    const hs = holdsByEvent.get(p.eventId) || [];
    if (hs.some(h => h.status === 'HELD')) return { ...base, status: 'held', settledAt: null };
    const releaseTs = hs.map(h => h.releasedAt).filter(Boolean).sort().at(-1) ?? p.ts;
    const settlesAt = Date.parse(releaseTs) + settlementDelayMs;
    return settlesAt <= at ? { ...base, status: 'settled', settledAt: new Date(settlesAt).toISOString() } : { ...base, status: 'pending', settledAt: null };
  });
}

/** The payouts that went to the bank account set by `entry`: from entry.ts up to the next bank change (or windowEnd). */
export function payoutsUnderBank(entry, bankEntries, classified, windowEnd) {
  const next = bankEntries.map(b => b.ts).filter(t => t > entry.ts).sort()[0] ?? windowEnd ?? '9999-12-31T23:59:59.999Z';
  return classified.filter(p => p.ts >= entry.ts && p.ts < next);
}
```

`backend/services/ato/payout-holds.js`:
- Change the fields import to `import { rowData, queryAllByRun, queryAllWhere, isIsoTs } from '../../agents/core/account-security/fields.js';`.
- After `holdIdFor`, add:

```js
/** Case-bound holds (plan ATO-3 ruling 5): the sentinel effective expiry keeps them out of the (status, expiresAt < now)
 *  scan, so they never expire while their recovery case lives; the case's release step releases them. */
export const CASE_BOUND_EXPIRES_AT = '9999-12-31T23:59:59.999Z';
export const caseHoldIdFor = (caseId, eventId) => `HLD-${createHash('sha256').update(`chld:${caseId}:${eventId}`).digest('hex').slice(0, 16)}`;

/** The audit entry for a hold change outside an action (sweeper expiry, analyst release, recovery). Defined once (F5): the
 *  executor and the recovery service both emit it. Summary and refs of non-case-bound holds are exactly ATO-2's. */
export function holdChangeAuditEvent(hold, { actor }) {
  const summary = { holdStatus: hold.status, releaseReason: hold.releaseReason ?? null, policyVersion: hold.policyVersion ?? null };
  if (hold.caseBound === true) summary.caseBound = true;
  const refs = [hold.actionId, hold.holdId, ...(hold.caseBound === true ? [hold.caseId] : [])].filter(Boolean);
  return { type: 'account_security.payout_hold_changed', actor, subject: { kind: 'account', id: hold.sellerId }, summary, refs };
}
```

- In the class, add `_assertCase` and make `extend` use it. In `extend`, replace the four lines after the `extension_too_long` check (the `c` lookup and the three throws) with `await this._assertCase(caseId, h.sellerId);`, and keep the `case_id_format` check before `extension_too_long`. Then add:

```js
  /** An existing account_security case of this seller (reasons: case_id_format, case_not_found,
   *  case_not_account_security, case_seller_mismatch). */
  async _assertCase(caseId, sellerId) {
    if (typeof caseId !== 'string' || !ATO_CASE_ID_RE.test(caseId)) throw invalid('case_id_format');
    const c = rowData(await this.getDb().getById('cases', 'case_id', caseId));
    if (!c) throw invalid('case_not_found');
    if (c.type !== CASE_TYPE) throw invalid('case_not_account_security');
    if (String(c.sellerId) !== String(sellerId)) throw invalid('case_seller_mismatch');
    return c;
  }

  /** Recovery freeze: a HELD hold now lives as long as the case (sentinel expiry). Idempotent for the same case. */
  async bindToCase(holdId, { caseId, atIso }) {
    const h = await this.get(holdId);
    if (!h || h.status !== 'HELD') throw invalid('bind');
    await this._assertCase(caseId, h.sellerId);
    if (h.caseBound === true && h.caseId === caseId) return h;
    const next = { ...h, initialExpiresAt: h.initialExpiresAt ?? h.expiresAt, expiresAt: CASE_BOUND_EXPIRES_AT, caseBound: true, caseId, boundAt: atIso };
    await this.getDb().insert(TABLE, PK, holdId, next);
    return next;
  }

  /** Recovery freeze: a case hold on a pending payout (id per case + event; idempotent). */
  async createCaseHold({ caseId, sellerId, eventId, amount, atIso, runId = null, simulated = false }) {
    if (!eventId || !sellerId || !isIsoTs(atIso)) throw invalid('create');
    await this._assertCase(caseId, sellerId);
    const holdId = caseHoldIdFor(caseId, eventId);
    const existing = await this.get(holdId);
    if (existing) return { hold: existing, created: false };
    const hold = {
      holdId, sellerId, eventId, amount: Number.isFinite(amount) ? amount : null, status: 'HELD', heldAt: atIso,
      expiresAt: CASE_BOUND_EXPIRES_AT, initialExpiresAt: CASE_BOUND_EXPIRES_AT, extendedUntil: null, caseId, caseBound: true, boundAt: atIso,
      releasedAt: null, releaseReason: null, actionId: null, policyId: null, policyVersion: null, mode: null, score: null,
      weightsVersion: null, killChainStage: null, killChainVersion: null, reasonCodes: ['recovery_freeze'], runId, simulated: simulated === true
    };
    await this.getDb().insert(TABLE, PK, holdId, hold);
    return { hold, created: true };
  }

  /** Every hold of a case (bound or extended by it), newest heldAt first (exhaustive by the caseId index). */
  async listByCase(caseId, limit = 500) {
    const rows = await queryAllWhere(this.getDb(), TABLE, "data->>'caseId' = ?", [caseId], (h) => h.caseId === caseId, limit);
    return rows.sort((a, b) => String(b.heldAt).localeCompare(String(a.heldAt)) || String(b.holdId).localeCompare(String(a.holdId))).slice(0, limit);
  }

  /** Every HELD hold of a seller (exhaustive; freeze binds them all). */
  listHeldBySeller(sellerId) {
    return queryAllWhere(this.getDb(), TABLE, "data->>'sellerId' = ?", [sellerId], (h) => h.sellerId === sellerId && h.status === 'HELD');
  }

  /** The seller's case-bound holds whatever their age (bounded on the sentinel expiry in the WHERE clause). */
  async listCaseBoundBySeller(sellerId, limit = 200) {
    const rows = (await this.getDb().query(TABLE, "data->>'sellerId' = ? AND data->>'expiresAt' >= ?", [sellerId, CASE_BOUND_EXPIRES_AT], limit)).map(rowData)
      .filter(h => h && h.sellerId === sellerId && h.caseBound === true);
    return rows.sort((a, b) => String(b.heldAt).localeCompare(String(a.heldAt)));
  }

  /** The recovery release (or a false-positive close): every HELD hold of the case, to the payout account now on file. */
  async releaseByCase(caseId, { reason, atIso, releasedToLast4 = null }) {
    const out = [];
    for (const h of await this.listByCase(caseId)) {
      if (h.status !== 'HELD' || h.caseId !== caseId) continue;
      const next = { ...h, status: 'RELEASED', releasedAt: atIso, releaseReason: String(reason).slice(0, 40), releasedToLast4: /^\d{4}$/.test(String(releasedToLast4)) ? String(releasedToLast4) : null };
      await this.getDb().insert(TABLE, PK, h.holdId, next);
      out.push(next);
    }
    return out;
  }
```

- Update the header comment: case-bound holds and their sentinel expiry.

`backend/services/ato/executor.js`:
- Import `holdChangeAuditEvent` from `./payout-holds.js` (alongside nothing else from that file).
- Replace the body of `auditHoldChange(hold)` with `this._emit(holdChangeAuditEvent(hold, { actor: ACTOR }));`.

`backend/services/ato/api.js`:
- Import `CASE_BOUND_EXPIRES_AT` from `./payout-holds.js` (the line already imports `PayoutHoldStore`).
- `holdView`:

```js
export const holdView = (h) => {
  const caseBound = h.caseBound === true;
  const real = (v) => (v === CASE_BOUND_EXPIRES_AT ? null : v);
  return {
    holdId: h.holdId, status: h.status, amount: h.amount ?? null, heldAt: h.heldAt, expiresAt: caseBound ? null : h.expiresAt, initialExpiresAt: real(h.initialExpiresAt ?? h.expiresAt),
    extendedUntil: h.extendedUntil ?? null, caseId: h.caseId ?? null, caseBound, releasedAt: h.releasedAt ?? null, releaseReason: h.releaseReason ?? null, releasedToLast4: h.releasedToLast4 ?? null,
    actionId: h.actionId ?? null, policyId: h.policyId ?? null, policyVersion: h.policyVersion ?? null, mode: h.mode ?? null, score: h.score ?? null,
    killChainStage: h.killChainStage ?? null, reasonCodes: codesOnly(h.reasonCodes)
  };
};
```

- In the timeline route, the holds read becomes:

```js
        softPrevention(async () => {
          const [recent, bound] = await Promise.all([holdStore().listBySeller(sellerId, { sinceIso: since, limit: TIMELINE_HOLDS_MAX }), holdStore().listCaseBoundBySeller(sellerId, TIMELINE_HOLDS_MAX)]);
          return [...new Map([...recent, ...bound].map(h => [h.holdId, h])).values()].sort((a, b) => String(b.heldAt).localeCompare(String(a.heldAt))).slice(0, TIMELINE_HOLDS_MAX);
        }, [])
```

`api-prevention.test.js` line 163: add `caseBound: false,` after `caseId: 'CASE-ATO-0123456789AB',` and `releasedToLast4: null,` after `releaseReason: null,` in the expected hold.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npx vitest run backend/services/ato/__tests__/case-holds.test.js backend/services/ato/__tests__/settlement.test.js backend/services/ato/__tests__/executor.test.js backend/services/ato/__tests__/api-prevention.test.js backend/services/ato/__tests__/prevention.test.js`
Expected: PASS. The executor hold-audit tests stay byte-identical.

- [ ] **Step 5: Commit**

```bash
git add backend/services/ato/payout-holds.js backend/services/ato/settlement.js backend/services/ato/config/ato-recovery-v1.json backend/services/ato/executor.js backend/services/ato/api.js backend/services/ato/__tests__/case-holds.test.js backend/services/ato/__tests__/settlement.test.js backend/services/ato/__tests__/api-prevention.test.js
git commit -m "feat(ato): case-bound payout holds (never expire while the case lives), payout settlement classification, shared hold-audit helper; timeline shows case holds (R10c)

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 8: Recovery service, part 1 — case store, open, freeze, re-verify, reset; per-case lock; audit; notifications

**Files:**
- Create: `backend/services/ato/recovery/case-store.js`, `backend/services/ato/recovery/service.js`, `backend/services/ato/recovery/views.js`, `backend/services/ato/__tests__/recovery-service.test.js`
- Modify: `backend/agents/core/account-security/sessions.js` (`listActive`), `backend/agents/core/account-security/devices.js` (`listAll`), `backend/services/ato/identity-store.js` (`identityFieldValue`, `setRecoveryState`, `resetCredentials`, `restoreField`, `IDENTITY_STATES`), `backend/services/ato/ingestion.js` (use `identityFieldValue`; delete `journalValue`), `backend/agents/core/safety/governance/audit-log.js` (two types), `backend/agents/core/safety/__tests__/audit-log.test.js`

**Interfaces:**
- Consumes:
  - `planTransition`, `RecoveryTransitionError`, `caseStatusFor` (Task 2);
  - `PayoutHoldStore.bindToCase / createCaseHold / listHeldBySeller`, `holdIdFor`, `caseHoldIdFor`, `holdChangeAuditEvent` (Task 7);
  - `classifyPayouts`, `RECOVERY_CONFIG` (Task 7);
  - `SellerNotifier.onRecovery` (Task 4);
  - `normalizeReviewer`, `notifyAudit`.
- Produces:
  - `SessionStore.listActive(accountId)` and `DeviceStore.listAll(accountId)`: both exhaustive.
  - `identity-store.js`: `identityFieldValue(field, identity)`, `IDENTITY_STATES`, and `IdentityStore.setRecoveryState(sellerId, { state, lockReason, watchUntil, recoveryCaseId }, ts)`, `.resetCredentials(sellerId, ts, caseId)`, `.restoreField(sellerId, field, value, ts)`.
  - `recovery/case-store.js`: `recoveryCaseIdFor(sellerId, openedAt)`, `isRecoveryCase(c)`, and `RecoveryCaseStore` with `get`, `create`, `save`, `openForSeller`, `listBySeller`, `list({ sinceIso, status, limit })` and `listByRun`.
  - `recovery/service.js`:
    - `RecoveryError(code, status)`, `ATTESTATION_CODES`, `CLOSE_REASON_CODES`;
    - `RecoveryService` with `open(input, reviewer)`, `freeze(caseId, reviewer)`, `reverify(caseId, reviewer, { claimantDevice, attestation })`, `reset(caseId, reviewer)` and `status()`;
    - `createRecoveryService({ getDb, notifier, verifier, getAudit, getLabelStore, config, clock, log })`.
    - `reviewer` is the phase e view `{ reviewerId, active }` (from `requireReviewer`).
  - `recovery/views.js`: `recoveryCaseView(c)` and `recoveryListView(c)`.
  - `AUDIT_EVENT_TYPES` gains `account_security.recovery_step` and `account_security.funds_lost`.

- [ ] **Step 1: Write the failing test** — `backend/services/ato/__tests__/recovery-service.test.js`:

```js
// Plan ATO-3 rulings 2-5, 9, 10, 12, 20, 21 / R2: recovery cases in the case queue; guarded steps; freeze (RECOVERING,
// sessions revoked, case-bound holds on pending payouts); re-verify (simulated verifier or analyst attestation); reset
// (password, MFA, devices except confirmed); every step audited (no PII) and notified; never blocked by audit/notify.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';
import { sanitizeAuditEvent } from '../../../agents/core/safety/governance/audit-log.js';
import { createRecoveryService, RecoveryError } from '../recovery/service.js';
import { recoveryCaseIdFor } from '../recovery/case-store.js';
import { IdentityStore } from '../identity-store.js';
import { CASE_BOUND_EXPIRES_AT, holdIdFor } from '../payout-holds.js';
import { RECOVERY_CONFIG } from '../settlement.js';

const NOW = Date.parse('2026-12-13T12:00:00.000Z');
const ago = (h) => new Date(NOW - h * 3600e3).toISOString();
const RUN = 'SIM-3-REC';
const S = 'SLR-RC1';
const A = { reviewerId: 'alice', active: true };
const B = { reviewerId: 'bob', active: true };
const DEV = { owner: 'a'.repeat(64), other: 'b'.repeat(64), attacker: 'c'.repeat(64) };
const PII = /@example\.test|btok_|\+1-555/;
let db, audit, notifier, verifier, svc, clock;

async function world() {
  db = fakeQueryDb({ appendOnly: [{ table: 'account_change_journal', allowDelete: (d) => d.simulated === true }] });
  await new IdentityStore({ getDb: () => db }).provision({ sellerId: S, email: 'slr-rc1@example.test', phone: '+1-555-0111', mfa: { enabled: true, method: 'totp', enrolledAt: ago(900) }, bank: { token: 'btok_owner_00001', last4: '1111' }, passwordChangedAt: ago(2000), state: 'ACTIVE', lockReason: null, watchUntil: null, runId: RUN, simulated: true });
  for (const [id, status] of [['SES-1', 'ACTIVE'], ['SES-2', 'ACTIVE'], ['SES-3', 'REVOKED']]) await db.insert('auth_sessions', 'session_id', id, { sessionId: id, sellerId: S, status, createdAt: ago(5) });
  for (const [k, id] of Object.entries(DEV)) await db.insert('auth_devices', 'device_id', id, { deviceId: id, sellerId: S, loginCount: 5, trust: 'trusted', lastSeen: ago(1), label: k });
  const payout = (id, h, extra = {}) => db.insert('auth_events', 'event_id', id, { eventId: id, type: 'PAYOUT_REQUESTED', sellerId: S, sessionId: 'SES-1', outcome: 'success', amount: 1000, ts: ago(h), runId: RUN, simulated: true, ...extra });
  await payout('AEV-P-OLD', 30);           // settled (> 24 h, no hold)
  await payout('AEV-P-NEW', 2);            // pending -> case hold at freeze
  await payout('AEV-P-HELD', 3);           // has a HELD policy hold -> bound at freeze
  await payout('AEV-P-BLK', 1, { blocked: 'account_recovering' });
  await db.insert('ato_payout_holds', 'hold_id', holdIdFor('AEV-P-HELD'), { holdId: holdIdFor('AEV-P-HELD'), sellerId: S, eventId: 'AEV-P-HELD', amount: 1000, status: 'HELD', heldAt: ago(3), expiresAt: ago(-69), initialExpiresAt: ago(-69), extendedUntil: null, caseId: null, policyVersion: 1, actionId: 'ACT-HELD', runId: RUN, simulated: true });
  await db.insert('kill_chain_states', 'chain_id', `KC-${S}`, { chainId: `KC-${S}`, sellerId: S, stage: 'CASHOUT', startedAt: ago(48), hits: [] });   // window covers the 30 h old payout
}
const caseRow = (id) => db.tables.get('cases').get(id).data;
const rows = (t) => [...(db.tables.get(t)?.values() || [])].map(r => r.data);
const audits = () => audit.events.map(e => e);

beforeEach(async () => {
  await world();
  audit = { events: [], record: (e) => { audit.events.push(sanitizeAuditEvent(e)); } };
  notifier = { onRecovery: vi.fn() };
  verifier = { verify: vi.fn(async ({ claimantDeviceId }) => (claimantDeviceId === DEV.attacker ? { status: 'failed', reason: 'claimant_not_verified', confirmedDeviceIds: [] } : { status: 'passed', reason: 'identity_verified', confirmedDeviceIds: claimantDeviceId ? [claimantDeviceId] : [] })) };
  clock = () => NOW;
  svc = createRecoveryService({ getDb: () => db, notifier, verifier, getAudit: () => audit, clock, log: () => {} });
});

describe('open', () => {
  it('creates an account_security recovery case (OPEN), first reviewer = opener, window from the kill chain', async () => {
    const c = await svc.open({ sellerId: S }, A);
    expect(c).toMatchObject({ caseId: recoveryCaseIdFor(S, ago(0)), type: 'account_security', checkpoint: 'ATO_RECOVERY', caseKind: 'ATO_RECOVERY', status: 'OPEN', priority: 'HIGH', sellerId: S, firstReviewer: 'alice', reviewers: ['alice'], runId: RUN, simulated: true });
    expect(c.caseId).toMatch(/^CASE-ATO-[0-9A-F]{12}$/);
    expect(c.recovery).toMatchObject({ step: 'OPENED', windowStart: ago(48), windowEnd: null, priorState: 'ACTIVE', configVersion: RECOVERY_CONFIG.version });
    expect(audits()).toEqual([expect.objectContaining({ type: 'account_security.recovery_step', actor: 'alice', summary: expect.objectContaining({ action: 'open', to: 'OPENED' }) })]);
  });
  it('one open recovery case per seller; a reviewer is required; unknown identity 404', async () => {
    await svc.open({ sellerId: S }, A);
    await expect(svc.open({ sellerId: S }, B)).rejects.toMatchObject({ code: 'recovery_case_open', status: 409 });
    await expect(svc.open({ sellerId: S }, null)).rejects.toMatchObject({ code: 'reviewer_required', status: 401 });
    await expect(svc.open({ sellerId: S }, { reviewerId: 'carol', active: false })).rejects.toMatchObject({ code: 'reviewer_required' });
    await expect(svc.open({ sellerId: 'SLR-NOPE' }, A)).rejects.toMatchObject({ code: 'identity_not_found', status: 404 });
    await expect(svc.open({ sellerId: "x' OR 1=1" }, A)).rejects.toBeInstanceOf(RecoveryError);
  });
});

describe('freeze', () => {
  it('RECOVERING, every active session revoked, HELD holds bound, pending payouts case-held, settled/blocked not held', async () => {
    const { caseId } = await svc.open({ sellerId: S }, A);
    const c = await svc.freeze(caseId, A);
    expect(c).toMatchObject({ status: 'IN_REVIEW', recovery: { step: 'FROZEN', windowEnd: ago(0) } });
    expect(rows('seller_identities')[0]).toMatchObject({ state: 'RECOVERING', lockReason: 'recovery', recoveryCaseId: caseId });
    expect(rows('auth_sessions').map(s => [s.sessionId, s.status]).sort()).toEqual([['SES-1', 'REVOKED'], ['SES-2', 'REVOKED'], ['SES-3', 'REVOKED']]);
    expect(rows('auth_sessions').filter(s => s.revokedReason === 'recovery_freeze')).toHaveLength(2);
    const holds = rows('ato_payout_holds');
    expect(holds.map(h => [h.eventId, h.caseBound, h.expiresAt === CASE_BOUND_EXPIRES_AT, h.caseId]).sort()).toEqual([['AEV-P-HELD', true, true, caseId], ['AEV-P-NEW', true, true, caseId]]);
    expect(Object.fromEntries(c.recovery.freeze.payouts.map(p => [p.eventId, p.status]))).toEqual({ 'AEV-P-OLD': 'settled', 'AEV-P-NEW': 'held', 'AEV-P-HELD': 'held', 'AEV-P-BLK': 'blocked' });
    expect(c.recovery.freeze).toMatchObject({ revoked: 2, holdsBound: 1, holdsCreated: 1 });
    expect(notifier.onRecovery).toHaveBeenCalledWith(expect.objectContaining({ kind: 'account_locked', caseId, caseRef: caseId, sourceRef: `${caseId}:freeze` }));
    const freezeAudit = audits().find(e => e.summary.action === 'freeze');
    expect(freezeAudit.summary).toMatchObject({ from: 'OPENED', to: 'FROZEN', caseStatus: 'IN_REVIEW', revokedCount: 2, holdsBound: 1, holdsCreated: 1 });
    expect(JSON.stringify(audits())).not.toMatch(PII);
    expect(audits().filter(e => e.type === 'account_security.payout_hold_changed')).toHaveLength(1);   // the created case hold
  });

  it('steps cannot be skipped (reset before reverify -> 409) and a resolved step cannot repeat', async () => {
    const { caseId } = await svc.open({ sellerId: S }, A);
    await expect(svc.reset(caseId, A)).rejects.toMatchObject({ code: 'invalid_transition', status: 409 });
    await svc.freeze(caseId, A);
    await expect(svc.freeze(caseId, A)).rejects.toMatchObject({ code: 'invalid_transition' });
  });
});

describe('reverify', () => {
  it('an attacker claimant fails (stays FROZEN, owner notified); the owner passes and the device is confirmed', async () => {
    const { caseId } = await svc.open({ sellerId: S }, A);
    await svc.freeze(caseId, A);
    const failed = await svc.reverify(caseId, A, { claimantDevice: DEV.attacker.slice(0, 12) });
    expect(failed.recovery).toMatchObject({ step: 'FROZEN', reverify: { attempts: 1, outcome: 'failed', method: 'simulated_verifier', reason: 'claimant_not_verified' } });
    expect(notifier.onRecovery).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'recovery_step', step: 'reverify_failed', sourceRef: `${caseId}:reverify:1` }));
    const passed = await svc.reverify(caseId, A, { claimantDevice: DEV.owner.slice(0, 12) });
    expect(passed.recovery).toMatchObject({ step: 'REVERIFIED', reverify: { attempts: 2, outcome: 'passed', confirmedDeviceIds: [DEV.owner] } });
    expect(verifier.verify).toHaveBeenLastCalledWith({ caseId, accountId: S, attempt: 2, claimantDeviceId: DEV.owner, identity: { simulated: true, runId: RUN } });
  });

  it('attempts are bounded; an ambiguous or unknown device prefix is refused', async () => {
    const svc2 = createRecoveryService({ getDb: () => db, verifier: { verify: async () => ({ status: 'failed', reason: 'claimant_not_verified' }) }, getAudit: () => audit, clock, log: () => {}, config: { ...RECOVERY_CONFIG, maxReverifyAttempts: 2 } });
    const { caseId } = await svc2.open({ sellerId: S }, A);
    await svc2.freeze(caseId, A);
    await svc2.reverify(caseId, A);
    await svc2.reverify(caseId, A);
    await expect(svc2.reverify(caseId, A)).rejects.toMatchObject({ code: 'reverify_attempts_exhausted', status: 409 });
    const svc3 = createRecoveryService({ getDb: () => db, verifier, getAudit: () => audit, clock, log: () => {} });
    await expect(svc3.reverify(caseId, A, { claimantDevice: 'zzzz' })).rejects.toMatchObject({ code: 'invalid_device' });
  });

  it('no verifier (live traffic): analyst attestation with a known reason code is required', async () => {
    const live = createRecoveryService({ getDb: () => db, verifier: null, getAudit: () => audit, clock, log: () => {} });
    const { caseId } = await live.open({ sellerId: S }, A);
    await live.freeze(caseId, A);
    await expect(live.reverify(caseId, A)).rejects.toMatchObject({ code: 'attestation_required', status: 409 });
    await expect(live.reverify(caseId, A, { attestation: { reasonCode: 'trust_me' } })).rejects.toMatchObject({ code: 'attestation_required' });
    const c = await live.reverify(caseId, A, { attestation: { reasonCode: 'id_document_checked' }, claimantDevice: DEV.owner.slice(0, 12) });
    expect(c.recovery.reverify).toMatchObject({ outcome: 'passed', method: 'analyst_attestation', reason: 'id_document_checked', confirmedDeviceIds: [DEV.owner] });
  });
});

describe('reset', () => {
  it('password + MFA reset (one analyst journal entry), every device except the confirmed ones loses its trust', async () => {
    const { caseId } = await svc.open({ sellerId: S }, A);
    await svc.freeze(caseId, A);
    await svc.reverify(caseId, A, { claimantDevice: DEV.owner.slice(0, 12) });
    const c = await svc.reset(caseId, B);
    expect(c.recovery).toMatchObject({ step: 'RESET', reset: { devicesReset: 2, devicesKept: 1 } });
    expect(c.reviewers).toEqual(['alice', 'bob']);
    const idt = rows('seller_identities')[0];
    expect(idt).toMatchObject({ passwordChangedAt: ago(0), passwordResetRequired: true, mfa: { enabled: false, method: null, resetAt: ago(0) } });
    expect(rows('account_change_journal')).toEqual([expect.objectContaining({ field: 'mfa', actor: 'analyst', before: { enabled: true, method: 'totp' }, after: { enabled: false, method: null }, compensates: null, caseId, runId: RUN, simulated: true })]);
    const devs = Object.fromEntries(rows('auth_devices').map(d => [d.label, [d.trust, d.loginCount]]));
    expect(devs).toEqual({ owner: ['trusted', 5], other: ['new', 0], attacker: ['new', 0] });
  });
});

describe('failure isolation', () => {
  it('a throwing audit getter or notifier never blocks a step', async () => {
    const svc4 = createRecoveryService({ getDb: () => db, notifier: { onRecovery: () => { throw new Error('smtp down'); } }, verifier, getAudit: () => { throw new Error('audit down'); }, clock, log: () => {} });
    const { caseId } = await svc4.open({ sellerId: S }, A);
    expect((await svc4.freeze(caseId, A)).recovery.step).toBe('FROZEN');
    expect(svc4.status()).toMatchObject({ auditFailed: 3, notifyFailed: 1 });   // open, the created case hold, freeze
  });
  it('the case row in the case queue carries no identity values', async () => {
    const { caseId } = await svc.open({ sellerId: S }, A);
    await svc.freeze(caseId, A);
    expect(JSON.stringify(caseRow(caseId))).not.toMatch(PII);
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `npx vitest run backend/services/ato/__tests__/recovery-service.test.js`
Expected: FAIL (modules not found).

- [ ] **Step 3: Implement**

`backend/agents/core/account-security/sessions.js`: change the import to `import { assertField, rowData, queryAllWhere } from './fields.js';` and add:

```js
  /** Every ACTIVE session of the account (exhaustive: queryAllWhere re-reads until nothing is truncated). */
  listActive(accountId) {
    const f = this.accountField;
    return queryAllWhere(this.getDb(), TABLE, `data->>'${f}' = ?`, [accountId], (s) => String(s[f]) === String(accountId) && s.status === 'ACTIVE');
  }
```

`backend/agents/core/account-security/devices.js`: change the import to `import { assertField, rowData, SCAN_CAP, queryAllWhere } from './fields.js';` and add:

```js
  /** Every device of the account (exhaustive). */
  listAll(accountId) {
    const f = this.accountField;
    return queryAllWhere(this.getDb(), TABLE, `data->>'${f}' = ?`, [accountId], (d) => String(d[f]) === String(accountId));
  }
```

`backend/services/ato/identity-store.js`: add at module level and in the class:

```js
export const IDENTITY_STATES = Object.freeze(['ACTIVE', 'STEP_UP_PENDING', 'LOCKED', 'RECOVERING']);
/** The journal value of one identity field (F5: ingestion and recovery both use it). */
export function identityFieldValue(field, identity) {
  if (field === 'email') return identity.email ?? null;
  if (field === 'phone') return identity.phone ?? null;
  if (field === 'bank') return identity.bank ?? null;
  return { enabled: Boolean(identity.mfa?.enabled), method: identity.mfa?.method ?? null };
}
const badIdentity = (why) => Object.assign(new Error(`invalid identity change: ${why}`), { code: 'invalid_identity_change' });
```

```js
  /** Recovery (plan ATO-3): state, lock reason, optional watchUntil and the recovery case reference. */
  setRecoveryState(sellerId, { state, lockReason = null, watchUntil, recoveryCaseId = null }, ts) {
    if (!IDENTITY_STATES.includes(state)) throw badIdentity('state');
    return this._update(sellerId, (cur) => ({ ...cur, state, lockReason, recoveryCaseId, ...(watchUntil !== undefined ? { watchUntil } : {}) }), ts);
  }

  /** Recovery reset: a new password is required and MFA must be re-enrolled. */
  resetCredentials(sellerId, ts, caseId) {
    return this._update(sellerId, (cur) => ({ ...cur, passwordChangedAt: ts, passwordResetRequired: true, mfa: { enabled: false, method: null, enrolledAt: null, resetAt: ts }, credentialsResetBy: caseId }), ts);
  }

  /** Recovery rollback: sets one field back to an exact earlier value (the compensated entry's `before`). */
  restoreField(sellerId, field, value, ts) {
    return this._update(sellerId, (cur) => {
      if (field === 'email') return { ...cur, email: value ?? null };
      if (field === 'phone') return { ...cur, phone: value ?? null };
      if (field === 'bank') return { ...cur, bank: value ? { token: value.token, last4: value.last4 } : null };
      if (field === 'mfa') return { ...cur, mfa: { enabled: Boolean(value?.enabled), method: value?.method ?? null, enrolledAt: value?.enabled ? ts : null } };
      throw badIdentity('field');
    }, ts);
  }
```

`backend/services/ato/ingestion.js`: delete `function journalValue(…)`, import `identityFieldValue` from `./identity-store.js`, and replace `journalValue(field, identity)` with `identityFieldValue(field, identity)`.

`backend/agents/core/safety/governance/audit-log.js` `AUDIT_EVENT_TYPES`: append `'account_security.recovery_step', 'account_security.funds_lost'` after `'account_security.would_have_rollup'`. Add to `audit-log.test.js`:

```js
  it('accepts the ATO-3 recovery audit types (additive)', () => {
    expect(AUDIT_EVENT_TYPES).toEqual(expect.arrayContaining(['account_security.recovery_step', 'account_security.funds_lost']));
    expect(sanitizeAuditEvent({ type: 'account_security.recovery_step', actor: 'alice', subject: { kind: 'account', id: 'SLR-1' }, summary: { action: 'freeze', revokedCount: 2, sessionCount: 2 }, refs: ['CASE-ATO-0123456789AB'] }).summary).toEqual({ action: 'freeze', revokedCount: 2 });
  });
```

`backend/services/ato/recovery/case-store.js`:

```js
// backend/services/ato/recovery/case-store.js — recovery cases in the existing case queue (plan ATO-3 ruling 2): cases
// rows with type account_security (admin-gated, redacted without the token) and checkpoint ATO_RECOVERY. Every limited
// query bounds createdAt in its WHERE clause or reads exhaustively.
import { createHash } from 'crypto';
import { rowData, queryAllByRun, queryAllWhere } from '../../../agents/core/account-security/fields.js';
import { ACCOUNT_SECURITY_CASE_TYPE, RECOVERY_CHECKPOINT } from '../constants.js';

const TABLE = 'cases';
const PK = 'case_id';
/** CASE-ATO-<12 upper-case hex>: the executor's case id format, so the hold store's case validation applies unchanged. */
export const recoveryCaseIdFor = (sellerId, openedAt) => `CASE-ATO-${createHash('sha256').update(`recovery:${sellerId}:${openedAt}`).digest('hex').slice(0, 12).toUpperCase()}`;
export const isRecoveryCase = (c) => c?.type === ACCOUNT_SECURITY_CASE_TYPE && c?.checkpoint === RECOVERY_CHECKPOINT;
const byCreatedDesc = (a, b) => String(b.createdAt).localeCompare(String(a.createdAt)) || String(b.caseId).localeCompare(String(a.caseId));

export class RecoveryCaseStore {
  constructor({ getDb }) { this.getDb = getDb; }

  async get(caseId) {
    const c = rowData(await this.getDb().getById(TABLE, PK, caseId));
    return isRecoveryCase(c) ? c : null;
  }

  async create(c) {
    if (await this.getDb().getById(TABLE, PK, c.caseId)) throw Object.assign(new Error('case exists'), { code: 'case_exists' });
    await this.getDb().insert(TABLE, PK, c.caseId, c);
    return c;
  }

  async save(c) {
    await this.getDb().update(TABLE, PK, c.caseId, c);
    return c;
  }

  async listBySeller(sellerId) {
    const rows = await queryAllWhere(this.getDb(), TABLE, "data->>'sellerId' = ? AND data->>'checkpoint' = ?", [sellerId, RECOVERY_CHECKPOINT], (c) => isRecoveryCase(c) && c.sellerId === sellerId);
    return rows.sort(byCreatedDesc);
  }

  async openForSeller(sellerId) {
    return (await this.listBySeller(sellerId)).find(c => c.status !== 'RESOLVED') ?? null;
  }

  async list({ sinceIso, status = null, limit = 200 }) {
    const rows = (await this.getDb().query(TABLE, "data->>'checkpoint' = ? AND data->>'createdAt' >= ?", [RECOVERY_CHECKPOINT, sinceIso], limit * 4)).map(rowData)
      .filter(c => isRecoveryCase(c) && String(c.createdAt) >= sinceIso && (!status || c.status === status));
    return rows.sort(byCreatedDesc).slice(0, limit);
  }

  async listByRun(runId) { return (await queryAllByRun(this.getDb(), TABLE, runId)).filter(isRecoveryCase); }
}
```

`backend/services/ato/recovery/views.js`:

```js
// backend/services/ato/recovery/views.js — admin views of recovery cases (ids, steps, counts, codes; no identity values;
// device ids shortened like the timeline).
const short = (id) => (id ? String(id).slice(0, 12) : null);
const payoutCounts = (payouts = []) => {
  const out = { held: 0, settled: 0, pending: 0, blocked: 0, settledUsd: 0 };
  for (const p of payouts) { out[p.status] = (out[p.status] || 0) + 1; if (p.status === 'settled') out.settledUsd += p.amount || 0; }
  out.settledUsd = Math.round(out.settledUsd * 100) / 100;
  return out;
};
export const recoveryListView = (c) => ({
  caseId: c.caseId, status: c.status, priority: c.priority, sellerId: c.sellerId, step: c.recovery?.step ?? null, outcome: c.recovery?.outcome ?? null,
  firstReviewer: c.firstReviewer ?? null, createdAt: c.createdAt, updatedAt: c.updatedAt ?? null, fundsLost: Boolean(c.recovery?.fundsLost), simulated: c.simulated === true
});
export function recoveryCaseView(c) {
  const r = c.recovery || {};
  return {
    ...recoveryListView(c),
    reviewers: Array.isArray(c.reviewers) ? [...c.reviewers] : [], resolvedAt: c.resolvedAt ?? null, sourceCaseId: c.sourceCaseId ?? null, sourceAppealId: c.sourceAppealId ?? null,
    windowStart: r.windowStart ?? null, windowEnd: r.windowEnd ?? null, priorState: r.priorState ?? null, configVersion: r.configVersion ?? null,
    freeze: r.freeze ? { at: r.freeze.at, revoked: r.freeze.revoked, holdsBound: r.freeze.holdsBound, holdsCreated: r.freeze.holdsCreated, payouts: payoutCounts(r.freeze.payouts) } : null,
    reverify: r.reverify ? { attempts: r.reverify.attempts ?? 0, outcome: r.reverify.outcome ?? null, method: r.reverify.method ?? null, reason: r.reverify.reason ?? null, confirmedDevices: (r.reverify.confirmedDeviceIds || []).map(short) } : null,
    reset: r.reset ?? null,
    rollback: r.rollback ? { at: r.rollback.at, entryIds: [...r.rollback.entryIds], compensationIds: [...r.rollback.compensationIds], fields: [...r.rollback.fields], bank: r.rollback.bank === true } : null,
    release: r.release ?? null, unlock: r.unlock ?? null, close: r.close ?? null,
    fundsLost: r.fundsLost ? { amountUsd: r.fundsLost.amountUsd, journalEntryIds: [...r.fundsLost.journalEntryIds], payouts: r.fundsLost.payoutEventIds.length, riskEventId: r.fundsLost.riskEventId } : null,
    labels: r.labels ?? null,
    history: (r.history || []).map(h => ({ action: h.action, from: h.from, to: h.to, at: h.at, reviewer: h.reviewer, secondReviewer: h.secondReviewer === true, codes: [...(h.codes || [])] }))
  };
}
```

`backend/services/ato/recovery/service.js` (part 1; Task 9 adds rollback, release, unlock and close to the same class):

```js
// backend/services/ato/recovery/service.js
/**
 * Analyst account recovery (spec §8; plan ATO-3 rulings 2-12, 16, 20). A recovery case is a cases row (type
 * account_security, checkpoint ATO_RECOVERY) whose `recovery.step` moves only through the core state machine
 * (planTransition): freeze -> reverify -> reset -> rollback -> release -> unlock, or close (false positive / abort).
 * Every mutation needs a resolved per-reviewer identity (the admin token alone is never an identity); the opener is the
 * first reviewer; unlock, a bank rollback and a false-positive close after freeze need a different reviewer. Steps run
 * under a per-case lock (single gateway, documented). Every step is one account_security.recovery_step audit entry
 * (notifyAudit: never awaited, failure-isolated; codes and counts only) and a seller notification (never blocks).
 * Recovery is a human action outside the policy layer: no policy mode or kill switch gates it, and it never reads ground
 * truth (the simulated verifier is injected by the gateway; live identities use analyst attestation).
 */
import { createHash } from 'crypto';
import { planTransition, RecoveryTransitionError } from '../../../agents/core/account-security/recovery-machine.js';
import { normalizeReviewer } from '../../../agents/core/safety/governance/reviewer-store.js';
import { notifyAudit } from '../../../agents/core/safety/governance/notify.js';
import { SessionStore } from '../../../agents/core/account-security/sessions.js';
import { DeviceStore } from '../../../agents/core/account-security/devices.js';
import { ChangeJournal } from '../../../agents/core/account-security/journal.js';
import { EventStore } from '../../../agents/core/account-security/events.js';
import { KillChainStore } from '../../../agents/core/account-security/kill-chain-store.js';
import { isIsoTs } from '../../../agents/core/account-security/fields.js';
import { ACCOUNT_FIELD, ACCOUNT_SECURITY_CASE_TYPE, JOURNAL_ACTORS, RECOVERY_CHECKPOINT, SELLER_ID_RE, errorCode } from '../constants.js';
import { IdentityStore, identityFieldValue } from '../identity-store.js';
import { PayoutHoldStore, holdIdFor, caseHoldIdFor, ATO_CASE_ID_RE, holdChangeAuditEvent } from '../payout-holds.js';
import { ActionStore } from '../action-store.js';
import { RECOVERY_CONFIG, classifyPayouts } from '../settlement.js';
import { RecoveryCaseStore, recoveryCaseIdFor } from './case-store.js';

export const ATTESTATION_CODES = Object.freeze(['id_document_checked', 'support_callback_verified', 'kyc_provider_verified']);
export const CLOSE_REASON_CODES = Object.freeze(['no_takeover_found', 'owner_confirmed_activity', 'duplicate_case', 'owner_unreachable', 'verification_failed', 'other']);
const DEVICE_PREFIX_RE = /^[0-9a-f]{12,64}$/;
const DEVICE_ID_RE = /^[0-9a-f]{64}$/;
const CODE_RE = /^[a-z0-9_]{1,64}$/;
const APPEAL_ID_RE = /^APL-[0-9A-Za-z]{12}$/;
const DAY = 86400000;
const sha = (s) => createHash('sha256').update(s).digest('hex');
export const round2 = (x) => Math.round(x * 100) / 100;

export class RecoveryError extends Error {
  constructor(code, status) {
    super(code);
    this.name = 'RecoveryError';
    this.code = code;
    this.status = status;
  }
}
const fail = (code, status) => { throw new RecoveryError(code, status); };

export class RecoveryService {
  constructor({ getDb, cases, identities, sessions, devices, journal, events, holds, chains, actions = null, notifications = null, notifier = null, verifier = null, getAudit = () => null, getLabelStore = () => null, config = RECOVERY_CONFIG, clock = Date.now, log = (m) => console.warn(m) }) {
    Object.assign(this, { getDb, cases, identities, sessions, devices, journal, events, holds, chains, actions, notifications, notifier, verifier, getAudit, getLabelStore, config, clock, log });
    this.locks = new Map();
    this.stats = { opened: 0, transitions: 0, failed: 0, auditFailed: 0, notifyFailed: 0, labelsWritten: 0, labelsFailed: 0, fundsLostCases: 0, lastFailureCode: null };
  }

  _now() { return new Date(this.clock()).toISOString(); }

  /** One step at a time per key (in-process promise chain; single gateway, documented). */
  _lock(key, fn) {
    const prev = this.locks.get(key) || Promise.resolve();
    const run = prev.then(fn);
    const tail = run.catch(() => {});
    this.locks.set(key, tail);
    tail.then(() => { if (this.locks.get(key) === tail) this.locks.delete(key); });
    return run;
  }

  _auditor() {
    try { return this.getAudit?.() ?? null; } catch { this.stats.auditFailed++; return undefined; }
  }

  _audit(type, c, actor, summary, refs = []) {
    const audit = this._auditor();
    if (audit === undefined) return;
    notifyAudit(audit, { type, actor, subject: { kind: 'account', id: c.sellerId }, summary, refs: [c.caseId, ...refs].slice(0, 20) });
  }

  _auditHold(hold, actor) {
    const audit = this._auditor();
    if (audit === undefined) return;
    notifyAudit(audit, holdChangeAuditEvent(hold, { actor }));
  }

  _notify(spec) {
    try { this.notifier?.onRecovery?.(spec); } catch { this.stats.notifyFailed++; }
  }

  /** The resolved per-reviewer identity (phase e). Anything else, including a bare admin token, is no identity. */
  _actor(reviewer) {
    const id = reviewer?.reviewerId;
    if (reviewer?.active !== true || !normalizeReviewer(id)) fail('reviewer_required', 401);
    return id;
  }

  async _load(caseId) {
    if (!ATO_CASE_ID_RE.test(String(caseId))) fail('invalid_request', 400);
    const c = await this.cases.get(caseId);
    if (!c) fail('case_not_found', 404);
    return c;
  }

  async _identity(sellerId) {
    const i = await this.identities.get(sellerId);
    if (!i) fail('identity_not_found', 404);
    return i;
  }

  _failed(name, err) {
    if (err instanceof RecoveryError || err instanceof RecoveryTransitionError) return;
    this.stats.failed++;
    this.stats.lastFailureCode = errorCode(err);
    this.log(`[ato] recovery ${name} failed: ${errorCode(err)}`);
  }

  /**
   * One guarded transition under the per-case lock: plan (state machine) -> effects -> save -> audit -> notify.
   * effect(c, { t, at, actor }) returns { recoveryPatch, casePatch, summary, refs, codes, notify[], stay }. `stay` keeps
   * the step (a failed re-verification). `sensitive(c)` decides the conditional second-reviewer rule before planning.
   * Every effect is safe to repeat after a partial failure (idempotent writes).
   */
  _transition(caseId, name, reviewer, effect, { sensitive = async () => false } = {}) {
    return this._lock(caseId, async () => {
      try {
        const actor = this._actor(reviewer);
        const c = await this._load(caseId);
        const t = planTransition({ step: c.recovery.step, action: name, actor, firstReviewer: c.firstReviewer, sensitive: await sensitive(c) });
        const at = this._now();
        const r = await effect(c, { t, at, actor });
        const to = r.stay ? c.recovery.step : t.to;
        const who = normalizeReviewer(actor);
        const next = {
          ...c, ...(r.casePatch || {}),
          status: r.stay ? c.status : t.status,
          reviewers: [...new Set([...(c.reviewers || []), who])],
          updatedAt: at,
          recovery: {
            ...c.recovery, ...(r.recoveryPatch || {}), step: to,
            history: [...(c.recovery.history || []), { action: name, from: c.recovery.step, to, at, reviewer: who, secondReviewer: t.secondReviewer, codes: r.codes || [] }]
          }
        };
        if (!r.stay && t.outcome) {
          next.recovery.outcome = t.outcome;
          next.resolution = { outcome: t.outcome, reviewer: who, at };
          next.resolvedAt = at;
        }
        await this.cases.save(next);
        this.stats.transitions++;
        this._audit('account_security.recovery_step', next, actor, { action: name, from: c.recovery.step, to, caseStatus: next.status, secondReviewer: t.secondReviewer, outcome: next.recovery.outcome ?? null, ...(r.summary || {}) }, r.refs || []);
        for (const n of r.notify || []) this._notify(n);
        return next;
      } catch (err) {
        this._failed(name, err);
        throw err;
      }
    });
  }

  async _windowStart(sellerId, requested, at) {
    const min = new Date(Date.parse(at) - this.config.maxWindowDays * DAY).toISOString();
    if (requested !== null && requested !== undefined) {
      if (!isIsoTs(requested) || requested < min || requested > at) fail('invalid_window', 400);
      return requested;
    }
    const chain = await this.chains.get(sellerId).catch(() => null);
    if (chain && chain.stage !== 'NONE' && isIsoTs(chain.startedAt) && chain.startedAt >= min && chain.startedAt <= at) return chain.startedAt;
    return new Date(Date.parse(at) - this.config.defaultWindowDays * DAY).toISOString();
  }

  open({ sellerId, windowStart = null, sourceCaseId = null, sourceAppealId = null } = {}, reviewer) {
    return this._lock(`open:${sellerId}`, async () => {
      try {
        const actor = this._actor(reviewer);
        if (!SELLER_ID_RE.test(String(sellerId ?? ''))) fail('invalid_request', 400);
        const identity = await this._identity(sellerId);
        if (await this.cases.openForSeller(sellerId)) fail('recovery_case_open', 409);
        const at = this._now();
        const ws = await this._windowStart(sellerId, windowStart, at);
        if (sourceCaseId !== null) {
          if (!ATO_CASE_ID_RE.test(String(sourceCaseId))) fail('invalid_source_case', 400);
          const src = (await this.getDb().getById('cases', 'case_id', sourceCaseId))?.data ?? null;
          if (!src || src.type !== ACCOUNT_SECURITY_CASE_TYPE || src.sellerId !== sellerId) fail('invalid_source_case', 400);
        }
        if (sourceAppealId !== null && !APPEAL_ID_RE.test(String(sourceAppealId))) fail('invalid_request', 400);
        const first = normalizeReviewer(actor);
        const c = {
          caseId: recoveryCaseIdFor(sellerId, at), type: ACCOUNT_SECURITY_CASE_TYPE, checkpoint: RECOVERY_CHECKPOINT, caseKind: RECOVERY_CHECKPOINT,
          priority: 'HIGH', status: 'OPEN', sellerId, entityId: sellerId, entityType: 'SELLER_ACCOUNT', decision: 'RECOVERY', agentId: 'ATO_RECOVERY',
          riskScore: null, reasoning: null, firstReviewer: first, reviewers: [first], sourceCaseId, sourceAppealId, createdAt: at, updatedAt: at,
          recovery: {
            step: 'OPENED', configVersion: this.config.version, windowStart: ws, windowEnd: null, priorState: identity.state ?? 'ACTIVE',
            history: [{ action: 'open', from: null, to: 'OPENED', at, reviewer: first, secondReviewer: false, codes: [] }],
            freeze: null, reverify: { attempts: 0, outcome: null, method: null, reason: null, confirmedDeviceIds: [] },
            reset: null, rollback: null, release: null, unlock: null, close: null, fundsLost: null, labels: null, outcome: null
          },
          runId: identity.runId ?? null, simulated: identity.simulated === true
        };
        try { await this.cases.create(c); } catch (err) { if (err?.code === 'case_exists') fail('recovery_case_open', 409); throw err; }
        this.stats.opened++;
        this._audit('account_security.recovery_step', c, actor, { action: 'open', from: null, to: 'OPENED', caseStatus: 'OPEN', secondReviewer: false, outcome: null }, sourceCaseId ? [sourceCaseId] : []);
        return c;
      } catch (err) {
        this._failed('open', err);
        throw err;
      }
    });
  }

  async _holdsByEvent(caseId, payouts) {
    const out = new Map();
    for (const p of payouts) {
      const hs = (await Promise.all([this.holds.get(holdIdFor(p.eventId)), this.holds.get(caseHoldIdFor(caseId, p.eventId))])).filter(Boolean);
      out.set(p.eventId, hs);
    }
    return out;
  }

  freeze(caseId, reviewer) {
    return this._transition(caseId, 'freeze', reviewer, async (c, { at, actor }) => {
      const identity = await this._identity(c.sellerId);
      await this.identities.setRecoveryState(c.sellerId, { state: 'RECOVERING', lockReason: 'recovery', recoveryCaseId: c.caseId }, at);
      let revoked = 0;
      for (const s of await this.sessions.listActive(c.sellerId)) {
        await this.sessions.save({ ...s, status: 'REVOKED', revokedReason: 'recovery_freeze', revokedAt: at });
        revoked++;
      }
      let holdsBound = 0;
      for (const h of await this.holds.listHeldBySeller(c.sellerId)) {
        if (h.caseBound === true && h.caseId === c.caseId) continue;
        await this.holds.bindToCase(h.holdId, { caseId: c.caseId, atIso: at });
        holdsBound++;
      }
      const payouts = (await this.events.list({ by: 'account', key: c.sellerId, type: 'PAYOUT_REQUESTED', sinceIso: c.recovery.windowStart, untilIso: at, limit: this.config.maxPayoutsPerCase }))
        .filter(p => p.outcome === 'success');
      const classified = classifyPayouts({ payouts, holdsByEvent: await this._holdsByEvent(c.caseId, payouts), atIso: at, settlementDelayMs: this.config.settlementDelayMs });
      let holdsCreated = 0;
      for (const p of classified) {
        if (p.status !== 'pending') continue;
        const { hold, created } = await this.holds.createCaseHold({ caseId: c.caseId, sellerId: c.sellerId, eventId: p.eventId, amount: p.amount, atIso: at, runId: c.runId, simulated: c.simulated });
        if (created) { holdsCreated++; this._auditHold(hold, actor); }
        p.status = 'held';
      }
      return {
        recoveryPatch: { windowEnd: at, freeze: { at, revoked, holdsBound, holdsCreated, payouts: classified.map(({ eventId, amount, ts, status }) => ({ eventId, amount, ts, status })) } },
        summary: { revokedCount: revoked, holdsBound, holdsCreated, settledPayouts: classified.filter(p => p.status === 'settled').length },
        notify: [{ kind: 'account_locked', sourceRef: `${c.caseId}:freeze`, caseId: c.caseId, identity, at, caseRef: c.caseId }]
      };
    });
  }

  async _resolveDevice(sellerId, prefix) {
    const p = String(prefix).toLowerCase();
    if (!DEVICE_PREFIX_RE.test(p)) fail('invalid_device', 400);
    const hits = (await this.devices.listAll(sellerId)).filter(d => String(d.deviceId).startsWith(p));
    if (hits.length !== 1) fail('invalid_device', 400);
    return hits[0].deviceId;
  }

  reverify(caseId, reviewer, { claimantDevice = null, attestation = null } = {}) {
    return this._transition(caseId, 'reverify', reviewer, async (c, { at }) => {
      const attempts = c.recovery.reverify?.attempts ?? 0;
      if (attempts >= this.config.maxReverifyAttempts) fail('reverify_attempts_exhausted', 409);
      const attempt = attempts + 1;
      const identity = await this._identity(c.sellerId);
      const claimantDeviceId = claimantDevice === null || claimantDevice === undefined || claimantDevice === '' ? null : await this._resolveDevice(c.sellerId, claimantDevice);
      let r = { status: 'unavailable', reason: 'no_verifier', confirmedDeviceIds: [] };
      if (this.verifier) {
        try {
          r = await this.verifier.verify({ caseId: c.caseId, accountId: c.sellerId, attempt, claimantDeviceId, identity: { simulated: identity.simulated === true, runId: identity.runId ?? null } });
        } catch (err) {
          this.log(`[ato] recovery verifier failed: ${errorCode(err)}`);
          r = { status: 'unavailable', reason: 'verifier_error', confirmedDeviceIds: [] };
        }
      }
      let method = 'simulated_verifier';
      if (r?.status !== 'passed' && r?.status !== 'failed') {
        // R4 analyst path (live identities, or no simulated verifier): an attestation with a known reason code.
        if (!attestation || !ATTESTATION_CODES.includes(attestation.reasonCode)) fail('attestation_required', 409);
        method = 'analyst_attestation';
        r = { status: 'passed', reason: attestation.reasonCode, confirmedDeviceIds: claimantDeviceId ? [claimantDeviceId] : [] };
      }
      const passed = r.status === 'passed';
      const confirmed = passed ? (Array.isArray(r.confirmedDeviceIds) ? r.confirmedDeviceIds : []).filter(id => DEVICE_ID_RE.test(String(id))) : [];
      const reason = CODE_RE.test(String(r.reason)) ? r.reason : 'reason_invalid';
      return {
        stay: !passed,
        recoveryPatch: { reverify: { attempts: attempt, outcome: passed ? 'passed' : 'failed', method, reason, confirmedDeviceIds: confirmed, at } },
        codes: [method, reason],
        summary: { method, passed, attempt, confirmedDevices: confirmed.length },
        notify: [{ kind: 'recovery_step', step: passed ? 'reverify_passed' : 'reverify_failed', sourceRef: `${c.caseId}:reverify:${attempt}`, caseId: c.caseId, identity, at }]
      };
    });
  }

  reset(caseId, reviewer) {
    return this._transition(caseId, 'reset', reviewer, async (c, { at }) => {
      const identity = await this._identity(c.sellerId);
      const entryId = `JRN-RS-${sha(`reset:${c.caseId}`).slice(0, 20)}`;
      try {
        await this.journal.append({ entryId, [ACCOUNT_FIELD]: c.sellerId, field: 'mfa', before: identityFieldValue('mfa', identity), after: { enabled: false, method: null }, sessionId: null, actor: 'analyst', sourceEventId: null, compensates: null, caseId: c.caseId, ts: at, runId: c.runId, simulated: c.simulated });
      } catch (err) {
        if (err?.code !== 'journal_entry_exists') throw err;   // a retry after a partial reset
      }
      const updated = await this.identities.resetCredentials(c.sellerId, at, c.caseId);
      const keep = new Set(c.recovery.reverify?.confirmedDeviceIds || []);
      let devicesReset = 0;
      for (const d of await this.devices.listAll(c.sellerId)) {
        if (keep.has(d.deviceId) || d.trustResetCase === c.caseId) continue;
        await this.devices.save({ ...d, loginCount: 0, trust: 'new', trustResetAt: at, trustResetCase: c.caseId });
        devicesReset++;
      }
      return {
        recoveryPatch: { reset: { at, journalEntryId: entryId, devicesReset, devicesKept: keep.size } },
        summary: { devicesReset, devicesKept: keep.size },
        refs: [entryId],
        notify: [{ kind: 'recovery_step', step: 'reset', sourceRef: `${c.caseId}:reset`, caseId: c.caseId, identity: updated, at }]
      };
    });
  }

  status() { return { ...this.stats, verifier: this.verifier ? (this.verifier.kind ?? 'present') : 'none' }; }
}

/** Production wiring over the database factory. */
export function createRecoveryService({ getDb, notifier = null, verifier = null, getAudit = () => null, getLabelStore = () => null, config = RECOVERY_CONFIG, clock = Date.now, log, notifications = null }) {
  const opts = { getDb, accountField: ACCOUNT_FIELD };
  return new RecoveryService({
    getDb, cases: new RecoveryCaseStore({ getDb }), identities: new IdentityStore({ getDb }), sessions: new SessionStore(opts), devices: new DeviceStore(opts),
    journal: new ChangeJournal({ ...opts, actors: JOURNAL_ACTORS }), events: new EventStore(opts), holds: new PayoutHoldStore({ getDb, clock }),
    chains: new KillChainStore(opts), actions: new ActionStore({ getDb }), notifications, notifier, verifier, getAudit, getLabelStore, config, clock, ...(log ? { log } : {})
  });
}
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npx vitest run backend/services/ato/__tests__/recovery-service.test.js backend/services/ato/__tests__/ingestion.test.js backend/services/ato/__tests__/ingestion-recovery.test.js backend/agents/core/account-security backend/agents/core/safety/__tests__/audit-log.test.js`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add backend/services/ato/recovery backend/services/ato/__tests__/recovery-service.test.js backend/agents/core/account-security/sessions.js backend/agents/core/account-security/devices.js backend/services/ato/identity-store.js backend/services/ato/ingestion.js backend/agents/core/safety/governance/audit-log.js backend/agents/core/safety/__tests__/audit-log.test.js
git commit -m "feat(ato): recovery cases (open, freeze, re-verify, reset) with guarded transitions, per-reviewer identity, audit and notifications

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 9: Recovery service, part 2 — rollback by compensation, `funds_lost`, release, unlock with watch, close (false positive / abort), analyst labels

**Files:**
- Create: `backend/services/ato/__tests__/recovery-rollback.test.js`
- Modify: `backend/services/ato/recovery/service.js` (methods), `backend/services/ato/recovery/views.js` (`candidateGroupsView`)

**Interfaces:**
- Consumes: Task 8's `RecoveryService` internals (`_transition`, `_load`, `_identity`, `_audit`, `_auditHold`, `_actor`, `round2`), `payoutsUnderBank` (Task 7), `PayoutHoldStore.releaseByCase` (Task 7), `ActionStore.listBySeller`, the `LabelStore` API (`add`, `list`), `RECOVERY_LABEL_SOURCE`, `ATO_ACTION_CHECKPOINT`.
- Produces:
  - `RecoveryService` methods:
    - `rollbackCandidates(caseId) -> [{ entry, compensation, funds }]`;
    - `rollback(caseId, reviewer, { entryIds })`;
    - `release(caseId, reviewer)`;
    - `unlock(caseId, reviewer)`;
    - `close(caseId, reviewer, { outcome: 'false_positive'|'aborted', reasonCode })`.
  - `candidateGroupsView(candidates) -> [{ sessionId, entries: [{ entryId, field, ts, actor, before, after, compensated, compensationId, funds }] }]` (values masked).
  - Compensation ids are `JRN-RB-<sha256('rollback:'+entryId)[0..20]>`.
  - The FUNDS_LOST risk event id is `RE-ATO-FL-<sha256('funds:'+caseId)[0..16]>`.

- [ ] **Step 1: Write the failing test** — `backend/services/ato/__tests__/recovery-rollback.test.js`:

```js
// Plan ATO-3 rulings 6-8, 16 / R3, R5, R9: rollback appends compensating entries (append-only journal); a bank entry
// needs a second reviewer; settled payouts become funds_lost (one risk_events row, ids and amounts only); double
// rollback rejected; release to the restored account; unlock (second reviewer) sets ACTIVE + 14-day watch and labels
// the related action records; false-positive close labels benign; abort labels nothing.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';
import { sanitizeAuditEvent } from '../../../agents/core/safety/governance/audit-log.js';
import { LabelStore } from '../../../agents/core/safety/label-store.js';
import { createRecoveryService } from '../recovery/service.js';
import { candidateGroupsView } from '../recovery/views.js';
import { IdentityStore } from '../identity-store.js';
import { RECOVERY_CONFIG } from '../settlement.js';

const NOW = Date.parse('2026-12-13T12:00:00.000Z');
const ago = (h) => new Date(NOW - h * 3600e3).toISOString();
const RUN = 'SIM-3-RB';
const S = 'SLR-RB1';
const A = { reviewerId: 'alice', active: true };
const B = { reviewerId: 'bob', active: true };
const OWNER_BANK = { token: 'btok_owner_00001', last4: '1111' };
const ATK_BANK = { token: 'btok_attacker_001', last4: '9999' };
const PII = /owner\.rb1@|attacker\.rb1@|btok_|\+1-555-0/;   // masked values (x***@example.test, ****1111) are allowed
let db, audit, notifier, labels, clock;

async function world() {
  db = fakeQueryDb({ appendOnly: [{ table: 'account_change_journal', allowDelete: (d) => d.simulated === true }] });
  await new IdentityStore({ getDb: () => db }).provision({ sellerId: S, email: 'attacker.rb1@example.test', phone: '+1-555-0999', mfa: { enabled: true, method: 'totp' }, bank: ATK_BANK, state: 'ACTIVE', watchUntil: null, runId: RUN, simulated: true });
  const j = (id, field, before, after, h, sessionId = 'SES-ATK') => db.insert('account_change_journal', 'entry_id', id, { entryId: id, sellerId: S, field, before, after, sessionId, actor: 'seller', sourceEventId: id.replace('JRN-', ''), compensates: null, ts: ago(h), runId: RUN, simulated: true });
  await j('JRN-AEV-E1', 'email', 'owner.rb1@example.test', 'attacker.rb1@example.test', 5);
  await j('JRN-AEV-B1', 'bank', OWNER_BANK, ATK_BANK, 4);
  await j('JRN-AEV-OLD', 'phone', '+1-555-0000', '+1-555-0999', 24 * 20, 'SES-OLD');   // outside the window
  await db.insert('auth_events', 'event_id', 'AEV-PAY-1', { eventId: 'AEV-PAY-1', type: 'PAYOUT_REQUESTED', sellerId: S, outcome: 'success', amount: 2500, ts: ago(3), runId: RUN, simulated: true });
  for (const [id, policyId, h] of [['ACT-STEP', 'TS-ATO-STEP-UP', 5], ['ACT-HOLD', 'TS-ATO-PAYOUT-HOLD', 3], ['ACT-OLD', 'TS-ATO-STEP-UP', 24 * 20]]) {
    await db.insert('ato_actions', 'action_id', id, { actionId: id, policyId, policyVersion: 1, sellerId: S, outcome: 'would_have', mode: 'shadow', ts: ago(h), runId: RUN, simulated: true });
  }
  await db.insert('kill_chain_states', 'chain_id', `KC-${S}`, { chainId: `KC-${S}`, sellerId: S, stage: 'CASHOUT', startedAt: ago(6) });
}
const rows = (t) => [...(db.tables.get(t)?.values() || [])].map(r => r.data);
const make = (config = RECOVERY_CONFIG, over = {}) => createRecoveryService({
  getDb: () => db, notifier, getAudit: () => audit, getLabelStore: () => labels, clock, log: () => {}, config,
  verifier: { verify: async () => ({ status: 'passed', reason: 'identity_verified', confirmedDeviceIds: [] }) }, ...over
});
async function toReset(svc) {
  const { caseId } = await svc.open({ sellerId: S }, A);
  await svc.freeze(caseId, A);
  await svc.reverify(caseId, A);
  await svc.reset(caseId, A);
  return caseId;
}

beforeEach(async () => {
  await world();
  audit = { events: [], record: (e) => { audit.events.push(sanitizeAuditEvent(e)); } };
  notifier = { onRecovery: vi.fn() };
  labels = new LabelStore({ getDb: () => db, now: () => ago(0) });
  clock = () => NOW;
});

describe('rollback', () => {
  it('candidates are the window\'s seller/system entries grouped by session, masked, with funds at risk on bank entries', async () => {
    const svc = make({ ...RECOVERY_CONFIG, settlementDelayMs: 0 });
    const caseId = await toReset(svc);
    const groups = candidateGroupsView(await svc.rollbackCandidates(caseId));
    expect(groups.map(g => [g.sessionId, g.entries.map(e => e.entryId)])).toEqual([['SES-ATK', ['JRN-AEV-E1', 'JRN-AEV-B1']]]);
    expect(groups[0].entries[1]).toMatchObject({ field: 'bank', before: '****1111', after: '****9999', compensated: false, funds: { settledUsd: 2500, settledCount: 1, heldCount: 0 } });
    expect(JSON.stringify(groups)).not.toMatch(PII);
  });

  it('a bank entry needs a second reviewer; compensations append (originals untouched), the identity is restored', async () => {
    const svc = make();
    const caseId = await toReset(svc);
    const originals = JSON.stringify(rows('account_change_journal').filter(e => e.actor === 'seller'));
    await expect(svc.rollback(caseId, A, { entryIds: ['JRN-AEV-E1', 'JRN-AEV-B1'] })).rejects.toMatchObject({ code: 'second_reviewer_required', status: 403 });
    const c = await svc.rollback(caseId, B, { entryIds: ['JRN-AEV-E1', 'JRN-AEV-B1'] });
    expect(c.recovery).toMatchObject({ step: 'ROLLED_BACK', rollback: { entryIds: ['JRN-AEV-B1', 'JRN-AEV-E1'], bank: true }, fundsLost: null });
    const comps = rows('account_change_journal').filter(e => e.compensates);
    expect(comps.map(e => [e.compensates, e.actor, e.field, e.caseId]).sort()).toEqual([['JRN-AEV-B1', 'analyst', 'bank', caseId], ['JRN-AEV-E1', 'analyst', 'email', caseId]]);
    expect(comps.every(e => /^JRN-RB-[0-9a-f]{20}$/.test(e.entryId) && e.simulated === true && e.runId === RUN)).toBe(true);
    expect(JSON.stringify(rows('account_change_journal').filter(e => e.actor === 'seller'))).toBe(originals);   // append-only
    expect(rows('seller_identities')[0]).toMatchObject({ email: 'owner.rb1@example.test', bank: OWNER_BANK });
  });

  it('double rollback is rejected: the step cannot repeat, the journal refuses a second compensation, another case gets already_compensated', async () => {
    const svc = make();
    const caseId = await toReset(svc);
    await svc.rollback(caseId, A, { entryIds: ['JRN-AEV-E1'] });
    await expect(svc.rollback(caseId, A, { entryIds: ['JRN-AEV-E1'] })).rejects.toMatchObject({ code: 'invalid_transition', status: 409 });
    const comp = rows('account_change_journal').find(e => e.compensates === 'JRN-AEV-E1');
    await expect(db.insert('account_change_journal', 'entry_id', comp.entryId, { ...comp, after: 'x' })).rejects.toMatchObject({ code: 'P0001' });
    await svc.close(caseId, A, { outcome: 'aborted', reasonCode: 'duplicate_case' });
    clock = () => NOW + 60000;
    const svc2 = make();
    const case2 = await toReset(svc2);
    await expect(svc2.rollback(case2, B, { entryIds: ['JRN-AEV-E1'] })).rejects.toMatchObject({ code: 'already_compensated', status: 409 });
    await expect(svc2.rollback(case2, B, { entryIds: ['JRN-AEV-OLD'] })).rejects.toMatchObject({ code: 'entry_not_candidate', status: 409 });
    await expect(svc2.rollback(case2, B, { entryIds: 'JRN-AEV-B1' })).rejects.toMatchObject({ code: 'invalid_request', status: 400 });
  });

  it('a settled payout under the rolled-back bank becomes funds_lost: one risk_events row (ids and amount only) and an audit entry', async () => {
    const svc = make({ ...RECOVERY_CONFIG, settlementDelayMs: 0 });
    const caseId = await toReset(svc);
    const c = await svc.rollback(caseId, B, { entryIds: ['JRN-AEV-B1'] });
    expect(c.recovery.fundsLost).toMatchObject({ amountUsd: 2500, journalEntryIds: ['JRN-AEV-B1'], payoutEventIds: ['AEV-PAY-1'], riskEventId: expect.stringMatching(/^RE-ATO-FL-[0-9a-f]{16}$/) });
    const [re] = rows('risk_events');
    expect(re).toEqual({ eventId: c.recovery.fundsLost.riskEventId, sellerId: S, domain: 'ato', eventType: 'FUNDS_LOST', riskScore: 100, metadata: { amountUsd: 2500, currency: 'USD', caseId, journalEntryIds: ['JRN-AEV-B1'], payoutEventIds: ['AEV-PAY-1'] }, createdAt: ago(0), runId: RUN, simulated: true });
    expect(JSON.stringify(re)).not.toMatch(PII);
    expect(audit.events.find(e => e.type === 'account_security.funds_lost')).toMatchObject({ summary: { amountUsd: 2500, payouts: 1, entries: 1 } });
    expect(rows('seller_identities')[0].bank).toEqual(OWNER_BANK);   // the bank details are restored even though the money is lost
  });
});

describe('release, unlock, close', () => {
  it('release frees the case holds to the restored account; unlock needs a second reviewer, sets ACTIVE + 14-day watch, labels actions', async () => {
    const svc = make();
    const caseId = await toReset(svc);
    await svc.rollback(caseId, B, { entryIds: ['JRN-AEV-B1'] });
    const rel = await svc.release(caseId, A);
    expect(rel.recovery.release).toMatchObject({ released: 1, amountUsd: 2500 });
    expect(rows('ato_payout_holds')).toEqual([expect.objectContaining({ eventId: 'AEV-PAY-1', status: 'RELEASED', releaseReason: 'recovery_release', releasedToLast4: '1111' })]);
    expect(audit.events.filter(e => e.type === 'account_security.payout_hold_changed').map(e => e.summary.holdStatus)).toEqual(['HELD', 'RELEASED']);
    await expect(svc.unlock(caseId, A)).rejects.toMatchObject({ code: 'second_reviewer_required' });
    await expect(svc.unlock(caseId, null)).rejects.toMatchObject({ code: 'reviewer_required', status: 401 });
    const done = await svc.unlock(caseId, B);
    expect(done).toMatchObject({ status: 'RESOLVED', resolution: { outcome: 'recovered', reviewer: 'bob' }, recovery: { step: 'UNLOCKED', outcome: 'recovered', unlock: { watchUntil: new Date(NOW + 14 * 86400000).toISOString() }, labels: { status: 'written', count: 2 } } });
    expect(rows('seller_identities')[0]).toMatchObject({ state: 'ACTIVE', lockReason: null, watchUntil: new Date(NOW + 14 * 86400000).toISOString(), recoveryCaseId: null });
    const ls = rows('safety_labels');
    expect(ls.map(l => [l.verdictId, l.policyId, l.label, l.predicted, l.source, l.caseId, l.runId, l.checkpoint]).sort()).toEqual([
      ['ACT-HOLD', 'TS-ATO-PAYOUT-HOLD', 'violation', true, 'ato_recovery', caseId, RUN, 'account_action'],
      ['ACT-STEP', 'TS-ATO-STEP-UP', 'violation', true, 'ato_recovery', caseId, RUN, 'account_action']
    ]);
    expect(notifier.onRecovery).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'recovery_complete', watch: true }));
  });

  it('a false-positive close after freeze needs a second reviewer, releases holds, restores ACTIVE and labels benign; abort labels nothing', async () => {
    const svc = make();
    const { caseId } = await svc.open({ sellerId: S }, A);
    await svc.freeze(caseId, A);
    await expect(svc.close(caseId, A, { outcome: 'false_positive', reasonCode: 'owner_confirmed_activity' })).rejects.toMatchObject({ code: 'second_reviewer_required' });
    await expect(svc.close(caseId, B, { outcome: 'false_positive', reasonCode: 'because' })).rejects.toMatchObject({ code: 'invalid_request' });
    const c = await svc.close(caseId, B, { outcome: 'false_positive', reasonCode: 'owner_confirmed_activity' });
    expect(c).toMatchObject({ status: 'RESOLVED', recovery: { step: 'CLOSED', outcome: 'false_positive', labels: { status: 'written', count: 2 } } });
    expect(rows('seller_identities')[0].state).toBe('ACTIVE');
    expect(rows('safety_labels').every(l => l.label === 'benign')).toBe(true);
    await world();
    const svc2 = make();
    const { caseId: c2 } = await svc2.open({ sellerId: S }, A);
    await svc2.freeze(c2, A);
    const ab = await svc2.close(c2, A, { outcome: 'aborted', reasonCode: 'owner_unreachable' });
    expect(ab.recovery).toMatchObject({ outcome: 'aborted', labels: { status: 'none', count: 0 } });
    expect(rows('seller_identities')[0].state).toBe('RECOVERING');   // stays protected
    expect(rows('safety_labels')).toEqual([]);
  });

  it('labelling is idempotent and failure-isolated (a throwing label store never blocks unlock)', async () => {
    const svc = make(RECOVERY_CONFIG, { getLabelStore: () => ({ list: async () => { throw new Error('db down'); }, add: async () => {} }) });
    const caseId = await toReset(svc);
    await svc.rollback(caseId, A, { entryIds: [] });
    await svc.release(caseId, A);
    const done = await svc.unlock(caseId, B);
    expect(done.recovery.labels).toMatchObject({ status: 'failed', count: 0 });
    expect(svc.status().labelsFailed).toBe(1);
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `npx vitest run backend/services/ato/__tests__/recovery-rollback.test.js`
Expected: FAIL (`rollbackCandidates` is not a function).

- [ ] **Step 3: Implement**

In `backend/services/ato/recovery/service.js`, extend the imports:

```js
import { RECOVERY_CONFIG, classifyPayouts, payoutsUnderBank } from '../settlement.js';
import { RECOVERY_LABEL_SOURCE } from '../constants.js';
import { ATO_ACTION_CHECKPOINT } from '../policies/ato-pack.js';
```

(Merge `RECOVERY_LABEL_SOURCE` into the existing constants import line.) Add these methods to `RecoveryService`:

```js
  /** The window's own entries (seller/system, not compensations), each with its compensation and, for a bank entry, the
   *  funds at risk from the freeze snapshot (settled payouts under that bank: lost; held ones: protected). */
  async _candidates(c) {
    const all = await this.journal.list(c.sellerId, { sinceIso: c.recovery.windowStart, limit: 1000 });
    const compensationOf = new Map(all.filter(e => e.compensates).map(e => [e.compensates, e]));
    const entries = all.filter(e => e.ts <= c.recovery.windowEnd && (e.actor === 'seller' || e.actor === 'system') && !e.compensates);
    const banks = entries.filter(e => e.field === 'bank');
    const payouts = c.recovery.freeze?.payouts || [];
    return entries.map((entry) => {
      let funds = null;
      if (entry.field === 'bank') {
        const under = payoutsUnderBank(entry, banks, payouts, c.recovery.windowEnd);
        const settled = under.filter(p => p.status === 'settled');
        funds = { settledUsd: round2(settled.reduce((s, p) => s + (p.amount || 0), 0)), settledCount: settled.length, heldCount: under.filter(p => p.status === 'held').length, settled: settled.map(p => ({ eventId: p.eventId, amount: p.amount })) };
      }
      return { entry, compensation: compensationOf.get(entry.entryId) ?? null, funds };
    });
  }

  async rollbackCandidates(caseId) {
    const c = await this._load(caseId);
    if (!c.recovery.windowEnd) fail('not_frozen', 409);
    return this._candidates(c);
  }

  /** Validates the whole selection before any write: every id a candidate, none compensated by another case. */
  async _rollbackPlan(c, entryIds) {
    const byId = new Map((await this._candidates(c)).map(x => [x.entry.entryId, x]));
    const plan = entryIds.map((id) => {
      const x = byId.get(id);
      if (!x) fail('entry_not_candidate', 409);
      if (x.compensation && x.compensation.caseId !== c.caseId) fail('already_compensated', 409);
      return x;
    });
    return plan.sort((a, b) => b.entry.ts.localeCompare(a.entry.ts) || b.entry.entryId.localeCompare(a.entry.entryId));   // newest first
  }

  async _recordFundsLost(c, { amountUsd, journalEntryIds, payoutEventIds, at, actor }) {
    const riskEventId = `RE-ATO-FL-${sha(`funds:${c.caseId}`).slice(0, 16)}`;
    const db = this.getDb();
    if (!(await db.getById('risk_events', 'event_id', riskEventId))) {
      // Ruling 7: written directly (no WS publish, no profile recalculation); ids and amount only; run-tagged.
      await db.insert('risk_events', 'event_id', riskEventId, { eventId: riskEventId, sellerId: c.sellerId, domain: 'ato', eventType: 'FUNDS_LOST', riskScore: 100, metadata: { amountUsd, currency: 'USD', caseId: c.caseId, journalEntryIds, payoutEventIds }, createdAt: at, runId: c.runId, simulated: c.simulated });
    }
    this.stats.fundsLostCases++;
    this._audit('account_security.funds_lost', c, actor, { amountUsd, payouts: payoutEventIds.length, entries: journalEntryIds.length }, [riskEventId, ...journalEntryIds].slice(0, 15));
    return { amountUsd, journalEntryIds, payoutEventIds, riskEventId, at };
  }

  rollback(caseId, reviewer, { entryIds } = {}) {
    if (!Array.isArray(entryIds) || entryIds.length > this.config.maxRollbackEntries || entryIds.some(id => typeof id !== 'string') || new Set(entryIds).size !== entryIds.length) {
      return Promise.reject(new RecoveryError('invalid_request', 400));
    }
    let plan = null;
    const sensitive = async (c) => {
      if (c.recovery.step !== 'RESET') return false;   // the state machine answers invalid_transition
      plan = await this._rollbackPlan(c, entryIds);
      return plan.some(x => x.entry.field === 'bank');
    };
    return this._transition(caseId, 'rollback', reviewer, async (c, { at, actor }) => {
      plan = plan ?? await this._rollbackPlan(c, entryIds);
      const compensationIds = [];
      for (const { entry, compensation } of plan) {
        if (compensation) {   // same-case retry after a partial failure: the entry is compensated; re-apply the value
          await this.identities.restoreField(c.sellerId, entry.field, compensation.after ?? null, at);
          compensationIds.push(compensation.entryId);
          continue;
        }
        const identity = await this._identity(c.sellerId);
        const compId = `JRN-RB-${sha(`rollback:${entry.entryId}`).slice(0, 20)}`;
        const after = entry.before ?? null;
        try {
          await this.journal.append({ entryId: compId, [ACCOUNT_FIELD]: c.sellerId, field: entry.field, before: identityFieldValue(entry.field, identity), after, sessionId: null, actor: 'analyst', sourceEventId: null, compensates: entry.entryId, caseId: c.caseId, ts: at, runId: c.runId, simulated: c.simulated });
        } catch (err) {
          if (err?.code === 'journal_entry_exists') fail('already_compensated', 409);
          throw err;
        }
        await this.identities.restoreField(c.sellerId, entry.field, after, at);
        compensationIds.push(compId);
      }
      const bank = plan.filter(x => x.entry.field === 'bank');
      let fundsLost = c.recovery.fundsLost ?? null;
      if (bank.length && !fundsLost) {
        const settled = new Map();
        for (const x of bank) for (const p of x.funds?.settled || []) settled.set(p.eventId, p);
        if (settled.size) {
          fundsLost = await this._recordFundsLost(c, { amountUsd: round2([...settled.values()].reduce((s, p) => s + (p.amount || 0), 0)), journalEntryIds: bank.map(x => x.entry.entryId), payoutEventIds: [...settled.keys()], at, actor });
        }
      }
      const identity = await this._identity(c.sellerId);
      return {
        recoveryPatch: { rollback: { at, entryIds: plan.map(x => x.entry.entryId), compensationIds, fields: [...new Set(plan.map(x => x.entry.field))], bank: bank.length > 0 }, fundsLost },
        codes: bank.length ? ['bank_rolled_back'] : [],
        summary: { entriesRolledBack: plan.length, bankRolledBack: bank.length > 0, fundsLostUsd: fundsLost?.amountUsd ?? 0 },
        refs: compensationIds.slice(0, 15),
        notify: plan.length ? [{ kind: 'recovery_step', step: 'rollback', sourceRef: `${c.caseId}:rollback`, caseId: c.caseId, identity, at }] : []
      };
    }, { sensitive });
  }

  release(caseId, reviewer) {
    return this._transition(caseId, 'release', reviewer, async (c, { at, actor }) => {
      const identity = await this._identity(c.sellerId);
      const released = await this.holds.releaseByCase(c.caseId, { reason: 'recovery_release', atIso: at, releasedToLast4: identity.bank?.last4 ?? null });
      for (const h of released) this._auditHold(h, actor);
      const amountUsd = round2(released.reduce((s, h) => s + (h.amount || 0), 0));
      return {
        recoveryPatch: { release: { at, released: released.length, amountUsd } },
        summary: { holdsReleased: released.length, releasedUsd: amountUsd },
        refs: released.map(h => h.holdId).slice(0, 15),
        notify: released.length ? [{ kind: 'recovery_step', step: 'release', sourceRef: `${c.caseId}:release`, caseId: c.caseId, identity, at }] : []
      };
    });
  }

  /** R9 / ruling 16: the analyst outcome labels every ATO action record of the seller in the window (promotion evidence);
   *  idempotent per (action, case); never throws (recorded as { status, count, reason }). Never reads ground truth. */
  async _labelActions(c, label, actor) {
    try {
      const store = this.getLabelStore?.() ?? null;
      if (!store || !this.actions) return { status: 'skipped', count: 0, reason: 'label_store_unavailable' };
      const until = c.recovery.windowEnd ?? this._now();
      const acts = (await this.actions.listBySeller(c.sellerId, c.recovery.windowStart, this.config.maxLabelsPerCase)).filter(a => a.ts <= until);
      let count = 0;
      for (const a of acts) {
        const existing = await store.list({ verdictId: a.actionId, policyId: a.policyId, limit: 50 });
        if (existing.some(l => l.source === RECOVERY_LABEL_SOURCE && l.caseId === c.caseId)) continue;
        await store.add({ verdictId: a.actionId, caseId: c.caseId, policyId: a.policyId, policyVersion: a.policyVersion ?? null, label, predicted: true, checkpoint: ATO_ACTION_CHECKPOINT, reviewer: normalizeReviewer(actor), source: RECOVERY_LABEL_SOURCE, note: `recovery ${c.caseId}`, runId: c.runId, simulated: c.simulated });
        count++;
      }
      this.stats.labelsWritten += count;
      return { status: 'written', count, reason: null };
    } catch (err) {
      this.stats.labelsFailed++;
      return { status: 'failed', count: 0, reason: errorCode(err) };
    }
  }

  unlock(caseId, reviewer) {
    return this._transition(caseId, 'unlock', reviewer, async (c, { at, actor }) => {
      const watchUntil = new Date(Date.parse(at) + this.config.watchDays * DAY).toISOString();
      const identity = await this.identities.setRecoveryState(c.sellerId, { state: 'ACTIVE', lockReason: null, watchUntil, recoveryCaseId: null }, at);
      const labels = await this._labelActions(c, 'violation', actor);
      return {
        recoveryPatch: { unlock: { at, watchUntil }, labels },
        summary: { watchDays: this.config.watchDays, labelsWritten: labels.count },
        notify: [{ kind: 'recovery_complete', sourceRef: `${c.caseId}:unlock`, caseId: c.caseId, identity, at, watch: true }]
      };
    });
  }

  close(caseId, reviewer, { outcome, reasonCode } = {}) {
    const name = outcome === 'false_positive' ? 'close_false_positive' : outcome === 'aborted' ? 'abort' : null;
    if (!name || !CLOSE_REASON_CODES.includes(reasonCode)) return Promise.reject(new RecoveryError('invalid_request', 400));
    return this._transition(caseId, name, reviewer, async (c, { at, actor }) => {
      let identity = null;
      let released = [];
      if (name === 'close_false_positive' && c.recovery.step !== 'OPENED') {
        const cur = await this._identity(c.sellerId);
        released = await this.holds.releaseByCase(c.caseId, { reason: 'recovery_false_positive', atIso: at, releasedToLast4: cur.bank?.last4 ?? null });
        for (const h of released) this._auditHold(h, actor);
        identity = await this.identities.setRecoveryState(c.sellerId, { state: 'ACTIVE', lockReason: null, recoveryCaseId: null }, at);
      }
      const labels = name === 'close_false_positive' ? await this._labelActions(c, 'benign', actor) : { status: 'none', count: 0, reason: 'aborted' };
      return {
        recoveryPatch: { close: { at, outcome, reasonCode, holdsReleased: released.length }, labels },
        codes: [reasonCode],
        summary: { reasonCode, holdsReleased: released.length, labelsWritten: labels.count },
        notify: identity ? [{ kind: 'recovery_complete', sourceRef: `${c.caseId}:close`, caseId: c.caseId, identity, at, watch: false }] : []
      };
    });
  }
```

Append to `backend/services/ato/recovery/views.js`:

```js
import { maskChangeValue } from '../mask.js';

/** Rollback picker (spec §8): entries grouped by session (oldest group first), values masked; bank entries carry the
 *  funds at risk as counts and a sum (no payout ids). */
export function candidateGroupsView(candidates) {
  const groups = new Map();
  for (const { entry, compensation, funds } of candidates) {
    const key = entry.sessionId ?? 'none';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push({
      entryId: entry.entryId, field: entry.field, ts: entry.ts, actor: entry.actor,
      before: maskChangeValue(entry.field, entry.before), after: maskChangeValue(entry.field, entry.after),
      compensated: Boolean(compensation), compensationId: compensation?.entryId ?? null,
      funds: funds ? { settledUsd: funds.settledUsd, settledCount: funds.settledCount, heldCount: funds.heldCount } : null
    });
  }
  return [...groups.entries()]
    .map(([sessionId, entries]) => ({ sessionId, entries: entries.sort((a, b) => a.ts.localeCompare(b.ts)) }))
    .sort((a, b) => a.entries[0].ts.localeCompare(b.entries[0].ts));
}
```

(Place the `import` at the top of `views.js`.)

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npx vitest run backend/services/ato/__tests__/recovery-rollback.test.js backend/services/ato/__tests__/recovery-service.test.js backend/agents/core/account-security/__tests__/journal.test.js backend/agents/core/safety/__tests__/label-store.test.js backend/agents/core/safety/__tests__/label-metrics.test.js`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add backend/services/ato/recovery/service.js backend/services/ato/recovery/views.js backend/services/ato/__tests__/recovery-rollback.test.js
git commit -m "feat(ato): recovery rollback by compensating journal entries (bank needs a second reviewer), funds_lost risk event, release to the restored account, unlock with 14-day watch, analyst labels

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 10: Simulated identity verifier (simulator-side) and the label wall for every ATO-3 module

**Files:**
- Create: `backend/services/ato/simulator/identity-verifier.js`, `backend/services/ato/__tests__/identity-verifier.test.js`
- Modify: `backend/services/ato/__tests__/label-wall.test.js` (`DETECTION_ENTRIES`)

**Interfaces:**
- Consumes: `GroundTruthStore` (simulator), `hashInt` (`simulator/rng.js`), `rowData`.
- Produces:
  - `VERIFIER_RULES = { ownerPassRate: 0.98 }`.
  - `createSimulatedIdentityVerifier({ getDb, seed, labelsOf? }) -> { kind: 'simulated', verify({ caseId, accountId, attempt, claimantDeviceId, identity }) }`, which returns `{ status, reason, confirmedDeviceIds }` (the Task 8 contract).
  - The gateway injects it in Task 11.

- [ ] **Step 1: Write the failing test** — `backend/services/ato/__tests__/identity-verifier.test.js`:

```js
// Plan ATO-3 ruling 9 / R4: the simulator decides re-verification. A claimant on an attacker device fails; the owner
// passes ~98% (deterministic per case and attempt); the failure reason is the same for both (no label leakage); live
// (non-simulated) identities are not answered.
import { describe, it, expect } from 'vitest';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';
import { createSimulatedIdentityVerifier, VERIFIER_RULES } from '../simulator/identity-verifier.js';
import { GroundTruthStore } from '../simulator/ground-truth-store.js';

const RUN = 'SIM-3-VER';
const ATK = 'd'.repeat(64);
const OWNER = 'e'.repeat(64);
async function world() {
  const db = fakeQueryDb();
  await new GroundTruthStore({ getDb: () => db }).record({ labelId: 'GT-1', runId: RUN, campaignId: 'CMP-1', attackType: 'session_hijack', sellerId: 'SLR-V1', sessionIds: ['SES-VICTIM'], eventIds: ['AEV-ATK-1'], stagesReached: ['CASHOUT_SETUP'], simulated: true });
  await db.insert('auth_events', 'event_id', 'AEV-ATK-1', { eventId: 'AEV-ATK-1', sellerId: 'SLR-V1', sessionId: 'SES-VICTIM', deviceId: ATK });
  await db.insert('auth_sessions', 'session_id', 'SES-VICTIM', { sessionId: 'SES-VICTIM', sellerId: 'SLR-V1', deviceId: OWNER });   // the hijacked victim session is the OWNER's device
  return db;
}
const identity = { simulated: true, runId: RUN };

describe('simulated identity verifier', () => {
  it('a claimant on an attacker device fails; the owner device (even the hijacked session\'s) is not tainted', async () => {
    const db = await world();
    const v = createSimulatedIdentityVerifier({ getDb: () => db, seed: 7 });
    expect(await v.verify({ caseId: 'CASE-ATO-000000000001', accountId: 'SLR-V1', attempt: 1, claimantDeviceId: ATK, identity })).toEqual({ status: 'failed', reason: 'claimant_not_verified', confirmedDeviceIds: [] });
    const ownerRuns = await Promise.all(Array.from({ length: 20 }, (_, i) => v.verify({ caseId: `CASE-ATO-${String(i).padStart(12, '0')}`, accountId: 'SLR-V1', attempt: 1, claimantDeviceId: OWNER, identity })));
    expect(ownerRuns.filter(r => r.status === 'passed').length).toBeGreaterThanOrEqual(17);
    for (const r of ownerRuns.filter(x => x.status === 'passed')) expect(r.confirmedDeviceIds).toEqual([OWNER]);
  });

  it('owner pass rate is ~98% and deterministic; failures carry the attacker\'s reason (no leakage)', async () => {
    const db = await world();
    const v = createSimulatedIdentityVerifier({ getDb: () => db, seed: 11 });
    const outs = [];
    for (let i = 0; i < 1000; i++) outs.push(await v.verify({ caseId: `CASE-ATO-${i.toString(16).toUpperCase().padStart(12, '0')}`, accountId: 'SLR-V1', attempt: 1, claimantDeviceId: null, identity }));
    const rate = outs.filter(o => o.status === 'passed').length / outs.length;
    expect(rate).toBeGreaterThan(VERIFIER_RULES.ownerPassRate - 0.02);
    expect(rate).toBeLessThan(0.997);
    expect(new Set(outs.filter(o => o.status === 'failed').map(o => o.reason))).toEqual(new Set(['claimant_not_verified']));
    const again = await v.verify({ caseId: 'CASE-ATO-000000000005', accountId: 'SLR-V1', attempt: 1, claimantDeviceId: null, identity });
    expect(again).toEqual(outs[5]);
  });

  it('live (non-simulated) identities are not answered: the analyst path applies', async () => {
    const db = await world();
    const v = createSimulatedIdentityVerifier({ getDb: () => db });
    expect(await v.verify({ caseId: 'CASE-ATO-000000000001', accountId: 'SLR-V1', attempt: 1, claimantDeviceId: null, identity: { simulated: false, runId: null } })).toEqual({ status: 'unavailable', reason: 'not_simulated', confirmedDeviceIds: [] });
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `npx vitest run backend/services/ato/__tests__/identity-verifier.test.js`
Expected: FAIL (module not found).

- [ ] **Step 3: Implement**

`backend/services/ato/simulator/identity-verifier.js`:

```js
// backend/services/ato/simulator/identity-verifier.js
/**
 * Simulated re-verification for recovery (spec §8 step 2; plan ATO-3 ruling 9; R4). Simulator-side: it reads the run's
 * ground truth. Recovery code never imports it; the gateway injects it into boot (label wall, like the scheduler).
 *   Only simulated identities are answered; anything else is { status: 'unavailable' } (the analyst attests instead).
 *   A claimant device used by the attacker (a device of a labelled attacker EVENT; never the label's session ids: a
 *   hijacked victim session belongs to the owner's device) fails. Otherwise the owner passes with a deterministic roll
 *   (VERIFIER_RULES.ownerPassRate, per case and attempt), confirming the claimant device.
 *   Both failures carry the same reason, so the reason never tells an attacker from an unlucky owner.
 */
import { rowData } from '../../../agents/core/account-security/fields.js';
import { GroundTruthStore } from './ground-truth-store.js';
import { hashInt } from './rng.js';

export const VERIFIER_RULES = Object.freeze({ ownerPassRate: 0.98 });
const FAILED = 'claimant_not_verified';

export function createSimulatedIdentityVerifier({ getDb, seed = 0, labelsOf = null }) {
  const store = new GroundTruthStore({ getDb });
  const unit = (key) => (hashInt(`verify:${seed}:${key}`) % 1000000) / 1000000;
  async function attackerDevices(accountId, runId) {
    const labels = labelsOf ? await labelsOf(runId) : await store.listByRun(runId);
    const devices = new Set();
    for (const id of labels.filter(l => l.sellerId === accountId).flatMap(l => l.eventIds || [])) {
      const e = rowData(await getDb().getById('auth_events', 'event_id', id));
      if (e?.deviceId) devices.add(e.deviceId);
    }
    return devices;
  }
  return {
    kind: 'simulated',
    async verify({ caseId, accountId, attempt, claimantDeviceId = null, identity }) {
      if (identity?.simulated !== true || !identity.runId) return { status: 'unavailable', reason: 'not_simulated', confirmedDeviceIds: [] };
      const atk = await attackerDevices(accountId, identity.runId);
      if (claimantDeviceId && atk.has(claimantDeviceId)) return { status: 'failed', reason: FAILED, confirmedDeviceIds: [] };
      if (unit(`${caseId}:${attempt}`) >= VERIFIER_RULES.ownerPassRate) return { status: 'failed', reason: FAILED, confirmedDeviceIds: [] };
      return { status: 'passed', reason: 'identity_verified', confirmedDeviceIds: claimantDeviceId ? [claimantDeviceId] : [] };
    }
  };
}
```

`label-wall.test.js` `DETECTION_ENTRIES`: append

```js
  // ATO-3: recovery and notification modules (the simulated verifier is simulator-side and injected by the gateway)
  'services/ato/settlement.js', 'services/ato/watch.js', 'services/ato/recovery/service.js', 'services/ato/recovery/case-store.js', 'services/ato/recovery/views.js',
  'services/ato/notifications/notifier.js', 'services/ato/notifications/store.js', 'services/ato/notifications/templates.js', 'services/ato/notifications/transport.js', 'services/ato/notifications/recipients.js',
```

inside the array literal before `].map(p => path.join(BACKEND, p));`. Task 11 adds `services/ato/recovery-api.js`; Task 14 adds `services/ato/notifications/mailpit.js`.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npx vitest run backend/services/ato/__tests__/identity-verifier.test.js backend/services/ato/__tests__/label-wall.test.js`
Expected: PASS. The wall scans every new entry's closure and finds no ground-truth import.

- [ ] **Step 5: Commit**

```bash
git add backend/services/ato/simulator/identity-verifier.js backend/services/ato/__tests__/identity-verifier.test.js backend/services/ato/__tests__/label-wall.test.js
git commit -m "feat(ato): simulated identity verifier for recovery (simulator-side, injected); label wall covers every ATO-3 module

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 11: Recovery API (admin + per-reviewer token), boot wiring (notifications, recovery, verifier injection), gateway mount, case-queue guard and redaction, open status and overview aggregates

**Files:**
- Create: `backend/services/ato/recovery-api.js`, `backend/services/ato/__tests__/recovery-api.test.js`, `backend/services/case-queue/__tests__/recovery-cases.test.js`
- Modify:
  - `backend/services/ato/recovery/service.js` (`listCases`, `detail`), `backend/services/ato/recovery/views.js` (`notificationView`);
  - `backend/services/ato/api.js` (status components, overview `recovery`), `backend/services/ato/overview.js` (`summarizeRecovery`);
  - `backend/services/ato/boot.js`, `backend/services/ato/__tests__/boot.test.js`;
  - `backend/gateway/server.js`;
  - `backend/services/case-queue/index.js`;
  - `backend/services/ato/__tests__/label-wall.test.js` (add `services/ato/recovery-api.js`).

**Interfaces:**
- Consumes: Tasks 4, 8, 9 and 10, plus `requireSafetyAdmin` / `requireSafetyAdminRead`, `requireReviewer`, `governanceFor(rt).reviewers` and `getSafetyRuntime()` (`audit`, `labelStore`).
- Produces:
  - `createAtoRecoveryRouter({ getRecovery, getReviewerStore, adminRead, adminWrite, now })`, mounted at `/api/ato/security/recovery` with these routes:
    - `GET /cases?status&hours&limit`;
    - `GET /cases/:caseId`;
    - `GET /cases/:caseId/rollback-candidates`;
    - `GET /notifications?sellerId|caseId&hours&limit`;
    - `POST /cases`;
    - `POST /cases/:caseId/{freeze|reverify|reset|rollback|release|unlock|close}`.
  - `RecoveryService.listCases({ sinceIso, status, limit })` and `.detail(caseId) -> { c, identity, holds, notifications, appeals }`.
  - Boot: runtime `notifier`, `notificationsStatus`, `recovery`, `recoveryStatus`; options `createVerifier`, `loadNotifications`, `loadRecovery`.
  - `NOTIFICATION_STATUS_KEYS`, `RECOVERY_STATUS_KEYS` (open whitelist) and `/overview.recovery` (counts only, cached, null on error).
  - `summarizeRecovery(cases, { truncated })`.

- [ ] **Step 1: Write the failing tests**

`backend/services/ato/__tests__/recovery-api.test.js`:

```js
// Plan ATO-3 rulings 4, 15, 21 / R2, R11: every mutation needs the admin token AND a per-reviewer token (the admin token
// alone is not a reviewer); unlock refuses the first reviewer; admin reads are masked; open routes stay aggregates.
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import express from 'express';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';
import { requireSafetyAdmin, requireSafetyAdminRead } from '../../trust-safety/api/admin-auth.js';
import { createAtoRecoveryRouter } from '../recovery-api.js';
import { createAtoSecurityRouter, NOTIFICATION_STATUS_KEYS, RECOVERY_STATUS_KEYS } from '../api.js';
import { createRecoveryService } from '../recovery/service.js';
import { NotificationStore } from '../notifications/store.js';
import { IdentityStore } from '../identity-store.js';

const ADMIN = 'adm-ato3';
const TOK = { alice: 'tok-alice-0123456789abcdef', bob: 'tok-bob-0123456789abcdefgh', carol: 'tok-carol-0123456789abcdef' };
const reviewers = { resolve: async (t) => (t === TOK.alice ? { reviewerId: 'alice', active: true } : t === TOK.bob ? { reviewerId: 'bob', active: true } : null) };
const NOW = Date.parse('2026-12-13T12:00:00.000Z');
let server, base, db, svc;

beforeAll(async () => {
  db = fakeQueryDb({ appendOnly: [{ table: 'account_change_journal', allowDelete: (d) => d.simulated === true }] });
  await new IdentityStore({ getDb: () => db }).provision({ sellerId: 'SLR-API1', email: 'slr-api1@example.test', phone: '+1-555-0123', mfa: { enabled: true, method: 'sms' }, bank: { token: 'btok_api_000001', last4: '4321' }, state: 'ACTIVE', runId: 'SIM-3-API', simulated: true });
  await db.insert('seller_notifications', 'notification_id', 'NTF-1', { notificationId: 'NTF-1', sellerId: 'SLR-API1', kind: 'account_locked', recipient: 'slr-api1@example.test', recipientRole: 'current', status: 'SENT', createdAt: new Date(NOW).toISOString(), caseId: null });
  svc = createRecoveryService({ getDb: () => db, verifier: { verify: async () => ({ status: 'passed', reason: 'identity_verified', confirmedDeviceIds: [] }) }, clock: () => NOW, log: () => {}, notifications: new NotificationStore({ getDb: () => db }) });
  const runtime = { notificationsStatus: { enabled: true, reason: null }, notifier: { status: () => ({ sent: 3, failed: 1, queued: 0, lastFailureCode: 'ECONNREFUSED', lastRecipient: 'leak@example.test' }) }, recoveryStatus: { enabled: true, reason: null, verifier: 'simulated' }, recovery: { status: () => ({ opened: 1, transitions: 2, failed: 0, lastCase: 'CASE-ATO-LEAK' }) } };
  const app = express();
  app.use(express.json());
  app.use('/r', createAtoRecoveryRouter({ getRecovery: () => svc, getReviewerStore: () => reviewers, adminRead: requireSafetyAdminRead({ getToken: () => ADMIN }), adminWrite: requireSafetyAdmin({ getToken: () => ADMIN }), now: () => NOW }));
  app.use('/s', createAtoSecurityRouter({ getDb: () => db, getRuntime: () => runtime, now: () => NOW }));
  server = app.listen(0);
  base = `http://127.0.0.1:${server.address().port}`;
});
afterAll(() => server.close());
const call = (method, path, { admin = true, reviewer = null, body } = {}) => fetch(base + path, { method, headers: { 'content-type': 'application/json', ...(admin ? { 'x-safety-admin-token': ADMIN } : {}), ...(reviewer ? { 'x-safety-reviewer-token': reviewer } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });

describe('recovery API', () => {
  let caseId;
  it('a mutation without the admin token is 401; with the admin token alone 401 reviewerRequired; unknown reviewer 401', async () => {
    expect((await call('POST', '/r/cases', { admin: false, reviewer: TOK.alice, body: { sellerId: 'SLR-API1' } })).status).toBe(401);
    const alone = await call('POST', '/r/cases', { body: { sellerId: 'SLR-API1' } });
    expect(alone.status).toBe(401);
    expect(await alone.json()).toMatchObject({ reviewerRequired: true });
    expect((await call('POST', '/r/cases', { reviewer: TOK.carol, body: { sellerId: 'SLR-API1' } })).status).toBe(401);
  });

  it('walks the checklist over HTTP; unlock refuses the first reviewer and accepts a second one', async () => {
    const opened = await call('POST', '/r/cases', { reviewer: TOK.alice, body: { sellerId: 'SLR-API1' } });
    expect(opened.status).toBe(201);
    caseId = (await opened.json()).data.caseId;
    for (const step of ['freeze', 'reverify', 'reset']) expect((await call('POST', `/r/cases/${caseId}/${step}`, { reviewer: TOK.alice, body: {} })).status).toBe(200);
    expect((await call('POST', `/r/cases/${caseId}/rollback`, { reviewer: TOK.alice, body: { entryIds: [] } })).status).toBe(200);
    expect((await call('POST', `/r/cases/${caseId}/release`, { reviewer: TOK.alice, body: {} })).status).toBe(200);
    const same = await call('POST', `/r/cases/${caseId}/unlock`, { reviewer: TOK.alice, body: {} });
    expect(same.status).toBe(403);
    expect(await same.json()).toEqual({ success: false, error: 'second_reviewer_required' });
    const ok = await call('POST', `/r/cases/${caseId}/unlock`, { reviewer: TOK.bob, body: {} });
    expect(ok.status).toBe(200);
    expect((await ok.json()).data).toMatchObject({ status: 'RESOLVED', step: 'UNLOCKED', outcome: 'recovered' });
    expect((await call('POST', `/r/cases/${caseId}/freeze`, { reviewer: TOK.bob, body: {} })).status).toBe(409);
  });

  it('admin reads: case detail (identity masked), list, notifications with masked recipients; reads need the admin token', async () => {
    expect((await call('GET', `/r/cases/${caseId}`, { admin: false })).status).toBe(401);
    const d = (await (await call('GET', `/r/cases/${caseId}`)).json()).data;
    expect(d.case).toMatchObject({ caseId, step: 'UNLOCKED', firstReviewer: 'alice', reviewers: ['alice', 'bob'] });
    expect(d.identity).toMatchObject({ email: 's***@example.test', bank: '****4321', state: 'ACTIVE' });
    expect(JSON.stringify(d)).not.toMatch(/slr-api1@|btok_|\+1-555-0123/);
    const list = (await (await call('GET', '/r/cases?status=RESOLVED')).json()).data;
    expect(list.cases.map(c => c.caseId)).toEqual([caseId]);
    const notes = (await (await call('GET', '/r/notifications?sellerId=SLR-API1')).json()).data;
    expect(notes.notifications[0]).toMatchObject({ recipient: 's***@example.test', status: 'SENT', kind: 'account_locked' });
    expect((await call('GET', '/r/cases/not-a-case')).status).toBe(400);
    expect((await call('GET', '/r/cases?status=WHATEVER')).status).toBe(400);
  });

  it('open /status carries whitelisted notification and recovery counters only; /overview has recovery counts and no ids', async () => {
    const s = (await (await fetch(`${base}/s/status`)).json()).data;
    expect(s.notifications).toMatchObject({ enabled: true, sent: 3, failed: 1, lastFailureCode: 'ECONNREFUSED' });
    expect(s.recovery).toMatchObject({ enabled: true, verifier: 'simulated', opened: 1 });
    for (const k of Object.keys(s.notifications)) expect(Object.hasOwn(NOTIFICATION_STATUS_KEYS, k), k).toBe(true);
    for (const k of Object.keys(s.recovery)) expect(Object.hasOwn(RECOVERY_STATUS_KEYS, k), k).toBe(true);
    expect(JSON.stringify(s)).not.toMatch(/leak@|CASE-ATO-LEAK/);
    const o = (await (await fetch(`${base}/s/overview?hours=24`)).json()).data;
    expect(o.recovery).toMatchObject({ open: 0, inReview: 0, resolved: { recovered: 1, false_positive: 0, aborted: 0 }, fundsLostCases: 0 });
    expect(JSON.stringify(o.recovery)).not.toMatch(/SLR-|CASE-/);
  });
});
```

`backend/services/case-queue/__tests__/recovery-cases.test.js`:

```js
// Plan ATO-3 ruling 2: recovery cases move only through the recovery API (generic status/assign answer 409 even with the
// admin token) and lose their recovery data without the token. Notes stay allowed.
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
const TOKEN = 'ato3-case-token';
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
const ID = 'CASE-ATO-0123456789AB';
beforeEach(() => { rows.clear(); rows.set(ID, { caseId: ID, type: 'account_security', checkpoint: 'ATO_RECOVERY', status: 'IN_REVIEW', priority: 'HIGH', sellerId: 'SLR-C1', firstReviewer: 'alice', reviewers: ['alice'], recovery: { step: 'FROZEN', history: [] }, createdAt: '2026-12-13T00:00:00.000Z' }); });
const send = (method, path, body, token) => fetch(base + path, { method, headers: { 'content-type': 'application/json', ...(token ? { 'x-safety-admin-token': token } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });

describe('recovery cases in the case queue', () => {
  it('generic status and assign answer 409 recovery_case_managed even with the admin token; notes are allowed', async () => {
    const r = await send('PATCH', `/${ID}/status`, { status: 'RESOLVED', resolution: 'FALSE_POSITIVE' }, TOKEN);
    expect(r.status).toBe(409);
    expect(await r.json()).toEqual({ success: false, error: 'recovery_case_managed' });
    expect((await send('PATCH', `/${ID}/assign`, { assignee: 'x' }, TOKEN)).status).toBe(409);
    expect(rows.get(ID).status).toBe('IN_REVIEW');
    expect((await send('POST', `/${ID}/notes`, { author: 'alice', text: 'called the owner' }, TOKEN)).status).toBe(200);
  });
  it('without the token the recovery data, reviewers and ids are redacted', async () => {
    const one = (await (await send('GET', `/${ID}`)).json()).data;
    expect(one).toMatchObject({ redacted: true, status: 'IN_REVIEW' });
    for (const k of ['recovery', 'firstReviewer', 'reviewers', 'sellerId']) expect(one[k]).toBeUndefined();
    const full = (await (await send('GET', `/${ID}`, undefined, TOKEN)).json()).data;
    expect(full.recovery.step).toBe('FROZEN');
  });
});
```

In `backend/services/ato/__tests__/boot.test.js`, add a `describe('ATO-3 wiring')`. Build it with the file's existing `base()` options helper, a stub `createIngestion`, `loadNotifications: vi.fn(async () => ({ createSellerNotifier: async () => notifier }))` and `loadRecovery: vi.fn(async () => ({ createRecoveryService: vi.fn(() => recovery) }))`. Assert:
- (a) `[ato] notifications on (smtp 127.0.0.1:1025)` is logged, `runtime.notificationsStatus.enabled` is true, `ingestion.setNotifier` was called with the notifier, and `createAtoPrevention` received `notifier`;
- (b) a `getDb().count('seller_notifications')` throwing `42P01` gives `notificationsStatus.reason === 'migration_024_missing'` while ingestion stays on;
- (c) `ATO_NOTIFICATIONS=false` gives `disabled_by_env`;
- (d) recovery receives `verifier` from `createVerifier` when `ATO_RECOVERY_SIM_VERIFIER` is unset, and `verifier: null` when it is `false`;
- (e) a `loadRecovery` that throws gives `recoveryStatus.reason` starting with `start_failed:`, and ingestion is unaffected;
- (f) `stopAtoServices` calls `notifier.drain` then `notifier.stop`.

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npx vitest run backend/services/ato/__tests__/recovery-api.test.js backend/services/case-queue/__tests__/recovery-cases.test.js backend/services/ato/__tests__/boot.test.js`
Expected: FAIL. `recovery-api.js` is not found, the generic status route answers 200, and the boot test fails on the missing notifications wiring.

- [ ] **Step 3: Implement**

Add to `RecoveryService` (`recovery/service.js`):

```js
  listCases({ sinceIso, status = null, limit = 200 }) { return this.cases.list({ sinceIso, status, limit }); }

  /** Admin detail: the case, the identity (the route masks it), the case's holds (by case, R10c), its notifications and
   *  the ato_lock appeals routed to it (status fields only). A missing 024 / 021 table degrades to []. */
  async detail(caseId) {
    const c = await this._load(caseId);
    const soft = (p) => p.catch((err) => (/does not exist|no such table|42P01/.test(String(err?.message || err?.code)) ? [] : Promise.reject(err)));
    const [identity, holds, notifications, appeals] = await Promise.all([
      this.identities.get(c.sellerId), this.holds.listByCase(c.caseId),
      this.notifications ? soft(this.notifications.listByCase(c.caseId, 200)) : Promise.resolve([]),
      soft(this.getDb().query('safety_appeals', "data->>'sellerId' = ?", [c.sellerId], 200).then(rs => rs.map(r => r.data).filter(a => a?.caseId === c.caseId && a.targetType === 'ato_lock')
        .map(a => ({ appealId: a.appealId, status: a.status, filedAt: a.filedAt, decidedAt: a.decidedAt ?? null, outcome: a.decision?.outcome ?? null }))))
    ]);
    return { c, identity, holds, notifications, appeals };
  }
```

In `createRecoveryService`, default `notifications` to `new NotificationStore({ getDb })` (import from `../notifications/store.js`).

Append to `recovery/views.js`:

```js
import { maskEmail } from '../mask.js';
/** The notification log (admin): masked recipient, kind, status, attempts, codes and ids. Never the body. */
export const notificationView = (n) => ({
  notificationId: n.notificationId, kind: n.kind, recipient: maskEmail(n.recipient), recipientRole: n.recipientRole ?? null, status: n.status,
  attempts: n.attempts ?? 0, lastErrorCode: n.lastErrorCode ?? null, subject: n.subject ?? null, templateVersion: n.templateVersion ?? null,
  caseId: n.caseId ?? null, createdAt: n.createdAt, sentAt: n.sentAt ?? null
});
```

(Merge the import with the existing `maskChangeValue` import: `import { maskChangeValue, maskEmail } from '../mask.js';`.)

`backend/services/ato/recovery-api.js`:

```js
// backend/services/ato/recovery-api.js
/**
 * /api/ato/security/recovery (spec §8, §11; plan ATO-3 rulings 4, 15, 21). Admin-only: reads need the admin read token;
 * every mutation needs the admin token (authorisation) AND a per-reviewer token (identity, phase e requireReviewer). The
 * admin token alone is never a reviewer. Identity values are masked; recipients are masked; no body, no free text. Errors
 * answer with a code only. No WS events. CORS: covered by safety-cors (/api/ato/security/**).
 */
import express from 'express';
import { requireSafetyAdmin, requireSafetyAdminRead } from '../trust-safety/api/admin-auth.js';
import { requireReviewer } from '../trust-safety/api/reviewer-auth.js';
import { RecoveryTransitionError } from '../../agents/core/account-security/recovery-machine.js';
import { RecoveryError } from './recovery/service.js';
import { recoveryCaseView, recoveryListView, candidateGroupsView, notificationView } from './recovery/views.js';
import { holdView } from './api.js';
import { maskIdentity } from './mask.js';
import { isMissingAtoTable } from './tables.js';
import { SELLER_ID_RE, errorCode } from './constants.js';
import { ATO_CASE_ID_RE } from './payout-holds.js';
import { NotificationStore } from './notifications/store.js';

const STATUSES = ['OPEN', 'IN_REVIEW', 'RESOLVED'];
const STEPS = ['freeze', 'reverify', 'reset', 'rollback', 'release', 'unlock', 'close'];
const intQ = (v, dflt, min, max) => { if (v === undefined) return dflt; const n = typeof v === 'string' && /^\d{1,6}$/.test(v) ? Number(v) : NaN; return n >= min && n <= max ? n : null; };

export function createAtoRecoveryRouter({ getRecovery, getReviewerStore, adminRead = requireSafetyAdminRead(), adminWrite = requireSafetyAdmin(), now = Date.now }) {
  const router = express.Router();
  const write = [adminWrite, requireReviewer({ getStore: getReviewerStore })];   // ruling 4: authorisation AND identity
  const svc = (res) => {
    const s = getRecovery?.() ?? null;
    if (!s) res.status(503).json({ success: false, error: 'recovery_unavailable' });
    return s;
  };
  const fail = (res, err) => {
    if (err instanceof RecoveryError || err instanceof RecoveryTransitionError) return res.status(err.status).json({ success: false, error: err.code, ...(err.status === 401 ? { reviewerRequired: true } : {}) });
    if (isMissingAtoTable(err)) return res.status(503).json({ success: false, error: 'ATO tables missing: apply migrations 022-024', migrationRequired: true });
    return res.status(500).json({ success: false, error: `ato_recovery_error:${errorCode(err).replace(/[^A-Za-z0-9_:.-]/g, '_')}` });
  };
  const bad = (res, msg) => res.status(400).json({ success: false, error: msg });
  const caseIdOf = (req, res) => (ATO_CASE_ID_RE.test(req.params.caseId) ? req.params.caseId : (bad(res, 'invalid caseId'), null));

  router.get('/cases', adminRead, async (req, res) => {
    const s = svc(res); if (!s) return;
    const status = req.query.status === undefined ? null : (STATUSES.includes(req.query.status) ? req.query.status : undefined);
    const hours = intQ(req.query.hours, 720, 1, 720);
    const limit = intQ(req.query.limit, 100, 1, 200);
    if (status === undefined || hours === null || limit === null) return bad(res, 'invalid query: status OPEN|IN_REVIEW|RESOLVED, hours 1..720, limit 1..200');
    try {
      const cases = await s.listCases({ sinceIso: new Date(now() - hours * 3600e3).toISOString(), status, limit });
      res.json({ success: true, data: { hours, cases: cases.map(recoveryListView) } });
    } catch (err) { fail(res, err); }
  });

  router.get('/cases/:caseId', adminRead, async (req, res) => {
    const s = svc(res); if (!s) return;
    const caseId = caseIdOf(req, res); if (!caseId) return;
    try {
      const { c, identity, holds, notifications, appeals } = await s.detail(caseId);
      res.json({ success: true, data: { case: recoveryCaseView(c), identity: maskIdentity(identity), holds: holds.map(holdView), notifications: notifications.map(notificationView), appeals } });
    } catch (err) { fail(res, err); }
  });

  router.get('/cases/:caseId/rollback-candidates', adminRead, async (req, res) => {
    const s = svc(res); if (!s) return;
    const caseId = caseIdOf(req, res); if (!caseId) return;
    try { res.json({ success: true, data: { groups: candidateGroupsView(await s.rollbackCandidates(caseId)) } }); } catch (err) { fail(res, err); }
  });

  router.get('/notifications', adminRead, async (req, res) => {
    const s = svc(res); if (!s) return;
    const { sellerId, caseId } = req.query;
    const hours = intQ(req.query.hours, 168, 1, 720);
    const limit = intQ(req.query.limit, 100, 1, 500);
    if (hours === null || limit === null || (sellerId !== undefined && !SELLER_ID_RE.test(String(sellerId))) || (caseId !== undefined && !ATO_CASE_ID_RE.test(String(caseId)))) return bad(res, 'invalid query: sellerId, caseId, hours 1..720, limit 1..500');
    try {
      const store = s.notifications ?? new NotificationStore({ getDb: s.getDb });
      const sinceIso = new Date(now() - hours * 3600e3).toISOString();
      const rows = caseId ? await store.listByCase(caseId, limit) : sellerId ? await store.listBySeller(sellerId, { sinceIso, limit }) : await store.listSince(sinceIso, limit);
      res.json({ success: true, data: { hours, notifications: rows.map(notificationView) } });
    } catch (err) { fail(res, err); }
  });

  router.post('/cases', ...write, async (req, res) => {
    const s = svc(res); if (!s) return;
    const b = req.body || {};
    try {
      const c = await s.open({ sellerId: b.sellerId, windowStart: b.windowStart ?? null, sourceCaseId: b.sourceCaseId ?? null, sourceAppealId: b.sourceAppealId ?? null }, req.reviewer);
      res.status(201).json({ success: true, data: recoveryCaseView(c) });
    } catch (err) { fail(res, err); }
  });

  for (const step of STEPS) {
    router.post(`/cases/:caseId/${step}`, ...write, async (req, res) => {
      const s = svc(res); if (!s) return;
      const caseId = caseIdOf(req, res); if (!caseId) return;
      const b = req.body || {};
      try {
        const c = step === 'reverify' ? await s.reverify(caseId, req.reviewer, { claimantDevice: b.claimantDevice ?? null, attestation: b.attestation ?? null })
          : step === 'rollback' ? await s.rollback(caseId, req.reviewer, { entryIds: b.entryIds })
          : step === 'close' ? await s.close(caseId, req.reviewer, { outcome: b.outcome, reasonCode: b.reasonCode })
          : await s[step](caseId, req.reviewer);
        res.json({ success: true, data: recoveryCaseView(c) });
      } catch (err) { fail(res, err); }
    });
  }
  return router;
}
```

`backend/services/ato/overview.js`: append

```js
/** Open /overview recovery aggregates (plan ATO-3 ruling 21): counts only, never ids. */
export function summarizeRecovery(cases, { truncated = false } = {}) {
  const out = { open: 0, inReview: 0, resolved: { recovered: 0, false_positive: 0, aborted: 0 }, fundsLostCases: 0, fundsLostUsd: 0, truncated };
  for (const c of cases) {
    if (c.status === 'OPEN') out.open++;
    else if (c.status === 'IN_REVIEW') out.inReview++;
    else if (Object.hasOwn(out.resolved, c.recovery?.outcome)) out.resolved[c.recovery.outcome]++;
    if (c.recovery?.fundsLost) { out.fundsLostCases++; out.fundsLostUsd += c.recovery.fundsLost.amountUsd || 0; }
  }
  out.fundsLostUsd = Math.round(out.fundsLostUsd * 100) / 100;
  return out;
}
```

`backend/services/ato/api.js`:
- Import `summarizeRecovery` (with the other overview imports) and `RecoveryCaseStore` from `./recovery/case-store.js`.
- After `PREVENTION_STATUS_KEYS` add:

```js
export const NOTIFICATION_STATUS_KEYS = Object.freeze({
  ...COMMON_KEYS, requested: 'count', sent: 'count', failed: 'count', rejected: 'count', skipped: 'count', persistFailed: 'count', lastFailureCode: 'code',
  queued: 'count', inFlight: 'count', waitingRetry: 'count', retried: 'count', dropped: 'count', duplicates: 'count', timeouts: 'count'
});
export const RECOVERY_STATUS_KEYS = Object.freeze({
  ...COMMON_KEYS, verifier: 'code', opened: 'count', transitions: 'count', failed: 'count', auditFailed: 'count', notifyFailed: 'count',
  labelsWritten: 'count', labelsFailed: 'count', fundsLostCases: 'count', lastFailureCode: 'code'
});
```

- In `/status`, after the prevention spread, add:

```js
      ...(rt && 'notificationsStatus' in rt ? { notifications: componentStatus(rt.notificationsStatus, rt.notifier, NOTIFICATION_STATUS_KEYS) } : {}),
      ...(rt && 'recoveryStatus' in rt ? { recovery: componentStatus(rt.recoveryStatus, rt.recovery, RECOVERY_STATUS_KEYS) } : {})
```

  `componentStatus` merges `live.status()` over the base. `RecoveryService.status()` (Task 8) already reports `verifier: this.verifier.kind` (`simulated` for the injected verifier) or `none`, so the merged value matches the boot base.
- Add the overview recovery aggregate inside the cached load. Next to `overviewPrevention`:

```js
  /** Open overview recovery counts (ruling 21): degrades to null on any error, never a 500. */
  const overviewRecovery = async (since) => {
    try {
      const cases = await new RecoveryCaseStore({ getDb }).list({ sinceIso: since, limit: 5000 });
      return { recovery: summarizeRecovery(cases, { truncated: cases.length >= 5000 }) };
    } catch {
      return { recovery: null };
    }
  };
```

  In the `/overview` load, use `const [{ events, truncated }, prevention, recovery] = await Promise.all([…, overviewPrevention(since), overviewRecovery(since)]);` and return `{ hours, since, ...summarizeEvents(events, { truncated }), ...prevention, ...recovery }`. If an existing overview test pins the exact `data` key set, add `recovery`.

`backend/services/ato/boot.js`:
- Extend the header comment with the ATO-3 attach order: ingestion → notifications → prevention (with the notifier) → recovery (with the notifier, the injected verifier, the live safety audit and label store) → scheduler. Each is failure-isolated with a code-only reason.
- Add `const loadNotificationsModule = () => import('./notifications/notifier.js');` and `const loadRecoveryModule = () => import('./recovery/service.js');`.
- `start(...)` gains `createVerifier = null, loadNotifications = loadNotificationsModule, loadRecovery = loadRecoveryModule`.
- The runtime literal gains `notifier: null, notificationsStatus: { enabled: false, reason: 'not_started' }, recovery: null, recoveryStatus: { enabled: false, reason: 'not_started' }`.
- After the ingestion log line: `await attachNotifications(runtime, { env, getDb, loadNotifications, log });`. Then the existing `attachPrevention` call, with `notifier: runtime.notifier` passed into `mod.createAtoPrevention({ …, notifier: runtime.notifier })`. Then `await attachRecovery(runtime, { env, getDb, getSafetyRuntime, createVerifier, loadRecovery, log });`, then `startScheduler`.
- Add:

```js
/** Plan ATO-3 (R7): seller notifications need migration 024; SMTP from env (Mailpit 127.0.0.1:1025 by default). Failure
 *  leaves them OFF with a code-only reason; ingestion, prevention and recovery continue (recovery steps then send nothing). */
async function attachNotifications(runtime, { env, getDb, loadNotifications, log }) {
  const off = (reason) => { runtime.notifier = null; runtime.notificationsStatus = { enabled: false, reason }; log(`[ato] notifications OFF: ${reason}`); };
  if (String(env.ATO_NOTIFICATIONS ?? 'true').toLowerCase() === 'false') return off('disabled_by_env');
  try { await getDb().count('seller_notifications'); } catch (err) { return off(isMissingAtoTable(err) ? 'migration_024_missing' : `db_probe_failed:${errorCode(err)}`); }
  try {
    const mod = await loadNotifications();
    const notifier = await mod.createSellerNotifier({ getDb, env, log });
    runtime.notifier = notifier;
    runtime.notificationsStatus = { enabled: true, reason: null };
    runtime.ingestion?.setNotifier?.(notifier);
    log(`[ato] notifications on (smtp ${notifier.smtp?.host ?? '?'}:${notifier.smtp?.port ?? '?'})`);
  } catch (err) {
    off(`start_failed:${errorCode(err)}`);
  }
}

/** Plan ATO-3: analyst recovery. Needs migrations 022 + 023 (identities, holds). The simulated verifier comes from the
 *  gateway (createVerifier; boot never imports the simulator: label wall) unless ATO_RECOVERY_SIM_VERIFIER=false. */
async function attachRecovery(runtime, { env, getDb, getSafetyRuntime, createVerifier, loadRecovery, log }) {
  const off = (reason) => { runtime.recovery = null; runtime.recoveryStatus = { enabled: false, reason }; log(`[ato] recovery OFF: ${reason}`); };
  if (String(env.ATO_RECOVERY ?? 'true').toLowerCase() === 'false') return off('disabled_by_env');
  try { await getDb().count('seller_identities'); await getDb().count('ato_payout_holds'); } catch (err) { return off(isMissingAtoTable(err) ? 'migration_missing' : `db_probe_failed:${errorCode(err)}`); }
  try {
    const mod = await loadRecovery();
    let verifier = null;
    if (String(env.ATO_RECOVERY_SIM_VERIFIER ?? 'true').toLowerCase() !== 'false' && typeof createVerifier === 'function') {
      try { verifier = createVerifier({ getDb }); } catch (err) { log(`[ato] recovery verifier OFF: ${errorCode(err)}`); }
    }
    const safety = () => { try { return (typeof getSafetyRuntime === 'function' ? getSafetyRuntime() : null) ?? null; } catch { return null; } };
    runtime.recovery = mod.createRecoveryService({ getDb, notifier: runtime.notifier, verifier, getAudit: () => safety()?.audit ?? null, getLabelStore: () => safety()?.labelStore ?? null, log });
    runtime.recoveryStatus = { enabled: true, reason: null, verifier: verifier ? 'simulated' : 'none' };
    log(`[ato] recovery on (verifier: ${verifier ? 'simulated identities only' : 'none, analyst attestation'})`);
  } catch (err) {
    off(`start_failed:${errorCode(err)}`);
  }
}
```

- `stopAtoServices`: after the prevention block, add:

```js
    const notifier = runtime.notifier;
    if (notifier) {
      runtime.notifier = null;
      runtime.notificationsStatus = { enabled: false, reason: 'stopped' };
      const left = Math.max(0, deadline - Date.now());
      await Promise.race([Promise.resolve().then(() => notifier.drain({ timeoutMs: left })), timeout]);
      try { notifier.stop(); } catch { /* best effort */ }
    }
```

  Note that `stopAtoServices` currently returns `'idle'` early when ingestion is null. Move the notifier block into a `finally`-style helper that also runs on that path, so recovery-only runtimes (ingestion off) still drain.

`backend/gateway/server.js`:
- Imports: `import { createAtoRecoveryRouter } from '../services/ato/recovery-api.js';` and `import { createSimulatedIdentityVerifier } from '../services/ato/simulator/identity-verifier.js';   // injected: boot and recovery must not reach ground truth (label wall)`.
- **Before** the `/api/ato/security` mount (line 938):

```js
// ATO-3 recovery API (admin token + per-reviewer token on every mutation; masked admin reads).
app.use('/api/ato/security/recovery', createAtoRecoveryRouter({ getRecovery: () => getAtoRuntime()?.recovery ?? null, getReviewerStore: () => governanceFor(getSafetyRuntime())?.reviewers ?? null }));
```

- Add to the `startAtoServices({...})` call: `createVerifier: ({ getDb }) => createSimulatedIdentityVerifier({ getDb, seed: Number(process.env.ATO_SIMULATOR_WORLD_SEED) || 0 })`.
- Update the comment above it to mention notifications and recovery.

`backend/services/case-queue/index.js`:
- `import { RECOVERY_CHECKPOINT } from '../ato/constants.js';`
- Change `ACCOUNT_SECURITY_FIELDS` to `['sellerId', 'entityId', 'actionId', 'reasonCodes', 'reasoning', 'recovery', 'firstReviewer', 'reviewers', 'resolution', 'sourceCaseId', 'sourceAppealId']`, with the comment `// ATO-3: recovery cases also lose their checklist data and reviewer ids without the token`.
- Add `const isRecoveryCase = (c) => isSafetyCase(c) && c.checkpoint === RECOVERY_CHECKPOINT;`.
- In `PATCH /:caseId/status` and `PATCH /:caseId/assign`, directly after `if (denyUnlessAdmin(record, req, res)) return;`, add:

```js
    // Plan ATO-3 ruling 2: a recovery case moves only through the recovery API (guarded checklist, second reviewer).
    if (isRecoveryCase(record.data)) return res.status(409).json({ success: false, error: 'recovery_case_managed' });
```

`label-wall.test.js`: add `'services/ato/recovery-api.js'` to `DETECTION_ENTRIES`.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npx vitest run backend/services/ato backend/services/case-queue backend/gateway/__tests__/safety-cors.test.js`
Expected: PASS. Then check that the gateway module graph loads without starting the server:
`node -e "import('./backend/services/ato/boot.js').then(() => import('./backend/services/ato/recovery-api.js')).then(() => console.log('ok'))"` prints `ok`.

- [ ] **Step 5: Commit**

```bash
git add backend/services/ato/recovery-api.js backend/services/ato/recovery/service.js backend/services/ato/recovery/views.js backend/services/ato/api.js backend/services/ato/overview.js backend/services/ato/boot.js backend/gateway/server.js backend/services/case-queue/index.js backend/services/ato/__tests__/recovery-api.test.js backend/services/ato/__tests__/boot.test.js backend/services/ato/__tests__/label-wall.test.js backend/services/case-queue/__tests__/recovery-cases.test.js
git commit -m "feat(ato): recovery API (admin + per-reviewer token), boot wiring for notifications and recovery with the injected verifier, case-queue guard, open counters

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 12: Phase e appeals gain the `ato_lock` target (routed to the recovery or lock case; case reviewers cannot decide)

**Files:**
- Create: `backend/services/trust-safety/__tests__/appeal-ato-lock.test.js`
- Modify: `backend/services/trust-safety/appeals/appeal-targets.js`, `backend/services/trust-safety/appeals/appeal-service.js`

**Interfaces:**
- Consumes:
  - `ACCOUNT_SECURITY_CASE_TYPE`, `RECOVERY_CHECKPOINT` (constants);
  - `ATO_POLICY_IDS.LOCK`, `ATO_ACTION_CHECKPOINT` (`policies/ato-pack.js`);
  - `ATO_CASE_ID_RE` (`payout-holds.js`);
  - `RecoveryCaseStore` (Task 8).
- Produces:
  - `TARGET_TYPES` includes `'ato_lock'`.
  - `resolveTarget` for `ato_lock` returns `{ targetType, targetId, sellerId, verdictId: null, policyId: 'TS-ATO-LOCK', checkpoint: 'account_action', enforcement, caseId }`.
  - `priorReviewers({ ..., extraCaseIds })` includes the `account_security` cases' reviewers.
  - An overturned `ato_lock` decision carries a `human_route` `nextStep`.

- [ ] **Step 1: Write the failing test** — `backend/services/trust-safety/__tests__/appeal-ato-lock.test.js`:

```js
// Plan ATO-3 ruling 18 / R6: sellers appeal an ATO lock (a recovery freeze or a lock case). The appeal routes to the open
// recovery case (else the lock case); anyone who worked that case cannot decide it; overturning never unlocks by itself.
import { describe, it, expect, beforeEach } from 'vitest';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';
import { LabelStore } from '../../../agents/core/safety/label-store.js';
import { AppealService } from '../appeals/appeal-service.js';
import { TARGET_TYPES } from '../appeals/appeal-targets.js';

const REC = 'CASE-ATO-AAAAAAAAAAAA';
const LOCK = 'CASE-ATO-BBBBBBBBBBBB';
let db, svc;
const TEXT = 'This was me travelling, please restore my account.';
beforeEach(async () => {
  db = fakeQueryDb();
  await db.insert('seller_identities', 'seller_id', 'SLR-AP1', { sellerId: 'SLR-AP1', state: 'RECOVERING' });
  await db.insert('cases', 'case_id', REC, { caseId: REC, type: 'account_security', checkpoint: 'ATO_RECOVERY', status: 'IN_REVIEW', sellerId: 'SLR-AP1', firstReviewer: 'alice', reviewers: ['alice', 'dave'], createdAt: '2026-12-13T00:00:00.000Z' });
  await db.insert('cases', 'case_id', LOCK, { caseId: LOCK, type: 'account_security', checkpoint: 'ATO_ACTION', status: 'OPEN', sellerId: 'SLR-AP1', recommendedAction: 'LOCK', createdAt: '2026-12-12T00:00:00.000Z' });
  let n = 0;
  svc = new AppealService({ getDb: () => db, labelStore: new LabelStore({ getDb: () => db }), getVerdict: async () => null, clock: () => Date.parse('2026-12-13T12:00:00.000Z'), idFn: () => `APL-${String(++n).padStart(12, '0')}` });
});

describe('ato_lock appeals', () => {
  it('is a target type; a lock case routes to the seller\'s open recovery case', async () => {
    expect(TARGET_TYPES).toContain('ato_lock');
    const a = await svc.file({ sellerId: 'SLR-AP1', targetType: 'ato_lock', targetId: LOCK, text: TEXT });
    expect(a).toMatchObject({ targetType: 'ato_lock', targetId: LOCK, caseId: REC, policyId: 'TS-ATO-LOCK', checkpoint: 'account_action', enforcement: 'lock_recommended', priorReviewersAtFiling: ['alice', 'dave'] });
  });

  it('refuses another seller, a resolved case and an account no longer frozen', async () => {
    await expect(svc.file({ sellerId: 'SLR-OTHER', targetType: 'ato_lock', targetId: REC, text: TEXT })).rejects.toMatchObject({ code: 'not_your_content', status: 403 });
    await db.update('seller_identities', 'seller_id', 'SLR-AP1', { sellerId: 'SLR-AP1', state: 'ACTIVE' });
    await expect(svc.file({ sellerId: 'SLR-AP1', targetType: 'ato_lock', targetId: REC, text: TEXT })).rejects.toMatchObject({ code: 'not_enforced', status: 409 });
    await expect(svc.file({ sellerId: 'SLR-AP1', targetType: 'ato_lock', targetId: 'CASE-1234', text: TEXT })).rejects.toMatchObject({ code: 'unsupported_target' });
  });

  it('a reviewer of the routed case cannot decide; another can; overturning labels (source appeal) and never unlocks', async () => {
    const a = await svc.file({ sellerId: 'SLR-AP1', targetType: 'ato_lock', targetId: REC, text: TEXT });
    await expect(svc.decide(a.appealId, { reviewer: { reviewerId: 'dave', active: true }, outcome: 'overturned' })).rejects.toMatchObject({ code: 'second_reviewer_required' });
    const d = await svc.decide(a.appealId, { reviewer: { reviewerId: 'erin', active: true }, outcome: 'overturned' });
    expect(d.decision).toMatchObject({ outcome: 'overturned', reviewerId: 'erin', nextStep: { kind: 'human_route' } });
    const [label] = [...db.tables.get('safety_labels').values()].map(r => r.data);
    expect(label).toMatchObject({ policyId: 'TS-ATO-LOCK', label: 'benign', source: 'appeal', caseId: REC, reviewer: 'erin' });
    expect(db.tables.get('seller_identities').get('SLR-AP1').data.state).toBe('RECOVERING');
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `npx vitest run backend/services/trust-safety/__tests__/appeal-ato-lock.test.js`
Expected: FAIL (`ato_lock` is not a target type).

- [ ] **Step 3: Implement**

`backend/services/trust-safety/appeals/appeal-targets.js`:

```js
import { ACCOUNT_SECURITY_CASE_TYPE, RECOVERY_CHECKPOINT } from '../../ato/constants.js';
import { ATO_POLICY_IDS, ATO_ACTION_CHECKPOINT } from '../../ato/policies/ato-pack.js';
import { ATO_CASE_ID_RE } from '../../ato/payout-holds.js';
import { RecoveryCaseStore } from '../../ato/recovery/case-store.js';
```

Set `export const TARGET_TYPES = Object.freeze(['message', 'listing', 'seller_image', 'ato_lock']);`. Update the header comment: ATO-3 adds `ato_lock`, a seller's lock (recovery freeze or lock case) on their own account. In `resolveTarget`, after the `TARGET_TYPES` check, add `if (targetType === 'ato_lock') return resolveAtoLock(getDb, { targetId, sellerId });`, and add:

```js
/** Plan ATO-3 ruling 18: an ATO lock on the seller's own account that is still enforcing: a recovery case while the
 *  identity is RECOVERING, or an unresolved lock case. The appeal is routed to the seller's open recovery case (else the
 *  target case); deciding it never unlocks anything (lock and unlock are analyst-only). */
async function resolveAtoLock(getDb, { targetId, sellerId }) {
  if (!ATO_CASE_ID_RE.test(String(targetId))) return no(400, 'unsupported_target');
  const c = data(await getDb().getById('cases', 'case_id', targetId));
  if (!c || c.type !== ACCOUNT_SECURITY_CASE_TYPE) return no(404, 'target_not_found');
  if (c.sellerId !== sellerId) return no(403, 'not_your_content');
  const identity = data(await getDb().getById('seller_identities', 'seller_id', sellerId));
  const isRecovery = c.checkpoint === RECOVERY_CHECKPOINT;
  const enforcing = c.status !== 'RESOLVED' && (isRecovery ? identity?.state === 'RECOVERING' : c.recommendedAction === 'LOCK');
  if (!enforcing) return no(409, 'not_enforced');
  const routed = isRecovery ? c : await new RecoveryCaseStore({ getDb }).openForSeller(sellerId);
  return yes({ targetType: 'ato_lock', targetId, sellerId, verdictId: null, policyId: ATO_POLICY_IDS.LOCK, checkpoint: ATO_ACTION_CHECKPOINT, enforcement: isRecovery ? 'account_recovering' : 'lock_recommended', caseId: routed?.caseId ?? c.caseId });
}
```

`backend/services/trust-safety/appeals/appeal-service.js`:
- `import { ACCOUNT_SECURITY_CASE_TYPE } from '../../ato/constants.js';`
- `priorReviewers({ verdictId, targetId, targetKey = null, extraCaseIds = [] })`: before the final `return`, add:

```js
    // ATO-3 (ruling 18): an ato_lock appeal's routed recovery case and lock case — everyone who worked them is a prior reviewer.
    let accountCaseId = null;
    for (const id of [...new Set(extraCaseIds.filter(Boolean))]) {
      const ec = data(await this.getDb().getById('cases', 'case_id', id));
      if (ec?.type !== ACCOUNT_SECURITY_CASE_TYPE) continue;
      accountCaseId = accountCaseId ?? ec.caseId;
      for (const r of [ec.firstReviewer, ec.resolution?.reviewer, ...(Array.isArray(ec.reviewers) ? ec.reviewers : [])]) if (r) set.add(normalizeReviewer(r));
    }
```

  and return `caseId: cases[0]?.caseId ?? accountCaseId ?? null`.
- `_file`: call `this.priorReviewers({ verdictId: resolved.target.verdictId, targetId, targetKey, extraCaseIds: targetType === 'ato_lock' ? [resolved.target.caseId, targetId] : [] })`. The appeal keeps `caseId: prior.caseId` (for `ato_lock` that is the routed case, because the routed id comes first).
- `_decide`: pass `extraCaseIds: appeal.targetType === 'ato_lock' ? [appeal.caseId, appeal.targetId] : []` to `priorReviewers`. Add the next step:

```js
    if (appeal.targetType === 'ato_lock' && outcome === 'overturned') nextStep = { kind: 'human_route', route: 'POST /api/ato/security/recovery/cases/:caseId/close (false_positive) or /unlock', caseId: appeal.caseId ?? null, caveat: 'lock, rollback and unlock are analyst-only: nothing is unlocked automatically' };
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npx vitest run backend/services/trust-safety/__tests__/appeal-ato-lock.test.js backend/services/trust-safety/__tests__/appeal-service.test.js backend/services/trust-safety/__tests__/api-appeals.test.js`
Expected: PASS. Existing appeals behave exactly as before, because `extraCaseIds` is empty for them.

- [ ] **Step 5: Commit**

```bash
git add backend/services/trust-safety/appeals/appeal-targets.js backend/services/trust-safety/appeals/appeal-service.js backend/services/trust-safety/__tests__/appeal-ato-lock.test.js
git commit -m "feat(trust-safety): ato_lock appeals target (routed to the recovery or lock case; case reviewers cannot decide; never unlocks automatically)

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 13: ATO-2 carry-overs — `/evaluate` maps agent `REVIEW` to a pending review with a case; the invalid `ato` knowledge write is removed

**Files:**
- Create: `backend/agents/specialized/__tests__/ato-kb-write.test.js`
- Modify: `backend/services/business/seller-ato/index.js` (lines ~136-161), `backend/agents/specialized/ato-detection-agent.js` (lines ~489-497), `backend/services/business/__tests__/seller-ato-router.test.js`

**Interfaces:**
- Consumes: nothing new.
- Produces:
  - `/evaluate` agent `REVIEW` → `ato_events.outcome = 'PENDING_REVIEW'`, risk event `ATO_REVIEW`, and a case `{ checkpoint: 'ATO_DETECTION', decision: 'REVIEW' }`.
  - `ALLOW`, `CHALLENGE` and `BLOCK` and the missing-decision fallback are unchanged.
  - `ATODetectionAgent.observe` writes no `ato` knowledge.

- [ ] **Step 1: Write the failing tests**

Append to `backend/services/business/__tests__/seller-ato-router.test.js`:

```js
describe('POST /evaluate REVIEW mapping (plan ATO-3 R10a)', () => {
  it('agent REVIEW -> PENDING_REVIEW, ATO_REVIEW risk event and a review case; BLOCK unchanged', async () => {
    table('sellers').set('SLR-RV', { sellerId: 'SLR-RV' });
    state.agentResult = { result: { recommendation: { action: 'REVIEW', reason: 'needs a human' }, overallRisk: { score: 55 } } };
    const r = await fetch(`${base}/evaluate`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sellerId: 'SLR-RV', eventType: 'LOGIN_ATTEMPT' }) });
    expect(r.status).toBe(202);
    const { eventId } = await r.json();
    await flush();
    expect(table('ato_events').get(eventId)).toMatchObject({ outcome: 'PENDING_REVIEW', riskAssessment: expect.objectContaining({ decision: 'REVIEW' }) });
    expect(state.emitted.at(-1)).toMatchObject({ eventType: 'ATO_REVIEW' });
    expect([...table('cases').values()]).toEqual([expect.objectContaining({ checkpoint: 'ATO_DETECTION', decision: 'REVIEW', entityId: eventId, status: 'OPEN' })]);
    state.agentResult = { result: { recommendation: { action: 'BLOCK' }, overallRisk: { score: 90 } } };
    const r2 = await fetch(`${base}/evaluate`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sellerId: 'SLR-RV', eventType: 'LOGIN_ATTEMPT' }) });
    const { eventId: e2 } = await r2.json();
    await flush();
    expect(table('ato_events').get(e2).outcome).toBe('BLOCKED');
  });
});
```

`backend/agents/specialized/__tests__/ato-kb-write.test.js`:

```js
// Plan ATO-3 R10b: the /evaluate path wrote knowledge to the invalid namespace 'ato' (it always threw: an unhandled
// rejection, nothing stored). The write is removed: no 'ato' write, no unhandled rejection; the KB stays byte-identical.
import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'fs';

vi.mock('../../../gateway/websocket/event-bus.js', () => ({ getEventBus: () => ({ publish: () => {}, subscribe: () => {} }) }));
vi.mock('../../../shared/common/database.js', async (importOriginal) => ({ ...(await importOriginal()), db_ops: { getAll: async () => [], getById: async () => null, query: async () => [], insert: async () => ({}), update: async () => ({}), count: async () => 0 } }));
const kb = { addKnowledge: vi.fn(async (ns) => { if (ns === 'ato') throw new Error('Invalid namespace: "ato"'); return []; }), searchKnowledge: vi.fn(async () => []) };
vi.mock('../../core/knowledge-base.js', () => ({ getKnowledgeBase: () => kb, default: {} }));
vi.mock('../../core/vector-backend.js', () => ({ vectorIngest: vi.fn(async () => {}), vectorSearch: vi.fn(async () => []) }));
vi.mock('../../core/self-correction.js', () => ({ createSelfCorrection: () => ({ logPrediction: () => {}, getAccuracy: () => ({}) }), default: {} }));
const { ATODetectionAgent } = await import('../ato-detection-agent.js');

describe('ATO agent knowledge write (R10b)', () => {
  it('observe on the /evaluate path never writes the invalid ato namespace and raises no unhandled rejection', async () => {
    const rejections = [];
    const onRej = (e) => rejections.push(e);
    process.on('unhandledRejection', onRej);
    try {
      const agent = new ATODetectionAgent();
      agent.knowledgeBase = kb;
      agent.generateDecision = async () => ({ action: 'ALLOW', confidence: 0.9, reason: 'ok' });
      await agent.observe([], { input: { type: 'ato_detection', sellerId: 'SLR-KB1' } });
      await new Promise(r => setTimeout(r, 20));
      expect(kb.addKnowledge.mock.calls.filter(([ns]) => ns === 'ato')).toEqual([]);
      expect(rejections).toEqual([]);
    } finally {
      process.off('unhandledRejection', onRej);
    }
  });
  it('the source no longer contains the ato namespace write', () => {
    expect(readFileSync(new URL('../ato-detection-agent.js', import.meta.url), 'utf8')).not.toMatch(/addKnowledge\(\s*'ato'/);
  });
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npx vitest run backend/services/business/__tests__/seller-ato-router.test.js backend/agents/specialized/__tests__/ato-kb-write.test.js`
Expected: FAIL. The outcome is `BLOCKED` with no case, and the `addKnowledge('ato'…)` call is still present.

- [ ] **Step 3: Implement**

`backend/services/business/seller-ato/index.js`, inside `.then(async agentResult => { … })`:

```js
        let outcome;
        if (decision === 'ALLOW') outcome = 'ALLOWED';
        else if (decision === 'CHALLENGE') outcome = 'CHALLENGED';
        else if (decision === 'REVIEW') outcome = 'PENDING_REVIEW';   // plan ATO-3 R10a: the agent contract's human-review decision
        else outcome = 'BLOCKED';
```

- The risk event type becomes `decision === 'ALLOW' ? 'ATO_ALLOWED' : decision === 'CHALLENGE' ? 'ATO_CHALLENGED' : decision === 'REVIEW' ? 'ATO_REVIEW' : 'ATO_BLOCKED'`.
- The case condition becomes `if (decision === 'BLOCK' || decision === 'CHALLENGE' || decision === 'REVIEW') {`.
- Leave `const decision = rec?.action || 'BLOCK';` as it is.

`backend/agents/specialized/ato-detection-agent.js`: delete the whole block

```js
    // Final fix I2: a grey-zone review writes no shared knowledge (the 'ato' namespace included)
    if (context.input?.type !== GREY_REVIEW_TYPE && !inPrivateScope()) {
      this.knowledgeBase.addKnowledge('ato', [{ … }]);
    }
```

and put this comment in its place: `// ATO-3 R10b: the former knowledge write here targeted the invalid namespace 'ato' (it always threw and stored nothing); removed. The base agent's writeBackKnowledge (overridden above for grey reviews) is the only knowledge path.` If `inPrivateScope` or `GREY_REVIEW_TYPE` becomes unused in the file, keep the import only if another reference remains (grep before deleting).

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npx vitest run backend/services/business/__tests__/seller-ato-router.test.js backend/agents/specialized/__tests__ backend/evaluation/safety/benchmarks/__tests__/marketdojo-sandbox.test.js`
Expected: PASS. The grey-review privacy test still passes: no KB write in scope or out.

- [ ] **Step 5: Commit**

```bash
git add backend/services/business/seller-ato/index.js backend/agents/specialized/ato-detection-agent.js backend/services/business/__tests__/seller-ato-router.test.js backend/agents/specialized/__tests__/ato-kb-write.test.js
git commit -m "fix(ato): /evaluate maps agent REVIEW to a pending review with a case; remove the invalid 'ato' knowledge write (unhandled rejection)

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 14: Mailpit as the 13th Docker service (compose file only), `.env.example`, the Mailpit API client, cleanup of a run's messages

**Files:**
- Create: `backend/services/ato/notifications/mailpit.js`, `backend/services/ato/__tests__/mailpit.test.js`, `backend/services/ato/__tests__/compose-mailpit.test.js`
- Modify: `docker-compose.yml` (add the `mailpit` block before `volumes:`), `.env.example`, `backend/services/ato/simulator/cleanup.js` (`mailbox` option), `backend/services/ato/simulator/cli.js` (`--cleanup` passes a Mailpit client), `backend/services/ato/__tests__/label-wall.test.js` (add `services/ato/notifications/mailpit.js`)

**Interfaces:**
- Consumes: `runTagFor(runId)` (Task 4), `errorCode`, `NotificationStore` row shape.
- Produces:
  - `createMailpitClient({ baseUrl, fetchImpl, timeoutMs }) -> { search(query, limit), searchRun(runId), getMessage(id), deleteIds(ids), deleteRun(runId, { recipients }) }`.
  - `deleteRun` never throws and returns `{ deleted, error }`. The client refuses non-loopback hosts (`mailpit_not_loopback`).
  - `cleanupRun({ getDb, runId, mailbox = null })` adds `mailpit: { deleted, error }` to its result when a mailbox is given.

The controller pins the exact image tag from Task 0 in this task's brief. `axllent/mailpit:v1.27.10` is the placeholder (ruling 23).

- [ ] **Step 1: Write the failing tests**

`backend/services/ato/__tests__/compose-mailpit.test.js`:

```js
// R7: Mailpit is the only Docker change: a pinned tag, SMTP 1025 and UI 8025 bound to 127.0.0.1, a healthcheck.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';

const yml = readFileSync(new URL('../../../../docker-compose.yml', import.meta.url), 'utf8');
const services = () => [...yml.slice(yml.indexOf('\nservices:'), yml.indexOf('\nvolumes:')).matchAll(/\n {2}([a-z][a-z0-9_-]*):\n/g)].map(m => m[1]);
const block = (name) => { const m = yml.match(new RegExp(`\\n {2}${name}:\\n([\\s\\S]*?)(?=\\n {2}[a-z][a-z0-9_-]*:\\n|\\nvolumes:)`)); return m ? m[1] : null; };

describe('mailpit service', () => {
  it('pinned tag, loopback-only SMTP and UI, healthcheck', () => {
    const b = block('mailpit');
    expect(b).not.toBeNull();
    expect(b).toMatch(/image: axllent\/mailpit:v\d+\.\d+\.\d+\n/);
    expect(b).toContain('"127.0.0.1:1025:1025"');
    expect(b).toContain('"127.0.0.1:8025:8025"');
    expect(b).toMatch(/healthcheck:\n\s+test: \["CMD", "\/mailpit", "readyz"\]/);
  });
  it('is the only addition: 17 services, nothing else bound to loopback', () => {
    expect(services()).toContain('mailpit');
    expect(services()).toHaveLength(17);
    expect((yml.match(/127\.0\.0\.1:/g) || []).length).toBe(2);
  });
});
```

`backend/services/ato/__tests__/mailpit.test.js`:

```js
// Plan ATO-3 rulings 17, 23: the Mailpit client (loopback only) finds a run's messages by their tag and deletes them; a
// failure is reported, never thrown; cleanupRun deletes the run's messages after its rows (with a recipient fallback).
import { describe, it, expect, vi } from 'vitest';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';
import { createMailpitClient } from '../notifications/mailpit.js';
import { runTagFor } from '../notifications/notifier.js';
import { cleanupRun } from '../simulator/cleanup.js';

const ok = (body) => ({ ok: true, status: 200, text: async () => JSON.stringify(body) });
describe('Mailpit client', () => {
  it('refuses a non-loopback host', () => {
    expect(() => createMailpitClient({ baseUrl: 'http://mail.example.com:8025' })).toThrow(/loopback/);
  });
  it('deleteRun searches the run tag, deletes the found ids, and falls back to recipients when the tag finds nothing', async () => {
    const calls = [];
    const fetchImpl = vi.fn(async (url, init = {}) => {
      calls.push([init.method || 'GET', String(url), init.body ?? null]);
      if (String(url).includes(encodeURIComponent(`tag:${runTagFor('SIM-3-M')}`))) return ok({ messages: [{ ID: 'm1' }, { ID: 'm2' }] });
      if (String(url).includes('search')) return ok({ messages: [{ ID: 'm9' }] });
      return ok(null);
    });
    const mp = createMailpitClient({ baseUrl: 'http://127.0.0.1:8025', fetchImpl });
    expect(await mp.deleteRun('SIM-3-M')).toEqual({ deleted: 2, error: null });
    expect(calls.at(-1)).toEqual(['DELETE', 'http://127.0.0.1:8025/api/v1/messages', JSON.stringify({ IDs: ['m1', 'm2'] })]);
    const empty = createMailpitClient({ fetchImpl: vi.fn(async (url, init = {}) => (String(url).includes('tag%3A') ? ok({ messages: [] }) : String(url).includes('search') ? ok({ messages: [{ ID: 'm9' }] }) : ok(null))) });
    expect(await empty.deleteRun('SIM-3-N', { recipients: ['a@example.test'] })).toEqual({ deleted: 1, error: null });
  });
  it('a Mailpit failure is reported by code, never thrown', async () => {
    const mp = createMailpitClient({ fetchImpl: async () => ({ ok: false, status: 503, text: async () => '' }) });
    expect(await mp.deleteRun('SIM-3-X')).toEqual({ deleted: 0, error: 'mailpit_http_503' });
  });
  it('cleanupRun deletes the run\'s Mailpit messages after its rows, passing the run\'s recipients', async () => {
    const db = fakeQueryDb();
    await db.insert('seller_notifications', 'notification_id', 'NTF-1', { notificationId: 'NTF-1', recipient: 'slr-1@example.test', runId: 'SIM-3-M', simulated: true });
    const mailbox = { deleteRun: vi.fn(async () => ({ deleted: 1, error: null })) };
    const res = await cleanupRun({ getDb: () => db, runId: 'SIM-3-M', mailbox });
    expect(mailbox.deleteRun).toHaveBeenCalledWith('SIM-3-M', { recipients: ['slr-1@example.test'] });
    expect(res).toMatchObject({ seller_notifications: 1, mailpit: { deleted: 1, error: null } });
    expect('mailpit' in await cleanupRun({ getDb: () => db, runId: 'SIM-3-M' })).toBe(false);
  });
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npx vitest run backend/services/ato/__tests__/compose-mailpit.test.js backend/services/ato/__tests__/mailpit.test.js`
Expected: FAIL. There is no mailpit block, and `mailpit.js` is not found.

- [ ] **Step 3: Implement**

`docker-compose.yml`: insert after the `triton` service block, before the top-level `volumes:` (no volume: messages are ephemeral, and `seller_notifications` is the record):

```yaml
  # ATO-3 (spec §8): local SMTP catcher for seller security notifications. Loopback only. No volume: messages are
  # ephemeral; seller_notifications is the durable record.
  mailpit:
    image: axllent/mailpit:v1.27.10
    ports:
      - "127.0.0.1:1025:1025"
      - "127.0.0.1:8025:8025"
    environment:
      MP_MAX_MESSAGES: 5000
    healthcheck:
      test: ["CMD", "/mailpit", "readyz"]
      interval: 10s
      timeout: 5s
      retries: 5
```

`.env.example`: append

```
# ATO-3 seller notifications (Mailpit: docker compose up -d mailpit; UI http://127.0.0.1:8025)
ATO_NOTIFICATIONS=true
SMTP_HOST=127.0.0.1
SMTP_PORT=1025
ATO_NOTIFY_FROM=security@marketplace.example.test
MAILPIT_API_URL=http://127.0.0.1:8025
# ATO-3 recovery (analyst checklist); the simulated verifier answers only for simulated identities
ATO_RECOVERY=true
ATO_RECOVERY_SIM_VERIFIER=true
```

`backend/services/ato/notifications/mailpit.js`:

```js
// backend/services/ato/notifications/mailpit.js
/** Mailpit API client for cleanup and the integration test (plan ATO-3 rulings 17, 23). Loopback only: the catcher binds
 *  to 127.0.0.1, and any other host is refused. A run's messages carry the X-Tags tag runTagFor(runId); deleteRun deletes
 *  them by tag and falls back to searching the run's recipients when the tag finds nothing. deleteRun never throws: it
 *  reports { deleted, error } (code only). */
import { errorCode } from '../constants.js';
import { runTagFor } from './notifier.js';

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

export function createMailpitClient({ baseUrl = process.env.MAILPIT_API_URL || 'http://127.0.0.1:8025', fetchImpl = globalThis.fetch, timeoutMs = 5000 } = {}) {
  const root = new URL(baseUrl);
  if (!LOOPBACK.has(root.hostname)) throw Object.assign(new Error('Mailpit must be on loopback'), { code: 'mailpit_not_loopback' });
  async function call(path, { method = 'GET', body } = {}) {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), timeoutMs);
    t.unref?.();
    try {
      const res = await fetchImpl(new URL(path, root), { method, headers: body ? { 'content-type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined, signal: ctrl.signal });
      if (!res.ok) throw Object.assign(new Error(`mailpit ${res.status}`), { code: `mailpit_http_${res.status}` });
      const text = await res.text();
      return text ? JSON.parse(text) : null;
    } finally {
      clearTimeout(t);
    }
  }
  async function search(query, limit = 500) {
    const out = await call(`/api/v1/search?query=${encodeURIComponent(query)}&limit=${limit}`);
    return Array.isArray(out?.messages) ? out.messages : [];
  }
  async function deleteIds(ids) {
    if (!ids.length) return 0;
    await call('/api/v1/messages', { method: 'DELETE', body: { IDs: ids } });
    return ids.length;
  }
  return {
    search,
    searchRun: (runId) => search(`tag:${runTagFor(runId)}`),
    getMessage: (id) => call(`/api/v1/message/${encodeURIComponent(id)}`),
    deleteIds,
    async deleteRun(runId, { recipients = [] } = {}) {
      try {
        let ids = (await search(`tag:${runTagFor(runId)}`)).map(m => m.ID).filter(Boolean);
        if (!ids.length) for (const r of recipients) ids.push(...(await search(`to:"${r}"`)).map(m => m.ID).filter(Boolean));
        ids = [...new Set(ids)];
        return { deleted: await deleteIds(ids), error: null };
      } catch (err) {
        return { deleted: 0, error: errorCode(err) };
      }
    }
  };
}
```

`backend/services/ato/simulator/cleanup.js`: `cleanupRun({ getDb, runId, mailbox = null })`. Before the table loop (after the guards), collect the run's recipients:

```js
  const recipients = mailbox ? [...new Set((await runRows(getDb, 'seller_notifications', runId)).map(r => r.recipient).filter(Boolean))] : [];
```

At the end, build the result object as today, then add:

```js
  const out = Object.fromEntries([...COUNT_ORDER, 'ip_reputation'].map(k => [k, result[k]]));
  if (mailbox) {
    try { out.mailpit = await mailbox.deleteRun(runId, { recipients }); } catch (err) { out.mailpit = { deleted: 0, error: String(err?.code || 'mailpit_error') }; }
  }
  return out;
```

`backend/services/ato/simulator/cli.js`:
- `import { createMailpitClient } from '../notifications/mailpit.js';`
- Add `const defaultMailbox = () => { try { return createMailpitClient(); } catch { return null; } };`.
- In the cleanup branch, call `cleanupRun({ getDb, runId: opts.runId, mailbox: (createMailbox ?? defaultMailbox)() })`, where `createMailbox` is a new optional option of the CLI runner (next to its other injectable dependencies; the CLI tests pass `() => null`). Update `USAGE` / the header: `--cleanup` also deletes the run's Mailpit messages when Mailpit is reachable.

`label-wall.test.js`: add `'services/ato/notifications/mailpit.js'`.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npx vitest run backend/services/ato/__tests__/compose-mailpit.test.js backend/services/ato/__tests__/mailpit.test.js backend/services/ato/__tests__/migration-024.test.js backend/services/ato/__tests__/simulator-cli.test.js backend/services/ato/__tests__/simulator-runner.test.js backend/services/ato/__tests__/label-wall.test.js`
Expected: PASS. No Docker command is run by this task.

- [ ] **Step 5: Commit**

```bash
git add docker-compose.yml .env.example backend/services/ato/notifications/mailpit.js backend/services/ato/simulator/cleanup.js backend/services/ato/simulator/cli.js backend/services/ato/__tests__/compose-mailpit.test.js backend/services/ato/__tests__/mailpit.test.js backend/services/ato/__tests__/label-wall.test.js
git commit -m "feat(ato): Mailpit service (pinned, loopback-only, healthcheck); Mailpit client; cleanup deletes a run's messages

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 15: Recovery Cases page (`/ato/recovery`) — queue, guarded checklist, rollback picker by session, second-reviewer gate, notification log

**Files:**
- Create: `src/pages/ato/RecoveryCases.jsx`, `src/components/ato/recovery/ReviewerTokenBar.jsx`, `src/components/ato/recovery/RecoveryQueueCard.jsx`, `src/components/ato/recovery/RecoveryCaseCard.jsx`, `src/components/ato/recovery/RollbackPicker.jsx`
- Modify: `src/components/ato/atoFormat.js`, `src/components/ato/atoApi.js`, `src/App.jsx` (route), `src/components/Layout.jsx` (sidebar child), `backend/services/ato/__tests__/ui-ato-format.test.js`

**Interfaces:**
- Consumes:
  - the Task 11 routes;
  - `requestJson`/`hasAdminToken` (`govApi.js` via `atoApi.js`);
  - `loadReviewerToken`/`saveReviewerToken`/`reviewerHeaders` (`trust-safety/adminToken.js`).
- Produces:
  - `atoFormat.js`: `RECOVERY_CHECKLIST`, `checklistRows(step, history)`, `secondReviewerNeeded(action, { step, bankSelected })`, `recoveryErrorText(code)`, `maskToken(token)`.
  - `atoApi.js`: `recoveryRequest(path, opts)`.
  - The route `/ato/recovery` and the sidebar entry "Recovery Cases".

- [ ] **Step 1: Write the failing test** — append to `backend/services/ato/__tests__/ui-ato-format.test.js`:

```js
import { RECOVERY_CHECKLIST, checklistRows, secondReviewerNeeded, recoveryErrorText, maskToken } from '../../../../src/components/ato/atoFormat.js';

describe('recovery UI helpers (ATO-3 Task 15)', () => {
  it('the checklist mirrors the server order; only the next step is actionable', () => {
    expect(RECOVERY_CHECKLIST.map(r => r.action)).toEqual(['freeze', 'reverify', 'reset', 'rollback', 'release', 'unlock']);
    const rows = checklistRows('REVERIFIED', [{ to: 'OPENED' }, { to: 'FROZEN' }, { to: 'FROZEN' }, { to: 'REVERIFIED' }]);
    expect(rows.map(r => r.state)).toEqual(['done', 'done', 'next', 'pending', 'pending', 'pending']);
    expect(checklistRows('UNLOCKED', [{ to: 'FROZEN' }, { to: 'REVERIFIED' }, { to: 'RESET' }, { to: 'ROLLED_BACK' }, { to: 'RELEASED' }, { to: 'UNLOCKED' }]).every(r => r.state === 'done')).toBe(true);
    expect(checklistRows('CLOSED', [{ to: 'FROZEN' }]).map(r => r.state)).toEqual(['done', 'pending', 'pending', 'pending', 'pending', 'pending']);
  });
  it('the second-reviewer gate matches the server rules', () => {
    expect(secondReviewerNeeded('unlock', { step: 'RELEASED' })).toBe(true);
    expect(secondReviewerNeeded('rollback', { step: 'RESET', bankSelected: false })).toBe(false);
    expect(secondReviewerNeeded('rollback', { step: 'RESET', bankSelected: true })).toBe(true);
    expect(secondReviewerNeeded('close_false_positive', { step: 'OPENED' })).toBe(false);
    expect(secondReviewerNeeded('close_false_positive', { step: 'FROZEN' })).toBe(true);
    expect(secondReviewerNeeded('freeze', { step: 'OPENED' })).toBe(false);
  });
  it('errors read plainly; tokens are never shown in full', () => {
    expect(recoveryErrorText('second_reviewer_required')).toMatch(/different reviewer/);
    expect(recoveryErrorText('weird_code')).toBe('weird_code');
    expect(maskToken('tok-alice-0123456789abcdef')).toBe('tok-…ef');
    expect(maskToken('')).toBe('');
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `npx vitest run backend/services/ato/__tests__/ui-ato-format.test.js`
Expected: FAIL (the exports are missing).

- [ ] **Step 3: Implement**

Append to `src/components/ato/atoFormat.js`:

```js
// ATO-3 recovery (spec §8): the checklist in server order; the server enforces the same guards (plan ATO-3 ruling 3).
export const RECOVERY_CHECKLIST = Object.freeze([
  { step: 'FROZEN', action: 'freeze', label: 'Freeze account' },
  { step: 'REVERIFIED', action: 'reverify', label: 'Re-verify identity' },
  { step: 'RESET', action: 'reset', label: 'Reset password, MFA and devices' },
  { step: 'ROLLED_BACK', action: 'rollback', label: 'Roll back changes' },
  { step: 'RELEASED', action: 'release', label: 'Release held payouts' },
  { step: 'UNLOCKED', action: 'unlock', label: 'Unlock (second reviewer)' }
])
const RECOVERY_ORDER = ['OPENED', 'FROZEN', 'REVERIFIED', 'RESET', 'ROLLED_BACK', 'RELEASED', 'UNLOCKED']
export function checklistRows(step, history = []) {
  const reached = new Set((history || []).map(h => h.to))
  const nextIdx = step === 'UNLOCKED' || step === 'CLOSED' ? -1 : RECOVERY_ORDER.indexOf(step) + 1
  return RECOVERY_CHECKLIST.map(r => ({ ...r, state: reached.has(r.step) ? 'done' : RECOVERY_ORDER.indexOf(r.step) === nextIdx ? 'next' : 'pending' }))
}
export const secondReviewerNeeded = (action, { step, bankSelected = false } = {}) => action === 'unlock' || (action === 'rollback' && bankSelected) || (action === 'close_false_positive' && step !== 'OPENED')
const RECOVERY_ERRORS = Object.freeze({
  second_reviewer_required: 'A different reviewer (not the first reviewer of this case) must do this step: paste their reviewer token below.',
  second_reviewer_unverifiable: 'This case has no first reviewer on record; it cannot pass a second-reviewer step.',
  reviewer_required: 'A valid reviewer token is required.',
  invalid_transition: 'That step is not available now (the checklist runs in order).',
  attestation_required: 'No simulated verifier answers for this account: choose an attestation reason.',
  recovery_case_open: 'This seller already has an open recovery case.',
  already_compensated: 'One of the selected changes was already rolled back.',
  entry_not_candidate: 'One of the selected changes is not in this case\'s window.',
  reverify_attempts_exhausted: 'Re-verification attempts are used up: abort the case or contact the owner.',
  invalid_device: 'The claimant device must be a 12+ character device id prefix of this seller.'
})
export const recoveryErrorText = (code) => RECOVERY_ERRORS[code] ?? code
export const maskToken = (t) => (t ? `${String(t).slice(0, 4)}…${String(t).slice(-2)}` : '')
```

Append to `src/components/ato/atoApi.js`:

```js
export const recoveryRequest = (path, opts) => requestJson(`${ATO_SECURITY}/recovery`, path, opts)
```

`src/components/ato/recovery/ReviewerTokenBar.jsx`:

```jsx
// Reviewer identity for recovery steps (phase e pattern): saved once in this browser, shown masked, sent only as a header.
import { useState } from 'react'
import { KeyRound } from 'lucide-react'
import { loadReviewerToken, saveReviewerToken } from '../../trust-safety/adminToken'
import { maskToken } from '../atoFormat'

export default function ReviewerTokenBar() {
  const [token, setToken] = useState(loadReviewerToken())
  const [draft, setDraft] = useState('')
  const save = () => { const v = draft.trim(); if (!v) return; saveReviewerToken(v); setToken(v); setDraft('') }
  const clear = () => { saveReviewerToken(''); setToken(''); setDraft('') }
  return (
    <section className="flex flex-wrap items-center gap-3 rounded-xl border border-gray-800 bg-gray-900/60 p-3 text-xs text-gray-300">
      <KeyRound className="h-4 w-4 text-amber-300" />
      {token ? <span>Your reviewer token <span className="font-mono text-gray-100">{maskToken(token)}</span></span> : <span className="text-gray-500">No reviewer token saved: every recovery step needs one (issued by <span className="font-mono">npm run safety:reviewers</span>).</span>}
      <input aria-label="Reviewer token" type="password" autoComplete="off" value={draft} onChange={e => setDraft(e.target.value)} placeholder="Reviewer token" className="rounded-lg border border-gray-700 bg-gray-950 px-3 py-1 text-gray-100" />
      <button type="button" onClick={save} className="rounded-lg bg-indigo-600 px-3 py-1 font-medium text-white hover:bg-indigo-500">Save</button>
      {token && <button type="button" onClick={clear} className="rounded-lg border border-gray-700 px-3 py-1 hover:bg-gray-800">Clear</button>}
    </section>
  )
}
```

`src/components/ato/recovery/RecoveryQueueCard.jsx`:

```jsx
// Recovery queue (admin): cases by status, and opening a case for a seller (the opener becomes the first reviewer).
import { useEffect, useState } from 'react'
import { ListChecks } from 'lucide-react'
import { recoveryRequest } from '../atoApi'
import { reviewerHeaders } from '../../trust-safety/adminToken'
import { recoveryErrorText } from '../atoFormat'

const STATUS = ['', 'OPEN', 'IN_REVIEW', 'RESOLVED']
export default function RecoveryQueueCard({ refresh, selected, onSelect, onOpened }) {
  const [status, setStatus] = useState('')
  const [cases, setCases] = useState(null)
  const [error, setError] = useState(null)
  const [sellerId, setSellerId] = useState('')
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    let live = true
    recoveryRequest(`/cases?hours=720&limit=100${status ? `&status=${status}` : ''}`, { admin: true })
      .then(d => { if (live) { setCases(d.cases); setError(null) } })
      .catch(e => { if (live) setError(e.adminRequired ? 'The admin token was rejected (set it on the Review Queue page).' : recoveryErrorText(e.message)) })
    return () => { live = false }
  }, [status, refresh])
  const open = async () => {
    setBusy(true); setError(null)
    try {
      const c = await recoveryRequest('/cases', { method: 'POST', admin: true, headers: reviewerHeaders(), body: { sellerId: sellerId.trim() } })
      setSellerId('')
      onOpened(c.caseId)
    } catch (e) { setError(recoveryErrorText(e.message)) } finally { setBusy(false) }
  }
  return (
    <section className="rounded-xl border border-gray-800 bg-gray-900/60 p-4">
      <h2 className="mb-3 flex items-center gap-2 text-sm font-semibold uppercase tracking-wide text-gray-400"><ListChecks className="h-4 w-4" />Recovery queue</h2>
      <div className="mb-3 flex flex-wrap gap-2 text-xs">
        <select aria-label="Status" value={status} onChange={e => setStatus(e.target.value)} className="rounded-lg border border-gray-700 bg-gray-950 px-2 py-1 text-gray-100">
          {STATUS.map(s => <option key={s} value={s}>{s || 'All statuses'}</option>)}
        </select>
        <input aria-label="Seller id" value={sellerId} onChange={e => setSellerId(e.target.value)} placeholder="SLR-…" className="rounded-lg border border-gray-700 bg-gray-950 px-2 py-1 font-mono text-gray-100" />
        <button type="button" disabled={busy || !sellerId.trim()} onClick={open} className="rounded-lg bg-indigo-600 px-3 py-1 font-medium text-white hover:bg-indigo-500 disabled:opacity-40">Open case</button>
      </div>
      {error && <p className="mb-2 text-xs text-red-300">{error}</p>}
      {cases && cases.length === 0 && <p className="text-sm text-gray-500">No recovery cases.</p>}
      <ul className="space-y-1">
        {(cases || []).map(c => (
          <li key={c.caseId}>
            <button type="button" onClick={() => onSelect(c.caseId)} className={`w-full rounded-lg border px-3 py-2 text-left text-xs ${selected === c.caseId ? 'border-indigo-500 bg-indigo-500/10' : 'border-gray-800 hover:bg-gray-800/60'}`}>
              <div className="flex justify-between font-mono text-gray-200"><span>{c.caseId}</span><span>{c.status}</span></div>
              <div className="mt-0.5 flex justify-between text-gray-500"><span className="font-mono">{c.sellerId}</span><span>{c.step}{c.outcome ? ` · ${c.outcome}` : ''}{c.fundsLost ? ' · funds lost' : ''}</span></div>
            </button>
          </li>
        ))}
      </ul>
    </section>
  )
}
```

`src/components/ato/recovery/RollbackPicker.jsx`:

```jsx
// Rollback picker (spec §8): the case window's changes grouped by session; values are masked server-side. Selecting a
// bank change makes the step a second-reviewer step (the server enforces it).
export default function RollbackPicker({ groups, selected, onToggle }) {
  if (!groups) return <p className="text-xs text-gray-500">Loading changes…</p>
  if (groups.length === 0) return <p className="text-xs text-gray-500">No changes in the window: roll back nothing and continue.</p>
  return (
    <div className="space-y-3">
      {groups.map(g => (
        <div key={g.sessionId} className="rounded-lg border border-gray-800">
          <div className="border-b border-gray-800 px-3 py-1 font-mono text-[11px] text-gray-400">Session {g.sessionId}</div>
          <ul className="divide-y divide-gray-800">
            {g.entries.map(e => (
              <li key={e.entryId} className="flex items-start gap-2 px-3 py-2 text-xs text-gray-300">
                <input type="checkbox" aria-label={`Roll back ${e.entryId}`} disabled={e.compensated} checked={selected.includes(e.entryId)} onChange={() => onToggle(e.entryId)} className="mt-0.5" />
                <div className="flex-1">
                  <div><span className="font-semibold">{e.field}</span> {String(e.before ?? '—')} → {String(e.after ?? '—')} <span className="text-gray-500">({e.actor}, {e.ts})</span></div>
                  {e.compensated && <div className="text-emerald-300">already rolled back</div>}
                  {e.funds && e.funds.settledCount > 0 && <div className="text-red-300">{e.funds.settledCount} payout(s) already settled (${e.funds.settledUsd}): funds lost; the bank details are still restored</div>}
                  {e.funds && e.funds.heldCount > 0 && <div className="text-amber-300">{e.funds.heldCount} payout(s) held by this case</div>}
                </div>
              </li>
            ))}
          </ul>
        </div>
      ))}
    </div>
  )
}
```

`src/components/ato/recovery/RecoveryCaseCard.jsx`:

```jsx
// One recovery case (admin): guarded checklist, the next step's form, the second-reviewer gate (a one-time token field,
// never stored), case holds, notification log (masked recipients) and history. All text from the server is rendered as
// React children only.
import { useCallback, useEffect, useState } from 'react'
import { ShieldCheck, CheckCircle2, Circle, ArrowRightCircle, Mail } from 'lucide-react'
import { recoveryRequest } from '../atoApi'
import { loadReviewerToken } from '../../trust-safety/adminToken'
import { checklistRows, secondReviewerNeeded, recoveryErrorText, fmtTime } from '../atoFormat'
import RollbackPicker from './RollbackPicker'

const ATTEST = ['', 'id_document_checked', 'support_callback_verified', 'kyc_provider_verified']
const CLOSE_REASONS = ['no_takeover_found', 'owner_confirmed_activity', 'duplicate_case', 'owner_unreachable', 'verification_failed', 'other']
const ICON = { done: CheckCircle2, next: ArrowRightCircle, pending: Circle }

export default function RecoveryCaseCard({ caseId, onChanged }) {
  const [detail, setDetail] = useState(null)
  const [groups, setGroups] = useState(null)
  const [selected, setSelected] = useState([])
  const [bankSelected, setBankSelected] = useState(false)
  const [claimant, setClaimant] = useState('')
  const [attestation, setAttestation] = useState('')
  const [second, setSecond] = useState('')
  const [closeOutcome, setCloseOutcome] = useState('false_positive')
  const [closeReason, setCloseReason] = useState(CLOSE_REASONS[0])
  const [error, setError] = useState(null)
  const [busy, setBusy] = useState(false)
  const load = useCallback(() => recoveryRequest(`/cases/${encodeURIComponent(caseId)}`, { admin: true }).then(setDetail).catch(e => setError(recoveryErrorText(e.message))), [caseId])
  useEffect(() => { setDetail(null); setGroups(null); setSelected([]); setBankSelected(false); setError(null); load() }, [caseId, load])
  const step = detail?.case.step
  useEffect(() => {
    if (step !== 'RESET') return
    recoveryRequest(`/cases/${encodeURIComponent(caseId)}/rollback-candidates`, { admin: true }).then(d => setGroups(d.groups)).catch(e => setError(recoveryErrorText(e.message)))
  }, [caseId, step])
  if (!detail) return <section className="rounded-xl border border-gray-800 bg-gray-900/60 p-4 text-sm text-gray-500">{error || 'Loading case…'}</section>
  const c = detail.case
  const rows = checklistRows(c.step, c.history)
  const next = rows.find(r => r.state === 'next')?.action ?? null
  const needSecond = (action) => secondReviewerNeeded(action, { step: c.step, bankSelected })
  const run = async (action, body = {}) => {
    const gate = needSecond(action === 'close' && closeOutcome === 'false_positive' ? 'close_false_positive' : action)
    if (gate && !second.trim()) { setError(recoveryErrorText('second_reviewer_required')); return }
    setBusy(true); setError(null)
    try {
      await recoveryRequest(`/cases/${encodeURIComponent(caseId)}/${action}`, { method: 'POST', admin: true, headers: { 'X-Safety-Reviewer-Token': gate ? second.trim() : loadReviewerToken() }, body })
      setSecond(''); setSelected([]); setBankSelected(false)
      await load(); onChanged()
    } catch (e) { setError(e.reviewerRequired ? recoveryErrorText('reviewer_required') : recoveryErrorText(e.message)) } finally { setBusy(false) }
  }
  const toggle = (entryId) => {
    const nextSel = selected.includes(entryId) ? selected.filter(x => x !== entryId) : [...selected, entryId]
    setSelected(nextSel)
    setBankSelected(nextSel.some(id => groups?.some(g => g.entries.some(e => e.entryId === id && e.field === 'bank'))))
  }
  const terminal = c.status === 'RESOLVED'
  const gateFor = next === 'rollback' ? needSecond('rollback') : next === 'unlock' ? true : false
  return (
    <section className="space-y-4 rounded-xl border border-gray-800 bg-gray-900/60 p-4">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="flex items-center gap-2 text-sm font-semibold text-gray-200"><ShieldCheck className="h-4 w-4 text-emerald-300" /><span className="font-mono">{c.caseId}</span></h2>
        <span className="text-xs text-gray-400">{c.status} · first reviewer <span className="font-mono">{c.firstReviewer}</span> · seller <span className="font-mono">{c.sellerId}</span> · {detail.identity?.state} · email {detail.identity?.email ?? '—'}</span>
      </div>
      {c.fundsLost && <p className="rounded-lg border border-red-500/40 bg-red-500/10 px-3 py-2 text-xs text-red-200">Funds lost: ${c.fundsLost.amountUsd} across {c.fundsLost.payouts} settled payout(s); risk event {c.fundsLost.riskEventId} recorded for Payments Risk.</p>}
      <ol className="grid gap-1 sm:grid-cols-2">
        {rows.map(r => { const Icon = ICON[r.state]; return <li key={r.action} className={`flex items-center gap-2 text-xs ${r.state === 'done' ? 'text-emerald-300' : r.state === 'next' ? 'text-indigo-300' : 'text-gray-500'}`}><Icon className="h-4 w-4" />{r.label}</li> })}
      </ol>
      {!terminal && next && (
        <div className="space-y-2 rounded-lg border border-gray-800 p-3 text-xs text-gray-300">
          {next === 'reverify' && (
            <div className="flex flex-wrap gap-2">
              <input aria-label="Claimant device prefix" value={claimant} onChange={e => setClaimant(e.target.value)} placeholder="claimant device (12-char prefix, optional)" className="rounded-lg border border-gray-700 bg-gray-950 px-2 py-1 font-mono" />
              <select aria-label="Attestation" value={attestation} onChange={e => setAttestation(e.target.value)} className="rounded-lg border border-gray-700 bg-gray-950 px-2 py-1">{ATTEST.map(a => <option key={a} value={a}>{a || 'no attestation (simulated verifier)'}</option>)}</select>
              <span className="text-gray-500">Attempts so far: {c.reverify?.attempts ?? 0}{c.reverify?.outcome ? ` (last: ${c.reverify.outcome})` : ''}</span>
            </div>
          )}
          {next === 'rollback' && <RollbackPicker groups={groups} selected={selected} onToggle={toggle} />}
          {gateFor && (
            <input aria-label="Second reviewer token" type="password" autoComplete="off" value={second} onChange={e => setSecond(e.target.value)} placeholder="Second reviewer's token (not the first reviewer; never stored)" className="w-full rounded-lg border border-amber-600/60 bg-gray-950 px-2 py-1" />
          )}
          <button type="button" disabled={busy} onClick={() => run(next, next === 'reverify' ? { claimantDevice: claimant.trim() || null, attestation: attestation ? { reasonCode: attestation } : null } : next === 'rollback' ? { entryIds: selected } : {})} className="rounded-lg bg-indigo-600 px-3 py-1 font-medium text-white hover:bg-indigo-500 disabled:opacity-40">
            {rows.find(r => r.action === next)?.label}
          </button>
        </div>
      )}
      {!terminal && (
        <div className="flex flex-wrap items-center gap-2 text-xs text-gray-400">
          <select aria-label="Close outcome" value={closeOutcome} onChange={e => setCloseOutcome(e.target.value)} className="rounded-lg border border-gray-700 bg-gray-950 px-2 py-1">
            <option value="false_positive" disabled={!['OPENED', 'FROZEN', 'REVERIFIED'].includes(c.step)}>False positive</option>
            <option value="aborted">Abort (account stays protected)</option>
          </select>
          <select aria-label="Close reason" value={closeReason} onChange={e => setCloseReason(e.target.value)} className="rounded-lg border border-gray-700 bg-gray-950 px-2 py-1">{CLOSE_REASONS.map(r => <option key={r} value={r}>{r}</option>)}</select>
          {closeOutcome === 'false_positive' && c.step !== 'OPENED' && <input aria-label="Second reviewer token for close" type="password" autoComplete="off" value={second} onChange={e => setSecond(e.target.value)} placeholder="Second reviewer's token" className="rounded-lg border border-amber-600/60 bg-gray-950 px-2 py-1" />}
          <button type="button" disabled={busy} onClick={() => run('close', { outcome: closeOutcome, reasonCode: closeReason })} className="rounded-lg border border-gray-700 px-3 py-1 hover:bg-gray-800">Close case</button>
        </div>
      )}
      {error && <p className="text-xs text-red-300">{error}</p>}
      <div className="grid gap-4 lg:grid-cols-2">
        <div>
          <h3 className="mb-1 text-xs font-semibold uppercase text-gray-500">Payout holds (by case)</h3>
          {detail.holds.length === 0 ? <p className="text-xs text-gray-500">None.</p> : (
            <ul className="space-y-1 text-xs text-gray-300">{detail.holds.map(h => <li key={h.holdId} className="font-mono">{h.holdId} · ${h.amount ?? '—'} · {h.status}{h.caseBound ? ' · until the case closes' : ''}{h.releasedToLast4 ? ` · to ****${h.releasedToLast4}` : ''}</li>)}</ul>
          )}
        </div>
        <div>
          <h3 className="mb-1 flex items-center gap-1 text-xs font-semibold uppercase text-gray-500"><Mail className="h-3 w-3" />Notifications</h3>
          {detail.notifications.length === 0 ? <p className="text-xs text-gray-500">None.</p> : (
            <ul className="space-y-1 text-xs text-gray-300">{detail.notifications.map(n => <li key={n.notificationId}>{fmtTime(n.createdAt)} · {n.kind} → {n.recipient} · <span className={n.status === 'SENT' ? 'text-emerald-300' : n.status === 'FAILED' || n.status === 'REJECTED' ? 'text-red-300' : 'text-gray-400'}>{n.status}</span>{n.lastErrorCode ? ` (${n.lastErrorCode})` : ''}</li>)}</ul>
          )}
        </div>
      </div>
      <details className="text-xs text-gray-400">
        <summary className="cursor-pointer">History ({c.history.length})</summary>
        <ul className="mt-1 space-y-0.5">{c.history.map((h, i) => <li key={i} className="font-mono">{fmtTime(h.at)} {h.action} {h.from ?? '—'}→{h.to} by {h.reviewer}{h.secondReviewer ? ' (second reviewer)' : ''}{h.codes.length ? ` [${h.codes.join(', ')}]` : ''}</li>)}</ul>
      </details>
    </section>
  )
}
```

`src/pages/ato/RecoveryCases.jsx`:

```jsx
// src/pages/ato/RecoveryCases.jsx — Recovery Cases (spec §11, ATO-3): analyst recovery of taken-over seller accounts.
import { useState } from 'react'
import { LifeBuoy } from 'lucide-react'
import { hasAdminToken } from '../../components/ato/atoApi'
import ReviewerTokenBar from '../../components/ato/recovery/ReviewerTokenBar'
import RecoveryQueueCard from '../../components/ato/recovery/RecoveryQueueCard'
import RecoveryCaseCard from '../../components/ato/recovery/RecoveryCaseCard'

export default function RecoveryCases() {
  const [selected, setSelected] = useState(null)
  const [refresh, setRefresh] = useState(0)
  const admin = hasAdminToken()
  return (
    <div className="space-y-6">
      <div className="flex items-center gap-3">
        <LifeBuoy className="h-7 w-7 text-emerald-400" />
        <div>
          <h1 className="text-2xl font-bold text-white">Recovery Cases</h1>
          <p className="text-sm text-gray-400">Return a taken-over account to its owner: freeze, re-verify, reset, roll back, release, unlock. Every step is audited; unlock and bank rollback need a second reviewer. Recovery is an analyst action and never automatic.</p>
        </div>
      </div>
      {!admin ? <p className="text-sm text-gray-500">Recovery cases need the admin token. Save it on the Review Queue page first.</p> : (
        <>
          <ReviewerTokenBar />
          <div className="grid gap-6 xl:grid-cols-[minmax(0,1fr)_minmax(0,2fr)]">
            <RecoveryQueueCard refresh={refresh} selected={selected} onSelect={setSelected} onOpened={(id) => { setSelected(id); setRefresh(n => n + 1) }} />
            {selected ? <RecoveryCaseCard caseId={selected} onChanged={() => setRefresh(n => n + 1)} /> : <section className="rounded-xl border border-gray-800 bg-gray-900/60 p-4 text-sm text-gray-500">Select a case, or open one for a seller.</section>}
          </div>
        </>
      )}
    </div>
  )
}
```

`src/App.jsx`: `import RecoveryCases from './pages/ato/RecoveryCases'` next to the other ATO imports, and `<Route path="/ato/recovery" element={<RecoveryCases />} />` **before** `/ato/sellers/:sellerId`. `src/components/Layout.jsx` Account Security children: add `{ name: 'Recovery Cases', href: '/ato/recovery' }` after `ATO Overview`.

- [ ] **Step 4: Run the tests and the build**

Run: `npx vitest run backend/services/ato/__tests__/ui-ato-format.test.js && npx vite build`
Expected: PASS and a successful build. Then check: `grep -rn "dangerouslySetInnerHTML" src/pages/ato src/components/ato` prints nothing.

- [ ] **Step 5: Commit**

```bash
git add src/pages/ato/RecoveryCases.jsx src/components/ato/recovery src/components/ato/atoFormat.js src/components/ato/atoApi.js src/App.jsx src/components/Layout.jsx backend/services/ato/__tests__/ui-ato-format.test.js
git commit -m "feat(ato-ui): Recovery Cases page (queue, guarded checklist, rollback picker by session, second-reviewer gate, notification log)

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 16a (subagent): Live integration test, docs, unit verification

**Files:**
- Create: `backend/services/ato/__tests__/ato-3.integration.js`
- Modify: `backend/services/ato/__tests__/helpers/stack.js` (`stripProductionEvidence`), `backend/services/ato/__tests__/helpers-stack.test.js`, `CLAUDE.md`

**Interfaces:**
- Consumes:
  - everything above;
  - `snapshotSafety`, `countTables`, `waitForConsumerReady`, `stable` (shared helpers, F5);
  - `ReviewerStore` (real rows, deleted at the end), `sanitizeAuditEvent`, `LabelStore`, `GroundTruthStore` (tests are outside the label wall).
- Produces:
  - `stripProductionEvidence(policies)`, used by 16b's snapshot rule (ruling 16).
  - The ATO-3 integration file, run by the controller in 16b.
  - The ATO-3 docs section, with the real numbers left out (16b adds them).

- [ ] **Step 1: Shared helper** — append to `backend/services/ato/__tests__/helpers/stack.js`:

```js
/** Plan ATO-3 ruling 16: the scheduled auto-demoter refreshes metrics.production on policies that have labels (the four
 *  TS-ATO-* rows once recovery labels exist). The snapshot rule compares those rows without that one field. */
export const stripProductionEvidence = (policies) => Object.fromEntries(Object.entries(policies).map(([id, json]) => {
  if (!id.startsWith('TS-ATO-')) return [id, json];
  const p = JSON.parse(json);
  if (p.metrics) delete p.metrics.production;
  return [id, stable(p)];
}));
```

Add a unit case to `helpers-stack.test.js`:

```js
  it('stripProductionEvidence removes metrics.production from TS-ATO rows only', () => {
    const rows = { 'TS-ATO-LOCK': stable({ policyId: 'TS-ATO-LOCK', metrics: { production: { samples: 3 }, offline: 1 } }), 'TS-X': stable({ policyId: 'TS-X', metrics: { production: { samples: 1 } } }) };
    const out = stripProductionEvidence(rows);
    expect(JSON.parse(out['TS-ATO-LOCK'])).toEqual({ policyId: 'TS-ATO-LOCK', metrics: { offline: 1 } });
    expect(out['TS-X']).toBe(rows['TS-X']);
  });
```

- [ ] **Step 2: The integration test** — `backend/services/ato/__tests__/ato-3.integration.js`:

```js
// backend/services/ato/__tests__/ato-3.integration.js
/**
 * ATO-3 on the production stack: Postgres with migrations 022-024, real Kafka, real SMTP into Mailpit (127.0.0.1:1025;
 * API :8025), the gateway STOPPED (own consumer group). One simulator run (8 free sellers, 6 days of history, 30 live
 * minutes, all five campaigns) is ingested with prevention (read-only policy store, every ATO policy shadow) and the real
 * seller notifier. Two attacked sellers are recovered through the real recovery router, in-process, with a local admin
 * secret and two REAL per-reviewer tokens (rows in safety_reviewers, deleted at the end):
 *   held path: default settlement (24 h): the attack payout is case-held, the bank rollback is guarded, release + unlock;
 *   funds-lost path: settlementDelayMs 0: the attack payout settled, the bank rollback records funds_lost, then abort.
 * Audit entries go through the real sanitiser into a capture (the permanent hash-chained log is not written by a test;
 * 16b checks the live log). Free: no LLM path exists. Cleanup removes every row of the run (cases, labels, the risk event
 * and notifications included) and its Mailpit messages, and the suite asserts zero rows and baseline table counts.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import express from 'express';
import { randomBytes } from 'crypto';
import { initializeDb, getDbOps, getDbBackendType } from '../../../shared/common/database-factory.js';
import { getStreamingBackend, getStreamingBackendType } from '../../../streaming/streaming-factory.js';
import { getEventBus } from '../../../gateway/websocket/event-bus.js';
import { PolicyRegistry, createDbPolicyStore } from '../../../agents/core/safety/policy-registry.js';
import { ReviewerStore } from '../../../agents/core/safety/governance/reviewer-store.js';
import { sanitizeAuditEvent } from '../../../agents/core/safety/governance/audit-log.js';
import { LabelStore } from '../../../agents/core/safety/label-store.js';
import { EventStore } from '../../../agents/core/account-security/events.js';
import { requireSafetyAdmin, requireSafetyAdminRead } from '../../trust-safety/api/admin-auth.js';
import { ATO_TABLES, PREVENTION_TABLES, NOTIFICATION_TABLES } from '../tables.js';
import { createAtoIngestion } from '../ingestion.js';
import { createAtoPrevention } from '../prevention.js';
import { createSellerNotifier } from '../notifications/notifier.js';
import { NotificationStore } from '../notifications/store.js';
import { createMailpitClient } from '../notifications/mailpit.js';
import { createRecoveryService } from '../recovery/service.js';
import { createAtoRecoveryRouter } from '../recovery-api.js';
import { PayoutHoldStore } from '../payout-holds.js';
import { RECOVERY_CONFIG } from '../settlement.js';
import { ATO_POLICY_IDS } from '../policies/ato-pack.js';
import { ACCOUNT_FIELD, AUTH_TOPIC } from '../constants.js';
import { planRun } from '../simulator/plan.js';
import { selectSellers, writeRun } from '../simulator/runner.js';
import { cleanupRun, countRunRows } from '../simulator/cleanup.js';
import { GroundTruthStore } from '../simulator/ground-truth-store.js';
import { createSimulatedIdentityVerifier } from '../simulator/identity-verifier.js';
import { snapshotSafety, countTables, waitForConsumerReady } from './helpers/stack.js';

const tag = randomBytes(3).toString('hex');
const SEED = parseInt(tag, 16);
const RUN_ID = `SIM-IT3-${tag}`;
const GROUP = `ato-ingestion-it3-${tag}`;
const ADMIN = `it3-admin-${randomBytes(12).toString('hex')}`;   // local secret for the in-process router (never the real admin token)
const OTHER_TABLES = ['sellers', 'ato_events', 'profile_updates', 'risk_events', 'seller_risk_profiles', 'cases', 'payouts', 'safety_labels', 'safety_reviewers'];
const LINKISH = /https?:|www\.|:\/\/|href|<a\b/i;
const IDENTITY_VALUES = /btok_|[a-z0-9._-]{3,}@example\.test|\+1-555-\d{4}/i;   // masked forms (x***@, ****1234) do not match
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const db = () => getDbOps();
const data = (row) => (row ? (typeof row.data === 'string' ? JSON.parse(row.data) : row.data) : null);
let streaming, ing, prevention, notifier, mail, plan, labels, before, countsBefore, server, base, reviewerStore, audit, unsubscribe;
const tokens = {};
const reviewerIds = [];
const leaked = [];
const readOnly = () => { const live = createDbPolicyStore(getDbOps); return { loadAll: live.loadAll, load: live.load, save: async () => { throw new Error('read-only policy store (ATO-3 integration never writes policies)'); } }; };
const call = async (path, { method = 'POST', reviewer = null, admin = true, body } = {}) => {
  const res = await fetch(base + path, { method, headers: { 'content-type': 'application/json', ...(admin ? { 'x-safety-admin-token': ADMIN } : {}), ...(reviewer ? { 'x-safety-reviewer-token': reviewer } : {}) }, body: method === 'GET' ? undefined : JSON.stringify(body ?? {}) });
  return { status: res.status, body: await res.json() };
};

beforeAll(async () => {
  await initializeDb();
  if (getDbBackendType() !== 'postgres') throw new Error('ato-3.integration requires DB_BACKEND=postgres');
  for (const t of [...Object.keys(ATO_TABLES), ...Object.keys(PREVENTION_TABLES), ...Object.keys(NOTIFICATION_TABLES)]) await db().count(t);   // throws if 022-024 missing
  mail = createMailpitClient();
  try { await mail.search('tag:ato-it3-probe', 1); } catch (err) { throw new Error(`Mailpit API unreachable (docker compose up -d mailpit): ${err.code || err.name}`); }
  before = await snapshotSafety(db());
  countsBefore = await countTables(db(), OTHER_TABLES);
  const registry = new PolicyRegistry({ store: readOnly() });
  await registry.init();
  for (const id of Object.values(ATO_POLICY_IDS)) if (registry.get(id)?.mode !== 'shadow') throw new Error(`${id} must exist in shadow`);
  reviewerStore = new ReviewerStore({ getDb: getDbOps, audit: null });
  for (const k of ['a', 'b']) {
    const id = `it3${k}-${tag}`;
    tokens[k] = (await reviewerStore.add({ reviewerId: id, actor: 'ato-3-integration' })).token;
    reviewerIds.push(id);
  }
  streaming = await getStreamingBackend();
  if (getStreamingBackendType() !== 'kafka') throw new Error('ato-3.integration requires STREAMING_BACKEND=kafka with Kafka reachable');
  unsubscribe = getEventBus().subscribe('*', (event) => { const s = JSON.stringify(event.data ?? ''); if (event.type === 'auth:events' || s.includes(RUN_ID) || /CASE-ATO-|NTF-|JRN-RB-|RE-ATO-FL-/.test(s)) leaked.push(event.type); });
  notifier = await createSellerNotifier({ getDb: getDbOps, env: process.env, log: (m) => console.warn(m) });
  ing = createAtoIngestion({ getDb: getDbOps, groupId: GROUP, log: (m) => console.warn(m) });
  prevention = createAtoPrevention({ getDb: getDbOps, getRegistry: () => registry, getAudit: () => null, notifier, log: (m) => console.warn(m) });
  ing.setPrevention(prevention);
  ing.setNotifier(notifier);
  await ing.start({ streaming });
  await waitForConsumerReady(ing, GROUP);
  const sellers = await selectSellers({ getDb: getDbOps, count: 8, seed: SEED });
  plan = planRun({ runId: RUN_ID, seed: SEED, sellers, anchorMs: Math.floor(Date.now() / 60000) * 60000, minutes: 30, historyDays: 6 });
  await writeRun({ plan, getDb: getDbOps, produce: (t, k, v) => streaming.produce(t, k, v) });
  const events = new EventStore({ getDb: getDbOps, accountField: ACCOUNT_FIELD });
  const end = Date.now() + 240000;
  let ingested = [];
  do {
    ingested = await events.listByRun(RUN_ID, plan.events.length + 10);
    if (ingested.length >= plan.events.length) break;
    await sleep(1000);
  } while (Date.now() < end);
  if (ingested.length < plan.events.length) throw new Error(`ingested ${ingested.length}/${plan.events.length}`);
  await sleep(2000);
  labels = await new GroundTruthStore({ getDb: getDbOps }).listByRun(RUN_ID);
  audit = { events: [], record: (e) => { audit.events.push(sanitizeAuditEvent(e)); } };
  const labelStore = new LabelStore({ getDb: getDbOps });
  const verifier = createSimulatedIdentityVerifier({ getDb: getDbOps, seed: SEED });
  const svc = (config) => createRecoveryService({ getDb: getDbOps, notifier, verifier, getAudit: () => audit, getLabelStore: () => labelStore, config, log: (m) => console.warn(m) });
  const gate = { adminRead: requireSafetyAdminRead({ getToken: () => ADMIN }), adminWrite: requireSafetyAdmin({ getToken: () => ADMIN }) };
  const app = express();
  app.use(express.json());
  app.use('/held', createAtoRecoveryRouter({ getRecovery: (() => { const s = svc(RECOVERY_CONFIG); return () => s; })(), getReviewerStore: () => reviewerStore, ...gate }));
  app.use('/lost', createAtoRecoveryRouter({ getRecovery: (() => { const s = svc({ ...RECOVERY_CONFIG, settlementDelayMs: 0 }); return () => s; })(), getReviewerStore: () => reviewerStore, ...gate }));
  server = app.listen(0);
  base = `http://127.0.0.1:${server.address().port}`;
}, 600000);

afterAll(async () => {
  const warn = (what) => (err) => console.warn(`[ato-3 cleanup] ${what} failed:`, String(err?.code || err?.message || err).slice(0, 200));
  try { unsubscribe?.(); } catch (err) { warn('unsubscribe')(err); }
  try { server?.close(); } catch (err) { warn('server')(err); }
  try { await ing?.stop(); await prevention?.stop({ timeoutMs: 5000 }); await notifier?.drain({ timeoutMs: 10000 }); notifier?.stop(); } catch (err) { warn('stop')(err); }
  try {
    const consumer = ing?.group?._kafkaConsumer;
    if (consumer) await consumer.disconnect();
    if (streaming?.admin?.deleteGroups) await streaming.admin.deleteGroups([`${GROUP}-${AUTH_TOPIC.replace(/\./g, '-')}`]);
  } catch (err) { warn('kafka consumer group')(err); }
  try {
    const left = await countRunRows({ getDb: getDbOps, runId: RUN_ID });
    if (Object.values(left).some(n => n > 0)) { await cleanupRun({ getDb: getDbOps, runId: RUN_ID, mailbox: mail }); console.warn(`[ato-3 cleanup] safety-net cleanup of ${RUN_ID}`); }
  } catch (err) { warn('run cleanup')(err); }
  for (const id of reviewerIds) { try { await db().delete('safety_reviewers', 'reviewer_id', id); } catch (err) { warn('reviewer')(err); } }
});

/** Takeover labels with a bank change and a payout, sellers with the most action records first (so the labels test has
 *  evidence to label; the test reads ground truth, detection code never does). */
async function attackedSellers() {
  const typeOf = new Map(plan.events.map(e => [e.eventId, e.type]));
  const withBank = labels.filter(l => l.attackType !== 'credential_stuffing').filter(l => { const t = new Set(l.eventIds.map(id => typeOf.get(id))); return t.has('BANK_CHANGED') && t.has('PAYOUT_REQUESTED'); });
  const counted = await Promise.all(withBank.map(async l => ({ l, n: (await db().query('ato_actions', "data->>'sellerId' = ?", [l.sellerId], 1000)).length })));
  return counted.sort((a, b) => b.n - a.n).map(x => x.l);
}
const reverifyUntilPassed = async (prefix, caseId) => {
  let r;
  for (let i = 0; i < 4; i++) {
    r = await call(`${prefix}/cases/${caseId}/reverify`, { reviewer: tokens.a });
    expect(r.status).toBe(200);
    if (r.body.data.step === 'REVERIFIED') return r;
  }
  return r;
};
let s1, s2, case1, case2, originals1;

describe('ATO-3 on the real stack (recovery + notifications)', () => {
  it('the run has at least two account-takeover sellers with a bank change and a payout', async () => {
    const list = await attackedSellers();
    console.log(`[ato-3] ${RUN_ID}: ${plan.events.length} events, ${labels.length} labels, ${list.length} takeover labels with bank + payout`);
    expect(list.length).toBeGreaterThanOrEqual(2);
    [s1, s2] = [list[0].sellerId, list[1].sellerId];
    expect(s1).not.toBe(s2);
  });

  it('held path: freeze, attacker re-verify fails, owner passes, reset, guarded bank rollback, release, guarded unlock', async () => {
    const label = labels.find(l => l.sellerId === s1);
    let attackerDevice = null;   // the first attacker event that carries a device (a SIM-swap phone change via support has none)
    for (const id of label.eventIds) { attackerDevice = data(await db().getById('auth_events', 'event_id', id))?.deviceId ?? null; if (attackerDevice) break; }
    expect(attackerDevice).toBeTruthy();
    expect((await call('/held/cases', { body: { sellerId: s1 } })).status).toBe(401);                                // admin token alone
    expect((await call('/held/cases', { admin: false, reviewer: tokens.a, body: { sellerId: s1 } })).status).toBe(401);
    let r = await call('/held/cases', { reviewer: tokens.a, body: { sellerId: s1 } });
    expect(r.status).toBe(201);
    case1 = r.body.data.caseId;
    r = await call(`/held/cases/${case1}/freeze`, { reviewer: tokens.a });
    expect(r.body.data).toMatchObject({ step: 'FROZEN', status: 'IN_REVIEW' });
    expect(data(await db().getById('seller_identities', 'seller_id', s1)).state).toBe('RECOVERING');
    expect((await db().query('auth_sessions', "data->>'sellerId' = ?", [s1], 5000)).map(x => data(x)).filter(x => x.status === 'ACTIVE')).toEqual([]);
    const caseHolds = await new PayoutHoldStore({ getDb: getDbOps }).listByCase(case1);
    expect(caseHolds.length).toBeGreaterThan(0);
    expect(caseHolds.every(h => h.status === 'HELD' && h.caseBound === true)).toBe(true);
    expect((await call(`/held/cases/${case1}/reset`, { reviewer: tokens.a })).status).toBe(409);
    r = await call(`/held/cases/${case1}/reverify`, { reviewer: tokens.a, body: { claimantDevice: attackerDevice.slice(0, 12) } });
    expect(r.body.data).toMatchObject({ step: 'FROZEN', reverify: { outcome: 'failed', reason: 'claimant_not_verified' } });
    r = await reverifyUntilPassed('/held', case1);
    expect(r.body.data.step).toBe('REVERIFIED');
    expect((await call(`/held/cases/${case1}/reset`, { reviewer: tokens.a })).body.data.step).toBe('RESET');
    const groups = (await call(`/held/cases/${case1}/rollback-candidates`, { method: 'GET' })).body.data.groups;
    expect(JSON.stringify(groups)).not.toMatch(IDENTITY_VALUES);
    const entries = groups.flatMap(g => g.entries).filter(e => !e.compensated);
    const bankEventId = label.eventIds.find(id => plan.events.find(e => e.eventId === id)?.type === 'BANK_CHANGED');
    expect(entries.map(e => e.entryId)).toContain(`JRN-${bankEventId}`);
    originals1 = JSON.stringify((await db().query('account_change_journal', "data->>'sellerId' = ?", [s1], 5000)).map(data).filter(e => !e.compensates).sort((a, b) => a.entryId.localeCompare(b.entryId)));
    const ids = entries.map(e => e.entryId);
    expect((await call(`/held/cases/${case1}/rollback`, { reviewer: tokens.a, body: { entryIds: ids } })).body).toEqual({ success: false, error: 'second_reviewer_required' });
    r = await call(`/held/cases/${case1}/rollback`, { reviewer: tokens.b, body: { entryIds: ids } });
    expect(r.body.data).toMatchObject({ step: 'ROLLED_BACK', rollback: { bank: true } });
    expect((await call(`/held/cases/${case1}/rollback`, { reviewer: tokens.b, body: { entryIds: ids } })).status).toBe(409);
    r = await call(`/held/cases/${case1}/release`, { reviewer: tokens.a });
    expect(r.status).toBe(200);
    const idt = data(await db().getById('seller_identities', 'seller_id', s1));
    expect((await new PayoutHoldStore({ getDb: getDbOps }).listByCase(case1)).every(h => h.status === 'RELEASED' && h.releasedToLast4 === idt.bank.last4)).toBe(true);
    expect((await call(`/held/cases/${case1}/unlock`, { reviewer: tokens.a })).body.error).toBe('second_reviewer_required');
    expect((await call(`/held/cases/${case1}/unlock`)).status).toBe(401);
    r = await call(`/held/cases/${case1}/unlock`, { reviewer: tokens.b });
    expect(r.body.data).toMatchObject({ status: 'RESOLVED', step: 'UNLOCKED', outcome: 'recovered' });
    const after = data(await db().getById('seller_identities', 'seller_id', s1));
    expect(after.state).toBe('ACTIVE');
    expect(Math.abs(Date.parse(after.watchUntil) - (Date.now() + 14 * 86400000))).toBeLessThan(5 * 60000);
  });

  it('the journal stayed append-only: originals unchanged, every compensation points at one of them', async () => {
    const all = (await db().query('account_change_journal', "data->>'sellerId' = ?", [s1], 5000)).map(data);
    expect(JSON.stringify(all.filter(e => !e.compensates).sort((a, b) => a.entryId.localeCompare(b.entryId)))).toBe(originals1);
    const comps = all.filter(e => e.compensates && e.caseId === case1);
    expect(comps.length).toBeGreaterThan(0);
    const ids = new Set(all.map(e => e.entryId));
    for (const c of comps) expect(ids.has(c.compensates) && c.actor === 'analyst' && c.simulated === true).toBe(true);
  });

  it('funds-lost path: the settled attack payout under the rolled-back bank becomes funds_lost with one FUNDS_LOST risk event; abort keeps the account protected', async () => {
    let r = await call('/lost/cases', { reviewer: tokens.a, body: { sellerId: s2 } });
    case2 = r.body.data.caseId;
    await call(`/lost/cases/${case2}/freeze`, { reviewer: tokens.a });
    expect((await reverifyUntilPassed('/lost', case2)).body.data.step).toBe('REVERIFIED');
    await call(`/lost/cases/${case2}/reset`, { reviewer: tokens.a });
    const groups = (await call(`/lost/cases/${case2}/rollback-candidates`, { method: 'GET' })).body.data.groups;
    const bank = groups.flatMap(g => g.entries).filter(e => e.field === 'bank' && !e.compensated);
    expect(bank.some(e => e.funds?.settledCount > 0)).toBe(true);
    r = await call(`/lost/cases/${case2}/rollback`, { reviewer: tokens.b, body: { entryIds: bank.map(e => e.entryId) } });
    const fl = r.body.data.fundsLost;
    expect(fl.amountUsd).toBeGreaterThan(0);
    const re = data(await db().getById('risk_events', 'event_id', fl.riskEventId));
    console.log(`[ato-3] funds lost $${fl.amountUsd} (${fl.payouts} payout(s)); risk event ${fl.riskEventId}`);
    expect(re).toMatchObject({ domain: 'ato', eventType: 'FUNDS_LOST', sellerId: s2, runId: RUN_ID, simulated: true });
    expect(Object.keys(re.metadata).sort()).toEqual(['amountUsd', 'caseId', 'currency', 'journalEntryIds', 'payoutEventIds']);
    expect(JSON.stringify(re)).not.toMatch(IDENTITY_VALUES);
    r = await call(`/lost/cases/${case2}/close`, { reviewer: tokens.a, body: { outcome: 'aborted', reasonCode: 'owner_unreachable' } });
    expect(r.body.data).toMatchObject({ status: 'RESOLVED', step: 'CLOSED', outcome: 'aborted' });
    expect(data(await db().getById('seller_identities', 'seller_id', s2)).state).toBe('RECOVERING');
  });

  it('the recovered case labelled the seller\'s window action records (analyst outcome, run-tagged, source ato_recovery)', async () => {
    const c = data(await db().getById('cases', 'case_id', case1));
    const expected = (await db().query('ato_actions', "data->>'sellerId' = ?", [s1], 5000)).map(data).filter(a => a.ts >= c.recovery.windowStart && a.ts <= c.recovery.windowEnd);
    const ls = (await db().query('safety_labels', "data->>'caseId' = ?", [case1], 5000)).map(data);
    console.log(`[ato-3] labels ${ls.length} for ${expected.length} window action records of the recovered seller`);
    expect(c.recovery.labels).toMatchObject({ status: 'written' });
    expect(ls.length).toBe(expected.length);
    for (const l of ls) expect(l).toMatchObject({ source: 'ato_recovery', label: 'violation', predicted: true, runId: RUN_ID, simulated: true, verdictId: expect.stringMatching(/^ACT-/), policyId: expect.stringMatching(/^TS-ATO-/) });
  });

  it('every step was audited through the real sanitiser, with no identity values', () => {
    const steps = audit.events.filter(e => e.type === 'account_security.recovery_step' && e.refs[0] === case1).map(e => e.summary.action);
    expect([...new Set(steps)]).toEqual(['open', 'freeze', 'reverify', 'reset', 'rollback', 'release', 'unlock']);
    expect(audit.events.filter(e => e.type === 'account_security.funds_lost' && e.refs[0] === case2)).toHaveLength(1);
    expect(audit.events.filter(e => e.type === 'account_security.payout_hold_changed').length).toBeGreaterThan(0);
    expect(JSON.stringify(audit.events)).not.toMatch(IDENTITY_VALUES);
  });

  it('notifications: every row SENT to @example.test; Mailpit holds the run\'s messages with no links or secrets', async () => {
    expect(await notifier.drain({ timeoutMs: 120000 })).toBe('drained');
    await sleep(1000);
    const rows = await new NotificationStore({ getDb: getDbOps }).listByRun(RUN_ID);
    console.log(`[ato-3] notifications ${rows.length}: ${JSON.stringify(rows.reduce((m, r) => ({ ...m, [`${r.kind}:${r.status}`]: (m[`${r.kind}:${r.status}`] || 0) + 1 }), {}))}; notifier ${JSON.stringify(notifier.status())}`);
    expect(rows.filter(r => r.status !== 'SENT')).toEqual([]);
    for (const k of ['account_locked', 'recovery_step', 'recovery_complete']) expect(rows.some(r => r.kind === k)).toBe(true);
    expect(rows.every(r => /@example\.test$/i.test(r.recipient))).toBe(true);
    const msgs = await mail.searchRun(RUN_ID);
    expect(msgs.length).toBeGreaterThanOrEqual(Math.min(rows.length, 500));
    for (const m of msgs.slice(0, 25)) {
      const full = await mail.getMessage(m.ID);
      expect(String(full.Text)).not.toMatch(LINKISH);
      expect(String(full.Text)).not.toMatch(IDENTITY_VALUES);
      for (const to of full.To || []) expect(to.Address).toMatch(/@example\.test$/i);
    }
  });

  it('nothing reached the WebSocket bus', () => {
    expect(leaked).toEqual([]);
  });

  it('no policy, containment or control change (exact: no auto-demoter runs in this suite)', async () => {
    const after = await snapshotSafety(db());
    expect(after.policies).toEqual(before.policies);
    expect(after.manifests).toBe(before.manifests);
    expect(after.controls).toBe(before.controls);
  });

  it('cleanup removes every row of the run and its Mailpit messages; the reviewers go; production tables are back to baseline', async () => {
    server.close();
    await ing.stop();
    await prevention.stop({ timeoutMs: 5000 });
    await notifier.drain({ timeoutMs: 30000 });
    notifier.stop();
    const res = await cleanupRun({ getDb: getDbOps, runId: RUN_ID, mailbox: mail });
    console.log(`[ato-3] cleanup ${JSON.stringify(res)}`);
    expect(res.mailpit).toMatchObject({ error: null });
    expect(res.mailpit.deleted).toBeGreaterThan(0);
    expect(res).toMatchObject({ cases: 2, risk_events: 1 });
    const left = await countRunRows({ getDb: getDbOps, runId: RUN_ID });
    expect(Object.values(left).every(n => n === 0)).toBe(true);
    expect(await mail.searchRun(RUN_ID)).toEqual([]);
    for (const id of reviewerIds) await db().delete('safety_reviewers', 'reviewer_id', id);
    reviewerIds.length = 0;
    expect(await countTables(db(), OTHER_TABLES)).toEqual(countsBefore);
  });
});
```

- [ ] **Step 3: Docs** — `CLAUDE.md`: add `## ATO — recovery & notifications (ATO-3)` after the ATO-2 section. Cover:
- **Spec / plan:** spec path · this plan · `.superpowers/sdd/2026-12-13-ato-3-recovery-notifications/`.
- **Scope:**
  - Analyst recovery and seller notifications.
  - No policy rows, modes, containment or controls changed. Recovery is outside the policy layer: no kill-switch gate, analyst-only.
  - $0 (no LLM path).
- **Migration 024:**
  - Adds `seller_notifications` plus the recovery indexes, and is mirrored in `init-postgres.sql`. It needs 023.
  - Without it, notifications are OFF (`migration_024_missing`) and recovery still works.
- **Recovery cases:**
  - Representation: `type: 'account_security'`, `checkpoint: 'ATO_RECOVERY'`, `CASE-ATO-<12 hex>`. The generic case-queue status/assign routes answer 409 `recovery_case_managed`. Without the token, recovery data is redacted.
  - The checklist and state machine (core `recovery-machine.js`), the steps and what each does.
  - Second reviewer (unlock, bank rollback, false-positive close after freeze). The admin token alone is not a reviewer.
  - Per-case lock (single gateway).
- **Freeze:**
  - RECOVERING, sessions revoked, case-bound holds (sentinel expiry; the 72 h sweeper never sees them), and the payout snapshot.
  - Ingestion blocks the six sensitive types while RECOVERING; a blocked payout is never paid. Logins get revoked sessions.
- **Re-verify:**
  - The simulated verifier (gateway-injected, simulated identities only; same failure reason for attacker and owner).
  - The analyst attestation codes for live identities. ≤ 5 attempts.
- **Reset:** password, MFA (analyst journal entry `JRN-RS-…`), and devices except the confirmed ones.
- **Rollback:**
  - Candidates grouped by session. Compensations `JRN-RB-<sha(entryId)>`, one per entry ever; a same-case retry is idempotent.
  - The bank details are always restored. Settled payouts (24 h settlement, `ato-recovery-v1`) become `funds_lost`: one `RE-ATO-FL-…` risk event, written directly (no WS, no profile recalculation).
- **Release / unlock / close:**
  - Holds are released to the restored account (`releasedToLast4`).
  - Unlock sets `watchUntil` = +14 d. The watch boost (`ato-watch-v1`) is capped at grey, steps up sensitive changes, never routes to review, and in shadow changes would-have records only.
  - False positive vs abort.
- **Labels:**
  - Recovered → `violation`, false positive → `benign`, one per window action record (`verdictId = actionId`, `source: 'ato_recovery'`, run-tagged).
  - The auto-demoter then refreshes `metrics.production` on the TS-ATO rows (no mode change).
- **Notifications:**
  - Kinds and the shadow table (ruling 13). The previous address on email changes. The 1 h staleness guard.
  - Templates (no links, no secrets, masked values). `@example.test` only.
  - The retry queue (500, 3 attempts, 2/10/60 s backoff, 10 s attempt timeout, concurrency 2). Statuses QUEUED/SENT/FAILED/REJECTED/DROPPED. The open `/status.notifications` counters.
  - Mailpit (13th service; 127.0.0.1:1025 SMTP, :8025 UI/API; `X-Tags` run tag; cleanup deletes the run's messages).
- **Appeals:** the `ato_lock` target, routing, prior reviewers include the case reviewers, and nothing is automatic on overturn.
- **API:** `/api/ato/security/recovery/*` (routes, gates), open `/status.notifications` + `/status.recovery`, `/overview.recovery`.
- **UI:** `/ato/recovery`.
- **Carry-overs fixed:** REVIEW → PENDING_REVIEW + case; invalid `ato` KB write removed; holds by case / timeline case holds.
- **Known limits:**
  - The in-memory delivery queue (QUEUED rows after a crash stay QUEUED; no replay).
  - A SENT-status write failure is counted, not retried (avoids double send).
  - The per-case and per-seller locks are in-process (single gateway).
  - Aborted cases keep the account RECOVERING and their holds bound until a new case.
  - Phone changes notify by email (no SMS).
  - Labels from simulated runs feed promotion evidence until cleanup (and refresh the TS-ATO `metrics.production`).
  - Mailpit storage is ephemeral (no volume).
  - Watch-boosted events are not reviewed by the agent.
- **Tests:**
  - Unit: the Global Constraints command.
  - Integration (gateway stopped; Mailpit up; 022–024): `npm run test:integration:ato` (ATO-1 + ATO-2 + ATO-3).

- [ ] **Step 4: Unit verification** (report counts)
  - The unit command in Global Constraints: all green.
  - `npx vite build`: success.
  - Whole-repo `npx vitest run` vs `$SCRATCH/ato3-vitest-baseline.txt`: report only new failures.
  - `npm run ato:evaluate-prevention -- --help` shows `--watch`, and `npm run ato:simulate -- --help` mentions the Mailpit cleanup.
  - `node -e "import('./backend/services/ato/boot.js').then(() => import('./backend/services/ato/recovery-api.js')).then(() => console.log('ok'))"` prints `ok`.

- [ ] **Step 5: Commit**

```bash
git add backend/services/ato/__tests__/ato-3.integration.js backend/services/ato/__tests__/helpers/stack.js backend/services/ato/__tests__/helpers-stack.test.js CLAUDE.md
git commit -m "test(ato): ATO-3 integration on the real stack (two recoveries with real reviewer tokens, funds_lost, Mailpit delivery, cleanup); docs

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 16b (controller only): Mailpit up, migration 024, gateway restart, live run with notifications, live recovery walk, verification, results commit

Paid ceiling: **$0**. No ATO-3 path calls an LLM. The live run's grey reviews are ATO-2 behaviour and stay under the ATO-2 caps: set `ATO_AGENT_REVIEW=false` in the gateway's environment for this run only if the controller wants a strict $0 (never edit `.env`). Otherwise report the review spend as ATO-2 spend.

- [ ] **Step 1: Mailpit up and its API details verified** (the approved 13th service; ruling 23)

```bash
cd /Users/ranakhan/ClaudeCodeTest/fraud-detection-dashboard
docker compose up -d mailpit
docker compose ps mailpit                                   # healthy (healthcheck /mailpit readyz)
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8025/api/v1/messages?limit=1    # 200
lsof -nP -iTCP:1025 -sTCP:LISTEN | grep -q 127.0.0.1 && echo 'SMTP loopback only'
node --input-type=module -e "
import nodemailer from 'nodemailer';
const t = nodemailer.createTransport({ host: '127.0.0.1', port: 1025, secure: false, ignoreTLS: true });
await t.sendMail({ from: 'probe@example.test', to: 'probe@example.test', subject: 'ato-3 probe', text: 'probe', headers: { 'X-Tags': 'ato-probe' } });
const s = await (await fetch('http://127.0.0.1:8025/api/v1/search?query=' + encodeURIComponent('tag:ato-probe'))).json();
const id = s.messages?.[0]?.ID; const m = await (await fetch('http://127.0.0.1:8025/api/v1/message/' + id)).json();
console.log('found', s.messages?.length, 'keys', Object.keys(m).filter(k => ['ID','To','Text','Tags'].includes(k)).join(','), 'to', m.To?.[0]?.Address);
await fetch('http://127.0.0.1:8025/api/v1/messages', { method: 'DELETE', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ IDs: [id] }) });"
```

Expect `found 1 keys ID,To,Text,Tags to probe@example.test`. If the tag search finds nothing, the X-Tags assumption fails: record it. Cleanup then relies on the recipient fallback (ruling 23), and `ato-3.integration.js`'s `searchRun` assertions need the fallback. Fix that in a follow-up before step 6.

- [ ] **Step 2: Apply migration 024** (needs 023)

```bash
docker exec -i fraud-detection-dashboard-postgres-1 psql -U fraud_user -d fraud_detection < backend/shared/common/migrations/024-ato-recovery.pg.sql
docker exec -i fraud-detection-dashboard-postgres-1 psql -U fraud_user -d fraud_detection < backend/shared/common/migrations/024-ato-recovery.pg.sql   # idempotent
PSQL="docker exec fraud-detection-dashboard-postgres-1 psql -U fraud_user -d fraud_detection -At"
$PSQL -c "select count(*) from seller_notifications"                    # 0
$PSQL -c "select indexname from pg_indexes where indexname in ('idx_ato_payout_holds_case','idx_cases_checkpoint_created','idx_cases_run','idx_risk_events_run','idx_safety_labels_run','idx_seller_notifications_run') order by 1"   # 6 rows
```

- [ ] **Step 3: Restart the gateway from the repo root**

Expect in the log:
- `[ato] ingestion on …`;
- `[ato] notifications on (smtp 127.0.0.1:1025)`;
- `[ato] prevention on (policy modes from the registry)`;
- `[ato] recovery on (verifier: simulated identities only)`;
- `[safety] Initialized: 29 policies …` (no new policy).

`curl -s localhost:3001/api/ato/security/status | jq '.data | {notifications, recovery}'` shows both enabled.

Snapshot rule (ruling 25):

```bash
$PSQL -c "select policy_id, data::text from safety_policies order by 1" > "$SCRATCH/ato3-policies-after-boot.txt"
diff "$SCRATCH/ato3-policies-after-boot.txt" "$SCRATCH/ato3-policies-before.txt" && echo "29 policies byte-identical after boot"
$PSQL -c "select agent_id, data::text from capability_manifests order by 1" | diff - "$SCRATCH/ato3-containment-before.txt" && echo "containment identical"
$PSQL -c "select data from safety_controls where control_id='global'" | diff - "$SCRATCH/ato3-controls-before.txt" && echo "controls identical"
```

- [ ] **Step 4: Watch measurement (free)** — `npm run ato:evaluate-prevention -- --seeds 401,402,403,404,405,406 --posture as_configured --watch both`.
  - Record benign high (identical for none/all, ≤ 2%), benign grey and would-be step-ups for both.

- [ ] **Step 5: Live run with notifications**
  - Run `npm run ato:simulate -- --seed 1313 --minutes 60 --sellers 30 --wait`, then wait 60 s.
  - `$PSQL -c "select data->>'kind', data->>'status', count(*) from seller_notifications where data->>'runId' = '<runId>' group by 1,2 order by 1,2"`:
    - every row is `SENT`;
    - kinds are only `new_device_sign_in` / `*_changed` (no `step_up_issued`, `account_locked` or `recovery_*` yet);
    - no `REJECTED`.
  - Mailpit: `curl -s "http://127.0.0.1:8025/api/v1/search?query=tag:ato-run-<runid lower-case>&limit=1" | jq .messages_count` equals the SENT count.
  - Spot-check 3 message texts (no `http`, `://`, `btok_`, full addresses other than the recipient).
  - `/status.notifications`: `failed 0, dropped 0`.

- [ ] **Step 6: Live recovery walk through the gateway** (two reviewer tokens; values never printed)
  - Make sure two active reviewers exist (`npm run safety:reviewers -- list`; add `ato3-a` / `ato3-b` with the CLI if needed). The CLI writes each token to a 0600 file.
  - Load the tokens into shell variables from those files without echoing them (`RA=$(cat "$FILE_A")`), and `ADM` from `.env` with `grep '^SAFETY_ADMIN_TOKEN=' .env | cut -d= -f2-` inside a subshell. Never echo any of them.
  - Pick one attacked seller of the live run from `ato_ground_truth` (controller-only read): a takeover label with BANK_CHANGED.
  - Walk the steps:
    1. `POST /api/ato/security/recovery/cases` (RA);
    2. `/freeze` (RA);
    3. `/reverify` with the attacker device prefix → failed;
    4. `/reverify` (RA) until passed;
    5. `/reset` (RA);
    6. `GET …/rollback-candidates`;
    7. `/rollback` (RA) with the bank entry → 403;
    8. `/rollback` (RB) → 200;
    9. `/release` (RA);
    10. `/unlock` (RA) → 403;
    11. `/unlock` with the admin token only → 401;
    12. `/unlock` (RB) → 200.
  - Record each status code and the case's final view.
  - Check:
    - `safety_audit_log` since the Task 0 seq: `account_security.recovery_step` entries for every step, with summaries containing no `@`, `btok_` or phone numbers; `payout_hold_changed` with `caseBound`.
    - `safety_labels` for the case: `source = 'ato_recovery'`.
    - `seller_notifications` for the case: `account_locked`, `recovery_step` ×N, `recovery_complete`, all SENT and visible in Mailpit.
    - The identity: `ACTIVE`, `watchUntil` ≈ +14 d.
    - The open `/overview` `recovery` counts (no ids).
    - `GET /api/cases/<caseId>` without the token is redacted; `PATCH …/status` with the token → 409.
  - WS privacy: a `*` subscriber during the walk sees no `CASE-ATO-`, `NTF-`, `JRN-RB-`, seller id or identity values.
  - Keep this case: it is the UI fixture and the first real promotion evidence. Note that the auto-demoter will add `metrics.production` to the TS-ATO rows on its next hourly tick (ruling 16).

- [ ] **Step 7: UI** (headless browser, admin token only in the browser's localStorage as the existing pages use it; never logged):
  - `/ato/recovery` lists the case.
  - The detail shows the checklist all done, holds released `to ****NNNN`, and the notification log with masked recipients.
  - The sidebar shows "Recovery Cases".

- [ ] **Step 8: Integration**
  - Stop the gateway. Run `npm run test:integration:ato` (ATO-1 + ATO-2 + ATO-3; Mailpit up) and report the `[ato-3]` lines. Restart the gateway.

- [ ] **Step 9: Snapshots at the end** (ruling 25):
  - `diff <(…policies now… | stripped of TS-ATO metrics.production) <(…before…)`: the 25 non-ATO rows byte-identical, and the 4 TS-ATO rows identical without `metrics.production`.
  - Containment and controls are identical.
  - Row counts vs `ato3-rowcounts-before.txt`: `sellers`, `ato_events`, `profile_updates`, `payouts` and `seller_risk_profiles` unchanged. `cases` +1, `safety_labels` +N and `risk_events` +0/+1 come from the kept walk; `safety_reviewers` +0/+2. Report each.

- [ ] **Step 10: Record results and commit**

Add the real numbers to the ATO-3 section of `CLAUDE.md`:
- the Mailpit verification;
- migration and boot lines;
- the snapshot verdicts;
- the watch measurement;
- the live run notifications by kind and status;
- the recovery walk (status codes, funds held, labels, audit entries);
- WS, UI and integration results;
- spend.

```bash
git add CLAUDE.md
git commit -m "docs(ato): record ATO-3 real results (Mailpit delivery, live recovery walk, watch measurement, integration)

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

## Open questions and spec conflicts (recommended rulings)

1. **Policy-row byte-identity vs promotion evidence (R1 vs R9).** Recovery labels make the scheduled auto-demoter write `metrics.production` on the four `TS-ATO-*` rows. No mode can change: shadow has no demotion step.
   - *Ruling 16:* accept the evidence refresh and compare those rows without `metrics.production`.
   - *Alternative:* skip labels for simulated cases. Then no evidence ever accrues on this platform.
2. **"A bank change with a settled payout cannot be rolled back."**
   - *Ruling 7:* restore the bank details anyway and record the settled money as `funds_lost`. Leaving the attacker's account in place would pay them again.
   - *Alternative:* skip the bank compensation and record `funds_lost` only.
3. **Recovery case "type".**
   - *Ruling 2:* `type: 'account_security'` + `checkpoint/caseKind: 'ATO_RECOVERY'`, which reuses the gate, redaction and hold validation.
   - *Alternative:* `type: 'ato_recovery'`, which needs three code paths extended.
4. **Status counters open or admin.**
   - *Ruling 15:* open whitelisted counters (ATO-2 precedent).
   - The brief says "admin status". Moving `/status.notifications` and `/status.recovery` behind `adminRead` is a one-line change if the controller prefers.
5. **Notification volume.**
   - Every simulated new-device sign-in and change within 1 h sends a real message to Mailpit. A 30-seller run produced roughly dozens of such events in ATO-2's live run, an estimate only; 16b reports the real count.
   - If the count is too noisy, the controller can raise the staleness guard or add a per-seller daily cap. This is not implemented, to keep "every message recorded" simple.
6. **Abort leaves the account frozen.**
   - *Ruling 3:* an aborted case keeps the account RECOVERING with bound holds, because the owner was not verified.
   - *Alternative:* abort restores the prior state. Rejected: it would hand a possibly taken-over account back.
7. **Mailpit API assumptions** (ruling 23): the tag search, the message JSON fields and `readyz` are verified in 16b step 1 before the integration runs. The client has a recipient fallback for cleanup.

## Self-review (writing-plans checklist)

**Spec coverage:**

| Spec / brief item | Task |
|---|---|
| §1 analyst recovery with second reviewer, audited | 2, 8, 9, 11, 16a |
| §1 real email to Mailpit + in-app record | 1, 4, 14, 15, 16b |
| §2 ATO-3: recovery cases and checklist | 2, 8, 9 |
| §2 ATO-3: change-journal rollback | 9 |
| §2 ATO-3: second reviewer | 2, 9, 11 |
| §2 ATO-3: Mailpit + `seller_notifications` | 1, 4, 14 |
| §2 ATO-3: `ato_lock` appeals target | 12 |
| §2 ATO-3: Recovery Cases page | 15 |
| §2 ATO-3: $0 | ruling 24 |
| §8 freeze (RECOVERING, revoke, hold, block) | 5, 7, 8 |
| §8 re-verify (simulator decides; attacker fails) | 8, 10 |
| §8 reset (password, MFA, devices except confirmed) | 8 |
| §8 rollback grouped by session, compensating entries, funds_lost | 7, 9 |
| §8 release to restored account | 7, 9 |
| §8 unlock + 14-day watch (boost + step-up) | 6, 9 |
| §8 notifications: events, previous contact, retry queue, failure counter, never blocks, no secrets/links, @example.test | 3, 4, 5, 11 |
| §11 Recovery Cases page, admin data behind the token, masked lists | 11, 15 |
| §12 unit: journal compensations, recovery guards, second reviewer, notification retry/isolation, label wall | 2, 3, 4, 8, 9, 10 |
| §12 integration on production stack incl. Mailpit; no policy/containment/control change; cleanup by runId | 16a, 16b |
| §13 constraints | Global Constraints |
| R1 no policy rows / modes | rulings 1, 16, 20; 16a/16b snapshots |
| R2 core machine, case queue, audit, tokens, second reviewer incl. admin-alone test, case-bound freeze hold, block during RECOVERING | 2, 5, 7, 8, 9, 11 |
| R3 rollback, append-only test, funds_lost risk event, settled definition, double rollback | 7, 9 |
| R4 simulated verifier, label wall, analyst path | 8, 10 |
| R5 unlock watch, declarative boost, measured | 6, 9 |
| R6 appeals `ato_lock` | 12 |
| R7 Mailpit, nodemailer (present), table, retry queue, templates, domain guard, env | 1, 3, 4, 14 |
| R8 shadow decision table, runId cleanup, Mailpit cleanup | rulings 13, 17; 4, 14 |
| R9 labels from analyst outcomes | 9 |
| R10 carry-overs a/b/c | 13, 7 |
| R11 UI | 15 |
| R12 integration + live | 16a, 16b |
| R13 ≤ 16 units | ruling 1 |
| Lessons: open-route/WS/Kafka/observability leaks | 11 (whitelists, masked admin views, counts-only overview), 16a/16b WS checks; no new WS event; risk event written without the bus |
| Lessons: failure isolation / boot without migration | 3, 4, 5, 11 (attach* code-only reasons, `migration_024_missing`) |
| Lessons: vacuous tests | each Step 2 names the expected failure; the integration asserts counts > 0 and exact baseline equality |
| Lessons: duplicated helpers (F5) | `errorCode` moved to core; `identityFieldValue`; `holdChangeAuditEvent`; `normalizeReviewer` reused; constants-once extended |
| Lessons: interfaces verified on main | Task 0 list |
| Lessons: label leakage | same failure reason in the verifier; no attack vocabulary in reasons; label wall entries |
| Lessons: insertion order | every limited query bounds ts/createdAt/expiresAt, or reads exhaustively (`queryAllWhere`) |
| Lessons: dedupe keys that move | compensation id per original entry (never per case); notification id per (kind, source, recipient); case hold id per (case, event) |
| Lessons: live mutation only where it applies | ingestion blocking only for RECOVERING identities; executor step-up notification only for applied challenges; recovery mutations need both tokens |

**Placeholder scan:**
- Every code step has complete code or an exact edit with its anchor.
- The Mailpit image tag is a verified-in-Task-0 pin (ruling 23).
- The real-world numbers come from Task 6 (watch measurement) and 16b.

**Type and name consistency:**
- `planTransition({ step, action, actor, firstReviewer, sensitive })` (Task 2) is used by `RecoveryService._transition` (Task 8).
- `DeliveryQueue({ deliver, onSettled, config })` and `status()` keys (Task 3) are used by `SellerNotifier` (Task 4), and its `status()` keys match `NOTIFICATION_STATUS_KEYS` (Task 11).
- `SellerNotifier.onAuthEvent(event, { identityBefore, deviceNew })` (Task 4) is called by `AtoIngestion._notify` (Task 5). `onStepUpIssued({ challenge, identity })` is called by `ActionExecutor._notifyStepUp` (Task 5). `onRecovery({ kind, step, sourceRef, caseId, identity, at, caseRef, watch })` is called by `RecoveryService._notify` (Tasks 8, 9).
- `prevention.handle(stored, { raw, watchUntil })` (Task 5) is consumed by `AtoPrevention._handle` (Task 6), with `applyWatch` → `decision.watchVersion` → the executor record `watchVersion`.
- `PayoutHoldStore.bindToCase / createCaseHold / releaseByCase / listByCase / listHeldBySeller / listCaseBoundBySeller`, `caseHoldIdFor`, `CASE_BOUND_EXPIRES_AT` and `holdChangeAuditEvent` (Task 7) are used by Tasks 8, 9, 11 and the API.
- `classifyPayouts` / `payoutsUnderBank` / `RECOVERY_CONFIG` (Task 7) are used by Tasks 8, 9, 16a.
- `RecoveryService` methods `open/freeze/reverify/reset` (Task 8), `rollbackCandidates/rollback/release/unlock/close` (Task 9) and `listCases/detail` (Task 11) are called by `recovery-api.js` (Task 11), which also exposes `s.notifications` / `s.getDb`.
- `recoveryCaseView/recoveryListView` (Task 8), `candidateGroupsView` (Task 9) and `notificationView` (Task 11) are used by the router and the UI field names (`step`, `outcome`, `history[].to`, `holds[].caseBound`, `releasedToLast4`, `notifications[].recipient`).
- `createSimulatedIdentityVerifier` (Task 10) matches the verifier contract `verify({ caseId, accountId, attempt, claimantDeviceId, identity }) → { status, reason, confirmedDeviceIds }` (Task 8). It is injected via boot `createVerifier` (Task 11), and `kind: 'simulated'` feeds `RecoveryService.status().verifier`.
- `runTagFor(runId)` (Task 4) is used by `mailpit.js` (Task 14) and the integration (16a).
- `RECOVERY_CHECKPOINT`, `RECOVERY_LABEL_SOURCE`, `RECOVERING_BLOCK` and `BLOCKED_WHILE_RECOVERING` (Task 1) are used by Tasks 5, 8, 9, 11, 12.
- `NOTIFICATION_TABLES` / `SHARED_RUN_TABLES` (Task 1) are used by cleanup (Tasks 1, 14) and 16a.
