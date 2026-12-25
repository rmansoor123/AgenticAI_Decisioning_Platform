# Payments P2 — Prevention (`PAYMENTS_PACK` in Shadow, Mode-Aware Executor with Liability-Shift Pricing, Time-Boxed Velocity Holds, Capped Grey-Zone Agent via an Adapter, Offline Prevention Evaluation, Actions on the Overview) — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Every scored checkout is run through four checkout-friction policies (`TS-PAY-3DS`, `TS-PAY-DECLINE`, `TS-PAY-VELOCITY-HOLD`, `TS-PAY-REVIEW`) registered in the existing policy registry **in `shadow`**, so live traffic writes only would-have records, each carrying the liability carrier under the 3-D Secure liability shift and the amount at risk; grey-band checkouts can be reviewed by a capped, raise-only, private-scope agent (off by default); an offline, $0 evaluation prices each policy's fraud dollars blocked against its friction on calibration seeds and reports once on fresh held-out seeds; the Overview shows action counts. Nothing is challenged, declined, held or reviewed for real: only the user promotes.

**Architecture:**
- `backend/agents/core/payment-risk/actions.js` (domain-neutral, pure): action and outcome vocabulary, `outcomeFor(mode)`, `liabilityOf(issuer)`, `selectActions(...)`, `validateActionsConfig`, `expiresAtOf`, `holdActive`, `preventionStateOf`, `agentBand`, cents helpers.
- `backend/agents/core/private-agent-view.js` (domain-neutral): the private-scope event whitelist and code-only trace / decision-log views as reusable helpers (ATO keeps its own frozen copy).
- `backend/services/payments/`:
  - `policies/payments-pack.js` — `PAYMENTS_PACK` (4 action policies, shadow, non-content scope); `policies/register-pack.js` registers it at boot right after `initSafety` through the bootstrap's own pack path (`mergePacks` validation, then `registry.register` per policy).
  - `config/pay-actions-v1.json` + `actions-config.js` — the versioned decision rules and velocity-hold triggers.
  - `action-store.js` (`ActionStore`, `HoldStore`), `executor.js` (`PaymentsExecutor`: mode resolution, forced shadow, idempotent per (checkout, policy), holds, liability settle, audit rollup).
  - `prevention.js` (`PaymentsPrevention`: pass 1 at the commit marker, liability settle on issuer merge, pass 2 after an agent raise), wired into `ingestion.js` and `boot.js`.
  - `agent/review-context.js`, `agent/bounded-tools.js`, `agent/grey-review-agent.js` (`PaymentsGreyReviewAgent extends PaymentRiskAgent`, the adapter), `review.js` (`PaymentsGreyReviewer`: caps, budget, private scope).
  - `overview.js`, `status-view.js`, `api.js` extended (counts only on open routes; masked actions on the admin Checkouts route).
- `backend/evaluation/payments/`: `prevention-eval.js`, `prevention-metrics.js`, `prevention-eval-cli.js`, `config/pay-prevention-v1.json`, `reports/prevention/`; `seeds.js` gains held-out **1501–1506**.
- Migration 027 (`027-payments-prevention`): `pay_actions`, `pay_holds`.
- Gateway: `registerPaymentsPack({ registry })` right after the (unchanged) `initSafety` call; `startPaymentsServices` receives `getSafetyRuntime`; the router receives `getRegistry`.
- UI: Payments Overview gains a "Prevention (shadow)" card; Payment Checkouts gains Actions and Agent columns.

**Tech Stack:** Node.js ES modules, Express, PostgreSQL 16 via `db_ops` (database factory), KafkaJS through the existing streaming factory, the existing `PolicyRegistry` / `SafetyControls` / audit log / `SafetyBudget` / `SafetyRateLimiter` / cost tracker / `runPrivate`, the existing `PaymentRiskAgent` (wrapped, unmodified), vitest 4; React 19 + Tailwind + lucide-react. No new dependency, no Docker change, no Python.

**Spec:** `docs/superpowers/specs/2026-12-16-payments-risk-design.md`. P2 scope:
- §1 success criteria: checkout actions are policies in the existing registry, start in `shadow`, promoted only by the user; every would-have action records the liability carrier under the 3-D Secure liability shift and the amount at risk.
- §2 row P2 (paid ≤ $2, controller-only, capped).
- §4 `pay_actions`; the agent score stored beside the deterministic score in `pay_scores`, versioned.
- §6 `PAYMENTS_PACK` (30 → 34 policies), executor mode semantics (shadow → would-have only; kill switch, null or unreadable controls force shadow), grey-zone agent (adapter around `payment-risk-agent`, grey only, real LLM, paid, capped, raise-only, private scope, code-only fail-open, bounded database-factory reads).
- §9 (risk events: decision recorded in plan-writer ruling 19), §10 (actions on the Overview), §11 (unit, adversarial, integration, live), §12 (global constraints).
- Not in P2: disputes and losses (P3), the model, Redis / Neo4j campaign signals and the benchmark (P4), `TS-PAY-MODEL` (P4).

Prior plans whose structure is mirrored: `docs/superpowers/plans/2026-12-16-payments-1-checkout-signals.md` (Global Constraints, Task 0, final split) and the closest analogue `docs/superpowers/plans/2026-12-13-ato-2-prevention-kill-chain.md` (pack registration, executor, mode semantics, agent adapter, prevention evaluation; ledger `.superpowers/sdd/2026-12-13-ato-2-prevention-kill-chain/progress.md`). P1 lessons come from the CLAUDE.md section "Payments — checkout identity & signals (P1)" (Known limits and parked items) and the P1 plan's rulings; the P1 SDD workspace was removed when P1 merged to `main` @ `81ff8b3`.

**Coverage of the spec:**

| Spec item | Task |
|---|---|
| §6 `PAYMENTS_PACK`: four policies, registered through the existing bootstrap, all `shadow`, 30 → 34 | 2, 12b |
| §6 executor mode semantics; kill switch / null / unreadable controls force shadow; only the user promotes | 4, 5 |
| §1 liability carrier + amount at risk on every would-have record | 3, 4, 5 |
| §4 `pay_actions` (runId, simulated, idempotent migration, init block, boot without it, cleanup by runId) | 1, 5 |
| §4 agent score beside the deterministic score in `pay_scores`, versioned | 7 |
| §6 grey-zone agent via an adapter: grey only, real LLM, capped, raise-only, private scope, code-only fail-open, bounded reads | 6, 7, 12b |
| Prevention evaluation (fraud $ blocked, challenges / 1,000 legitimate, false declines, review load, liability by carrier) | 8, 9 |
| §9 risk events / risk-profile wiring (deferred from P1) | 5 (ruling 19) |
| §10 actions on the Overview (open, counts only); Checkouts (admin, masked) | 10, 11 |
| §11 unit, adversarial money + identity paths, integration, live | every task, 12a, 12b |
| §12 global constraints | Global Constraints |

## Controller rulings (binding, from the brief)

- **R1 Modes.** P2 adds exactly four policies through the existing pack bootstrap, each created in `shadow`; total 30 → 34. The existing 30 policies, all containment modes and all controls stay byte-identical (controller snapshots before/after). No task and not the controller ever calls `/mode`, `/rollback`, `PATCH`/`POST /policies`, `POST /auto-demotion/run`; never `npm run eval:safety`. Only the user promotes. Bootstrap must be idempotent and must never overwrite an existing policy's mode.
- **R2 Executor.** Mode semantics mirror ATO-2: `shadow` writes only would-have records; kill switch on, null or unreadable controls/mode force `shadow` (fail-closed to shadow); enforce paths exist and are unit-tested but are never exercised live. "Executed" is defined precisely (effect on the simulated checkout only) and tests prove it cannot change anything outside payments tables. Every `pay_actions` row: policy id, action, mode at decision time, would-have vs executed, liability carrier (issuer vs merchant/platform under the 3-D Secure liability shift, from P1's stored 3DS outcome/flag), amount at risk, runId, simulated. Idempotent per (checkout, policy). Velocity hold is time-boxed with a defined expiry and target kind (card fingerprint / device key / BIN) — never a raw identity value.
- **R3 Grey-zone agent.** Adapter around `payment-risk-agent`, invoked only for grey-band checkouts; real LLM; raise-only (grey → high at most, never lower a score/band; the deterministic score is always stored and stands on any failure); code-only fail-open; private scope; bounded reads via the database factory. Prompt/inputs contain no PAN, token, fingerprint, hash, raw IP, device key or unmasked buyer id — only features, reasons and coarse context; test-enforced (pan-guard + identity-pattern scan of the built prompt). Hard caps: per-run call cap, per-process hourly cap, and a dollar cap enforced in code with the existing cost mechanism; off by default (env flag), so unit tests and subagents never call it. Agent score stored versioned beside the deterministic score. Label wall holds.
- **R4 Prevention evaluation** (offline, evaluation code, memory query db, $0 deterministic path): per policy and per pattern — fraud dollars that would have been blocked, 3-D Secure challenges per 1,000 legitimate checkouts, false declines, review-queue load, liability carried by platform vs issuer. Calibration/threshold choice only on calibration seeds 1101–1106; report on fresh named held-out seeds **1501–1506** once, honestly; no tuning on held-out. P1's stolen_card / reshipping_ring weakness is a baseline, not a P2 target.
- **R5 Risk-profile wiring** for merchant-keyed payments events: decided in plan-writer ruling 19 (keep deferring, with the reason); existing weights' values unchanged; a test proves the seller-level readers still never count buyer fraud as the merchant's own violation.
- **R6 Migration 027** (`pay_actions`, `pay_holds`; idempotent; init-postgres block; boot-without-migration isolation tested; cleanup by runId extended to the new tables).
- **R7 UI.** Overview gains action counts (open, counts only, existing cache/whitelist; no ids). Admin Checkouts shows the would-have actions per checkout (masked). No new WS event; dark Tailwind, lucide-react, React children only, existing token helpers.
- **R8 Paid ≤ $2**, controller-only, in 12b only, with the hard caps of R3 visible in the run output. Subagents never run paid, Docker, migration, gateway, real-model, real-Kafka or integration commands. Unit tests offline with stubs.
- **R9 Task 0 (controller):** confirm services, snapshot policies/containment/controls/audit/risk_events, record BASE. Implementers strictly one at a time. Every load-bearing claim about existing code gets a file:line. Sizing ≤ 16 tasks.
- All P1 Global Constraints still hold (production stack, database factory + awaited `db_ops`, ES modules, domain-neutral core with no buyer/seller/marketplace words, label wall, no PAN, secrets never printed, node from repo root, commit trailer exactly `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`, never `git add -f` under `.superpowers/`), for branch `feature/payments-2`. No Docker changes. ATO code untouched.

## Plan-writer rulings (for the controller to accept or reject)

1. **Task layout.** Task 0 (controller) + Tasks 1–11 + Task 12 (12a subagent / 12b controller) = 13 numbered units (≤ 16). Order: migration 027 (1), `PAYMENTS_PACK` + audit types + boot registration (2), core decision rules + actions config (3), stores + executor (4), prevention pipeline in ingestion and boot + R5 proof (5), agent adapter (6), capped reviewer + pass 2 + agent score (7), evaluation engine + metrics (8), threshold selection on calibration seeds + held-out report once (9), API (10), UI (11), integration + docs (12a), live verification + paid run (12b). Dependencies: 3→2; 4→1,2,3; 5→4; 6→3; 7→5,6; 8→5; 9→8; 10→5,7; 11→10; 12→all.

2. **The registry is used as-is; the pack is registered next to `initSafety`, not inside its call (R1, verified on main @ 81ff8b3).** `PolicyRegistry.register(def)` creates a new policy in `def.mode || 'shadow'` with one `policy.registered` audit entry and, for an existing id, only runs `_upgradeFromPack`, which returns early unless `packVersion` rose and never writes `mode` (`agents/core/safety/policy-registry.js:197-205`, `:207-227`; `normalizePolicy` default mode `:49`). `validatePolicy` needs `policyId`, `name`, `category`, a known mode, non-empty `scope.checkpoints` and known layers; it does not validate checkpoint or category names (`:54-80`). `initSafety` registers the agent pack, then `mergePacks(packs)` (refuses duplicate ids and detector overrides) and `registry.register(def)` for each pack policy (`bootstrap.js:234-252`, `:254-270`). The gateway's call is `initSafety({ getDb: getDbOps, packs: [MARKETPLACE_PACK, ATO_PACK] })` (`server.js:490`) and **ATO's own test pins that exact text** (`services/ato/__tests__/ato-pack.test.js:115`), so adding `PAYMENTS_PACK` to the array would require editing ATO code. Therefore `services/payments/policies/register-pack.js` `registerPaymentsPack({ registry })` runs the same two steps — `mergePacks([PAYMENTS_PACK], …)` validation against the live ids, then `registry.register(def)` per policy — immediately after `initSafety` returns (`server.js:491`, inside `if (safetyRuntime)`); the `initSafety` line stays byte-identical. Boot logs `[safety] Initialized: 30 policies … packs=[marketplace, ato]` then `[payments] PAYMENTS_PACK: 4 policies (4 new, shadow), registry now 34`; a re-boot logs `0 new`. A registration failure is logged by code and leaves prevention in its shadow fallback (`policy_not_registered`). `PAYMENTS_PACK` uses `scope: { checkpoints: ['payment_action'], contentTypes: ['checkout_event'] }`, `layers: ['rules']`, no `rules.detector`, `mode: 'shadow'`, `packVersion: 1`: no engine call ever passes `payment_action`, so no cascade, verdict or paid layer runs for them (ATO-2 ruling 2 precedent, `services/ato/policies/ato-pack.js:14-19`). Registration is idempotent; an operator-promoted row keeps its mode (tests copy `services/ato/__tests__/ato-pack.test.js:39-75`). **Known consequence:** `/api/trust-safety/governance/coverage` shows 4 `unmapped_subject` errors for `TS-PAY-*` until P4 maps PCI DSS / network rules (spec §8); P2 invents no mapping. Policy cards appear automatically.

3. **Mode semantics (R2; ATO-2 rulings 8 and the executor `services/ato/executor.js:80-106` mirrored, with the payments meaning of each mode):**

   | Resolved mode | Outcome | What it does |
   |---|---|---|
   | `shadow` | `would_have` | writes the `pay_actions` row only (velocity hold: also a `would_have` hold row) |
   | `flag` | `flagged` | row + one audit entry `payments.action_flagged`; no hold, no effect |
   | `escalate` | `review_queued` | row (with `preventionState: 'review_required'`, derived) + audit `payments.review_queued`; **no case-queue write in P2** (case-queue integration arrives with P3 disputes; open question 1) |
   | `block` | `executed` | row with `preventionState` (`declined` / `held` / `challenge_required` / `review_required`) + audit `payments.action_executed`; velocity hold also writes an `executed` hold row that makes later matching checkouts held |
   | `draft` / `retired` | — | nothing written (`policyOff`) |

   Forced shadow, each with a reason code on the row: no registry → `registry_unavailable`; policy missing → `policy_not_registered`; `registry.get` throws → `registry_unreadable`; kill switch on, controls null while a registry is present, a throwing controls getter or a missing/throwing `isKillSwitchOn` → `kill_switch` (the one fail-safe predicate `killSwitchOn`, `services/ato/constants.js:56-58`, imported unchanged); an unknown mode → `would_have` with `unknown_mode`. The gateway passes the real `SafetyControls` from the safety runtime (`bootstrap.js:272-273,343`).

4. **"Executed" is defined (R2).** There is no processor, gateway, issuer or card network, and the issuer simulator's result is an input event, not something the platform controls. An executed action therefore changes **only payments tables**: it is a `pay_actions` row with `outcome: 'executed'` and a `preventionState` naming its effect on that simulated checkout (`decline` → `declined`, `velocity_hold` → `held`, `require_3ds` → `challenge_required`, `manual_review` → `review_required`); a velocity hold additionally writes an `executed` `pay_holds` row, which makes later checkouts on the held target `held` (by event time). A checkout's effective prevention state is derived on read as the strongest executed state of its rows (`preventionStateOf`, precedence declined > held > challenge_required > review_required). **The executor writes `pay_actions` and `pay_holds` only** — never `pay_checkouts`, `pay_scores`, `pay_cards`, the legacy `payments` table, `cases`, `risk_events`, `sellers`, `transactions`, any `safety_*` table or Kafka — plus audit entries through `notifyAudit` (append-only governance record, never awaited). A recording-db test runs every mode × action through the executor and asserts the set of written tables ⊆ `{pay_actions, pay_holds}` and that no produce, publish or emit happened. Writing the derived state to `pay_checkouts` was rejected: pass 2 runs outside ingestion's serial loop and would race the issuer merge's read-modify-write of the same row.

5. **Liability carrier and amount at risk (R2, spec §1).** `liabilityOf(issuer)` (core, pure) maps P1's stored issuer result (`ingestion.js:36`: `decision`, `threeDS`, `liabilityShift`):
   - no issuer result yet → `{ carrier: 'pending', basis: 'issuer_pending' }`;
   - `decision` other than `approved` (declined, not_authorized) → `{ carrier: 'none', basis: 'not_authorized' }` (no authorisation, no chargeback exposure);
   - approved with `liabilityShift === true` and a 3-D Secure outcome in `LIABILITY_SHIFT_OUTCOMES` (`vocabulary.js:13`) → `{ carrier: 'issuer', basis: 'three_ds_shift' }`;
   - otherwise → `{ carrier: 'merchant', basis: 'no_shift' }` — `merchant` means the platform as merchant of record, the label P1's admin page already uses (`src/components/payments/CheckoutsTable.jsx:56`).
   The issuer event usually arrives after the checkout (P1 live: 706 of 708 merged after, 2 before — CLAUDE.md P1 results). Rows decided before the issuer result carry `pending`; the issuer merge calls `executor.settleLiability(checkout)`, which settles every `pending` row of that checkout once (idempotent; a row already settled from another issuer event id is counted as `liabilityConflicts`, never changed). `amountAtRisk` = the checkout amount in USD rounded to cents through integer cents; a non-finite, non-positive or over-`MAX_AMOUNT` amount (`vocabulary.js:19`) gives `amountAtRisk: null` and reason `amount_invalid` (never negative, never NaN).

6. **Idempotency per (checkout, policy) (R2).** `actionId = 'PAC-' + toLetters(sha256(policyId + ':' + checkoutId)).slice(0, 20)` (digit-free like every P1 id, `hashing.js:23`). One row per (checkout, policy), first decision wins: re-delivery, a retried ingest and pass 2 never add a second row for the same policy (counted `deduped`). This deliberately differs from ATO's per-outcome keys (`services/ato/executor.js:64-68`) because the brief fixes the key; consequence (documented): a checkout decided in shadow is not re-decided after a later promotion.

7. **Decision rules (`pay-actions-v1`, priors; spec §6).** Declarative JSON, versioned, validated at load against the feature ids and the band vocabulary:
   - `require_3ds` (`TS-PAY-3DS`): effective band `grey`, `minAmount` 0;
   - `manual_review` (`TS-PAY-REVIEW`): effective band `high`;
   - `decline` (`TS-PAY-DECLINE`): effective band `critical` (deterministic only: the agent never produces critical);
   - `velocity_hold` (`TS-PAY-VELOCITY-HOLD`): any band, triggered by raw feature values: `device_cards_h24 ≥ 6` → hold the **device** for 1,440 min; `bin_small_m15 ≥ 10` → hold the **BIN** for 60 min, small amounts only (`amount ≤ PARAMS.smallAmount` = 5, `features.json` params); `declines_card_h24 ≥ 3` → hold the **card** for 1,440 min. The device and BIN values equal P1's floor thresholds (`weights/pay-weights-v0.json` floors), so a hold fires exactly where the scorer already raises the band for card testing / BIN attacks.
   Thresholds are chosen only on calibration seeds 1101–1106 (Task 9, ruling 18).

8. **Velocity holds (R2).** Target kinds `card` / `device` / `bin`. The stored `targetRef` is the value P1 already stores on the checkout row: the keyed card fingerprint `cfp_…`, the keyed device key `dvk_…`, or the BIN (6 digits from the synthetic table, not an identity) — never a raw device fingerprint, IP, token or PAN. `targetRef` is never returned by any route, logged or put in an audit summary (routes show the kind and expiry only). Expiry is in **event time** (`heldAt` = the checkout ts, `expiresAt` = heldAt + ttl), so offline replays on the compressed clock and live runs behave the same. A hold is active for a checkout when `heldAt ≤ ts < expiresAt` and, for a small-amount-only hold, the checkout amount is ≤ 5. Hold class = the outcome that placed it: `would_have` holds (shadow) only inform shadow decisions, `executed` holds only block-mode decisions; flag and escalate place no hold. While an active hold of the same class covers a target, no second hold is placed for it (`holdsExisting`). A checkout touching an active hold gets (or extends) its `TS-PAY-VELOCITY-HOLD` row with reason `held_target_<kind>` and `heldBy: [{ holdId, kind }]`. Hold ids `PHD-` + 20 letters of sha256(kind:targetRef:actionId).

9. **Decision timing (pass 1, pass 2).** Pass 1 runs inside ingestion's serial loop right after the commit marker and the risk event (`ingestion.js:125-130`), on the deterministic band and the raw feature values that ingestion already holds in memory and today discards (`ingestion.js:120`); ingestion waits for it at most 2 s (`PREVENTION_TIMEOUT_MS`), then lets it settle in the background and counts `preventionTimeouts` (ATO final-fix m8 precedent). The hook never throws (`preventionFailed`). It is **at-most-once**: a crash between the commit marker and the decision loses that checkout's pass-1 records (a redelivery is a duplicate and raw features are not stored — P1 ruling 11), documented. Pass 2 runs only when the grey-zone agent raises grey → high: it re-reads the checkout and the stored score and decides with `basis: 'agent_raise'`, `raw: null` (band rules only), adding rows only for policies not yet recorded (ruling 6). Velocity-hold triggers and hold matches are pass-1 only.

10. **Raw features never stored.** The executor and the reviewer receive raw values in memory only; `pay_actions` carries reason codes (e.g. `trigger_device_cards_h24`), never raw values or factors.

11. **Audit (R2 / spec §3 "audit log and notifyAudit reused unchanged").** Four domain-scoped types added to the closed list `AUDIT_EVENT_TYPES` (`agents/core/safety/governance/audit-log.js:19-29`, additive; `audit-log.test.js:44,258` use `arrayContaining`): `payments.action_flagged`, `payments.review_queued`, `payments.action_executed`, `payments.would_have_rollup`. Non-shadow outcomes write one entry each (summary: policyId, policyVersion, mode, action, outcome, band, basis, amountAtRisk, carrier, reasonCodes; refs: actionId, checkoutId; subject `{ kind: 'checkout', id: checkoutId }`). Shadow rows roll up per policy every 5 min or 200 rows (counts only, keys `threeDs`, `decline`, `velocityHold`, `review`), flushed on stop. Summary keys avoid the sanitiser's drop list (`audit-log.js:32`: anything matching `session|auth|token|…|key$`). In shadow the live audit log grows only by the 4 `policy.registered` entries and the rollups.

12. **Grey-zone agent adapter (R3, spec §3 "wrapped, not rewritten").** `backend/agents/specialized/payment-risk-agent.js` is **not modified** (a reviewer checks `git diff main -- backend/agents/specialized/payment-risk-agent.js` is empty). Its tools scan 10,000 legacy `transactions` rows through the directly imported `db_ops` (`payment-risk-agent.js:13,55,95,149,195,240`) and its `observe()` (`:341`) writes the shared KB with the seller id (`:371`, `knowledgeBase.addKnowledge('payment', …)`). The adapter is a subclass in the payments wiring, `services/payments/agent/grey-review-agent.js` `PaymentsGreyReviewAgent extends PaymentRiskAgent`, owned by one lazily created instance (`getPaymentsGreyReviewAgent()`; MarketDojo instantiates agents directly the same way). After `super()` it:
    - re-registers the seven tool names the `PAYMENT_RISK` manifest allows (`capability-manifest.js:43-46`) with **bounded** handlers (`registerTool` is a `Map.set`, `base-agent.js:206-208`) that read only the current review's context — counts and categories computed at scoring time plus two `getById` reads through the database factory — and return the legacy result shapes `analyzeEvidence` expects; `search_knowledge_base` / `retrieve_memory` return empty results;
    - replaces `knowledgeBase` and `selfCorrection` with no-op stubs (no shared KB write, no seller id);
    - overrides `emitEvent` (always the whitelist, never a correlation id), `sanitizeInput` (code-only view), the `traceCollector` / `decisionLogger` setters (code-only views, the ATO re-review N1 technique, `ato-detection-agent.js:107-133`) and `writeBackKnowledge` (no-op).
    The whitelist and the code-only trace/decision views come from a new domain-neutral core module `backend/agents/core/private-agent-view.js` (generalised from the module-private helpers in `ato-detection-agent.js:21-80`); ATO keeps its own copy (frozen; migrating it is parked, like P1's A5 poll-loop ruling). Every review runs inside the core `runPrivate` scope (`agents/core/private-scope.js:13`), so safety verdict broadcasts drop their preview (`verdict-store.js:100,170`), approval events carry codes (`agent-hooks.js:199`) and the paid eval tracker is skipped (`base-agent.js:1018`).

13. **Agent input and the prompt guard (R3).** The agent input is `{ type: 'payments_grey_review', score, band, factors, amountBand, resaleClass, cardType, networkType, shipKind, accountAgeBand, channel }`: feature ids, coarse buckets and vocabulary values only — no checkout id, buyer id, merchant id, card token, fingerprint, last 4, BIN, address hash, device key, IP key, raw IP, run id or country list. The input has no `sellerId` at all: the adapter calls `reason(input, …)` directly (never `evaluatePayment`, which would add one, `payment-risk-agent.js:491-499`). The unit test runs the real subclass through `reason()` with `getLLMClient` mocked by a recording client (so every prompt — THINK, PLAN, OBSERVE, REFLECT, the decision prompt, the judge and any helper — is captured and nothing reaches the network), seeds the stored rows with real-looking identity values, and asserts: the agent input and every tool result pass the strict `findPanLike`; every captured prompt has no Luhn-valid 13–19-digit run (the pan-guard module's `luhnValid` over `PAN_RUN_RE` runs — prompts may legitimately carry 13-digit epoch values, which `findPanLike` rejects by design; verified: it flags `1796904005000`) and no identity pattern (`CHK-`, `BYR-`, `ctok_`, `cfp_`, `adr_`, `dvk_`, `ipk_`, `PSIM-`, `SLR-`, `PCE-`, `PIE-`, `PAC-`, `PHD-`, `RE-PAY-`, dotted quads, the seeded BIN); prompts are non-empty and mention a feature id (non-vacuous). The wall clock is fixed (Date only) so the scan is deterministic.

14. **Raise-only, stored versioned (R3, spec §4).** `agentBand({ verdict, band })`: `BLOCK` on a `grey` checkout → `high`; anything else → the deterministic band. The agent can never produce `critical`, never lower a band and never change the deterministic `value`, `band`, `factors` or versions of `pay_scores`: the prevention pipeline writes one extra key, `agent = { version: 'pay-grey-review-v1', agentId: 'PAYMENT_RISK', status, verdict, reason, band, raised, reviewedAt }`, via `ScoreStore.setAgent` (a test deep-compares every other key). Code-only: `verdict` ∈ `APPROVE|CHALLENGE|BLOCK|null`, `reason` matches `/^[a-z0-9_]{1,64}$/`, never free LLM text. An agent raise writes **no** `risk_events` row (risk events stay P1's deterministic `CHECKOUT_SCORED` rows).

15. **Caps (R3, R8), off by default.** `PAYMENTS_AGENT_REVIEW` must be exactly `true` to enable (default off: unit tests, subagents and a plain gateway boot never call the agent). Values (`REVIEW_DEFAULTS`, env-overridable within `REVIEW_LIMITS`):
    - per-run cap `PAYMENTS_REVIEW_MAX_PER_RUN` default **10** (reviews per simulator runId; range 0–100);
    - per-process hourly cap `PAYMENTS_REVIEW_MAX_PER_HOUR` default **10** (range 0–100);
    - dollar cap: its own `SafetyBudget` partition (Redis key prefix `safety:spend:payments_review`, `PAYMENTS_REVIEW_DAILY_BUDGET_USD` default **$0.25**, range 0–2), charged with a **$0.02 reserve** per started review and **reconciled** against the cost tracker's `PAYMENT_RISK` delta (charge the excess, never below the reserve) — the mechanism ATO-2's paid reviewer uses (`services/ato/review.js:119-157`, `:210-220`);
    - its own `SafetyRateLimiter` `PAYMENTS_REVIEW_CALLS_PER_MINUTE` default **6** (range 1–60);
    - queue 25, timeout 60 s, concurrency 1 (a timed-out review keeps the slot until the agent settles, at most one more timeout).
    A budget, rate or agent-unavailable skip refunds the run and hourly slots (ATO M3). Skip reasons: `disabled_by_env`, `stopped`, `run_cap`, `hourly_cap`, `queue_full`, `agent_unavailable`, `budget_exhausted`, `rate_limited`, `context_unavailable`, `timeout`, `agent_error` (`agent_error:<code>` in `skippedBy` only). `status()` reports the caps (`caps.maxPerRun`, `caps.maxPerHour`, `caps.dailyBudgetUsd`) next to `reservedUsd` / `chargedUsd`, so 12b's output shows them.

16. **Fail-open, code-only (R3).** Any agent failure, skip or timeout leaves the deterministic band in force (pass 2 never runs) and records `agent.status: 'skipped'` with a reason code. Log lines carry a checkout id and a code only.

17. **Prevention evaluation (R4).** `npm run payments:evaluate-prevention` (free, offline, evaluation code): each seed's plan (`datasets.js` `planFor`) is replayed through the real ingestion **with the real prevention pipeline attached** on a private in-memory query db (`replay.js`, extended with a `prevention` factory), against a **private in-memory `PolicyRegistry`** (enforced = every `TS-PAY-*` at `block`; as_configured = the pack's own modes, i.e. shadow) and private kill-switch-off controls; no reviewer. Postures:
    - `as_configured`: what live shadow produces — would-have counts only; fraud dollars blocked 0 by definition.
    - `enforced`: every policy executed. A required 3-D Secure challenge on a checkout the issuer did not challenge (`threeDS: 'not_attempted'`) is answered with the issuer simulator's own response model by holder (owner for benign and friendly fraud, impostor for every other pattern; `simulator/issuer.js:10-11`, the two weight tables gain `export`, behaviour unchanged), seeded per checkout; an attempted outcome stands as recorded.
    Metrics per policy and per pattern (definitions fixed in `prevention-metrics.js`): fraud USD **blocked** (final state declined, held, or a challenge that failed/was abandoned), fraud USD routed to review (reported apart; an analyst's decision is unknown), 3-D Secure challenges per 1,000 legitimate checkouts (all required challenges and net-new ones), legitimate challenge failures (count, USD), false declines (benign declined or held: count, per 1,000, USD), review-queue load (per 1,000 checkouts and benign share), and fraud USD left authorised by liability carrier (issuer vs merchant). The stop is attributed to the strongest executed state's policy.

18. **Threshold selection and held-out discipline (R4).** `config/pay-prevention-v1.json` is committed in Task 8 **before** any implementer selection run. It names the candidate grid (`threeDsMinAmount ∈ {0, 25, 100}` × `binHoldRawGte ∈ {10, 15, 20}`; 9 candidates including the v1 prior 0 / 10), the declared objective on the enforced posture (fraud USD blocked − false-decline USD − legitimate-challenge-failure USD − $2 × legitimate challenges − $5 × legitimate reviews) and the constraints (challenges ≤ 150 per 1,000 legitimate checkouts, false declines ≤ 5 per 1,000 legitimate checkouts). `--select` evaluates the grid on **calibration seeds 1101–1106 only** and picks the best feasible candidate (ties within $0.01 → the prior; none feasible → the prior, reported); with `--write` it writes `pay-actions-v2.json` only when the pick differs from v1, and Task 9 switches `ACTIVE_ACTIONS_FILE` (shadow-only effect: would-have records). `--held-out` evaluates the active config (and v1 when different) **once** on fresh held-out seeds **1501–1506** (`PAY_PREVENTION_HELD_OUT_SEEDS`, named in `seeds.js`, disjoint from every other set: 1101–1106, 1201–1206, spent 1301–1306 and 1401–1406); it refuses to run when the held-out report file already exists (write-once). Held-out numbers never select anything. P1's held-out stolen_card (0.119) and reshipping_ring (0.205) recall are a **baseline**: P2 changes no weight or feature, and the report states that the 3DS / review policies cannot exceed what the deterministic bands detect.
    - **Disclosed (P1 ruling 16 precedent):** the plan-writer dry-ran this plan's code in a scratch copy (nothing committed) on the **calibration seeds 1101–1106 only**; 1501–1506 were never evaluated by anyone. With `pay-actions-v1` (enforced, pooled over 4,042 checkouts: 3,526 benign, 516 fraud worth $80,591.94) every benign false decline came from the BIN small-amount trigger (18 benign triggers + 3 matches; the device and card triggers fired on fraud only), giving 5.39 false declines per 1,000 legitimate checkouts (> 5), so the grid varies the **BIN** hold threshold, not the device one (an earlier device-threshold grid left every candidate infeasible). Dry-run selection on those seeds: only `binHoldRawGte = 20` is feasible; the pick is 3DS ≥ $100 / BIN ≥ 20 (objective −$1,385.78) → `pay-actions-v2`. **Every candidate's objective was negative:** under the declared friction prices, the friction on legitimate buyers (mostly simulated owner challenge failures at full amount) outweighs the fraud dollars blocked ($7,999 of $80,592 with v1; most fraud dollars are stolen-card / reshipping checkouts the deterministic bands do not reach). That is evidence for keeping every `TS-PAY-*` policy in shadow, not a defect; Task 9 reproduces these numbers and reports them as measured.

19. **R5 decision: keep deferring the risk-profile wiring, with the reason.** (a) No merchant-level semantics exist: P1's `CHECKOUT_SCORED` rows describe buyer fraud *at* a merchant; a payments weight in `emit-event.js` / `risk-profile/index.js` would raise real sellers' composites from simulated buyer traffic with no calibration of what a merchant is responsible for. (b) A domain filter in the seller-level readers (`policy-enforcement-agent.js`, `cross-domain-agent.js`, `risk-profile`) changes existing non-payments agents' behaviour, which the P1 final review said needs the user's approval. (c) The merchant-attributable signals are P3's `dispute_lost` / `loss_posted` (spec §9); the wiring belongs with them. P2 therefore writes **no new kind of risk event** (the executor and the agent never write `risk_events`), changes no weight, and extends `risk-events-subject.test.js` to run P2's executor and prevention pipeline and assert that the seller-level tools still count zero payments violations and that no payments row carries `sellerId`.

20. **Migration 027 (R6).** `pay_actions` (`action_id`) with expression indexes on `checkoutId`, `ts`, `(policyId, ts)`, `runId`; `pay_holds` (`hold_id`) with `(targetRef, expiresAt)`, `heldAt`, `runId`. `.js` SQLite twin + `.pg.sql` + an `init-postgres.sql` block + `migrations/index.js` + the `database.js` id map. `tables.js` gains `PREVENTION_TABLES` and `isMissingPreventionTable` (P1's `PAYMENTS_TABLES` / `isMissingPaymentsTable` stay byte-identical so the 026 test and messages are unchanged). Without 027: prevention OFF `migration_027_missing`; ingestion and scoring unaffected; `/overview.prevention` is `null` with `preventionMigrationRequired: true`; cleanup counts the missing tables as 0. Cleanup by runId covers both tables.

21. **API and UI (R7).** Open `/status` gains `prevention` and `review` components through new whitelists (`PREVENTION_STATUS_KEYS`, `REVIEW_STATUS_KEYS`; reviewer spend counters and caps are numeric operational data and may be open — ATO-2 Task 11 ruling). Open `/overview` gains `prevention` (counts by policy × outcome, by carrier, by basis, amount at risk in USD, holds by kind, the four policy modes) inside the existing 20 s single-flight cache; any prevention read error degrades to `prevention: null`, never a 500 (ATO m1). Admin `/checkouts` adds per row `actions[]` (policyId, action, outcome, mode, basis, carrier, amountAtRisk, preventionState, hold kinds + expiry, reason codes — never `targetRef`) and `agent` (status, verdict, band, raised). No new WS event; dark Tailwind; `lucide-react`; React children only.

22. **Env.** Tasks never edit `.env`. `.env.example` documents `PAYMENTS_PREVENTION=true`, `PAYMENTS_AGENT_REVIEW=false`, `PAYMENTS_REVIEW_DAILY_BUDGET_USD=0.25`, `PAYMENTS_REVIEW_MAX_PER_HOUR=10`, `PAYMENTS_REVIEW_MAX_PER_RUN=10`, `PAYMENTS_REVIEW_CALLS_PER_MINUTE=6`. Verified while writing (grep -q only): `.env` has no `PAYMENTS_PREVENTION` / `PAYMENTS_AGENT_REVIEW` line, so code defaults apply (prevention on, agent off); `USE_LLM=true`, `LLM_PROVIDER=openai`, `OPENAI_API_KEY` set, `SAFETY_ENABLED` not `false`.

23. **Paid (R8), 12b only, ≤ $2.** Live grey reviews with `PAYMENTS_AGENT_REVIEW=true` set on the gateway's command line (not in `.env`) and the caps at their defaults except `PAYMENTS_REVIEW_DAILY_BUDGET_USD=0.5`: at most 10 reviews per run and 10 per hour (≤ $0.20 reserve; ATO-2 measured ≤ $0.02 per review). Paid integration case `PAYMENTS_IT_REVIEW=1`: ≤ 3 reviews under a private in-memory $0.10 budget. Safety-cascade checks of the agent run on the shared agent partition (`SAFETY_DAILY_BUDGET_USD`) and the judge on the shared client: 12b reads `agent_costs` and `/api/trust-safety/status` `budget.partitions` before and after to total all spend. Estimate ≤ $0.60 worst case, expected $0.10–0.30.

24. **Snapshot rule (12a / 12b).** The 30 existing policy rows byte-identical (if a `TS-ATO-*` row differs only in `metrics.production`, compare with `stripProductionEvidence`, `services/ato/__tests__/helpers/stack.js`, and record it — the scheduled demoter refreshes it from ATO-3 labels), plus exactly 4 new `TS-PAY-*` rows (`shadow`, `version: 1`); every capability manifest and the controls byte-identical; row counts of `sellers`, `payments`, `buyer_checks`, `transactions`, `cases`, `seller_risk_profiles`, `auth_events`, `ato_actions` unchanged except `cases` growth from agent telemetry (ACTIVE_LEARNING, ATO-2 M1 precedent) which 12b inspects for identity values; `risk_events` grows only by the live run's `CHECKOUT_SCORED` rows; `safety_audit_log` grows by 4 `policy.registered` + `payments.would_have_rollup` entries only.

25. **Label wall (R3).** Every new production module (`policies/payments-pack.js`, `actions-config.js`, `action-store.js`, `executor.js`, `prevention.js`, `agent/*.js`, `review.js`) joins `DETECTION_ENTRIES` in `services/payments/__tests__/label-wall.test.js:12`; none imports the simulator, `evaluation/` or ground truth. `evaluation/payments/**` may read labels. The evaluation's 3-D Secure responder uses the simulator's response tables by holder, derived from labels, in evaluation code only.

## Global Constraints

- **Code and database:**
  - ES modules only. Database access only through the database factory (`getDbOps`, passed as `getDb`); every `db_ops` call awaited. New code never imports `database.js` for db_ops; the only edit to `database.js` is the id-field map (`database.js:238-256`).
  - No raw SQL in application code: migration files are DDL; `db_ops.query` where-clauses use only the shapes the in-memory double supports (`evaluation/shared/memory-query-db.js:7-17`: `=`, `>=`, `<`, `@>`, `IN`, `COALESCE … <=`, numeric compares) and results are re-filtered in JS.
  - `db_ops.query` orders by `created_at DESC` (`database-pg.js:110-119`): every limited query bounds `ts` / `expiresAt` / `heldAt` in its WHERE clause, or reads exhaustively (`queryAllWhere` / `queryAllByRun`, `account-security/fields.js:33-46`).
  - F5: shared values defined once and imported: action / outcome / hold-kind / carrier vocabulary (`payment-risk/actions.js`), policy ids and `POLICY_BY_ACTION` (`services/payments/policies/payments-pack.js`), tables (`services/payments/tables.js`), seeds (`evaluation/payments/seeds.js`), the private-agent views (`agents/core/private-agent-view.js`), `killSwitchOn` (`services/ato/constants.js:56`, imported unchanged).
- **Boundaries:**
  - `backend/agents/core/payment-risk/` imports only Node built-ins, its own files and `account-security/{fields,stats,event-schema}.js` (`payment-risk/__tests__/import-boundary.test.js:9`); never contains `buyer`, `seller` or `marketplace`. `agents/core/private-agent-view.js` imports only `private-scope.js` and never contains those words.
  - `backend/agents/core/safety/` never imports `services/` or `evaluation/` (the audit-type addition is a string list).
  - ATO code (`services/ato/**`, `agents/core/account-security/**`, `evaluation/ato/**`, `agents/specialized/ato-detection-agent.js`, `session-timeline.js`) is not modified. `agents/specialized/payment-risk-agent.js` is not modified.
  - Production code never imports `evaluation/**` or test code (`evaluation/shared/__tests__/memory-query-db-guard.test.js`).
  - Label wall: only `services/payments/simulator/**` and `evaluation/payments/**` read `pay_ground_truth` or labels.
- **Card and identity data:** no PAN; digit-free ids (`PAC-`, `PHD-` letters only); `pay_actions` rows carry the checkout id and codes — no buyer id, merchant id, card token, fingerprint, last 4, BIN, address hash, device key, IP key or raw IP; `pay_holds.targetRef` holds the stored keyed hash or BIN and is never returned, logged or audited; agent prompts carry features and coarse context only; logs carry checkout/event ids and codes only.
- **Policies and controls (R1):** only the 4 `TS-PAY-*` rows are added, in `shadow`, at gateway boot. Never call `/mode`, `/rollback`, `PATCH`/`POST /policies`, `POST /auto-demotion/run`; never change a containment mode, quarantine, release or the kill switch; never `npm run eval:safety`; never write `safety_labels`.
- **Simulated data:** every `pay_actions` / `pay_holds` row carries `runId` + `simulated`; cleanup deletes a run exhaustively and refuses a non-simulated row carrying the run tag.
- **Docker:** no task stops, pauses, restarts or adds a Docker service.
- **Secrets:** never print `.env` values, `PAYMENTS_HASH_KEY`, `SAFETY_ADMIN_TOKEN`, `OPENAI_API_KEY` or reviewer tokens (`grep -q` only; a non-echoing shell-variable read of `SAFETY_ADMIN_TOKEN` is allowed in 12b, P1 A14 precedent).
- **Committed numbers:** no epoch-millisecond literals in new files (ISO strings); floats in committed reports and configs rounded (USD to 2 decimals, rates to 4); no 13+ digit runs anywhere (`payment-risk/__tests__/no-pan.test.js` scans the new files).
- **Paid:** unit tests stub every LLM (`getLLMClient` mocked; `PAYMENTS_AGENT_REVIEW` unset). Subagents never run paid, Docker, migration, gateway, real-model, real-Kafka, integration or `payments:simulate` (other than `--help`) commands. Free offline commands they may run: the unit command, `npx vite build`, `npm run payments:calibrate`, `npm run payments:evaluate-prevention` (Tasks 8–9).
- **UI:** dark Tailwind, `lucide-react`, `requestJson` through `paymentsApi.js`, the admin token only via the existing helpers, React children only (no `dangerouslySetInnerHTML`), page wrappers add no `p-6`, no new WS event.
- **Tests:**
  - Unit tests offline (stubs through constructors, `vi.fn`, `vi.mock` of `kafkajs` / the event bus / `llm-client.js` / `database.js`; `fakeQueryDb` from `agents/core/safety/__tests__/helpers/fake-query-db.js` for stores).
  - Integration tests (`*.integration.js`) run on the production stack: all Docker services up, `DB_BACKEND=postgres`, `STREAMING_BACKEND=kafka`, migrations 026 and 027 applied, gateway **stopped**. No SQLite, no in-memory platform fallbacks, no `USE_LLM=false`.
- **Workflow:**
  - Node, vitest and the gateway run from the repo root.
  - Conventional commits ending exactly `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
  - Branch `feature/payments-2` (from `main` @ `81ff8b3`, P1 merged). Implementers commit their own task, never push, run strictly one at a time, never `git add -f` under `.superpowers/`, and run the **full** unit command before reporting (P1 Task 11 lesson).
- **Test commands:**
  - Unit: `npx vitest run backend/agents/core/payment-risk backend/services/payments backend/evaluation/payments backend/streaming/__tests__ backend/gateway/__tests__/safety-cors.test.js backend/evaluation/shared/__tests__ backend/services/ato/__tests__/label-wall.test.js backend/services/ato/__tests__/topic-privacy.test.js backend/services/ato/__tests__/ato-pack.test.js backend/agents/core/account-security/__tests__/import-boundary.test.js backend/agents/core/safety/__tests__/audit-log.test.js backend/agents/core/safety/__tests__/private-scope.test.js backend/agents/core/safety/__tests__/private-agent-view.test.js backend/agents/core/safety/__tests__/budget.test.js backend/agents/core/safety/__tests__/llm-rate-limiter.test.js backend/agents/specialized/__tests__ backend/services/trust-safety/__tests__/api-governance.test.js`
  - UI: `npx vite build`
  - Integration: `npm run test:integration:payments`

## File Structure

```
backend/shared/common/migrations/027-payments-prevention.js, 027-payments-prevention.pg.sql   # CREATE (Task 1)
backend/shared/common/migrations/index.js, init-postgres.sql, database.js                      # MODIFY (Task 1)
backend/services/payments/tables.js, simulator/cleanup.js                                       # MODIFY (Task 1)
backend/services/payments/__tests__/migration-027.test.js                                       # CREATE (Task 1)
backend/services/payments/__tests__/simulator-runner.test.js, payments-1.integration.js         # MODIFY (Task 1): RUN_TABLES key sets
backend/services/payments/policies/payments-pack.js, policies/register-pack.js                   # CREATE (Task 2)
backend/agents/core/safety/governance/audit-log.js                                              # MODIFY (Task 2): four payments.* types
backend/gateway/server.js                                                                       # MODIFY (Tasks 2, 5, 10)
backend/services/payments/__tests__/payments-pack.test.js                                       # CREATE (Task 2)
backend/agents/core/payment-risk/actions.js                                                     # CREATE (Task 3)
backend/agents/core/payment-risk/__tests__/actions.test.js                                      # CREATE (Task 3)
backend/services/payments/config/pay-actions-v1.json, actions-config.js                         # CREATE (Task 3)
backend/services/payments/__tests__/actions-config.test.js                                      # CREATE (Task 3)
backend/services/payments/action-store.js, executor.js                                          # CREATE (Task 4)
backend/services/payments/__tests__/action-store.test.js, executor.test.js, helpers/actions-v1.js # CREATE (Task 4)
backend/services/payments/prevention.js                                                         # CREATE (Task 5)
backend/services/payments/ingestion.js, boot.js, constants.js, status-view.js                    # MODIFY (Task 5)
backend/services/payments/__tests__/prevention.test.js                                          # CREATE (Task 5)
backend/services/payments/__tests__/ingestion.test.js, boot.test.js, risk-events-subject.test.js, label-wall.test.js   # MODIFY (Task 5)
backend/agents/core/private-agent-view.js                                                       # CREATE (Task 6)
backend/agents/core/safety/__tests__/private-agent-view.test.js                                 # CREATE (Task 6)
backend/services/payments/agent/review-context.js, bounded-tools.js, grey-review-agent.js       # CREATE (Task 6)
backend/services/payments/__tests__/grey-review-agent.test.js                                   # CREATE (Task 6)
backend/services/payments/review.js                                                             # CREATE (Task 7)
backend/services/payments/stores.js                                                             # MODIFY (Task 7): ScoreStore.setAgent
backend/services/payments/__tests__/review.test.js, prevention-agent.test.js                    # CREATE (Task 7)
backend/services/payments/simulator/issuer.js                                                   # MODIFY (Task 8): export the two 3-D Secure tables
backend/evaluation/payments/seeds.js, replay.js                                                 # MODIFY (Task 8)
backend/evaluation/payments/prevention-eval.js, prevention-metrics.js, prevention-eval-cli.js, config/pay-prevention-v1.json   # CREATE (Task 8)
backend/evaluation/payments/__tests__/prevention-metrics.test.js, prevention-eval.test.js       # CREATE (Task 8)
backend/evaluation/payments/prevention-select.js, __tests__/prevention-select.test.js             # CREATE (Task 9)
backend/evaluation/payments/reports/prevention/pay-actions-selection.json                       # CREATE (Task 9, generated)
backend/evaluation/payments/reports/prevention/pay-prevention-held-out-1501-1506.json           # CREATE (Task 9, generated once)
backend/services/payments/config/pay-actions-v2.json                                            # CREATE (Task 9, generated only if selected)
backend/services/payments/actions-config.js, __tests__/actions-config.test.js                    # MODIFY (Task 9, only if v2 is selected)
backend/services/payments/status-view.js, overview.js, api.js                                   # MODIFY (Task 10)
backend/services/payments/__tests__/api-prevention.test.js                                      # CREATE (Task 10)
backend/services/payments/__tests__/api.test.js, overview.test.js                               # MODIFY (Task 10)
src/components/payments/PreventionCard.jsx                                                      # CREATE (Task 11)
src/components/payments/paymentsFormat.js, CheckoutsTable.jsx                                   # MODIFY (Task 11)
src/pages/payments/PaymentsOverview.jsx                                                         # MODIFY (Task 11)
backend/services/payments/__tests__/ui-payments-format.test.js                                  # MODIFY (Task 11)
backend/services/payments/__tests__/payments-2.integration.js                                   # CREATE (Task 12a)
package.json, .env.example, CLAUDE.md                                                           # MODIFY (Tasks 5, 7, 8, 12a)
```

## One-time setup (Task 0, controller)

Verified while writing, read-only on `feature/payments-2` @ `81ff8b3` (= `main` after the P1 merge; no DB, Kafka or network call was made; `.env` checked with `grep -q` only):
- **Repository:** migrations end at 026 (`migrations/index.js:31,59`; the last `init-postgres.sql` block is the 026 block, `init-postgres.sql:726-764`). No `pay_actions`, `pay_holds`, `services/payments/executor.js`, `services/payments/policies/` or `evaluation/payments/prevention-*` exists.
- **Safety:** `initSafety({ getDb, packs })` (`bootstrap.js:254-346`) logs `[safety] Initialized: N policies … packs=[…]` (`:345`); the gateway passes `[MARKETPLACE_PACK, ATO_PACK]` (`server.js:490`), a text pinned by `services/ato/__tests__/ato-pack.test.js:115`; `mergePacks` is exported (`bootstrap.js:234`); `PolicyRegistry.list()` (used at `bootstrap.js:345`); the runtime exposes `registry`, `controls`, `audit` (`bootstrap.js:343`, read via `getSafetyRuntime`, `server.js:368`). `PolicyRegistry.get(policyId)` (`policy-registry.js:319`), `MODE_RANK` (`:14`).
- **Payments P1 wiring:** `PaymentsIngestion._checkoutOnce` writes card → score → `pay_checkouts` (commit marker, `ingestion.js:125`) → risk event (`:130`) and drops `raw`/`signal` (`:120`); `_issuerOnce` merges into the committed row (`:142-145`) or writes a stub; one serial poll loop (`:181-192`); `createPaymentsIngestion` (`:210-220`). `startPaymentsServices` (`boot.js:19-75`, single-flight, never throws), `stopPaymentsServices` (`:77-93`); the gateway calls it with `{ getDb, getStreaming, getStreamingBackendType }` (`server.js:1222`) and stops it at shutdown (`:1514`). Router `createPaymentsRiskRouter({ getDb, getRuntime, adminRead, now, overviewTtlMs })` (`api.js:57`), mounted at `server.js:950`. Status whitelist + withheld pin (`status-view.js:14-23`). `ScoreStore.put` replaces the row (`stores.js:44`). Cleanup `RUN_TABLES` (`simulator/cleanup.js:11-17`).
- **Agent:** `PaymentRiskAgent` exported class + `getPaymentRiskAgent()` (`payment-risk-agent.js:19,304`); tool names allowed by the manifest (`capability-manifest.js:43-46`); `BaseAgent` constructor sets `llmClient = getLLMClient(agentId)` (`base-agent.js:123`) and `traceCollector` / `decisionLogger = null` (`:120-121`); LLM calls are `complete` / `completeWithJsonRetry` (`:521,1154,1206,1320,1370,1521`); `emitEvent` / `sanitizeInput` (`:2202-2228`).
- **Cost mechanism:** `SafetyBudget({ dailyCapUsd, redisProvider, keyPrefix, defaultCapUsd })` with `canSpend` / `record` (`budget.js:12-48`); `SafetyRateLimiter({ perMinute })` `tryAcquire` (`llm-rate-limiter.js:7-25`); `getCostTracker().getAgentCost(id)?.totalCostUsd` (`cost-tracker.js:142,280`); ATO-2's reviewer pattern (`services/ato/review.js:58-220`; reserve + reconcile `:119-157`).
- **`.env` (grep -q):** `PAYMENTS_HASH_KEY` (64 hex), `DB_BACKEND=postgres`, `STREAMING_BACKEND=kafka`, `USE_LLM=true`, `LLM_PROVIDER=openai`, `OPENAI_API_KEY` set, `SAFETY_ADMIN_TOKEN` set; no `SAFETY_ENABLED=false`, no `PAYMENTS_PREVENTION`, `PAYMENTS_AGENT_REVIEW` or `PAYMENTS_RISK_EVENTS=false` line.
- **vitest:** `backend/agents/core/__tests__/**` is excluded by the vitest config, so core tests live under `agents/core/safety/__tests__/` (as `private-scope.test.js` does).
- **Plan code dry-run (offline, scratch copy outside the repository, nothing committed):** the code blocks and described edits of Tasks 1–11 were materialised on a copy of `main` @ `81ff8b3` and run: `backend/services/payments` 31 files / 245 tests, `backend/evaluation/payments` 6 / 30, `backend/agents/core/payment-risk` (incl. `actions.test.js`, `no-pan.test.js`, `import-boundary.test.js`), `ato-pack.test.js`, `audit-log.test.js`, `private-scope.test.js`, `private-agent-view.test.js` green; the grey-review adapter test ran the real `PaymentRiskAgent` loop with a recording LLM client and every captured prompt passed the scans; `npx vite build` succeeded; `node --check` on the edited `server.js` passed. Six `agents/specialized/__tests__` files (cross-domain, listing, payout, policy-evolution, profile-mutation, returns) fail identically on `main` (pre-existing, part of the baseline). The prevention evaluation of 6 calibration seeds × 2 postures takes about 2 s; the 9-candidate selection about 7 s. Fixes found by the dry run are already in the plan (`cleanup.js` keeps `assertRun`; the ingestion counters are whitelisted in Task 5; one fake db per ingestion in tests; legacy-scan assertion keyed on `transactions`; `PAYMENTS_PACK` registered next to `initSafety` because ATO pins that line; the BIN grid; the UI page files never name the BIN field). The integration test (12a) was not run (it needs the stack).

```bash
cd /Users/ranakhan/ClaudeCodeTest/fraud-detection-dashboard
git status --short && git branch --show-current && git log --oneline -1     # clean, feature/payments-2, 81ff8b3
SCRATCH=<controller scratchpad dir>
PSQL="docker exec fraud-detection-dashboard-postgres-1 psql -U fraud_user -d fraud_detection -At"
# 1) Services
docker ps --format '{{.Names}}' | wc -l                                                        # all compose services up (P1 13b: 20 containers)
# 2) Snapshots (compared in 12b)
$PSQL -c "select policy_id, data::text from safety_policies order by 1" > "$SCRATCH/pay2-policies-before.txt"     # expect 30 rows, 0 TS-PAY
$PSQL -c "select policy_id, data->>'mode' from safety_policies order by 1" > "$SCRATCH/pay2-modes-before.txt"
$PSQL -c "select agent_id, data::text from capability_manifests order by 1" > "$SCRATCH/pay2-containment-before.txt"
$PSQL -c "select data from safety_controls where control_id='global'" > "$SCRATCH/pay2-controls-before.txt"
$PSQL -c "select coalesce(max((data->>'seq')::bigint),0) from safety_audit_log" > "$SCRATCH/pay2-audit-before.txt"
for t in sellers payments buyer_checks transactions cases seller_risk_profiles risk_events auth_events ato_actions safety_verdicts pay_checkouts pay_scores pay_cards pay_ground_truth; do
  $PSQL -c "select '$t', count(*) from $t"
done > "$SCRATCH/pay2-rowcounts-before.txt"
$PSQL -c "select data->>'domain', count(*) from risk_events group by 1 order by 1" > "$SCRATCH/pay2-risk-events-before.txt"
$PSQL -c "select data->>'type', count(*) from cases group by 1 order by 1" > "$SCRATCH/pay2-cases-before.txt"
# 3) Baselines (12a reports only NEW failures)
npx vitest run 2>&1 | tail -6 > "$SCRATCH/pay2-vitest-baseline.txt"
# 4) .env prerequisites (no values printed)
for p in '^PAYMENTS_HASH_KEY=[0-9a-fA-F]{64}\s*$' '^USE_LLM=true' '^OPENAI_API_KEY=.' '^SAFETY_ADMIN_TOKEN=.' '^DB_BACKEND=postgres' '^STREAMING_BACKEND=kafka'; do grep -qE "$p" .env && echo "ok $p" || echo "MISSING $p"; done
grep -qE '^(PAYMENTS_PREVENTION|PAYMENTS_AGENT_REVIEW)=' .env && echo 'payments P2 vars present in .env (respect them)' || echo 'no P2 vars in .env (code defaults: prevention on, agent off)'
grep -qE '^SAFETY_ENABLED=false' .env && echo 'SAFETY DISABLED (no registry: prevention would run shadow fallback)' || echo 'safety enabled'
```

Expected:
- 30 policy rows (25 + 5 `TS-ATO-*`), kill switch off; containment and controls recorded.
- `pay_checkouts` 708 and payments `risk_events` 73 if only the kept P1 run `PSIM-1616_20261216T2231` exists (record whatever is there).
- The vitest baseline is about 25 failed files / 6 failed tests (P1 end). Record the actual numbers.
- Record BASE = `git rev-parse HEAD` in the ledger.

No `.env` change in Task 0.

---
### Task 1: Migration 027 (`pay_actions`, `pay_holds`), missing-table detection, cleanup by runId

**Files:**
- Create: `backend/shared/common/migrations/027-payments-prevention.js`, `backend/shared/common/migrations/027-payments-prevention.pg.sql`
- Modify: `backend/shared/common/migrations/index.js:31,59` (import + `{ version: '027', name: 'payments-prevention', … }`), `backend/shared/common/init-postgres.sql` (append the 027 block after the 026 block ending at line 764), `backend/shared/common/database.js:251-254` (id map: `pay_actions: 'action_id'`, `pay_holds: 'hold_id'`)
- Modify: `backend/services/payments/tables.js` (add `PREVENTION_TABLES`, `isMissingPreventionTable`; P1 exports byte-identical), `backend/services/payments/simulator/cleanup.js:8,11-17,20` (import, RUN_TABLES, tolerant `runRows`)
- Test: `backend/services/payments/__tests__/migration-027.test.js` (create); `backend/services/payments/__tests__/simulator-runner.test.js:63` and `backend/services/payments/__tests__/payments-1.integration.js:201` (exact key sets gain `pay_actions`, `pay_holds`)

**Interfaces:**
- Consumes: `queryAllByRun` (`account-security/fields.js:33`), P1 `RUN_TABLES` shape `[table, pk, idField]`.
- Produces: `PREVENTION_TABLES = { pay_actions: 'action_id', pay_holds: 'hold_id' }`; `isMissingPreventionTable(err) → boolean`; `RUN_TABLES` ending with `['pay_actions','action_id','actionId']`, `['pay_holds','hold_id','holdId']`; `countRunRows` / `cleanupRun` treat a missing 027 table as 0 rows.

- [ ] **Step 1: Write the failing test** `backend/services/payments/__tests__/migration-027.test.js`

```js
// backend/services/payments/__tests__/migration-027.test.js — plan P2 ruling 20: idempotent, mirrored in init-postgres.sql,
// registered, id map; missing-table detection is table-specific; cleanup covers the new tables and tolerates their absence.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import migration, { TABLES } from '../../../shared/common/migrations/027-payments-prevention.js';
import { PREVENTION_TABLES, PAYMENTS_TABLES, isMissingPreventionTable, isMissingPaymentsTable } from '../tables.js';
import { RUN_TABLES, countRunRows, cleanupRun } from '../simulator/cleanup.js';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';

const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const PG = [
  "CREATE TABLE IF NOT EXISTS pay_actions (\n    action_id TEXT PRIMARY KEY,\n    data JSONB NOT NULL DEFAULT '{}',",
  "CREATE TABLE IF NOT EXISTS pay_holds (\n    hold_id TEXT PRIMARY KEY,\n    data JSONB NOT NULL DEFAULT '{}',",
  "CREATE INDEX IF NOT EXISTS idx_pay_actions_checkout ON pay_actions ((data->>'checkoutId'));",
  "CREATE INDEX IF NOT EXISTS idx_pay_actions_ts ON pay_actions ((data->>'ts'));",
  "CREATE INDEX IF NOT EXISTS idx_pay_actions_policy_ts ON pay_actions ((data->>'policyId'), (data->>'ts'));",
  "CREATE INDEX IF NOT EXISTS idx_pay_actions_run ON pay_actions ((data->>'runId'));",
  "CREATE INDEX IF NOT EXISTS idx_pay_holds_target_exp ON pay_holds ((data->>'targetRef'), (data->>'expiresAt'));",
  "CREATE INDEX IF NOT EXISTS idx_pay_holds_held ON pay_holds ((data->>'heldAt'));",
  "CREATE INDEX IF NOT EXISTS idx_pay_holds_run ON pay_holds ((data->>'runId'));"
];
const missing = (table) => Object.assign(new Error(`relation "${table}" does not exist`), { code: '42P01' });

describe('027-payments-prevention migration', () => {
  it('SQLite twin creates and drops only the two P2 tables', () => {
    const up = []; migration.up({ exec: (s) => up.push(s) });
    expect(TABLES).toEqual(PREVENTION_TABLES);
    expect(up.filter(s => /CREATE TABLE/.test(s))).toHaveLength(2);
    const down = []; migration.down({ exec: (s) => down.push(s) });
    expect(down.join('\n')).toMatch(/DROP TABLE IF EXISTS pay_holds/);
    expect(down.join('\n')).not.toMatch(/DROP TABLE IF EXISTS (pay_checkouts|pay_scores|pay_cards|pay_ground_truth|risk_events)\b/);
  });
  it('the Postgres twin and init-postgres.sql carry the same DDL; idempotent; no destructive statement; registered; id map', () => {
    const pg = read('../../../shared/common/migrations/027-payments-prevention.pg.sql');
    for (const text of [pg, read('../../../shared/common/init-postgres.sql')]) for (const s of PG) expect(text).toContain(s);
    const norm = (x) => x.replace(/\s+/g, ' ').trim();
    const body = pg.split('\n').filter(l => !l.startsWith('--')).join('\n');
    expect(norm(read('../../../shared/common/init-postgres.sql'))).toContain(norm(body));
    expect(body.match(/created_at TIMESTAMPTZ NOT NULL DEFAULT NOW\(\),\s+updated_at TIMESTAMPTZ/g)).toHaveLength(2);
    expect(pg).not.toMatch(/\bDROP\b|\bTRUNCATE\b|\bDELETE\b|\bALTER\b/);
    expect(read('../../../shared/common/migrations/index.js')).toMatch(/version: '027', name: 'payments-prevention'/);
    const db = read('../../../shared/common/database.js');
    for (const [t, pk] of Object.entries(PREVENTION_TABLES)) expect(db).toContain(`${t}: '${pk}'`);
  });
  it('P1 tables and their helper are unchanged; isMissingPreventionTable names only the P2 tables', () => {
    expect(Object.keys(PAYMENTS_TABLES)).toEqual(['pay_cards', 'pay_checkouts', 'pay_scores', 'pay_ground_truth']);
    expect(isMissingPaymentsTable(missing('pay_actions'))).toBe(false);
    expect(isMissingPreventionTable(missing('pay_actions'))).toBe(true);
    expect(isMissingPreventionTable(missing('pay_holds'))).toBe(true);
    expect(isMissingPreventionTable(new Error('no such table: pay_holds'))).toBe(true);
    expect(isMissingPreventionTable(Object.assign(new Error(''), { code: '42P01' }))).toBe(true);
    expect(isMissingPreventionTable(missing('pay_checkouts'))).toBe(false);
    expect(isMissingPreventionTable(Object.assign(new Error('column "x" of relation "pay_actions" does not exist'), { code: '42703' }))).toBe(false);
    expect(isMissingPreventionTable(new Error('connection refused'))).toBe(false);
    expect(isMissingPreventionTable(null)).toBe(false);
  });
  it('cleanup covers pay_actions and pay_holds by runId and counts them as 0 when migration 027 is missing', async () => {
    expect(RUN_TABLES.map(t => t[0])).toEqual(['pay_checkouts', 'pay_scores', 'pay_cards', 'pay_ground_truth', 'risk_events', 'pay_actions', 'pay_holds']);
    const db = fakeQueryDb();
    await db.insert('pay_actions', 'action_id', 'PAC-AAAA', { actionId: 'PAC-AAAA', runId: 'PSIM-C', simulated: true });
    await db.insert('pay_holds', 'hold_id', 'PHD-AAAA', { holdId: 'PHD-AAAA', runId: 'PSIM-C', simulated: true });
    await db.insert('pay_actions', 'action_id', 'PAC-OTHER', { actionId: 'PAC-OTHER', runId: 'PSIM-D', simulated: true });
    expect(await countRunRows({ getDb: () => db, runId: 'PSIM-C' })).toMatchObject({ pay_actions: 1, pay_holds: 1 });
    expect(await cleanupRun({ getDb: () => db, runId: 'PSIM-C' })).toMatchObject({ pay_actions: 1, pay_holds: 1 });
    expect(await countRunRows({ getDb: () => db, runId: 'PSIM-C' })).toMatchObject({ pay_actions: 0, pay_holds: 0 });
    expect(await countRunRows({ getDb: () => db, runId: 'PSIM-D' })).toMatchObject({ pay_actions: 1 });
    const no027 = { ...db, query: async (t, ...a) => { if (t === 'pay_actions' || t === 'pay_holds') throw missing(t); return db.query(t, ...a); } };
    expect(await countRunRows({ getDb: () => no027, runId: 'PSIM-D' })).toMatchObject({ pay_actions: 0, pay_holds: 0 });
    const broken = { ...db, query: async (t, ...a) => { if (t === 'pay_actions') throw new Error('connection refused'); return db.query(t, ...a); } };
    await expect(countRunRows({ getDb: () => broken, runId: 'PSIM-D' })).rejects.toThrow(/connection refused/);
  });
  it('cleanup refuses a non-simulated action row carrying the run tag before deleting anything', async () => {
    const db = fakeQueryDb();
    await db.insert('pay_scores', 'checkout_id', 'CHK-X', { checkoutId: 'CHK-X', runId: 'PSIM-E', simulated: true });
    await db.insert('pay_actions', 'action_id', 'PAC-REAL', { actionId: 'PAC-REAL', runId: 'PSIM-E', simulated: false });
    await expect(cleanupRun({ getDb: () => db, runId: 'PSIM-E' })).rejects.toMatchObject({ code: 'not_simulated' });
    expect(await countRunRows({ getDb: () => db, runId: 'PSIM-E' })).toMatchObject({ pay_scores: 1, pay_actions: 1 });
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `npx vitest run backend/services/payments/__tests__/migration-027.test.js`
Expected: FAIL — `Cannot find module '../../../shared/common/migrations/027-payments-prevention.js'`.

- [ ] **Step 3: Implement the migration**

`backend/shared/common/migrations/027-payments-prevention.pg.sql`:

```sql
-- 027 (Postgres): Payments P2 (plan P2 ruling 20) — checkout actions (one row per checkout and policy: would-have or
-- executed, liability carrier, amount at risk) and time-boxed velocity holds (target kind + stored keyed hash or BIN, event-time
-- expiry). Idempotent (PG >= 14). Every row carries runId and simulated. Apply with:
--   docker exec -i fraud-detection-dashboard-postgres-1 psql -U fraud_user -d fraud_detection < backend/shared/common/migrations/027-payments-prevention.pg.sql
CREATE TABLE IF NOT EXISTS pay_actions (
    action_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_pay_actions_checkout ON pay_actions ((data->>'checkoutId'));
CREATE INDEX IF NOT EXISTS idx_pay_actions_ts ON pay_actions ((data->>'ts'));
CREATE INDEX IF NOT EXISTS idx_pay_actions_policy_ts ON pay_actions ((data->>'policyId'), (data->>'ts'));
CREATE INDEX IF NOT EXISTS idx_pay_actions_run ON pay_actions ((data->>'runId'));
CREATE TABLE IF NOT EXISTS pay_holds (
    hold_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_pay_holds_target_exp ON pay_holds ((data->>'targetRef'), (data->>'expiresAt'));
CREATE INDEX IF NOT EXISTS idx_pay_holds_held ON pay_holds ((data->>'heldAt'));
CREATE INDEX IF NOT EXISTS idx_pay_holds_run ON pay_holds ((data->>'runId'));
```

Append the same statements to `backend/shared/common/init-postgres.sql` after line 764, preceded by the comment line `-- Payments P2 (migration 027): checkout actions and velocity holds (shadow-first; no PAN, keyed hashes only)`.

`backend/shared/common/migrations/027-payments-prevention.js`:

```js
/**
 * 027 — Payments P2 (plan P2 ruling 20): pay_actions, pay_holds. Idempotent. Without it the gateway boots: payments
 * prevention reports migration_027_missing (ingestion and scoring are unaffected). The Postgres twin is
 * 027-payments-prevention.pg.sql (also in init-postgres.sql).
 */
export const TABLES = { pay_actions: 'action_id', pay_holds: 'hold_id' };

const j = (f) => `json_extract(data, '$.${f}')`;
const SQLITE_INDEXES = [
  `CREATE INDEX IF NOT EXISTS idx_pay_actions_checkout ON pay_actions (${j('checkoutId')})`,
  `CREATE INDEX IF NOT EXISTS idx_pay_actions_ts ON pay_actions (${j('ts')})`,
  `CREATE INDEX IF NOT EXISTS idx_pay_actions_policy_ts ON pay_actions (${j('policyId')}, ${j('ts')})`,
  `CREATE INDEX IF NOT EXISTS idx_pay_actions_run ON pay_actions (${j('runId')})`,
  `CREATE INDEX IF NOT EXISTS idx_pay_holds_target_exp ON pay_holds (${j('targetRef')}, ${j('expiresAt')})`,
  `CREATE INDEX IF NOT EXISTS idx_pay_holds_held ON pay_holds (${j('heldAt')})`,
  `CREATE INDEX IF NOT EXISTS idx_pay_holds_run ON pay_holds (${j('runId')})`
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

`backend/shared/common/migrations/index.js`: add `import paymentsPrevention from './027-payments-prevention.js';` after line 31 and `{ version: '027', name: 'payments-prevention', migration: paymentsPrevention }` after the 026 entry (line 59; add the comma to line 59).

`backend/shared/common/database.js`: after `pay_ground_truth: 'label_id'` (line 254) add `,\n    pay_actions: 'action_id',\n    pay_holds: 'hold_id'`.

`backend/services/payments/tables.js` — append (the existing lines stay byte-identical):

```js
/** Migration 027 (plan P2 ruling 20). Boot never fails without them: prevention reports migration_027_missing. */
export const PREVENTION_TABLES = Object.freeze({ pay_actions: 'action_id', pay_holds: 'hold_id' });
const PREV_ALT = Object.keys(PREVENTION_TABLES).join('|');
const PREV_NAMES = new RegExp(`\\b(${PREV_ALT})\\b`);
const PREV_SQLITE_MISSING = new RegExp(`no such table:\\s*(${PREV_ALT})\\b`, 'i');

/** Missing P2 table: Postgres 42P01 naming pay_actions / pay_holds (a message-less 42P01 counts), or SQLite "no such
 *  table". Same rules as isMissingPaymentsTable, for the 027 tables only. */
export function isMissingPreventionTable(err) {
  const msg = String(err?.message || '');
  if (err?.code === '42P01') return !msg || PREV_NAMES.test(msg);
  return PREV_SQLITE_MISSING.test(msg);
}
```

`backend/services/payments/simulator/cleanup.js` — extend the `tables.js` import (line 8), replace `RUN_TABLES` (lines 11-17) and the one-line `runRows` (line 20); `assertRun` (line 19) and everything below stay unchanged:

```js
import { PAYMENTS_TABLES, PREVENTION_TABLES, isMissingPreventionTable } from '../tables.js';

export const RUN_TABLES = Object.freeze([
  ['pay_checkouts', PAYMENTS_TABLES.pay_checkouts, 'checkoutId'],
  ['pay_scores', PAYMENTS_TABLES.pay_scores, 'checkoutId'],
  ['pay_cards', PAYMENTS_TABLES.pay_cards, 'cardToken'],
  [GROUND_TRUTH_TABLE, PAYMENTS_TABLES[GROUND_TRUTH_TABLE], 'labelId'],
  ['risk_events', 'event_id', 'eventId'],
  ['pay_actions', PREVENTION_TABLES.pay_actions, 'actionId'],
  ['pay_holds', PREVENTION_TABLES.pay_holds, 'holdId']
].map(r => Object.freeze(r)));

// Migration 027 may be absent (prevention OFF): its tables then hold no rows of any run. Any other read error propagates.
const OPTIONAL_TABLES = new Set(Object.keys(PREVENTION_TABLES));
async function runRows(getDb, table, runId) {
  try {
    return (await queryAllByRun(getDb(), table, runId)).filter(r => table !== 'risk_events' || r.domain === RISK_EVENT_DOMAIN);
  } catch (err) {
    if (OPTIONAL_TABLES.has(table) && isMissingPreventionTable(err)) return [];
    throw err;
  }
}
```

Update the file's header comment: "deletes a run's rows from every payments table (P1 tables, `pay_actions`, `pay_holds`), …". In `simulator-runner.test.js:63` the expected list gains `'pay_actions', 'pay_holds'`; in `payments-1.integration.js:201` the expected sorted key list becomes `['pay_actions', 'pay_cards', 'pay_checkouts', 'pay_ground_truth', 'pay_holds', 'pay_scores', 'risk_events']`.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npx vitest run backend/services/payments/__tests__/migration-027.test.js backend/services/payments/__tests__/migration-026.test.js backend/services/payments/__tests__/simulator-runner.test.js`
Expected: PASS (026 test unchanged and green).

- [ ] **Step 5: Run the full unit command (Global Constraints) and commit**

```bash
git add backend/shared/common/migrations/027-payments-prevention.js backend/shared/common/migrations/027-payments-prevention.pg.sql backend/shared/common/migrations/index.js backend/shared/common/init-postgres.sql backend/shared/common/database.js backend/services/payments/tables.js backend/services/payments/simulator/cleanup.js backend/services/payments/__tests__/migration-027.test.js backend/services/payments/__tests__/simulator-runner.test.js backend/services/payments/__tests__/payments-1.integration.js
git commit -m "feat(payments): migration 027 (pay_actions, pay_holds), missing-table detection, cleanup by runId

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---
### Task 2: `PAYMENTS_PACK` — four action policies registered in `shadow` through the bootstrap's pack path; four `payments.*` audit types

**Files:**
- Create: `backend/services/payments/policies/payments-pack.js`, `backend/services/payments/policies/register-pack.js`
- Modify: `backend/agents/core/safety/governance/audit-log.js:26-28` (append four types), `backend/gateway/server.js:366,491` (import; one registration call right after `initSafety`, whose line 490 stays byte-identical)
- Test: `backend/services/payments/__tests__/payments-pack.test.js` (create)

**Interfaces:**
- Consumes: `PolicyRegistry`, `normalizePolicy`, `validatePolicy` (`policy-registry.js:33-80,197-227,327`), `mergePacks` (`bootstrap.js:234`), `DETECTORS` (`safety/layers/rules-layer.js`), `AGENT_CHECKPOINTS`, `MARKETPLACE_CHECKPOINTS` (`safety/constants.js:14,18`), `ATO_PACK` (`services/ato/policies/ato-pack.js:49`).
- Produces: `PAYMENTS_ACTION_CHECKPOINT = 'payment_action'`, `PAYMENTS_CONTENT_TYPE = 'checkout_event'`, `PAYMENTS_POLICY_IDS = { THREE_DS: 'TS-PAY-3DS', DECLINE: 'TS-PAY-DECLINE', VELOCITY_HOLD: 'TS-PAY-VELOCITY-HOLD', REVIEW: 'TS-PAY-REVIEW' }`, `PAYMENTS_POLICIES` (each with `action` ∈ `require_3ds | decline | velocity_hold | manual_review`, `automaticAtBlock: true`), `POLICY_BY_ACTION` (action → policyId), `PAYMENTS_PACK = { name: 'payments', policies, detectors: {} }`; `registerPaymentsPack({ registry, pack, log }) → { registered, total } | { registered: 0, reason: 'registry_unavailable' }`; audit types `payments.action_flagged`, `payments.review_queued`, `payments.action_executed`, `payments.would_have_rollup`.

- [ ] **Step 1: Write the failing test** `backend/services/payments/__tests__/payments-pack.test.js`

```js
// PAYMENTS_PACK (R1; plan P2 ruling 2): four action policies, all shadow, non-content scope, registered next to initSafety
// packs; the registry serves them unchanged, never matches them at a content checkpoint, never overwrites an existing mode.
import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'fs';
import { PolicyRegistry, normalizePolicy, validatePolicy } from '../../../agents/core/safety/policy-registry.js';
import { mergePacks } from '../../../agents/core/safety/bootstrap.js';
import { AGENT_CHECKPOINTS, MARKETPLACE_CHECKPOINTS } from '../../../agents/core/safety/constants.js';
import { AGENT_SAFETY_POLICIES } from '../../../agents/core/safety/policies/agent-safety-pack.js';
import { DETECTORS } from '../../../agents/core/safety/layers/rules-layer.js';
import { AUDIT_EVENT_TYPES, sanitizeAuditEvent } from '../../../agents/core/safety/governance/audit-log.js';
import { MARKETPLACE_PACK } from '../../trust-safety/policies/marketplace-pack.js';
import { ATO_PACK } from '../../ato/policies/ato-pack.js';
import { PAYMENTS_PACK, PAYMENTS_POLICIES, PAYMENTS_POLICY_IDS, POLICY_BY_ACTION, PAYMENTS_ACTION_CHECKPOINT, PAYMENTS_CONTENT_TYPE } from '../policies/payments-pack.js';
import { registerPaymentsPack } from '../policies/register-pack.js';

const memoryStore = () => {
  const rows = new Map();
  return { rows, loadAll: async () => [...rows.values()].map(r => structuredClone(r)), load: async (id) => (rows.has(id) ? structuredClone(rows.get(id)) : null), save: async (p) => { rows.set(p.policyId, structuredClone(p)); } };
};
const ALL_BEFORE = () => [...AGENT_SAFETY_POLICIES, ...MARKETPLACE_PACK.policies, ...ATO_PACK.policies];

describe('PAYMENTS_PACK definitions', () => {
  it('four policies, ids as specified, all shadow, non-content scope, rules layer only, valid, one per action', () => {
    expect(PAYMENTS_PACK.name).toBe('payments');
    expect(PAYMENTS_PACK.detectors).toEqual({});
    expect(PAYMENTS_POLICIES.map(p => p.policyId)).toEqual(['TS-PAY-3DS', 'TS-PAY-DECLINE', 'TS-PAY-VELOCITY-HOLD', 'TS-PAY-REVIEW']);
    expect(Object.values(PAYMENTS_POLICY_IDS)).toEqual(PAYMENTS_POLICIES.map(p => p.policyId));
    for (const p of PAYMENTS_POLICIES) {
      expect(p).toMatchObject({ mode: 'shadow', category: 'payment_fraud', layers: ['rules'], scope: { checkpoints: [PAYMENTS_ACTION_CHECKPOINT], contentTypes: [PAYMENTS_CONTENT_TYPE] }, packVersion: 1, automaticAtBlock: true });
      expect(() => validatePolicy(normalizePolicy(p))).not.toThrow();
      expect(p.rules).toBeUndefined();
      expect(JSON.stringify(p)).not.toMatch(/buyer|seller|marketplace/i);
    }
    expect(POLICY_BY_ACTION).toEqual({ require_3ds: 'TS-PAY-3DS', decline: 'TS-PAY-DECLINE', velocity_hold: 'TS-PAY-VELOCITY-HOLD', manual_review: 'TS-PAY-REVIEW' });
  });
  it('merges with the agent, marketplace and ATO packs into 30 + 4 = 34 policies (no duplicate id, no detector)', () => {
    const { policies, extraDetectors } = mergePacks([MARKETPLACE_PACK, ATO_PACK, PAYMENTS_PACK], { coreDetectorNames: Object.keys(DETECTORS), existingPolicyIds: AGENT_SAFETY_POLICIES.map(p => p.policyId) });
    expect(AGENT_SAFETY_POLICIES.length + MARKETPLACE_PACK.policies.length + ATO_PACK.policies.length).toBe(30);
    expect(AGENT_SAFETY_POLICIES.length + policies.length).toBe(34);
    expect(Object.keys(extraDetectors).sort()).toEqual(Object.keys(MARKETPLACE_PACK.detectors).sort());
  });
  it('the gateway registers the pack right after initSafety, whose (ATO-pinned) call text is unchanged', () => {
    const server = readFileSync(new URL('../../../gateway/server.js', import.meta.url), 'utf8');
    expect(server).toContain('initSafety({ getDb: getDbOps, packs: [MARKETPLACE_PACK, ATO_PACK] })');   // ato-pack.test.js:115 pins it
    expect(server).toContain("import { registerPaymentsPack } from '../services/payments/policies/register-pack.js';");
    const init = server.indexOf('await initSafety(');
    const reg = server.indexOf('await registerPaymentsPack({ registry: safetyRuntime.registry })');
    expect(reg).toBeGreaterThan(init);
    expect(reg).toBeLessThan(server.indexOf('registerApprovalCaseSubscriber('));
  });
});

describe('the existing registry serves PAYMENTS_PACK unchanged (no extension)', () => {
  it('register: 4 new shadow rows (version 1) with a policy.registered audit each; a second boot is a no-op', async () => {
    const store = memoryStore();
    const audit = { record: vi.fn() };
    const reg = new PolicyRegistry({ store, audit });
    await reg.init();
    for (const def of PAYMENTS_POLICIES) await reg.register(def);
    expect([...store.rows.values()].map(p => [p.policyId, p.mode, p.version])).toEqual(PAYMENTS_POLICIES.map(p => [p.policyId, 'shadow', 1]));
    expect(audit.record.mock.calls.map(([e]) => [e.type, e.subject.id, e.summary.mode])).toEqual(PAYMENTS_POLICIES.map(p => ['policy.registered', p.policyId, 'shadow']));
    const before = JSON.stringify([...store.rows.values()]);
    const reg2 = new PolicyRegistry({ store, audit });
    await reg2.init();
    for (const def of PAYMENTS_POLICIES) await reg2.register(def);
    expect(JSON.stringify([...store.rows.values()])).toBe(before);
    expect(audit.record).toHaveBeenCalledTimes(4);
  });
  it('registering never touches the 30 existing rows (one at block) and never resets an existing TS-PAY row\'s mode or version', async () => {
    const store = memoryStore();
    const reg = new PolicyRegistry({ store });
    await reg.init();
    for (const def of ALL_BEFORE()) await reg.register(def);
    expect(store.rows.size).toBe(30);
    expect([...store.rows.values()].some(p => p.mode === 'block')).toBe(true);
    const existing = JSON.stringify([...store.rows.values()]);
    for (const def of PAYMENTS_POLICIES) await reg.register(def);
    expect(store.rows.size).toBe(34);
    expect(JSON.stringify([...store.rows.keys()].filter(id => !id.startsWith('TS-PAY-')).map(id => store.rows.get(id)))).toBe(JSON.stringify(JSON.parse(existing)));
    const row = structuredClone(store.rows.get('TS-PAY-DECLINE'));
    row.mode = 'escalate'; row.version = 3;
    store.rows.set('TS-PAY-DECLINE', row);
    const reg2 = new PolicyRegistry({ store });
    await reg2.init();
    for (const def of PAYMENTS_POLICIES) await reg2.register(def);
    expect(store.rows.get('TS-PAY-DECLINE')).toMatchObject({ mode: 'escalate', version: 3 });
  });
  it('is never matched at any content checkpoint, so no cascade layer or paid call runs for it', async () => {
    const reg = new PolicyRegistry({ store: memoryStore() });
    await reg.init();
    for (const def of PAYMENTS_POLICIES) await reg.register(def);
    for (const cp of [...AGENT_CHECKPOINTS, ...MARKETPLACE_CHECKPOINTS]) for (const ct of ['text', 'json', 'image', 'document']) {
      expect(reg.match(cp, ct).filter(p => p.policyId.startsWith('TS-PAY-'))).toEqual([]);
    }
    expect(reg.match(PAYMENTS_ACTION_CHECKPOINT, PAYMENTS_CONTENT_TYPE).map(p => p.policyId)).toEqual(PAYMENTS_POLICIES.map(p => p.policyId));
  });
});

describe('registerPaymentsPack (ruling 2): the bootstrap pack path next to initSafety', () => {
  it('30 existing rows -> 34; re-registration is a no-op; a promoted row keeps its mode; no registry -> nothing, a code', async () => {
    const store = memoryStore();
    const audit = { record: vi.fn() };
    const reg = new PolicyRegistry({ store, audit });
    await reg.init();
    for (const def of ALL_BEFORE()) await reg.register(def);
    const log = vi.fn();
    expect(await registerPaymentsPack({ registry: reg, log })).toEqual({ registered: 4, total: 34 });
    expect(log).toHaveBeenCalledWith('[payments] PAYMENTS_PACK: 4 policies (4 new, shadow), registry now 34');
    expect(audit.record.mock.calls.filter(([e]) => e.type === 'policy.registered' && e.subject.id.startsWith('TS-PAY-'))).toHaveLength(4);
    const row = structuredClone(store.rows.get('TS-PAY-REVIEW')); row.mode = 'flag'; store.rows.set('TS-PAY-REVIEW', row);
    const reg2 = new PolicyRegistry({ store, audit });
    await reg2.init();
    expect(await registerPaymentsPack({ registry: reg2, log })).toEqual({ registered: 0, total: 34 });
    expect(store.rows.get('TS-PAY-REVIEW').mode).toBe('flag');
    expect(await registerPaymentsPack({ registry: null, log })).toEqual({ registered: 0, reason: 'registry_unavailable' });
  });
  it('refuses, before writing anything, a pack id outside TS-PAY- (it could otherwise claim another policy) or a duplicate id', async () => {
    const store = memoryStore();
    const reg = new PolicyRegistry({ store });
    await reg.init();
    for (const def of ALL_BEFORE()) await reg.register(def);
    const foreign = { name: 'payments', detectors: {}, policies: [{ ...PAYMENTS_POLICIES[0], policyId: 'TS-ATO-LOCK' }] };
    await expect(registerPaymentsPack({ registry: reg, pack: foreign, log: () => {} })).rejects.toMatchObject({ code: 'pack_invalid' });
    const dup = { name: 'payments', detectors: {}, policies: [PAYMENTS_POLICIES[0], PAYMENTS_POLICIES[0]] };
    await expect(registerPaymentsPack({ registry: reg, pack: dup, log: () => {} })).rejects.toThrow(/defined twice/);
    expect(store.rows.size).toBe(30);
  });
});

describe('payments audit types (plan P2 ruling 11)', () => {
  it('the four payments types are accepted, additive, and their summaries keep the executor keys', () => {
    for (const t of ['payments.action_flagged', 'payments.review_queued', 'payments.action_executed', 'payments.would_have_rollup']) expect(AUDIT_EVENT_TYPES).toContain(t);
    expect(AUDIT_EVENT_TYPES).toEqual(expect.arrayContaining(['policy.registered', 'account_security.would_have_rollup']));
    const e = sanitizeAuditEvent({ type: 'payments.action_executed', actor: 'payments-prevention', subject: { kind: 'checkout', id: 'CHK-ABCDEFGH-000001' },
      summary: { policyId: 'TS-PAY-DECLINE', policyVersion: 1, mode: 'block', action: 'decline', outcome: 'executed', band: 'critical', basis: 'deterministic', amountAtRisk: 12.5, carrier: 'merchant', reasonCodes: ['band_critical'] },
      refs: ['PAC-abcdefghijklmnopabcd', 'CHK-ABCDEFGH-000001'] });
    expect(e.summary).toEqual({ policyId: 'TS-PAY-DECLINE', policyVersion: 1, mode: 'block', action: 'decline', outcome: 'executed', band: 'critical', basis: 'deterministic', amountAtRisk: 12.5, carrier: 'merchant', reasonCodes: ['band_critical'] });
    expect(e.refs).toEqual(['PAC-abcdefghijklmnopabcd', 'CHK-ABCDEFGH-000001']);
  });
});
```

(Verified: `sanitizeAuditEvent` returns `{ type, actor, subject, summary, refs }`, drops summary keys matching `SECRET_KEY` and refs failing `REF_ID` / `redactPII`, `audit-log.js:64-82`.)

- [ ] **Step 2: Run the test to verify it fails**

Run: `npx vitest run backend/services/payments/__tests__/payments-pack.test.js`
Expected: FAIL — `Cannot find module '../policies/payments-pack.js'`.

- [ ] **Step 3: Implement**

`backend/services/payments/policies/payments-pack.js`:

```js
// backend/services/payments/policies/payments-pack.js
/**
 * Payments domain pack v1 (spec §6; plan P2 rulings 2-4): the four checkout-friction action policies. All start in shadow
 * and are registered at boot by register-pack.js right after initSafety (the bootstrap's pack path: mergePacks, then
 * registry.register); an existing row is never overwritten (the registry upgrades only by packVersion, never a mode). They are NOT content policies: their
 * scope names a checkpoint ('payment_action') and a content type ('checkout_event') that no engine.check() call uses, so no
 * cascade layer, verdict or paid call runs for them. The registry serves their mode, version history, promotion gates and
 * mode-change audit. The executor (services/payments/executor.js) reads mode and version: shadow records the would-have
 * action, flag records and audits, escalate queues the checkout for manual review (recorded, no case-queue write in P2),
 * block executes the action on the simulated checkout (payments tables only). Promotions are the user's.
 */
export const PAYMENTS_ACTION_CHECKPOINT = 'payment_action';
export const PAYMENTS_CONTENT_TYPE = 'checkout_event';
export const PAYMENTS_POLICY_IDS = Object.freeze({ THREE_DS: 'TS-PAY-3DS', DECLINE: 'TS-PAY-DECLINE', VELOCITY_HOLD: 'TS-PAY-VELOCITY-HOLD', REVIEW: 'TS-PAY-REVIEW' });
const PACK_VERSION = 1;
const scope = () => ({ checkpoints: [PAYMENTS_ACTION_CHECKPOINT], contentTypes: [PAYMENTS_CONTENT_TYPE] });
const base = { category: 'payment_fraud', layers: ['rules'], severity: 'high', mode: 'shadow', packVersion: PACK_VERSION, owner: 'payments-risk', automaticAtBlock: true };

export const PAYMENTS_POLICIES = Object.freeze([
  {
    ...base, policyId: PAYMENTS_POLICY_IDS.THREE_DS, name: 'Payments 3-D Secure challenge', action: 'require_3ds', scope: scope(),
    description: 'Require a 3-D Secure challenge for a checkout whose effective band is grey.',
    constitution: 'Action policy (not a content policy). Fires on a checkout whose effective payments band (deterministic score, raised only by the grey-zone agent) is grey and whose amount reaches the configured minimum. At block the simulated checkout is marked challenge_required; a passed challenge shifts fraud liability to the issuer.'
  },
  {
    ...base, policyId: PAYMENTS_POLICY_IDS.DECLINE, name: 'Payments decline', action: 'decline', scope: scope(),
    description: 'Decline a checkout whose deterministic band is critical.',
    constitution: 'Action policy (not a content policy). Fires on a checkout whose deterministic payments band is critical (the agent never produces critical). At block the simulated checkout is marked declined.'
  },
  {
    ...base, policyId: PAYMENTS_POLICY_IDS.VELOCITY_HOLD, name: 'Payments velocity hold', action: 'velocity_hold', scope: scope(),
    description: 'Time-boxed hold on a card fingerprint, device key or BIN after a velocity trigger; later checkouts on a held target are held.',
    constitution: 'Action policy (not a content policy). Fires when a velocity feature reaches its configured threshold (cards per device, small-amount checkouts per BIN, fraud-class declines per card) and on a checkout that touches an active hold. The hold names its target kind and expires by event time. At block the triggering hold is placed and matching later checkouts are marked held.'
  },
  {
    ...base, policyId: PAYMENTS_POLICY_IDS.REVIEW, name: 'Payments manual review', action: 'manual_review', scope: scope(),
    description: 'Send the order to manual review before fulfilment when the effective band is high.',
    constitution: 'Action policy (not a content policy). Fires on a checkout whose effective payments band is high (deterministic, or grey raised to high by the grey-zone agent). At block the simulated checkout is marked review_required.'
  }
].map(p => Object.freeze(p)));

/** action -> policy id (one policy per action; defined once, F5). */
export const POLICY_BY_ACTION = Object.freeze(Object.fromEntries(PAYMENTS_POLICIES.map(p => [p.action, p.policyId])));

export const PAYMENTS_PACK = Object.freeze({ name: 'payments', policies: PAYMENTS_POLICIES, detectors: {} });
```

`backend/agents/core/safety/governance/audit-log.js` — extend the list (lines 26-28):

```js
  'account_security.action_applied', 'account_security.action_flagged', 'account_security.case_opened',
  'account_security.payout_hold_changed', 'account_security.would_have_rollup',
  'account_security.recovery_step', 'account_security.funds_lost',
  'payments.action_flagged', 'payments.review_queued', 'payments.action_executed', 'payments.would_have_rollup'
]);
```

`backend/services/payments/policies/register-pack.js`:

```js
// backend/services/payments/policies/register-pack.js
/**
 * Registers PAYMENTS_PACK through the same two steps initSafety uses for packs (bootstrap.js:266-270): mergePacks validation
 * (no duplicate id, no detector override) against the live ids, then registry.register per policy (new -> created in its
 * pack mode, shadow; existing -> pack upgrade only, never a mode change; policy-registry.js:197-227). It runs right after
 * initSafety so the gateway's initSafety line, pinned by ATO's ato-pack.test.js:115, stays byte-identical (plan P2 ruling 2).
 */
import { mergePacks } from '../../../agents/core/safety/bootstrap.js';
import { DETECTORS } from '../../../agents/core/safety/layers/rules-layer.js';
import { PAYMENTS_PACK } from './payments-pack.js';

export async function registerPaymentsPack({ registry, pack = PAYMENTS_PACK, log = console.log }) {
  if (!registry) { log('[payments] PAYMENTS_PACK not registered: no policy registry (safety disabled)'); return { registered: 0, reason: 'registry_unavailable' }; }
  for (const p of pack.policies) if (!/^TS-PAY-[A-Z0-9-]{1,40}$/.test(String(p.policyId))) throw Object.assign(new Error('a payments pack policy id must start with TS-PAY-'), { code: 'pack_invalid' });
  const own = new Set(pack.policies.map(p => p.policyId));
  const before = new Set(registry.list().map(p => p.policyId));
  const { policies } = mergePacks([pack], { coreDetectorNames: Object.keys(DETECTORS), existingPolicyIds: [...before].filter(id => !own.has(id)) });
  for (const def of policies) await registry.register(def);
  const added = policies.filter(d => !before.has(d.policyId)).length;
  const total = registry.list().length;
  log(`[payments] PAYMENTS_PACK: ${policies.length} policies (${added} new, shadow), registry now ${total}`);
  return { registered: added, total };
}
```

`backend/gateway/server.js`: after line 366 add `import { registerPaymentsPack } from '../services/payments/policies/register-pack.js';`. Line 490 is **unchanged**. Insert after line 491 (`if (safetyRuntime) {`):

```js
    // Payments P2: PAYMENTS_PACK (4 checkout-friction policies, shadow) through the bootstrap's pack path (mergePacks +
    // registry.register; never overwrites a mode). A failure leaves payments prevention in its shadow fallback.
    try { await registerPaymentsPack({ registry: safetyRuntime.registry }); } catch (err) { console.warn(`[payments] PAYMENTS_PACK registration failed: ${err?.code || err?.name || 'error'}`); }
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npx vitest run backend/services/payments/__tests__/payments-pack.test.js backend/services/ato/__tests__/ato-pack.test.js backend/agents/core/safety/__tests__/audit-log.test.js backend/services/trust-safety/__tests__/api-governance.test.js`
Expected: PASS (ATO pack and audit tests unchanged and green).

- [ ] **Step 5: Run the full unit command and commit**

```bash
git add backend/services/payments/policies/payments-pack.js backend/services/payments/policies/register-pack.js backend/agents/core/safety/governance/audit-log.js backend/gateway/server.js backend/services/payments/__tests__/payments-pack.test.js
git commit -m "feat(payments): PAYMENTS_PACK (four checkout-friction policies, shadow) registered at boot; payments audit types

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---
### Task 3: Core decision primitives (`payment-risk/actions.js`) and the versioned rules file (`pay-actions-v1`)

**Files:**
- Create: `backend/agents/core/payment-risk/actions.js`
- Create: `backend/services/payments/config/pay-actions-v1.json`, `backend/services/payments/actions-config.js`
- Test: `backend/agents/core/payment-risk/__tests__/actions.test.js`, `backend/services/payments/__tests__/actions-config.test.js` (create)

**Interfaces:**
- Consumes: `BANDS`, `BAND_RANK` (`payment-risk/bands.js:3-4`); `LIABILITY_SHIFT_OUTCOMES`, `MAX_AMOUNT` (`vocabulary.js:13,19`); `FEATURE_IDS`, `PARAMS` (`features.js:9,13`); `deepFreeze` (`services/ato/constants.js:29`); `POLICY_BY_ACTION` (Task 2).
- Produces (core, pure): `ACTIONS`, `OUTCOMES`, `HOLD_KINDS`, `LIABILITY_CARRIERS`, `AGENT_VERDICTS`, `PREVENTION_STATE_OF`, `STATE_RANK`, `outcomeFor(mode) → outcome`, `centsOf(amount) → int|null`, `usdOf(cents) → number|null`, `liabilityOf(issuer) → { carrier, basis, threeDS }`, `validateActionsConfig(cfg, { featureIds }) → cfg` (throws `code: 'actions_schema'`), `selectActions({ band, amount, raw }, cfg) → [{ ruleId, action, reasonCodes, holds: [{ kind, ttlMinutes, smallAmountOnly }] }]`, `expiresAtOf(heldAtIso, ttlMinutes) → iso`, `holdActive(hold, { ts, amount, smallAmount }) → boolean`, `preventionStateOf(records) → state|null`, `agentBand({ verdict, band }) → band`.
- Produces (services): `ACTIVE_ACTIONS_FILE = 'pay-actions-v1.json'`, `actionsUrl(file)`, `loadActionsConfig(url)` (codes `actions_parse` / `actions_schema`, frozen), `ACTIONS_CONFIG`.

- [ ] **Step 1: Write the failing core test** `backend/agents/core/payment-risk/__tests__/actions.test.js`

```js
// Plan P2 rulings 3-8, 14: pure decision primitives. Money and mode paths get adversarial cases.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import {
  ACTIONS, OUTCOMES, HOLD_KINDS, LIABILITY_CARRIERS, PREVENTION_STATE_OF, STATE_RANK, outcomeFor, centsOf, usdOf, liabilityOf,
  validateActionsConfig, selectActions, expiresAtOf, holdActive, preventionStateOf, agentBand
} from '../actions.js';
import { FEATURE_IDS } from '../features.js';

const CFG = {
  version: 'pay-actions-test',
  rules: [
    { id: 'three_ds', action: 'require_3ds', bands: ['grey'], minAmount: 25 },
    { id: 'review', action: 'manual_review', bands: ['high'] },
    { id: 'decline', action: 'decline', bands: ['critical'] },
    { id: 'velocity_hold', action: 'velocity_hold', triggers: [
      { kind: 'device', feature: 'device_cards_h24', rawGte: 6, ttlMinutes: 1440 },
      { kind: 'bin', feature: 'bin_small_m15', rawGte: 10, ttlMinutes: 60, smallAmountOnly: true },
      { kind: 'card', feature: 'declines_card_h24', rawGte: 3, ttlMinutes: 1440 }
    ] }
  ]
};
const ok = () => validateActionsConfig(structuredClone(CFG), { featureIds: FEATURE_IDS });

describe('vocabulary and modes', () => {
  it('fixed vocabularies; every action has a prevention state; states are ranked', () => {
    expect(ACTIONS).toEqual(['require_3ds', 'manual_review', 'decline', 'velocity_hold']);
    expect(OUTCOMES).toEqual(['would_have', 'flagged', 'review_queued', 'executed']);
    expect(HOLD_KINDS).toEqual(['card', 'device', 'bin']);
    expect(LIABILITY_CARRIERS).toEqual(['issuer', 'merchant', 'none', 'pending']);
    expect(Object.keys(PREVENTION_STATE_OF).sort()).toEqual([...ACTIONS].sort());
    expect(STATE_RANK.declined > STATE_RANK.held && STATE_RANK.held > STATE_RANK.challenge_required && STATE_RANK.challenge_required > STATE_RANK.review_required).toBe(true);
  });
  it('outcomeFor maps each resolved mode; anything unknown is would_have (never executed)', () => {
    expect(['shadow', 'flag', 'escalate', 'block'].map(outcomeFor)).toEqual(['would_have', 'flagged', 'review_queued', 'executed']);
    for (const m of ['draft', 'retired', 'BLOCK', '', null, undefined, 'enforce']) expect(outcomeFor(m)).toBe('would_have');
  });
});

describe('money (adversarial)', () => {
  it('amounts become integer cents (nearest cent); invalid amounts are null, never negative or NaN', () => {
    expect(centsOf(12.35)).toBe(1235);
    expect(centsOf(19.999)).toBe(2000);
    expect(centsOf(0.1 + 0.2)).toBe(30);
    expect(centsOf(50000)).toBe(5000000);
    for (const bad of [0, -1, -0.01, NaN, Infinity, 50000.01, '12', null, undefined, {}]) expect(centsOf(bad)).toBeNull();
    expect(usdOf(1235)).toBe(12.35);
    expect(usdOf(null)).toBeNull();
    expect(usdOf(12.5)).toBeNull();
  });
});

describe('liability carrier under the 3-D Secure liability shift', () => {
  it('pending without an issuer result; none when not authorised; issuer only when authenticated and shifted', () => {
    expect(liabilityOf(null)).toEqual({ carrier: 'pending', basis: 'issuer_pending', threeDS: null });
    expect(liabilityOf({ decision: 'declined', responseCode: '59', threeDS: 'frictionless', liabilityShift: true })).toEqual({ carrier: 'none', basis: 'not_authorized', threeDS: 'frictionless' });
    expect(liabilityOf({ decision: 'not_authorized', threeDS: 'challenge_failed', liabilityShift: false }).carrier).toBe('none');
    expect(liabilityOf({ decision: 'approved', threeDS: 'challenge_passed', liabilityShift: true })).toEqual({ carrier: 'issuer', basis: 'three_ds_shift', threeDS: 'challenge_passed' });
    expect(liabilityOf({ decision: 'approved', threeDS: 'frictionless', liabilityShift: true }).carrier).toBe('issuer');
    expect(liabilityOf({ decision: 'approved', threeDS: 'not_attempted', liabilityShift: false })).toEqual({ carrier: 'merchant', basis: 'no_shift', threeDS: 'not_attempted' });
    // a forged flag without an authenticating outcome never shifts liability
    expect(liabilityOf({ decision: 'approved', threeDS: 'not_attempted', liabilityShift: true }).carrier).toBe('merchant');
    expect(liabilityOf({ decision: 'approved', threeDS: 'challenge_passed', liabilityShift: 'yes' }).carrier).toBe('merchant');
  });
});

describe('rules config validation', () => {
  it('accepts the test config and the committed pay-actions-v1', () => {
    expect(ok().version).toBe('pay-actions-test');
    const v1 = JSON.parse(readFileSync(new URL('../../../../services/payments/config/pay-actions-v1.json', import.meta.url), 'utf8'));
    expect(() => validateActionsConfig(v1, { featureIds: FEATURE_IDS })).not.toThrow();
  });
  it.each([
    ['no version', (c) => { delete c.version; }],
    ['unknown action', (c) => { c.rules[0].action = 'refund'; }],
    ['duplicate action', (c) => { c.rules.push({ id: 'x', action: 'decline', bands: ['high'] }); }],
    ['missing action', (c) => { c.rules.splice(1, 1); }],
    ['unknown band', (c) => { c.rules[0].bands = ['amber']; }],
    ['empty bands', (c) => { c.rules[1].bands = []; }],
    ['negative minAmount', (c) => { c.rules[0].minAmount = -1; }],
    ['unknown feature', (c) => { c.rules[3].triggers[0].feature = 'buyer_age'; }],
    ['unknown hold kind', (c) => { c.rules[3].triggers[0].kind = 'ip'; }],
    ['zero threshold', (c) => { c.rules[3].triggers[0].rawGte = 0; }],
    ['ttl too long', (c) => { c.rules[3].triggers[0].ttlMinutes = 20000; }],
    ['fractional ttl', (c) => { c.rules[3].triggers[0].ttlMinutes = 1.5; }],
    ['no triggers', (c) => { c.rules[3].triggers = []; }],
    ['bad rule id', (c) => { c.rules[0].id = 'Three DS'; }]
  ])('rejects %s with code actions_schema', (_n, mutate) => {
    const c = structuredClone(CFG);
    mutate(c);
    expect(() => validateActionsConfig(c, { featureIds: FEATURE_IDS })).toThrow(expect.objectContaining({ code: 'actions_schema' }));
  });
});

describe('selectActions', () => {
  it('band rules fire on their band and amount; reason codes are code-shaped', () => {
    const cfg = ok();
    expect(selectActions({ band: 'grey', amount: 30, raw: null }, cfg)).toEqual([{ ruleId: 'three_ds', action: 'require_3ds', reasonCodes: ['band_grey', 'amount_gte_25'], holds: [] }]);
    expect(selectActions({ band: 'grey', amount: 24.99, raw: null }, cfg)).toEqual([]);
    expect(selectActions({ band: 'high', amount: 1, raw: null }, cfg).map(a => a.action)).toEqual(['manual_review']);
    expect(selectActions({ band: 'critical', amount: 1, raw: null }, cfg).map(a => a.action)).toEqual(['decline']);
    expect(selectActions({ band: 'low', amount: 1000, raw: null }, cfg)).toEqual([]);
    for (const a of selectActions({ band: 'grey', amount: 30, raw: { device_cards_h24: 9 } }, cfg)) for (const r of a.reasonCodes) expect(r).toMatch(/^[a-z0-9_]{1,64}$/);
  });
  it('velocity triggers fire at any band from raw values only; a missing or non-numeric raw never fires; raw null (pass 2) never fires', () => {
    const cfg = ok();
    const hold = (raw, band = 'low') => selectActions({ band, amount: 2, raw }, cfg).find(a => a.action === 'velocity_hold');
    expect(hold({ device_cards_h24: 6 })).toEqual({ ruleId: 'velocity_hold', action: 'velocity_hold', reasonCodes: ['trigger_device_cards_h24'], holds: [{ kind: 'device', ttlMinutes: 1440, smallAmountOnly: false }] });
    expect(hold({ device_cards_h24: 5.99 })).toBeUndefined();
    expect(hold({ bin_small_m15: 10, declines_card_h24: 3 }).holds.map(h => h.kind)).toEqual(['bin', 'card']);
    expect(hold({ bin_small_m15: 10 }).holds[0].smallAmountOnly).toBe(true);
    expect(hold({ device_cards_h24: '9' })).toBeUndefined();
    expect(hold({ device_cards_h24: null })).toBeUndefined();
    expect(hold({ device_cards_h24: NaN })).toBeUndefined();
    expect(selectActions({ band: 'high', amount: 2, raw: null }, cfg).some(a => a.action === 'velocity_hold')).toBe(false);
    expect(hold({ device_cards_h24: 6 }, 'critical')).toBeDefined();
  });
});

describe('holds and states', () => {
  it('expiry is event time + ttl; active is heldAt <= ts < expiresAt; small-only holds ignore larger amounts', () => {
    const heldAt = '2026-12-10T12:00:00.000Z';
    expect(expiresAtOf(heldAt, 60)).toBe('2026-12-10T13:00:00.000Z');
    const h = { heldAt, expiresAt: expiresAtOf(heldAt, 60), smallAmountOnly: true };
    const at = (ts, amount) => holdActive(h, { ts, amount, smallAmount: 5 });
    expect(at('2026-12-10T12:00:00.000Z', 2)).toBe(true);
    expect(at('2026-12-10T12:59:59.999Z', 5)).toBe(true);
    expect(at('2026-12-10T13:00:00.000Z', 2)).toBe(false);
    expect(at('2026-12-10T11:59:59.999Z', 2)).toBe(false);
    expect(at('2026-12-10T12:30:00.000Z', 5.01)).toBe(false);
    expect(holdActive({ ...h, smallAmountOnly: false }, { ts: '2026-12-10T12:30:00.000Z', amount: 900, smallAmount: 5 })).toBe(true);
    expect(holdActive(null, { ts: heldAt, amount: 1, smallAmount: 5 })).toBe(false);
  });
  it('preventionStateOf takes the strongest non-null state; would-have rows have none', () => {
    expect(preventionStateOf([])).toBeNull();
    expect(preventionStateOf([{ preventionState: null }, { preventionState: null }])).toBeNull();
    expect(preventionStateOf([{ preventionState: 'review_required' }, { preventionState: 'challenge_required' }])).toBe('challenge_required');
    expect(preventionStateOf([{ preventionState: 'held' }, { preventionState: 'declined' }, { preventionState: 'review_required' }])).toBe('declined');
    expect(preventionStateOf([{ preventionState: 'bogus' }])).toBeNull();
  });
  it('agentBand is raise-only: BLOCK lifts grey to high, nothing else changes a band, never critical, never lower', () => {
    expect(agentBand({ verdict: 'BLOCK', band: 'grey' })).toBe('high');
    for (const band of ['low', 'high', 'critical']) expect(agentBand({ verdict: 'BLOCK', band })).toBe(band);
    for (const verdict of ['APPROVE', 'CHALLENGE', null, 'block', 'ESCALATE']) expect(agentBand({ verdict, band: 'grey' })).toBe('grey');
  });
});

describe('domain neutrality', () => {
  it('actions.js never names the account roles or the marketplace', () => {
    expect(readFileSync(new URL('../actions.js', import.meta.url), 'utf8')).not.toMatch(/buyer|seller|marketplace/i);
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `npx vitest run backend/agents/core/payment-risk/__tests__/actions.test.js`
Expected: FAIL — `Cannot find module '../actions.js'`.

- [ ] **Step 3: Implement `backend/agents/core/payment-risk/actions.js`**

```js
// backend/agents/core/payment-risk/actions.js
/**
 * Checkout-friction decision primitives (plan P2 rulings 3-8, 14). Pure, domain-neutral, side-effect free. The domain
 * wiring maps actions to its policies and does every read and write. Money is handled in integer cents; liability follows
 * the stored issuer result (3-D Secure liability shift); holds expire by event time; the agent band is raise-only.
 */
import { BANDS } from './bands.js';
import { LIABILITY_SHIFT_OUTCOMES, MAX_AMOUNT } from './vocabulary.js';

export const ACTIONS = Object.freeze(['require_3ds', 'manual_review', 'decline', 'velocity_hold']);
export const OUTCOMES = Object.freeze(['would_have', 'flagged', 'review_queued', 'executed']);
export const HOLD_KINDS = Object.freeze(['card', 'device', 'bin']);
export const LIABILITY_CARRIERS = Object.freeze(['issuer', 'merchant', 'none', 'pending']);
export const AGENT_VERDICTS = Object.freeze(['APPROVE', 'CHALLENGE', 'BLOCK']);
/** The effect an EXECUTED action has on its own simulated checkout (ruling 4). */
export const PREVENTION_STATE_OF = Object.freeze({ decline: 'declined', velocity_hold: 'held', require_3ds: 'challenge_required', manual_review: 'review_required' });
export const STATE_RANK = Object.freeze({ review_required: 1, challenge_required: 2, held: 3, declined: 4 });
const CODE_RE = /^[a-z0-9_]{1,64}$/;
const MAX_TTL_MINUTES = 10080;   // 7 days

/** The outcome a resolved mode produces (ruling 3). Anything that is not a known enforcing mode records would_have. */
export function outcomeFor(mode) {
  if (mode === 'flag') return 'flagged';
  if (mode === 'escalate') return 'review_queued';
  if (mode === 'block') return 'executed';
  return 'would_have';
}

/** Integer cents of a valid amount (0 < amount <= MAX_AMOUNT), else null. */
export const centsOf = (amount) => (typeof amount === 'number' && Number.isFinite(amount) && amount > 0 && amount <= MAX_AMOUNT ? Math.round(amount * 100) : null);
export const usdOf = (cents) => (Number.isInteger(cents) ? cents / 100 : null);

/** Who carries a fraud loss for this checkout under the 3-D Secure liability shift (ruling 5). */
export function liabilityOf(issuer) {
  if (!issuer || typeof issuer !== 'object') return { carrier: 'pending', basis: 'issuer_pending', threeDS: null };
  const threeDS = typeof issuer.threeDS === 'string' ? issuer.threeDS : null;
  if (issuer.decision !== 'approved') return { carrier: 'none', basis: 'not_authorized', threeDS };
  const shifted = issuer.liabilityShift === true && LIABILITY_SHIFT_OUTCOMES.includes(threeDS);
  return shifted ? { carrier: 'issuer', basis: 'three_ds_shift', threeDS } : { carrier: 'merchant', basis: 'no_shift', threeDS };
}

function schemaError(msg) { return Object.assign(new Error(`actions config: ${msg}`), { code: 'actions_schema' }); }

/** Validates a rules file: one rule per action; band rules name known bands; the hold rule names known features and kinds. */
export function validateActionsConfig(cfg, { featureIds }) {
  if (!cfg || typeof cfg.version !== 'string' || !/^pay-actions-[a-z0-9-]{1,40}$/.test(cfg.version)) throw schemaError('version');
  if (!Array.isArray(cfg.rules)) throw schemaError('rules');
  const seen = new Set();
  for (const r of cfg.rules) {
    if (!r || typeof r.id !== 'string' || !CODE_RE.test(r.id)) throw schemaError('rule id');
    if (!ACTIONS.includes(r.action) || seen.has(r.action)) throw schemaError(`action ${r?.action}`);
    seen.add(r.action);
    if (r.action === 'velocity_hold') {
      if (!Array.isArray(r.triggers) || !r.triggers.length) throw schemaError('triggers');
      for (const t of r.triggers) {
        if (!HOLD_KINDS.includes(t?.kind)) throw schemaError('hold kind');
        if (!featureIds.includes(t.feature)) throw schemaError(`feature ${t.feature}`);
        if (!(typeof t.rawGte === 'number' && Number.isFinite(t.rawGte) && t.rawGte > 0)) throw schemaError('rawGte');
        if (!(Number.isInteger(t.ttlMinutes) && t.ttlMinutes >= 1 && t.ttlMinutes <= MAX_TTL_MINUTES)) throw schemaError('ttlMinutes');
        if (t.smallAmountOnly !== undefined && typeof t.smallAmountOnly !== 'boolean') throw schemaError('smallAmountOnly');
      }
    } else {
      if (!Array.isArray(r.bands) || !r.bands.length || !r.bands.every(b => BANDS.includes(b))) throw schemaError('bands');
      if (r.minAmount !== undefined && !(typeof r.minAmount === 'number' && Number.isFinite(r.minAmount) && r.minAmount >= 0)) throw schemaError('minAmount');
    }
  }
  for (const a of ACTIONS) if (!seen.has(a)) throw schemaError(`missing action ${a}`);
  return cfg;
}

/** The actions a checkout fires (ruling 7). Band rules use the effective band; velocity triggers use raw values (pass 1 only). */
export function selectActions({ band, amount, raw }, cfg) {
  const out = [];
  for (const r of cfg.rules) {
    if (r.action === 'velocity_hold') {
      if (!raw || typeof raw !== 'object') continue;
      const hits = r.triggers.filter(t => typeof raw[t.feature] === 'number' && Number.isFinite(raw[t.feature]) && raw[t.feature] >= t.rawGte);
      if (hits.length) out.push({ ruleId: r.id, action: r.action, reasonCodes: hits.map(t => `trigger_${t.feature}`), holds: hits.map(t => ({ kind: t.kind, ttlMinutes: t.ttlMinutes, smallAmountOnly: t.smallAmountOnly === true })) });
      continue;
    }
    if (!r.bands.includes(band)) continue;
    if (r.minAmount && !(typeof amount === 'number' && amount >= r.minAmount)) continue;
    out.push({ ruleId: r.id, action: r.action, reasonCodes: [`band_${band}`, ...(r.minAmount ? [`amount_gte_${String(r.minAmount).replace(/\D/g, '_')}`] : [])], holds: [] });
  }
  return out;
}

export const expiresAtOf = (heldAtIso, ttlMinutes) => new Date(Date.parse(heldAtIso) + ttlMinutes * 60000).toISOString();

/** A hold covers a checkout at event time ts when heldAt <= ts < expiresAt and, for a small-amount hold, amount <= smallAmount. */
export function holdActive(hold, { ts, amount, smallAmount }) {
  if (!hold || typeof hold.heldAt !== 'string' || typeof hold.expiresAt !== 'string' || typeof ts !== 'string') return false;
  if (!(hold.heldAt <= ts && ts < hold.expiresAt)) return false;
  return !hold.smallAmountOnly || (typeof amount === 'number' && amount <= smallAmount);
}

/** The strongest prevention state among records (declined > held > challenge_required > review_required), else null. */
export function preventionStateOf(records) {
  let best = null;
  for (const r of records || []) {
    const s = r?.preventionState;
    if (Object.hasOwn(STATE_RANK, s) && (!best || STATE_RANK[s] > STATE_RANK[best])) best = s;
  }
  return best;
}

/** Raise-only agent band (ruling 14): BLOCK lifts grey to high; nothing else moves a band. */
export const agentBand = ({ verdict, band }) => (verdict === 'BLOCK' && band === 'grey' ? 'high' : band);
```

(`amount_gte_25` for `minAmount: 25`; a fractional minimum becomes `amount_gte_12_5`.)

- [ ] **Step 4: Write the services config, loader and their test**

`backend/services/payments/config/pay-actions-v1.json`:

```json
{
  "version": "pay-actions-v1",
  "note": "Priors (plan P2 ruling 7). Hold thresholds for device and BIN equal pay-weights-v0's floors. Thresholds are chosen on calibration seeds 1101-1106 only (Task 9); held-out 1501-1506 never select.",
  "rules": [
    { "id": "three_ds", "action": "require_3ds", "bands": ["grey"], "minAmount": 0 },
    { "id": "review", "action": "manual_review", "bands": ["high"] },
    { "id": "decline", "action": "decline", "bands": ["critical"] },
    { "id": "velocity_hold", "action": "velocity_hold", "triggers": [
      { "kind": "device", "feature": "device_cards_h24", "rawGte": 6, "ttlMinutes": 1440 },
      { "kind": "bin", "feature": "bin_small_m15", "rawGte": 10, "ttlMinutes": 60, "smallAmountOnly": true },
      { "kind": "card", "feature": "declines_card_h24", "rawGte": 3, "ttlMinutes": 1440 }
    ] }
  ]
}
```

`backend/services/payments/actions-config.js`:

```js
// backend/services/payments/actions-config.js — the ACTIVE versioned decision rules (plan P2 rulings 7, 18). Switched only by
// Task 9's selection on calibration seeds. A bad file carries a code (ENOENT, actions_parse, actions_schema); prevention is
// loaded lazily by boot, so a bad file leaves prevention OFF (config_invalid:<code>) and never stops the gateway.
import { readFileSync } from 'fs';
import { validateActionsConfig } from '../../agents/core/payment-risk/actions.js';
import { FEATURE_IDS } from '../../agents/core/payment-risk/features.js';
import { deepFreeze } from '../ato/constants.js';
import { POLICY_BY_ACTION } from './policies/payments-pack.js';

export const ACTIVE_ACTIONS_FILE = 'pay-actions-v1.json';
export const actionsUrl = (file) => new URL(`./config/${file}`, import.meta.url);

export function loadActionsConfig(url = actionsUrl(ACTIVE_ACTIONS_FILE)) {
  const text = readFileSync(url, 'utf8');
  let parsed;
  try { parsed = JSON.parse(text); } catch (err) { throw Object.assign(new Error('actions file is not valid JSON', { cause: err }), { code: 'actions_parse' }); }
  validateActionsConfig(parsed, { featureIds: FEATURE_IDS });
  for (const r of parsed.rules) if (!POLICY_BY_ACTION[r.action]) throw Object.assign(new Error(`no policy for action ${r.action}`), { code: 'actions_schema' });
  return deepFreeze(parsed);
}
export const ACTIONS_CONFIG = loadActionsConfig();
```

`backend/services/payments/__tests__/actions-config.test.js`:

```js
import { describe, it, expect } from 'vitest';
import { writeFileSync, mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { pathToFileURL } from 'url';
import { ACTIVE_ACTIONS_FILE, ACTIONS_CONFIG, loadActionsConfig } from '../actions-config.js';
import { POLICY_BY_ACTION } from '../policies/payments-pack.js';
import { PARAMS } from '../../../agents/core/payment-risk/features.js';

const tmp = (text) => { const d = mkdtempSync(path.join(tmpdir(), 'payacts-')); const f = path.join(d, 'x.json'); writeFileSync(f, text); return pathToFileURL(f); };

describe('pay-actions config', () => {
  it('the active file is v1, frozen, and every action maps to a TS-PAY policy', () => {
    expect(ACTIVE_ACTIONS_FILE).toBe('pay-actions-v1.json');
    expect(ACTIONS_CONFIG.version).toBe('pay-actions-v1');
    expect(Object.isFrozen(ACTIONS_CONFIG.rules[3].triggers[0])).toBe(true);
    for (const r of ACTIONS_CONFIG.rules) expect(POLICY_BY_ACTION[r.action]).toMatch(/^TS-PAY-/);
  });
  it('v1 priors are the ruling-7 values (device and BIN holds equal pay-weights-v0 floors)', () => {
    const hold = ACTIONS_CONFIG.rules.find(r => r.action === 'velocity_hold');
    expect(hold.triggers.map(t => [t.kind, t.feature, t.rawGte, t.ttlMinutes, t.smallAmountOnly === true])).toEqual([
      ['device', 'device_cards_h24', 6, 1440, false], ['bin', 'bin_small_m15', 10, 60, true], ['card', 'declines_card_h24', 3, 1440, false]]);
    expect(ACTIONS_CONFIG.rules.filter(r => r.bands).map(r => [r.action, r.bands])).toEqual([['require_3ds', ['grey']], ['manual_review', ['high']], ['decline', ['critical']]]);
    expect(PARAMS.smallAmount).toBe(5);
  });
  it('codes: parse and schema errors', () => {
    expect(() => loadActionsConfig(tmp('{'))).toThrow(expect.objectContaining({ code: 'actions_parse' }));
    expect(() => loadActionsConfig(tmp(JSON.stringify({ version: 'pay-actions-x', rules: [] })))).toThrow(expect.objectContaining({ code: 'actions_schema' }));
  });
});
```

- [ ] **Step 5: Run the tests to verify they pass**

Run: `npx vitest run backend/agents/core/payment-risk backend/services/payments/__tests__/actions-config.test.js`
Expected: PASS, including `import-boundary.test.js` (actions.js imports only `./bands.js` and `./vocabulary.js`) and `no-pan.test.js`.

- [ ] **Step 6: Run the full unit command and commit**

```bash
git add backend/agents/core/payment-risk/actions.js backend/agents/core/payment-risk/__tests__/actions.test.js backend/services/payments/config/pay-actions-v1.json backend/services/payments/actions-config.js backend/services/payments/__tests__/actions-config.test.js
git commit -m "feat(payments): core decision primitives (outcomes, liability shift, holds, raise-only band) and pay-actions-v1

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---
### Task 4: Action and hold stores; the executor (mode resolution, forced shadow, idempotent per (checkout, policy), velocity holds, liability settle, audit)

**Files:**
- Create: `backend/services/payments/action-store.js`, `backend/services/payments/executor.js`
- Test: `backend/services/payments/__tests__/action-store.test.js`, `backend/services/payments/__tests__/executor.test.js`, `backend/services/payments/__tests__/helpers/actions-v1.js` (create)

**Interfaces:**
- Consumes: Task 3 primitives; `POLICY_BY_ACTION`, `PAYMENTS_POLICY_IDS` (Task 2); `ACTIONS_CONFIG` (Task 3); `PREVENTION_TABLES` (Task 1); `rowData`, `queryAllWhere`, `queryAllByRun` (`account-security/fields.js:16,33-46`); `toLetters` (`payment-risk/hashing.js:23`); `PARAMS.smallAmount` (`features.js:13`); `MODE_RANK` (`policy-registry.js:14`); `notifyAudit` (`safety/governance/notify.js:6`); `killSwitchOn` (`services/ato/constants.js:56`).
- Produces:
  - `actionIdFor(policyId, checkoutId) → 'PAC-' + 20 letters`; `holdIdFor(kind, targetRef, actionId) → 'PHD-' + 20 letters`.
  - `ActionStore({ getDb })`: `get(actionId)`, `put(row)`, `listByCheckout(checkoutId)` (exhaustive, indexed), `listWindow({ sinceIso, limit }) → { actions, truncated }` (ts-bounded), `listByRun(runId)`.
  - `HoldStore({ getDb })`: `get(holdId)`, `activeFor({ kind, targetRef, ts, outcome }) → hold[]` (WHERE `targetRef = ? AND expiresAt >= ?`, ≤ 20 rows), `place({...}) → { hold, created }`, `listWindow({ sinceIso, limit }) → { holds, truncated }` (heldAt-bounded), `listByRun(runId)`.
  - `PaymentsExecutor({ getDb, getRegistry, getControls, getAudit, config, clock, log })`: `decide({ checkout, score, band, basis, raw }) → record[]` (never throws), `settleLiability(checkout) → number` (never throws), `modeOf(policyId) → { mode, version, fallback }`, `killSwitchOn() → boolean`, `flushRollup()`, `status()`.
  - The `pay_actions` row shape (consumed by Tasks 5, 7, 8, 10, 12):
    `{ actionId, checkoutId, policyId, policyVersion, mode, action, outcome, wouldHave, basis, band, deterministicBand, score, weightsVersion, actionsVersion, amountAtRisk, currency, liability: { carrier, basis, threeDS, issuerEventId, settledAt }, preventionState, holds: [{ holdId, kind, expiresAt, existing }], heldBy: [{ holdId, kind }], reasonCodes, ts, decidedAt, runId, simulated }`.
  - The `pay_holds` row shape: `{ holdId, kind, targetRef, outcome, ttlMinutes, smallAmountOnly, heldAt, expiresAt, actionId, policyId, checkoutId, actionsVersion, runId, simulated }`.

- [ ] **Step 1: Write the failing store test** `backend/services/payments/__tests__/action-store.test.js`

```js
import { describe, it, expect } from 'vitest';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';
import { ActionStore, HoldStore, actionIdFor, holdIdFor } from '../action-store.js';

describe('payments action and hold stores', () => {
  it('ids are deterministic, digit-free and per (policy, checkout) / (kind, target, action)', () => {
    const a = actionIdFor('TS-PAY-3DS', 'CHK-ABCDEFGH-000001');
    expect(a).toMatch(/^PAC-[a-p]{20}$/);
    expect(actionIdFor('TS-PAY-3DS', 'CHK-ABCDEFGH-000001')).toBe(a);
    expect(actionIdFor('TS-PAY-REVIEW', 'CHK-ABCDEFGH-000001')).not.toBe(a);
    expect(holdIdFor('device', 'dvk_' + 'a'.repeat(32), a)).toMatch(/^PHD-[a-p]{20}$/);
  });
  it('listByCheckout is exhaustive and indexed; listWindow bounds ts in the WHERE clause and keeps the newest', async () => {
    const db = fakeQueryDb();
    const s = new ActionStore({ getDb: () => db });
    for (let i = 0; i < 5; i++) await s.put({ actionId: `PAC-${'abcde'[i].repeat(20)}`, checkoutId: i < 3 ? 'CHK-A' : 'CHK-B', ts: `2026-12-10T12:0${i}:00.000Z` });
    expect((await s.listByCheckout('CHK-A')).map(r => r.actionId).sort()).toHaveLength(3);
    const w = await s.listWindow({ sinceIso: '2026-12-10T12:01:00.000Z', limit: 2 });
    expect(w.actions.map(r => r.ts)).toEqual(['2026-12-10T12:04:00.000Z', '2026-12-10T12:03:00.000Z']);
    expect(w.truncated).toBe(true);
    expect(db.calls.filter(c => c.op === 'query' && c.table === 'pay_actions').every(c => /data->>'(checkoutId|ts)'/.test(c.where))).toBe(true);
  });
  it('a hold is placed once, expires by event time, and activeFor is bounded by expiresAt and filtered by kind and class', async () => {
    const db = fakeQueryDb();
    const h = new HoldStore({ getDb: () => db });
    const base = { kind: 'device', targetRef: 'dvk_' + 'b'.repeat(32), outcome: 'would_have', ttlMinutes: 60, smallAmountOnly: false, heldAt: '2026-12-10T12:00:00.000Z', actionId: 'PAC-' + 'c'.repeat(20), policyId: 'TS-PAY-VELOCITY-HOLD', checkoutId: 'CHK-H', actionsVersion: 'pay-actions-v1', runId: 'PSIM-H', simulated: true };
    const first = await h.place(base);
    expect(first.created).toBe(true);
    expect(first.hold.expiresAt).toBe('2026-12-10T13:00:00.000Z');
    expect((await h.place(base)).created).toBe(false);
    const at = (ts, extra = {}) => h.activeFor({ kind: 'device', targetRef: base.targetRef, ts, outcome: 'would_have', ...extra });
    expect(await at('2026-12-10T12:30:00.000Z')).toHaveLength(1);
    expect(await at('2026-12-10T13:00:00.000Z')).toHaveLength(0);
    expect(await at('2026-12-10T11:59:00.000Z')).toHaveLength(0);
    expect(await at('2026-12-10T12:30:00.000Z', { outcome: 'executed' })).toHaveLength(0);
    expect(await at('2026-12-10T12:30:00.000Z', { kind: 'card' })).toHaveLength(0);
    expect(await h.activeFor({ kind: 'device', targetRef: null, ts: '2026-12-10T12:30:00.000Z', outcome: 'would_have' })).toEqual([]);
    const q = db.calls.filter(c => c.op === 'query' && c.table === 'pay_holds');
    expect(q.every(c => c.where === "data->>'targetRef' = ? AND data->>'expiresAt' >= ?" && c.limit <= 21)).toBe(true);
  });
});
```

(Verified: `fakeQueryDb().calls` records `{ op: 'query', table, where, params, limit }` per query and `{ op, table }` for the other operations, `memory-query-db.js:40-67`; rows live in `db.tables.get(table)` as `{ data }`.)

- [ ] **Step 2: Run it to verify it fails**

Run: `npx vitest run backend/services/payments/__tests__/action-store.test.js`
Expected: FAIL — `Cannot find module '../action-store.js'`.

- [ ] **Step 3: Implement `backend/services/payments/action-store.js`**

```js
// backend/services/payments/action-store.js — pay_actions and pay_holds (plan P2 rulings 6, 8, 20). Ids are digit-free
// hashes (no PAN-shaped run). Every limited read bounds a time field in its WHERE clause (db_ops.query orders by insertion,
// database-pg.js:110-119) and is re-filtered in JS. Hold targets are the stored keyed hash or BIN; never returned by a route.
import { createHash } from 'crypto';
import { rowData, queryAllWhere, queryAllByRun } from '../../agents/core/account-security/fields.js';
import { toLetters } from '../../agents/core/payment-risk/hashing.js';
import { expiresAtOf } from '../../agents/core/payment-risk/actions.js';
import { PREVENTION_TABLES } from './tables.js';

const ACTIONS = 'pay_actions';
const HOLDS = 'pay_holds';
const letters = (s, n) => toLetters(createHash('sha256').update(s).digest('hex')).slice(0, n);
export const actionIdFor = (policyId, checkoutId) => `PAC-${letters(`${policyId}:${checkoutId}`, 20)}`;
export const holdIdFor = (kind, targetRef, actionId) => `PHD-${letters(`${kind}:${targetRef}:${actionId}`, 20)}`;
/** Holds read per target and lookup (ruling 8: at most one active hold per class and target, so 20 is ample). */
export const HOLD_SCAN = 20;
const newestFirst = (field, idField) => (a, b) => String(b[field]).localeCompare(String(a[field])) || String(a[idField]).localeCompare(String(b[idField]));

async function windowRead(db, table, field, idField, sinceIso, limit) {
  const rows = (await db.query(table, `data->>'${field}' >= ?`, [sinceIso], limit + 1)).map(rowData)
    .filter(r => r && typeof r[field] === 'string' && r[field] >= sinceIso).sort(newestFirst(field, idField));
  return { rows: rows.slice(0, limit), truncated: rows.length > limit };
}

export class ActionStore {
  constructor({ getDb }) { this.getDb = getDb; }
  async get(actionId) { return actionId ? rowData(await this.getDb().getById(ACTIONS, PREVENTION_TABLES.pay_actions, actionId)) : null; }
  async put(row) { await this.getDb().insert(ACTIONS, PREVENTION_TABLES.pay_actions, row.actionId, row); return row; }
  listByCheckout(checkoutId) { return queryAllWhere(this.getDb(), ACTIONS, "data->>'checkoutId' = ?", [checkoutId], (r) => r.checkoutId === checkoutId, 16); }
  async listWindow({ sinceIso, limit }) { const { rows, truncated } = await windowRead(this.getDb(), ACTIONS, 'ts', 'actionId', sinceIso, limit); return { actions: rows, truncated }; }
  listByRun(runId) { return queryAllByRun(this.getDb(), ACTIONS, runId); }
}

export class HoldStore {
  constructor({ getDb }) { this.getDb = getDb; }
  async get(holdId) { return holdId ? rowData(await this.getDb().getById(HOLDS, PREVENTION_TABLES.pay_holds, holdId)) : null; }
  /** Active holds of one target and class at event time ts (heldAt <= ts < expiresAt). */
  async activeFor({ kind, targetRef, ts, outcome }) {
    if (!targetRef || typeof ts !== 'string') return [];
    const ref = String(targetRef);
    const rows = (await this.getDb().query(HOLDS, "data->>'targetRef' = ? AND data->>'expiresAt' >= ?", [ref, ts], HOLD_SCAN + 1)).map(rowData);
    return rows.filter(h => h && h.kind === kind && h.outcome === outcome && h.targetRef === ref && h.heldAt <= ts && ts < h.expiresAt);
  }
  async place({ kind, targetRef, outcome, ttlMinutes, smallAmountOnly, heldAt, actionId, policyId, checkoutId, actionsVersion, runId, simulated }) {
    const holdId = holdIdFor(kind, targetRef, actionId);
    const existing = await this.get(holdId);
    if (existing) return { hold: existing, created: false };
    const hold = { holdId, kind, targetRef: String(targetRef), outcome, ttlMinutes, smallAmountOnly: smallAmountOnly === true, heldAt, expiresAt: expiresAtOf(heldAt, ttlMinutes), actionId, policyId, checkoutId, actionsVersion, runId: runId ?? null, simulated: simulated === true };
    await this.getDb().insert(HOLDS, PREVENTION_TABLES.pay_holds, holdId, hold);
    return { hold, created: true };
  }
  async listWindow({ sinceIso, limit }) { const { rows, truncated } = await windowRead(this.getDb(), HOLDS, 'heldAt', 'holdId', sinceIso, limit); return { holds: rows, truncated }; }
  listByRun(runId) { return queryAllByRun(this.getDb(), HOLDS, runId); }
}
```

- [ ] **Step 4: Write the failing executor test** `backend/services/payments/__tests__/executor.test.js`

Every payments test whose expectations are written against the v1 priors loads them explicitly through one helper, because Task 9 may switch the ACTIVE file — `backend/services/payments/__tests__/helpers/actions-v1.js`:

```js
// The pay-actions-v1 priors, pinned for tests written against them (Task 9 may switch ACTIVE_ACTIONS_FILE).
import { loadActionsConfig, actionsUrl } from '../../actions-config.js';
export const ACTIONS_V1 = loadActionsConfig(actionsUrl('pay-actions-v1.json'));
```

The executor test:

```js
// Plan P2 rulings 3-8, 11 (R2). Mode semantics x actions, forced shadow, "executed" writes payments tables only, idempotency
// per (checkout, policy), liability settle, money, holds, audit. Adversarial cases for money and mode paths.
import { describe, it, expect, vi } from 'vitest';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';
import { PaymentsExecutor } from '../executor.js';
import { ACTIONS_V1 } from './helpers/actions-v1.js';
import { PAYMENTS_POLICIES, PAYMENTS_POLICY_IDS as P, POLICY_BY_ACTION } from '../policies/payments-pack.js';
import { KEYED_HASH_RE } from '../../../agents/core/payment-risk/hashing.js';

const registry = (mode = 'shadow', over = {}) => ({ get: (id) => { const p = PAYMENTS_POLICIES.find(x => x.policyId === id); return p ? { ...p, mode: over[id] ?? mode, version: 2 } : null; } });
const controlsOff = { isKillSwitchOn: () => false };
const DEV = 'dvk_' + 'd'.repeat(32);
const CARD = 'cfp_' + 'c'.repeat(32);
const checkout = (over = {}) => ({ checkoutId: 'CHK-EXEC-000001', eventId: 'PCE-EXEC-000001', ts: '2026-12-10T12:00:00.000Z', runId: 'PSIM-EXEC', simulated: true, buyerId: 'BYR-SECRETBUYER', merchantId: 'SLR-MERCH', cardFingerprint: CARD, deviceKey: DEV, ipKey: 'ipk_' + 'e'.repeat(32), bin: '990001', last4: '4242', amount: 49.99, issuer: null, ...over });
const score = (band = 'grey', value = 45) => ({ value, band, weightsVersion: 'pay-weights-v0', factors: [] });
function recordingDb() {
  const db = fakeQueryDb();
  const writes = [];
  const wrap = (op) => async (table, ...rest) => { writes.push({ op, table }); return db[op](table, ...rest); };
  return { db: { ...db, insert: wrap('insert'), update: wrap('update'), delete: wrap('delete') }, writes, raw: db };
}
const make = ({ mode = 'shadow', over = {}, controls = controlsOff, reg, audit = null, db = fakeQueryDb(), clock } = {}) =>
  new PaymentsExecutor({ getDb: () => db, getRegistry: () => (reg === undefined ? registry(mode, over) : reg), getControls: () => controls, getAudit: () => audit, config: ACTIONS_V1, log: () => {}, ...(clock ? { clock } : {}) });
const decide = (ex, { c = checkout(), band = 'grey', raw = null, basis } = {}) => ex.decide({ checkout: c, score: score(band), band, raw, ...(basis ? { basis } : {}) });

describe('mode semantics (ruling 3) for every action', () => {
  const cases = [['grey', 'require_3ds', 'challenge_required'], ['high', 'manual_review', 'review_required'], ['critical', 'decline', 'declined']];
  it.each(cases)('band %s -> %s: shadow would_have, flag flagged, escalate review_queued, block executed, draft/retired nothing', async (band, action, state) => {
    const expectOutcome = { shadow: ['would_have', null], flag: ['flagged', null], escalate: ['review_queued', 'review_required'], block: ['executed', state] };
    for (const [mode, [outcome, preventionState]] of Object.entries(expectOutcome)) {
      const [r] = await decide(make({ mode }), { band });
      expect(r).toMatchObject({ policyId: POLICY_BY_ACTION[action], action, mode, outcome, wouldHave: outcome === 'would_have', preventionState, policyVersion: 2 });
    }
    for (const mode of ['draft', 'retired']) {
      const ex = make({ mode });
      expect(await decide(ex, { band })).toEqual([]);
      expect(ex.status().policyOff).toBe(1);
    }
  });
  it('velocity hold: shadow places a would_have hold; block places an executed hold; flag / escalate place none', async () => {
    for (const [mode, holdOutcome] of [['shadow', 'would_have'], ['block', 'executed'], ['flag', null], ['escalate', null]]) {
      const db = fakeQueryDb();
      const [r] = await decide(make({ mode, db }), { band: 'low', raw: { device_cards_h24: 7 } });
      expect(r.action).toBe('velocity_hold');
      const holds = [...(db.tables.get('pay_holds')?.values() || [])].map(x => (typeof x.data === 'string' ? JSON.parse(x.data) : x.data));
      expect(holds.map(h => h.outcome)).toEqual(holdOutcome ? [holdOutcome] : []);
      if (holdOutcome) expect(r.holds).toEqual([{ holdId: holds[0].holdId, kind: 'device', expiresAt: '2026-12-11T12:00:00.000Z', existing: false }]);
    }
  });
});

describe('forced shadow (R2: fail-closed to shadow)', () => {
  const reasons = async (opts) => (await decide(make({ mode: 'block', ...opts }), { band: 'critical' }))[0];
  it.each([
    ['no registry', { reg: null }, 'registry_unavailable'],
    ['policy missing', { reg: { get: () => null } }, 'policy_not_registered'],
    ['registry.get throws', { reg: { get: () => { throw new Error('boom'); } } }, 'registry_unreadable'],
    ['kill switch on', { controls: { isKillSwitchOn: () => true } }, 'kill_switch'],
    ['controls null with a registry', { controls: null }, 'kill_switch'],
    ['isKillSwitchOn missing', { controls: {} }, 'kill_switch'],
    ['isKillSwitchOn throws', { controls: { isKillSwitchOn: () => { throw new Error('x'); } } }, 'kill_switch'],
    ['isKillSwitchOn returns a non-boolean', { controls: { isKillSwitchOn: () => 'no' } }, 'kill_switch']
  ])('%s -> shadow would_have with reason %s, never executed', async (_n, opts, reason) => {
    const r = await reasons(opts);
    expect(r).toMatchObject({ mode: 'shadow', outcome: 'would_have', preventionState: null });
    expect(r.reasonCodes).toContain(reason);
  });
  it('a throwing controls getter and a throwing registry getter force shadow too', async () => {
    const ex = new PaymentsExecutor({ getDb: () => fakeQueryDb(), getRegistry: () => registry('block'), getControls: () => { throw new Error('x'); }, config: ACTIONS_V1, log: () => {} });
    expect((await decide(ex, { band: 'critical' }))[0]).toMatchObject({ outcome: 'would_have', reasonCodes: expect.arrayContaining(['kill_switch']) });
    const ex2 = new PaymentsExecutor({ getDb: () => fakeQueryDb(), getRegistry: () => { throw new Error('x'); }, getControls: () => controlsOff, config: ACTIONS_V1, log: () => {} });
    expect((await decide(ex2, { band: 'critical' }))[0]).toMatchObject({ outcome: 'would_have', reasonCodes: expect.arrayContaining(['registry_unreadable']) });
  });
  it('an unknown mode records would_have with unknown_mode', async () => {
    const [r] = await decide(make({ mode: 'enforce' }), { band: 'critical' });
    expect(r).toMatchObject({ outcome: 'would_have', reasonCodes: expect.arrayContaining(['unknown_mode']) });
  });
});

describe('"executed" changes payments tables only (ruling 4)', () => {
  it('every action at block (incl. holds and a held later checkout) writes only pay_actions and pay_holds; no produce/publish', async () => {
    const { db, writes } = recordingDb();
    const audit = { record: vi.fn(async () => {}) };
    const ex = make({ mode: 'block', db, audit });
    await decide(ex, { band: 'critical', raw: { device_cards_h24: 12, bin_small_m15: 11, declines_card_h24: 3 }, c: checkout({ amount: 3 }) });
    await decide(ex, { band: 'high', c: checkout({ checkoutId: 'CHK-EXEC-000002', ts: '2026-12-10T12:10:00.000Z' }) });
    await decide(ex, { band: 'grey', c: checkout({ checkoutId: 'CHK-EXEC-000003', ts: '2026-12-10T12:20:00.000Z', amount: 2 }) });
    await ex.settleLiability(checkout({ issuer: { eventId: 'PIE-EXEC-000001', decision: 'approved', threeDS: 'frictionless', liabilityShift: true } }));
    expect(writes.length).toBeGreaterThan(4);
    expect([...new Set(writes.map(w => w.table))].sort()).toEqual(['pay_actions', 'pay_holds']);
    expect(writes.some(w => w.op === 'delete')).toBe(false);
    expect(audit.record.mock.calls.map(([e]) => e.type).every(t => t.startsWith('payments.'))).toBe(true);
  });
  it('rows carry the checkout id and codes only: no buyer, merchant, card, device, IP, BIN or last-4 value', async () => {
    const db = fakeQueryDb();
    const ex = make({ mode: 'shadow', db });
    await decide(ex, { band: 'critical', raw: { device_cards_h24: 12, bin_small_m15: 11, declines_card_h24: 4 }, c: checkout({ amount: 3 }) });
    const rows = [...db.tables.get('pay_actions').values()].map(x => JSON.stringify(x.data ?? x));
    expect(rows.length).toBe(2);
    for (const r of rows) for (const v of ['BYR-SECRETBUYER', 'SLR-MERCH', CARD, DEV, 'ipk_', '990001', '4242', 'buyerId', 'merchantId']) expect(r).not.toContain(v);
    const holds = [...db.tables.get('pay_holds').values()].map(x => (typeof x.data === 'string' ? JSON.parse(x.data) : x.data));
    expect(holds.map(h => h.kind).sort()).toEqual(['bin', 'card', 'device']);
    for (const h of holds) expect(h.kind === 'bin' ? /^99\d{4}$/.test(h.targetRef) : KEYED_HASH_RE.test(h.targetRef)).toBe(true);
  });
});

describe('idempotency per (checkout, policy) (ruling 6)', () => {
  it('re-delivery writes nothing new; pass 2 (agent raise) adds only the newly matching policy', async () => {
    const db = fakeQueryDb();
    const ex = make({ db });
    expect((await decide(ex, { band: 'grey' })).map(r => r.policyId)).toEqual([P.THREE_DS]);
    expect(await decide(ex, { band: 'grey' })).toEqual([]);
    expect(ex.status().deduped).toBe(1);
    const pass2 = await decide(ex, { band: 'high', basis: 'agent_raise' });
    expect(pass2.map(r => [r.policyId, r.basis, r.band, r.deterministicBand])).toEqual([[P.REVIEW, 'agent_raise', 'high', 'high']]);
    expect(await decide(ex, { band: 'high', basis: 'agent_raise' })).toEqual([]);
    expect(db.tables.get('pay_actions').size).toBe(2);
  });
});

describe('liability and money (ruling 5; adversarial)', () => {
  it('pending until the issuer merges; settle is idempotent; a conflicting issuer never changes a settled row', async () => {
    const db = fakeQueryDb();
    const ex = make({ db });
    const [r] = await decide(ex, { band: 'grey' });
    expect(r.liability).toMatchObject({ carrier: 'pending', basis: 'issuer_pending', settledAt: null });
    const issuer = { eventId: 'PIE-EXEC-000001', decision: 'approved', threeDS: 'not_attempted', liabilityShift: false };
    expect(await ex.settleLiability(checkout({ issuer }))).toBe(1);
    expect(await ex.settleLiability(checkout({ issuer }))).toBe(0);
    expect(await ex.settleLiability(checkout({ issuer: { ...issuer, eventId: 'PIE-OTHER-000001', liabilityShift: true, threeDS: 'frictionless' } }))).toBe(0);
    expect(ex.status().liabilityConflicts).toBe(1);
    const row = await ex.actions.get(r.actionId);
    expect(row.liability).toMatchObject({ carrier: 'merchant', basis: 'no_shift', issuerEventId: 'PIE-EXEC-000001' });
  });
  it('an issuer already merged (stub first) is priced at decision time', async () => {
    const [r] = await decide(make(), { band: 'grey', c: checkout({ issuer: { eventId: 'PIE-X-000001', decision: 'approved', threeDS: 'challenge_passed', liabilityShift: true } }) });
    expect(r.liability).toMatchObject({ carrier: 'issuer', basis: 'three_ds_shift' });
  });
  it.each([[12.35, 12.35], [0.1 + 0.2, 0.3], [NaN, null], [-5, null], [0, null], [50000.01, null], ['49.99', null]])('amount %p -> amountAtRisk %p (never negative)', async (amount, expected) => {
    const [r] = await decide(make(), { band: 'grey', c: checkout({ amount }) });
    expect(r.amountAtRisk).toBe(expected);
    expect(r.reasonCodes.includes('amount_invalid')).toBe(expected === null);
  });
});

describe('velocity holds (ruling 8)', () => {
  it('a later checkout on a held device within the ttl is matched (held_target_device); after expiry it is not', async () => {
    const db = fakeQueryDb();
    const ex = make({ db });
    await decide(ex, { band: 'low', raw: { device_cards_h24: 6 } });
    const [m] = await decide(ex, { band: 'low', c: checkout({ checkoutId: 'CHK-EXEC-000002', ts: '2026-12-11T11:59:00.000Z' }) });
    expect(m).toMatchObject({ policyId: P.VELOCITY_HOLD, reasonCodes: ['held_target_device'], heldBy: [{ kind: 'device' }] });
    expect(await decide(ex, { band: 'low', c: checkout({ checkoutId: 'CHK-EXEC-000003', ts: '2026-12-11T12:00:00.000Z' }) })).toEqual([]);
    expect(ex.status()).toMatchObject({ holdsPlaced: 1, heldMatches: 1 });
  });
  it('a BIN hold covers small amounts only; a second trigger while active places no second hold', async () => {
    const db = fakeQueryDb();
    const ex = make({ db });
    await decide(ex, { band: 'low', raw: { bin_small_m15: 10 }, c: checkout({ amount: 1, deviceKey: null, cardFingerprint: null }) });
    expect(await decide(ex, { band: 'low', c: checkout({ checkoutId: 'CHK-EXEC-000004', ts: '2026-12-10T12:05:00.000Z', amount: 50, deviceKey: 'dvk_' + 'z'.repeat(32), cardFingerprint: 'cfp_' + 'y'.repeat(32) }) })).toEqual([]);
    const [m] = await decide(ex, { band: 'low', raw: { bin_small_m15: 12 }, c: checkout({ checkoutId: 'CHK-EXEC-000005', ts: '2026-12-10T12:06:00.000Z', amount: 2, deviceKey: 'dvk_' + 'x'.repeat(32), cardFingerprint: 'cfp_' + 'w'.repeat(32) }) });
    expect(m.reasonCodes).toEqual(['trigger_bin_small_m15', 'held_target_bin']);
    expect(m.holds).toEqual([expect.objectContaining({ kind: 'bin', existing: true })]);
    expect(ex.status().holdsExisting).toBe(1);
  });
  it('hold classes never mix: a shadow hold does not hold a block-mode checkout', async () => {
    const db = fakeQueryDb();
    await decide(make({ db }), { band: 'low', raw: { device_cards_h24: 6 } });
    expect(await decide(make({ db, mode: 'block' }), { band: 'low', c: checkout({ checkoutId: 'CHK-EXEC-000006', ts: '2026-12-10T12:30:00.000Z' }) })).toEqual([]);
  });
  it('a missing target key records hold_target_missing_<kind> and places nothing', async () => {
    const [r] = await decide(make(), { band: 'low', raw: { device_cards_h24: 6 }, c: checkout({ deviceKey: null }) });
    expect(r.reasonCodes).toContain('hold_target_missing_device');
    expect(r.holds).toEqual([]);
  });
});

describe('audit (ruling 11) and failure isolation', () => {
  it('shadow rows roll up (counts only, at 200 or 5 min); flagged / review_queued / executed are individual entries', async () => {
    const audit = { record: vi.fn(async () => {}) };
    const ex = make({ audit });
    for (let i = 0; i < 200; i++) await decide(ex, { band: 'grey', c: checkout({ checkoutId: `CHK-EXEC-${String(i).padStart(6, '0')}` }) });
    expect(audit.record).toHaveBeenCalledTimes(1);
    const [e] = audit.record.mock.calls[0];
    expect(e).toMatchObject({ type: 'payments.would_have_rollup', summary: { total: 200, threeDs: 200, decline: 0, velocityHold: 0, review: 0 }, refs: [] });
    const ex2 = make({ audit: { record: vi.fn() }, over: { [P.DECLINE]: 'block', [P.REVIEW]: 'flag', [P.THREE_DS]: 'escalate' } });
    await decide(ex2, { band: 'critical' }); await decide(ex2, { band: 'high', c: checkout({ checkoutId: 'CHK-EXEC-777777' }) }); await decide(ex2, { band: 'grey', c: checkout({ checkoutId: 'CHK-EXEC-888888' }) });
    expect(ex2.getAudit().record.mock.calls.map(([x]) => x.type)).toEqual(['payments.action_executed', 'payments.action_flagged', 'payments.review_queued']);
    for (const [x] of ex2.getAudit().record.mock.calls) expect(JSON.stringify(x)).not.toMatch(/BYR-|SLR-|dvk_|cfp_|ipk_|990001/);
  });
  it('a throwing audit never changes the outcome; a failing store returns [] and counts failed (never throws)', async () => {
    const ex = make({ mode: 'block', audit: { record: () => { throw new Error('audit down'); } } });
    expect((await decide(ex, { band: 'critical' }))[0].outcome).toBe('executed');
    expect(ex.status().auditFailed).toBe(1);
    const bad = make({ db: { ...fakeQueryDb(), getById: async () => { throw Object.assign(new Error('x'), { code: 'ECONNRESET' }); } } });
    await expect(decide(bad, { band: 'grey' })).resolves.toEqual([]);
    expect(bad.status()).toMatchObject({ failed: 1, lastFailureCode: 'ECONNRESET' });
  });
});
```

- [ ] **Step 5: Run it to verify it fails**

Run: `npx vitest run backend/services/payments/__tests__/executor.test.js`
Expected: FAIL — `Cannot find module '../executor.js'`.

- [ ] **Step 6: Implement `backend/services/payments/executor.js`**

```js
// backend/services/payments/executor.js
/**
 * Payments action executor (spec §6; plan P2 rulings 3-8, 11; R2). For each action a checkout fires it reads the policy's
 * mode and version from the registry and does exactly what the mode says:
 *   shadow -> would_have (record only; a velocity hold also places a would_have hold) | flag -> flagged (record + audit)
 *   | escalate -> review_queued (record, derived state review_required, audit; no case-queue write in P2)
 *   | block -> executed (record with the action's prevention state; a velocity hold places an executed hold) | draft/retired -> nothing.
 * Forced shadow: no registry (registry_unavailable), an unreadable registry (registry_unreadable), a missing policy
 * (policy_not_registered), kill switch on / null or unreadable controls while a registry is present (kill_switch); an unknown
 * mode records would_have (unknown_mode). "Executed" changes payments tables only: the executor writes pay_actions and
 * pay_holds and nothing else (no checkout row, no case, no risk event, no processor; ruling 4). One row per (checkout,
 * policy): first decision wins (ruling 6). Every row carries the liability carrier under the 3-D Secure liability shift and
 * the amount at risk; rows decided before the issuer result are 'pending' and settled once by settleLiability (ruling 5).
 * Rows carry the checkout id and codes only: no account, merchant, card, device, IP, BIN or last-4 value. Never throws.
 */
import { notifyAudit } from '../../agents/core/safety/governance/notify.js';
import { MODE_RANK } from '../../agents/core/safety/policy-registry.js';
import { HOLD_KINDS, PREVENTION_STATE_OF, outcomeFor, liabilityOf, centsOf, usdOf, selectActions, holdActive } from '../../agents/core/payment-risk/actions.js';
import { PARAMS } from '../../agents/core/payment-risk/features.js';
import { killSwitchOn } from '../ato/constants.js';
import { errorCode } from './constants.js';
import { POLICY_BY_ACTION, PAYMENTS_POLICY_IDS as P } from './policies/payments-pack.js';
import { ACTIONS_CONFIG } from './actions-config.js';
import { ActionStore, HoldStore, actionIdFor } from './action-store.js';

export const ROLLUP_EVERY_MS = 300000;
export const ROLLUP_MAX = 200;
const ACTOR = 'payments-prevention';
const AUDIT_TYPE_OF = Object.freeze({ flagged: 'payments.action_flagged', review_queued: 'payments.review_queued', executed: 'payments.action_executed' });
const STAT_OF = Object.freeze({ would_have: 'wouldHave', flagged: 'flagged', review_queued: 'reviewQueued', executed: 'executed' });
const ROLLUP_KEYS = Object.freeze({ [P.THREE_DS]: 'threeDs', [P.DECLINE]: 'decline', [P.VELOCITY_HOLD]: 'velocityHold', [P.REVIEW]: 'review' });
/** The stored value each hold kind targets (ruling 8): keyed card fingerprint, keyed device key, or the BIN. */
const HOLD_TARGET = Object.freeze({ card: (c) => c.cardFingerprint ?? null, device: (c) => c.deviceKey ?? null, bin: (c) => c.bin ?? null });

export class PaymentsExecutor {
  constructor({ getDb, getRegistry = () => null, getControls = () => null, getAudit = () => null, config = ACTIONS_CONFIG, clock = Date.now, log = (m) => console.warn(m) }) {
    Object.assign(this, { getDb, getRegistry, getControls, getAudit, config, clock, log });
    this.actions = new ActionStore({ getDb });
    this.holds = new HoldStore({ getDb });
    this.stats = { decided: 0, wouldHave: 0, flagged: 0, reviewQueued: 0, executed: 0, deduped: 0, policyOff: 0, failed: 0, lastFailureCode: null, holdsPlaced: 0, holdsExisting: 0, heldMatches: 0, liabilitySettled: 0, liabilityConflicts: 0, auditFailed: 0 };
    this.rollup = { counts: {}, total: 0, since: null };
  }

  _now() { return new Date(this.clock()).toISOString(); }

  /** Kill switch: null/undefined controls, a throwing getter, or a missing/throwing/non-false isKillSwitchOn count as ON. */
  _killSwitchOn() {
    let controls;
    try { controls = this.getControls?.() ?? null; } catch { return true; }
    return killSwitchOn(controls);
  }
  killSwitchOn() { return this._killSwitchOn(); }

  _mode(policyId) {
    let reg;
    try { reg = this.getRegistry?.() ?? null; } catch { return { mode: 'shadow', version: null, fallback: 'registry_unreadable' }; }
    if (!reg) return { mode: 'shadow', version: null, fallback: 'registry_unavailable' };
    let p;
    try { p = reg.get(policyId); } catch { return { mode: 'shadow', version: null, fallback: 'registry_unreadable' }; }
    if (!p) return { mode: 'shadow', version: null, fallback: 'policy_not_registered' };
    const version = p.version ?? null;
    if (p.mode === 'draft' || p.mode === 'retired') return { mode: p.mode, version, fallback: null };
    if (this._killSwitchOn()) return { mode: 'shadow', version, fallback: 'kill_switch' };
    if (!Object.hasOwn(MODE_RANK, p.mode)) return { mode: 'shadow', version, fallback: 'unknown_mode' };
    return { mode: p.mode, version, fallback: null };
  }
  modeOf(policyId) { return this._mode(policyId); }

  _fail(checkoutId, err) {
    this.stats.failed++;
    this.stats.lastFailureCode = errorCode(err);
    this.log(`[payments] prevention failed for ${checkoutId ?? 'a checkout'}: ${errorCode(err)}`);
  }

  /** Pass 1 (basis deterministic, raw features in memory) or pass 2 (basis agent_raise, raw null). Never throws. */
  async decide({ checkout, score, band, basis = 'deterministic', raw = null }) {
    try {
      const picked = selectActions({ band, amount: checkout.amount, raw }, this.config).map(p => ({ ...p, reasonCodes: [...p.reasonCodes], holds: [...p.holds] }));
      if (basis === 'deterministic') await this._matchHolds(checkout, picked);
      const out = [];
      for (const item of picked) {
        const rec = await this._one(checkout, score, band, basis, item);
        if (rec) out.push(rec);
      }
      return out;
    } catch (err) {
      this._fail(checkout?.checkoutId, err);
      return [];
    }
  }

  /** A checkout touching an active hold of the velocity policy's class gets (or extends) its velocity-hold action (ruling 8). */
  async _matchHolds(checkout, picked) {
    const { mode } = this._mode(POLICY_BY_ACTION.velocity_hold);
    if (mode === 'draft' || mode === 'retired') return;
    const outcome = mode === 'block' ? 'executed' : 'would_have';
    const heldBy = [];
    for (const kind of HOLD_KINDS) {
      const active = await this.holds.activeFor({ kind, targetRef: HOLD_TARGET[kind](checkout), ts: checkout.ts, outcome });
      for (const h of active) if (holdActive(h, { ts: checkout.ts, amount: checkout.amount, smallAmount: PARAMS.smallAmount })) heldBy.push({ holdId: h.holdId, kind });
    }
    if (!heldBy.length) return;
    this.stats.heldMatches++;
    let item = picked.find(p => p.action === 'velocity_hold');
    if (!item) { item = { ruleId: 'velocity_hold', action: 'velocity_hold', reasonCodes: [], holds: [] }; picked.push(item); }
    item.heldBy = heldBy;
    for (const kind of [...new Set(heldBy.map(h => h.kind))]) item.reasonCodes.push(`held_target_${kind}`);
  }

  async _one(checkout, score, band, basis, item) {
    const policyId = POLICY_BY_ACTION[item.action];
    const { mode, version, fallback } = this._mode(policyId);
    if (mode === 'draft' || mode === 'retired') { this.stats.policyOff++; return null; }
    const actionId = actionIdFor(policyId, checkout.checkoutId);
    if (await this.actions.get(actionId)) { this.stats.deduped++; return null; }
    const outcome = outcomeFor(mode);
    const cents = centsOf(checkout.amount);
    const liability = liabilityOf(checkout.issuer ?? null);
    const record = {
      actionId, checkoutId: checkout.checkoutId, policyId, policyVersion: version, mode, action: item.action, outcome, wouldHave: outcome === 'would_have',
      basis, band, deterministicBand: score?.band ?? null, score: Number.isFinite(score?.value) ? score.value : null, weightsVersion: score?.weightsVersion ?? null,
      actionsVersion: this.config.version, amountAtRisk: usdOf(cents), currency: 'USD',
      liability: { ...liability, issuerEventId: checkout.issuer?.eventId ?? null, settledAt: liability.carrier === 'pending' ? null : this._now() },
      preventionState: outcome === 'executed' ? PREVENTION_STATE_OF[item.action] : outcome === 'review_queued' ? 'review_required' : null,
      holds: [], heldBy: [...(item.heldBy || [])],
      reasonCodes: [...item.reasonCodes, ...(cents === null ? ['amount_invalid'] : []), ...(fallback ? [fallback] : [])],
      ts: checkout.ts, decidedAt: this._now(), runId: checkout.runId ?? null, simulated: checkout.simulated === true
    };
    if (item.action === 'velocity_hold' && (outcome === 'would_have' || outcome === 'executed')) await this._placeHolds(record, checkout, item, outcome);
    await this.actions.put(record);
    this.stats.decided++;
    this.stats[STAT_OF[outcome]]++;
    this._audit(record);
    return record;
  }

  async _placeHolds(record, checkout, item, outcome) {
    for (const h of item.holds || []) {
      const ref = HOLD_TARGET[h.kind](checkout);
      if (!ref) { record.reasonCodes.push(`hold_target_missing_${h.kind}`); continue; }
      const active = await this.holds.activeFor({ kind: h.kind, targetRef: ref, ts: checkout.ts, outcome });
      if (active.length) {
        this.stats.holdsExisting++;
        record.holds.push({ holdId: active[0].holdId, kind: h.kind, expiresAt: active[0].expiresAt, existing: true });
        continue;
      }
      const { hold, created } = await this.holds.place({ kind: h.kind, targetRef: ref, outcome, ttlMinutes: h.ttlMinutes, smallAmountOnly: h.smallAmountOnly, heldAt: checkout.ts, actionId: record.actionId, policyId: record.policyId, checkoutId: record.checkoutId, actionsVersion: record.actionsVersion, runId: record.runId, simulated: record.simulated });
      if (created) this.stats.holdsPlaced++;
      record.holds.push({ holdId: hold.holdId, kind: h.kind, expiresAt: hold.expiresAt, existing: false });
    }
  }

  /** Settles every 'pending' liability of a checkout from its merged issuer result, once (ruling 5). Never throws. */
  async settleLiability(checkout) {
    try {
      const issuer = checkout?.issuer;
      if (!issuer || !checkout.checkoutId) return 0;
      let n = 0;
      for (const r of await this.actions.listByCheckout(checkout.checkoutId)) {
        if (r.liability?.carrier !== 'pending') {
          if (r.liability?.issuerEventId && issuer.eventId && r.liability.issuerEventId !== issuer.eventId) this.stats.liabilityConflicts++;
          continue;
        }
        await this.actions.put({ ...r, liability: { ...liabilityOf(issuer), issuerEventId: issuer.eventId ?? null, settledAt: this._now() } });
        n++;
      }
      this.stats.liabilitySettled += n;
      return n;
    } catch (err) {
      this._fail(checkout?.checkoutId, err);
      return 0;
    }
  }

  _summary(r) {
    return { policyId: r.policyId, policyVersion: r.policyVersion, mode: r.mode, action: r.action, outcome: r.outcome, band: r.band, basis: r.basis, amountAtRisk: r.amountAtRisk, carrier: r.liability.carrier, reasonCodes: [...r.reasonCodes] };
  }

  _auditor() {
    try { return this.getAudit?.() ?? null; } catch { this.stats.auditFailed++; return undefined; }
  }

  /** notifyAudit never awaits and swallows errors; record() is wrapped so synchronous and async failures are counted. */
  _emit(event) {
    const audit = this._auditor();
    if (!audit || typeof audit.record !== 'function') return;
    const stats = this.stats;
    notifyAudit({
      record: (e) => {
        let pending;
        try { pending = audit.record(e); } catch (err) { stats.auditFailed++; throw err; }
        if (pending && typeof pending.then === 'function') return pending.then(undefined, (err) => { stats.auditFailed++; throw err; });
        return pending;
      }
    }, event);
  }

  _audit(record) {
    if (record.outcome === 'would_have') { this._rollup(record); return; }
    this._emit({ type: AUDIT_TYPE_OF[record.outcome], actor: ACTOR, subject: { kind: 'checkout', id: record.checkoutId }, summary: this._summary(record), refs: [record.actionId, record.checkoutId] });
  }

  _rollup(record) {
    if (this.rollup.since === null) this.rollup.since = this._now();
    const key = ROLLUP_KEYS[record.policyId];
    if (key) this.rollup.counts[key] = (this.rollup.counts[key] || 0) + 1;
    this.rollup.total++;
    if (this.rollup.total >= ROLLUP_MAX || this.clock() - Date.parse(this.rollup.since) >= ROLLUP_EVERY_MS) this.flushRollup();
  }

  /** One audit entry with the pending would-have counts (no ids). On size/time, on the prevention timer and at stop. */
  flushRollup() {
    if (!this.rollup.total) return;
    const summary = { windowStart: this.rollup.since, windowEnd: this._now(), total: this.rollup.total, ...Object.fromEntries(Object.values(ROLLUP_KEYS).map(k => [k, this.rollup.counts[k] || 0])) };
    this.rollup = { counts: {}, total: 0, since: null };
    this._emit({ type: 'payments.would_have_rollup', actor: ACTOR, subject: { kind: 'policy_pack', id: 'payments' }, summary, refs: [] });
  }

  status() { return { ...this.stats, rollupPending: this.rollup.total }; }
}
```

(`killSwitchOn` treats anything but an explicit `false` from `isKillSwitchOn()` as ON — `services/ato/constants.js:56-58` — which is what the "non-boolean" test case relies on.)

- [ ] **Step 7: Run the tests to verify they pass**

Run: `npx vitest run backend/services/payments/__tests__/action-store.test.js backend/services/payments/__tests__/executor.test.js`
Expected: PASS.

- [ ] **Step 8: Run the full unit command and commit**

```bash
git add backend/services/payments/action-store.js backend/services/payments/executor.js backend/services/payments/__tests__/action-store.test.js backend/services/payments/__tests__/executor.test.js backend/services/payments/__tests__/helpers/actions-v1.js
git commit -m "feat(payments): executor with mode semantics, forced shadow, holds and liability pricing (payments tables only)

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---
### Task 5: Prevention pipeline — pass 1 at the commit marker, liability settle on issuer merge, failure-isolated boot; R5 proof

**Files:**
- Create: `backend/services/payments/prevention.js`
- Modify: `backend/services/payments/constants.js` (add `PREVENTION_TIMEOUT_MS = 2000`), `backend/services/payments/ingestion.js:51-58,103-148,210-220` (hook, `setPrevention`, counters, factory option), `backend/services/payments/status-view.js:14-21` (`INGESTION_STATUS_KEYS` gains `preventionTimeouts: 'count', preventionFailed: 'count'` — `api.test.js:106-110` pins whitelist + withheld = every real `status()` key, so the new counters must be whitelisted in the same task), `backend/services/payments/boot.js:19-93` (`attachPrevention`, stop order, `getSafetyRuntime`), `backend/gateway/server.js:1219-1222` (pass `getSafetyRuntime`), `.env.example` (after line 222: `PAYMENTS_PREVENTION=true` with a comment)
- Test: `backend/services/payments/__tests__/prevention.test.js` (create); modify `ingestion.test.js`, `boot.test.js` (gateway-wiring regex at the `startPaymentsServices(` assertion; the "ingestion on" assertion finds the ingestion line instead of `.at(-1)`; `base()` injects a fake `loadPrevention`), `risk-events-subject.test.js` (R5 proof), `label-wall.test.js:12` (DETECTION_ENTRIES)

**Interfaces:**
- Consumes: `PaymentsExecutor` (Task 4), `CheckoutStore`, `ScoreStore` (`stores.js:26,41`), `isMissingPreventionTable` (Task 1).
- Produces:
  - `PaymentsPrevention({ executor, checkouts, scores, reviewer, clock, log })`: `onCheckout({ checkout, score, raw }) → record[]`, `onIssuer(checkout) → number`, `onReviewSettled(checkoutId, review)` (Task 7 fills the body; Task 5 returns `null`), `start()`, `stop({ timeoutMs })`, `status()` = executor stats + `{ checkouts, issuers, reviewsQueued, agentStored, agentRaised, agentFailed, killSwitch, review }`.
  - `createPaymentsPrevention({ getDb, getRegistry, getControls, getAudit, reviewer = null, config, clock, log })`.
  - The reviewer contract used by Task 7: `reviewer.enqueue({ checkoutId, runId, raw }, onSettled)` where `onSettled(review)` receives `{ status: 'done', verdict } | { status: 'skipped', reason }`; `reviewer.stop({ timeoutMs })`; `reviewer.status()`.
  - `PaymentsIngestion.setPrevention(p)`; ingestion stats gain `preventionTimeouts`, `preventionFailed`; `createPaymentsIngestion({ …, preventionTimeoutMs })`.
  - Runtime gains `prevention`, `preventionStatus: { enabled, reason }`, `reviewStatus: { enabled, reason }`; reasons `ingestion_off | disabled_by_env | migration_027_missing | db_probe_failed:<code> | config_invalid:<code> | start_failed:<code>`.

- [ ] **Step 1: Write the failing prevention test** `backend/services/payments/__tests__/prevention.test.js`

```js
// Plan P2 rulings 5, 9: pass 1 runs right after the commit marker with the deterministic band and in-memory raw values;
// grey checkouts are offered to the reviewer; the issuer merge settles pending liability. End to end through the REAL
// ingestion and executor on a fake query db (shadow registry): nothing but pay_actions / pay_holds is written by prevention.
import { describe, it, expect, vi } from 'vitest';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';
import { createPaymentsIngestion } from '../ingestion.js';
import { createPaymentsPrevention, PaymentsPrevention } from '../prevention.js';
import { CHECKOUT_TOPIC, ISSUER_TOPIC } from '../constants.js';
import { PAYMENTS_POLICIES } from '../policies/payments-pack.js';
import { checkoutEvent, issuerEvent, TEST_KEY } from './helpers/events.js';
import { ACTIONS_V1 } from './helpers/actions-v1.js';

const shadowRegistry = { get: (id) => PAYMENTS_POLICIES.find(p => p.policyId === id) ?? null };
const controlsOff = { isKillSwitchOn: () => false };

function pipeline({ reviewer = null, scoreBand = 'grey' } = {}) {
  const db = fakeQueryDb();
  const scorer = { weights: {}, score: async () => ({ value: 45, band: scoreBand, floors: [], factors: [{ feature: 'device_cards_h24', points: 20 }], weightsVersion: 'pay-weights-v0', featuresVersion: 'pay-features-v1', bands: { greyFrom: 30, highFrom: 60, criticalFrom: 85 }, inputsUnavailable: [], truncated: [], computedMs: 1, raw: { device_cards_h24: 6, bin_small_m15: 1, declines_card_h24: 0 }, signal: {} }) };
  const ingestion = createPaymentsIngestion({ getDb: () => db, secret: TEST_KEY, scorer, linkage: null, riskEventsEnabled: false, log: () => {} });
  const prevention = createPaymentsPrevention({ getDb: () => db, getRegistry: () => shadowRegistry, getControls: () => controlsOff, getAudit: () => null, reviewer, config: ACTIONS_V1, log: () => {} });
  ingestion.setPrevention(prevention);
  return { db, ingestion, prevention };
}
const rows = (db, t) => [...(db.tables.get(t)?.values() || [])].map(x => (typeof x.data === 'string' ? JSON.parse(x.data) : x.data));

describe('PaymentsPrevention through the real ingestion', () => {
  it('a grey checkout gets a pending 3DS would-have row and a would-have device hold; the issuer merge settles liability', async () => {
    const reviewer = { enqueue: vi.fn(), status: () => ({}), stop: vi.fn(async () => {}) };
    const { db, ingestion, prevention } = pipeline({ reviewer });
    expect((await ingestion.ingest(CHECKOUT_TOPIC, checkoutEvent())).status).toBe('ingested');
    const acts = rows(db, 'pay_actions');
    expect(acts.map(a => [a.policyId, a.outcome, a.liability.carrier]).sort()).toEqual([['TS-PAY-3DS', 'would_have', 'pending'], ['TS-PAY-VELOCITY-HOLD', 'would_have', 'pending']]);
    expect(rows(db, 'pay_holds').map(h => [h.kind, h.outcome])).toEqual([['device', 'would_have']]);
    expect(reviewer.enqueue).toHaveBeenCalledWith({ checkoutId: 'CHK-TEST-000001', runId: 'PSIM-TEST', raw: { device_cards_h24: 6, bin_small_m15: 1, declines_card_h24: 0 } }, expect.any(Function));
    expect((await ingestion.ingest(ISSUER_TOPIC, issuerEvent())).status).toBe('ingested');
    expect(rows(db, 'pay_actions').map(a => a.liability.carrier)).toEqual(['issuer', 'issuer']);
    expect(prevention.status()).toMatchObject({ checkouts: 1, issuers: 1, wouldHave: 2, liabilitySettled: 2, reviewsQueued: 1, killSwitch: false });
    // stored score and checkout rows never carry raw values or prevention state (raw stays in memory; ruling 10)
    expect(JSON.stringify(rows(db, 'pay_scores'))).not.toMatch(/"raw"|"signal"/);
    expect(JSON.stringify(rows(db, 'pay_checkouts'))).not.toMatch(/preventionState|"actions"/);
  });
  it('the issuer arriving first (stub) is priced at decision time; a stub never triggers onIssuer', async () => {
    const { db, ingestion, prevention } = pipeline();
    await ingestion.ingest(ISSUER_TOPIC, issuerEvent({ decision: 'approved', threeDS: { outcome: 'not_attempted' }, liabilityShift: false }));
    expect(prevention.status().issuers).toBe(0);
    await ingestion.ingest(CHECKOUT_TOPIC, checkoutEvent());
    expect(rows(db, 'pay_actions').every(a => a.liability.carrier === 'merchant')).toBe(true);
  });
  it('duplicates and rejections never reach prevention; non-grey checkouts are never offered to the reviewer', async () => {
    const reviewer = { enqueue: vi.fn(), status: () => ({}), stop: vi.fn(async () => {}) };
    const { ingestion, prevention } = pipeline({ reviewer, scoreBand: 'high' });
    await ingestion.ingest(CHECKOUT_TOPIC, checkoutEvent());
    await ingestion.ingest(CHECKOUT_TOPIC, checkoutEvent());
    await ingestion.ingest(CHECKOUT_TOPIC, checkoutEvent({ eventId: 'PCE-TEST-000009', checkoutId: 'CHK-TEST-000009', card: { ...checkoutEvent().card, bin: '411111' } }));
    expect(prevention.status().checkouts).toBe(1);
    expect(reviewer.enqueue).not.toHaveBeenCalled();
  });
  it('stop flushes the rollup and stops the reviewer; status carries the reviewer status', async () => {
    const reviewer = { enqueue: vi.fn(), status: () => ({ enabled: true, done: 0 }), stop: vi.fn(async () => {}) };
    const executor = { decide: vi.fn(async () => []), settleLiability: vi.fn(async () => 0), status: () => ({ decided: 0 }), killSwitchOn: () => true, flushRollup: vi.fn() };
    const p = new PaymentsPrevention({ executor, checkouts: {}, scores: {}, reviewer, log: () => {} });
    p.start();
    await p.stop({ timeoutMs: 10 });
    expect(executor.flushRollup).toHaveBeenCalled();
    expect(reviewer.stop).toHaveBeenCalledWith({ timeoutMs: 10 });
    expect(p.status()).toMatchObject({ killSwitch: true, review: { enabled: true, done: 0 } });
  });
});
```

- [ ] **Step 2: Add the failing ingestion cases** (append to `backend/services/payments/__tests__/ingestion.test.js`)

```js
describe('prevention hook (plan P2 ruling 9)', () => {
  const mk = (prevention, extra = {}) => {
    const db = fakeQueryDb();   // one db per ingestion (getDb must return the same instance every call)
    const ing = createPaymentsIngestion({ getDb: () => db, secret: TEST_KEY, linkage: null, riskEventsEnabled: false, log: () => {}, ...extra });
    ing.setPrevention(prevention);
    return ing;
  };
  it('runs after the commit marker with the stored row, the stored score and the in-memory raw values', async () => {
    const seen = [];
    const ing = mk({ onCheckout: vi.fn(async (a) => { seen.push(a); return []; }), onIssuer: vi.fn(async () => 0) });
    expect((await ing.ingest(CHECKOUT_TOPIC, checkoutEvent())).status).toBe('ingested');
    expect(seen).toHaveLength(1);
    expect(seen[0].checkout).toMatchObject({ checkoutId: 'CHK-TEST-000001', eventId: 'PCE-TEST-000001' });
    expect(seen[0].score).not.toHaveProperty('raw');
    expect(seen[0].score).not.toHaveProperty('signal');
    expect(Object.keys(seen[0].raw)).toContain('device_cards_h24');
    expect(await ing.stores.checkouts.get('CHK-TEST-000001')).toBeTruthy();   // committed before the hook ran
  });
  it('a throwing or hanging prevention never fails the ingest (counted; bounded wait)', async () => {
    const thrower = mk({ onCheckout: async () => { throw Object.assign(new Error('x'), { code: 'EBOOM' }); }, onIssuer: async () => 0 });
    expect((await thrower.ingest(CHECKOUT_TOPIC, checkoutEvent())).status).toBe('ingested');
    expect(thrower.status()).toMatchObject({ preventionFailed: 1, preventionTimeouts: 0, failed: 0 });
    const hang = mk({ onCheckout: () => new Promise(() => {}), onIssuer: async () => 0 }, { preventionTimeoutMs: 20 });
    expect((await hang.ingest(CHECKOUT_TOPIC, checkoutEvent())).status).toBe('ingested');
    expect(hang.status().preventionTimeouts).toBe(1);
  });
  it('an issuer merged into a committed checkout calls onIssuer with the merged row; without prevention nothing changes', async () => {
    const onIssuer = vi.fn(async () => 0);
    const ing = mk({ onCheckout: async () => [], onIssuer });
    await ing.ingest(CHECKOUT_TOPIC, checkoutEvent());
    await ing.ingest(ISSUER_TOPIC, issuerEvent());
    expect(onIssuer).toHaveBeenCalledWith(expect.objectContaining({ checkoutId: 'CHK-TEST-000001', issuer: expect.objectContaining({ eventId: 'PIE-TEST-000001' }) }));
    const plainDb = fakeQueryDb();
    const plain = createPaymentsIngestion({ getDb: () => plainDb, secret: TEST_KEY, linkage: null, riskEventsEnabled: false, log: () => {} });
    expect((await plain.ingest(CHECKOUT_TOPIC, checkoutEvent())).status).toBe('ingested');
    expect(plain.status()).toMatchObject({ preventionFailed: 0, preventionTimeouts: 0 });
  });
});
```

- [ ] **Step 3: Run both to verify they fail**

Run: `npx vitest run backend/services/payments/__tests__/prevention.test.js backend/services/payments/__tests__/ingestion.test.js`
Expected: FAIL — `Cannot find module '../prevention.js'` and `ing.setPrevention is not a function`.

- [ ] **Step 4: Implement `prevention.js`, the ingestion hook and the constant**

`backend/services/payments/constants.js` — append:

```js
/** Ingestion waits at most this long for the prevention hook, then lets it settle in the background (plan P2 ruling 9). */
export const PREVENTION_TIMEOUT_MS = 2000;
```

`backend/services/payments/prevention.js`:

```js
// backend/services/payments/prevention.js
/**
 * Payments prevention pipeline (spec §6; plan P2 rulings 5, 9, 14, 16). Pass 1 runs inside ingestion's serial loop right
 * after the commit marker, on the deterministic band and the raw feature values ingestion holds in memory (never stored);
 * grey checkouts are offered to the capped grey-zone reviewer (off by default); the issuer merge settles pending liability.
 * Pass 2 (Task 7) runs only when the agent raises grey -> high. The executor writes pay_actions / pay_holds only. A rollup
 * timer flushes quiet would-have counts to the audit log; stop flushes and stops the reviewer. Never throws to ingestion
 * (the executor never throws; ingestion bounds and counts the hook).
 */
import { PaymentsExecutor } from './executor.js';
import { CheckoutStore, ScoreStore } from './stores.js';
import { errorCode } from './constants.js';

export const ROLLUP_TIMER_MS = 60000;

export class PaymentsPrevention {
  constructor({ executor, checkouts, scores, reviewer = null, clock = Date.now, log = (m) => console.warn(m) }) {
    Object.assign(this, { executor, checkouts, scores, reviewer, clock, log });
    this.timer = null;
    this.stats = { checkouts: 0, issuers: 0, reviewsQueued: 0, agentStored: 0, agentRaised: 0, agentFailed: 0 };
  }

  async onCheckout({ checkout, score, raw = null }) {
    this.stats.checkouts++;
    const records = await this.executor.decide({ checkout, score, band: score.band, basis: 'deterministic', raw });
    if (score.band === 'grey' && this.reviewer) {
      this.stats.reviewsQueued++;
      try {
        this.reviewer.enqueue({ checkoutId: checkout.checkoutId, runId: checkout.runId ?? null, raw }, (review) => this.onReviewSettled(checkout.checkoutId, review));
      } catch (err) { this.log(`[payments] review enqueue failed for ${checkout.checkoutId}: ${errorCode(err)}`); }
    }
    return records;
  }

  async onIssuer(checkout) {
    this.stats.issuers++;
    return this.executor.settleLiability(checkout);
  }

  /** Task 7: stores the agent result beside the deterministic score and runs pass 2 on a raise. */
  async onReviewSettled(_checkoutId, _review) { return null; }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => { try { this.executor.flushRollup(); } catch { /* counted by the executor */ } }, ROLLUP_TIMER_MS);
    this.timer.unref?.();
  }

  async stop({ timeoutMs = 5000 } = {}) {
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
    try { await this.reviewer?.stop?.({ timeoutMs }); } catch (err) { this.log(`[payments] reviewer stop failed: ${errorCode(err)}`); }
    this.executor.flushRollup();
  }

  status() {
    let review = null;
    try { review = this.reviewer?.status?.() ?? null; } catch { review = { statusError: 'reviewer_status_failed' }; }
    return { ...this.executor.status(), ...this.stats, killSwitch: this.executor.killSwitchOn(), review };
  }
}

export function createPaymentsPrevention({ getDb, getRegistry = () => null, getControls = () => null, getAudit = () => null, reviewer = null, config, clock, log }) {
  const executor = new PaymentsExecutor({ getDb, getRegistry, getControls, getAudit, ...(config ? { config } : {}), ...(clock ? { clock } : {}), ...(log ? { log } : {}) });
  return new PaymentsPrevention({ executor, checkouts: new CheckoutStore({ getDb }), scores: new ScoreStore({ getDb }), reviewer, ...(clock ? { clock } : {}), ...(log ? { log } : {}) });
}
```

`backend/services/payments/ingestion.js`:
- import `PREVENTION_TIMEOUT_MS` from `./constants.js` (add to the existing import on line 17);
- constructor (line 52): add `preventionTimeoutMs = PREVENTION_TIMEOUT_MS` to the destructured options and to the `Object.assign`; after line 57 add `this.prevention = null;` and `preventionTimeouts: 0, preventionFailed: 0` to `this.stats`;
- add the methods:

```js
  /** Plan P2 ruling 9: the prevention pipeline (null = off). Set by boot after a successful start. */
  setPrevention(prevention) { this.prevention = prevention ?? null; }

  /** Runs one prevention step bounded by preventionTimeoutMs; never throws, never fails the ingest. On timeout the step
   *  keeps settling in the background (counted, logged by code). At-most-once: a crash here loses the decision. */
  async _prevent(step, eventId) {
    const p = this.prevention;
    if (!p) return;
    let timer;
    const run = Promise.resolve().then(() => step(p)).then(() => 'done', (err) => {
      this.stats.preventionFailed++;
      this.log(`[payments] prevention failed for ${cleanId(eventId) ?? 'an event'}: ${errorCode(err)}`);
      return 'failed';
    });
    const r = await Promise.race([run, new Promise((resolve) => { timer = setTimeout(() => resolve('timeout'), this.preventionTimeoutMs); timer.unref?.(); })]);
    clearTimeout(timer);
    if (r === 'timeout') { this.stats.preventionTimeouts++; this.log(`[payments] prevention_timeout for ${cleanId(eventId) ?? 'an event'}`); }
  }
```

- line 120: `const { raw, signal: _signal, ...score } = await this.scorer.score(e, this.history, { ip: transient.ip });`
- after line 130 (`await this._riskEvent(row, score);`): `await this._prevent((p) => p.onCheckout({ checkout: row, score, raw }), e.eventId);`
- in `_issuerOnce` after line 145 (`await this.stores.checkouts.put(next);`): `if (existing?.eventId) await this._prevent((p) => p.onIssuer(next), i.eventId);`
- `createPaymentsIngestion` (line 210): accept `preventionTimeoutMs` and pass `...(preventionTimeoutMs ? { preventionTimeoutMs } : {})`.

`backend/services/payments/status-view.js`: add `preventionTimeouts: 'count', preventionFailed: 'count'` to `INGESTION_STATUS_KEYS` (after `issuerMismatchDropped`).

- [ ] **Step 5: Boot wiring (failure-isolated) — tests first** (append to `backend/services/payments/__tests__/boot.test.js`; in that file change `base()` to add `loadPrevention: async () => ({ createPaymentsPrevention: () => fakePrevention() })` and make the existing "ingestion on" assertion read `opts.log.mock.calls.map(c => c[0]).find(l => l.startsWith('[payments] ingestion'))`; the gateway-wiring regex becomes `/await startPaymentsServices\(\{ getDb: getDbOps, getStreaming: getStreamingBackend, getStreamingBackendType, getSafetyRuntime \}\);/`)

```js
const fakePrevention = (over = {}) => ({ start: vi.fn(), stop: vi.fn(async () => {}), status: () => ({ decided: 0 }), ...over });

describe('prevention attach (plan P2 rulings 9, 15, 20)', () => {
  const prevOpts = (over = {}) => base({ createIngestion: vi.fn(() => fakeIngestion({ setPrevention: vi.fn() })), ...over });
  it('attaches with registry, controls and audit read live from the safety runtime; logs the posture', async () => {
    const created = [];
    const runtime = { registry: { get: () => null }, controls: { isKillSwitchOn: () => false }, audit: { record: vi.fn() } };
    const opts = prevOpts({ getSafetyRuntime: () => runtime, loadPrevention: async () => ({ createPaymentsPrevention: (o) => { created.push(o); return fakePrevention(); } }) });
    const rt = await startPaymentsServices(opts);
    expect(rt.preventionStatus).toEqual({ enabled: true, reason: null });
    expect(rt.reviewStatus).toEqual({ enabled: false, reason: 'disabled_by_env' });
    expect(created[0].getRegistry()).toBe(runtime.registry);
    expect(created[0].getControls()).toBe(runtime.controls);
    expect(created[0].getAudit()).toBe(runtime.audit);
    expect(created[0].reviewer).toBeNull();
    expect(rt.ingestion.setPrevention).toHaveBeenCalledWith(rt.prevention);
    expect(opts.log).toHaveBeenCalledWith('[payments] prevention on (policy modes from the registry)');
  });
  it('no safety runtime -> shadow fallback log (nothing is executed)', async () => {
    const opts = prevOpts();
    await startPaymentsServices(opts);
    expect(opts.log).toHaveBeenCalledWith('[payments] prevention on (no policy registry: shadow fallback, nothing is executed)');
  });
  it.each([
    [{ env: { PAYMENTS_HASH_KEY: TEST_KEY, PAYMENTS_PREVENTION: 'false' } }, 'disabled_by_env'],
    [{ getDb: () => ({ count: async (t) => { if (t === 'pay_actions') throw Object.assign(new Error('relation "pay_actions" does not exist'), { code: '42P01' }); return 0; } }) }, 'migration_027_missing'],
    [{ getDb: () => ({ count: async (t) => { if (t === 'pay_holds') throw Object.assign(new Error('x'), { code: 'ECONNRESET' }); return 0; } }) }, 'db_probe_failed:ECONNRESET'],
    [{ loadPrevention: async () => { throw Object.assign(new Error('bad'), { code: 'actions_schema' }); } }, 'config_invalid:actions_schema'],
    [{ loadPrevention: async () => ({ createPaymentsPrevention: () => { throw Object.assign(new Error('x'), { code: 'EBOOT' }); } }) }, 'start_failed:EBOOT']
  ])('prevention stays OFF with a code while ingestion stays on: %#', async (over, reason) => {
    const opts = prevOpts(over);
    const rt = await startPaymentsServices(opts);
    expect(rt.ingestionStatus).toEqual({ enabled: true, reason: null });
    expect(rt.preventionStatus).toEqual({ enabled: false, reason });
    expect(rt.prevention).toBeNull();
    expect(opts.log).toHaveBeenCalledWith(`[payments] prevention OFF: ${reason}`);
  });
  it('ingestion OFF -> prevention ingestion_off (no probe, no load)', async () => {
    const loadPrevention = vi.fn();
    const rt = await startPaymentsServices(prevOpts({ env: { PAYMENTS_HASH_KEY: TEST_KEY, PAYMENTS_INGESTION: 'false' }, loadPrevention }));
    expect(rt.preventionStatus).toEqual({ enabled: false, reason: 'ingestion_off' });
    expect(loadPrevention).not.toHaveBeenCalled();
  });
  it('the agent reviewer is created only when PAYMENTS_AGENT_REVIEW is exactly true; a factory failure leaves prevention on', async () => {
    const createReviewer = vi.fn(async () => ({ enqueue: vi.fn(), stop: vi.fn(async () => {}), status: () => ({}) }));
    for (const v of [undefined, 'false', 'TRUE ', '1', 'yes']) {
      setPaymentsRuntime(null);
      await startPaymentsServices(prevOpts({ env: { PAYMENTS_HASH_KEY: TEST_KEY, ...(v === undefined ? {} : { PAYMENTS_AGENT_REVIEW: v }) }, createReviewer }));
    }
    expect(createReviewer).not.toHaveBeenCalled();
    setPaymentsRuntime(null);
    const rt = await startPaymentsServices(prevOpts({ env: { PAYMENTS_HASH_KEY: TEST_KEY, PAYMENTS_AGENT_REVIEW: 'true' }, createReviewer }));
    expect(createReviewer).toHaveBeenCalledTimes(1);
    expect(rt.reviewStatus).toEqual({ enabled: true, reason: null });
    setPaymentsRuntime(null);
    const failing = await startPaymentsServices(prevOpts({ env: { PAYMENTS_HASH_KEY: TEST_KEY, PAYMENTS_AGENT_REVIEW: 'true' }, createReviewer: async () => { throw Object.assign(new Error('x'), { code: 'ENOREDIS' }); } }));
    expect(failing.preventionStatus.enabled).toBe(true);
    expect(failing.reviewStatus).toEqual({ enabled: false, reason: 'start_failed:ENOREDIS' });
  });
  it('stop stops ingestion first, then prevention (bounded)', async () => {
    const order = [];
    const prevention = fakePrevention({ stop: vi.fn(async () => { order.push('prevention'); }) });
    const opts = prevOpts({ createIngestion: () => fakeIngestion({ setPrevention: vi.fn(), stop: vi.fn(async () => { order.push('ingestion'); }) }), loadPrevention: async () => ({ createPaymentsPrevention: () => prevention }) });
    await startPaymentsServices(opts);
    expect(await stopPaymentsServices({ log: vi.fn() })).toBe('stopped');
    expect(order).toEqual(['ingestion', 'prevention']);
  });
});
```

Exactly `true` (case-insensitive after trim is NOT accepted: the value must be the literal `true`; `'TRUE '` stays off).

- [ ] **Step 6: Implement the boot wiring** (`backend/services/payments/boot.js`)

Add the import `import { isMissingPaymentsTable, isMissingPreventionTable } from './tables.js';` (extend line 11). Change `start`'s signature (line 33) to accept `getSafetyRuntime = null, loadPrevention = () => import('./prevention.js'), createReviewer = null`. Initialise `runtime` with `prevention: null, preventionStatus: { enabled: false, reason: 'not_started' }, reviewStatus: { enabled: false, reason: 'disabled_by_env' }`. After the ingestion log line (line 70-72) and before `setPaymentsRuntime(runtime)`, add `await attachPrevention(runtime, { env, getDb, getSafetyRuntime, loadPrevention, createReviewer, log });` and the function:

```js
/** Plan P2 rulings 9, 15, 20: prevention needs ingestion and migration 027; every failure leaves it OFF with a code and
 *  never stops ingestion or the gateway. The safety runtime is read at call time: no registry -> shadow fallback, no
 *  controls with a registry -> kill switch (the executor's fail-safe). The grey-zone reviewer exists only when
 *  PAYMENTS_AGENT_REVIEW is exactly 'true' (off by default; R3). */
async function attachPrevention(runtime, { env, getDb, getSafetyRuntime, loadPrevention, createReviewer, log }) {
  const off = (reason) => { runtime.prevention = null; runtime.preventionStatus = { enabled: false, reason }; log(`[payments] prevention OFF: ${reason}`); };
  if (!runtime.ingestion) { runtime.preventionStatus = { enabled: false, reason: 'ingestion_off' }; return; }
  if (String(env.PAYMENTS_PREVENTION ?? 'true').toLowerCase() === 'false') return off('disabled_by_env');
  try { await getDb().count('pay_actions'); await getDb().count('pay_holds'); } catch (err) { return off(isMissingPreventionTable(err) ? 'migration_027_missing' : `db_probe_failed:${errorCode(err)}`); }
  let mod;
  try {
    mod = await loadPrevention();
    if (typeof mod?.createPaymentsPrevention !== 'function') throw Object.assign(new Error('prevention module has no createPaymentsPrevention'), { code: 'prevention_module_invalid' });
  } catch (err) { return off(`config_invalid:${errorCode(err)}`); }
  const safety = () => { try { return (typeof getSafetyRuntime === 'function' ? getSafetyRuntime() : null) ?? null; } catch { return null; } };
  let reviewer = null;
  runtime.reviewStatus = { enabled: false, reason: 'disabled_by_env' };
  if (env.PAYMENTS_AGENT_REVIEW === 'true') {
    try {
      const factory = createReviewer ?? (async (o) => (await import('./review.js')).createPaymentsReviewer(o));
      reviewer = await factory({ env, getDb, log });
      runtime.reviewStatus = { enabled: true, reason: null };
    } catch (err) {
      runtime.reviewStatus = { enabled: false, reason: `start_failed:${errorCode(err)}` };
      log(`[payments] grey-zone review OFF: ${errorCode(err)}`);
    }
  }
  let prevention = null;
  try {
    prevention = mod.createPaymentsPrevention({ getDb, reviewer, log, getRegistry: () => safety()?.registry ?? null, getControls: () => safety()?.controls ?? null, getAudit: () => safety()?.audit ?? null });
    prevention.start();
    runtime.ingestion.setPrevention?.(prevention);
    runtime.prevention = prevention;
    runtime.preventionStatus = { enabled: true, reason: null };
    log(safety()?.registry ? '[payments] prevention on (policy modes from the registry)' : '[payments] prevention on (no policy registry: shadow fallback, nothing is executed)');
    if (reviewer) { const c = reviewer.status?.()?.caps ?? {}; log(`[payments] grey-zone review on (caps: ${c.maxPerRun ?? '?'}/run, ${c.maxPerHour ?? '?'}/hour, $${c.dailyBudgetUsd ?? '?'}/day)`); }
  } catch (err) {
    if (prevention) { try { await prevention.stop?.({ timeoutMs: 1000 }); } catch { /* best effort */ } }
    runtime.ingestion.setPrevention?.(null);
    off(`start_failed:${errorCode(err)}`);
  }
}
```

`stopPaymentsServices` (lines 77-93): after the ingestion stop resolves (`'stopped'`), stop prevention within the same `timeout` race: `const prevention = runtime.prevention; runtime.prevention = null; runtime.preventionStatus = { enabled: false, reason: 'stopped' }; if (prevention) await Promise.race([Promise.resolve().then(() => prevention.stop({ timeoutMs: 1000 })).catch((err) => log(\`[payments] prevention stop failed: ${errorCode(err)}\`)), timeout]);`. A runtime without `prevention` (older test fixture) behaves exactly as before.

`backend/gateway/server.js:1222` becomes `await startPaymentsServices({ getDb: getDbOps, getStreaming: getStreamingBackend, getStreamingBackendType, getSafetyRuntime });` and the comment above (1219-1221) adds: "P2: prevention (PAYMENTS_PACK modes from the registry, real SafetyControls; shadow writes would-have records only; PAYMENTS_PREVENTION=false or migration 027 missing -> OFF). The grey-zone agent runs only with PAYMENTS_AGENT_REVIEW=true."

`.env.example` after line 222:

```
# Payments P2: checkout-friction policies (TS-PAY-*, all shadow until the user promotes) evaluated on every scored checkout;
# would-have records with liability carrier and amount at risk in pay_actions. Needs migration 027. false = off.
PAYMENTS_PREVENTION=true
```

- [ ] **Step 7: R5 proof and the label wall**

Append to `backend/services/payments/__tests__/risk-events-subject.test.js` (it already mocks `database.js` and runs the real seller-level tools):

```js
describe('P2 writes no new kind of risk event (plan P2 ruling 19)', () => {
  it('the executor at every mode writes no risk_events row and no seller key; the seller-level tools still count zero', async () => {
    const { fakeQueryDb } = await import('../../../agents/core/safety/__tests__/helpers/fake-query-db.js');
    const { PaymentsExecutor } = await import('../executor.js');
    const { PAYMENTS_POLICIES } = await import('../policies/payments-pack.js');
    const { ACTIONS_V1 } = await import('./helpers/actions-v1.js');
    for (const mode of ['shadow', 'flag', 'escalate', 'block']) {
      const db = fakeQueryDb();
      const ex = new PaymentsExecutor({ getDb: () => db, getRegistry: () => ({ get: (id) => ({ ...PAYMENTS_POLICIES.find(p => p.policyId === id), mode }) }), getControls: () => ({ isKillSwitchOn: () => false }), config: ACTIONS_V1, log: () => {} });
      for (const band of ['grey', 'high', 'critical']) await ex.decide({ checkout: { checkoutId: `CHK-S-${band}`, ts: now, amount: 20, merchantId: MERCHANT, deviceKey: 'dvk_' + 'a'.repeat(32), runId: 'PSIM-S', simulated: true }, score: { value: 70, band }, band, raw: { device_cards_h24: 9 } });
      expect(db.tables.has('risk_events')).toBe(false);
      expect(JSON.stringify([...db.tables.values()].flatMap(t => [...t.values()]))).not.toMatch(/sellerId|SLR-PAYSUBJ/);
    }
    rows.length = 0;
    const r = await readings();
    expect([r.repeat, r.correlation, r.timeline]).toEqual([0, 0, 0]);
  });
});
```

In `backend/services/payments/__tests__/label-wall.test.js:12`, add to `DETECTION_ENTRIES`: `'policies/payments-pack.js', 'actions-config.js', 'action-store.js', 'executor.js', 'prevention.js'` (Tasks 6–7 add theirs).

- [ ] **Step 8: Run the tests to verify they pass**

Run: `npx vitest run backend/services/payments`
Expected: PASS (P1 tests unchanged except the three edited assertions in `boot.test.js`).

- [ ] **Step 9: Run the full unit command and commit**

```bash
git add backend/services/payments/prevention.js backend/services/payments/constants.js backend/services/payments/ingestion.js backend/services/payments/status-view.js backend/services/payments/boot.js backend/gateway/server.js .env.example backend/services/payments/__tests__/prevention.test.js backend/services/payments/__tests__/ingestion.test.js backend/services/payments/__tests__/boot.test.js backend/services/payments/__tests__/risk-events-subject.test.js backend/services/payments/__tests__/label-wall.test.js
git commit -m "feat(payments): prevention pipeline at the commit marker, liability settle on issuer merge, failure-isolated boot

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---
### Task 6: Grey-zone agent adapter — domain-neutral private views, review context, bounded tools, `PaymentsGreyReviewAgent` (payment-risk-agent.js unmodified), prompt guard

**Files:**
- Create: `backend/agents/core/private-agent-view.js`
- Create: `backend/services/payments/agent/review-context.js`, `backend/services/payments/agent/bounded-tools.js`, `backend/services/payments/agent/grey-review-agent.js`
- Test: `backend/agents/core/safety/__tests__/private-agent-view.test.js`, `backend/services/payments/__tests__/grey-review-agent.test.js` (create); `backend/services/payments/__tests__/label-wall.test.js:12` (add `'agent/review-context.js', 'agent/bounded-tools.js', 'agent/grey-review-agent.js'`)

**Interfaces:**
- Consumes: `inPrivateScope` / `runPrivate` (`agents/core/private-scope.js:13,16`); `PaymentRiskAgent` (`payment-risk-agent.js:19`, unmodified); `AGENT_MANIFESTS.PAYMENT_RISK.allowedTools` (`capability-manifest.js:21,43-46`); `CheckoutStore`, `ScoreStore`, `storedShipKind` (`stores.js:8,26,41`); `accountAgeDays`, `FEATURE_IDS` (`features.js:9,25`); vocabularies (`vocabulary.js:14-17`).
- Produces:
  - Core: `PRIVATE_EVENT_FIELDS`, `privateEventPayload(data, mode) → object`, `scopeAware(target, privateMethods, { when = inPrivateScope }) → Proxy`, `privateTraceMethods(inputView)`, `privateDecisionMethods(inputView)`.
  - `PAYMENTS_GREY_REVIEW_TYPE = 'payments_grey_review'`, `REVIEW_COUNT_FEATURES`, `REVIEW_CATEGORY_FEATURES`, `pickReviewRaw(raw) → counts`, `amountBand(amount)`, `accountAgeBand(days)`, `runWithReview(ctx, fn)`, `currentReview() → ctx|null`, `buildReviewContext({ checkouts, scores, checkoutId, raw }) → ctx|null` (two `getById` reads; null unless the committed checkout's stored band is grey), `reviewInput(ctx) → { type, score, band, factors, amountBand, resaleClass, cardType, networkType, shipKind, accountAgeBand, channel }`.
  - `BOUNDED_TOOL_NAMES`, `boundedTools() → [name, description, handler][]`.
  - `PaymentsGreyReviewAgent` (`review(input) → reason() result`), `getPaymentsGreyReviewAgent()`, `privateInputView(input) → { type, band, score }`.

- [ ] **Step 1: Write the failing core test** `backend/agents/core/safety/__tests__/private-agent-view.test.js`

```js
// Plan P2 ruling 12: the private-scope views as a reusable, domain-neutral core module (ATO keeps its frozen copy).
import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'fs';
import { privateEventPayload, scopeAware, privateTraceMethods, privateDecisionMethods, PRIVATE_EVENT_FIELDS } from '../../private-agent-view.js';
import { runPrivate } from '../../private-scope.js';

describe('private agent views', () => {
  it('privateEventPayload keeps only whitelisted, well-typed fields and stamps the mode', () => {
    const out = privateEventPayload({ agentId: 'PAYMENT_RISK', step: 'THINK', action: 'detect_card_testing', decision: 'BLOCK', success: true, llmEnhanced: false, latencyMs: 12, input: { checkoutId: 'CHK-1' }, summary: 'free text', correlationId: 'c1', riskScore: 80, decisionLower: 'block' }, 'payments_grey_review');
    expect(out).toEqual({ mode: 'payments_grey_review', agentId: 'PAYMENT_RISK', step: 'THINK', action: 'detect_card_testing', decision: 'BLOCK', success: true, llmEnhanced: false, latencyMs: 12 });
    expect(privateEventPayload({ action: 'drop table; --', decision: 'block me' }, 'm')).toEqual({ mode: 'm' });
    expect(Object.keys(PRIVATE_EVENT_FIELDS)).not.toContain('input');
  });
  it('scopeAware swaps the named methods while `when` holds (default: in the private scope) and passes the rest through', async () => {
    const target = { a: vi.fn(() => 'real-a'), b: vi.fn(() => 'real-b') };
    const p = scopeAware(target, { a: (t, x) => `private-${x}` });
    expect(p.a('1')).toBe('real-a');
    expect(await runPrivate(async () => p.a('1'))).toBe('private-1');
    expect(await runPrivate(async () => p.b())).toBe('real-b');
    const always = scopeAware(target, { a: () => 'always' }, { when: () => true });
    expect(always.a()).toBe('always');
  });
  it('trace and decision views are code-only: input reduced by the injected view, no params, no summaries, no reasoning', () => {
    const trace = { startTrace: vi.fn(), startSpan: vi.fn(), endSpan: vi.fn(), endTrace: vi.fn() };
    const view = (i) => ({ type: i?.type ?? null });
    const T = privateTraceMethods(view);
    T.startTrace(trace, 'tr', 'AG', { type: 'x', secret: 'CHK-9' });
    T.startSpan(trace, 'tr', 'ACT', { params: { id: 'CHK-9' } });
    T.endSpan(trace, 'tr', 'ACT', { ok: true, n: 2, text: 'CHK-9' });
    T.endTrace(trace, 'tr', { success: true, summary: 'CHK-9' });
    expect(JSON.stringify([trace.startTrace.mock.calls, trace.startSpan.mock.calls, trace.endSpan.mock.calls, trace.endTrace.mock.calls])).not.toContain('CHK-9');
    const logger = { logDecision: vi.fn() };
    privateDecisionMethods(view).logDecision(logger, 'AG', { action: 'BLOCK', reason: 'CHK-9' }, { input: { type: 'x', id: 'CHK-9' }, actionCount: 3 }, 'reasoning CHK-9');
    expect(logger.logDecision).toHaveBeenCalledWith('AG', 'BLOCK', { input: { type: 'x' }, actionCount: 3 }, '');
  });
  it('is domain-neutral: imports only private-scope.js and never names the account roles or the marketplace', () => {
    const src = readFileSync(new URL('../../private-agent-view.js', import.meta.url), 'utf8');
    expect(src).not.toMatch(/buyer|seller|marketplace|payment/i);
    expect([...src.matchAll(/from '([^']+)'/g)].map(m => m[1])).toEqual(['./private-scope.js']);
  });
});
```

- [ ] **Step 2: Write the failing adapter test** `backend/services/payments/__tests__/grey-review-agent.test.js`

```js
// Plan P2 rulings 12-13 (R3): the adapter runs the real PaymentRiskAgent reasoning loop with bounded tools inside the
// private scope. Every prompt any LLM client receives (getLLMClient mocked, recording; nothing reaches the network) passes
// the PAN guard and an identity-pattern scan; agent events are whitelisted; no legacy 10,000-row scan, no KB/vector write.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';

const bus = [];
vi.mock('../../../gateway/websocket/event-bus.js', () => ({ getEventBus: () => ({ publish: (type, data) => { bus.push({ type, data }); }, subscribe: () => {} }) }));
const getAll = vi.fn(async () => []);
vi.mock('../../../shared/common/database.js', async (importOriginal) => ({ ...(await importOriginal()), db_ops: { getAll, getById: async () => null, query: async () => [], insert: async () => ({}), update: async () => ({}), count: async () => 0 } }));
const kb = { addKnowledge: vi.fn(), searchKnowledge: vi.fn(async () => []) };
vi.mock('../../../agents/core/knowledge-base.js', () => ({ getKnowledgeBase: () => kb, default: {} }));
const vectorIngest = vi.fn(async () => {});
vi.mock('../../../agents/core/vector-backend.js', () => ({ vectorIngest, vectorSearch: vi.fn(async () => []) }));
const prompts = [];
let reply = '{"action":"CHALLENGE","confidence":0.6,"reason":"grey"}';
const llm = { enabled: true, complete: vi.fn(async (system, user) => { prompts.push(`${system}\n${user}`); return { content: reply }; }), completeWithJsonRetry: vi.fn(async (system, user) => { prompts.push(`${system}\n${user}`); return null; }) };
vi.mock('../../../agents/core/llm-client.js', async (importOriginal) => ({ ...(await importOriginal()), getLLMClient: () => llm }));

const { PaymentRiskAgent, getPaymentRiskAgent } = await import('../../../agents/specialized/payment-risk-agent.js');
const { PaymentsGreyReviewAgent, getPaymentsGreyReviewAgent } = await import('../agent/grey-review-agent.js');
const { BOUNDED_TOOL_NAMES } = await import('../agent/bounded-tools.js');
const { buildReviewContext, reviewInput, runWithReview, PAYMENTS_GREY_REVIEW_TYPE, amountBand, accountAgeBand } = await import('../agent/review-context.js');
const { CheckoutStore, ScoreStore } = await import('../stores.js');
const { runPrivate } = await import('../../../agents/core/private-scope.js');
const { setSafetyRuntime } = await import('../../../agents/core/safety/index.js');
const { AGENT_MANIFESTS } = await import('../../../agents/core/safety/containment/capability-manifest.js');
const { findPanLike, luhnValid, normalizeForScan, PAN_RUN_RE } = await import('../../../agents/core/payment-risk/pan-guard.js');
/** Prompts may legitimately carry 13-digit epoch values (findPanLike rejects any 13+ digit run by design), so each prompt is
 *  scanned the way the repository no-PAN test scans files: no Luhn-valid 13-19 digit run, and no run longer than 19. The
 *  agent input and every tool result get the strict findPanLike. */
const panRuns = (text) => [...normalizeForScan(text).matchAll(PAN_RUN_RE)].map(m => m[0].replace(/[ -]/g, '')).filter(d => d.length > 19 || luhnValid(d));

const ID = Object.freeze({ checkoutId: 'CHK-PRIVTEST-000042', eventId: 'PCE-PRIVTEST-000042', buyerId: 'BYR-QWERTYUIOP', merchantId: 'SLR-MERCHPRIV', cardToken: 'ctok_' + 'qwertyui'.repeat(3), cardFingerprint: 'cfp_' + 'k'.repeat(32), deviceKey: 'dvk_' + 'm'.repeat(32), ipKey: 'ipk_' + 'n'.repeat(32), billingHash: 'adr_' + 'o'.repeat(32), shippingHash: 'adr_' + 'p'.repeat(32), bin: '990007', last4: '8431', runId: 'PSIM-4242_20261210T1200' });
// last 4 ('8431') is not in the pattern: any 4-digit number in a prompt would match it; it never enters the context.
const LEAK_RE = new RegExp(['CHK-', 'BYR-', 'ctok_', 'cfp_', 'adr_', 'dvk_', 'ipk_', 'PSIM-', 'SLR-', 'PCE-', 'PIE-', 'PAC-', 'PHD-', 'RE-PAY-', '\\b990007\\b', '\\b\\d{1,3}(\\.\\d{1,3}){3}\\b'].join('|'));

async function world() {
  const db = fakeQueryDb();
  await db.insert('pay_checkouts', 'checkout_id', ID.checkoutId, { ...ID, ts: '2026-12-10T12:00:00.000Z', simulated: true, accountCreatedAt: '2026-12-01T00:00:00.000Z', accountCountry: 'US', amount: 129.5, currency: 'USD', itemCount: 1, resaleClass: 'high', channel: 'web', cardBrand: 'synthetic', cardType: 'prepaid', cardCountry: 'GB', ipCountry: 'US', networkType: 'vpn', billingCountry: 'US', shippingCountry: 'GB', issuer: null });
  await db.insert('pay_scores', 'checkout_id', ID.checkoutId, { checkoutId: ID.checkoutId, ts: '2026-12-10T12:00:00.000Z', runId: ID.runId, simulated: true, merchantId: ID.merchantId, value: 48, band: 'grey', factors: [{ feature: 'device_cards_h24', points: 20 }, { feature: 'ship_bill_mismatch', points: 12 }, { feature: 'not_a_feature', points: 1 }], weightsVersion: 'pay-weights-v0' });
  return db;
}
const RAW = { device_cards_h24: 4, small_device_h1: 3, bin_small_m15: 2, card_devices_d7: 3, card_velocity_h1: 1, declines_card_h24: 0, three_ds_failed_card_d7: 2, bin_ip_country: 'mismatch', ship_bill_mismatch: 'cross_border', card_type: 'prepaid', deviceKey: ID.deviceKey };
const ctxFor = async (db) => buildReviewContext({ checkouts: new CheckoutStore({ getDb: () => db }), scores: new ScoreStore({ getDb: () => db }), checkoutId: ID.checkoutId, raw: RAW });
const settle = () => new Promise(r => setTimeout(r, 30));

// A fixed wall clock (Date only; timers stay real) so ids and timestamps inside prompts are deterministic; the precondition
// keeps the prompt scan meaningful (verified while writing: 2026-12-10T12:00:05.000Z = 1796904005000 is not Luhn-valid).
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-10T12:00:05.000Z'));
  expect(luhnValid(String(Date.now()))).toBe(false);
  bus.length = 0; prompts.length = 0; getAll.mockClear(); kb.addKnowledge.mockClear(); vectorIngest.mockClear(); reply = '{"action":"CHALLENGE","confidence":0.6,"reason":"grey"}'; setSafetyRuntime(null);
});
afterEach(() => { setSafetyRuntime(null); vi.useRealTimers(); });

describe('review context and input (ruling 13)', () => {
  it('two bounded reads; vocabulary values and buckets only; null unless the committed checkout is grey', async () => {
    const db = await world();
    const ctx = await ctxFor(db);
    expect(ctx).toMatchObject({ score: 48, band: 'grey', factors: ['device_cards_h24', 'ship_bill_mismatch'], amountBand: '100_to_500', resaleClass: 'high', cardType: 'prepaid', networkType: 'vpn', shipKind: 'cross_border', accountAgeBand: '1_to_30d', channel: 'web' });
    expect(ctx.counts).toEqual({ card_velocity_h1: 1, card_devices_d7: 3, device_cards_h24: 4, ip_cards_h1: null, bin_small_m15: 2, small_device_h1: 3, declines_device_h24: null, declines_card_h24: 0, three_ds_failed_card_d7: 2, ship_accounts_d30: null, bin_ip_country: 'mismatch', ship_bill_mismatch: 'cross_border', card_type: 'prepaid' });
    expect(db.calls.filter(c => c.op !== 'insert').map(c => c.op)).toEqual(['getById', 'getById']);
    const input = reviewInput(ctx);
    expect(Object.keys(input).sort()).toEqual(['accountAgeBand', 'amountBand', 'band', 'cardType', 'channel', 'factors', 'networkType', 'resaleClass', 'score', 'shipKind', 'type']);
    expect(input.type).toBe(PAYMENTS_GREY_REVIEW_TYPE);
    expect(JSON.stringify(input)).not.toMatch(LEAK_RE);
    expect(findPanLike(input)).toBeNull();
    await db.insert('pay_scores', 'checkout_id', ID.checkoutId, { checkoutId: ID.checkoutId, value: 70, band: 'high' });
    expect(await ctxFor(db)).toBeNull();
    expect(await buildReviewContext({ checkouts: new CheckoutStore({ getDb: () => fakeQueryDb() }), scores: new ScoreStore({ getDb: () => fakeQueryDb() }), checkoutId: 'CHK-NONE-000001', raw: RAW })).toBeNull();
  });
  it('buckets', () => {
    expect([1, 5, 24.99, 25, 99, 100, 499, 500, NaN].map(amountBand)).toEqual(['under_5', '5_to_25', '5_to_25', '25_to_100', '25_to_100', '100_to_500', '100_to_500', '500_plus', null]);
    expect([0, 1, 29, 30, 364, 365, null].map(accountAgeBand)).toEqual(['under_1d', '1_to_30d', '1_to_30d', '30_to_365d', '30_to_365d', '365d_plus', null]);
  });
});

describe('PaymentsGreyReviewAgent (ruling 12)', () => {
  it('wraps the unmodified agent: same seven manifest tools, bounded handlers on the adapter only, separate singleton', () => {
    const adapter = new PaymentsGreyReviewAgent();
    const original = new PaymentRiskAgent();
    expect([...adapter.tools.keys()].sort()).toEqual([...AGENT_MANIFESTS.PAYMENT_RISK.allowedTools].sort());
    expect([...BOUNDED_TOOL_NAMES].sort()).toEqual([...AGENT_MANIFESTS.PAYMENT_RISK.allowedTools].sort());
    for (const n of BOUNDED_TOOL_NAMES) expect(adapter.tools.get(n).handler).not.toBe(original.tools.get(n).handler);
    expect(adapter.agentId).toBe('PAYMENT_RISK');
    expect(getPaymentsGreyReviewAgent()).toBe(getPaymentsGreyReviewAgent());
    expect(getPaymentsGreyReviewAgent()).not.toBe(getPaymentRiskAgent());
  });
  it('bounded tools answer from the review context only, in the legacy shapes, with no ids; outside a review they fail softly', async () => {
    const adapter = new PaymentsGreyReviewAgent();
    const ctx = await ctxFor(await world());
    const out = await runWithReview(ctx, async () => Object.fromEntries(await Promise.all(BOUNDED_TOOL_NAMES.map(async n => [n, await adapter.tools.get(n).handler({ sellerId: 'SLR-INJECTED' })]))));
    expect(out.detect_card_testing.data).toMatchObject({ microTransactions: 3, uniqueCards: 4, cardTestingDetected: true, aggressiveProbing: false });
    expect(out.detect_3ds_bypass.data).toMatchObject({ repeatedFailures: true, bypassAttempted: false });
    expect(out.check_virtual_card_velocity.data).toMatchObject({ predominantlyVirtual: true });
    expect(out.check_stolen_card_velocity.data).toMatchObject({ multipleCards: true, geoMismatch: true, stolenCardPattern: true });
    expect(out.search_knowledge_base).toEqual({ success: true, data: { results: [], count: 0 } });
    expect(JSON.stringify(out)).not.toMatch(LEAK_RE);
    expect(getAll.mock.calls.filter(([table]) => table === 'transactions')).toEqual([]);   // no legacy 10,000-row scan (memory-store reads are base-agent's)
    expect(await adapter.tools.get('detect_bin_attack').handler({})).toEqual({ success: false, error: 'no_review_context' });
  });
  it.each([['CHALLENGE'], ['BLOCK']])('a full review (%s): every prompt passes the PAN guard and the identity scan; whitelisted events; no KB/vector write', async (action) => {
    reply = `{"action":"${action}","confidence":0.7,"reason":"grey"}`;
    const adapter = new PaymentsGreyReviewAgent();
    adapter.evalTracker = { evaluateDecision: vi.fn(async () => null) };
    const ctx = await ctxFor(await world());
    const res = await runPrivate(() => runWithReview(ctx, () => adapter.review(reviewInput(ctx))));
    await settle();
    expect(prompts.length).toBeGreaterThan(0);
    expect(prompts.join('\n')).toContain('device_cards_h24');                         // non-vacuous: the features reached the model
    for (const p of prompts) { expect(panRuns(p)).toEqual([]); expect(p).not.toMatch(LEAK_RE); }
    expect(findPanLike(reviewInput(ctx))).toBeNull();
    for (const a of res.actions) expect(findPanLike(a.result ?? null)).toBeNull();
    expect(res.actions.map(a => a.action.type).every(t => BOUNDED_TOOL_NAMES.includes(t))).toBe(true);
    const events = bus.filter(e => e.type.startsWith('agent:'));
    expect(events.length).toBeGreaterThan(3);
    expect(events.every(e => e.data.mode === PAYMENTS_GREY_REVIEW_TYPE && !('correlationId' in e.data) && !('input' in e.data))).toBe(true);
    expect(JSON.stringify(bus)).not.toMatch(LEAK_RE);
    expect(getAll.mock.calls.filter(([table]) => table === 'transactions')).toEqual([]);   // no legacy 10,000-row scan (memory-store reads are base-agent's)
    expect(kb.addKnowledge).not.toHaveBeenCalled();
    expect(vectorIngest).not.toHaveBeenCalled();
    expect(adapter.evalTracker.evaluateDecision).not.toHaveBeenCalled();             // private scope skips the paid eval service
  });
});
```

- [ ] **Step 3: Run both to verify they fail**

Run: `npx vitest run backend/agents/core/safety/__tests__/private-agent-view.test.js backend/services/payments/__tests__/grey-review-agent.test.js`
Expected: FAIL — `Cannot find module '../../private-agent-view.js'` / `'../agent/grey-review-agent.js'`.

- [ ] **Step 4: Implement the core views** `backend/agents/core/private-agent-view.js`

```js
// backend/agents/core/private-agent-view.js
/**
 * Domain-neutral views for agent runs whose inputs must not reach open channels (plan P2 ruling 12; generalised from the
 * module-private helpers the ATO-2 final fix added to its agent, which keeps its own copy). An agent that serves such runs
 * publishes only privateEventPayload(...) on its event bus and wraps its trace collector and decision logger with
 * scopeAware(...) so they record a code-only view. Nothing here knows a domain: the caller injects the input view.
 */
import { inPrivateScope } from './private-scope.js';

const TOOL_OR_CODE_RE = /^[a-z0-9_]{1,64}$|^[A-Z_]{1,20}$/;
const DECISION_RE = /^[A-Z_]{1,20}$/;
export const PRIVATE_EVENT_FIELDS = Object.freeze({
  agentId: (v) => typeof v === 'string' && TOOL_OR_CODE_RE.test(v),
  step: (v) => typeof v === 'string' && /^[A-Z_]{1,20}$/.test(v),
  action: (v) => typeof v === 'string' && TOOL_OR_CODE_RE.test(v),
  decision: (v) => typeof v === 'string' && DECISION_RE.test(v),
  success: (v) => typeof v === 'boolean',
  llmEnhanced: (v) => typeof v === 'boolean',
  actionCount: Number.isFinite,
  toolCount: Number.isFinite,
  investigationRound: Number.isFinite,
  patternMatches: Number.isFinite,
  latencyMs: Number.isFinite
});

/** The whitelisted event payload: mode + the fields above that have the declared kind; everything else is dropped. */
export function privateEventPayload(data, mode) {
  const out = { mode };
  for (const [k, ok] of Object.entries(PRIVATE_EVENT_FIELDS)) if (data && ok(data[k])) out[k] = data[k];
  return out;
}

/** A proxy that swaps the named methods for their private versions while `when()` holds; everything else passes through. */
export function scopeAware(target, privateMethods, { when = inPrivateScope } = {}) {
  return new Proxy(target, {
    get(t, k) {
      if (when() && Object.hasOwn(privateMethods, k)) return (...args) => privateMethods[k](t, ...args);
      const v = Reflect.get(t, k, t);
      return typeof v === 'function' ? v.bind(t) : v;
    }
  });
}

const scalarsOnly = (o) => Object.fromEntries(Object.entries(o && typeof o === 'object' ? o : {}).filter(([, v]) => typeof v === 'boolean' || Number.isFinite(v)));
const decisionCode = (d) => { const a = d && typeof d === 'object' ? d.action : d; return typeof a === 'string' && DECISION_RE.test(a) ? a : null; };

/** Trace collector methods recording the injected input view, spans without params, results reduced to scalars. */
export const privateTraceMethods = (inputView) => Object.freeze({
  startTrace: (t, traceId, agentId, input) => t.startTrace(traceId, agentId, inputView(input)),
  startSpan: (t, traceId, spanName, _data) => t.startSpan(traceId, spanName, {}),
  endSpan: (t, traceId, spanName, result) => t.endSpan(traceId, spanName, scalarsOnly(result)),
  endTrace: (t, traceId, result) => t.endTrace(traceId, { success: result?.success !== false })
});

/** Decision logger method recording the decision code, the injected input view and the action count only. */
export const privateDecisionMethods = (inputView) => Object.freeze({
  logDecision: (t, agentId, decision, context, _reasoning) => t.logDecision(agentId, decisionCode(decision), { input: inputView(context?.input), actionCount: Number.isFinite(context?.actionCount) ? context.actionCount : null }, '')
});
```

- [ ] **Step 5: Implement the review context, bounded tools and the adapter**

`backend/services/payments/agent/review-context.js`:

```js
// backend/services/payments/agent/review-context.js
/**
 * What the grey-zone agent may see (plan P2 ruling 13): features, reasons and coarse context only. The context is built
 * from two bounded database-factory reads (the stored checkout and score) and the raw counts captured at scoring time (in
 * memory, never stored). Only vocabulary values and buckets survive: no checkout, account, merchant, card, device, IP, BIN,
 * address or run value. The bounded tools read the current review's context through AsyncLocalStorage.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { RESALE_CLASSES, CARD_TYPES, NETWORK_TYPES, CHANNELS } from '../../../agents/core/payment-risk/vocabulary.js';
import { accountAgeDays, FEATURE_IDS } from '../../../agents/core/payment-risk/features.js';
import { storedShipKind } from '../stores.js';

export const PAYMENTS_GREY_REVIEW_TYPE = 'payments_grey_review';
export const REVIEW_COUNT_FEATURES = Object.freeze(['card_velocity_h1', 'card_devices_d7', 'device_cards_h24', 'ip_cards_h1', 'bin_small_m15', 'small_device_h1', 'declines_device_h24', 'declines_card_h24', 'three_ds_failed_card_d7', 'ship_accounts_d30']);
export const REVIEW_CATEGORY_FEATURES = Object.freeze({ bin_ip_country: Object.freeze(['match', 'mismatch']), ship_bill_mismatch: Object.freeze(['none', 'same_country', 'cross_border']), card_type: CARD_TYPES });
const SHIP_KINDS = Object.freeze(['none', 'same_country', 'cross_border']);
const MAX_COUNT = 10000;
const oneOf = (v, list) => (list.includes(v) ? v : null);

const als = new AsyncLocalStorage();
export const runWithReview = (ctx, fn) => als.run(ctx, fn);
export const currentReview = () => als.getStore() ?? null;

/** Count features as bounded non-negative integers (null when absent) plus three category features from their vocabulary. */
export function pickReviewRaw(raw) {
  const out = {};
  for (const id of REVIEW_COUNT_FEATURES) { const v = raw?.[id]; out[id] = typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.min(Math.round(v), MAX_COUNT) : null; }
  for (const [id, list] of Object.entries(REVIEW_CATEGORY_FEATURES)) out[id] = oneOf(raw?.[id], list);
  return out;
}

export function amountBand(a) {
  if (!(typeof a === 'number' && Number.isFinite(a))) return null;
  return a < 5 ? 'under_5' : a < 25 ? '5_to_25' : a < 100 ? '25_to_100' : a < 500 ? '100_to_500' : '500_plus';
}
export function accountAgeBand(days) {
  if (!(typeof days === 'number' && Number.isFinite(days) && days >= 0)) return null;
  return days < 1 ? 'under_1d' : days < 30 ? '1_to_30d' : days < 365 ? '30_to_365d' : '365d_plus';
}

/** null unless the checkout is committed and its stored deterministic band is still grey. */
export async function buildReviewContext({ checkouts, scores, checkoutId, raw }) {
  const [c, s] = await Promise.all([checkouts.get(checkoutId), scores.get(checkoutId)]);
  if (!c?.eventId || !s || s.band !== 'grey') return null;
  return Object.freeze({
    checkoutId,   // for log lines only; never part of the agent input or a tool result
    score: Number.isFinite(s.value) ? s.value : null, band: s.band,
    factors: (s.factors || []).map(f => f?.feature).filter(f => FEATURE_IDS.includes(f)).slice(0, 5),
    amountBand: amountBand(c.amount), resaleClass: oneOf(c.resaleClass, RESALE_CLASSES), cardType: oneOf(c.cardType, CARD_TYPES),
    networkType: oneOf(c.networkType, NETWORK_TYPES), shipKind: oneOf(storedShipKind(c), SHIP_KINDS),
    accountAgeBand: accountAgeBand(accountAgeDays(c.accountCreatedAt, c.ts)), channel: oneOf(c.channel, CHANNELS),
    counts: Object.freeze(pickReviewRaw(raw))
  });
}

export function reviewInput(ctx) {
  return { type: PAYMENTS_GREY_REVIEW_TYPE, score: ctx.score, band: ctx.band, factors: [...ctx.factors], amountBand: ctx.amountBand, resaleClass: ctx.resaleClass, cardType: ctx.cardType, networkType: ctx.networkType, shipKind: ctx.shipKind, accountAgeBand: ctx.accountAgeBand, channel: ctx.channel };
}
```

`backend/services/payments/agent/bounded-tools.js`:

```js
// backend/services/payments/agent/bounded-tools.js — the seven PAYMENT_RISK manifest tools, re-implemented over the current
// review's context (plan P2 ruling 12): no table scan, no id, the legacy result shapes payment-risk-agent's analyzeEvidence
// reads (cardTestingDetected, binAttackDetected, stolenCardPattern, repeatedFailures, predominantlyVirtual, ...). Counts
// come from the scoring-time features; there is no card-number data, so sequential-number checks are always false.
import { currentReview } from './review-context.js';

export const BOUNDED_TOOL_NAMES = Object.freeze(['detect_card_testing', 'detect_bin_attack', 'check_stolen_card_velocity', 'detect_3ds_bypass', 'check_virtual_card_velocity', 'search_knowledge_base', 'retrieve_memory']);
const level = (r) => (r >= 50 ? 'CRITICAL' : r >= 30 ? 'HIGH' : r >= 15 ? 'MEDIUM' : 'LOW');
const n = (v) => (typeof v === 'number' ? v : 0);
const NO_CONTEXT = Object.freeze({ success: false, error: 'no_review_context' });
const withReview = (fn) => async () => { const r = currentReview(); return r ? fn(r.counts) : { ...NO_CONTEXT }; };

export function boundedTools() {
  return [
    ['detect_card_testing', 'Small-amount checkouts and distinct cards on this checkout\'s device (counts from scoring time)', withReview((c) => {
      const small = n(c.small_device_h1); const cards = n(c.device_cards_h24);
      const cardTestingDetected = small >= 3 && cards >= 2; const aggressiveProbing = small >= 10;
      const riskScore = Math.min((cardTestingDetected ? 40 : 0) + (aggressiveProbing ? 30 : 0) + (cards > 5 ? 20 : 0), 90);
      return { success: true, data: { microTransactions: small, uniqueCards: cards, cardTestingDetected, aggressiveProbing, riskScore, riskLevel: level(riskScore) } };
    })],
    ['detect_bin_attack', 'Small-amount checkouts in this checkout\'s BIN in 15 minutes (count from scoring time)', withReview((c) => {
      const binSmall = n(c.bin_small_m15);
      const binAttackDetected = binSmall >= 5; const highVolumeAttack = binSmall >= 20;
      const riskScore = Math.min((binAttackDetected ? 35 : 0) + (highVolumeAttack ? 25 : 0), 90);
      return { success: true, data: { binSmallCheckouts: binSmall, binAttackDetected, highVolumeAttack, sequentialDetected: false, riskScore, riskLevel: level(riskScore) } };
    })],
    ['check_stolen_card_velocity', 'Devices per card, card velocity and country mismatches (from scoring time)', withReview((c) => {
      const devices = n(c.card_devices_d7); const velocity = n(c.card_velocity_h1);
      const multipleCards = devices >= 3;
      const geoMismatch = c.bin_ip_country === 'mismatch' || c.ship_bill_mismatch === 'cross_border';
      const stolenCardPattern = multipleCards && geoMismatch; const highCardVelocity = velocity >= 5;
      const riskScore = Math.min((stolenCardPattern ? 40 : 0) + (highCardVelocity ? 25 : 0), 90);
      return { success: true, data: { devicesPerCard: devices, cardVelocity: velocity, multipleCards, geoMismatch, stolenCardPattern, highCardVelocity, riskScore, riskLevel: level(riskScore) } };
    })],
    ['detect_3ds_bypass', 'Failed or abandoned 3-D Secure on this card in 7 days (count from scoring time)', withReview((c) => {
      const failures = n(c.three_ds_failed_card_d7);
      const repeatedFailures = failures >= 2;
      const riskScore = repeatedFailures ? 30 : 0;
      return { success: true, data: { threeDsFailures: failures, bypassAttempted: false, repeatedFailures, mitAbuse: false, riskScore, riskLevel: level(riskScore) } };
    })],
    ['check_virtual_card_velocity', 'Prepaid card use and its velocity (from scoring time)', withReview((c) => {
      const predominantlyVirtual = c.card_type === 'prepaid';
      const highVirtualVolume = predominantlyVirtual && n(c.card_velocity_h1) >= 3;
      const riskScore = (highVirtualVolume ? 35 : predominantlyVirtual ? 25 : 0);
      return { success: true, data: { predominantlyVirtual, highVirtualVolume, highVirtualAmount: false, riskScore, riskLevel: level(riskScore) } };
    })],
    ['search_knowledge_base', 'Not used for grey-zone checkout reviews (no shared knowledge read)', async () => ({ success: true, data: { results: [], count: 0 } })],
    ['retrieve_memory', 'Not used for grey-zone checkout reviews (no long-term memory read)', async () => ({ success: true, data: { memories: [], count: 0 } })]
  ];
}
```

`backend/services/payments/agent/grey-review-agent.js`:

```js
// backend/services/payments/agent/grey-review-agent.js
/**
 * The grey-zone review adapter (spec §3, §6; plan P2 ruling 12): the existing PaymentRiskAgent, unmodified, with
 *  - its seven manifest tools re-registered with bounded handlers over the review context (no 10,000-row legacy scan);
 *  - no-op knowledge base and self-correction (no shared KB write, no account id in any log);
 *  - whitelisted agent events (no input, params, free text, correlation id), a code-only input view, code-only trace and
 *    decision-log views, and no knowledge write-back.
 * One dedicated instance (getPaymentsGreyReviewAgent) serves reviews only; the live /api/payment agent singleton is untouched.
 * The caller runs every review inside runPrivate (verdict previews, approval events and the paid eval tracker follow the
 * core private scope).
 */
import { PaymentRiskAgent } from '../../../agents/specialized/payment-risk-agent.js';
import { privateEventPayload, scopeAware, privateTraceMethods, privateDecisionMethods } from '../../../agents/core/private-agent-view.js';
import { boundedTools } from './bounded-tools.js';
import { PAYMENTS_GREY_REVIEW_TYPE } from './review-context.js';

const CODE_RE = /^[A-Za-z0-9_]{1,40}$/;
export function privateInputView(input) {
  const i = input && typeof input === 'object' ? input : {};
  const code = (v) => (typeof v === 'string' && CODE_RE.test(v) ? v : null);
  return { type: code(i.type), band: code(i.band), score: Number.isFinite(i.score) ? i.score : null };
}
const ALWAYS = { when: () => true };
const TRACE = privateTraceMethods(privateInputView);
const DECISIONS = privateDecisionMethods(privateInputView);
const NO_KB = Object.freeze({ addKnowledge: () => {}, searchKnowledge: async () => [] });
const NO_SELF_CORRECTION = Object.freeze({ logPrediction: () => {}, getAccuracy: () => ({}) });

export class PaymentsGreyReviewAgent extends PaymentRiskAgent {
  constructor() {
    super();
    this.knowledgeBase = NO_KB;
    this.selfCorrection = NO_SELF_CORRECTION;
    for (const [name, description, handler] of boundedTools()) this.registerTool(name, description, handler);
  }

  // BaseAgent assigns these lazily (base-agent.js:120-121,174-176); the setters wrap whatever it assigns.
  get traceCollector() { return this._payTrace ?? null; }
  set traceCollector(v) { this._payTrace = v && typeof v === 'object' ? scopeAware(v, TRACE, ALWAYS) : v; }
  get decisionLogger() { return this._payDecisions ?? null; }
  set decisionLogger(v) { this._payDecisions = v && typeof v === 'object' ? scopeAware(v, DECISIONS, ALWAYS) : v; }

  sanitizeInput(input) { return privateInputView(input); }

  emitEvent(eventType, data) {
    const correlationId = this._correlationId;
    this._correlationId = null;
    try { return super.emitEvent(eventType, privateEventPayload(data, PAYMENTS_GREY_REVIEW_TYPE)); } finally { this._correlationId = correlationId; }
  }

  async writeBackKnowledge() { /* never: a review verdict must not feed the shared KB or vector store */ }

  /** One review: the agent's full reasoning loop over the identity-free input. */
  review(input) { return this.reason(input, { input, evaluationType: PAYMENTS_GREY_REVIEW_TYPE }); }
}

let instance = null;
export function getPaymentsGreyReviewAgent() {
  if (!instance) instance = new PaymentsGreyReviewAgent();
  return instance;
}
```

- [ ] **Step 6: Run the tests to verify they pass**

Run: `npx vitest run backend/agents/core/safety/__tests__/private-agent-view.test.js backend/agents/core/safety/__tests__/private-scope.test.js backend/services/payments/__tests__/grey-review-agent.test.js backend/services/payments/__tests__/label-wall.test.js backend/agents/specialized/__tests__`
Expected: PASS. If a prompt leaks a value, do not weaken the scan: find the path (input field, tool result, summary) and remove the value from it. Confirm `git diff main -- backend/agents/specialized/payment-risk-agent.js` is empty.

- [ ] **Step 7: Run the full unit command and commit**

```bash
git add backend/agents/core/private-agent-view.js backend/agents/core/safety/__tests__/private-agent-view.test.js backend/services/payments/agent/review-context.js backend/services/payments/agent/bounded-tools.js backend/services/payments/agent/grey-review-agent.js backend/services/payments/__tests__/grey-review-agent.test.js backend/services/payments/__tests__/label-wall.test.js
git commit -m "feat(payments): grey-zone agent adapter around payment-risk-agent (bounded tools, private views, prompt guard)

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---
### Task 7: Capped grey-zone reviewer (off by default), agent score stored versioned beside the deterministic score, raise-only pass 2

**Files:**
- Create: `backend/services/payments/review.js`
- Modify: `backend/services/payments/constants.js` (add `AGENT_REVIEW_VERSION = 'pay-grey-review-v1'`, `REVIEW_AGENT_ID = 'PAYMENT_RISK'`), `backend/services/payments/stores.js:41-47` (`ScoreStore.setAgent`), `backend/services/payments/prevention.js` (`onReviewSettled` body), `.env.example` (after the `PAYMENTS_PREVENTION` block), `backend/services/payments/__tests__/label-wall.test.js:12` (add `'review.js'`)
- Test: `backend/services/payments/__tests__/review.test.js`, `backend/services/payments/__tests__/prevention-agent.test.js` (create)

**Interfaces:**
- Consumes: `SafetyBudget`, `SafetyRateLimiter` (`budget.js:12`, `llm-rate-limiter.js:7`), `getRedisClient` / `isRedisAvailable` (`shared/common/redis-client.js`, as `services/ato/review.js:34`), `runPrivate`, `getCostTracker().getAgentCost` (`cost-tracker.js:142,280`), Task 6 (`buildReviewContext`, `reviewInput`, `runWithReview`, `getPaymentsGreyReviewAgent`), `agentBand`, `AGENT_VERDICTS` (Task 3), `PaymentsExecutor.decide` / `settleLiability` (Task 4).
- Produces:
  - `REVIEW_BUDGET_PREFIX = 'safety:spend:payments_review'`, `REVIEW_DEFAULTS = { maxPerHour: 10, maxPerRun: 10, queueMax: 25, timeoutMs: 60000, reserveUsd: 0.02, dailyBudgetUsd: 0.25, callsPerMinute: 6 }`, `REVIEW_LIMITS`, `verdictOf(result)`, `PaymentsGreyReviewer({ getAgent, buildContext, budget, limiter, costProbe, enabled, config, clock, log })` with `enqueue(job, onSettled)`, `stop({ timeoutMs })`, `status()`; `trackerCostProbe(agentId)`; `createPaymentsReviewer({ env, getDb, getAgent, redisProvider, costProbe, clock, log })`.
  - `status()` = `{ enabled, queued, inFlight, done, skipped, skippedBy, reservedUsd, chargedUsd, hourlyUsed, runsTracked, caps: { maxPerRun, maxPerHour, dailyBudgetUsd, reserveUsd } }`.
  - `ScoreStore.setAgent(checkoutId, agent) → row|null` (adds the one key `agent`).
  - `pay_scores.agent = { version, agentId, status: 'done'|'skipped', verdict: 'APPROVE'|'CHALLENGE'|'BLOCK'|null, reason: code|null, band, raised, reviewedAt }`.

- [ ] **Step 1: Write the failing reviewer test** `backend/services/payments/__tests__/review.test.js`

```js
// Plan P2 rulings 15-16 (R3): off by default; per-run, hourly and daily-dollar caps (reserve + reconcile against the cost
// tracker, the ATO-2 mechanism); concurrency 1; every review in the private scope with the review context; code-only results.
import { describe, it, expect, vi } from 'vitest';
import { PaymentsGreyReviewer, createPaymentsReviewer, REVIEW_DEFAULTS, verdictOf } from '../review.js';
import { inPrivateScope } from '../../../agents/core/private-scope.js';
import { currentReview } from '../agent/review-context.js';

const ctx = Object.freeze({ checkoutId: 'CHK-R-000001', score: 45, band: 'grey', factors: ['device_cards_h24'], amountBand: '25_to_100', resaleClass: 'high', cardType: 'credit', networkType: 'residential', shipKind: 'none', accountAgeBand: '365d_plus', channel: 'web', counts: {} });
const budget = (cap = 1) => { let spent = 0; return { canSpend: vi.fn(async (x) => spent + x <= cap), record: vi.fn(async (x) => { spent += x; }), spent: () => spent }; };
const limiter = (ok = true) => ({ tryAcquire: vi.fn(() => ok) });
const agentReturning = (action, seen = []) => ({ review: vi.fn(async (input) => { seen.push({ input, priv: inPrivateScope(), ctx: currentReview() }); return { result: { recommendation: { action, confidence: 0.7, reason: 'free text CHK-R-000001' } } }; }) });
const make = (over = {}) => new PaymentsGreyReviewer({ getAgent: async () => agentReturning('BLOCK'), buildContext: async () => ctx, budget: budget(), limiter: limiter(), enabled: true, config: { ...REVIEW_DEFAULTS }, log: () => {}, ...over });
const job = (i = 1, runId = 'PSIM-R') => ({ checkoutId: `CHK-R-${String(i).padStart(6, '0')}`, runId, raw: {} });
const drain = (r) => new Promise((resolve) => { const t = setInterval(() => { if (!r.inFlight && !r.queue.length) { clearInterval(t); resolve(); } }, 2); });

describe('PaymentsGreyReviewer', () => {
  it('off by default: createPaymentsReviewer is disabled unless PAYMENTS_AGENT_REVIEW is exactly "true"; a disabled reviewer never calls the agent', async () => {
    for (const env of [{}, { PAYMENTS_AGENT_REVIEW: 'false' }, { PAYMENTS_AGENT_REVIEW: 'TRUE' }, { PAYMENTS_AGENT_REVIEW: '1' }]) {
      expect(createPaymentsReviewer({ env, getDb: () => ({}), redisProvider: () => null, costProbe: null }).status().enabled).toBe(false);
    }
    expect(createPaymentsReviewer({ env: { PAYMENTS_AGENT_REVIEW: 'true' }, getDb: () => ({}), redisProvider: () => null, costProbe: null }).status().enabled).toBe(true);
    const getAgent = vi.fn();
    const r = make({ enabled: false, getAgent });
    const cb = vi.fn();
    r.enqueue(job(), cb);
    expect(cb).toHaveBeenCalledWith({ status: 'skipped', reason: 'disabled_by_env' });
    expect(getAgent).not.toHaveBeenCalled();
  });
  it('runs the agent in the private scope with the review context; the input is identity-free; the settled result is code-only', async () => {
    const seen = [];
    const r = make({ getAgent: async () => agentReturning('BLOCK', seen) });
    const cb = vi.fn();
    r.enqueue(job(), cb);
    await drain(r);
    expect(seen[0].priv).toBe(true);
    expect(seen[0].ctx).toBe(ctx);
    expect(JSON.stringify(seen[0].input)).not.toMatch(/CHK-|BYR-|SLR-|PSIM-/);
    expect(cb).toHaveBeenCalledWith({ status: 'done', verdict: 'BLOCK' });
    expect(JSON.stringify(cb.mock.calls)).not.toContain('free text');
  });
  it('per-run cap, hourly cap and queue cap are enforced at enqueue with their own skip reasons', async () => {
    const r = make({ config: { ...REVIEW_DEFAULTS, maxPerRun: 2, maxPerHour: 3, queueMax: 25 } });
    const reasons = [];
    for (let i = 1; i <= 3; i++) r.enqueue(job(i, 'PSIM-A'), (x) => reasons.push(x.reason ?? x.status));
    r.enqueue(job(4, 'PSIM-B'), (x) => reasons.push(x.reason ?? x.status));
    r.enqueue(job(5, 'PSIM-C'), (x) => reasons.push(x.reason ?? x.status));
    await drain(r);
    expect(reasons.filter(x => x === 'run_cap')).toHaveLength(1);
    expect(reasons.filter(x => x === 'hourly_cap')).toHaveLength(1);
    expect(r.status()).toMatchObject({ done: 3, hourlyUsed: 3, runsTracked: 2, caps: { maxPerRun: 2, maxPerHour: 3 } });
  });
  it('budget exhausted / rate limited / agent unavailable / no context skip with refunds (the slot is given back)', async () => {
    for (const [over, reason] of [[{ budget: budget(0) }, 'budget_exhausted'], [{ limiter: limiter(false) }, 'rate_limited'], [{ getAgent: async () => null }, 'agent_unavailable'], [{ buildContext: async () => null }, 'context_unavailable']]) {
      const r = make({ ...over, config: { ...REVIEW_DEFAULTS, maxPerRun: 1, maxPerHour: 1 } });
      const cb = vi.fn();
      r.enqueue(job(1), cb);
      await drain(r);
      expect(cb).toHaveBeenCalledWith({ status: 'skipped', reason });
      expect(r.status().hourlyUsed).toBe(0);
      const cb2 = vi.fn();
      r.enqueue(job(2), cb2);               // refunded: the same run may be offered again
      await drain(r);
      expect(cb2.mock.calls[0][0].reason).not.toBe('run_cap');
    }
  });
  it('reserve then reconcile: charges $0.02 per started review plus any tracked excess, never less than the reserve', async () => {
    let cost = 10;
    const b = budget(5);
    const r = make({ budget: b, costProbe: async () => cost, getAgent: async () => ({ review: async () => { cost += 0.05; return { result: { recommendation: { action: 'CHALLENGE' } } }; } }) });
    r.enqueue(job(1), () => {});
    await drain(r);
    expect(r.status().reservedUsd).toBe(0.02);
    expect(r.status().chargedUsd).toBe(0.05);
    expect(b.spent()).toBeCloseTo(0.05, 6);
    const cheap = make({ budget: budget(5), costProbe: async () => 1, getAgent: async () => agentReturning('CHALLENGE') });
    cheap.enqueue(job(1), () => {});
    await drain(cheap);
    expect(cheap.status().chargedUsd).toBe(0.02);
  });
  it('a timeout settles at once (skipped: timeout) but keeps the single slot until the agent settles; errors are codes', async () => {
    let release;
    const slow = { review: () => new Promise((res) => { release = () => res({ result: { recommendation: { action: 'BLOCK' } } }); }) };
    const r = make({ getAgent: async () => slow, config: { ...REVIEW_DEFAULTS, timeoutMs: 20 } });
    const a = vi.fn(); const b = vi.fn();
    r.enqueue(job(1), a); r.enqueue(job(2), b);
    await new Promise(res => setTimeout(res, 40));
    expect(a).toHaveBeenCalledWith({ status: 'skipped', reason: 'timeout' });
    expect(b).not.toHaveBeenCalled();                                  // concurrency 1 across the timeout
    release();
    await drain(r);
    const e = make({ getAgent: async () => ({ review: async () => { throw Object.assign(new Error('provider said CHK-R-000001'), { code: 'EPROVIDER' }); } }) });
    const cb = vi.fn();
    e.enqueue(job(1), cb);
    await drain(e);
    expect(cb).toHaveBeenCalledWith({ status: 'skipped', reason: 'agent_error' });
    expect(e.status().skippedBy).toMatchObject({ 'agent_error:EPROVIDER': 1 });
  });
  it('verdictOf accepts only APPROVE / CHALLENGE / BLOCK; stop skips the queue', async () => {
    expect(verdictOf({ result: { recommendation: { action: 'BLOCK' } } })).toBe('BLOCK');
    expect(verdictOf({ result: { decision: 'CHALLENGE' } })).toBe('CHALLENGE');
    for (const bad of [{ result: { recommendation: { action: 'REJECT' } } }, {}, null, { result: { recommendation: { action: 'block' } } }]) expect(verdictOf(bad)).toBeNull();
    const r = make({ getAgent: async () => ({ review: () => new Promise(() => {}) }), config: { ...REVIEW_DEFAULTS, timeoutMs: 10000 } });
    const later = vi.fn();
    r.enqueue(job(1), () => {}); r.enqueue(job(2), later);
    await r.stop({ timeoutMs: 10 });
    expect(later).toHaveBeenCalledWith({ status: 'skipped', reason: 'stopped' });
  });
  it('env overrides are clamped to REVIEW_LIMITS', () => {
    const r = createPaymentsReviewer({ env: { PAYMENTS_AGENT_REVIEW: 'true', PAYMENTS_REVIEW_DAILY_BUDGET_USD: '50', PAYMENTS_REVIEW_MAX_PER_HOUR: '-3', PAYMENTS_REVIEW_MAX_PER_RUN: '7', PAYMENTS_REVIEW_CALLS_PER_MINUTE: 'abc' }, getDb: () => ({}), redisProvider: () => null, costProbe: null });
    expect(r.status().caps).toEqual({ maxPerRun: 7, maxPerHour: REVIEW_DEFAULTS.maxPerHour, dailyBudgetUsd: REVIEW_DEFAULTS.dailyBudgetUsd, reserveUsd: 0.02 });
  });
});
```

- [ ] **Step 2: Write the failing pass-2 test** `backend/services/payments/__tests__/prevention-agent.test.js`

```js
// Plan P2 ruling 14: the agent result is stored versioned beside the deterministic score (one extra key); BLOCK on grey
// raises to high and runs pass 2 (band rules only); nothing else changes a band; skips and failures leave the deterministic
// score standing; no risk event is written.
import { describe, it, expect } from 'vitest';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';
import { createPaymentsPrevention } from '../prevention.js';
import { PAYMENTS_POLICIES } from '../policies/payments-pack.js';
import { ACTIONS_V1 } from './helpers/actions-v1.js';

const shadow = { get: (id) => PAYMENTS_POLICIES.find(p => p.policyId === id) ?? null };
const SCORE = { checkoutId: 'CHK-AG-000001', ts: '2026-12-10T12:00:00.000Z', runId: 'PSIM-AG', simulated: true, merchantId: 'SLR-AG', value: 45, band: 'grey', floors: [], factors: [{ feature: 'device_cards_h24', points: 20 }], weightsVersion: 'pay-weights-v0', featuresVersion: 'pay-features-v1', bands: { greyFrom: 30, highFrom: 60, criticalFrom: 85 }, inputsUnavailable: [], truncated: [], computedMs: 1 };
const CHECKOUT = { checkoutId: 'CHK-AG-000001', eventId: 'PCE-AG-000001', ts: '2026-12-10T12:00:00.000Z', runId: 'PSIM-AG', simulated: true, amount: 80, issuer: null };
async function world() {
  const db = fakeQueryDb();
  await db.insert('pay_scores', 'checkout_id', SCORE.checkoutId, structuredClone(SCORE));
  await db.insert('pay_checkouts', 'checkout_id', CHECKOUT.checkoutId, structuredClone(CHECKOUT));
  const p = createPaymentsPrevention({ getDb: () => db, getRegistry: () => shadow, getControls: () => ({ isKillSwitchOn: () => false }), config: ACTIONS_V1, log: () => {} });
  await p.onCheckout({ checkout: CHECKOUT, score: SCORE, raw: null });
  return { db, p };
}
const data = (db, t, id) => { const r = db.tables.get(t)?.get(id); return r ? (typeof r.data === 'string' ? JSON.parse(r.data) : r.data) : null; };
const actions = (db) => [...(db.tables.get('pay_actions')?.values() || [])].map(x => (typeof x.data === 'string' ? JSON.parse(x.data) : x.data));

describe('agent result storage and pass 2', () => {
  it('BLOCK on grey: agent block stored (versioned), deterministic fields untouched, pass 2 adds the review would-have row', async () => {
    const { db, p } = await world();
    const agent = await p.onReviewSettled('CHK-AG-000001', { status: 'done', verdict: 'BLOCK' });
    expect(agent).toMatchObject({ version: 'pay-grey-review-v1', agentId: 'PAYMENT_RISK', status: 'done', verdict: 'BLOCK', reason: null, band: 'high', raised: true });
    const stored = data(db, 'pay_scores', 'CHK-AG-000001');
    const { agent: _a, ...rest } = stored;
    expect(rest).toEqual(SCORE);                                           // value, band, factors, versions unchanged
    expect(actions(db).map(a => [a.policyId, a.basis, a.band, a.deterministicBand]).sort()).toEqual([['TS-PAY-3DS', 'deterministic', 'grey', 'grey'], ['TS-PAY-REVIEW', 'agent_raise', 'high', 'grey']]);
    expect(db.tables.has('risk_events')).toBe(false);
    expect(p.status()).toMatchObject({ agentStored: 1, agentRaised: 1 });
  });
  it.each([
    [{ status: 'done', verdict: 'CHALLENGE' }, { verdict: 'CHALLENGE', band: 'grey', raised: false, status: 'done' }],
    [{ status: 'done', verdict: 'APPROVE' }, { verdict: 'APPROVE', band: 'grey', raised: false }],
    [{ status: 'done', verdict: null }, { verdict: null, band: 'grey', raised: false }],
    [{ status: 'skipped', reason: 'budget_exhausted' }, { status: 'skipped', reason: 'budget_exhausted', band: 'grey', raised: false }],
    [{ status: 'skipped', reason: 'Free text with CHK-AG-000001' }, { status: 'skipped', reason: 'reason_invalid', raised: false }],
    [{ status: 'skipped', verdict: 'BLOCK', reason: 'timeout' }, { status: 'skipped', verdict: null, band: 'grey', raised: false }]
  ])('%o never raises; the deterministic score stands', async (review, expected) => {
    const { db, p } = await world();
    expect(await p.onReviewSettled('CHK-AG-000001', review)).toMatchObject(expected);
    expect(actions(db).map(a => a.policyId)).toEqual(['TS-PAY-3DS']);
    expect(data(db, 'pay_scores', 'CHK-AG-000001')).toMatchObject({ value: 45, band: 'grey' });
  });
  it('a high or critical deterministic score is never changed by any verdict (raise-only; never critical)', async () => {
    const { db, p } = await world();
    await db.insert('pay_scores', 'checkout_id', 'CHK-AG-000001', { ...SCORE, value: 90, band: 'critical' });
    expect(await p.onReviewSettled('CHK-AG-000001', { status: 'done', verdict: 'BLOCK' })).toMatchObject({ band: 'critical', raised: false });
  });
  it('a missing score or a failing store is counted, never thrown', async () => {
    const { p } = await world();
    expect(await p.onReviewSettled('CHK-NONE-000001', { status: 'done', verdict: 'BLOCK' })).toBeNull();
    p.scores = { get: async () => { throw Object.assign(new Error('x'), { code: 'EDB' }); } };
    expect(await p.onReviewSettled('CHK-AG-000001', { status: 'done', verdict: 'BLOCK' })).toBeNull();
    expect(p.status().agentFailed).toBe(1);
  });
});
```

- [ ] **Step 3: Run both to verify they fail**

Run: `npx vitest run backend/services/payments/__tests__/review.test.js backend/services/payments/__tests__/prevention-agent.test.js`
Expected: FAIL — `Cannot find module '../review.js'`; `onReviewSettled` returns `null`.

- [ ] **Step 4: Implement**

`backend/services/payments/constants.js` — append:

```js
/** The grey-zone agent's stored result version and the agent it wraps (plan P2 ruling 14). */
export const AGENT_REVIEW_VERSION = 'pay-grey-review-v1';
export const REVIEW_AGENT_ID = 'PAYMENT_RISK';
```

`backend/services/payments/stores.js` — add to `ScoreStore` (after `put`, line 44):

```js
  /** Plan P2 ruling 14: adds ONE key (`agent`) to the stored score; value, band, factors and versions are never touched. */
  async setAgent(checkoutId, agent) {
    const cur = await this.get(checkoutId);
    if (!cur) return null;
    const row = { ...cur, agent };
    await this.put(row);
    return row;
  }
```

`backend/services/payments/review.js`:

```js
// backend/services/payments/review.js
/**
 * Grey-zone agent review for payments (spec §6; plan P2 rulings 12-16; R3). Off by default: enabled only when
 * PAYMENTS_AGENT_REVIEW is exactly 'true'. Grey checkouts are reviewed asynchronously (ingestion never waits) by the
 * adapter around payment-risk-agent, inside the core private scope and with the review context (features, reasons, coarse
 * context; no identity value). Hard caps: per simulator run (PAYMENTS_REVIEW_MAX_PER_RUN, default 10), per process and
 * rolling hour (PAYMENTS_REVIEW_MAX_PER_HOUR, default 10) and per day in dollars (own SafetyBudget partition
 * safety:spend:payments_review, PAYMENTS_REVIEW_DAILY_BUDGET_USD default $0.25, at most $2), charged with a $0.02 reserve
 * per started review and reconciled against the cost tracker's PAYMENT_RISK delta (the ATO-2 mechanism,
 * services/ato/review.js:119-157); own rate limiter (PAYMENTS_REVIEW_CALLS_PER_MINUTE, default 6); queue 25; timeout 60 s;
 * concurrency 1 (also across a timeout). A budget, rate, agent or context skip refunds the run and hourly slots. Settled
 * results are code-only: { status: 'done', verdict } or { status: 'skipped', reason }.
 */
import { SafetyBudget } from '../../agents/core/safety/budget.js';
import { SafetyRateLimiter } from '../../agents/core/safety/llm-rate-limiter.js';
import { getRedisClient, isRedisAvailable } from '../../shared/common/redis-client.js';
import { runPrivate } from '../../agents/core/private-scope.js';
import { AGENT_VERDICTS } from '../../agents/core/payment-risk/actions.js';
import { errorCode, REVIEW_AGENT_ID } from './constants.js';
import { CheckoutStore, ScoreStore } from './stores.js';
import { buildReviewContext, reviewInput, runWithReview } from './agent/review-context.js';

export const REVIEW_BUDGET_PREFIX = 'safety:spend:payments_review';
export const REVIEW_DEFAULTS = Object.freeze({ maxPerHour: 10, maxPerRun: 10, queueMax: 25, timeoutMs: 60000, reserveUsd: 0.02, dailyBudgetUsd: 0.25, callsPerMinute: 6 });
export const REVIEW_LIMITS = Object.freeze({ maxPerHour: [0, 100], maxPerRun: [0, 100], dailyBudgetUsd: [0, 2], callsPerMinute: [1, 60] });
const HOUR = 3600000;
const round6 = (n) => Math.round(n * 1e6) / 1e6;

export function verdictOf(result) {
  const rec = result?.result?.recommendation || result?.result?.decision;
  const action = rec && typeof rec === 'object' ? rec.action : rec;
  return AGENT_VERDICTS.includes(action) ? action : null;
}

export class PaymentsGreyReviewer {
  constructor({ getAgent, buildContext, budget, limiter, costProbe = null, enabled = false, config = REVIEW_DEFAULTS, clock = Date.now, log = (m) => console.warn(m) }) {
    Object.assign(this, { getAgent, buildContext, budget, limiter, costProbe, enabled, config, clock, log });
    this.queue = [];
    this.inFlight = 0;
    this.current = null;
    this.hourly = [];
    this.perRun = new Map();
    this.stopped = false;
    this.stats = { queuedTotal: 0, done: 0, skipped: 0, skippedBy: {}, reservedUsd: 0, chargedUsd: 0 };
  }

  _settle(cb, review) {
    try { const r = cb(review); if (r && typeof r.then === 'function') r.then(undefined, () => {}); } catch { /* the prevention path counts its own failures */ }
  }
  _skip(cb, reason, statKey = reason) {
    this.stats.skipped++;
    const k = String(statKey).slice(0, 80);
    this.stats.skippedBy[k] = (this.stats.skippedBy[k] || 0) + 1;
    this._settle(cb, { status: 'skipped', reason });
  }
  /** Gives back the run and hourly slots this job took at enqueue (no review happened). */
  _refund(item) {
    const i = this.hourly.indexOf(item.at);
    if (i >= 0) this.hourly.splice(i, 1);
    const n = this.perRun.get(item.runKey) || 0;
    if (n <= 1) this.perRun.delete(item.runKey); else this.perRun.set(item.runKey, n - 1);
  }

  enqueue(job, onSettled) {
    if (!this.enabled) return this._skip(onSettled, 'disabled_by_env');
    if (this.stopped) return this._skip(onSettled, 'stopped');
    const now = this.clock();
    const runKey = typeof job?.runId === 'string' ? job.runId : 'none';
    if ((this.perRun.get(runKey) || 0) >= this.config.maxPerRun) return this._skip(onSettled, 'run_cap');
    this.hourly = this.hourly.filter(t => now - t < HOUR);
    if (this.hourly.length >= this.config.maxPerHour) return this._skip(onSettled, 'hourly_cap');
    if (this.queue.length >= this.config.queueMax) return this._skip(onSettled, 'queue_full');
    this.perRun.set(runKey, (this.perRun.get(runKey) || 0) + 1);
    this.hourly.push(now);
    this.queue.push({ job, cb: onSettled, at: now, runKey });
    this.stats.queuedTotal++;
    this._pump();
  }

  _pump() {
    if (this.inFlight > 0 || !this.queue.length || this.stopped) return;
    const item = this.queue.shift();
    this.inFlight++;
    this.current = this._run(item).finally(() => { this.inFlight--; this.current = null; this._pump(); });
  }

  async _run(item) {
    let agent = null;
    try { agent = await this.getAgent?.(); } catch { agent = null; }
    if (!agent || typeof agent.review !== 'function') { this._refund(item); return this._skip(item.cb, 'agent_unavailable'); }
    let ctx = null;
    try { ctx = await this.buildContext(item.job); } catch (err) { this._refund(item); return this._skip(item.cb, 'context_unavailable', `context_unavailable:${errorCode(err)}`); }
    if (!ctx) { this._refund(item); return this._skip(item.cb, 'context_unavailable'); }
    let canSpend = false;
    try { canSpend = await this.budget.canSpend(this.config.reserveUsd); } catch { canSpend = false; }
    if (!canSpend) { this._refund(item); return this._skip(item.cb, 'budget_exhausted'); }
    if (!this.limiter.tryAcquire()) { this._refund(item); return this._skip(item.cb, 'rate_limited'); }
    const before = await this._probeCost();
    try { await this.budget.record(this.config.reserveUsd); this.stats.reservedUsd = round6(this.stats.reservedUsd + this.config.reserveUsd); } catch { /* best effort */ }
    try { await this._review(item, agent, ctx); } finally { await this._reconcile(before); }
  }

  async _probeCost() {
    if (typeof this.costProbe !== 'function') return null;
    try { const v = Number(await this.costProbe()); return Number.isFinite(v) && v >= 0 ? v : null; } catch { return null; }
  }

  /** Actual cost = the tracker delta across the review (else the reserve), never less than the reserve; the excess is charged. */
  async _reconcile(before) {
    const after = before === null ? null : await this._probeCost();
    const actual = before !== null && after !== null && after >= before ? after - before : this.config.reserveUsd;
    const extra = round6(Math.max(0, actual - this.config.reserveUsd));
    this.stats.chargedUsd = round6(this.stats.chargedUsd + this.config.reserveUsd + extra);
    if (extra > 0) { try { await this.budget.record(extra); } catch { /* best effort */ } }
  }

  async _review({ cb }, agent, ctx) {
    let timer;
    const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve('timeout'), this.config.timeoutMs); timer.unref?.(); });
    try {
      const call = Promise.resolve().then(() => runPrivate(() => runWithReview(ctx, () => agent.review(reviewInput(ctx)))));
      const res = await Promise.race([call, timeout]);
      if (res === 'timeout') {
        this._skip(cb, 'timeout');
        let grace;
        await Promise.race([call.then(() => {}, () => {}), new Promise(r => { grace = setTimeout(r, this.config.timeoutMs); grace.unref?.(); })]);
        clearTimeout(grace);
        return;
      }
      this.stats.done++;
      this._settle(cb, { status: 'done', verdict: verdictOf(res) });
    } catch (err) {
      this.log(`[payments] grey-zone review failed for ${ctx.checkoutId}: ${errorCode(err)}`);
      this._skip(cb, 'agent_error', `agent_error:${errorCode(err)}`);
    } finally {
      clearTimeout(timer);
    }
  }

  async stop({ timeoutMs = 5000 } = {}) {
    this.stopped = true;
    for (const item of this.queue.splice(0)) this._skip(item.cb, 'stopped');
    if (this.current) {
      let t;
      await Promise.race([this.current, new Promise(r => { t = setTimeout(r, timeoutMs); t.unref?.(); })]);
      clearTimeout(t);
    }
  }

  status() {
    const now = this.clock();
    return {
      enabled: this.enabled, queued: this.queue.length, inFlight: this.inFlight, done: this.stats.done, skipped: this.stats.skipped,
      skippedBy: { ...this.stats.skippedBy }, reservedUsd: this.stats.reservedUsd, chargedUsd: this.stats.chargedUsd,
      hourlyUsed: this.hourly.filter(t => now - t < HOUR).length, runsTracked: this.perRun.size,
      caps: { maxPerRun: this.config.maxPerRun, maxPerHour: this.config.maxPerHour, dailyBudgetUsd: this.config.dailyBudgetUsd, reserveUsd: this.config.reserveUsd }
    };
  }
}

const bounded = (v, dflt, [min, max]) => { const n = Number(v); return v !== undefined && v !== '' && Number.isFinite(n) && n >= min && n <= max ? n : dflt; };

/** The reviewing agent's cumulative cost in the shared cost tracker (its LLM calls are recorded under its agent id). */
export const trackerCostProbe = (agentId = REVIEW_AGENT_ID) => async () => (await import('../../agents/core/cost-tracker.js')).getCostTracker().getAgentCost(agentId)?.totalCostUsd ?? 0;

export function createPaymentsReviewer({ env = process.env, getDb, getAgent = async () => (await import('./agent/grey-review-agent.js')).getPaymentsGreyReviewAgent(), log = (m) => console.warn(m), clock = Date.now, redisProvider = () => (isRedisAvailable() ? getRedisClient() : null), costProbe = trackerCostProbe() } = {}) {
  const config = {
    ...REVIEW_DEFAULTS,
    maxPerRun: bounded(env.PAYMENTS_REVIEW_MAX_PER_RUN, REVIEW_DEFAULTS.maxPerRun, REVIEW_LIMITS.maxPerRun),
    maxPerHour: bounded(env.PAYMENTS_REVIEW_MAX_PER_HOUR, REVIEW_DEFAULTS.maxPerHour, REVIEW_LIMITS.maxPerHour),
    dailyBudgetUsd: bounded(env.PAYMENTS_REVIEW_DAILY_BUDGET_USD, REVIEW_DEFAULTS.dailyBudgetUsd, REVIEW_LIMITS.dailyBudgetUsd),
    callsPerMinute: bounded(env.PAYMENTS_REVIEW_CALLS_PER_MINUTE, REVIEW_DEFAULTS.callsPerMinute, REVIEW_LIMITS.callsPerMinute)
  };
  const budget = new SafetyBudget({ dailyCapUsd: config.dailyBudgetUsd, redisProvider, keyPrefix: REVIEW_BUDGET_PREFIX, defaultCapUsd: REVIEW_DEFAULTS.dailyBudgetUsd });
  const limiter = new SafetyRateLimiter({ perMinute: config.callsPerMinute });
  const checkouts = new CheckoutStore({ getDb });
  const scores = new ScoreStore({ getDb });
  return new PaymentsGreyReviewer({
    getAgent, budget, limiter, costProbe, config, clock, log, enabled: env.PAYMENTS_AGENT_REVIEW === 'true',
    buildContext: (job) => buildReviewContext({ checkouts, scores, checkoutId: job.checkoutId, raw: job.raw })
  });
}
```

`backend/services/payments/prevention.js` — imports `AGENT_VERDICTS`, `agentBand` from core `actions.js` and `AGENT_REVIEW_VERSION`, `REVIEW_AGENT_ID` from `./constants.js`; replace the Task 5 stub:

```js
const REASON_RE = /^[a-z0-9_]{1,64}$/;

  /** Plan P2 rulings 14, 16: stores the agent result beside the deterministic score; only BLOCK on a grey checkout raises
   *  (to high) and runs pass 2 (band rules only; one row per policy). Skips and failures change nothing else. Never throws. */
  async onReviewSettled(checkoutId, review) {
    try {
      const score = await this.scores.get(checkoutId);
      if (!score) return null;
      const done = review?.status === 'done';
      const verdict = done && AGENT_VERDICTS.includes(review.verdict) ? review.verdict : null;
      const reason = review?.reason == null ? null : (typeof review.reason === 'string' && REASON_RE.test(review.reason) ? review.reason : 'reason_invalid');
      const band = agentBand({ verdict, band: score.band });
      const agent = { version: AGENT_REVIEW_VERSION, agentId: REVIEW_AGENT_ID, status: done ? 'done' : 'skipped', verdict, reason, band, raised: band !== score.band, reviewedAt: new Date(this.clock()).toISOString() };
      await this.scores.setAgent(checkoutId, agent);
      this.stats.agentStored++;
      if (agent.raised) {
        this.stats.agentRaised++;
        const checkout = await this.checkouts.get(checkoutId);
        if (checkout?.eventId) {
          await this.executor.decide({ checkout, score, band, basis: 'agent_raise', raw: null });
          const latest = await this.checkouts.get(checkoutId);   // the issuer may have merged meanwhile
          if (latest?.issuer) await this.executor.settleLiability(latest);
        }
      }
      return agent;
    } catch (err) {
      this.stats.agentFailed++;
      this.log(`[payments] agent result failed for ${checkoutId}: ${errorCode(err)}`);
      return null;
    }
  }
```

`.env.example` — after the `PAYMENTS_PREVENTION` block:

```
# Grey-zone agent review (paid, real LLM through payment-risk-agent; OFF unless exactly true). Raise-only (grey -> high),
# private scope, identity-free input. Hard caps: per simulator run, per hour, and a daily dollar budget (reserve $0.02 per
# review, reconciled against the cost tracker; Redis key safety:spend:payments_review).
PAYMENTS_AGENT_REVIEW=false
PAYMENTS_REVIEW_DAILY_BUDGET_USD=0.25
PAYMENTS_REVIEW_MAX_PER_HOUR=10
PAYMENTS_REVIEW_MAX_PER_RUN=10
PAYMENTS_REVIEW_CALLS_PER_MINUTE=6
```

- [ ] **Step 5: Run the tests to verify they pass**

Run: `npx vitest run backend/services/payments`
Expected: PASS.

- [ ] **Step 6: Run the full unit command and commit**

```bash
git add backend/services/payments/review.js backend/services/payments/constants.js backend/services/payments/stores.js backend/services/payments/prevention.js .env.example backend/services/payments/__tests__/review.test.js backend/services/payments/__tests__/prevention-agent.test.js backend/services/payments/__tests__/label-wall.test.js
git commit -m "feat(payments): capped grey-zone reviewer (off by default), agent score beside the deterministic score, raise-only pass 2

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---
### Task 8: Offline prevention evaluation — replay with the real pipeline on a private registry, outcome model, metrics per policy and per pattern, CLI ($0)

**Files:**
- Modify: `backend/services/payments/simulator/issuer.js:10-11` (add `export` to `OWNER_3DS` and `IMPOSTOR_3DS`; nothing else), `backend/evaluation/payments/seeds.js` (two constants), `backend/evaluation/payments/replay.js:18-24` (optional `prevention` factory; `preventionTimeoutMs` raised for determinism), `package.json` (script `payments:evaluate-prevention`)
- Create: `backend/evaluation/payments/prevention-eval.js`, `backend/evaluation/payments/prevention-metrics.js`, `backend/evaluation/payments/prevention-eval-cli.js`, `backend/evaluation/payments/config/pay-prevention-v1.json`
- Test: `backend/evaluation/payments/__tests__/prevention-metrics.test.js`, `backend/evaluation/payments/__tests__/prevention-eval.test.js` (create)

**Interfaces:**
- Consumes: `planFor(seed, opts)` (`evaluation/payments/datasets.js:14-19`), `replayPaymentsPlan` (`replay.js:18`), `createPaymentsPrevention` (Task 5), `PAYMENTS_POLICIES` (Task 2), `ACTIONS_CONFIG` / `loadActionsConfig` / `actionsUrl` (Task 3), `PolicyRegistry` (`policy-registry.js`), `createRng` (`services/ato/simulator/rng.js:7`), `queryAllByRun` (`fields.js:33`), `preventionStateOf`, `liabilityOf` (Task 3), `PATTERNS` (`simulator/plan.js:20`), `parseFlags` (`evaluation/safety/classifier/cli-args.js:7`).
- Produces:
  - `PAY_PREVENTION_SELECTION_SEEDS` (= `PAY_CALIBRATION_SEEDS`, 1101–1106), `PAY_PREVENTION_HELD_OUT_SEEDS` (1501–1506).
  - `POSTURES = ['as_configured', 'enforced']`, `privateRegistry(posture) → PolicyRegistry`, `holderOf(pattern)`, `outcomeRow({ checkout, actions, pattern, seed }) → row`, `runEpisode({ seed, posture, config, dataset }) → { seed, runId, rows, skipped }`, `runPosture({ seeds, posture, config, dataset }) → { metrics, perSeed, skipped }`.
  - Outcome row: `{ checkoutId, pattern, amount, issuerApproved, fired: [{ policyId, outcome }], state, challenge, challengeSimulated, challengeRequired, netNewChallenge, review, stopped, stoppedBy, authorized, carrier }`.
  - `preventionMetrics(rows) → { checkouts, benign, fraud, reviewLoad, byPolicy, byPattern }` (definitions below; USD 2 dp, rates 4 dp).
  - CLI `npm run payments:evaluate-prevention -- [--posture both|as_configured|enforced] [--actions pay-actions-v1]` (selection seeds only in this task; Task 9 adds `--select`, `--write`, `--held-out`).

Metric definitions (fixed here, used unchanged by Task 9):
- *fired*: a policy matched the checkout (any outcome). *stopped*: enforced only — the final executed state is `declined` or `held`, or a required challenge failed or was abandoned. *blocked*: a fraud checkout that was stopped **and** that the issuer approved (money that would otherwise have moved).
- `benign.challenges` / `challengesPer1000` (3DS fired on benign), `netNewChallenges` (the issuer had not challenged), `challengeFailures` / `challengeFailureUsd` (benign challenge failed or abandoned, enforced), `falseDeclines` / `falseDeclinesPer1000` / `falseDeclineUsd` (benign declined or held, enforced), `reviews` / `reviewsPer1000` (REVIEW fired and not stopped), `wouldHaveStops` / `wouldHaveStopUsd` (DECLINE or VELOCITY-HOLD fired; both postures).
- `fraud.usd`, `fraud.blockedCount` / `blockedUsd`, `fraud.reviewUsd` (fraud routed to review, issuer-approved, not stopped), `fraud.authorizedUsdByCarrier.{issuer,merchant}` and counts (fraud left authorised: `issuer` when a challenge passed or the stored result shifted liability), `fraud.wouldHaveStopUsd`.
- `reviewLoad = { total, per1000Checkouts, benignShare }`.
- `byPolicy[policyId] = { firedBenign, firedFraud, fraudBlockedCount, fraudBlockedUsd, falseDeclines, falseDeclineUsd, wouldHaveFraudUsd }` (a stop is attributed to the policy of the strongest executed state; a failed challenge to `TS-PAY-3DS`).
- `byPattern[pattern] = { n, usd, blockedCount, blockedUsd, reviewUsd, authorizedUsdByCarrier, wouldHaveStopUsd, firedByPolicy }`.

- [ ] **Step 1: Write the failing metrics test** `backend/evaluation/payments/__tests__/prevention-metrics.test.js`

```js
// Plan P2 ruling 17: hand-built rows pin every metric definition (money in cents-exact USD; attribution; carriers).
import { describe, it, expect } from 'vitest';
import { preventionMetrics } from '../prevention-metrics.js';
import { outcomeRow, holderOf } from '../prevention-eval.js';

const act = (policyId, action, outcome, preventionState = null) => ({ policyId, action, outcome, preventionState });
const approved = (threeDS = 'not_attempted', liabilityShift = false) => ({ decision: 'approved', threeDS, liabilityShift });
const C = (id, amount, issuer) => ({ checkoutId: id, amount, issuer });

describe('outcomeRow', () => {
  it('declined and held stop; an executed 3DS on an unchallenged checkout is answered by the simulator model (seeded per checkout)', () => {
    const d = outcomeRow({ checkout: C('CHK-1', 100, approved()), actions: [act('TS-PAY-DECLINE', 'decline', 'executed', 'declined')], pattern: 'stolen_card', seed: 1 });
    expect(d).toMatchObject({ state: 'declined', stopped: true, stoppedBy: 'TS-PAY-DECLINE', authorized: false, carrier: 'none' });
    const c1 = outcomeRow({ checkout: C('CHK-2', 50, approved()), actions: [act('TS-PAY-3DS', 'require_3ds', 'executed', 'challenge_required')], pattern: 'stolen_card', seed: 1 });
    const c2 = outcomeRow({ checkout: C('CHK-2', 50, approved()), actions: [act('TS-PAY-3DS', 'require_3ds', 'executed', 'challenge_required')], pattern: 'stolen_card', seed: 1 });
    expect(c1.challenge).toBe(c2.challenge);
    expect(c1.challengeSimulated).toBe(true);
    expect(['frictionless', 'challenge_passed', 'abandoned', 'challenge_failed']).toContain(c1.challenge);
    expect(c1.stopped).toBe(['abandoned', 'challenge_failed'].includes(c1.challenge));
  });
  it('an attempted 3-D Secure outcome stands; a passed challenge shifts the carrier to the issuer; shadow rows never stop', () => {
    const passed = outcomeRow({ checkout: C('CHK-3', 70, approved('challenge_passed', true)), actions: [act('TS-PAY-3DS', 'require_3ds', 'executed', 'challenge_required')], pattern: null, seed: 1 });
    expect(passed).toMatchObject({ challenge: 'challenge_passed', challengeSimulated: false, stopped: false, authorized: true, carrier: 'issuer', netNewChallenge: false });
    const shadow = outcomeRow({ checkout: C('CHK-4', 70, approved()), actions: [act('TS-PAY-DECLINE', 'decline', 'would_have')], pattern: 'card_testing', seed: 1 });
    expect(shadow).toMatchObject({ state: null, stopped: false, authorized: true, carrier: 'merchant', challenge: null });
    expect(holderOf(null)).toBe('owner');
    expect(holderOf('friendly_fraud')).toBe('owner');
    expect(holderOf('reshipping_ring')).toBe('impostor');
  });
});

describe('preventionMetrics', () => {
  const rows = [
    outcomeRow({ checkout: C('B1', 20, approved()), actions: [act('TS-PAY-3DS', 'require_3ds', 'executed', 'challenge_required')], pattern: null, seed: 9 }),
    outcomeRow({ checkout: C('B2', 30.5, approved()), actions: [act('TS-PAY-VELOCITY-HOLD', 'velocity_hold', 'executed', 'held')], pattern: null, seed: 9 }),
    outcomeRow({ checkout: C('B3', 40, approved()), actions: [act('TS-PAY-REVIEW', 'manual_review', 'executed', 'review_required')], pattern: null, seed: 9 }),
    outcomeRow({ checkout: C('B4', 10, approved()), actions: [], pattern: null, seed: 9 }),
    outcomeRow({ checkout: C('F1', 500, approved()), actions: [act('TS-PAY-DECLINE', 'decline', 'executed', 'declined')], pattern: 'stolen_card', seed: 9 }),
    outcomeRow({ checkout: C('F2', 300, { decision: 'declined', threeDS: 'not_attempted', liabilityShift: false }), actions: [act('TS-PAY-DECLINE', 'decline', 'executed', 'declined')], pattern: 'card_testing', seed: 9 }),
    outcomeRow({ checkout: C('F3', 200, approved()), actions: [act('TS-PAY-REVIEW', 'manual_review', 'executed', 'review_required')], pattern: 'stolen_card', seed: 9 }),
    outcomeRow({ checkout: C('F4', 100, approved('frictionless', true)), actions: [], pattern: 'reshipping_ring', seed: 9 })
  ];
  const m = preventionMetrics(rows);
  it('benign friction', () => {
    expect(m.benign).toMatchObject({ n: 4, challenges: 1, challengesPer1000: 250, falseDeclines: 1, falseDeclinesPer1000: 250, falseDeclineUsd: 30.5, reviews: 1, reviewsPer1000: 250, wouldHaveStops: 1, wouldHaveStopUsd: 30.5 });
  });
  it('fraud blocked counts only issuer-approved stops; review and carriers as defined', () => {
    expect(m.fraud).toMatchObject({ n: 4, usd: 1100, blockedCount: 1, blockedUsd: 500, reviewUsd: 200, authorizedUsdByCarrier: { issuer: 100, merchant: 200 } });
    expect(m.byPolicy['TS-PAY-DECLINE']).toMatchObject({ firedFraud: 2, fraudBlockedCount: 1, fraudBlockedUsd: 500, falseDeclines: 0 });
    expect(m.byPolicy['TS-PAY-VELOCITY-HOLD']).toMatchObject({ firedBenign: 1, falseDeclines: 1, falseDeclineUsd: 30.5 });
    expect(m.byPattern.stolen_card).toMatchObject({ n: 2, usd: 700, blockedUsd: 500, reviewUsd: 200 });
    expect(m.byPattern.friendly_fraud).toMatchObject({ n: 0, usd: 0 });
    expect(m.reviewLoad).toMatchObject({ total: 2, per1000Checkouts: 250, benignShare: 0.5 });
  });
});
```

- [ ] **Step 2: Write the failing episode test** `backend/evaluation/payments/__tests__/prevention-eval.test.js`

```js
// Plan P2 rulings 17-18 (R4): the real ingestion + prevention on a private in-memory registry; enforced = every TS-PAY policy
// at block, as_configured = the pack's own modes (shadow). Deterministic; never touches Postgres, Kafka or an LLM.
import { describe, it, expect } from 'vitest';
import { runEpisode, privateRegistry, POSTURES } from '../prevention-eval.js';
import { PAY_PREVENTION_HELD_OUT_SEEDS, PAY_PREVENTION_SELECTION_SEEDS, PAY_CALIBRATION_SEEDS, PAY_REFERENCE_SEEDS, PAY_SPENT_HELD_OUT_SEEDS, PAY_HELD_OUT_SEEDS, PAY_HELD_OUT_SETS } from '../seeds.js';
import { ACTIONS_V1 } from '../../../services/payments/__tests__/helpers/actions-v1.js';
import { OWNER_3DS, IMPOSTOR_3DS } from '../../../services/payments/simulator/issuer.js';

const SMALL = { buyers: 60, merchants: 6, minutes: 30, historyDays: 3 };

describe('seeds (ruling 18)', () => {
  it('prevention held-out 1501-1506 are fresh and disjoint; selection uses the calibration seeds; P1 sets unchanged', () => {
    expect([...PAY_PREVENTION_HELD_OUT_SEEDS]).toEqual([1501, 1502, 1503, 1504, 1505, 1506]);
    expect(PAY_PREVENTION_SELECTION_SEEDS).toBe(PAY_CALIBRATION_SEEDS);
    const others = new Set([...PAY_CALIBRATION_SEEDS, ...PAY_REFERENCE_SEEDS, ...PAY_SPENT_HELD_OUT_SEEDS, ...PAY_HELD_OUT_SEEDS]);
    for (const s of PAY_PREVENTION_HELD_OUT_SEEDS) expect(others.has(s)).toBe(false);
    expect(Object.keys(PAY_HELD_OUT_SETS)).toEqual(['pay-calibration-v1', 'pay-calibration-v2']);
  });
  it('the simulator 3-D Secure tables are exported unchanged', () => {
    expect(OWNER_3DS).toEqual([['frictionless', 70], ['challenge_passed', 25], ['abandoned', 4], ['challenge_failed', 1]]);
    expect(IMPOSTOR_3DS).toEqual([['frictionless', 15], ['challenge_passed', 5], ['abandoned', 35], ['challenge_failed', 45]]);
  });
});

describe('runEpisode', () => {
  it('private registry: enforced = all four at block; as_configured = shadow; nothing else is registered', async () => {
    expect(POSTURES).toEqual(['as_configured', 'enforced']);
    const e = await privateRegistry('enforced');
    expect(e.list().map(p => [p.policyId, p.mode])).toEqual([['TS-PAY-3DS', 'block'], ['TS-PAY-DECLINE', 'block'], ['TS-PAY-VELOCITY-HOLD', 'block'], ['TS-PAY-REVIEW', 'block']]);
    expect((await privateRegistry('as_configured')).list().every(p => p.mode === 'shadow')).toBe(true);
    await expect(privateRegistry('block')).rejects.toThrow(/posture/);
  });
  it('as_configured writes would-have rows only and stops nothing; enforced executes; both are deterministic', async () => {
    const shadow = await runEpisode({ seed: 1104, posture: 'as_configured', config: ACTIONS_V1, dataset: SMALL });
    expect(shadow.rows.length).toBeGreaterThan(50);
    expect(shadow.rows.some(r => r.fired.length > 0)).toBe(true);                                    // non-vacuous
    expect(shadow.rows.every(r => r.fired.every(f => f.outcome === 'would_have') && !r.stopped && r.challenge === null)).toBe(true);
    const a = await runEpisode({ seed: 1104, posture: 'enforced', config: ACTIONS_V1, dataset: SMALL });
    const b = await runEpisode({ seed: 1104, posture: 'enforced', config: ACTIONS_V1, dataset: SMALL });
    expect(a.rows).toEqual(b.rows);
    expect(a.rows.some(r => r.fired.some(f => f.outcome === 'executed'))).toBe(true);
    expect(a.rows.some(r => r.stopped)).toBe(true);
    expect(a.rows.filter(r => r.pattern !== null).length).toBeGreaterThan(0);
  });
});
```

- [ ] **Step 3: Run both to verify they fail**

Run: `npx vitest run backend/evaluation/payments/__tests__/prevention-metrics.test.js backend/evaluation/payments/__tests__/prevention-eval.test.js`
Expected: FAIL — missing modules / exports.

- [ ] **Step 4: Implement**

`backend/services/payments/simulator/issuer.js` lines 10-11: prefix both constants with `export ` (no other change; the existing `issuer-sim.test.js` pins `issuerOutcome`).

`backend/evaluation/payments/seeds.js` — append:

```js
/** P2 prevention (plan P2 ruling 18): thresholds are chosen on the calibration seeds only. */
export const PAY_PREVENTION_SELECTION_SEEDS = PAY_CALIBRATION_SEEDS;
/** P2 prevention held-out: fresh (never evaluated before P2 Task 9); evaluated ONCE, the report is write-once. */
export const PAY_PREVENTION_HELD_OUT_SEEDS = range(1501, 1506);
```

`backend/evaluation/payments/replay.js` — signature `replayPaymentsPlan({ plan, secret, weights, atoRows = [], capture = null, clock = …, prevention = null })`; pass `preventionTimeoutMs: 600000` to `createPaymentsIngestion` (an offline replay waits for every decision, so results never depend on timing) and after creating the ingestion: `if (prevention) ingestion.setPrevention(prevention({ getDb }));`. Existing callers pass no `prevention` and behave as before.

`backend/evaluation/payments/prevention-eval.js`:

```js
// backend/evaluation/payments/prevention-eval.js
/**
 * Offline prevention evaluation (plan P2 rulings 17-18; R4). Evaluation-only (may read labels). Each seed's plan is replayed
 * through the REAL ingestion with the REAL prevention pipeline attached, on a private in-memory query db and a private
 * in-memory PolicyRegistry (enforced: every TS-PAY policy at block; as_configured: the pack's own modes) with private
 * kill-switch-off controls; no reviewer, no audit. A required 3-D Secure challenge on a checkout the issuer did not challenge
 * is answered with the issuer simulator's own response tables by holder, seeded per checkout; an attempted outcome stands.
 * Nothing touches Postgres, Kafka, Redis or an LLM. $0.
 */
import { PolicyRegistry } from '../../agents/core/safety/policy-registry.js';
import { queryAllByRun } from '../../agents/core/account-security/fields.js';
import { preventionStateOf, liabilityOf } from '../../agents/core/payment-risk/actions.js';
import { createRng } from '../../services/ato/simulator/rng.js';
import { PAYMENTS_POLICIES, PAYMENTS_POLICY_IDS as P } from '../../services/payments/policies/payments-pack.js';
import { createPaymentsPrevention } from '../../services/payments/prevention.js';
import { PAYMENTS_WEIGHTS } from '../../services/payments/scoring.js';
import { OWNER_3DS, IMPOSTOR_3DS } from '../../services/payments/simulator/issuer.js';
import { replayPaymentsPlan } from './replay.js';
import { planFor } from './datasets.js';
import { EVAL_SECRET } from './seeds.js';
import { preventionMetrics } from './prevention-metrics.js';

export const POSTURES = Object.freeze(['as_configured', 'enforced']);
export const PRIVATE_CONTROLS = Object.freeze({ isKillSwitchOn: () => false });
const FAILED = new Set(['challenge_failed', 'abandoned']);
const PASSED = new Set(['frictionless', 'challenge_passed']);
const STOP_STATES = new Set(['declined', 'held']);

function memoryPolicyStore() {
  const rows = new Map();
  return { loadAll: async () => [...rows.values()].map(r => structuredClone(r)), load: async (id) => (rows.has(id) ? structuredClone(rows.get(id)) : null), save: async (p) => { rows.set(p.policyId, structuredClone(p)); } };
}

export async function privateRegistry(posture) {
  if (!POSTURES.includes(posture)) throw new Error(`unknown posture ${posture}`);
  const reg = new PolicyRegistry({ store: memoryPolicyStore() });
  await reg.init();
  for (const def of PAYMENTS_POLICIES) await reg.register(posture === 'enforced' ? { ...def, mode: 'block' } : def);
  return reg;
}

/** Benign checkouts and friendly fraud are made by the card holder; every other pattern by an impostor. */
export const holderOf = (pattern) => (pattern === null || pattern === 'friendly_fraud' ? 'owner' : 'impostor');

export function outcomeRow({ checkout, actions, pattern, seed }) {
  const executed = actions.filter(a => a.outcome === 'executed');
  const state = preventionStateOf(executed);
  const issuer = checkout.issuer ?? null;
  const issuerApproved = issuer?.decision === 'approved';
  let challenge = null;
  let challengeSimulated = false;
  if (executed.some(a => a.action === 'require_3ds')) {
    const actual = typeof issuer?.threeDS === 'string' ? issuer.threeDS : null;
    if (actual && actual !== 'not_attempted') challenge = actual;
    else { challenge = createRng(`pay-3ds:${seed}:${checkout.checkoutId}`).weighted(holderOf(pattern) === 'owner' ? OWNER_3DS : IMPOSTOR_3DS); challengeSimulated = true; }
  }
  const stoppedByState = STOP_STATES.has(state);
  const stoppedByChallenge = !stoppedByState && FAILED.has(challenge);
  const stopped = stoppedByState || stoppedByChallenge;
  const authorized = issuerApproved && !stopped;
  const carrier = !authorized ? 'none' : PASSED.has(challenge) ? 'issuer' : liabilityOf(issuer).carrier;
  const fired3ds = actions.some(a => a.action === 'require_3ds');
  return {
    checkoutId: checkout.checkoutId, pattern, amount: Number.isFinite(checkout.amount) ? checkout.amount : 0, issuerApproved,
    fired: actions.map(a => ({ policyId: a.policyId, outcome: a.outcome })), state, challenge, challengeSimulated,
    challengeRequired: fired3ds, netNewChallenge: fired3ds && (!issuer || issuer.threeDS === 'not_attempted'),
    review: actions.some(a => a.action === 'manual_review') && !stopped, stopped,
    stoppedBy: stoppedByState ? (executed.find(a => a.preventionState === state)?.policyId ?? null) : stoppedByChallenge ? P.THREE_DS : null,
    authorized, carrier
  };
}

export async function runEpisode({ seed, posture, config, dataset = {} }) {
  const { plan, fixture } = planFor(seed, dataset);
  const registry = await privateRegistry(posture);
  const { getDb } = await replayPaymentsPlan({
    plan, secret: EVAL_SECRET, weights: PAYMENTS_WEIGHTS, atoRows: fixture.rows,
    prevention: ({ getDb: g }) => createPaymentsPrevention({ getDb: g, getRegistry: () => registry, getControls: () => PRIVATE_CONTROLS, getAudit: () => null, reviewer: null, config, log: () => {} })
  });
  const checkouts = (await queryAllByRun(getDb(), 'pay_checkouts', plan.runId)).filter(c => c.eventId);
  const byCheckout = new Map();
  for (const a of await queryAllByRun(getDb(), 'pay_actions', plan.runId)) { if (!byCheckout.has(a.checkoutId)) byCheckout.set(a.checkoutId, []); byCheckout.get(a.checkoutId).push(a); }
  const patternOf = new Map(plan.labels.flatMap(l => l.checkoutIds.map(id => [id, l.pattern])));
  const rows = checkouts.sort((x, y) => x.ts.localeCompare(y.ts) || x.checkoutId.localeCompare(y.checkoutId))
    .map(c => outcomeRow({ checkout: c, actions: (byCheckout.get(c.checkoutId) || []).sort((x, y) => x.policyId.localeCompare(y.policyId)), pattern: patternOf.get(c.checkoutId) ?? null, seed }));
  return { seed, runId: plan.runId, rows, skipped: plan.skipped };
}

export async function runPosture({ seeds, posture, config, dataset = {} }) {
  const perSeed = [];
  const all = [];
  for (const seed of seeds) {
    const ep = await runEpisode({ seed, posture, config, dataset });
    all.push(...ep.rows);
    perSeed.push({ seed, metrics: preventionMetrics(ep.rows), skipped: ep.skipped });
  }
  return { metrics: preventionMetrics(all), perSeed, skipped: perSeed.flatMap(p => p.skipped.map(x => `${p.seed}:${x.pattern}:${x.reason}`)) };
}
```

`backend/evaluation/payments/prevention-metrics.js`:

```js
// backend/evaluation/payments/prevention-metrics.js — the prevention metric definitions (plan P2 ruling 17), pure. Money is
// summed in integer cents and reported in USD with 2 decimals; rates with 4. "blocked" = a fraud checkout stopped by the
// platform that the issuer approved (money that would otherwise have moved).
import { PAYMENTS_POLICY_IDS as P } from '../../services/payments/policies/payments-pack.js';
import { PATTERNS } from '../../services/payments/simulator/plan.js';

const r4 = (x) => (x === null || !Number.isFinite(x) ? null : Math.round(x * 1e4) / 1e4);
const per1000 = (a, b) => (b ? r4((a / b) * 1000) : null);
const share = (a, b) => (b ? r4(a / b) : null);
const usd = (rows) => Math.round(rows.reduce((s, r) => s + Math.round(r.amount * 100), 0)) / 100;
const FAILED = new Set(['challenge_failed', 'abandoned']);
const fired = (r, policyId) => r.fired.some(f => f.policyId === policyId);
const STOP_POLICIES = [P.DECLINE, P.VELOCITY_HOLD];

function carriers(rows) {
  const out = { usd: { issuer: 0, merchant: 0 }, count: { issuer: 0, merchant: 0 } };
  for (const k of ['issuer', 'merchant']) { const xs = rows.filter(r => r.authorized && r.carrier === k); out.usd[k] = usd(xs); out.count[k] = xs.length; }
  return out;
}

export function preventionMetrics(rows) {
  const benign = rows.filter(r => r.pattern === null);
  const fraud = rows.filter(r => r.pattern !== null);
  const blocked = fraud.filter(r => r.stopped && r.issuerApproved);
  const falseDeclines = benign.filter(r => r.stopped && r.stoppedBy !== P.THREE_DS);
  const challengeFailures = benign.filter(r => FAILED.has(r.challenge));
  const reviews = rows.filter(r => r.review);
  const fc = carriers(fraud);
  const wouldStop = (r) => STOP_POLICIES.some(p => fired(r, p));
  const byPolicy = Object.fromEntries(Object.values(P).map(id => [id, {
    firedBenign: benign.filter(r => fired(r, id)).length, firedFraud: fraud.filter(r => fired(r, id)).length,
    fraudBlockedCount: blocked.filter(r => r.stoppedBy === id).length, fraudBlockedUsd: usd(blocked.filter(r => r.stoppedBy === id)),
    falseDeclines: falseDeclines.filter(r => r.stoppedBy === id).length, falseDeclineUsd: usd(falseDeclines.filter(r => r.stoppedBy === id)),
    wouldHaveFraudUsd: usd(fraud.filter(r => fired(r, id) && r.issuerApproved))
  }]));
  const byPattern = Object.fromEntries(PATTERNS.map(p => {
    const xs = fraud.filter(r => r.pattern === p);
    const b = xs.filter(r => r.stopped && r.issuerApproved);
    const c = carriers(xs);
    return [p, { n: xs.length, usd: usd(xs), blockedCount: b.length, blockedUsd: usd(b), reviewUsd: usd(xs.filter(r => r.review && r.issuerApproved)), authorizedUsdByCarrier: c.usd, wouldHaveStopUsd: usd(xs.filter(r => wouldStop(r) && r.issuerApproved)), firedByPolicy: Object.fromEntries(Object.values(P).map(id => [id, xs.filter(r => fired(r, id)).length])) }];
  }));
  return {
    checkouts: rows.length,
    benign: {
      n: benign.length, challenges: benign.filter(r => r.challengeRequired).length, challengesPer1000: per1000(benign.filter(r => r.challengeRequired).length, benign.length),
      netNewChallenges: benign.filter(r => r.netNewChallenge).length, netNewPer1000: per1000(benign.filter(r => r.netNewChallenge).length, benign.length),
      challengeFailures: challengeFailures.length, challengeFailureUsd: usd(challengeFailures),
      falseDeclines: falseDeclines.length, falseDeclinesPer1000: per1000(falseDeclines.length, benign.length), falseDeclineUsd: usd(falseDeclines),
      reviews: benign.filter(r => r.review).length, reviewsPer1000: per1000(benign.filter(r => r.review).length, benign.length),
      wouldHaveStops: benign.filter(wouldStop).length, wouldHaveStopUsd: usd(benign.filter(wouldStop))
    },
    fraud: {
      n: fraud.length, usd: usd(fraud), blockedCount: blocked.length, blockedUsd: usd(blocked),
      reviewUsd: usd(fraud.filter(r => r.review && r.issuerApproved)), authorizedUsdByCarrier: fc.usd, authorizedCountByCarrier: fc.count,
      wouldHaveStopUsd: usd(fraud.filter(r => wouldStop(r) && r.issuerApproved))
    },
    reviewLoad: { total: reviews.length, per1000Checkouts: per1000(reviews.length, rows.length), benignShare: share(reviews.filter(r => r.pattern === null).length, reviews.length) },
    byPolicy, byPattern
  };
}
```

`backend/evaluation/payments/config/pay-prevention-v1.json` (committed now, before any selection run; Task 9 reads it unchanged):

```json
{
  "version": "pay-prevention-v1",
  "note": "Declared before any selection run (plan P2 ruling 18). Selection on calibration seeds 1101-1106 only; held-out 1501-1506 evaluated once, never select.",
  "baseActions": "pay-actions-v1",
  "grid": { "threeDsMinAmount": [0, 25, 100], "binHoldRawGte": [10, 15, 20] },
  "objective": { "challengeCostUsd": 2, "reviewCostUsd": 5, "falseDeclineCost": "amount", "legitChallengeFailureCost": "amount" },
  "constraints": { "challengesPer1000LegitMax": 150, "falseDeclinesPer1000LegitMax": 5 },
  "limitations": [
    "Simulated data only: rates measure the simulator's own patterns, not real-world prevention.",
    "A required 3-D Secure challenge the issuer did not run is answered with the simulator's response tables by holder; real cardholder behaviour differs.",
    "Stops cannot exceed what the deterministic bands and velocity features detect: P1's held-out stolen_card (0.119) and reshipping_ring (0.205) high-or-above recall is the baseline, not a P2 target.",
    "Manual review outcomes are unknown: fraud routed to review is reported apart and is not counted as blocked.",
    "Friendly fraud is a genuine purchase by the card holder; prevention at checkout cannot stop it by construction."
  ]
}
```

`backend/evaluation/payments/prevention-eval-cli.js` (Task 8 version; Task 9 extends it):

```js
// backend/evaluation/payments/prevention-eval-cli.js
/**
 * npm run payments:evaluate-prevention -- [--posture both|as_configured|enforced] [--actions pay-actions-v1]
 * Free and offline. Task 8: evaluates the named actions file (default: the active one) on the SELECTION seeds (the calibration
 * seeds 1101-1106) and prints metrics (counts, USD, rates). Writes nothing. Exit 0 ok, 1 error.
 */
import { pathToFileURL } from 'url';
import { parseFlags } from '../safety/classifier/cli-args.js';
import { ACTIVE_ACTIONS_FILE, actionsUrl, loadActionsConfig } from '../../services/payments/actions-config.js';
import { runPosture, POSTURES } from './prevention-eval.js';
import { PAY_PREVENTION_SELECTION_SEEDS } from './seeds.js';

const ACTIONS_RE = /^pay-actions-[a-z0-9-]{1,40}$/;
export function loadNamedActions(name) {
  const file = name ? `${name}.json` : ACTIVE_ACTIONS_FILE;
  if (name && !ACTIONS_RE.test(name)) throw new Error('--actions must name a file in backend/services/payments/config (e.g. pay-actions-v1)');
  return loadActionsConfig(actionsUrl(file));
}
export const posturesOf = (v = 'both') => { if (v === 'both') return [...POSTURES]; if (!POSTURES.includes(v)) throw new Error('--posture must be both, as_configured or enforced'); return [v]; };

export async function main(argv = process.argv.slice(2), { out = console.log, err = console.error } = {}) {
  try {
    const parsed = parseFlags(argv, { posture: 'value', actions: 'value' });
    if (parsed.help) { out('Usage: npm run payments:evaluate-prevention -- [--posture both|as_configured|enforced] [--actions pay-actions-v1]'); return 0; }
    const config = loadNamedActions(parsed.values.actions);
    const result = { actions: config.version, seeds: [...PAY_PREVENTION_SELECTION_SEEDS], postures: {} };
    for (const posture of posturesOf(parsed.values.posture)) result.postures[posture] = await runPosture({ seeds: PAY_PREVENTION_SELECTION_SEEDS, posture, config });
    out(JSON.stringify(result, null, 2));
    return 0;
  } catch (e) {
    err(e.message);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().then((code) => process.exit(code));
```

`package.json` scripts: `"payments:evaluate-prevention": "node backend/evaluation/payments/prevention-eval-cli.js"` (after `payments:replay-run`).

- [ ] **Step 5: Run the tests and the CLI**

Run: `npx vitest run backend/evaluation/payments backend/services/payments/__tests__/issuer-sim.test.js` — Expected: PASS.
Run: `npm run payments:evaluate-prevention -- --posture enforced | head -60` — Expected (about 2 s): JSON with `metrics.benign`, `metrics.fraud`, `byPolicy` for the four TS-PAY ids. The plan-writer's dry run (ruling 18) gave, for v1 enforced pooled over 1101–1106: 4,042 checkouts, benign challenges 94.4413 per 1,000, false declines 19 (5.3885 per 1,000, $2,666.68), fraud blocked 90 checkouts / $7,999.39 of $80,591.94. A different result means the code differs from the plan: find out why before continuing. Record the numbers in the task report (calibration seeds only).

- [ ] **Step 6: Run the full unit command and commit**

```bash
git add backend/services/payments/simulator/issuer.js backend/evaluation/payments/seeds.js backend/evaluation/payments/replay.js backend/evaluation/payments/prevention-eval.js backend/evaluation/payments/prevention-metrics.js backend/evaluation/payments/prevention-eval-cli.js backend/evaluation/payments/config/pay-prevention-v1.json backend/evaluation/payments/__tests__/prevention-metrics.test.js backend/evaluation/payments/__tests__/prevention-eval.test.js package.json
git commit -m "feat(payments): offline prevention evaluation (real pipeline, private registry, liability and friction metrics)

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---
### Task 9: Threshold selection on calibration seeds only; held-out 1501–1506 evaluated once (write-once report)

**Files:**
- Create: `backend/evaluation/payments/prevention-select.js`
- Modify: `backend/evaluation/payments/prevention-eval-cli.js` (`--select`, `--write`, `--held-out`), `backend/services/payments/actions-config.js:12` (`ACTIVE_ACTIONS_FILE` only if a v2 is selected), `backend/services/payments/__tests__/actions-config.test.js` (the active-file pin follows the selection report)
- Generated by the CLI (committed): `backend/evaluation/payments/reports/prevention/pay-actions-selection.json`, `backend/evaluation/payments/reports/prevention/pay-prevention-held-out-1501-1506.json`, and `backend/services/payments/config/pay-actions-v2.json` only when the selection picks a candidate other than the prior
- Test: `backend/evaluation/payments/__tests__/prevention-select.test.js` (create)

**Interfaces:**
- Consumes: `runPosture` (Task 8), `pay-prevention-v1.json` (Task 8), `loadActionsConfig`, `actionsUrl`, `validateActionsConfig` (Task 3), the seeds (Task 8).
- Produces: `loadPreventionConfig(name)`, `candidateConfigs(base, grid) → [{ params: { threeDsMinAmount, binHoldRawGte }, config }]`, `objectiveOf(metrics, objective) → number`, `feasible(metrics, constraints) → { ok, failed }`, `choose(results, prior) → result`, `selectionReportPath`, `heldOutReportPath`, `assertHeldOutUnspent(path)`.

Rules the code enforces:
- `--select` evaluates every grid candidate (3DS minimum amount × BIN small-amount hold threshold; enforced posture) on `PAY_PREVENTION_SELECTION_SEEDS` only; the held-out seeds are not imported by the selection code path (test).
- `choose`: the feasible candidate with the highest objective; ties (within $0.01) go to the prior (`pay-actions-v1` parameters); if no candidate is feasible, the prior stays and the report says so.
- `--select --write`: writes the selection report (refuses to overwrite it) and, only when the choice differs from the prior, `pay-actions-v2.json` (version `pay-actions-v2`; refuses to overwrite). The implementer then switches `ACTIVE_ACTIONS_FILE` in a separate edit with the report's `chosen.file` pinned by `actions-config.test.js`.
- `--held-out`: evaluates the ACTIVE actions file (and `pay-actions-v1` when the active one differs) on `PAY_PREVENTION_HELD_OUT_SEEDS`, both postures, **once**: it refuses to run when the held-out report exists, writes it, and never changes any config or file other than that report.

- [ ] **Step 1: Write the failing test** `backend/evaluation/payments/__tests__/prevention-select.test.js`

```js
import { describe, it, expect } from 'vitest';
import { readFileSync, mkdtempSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { loadPreventionConfig, candidateConfigs, objectiveOf, feasible, choose } from '../prevention-select.js';
import { assertHeldOutUnspent } from '../prevention-eval-cli.js';
import { ACTIONS_V1 } from '../../../services/payments/__tests__/helpers/actions-v1.js';
import { validateActionsConfig } from '../../../agents/core/payment-risk/actions.js';
import { FEATURE_IDS } from '../../../agents/core/payment-risk/features.js';

const M = (over = {}) => ({ benign: { n: 1000, challenges: 100, challengesPer1000: 100, challengeFailures: 2, challengeFailureUsd: 40, falseDeclines: 1, falseDeclinesPer1000: 1, falseDeclineUsd: 25, reviews: 10, ...(over.benign || {}) }, fraud: { blockedUsd: 5000, ...(over.fraud || {}) } });

describe('prevention selection (ruling 18)', () => {
  it('the declared config loads; the grid has 9 valid candidates including the v1 prior', () => {
    const c = loadPreventionConfig('pay-prevention-v1');
    const cands = candidateConfigs(ACTIONS_V1, c.grid);
    expect(cands).toHaveLength(9);
    for (const k of cands) expect(() => validateActionsConfig(structuredClone(k.config), { featureIds: FEATURE_IDS })).not.toThrow();
    expect(cands.filter(k => k.params.threeDsMinAmount === 0 && k.params.binHoldRawGte === 10)).toHaveLength(1);
    const prior = cands.find(k => k.params.threeDsMinAmount === 0 && k.params.binHoldRawGte === 10);
    expect(prior.config.rules).toEqual(ACTIONS_V1.rules);
  });
  it('objective = blocked - false-decline USD - challenge-failure USD - $2 x challenges - $5 x reviews; constraints', () => {
    const obj = { challengeCostUsd: 2, reviewCostUsd: 5 };
    expect(objectiveOf(M(), obj)).toBe(5000 - 25 - 40 - 200 - 50);
    expect(feasible(M(), { challengesPer1000LegitMax: 150, falseDeclinesPer1000LegitMax: 5 })).toEqual({ ok: true, failed: [] });
    expect(feasible(M({ benign: { challengesPer1000: 151, falseDeclinesPer1000: 6 } }), { challengesPer1000LegitMax: 150, falseDeclinesPer1000LegitMax: 5 }).failed).toEqual(['challengesPer1000LegitMax', 'falseDeclinesPer1000LegitMax']);
  });
  it('choose: best feasible; ties go to the prior; none feasible keeps the prior', () => {
    const r = (a, b, objective, ok = true) => ({ params: { threeDsMinAmount: a, binHoldRawGte: b }, objective, feasible: { ok } });
    const prior = { threeDsMinAmount: 0, binHoldRawGte: 10 };
    expect(choose([r(0, 10, 100), r(25, 10, 150), r(100, 20, 999, false)], prior).params).toEqual({ threeDsMinAmount: 25, binHoldRawGte: 10 });
    expect(choose([r(0, 10, 100), r(25, 10, 100.005)], prior).params).toEqual(prior);
    expect(choose([r(0, 10, 1, false), r(25, 10, 2, false)], prior)).toMatchObject({ params: prior, noneFeasible: true });
  });
  it('the held-out report is write-once', () => {
    const d = mkdtempSync(path.join(tmpdir(), 'payho-'));
    const p = path.join(d, 'x.json');
    expect(() => assertHeldOutUnspent(p)).not.toThrow();
    writeFileSync(p, '{}');
    expect(() => assertHeldOutUnspent(p)).toThrow(/held-out seeds 1501-1506 were already evaluated/);
  });
  it('the selection code path never names the held-out seeds', () => {
    const src = readFileSync(new URL('../prevention-select.js', import.meta.url), 'utf8');
    expect(src).not.toMatch(/PAY_PREVENTION_HELD_OUT_SEEDS|15\d\d/);
  });
});
```

- [ ] **Step 2: Run it to verify it fails**

Run: `npx vitest run backend/evaluation/payments/__tests__/prevention-select.test.js`
Expected: FAIL — `Cannot find module '../prevention-select.js'`.

- [ ] **Step 3: Implement `backend/evaluation/payments/prevention-select.js`**

```js
// backend/evaluation/payments/prevention-select.js — threshold selection (plan P2 ruling 18): the declared grid and objective
// from config/pay-prevention-v1.json, evaluated on the selection (calibration) seeds only. This module never names the
// held-out seeds; the CLI (prevention-eval-cli.js) evaluates them once, after the choice is frozen, through a write-once report.
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { validateActionsConfig } from '../../agents/core/payment-risk/actions.js';
import { FEATURE_IDS } from '../../agents/core/payment-risk/features.js';

const NAME_RE = /^pay-prevention-v[0-9]{1,3}$/;
const TIE_USD = 0.01;
export const selectionReportPath = fileURLToPath(new URL('./reports/prevention/pay-actions-selection.json', import.meta.url));

export function loadPreventionConfig(name) {
  if (!NAME_RE.test(String(name))) throw new Error('prevention config must be named pay-prevention-vN');
  const c = JSON.parse(readFileSync(new URL(`./config/${name}.json`, import.meta.url), 'utf8'));
  const nums = (a) => Array.isArray(a) && a.length > 0 && a.every(x => typeof x === 'number' && Number.isFinite(x) && x >= 0);
  if (c.version !== name || !nums(c.grid?.threeDsMinAmount) || !nums(c.grid?.binHoldRawGte) || !(c.objective?.challengeCostUsd >= 0) || !(c.objective?.reviewCostUsd >= 0) || !(c.constraints?.challengesPer1000LegitMax > 0) || !(c.constraints?.falseDeclinesPer1000LegitMax >= 0)) throw new Error(`invalid prevention config ${name}`);
  return c;
}

/** One actions config per grid point: the base with the 3DS minimum amount and the BIN-hold threshold replaced. */
export function candidateConfigs(base, grid) {
  const out = [];
  for (const a of grid.threeDsMinAmount) for (const b of grid.binHoldRawGte) {
    const config = structuredClone(base);
    config.version = `pay-actions-cand-${a}-${b}`.replace(/\./g, '-');
    for (const r of config.rules) {
      if (r.action === 'require_3ds') r.minAmount = a;
      if (r.action === 'velocity_hold') for (const t of r.triggers) if (t.kind === 'bin') t.rawGte = b;
    }
    validateActionsConfig(config, { featureIds: FEATURE_IDS });
    out.push({ params: { threeDsMinAmount: a, binHoldRawGte: b }, config });
  }
  return out;
}

export const objectiveOf = (m, obj) => Math.round((m.fraud.blockedUsd - m.benign.falseDeclineUsd - m.benign.challengeFailureUsd - obj.challengeCostUsd * m.benign.challenges - obj.reviewCostUsd * m.benign.reviews) * 100) / 100;

export function feasible(m, c) {
  const failed = [];
  if (!(m.benign.challengesPer1000 <= c.challengesPer1000LegitMax)) failed.push('challengesPer1000LegitMax');
  if (!(m.benign.falseDeclinesPer1000 <= c.falseDeclinesPer1000LegitMax)) failed.push('falseDeclinesPer1000LegitMax');
  return { ok: failed.length === 0, failed };
}

const same = (x, y) => x.threeDsMinAmount === y.threeDsMinAmount && x.binHoldRawGte === y.binHoldRawGte;
export function choose(results, priorParams) {
  const prior = results.find(r => same(r.params, priorParams)) ?? { params: priorParams, objective: null, feasible: { ok: false } };
  const ok = results.filter(r => r.feasible.ok);
  if (!ok.length) return { ...prior, noneFeasible: true };
  const best = ok.reduce((b, r) => (r.objective > b.objective ? r : b));
  if (prior.feasible?.ok && best.objective - prior.objective <= TIE_USD) return prior;
  return best;
}
```

- [ ] **Step 4: Extend the CLI** (`prevention-eval-cli.js`)

Add flags `select: 'boolean'`, `write: 'boolean'`, `'held-out': 'boolean'` and `config: 'value'` (default `pay-prevention-v1`); `--held-out` and `--select` are mutually exclusive (exit 1); `--write` needs `--select` (exit 1). The held-out pieces live only in this file (the selection module never names those seeds):

```js
import { PAY_PREVENTION_SELECTION_SEEDS, PAY_PREVENTION_HELD_OUT_SEEDS } from './seeds.js';
export const heldOutReportPath = fileURLToPath(new URL('./reports/prevention/pay-prevention-held-out-1501-1506.json', import.meta.url));
/** Write-once guard: the held-out seeds are evaluated a single time; an existing report means they are spent. */
export function assertHeldOutUnspent(p = heldOutReportPath) {
  if (existsSync(p)) throw new Error('held-out seeds 1501-1506 were already evaluated (the report exists); they are spent and judge nothing again');
}
```

Then, in `main()` after parsing:

```js
// in main(), after parsing:
if (parsed.values.select) {
  const pc = loadPreventionConfig(parsed.values.config ?? 'pay-prevention-v1');
  const base = loadNamedActions(pc.baseActions);
  const results = [];
  for (const k of candidateConfigs(base, pc.grid)) {
    const { metrics, skipped } = await runPosture({ seeds: PAY_PREVENTION_SELECTION_SEEDS, posture: 'enforced', config: k.config });
    results.push({ params: k.params, version: k.config.version, objective: objectiveOf(metrics, pc.objective), feasible: feasible(metrics, pc.constraints), metrics, skipped });
  }
  const priorParams = { threeDsMinAmount: base.rules.find(r => r.action === 'require_3ds').minAmount ?? 0, binHoldRawGte: base.rules.find(r => r.action === 'velocity_hold').triggers.find(t => t.kind === 'bin').rawGte };
  const chosen = choose(results, priorParams);
  const isPrior = chosen.params.threeDsMinAmount === priorParams.threeDsMinAmount && chosen.params.binHoldRawGte === priorParams.binHoldRawGte;
  const report = { config: pc.version, baseActions: base.version, seeds: [...PAY_PREVENTION_SELECTION_SEEDS], posture: 'enforced', objective: pc.objective, constraints: pc.constraints, candidates: results, chosen: { params: chosen.params, objective: chosen.objective, file: isPrior ? `${base.version}.json` : 'pay-actions-v2.json', noneFeasible: chosen.noneFeasible === true }, limitations: pc.limitations };
  out(JSON.stringify({ chosen: report.chosen, candidates: results.map(r => ({ params: r.params, objective: r.objective, feasible: r.feasible })) }, null, 2));
  if (parsed.values.write) {
    if (existsSync(selectionReportPath)) throw new Error('refusing to overwrite the selection report');
    mkdirSync(path.dirname(selectionReportPath), { recursive: true });
    if (!isPrior) {
      const v2Path = fileURLToPath(actionsUrl('pay-actions-v2.json'));
      if (existsSync(v2Path)) throw new Error('refusing to overwrite pay-actions-v2.json');
      const v2 = structuredClone(candidateConfigs(base, { threeDsMinAmount: [chosen.params.threeDsMinAmount], binHoldRawGte: [chosen.params.binHoldRawGte] })[0].config);
      v2.version = 'pay-actions-v2';
      v2.note = `Selected by npm run payments:evaluate-prevention -- --select on calibration seeds ${PAY_PREVENTION_SELECTION_SEEDS.join(',')} (enforced posture, ${pc.version} objective and constraints). Held-out seeds never select.`;
      writeFileSync(v2Path, `${JSON.stringify(v2, null, 2)}\n`);
    }
    writeFileSync(selectionReportPath, `${JSON.stringify(report, null, 2)}\n`);
    out(`wrote ${path.basename(selectionReportPath)}${isPrior ? ' (prior kept: no new actions file)' : ' and pay-actions-v2.json (switch ACTIVE_ACTIONS_FILE in a separate edit)'}`);
  }
  return 0;
}
if (parsed.values['held-out']) {
  assertHeldOutUnspent();
  const active = loadNamedActions();
  const sets = [active, ...(active.version === 'pay-actions-v1' ? [] : [loadNamedActions('pay-actions-v1')])];
  const report = { seeds: [...PAY_PREVENTION_HELD_OUT_SEEDS], evaluatedOnce: true, actions: {}, limitations: loadPreventionConfig('pay-prevention-v1').limitations };
  for (const cfg of sets) { report.actions[cfg.version] = {}; for (const posture of POSTURES) report.actions[cfg.version][posture] = await runPosture({ seeds: PAY_PREVENTION_HELD_OUT_SEEDS, posture, config: cfg }); }
  mkdirSync(path.dirname(heldOutReportPath), { recursive: true });
  writeFileSync(heldOutReportPath, `${JSON.stringify(report, null, 2)}\n`);
  out(JSON.stringify(Object.fromEntries(Object.entries(report.actions).map(([v, p]) => [v, { enforced: p.enforced.metrics.fraud, benign: p.enforced.metrics.benign }])), null, 2));
  return 0;
}
```

(Imports to add: `existsSync, mkdirSync, writeFileSync` from `fs`, `path`, `fileURLToPath`, the selection helpers, `PAY_PREVENTION_HELD_OUT_SEEDS`.) Every float in the written reports is already rounded by `preventionMetrics` / `objectiveOf`.

- [ ] **Step 5: Run the selection (free, offline) — calibration seeds only**

```bash
npx vitest run backend/evaluation/payments
npm run payments:evaluate-prevention -- --select            # dry: prints the choice
npm run payments:evaluate-prevention -- --select --write    # writes the selection report (+ pay-actions-v2.json if not the prior)
```

Expected from the plan-writer's dry run (ruling 18): only `binHoldRawGte = 20` feasible; pick 3DS ≥ $100 / BIN ≥ 20, objective −$1,385.78; `pay-actions-v2.json` written. If `pay-actions-v2.json` was written: set `ACTIVE_ACTIONS_FILE = 'pay-actions-v2.json'` in `actions-config.js`, and change `actions-config.test.js` so the first test reads the selection report and asserts `ACTIVE_ACTIONS_FILE === report.chosen.file` and `ACTIONS_CONFIG.version === 'pay-actions-v2'` (the v1 priors test keeps reading `pay-actions-v1.json` through `loadActionsConfig(actionsUrl('pay-actions-v1.json'))`). If the prior was kept, add the same `report.chosen.file` pin (it is `pay-actions-v1.json`).

- [ ] **Step 6: Evaluate the held-out seeds ONCE**

```bash
npm run payments:evaluate-prevention -- --held-out
npm run payments:evaluate-prevention -- --held-out   # must refuse (exit 1): the seeds are spent
```

Report both postures' numbers in the task report exactly as printed. Do not re-run selection afterwards, do not edit any config because of held-out numbers, and do not delete the held-out report.

- [ ] **Step 7: Run the full unit command and commit**

```bash
git add backend/evaluation/payments/prevention-select.js backend/evaluation/payments/prevention-eval-cli.js backend/evaluation/payments/__tests__/prevention-select.test.js backend/evaluation/payments/reports/prevention/ backend/services/payments/actions-config.js backend/services/payments/__tests__/actions-config.test.js
git add backend/services/payments/config/pay-actions-v2.json 2>/dev/null || true   # only if selected
git commit -m "feat(payments): prevention thresholds selected on calibration seeds; held-out 1501-1506 evaluated once

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---
### Task 10: API — prevention and review status (whitelisted), action counts on the cached open Overview, masked actions and agent result on admin Checkouts

**Files:**
- Modify: `backend/services/payments/status-view.js:14-23` (new whitelists; the two ingestion counters were added in Task 5), `backend/services/payments/overview.js` (`summarizeActions`; `summarizeScores` gains `agent`), `backend/services/payments/api.js:57-110` (`getRegistry`, `/status`, `/overview`, `/checkouts`), `backend/gateway/server.js:950` (pass `getRegistry`)
- Test: `backend/services/payments/__tests__/api-prevention.test.js` (create); `api.test.js` / `overview.test.js` only where a pinned key set grows (`preventionTimeouts`, `preventionFailed`, `agent`)

**Interfaces:**
- Consumes: `ActionStore`, `HoldStore` (Task 4), `isMissingPreventionTable` (Task 1), `PAYMENTS_POLICY_IDS` (Task 2), `OUTCOMES`, `LIABILITY_CARRIERS`, `HOLD_KINDS` (Task 3), `LIFECYCLE` (`agents/core/safety/constants.js`), runtime fields from Task 5 (`prevention`, `preventionStatus`, `reviewStatus`; `prevention.reviewer`).
- Produces: `PREVENTION_STATUS_KEYS`, `PREVENTION_STATUS_WITHHELD = ['review']`, `REVIEW_STATUS_KEYS`; `summarizeActions(actions, holds, { truncated, holdsTruncated })`; `actionView(row)`, `agentView(agent)`; `createPaymentsRiskRouter({ getDb, getRuntime, getRegistry, adminRead, now, overviewTtlMs })`.
- Open `/overview` payload adds `prevention: { actions, checkouts, byPolicy: { [TS-PAY-*]: { would_have, flagged, review_queued, executed } }, byOutcome, liability: { issuer, merchant, none, pending }, basis: { deterministic, agent_raise }, amountAtRiskUsd, amountAtRiskByCarrierUsd, holds: { placed, byKind, byOutcome, truncated }, policyModes: { [TS-PAY-*]: mode|null }, truncated } | null` and `preventionMigrationRequired: true` when 027 is missing; `scores.agent = { reviewed, raised, skipped }`.

- [ ] **Step 1: Write the failing test** `backend/services/payments/__tests__/api-prevention.test.js`

```js
// Plan P2 ruling 21 (R7): open routes carry counts and codes only (no checkout, action or hold id, no hold target); the
// admin Checkouts route shows each checkout's actions masked; prevention errors degrade to null, never a 500.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import express from 'express';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';
import { requireSafetyAdminRead } from '../../trust-safety/api/admin-auth.js';
import { createPaymentsIngestion } from '../ingestion.js';
import { createPaymentsPrevention } from '../prevention.js';
import { PaymentsGreyReviewer, REVIEW_DEFAULTS } from '../review.js';
import { PAYMENTS_POLICIES } from '../policies/payments-pack.js';
import { createPaymentsRiskRouter } from '../api.js';
import { PREVENTION_STATUS_KEYS, PREVENTION_STATUS_WITHHELD, REVIEW_STATUS_KEYS, INGESTION_STATUS_KEYS } from '../status-view.js';
import { CHECKOUT_TOPIC, ISSUER_TOPIC } from '../constants.js';
import { checkoutEvent, issuerEvent, TEST_KEY } from './helpers/events.js';
import { ACTIONS_V1 } from './helpers/actions-v1.js';

const TOKEN = 'test-admin-token';
const NOW = Date.parse('2026-12-10T12:30:00.000Z');
const LEAK = /CHK-|BYR-|ctok_|cfp_|adr_|dvk_|ipk_|100\.72\.|dfp_|990001|SLR-|PAC-|PHD-|PSIM-|targetRef/;
const registry = { get: (id) => PAYMENTS_POLICIES.find(p => p.policyId === id) ?? null };
let server, base, db, runtime;

beforeAll(async () => {
  db = fakeQueryDb();
  const scorer = { weights: {}, score: async () => ({ value: 45, band: 'grey', floors: [], factors: [], weightsVersion: 'pay-weights-v0', featuresVersion: 'pay-features-v1', bands: { greyFrom: 30, highFrom: 60, criticalFrom: 85 }, inputsUnavailable: [], truncated: [], computedMs: 1, raw: { device_cards_h24: 7 }, signal: {} }) };
  const ing = createPaymentsIngestion({ getDb: () => db, secret: TEST_KEY, scorer, linkage: null, riskEventsEnabled: false, log: () => {}, clock: () => NOW });
  const reviewer = new PaymentsGreyReviewer({ getAgent: async () => null, buildContext: async () => null, budget: { canSpend: async () => true, record: async () => {} }, limiter: { tryAcquire: () => true }, enabled: false, config: REVIEW_DEFAULTS, log: () => {} });
  const prevention = createPaymentsPrevention({ getDb: () => db, getRegistry: () => registry, getControls: () => ({ isKillSwitchOn: () => false }), reviewer, config: ACTIONS_V1, log: () => {} });
  ing.setPrevention(prevention);
  for (let i = 1; i <= 3; i++) {
    await ing.ingest(CHECKOUT_TOPIC, checkoutEvent({ eventId: `PCE-TEST-00000${i}`, checkoutId: `CHK-TEST-00000${i}`, ts: `2026-12-10T12:0${i}:00.000Z` }));
    await ing.ingest(ISSUER_TOPIC, issuerEvent({ eventId: `PIE-TEST-00000${i}`, checkoutId: `CHK-TEST-00000${i}`, ts: `2026-12-10T12:0${i}:02.000Z` }));
  }
  // the disabled reviewer settles each grey checkout at once as skipped (disabled_by_env); let those writes land, then give
  // checkout 1 a stored BLOCK result (raised) so the overview and the admin view have one of each
  await new Promise(r => setTimeout(r, 20));
  await db.insert('pay_scores', 'checkout_id', 'CHK-TEST-000001', { ...(await prevention.scores.get('CHK-TEST-000001')), agent: { version: 'pay-grey-review-v1', agentId: 'PAYMENT_RISK', status: 'done', verdict: 'BLOCK', reason: null, band: 'high', raised: true, reviewedAt: '2026-12-10T12:01:30.000Z' } });
  runtime = { ingestionStatus: { enabled: true, reason: null }, ingestion: ing, preventionStatus: { enabled: true, reason: null }, prevention, reviewStatus: { enabled: false, reason: 'disabled_by_env' } };
  const admin = requireSafetyAdminRead({ getToken: () => TOKEN });
  const app = express();
  app.use('/p', createPaymentsRiskRouter({ getDb: () => db, getRuntime: () => runtime, getRegistry: () => registry, adminRead: admin, now: () => NOW }));
  const no027 = { ...db, query: async (t, ...a) => { if (t === 'pay_actions' || t === 'pay_holds') throw Object.assign(new Error(`relation "${t}" does not exist`), { code: '42P01' }); return db.query(t, ...a); } };
  app.use('/no027', createPaymentsRiskRouter({ getDb: () => no027, getRuntime: () => runtime, getRegistry: () => registry, adminRead: admin, now: () => NOW }));
  const broken = { ...db, query: async (t, ...a) => { if (t === 'pay_actions') throw Object.assign(new Error('boom CHK-TEST-000001'), { code: 'ECONNRESET' }); return db.query(t, ...a); } };
  app.use('/broken', createPaymentsRiskRouter({ getDb: () => broken, getRuntime: () => runtime, getRegistry: () => { throw new Error('x'); }, adminRead: admin, now: () => NOW }));
  await new Promise(r => { server = app.listen(0, r); });
  base = `http://127.0.0.1:${server.address().port}`;
});
afterAll(() => server?.close());
const get = (path, token) => fetch(`${base}${path}`, { headers: token ? { 'X-Safety-Admin-Token': token } : {} }).then(async r => ({ status: r.status, body: await r.json() }));

describe('status', () => {
  it('prevention and review components are whitelisted; every real status key is covered or withheld', async () => {
    const r = await get('/p/status');
    expect(r.body.data.prevention).toMatchObject({ enabled: true, wouldHave: 6, liabilitySettled: 6, killSwitch: false, checkouts: 3, issuers: 3 });
    expect(r.body.data.review).toMatchObject({ enabled: false, reason: 'disabled_by_env', caps: { maxPerRun: 10, maxPerHour: 10, dailyBudgetUsd: 0.25, reserveUsd: 0.02 } });
    expect(JSON.stringify(r.body)).not.toMatch(LEAK);
    const real = Object.keys(runtime.prevention.status());
    expect(new Set([...Object.keys(PREVENTION_STATUS_KEYS), ...PREVENTION_STATUS_WITHHELD])).toEqual(new Set(['enabled', 'reason', 'statusError', ...real]));
    expect(new Set(Object.keys(REVIEW_STATUS_KEYS))).toEqual(new Set(['enabled', 'reason', 'statusError', ...Object.keys(runtime.prevention.reviewer.status())]));
    expect(INGESTION_STATUS_KEYS).toMatchObject({ preventionTimeouts: 'count', preventionFailed: 'count' });
  });
});

describe('open /overview', () => {
  it('counts by policy x outcome, carrier, basis, holds and policy modes; amount at risk per distinct checkout; no ids', async () => {
    const r = await get('/p/overview?hours=24');
    const p = r.body.data.prevention;
    expect(p.byPolicy['TS-PAY-3DS']).toEqual({ would_have: 3, flagged: 0, review_queued: 0, executed: 0 });
    expect(p.byPolicy['TS-PAY-VELOCITY-HOLD'].would_have).toBe(3);
    expect(p.liability).toEqual({ issuer: 6, merchant: 0, none: 0, pending: 0 });
    expect(p.basis).toEqual({ deterministic: 6, agent_raise: 0 });
    expect(p.checkouts).toBe(3);
    expect(p.amountAtRiskUsd).toBe(149.97);
    expect(p.holds).toMatchObject({ placed: 1, byKind: { card: 0, device: 1, bin: 0 }, byOutcome: { would_have: 1, executed: 0 } });
    expect(p.policyModes).toEqual({ 'TS-PAY-3DS': 'shadow', 'TS-PAY-DECLINE': 'shadow', 'TS-PAY-VELOCITY-HOLD': 'shadow', 'TS-PAY-REVIEW': 'shadow' });
    expect(r.body.data.scores.agent).toEqual({ reviewed: 1, raised: 1, skipped: 2 });
    expect(JSON.stringify(r.body)).not.toMatch(LEAK);
  });
  it('migration 027 missing -> prevention null + preventionMigrationRequired; any other error -> null, never 500, no message', async () => {
    const a = await get('/no027/overview?hours=6');
    expect(a.status).toBe(200);
    expect(a.body.data).toMatchObject({ prevention: null, preventionMigrationRequired: true });
    const b = await get('/broken/overview?hours=6');
    expect(b.status).toBe(200);
    expect(b.body.data.prevention).toBeNull();
    expect(b.body.data).not.toHaveProperty('preventionMigrationRequired');
    expect(JSON.stringify(b.body)).not.toMatch(/boom|CHK-/);
  });
});

describe('admin /checkouts', () => {
  it('needs the token; each row shows its actions masked (kinds and expiry, never targets or ids) and the agent result', async () => {
    expect((await get('/p/checkouts')).status).toBe(401);
    const r = await get('/p/checkouts?hours=24', TOKEN);
    const row = r.body.data.checkouts.find(c => c.checkoutId === 'CHK-TEST-000001');
    expect(row.actions.map(a => a.policyId).sort()).toEqual(['TS-PAY-3DS', 'TS-PAY-VELOCITY-HOLD']);
    const hold = row.actions.find(a => a.policyId === 'TS-PAY-VELOCITY-HOLD');
    expect(hold).toMatchObject({ outcome: 'would_have', mode: 'shadow', carrier: 'issuer', amountAtRisk: 49.99, holds: [{ kind: 'device', expiresAt: '2026-12-11T12:01:00.000Z' }] });
    expect(Object.keys(hold).sort()).toEqual(['action', 'amountAtRisk', 'band', 'basis', 'carrier', 'heldBy', 'holds', 'mode', 'outcome', 'policyId', 'preventionState', 'reasonCodes']);
    expect(row.agent).toEqual({ version: 'pay-grey-review-v1', status: 'done', verdict: 'BLOCK', band: 'high', raised: true });
    expect(JSON.stringify(r.body.data.checkouts.map(c => c.actions))).not.toMatch(/PAC-|PHD-|dvk_|cfp_|targetRef|990001/);
    const m = await get('/no027/checkouts?hours=24', TOKEN);
    expect(m.status).toBe(200);
    expect(m.body.data.checkouts.every(c => c.actions === null)).toBe(true);
  });
});
```

- [ ] **Step 2: Run it to verify it fails**

Run: `npx vitest run backend/services/payments/__tests__/api-prevention.test.js`
Expected: FAIL — missing exports (`PREVENTION_STATUS_KEYS`) and missing `prevention` in the payloads.

- [ ] **Step 3: Implement**

`backend/services/payments/status-view.js` — append (the ingestion counters `preventionTimeouts` / `preventionFailed` are already whitelisted since Task 5):

```js
/** Plan P2 ruling 21: the prevention component (executor + pipeline counters; codes and counts only). */
export const PREVENTION_STATUS_KEYS = Object.freeze({
  enabled: 'bool', reason: 'code', statusError: 'code', killSwitch: 'bool',
  decided: 'count', wouldHave: 'count', flagged: 'count', reviewQueued: 'count', executed: 'count', deduped: 'count', policyOff: 'count',
  failed: 'count', lastFailureCode: 'code', holdsPlaced: 'count', holdsExisting: 'count', heldMatches: 'count',
  liabilitySettled: 'count', liabilityConflicts: 'count', auditFailed: 'count', rollupPending: 'count',
  checkouts: 'count', issuers: 'count', reviewsQueued: 'count', agentStored: 'count', agentRaised: 'count', agentFailed: 'count'
});
/** prevention.status().review is served through its own whitelist (REVIEW_STATUS_KEYS), never nested. */
export const PREVENTION_STATUS_WITHHELD = Object.freeze(['review']);
/** The grey-zone reviewer: counts, codes, spend counters and its caps (numeric operational data; ATO-2 Task 11 ruling). */
export const REVIEW_STATUS_KEYS = Object.freeze({
  enabled: 'bool', reason: 'code', statusError: 'code', queued: 'count', inFlight: 'count', done: 'count', skipped: 'count', skippedBy: 'counts',
  reservedUsd: 'count', chargedUsd: 'count', hourlyUsed: 'count', runsTracked: 'count', caps: 'counts'
});
```

`backend/services/payments/overview.js` — add imports `OUTCOMES, LIABILITY_CARRIERS, HOLD_KINDS` (core `actions.js`), `PAYMENTS_POLICY_IDS` (`./policies/payments-pack.js`); in `summarizeScores` add `const agent = { reviewed: 0, raised: 0, skipped: 0 };` counting `s.agent?.status === 'done'` → reviewed, `s.agent?.raised === true` → raised, `s.agent?.status === 'skipped'` → skipped, and return `agent`. Append:

```js
const POLICY_IDS = Object.freeze(Object.values(PAYMENTS_POLICY_IDS));
const BASES = Object.freeze(['deterministic', 'agent_raise']);

/** Plan P2 ruling 21: action and hold counts for the open Overview. Values outside the vocabularies are dropped; amounts
 *  are summed once per checkout (a checkout with several actions is one amount at risk), in integer cents. */
export function summarizeActions(actions, holds, { truncated = false, holdsTruncated = false } = {}) {
  const byPolicy = Object.fromEntries(POLICY_IDS.map(id => [id, zero(OUTCOMES)]));
  const byOutcome = zero(OUTCOMES);
  const liability = zero(LIABILITY_CARRIERS);
  const basis = zero(BASES);
  const perCheckout = new Map();   // checkoutId -> { cents, carrier }
  let counted = 0;
  for (const a of actions) {
    if (!POLICY_IDS.includes(a.policyId) || !OUTCOMES.includes(a.outcome)) continue;
    counted++;
    byPolicy[a.policyId][a.outcome]++;
    byOutcome[a.outcome]++;
    const carrier = a.liability?.carrier;
    if (Object.hasOwn(liability, carrier)) liability[carrier]++;
    if (Object.hasOwn(basis, a.basis)) basis[a.basis]++;
    if (typeof a.checkoutId === 'string' && Number.isFinite(a.amountAtRisk) && a.amountAtRisk > 0 && !perCheckout.has(a.checkoutId)) perCheckout.set(a.checkoutId, { cents: Math.round(a.amountAtRisk * 100), carrier });
  }
  const byCarrierCents = zero(LIABILITY_CARRIERS);
  let cents = 0;
  for (const { cents: c, carrier } of perCheckout.values()) { cents += c; if (Object.hasOwn(byCarrierCents, carrier)) byCarrierCents[carrier] += c; }
  const byKind = zero(HOLD_KINDS);
  const holdOutcomes = { would_have: 0, executed: 0 };
  for (const h of holds) { if (Object.hasOwn(byKind, h.kind)) byKind[h.kind]++; if (Object.hasOwn(holdOutcomes, h.outcome)) holdOutcomes[h.outcome]++; }
  return {
    actions: counted, checkouts: perCheckout.size, byPolicy, byOutcome, liability, basis,
    amountAtRiskUsd: cents / 100, amountAtRiskByCarrierUsd: Object.fromEntries(Object.entries(byCarrierCents).map(([k, v]) => [k, v / 100])),
    holds: { placed: holds.length, byKind, byOutcome: holdOutcomes, truncated: holdsTruncated }, truncated
  };
}
```

`backend/services/payments/api.js`:

```js
import { LIFECYCLE } from '../../agents/core/safety/constants.js';
import { isMissingPaymentsTable, isMissingPreventionTable } from './tables.js';
import { ActionStore, HoldStore } from './action-store.js';
import { PAYMENTS_POLICY_IDS } from './policies/payments-pack.js';
import { summarizeScores, summarizeCheckouts, summarizeActions } from './overview.js';
import { INGESTION_STATUS_KEYS, PREVENTION_STATUS_KEYS, REVIEW_STATUS_KEYS, componentStatus } from './status-view.js';

/** Admin view of one action row (ruling 21): codes, amounts and hold kinds/expiry only — never the hold target, any id or a value. */
export const actionView = (a) => ({
  policyId: a.policyId, action: a.action, outcome: a.outcome, mode: a.mode, basis: a.basis, band: a.band,
  carrier: a.liability?.carrier ?? null, amountAtRisk: Number.isFinite(a.amountAtRisk) ? a.amountAtRisk : null, preventionState: a.preventionState ?? null,
  holds: (a.holds || []).map(h => ({ kind: h.kind, expiresAt: h.expiresAt })), heldBy: (a.heldBy || []).map(h => ({ kind: h.kind })), reasonCodes: [...(a.reasonCodes || [])]
});
export const agentView = (g) => (g ? { version: g.version, status: g.status, verdict: g.verdict ?? null, band: g.band ?? null, raised: g.raised === true } : null);

function policyModes(getRegistry) {
  let reg = null;
  try { reg = getRegistry?.() ?? null; } catch { reg = null; }
  return Object.fromEntries(Object.values(PAYMENTS_POLICY_IDS).map(id => { let m = null; try { m = reg?.get(id)?.mode ?? null; } catch { m = null; } return [id, LIFECYCLE.includes(m) ? m : null]; }));
}
```

In `createPaymentsRiskRouter` add `getRegistry = () => null` to the options; `/status` returns `{ ingestion, prevention: componentStatus(rt?.preventionStatus, rt?.prevention, PREVENTION_STATUS_KEYS), review: componentStatus(rt?.reviewStatus, rt?.prevention?.reviewer ?? null, REVIEW_STATUS_KEYS) }`; inside the cached `/overview` loader, after the scores/checkouts reads:

```js
let prevention = null;
let preventionMigrationRequired = false;
try {
  const [a, h] = await Promise.all([new ActionStore({ getDb }).listWindow({ sinceIso: since, limit: WINDOW_SCAN }), new HoldStore({ getDb }).listWindow({ sinceIso: since, limit: WINDOW_SCAN })]);
  prevention = { ...summarizeActions(a.actions, h.holds, { truncated: a.truncated, holdsTruncated: h.truncated }), policyModes: policyModes(getRegistry) };
} catch (err) {
  preventionMigrationRequired = isMissingPreventionTable(err);   // any other error: prevention null, never a 500 (ATO m1)
}
return { hours, since, scores: …, checkouts: …, prevention, ...(preventionMigrationRequired ? { preventionMigrationRequired: true } : {}) };
```

In `/checkouts`, after `rows` are resolved: `const actionsOf = async (id) => { try { return (await new ActionStore({ getDb }).listByCheckout(id)).map(actionView); } catch (err) { if (isMissingPreventionTable(err)) return null; throw err; } };` and map each row to `{ ...checkoutView(c, s), actions: await actionsOf(c.checkoutId), agent: agentView(s?.agent) }` (sequential `for … of`, page ≤ 200).

`backend/gateway/server.js:950`: `app.use('/api/payments/risk', createPaymentsRiskRouter({ getDb: getDbOps, getRuntime: getPaymentsRuntime, getRegistry: () => getSafetyRuntime()?.registry ?? null }));`

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npx vitest run backend/services/payments`
Expected: PASS (adjust `overview.test.js` only where it pins the `summarizeScores` key set, for the new `agent` key).

- [ ] **Step 5: Run the full unit command and commit**

```bash
git add backend/services/payments/status-view.js backend/services/payments/overview.js backend/services/payments/api.js backend/gateway/server.js backend/services/payments/__tests__/api-prevention.test.js backend/services/payments/__tests__/api.test.js backend/services/payments/__tests__/overview.test.js
git commit -m "feat(payments): prevention status, action counts on the open overview, masked actions on admin checkouts

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---
### Task 11: UI — "Prevention (shadow)" card on the Payments Overview; Actions and Agent columns on Payment Checkouts

**Files:**
- Create: `src/components/payments/PreventionCard.jsx`
- Modify: `src/components/payments/paymentsFormat.js` (labels + `actionsText`, `agentText`, `policyShort`), `src/components/payments/CheckoutsTable.jsx:39,56` (two columns), `src/pages/payments/PaymentsOverview.jsx:40-42` (render the card after `IssuerOutcomesCard`)
- Test: `backend/services/payments/__tests__/ui-payments-format.test.js` (extend `FILES`, add helper cases)

**Interfaces:**
- Consumes: `/overview` `data.prevention`, `data.preventionMigrationRequired`, `data.scores.agent`; `/checkouts` `actions[]`, `agent` (Task 10).
- Produces: `POLICY_LABELS`, `OUTCOME_LABELS`, `CARRIER_LABELS`, `HOLD_KIND_LABELS`, `policyShort(policyId)`, `actionsText(actions) → string`, `agentText(agent) → string`.

- [ ] **Step 1: Write the failing UI-helper test** (append to `ui-payments-format.test.js`; add `'components/payments/PreventionCard.jsx'` to `FILES` so the existing static checks — React children only, no `dangerouslySetInnerHTML`, no `p-6` wrapper — cover it)

```js
import { POLICY_LABELS, OUTCOME_LABELS, CARRIER_LABELS, policyShort, actionsText, agentText } from '../../../../src/components/payments/paymentsFormat.js';

describe('prevention UI helpers (plan P2 ruling 21)', () => {
  it('labels cover the four policies, four outcomes and four carriers', () => {
    expect(Object.keys(POLICY_LABELS)).toEqual(['TS-PAY-3DS', 'TS-PAY-DECLINE', 'TS-PAY-VELOCITY-HOLD', 'TS-PAY-REVIEW']);
    expect(Object.keys(OUTCOME_LABELS)).toEqual(['would_have', 'flagged', 'review_queued', 'executed']);
    expect(Object.keys(CARRIER_LABELS)).toEqual(['issuer', 'merchant', 'none', 'pending']);
    expect(policyShort('TS-PAY-VELOCITY-HOLD')).toBe('hold');
    expect(policyShort('TS-OTHER')).toBe('TS-OTHER');
  });
  it('actionsText and agentText', () => {
    expect(actionsText(null)).toBe('—');
    expect(actionsText([])).toBe('none');
    expect(actionsText([{ policyId: 'TS-PAY-3DS', outcome: 'would_have', carrier: 'issuer' }, { policyId: 'TS-PAY-VELOCITY-HOLD', outcome: 'executed', carrier: 'pending', holds: [{ kind: 'device' }] }])).toBe('3DS would have (issuer) · hold executed (pending, device)');
    expect(agentText(null)).toBe('—');
    expect(agentText({ status: 'done', verdict: 'BLOCK', band: 'high', raised: true })).toBe('BLOCK → high');
    expect(agentText({ status: 'done', verdict: 'CHALLENGE', band: 'grey', raised: false })).toBe('CHALLENGE');
    expect(agentText({ status: 'skipped' })).toBe('skipped');
  });
  it('the Overview renders the prevention card; the Checkouts table has Actions and Agent columns', () => {
    expect(read('pages/payments/PaymentsOverview.jsx')).toMatch(/<PreventionCard data=\{data\} error=\{error\} \/>/);
    const table = read('components/payments/CheckoutsTable.jsx');
    expect(table).toMatch(/<th>Actions<\/th><th>Agent<\/th>/);
    expect(read('components/payments/PreventionCard.jsx')).toMatch(/shadow/i);
  });
});
```

- [ ] **Step 2: Run it to verify it fails**

Run: `npx vitest run backend/services/payments/__tests__/ui-payments-format.test.js`
Expected: FAIL — missing exports and the card file.

- [ ] **Step 3: Implement the helpers, card and columns**

`src/components/payments/paymentsFormat.js` — append:

```js
export const POLICY_LABELS = { 'TS-PAY-3DS': '3-D Secure challenge', 'TS-PAY-DECLINE': 'Decline', 'TS-PAY-VELOCITY-HOLD': 'Velocity hold', 'TS-PAY-REVIEW': 'Manual review' }
const POLICY_SHORT = { 'TS-PAY-3DS': '3DS', 'TS-PAY-DECLINE': 'decline', 'TS-PAY-VELOCITY-HOLD': 'hold', 'TS-PAY-REVIEW': 'review' }
export const OUTCOME_LABELS = { would_have: 'would have', flagged: 'flagged', review_queued: 'review queued', executed: 'executed' }
export const CARRIER_LABELS = { issuer: 'issuer', merchant: 'merchant (platform)', none: 'none (not authorised)', pending: 'awaiting issuer' }
// The page files may not name the BIN field (ui-payments-format.test.js static scan); the label lives here.
export const HOLD_KIND_LABELS = { card: 'card', device: 'device', bin: 'BIN' }
export const policyShort = (id) => POLICY_SHORT[id] ?? id

export function actionsText(actions) {
  if (!Array.isArray(actions)) return '—'
  if (!actions.length) return 'none'
  return actions.map(a => {
    const extra = [a.carrier, ...(a.holds || []).map(h => h.kind)].filter(Boolean).join(', ')
    return `${policyShort(a.policyId)} ${OUTCOME_LABELS[a.outcome] ?? a.outcome}${extra ? ` (${extra})` : ''}`
  }).join(' · ')
}

export function agentText(agent) {
  if (!agent) return '—'
  if (agent.status !== 'done') return 'skipped'
  if (!agent.verdict) return 'no verdict'
  return agent.raised ? `${agent.verdict} → ${agent.band}` : agent.verdict
}
```

`src/components/payments/PreventionCard.jsx`:

```jsx
// src/components/payments/PreventionCard.jsx — checkout-friction policies (open counts only; all policies start in shadow).
import { ShieldCheck } from 'lucide-react'
import { POLICY_LABELS, OUTCOME_LABELS, CARRIER_LABELS, HOLD_KIND_LABELS, fmtUsd } from './paymentsFormat'

const Tile = ({ label, value }) => <div className="rounded-lg bg-gray-800/60 p-3"><div className="text-xs text-gray-500">{label}</div><div className="text-lg font-semibold tabular-nums text-white">{value}</div></div>
const OUTCOMES = ['would_have', 'flagged', 'review_queued', 'executed']

export default function PreventionCard({ data, error }) {
  const p = data?.prevention
  const agent = data?.scores?.agent
  return (
    <section className="rounded-xl border border-gray-800 bg-gray-900/60 p-4">
      <h2 className="mb-3 flex items-center gap-2 text-sm font-semibold uppercase tracking-wide text-gray-400"><ShieldCheck className="h-4 w-4" />Prevention (shadow until promoted)</h2>
      {!data && (error ? <p className="text-sm text-red-300">Could not load: {error}</p> : <p className="text-sm text-gray-500">Loading…</p>)}
      {data && !p && <p className="text-sm text-gray-400">{data.preventionMigrationRequired ? 'Prevention tables missing: apply migration 027.' : 'Prevention data unavailable.'}</p>}
      {p && (
        <div className="space-y-3">
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <Tile label="Action records" value={p.actions} />
            <Tile label="Checkouts with an action" value={p.checkouts} />
            <Tile label="Amount at risk" value={fmtUsd(p.amountAtRiskUsd)} />
            <Tile label="Holds placed" value={p.holds.placed} />
          </div>
          <table className="w-full text-left text-xs">
            <thead className="text-gray-500"><tr><th className="py-1">Policy</th><th>Mode</th>{OUTCOMES.map(o => <th key={o} className="text-right">{OUTCOME_LABELS[o]}</th>)}</tr></thead>
            <tbody>{Object.entries(p.byPolicy).map(([id, n]) => (
              <tr key={id} className="border-t border-gray-800 text-gray-300">
                <td className="py-1">{POLICY_LABELS[id] ?? id}</td>
                <td>{p.policyModes?.[id] ?? '—'}</td>
                {OUTCOMES.map(o => <td key={o} className="text-right tabular-nums">{n[o]}</td>)}
              </tr>
            ))}</tbody>
          </table>
          <p className="text-xs text-gray-400">
            Liability (records): {Object.entries(p.liability).map(([k, n]) => `${CARRIER_LABELS[k] ?? k} ${n}`).join(' · ')}
            {' · '}holds by kind: {Object.entries(p.holds.byKind).map(([k, n]) => `${HOLD_KIND_LABELS[k] ?? k} ${n}`).join(', ')}
            {agent ? ` · grey-zone agent: ${agent.reviewed} reviewed, ${agent.raised} raised to high, ${agent.skipped} skipped` : ''}
            {p.truncated ? ' · window truncated' : ''}
          </p>
        </div>
      )}
    </section>
  )
}
```

`src/pages/payments/PaymentsOverview.jsx`: `import PreventionCard from '../../components/payments/PreventionCard'` and render `<PreventionCard data={data} error={error} />` after `<IssuerOutcomesCard … />`.

`src/components/payments/CheckoutsTable.jsx`: import `actionsText, agentText`; header row (line 39) ends `…<th>Liability</th><th>Actions</th><th>Agent</th></tr>`; after the liability cell (line 56) add `<td className="max-w-xs">{actionsText(c.actions)}</td>` and `<td>{agentText(c.agent)}</td>`.

- [ ] **Step 4: Run the tests and the build**

Run: `npx vitest run backend/services/payments/__tests__/ui-payments-format.test.js && npx vite build`
Expected: PASS; build succeeds.

- [ ] **Step 5: Run the full unit command and commit**

```bash
git add src/components/payments/PreventionCard.jsx src/components/payments/paymentsFormat.js src/components/payments/CheckoutsTable.jsx src/pages/payments/PaymentsOverview.jsx backend/services/payments/__tests__/ui-payments-format.test.js
git commit -m "feat(payments): prevention card on the Payments Overview; actions and agent columns on Checkouts

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---
### Task 12a (subagent): Live integration test, docs, unit verification

**Files:**
- Create: `backend/services/payments/__tests__/payments-2.integration.js`
- Modify: `CLAUDE.md` (new section "Payments — prevention (P2)" after the P1 section; the P1 section's line "Wiring payments events into merchant risk … is deferred to P2" becomes "… deferred again by P2 (ruling 19) to P3"), `.env.example` (already done in Tasks 5 and 7; verify)

**Interfaces:**
- Consumes: everything above; `snapshotSafety`, `countTables`, `stripProductionEvidence`, `stable` (`services/ato/__tests__/helpers/stack.js:6,20-35`), the P1 integration patterns (`payments-1.integration.js:36-101`: own consumer group, `waitReady`, `simRunIdFor`, `writeRun`, cleanup).
- Produces: `npm run test:integration:payments` runs `payments-1` and `payments-2`; `payments-2` logs `[payments-2] …` summary lines the controller copies into 12b.

- [ ] **Step 1: Write the integration test** `backend/services/payments/__tests__/payments-2.integration.js`

Production stack, gateway **stopped** (own consumer group `payments-ingestion-it2-<tag>`, test-only hash key), migrations 026 + 027 applied, the four `TS-PAY-*` rows already registered (12b boots the gateway once first). Structure (copy the P1 file's setup verbatim where it applies; `SEED = Number(process.env.PAYMENTS_IT_SEED ?? 1626)`, 0–9999, a seed no kept run uses):

```js
// Payments P2 on the production stack (plan P2 Task 12a): ingestion + prevention through REAL Postgres and Kafka with the
// LIVE policy registry read-only (every TS-PAY row must exist in shadow) and READ-ONLY SafetyControls; would-have records
// only; liability settled from the issuer results; nothing written outside pay_actions / pay_holds by prevention; no WS
// leak; no policy, containment or control change; cleanup to zero rows. Free by default; PAYMENTS_IT_REVIEW=1 adds at most
// 3 paid grey reviews under a private in-memory $0.10 budget (controller only, 12b).
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomBytes } from 'crypto';
import { initializeDb, getDbOps, getDbBackendType } from '../../../shared/common/database-factory.js';
import { getStreamingBackend, getStreamingBackendType } from '../../../streaming/streaming-factory.js';
import { getEventBus } from '../../../gateway/websocket/event-bus.js';
import { PolicyRegistry, createDbPolicyStore } from '../../../agents/core/safety/policy-registry.js';   // bootstrap.js:47, policy-registry.js:432
import { SafetyControls, createDbControlsStore } from '../../../agents/core/safety/controls.js';          // bootstrap.js:48
import { createKeyedHasher } from '../../../agents/core/payment-risk/hashing.js';
import { findPanLike } from '../../../agents/core/payment-risk/pan-guard.js';
import { queryAllByRun } from '../../../agents/core/account-security/fields.js';
import { PAYMENTS_TABLES, PREVENTION_TABLES } from '../tables.js';
import { createPaymentsIngestion } from '../ingestion.js';
import { createPaymentsPrevention } from '../prevention.js';
import { createPaymentsReviewer } from '../review.js';
import { PAYMENTS_POLICY_IDS } from '../policies/payments-pack.js';
import { CheckoutStore, ScoreStore } from '../stores.js';
import { planRun } from '../simulator/plan.js';
import { selectMerchants, writeRun } from '../simulator/runner.js';
import { resolveAtoLinkedIps } from '../simulator/ato-linkage-source.js';
import { cleanupRun, countRunRows } from '../simulator/cleanup.js';
import { simRunIdFor } from '../simulator/ids.js';
import { snapshotSafety, countTables, stripProductionEvidence } from '../../ato/__tests__/helpers/stack.js';
```

Read-only stores exactly as `ato-2.integration.js:76-83,105` does: `readOnlyPolicies()` wraps `createDbPolicyStore(getDbOps)` keeping `loadAll` / `load` and making `save` throw; `readOnlyControls()` wraps `createDbControlsStore(getDbOps)` keeping `load` and making `save` throw; `registry = new PolicyRegistry({ store: readOnlyPolicies() }); await registry.init();` and `controls = new SafetyControls({ store: readOnlyControls() }); await controls.init();`. The test can therefore never change a policy or a control, even by mistake.

Cases (each asserting real data first, so none passes on an empty run):
1. **Setup:** Postgres backend; `count('pay_actions')` and `count('pay_holds')` succeed (027 applied); the read-only registry holds all four `TS-PAY-*` ids with `mode === 'shadow'` (else fail with "boot the gateway once on this branch first"); `snapshotSafety` before; counts of `OTHER_TABLES` (P1's list) before; WS `*` subscriber; ingestion on its own group with `ing.setPrevention(createPaymentsPrevention({ getDb: getDbOps, getRegistry: () => registry, getControls: () => controls, getAudit: () => null, reviewer, log }))` where `reviewer` is `null` unless `PAYMENTS_IT_REVIEW=1`; plan with 60 buyers, 5 merchants, 30 live minutes, 3 history days, all patterns; produce; wait until every checkout is merged with its issuer result.
2. **Would-have only:** `pay_actions` rows of the run > 0; every row `outcome === 'would_have'`, `mode === 'shadow'`, `wouldHave === true`, `preventionState === null`; `policyId` ∈ the four ids; `basis` `deterministic` (or `agent_raise` only under `PAYMENTS_IT_REVIEW=1`); every `pay_holds` row `outcome === 'would_have'`. Log `[payments-2] actions by policy {…}, holds by kind {…}`.
3. **One row per (checkout, policy):** no two rows share `(checkoutId, policyId)`; re-producing 10 checkout events adds no row.
4. **Liability and money:** after the issuer results merged, no row is `pending` unless its checkout has no issuer result (log the count); `carrier` equals `liabilityOf(checkout.issuer).carrier` for every row (recompute from the stored checkout); every `amountAtRisk` equals the checkout amount (cents) and is > 0.
5. **Payments tables only:** `OTHER_TABLES` counts unchanged; `risk_events` of the run are only `CHECKOUT_SCORED` rows (domain `payments`, high/critical; none for an agent raise); no `pay_checkouts` row carries `preventionState` or `actions`; no `pay_scores` row carries `raw` / `signal`.
6. **No identity at rest in P2 rows:** `pay_actions` JSON has no `BYR-`, `SLR-`, `ctok_`, `cfp_`, `dvk_`, `ipk_`, `adr_`, BIN value, dotted quad; `findPanLike` null on every row; `pay_holds.targetRef` matches `KEYED_HASH_RE` or `/^99\d{4}$/` by kind.
7. **WS bus:** no `pay_actions` / `pay_holds` ids, `PAC-` / `PHD-` prefixes, checkout ids, buyer ids, run id or `"domain":"payments"`.
8. **Safety state:** `stripProductionEvidence(now.policies)` equals before; modes, manifests and controls identical (no audit write happens: `getAudit` is null in this test).
9. **Paid (only with `PAYMENTS_IT_REVIEW=1`; skipped otherwise):** the reviewer is `createPaymentsReviewer({ env: { PAYMENTS_AGENT_REVIEW: 'true', PAYMENTS_REVIEW_MAX_PER_RUN: '3', PAYMENTS_REVIEW_MAX_PER_HOUR: '3' }, getDb: getDbOps, redisProvider: () => null })` with its `budget` replaced by a private in-memory `SafetyBudget({ dailyCapUsd: 0.1, redisProvider: () => null, keyPrefix: 'safety:spend:payments_review_it' })`; after the run, `status().done + skipped ≥ 1`, `done ≤ 3`, `chargedUsd ≤ 0.1 + one review's overshoot`; every stored `pay_scores.agent` has `version: 'pay-grey-review-v1'`, a verdict in the vocabulary or null, a code reason; agent raises are only grey → high; the WS bus during reviews carries only `mode: 'payments_grey_review'` agent events without identity values. Log `[payments-2] reviews done/skipped/charged`.
10. **Cleanup:** `countRunRows` > 0 for `pay_actions` (and `pay_holds` when any hold fired) before; `cleanupRun` deletes exactly those; every `pay_*` table (P1 and P2) and the run's payments risk events read 0 rows by direct `queryAllByRun`.

- [ ] **Step 2: Docs** — `CLAUDE.md` gets a "Payments — prevention (P2)" section in the P1 section's format: spec / plan / ledger paths; scope (four shadow policies, would-have only, promotion is the user's); migration 027 and boot reasons; `PAYMENTS_PACK` and mode semantics table (ruling 3) incl. "executed" (ruling 4) and forced shadow; liability carrier rule (ruling 5); idempotency (ruling 6); rules `pay-actions-v1` (or the selected v2) and velocity holds (rulings 7–8); decision timing and at-most-once (ruling 9); audit (ruling 11); the grey-zone agent adapter, input, prompt guard, raise-only, caps and the off-by-default flag (rulings 12–16); prevention evaluation with the Task 9 selection and held-out numbers exactly as reported, with the limitations from `pay-prevention-v1.json` and the stolen_card / reshipping_ring baseline statement; R5 decision (ruling 19); API and UI; env vars; Known limits (at-most-once decision; escalate has no case-queue write; agent telemetry residue outside runId cleanup — pattern memory, long-term insight, trajectory observations, ACTIVE_LEARNING cases — as ATO-2 M1; in-memory review caps reset on restart; a shadow-decided checkout is not re-decided after a promotion; 3-D Secure counterfactuals use the simulator's response tables; coverage shows 4 unmapped `TS-PAY-*` until P4; single gateway: the hold lookup and the rollup are in-process); Tests (the unit command, `npx vite build`, `npm run test:integration:payments`). Leave a "Real results (12b)" heading with the line "to be filled by the controller in 12b".

- [ ] **Step 3: Verify**

Run (all offline): the full unit command; `npx vite build`; `node --check backend/services/payments/__tests__/payments-2.integration.js`; `npx vitest run` (whole suite) and compare with the Task 0 baseline — report only NEW failures (expected none); `git diff main --stat -- backend/agents/specialized/payment-risk-agent.js backend/services/ato backend/agents/core/account-security backend/evaluation/ato` prints nothing. Do NOT run the integration test (controller, 12b).

- [ ] **Step 4: Commit**

```bash
git add backend/services/payments/__tests__/payments-2.integration.js CLAUDE.md
git commit -m "test(payments): P2 integration test (shadow would-have only, liability, cleanup); docs

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---
### Task 12b (controller only): migration 027, boot (`PAYMENTS_PACK` registered), evaluation reproduction, live shadow run with capped paid grey reviews, live verification, integration, results commit

Paid ceiling for this task: **$2** (R8). Every paid step is capped and its caps are printed:
- live reviews: gateway started with `PAYMENTS_AGENT_REVIEW=true PAYMENTS_REVIEW_DAILY_BUDGET_USD=0.5` on the command line (never in `.env`); per-run cap 10, hourly cap 10, reserve $0.02 per review;
- integration: `PAYMENTS_IT_REVIEW=1`, ≤ 3 reviews, private $0.10 budget.
Stop and report if a measured per-review cost exceeds the $0.02 reserve by more than 2× or if total spend approaches $1.

- [ ] **Step 1: Apply migration 027 (twice; idempotent)**

```bash
cd /Users/ranakhan/ClaudeCodeTest/fraud-detection-dashboard
docker exec -i fraud-detection-dashboard-postgres-1 psql -U fraud_user -d fraud_detection < backend/shared/common/migrations/027-payments-prevention.pg.sql
docker exec -i fraud-detection-dashboard-postgres-1 psql -U fraud_user -d fraud_detection < backend/shared/common/migrations/027-payments-prevention.pg.sql
PSQL="docker exec fraud-detection-dashboard-postgres-1 psql -U fraud_user -d fraud_detection -At"
for t in pay_actions pay_holds; do $PSQL -c "select '$t', count(*) from $t"; done                                   # expect 0 each
$PSQL -c "select indexname from pg_indexes where tablename in ('pay_actions','pay_holds') order by 1"              # 7 + 2 pkeys
```

- [ ] **Step 2: Boot the gateway from the repo root WITHOUT the agent flag** (registers `PAYMENTS_PACK`; prevention on in shadow)

Expect: `[safety] Initialized: 30 policies … packs=[marketplace, ato], kill switch off` then `[payments] PAYMENTS_PACK: 4 policies (4 new, shadow), registry now 34`; `[payments] ingestion on (…)`; `[payments] prevention on (policy modes from the registry)`; no grey-zone review line.

```bash
$PSQL -c "select policy_id, data::text from safety_policies order by 1" > "$SCRATCH/pay2-policies-after-boot.txt"
diff <(grep -v '^TS-PAY-' "$SCRATCH/pay2-policies-after-boot.txt") "$SCRATCH/pay2-policies-before.txt" && echo "30 existing policies byte-identical"
$PSQL -c "select policy_id, data->>'mode', data->>'version' from safety_policies where policy_id like 'TS-PAY-%' order by 1"   # 4 rows, shadow, 1
$PSQL -c "select agent_id, data::text from capability_manifests order by 1" | diff - "$SCRATCH/pay2-containment-before.txt" && echo "containment identical"
$PSQL -c "select data from safety_controls where control_id='global'" | diff - "$SCRATCH/pay2-controls-before.txt" && echo "controls identical"
$PSQL -c "select data->>'type', count(*) from safety_audit_log where (data->>'seq')::bigint > $(cat "$SCRATCH/pay2-audit-before.txt") group by 1"   # policy.registered 4
curl -s localhost:3001/api/payments/risk/status | jq '.data | {prevention: .prevention | {enabled, reason, killSwitch}, review}'
curl -s localhost:3001/api/trust-safety/governance/coverage | jq '[.data.errors[] | select(.subject.id | startswith("TS-PAY-"))] | length'   # 4 (ruling 2)
```

If any existing policy row differs (other than a `TS-ATO-*` `metrics.production` refresh, which is compared with `stripProductionEvidence` and recorded), stop and report. Never "fix" a row; no mode is ever changed.

- [ ] **Step 3: Reproduce the offline evaluation (free)** — `npm run payments:evaluate-prevention -- --posture both` (selection seeds; must reproduce Task 9's selection numbers for the active config). Do not run `--select` or `--held-out` again (the held-out report is write-once; re-running must refuse). Record the Task 9 held-out numbers from `reports/prevention/pay-prevention-held-out-1501-1506.json`.

- [ ] **Step 4: Live shadow run with capped paid reviews**

Restart the gateway with the agent on, from the repo root: `PAYMENTS_AGENT_REVIEW=true PAYMENTS_REVIEW_DAILY_BUDGET_USD=0.5 node backend/gateway/server.js`. Expect `[payments] grey-zone review on (caps: 10/run, 10/hour, $0.5/day)`.

```bash
curl -s localhost:3001/api/payments/risk/status | jq '.data.review'                                  # before: caps, reservedUsd 0
curl -s localhost:3001/api/trust-safety/status | jq '.data.budget.partitions'                         # before (shared agent partition)
$PSQL -c "select data->>'agentId', sum((data->>'costUsd')::numeric) from agent_costs group by 1" 2>/dev/null > "$SCRATCH/pay2-costs-before.txt" || $PSQL -c "\d agent_costs"   # inspect the schema first if the query fails
npm run payments:simulate -- --seed 2626 --buyers 150 --merchants 20 --minutes 60 --history-days 14 --wait
sleep 180   # reviews are asynchronous (≤ 10 at 60 s timeout each)
curl -s localhost:3001/api/payments/risk/status | jq '.data | {ingestion: {ingested, rejected, failed, preventionTimeouts, preventionFailed, latencyMs}, prevention, review}'
curl -s 'localhost:3001/api/payments/risk/overview?hours=720' | jq '.data | {scores: .scores | {bands, agent}, prevention}'
```

Record: runId; checkouts; bands; would-have actions by policy; liability carriers; amount at risk; holds by kind; `preventionTimeouts`; reviews done / skipped by reason; `reservedUsd` / `chargedUsd`; the caps line. Measure real spend: `agent_costs` delta for `PAYMENT_RISK`, the shared partition delta, any judge spend; compare per-review cost with the $0.02 reserve. Keep the run for the UI and record it beside `PSIM-1616_20261216T2231`.

- [ ] **Step 5: Live verification**
  - **Open routes:** `/overview` and `/status` contain no `CHK-|BYR-|PAC-|PHD-|ctok_|cfp_|adr_|dvk_|ipk_|SLR-|PSIM-|targetRef` (grep -c = 0).
  - **Admin:** `/checkouts` 401 without the token, 200 with it (`SAFETY_ADMIN_TOKEN` read into a shell variable without echo); rows show `actions[]` (would_have only) and `agent` for reviewed checkouts; no hold target, `PAC-`/`PHD-` id or BIN.
  - **At rest:** `pay_actions` / `pay_holds` rows of the run: `outcome` would_have only; no buyer/merchant/card/device/IP values in `pay_actions`; `pay_scores.agent` present only on grey checkouts, version `pay-grey-review-v1`, never `critical`, never a lowered band (`select count(*) from pay_scores where data->'agent'->>'raised'='true' and data->>'band'<>'grey'` = 0).
  - **WS privacy:** a `*` subscriber during a small second run (`--seed 2627 --buyers 40 --merchants 5 --minutes 30 --history-days 3 --wait`, reviews still capped) sees 0 matches for `PAC-|PHD-|CHK-|BYR-[A-P]{10}|PSIM-|"domain":"payments"` and agent events carry `mode: "payments_grey_review"` only. Clean that run up afterwards (`payments:simulate -- --cleanup <runId>` after ingestion went idle and ≥ 2 × the review timeout after the last review; `--status` all zero incl. `pay_actions` / `pay_holds`).
  - **Agent telemetry residue (ATO-2 M1):** inspect new `cases` rows (ACTIVE_LEARNING) and `safety_verdicts` growth since Task 0; verify no `CHK-|BYR-|SLR-|PSIM-` values in them; record counts.
  - **UI:** `/payments` shows the Prevention card (shadow, four policies, counts) and `/payments/checkouts` the Actions / Agent columns (headless browser if the profile is free; otherwise `npx vite build` + the API checks above, as in P1).
  - **Integration:** stop the gateway. `npm run test:integration:payments` (P1 + P2, free), then `PAYMENTS_IT_REVIEW=1 npm run test:integration:payments -- -t "paid"` (≤ 3 reviews, $0.10 private cap). Restart the gateway (default env: agent off), wait for `/status` `lastIngestedAt` to settle, then clean the integration runs it re-ingested (P1 known limit) and confirm `--status` all zero.
  - **Snapshots (ruling 24):** 30 existing policies byte-identical + 4 `TS-PAY-*` shadow v1; containment and controls identical; `OTHER_TABLES` counts unchanged except agent-telemetry `cases` (recorded); `risk_events` grows only by the kept run's `CHECKOUT_SCORED` rows; audit log: 4 `policy.registered` + `payments.would_have_rollup` entries only.

- [ ] **Step 6: Record results and commit**

Fill "Real results (12b)" in the P2 CLAUDE.md section: migration and boot lines, snapshot verdicts, selection and held-out numbers (Task 9, both postures), live run (runId, checkouts, bands, would-have actions by policy, liability, amount at risk, holds, review counts by outcome and skip reason, raises), measured spend per review and in total (≤ $2), WS and route checks, telemetry residue, integration results.

```bash
git add CLAUDE.md
git commit -m "docs(payments): record P2 real results (migration 027, shadow prevention run, capped grey reviews, evaluation)

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

## Open questions and spec conflicts (recommended rulings)

1. **Escalate without a case queue.** In ATO, `escalate` opens an analyst case. Payments P2 records `review_queued` (derived state `review_required`) and writes no `cases` row, because R2 requires executed effects to stay inside payments tables and the case-queue integration for payments arrives with P3 disputes (spec §7). *Recommended:* accept for P2; P3 adds a `payments` case type for both disputes and escalated checkouts. Alternative: open `cases` rows now (breaks the payments-tables-only proof; rejected).
2. **3-D Secure counterfactual.** The issuer simulator decides 3-D Secure itself, so "what if the platform had required a challenge" is answered offline with the simulator's own response tables by holder (ruling 17). *Recommended:* accept; it is disclosed in every report. Alternative: make the issuer simulator consult a "challenge requested" flag on the checkout event — changes P1's plans and calibration; deferred to P4 if needed.
3. **BIN as a hold target.** A BIN hold stores the 6-digit BIN (not an identity; never on a route). Holding a whole BIN affects every cardholder of a synthetic issuer (24 BINs), so the BIN hold applies to small amounts (≤ $5) only and lasts 60 min. *Recommended:* accept; the evaluation reports BIN-hold false declines separately (`byPolicy`).
4. **First decision wins per (checkout, policy).** R2's key means a checkout decided in shadow is never re-decided after a later promotion (unlike ATO's per-outcome keys). *Recommended:* accept; promotions apply to new checkouts. Documented.
5. **Agent telemetry residue.** Reviews run the full base-agent loop: pattern memory, long-term insights, trajectory observations, ACTIVE_LEARNING cases and safety verdicts on the shared partition stay outside runId cleanup (ATO-2 M1). The input carries no identity, so the residue carries none; 12b inspects it. *Recommended:* accept as a known limit (identical to ATO-2's accepted ruling).
6. **R5 deferral.** See ruling 19. *Alternative:* wire a `payments` domain weight with a domain filter on the seller readers now — needs the user's approval because it changes existing non-payments agents; recommended only with P3's merchant-attributable signals.

## Self-review (writing-plans checklist)

**Spec coverage:**

| Spec / brief item | Task |
|---|---|
| §6 `PAYMENTS_PACK` four policies, shadow, via the existing bootstrap; 30 → 34; idempotent; never overwrites a mode | 2, 12b (ruling 2) |
| §6 executor mode semantics; shadow → would-have only; kill switch / null / unreadable controls or mode → shadow | 4 (ruling 3) |
| R2 "executed" defined; payments tables only, proven by a recording-db test | 4 (ruling 4) |
| §1 / R2 liability carrier and amount at risk on every record | 3, 4, 5 (ruling 5) |
| R2 idempotent per (checkout, policy) | 4 (ruling 6) |
| R2 velocity hold time-boxed, target kind, never a raw identity value | 3, 4 (ruling 8) |
| §4 `pay_actions` (+ `pay_holds`), runId + simulated, migration 027, init block, boot without it, cleanup | 1, 5 (ruling 20) |
| §4 agent score beside the deterministic score, versioned | 7 (ruling 14) |
| §6 / R3 grey-zone agent: adapter, grey only, real LLM, raise-only, private scope, code-only fail-open, bounded reads | 6, 7 (rulings 12–16) |
| R3 prompt guard test (pan-guard + identity scan) | 6 (ruling 13) |
| R3 caps: per-run, hourly, dollar cap via the existing cost mechanism; off by default | 7 (ruling 15) |
| R4 prevention evaluation metrics per policy and per pattern; calibration seeds select; held-out 1501–1506 once | 8, 9 (rulings 17–18) |
| R4 stolen_card / reshipping_ring weakness is a baseline | 8 config limitations, 12a docs (ruling 18) |
| R5 risk-profile wiring decided, readers proven | 5 (ruling 19) |
| §10 / R7 actions on the Overview (open counts), admin Checkouts masked, no new WS event | 10, 11 (ruling 21) |
| §11 unit, adversarial money/mode/identity paths, integration, live | 3–11, 12a, 12b |
| R8 paid ≤ $2, controller-only, caps visible | 12b (ruling 23) |
| R9 Task 0 snapshots, BASE, serial implementers, file:line citations, ≤ 16 tasks | Task 0, ruling 1 |
| §12 global constraints | Global Constraints |

**Lessons applied:** leaks on open routes / WS / logs / prompts (whitelists in Task 10, identity scans in Tasks 4, 6, 10, 12a/12b); failure isolation and boot without migration (Tasks 1, 5, 10); non-vacuous tests (every scan asserts real data first: Tasks 6, 8, 10, 12a); single definitions (core `actions.js`, `POLICY_BY_ACTION`, `private-agent-view.js`, `killSwitchOn` reused); interfaces verified against `main` @ `81ff8b3` with file:line (Task 0 list, Interfaces blocks); label wall (ruling 25); `db_ops.query` ordering (every limited read bounds a time field: Task 4 store tests assert the WHERE clauses); fail-closed (modes → shadow) vs fail-open (agent → deterministic stands) chosen explicitly (rulings 3, 16); money and mode paths adversarial (Tasks 3, 4); held-out seeds spent once with a write-once guard (Task 9).

**Placeholder scan:** every code step has complete code or an exact edit with its anchor; the generated files of Task 9 come from the specified CLI with acceptance rules fixed beforehand; real-world numbers come from 12b. The integration file in 12a is specified case by case, with its setup copied from `payments-1.integration.js` and its read-only registry / controls from `ato-2.integration.js:76-83,105`.

**Type and name consistency:**
- `PAYMENTS_POLICY_IDS` / `POLICY_BY_ACTION` (Task 2) are used by the executor (4), evaluation (8), metrics (8), API (10) and UI labels (11).
- `ACTIONS` / `OUTCOMES` / `HOLD_KINDS` / `LIABILITY_CARRIERS` / `PREVENTION_STATE_OF` (Task 3) match the executor rows (4), the overview summary (10) and the UI labels (11).
- `PaymentsExecutor.decide({ checkout, score, band, basis, raw })` / `settleLiability(checkout)` (4) are called by `PaymentsPrevention.onCheckout` / `onIssuer` / `onReviewSettled` (5, 7).
- Reviewer contract `enqueue({ checkoutId, runId, raw }, onSettled)` with `{ status, verdict? , reason? }` (5) is implemented by `PaymentsGreyReviewer` (7).
- `buildReviewContext` / `reviewInput` / `runWithReview` (6) are used by `review.js` (7).
- `ScoreStore.setAgent` (7) writes the `agent` block read by `summarizeScores` and `agentView` (10).
- `PREVENTION_STATUS_KEYS` / `REVIEW_STATUS_KEYS` (10) match `PaymentsPrevention.status()` (5, 7) and `PaymentsGreyReviewer.status()` (7), pinned by tests.
- `replayPaymentsPlan({ …, prevention })` (8) uses `PaymentsIngestion.setPrevention` and the `preventionTimeoutMs` option (5).
- `PAY_PREVENTION_SELECTION_SEEDS` / `PAY_PREVENTION_HELD_OUT_SEEDS` (8) are used by the CLI (8, 9) only; the selection module never names the held-out seeds (9).
