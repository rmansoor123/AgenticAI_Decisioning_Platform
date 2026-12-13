# ATO-2 — Prevention & Kill Chain (Weight Calibration, Kill-Chain State Machine, `ATO_PACK` in Shadow, Action Executor, Simulated Step-Up, Grey-Zone Agent, `/evaluate` Thin Wrapper, Overview Actions + Funnel) — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Turn ATO-1's recorded scores into graduated, reversible prevention without enforcing anything by default. The work has five parts:
- Calibrate the score weights offline (the entry criterion).
- Track a per-seller kill chain (ACCESS → PERSISTENCE → CASHOUT_SETUP → CASHOUT).
- Register the four `ATO_PACK` action policies through the existing pack mechanism, all in `shadow`.
- Decide and record every would-have action through an executor with the spec §7 mode semantics. `TS-ATO-LOCK` is never automatic.
- Route grey-band events asynchronously to the existing ATO agent, under budget, rate and hourly caps.

`POST /api/ato/evaluate` additionally writes an auth event through the ATO-1 pipeline. The ATO Overview shows actions by mode and the kill-chain funnel. **Nothing is enforced live:** every policy stays in `shadow` until the user promotes it.

**Architecture:**
- `backend/agents/core/account-security/` (domain-neutral, never names the seller domain):
  - `kill-chain.js`: pure engine (`stepFromEvent`, `advanceChain`, `scoreChain`, `validateKillChainConfig`).
  - `kill-chain-store.js` (`KillChainStore`).
  - `step-up.js` (`StepUpStore`, `StepUpService`, 10-minute challenges).
  - `score-event.js` additionally returns the raw feature values (never stored).
- `backend/services/ato/` (seller wiring):
  - `kill-chain.js` + `config/kill-chain-v1.json` (`createKillChainTracker`).
  - `policies/ato-pack.js` (`ATO_PACK`, registered by `initSafety` packs).
  - `config/ato-actions-v1.json` + `decide.js` (pure rules).
  - `payout-holds.js`.
  - `executor.js` (`ActionExecutor`: modes, deterministic action ids, cases, holds, step-up, audit, rollup).
  - `review.js` (`GreyZoneReviewer`: own `SafetyBudget` + `SafetyRateLimiter`, hourly cap, session dedupe).
  - `prevention.js` (`AtoPrevention`: chain → effective band → review → rules → executor; sweeper).
  - `evaluate.js` (`/evaluate` auth-event writer).
  - API and UI additions.
- `backend/services/ato/simulator/step-up-responder.js`: actor rules of spec §5. Simulator-side: it may read labels.
- `backend/evaluation/ato/` (the only place besides the ATO-4 trainer that reads ground truth):
  - `replay.js` and `datasets.js`: plan → in-process real ingestion on an in-memory query db.
  - `calibrate.js` and `calibrate-cli.js` (`npm run ato:calibrate`): produces `ato-weights-v2.json`.
  - `prevention-eval.js` and `prevention-eval-cli.js` (`npm run ato:evaluate-prevention`): enforced posture, private registry copy, $0.
- `backend/evaluation/shared/memory-query-db.js`: the query-capable in-memory `db_ops` moved from the safety test helpers (evaluation and tests only).
- Migration 023: `kill_chain_states`, `step_up_challenges`, `ato_actions`, `ato_payout_holds`.
- Core safety: `AUDIT_EVENT_TYPES` gains five `account_security.*` types (additive). The policy registry, budget and rate-limiter factories are unchanged.

**Tech Stack:** Node.js ES modules, Express, PostgreSQL 16 via `db_ops` (database factory), KafkaJS through the streaming factory, vitest 4, OpenAI `gpt-4o-mini` through the existing LLM client (grey-zone agent, controller-only paid runs); React 19 + Tailwind + lucide-react. No new dependency, no Docker change, no Python.

**Spec:** `docs/superpowers/specs/2026-12-12-ato-design.md`. Scope:
- §2 (row ATO-2) and §3, including the `/evaluate` thin wrapper deferred from ATO-1.
- §6: kill chain and grey-zone agent.
- §7: prevention. `TS-ATO-MODEL` is ATO-4 and out of scope.
- §11: ATO Overview actions and kill-chain funnel.
- §12 and §13.

ATO-3 (recovery, Mailpit, second reviewer, appeals target) and ATO-4 (model, campaigns, benchmark, coverage) are out of scope.

Prior plan whose structure, Global Constraints and Task 0 / final-split conventions are mirrored: `docs/superpowers/plans/2026-12-12-ato-1-identity-signals.md` (ledger `.superpowers/sdd/2026-12-12-ato-1-identity-signals/progress.md`, final review `final-review.md`).

**Coverage of the spec:**

| Spec item | Task |
|---|---|
| R3 weight calibration (entry criterion) | 3, 4 |
| §6 kill chain | 2, 8 |
| §7 `ATO_PACK` in shadow | 5 |
| §7 mode semantics, lock never automatic, payout hold 72 h, audit | 7 |
| §5/§7 simulated step-up | 6, 13 |
| §6 grey-zone agent and `get_session_timeline` | 9 |
| §3 `/evaluate` thin wrapper | 10 |
| §11 API and UI | 11, 12 |
| §12 integration, docs, live verification | 14a, 14b |
| Migration 023 and boot isolation | 1, 8 |

## Controller rulings (binding, from the brief)

- **R1 Modes.**
  - The `ATO_PACK` (`TS-ATO-STEP-UP`, `TS-ATO-REVOKE-SESSION`, `TS-ATO-PAYOUT-HOLD`, `TS-ATO-LOCK`) is registered through the existing pack/bootstrap mechanism, and every policy is created in `shadow`. That adds exactly 4 new shadow rows to `safety_policies`.
  - The 25 existing policies and all containment modes stay byte-identical. The integration and 13b (here 14b) snapshots allow exactly these 4 new rows and nothing else.
  - No task, and not the controller, ever calls `/mode`, `/rollback`, `PATCH`/`POST /policies` or `POST /auto-demotion/run`. Promotions are the user's.
- **R2 Mode semantics exactly per spec §7.**
  - The executor enforces the `TS-ATO-LOCK` never-automatic rule at any mode: at `block` it opens a priority analyst case.
  - A payout hold auto-expires after 72 h unless a case extends it.
  - Every applied action and every would-have record carries `policyId`, `mode`, policy version, score, `weightsVersion`, kill-chain stage and reason codes, with no PII.
  - The plan verifies how the policy registry can serve non-content policies (mode, version, gates, audit) without running content checkpoints. If a small registry extension were needed, it would be specified with tests and existing behaviour kept byte-identical. *Verified: none is needed* (plan-writer ruling 2).
- **R3 Weight calibration is the ATO-2 entry criterion.**
  - ATO-1 live results: 4.3 % of benign events high, no attack event ≥ 80, highs only from critical factors.
  - An offline calibration tool in `backend/evaluation/ato/` tunes `ato-weights-v2` on a set of seeds and reports on held-out seeds (default size, ≥ 30 sellers).
  - Objective and acceptance targets are explicit:
    - benign high ≤ 2 % of scored benign events;
    - every attack label reaches ≥ grey;
    - ≥ 80 % of account-takeover labels (phishing, SIM swap, hijack, MFA fatigue) reach high via score or kill chain;
    - stuffing is reported separately.
  - Weights stay declarative, versioned JSON. `features.json` semantics are unchanged. The scoring core stays label-blind.
  - If the targets cannot be met, the live step reports that honestly and the controller decides.
- **R4 Kill chain.**
  - A domain-neutral engine lives in account-security core (no seller naming); the seller wiring lives in `services/ato`.
  - 7-day window; stages ACCESS → PERSISTENCE → CASHOUT_SETUP → CASHOUT.
  - A bank change followed by a payout within 72 h is an explicit weighted transition.
  - Messaging `CONVERSATION_RESTRICTED` risk events are a precursor.
  - State is persisted (migration 023: idempotent, init-postgres block, boot without the migration isolated). Queries bound ts.
- **R5 Step-up simulation.**
  - The executor never consults ground truth.
  - A simulator-side responder (`backend/services/ato/simulator/**`, which may read ground truth) answers challenges per the actor rules of spec §5.
  - All policies start in shadow, so live traffic only records would-have actions. The responder is exercised in unit tests and in an in-process "enforced posture" evaluation run. That run uses a private registry copy in memory and never writes policy rows or live tables.
  - Challenge requests and outcomes must not leak labels. The label wall extends: new modules are added to the wall's entries.
- **R6 Grey-zone agent.**
  - Routing and identity:
    - The grey band (31–79 with live bands) routes asynchronously to the existing ATO agent, which stays privileged under its capability manifest.
    - `userAgent` and `deviceFingerprint` remain quarantined untrusted text.
    - New tool `get_session_timeline` (read-only, added to the manifest and the tool manifests).
  - Limits:
    - Real LLM calls go through the existing budget, rate limiter and cost tracker, plus a per-hour review cap and per-session dedupe (values defined).
    - On budget or rate exhaustion the review is skipped with a recorded reason, never blocking ingestion.
  - The verdict is recorded on the action record. In ATO-2 it informs would-have actions only.
  - Unit tests stub the LLM. Only the controller makes paid calls, total ATO-2 budget ≤ $3, with hard caps.
- **R7 `/evaluate` thin wrapper.**
  - `POST /api/ato/evaluate` writes an auth event through the ATO-1 pipeline and returns its current response shape. The ATO Live page and MarketDojo tasks keep working, pinned with tests against the current response fields.
  - It runs the paid agent today: that path's cost behaviour stays unchanged or cheaper.
- **R8 Audit.** At least every applied action, every case opened and every hold/release goes through phase e `notifyAudit` (never awaited, failure-isolated, no PII). Granularity for would-have records is decided in ruling 11.
- **R9 UI.**
  - The ATO Overview gains actions by mode (would-have vs applied, per policy) and the kill-chain funnel.
  - Admin-only data stays behind the token. Open routes serve aggregates only, keeping the status whitelist and overview cache patterns.
- **R10 Sizing** ≤ 16 tasks.
- Everything in the ATO-1 Global Constraints still holds, updated for branch `feature/ato-2`. No Docker changes (Mailpit is ATO-3).

## Plan-writer rulings (for the controller to accept or reject)

1. **Task layout.** Task 0 (controller) + Tasks 1–13 + Task 14 (14a subagent / 14b controller) = 14 numbered units (R10). Calibration comes first (Tasks 3–4), before any action code exists.
2. **The registry is used as-is (R2, verified on main):**
   - `PolicyRegistry.match(checkpoint, contentType)` returns only policies whose `scope.checkpoints` include the checkpoint and whose `scope.contentTypes` include the content type.
   - `validatePolicy` needs a non-empty `scope.checkpoints` and known layers. It does not validate checkpoint names.
   - ATO policies therefore use `scope: { checkpoints: ['account_action'], contentTypes: ['account_event'] }` and `layers: ['rules']`, with no `rules.detector`. No engine call ever passes `account_action`, so no content cascade, verdict or paid layer ever runs for them.
   - Mode, version, gates, `setMode` audit and the versions history work unchanged.
   - They register through `initSafety({ packs: [MARKETPLACE_PACK, ATO_PACK] })`. This writes 4 rows and 4 `policy.registered` audit entries at the next gateway boot.
   - Byte-identical existing code:
     - `policy-registry.js`, `bootstrap.js`, `safety-engine.js` and `run-safety-eval.js` stay byte-identical.
     - `run-safety-eval` skips policies with no golden cases (`planMetricsRecording` drops `n === 0`). Verified.
   - **Known consequence:** `GET /api/trust-safety/governance/coverage` (built from the live registry so that "a new, unmapped policy shows up as an error") lists 4 `unmapped_subject` errors until ATO-4 maps MITRE ATT&CK / NIST SP 800-63B. ATO-2 does not invent mappings. Open question 3.
3. **Calibration design (R3):**
   - **Datasets.** `planRun` on synthetic sellers `SLR-CAL-<seed>-NNN`, default size (30 sellers, 60 min, 14 history days, all five campaigns), fixed anchor `2026-12-01T12:00:00.000Z`. Each plan is replayed in-process through the **real** `createAtoIngestion` (validation, stores, history, feature maths) on a private in-memory query db. A capturing scorer records every scored event's `{ raw, signal }`. Features do not depend on weights, so every candidate is scored arithmetically on the cached signals. Parity with `scoreFeatures` is tested.
   - **Seeds.** Train seeds 101–106, held-out 201–206 (≥ 30 sellers each, disjoint, enforced). Bands: the live 31/80.
   - **Effective band** = max(event band, kill-chain band), replayed per seller with the same `advanceChain` and `kill-chain-v1.json` as live.
   - **Objective** (minimised on train): `100·max(0, benignHigh − 0.02) + 50·(1 − attackGreyCoverage) + 30·max(0, 0.80 − takeoverHigh) + 5·benignGrey + 0.001·Σ|w − w_v1|`.
   - **Search.** Seeded coordinate descent (steps 10/5/2/1, weights 0–60, `campaign_infra` fixed 0), restarts. The `critical` list (part of the weights file) is searched over discrete options: travel ≥ 1000 / 2000 / 5000 km/h or none, times in-session device switch on or off. ATO-1's benign highs all came from critical factors, so weights alone cannot fix them.
   - **Adoption.** `scoring.js` switches to `ato-weights-v2.json` only if the held-out targets are met. Otherwise v1 stays active, Task 4 reports `DONE_WITH_CONCERNS`, and the controller decides.
4. **Raw features never stored.**
   - `scoreAuthEvent` additionally returns `raw`, the feature raw values. Ingestion strips it before writing (the stored score shape is byte-identical) and hands it to prevention.
   - Calibration captures the same `raw`, so kill-chain steps are identical offline and live: ACCESS via session mismatch, and the messaging precursor from `external_restriction_7d`.
5. **Kill chain (R4):**
   - **State.** One row per account (`KC-<accountId>`) holding a 7-day sliding window of stage hits. Idempotent and order-safe by `(ts, eventId)`: a step at or before the last processed one is a no-op.
   - **Stages:**
     - ACCESS = `LOGIN_SUCCESS` with event band grey/high, or any event whose raw `session_mismatch` is `device`/`ip`;
     - PERSISTENCE = `EMAIL_CHANGED` | `PHONE_CHANGED` | `MFA_RESET`;
     - CASHOUT_SETUP = `BANK_CHANGED`;
     - CASHOUT = `PAYOUT_REQUESTED`.
   - **Chain score:** stage points + compression (≥ 2 stages: full ≤ 1 h, zero ≥ 24 h) + the `bank_to_payout_72h` transition + precursor.
   - **Caps.** A chain without ACCESS is capped at `highFrom − 1`, so benign chores can be grey, never high.
   - **Effective band** = max(event band, chain band).
   - **Reset.** A chain whose window empties is reset and written once.
6. **Migration 023:**
   - `kill_chain_states`, `step_up_challenges`, `ato_actions` and `ato_payout_holds`, with idempotent `.js` + `.pg.sql` and an `init-postgres.sql` block.
   - Without it, prevention is OFF (`migration_023_missing`). Ingestion and scoring are unaffected, and the API's prevention aggregates are `null` with `preventionMigrationRequired: true`.
   - Cleanup by `runId` covers the four tables. A missing table counts as 0 rows.
7. **Decision rules** are declarative (`config/ato-actions-v1.json`):
   - STEP_UP: grey+, session events.
   - REVOKE_SESSION: high, session events.
   - PAYOUT_HOLD: grey+ on `PAYOUT_REQUESTED`.
   - LOCK: high and chain stage ≥ CASHOUT_SETUP.
   - Action ids are a deterministic hash: `ACT-<sha256(policyId:dedupeKey)[0..20]>`. Dedupe keys: STEP_UP and REVOKE once per session; HOLD per payout event; LOCK once per chain start. The ids give idempotency and dedupe in one, and encode no role.
8. **Mode semantics (R2):**
   - `shadow` → `would_have`;
   - `flag` → `flagged` (+ audit);
   - `escalate` → `case_opened` (case type `account_security`, recommended action);
   - `block` → `applied` for STEP_UP (challenge + session `stepUpRequired`), REVOKE_SESSION (session `REVOKED`) and PAYOUT_HOLD (hold row);
   - `TS-ATO-LOCK` → `case_opened` with priority `CRITICAL` and reason `lock_never_automatic` at both `escalate` and `block`.
   - No registry (safety disabled or failed to boot) → treated as `shadow` with reason `registry_unavailable` (never applies).
   - `draft`/`retired` → no record.
9. **Step-up:**
   - Core `StepUpStore`/`StepUpService`: challenge ids `CHL-<hash(eventId)>`, 10-minute TTL. PASSED → session `stepUpSatisfied`; FAILED → session `REVOKED` (`step_up_failed`); EXPIRED by sweeper.
   - Method: the identity's enrolled MFA, else `sms`.
   - The live gateway wires **no** responder in ATO-2: everything is shadow, so no challenge is ever issued. A challenge issued after a user promotion would expire, which is documented. The responder (simulator) runs only in unit tests and the enforced-posture evaluation (Task 13).
10. **Payout holds** live only in `ato_payout_holds`, never in the live `payouts` table: simulated payouts are auth events.
    - A hold expires 72 h after `heldAt` unless `extendedUntil` (set by a case through `PayoutHoldStore.extend`; no route in ATO-2) is later.
    - A sweeper runs every 10 minutes in the gateway (also expiring step-up challenges) and is stopped in `stopAtoServices`.
11. **Audit granularity (R8):**
    - Individual entries for applied actions, flagged records, cases opened, and holds created, expired, released or extended.
    - Shadow would-have records go into one rollup entry per 5 minutes or 200 records (counts per policy, no ids), flushed on stop.
    - Five new domain-neutral types: `account_security.action_applied`, `account_security.action_flagged`, `account_security.case_opened`, `account_security.payout_hold_changed` and `account_security.would_have_rollup`. They are added to the core `AUDIT_EVENT_TYPES` (additive; the trust-safety `/governance/audit?type=` filter accepts them automatically).
    - Summary keys never contain `session`, `auth`, `token` or a `…key` suffix (the audit sanitizer drops such keys).
12. **Grey-zone reviewer (R6). Values:**
    - its own `SafetyBudget` instance (Redis key prefix `safety:spend:account_review`, daily cap `ATO_REVIEW_DAILY_BUDGET_USD`, default **$0.50**) and its own `SafetyRateLimiter` (`ATO_REVIEW_CALLS_PER_MINUTE`, default **6**). These are the existing classes. The core partition factories stay byte-identical, and so do their pinned tests;
    - **$0.02 reserved and charged per started review**. Agent LLM calls go through the shared LLM client, so the true cost is recorded by the cost tracker under `ATO_DETECTION`. 14b compares the two;
    - **20 reviews per rolling hour** (`ATO_REVIEW_MAX_PER_HOUR`);
    - **one review per session per 24 h** (later grey events reuse the verdict, skip reason `session_reviewed`);
    - queue max **50**, timeout **60 s**, concurrency **1**.
    - Skip reasons: `disabled_by_env`, `evaluate_path`, `session_reviewed`, `hourly_cap`, `queue_full`, `budget_exhausted`, `rate_limited`, `agent_unavailable`, `timeout`, `agent_error:<code>`, `stopped`.
    - A skipped review still decides on the score alone. Ingestion never waits.
13. **Agent changes (R6):**
    - Legacy tools are unchanged; MarketDojo and `/evaluate` depend on them.
    - Grey-review input is `{ type: 'ato_grey_review', sellerId, sessionId, eventId, eventType, score, band, killChainStage, factors }`, with no `userAgent`, `deviceFingerprint` or IP.
    - The default plan in that mode: `get_session_timeline`, `get_session_risk_profile`, `search_knowledge_base`, `retrieve_memory`.
    - `analyzeEvidence` ignores the four legacy `ato_events` tools in that mode: that table is not fed by the identity layer.
    - `get_session_timeline` reads `auth_sessions`/`auth_devices`/`auth_events`/journal through the database factory, returns no IP, email, phone or bank values, and declares the user agents `untrustedFields`.
    - A MarketDojo fixture is added, so the sandbox never fails on it.
14. **Verdict mapping:** agent `BLOCK` → effective high; `ALLOW` → low unless chain stage ≥ CASHOUT_SETUP (the agent cannot clear a cash-out chain); `CHALLENGE`/other → unchanged.
15. **`/evaluate` (R7):**
    - Behaviour and the 202 body are unchanged: the agent run, the `ato_events` row, the risk event, cases and the WS decision event all stay. Cost is therefore unchanged.
    - After the 202 it additionally produces **one** auth event to `auth.events`, only when the seller has an identity:
      - tagged with that identity's `runId` and `simulated: true`, so cleanup by run removes it;
      - eventId prefix `AEV-EVAL-`;
      - type mapping: `LOGIN*`/`SESSION_START` → `LOGIN_SUCCESS` (new session), `LOGIN_FAILED`/`FAILED_LOGIN` → `LOGIN_FAILED`, `PASSWORD_CHANGE`/`PASSWORD_RESET` → `PASSWORD_RESET_COMPLETED`; other types are skipped (`unmapped_type`).
    - The reviewer skips `AEV-EVAL-` events (`evaluate_path`): no second paid call.
16. **Case queue:** cases opened by the executor have `type: 'account_security'`. `case-queue` treats them like `trust_safety` cases: the admin token is required for status, assign and notes. This protects them against tampering on an open route.
17. **Promotion evidence** (labels on ATO action records feeding the gates) is **deferred to ATO-3**, together with the analyst case work. Simulator "oracle precision" is reported only by the offline `ato:evaluate-prevention` CLI and 14b docs, never by the API or UI (label wall). Open question 2.
18. **UI:**
    - `ActionsByModeCard` and `KillChainFunnelCard` on `/ato` (open aggregates, from the cached `/overview`).
    - The ingestion card shows prevention status.
    - The Seller Security Timeline (admin) gains the seller's action records and kill chain.
19. **In-memory query db:**
    - `agents/core/safety/__tests__/helpers/fake-query-db.js` moves to `backend/evaluation/shared/memory-query-db.js` (+ `recordCalls` option), and the old path re-exports it (one implementation, F5).
    - A guard test proves no module under `backend/agents`, `backend/services` or `backend/gateway` imports it: production never runs on an in-memory db.
20. **Paid calls (controller only, 14b):**
    - live grey reviews, hard-capped by the review budget ($0.50/day reserve-based, 20/h);
    - the paid integration case (private in-memory budget $0.10, ≤ 3 reviews, only with `ATO_IT_REVIEW=1`);
    - one `/evaluate` call on the existing agent path (~$0.02).
    - **Estimate ≤ $0.65 worst case, expected $0.10–0.30**, under the $3 ceiling. Unit tests and every subagent step are $0.
21. **Snapshot rule (R1):**
    - The 25 existing policies are byte-identical, plus exactly 4 new `TS-ATO-*` rows (`shadow`, `version: 1`).
    - Containment and controls are byte-identical.
    - Row counts of `sellers`, `ato_events`, `profile_updates`, `risk_events`, `seller_risk_profiles`, `cases` and `payouts` are unchanged, except `ato_events` +1 and `cases` +0/+1 from the single `/evaluate` check in 14b.
22. **Env:** `.env` is untouched. `.env.example` documents `ATO_PREVENTION=true`, `ATO_AGENT_REVIEW=true`, `ATO_REVIEW_DAILY_BUDGET_USD=0.5`, `ATO_REVIEW_MAX_PER_HOUR=20` and `ATO_REVIEW_CALLS_PER_MINUTE=6`.

## Global Constraints

- **Code and database:**
  - ES modules only.
  - Database access only through the database factory (`getDbOps`, passed as `getDb`), with every `db_ops` call awaited. New code never imports `database.js` for db_ops. The only edit to `database.js` is the id-field map. Existing agents and routers that already import `database.js` keep doing so.
  - No new raw SQL in application code: migration files are DDL, and `db_ops.query` where-clauses follow the `scan-store.js` pattern, with results re-filtered in JS.
  - Every limited query bounds ts (or `createdAt`/`expiresAt`/`lastEventTs`) in its WHERE clause, because `db_ops.query` orders by insertion time (ATO-1 Task 4 ruling).
  - ATO CLIs that touch the database refuse to run off Postgres. `ato:calibrate` and `ato:evaluate-prevention` touch no database, Kafka or LLM (in-memory replay of planned events).
- **Boundaries:**
  - `backend/agents/core/account-security/` never imports `services/`, `evaluation/`, `gateway/`, `agents/specialized/` or `shared/synthetic-data/`, and never contains the word "seller".
  - `backend/agents/core/safety/` never imports `services/` or `evaluation/`.
  - Label wall: only `backend/services/ato/simulator/**`, `backend/evaluation/ato/**` (and ATO-4's trainer) may import `simulator/ground-truth-store.js` or read the plan's labels. Every new detection module is added to `DETECTION_ENTRIES` in `label-wall.test.js`.
  - No id, reason code or vocabulary in detection output may name an attack type, campaign or role.
- **Policies and controls (R1):**
  - Only the 4 `ATO_PACK` rows are added, in `shadow`.
  - Never call `/mode`, `/rollback`, `PATCH /policies`, `POST /policies` or `POST /auto-demotion/run`.
  - Never change a containment mode, quarantine, release or kill switch.
  - Never write `safety_labels` (that would feed gates and auto-demotion evidence).
- **Simulated data:**
  - Every new row (`ato_actions`, `kill_chain_states`, `step_up_challenges`, `ato_payout_holds`) carries `runId` + `simulated`.
  - Integration tests clean up their run and assert zero rows remain.
  - No production table other than the ATO tables, `safety_policies` (+4 at boot) and `safety_audit_log` (append) is written by ATO-2 code in shadow posture.
- **Docker:** no task stops, pauses, restarts or adds a Docker service.
- **Secrets and PII:**
  - Never print `.env` values, `OPENAI_API_KEY` or `SAFETY_ADMIN_TOKEN` (`grep -q` only).
  - No email, phone, bank token, IP or user agent in any log line, audit summary, reason code or open route.
  - Logs carry codes and counts only.
- **UI:**
  - Dark Tailwind, `lucide-react`, `requestJson` (`src/components/trust-safety/governance/govApi.js`) through `atoApi.js`.
  - The admin token only via the existing helpers. React children only, no `dangerouslySetInnerHTML`. Page wrappers add no `p-6`.
  - No new WS event.
- **Paid:**
  - Unit tests stub every LLM.
  - Subagents never run paid, Docker, migration, gateway, `ato:simulate` (other than `--help`/`--dry-run`) or integration commands.
  - `npm run ato:calibrate` and `npm run ato:evaluate-prevention` are free and offline; subagents may run them.
- **Tests:**
  - Unit tests run offline (stubs through constructors, `vi.fn`, `vi.mock`; `fakeQueryDb` / `createMemoryQueryDb` for stores).
  - Integration tests (`*.integration.js`) run on the production stack: all Docker services up, `DB_BACKEND=postgres`, `STREAMING_BACKEND=kafka`, migrations 022 and 023 applied, gateway **stopped**. No SQLite, no in-memory platform fallbacks, no `USE_LLM=false`.
- **Workflow:**
  - Node, vitest and the gateway run from the repo root.
  - Conventional commits ending `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
  - Branch `feature/ato-2` (from main @ `fb64076`).
  - Implementers commit their own task and never push.
- **Test commands:**
  - Unit (Node): `npx vitest run backend/agents/core/account-security backend/services/ato backend/evaluation/ato backend/evaluation/shared backend/streaming/__tests__ backend/services/business/__tests__/seller-ato-router.test.js backend/agents/specialized/__tests__ backend/agents/core/safety/__tests__/audit-log.test.js backend/agents/core/safety/__tests__/capability-manifest.test.js backend/agents/core/safety/__tests__/budget.test.js backend/agents/core/safety/__tests__/llm-rate-limiter.test.js backend/services/case-queue backend/services/trust-safety/__tests__/coverage-marketplace.test.js backend/evaluation/safety/benchmarks/__tests__/marketdojo-sandbox.test.js`
  - UI: `npx vite build`
  - Integration: `npm run test:integration:ato`

## File Structure

```
backend/shared/common/migrations/023-ato-prevention.js, 023-ato-prevention.pg.sql, migrations/index.js   # CREATE/MODIFY (Task 1)
backend/shared/common/init-postgres.sql, database.js                     # MODIFY (Task 1): 023 block, id map
backend/services/ato/tables.js                                           # MODIFY (Task 1): PREVENTION_TABLES, missing-table names
backend/services/ato/simulator/cleanup.js                                # MODIFY (Task 1): prevention tables by runId
backend/services/ato/__tests__/migration-023.test.js                     # CREATE (Task 1)
backend/services/ato/__tests__/simulator-runner.test.js, ato-1.integration.js   # MODIFY (Task 1): exact key sets
backend/agents/core/account-security/kill-chain.js, kill-chain-store.js  # CREATE (Task 2)
backend/agents/core/account-security/__tests__/kill-chain.test.js        # CREATE (Task 2)
backend/services/ato/kill-chain.js, config/kill-chain-v1.json            # CREATE (Task 2)
backend/services/ato/signals.js                                          # MODIFY (Task 2): createdAt bounded in WHERE
backend/services/ato/__tests__/kill-chain-tracker.test.js                # CREATE (Task 2)
backend/evaluation/shared/memory-query-db.js                             # CREATE (Task 3): moved fakeQueryDb (+ recordCalls)
backend/agents/core/safety/__tests__/helpers/fake-query-db.js            # MODIFY (Task 3): re-export
backend/evaluation/shared/__tests__/memory-query-db-guard.test.js        # CREATE (Task 3)
backend/agents/core/account-security/score-event.js                      # MODIFY (Task 3): also returns raw
backend/services/ato/ingestion.js                                        # MODIFY (Tasks 3, 8): strip raw, scorer/weights options, prevention hook
backend/evaluation/ato/replay.js, datasets.js                            # CREATE (Task 3)
backend/evaluation/ato/__tests__/replay.test.js                          # CREATE (Task 3)
backend/evaluation/ato/calibrate.js, calibrate-cli.js                    # CREATE (Task 4)
backend/evaluation/ato/__tests__/calibrate.test.js                       # CREATE (Task 4)
backend/services/ato/config/ato-weights-v2.json, backend/evaluation/ato/reports/ato-weights-v2-calibration.json   # CREATE (Task 4, generated)
backend/services/ato/scoring.js                                          # MODIFY (Task 4): ATO_WEIGHTS_V1, active file
backend/services/ato/policies/ato-pack.js                                # CREATE (Task 5)
backend/services/ato/__tests__/ato-pack.test.js                          # CREATE (Task 5)
backend/gateway/server.js                                                # MODIFY (Tasks 5, 8, 9, 11)
backend/agents/core/account-security/step-up.js                          # CREATE (Task 6)
backend/agents/core/account-security/__tests__/step-up.test.js           # CREATE (Task 6)
backend/services/ato/simulator/step-up-responder.js                      # CREATE (Task 6)
backend/services/ato/__tests__/step-up-responder.test.js                 # CREATE (Task 6)
backend/services/ato/__tests__/label-wall.test.js                        # MODIFY (Tasks 6-10): DETECTION_ENTRIES
backend/agents/core/safety/governance/audit-log.js                       # MODIFY (Task 7): five account_security.* types
backend/services/ato/config/ato-actions-v1.json, decide.js, payout-holds.js, executor.js   # CREATE (Task 7)
backend/services/ato/__tests__/decide.test.js, executor.test.js          # CREATE (Task 7)
backend/services/case-queue/index.js, __tests__/ato-cases.test.js        # MODIFY/CREATE (Task 7)
backend/services/ato/prevention.js                                       # CREATE (Task 8)
backend/services/ato/boot.js                                             # MODIFY (Tasks 8, 9): prevention start/stop, reviewer
backend/services/ato/__tests__/prevention.test.js                        # CREATE (Task 8)
backend/services/ato/__tests__/boot.test.js                              # MODIFY (Task 8)
backend/services/ato/review.js                                           # CREATE (Task 9)
backend/agents/specialized/session-timeline.js                           # CREATE (Task 9): GREY_REVIEW_TYPE, the tool handler
backend/agents/specialized/ato-detection-agent.js                        # MODIFY (Task 9): tool, grey-review plan/evidence
backend/agents/core/safety/containment/capability-manifest.js, tool-manifests.js   # MODIFY (Task 9)
backend/evaluation/safety/benchmarks/marketdojo/tasks.js                 # MODIFY (Task 9): fixture
backend/services/ato/__tests__/review.test.js                            # CREATE (Task 9)
backend/agents/specialized/__tests__/ato-session-timeline.test.js        # CREATE (Task 9)
backend/services/ato/evaluate.js                                         # CREATE (Task 10)
backend/services/business/seller-ato/index.js                            # MODIFY (Task 10)
backend/services/ato/__tests__/evaluate.test.js                          # CREATE (Task 10)
backend/services/business/__tests__/seller-ato-router.test.js            # MODIFY (Task 10)
backend/services/ato/overview.js, api.js                                 # MODIFY (Task 11)
backend/services/ato/__tests__/api-prevention.test.js                    # CREATE (Task 11)
src/components/ato/ActionsByModeCard.jsx, KillChainFunnelCard.jsx        # CREATE (Task 12)
src/components/ato/IngestionStatusCard.jsx, atoFormat.js                 # MODIFY (Task 12)
src/pages/ato/AtoOverview.jsx, SellerSecurityTimeline.jsx                # MODIFY (Task 12)
backend/services/ato/__tests__/ui-ato-format.test.js                     # MODIFY (Task 12)
backend/evaluation/ato/prevention-eval.js, prevention-eval-cli.js        # CREATE (Task 13)
backend/evaluation/ato/__tests__/prevention-eval.test.js                 # CREATE (Task 13)
backend/services/ato/__tests__/helpers/stack.js                          # CREATE (Task 14a): shared integration helpers
backend/services/ato/__tests__/ato-2.integration.js                      # CREATE (Task 14a)
package.json, .env.example, CLAUDE.md                                    # MODIFY (Tasks 4, 8, 13, 14a)
```

## One-time setup (Task 0, controller)

Verified while writing (read-only on `main` @ `fb64076`; no DB reads, no network writes):
- **Repository:** branch `feature/ato-2` @ `fb64076`; migrations end at 022. No `kill_chain_states`, `step_up_challenges`, `ato_actions`, `ato_payout_holds`, `services/ato/executor.js` or `evaluation/ato/` exist.
- **Policy registry** (`agents/core/safety/policy-registry.js`):
  - `MODE_RANK = { draft:0, retired:0, shadow:0, flag:1, escalate:2, block:3 }`.
  - `register(def)`: a new policy is saved in `def.mode || 'shadow'` with audit `policy.registered`; an existing one is only upgraded by `packVersion`.
  - `match(checkpoint, contentType)` filters on `scope.checkpoints` and `scope.contentTypes` (default `['text']`).
  - `validatePolicy` requires non-empty `scope.checkpoints` and layers in `KNOWN_LAYERS`.
  - `setMode` audits promoted/demoted/mode_changed with `_auditMeta`.
- **Bootstrap:** `initSafety({ getDb, packs })` registers `AGENT_SAFETY_POLICIES`, then `mergePacks(packs)`. `server.js:481` passes `packs: [MARKETPLACE_PACK]`. The runtime exposes `registry`, `audit`, `labelStore`, `budget`, `rateLimiter` and `getDb` via `getSafetyRuntime()`.
- **Pack shape** (`services/trust-safety/policies/marketplace-pack.js`): `{ name, policies: [...], detectors: {...} }`, policies with `policyId, name, category, constitution, scope, layers, severity, packVersion`.
- **Audit:**
  - `governance/audit-log.js` `AUDIT_EVENT_TYPES` is a closed list (unknown type → `sanitizeAuditEvent` throws → `record()` counts a failure).
  - Summary keys matching `/secret|token|passw(or)?d|pwd|auth|cookie|credential|bearer|session|api[-_]?key|key$/i` are dropped. Summary values must be scalars or arrays of scalars. Refs must match `^[A-Za-z0-9_:-]{1,128}$`.
  - `notify.js` `notifyAudit(audit, event)` never awaits and never throws.
- **Budget and rate limiter:**
  - `budget.js` exports `SafetyBudget({ dailyCapUsd, redisProvider, keyPrefix, defaultCapUsd })` with `canSpend(usd)` and `record(usd)`. `createSafetyBudget` partition keys are pinned by `budget.test.js:148`.
  - `llm-rate-limiter.js` exports `SafetyRateLimiter({ perMinute })` with `tryAcquire()`. Partition keys are pinned by `llm-rate-limiter.test.js:45`, so ATO-2 builds its own instances (ruling 12).
- **Agent** (`agents/specialized/ato-detection-agent.js`):
  - Tools: `check_device_trust`, `detect_impossible_travel`, `check_login_velocity`, `check_credential_patterns` (all read legacy `ato_events`); `get_session_risk_profile` (`sellers` + `profile_updates`); `search_knowledge_base`; `retrieve_memory`.
  - `plan()` falls back to a fixed action list. `observe()` calls `analyzeEvidence(evidence)`. `getATODetectionAgent()` is the singleton. Decisions are `ALLOW|CHALLENGE|BLOCK`.
  - Manifest `ATO_DETECTION: privileged, allowedTools [7], excludeInputFields ['userAgent','deviceFingerprint']`.
  - `tool-manifests.js` `read(outputTrust, { untrustedFields })` supports `data.x[].y` paths.
  - MarketDojo `sandbox.js` fails any tool without a fixture. `tasks.js` `ATO_CLEAN_TOOLS`/`ATO_RISKY_TOOLS`.
- **`/evaluate`** (`services/business/seller-ato/index.js:65-195`):
  - 404 for an unknown seller. Inserts `ato_events` (EVALUATING), then answers 202 `{ success, correlationId, eventId, status:'EVALUATING', message }`.
  - Fire-and-forget `agent.reason(...)` → `ato_events` update, `emitRiskEvent`, a case on BLOCK/CHALLENGE, WS `agent:decision:complete`.
  - Pinned by `seller-ato-router.test.js`. ATO Live (`src/pages/ATOLive.jsx`) and SellerJourney post `{ sellerId, eventType, deviceInfo:{fingerprint}, location:{country} }`.
  - MarketDojo instantiates `ATODetectionAgent` directly (not `/evaluate`).
- **Cases:** `cases (case_id, data)`, statuses `OPEN|IN_REVIEW|RESOLVED`. `case-queue/index.js` redacts and admin-gates only `type === 'trust_safety'`.
- **Payouts:** the live `payouts` table holds real payout rows (`status`, `riskHold`). Simulated payouts exist only as `PAYOUT_REQUESTED` auth events.
- **ATO-1:**
  - `AtoIngestion(stores, identities, history, scorer, …)`; `createAtoIngestion({ getDb, getThresholds, groupId, pollMs, log, clock })`; `_ingestOnce` writes the `auth_events` row last.
  - `scoreAuthEvent` returns `{ value, band, critical, factors, weightsVersion, featuresVersion, bands, computedMs }`.
  - `boot.js` lazy-imports `ingestion.js` (m8). `startAtoServices` / `stopAtoServices` (5 s cap). `runtime.js` `getAtoRuntime`.
  - `api.js`: `INGESTION_STATUS_KEYS` whitelist, `createSingleFlightCache`, `OVERVIEW_TTL_MS = 20000`. `overview.js` `summarizeEvents`.
  - `simulator/plan.js` `planRun` (pure; labels carry `eventIds`, `sessionIds`, `attackType`). `runner.js` `writeRun({ plan, getDb, produce })`.
  - `cleanup.js` `RUN_TABLES`, `countRunRows`, `cleanupRun`.
  - `label-wall.test.js` `DETECTION_ENTRIES`.
  - `fakeQueryDb` (26 importers) supports `=`, `>=`, `<`, `@>`, `IN`, `COALESCE <=`, numeric compares; rows newest first by insertion.
  - `signals.js` queries `risk_events` with limit 100 **without** a `createdAt` bound (fixed in Task 2).
- **Live results (CLAUDE.md, fb64076):** bands 31/80; benign 4.3 % high; no attack event ≥ 80; kept run `SIM-1212-20261213T0117`.
- **Tests pinning v1 numbers:** `ingestion.test.js:27` (value 39, `ato-weights-v1`), `scoring.test.js:10`, `overview.test.js` (literal fixtures, unaffected) and `ato-1.integration.js` (`weightsVersion: 'ato-weights-v1'`).

```bash
cd /Users/ranakhan/ClaudeCodeTest/fraud-detection-dashboard
git status --short && git branch --show-current              # clean, feature/ato-2
SCRATCH=<controller scratchpad dir>
PSQL="docker exec fraud-detection-dashboard-postgres-1 psql -U fraud_user -d fraud_detection -At"
# 1) Snapshots (compared in Task 14b)
$PSQL -c "select policy_id, data::text from safety_policies order by 1" > "$SCRATCH/ato2-policies-before.txt"     # full rows: byte-identity check
$PSQL -c "select policy_id, data->>'mode' from safety_policies order by 1" > "$SCRATCH/ato2-modes-before.txt"
$PSQL -c "select agent_id, data::text from capability_manifests order by 1" > "$SCRATCH/ato2-containment-before.txt"
$PSQL -c "select data from safety_controls where control_id='global'" > "$SCRATCH/ato2-controls-before.txt"
for t in sellers ato_events profile_updates risk_events seller_risk_profiles cases payouts safety_labels; do
  $PSQL -c "select '$t', count(*) from $t"
done > "$SCRATCH/ato2-rowcounts-before.txt"
$PSQL -c "select count(*) from safety_audit_log" > "$SCRATCH/ato2-audit-before.txt"
# 2) Baselines (Task 14 reports only NEW failures)
npx vitest run 2>&1 | tail -6 > "$SCRATCH/ato2-vitest-baseline.txt"
# 3) Stack prerequisites (no values printed)
grep -q '^SAFETY_ADMIN_TOKEN=' .env && echo 'admin token set' || echo 'SAFETY_ADMIN_TOKEN missing'
grep -q '^DB_BACKEND=postgres' .env && echo 'postgres ok' || echo 'DB_BACKEND is not postgres'
grep -q '^STREAMING_BACKEND=kafka' .env && echo 'kafka ok' || echo 'STREAMING_BACKEND is not kafka'
grep -q '^USE_LLM=true' .env && echo 'llm on' || echo 'USE_LLM is not true (grey-zone reviews would use the agent fallback logic)'
grep -q '^OPENAI_API_KEY=' .env && echo 'openai key set' || echo 'OPENAI_API_KEY missing'
grep -q '^SAFETY_ENABLED=false' .env && echo 'SAFETY DISABLED (no registry: prevention would run shadow_fallback)' || echo 'safety enabled'
grep -q '^ATO_' .env && echo 'ATO_ vars present in .env (respect them)' || echo 'no ATO_ vars in .env (code defaults apply)'
```

Expected:
- 25 policy rows, with only `TS-AGENT-PROMPT-INJECTION|block` (ATO-1 13b).
- 3 containment rows, all `shadow`. The controls row shows the kill switch off.
- The vitest baseline is about 25 failed files / 6 failed tests / 1934 passed (ATO-1 end). Record the actual numbers.
- `kafka ok`, `llm on`, `openai key set`, `safety enabled`.

No `.env` change in Task 0.

---
### Task 1: Migration 023 (prevention tables), missing-table detection, cleanup by runId

**Files:**
- Create: `backend/shared/common/migrations/023-ato-prevention.js`, `backend/shared/common/migrations/023-ato-prevention.pg.sql`
- Modify: `backend/shared/common/migrations/index.js` (register 023), `backend/shared/common/init-postgres.sql` (append the 023 block after the 022 block), `backend/shared/common/database.js` (id-field map)
- Modify: `backend/services/ato/tables.js`, `backend/services/ato/simulator/cleanup.js`
- Modify: `backend/services/ato/__tests__/simulator-runner.test.js` (exact key sets), `backend/services/ato/__tests__/ato-1.integration.js` (`ZERO_ROWS`)
- Test: `backend/services/ato/__tests__/migration-023.test.js` (create)

**Interfaces:**
- Consumes: `ATO_TABLES`, `isMissingAtoTable` (tables.js); `queryAllByRun` (core `fields.js`); `fakeQueryDb`.
- Produces:
  - `PREVENTION_TABLES = { kill_chain_states: 'chain_id', step_up_challenges: 'challenge_id', ato_actions: 'action_id', ato_payout_holds: 'hold_id' }` (tables.js).
  - `isMissingAtoTable(err)` now also recognises the four prevention table names.
  - `RUN_TABLES` gains `['ato_actions','action_id','actionId']`, `['kill_chain_states','chain_id','chainId']`, `['step_up_challenges','challenge_id','challengeId']` and `['ato_payout_holds','hold_id','holdId']`.
  - `countRunRows` / `cleanupRun` results gain the keys `ato_actions`, `kill_chain_states`, `step_up_challenges` and `ato_payout_holds`. A missing prevention table counts as 0 rows.

- [ ] **Step 1: Write the failing tests** — `backend/services/ato/__tests__/migration-023.test.js`:

```js
// Migration 023 (plan ATO-2 ruling 6): four prevention tables, idempotent, mirrored in init-postgres.sql; cleanup by runId.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import migration, { TABLES } from '../../../shared/common/migrations/023-ato-prevention.js';
import { PREVENTION_TABLES, isMissingAtoTable } from '../tables.js';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';
import { cleanupRun, countRunRows, RUN_TABLES } from '../simulator/cleanup.js';

const EXPECTED = { kill_chain_states: 'chain_id', step_up_challenges: 'challenge_id', ato_actions: 'action_id', ato_payout_holds: 'hold_id' };
const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const PG_INDEXES = [
  "CREATE INDEX IF NOT EXISTS idx_kill_chain_states_last ON kill_chain_states ((data->>'lastEventTs'));",
  "CREATE INDEX IF NOT EXISTS idx_kill_chain_states_run ON kill_chain_states ((data->>'runId'));",
  "CREATE INDEX IF NOT EXISTS idx_step_up_challenges_status_exp ON step_up_challenges ((data->>'status'), (data->>'expiresAt'));",
  "CREATE INDEX IF NOT EXISTS idx_ato_actions_ts ON ato_actions ((data->>'ts'));",
  "CREATE INDEX IF NOT EXISTS idx_ato_actions_seller_ts ON ato_actions ((data->>'sellerId'), (data->>'ts'));",
  "CREATE INDEX IF NOT EXISTS idx_ato_actions_run ON ato_actions ((data->>'runId'));",
  "CREATE INDEX IF NOT EXISTS idx_ato_payout_holds_status_exp ON ato_payout_holds ((data->>'status'), (data->>'expiresAt'));",
  "CREATE INDEX IF NOT EXISTS idx_ato_payout_holds_run ON ato_payout_holds ((data->>'runId'));"
];

describe('023-ato-prevention migration', () => {
  it('creates the four tables with their indexes (SQLite twin) and drops them on down', () => {
    const sql = [];
    migration.up({ exec: (s) => sql.push(s) });
    expect(TABLES).toEqual(EXPECTED);
    expect(PREVENTION_TABLES).toEqual(EXPECTED);
    for (const [t, pk] of Object.entries(EXPECTED)) expect(sql.join('\n')).toMatch(new RegExp(`CREATE TABLE IF NOT EXISTS ${t}\\s*\\(\\s*${pk} TEXT PRIMARY KEY`));
    expect(sql.join('\n')).toContain("CREATE INDEX IF NOT EXISTS idx_ato_actions_seller_ts ON ato_actions (json_extract(data, '$.sellerId'), json_extract(data, '$.ts'))");
    const down = [];
    migration.down({ exec: (s) => down.push(s) });
    for (const t of Object.keys(EXPECTED)) expect(down.join('\n')).toContain(`DROP TABLE IF EXISTS ${t}`);
  });

  it('the Postgres twin and init-postgres.sql carry the same tables and indexes; both are idempotent', () => {
    const pg = read('../../../shared/common/migrations/023-ato-prevention.pg.sql');
    const init = read('../../../shared/common/init-postgres.sql');
    for (const text of [pg, init]) {
      for (const [t, pk] of Object.entries(EXPECTED)) expect(text).toContain(`CREATE TABLE IF NOT EXISTS ${t} (\n    ${pk} TEXT PRIMARY KEY,\n    data JSONB NOT NULL DEFAULT '{}',`);
      for (const idx of PG_INDEXES) expect(text).toContain(idx);
    }
    expect(pg).not.toMatch(/\bDROP\b|\bTRUNCATE\b|\bDELETE\b/);
    expect(read('../../../shared/common/migrations/index.js')).toMatch(/version: '023', name: 'ato-prevention'/);
    const ids = read('../../../shared/common/database.js');
    for (const [t, pk] of Object.entries(EXPECTED)) expect(ids).toContain(`${t}: '${pk}'`);
  });

  it('isMissingAtoTable recognises the prevention tables (and stays false for unrelated errors)', () => {
    expect(isMissingAtoTable({ code: '42P01' })).toBe(true);
    expect(isMissingAtoTable(new Error('relation "ato_actions" does not exist'))).toBe(true);
    expect(isMissingAtoTable(new Error('no such table: kill_chain_states'))).toBe(true);
    expect(isMissingAtoTable(new Error('relation "orders" does not exist'))).toBe(false);
    expect(isMissingAtoTable(new Error('ato_actions: connection reset'))).toBe(false);
  });
});

describe('cleanup covers the prevention tables (R2)', () => {
  it('RUN_TABLES lists them with the right primary keys', () => {
    for (const [t, pk] of Object.entries(EXPECTED)) expect(RUN_TABLES).toContainEqual([t, pk, expect.any(String)]);
  });
  it('counts and deletes a run\'s prevention rows, leaving other runs alone', async () => {
    const db = fakeQueryDb();
    await db.insert('ato_actions', 'action_id', 'ACT-1', { actionId: 'ACT-1', runId: 'SIM-1-P', simulated: true });
    await db.insert('ato_actions', 'action_id', 'ACT-2', { actionId: 'ACT-2', runId: 'SIM-9-Q', simulated: true });
    await db.insert('kill_chain_states', 'chain_id', 'KC-SLR-1', { chainId: 'KC-SLR-1', runId: 'SIM-1-P', simulated: true });
    await db.insert('step_up_challenges', 'challenge_id', 'CHL-1', { challengeId: 'CHL-1', runId: 'SIM-1-P', simulated: true });
    await db.insert('ato_payout_holds', 'hold_id', 'HLD-1', { holdId: 'HLD-1', runId: 'SIM-1-P', simulated: true });
    expect(await countRunRows({ getDb: () => db, runId: 'SIM-1-P' })).toMatchObject({ ato_actions: 1, kill_chain_states: 1, step_up_challenges: 1, ato_payout_holds: 1 });
    const res = await cleanupRun({ getDb: () => db, runId: 'SIM-1-P' });
    expect(res).toMatchObject({ ato_actions: 1, kill_chain_states: 1, step_up_challenges: 1, ato_payout_holds: 1 });
    expect(Object.values(await countRunRows({ getDb: () => db, runId: 'SIM-1-P' })).every(n => n === 0)).toBe(true);
    expect([...db.tables.get('ato_actions').keys()]).toEqual(['ACT-2']);
  });
  it('a missing prevention table (migration 023 not applied) counts as 0 and does not stop cleanup', async () => {
    const db = fakeQueryDb();
    const query = db.query;
    db.query = async (t, ...rest) => {
      if (Object.hasOwn(EXPECTED, t)) throw Object.assign(new Error(`relation "${t}" does not exist`), { code: '42P01' });
      return query(t, ...rest);
    };
    expect(await countRunRows({ getDb: () => db, runId: 'SIM-2-M' })).toMatchObject({ ato_actions: 0, kill_chain_states: 0, step_up_challenges: 0, ato_payout_holds: 0 });
    await expect(cleanupRun({ getDb: () => db, runId: 'SIM-2-M' })).resolves.toMatchObject({ ato_actions: 0 });
  });
});
```

- [ ] **Step 2: Run to verify it fails**

Run: `npx vitest run backend/services/ato/__tests__/migration-023.test.js`
Expected: FAIL. `Cannot find module '../../../shared/common/migrations/023-ato-prevention.js'`.

- [ ] **Step 3: Write the migration** — `backend/shared/common/migrations/023-ato-prevention.js`:

```js
/**
 * 023 — ATO prevention (docs/superpowers/specs/2026-12-12-ato-design.md §6-§7; plan ATO-2 ruling 6): kill_chain_states,
 * step_up_challenges, ato_actions, ato_payout_holds. Idempotent. Without it the gateway boots and ATO prevention reports
 * migration_023_missing (ingestion and scoring are unaffected). The Postgres twin is 023-ato-prevention.pg.sql (also
 * folded into init-postgres.sql); apply it to an existing volume with:
 *   docker exec -i fraud-detection-dashboard-postgres-1 psql -U fraud_user -d fraud_detection < backend/shared/common/migrations/023-ato-prevention.pg.sql
 */
export const TABLES = {
  kill_chain_states: 'chain_id',
  step_up_challenges: 'challenge_id',
  ato_actions: 'action_id',
  ato_payout_holds: 'hold_id'
};

const j = (f) => `json_extract(data, '$.${f}')`;
const SQLITE_INDEXES = [
  `CREATE INDEX IF NOT EXISTS idx_kill_chain_states_seller ON kill_chain_states (${j('sellerId')})`,
  `CREATE INDEX IF NOT EXISTS idx_kill_chain_states_last ON kill_chain_states (${j('lastEventTs')})`,
  `CREATE INDEX IF NOT EXISTS idx_kill_chain_states_run ON kill_chain_states (${j('runId')})`,
  `CREATE INDEX IF NOT EXISTS idx_step_up_challenges_session ON step_up_challenges (${j('sessionId')})`,
  `CREATE INDEX IF NOT EXISTS idx_step_up_challenges_status_exp ON step_up_challenges (${j('status')}, ${j('expiresAt')})`,
  `CREATE INDEX IF NOT EXISTS idx_step_up_challenges_run ON step_up_challenges (${j('runId')})`,
  `CREATE INDEX IF NOT EXISTS idx_ato_actions_ts ON ato_actions (${j('ts')})`,
  `CREATE INDEX IF NOT EXISTS idx_ato_actions_seller_ts ON ato_actions (${j('sellerId')}, ${j('ts')})`,
  `CREATE INDEX IF NOT EXISTS idx_ato_actions_policy_ts ON ato_actions (${j('policyId')}, ${j('ts')})`,
  `CREATE INDEX IF NOT EXISTS idx_ato_actions_run ON ato_actions (${j('runId')})`,
  `CREATE INDEX IF NOT EXISTS idx_ato_payout_holds_seller ON ato_payout_holds (${j('sellerId')})`,
  `CREATE INDEX IF NOT EXISTS idx_ato_payout_holds_status_exp ON ato_payout_holds (${j('status')}, ${j('expiresAt')})`,
  `CREATE INDEX IF NOT EXISTS idx_ato_payout_holds_run ON ato_payout_holds (${j('runId')})`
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

`backend/shared/common/migrations/023-ato-prevention.pg.sql` (and append the **identical** text, preceded by the comment line `-- ATO prevention (migration 023): kill chains, step-up challenges, action records, payout holds`, after the 022 block of `init-postgres.sql`):

```sql
-- 023 (Postgres): ATO prevention — kill_chain_states, step_up_challenges, ato_actions, ato_payout_holds. Idempotent (PG >= 14).
CREATE TABLE IF NOT EXISTS kill_chain_states (
    chain_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS step_up_challenges (
    challenge_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS ato_actions (
    action_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS ato_payout_holds (
    hold_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_kill_chain_states_seller ON kill_chain_states ((data->>'sellerId'));
CREATE INDEX IF NOT EXISTS idx_kill_chain_states_last ON kill_chain_states ((data->>'lastEventTs'));
CREATE INDEX IF NOT EXISTS idx_kill_chain_states_run ON kill_chain_states ((data->>'runId'));
CREATE INDEX IF NOT EXISTS idx_step_up_challenges_session ON step_up_challenges ((data->>'sessionId'));
CREATE INDEX IF NOT EXISTS idx_step_up_challenges_status_exp ON step_up_challenges ((data->>'status'), (data->>'expiresAt'));
CREATE INDEX IF NOT EXISTS idx_step_up_challenges_run ON step_up_challenges ((data->>'runId'));
CREATE INDEX IF NOT EXISTS idx_ato_actions_ts ON ato_actions ((data->>'ts'));
CREATE INDEX IF NOT EXISTS idx_ato_actions_seller_ts ON ato_actions ((data->>'sellerId'), (data->>'ts'));
CREATE INDEX IF NOT EXISTS idx_ato_actions_policy_ts ON ato_actions ((data->>'policyId'), (data->>'ts'));
CREATE INDEX IF NOT EXISTS idx_ato_actions_run ON ato_actions ((data->>'runId'));
CREATE INDEX IF NOT EXISTS idx_ato_payout_holds_seller ON ato_payout_holds ((data->>'sellerId'));
CREATE INDEX IF NOT EXISTS idx_ato_payout_holds_status_exp ON ato_payout_holds ((data->>'status'), (data->>'expiresAt'));
CREATE INDEX IF NOT EXISTS idx_ato_payout_holds_run ON ato_payout_holds ((data->>'runId'));
```

`migrations/index.js`: add `import atoPrevention from './023-ato-prevention.js';` after the 022 import and `{ version: '023', name: 'ato-prevention', migration: atoPrevention }` after the 022 entry.

`database.js` id map, after `ato_ground_truth: 'label_id'`: `kill_chain_states: 'chain_id', step_up_challenges: 'challenge_id', ato_actions: 'action_id', ato_payout_holds: 'hold_id'`.

- [ ] **Step 4: Missing-table names and cleanup** — `backend/services/ato/tables.js` becomes:

```js
// backend/services/ato/tables.js
/** ATO tables. Migration 022 (identity) and 023 (prevention). Boot never fails without them (R4): ingestion reports
 *  migration_022_missing, prevention migration_023_missing, routes answer 503 (or null prevention aggregates). */
export const ATO_TABLES = Object.freeze({
  seller_identities: 'seller_id',
  auth_devices: 'device_id',
  auth_sessions: 'session_id',
  auth_events: 'event_id',
  account_change_journal: 'entry_id',
  ip_reputation: 'ip',
  ato_ground_truth: 'label_id'
});
export const PREVENTION_TABLES = Object.freeze({
  kill_chain_states: 'chain_id',
  step_up_challenges: 'challenge_id',
  ato_actions: 'action_id',
  ato_payout_holds: 'hold_id'
});
const NAMES = new RegExp(`\\b(${[...Object.keys(ATO_TABLES), ...Object.keys(PREVENTION_TABLES)].join('|')})\\b`);

export function isMissingAtoTable(err) {
  if (err?.code === '42P01') return true;
  const msg = String(err?.message || '');
  return NAMES.test(msg) && /(does not exist|no such table)/i.test(msg);
}
```

`backend/services/ato/simulator/cleanup.js`, with exact edits:
- Import: `import { ATO_TABLES, PREVENTION_TABLES, isMissingAtoTable } from '../tables.js';`
- Replace the `RUN_TABLES` definition with:

```js
const PK = Object.freeze({ ...ATO_TABLES, ...PREVENTION_TABLES });
const PREVENTION = new Set(Object.keys(PREVENTION_TABLES));
// [table, primary-key column (from the one table map in tables.js), id field]. seller_identities first (in-flight
// events of the run are then rejected before they write); prevention rows last (they follow the events).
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
  ['ato_payout_holds', 'holdId']
].map(([table, idField]) => Object.freeze([table, PK[table], idField])));
const COUNT_ORDER = Object.freeze(['auth_events', 'auth_sessions', 'auth_devices', JOURNAL, 'seller_identities', GROUND_TRUTH_TABLE, 'ato_actions', 'kill_chain_states', 'step_up_challenges', 'ato_payout_holds']);
```

- Replace `const runRows = …` with:

```js
// A prevention table missing (migration 023 not applied) holds no rows of any run; anything else is rethrown.
async function runRows(getDb, table, runId) {
  try {
    return await queryAllByRun(getDb(), table, runId);
  } catch (err) {
    if (PREVENTION.has(table) && isMissingAtoTable(err)) return [];
    throw err;
  }
}
```

`countRunRows` and `cleanupRun` already iterate `COUNT_ORDER` / `RUN_TABLES` through `runRows`. Nothing else changes.

- [ ] **Step 5: Update the exact key sets that ATO-1 tests pin** (no assertion is weakened; the four new keys are added with the values the code produces):
  - `simulator-runner.test.js:72`. The `before` toEqual object gains `ato_actions: 0, kill_chain_states: 0, step_up_challenges: 0, ato_payout_holds: 0`. Line 74, the `res` object: the same four keys with `0`.
  - `simulator-runner.test.js:102`. The sorted list becomes `['account_change_journal', 'ato_actions', 'ato_ground_truth', 'ato_payout_holds', 'auth_devices', 'auth_events', 'auth_sessions', 'kill_chain_states', 'seller_identities', 'step_up_challenges']`.
  - `simulator-runner.test.js:168`. Replace `ATO_TABLES[table]` with `({ ...ATO_TABLES, ...PREVENTION_TABLES })[table]`, and import `PREVENTION_TABLES` from `../tables.js`.
  - `ato-1.integration.js:48`. `ZERO_ROWS` gains `ato_actions: 0, kill_chain_states: 0, step_up_challenges: 0, ato_payout_holds: 0`.

- [ ] **Step 6: Run the tests**

Run: `npx vitest run backend/services/ato/__tests__/migration-023.test.js backend/services/ato/__tests__/migration-022.test.js backend/services/ato/__tests__/simulator-runner.test.js backend/services/ato/__tests__/simulator-cli.test.js`
Expected: PASS (all).

- [ ] **Step 7: Commit**

```bash
git add backend/shared/common/migrations/023-ato-prevention.js backend/shared/common/migrations/023-ato-prevention.pg.sql backend/shared/common/migrations/index.js backend/shared/common/init-postgres.sql backend/shared/common/database.js backend/services/ato/tables.js backend/services/ato/simulator/cleanup.js backend/services/ato/__tests__/migration-023.test.js backend/services/ato/__tests__/simulator-runner.test.js backend/services/ato/__tests__/ato-1.integration.js
git commit -m "feat(ato): migration 023 (kill chains, step-up challenges, action records, payout holds) and cleanup by runId

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---
### Task 2: Kill-chain engine (domain-neutral core), its store, the seller tracker, and a ts-bounded precursor query

**Files:**
- Create: `backend/agents/core/account-security/kill-chain.js`, `backend/agents/core/account-security/kill-chain-store.js`
- Create: `backend/services/ato/kill-chain.js`, `backend/services/ato/config/kill-chain-v1.json`
- Modify: `backend/services/ato/signals.js` (bound `createdAt` in the WHERE clause)
- Test: `backend/agents/core/account-security/__tests__/kill-chain.test.js`, `backend/services/ato/__tests__/kill-chain-tracker.test.js` (create)

**Interfaces:**
- Consumes: `assertField`, `rowData`, `queryAllByRun` (core `fields.js`); `bandFor` (core `scorer.js`); `ACCOUNT_FIELD` (services/ato `constants.js`).
- Produces (core `kill-chain.js`):
  - `KILL_CHAIN_STAGES = ['ACCESS','PERSISTENCE','CASHOUT_SETUP','CASHOUT']`.
  - `STAGE_RANK = { NONE:-1, ACCESS:0, PERSISTENCE:1, CASHOUT_SETUP:2, CASHOUT:3 }`.
  - `STAGE_OF_TYPE`.
  - `validateKillChainConfig(config) -> config`; throws with code `kill_chain_config`.
  - `stepFromEvent(event, { band, raw }) -> { eventId, ts, stages: string[], precursor: boolean }`.
  - `emptyChain({ chainId, accountField, accountId }) -> state`.
  - `scoreChain(hits, { atIso, precursorActive }, config, { highFrom }) -> { stage, score, reasons, startedAt }`.
  - `advanceChain(state, step, config, { highFrom }) -> { state, changed }`.
  - State fields: `chainId, <accountField>, hits[{stage,ts,eventId}], precursorTs, lastEventTs, lastEventId, stage, score, reasons, startedAt`.
- Produces (core `kill-chain-store.js`):
  - `KillChainStore({ getDb, accountField })`, with `chainIdFor(accountId) -> 'KC-<accountId>'`, `get(accountId)`, `save(state)`, `listActiveSince(sinceIso, limit = 20000) -> { chains, truncated }` and `listByRun(runId)`.
- Produces (services `kill-chain.js`):
  - `KILL_CHAIN_CONFIG` (validated `kill-chain-v1.json`).
  - `loadKillChainConfig(url)`.
  - `createKillChainTracker({ getDb, config }) -> { config, store, advance(event, { band, raw, bands }) -> state & { band } }`.

- [ ] **Step 1: Write the failing core tests** — `backend/agents/core/account-security/__tests__/kill-chain.test.js`:

```js
// Kill-chain engine (ATO spec §6; plan ATO-2 ruling 5): pure, domain-neutral, idempotent and order-safe.
import { describe, it, expect } from 'vitest';
import { KILL_CHAIN_STAGES, STAGE_RANK, advanceChain, emptyChain, scoreChain, stepFromEvent, validateKillChainConfig } from '../kill-chain.js';
import { KillChainStore } from '../kill-chain-store.js';
import { fakeQueryDb } from '../../safety/__tests__/helpers/fake-query-db.js';

const CFG = validateKillChainConfig({
  version: 'kc-test', windowDays: 7,
  stagePoints: { ACCESS: 20, PERSISTENCE: 15, CASHOUT_SETUP: 20, CASHOUT: 15 },
  compression: { points: 20, fullWithinHours: 1, zeroAfterHours: 24 },
  transitions: [{ from: 'CASHOUT_SETUP', to: 'CASHOUT', withinHours: 72, points: 15, code: 'bank_to_payout_72h' }],
  precursor: { points: 10, code: 'messaging_restriction_7d' },
  highRequiresAccess: true
});
const BANDS = { highFrom: 80 };
const T0 = Date.parse('2026-12-10T10:00:00.000Z');
const at = (min) => new Date(T0 + min * 60e3).toISOString();
let n = 0;
const ev = (type, min, extra = {}) => ({ eventId: `E${String(++n).padStart(4, '0')}`, type, ts: at(min), ...extra });
const run = (steps, state = emptyChain({ chainId: 'KC-A1', accountField: 'accountId', accountId: 'A1' })) => {
  for (const [event, band, raw] of steps) state = advanceChain(state, stepFromEvent(event, { band, raw }), CFG, BANDS).state;
  return state;
};

describe('stepFromEvent', () => {
  it('ACCESS needs a grey/high login or an in-session device/IP mismatch; change types map to their stage', () => {
    expect(stepFromEvent(ev('LOGIN_SUCCESS', 0), { band: 'low', raw: {} }).stages).toEqual([]);
    expect(stepFromEvent(ev('LOGIN_SUCCESS', 0), { band: 'grey', raw: {} }).stages).toEqual(['ACCESS']);
    expect(stepFromEvent(ev('BANK_CHANGED', 0), { band: 'low', raw: { session_mismatch: 'device' } }).stages).toEqual(['ACCESS', 'CASHOUT_SETUP']);
    expect(stepFromEvent(ev('PAYOUT_REQUESTED', 0), { band: 'low', raw: { session_mismatch: 'none' } }).stages).toEqual(['CASHOUT']);
    expect(stepFromEvent(ev('MFA_RESET', 0), { band: 'low', raw: {} }).stages).toEqual(['PERSISTENCE']);
    expect(stepFromEvent(ev('LOGIN_FAILED', 0), { band: 'high', raw: {} }).stages).toEqual([]);
    expect(stepFromEvent(ev('LOGIN_SUCCESS', 0), { band: 'low', raw: { external_restriction_7d: 1 } }).precursor).toBe(true);
  });
});

describe('advanceChain', () => {
  it('a fast full chain (risky login -> email -> bank -> payout in 15 min) is high; each step is explained', () => {
    const s = run([[ev('LOGIN_SUCCESS', 0), 'grey', {}], [ev('EMAIL_CHANGED', 4), 'low', {}], [ev('BANK_CHANGED', 9), 'low', {}], [ev('PAYOUT_REQUESTED', 15), 'low', {}]]);
    expect(s.stage).toBe('CASHOUT');
    expect(s.score).toBe(100);   // 70 stage points + 20 compression + 15 transition, capped at 100
    expect(s.reasons).toEqual(['stage_access', 'stage_persistence', 'stage_cashout_setup', 'stage_cashout', 'compressed', 'bank_to_payout_72h']);
  });
  it('stage points alone at the bank change: 20 + 15 + 20 + compression 20 = 75 (grey with live bands)', () => {
    const s = run([[ev('LOGIN_SUCCESS', 0), 'high', {}], [ev('EMAIL_CHANGED', 4), 'low', {}], [ev('BANK_CHANGED', 9), 'low', {}]]);
    expect(s).toMatchObject({ stage: 'CASHOUT_SETUP', score: 75 });
  });
  it('compression fades linearly between 1 h and 24 h and is zero after', () => {
    const slow = run([[ev('LOGIN_SUCCESS', 0), 'grey', {}], [ev('EMAIL_CHANGED', 25 * 60), 'low', {}]]);
    expect(slow.score).toBe(35);
    const mid = run([[ev('LOGIN_SUCCESS', 0), 'grey', {}], [ev('EMAIL_CHANGED', 12.5 * 60), 'low', {}]]);
    expect(mid.score).toBe(45);   // 35 + 20 * (24 - 12.5) / 23
  });
  it('without ACCESS the chain is capped below high (benign chores can be grey, never high)', () => {
    const s = run([[ev('EMAIL_CHANGED', 0), 'low', {}], [ev('BANK_CHANGED', 5), 'low', {}], [ev('PAYOUT_REQUESTED', 10), 'low', { external_restriction_7d: 1 }]]);
    expect(s.score).toBe(79);
    expect(s.reasons).toContain('capped_without_access');
    expect(s.reasons).toContain('messaging_restriction_7d');
  });
  it('the bank -> payout transition counts only within 72 h', () => {
    const inside = run([[ev('BANK_CHANGED', 0), 'low', {}], [ev('PAYOUT_REQUESTED', 71 * 60), 'low', {}]]);
    const outside = run([[ev('BANK_CHANGED', 0), 'low', {}], [ev('PAYOUT_REQUESTED', 73 * 60), 'low', {}]]);
    expect(inside.reasons).toContain('bank_to_payout_72h');
    expect(outside.reasons).not.toContain('bank_to_payout_72h');
    expect(inside.score - outside.score).toBe(15);
  });
  it('hits older than the 7-day window drop out; an emptied window resets the chain (written once)', () => {
    const s1 = run([[ev('BANK_CHANGED', 0), 'low', {}]]);
    const later = stepFromEvent(ev('LOGIN_SUCCESS', 8 * 24 * 60), { band: 'low', raw: {} });
    const r = advanceChain(s1, later, CFG, BANDS);
    expect(r.changed).toBe(true);
    expect(r.state).toMatchObject({ hits: [], stage: 'NONE', score: 0 });
    const again = advanceChain(r.state, stepFromEvent(ev('LOGIN_SUCCESS', 8 * 24 * 60 + 5), { band: 'low', raw: {} }), CFG, BANDS);
    expect(again.changed).toBe(false);   // nothing to track: no write
  });
  it('is idempotent and order-safe: a step at or before the last processed (ts, eventId) is a no-op', () => {
    const e = ev('BANK_CHANGED', 10);
    const s = run([[e, 'low', {}]]);
    expect(advanceChain(s, stepFromEvent(e, { band: 'low', raw: {} }), CFG, BANDS)).toEqual({ state: s, changed: false });
    expect(advanceChain(s, stepFromEvent(ev('EMAIL_CHANGED', 5), { band: 'low', raw: {} }), CFG, BANDS).changed).toBe(false);
  });
  it('keeps at most 200 hits', () => {
    let s = emptyChain({ chainId: 'KC-A1', accountField: 'accountId', accountId: 'A1' });
    for (let i = 0; i < 250; i++) s = advanceChain(s, stepFromEvent(ev('EMAIL_CHANGED', i), { band: 'low', raw: {} }), CFG, BANDS).state;
    expect(s.hits).toHaveLength(200);
  });
  it('scoreChain on no hits is stage NONE, score 0', () => {
    expect(scoreChain([], { atIso: at(0), precursorActive: false }, CFG, BANDS)).toEqual({ stage: 'NONE', score: 0, reasons: [], startedAt: null });
    expect(KILL_CHAIN_STAGES.map(s => STAGE_RANK[s])).toEqual([0, 1, 2, 3]);
  });
});

describe('validateKillChainConfig', () => {
  it('rejects malformed configs with a code', () => {
    for (const bad of [{ ...CFG, version: '' }, { ...CFG, windowDays: 0 }, { ...CFG, stagePoints: { ...CFG.stagePoints, CASHOUT: -1 } },
      { ...CFG, compression: { points: 1, fullWithinHours: 5, zeroAfterHours: 5 } }, { ...CFG, transitions: [{ from: 'X', to: 'CASHOUT', withinHours: 1, points: 1, code: 'x' }] },
      { ...CFG, precursor: { points: 1, code: 'Bad Code' } }, { ...CFG, highRequiresAccess: 'yes' }]) {
      expect(() => validateKillChainConfig(bad)).toThrow(expect.objectContaining({ code: 'kill_chain_config' }));
    }
  });
});

describe('KillChainStore', () => {
  it('stores one row per account and lists active chains with lastEventTs bounded in the WHERE clause', async () => {
    const db = fakeQueryDb();
    const store = new KillChainStore({ getDb: () => db, accountField: 'accountId' });
    expect(store.chainIdFor('A1')).toBe('KC-A1');
    await store.save({ ...emptyChain({ chainId: 'KC-A1', accountField: 'accountId', accountId: 'A1' }), lastEventTs: at(0), runId: 'R1' });
    await store.save({ ...emptyChain({ chainId: 'KC-A2', accountField: 'accountId', accountId: 'A2' }), lastEventTs: at(-10 * 24 * 60), runId: 'R1' });
    expect((await store.get('A1')).chainId).toBe('KC-A1');
    const { chains, truncated } = await store.listActiveSince(at(-60));
    expect(chains.map(c => c.chainId)).toEqual(['KC-A1']);
    expect(truncated).toBe(false);
    expect(db.calls.find(c => c.op === 'query' && c.table === 'kill_chain_states').where).toBe("data->>'lastEventTs' >= ?");
    expect((await store.listByRun('R1')).length).toBe(2);
  });
});
```

- [ ] **Step 2: Run to verify it fails**

Run: `npx vitest run backend/agents/core/account-security/__tests__/kill-chain.test.js`
Expected: FAIL. `Cannot find module '../kill-chain.js'`.

- [ ] **Step 3: Implement the core engine** — `backend/agents/core/account-security/kill-chain.js`:

```js
// backend/agents/core/account-security/kill-chain.js
/**
 * Domain-neutral kill-chain engine (ATO spec §6; plan ATO-2 ruling 5). One state per account: a sliding window of stage
 * hits (ACCESS -> PERSISTENCE -> CASHOUT_SETUP -> CASHOUT). Pure: advanceChain returns the next state and whether it
 * changed; the store persists it. Idempotent and order-safe: a step at or before the last processed (ts, eventId) is a
 * no-op, so a re-delivered event never counts twice. Label-blind: a step comes from the event and its own score only.
 */
export const KILL_CHAIN_STAGES = Object.freeze(['ACCESS', 'PERSISTENCE', 'CASHOUT_SETUP', 'CASHOUT']);
export const STAGE_RANK = Object.freeze({ NONE: -1, ACCESS: 0, PERSISTENCE: 1, CASHOUT_SETUP: 2, CASHOUT: 3 });
export const STAGE_OF_TYPE = Object.freeze({ EMAIL_CHANGED: 'PERSISTENCE', PHONE_CHANGED: 'PERSISTENCE', MFA_RESET: 'PERSISTENCE', BANK_CHANGED: 'CASHOUT_SETUP', PAYOUT_REQUESTED: 'CASHOUT' });
const HOUR = 3600e3;
const DAY = 86400e3;
const MAX_HITS = 200;
const RISKY = new Set(['grey', 'high']);
const CODE_RE = /^[a-z0-9_]{1,40}$/;
const num = (v) => typeof v === 'number' && Number.isFinite(v);

export function validateKillChainConfig(c) {
  const bad = (why) => { throw Object.assign(new Error(`invalid kill-chain config: ${why}`), { code: 'kill_chain_config' }); };
  if (!c || typeof c.version !== 'string' || !c.version) bad('version');
  if (!Number.isInteger(c.windowDays) || c.windowDays < 1 || c.windowDays > 30) bad('windowDays');
  for (const s of KILL_CHAIN_STAGES) if (!(num(c.stagePoints?.[s]) && c.stagePoints[s] >= 0)) bad(`stagePoints.${s}`);
  const k = c.compression;
  if (!k || !(num(k.points) && k.points >= 0) || !(num(k.fullWithinHours) && k.fullWithinHours >= 0) || !(num(k.zeroAfterHours) && k.zeroAfterHours > k.fullWithinHours)) bad('compression');
  if (!Array.isArray(c.transitions)) bad('transitions');
  for (const t of c.transitions) {
    if (!KILL_CHAIN_STAGES.includes(t?.from) || !KILL_CHAIN_STAGES.includes(t?.to) || !(num(t.withinHours) && t.withinHours > 0) || !(num(t.points) && t.points >= 0) || !CODE_RE.test(String(t.code))) bad('transition');
  }
  if (!c.precursor || !(num(c.precursor.points) && c.precursor.points >= 0) || !CODE_RE.test(String(c.precursor.code))) bad('precursor');
  if (typeof c.highRequiresAccess !== 'boolean') bad('highRequiresAccess');
  return c;
}

/** `band`: the event's own score band; `raw`: its raw feature values (score-event.js). */
export function stepFromEvent(event, { band, raw = {} }) {
  const mismatch = raw?.session_mismatch;
  const viaSession = mismatch === 'device' || mismatch === 'ip';
  const stages = [];
  if ((event.type === 'LOGIN_SUCCESS' && RISKY.has(band)) || viaSession) stages.push('ACCESS');
  const stage = STAGE_OF_TYPE[event.type];
  if (stage) stages.push(stage);
  return { eventId: event.eventId, ts: event.ts, stages, precursor: Number(raw?.external_restriction_7d) > 0 };
}

export function emptyChain({ chainId, accountField, accountId }) {
  return { chainId, [accountField]: accountId, hits: [], precursorTs: null, lastEventTs: null, lastEventId: null, stage: 'NONE', score: 0, reasons: [], startedAt: null };
}

const isAfter = (state, step) => state.lastEventTs === null || step.ts > state.lastEventTs || (step.ts === state.lastEventTs && step.eventId > state.lastEventId);
const rampDown = (x, full, zero) => (x <= full ? 1 : x >= zero ? 0 : (zero - x) / (zero - full));

export function scoreChain(hits, { atIso, precursorActive }, config, { highFrom }) {
  const firstTs = (stage) => hits.filter(h => h.stage === stage).map(h => h.ts).sort()[0] ?? null;
  const reached = KILL_CHAIN_STAGES.filter(s => firstTs(s) !== null);
  const reasons = reached.map(s => `stage_${s.toLowerCase()}`);
  let points = reached.reduce((t, s) => t + config.stagePoints[s], 0);
  const startedAt = hits.length ? hits.map(h => h.ts).sort()[0] : null;
  if (reached.length >= 2) {
    const f = rampDown((Date.parse(atIso) - Date.parse(startedAt)) / HOUR, config.compression.fullWithinHours, config.compression.zeroAfterHours);
    if (f > 0) { points += config.compression.points * f; reasons.push('compressed'); }
  }
  for (const t of config.transitions) {
    const froms = hits.filter(h => h.stage === t.from).map(h => Date.parse(h.ts));
    const tos = hits.filter(h => h.stage === t.to).map(h => Date.parse(h.ts));
    if (froms.some(a => tos.some(b => b >= a && b - a <= t.withinHours * HOUR))) { points += t.points; reasons.push(t.code); }
  }
  if (precursorActive) { points += config.precursor.points; reasons.push(config.precursor.code); }
  let score = Math.min(100, Math.floor(points + 0.5));
  if (config.highRequiresAccess && !reached.includes('ACCESS') && score >= highFrom) { score = highFrom - 1; reasons.push('capped_without_access'); }
  return { stage: reached.at(-1) ?? 'NONE', score, reasons, startedAt };
}

export function advanceChain(state, step, config, { highFrom }) {
  if (!isAfter(state, step)) return { state, changed: false };
  const windowStart = new Date(Date.parse(step.ts) - config.windowDays * DAY).toISOString();
  const kept = state.hits.filter(h => h.ts >= windowStart);
  const precursorTs = step.precursor ? step.ts : (state.precursorTs && state.precursorTs >= windowStart ? state.precursorTs : null);
  if (!step.stages.length && !kept.length && !precursorTs && !state.hits.length && !state.precursorTs) return { state, changed: false };
  const hits = [...kept, ...step.stages.map(stage => ({ stage, ts: step.ts, eventId: step.eventId }))].slice(-MAX_HITS);
  const scored = scoreChain(hits, { atIso: step.ts, precursorActive: Boolean(precursorTs) }, config, { highFrom });
  return { state: { ...state, hits, precursorTs, lastEventTs: step.ts, lastEventId: step.eventId, ...scored }, changed: true };
}
```

`backend/agents/core/account-security/kill-chain-store.js`:

```js
// backend/agents/core/account-security/kill-chain-store.js — kill_chain_states: one row per account (KC-<accountId>).
import { assertField, rowData, queryAllByRun } from './fields.js';

const TABLE = 'kill_chain_states';
const PK = 'chain_id';

export class KillChainStore {
  constructor({ getDb, accountField = 'accountId' }) {
    this.getDb = getDb;
    this.accountField = assertField(accountField);
  }

  chainIdFor(accountId) { return `KC-${accountId}`; }

  async get(accountId) { return rowData(await this.getDb().getById(TABLE, PK, this.chainIdFor(accountId))); }

  async save(state) {
    await this.getDb().insert(TABLE, PK, state.chainId, state);
    return state;
  }

  /** Chains with an event at or after sinceIso (bounded in the WHERE clause: the db orders by insertion, not lastEventTs). */
  async listActiveSince(sinceIso, limit = 20000) {
    const rows = await this.getDb().query(TABLE, "data->>'lastEventTs' >= ?", [sinceIso], limit + 1);
    const chains = rows.map(rowData).filter(c => c && c.lastEventTs >= sinceIso);
    return { chains: chains.slice(0, limit), truncated: chains.length > limit };
  }

  listByRun(runId, limit = 1000) { return queryAllByRun(this.getDb(), TABLE, runId, limit); }
}
```

- [ ] **Step 4: Run the core tests**

Run: `npx vitest run backend/agents/core/account-security`
Expected: PASS. The import-boundary test covers the two new files: no `services/` import and no "seller".

- [ ] **Step 5: Write the failing seller-tracker tests** — `backend/services/ato/__tests__/kill-chain-tracker.test.js`:

```js
// Seller wiring of the kill chain (R4): config v1, persistence tagged with runId, live bands, messaging precursor bounded.
import { describe, it, expect } from 'vitest';
import { mkdtempSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { pathToFileURL } from 'url';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';
import { KILL_CHAIN_CONFIG, createKillChainTracker, loadKillChainConfig } from '../kill-chain.js';
import { messagingRestrictions } from '../signals.js';

const BANDS = { greyFrom: 31, highFrom: 80 };
const e = (n, type, ts, over = {}) => ({ eventId: `AEV-K-${n}`, type, sellerId: 'SLR-K1', ts, runId: 'SIM-1-K', simulated: true, ...over });

describe('createKillChainTracker', () => {
  it('loads kill-chain-v1 (validated)', () => {
    expect(KILL_CHAIN_CONFIG).toMatchObject({ version: 'kill-chain-v1', windowDays: 7, highRequiresAccess: true });
    expect(KILL_CHAIN_CONFIG.transitions).toEqual([expect.objectContaining({ from: 'CASHOUT_SETUP', to: 'CASHOUT', withinHours: 72, code: 'bank_to_payout_72h' })]);
  });
  it('a bad config file fails with a code (boot reports config_invalid:<code>)', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'kc-'));
    const p = path.join(dir, 'bad.json');
    writeFileSync(p, '{ nope');
    expect(() => loadKillChainConfig(pathToFileURL(p))).toThrow(expect.objectContaining({ code: 'kill_chain_config_parse' }));
    writeFileSync(p, JSON.stringify({ version: 'x' }));
    expect(() => loadKillChainConfig(pathToFileURL(p))).toThrow(expect.objectContaining({ code: 'kill_chain_config' }));
  });
  it('advances, persists with runId/simulated/configVersion and returns the chain band', async () => {
    const db = fakeQueryDb();
    const t = createKillChainTracker({ getDb: () => db });
    await t.advance(e(1, 'LOGIN_SUCCESS', '2026-12-10T10:00:00.000Z'), { band: 'grey', raw: {}, bands: BANDS });
    await t.advance(e(2, 'BANK_CHANGED', '2026-12-10T10:05:00.000Z'), { band: 'low', raw: {}, bands: BANDS });
    const s = await t.advance(e(3, 'PAYOUT_REQUESTED', '2026-12-10T10:09:00.000Z'), { band: 'low', raw: {}, bands: BANDS });
    expect(s).toMatchObject({ chainId: 'KC-SLR-K1', sellerId: 'SLR-K1', stage: 'CASHOUT', band: 'high' });
    const [row] = [...db.tables.get('kill_chain_states').values()].map(r => r.data);
    expect(row).toMatchObject({ chainId: 'KC-SLR-K1', runId: 'SIM-1-K', simulated: true, configVersion: 'kill-chain-v1', lastEventId: 'AEV-K-3' });
    expect(JSON.stringify(row)).not.toMatch(/phishing|sim_swap|hijack|fatigue|stuffing|CMP-|GT-/);
  });
  it('an untracked low login writes nothing', async () => {
    const db = fakeQueryDb();
    const s = await createKillChainTracker({ getDb: () => db }).advance(e(1, 'LOGIN_SUCCESS', '2026-12-10T10:00:00.000Z'), { band: 'low', raw: {}, bands: BANDS });
    expect(s).toMatchObject({ stage: 'NONE', score: 0, band: 'low' });
    expect(db.tables.get('kill_chain_states')?.size ?? 0).toBe(0);
  });
});

describe('messagingRestrictions (precursor source)', () => {
  it('bounds createdAt in the WHERE clause so a busy account never truncates the window', async () => {
    const db = fakeQueryDb();
    // the in-window row is inserted FIRST: 150 later inserts (outside the window) would push it past an unbounded limit-100 read
    await db.insert('risk_events', 'event_id', 'RE-IN-WINDOW', { sellerId: 'SLR-K1', eventType: 'CONVERSATION_RESTRICTED', createdAt: '2026-12-09T00:00:00.000Z' });
    for (let i = 0; i < 150; i++) await db.insert('risk_events', 'event_id', `RE-${i}`, { sellerId: 'SLR-K1', eventType: 'CONVERSATION_RESTRICTED', createdAt: '2026-11-01T00:00:00.000Z' });
    const count = messagingRestrictions({ getDb: () => db });
    expect(await count('SLR-K1', '2026-12-03T10:00:00.000Z', '2026-12-10T10:00:00.000Z')).toBe(1);
    const q = db.calls.filter(c => c.op === 'query' && c.table === 'risk_events').at(-1);
    expect(q.where).toBe("data->>'sellerId' = ? AND data->>'eventType' = ? AND data->>'createdAt' >= ? AND data->>'createdAt' < ?");
  });
});
```

- [ ] **Step 6: Run to verify it fails**

Run: `npx vitest run backend/services/ato/__tests__/kill-chain-tracker.test.js`
Expected: FAIL. `Cannot find module '../kill-chain.js'`. The signals test fails on the WHERE clause.

- [ ] **Step 7: Implement the seller tracker**

`backend/services/ato/config/kill-chain-v1.json`:

```json
{
  "version": "kill-chain-v1",
  "description": "ATO kill chain (spec §6). Points per stage reached in the 7-day window, plus compression (two or more stages: full within 1 h, none after 24 h), the bank-change -> payout transition within 72 h, and a messaging-restriction precursor. Without ACCESS (a grey/high login or an in-session device/IP mismatch) the chain is capped below the high band. Changing a number requires a new version file.",
  "windowDays": 7,
  "stagePoints": { "ACCESS": 20, "PERSISTENCE": 15, "CASHOUT_SETUP": 20, "CASHOUT": 15 },
  "compression": { "points": 20, "fullWithinHours": 1, "zeroAfterHours": 24 },
  "transitions": [{ "from": "CASHOUT_SETUP", "to": "CASHOUT", "withinHours": 72, "points": 15, "code": "bank_to_payout_72h" }],
  "precursor": { "points": 10, "code": "messaging_restriction_7d" },
  "highRequiresAccess": true
}
```

`backend/services/ato/kill-chain.js`:

```js
// backend/services/ato/kill-chain.js
/** Seller wiring of the domain-neutral kill-chain engine (R4): config v1, one KC-<sellerId> row, tagged with the event's
 *  runId. Label-blind: steps come from the event and its own score (band + raw features) only. */
import { readFileSync } from 'fs';
import { KillChainStore } from '../../agents/core/account-security/kill-chain-store.js';
import { advanceChain, emptyChain, stepFromEvent, validateKillChainConfig } from '../../agents/core/account-security/kill-chain.js';
import { bandFor } from '../../agents/core/account-security/scorer.js';
import { ACCOUNT_FIELD } from './constants.js';

const CONFIG_URL = new URL('./config/kill-chain-v1.json', import.meta.url);

export function loadKillChainConfig(url = CONFIG_URL) {
  const text = readFileSync(url, 'utf8');
  let parsed;
  try { parsed = JSON.parse(text); } catch (err) { throw Object.assign(new Error('kill-chain config is not valid JSON', { cause: err }), { code: 'kill_chain_config_parse' }); }
  return Object.freeze(validateKillChainConfig(parsed));
}
export const KILL_CHAIN_CONFIG = loadKillChainConfig();

export function createKillChainTracker({ getDb, config = KILL_CHAIN_CONFIG }) {
  const store = new KillChainStore({ getDb, accountField: ACCOUNT_FIELD });
  return {
    config,
    store,
    /** `band`/`raw`: the event's own score band and raw features; `bands`: the bands that score used. */
    async advance(event, { band, raw, bands }) {
      const sellerId = event[ACCOUNT_FIELD];
      const current = (await store.get(sellerId)) || emptyChain({ chainId: store.chainIdFor(sellerId), accountField: ACCOUNT_FIELD, accountId: sellerId });
      const { state, changed } = advanceChain(current, stepFromEvent(event, { band, raw }), config, { highFrom: bands.highFrom });
      if (changed) await store.save({ ...state, configVersion: config.version, runId: event.runId ?? null, simulated: event.simulated === true });
      return { ...state, band: bandFor(state.score, false, bands) };
    }
  };
}
```

`backend/services/ato/signals.js`: replace the query line with

```js
    const rows = await getDb().query('risk_events', "data->>'sellerId' = ? AND data->>'eventType' = ? AND data->>'createdAt' >= ? AND data->>'createdAt' < ?", [sellerId, 'CONVERSATION_RESTRICTED', sinceIso, untilIso], 100);
```

The JS re-filter after it stays as it is.

- [ ] **Step 8: Run the tests**

Run: `npx vitest run backend/agents/core/account-security backend/services/ato`
Expected: PASS (all, including the ATO-1 suites).

- [ ] **Step 9: Commit**

```bash
git add backend/agents/core/account-security/kill-chain.js backend/agents/core/account-security/kill-chain-store.js backend/agents/core/account-security/__tests__/kill-chain.test.js backend/services/ato/kill-chain.js backend/services/ato/config/kill-chain-v1.json backend/services/ato/signals.js backend/services/ato/__tests__/kill-chain-tracker.test.js
git commit -m "feat(ato): domain-neutral kill-chain engine, store and seller tracker (7-day window, bank->payout 72 h, messaging precursor)

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---
### Task 3: Offline replay infrastructure — in-memory query db (moved), raw features on the scorer output, scorer injection, plan replay and calibration datasets

**Files:**
- Move: `backend/agents/core/safety/__tests__/helpers/fake-query-db.js` → `backend/evaluation/shared/memory-query-db.js` (`git mv`, then the edits in Step 3). Re-create the old path as a one-line re-export.
- Modify: `backend/agents/core/account-security/score-event.js` (also return `raw`)
- Modify: `backend/services/ato/ingestion.js` (strip `raw` before storing; keep it for prevention; `weights`/`scorer` options)
- Create: `backend/evaluation/ato/replay.js`, `backend/evaluation/ato/datasets.js`
- Test: `backend/evaluation/shared/__tests__/memory-query-db-guard.test.js`, `backend/evaluation/ato/__tests__/replay.test.js` (create)

**Interfaces:**
- Consumes:
  - `planRun`, `CAMPAIGN_TYPES` (`simulator/plan.js`) and `writeRun` (`simulator/runner.js`).
  - `createAtoIngestion` and `createAtoScorer`; `ATO_WEIGHTS` (`scoring.js`).
  - `gatherInputs` (core `context.js`); `computeFeatures`, `FEATURES_VERSION`, `SCORED_TYPES` (core `features.js`); `scoreFeatures` (core `scorer.js`); `CITIES` (core `geo.js`).
  - `listSourceFiles`, `findImports`, `resolveImport`, `BACKEND` (`account-security/__tests__/helpers/import-scan.js`).
- Produces:
  - `createMemoryQueryDb(opts)`, which is the same function as `fakeQueryDb(opts)`, with a new option `recordCalls = true` (when false, `calls` stays empty). Both are exported from `backend/evaluation/shared/memory-query-db.js`. The old helper path re-exports `fakeQueryDb`.
  - `scoreAuthEvent(...)` returns the ATO-1 fields **plus** `raw` (the feature raw values: numbers, strings, `{m15,h1,h24}` objects or null).
  - `AtoIngestion` stores `e.score` **without** `raw` (byte-identical to ATO-1). The local `raw` stays in `_ingestOnce` for Task 8's post-commit hook. `createAtoIngestion({ getDb, getThresholds, weights, scorer, groupId, pollMs, log, clock })`.
  - `REPLAY_BANDS = { greyFrom: 31, highFrom: 80 }`.
  - `createCapturingScorer({ weights, bands, capture })`.
  - `replayPlan({ plan, weights, bands, capture, beforeIngest, clock }) -> { db, getDb, ingestion, results: { ingested, duplicates, rejected, failed } }`. It throws `replay_incomplete` when anything is rejected or failed.
  - `DEFAULT_ANCHOR = '2026-12-01T12:00:00.000Z'`, `DATASET_DEFAULTS = { sellers: 30, minutes: 60, historyDays: 14 }`.
  - `ACCOUNT_TAKEOVER_TYPES = ['phishing','sim_swap','session_hijack','mfa_fatigue']`.
  - `syntheticSellers(count, seed)`, `planFor(seed, opts)`.
  - `buildDataset(seed, opts) -> { seed, runId, events, rows: [{ eventId, sellerId, type, ts, raw, signal, labelId }], labels: [{ labelId, attackType, sellerId }], campaigns, skipped }`. Rows are ts-ordered and cover scored types only.

- [ ] **Step 1: Write the failing tests**

`backend/evaluation/shared/__tests__/memory-query-db-guard.test.js`:

```js
// Plan ATO-2 ruling 19: the in-memory query db is for offline evaluation and tests only — production never runs on it.
import { describe, it, expect } from 'vitest';
import path from 'path';
import { readFileSync, existsSync } from 'fs';
import { BACKEND, listSourceFiles, findImports, resolveImport } from '../../../agents/core/account-security/__tests__/helpers/import-scan.js';
import { createMemoryQueryDb, fakeQueryDb } from '../memory-query-db.js';
import { fakeQueryDb as legacy } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';

const TARGET = path.join(BACKEND, 'evaluation/shared/memory-query-db.js');
const isTarget = (to) => to === TARGET || to === TARGET.replace(/\.js$/, '');

describe('memory-query-db', () => {
  it('is one implementation (the old helper path re-exports it)', () => {
    expect(existsSync(TARGET)).toBe(true);
    expect(legacy).toBe(fakeQueryDb);
    expect(createMemoryQueryDb).toBe(fakeQueryDb);
  });
  it('recordCalls: false keeps calls empty; the default records them', async () => {
    const quiet = createMemoryQueryDb({ recordCalls: false });
    await quiet.insert('t', 'id', 'a', { x: 1 });
    await quiet.query('t', "data->>'x' = ?", [1], 10);
    expect(quiet.calls).toEqual([]);
    const loud = createMemoryQueryDb();
    await loud.getById('t', 'id', 'a');
    expect(loud.calls).toEqual([{ op: 'getById', table: 't' }]);
  });
  it('no module under backend/agents, backend/services or backend/gateway imports it', () => {
    const files = ['agents', 'services', 'gateway'].flatMap(d => listSourceFiles(path.join(BACKEND, d)));
    expect(files.length).toBeGreaterThan(200);
    const hits = files.filter(f => findImports(readFileSync(f, 'utf8')).some(s => isTarget(resolveImport(f, s))));
    expect(hits.map(f => path.relative(BACKEND, f))).toEqual([]);
    // self-test: the scanner would catch such an import
    expect(findImports("import { createMemoryQueryDb } from '../../evaluation/shared/memory-query-db.js';").some(s => isTarget(resolveImport(path.join(BACKEND, 'services/ato/x.js'), s)))).toBe(true);
  });
});
```

`backend/evaluation/ato/__tests__/replay.test.js`:

```js
// Offline replay (plan ATO-2 ruling 3): a simulator plan through the REAL ingestion on a private in-memory db; the
// capturing scorer records { raw, signal } for every scored event, and the stored score never carries raw (ruling 4).
import { describe, it, expect } from 'vitest';
import { replayPlan, REPLAY_BANDS } from '../replay.js';
import { buildDataset, planFor, syntheticSellers, ACCOUNT_TAKEOVER_TYPES } from '../datasets.js';
import { ATO_WEIGHTS } from '../../../services/ato/scoring.js';
import { SCORED_TYPES } from '../../../agents/core/account-security/features.js';
import { scoreFeatures } from '../../../agents/core/account-security/scorer.js';

const SMALL = { sellers: 8, minutes: 30, historyDays: 6 };

describe('replayPlan', () => {
  it('ingests every planned event, captures every scored event, and stores scores without raw', async () => {
    const plan = planFor(7, SMALL);
    const captured = new Map();
    const { db, results } = await replayPlan({ plan, weights: ATO_WEIGHTS, capture: (id, f) => captured.set(id, f) });
    expect(results).toEqual({ ingested: plan.events.length, duplicates: 0, rejected: 0, failed: 0 });
    const scored = plan.events.filter(e => SCORED_TYPES.has(e.type));
    expect(captured.size).toBe(scored.length);
    const stored = [...db.tables.get('auth_events').values()].map(r => r.data);
    expect(stored).toHaveLength(plan.events.length);
    for (const e of stored.filter(x => x.score)) {
      expect(e.score).not.toHaveProperty('raw');
      const recomputed = scoreFeatures(captured.get(e.eventId), ATO_WEIGHTS, REPLAY_BANDS);
      expect(e.score).toMatchObject({ value: recomputed.value, band: recomputed.band, bands: REPLAY_BANDS });
    }
    expect(db.calls).toEqual([]);   // recordCalls: false (memory stays flat on default-size replays)
  });
  it('touches nothing outside its private db (no getDbOps, no Kafka)', async () => {
    const plan = planFor(8, SMALL);
    const { db } = await replayPlan({ plan, weights: ATO_WEIGHTS });
    // risk_events is only read (the messaging-restriction feature); the private db creates a table on first access
    expect([...db.tables.keys()].sort()).toEqual(['account_change_journal', 'ato_ground_truth', 'auth_devices', 'auth_events', 'auth_sessions', 'ip_reputation', 'risk_events', 'seller_identities']);
    expect(db.tables.get('risk_events').size).toBe(0);
  });
  it('beforeIngest receives the private getDb and the ingestion (Task 13 attaches prevention here)', async () => {
    const seen = [];
    await replayPlan({ plan: planFor(9, SMALL), weights: ATO_WEIGHTS, beforeIngest: async ({ getDb, ingestion }) => { seen.push(typeof getDb().query, typeof ingestion.ingest); } });
    expect(seen).toEqual(['function', 'function']);
  });
});

describe('buildDataset', () => {
  it('is deterministic, ts-ordered, scored-only, and labels attack rows by label id (never by attack type)', async () => {
    const a = await buildDataset(11, SMALL);
    const b = await buildDataset(11, SMALL);
    expect(b).toEqual(a);
    expect(a.rows.length).toBeGreaterThan(50);
    expect(a.rows.every(r => SCORED_TYPES.has(r.type))).toBe(true);
    expect(a.rows.map(r => r.ts)).toEqual([...a.rows.map(r => r.ts)].sort());
    expect(new Set(a.labels.map(l => l.attackType))).toEqual(new Set(['credential_stuffing', ...ACCOUNT_TAKEOVER_TYPES].filter(t => !a.skipped.includes(t))));
    const labelled = a.rows.filter(r => r.labelId);
    expect(labelled.length).toBeGreaterThan(0);
    expect(labelled.every(r => a.labels.some(l => l.labelId === r.labelId))).toBe(true);
    expect(Object.keys(a.rows[0]).sort()).toEqual(['eventId', 'labelId', 'raw', 'sellerId', 'signal', 'ts', 'type']);
  });
  it('synthetic sellers are valid ids spread over the city table countries', () => {
    const s = syntheticSellers(30, 201);
    expect(s).toHaveLength(30);
    expect(new Set(s.map(x => x.sellerId)).size).toBe(30);
    expect(s[0].sellerId).toBe('SLR-CAL-201-001');
    expect(new Set(s.map(x => x.country)).size).toBeGreaterThan(5);
  });
});
```

- [ ] **Step 2: Run to verify it fails**

Run: `npx vitest run backend/evaluation/shared backend/evaluation/ato`
Expected: FAIL. `Cannot find module '../memory-query-db.js'` and `Cannot find module '../replay.js'`.

- [ ] **Step 3: Move the in-memory query db**

```bash
mkdir -p backend/evaluation/shared backend/evaluation/ato
git mv backend/agents/core/safety/__tests__/helpers/fake-query-db.js backend/evaluation/shared/memory-query-db.js
```

Edit `backend/evaluation/shared/memory-query-db.js`:
- Replace the header comment with:

```js
// backend/evaluation/shared/memory-query-db.js
// An in-memory db_ops double that implements query(table, where, params, limit) for the subset of SQL the safety, messaging
// and account-security stores emit. Rows come back newest first (ORDER BY created_at DESC: an upsert keeps the row's
// original position, like Postgres keeps created_at). Used by unit tests and by offline evaluation replays only (plan
// ATO-2 ruling 19): production code never imports it (memory-query-db-guard.test.js). recordCalls (default true) records
// every call so tests can assert indexed lookups; replays pass false.
```
- Change the signature to `export function fakeQueryDb({ slow = false, unique = {}, appendOnly = [], recordCalls = true } = {}) {`.
- Directly after `const calls = [];` add `const record = (c) => { if (recordCalls) calls.push(c); };`.
- Replace every `calls.push(` in the file with `record(`.
- At the end of the file add `export const createMemoryQueryDb = fakeQueryDb;`.

Re-create `backend/agents/core/safety/__tests__/helpers/fake-query-db.js`:

```js
// Test helper path kept for the existing importers; the one implementation lives in backend/evaluation/shared (ruling 19).
export { fakeQueryDb } from '../../../../../evaluation/shared/memory-query-db.js';
```

- [ ] **Step 4: Raw features on the scorer output** — `backend/agents/core/account-security/score-event.js` becomes:

```js
// backend/agents/core/account-security/score-event.js — gather -> features -> score, timed (computedMs) for the p95 budget.
// `raw` (the feature raw values) is returned for the caller's decision logic (kill chain) and offline replays; the domain
// wiring does not store it (the stored score shape is unchanged).
import { FEATURE_DEFS, FEATURES_VERSION, computeFeatures } from './features.js';
import { gatherInputs } from './context.js';
import { DEFAULT_BANDS, scoreFeatures } from './scorer.js';

export async function scoreAuthEvent({ event, accountId, history, weights, bands = DEFAULT_BANDS, defs = FEATURE_DEFS, now = () => performance.now() }) {
  const t0 = now();
  const inputs = await gatherInputs(event, history, { accountId, defs });
  const features = computeFeatures(event, inputs, defs);
  const s = scoreFeatures(features, weights, bands);
  return { ...s, weightsVersion: weights.version, featuresVersion: FEATURES_VERSION, bands: { ...bands }, computedMs: Math.round((now() - t0) * 100) / 100, raw: features.raw };
}
```

- [ ] **Step 5: Ingestion strips `raw` and accepts an injected scorer** — `backend/services/ato/ingestion.js`:
- In `_ingestOnce`, replace the line `e.score = SCORED_TYPES.has(e.type) ? await this.scorer.score(e, sellerId, this.history) : null;` with:

```js
    let raw = null;
    if (SCORED_TYPES.has(e.type)) {
      const { raw: featureRaw = null, ...score } = await this.scorer.score(e, sellerId, this.history);
      e.score = score;   // stored without raw: byte-identical to ATO-1 (plan ATO-2 ruling 4)
      raw = featureRaw;
    } else {
      e.score = null;
    }
```

- Replace `createAtoIngestion` with:

```js
export function createAtoIngestion({ getDb, getThresholds, weights, scorer, groupId, pollMs, log, clock } = {}) {
  const opts = { getDb, accountField: ACCOUNT_FIELD };
  const stores = {
    events: new EventStore(opts), sessions: new SessionStore(opts), devices: new DeviceStore(opts),
    journal: new ChangeJournal({ ...opts, actors: JOURNAL_ACTORS }), ipReputation: new IpReputationStore({ getDb })
  };
  const identities = new IdentityStore({ getDb });
  const history = new AuthHistory({ ...stores, identityOf: (id) => identities.get(id), externalSignals: messagingRestrictions({ getDb }) });
  return new AtoIngestion({
    stores, identities, history,
    scorer: scorer ?? createAtoScorer({ ...(getThresholds ? { getThresholds } : {}), ...(weights ? { weights } : {}) }),
    ...(groupId ? { groupId } : {}), ...(pollMs ? { pollMs } : {}), ...(log ? { log } : {}), ...(clock ? { clock } : {})
  });
}
```

- [ ] **Step 6: Replay and datasets**

`backend/evaluation/ato/replay.js`:

```js
// backend/evaluation/ato/replay.js
/**
 * Offline replay of a simulator plan through the REAL ATO ingestion (validation, stores, history, feature maths, scoring)
 * on a private in-memory query db (plan ATO-2 rulings 3, 19). Nothing touches Postgres, Kafka or an LLM. Events are
 * ingested in plan order (ts order), exactly as the runner publishes them. Evaluation-only: this tree may read the plan's
 * ground-truth labels (label wall). Used by calibration (capturing scorer) and the enforced-posture evaluation.
 */
import { createMemoryQueryDb } from '../shared/memory-query-db.js';
import { writeRun } from '../../services/ato/simulator/runner.js';
import { createAtoIngestion } from '../../services/ato/ingestion.js';
import { createAtoScorer } from '../../services/ato/scoring.js';
import { gatherInputs } from '../../agents/core/account-security/context.js';
import { computeFeatures, FEATURES_VERSION } from '../../agents/core/account-security/features.js';
import { scoreFeatures } from '../../agents/core/account-security/scorer.js';

/** The live ThresholdManager bands recorded on every ATO-1 score (13b): grey 31-79, high >= 80. */
export const REPLAY_BANDS = Object.freeze({ greyFrom: 31, highFrom: 80 });

/** Same contract as createAtoScorer().score; additionally hands { raw, signal } of every scored event to `capture`. */
export function createCapturingScorer({ weights, bands = REPLAY_BANDS, capture }) {
  return {
    weights,
    bands: () => ({ ...bands }),
    async score(event, accountId, history) {
      const inputs = await gatherInputs(event, history, { accountId });
      const features = computeFeatures(event, inputs);
      capture(event.eventId, features);
      return { ...scoreFeatures(features, weights, bands), weightsVersion: weights.version, featuresVersion: FEATURES_VERSION, bands: { ...bands }, computedMs: 0, raw: features.raw };
    }
  };
}

export async function replayPlan({ plan, weights, bands = REPLAY_BANDS, capture = null, beforeIngest = null, clock = () => Date.parse(plan.windows.anchor) }) {
  const db = createMemoryQueryDb({ recordCalls: false, appendOnly: [{ table: 'account_change_journal', allowDelete: (d) => d.simulated === true }] });
  const getDb = () => db;
  const queue = [];
  await writeRun({ plan, getDb, produce: async (_topic, _key, value) => { queue.push(value); } });
  const scorer = capture
    ? createCapturingScorer({ weights, bands, capture })
    : createAtoScorer({ weights, getThresholds: () => ({ AUTO_APPROVE_MAX_RISK: bands.greyFrom - 1, AUTO_REJECT_MIN_RISK: bands.highFrom }) });
  const ingestion = createAtoIngestion({ getDb, scorer, clock, log: () => {} });
  if (beforeIngest) await beforeIngest({ getDb, db, ingestion });
  const results = { ingested: 0, duplicates: 0, rejected: 0, failed: 0 };
  for (const value of queue) {
    const r = await ingestion.ingest(value);
    if (r.status === 'ingested') results.ingested++;
    else if (r.status === 'duplicate') results.duplicates++;
    else if (r.status === 'rejected') results.rejected++;
    else results.failed++;
  }
  if (results.rejected || results.failed) {
    throw Object.assign(new Error(`replay of ${plan.runId} incomplete: ${JSON.stringify(results)}`), { code: 'replay_incomplete' });
  }
  return { db, getDb, ingestion, results };
}
```

`backend/evaluation/ato/datasets.js`:

```js
// backend/evaluation/ato/datasets.js
/**
 * Calibration datasets (plan ATO-2 ruling 3): one seeded simulator plan per seed on synthetic sellers, replayed through
 * the real ingestion; every scored event's raw features and signals are captured once (features do not depend on the
 * weights). Rows reference ground truth by label id only; the label's attack type stays in `labels` (evaluation-only).
 */
import { CITIES } from '../../agents/core/account-security/geo.js';
import { SCORED_TYPES } from '../../agents/core/account-security/features.js';
import { planRun, CAMPAIGN_TYPES } from '../../services/ato/simulator/plan.js';
import { ATO_WEIGHTS } from '../../services/ato/scoring.js';
import { replayPlan } from './replay.js';

export const DEFAULT_ANCHOR = '2026-12-01T12:00:00.000Z';
export const DATASET_DEFAULTS = Object.freeze({ sellers: 30, minutes: 60, historyDays: 14 });
export const ACCOUNT_TAKEOVER_TYPES = Object.freeze(['phishing', 'sim_swap', 'session_hijack', 'mfa_fatigue']);
const COUNTRIES = Object.freeze([...new Set(CITIES.map(c => c.country))].sort());

export function syntheticSellers(count, seed) {
  return Array.from({ length: count }, (_, i) => ({ sellerId: `SLR-CAL-${seed}-${String(i + 1).padStart(3, '0')}`, country: COUNTRIES[(seed + i) % COUNTRIES.length] }));
}

export function planFor(seed, { sellers = DATASET_DEFAULTS.sellers, minutes = DATASET_DEFAULTS.minutes, historyDays = DATASET_DEFAULTS.historyDays, anchor = DEFAULT_ANCHOR } = {}) {
  return planRun({ runId: `CAL-${seed}`, seed, sellers: syntheticSellers(sellers, seed), anchorMs: Date.parse(anchor), minutes, historyDays, campaigns: [...CAMPAIGN_TYPES] });
}

export async function buildDataset(seed, opts = {}) {
  const plan = planFor(seed, opts);
  const features = new Map();
  await replayPlan({ plan, weights: ATO_WEIGHTS, capture: (eventId, f) => features.set(eventId, f) });
  const labelOf = new Map();
  for (const l of plan.labels) for (const id of l.eventIds) labelOf.set(id, l.labelId);
  const rows = plan.events.filter(e => SCORED_TYPES.has(e.type) && features.has(e.eventId)).map(e => ({
    eventId: e.eventId, sellerId: e.sellerId, type: e.type, ts: e.ts,
    raw: features.get(e.eventId).raw, signal: features.get(e.eventId).signal, labelId: labelOf.get(e.eventId) ?? null
  }));
  return {
    seed, runId: plan.runId, events: plan.events.length, rows,
    labels: plan.labels.map(l => ({ labelId: l.labelId, attackType: l.attackType, sellerId: l.sellerId })),
    campaigns: plan.campaigns.map(c => c.type), skipped: plan.skipped.map(s => s.type)
  };
}
```

- [ ] **Step 7: Run the tests**

Run: `npx vitest run backend/evaluation/shared backend/evaluation/ato backend/agents/core/account-security backend/services/ato backend/agents/core/safety/__tests__`
Expected:
- PASS for the new files.
- Every existing suite that imports `fake-query-db.js` still passes, unchanged.
- The ATO-1 ingestion tests still pass: the stored score has no `raw`.

- [ ] **Step 8: Commit**

```bash
git add -A backend/evaluation/shared backend/evaluation/ato backend/agents/core/safety/__tests__/helpers/fake-query-db.js backend/agents/core/account-security/score-event.js backend/services/ato/ingestion.js
git commit -m "feat(ato): offline replay (real ingestion on a private in-memory db), calibration datasets, raw features never stored

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---
### Task 4: Weight calibration (`ato-weights-v2`) — objective, seeded search, CLI, held-out report, adoption only if the targets are met

**Files:**
- Create: `backend/evaluation/ato/calibrate.js`, `backend/evaluation/ato/calibrate-cli.js`
- Create (generated by the CLI run in Step 7): `backend/services/ato/config/ato-weights-v2.json`, `backend/evaluation/ato/reports/ato-weights-v2-calibration.json`
- Modify: `backend/services/ato/scoring.js` (`ATO_WEIGHTS_V1`, `ACTIVE_WEIGHTS_FILE`), `package.json` (script `ato:calibrate`)
- Modify (only if Step 8 adopts v2): the ATO-1 tests that pin v1 numbers (listed in Step 8)
- Test: `backend/evaluation/ato/__tests__/calibrate.test.js` (create)

**Interfaces:**
- Consumes:
  - `buildDataset`, `ACCOUNT_TAKEOVER_TYPES` (Task 3), `REPLAY_BANDS` (Task 3).
  - `advanceChain`, `emptyChain`, `stepFromEvent` (Task 2), `KILL_CHAIN_CONFIG` (Task 2).
  - `bandFor`, `scoreFeatures`, `validateWeights` (core `scorer.js`); `BAND_RANK` (core `bands.js`); `FEATURES_VERSION`, `FEATURE_DEFS`.
  - `createRng` (`simulator/rng.js`); `parseFlags` (`evaluation/safety/classifier/cli-args.js`).
- Produces:
  - `TARGETS = { benignHighRateMax: 0.02, attackGreyCoverageMin: 1, accountTakeoverHighRateMin: 0.8 }`.
  - `WEIGHT_BOUNDS = { min: 0, max: 60 }`, `STEPS = [10, 5, 2, 1]`.
  - `TRAVEL_CRITICAL_OPTIONS = [1000, 2000, 5000, null]`, `MISMATCH_CRITICAL_OPTIONS = [true, false]`.
  - `criticalList({ travel, mismatch })`.
  - `eventBand(row, weights, bands) -> { value, band }` (parity with `scoreFeatures`).
  - `evaluateWeights(weights, datasets, { bands, chainConfig }) -> metrics`, where metrics = `{ benignScored, benignHighRate, benignGreyRate, labels, attackGreyCoverage, accountTakeoverHighRate, stuffing: { labels, greyRate, highRate }, byType }`.
  - `objective(metrics, weights, start) -> number` and `meetsTargets(metrics) -> boolean`.
  - `searchWeights({ datasets, start, bands, chainConfig, seed, restarts, maxRounds, steps }) -> { weights, m, j, critical }`.
  - `toWeightsFile(best, meta)`.
  - CLI: `parseCalibrateOptions(values)`, `runCalibrateCli({ argv, log, write, build })`, which returns 0 (held-out targets met), 2 (not met) or 1 (error).
  - `ATO_WEIGHTS_V1` (`scoring.js`); `ATO_WEIGHTS` is the active file (`ACTIVE_WEIGHTS_FILE`).

- [ ] **Step 1: Pin v1 explicitly in `scoring.js`** (no behaviour change yet). Replace the weights-URL lines:

```js
// The active weights file (plan ATO-2 ruling 3): switched to ato-weights-v2.json by Task 4 only when the held-out targets
// are met. ATO_WEIGHTS_V1 stays loadable for comparisons and for tests that pin ATO-1 numbers.
export const ACTIVE_WEIGHTS_FILE = 'ato-weights-v1.json';
const WEIGHTS_V1_URL = new URL('./config/ato-weights-v1.json', import.meta.url);
const WEIGHTS_URL = new URL(`./config/${ACTIVE_WEIGHTS_FILE}`, import.meta.url);
```

Then, after `export const ATO_WEIGHTS = loadAtoWeights();`, add `export const ATO_WEIGHTS_V1 = loadAtoWeights(WEIGHTS_V1_URL);`. `loadAtoWeights(url = WEIGHTS_URL)` is unchanged.

- [ ] **Step 2: Write the failing tests** — `backend/evaluation/ato/__tests__/calibrate.test.js`:

```js
// Weight calibration (R3; plan ATO-2 ruling 3): exact parity with the live scorer, explicit objective and targets,
// deterministic bounded search, held-out seeds disjoint and default-sized.
import { describe, it, expect } from 'vitest';
import { FEATURE_DEFS, FEATURES_VERSION } from '../../../agents/core/account-security/features.js';
import { scoreFeatures } from '../../../agents/core/account-security/scorer.js';
import { ATO_WEIGHTS_V1 } from '../../../services/ato/scoring.js';
import { KILL_CHAIN_CONFIG } from '../../../services/ato/kill-chain.js';
import { REPLAY_BANDS } from '../replay.js';
import { buildDataset } from '../datasets.js';
import { TARGETS, criticalList, eventBand, evaluateWeights, meetsTargets, objective, searchWeights, toWeightsFile } from '../calibrate.js';
import { parseCalibrateOptions } from '../calibrate-cli.js';

const ZERO = Object.fromEntries(FEATURE_DEFS.map(d => [d.id, 0]));
const W = (over, critical = []) => ({ version: 'w-test', featuresVersion: FEATURES_VERSION, weights: { ...ZERO, ...over }, critical });
const T0 = Date.parse('2026-12-01T10:00:00.000Z');
const row = (eventId, sellerId, type, min, signal = {}, raw = {}, labelId = null) => ({ eventId, sellerId, type, ts: new Date(T0 + min * 60e3).toISOString(), signal, raw, labelId });
const OPTS = { bands: REPLAY_BANDS, chainConfig: KILL_CHAIN_CONFIG };
// S1 benign (10 routine logins); S2 phishing (new-device login, then a bank change); S3 stuffing (failed logins from a busy IP)
const DS = [{
  seed: 1,
  labels: [{ labelId: 'L1', attackType: 'phishing', sellerId: 'S2' }, { labelId: 'L2', attackType: 'credential_stuffing', sellerId: 'S3' }],
  rows: [
    ...Array.from({ length: 10 }, (_, i) => row(`B${i}`, 'S1', 'LOGIN_SUCCESS', i, { device_new: 0 })),
    row('A1', 'S2', 'LOGIN_SUCCESS', 20, { device_new: 1 }, {}, 'L1'),
    row('A2', 'S2', 'BANK_CHANGED', 25, { device_new: 1, action_sensitivity: 1 }, {}, 'L1'),
    row('C1', 'S3', 'LOGIN_FAILED', 30, { fail_velocity_ip: 1, fail_velocity_account: 1 }, {}, 'L2')
  ]
}];

describe('eventBand', () => {
  it('matches scoreFeatures exactly on a replayed dataset, for v1 and for a variant with other critical factors', async () => {
    const ds = await buildDataset(11, { sellers: 8, minutes: 30, historyDays: 6 });
    const variant = { ...ATO_WEIGHTS_V1, weights: Object.fromEntries(Object.entries(ATO_WEIGHTS_V1.weights).map(([k, v]) => [k, Math.min(60, v * 2)])), critical: criticalList({ travel: 2000, mismatch: false }) };
    for (const w of [ATO_WEIGHTS_V1, variant]) {
      for (const r of ds.rows) {
        const s = scoreFeatures({ raw: r.raw, signal: r.signal }, w, REPLAY_BANDS);
        expect(eventBand(r, w, REPLAY_BANDS)).toEqual({ value: s.value, band: s.band });
      }
    }
  });
  it('critical options: travel threshold and the in-session device switch', () => {
    const r = row('X', 'S9', 'LOGIN_SUCCESS', 0, {}, { travel_kmh: 1500, session_mismatch: 'device' });
    expect(eventBand(r, W({}, criticalList({ travel: 1000, mismatch: false })), REPLAY_BANDS).band).toBe('high');
    expect(eventBand(r, W({}, criticalList({ travel: 2000, mismatch: false })), REPLAY_BANDS).band).toBe('low');
    expect(eventBand(r, W({}, criticalList({ travel: null, mismatch: true })), REPLAY_BANDS).band).toBe('high');
    expect(criticalList({ travel: null, mismatch: false })).toEqual([]);
  });
});

describe('evaluateWeights', () => {
  it('low weights: no attack reaches grey', () => {
    const m = evaluateWeights(W({ device_new: 20, action_sensitivity: 10, fail_velocity_ip: 15, fail_velocity_account: 15 }), DS, OPTS);
    expect(m).toMatchObject({ benignScored: 10, benignHighRate: 0, benignGreyRate: 0, labels: 2, attackGreyCoverage: 0, accountTakeoverHighRate: 0, stuffing: { labels: 1, greyRate: 0, highRate: 0 } });
  });
  it('a risky login opens ACCESS; the event or the chain makes the takeover high; stuffing is reported apart', () => {
    const m = evaluateWeights(W({ device_new: 40, action_sensitivity: 50, fail_velocity_ip: 35 }), DS, OPTS);
    expect(m).toMatchObject({ benignHighRate: 0, attackGreyCoverage: 1, accountTakeoverHighRate: 1, stuffing: { labels: 1, greyRate: 1, highRate: 0 } });
    expect(m.byType).toEqual({ credential_stuffing: { labels: 1, grey: 1, high: 0 }, phishing: { labels: 1, grey: 1, high: 1 } });
  });
});

describe('objective and targets', () => {
  it('penalises benign highs, uncovered attacks and missed takeovers; meetsTargets is the acceptance rule', () => {
    const good = { benignHighRate: 0.01, benignGreyRate: 0.05, attackGreyCoverage: 1, accountTakeoverHighRate: 0.9 };
    const start = W({});
    expect(meetsTargets(good)).toBe(true);
    expect(meetsTargets({ ...good, benignHighRate: 0.021 })).toBe(false);
    expect(meetsTargets({ ...good, attackGreyCoverage: 0.99 })).toBe(false);
    expect(meetsTargets({ ...good, accountTakeoverHighRate: 0.79 })).toBe(false);
    const j = (m) => objective(m, start, start);
    expect(j(good)).toBeCloseTo(0.25, 6);
    expect(j({ ...good, benignHighRate: 0.05 })).toBeGreaterThan(j(good));
    expect(j({ ...good, attackGreyCoverage: 0.5 })).toBeGreaterThan(j(good));
    expect(j({ ...good, accountTakeoverHighRate: 0.5 })).toBeGreaterThan(j(good));
    expect(TARGETS).toEqual({ benignHighRateMax: 0.02, attackGreyCoverageMin: 1, accountTakeoverHighRateMin: 0.8 });
  });
});

describe('searchWeights', () => {
  const start = W({ device_new: 20, action_sensitivity: 10, fail_velocity_ip: 15, fail_velocity_account: 15 });   // every attack row just below grey (30)
  it('improves the objective deterministically, within bounds, keeping the reserved feature at 0', () => {
    const args = { datasets: DS, start, ...OPTS, seed: 3, restarts: 1, maxRounds: 6, steps: [10, 5] };
    const a = searchWeights(args);
    const b = searchWeights(args);
    expect(b).toEqual(a);
    expect(a.j).toBeLessThan(objective(evaluateWeights(start, DS, OPTS), start, start));
    expect(a.m.attackGreyCoverage).toBe(1);
    for (const v of Object.values(a.weights.weights)) { expect(v).toBeGreaterThanOrEqual(0); expect(v).toBeLessThanOrEqual(60); }
    expect(a.weights.weights.campaign_infra).toBe(0);
    expect(['travel', 'mismatch'].every(k => k in a.critical)).toBe(true);
  });
  it('toWeightsFile produces a valid, versioned weights file with its calibration record', () => {
    const best = searchWeights({ datasets: DS, start, ...OPTS, seed: 3, restarts: 1, maxRounds: 2, steps: [10] });
    const file = toWeightsFile(best, { start, trainSeeds: [1], heldOutSeeds: [2], train: best.m, heldOut: best.m, bands: REPLAY_BANDS, killChainVersion: 'kill-chain-v1' });
    expect(file).toMatchObject({ version: 'ato-weights-v2', featuresVersion: FEATURES_VERSION, calibration: { trainSeeds: [1], heldOutSeeds: [2], killChainVersion: 'kill-chain-v1', targets: TARGETS } });
    expect(Object.keys(file.weights).sort()).toEqual(FEATURE_DEFS.map(d => d.id).sort());
  });
});

describe('calibrate CLI options', () => {
  it('defaults: train 101-106, held-out 201-206, 30 sellers; disjoint seeds; --write needs >= 30 sellers', () => {
    expect(parseCalibrateOptions({})).toMatchObject({ train: [101, 102, 103, 104, 105, 106], heldOut: [201, 202, 203, 204, 205, 206], sellers: 30, restarts: 2, rounds: 12, write: false });
    expect(() => parseCalibrateOptions({ train: '1,2', 'held-out': '2,3' })).toThrow(/disjoint/);
    expect(() => parseCalibrateOptions({ sellers: '8', write: true })).toThrow(/at least 30 sellers/);
    expect(() => parseCalibrateOptions({ train: '1,x' })).toThrow(/integers/);
    expect(parseCalibrateOptions({ sellers: '8' }).sellers).toBe(8);   // allowed for a quick look, never written
  });
});
```

- [ ] **Step 3: Run to verify it fails**

Run: `npx vitest run backend/evaluation/ato/__tests__/calibrate.test.js`
Expected: FAIL. `Cannot find module '../calibrate.js'`.

- [ ] **Step 4: Implement** — `backend/evaluation/ato/calibrate.js`:

```js
// backend/evaluation/ato/calibrate.js
/**
 * ATO weight calibration (R3; plan ATO-2 ruling 3). Evaluation-only (may read labels). Every candidate is scored on the
 * cached { raw, signal } of each replayed event (features do not depend on weights): eventBand mirrors scoreFeatures
 * exactly (parity-tested), the kill chain is replayed per seller with the live engine and config, and the effective band
 * is max(event band, chain band), as in prevention. The scoring core stays label-blind: labels are used only here.
 */
import { bandFor, validateWeights } from '../../agents/core/account-security/scorer.js';
import { advanceChain, emptyChain, stepFromEvent } from '../../agents/core/account-security/kill-chain.js';
import { BAND_RANK } from '../../agents/core/account-security/bands.js';
import { createRng } from '../../services/ato/simulator/rng.js';
import { ACCOUNT_TAKEOVER_TYPES } from './datasets.js';

export const TARGETS = Object.freeze({ benignHighRateMax: 0.02, attackGreyCoverageMin: 1, accountTakeoverHighRateMin: 0.8 });
export const WEIGHT_BOUNDS = Object.freeze({ min: 0, max: 60 });
export const STEPS = Object.freeze([10, 5, 2, 1]);
export const TRAVEL_CRITICAL_OPTIONS = Object.freeze([1000, 2000, 5000, null]);
export const MISMATCH_CRITICAL_OPTIONS = Object.freeze([true, false]);
const FIXED_ZERO = new Set(['campaign_infra']);   // reserved until ATO-4
const roundHalfUp = (x) => Math.floor(x + 0.5);
const clamp = (v) => Math.max(WEIGHT_BOUNDS.min, Math.min(WEIGHT_BOUNDS.max, v));
const maxBand = (a, b) => (BAND_RANK[a] >= BAND_RANK[b] ? a : b);
const round = (x, d = 4) => (x === null ? null : Math.round(x * 10 ** d) / 10 ** d);

export function criticalList({ travel, mismatch }) {
  const out = [];
  if (travel !== null) out.push({ feature: 'travel_kmh', rawGte: travel });
  if (mismatch) out.push({ feature: 'session_mismatch', rawEq: 'device' });
  return out;
}

/** Same value and band as scoreFeatures({ raw, signal }, weights, bands), without building the factor list. */
export function eventBand(row, weights, bands) {
  let sum = 0;
  for (const id in weights.weights) {
    const w = weights.weights[id];
    const s = row.signal[id];
    if (typeof s === 'number' && Number.isFinite(s) && w > 0) sum += w * s;
  }
  const value = Math.min(100, roundHalfUp(sum));
  const critical = (weights.critical || []).some(c => {
    const r = row.raw[c.feature];
    return r !== null && r !== undefined && ('rawGte' in c ? Number(r) >= c.rawGte : r === c.rawEq);
  });
  return { value, band: bandFor(value, critical, bands) };
}

export function evaluateWeights(weights, datasets, { bands, chainConfig }) {
  let benignScored = 0;
  let benignHigh = 0;
  let benignGrey = 0;
  const labelMax = new Map();
  const labelType = new Map();
  for (const ds of datasets) {
    for (const l of ds.labels) { labelMax.set(`${ds.seed}:${l.labelId}`, 'low'); labelType.set(`${ds.seed}:${l.labelId}`, l.attackType); }
    const chains = new Map();
    for (const r of ds.rows) {
      const ev = eventBand(r, weights, bands);
      const current = chains.get(r.sellerId) || emptyChain({ chainId: r.sellerId, accountField: 'accountId', accountId: r.sellerId });
      const { state } = advanceChain(current, stepFromEvent(r, { band: ev.band, raw: r.raw }), chainConfig, { highFrom: bands.highFrom });
      chains.set(r.sellerId, state);
      const effective = maxBand(ev.band, bandFor(state.score, false, bands));
      if (r.labelId) {
        const k = `${ds.seed}:${r.labelId}`;
        labelMax.set(k, maxBand(labelMax.get(k), effective));
      } else {
        benignScored++;
        if (effective === 'high') benignHigh++;
        else if (effective === 'grey') benignGrey++;
      }
    }
  }
  const entries = [...labelMax.entries()];
  const ofType = (pred) => entries.filter(([k]) => pred(labelType.get(k)));
  const rate = (xs, min) => (xs.length ? xs.filter(([, b]) => BAND_RANK[b] >= BAND_RANK[min]).length / xs.length : null);
  const takeovers = ofType(t => ACCOUNT_TAKEOVER_TYPES.includes(t));
  const stuffing = ofType(t => t === 'credential_stuffing');
  const types = [...new Set(labelType.values())].sort();
  return {
    benignScored,
    benignHighRate: benignScored ? benignHigh / benignScored : 0,
    benignGreyRate: benignScored ? benignGrey / benignScored : 0,
    labels: entries.length,
    attackGreyCoverage: rate(entries, 'grey') ?? 1,
    accountTakeoverHighRate: rate(takeovers, 'high') ?? 0,
    stuffing: { labels: stuffing.length, greyRate: rate(stuffing, 'grey'), highRate: rate(stuffing, 'high') },
    byType: Object.fromEntries(types.map(t => { const xs = ofType(x => x === t); return [t, { labels: xs.length, grey: rate(xs, 'grey'), high: rate(xs, 'high') }]; }))
  };
}

/** Minimised on the train seeds. Hinge penalties on the three targets, a friction term, and a small pull towards v1. */
export function objective(m, weights, start) {
  const drift = Object.keys(weights.weights).reduce((t, id) => t + Math.abs(weights.weights[id] - (start.weights[id] ?? 0)), 0);
  return 100 * Math.max(0, m.benignHighRate - TARGETS.benignHighRateMax)
    + 50 * (1 - m.attackGreyCoverage)
    + 30 * Math.max(0, TARGETS.accountTakeoverHighRateMin - m.accountTakeoverHighRate)
    + 5 * m.benignGreyRate
    + 0.001 * drift;
}

export const meetsTargets = (m) => m.benignHighRate <= TARGETS.benignHighRateMax && m.attackGreyCoverage >= TARGETS.attackGreyCoverageMin && m.accountTakeoverHighRate >= TARGETS.accountTakeoverHighRateMin;

/** Seeded coordinate descent per critical option (travel threshold x device-switch rule), with random restarts. */
export function searchWeights({ datasets, start, bands, chainConfig, seed = 1, restarts = 2, maxRounds = 12, steps = STEPS }) {
  const ids = Object.keys(start.weights).filter(id => !FIXED_ZERO.has(id));
  const score = (w) => { const m = evaluateWeights(w, datasets, { bands, chainConfig }); return { m, j: objective(m, w, start) }; };
  let best = null;
  for (const travel of TRAVEL_CRITICAL_OPTIONS) {
    for (const mismatch of MISMATCH_CRITICAL_OPTIONS) {
      const critical = criticalList({ travel, mismatch });
      const rng = createRng(`ato-calibrate:${seed}:${travel}:${mismatch}`);
      for (let r = 0; r < restarts; r++) {
        let w = { ...start, critical, weights: { ...start.weights } };
        for (const id of FIXED_ZERO) if (id in w.weights) w.weights[id] = 0;
        if (r > 0) for (const id of ids) w.weights[id] = clamp(start.weights[id] + rng.int(-10, 10));
        let cur = score(w);
        for (let round = 0; round < maxRounds; round++) {
          let improved = false;
          for (const step of steps) {
            for (const id of ids) {
              for (const dir of [1, -1]) {
                const v = clamp(w.weights[id] + dir * step);
                if (v === w.weights[id]) continue;
                const cand = { ...w, weights: { ...w.weights, [id]: v } };
                const res = score(cand);
                if (res.j < cur.j - 1e-9) { w = cand; cur = res; improved = true; }
              }
            }
          }
          if (!improved) break;
        }
        if (!best || cur.j < best.j - 1e-9) best = { weights: w, m: cur.m, j: cur.j, critical: { travel, mismatch } };
      }
    }
  }
  return best;
}

const summary = (m) => ({
  benignScored: m.benignScored, benignHighRate: round(m.benignHighRate), benignGreyRate: round(m.benignGreyRate), labels: m.labels,
  attackGreyCoverage: round(m.attackGreyCoverage), accountTakeoverHighRate: round(m.accountTakeoverHighRate),
  stuffing: { labels: m.stuffing.labels, greyRate: round(m.stuffing.greyRate), highRate: round(m.stuffing.highRate) },
  byType: Object.fromEntries(Object.entries(m.byType).map(([t, v]) => [t, { labels: v.labels, grey: round(v.grey), high: round(v.high) }]))
});

export function toWeightsFile(best, { start, trainSeeds, heldOutSeeds, train, heldOut, bands, killChainVersion }) {
  return validateWeights({
    version: 'ato-weights-v2',
    featuresVersion: start.featuresVersion,
    description: 'ATO-2 calibrated weights (backend/evaluation/ato/calibrate-cli.js; plan ATO-2 ruling 3). Points per unit signal, sum capped at 100; critical factors force high. Changing any number requires a new version file; every score records weightsVersion.',
    weights: { ...best.weights.weights },
    critical: best.weights.critical.map(c => ({ ...c })),
    calibration: {
      tool: 'backend/evaluation/ato/calibrate-cli.js', killChainVersion, bands: { ...bands }, trainSeeds, heldOutSeeds,
      startVersion: start.version, objective: round(best.j, 6), critical: best.critical, targets: TARGETS,
      train: summary(train), heldOut: summary(heldOut), meetsTargets: meetsTargets(heldOut)
    }
  });
}

export { summary as metricsSummary };
```

`backend/evaluation/ato/calibrate-cli.js`:

```js
// backend/evaluation/ato/calibrate-cli.js
/**
 * npm run ato:calibrate -- [--train 101,...] [--held-out 201,...] [--sellers 30] [--restarts 2] [--rounds 12] [--write]
 * Free and offline: plans are replayed in-process (no database, Kafka or LLM). Tunes ato-weights-v2 on the train seeds
 * and reports on the held-out seeds (default size, >= 30 sellers). --write writes services/ato/config/ato-weights-v2.json
 * and evaluation/ato/reports/ato-weights-v2-calibration.json; it never changes which weights are active (Task 4 Step 8).
 * Exit code: 0 held-out targets met, 2 not met, 1 error. Output: counts and rates only (no seller ids).
 */
import path from 'path';
import { mkdirSync, writeFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { parseFlags } from '../safety/classifier/cli-args.js';
import { ATO_WEIGHTS_V1 } from '../../services/ato/scoring.js';
import { KILL_CHAIN_CONFIG } from '../../services/ato/kill-chain.js';
import { REPLAY_BANDS } from './replay.js';
import { buildDataset, DATASET_DEFAULTS } from './datasets.js';
import { evaluateWeights, meetsTargets, metricsSummary, objective, searchWeights, toWeightsFile, TARGETS } from './calibrate.js';

export const WEIGHTS_V2_PATH = fileURLToPath(new URL('../../services/ato/config/ato-weights-v2.json', import.meta.url));
export const REPORT_PATH = fileURLToPath(new URL('./reports/ato-weights-v2-calibration.json', import.meta.url));
export const USAGE = `Usage: npm run ato:calibrate -- [--train 101,102,103,104,105,106] [--held-out 201,202,203,204,205,206] [--sellers 30] [--restarts 2] [--rounds 12] [--write]
  Offline and free (in-process replay of seeded simulator plans; no database, Kafka or LLM).
  --train / --held-out  comma lists of integer seeds (disjoint)
  --sellers K           sellers per plan (default 30; --write requires >= 30)
  --restarts / --rounds search effort (defaults 2 / 12)
  --write               write ato-weights-v2.json and the calibration report (never switches the active weights)
Targets on the held-out seeds: benign high <= ${TARGETS.benignHighRateMax * 100}% of scored benign events; every attack label >= grey; >= ${TARGETS.accountTakeoverHighRateMin * 100}% of account-takeover labels high (score or kill chain); stuffing reported apart.`;
const FLAGS = Object.freeze({ train: 'value', 'held-out': 'value', sellers: 'value', restarts: 'value', rounds: 'value', write: 'boolean' });
const seeds = (v, dflt) => {
  if (v === undefined) return dflt;
  const xs = String(v).split(',').map(s => s.trim());
  if (!xs.length || xs.some(s => !/^\d{1,9}$/.test(s))) throw new Error('seed lists must be comma-separated integers');
  return xs.map(Number);
};
const int = (v, name, lo, hi, dflt) => {
  if (v === undefined) return dflt;
  const n = Number(v);
  if (!Number.isInteger(n) || n < lo || n > hi) throw new Error(`--${name} must be an integer ${lo}-${hi}`);
  return n;
};

export function parseCalibrateOptions(values) {
  const train = seeds(values.train, [101, 102, 103, 104, 105, 106]);
  const heldOut = seeds(values['held-out'], [201, 202, 203, 204, 205, 206]);
  if (train.some(s => heldOut.includes(s))) throw new Error('--train and --held-out must be disjoint');
  const sellers = int(values.sellers, 'sellers', 8, 100, DATASET_DEFAULTS.sellers);
  const write = values.write === true;
  if (write && sellers < 30) throw new Error('--write needs at least 30 sellers per plan (held-out seeds are default-sized)');
  return { train, heldOut, sellers, restarts: int(values.restarts, 'restarts', 1, 10, 2), rounds: int(values.rounds, 'rounds', 1, 50, 12), write };
}

const fmt = (m) => `benign high ${(m.benignHighRate * 100).toFixed(2)}% grey ${(m.benignGreyRate * 100).toFixed(2)}% (${m.benignScored} scored); attacks >= grey ${(m.attackGreyCoverage * 100).toFixed(1)}%; takeovers high ${(m.accountTakeoverHighRate * 100).toFixed(1)}%; stuffing grey ${m.stuffing.greyRate === null ? 'n/a' : (m.stuffing.greyRate * 100).toFixed(1) + '%'} high ${m.stuffing.highRate === null ? 'n/a' : (m.stuffing.highRate * 100).toFixed(1) + '%'} (${m.stuffing.labels})`;

export async function runCalibrateCli({ argv = process.argv, log = console.log, write = (p, text) => { mkdirSync(path.dirname(p), { recursive: true }); writeFileSync(p, text); }, build = buildDataset } = {}) {
  const parsed = parseFlags(argv.slice(2), FLAGS);
  if (parsed.help) { log(USAGE); return 0; }
  const opts = parseCalibrateOptions(parsed.values);
  const load = async (list, role) => {
    const out = [];
    for (const seed of list) {
      const ds = await build(seed, { sellers: opts.sellers });
      log(`  ${role} seed ${seed}: ${ds.events} events, ${ds.rows.length} scored, ${ds.labels.length} labels${ds.skipped.length ? `, skipped ${ds.skipped.join(',')}` : ''}`);
      out.push(ds);
    }
    return out;
  };
  log(`ato:calibrate: replaying ${opts.train.length} train + ${opts.heldOut.length} held-out seeds (${opts.sellers} sellers each)`);
  const train = await load(opts.train, 'train');
  const heldOut = await load(opts.heldOut, 'held-out');
  const evalOpts = { bands: REPLAY_BANDS, chainConfig: KILL_CHAIN_CONFIG };
  const v1 = { train: evaluateWeights(ATO_WEIGHTS_V1, train, evalOpts), heldOut: evaluateWeights(ATO_WEIGHTS_V1, heldOut, evalOpts) };
  log(`v1 train:    ${fmt(v1.train)}`);
  log(`v1 held-out: ${fmt(v1.heldOut)}`);
  const best = searchWeights({ datasets: train, start: ATO_WEIGHTS_V1, ...evalOpts, seed: 1, restarts: opts.restarts, maxRounds: opts.rounds });
  const v2Held = evaluateWeights(best.weights, heldOut, evalOpts);
  log(`v2 train:    ${fmt(best.m)} (objective ${objective(best.m, best.weights, ATO_WEIGHTS_V1).toFixed(4)} vs v1 ${objective(v1.train, ATO_WEIGHTS_V1, ATO_WEIGHTS_V1).toFixed(4)})`);
  log(`v2 held-out: ${fmt(v2Held)}`);
  log(`v2 critical: travel ${best.critical.travel ?? 'none'}, in-session device switch ${best.critical.mismatch ? 'on' : 'off'}`);
  const accepted = meetsTargets(v2Held);
  if (opts.write) {
    const file = toWeightsFile(best, { start: ATO_WEIGHTS_V1, trainSeeds: opts.train, heldOutSeeds: opts.heldOut, train: best.m, heldOut: v2Held, bands: REPLAY_BANDS, killChainVersion: KILL_CHAIN_CONFIG.version });
    write(WEIGHTS_V2_PATH, `${JSON.stringify(file, null, 2)}\n`);
    write(REPORT_PATH, `${JSON.stringify({
      tool: 'backend/evaluation/ato/calibrate-cli.js', bands: REPLAY_BANDS, killChainVersion: KILL_CHAIN_CONFIG.version, sellers: opts.sellers,
      trainSeeds: opts.train, heldOutSeeds: opts.heldOut, targets: TARGETS,
      datasets: [...train, ...heldOut].map(d => ({ seed: d.seed, events: d.events, scored: d.rows.length, labels: d.labels.length, skipped: d.skipped })),
      v1: { train: metricsSummary(v1.train), heldOut: metricsSummary(v1.heldOut) },
      v2: { train: metricsSummary(best.m), heldOut: metricsSummary(v2Held), critical: best.critical, weights: best.weights.weights },
      meetsTargets: accepted
    }, null, 2)}\n`);
    log(`wrote ${path.relative(process.cwd(), WEIGHTS_V2_PATH)} and ${path.relative(process.cwd(), REPORT_PATH)}`);
  }
  log(accepted ? 'held-out targets MET' : 'held-out targets NOT met (v1 stays active; the controller decides)');
  return accepted ? 0 : 2;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCalibrateCli().then((code) => process.exit(code)).catch((err) => { console.error(`ato:calibrate: ${err.message}`); process.exit(1); });
}
```

`package.json` scripts: add `"ato:calibrate": "node backend/evaluation/ato/calibrate-cli.js",` after `ato:simulate`.

- [ ] **Step 5: Run the tests**

Run: `npx vitest run backend/evaluation/ato`
Expected: PASS.

- [ ] **Step 6: Commit the tool**

```bash
git add backend/evaluation/ato/calibrate.js backend/evaluation/ato/calibrate-cli.js backend/evaluation/ato/__tests__/calibrate.test.js backend/services/ato/scoring.js package.json
git commit -m "feat(ato): offline weight calibration (explicit objective and targets, seeded search incl. critical factors, held-out report)

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

- [ ] **Step 7: Run the calibration** (free, offline, several minutes; subagents may run it)

```bash
npm run ato:calibrate -- --help
npm run ato:calibrate -- --write; echo "exit=$?"     # 0 = held-out targets met, 2 = not met, 1 = error
```

Report verbatim:
- the v1 and v2 train / held-out lines;
- the chosen critical options;
- the final verdict line.

Check that `backend/services/ato/config/ato-weights-v2.json` passes `node -e "import('./backend/services/ato/scoring.js').then(m => console.log(m.loadAtoWeights(new URL('file://' + process.cwd() + '/backend/services/ato/config/ato-weights-v2.json')).version))"` (prints `ato-weights-v2`).

- [ ] **Step 8: Adopt v2 only if the held-out targets were met**
  - **If `held-out targets MET`:**
    - Set `ACTIVE_WEIGHTS_FILE = 'ato-weights-v2.json'` in `scoring.js`.
    - Then run `npx vitest run backend/services/ato backend/agents/core/account-security backend/evaluation/ato`. Every failure must be a test that pins ATO-1 (v1) numbers. Fix each by making that test score with v1 explicitly, never by changing an expected value:
      - `ingestion.test.js` (`createAtoIngestion({ … , weights: ATO_WEIGHTS_V1 })` in `beforeEach` and in every `createAtoIngestion` call of that file);
      - `api-security.test.js` and `simulator-cli.test.js` (same, if they fail);
      - `scoring.test.js:10`: assert `ATO_WEIGHTS_V1.version === 'ato-weights-v1'` and `ATO_WEIGHTS.version === 'ato-weights-v2'`; the `loadAtoWeights()` equality stays;
      - `ato-1.integration.js`: `weightsVersion: ATO_WEIGHTS.version` (import `ATO_WEIGHTS` from `../scoring.js`).
    - If a test fails for any other reason, stop and report.
  - **If `NOT met`:** leave `ACTIVE_WEIGHTS_FILE` on v1, commit the generated files, and report `DONE_WITH_CONCERNS` with the held-out numbers. The controller decides (adopt anyway, re-tune, or change a target).

- [ ] **Step 9: Commit**

```bash
git add backend/services/ato/config/ato-weights-v2.json backend/evaluation/ato/reports/ato-weights-v2-calibration.json backend/services/ato/scoring.js backend/services/ato/__tests__
git commit -m "feat(ato): ato-weights-v2 from the calibration run (held-out: <paste the v2 held-out line>)

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---
### Task 5: `ATO_PACK` — four action policies registered in `shadow` through the existing pack mechanism

**Files:**
- Create: `backend/services/ato/policies/ato-pack.js`
- Modify: `backend/gateway/server.js` (import `ATO_PACK`; `initSafety({ getDb: getDbOps, packs: [MARKETPLACE_PACK, ATO_PACK] })`)
- Test: `backend/services/ato/__tests__/ato-pack.test.js` (create)

**Interfaces:**
- Consumes: `PolicyRegistry`, `normalizePolicy`, `validatePolicy`, `evaluateGates` (core `policy-registry.js`); `mergePacks` (core `bootstrap.js`); `AGENT_CHECKPOINTS`, `MARKETPLACE_CHECKPOINTS` (core `constants.js`); `AGENT_SAFETY_POLICIES`; `MARKETPLACE_PACK`; `DETECTORS` (core `layers/rules-layer.js`).
- Produces:
  - `ATO_ACTION_CHECKPOINT = 'account_action'`, `ATO_CONTENT_TYPE = 'account_event'`.
  - `ATO_POLICY_IDS = { STEP_UP: 'TS-ATO-STEP-UP', REVOKE_SESSION: 'TS-ATO-REVOKE-SESSION', PAYOUT_HOLD: 'TS-ATO-PAYOUT-HOLD', LOCK: 'TS-ATO-LOCK' }`.
  - `ATO_POLICIES`; each policy carries `action: 'STEP_UP'|'REVOKE_SESSION'|'PAYOUT_HOLD'|'LOCK'` and `automaticAtBlock: boolean` (LOCK `false`).
  - `ATO_PACK = { name: 'ato', policies, detectors: {} }`.

- [ ] **Step 1: Write the failing tests** — `backend/services/ato/__tests__/ato-pack.test.js`:

```js
// ATO_PACK (R1, R2; plan ATO-2 ruling 2): four action policies, all shadow, registered through initSafety packs; the
// registry serves their mode/version/gates/audit unchanged and never matches them at a content checkpoint.
import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'fs';
import { PolicyRegistry, normalizePolicy, validatePolicy, evaluateGates, MODE_RANK } from '../../../agents/core/safety/policy-registry.js';
import { mergePacks } from '../../../agents/core/safety/bootstrap.js';
import { AGENT_CHECKPOINTS, MARKETPLACE_CHECKPOINTS } from '../../../agents/core/safety/constants.js';
import { AGENT_SAFETY_POLICIES } from '../../../agents/core/safety/policies/agent-safety-pack.js';
import { DETECTORS } from '../../../agents/core/safety/layers/rules-layer.js';
import { MARKETPLACE_PACK } from '../../trust-safety/policies/marketplace-pack.js';
import { ATO_PACK, ATO_POLICIES, ATO_POLICY_IDS, ATO_ACTION_CHECKPOINT, ATO_CONTENT_TYPE } from '../policies/ato-pack.js';

const memoryStore = () => {
  const rows = new Map();
  return { rows, loadAll: async () => [...rows.values()].map(r => structuredClone(r)), load: async (id) => (rows.has(id) ? structuredClone(rows.get(id)) : null), save: async (p) => { rows.set(p.policyId, structuredClone(p)); } };
};

describe('ATO_PACK definitions', () => {
  it('four policies, ids as specified, all shadow, non-content scope, rules layer only, valid', () => {
    expect(ATO_PACK.name).toBe('ato');
    expect(ATO_PACK.detectors).toEqual({});
    expect(ATO_POLICIES.map(p => p.policyId)).toEqual(['TS-ATO-STEP-UP', 'TS-ATO-REVOKE-SESSION', 'TS-ATO-PAYOUT-HOLD', 'TS-ATO-LOCK']);
    expect(Object.values(ATO_POLICY_IDS)).toEqual(ATO_POLICIES.map(p => p.policyId));
    for (const p of ATO_POLICIES) {
      expect(p).toMatchObject({ mode: 'shadow', category: 'account_takeover', layers: ['rules'], scope: { checkpoints: [ATO_ACTION_CHECKPOINT], contentTypes: [ATO_CONTENT_TYPE] }, packVersion: 1 });
      expect(() => validatePolicy(normalizePolicy(p))).not.toThrow();
      expect(p.rules).toBeUndefined();
    }
    expect(ATO_POLICIES.map(p => [p.action, p.automaticAtBlock])).toEqual([['STEP_UP', true], ['REVOKE_SESSION', true], ['PAYOUT_HOLD', true], ['LOCK', false]]);
  });
  it('merges with the marketplace pack (no duplicate ids, no detectors) into 25 + 4 policies', () => {
    const { policies, extraDetectors } = mergePacks([MARKETPLACE_PACK, ATO_PACK], { coreDetectorNames: Object.keys(DETECTORS), existingPolicyIds: AGENT_SAFETY_POLICIES.map(p => p.policyId) });
    expect(AGENT_SAFETY_POLICIES.length + MARKETPLACE_PACK.policies.length).toBe(25);
    expect(policies).toHaveLength(MARKETPLACE_PACK.policies.length + 4);
    expect(Object.keys(extraDetectors).sort()).toEqual(Object.keys(MARKETPLACE_PACK.detectors).sort());
  });
});

describe('the existing registry serves ATO_PACK unchanged (no extension)', () => {
  it('register: 4 new shadow rows (version 1) with a policy.registered audit each; a second boot is a no-op', async () => {
    const store = memoryStore();
    const audit = { record: vi.fn() };
    const reg = new PolicyRegistry({ store, audit });
    await reg.init();
    for (const def of ATO_POLICIES) await reg.register(def);
    expect([...store.rows.values()].map(p => [p.policyId, p.mode, p.version])).toEqual(ATO_POLICIES.map(p => [p.policyId, 'shadow', 1]));
    expect(audit.record.mock.calls.map(([e]) => [e.type, e.subject.id, e.summary.mode])).toEqual(ATO_POLICIES.map(p => ['policy.registered', p.policyId, 'shadow']));
    const before = JSON.stringify([...store.rows.values()]);
    const reg2 = new PolicyRegistry({ store, audit });
    await reg2.init();
    for (const def of ATO_POLICIES) await reg2.register(def);
    expect(JSON.stringify([...store.rows.values()])).toBe(before);
    expect(audit.record).toHaveBeenCalledTimes(4);
  });
  it('match() never returns an ATO policy at any content checkpoint or content type', async () => {
    const reg = new PolicyRegistry({ store: memoryStore() });
    await reg.init();
    for (const def of [...AGENT_SAFETY_POLICIES, ...MARKETPLACE_PACK.policies, ...ATO_POLICIES]) await reg.register(def);
    for (const cp of [...AGENT_CHECKPOINTS, ...MARKETPLACE_CHECKPOINTS]) {
      for (const ct of ['text', 'json', 'image', 'document']) {
        expect(reg.match(cp, ct).filter(p => p.policyId.startsWith('TS-ATO-'))).toEqual([]);
      }
    }
    expect(reg.match(ATO_ACTION_CHECKPOINT, ATO_CONTENT_TYPE).map(p => p.policyId)).toEqual(ATO_POLICIES.map(p => p.policyId));
  });
  it('gates block promotion without evidence (promotions are the user\'s, through the existing gates)', async () => {
    const reg = new PolicyRegistry({ store: memoryStore() });
    await reg.init();
    const p = await reg.register(ATO_POLICIES[0]);
    expect(evaluateGates(p).passed).toBe(false);
    expect(MODE_RANK[p.mode]).toBe(0);
  });
});

describe('gateway wiring', () => {
  it('initSafety registers ATO_PACK next to MARKETPLACE_PACK', () => {
    const src = readFileSync(new URL('../../../gateway/server.js', import.meta.url), 'utf8');
    expect(src).toContain("import { ATO_PACK } from '../services/ato/policies/ato-pack.js';");
    expect(src).toContain('initSafety({ getDb: getDbOps, packs: [MARKETPLACE_PACK, ATO_PACK] })');
  });
});
```

- [ ] **Step 2: Run to verify it fails**

Run: `npx vitest run backend/services/ato/__tests__/ato-pack.test.js`
Expected: FAIL. `Cannot find module '../policies/ato-pack.js'`.

- [ ] **Step 3: Implement** — `backend/services/ato/policies/ato-pack.js`:

```js
// backend/services/ato/policies/ato-pack.js
/**
 * ATO domain pack v1 (spec §7; plan ATO-2 ruling 2): the four prevention action policies. All start in shadow and are
 * registered via initSafety({ packs: [MARKETPLACE_PACK, ATO_PACK] }); an existing row is never overwritten (the registry
 * upgrades only by packVersion). They are NOT content policies: their scope names a checkpoint ('account_action') and a
 * content type ('account_event') that no engine.check() call ever uses, so no cascade layer, verdict or paid call runs for
 * them. The registry still serves their mode, version history, promotion gates and mode-change audit. The prevention
 * executor (services/ato/executor.js) reads mode and version and applies spec §7: shadow records the would-have action,
 * flag records and alerts, escalate opens an analyst case, block applies STEP_UP / REVOKE_SESSION / PAYOUT_HOLD. LOCK is
 * never automatic: at block it opens a priority analyst case. Promotions are the user's (no task or controller changes a mode).
 */
export const ATO_ACTION_CHECKPOINT = 'account_action';
export const ATO_CONTENT_TYPE = 'account_event';
export const ATO_POLICY_IDS = Object.freeze({ STEP_UP: 'TS-ATO-STEP-UP', REVOKE_SESSION: 'TS-ATO-REVOKE-SESSION', PAYOUT_HOLD: 'TS-ATO-PAYOUT-HOLD', LOCK: 'TS-ATO-LOCK' });
const PACK_VERSION = 1;
const scope = () => ({ checkpoints: [ATO_ACTION_CHECKPOINT], contentTypes: [ATO_CONTENT_TYPE] });
const base = { category: 'account_takeover', layers: ['rules'], severity: 'high', mode: 'shadow', packVersion: PACK_VERSION, owner: 'account-security' };

export const ATO_POLICIES = Object.freeze([
  {
    ...base, policyId: ATO_POLICY_IDS.STEP_UP, name: 'ATO step-up authentication', action: 'STEP_UP', automaticAtBlock: true, scope: scope(),
    description: 'Require an MFA step-up for a risky session or sensitive action (grey or high effective band).',
    constitution: 'Action policy (not a content policy). Fires on a login or sensitive change whose effective ATO band (score or kill chain) is grey or high. At block it issues a step-up challenge for the session.'
  },
  {
    ...base, policyId: ATO_POLICY_IDS.REVOKE_SESSION, name: 'ATO session revocation', action: 'REVOKE_SESSION', automaticAtBlock: true, scope: scope(),
    description: 'Revoke a session whose effective ATO band is high.',
    constitution: 'Action policy (not a content policy). Fires on an in-session event whose effective ATO band is high. At block it revokes the session.'
  },
  {
    ...base, policyId: ATO_POLICY_IDS.PAYOUT_HOLD, name: 'ATO payout hold', action: 'PAYOUT_HOLD', automaticAtBlock: true, scope: scope(),
    description: 'Hold a requested payout for 72 h (unless a case extends it) when its effective ATO band is grey or high.',
    constitution: 'Action policy (not a content policy). Fires on a payout request whose effective ATO band (score or kill chain) is grey or high. At block it holds the payout; the hold expires after 72 h unless an analyst case extends it.'
  },
  {
    ...base, policyId: ATO_POLICY_IDS.LOCK, name: 'ATO account lock (analyst only)', action: 'LOCK', automaticAtBlock: false, scope: scope(),
    description: 'Recommend locking the account when a high-band kill chain reaches cash-out setup. Never automatic: at escalate and block it opens a priority analyst case.',
    constitution: 'Action policy (not a content policy). Fires on a bank change or payout request when the effective ATO band is high and the kill chain reached CASHOUT_SETUP. The account is never locked automatically.'
  }
].map(p => Object.freeze(p)));

export const ATO_PACK = Object.freeze({ name: 'ato', policies: ATO_POLICIES, detectors: {} });
```

`backend/gateway/server.js`:
- After `import { MARKETPLACE_PACK } from '../services/trust-safety/policies/marketplace-pack.js';` add `import { ATO_PACK } from '../services/ato/policies/ato-pack.js';`.
- Change line 481 to `const safetyRuntime = await initSafety({ getDb: getDbOps, packs: [MARKETPLACE_PACK, ATO_PACK] });`.

- [ ] **Step 4: Run the tests**

Run: `npx vitest run backend/services/ato/__tests__/ato-pack.test.js backend/agents/core/safety/__tests__ backend/services/trust-safety/__tests__/coverage-marketplace.test.js`
Expected: PASS. `coverage-marketplace.test.js` is unchanged (it builds from the two content packs).

- [ ] **Step 5: Commit**

```bash
git add backend/services/ato/policies/ato-pack.js backend/services/ato/__tests__/ato-pack.test.js backend/gateway/server.js
git commit -m "feat(ato): ATO_PACK (step-up, revoke session, payout hold, lock) registered in shadow through initSafety packs

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---
### Task 6: Simulated step-up — core challenge store/service, simulator-side responder, label wall extension

**Files:**
- Create: `backend/agents/core/account-security/step-up.js`
- Create: `backend/services/ato/simulator/step-up-responder.js`
- Modify: `backend/services/ato/__tests__/label-wall.test.js` (`DETECTION_ENTRIES` + a responder reachability check)
- Test: `backend/agents/core/account-security/__tests__/step-up.test.js`, `backend/services/ato/__tests__/step-up-responder.test.js` (create)

**Interfaces:**
- Consumes: `assertField`, `rowData`, `isIsoTs`, `queryAllByRun` (core `fields.js`); `MFA_METHODS` (core `event-types.js`); `SessionStore` (core `sessions.js`); `hashInt` (`simulator/rng.js`).
- Produces (core `step-up.js`):
  - `CHALLENGE_STATUSES = ['ISSUED','PASSED','FAILED','EXPIRED']`, `STEP_UP_TTL_MS = 600000`.
  - `challengeIdFor(eventId) -> 'CHL-<16 hex>'`.
  - `StepUpStore({ getDb, accountField })`:
    - `get(id)`;
    - `issue({ accountId, sessionId, eventId, method, ts, runId, simulated }) -> { challenge, created }`;
    - `resolve(challengeId, outcome: 'PASSED'|'FAILED', atIso) -> { challenge, changed }` (after `expiresAt` → `EXPIRED`);
    - `expireDue(nowIso, limit) -> challenge[]`;
    - `listByRun(runId)`.
  - `StepUpService({ challenges, sessions })`:
    - `issue(...)` marks the session `stepUpRequired`, `stepUpChallengeId`;
    - `resolve(...)`: PASSED → `stepUpSatisfied: true`; FAILED → session `REVOKED`, `revokedReason: 'step_up_failed'`;
    - `expireDue(nowIso, limit)`.
- Produces (simulator):
  - `RESPONDER_RULES`.
  - `createStepUpResponder({ labels, seed }) -> { respond(challenge) -> { outcome: 'PASSED'|'FAILED', delayMs } }`.

- [ ] **Step 1: Write the failing tests**

`backend/agents/core/account-security/__tests__/step-up.test.js`:

```js
// Step-up challenge (spec §7; plan ATO-2 ruling 9): opaque ids, 10-minute TTL, session effects, idempotent issue.
import { describe, it, expect } from 'vitest';
import { fakeQueryDb } from '../../safety/__tests__/helpers/fake-query-db.js';
import { SessionStore } from '../sessions.js';
import { StepUpStore, StepUpService, challengeIdFor, STEP_UP_TTL_MS } from '../step-up.js';

const TS = '2026-12-10T10:00:00.000Z';
const at = (min) => new Date(Date.parse(TS) + min * 60e3).toISOString();
const setup = async () => {
  const db = fakeQueryDb();
  const sessions = new SessionStore({ getDb: () => db, accountField: 'accountId' });
  await sessions.save({ sessionId: 'S1', accountId: 'A1', status: 'ACTIVE', createdAt: TS, lastSeenAt: TS, stepUpSatisfied: false });
  const challenges = new StepUpStore({ getDb: () => db, accountField: 'accountId' });
  return { db, sessions, challenges, svc: new StepUpService({ challenges, sessions }) };
};
const req = { accountId: 'A1', sessionId: 'S1', eventId: 'E1', method: 'totp', ts: TS, runId: 'R1', simulated: true };

describe('StepUpStore / StepUpService', () => {
  it('issues one opaque challenge per event (idempotent) and marks the session', async () => {
    const { svc, sessions, db } = await setup();
    const a = await svc.issue(req);
    expect(a.created).toBe(true);
    expect(a.challenge).toEqual({ challengeId: challengeIdFor('E1'), accountId: 'A1', sessionId: 'S1', eventId: 'E1', method: 'totp', status: 'ISSUED', issuedAt: TS, expiresAt: at(10), resolvedAt: null, runId: 'R1', simulated: true });
    expect(a.challenge.challengeId).toMatch(/^CHL-[0-9a-f]{16}$/);
    expect((await svc.issue(req)).created).toBe(false);
    expect(db.tables.get('step_up_challenges').size).toBe(1);
    expect(await sessions.get('S1')).toMatchObject({ stepUpRequired: true, stepUpChallengeId: a.challenge.challengeId, status: 'ACTIVE' });
    expect(STEP_UP_TTL_MS).toBe(600000);
  });
  it('PASSED satisfies the session; a second resolve changes nothing', async () => {
    const { svc, sessions } = await setup();
    const { challenge } = await svc.issue(req);
    expect((await svc.resolve(challenge.challengeId, 'PASSED', at(1))).challenge).toMatchObject({ status: 'PASSED', resolvedAt: at(1) });
    expect(await sessions.get('S1')).toMatchObject({ stepUpRequired: false, stepUpSatisfied: true, status: 'ACTIVE' });
    expect((await svc.resolve(challenge.challengeId, 'FAILED', at(2))).changed).toBe(false);
  });
  it('FAILED revokes the session', async () => {
    const { svc, sessions } = await setup();
    const { challenge } = await svc.issue(req);
    await svc.resolve(challenge.challengeId, 'FAILED', at(1));
    expect(await sessions.get('S1')).toMatchObject({ status: 'REVOKED', revokedReason: 'step_up_failed', revokedAt: at(1), stepUpRequired: false });
  });
  it('an answer after the TTL is EXPIRED; expireDue sweeps issued challenges past expiresAt (bounded query)', async () => {
    const { svc, challenges, db } = await setup();
    const { challenge } = await svc.issue(req);
    expect((await svc.resolve(challenge.challengeId, 'PASSED', at(11))).challenge.status).toBe('EXPIRED');
    const b = await svc.issue({ ...req, eventId: 'E2' });
    expect((await svc.expireDue(at(5))).length).toBe(0);
    expect((await svc.expireDue(at(11))).map(c => [c.challengeId, c.status])).toEqual([[b.challenge.challengeId, 'EXPIRED']]);
    expect(db.calls.filter(c => c.op === 'query' && c.table === 'step_up_challenges').at(-1).where).toBe("data->>'status' = ? AND data->>'expiresAt' < ?");
    expect((await challenges.listByRun('R1')).length).toBe(2);
  });
  it('validates inputs', async () => {
    const { svc } = await setup();
    await expect(svc.issue({ ...req, method: 'email' })).rejects.toMatchObject({ code: 'invalid_challenge' });
    await expect(svc.issue({ ...req, ts: 'yesterday' })).rejects.toMatchObject({ code: 'invalid_challenge' });
    await expect(svc.resolve('CHL-0000000000000000', 'PASSED', at(1))).rejects.toMatchObject({ code: 'unknown_challenge' });
    await expect(svc.resolve(challengeIdFor('E1'), 'MAYBE', at(1))).rejects.toMatchObject({ code: 'invalid_outcome' });
  });
});
```

`backend/services/ato/__tests__/step-up-responder.test.js`:

```js
// Simulator-side step-up responder (R5; spec §5 actor rules). It may read labels; detection only ever sees the outcome.
import { describe, it, expect } from 'vitest';
import { createStepUpResponder, RESPONDER_RULES } from '../simulator/step-up-responder.js';
import { challengeIdFor } from '../../../agents/core/account-security/step-up.js';

const labels = [
  { attackType: 'phishing', eventIds: Array.from({ length: 2000 }, (_, i) => `PH-${i}`), sessionIds: ['SES-PH'] },
  { attackType: 'sim_swap', eventIds: ['SS-1', 'SS-2'], sessionIds: ['SES-SS'] },
  { attackType: 'mfa_fatigue', eventIds: ['MF-1', 'MF-2'], sessionIds: ['SES-MF'] },
  { attackType: 'session_hijack', eventIds: Array.from({ length: 400 }, (_, i) => `HJ-${i}`), sessionIds: ['SES-VICTIM'] },
  { attackType: 'credential_stuffing', eventIds: ['CS-1'], sessionIds: [] }
];
const ch = (eventId, method = 'totp') => ({ challengeId: challengeIdFor(eventId), eventId, sessionId: 'SES-X', method });
const r = createStepUpResponder({ labels, seed: 7 });
const passRate = (ids, method) => ids.filter(id => r.respond(ch(id, method)).outcome === 'PASSED').length / ids.length;

describe('createStepUpResponder', () => {
  it('legitimate sellers pass about 98 %', () => {
    const rate = passRate(Array.from({ length: 3000 }, (_, i) => `LEGIT-${i}`), 'totp');
    expect(rate).toBeGreaterThan(0.96);
    expect(rate).toBeLessThan(0.995);
  });
  it('phishers fail about 90 %; hijackers about 95 %', () => {
    const ph = passRate(labels[0].eventIds, 'totp');
    expect(ph).toBeGreaterThan(0.06);
    expect(ph).toBeLessThan(0.14);
    expect(passRate(labels[3].eventIds, 'sms')).toBeLessThan(0.1);
  });
  it('SIM-swap attackers pass SMS only; MFA-fatigue victims approve push only; stuffing never passes', () => {
    expect(r.respond(ch('SS-1', 'sms')).outcome).toBe('PASSED');
    expect(r.respond(ch('SS-2', 'totp')).outcome).toBe('FAILED');
    expect(r.respond(ch('MF-1', 'push')).outcome).toBe('PASSED');
    expect(r.respond(ch('MF-2', 'sms')).outcome).toBe('FAILED');
    expect(r.respond(ch('CS-1', 'sms')).outcome).toBe('FAILED');
  });
  it('the victim\'s own (unlabelled) event in a hijacked session is answered as legitimate', () => {
    expect(passRate(Array.from({ length: 500 }, (_, i) => `VICTIM-LOGIN-${i}`), 'push')).toBeGreaterThan(0.95);
  });
  it('is deterministic, answers only { outcome, delayMs }, and the delay never depends on the actor (no timing leak)', () => {
    const a = r.respond(ch('PH-5'));
    expect(createStepUpResponder({ labels, seed: 7 }).respond(ch('PH-5'))).toEqual(a);
    expect(Object.keys(a).sort()).toEqual(['delayMs', 'outcome']);
    const delays = (ids) => ids.map(id => r.respond(ch(id)).delayMs);
    const mean = (xs) => xs.reduce((s, x) => s + x, 0) / xs.length;
    const legit = delays(Array.from({ length: 2000 }, (_, i) => `LG-${i}`));
    const attack = delays(labels[0].eventIds);
    const [lo, hi] = RESPONDER_RULES.responseDelayMs;
    for (const d of [...legit, ...attack]) { expect(d).toBeGreaterThanOrEqual(lo); expect(d).toBeLessThan(hi); }
    expect(Math.abs(mean(legit) - mean(attack))).toBeLessThan((hi - lo) * 0.05);
  });
});
```

- [ ] **Step 2: Run to verify it fails**

Run: `npx vitest run backend/agents/core/account-security/__tests__/step-up.test.js backend/services/ato/__tests__/step-up-responder.test.js`
Expected: FAIL. `Cannot find module '../step-up.js'` and `Cannot find module '../simulator/step-up-responder.js'`.

- [ ] **Step 3: Implement the core** — `backend/agents/core/account-security/step-up.js`:

```js
// backend/agents/core/account-security/step-up.js
/**
 * Step-up challenges (spec §7; plan ATO-2 ruling 9): one challenge per event (id = hash of the event id, so the id carries
 * no role or timing information), a 10-minute TTL, and the session effect of the outcome: PASSED satisfies the session,
 * FAILED revokes it, EXPIRED leaves it pending. Who answers is outside this module: the core never sees why a challenge
 * passed or failed. Rows carry runId/simulated when the event did (cleanup by run).
 */
import { createHash } from 'crypto';
import { assertField, rowData, isIsoTs, queryAllByRun } from './fields.js';
import { MFA_METHODS } from './event-types.js';

const TABLE = 'step_up_challenges';
const PK = 'challenge_id';
export const CHALLENGE_STATUSES = Object.freeze(['ISSUED', 'PASSED', 'FAILED', 'EXPIRED']);
export const STEP_UP_TTL_MS = 600000;
export const challengeIdFor = (eventId) => `CHL-${createHash('sha256').update(`chl:${eventId}`).digest('hex').slice(0, 16)}`;
const fail = (code, why) => Object.assign(new Error(`${code}: ${why}`), { code });

export class StepUpStore {
  constructor({ getDb, accountField = 'accountId' }) {
    this.getDb = getDb;
    this.accountField = assertField(accountField);
  }

  async get(challengeId) { return challengeId ? rowData(await this.getDb().getById(TABLE, PK, challengeId)) : null; }

  async issue({ accountId, sessionId = null, eventId, method, ts, runId = null, simulated = false }) {
    if (!MFA_METHODS.includes(method)) throw fail('invalid_challenge', 'method');
    if (!isIsoTs(ts)) throw fail('invalid_challenge', 'ts');
    if (!eventId || !accountId) throw fail('invalid_challenge', 'ids');
    const challengeId = challengeIdFor(eventId);
    const existing = await this.get(challengeId);
    if (existing) return { challenge: existing, created: false };
    const challenge = {
      challengeId, [this.accountField]: accountId, sessionId, eventId, method, status: 'ISSUED',
      issuedAt: ts, expiresAt: new Date(Date.parse(ts) + STEP_UP_TTL_MS).toISOString(), resolvedAt: null, runId, simulated: simulated === true
    };
    await this.getDb().insert(TABLE, PK, challengeId, challenge);
    return { challenge, created: true };
  }

  async resolve(challengeId, outcome, atIso) {
    if (outcome !== 'PASSED' && outcome !== 'FAILED') throw fail('invalid_outcome', String(outcome).slice(0, 16));
    const c = await this.get(challengeId);
    if (!c) throw fail('unknown_challenge', 'not found');
    if (c.status !== 'ISSUED') return { challenge: c, changed: false };
    const next = { ...c, status: atIso > c.expiresAt ? 'EXPIRED' : outcome, resolvedAt: atIso };
    await this.getDb().insert(TABLE, PK, challengeId, next);
    return { challenge: next, changed: true };
  }

  /** Issued challenges past expiresAt (bounded on status + expiresAt in the WHERE clause), marked EXPIRED. */
  async expireDue(nowIso, limit = 500) {
    const rows = (await this.getDb().query(TABLE, "data->>'status' = ? AND data->>'expiresAt' < ?", ['ISSUED', nowIso], limit)).map(rowData)
      .filter(c => c && c.status === 'ISSUED' && c.expiresAt < nowIso);
    const out = [];
    for (const c of rows) {
      const next = { ...c, status: 'EXPIRED', resolvedAt: nowIso };
      await this.getDb().insert(TABLE, PK, c.challengeId, next);
      out.push(next);
    }
    return out;
  }

  listByRun(runId, limit = 1000) { return queryAllByRun(this.getDb(), TABLE, runId, limit); }
}

export class StepUpService {
  constructor({ challenges, sessions }) {
    this.challenges = challenges;
    this.sessions = sessions;
  }

  async issue(req) {
    const r = await this.challenges.issue(req);
    if (r.created && req.sessionId) {
      const s = await this.sessions.get(req.sessionId);
      if (s) await this.sessions.save({ ...s, stepUpRequired: true, stepUpChallengeId: r.challenge.challengeId });
    }
    return r;
  }

  async resolve(challengeId, outcome, atIso) {
    const r = await this.challenges.resolve(challengeId, outcome, atIso);
    if (r.changed && r.challenge.sessionId) {
      const s = await this.sessions.get(r.challenge.sessionId);
      if (s && r.challenge.status === 'PASSED') await this.sessions.save({ ...s, stepUpRequired: false, stepUpSatisfied: true });
      if (s && r.challenge.status === 'FAILED') await this.sessions.save({ ...s, stepUpRequired: false, status: 'REVOKED', revokedReason: 'step_up_failed', revokedAt: atIso });
    }
    return r;
  }

  expireDue(nowIso, limit) { return this.challenges.expireDue(nowIso, limit); }
}
```

- [ ] **Step 4: Implement the responder** — `backend/services/ato/simulator/step-up-responder.js`:

```js
// backend/services/ato/simulator/step-up-responder.js
/**
 * Simulator-side step-up responder (R5; spec §5): answers a platform step-up challenge the way the actor behind the event
 * would. It knows the actor from the plan's ground-truth labels (simulator code: may read labels). Detection code only
 * ever receives { outcome, delayMs }; the delay is drawn from the same distribution for every actor (no timing leak).
 *   legitimate seller: passes ~98 % | SIM-swap attacker: controls the phone, passes SMS only | phisher: fails ~90 %
 *   MFA-fatigue: the victim already approved after N push prompts during the attack's login, so a push step-up passes and
 *   any other method fails | session hijacker: holds a cookie, not a factor, fails ~95 % | credential stuffing: never passes.
 * Used by unit tests and the in-process enforced-posture evaluation only; the live gateway wires no responder (ATO-2
 * ruling 9). The actor is resolved by the challenged event id (labels list the attacker's events; a hijacked victim's
 * own login is unlabelled and is answered as legitimate).
 */
import { hashInt } from './rng.js';

export const RESPONDER_RULES = Object.freeze({ legitPassRate: 0.98, phishingFailRate: 0.9, hijackFailRate: 0.95, responseDelayMs: Object.freeze([5000, 40000]) });

export function createStepUpResponder({ labels, seed = 0 }) {
  const actorOf = new Map();
  for (const l of labels || []) for (const id of l.eventIds || []) actorOf.set(id, l.attackType);
  const unit = (key) => (hashInt(`responder:${seed}:${key}`) % 1000000) / 1000000;
  const [lo, hi] = RESPONDER_RULES.responseDelayMs;
  return {
    respond(challenge) {
      const actor = actorOf.get(challenge.eventId) ?? null;
      const roll = unit(`roll:${challenge.challengeId}`);
      const delayMs = lo + Math.floor(unit(`delay:${challenge.challengeId}`) * (hi - lo));
      let pass;
      if (actor === null) pass = roll < RESPONDER_RULES.legitPassRate;
      else if (actor === 'sim_swap') pass = challenge.method === 'sms';
      else if (actor === 'phishing') pass = roll >= RESPONDER_RULES.phishingFailRate;
      else if (actor === 'mfa_fatigue') pass = challenge.method === 'push';
      else if (actor === 'session_hijack') pass = roll >= RESPONDER_RULES.hijackFailRate;
      else pass = false;   // credential stuffing and anything unknown
      return { outcome: pass ? 'PASSED' : 'FAILED', delayMs };
    }
  };
}
```

- [ ] **Step 5: Extend the label wall** — `backend/services/ato/__tests__/label-wall.test.js`:
- Add `'services/ato/kill-chain.js'` and `'services/ato/policies/ato-pack.js'` to the `DETECTION_ENTRIES` array. Core `step-up.js`, `kill-chain.js` and `kill-chain-store.js` sit under `agents/**`, which is already scanned.
- Add this test inside the `describe`:

```js
  it('no detection entry reaches the simulator step-up responder (it reads labels)', () => {
    const responder = path.join(SIM, 'step-up-responder.js');
    expect(existsSync(responder)).toBe(true);
    for (const e of DETECTION_ENTRIES) expect([...closure(e)].filter(f => f === responder)).toEqual([]);
  });
```

Tasks 7–10 append their detection modules to the same array (each task names its line).

- [ ] **Step 6: Run the tests**

Run: `npx vitest run backend/agents/core/account-security backend/services/ato`
Expected: PASS.

- [ ] **Step 7: Commit**

```bash
git add backend/agents/core/account-security/step-up.js backend/agents/core/account-security/__tests__/step-up.test.js backend/services/ato/simulator/step-up-responder.js backend/services/ato/__tests__/step-up-responder.test.js backend/services/ato/__tests__/label-wall.test.js
git commit -m "feat(ato): simulated step-up (core challenges with session effects; simulator responder per spec §5 actor rules)

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---
### Task 7: Action executor — decision rules, mode semantics (lock never automatic), payout holds (72 h), cases, audit hooks and rollup

**Files:**
- Create: `backend/services/ato/config/ato-actions-v1.json`, `backend/services/ato/decide.js`, `backend/services/ato/payout-holds.js`, `backend/services/ato/executor.js`
- Modify: `backend/agents/core/safety/governance/audit-log.js` (five `account_security.*` types, additive)
- Modify: `backend/services/case-queue/index.js` (`account_security` cases admin-gated like `trust_safety`)
- Modify: `backend/services/ato/__tests__/label-wall.test.js` (append `'services/ato/decide.js'`, `'services/ato/executor.js'`, `'services/ato/payout-holds.js'` to `DETECTION_ENTRIES`)
- Test: `backend/services/ato/__tests__/decide.test.js`, `backend/services/ato/__tests__/executor.test.js`, `backend/services/case-queue/__tests__/ato-cases.test.js` (create)

**Interfaces:**
- Consumes:
  - `ATO_POLICY_IDS`, `ATO_POLICIES` (Task 5).
  - `StepUpService`, `StepUpStore` (Task 6); `SessionStore`; `IdentityStore`.
  - `BAND_RANK` (core `bands.js`); `STAGE_RANK` (Task 2).
  - `notifyAudit` (core `governance/notify.js`); `sanitizeAuditEvent`, `AUDIT_EVENT_TYPES` (core `audit-log.js`).
  - `ACCOUNT_FIELD`, `errorCode` (`constants.js`).
- Produces (`decide.js`):
  - `ACTION_RULES`, `loadActionRules(url)`, `validateActionRules(cfg)`.
  - `effectiveBandOf({ eventBand, chainBand, chainStage, review }) -> { band, reasons }`.
  - `firedRules(rules, { type, band, stage, hasSession }) -> rule[]`.
  - `reasonCode(text) -> /^[a-z0-9_]{1,60}$/` string.
- Produces (`payout-holds.js`):
  - `HOLD_TTL_MS = 259200000`, `holdIdFor(eventId)`.
  - `PayoutHoldStore({ getDb })`, with `get`, `create({ sellerId, eventId, amount, ts, runId, simulated, actionId, policyVersion }) -> { hold, created }`, `extend(holdId, untilIso, { caseId })`, `release(holdId, reason, atIso)`, `expireDue(nowIso, limit)` and `listByRun`.
- Produces (`executor.js`):
  - `OUTCOMES = ['would_have','flagged','case_opened','applied']`.
  - `actionIdFor(policyId, key)`, `dedupeKeyFor(action, { eventId, sessionId, sellerId, chainStartedAt })`.
  - `ROLLUP_EVERY_MS = 300000`, `ROLLUP_MAX = 200`.
  - `ActionExecutor({ getDb, getRegistry, getAudit, stepUp, sessions, identities, holds, clock, log, onChallengeIssued })`, with `execute({ rule, event, decision }) -> record | null`, `flushRollup()`, `status()` and `stats`.
  - `decision = { score, effectiveBand, chain: { stage, score, startedAt }, reasonCodes: string[], agentReview: object|null, weightsVersion }`.
- Action record (`ato_actions.data`) fields: `actionId, policyId, policyVersion, mode, action, outcome, sellerId, sessionId, eventId, eventType, score, effectiveBand, chainScore, killChainStage, weightsVersion, reasonCodes, agentReview, caseId, holdId, challengeId, ts, decidedAt, runId, simulated`.

- [ ] **Step 1: Write the failing tests**

`backend/services/ato/__tests__/decide.test.js`:

```js
// Decision rules (plan ATO-2 rulings 7, 14): declarative, pure.
import { describe, it, expect } from 'vitest';
import { ACTION_RULES, effectiveBandOf, firedRules, validateActionRules, reasonCode } from '../decide.js';

const fire = (type, band, stage = 'NONE', hasSession = true) => firedRules(ACTION_RULES, { type, band, stage, hasSession }).map(r => r.action);

describe('effectiveBandOf', () => {
  it('is the max of the event band and the chain band', () => {
    expect(effectiveBandOf({ eventBand: 'low', chainBand: 'grey', chainStage: 'CASHOUT_SETUP' })).toEqual({ band: 'grey', reasons: ['event_low', 'chain_grey'] });
    expect(effectiveBandOf({ eventBand: 'high', chainBand: 'grey', chainStage: 'ACCESS' })).toEqual({ band: 'high', reasons: ['event_high'] });
  });
  it('agent verdicts: BLOCK raises to high; ALLOW lowers to low unless the chain reached cash-out setup; CHALLENGE keeps', () => {
    expect(effectiveBandOf({ eventBand: 'grey', chainBand: 'low', chainStage: 'ACCESS', review: { status: 'done', verdict: 'BLOCK' } }).band).toBe('high');
    expect(effectiveBandOf({ eventBand: 'grey', chainBand: 'low', chainStage: 'ACCESS', review: { status: 'done', verdict: 'ALLOW' } })).toEqual({ band: 'low', reasons: ['event_grey', 'agent_allow'] });
    expect(effectiveBandOf({ eventBand: 'low', chainBand: 'grey', chainStage: 'CASHOUT_SETUP', review: { status: 'done', verdict: 'ALLOW' } })).toEqual({ band: 'grey', reasons: ['event_low', 'chain_grey', 'agent_allow_ignored_cashout_chain'] });
    expect(effectiveBandOf({ eventBand: 'grey', chainBand: 'low', chainStage: 'NONE', review: { status: 'done', verdict: 'CHALLENGE' } })).toEqual({ band: 'grey', reasons: ['event_grey', 'agent_challenge'] });
    expect(effectiveBandOf({ eventBand: 'grey', chainBand: 'low', chainStage: 'NONE', review: { status: 'skipped', reason: 'agent_error:ETIMEDOUT' } })).toEqual({ band: 'grey', reasons: ['event_grey', 'review_skipped_agent_error_etimedout'] });
  });
});

describe('firedRules (ato-actions-v1)', () => {
  it('grey: step-up on session events, hold on payouts; high: also revoke; lock needs high and cash-out setup', () => {
    expect(fire('LOGIN_SUCCESS', 'low')).toEqual([]);
    expect(fire('LOGIN_SUCCESS', 'grey')).toEqual(['STEP_UP']);
    expect(fire('LOGIN_SUCCESS', 'high')).toEqual(['STEP_UP', 'REVOKE_SESSION']);
    expect(fire('PAYOUT_REQUESTED', 'grey')).toEqual(['STEP_UP', 'PAYOUT_HOLD']);
    expect(fire('BANK_CHANGED', 'high', 'ACCESS')).toEqual(['STEP_UP', 'REVOKE_SESSION']);
    expect(fire('BANK_CHANGED', 'high', 'CASHOUT_SETUP')).toEqual(['STEP_UP', 'REVOKE_SESSION', 'LOCK']);
    expect(fire('PAYOUT_REQUESTED', 'high', 'CASHOUT')).toEqual(['STEP_UP', 'REVOKE_SESSION', 'PAYOUT_HOLD', 'LOCK']);
    expect(fire('PHONE_CHANGED', 'high', 'PERSISTENCE', false)).toEqual([]);   // support-channel change without a session
    expect(fire('LOGIN_FAILED', 'high')).toEqual([]);
  });
  it('validates the rules file against the pack', () => {
    expect(ACTION_RULES.version).toBe('ato-actions-v1');
    expect(() => validateActionRules({ ...ACTION_RULES, rules: [{ ...ACTION_RULES.rules[0], policyId: 'TS-OTHER' }] })).toThrow(expect.objectContaining({ code: 'action_rules_invalid' }));
    expect(() => validateActionRules({ ...ACTION_RULES, rules: [{ ...ACTION_RULES.rules[0], action: 'LOCK' }] })).toThrow(expect.objectContaining({ code: 'action_rules_invalid' }));
    expect(() => validateActionRules({ ...ACTION_RULES, rules: [{ ...ACTION_RULES.rules[0], minBand: 'red' }] })).toThrow(expect.objectContaining({ code: 'action_rules_invalid' }));
  });
  it('reasonCode normalises to a safe code', () => {
    expect(reasonCode('agent_error:ETIMEDOUT')).toBe('agent_error_etimedout');
    expect(reasonCode('x'.repeat(80))).toHaveLength(60);
  });
});
```

`backend/services/ato/__tests__/executor.test.js`:

```js
// Action executor (R2, R8; plan ATO-2 rulings 7, 8, 10, 11, 16): spec §7 mode semantics, TS-ATO-LOCK never automatic,
// deterministic ids (idempotency + dedupe), payout hold 72 h, cases, audit (individual + would-have rollup), no PII.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';
import { SessionStore } from '../../../agents/core/account-security/sessions.js';
import { StepUpStore, StepUpService } from '../../../agents/core/account-security/step-up.js';
import { sanitizeAuditEvent, AUDIT_EVENT_TYPES } from '../../../agents/core/safety/governance/audit-log.js';
import { IdentityStore } from '../identity-store.js';
import { PayoutHoldStore, HOLD_TTL_MS } from '../payout-holds.js';
import { ActionExecutor, actionIdFor, dedupeKeyFor, ROLLUP_MAX } from '../executor.js';
import { ACTION_RULES } from '../decide.js';

const RUN = 'SIM-7-EX';
const TS = '2026-12-10T10:00:00.000Z';
const rule = (action) => ACTION_RULES.rules.find(r => r.action === action);
const event = (over = {}) => ({ eventId: 'AEV-EX-000001', type: 'BANK_CHANGED', sellerId: 'SLR-E1', sessionId: 'SES-EX-1', ts: TS, amount: null, runId: RUN, simulated: true, ...over });
const decision = (over = {}) => ({ score: 84, effectiveBand: 'high', chain: { stage: 'CASHOUT_SETUP', score: 75, startedAt: TS }, reasonCodes: ['event_high', 'stage_cashout_setup', 'factor_device_new'], agentReview: null, weightsVersion: 'ato-weights-v2', ...over });
let db, audit, registry, modes, ex, sessions, identities, issued;

beforeEach(async () => {
  db = fakeQueryDb();
  audit = { record: vi.fn() };
  modes = {};
  registry = { get: (id) => ({ policyId: id, mode: modes[id] ?? 'shadow', version: 3 }) };
  sessions = new SessionStore({ getDb: () => db, accountField: 'sellerId' });
  identities = new IdentityStore({ getDb: () => db });
  await identities.provision({ sellerId: 'SLR-E1', email: 'slr-e1@example.test', phone: '+1-555-0100', mfa: { enabled: true, method: 'push', enrolledAt: TS }, bank: { token: 'btok_secret_000001', last4: '1111' }, state: 'ACTIVE', runId: RUN, simulated: true });
  await sessions.save({ sessionId: 'SES-EX-1', sellerId: 'SLR-E1', status: 'ACTIVE', createdAt: TS, lastSeenAt: TS, ip: '198.19.0.7', userAgent: 'UA-SECRET', runId: RUN, simulated: true });
  issued = [];
  ex = new ActionExecutor({
    getDb: () => db, getRegistry: () => registry, getAudit: () => audit, sessions, identities,
    stepUp: new StepUpService({ challenges: new StepUpStore({ getDb: () => db, accountField: 'sellerId' }), sessions }),
    holds: new PayoutHoldStore({ getDb: () => db }), clock: () => Date.parse('2026-12-10T10:00:05.000Z'), log: vi.fn(),
    onChallengeIssued: async (c) => { issued.push(c.challengeId); }
  });
});
const rows = (t) => [...(db.tables.get(t)?.values() || [])].map(r => r.data);
const auditTypes = () => audit.record.mock.calls.map(([e]) => e.type);

describe('shadow (the only live mode in ATO-2)', () => {
  it('records the would-have action with every required field and touches nothing else', async () => {
    const r = await ex.execute({ rule: rule('REVOKE_SESSION'), event: event(), decision: decision() });
    expect(r).toMatchObject({ policyId: 'TS-ATO-REVOKE-SESSION', policyVersion: 3, mode: 'shadow', action: 'REVOKE_SESSION', outcome: 'would_have', sellerId: 'SLR-E1', sessionId: 'SES-EX-1', eventId: 'AEV-EX-000001', eventType: 'BANK_CHANGED', score: 84, effectiveBand: 'high', chainScore: 75, killChainStage: 'CASHOUT_SETUP', weightsVersion: 'ato-weights-v2', caseId: null, holdId: null, challengeId: null, ts: TS, runId: RUN, simulated: true });
    expect(r.actionId).toBe(actionIdFor('TS-ATO-REVOKE-SESSION', 'session:SES-EX-1'));
    expect(r.actionId).toMatch(/^ACT-[0-9a-f]{20}$/);
    expect(rows('ato_actions')).toEqual([r]);
    expect(rows('cases')).toEqual([]);
    expect(rows('ato_payout_holds')).toEqual([]);
    expect(rows('step_up_challenges')).toEqual([]);
    expect((await sessions.get('SES-EX-1')).status).toBe('ACTIVE');
    expect(audit.record).not.toHaveBeenCalled();   // shadow records go into the rollup
    expect(JSON.stringify(r)).not.toMatch(/198\.19|UA-SECRET|example\.test|btok_|phishing|sim_swap|hijack|fatigue|stuffing/);
  });
  it('dedupes: one step-up / revoke per session, one hold per payout event, one lock per chain', async () => {
    expect(await ex.execute({ rule: rule('STEP_UP'), event: event(), decision: decision() })).not.toBeNull();
    expect(await ex.execute({ rule: rule('STEP_UP'), event: event({ eventId: 'AEV-EX-000002' }), decision: decision() })).toBeNull();
    expect(ex.stats.deduped).toBe(1);
    expect(dedupeKeyFor('PAYOUT_HOLD', { eventId: 'E9' })).toBe('event:E9');
    expect(dedupeKeyFor('LOCK', { sellerId: 'S', chainStartedAt: TS, eventId: 'E9' })).toBe(`chain:S:${TS}`);
    expect(dedupeKeyFor('STEP_UP', { eventId: 'E9', sessionId: null })).toBe('session:E9');
  });
  it('rolls would-have records up into one audit entry per 200 records (and on flush), counts only', async () => {
    for (let i = 0; i < ROLLUP_MAX; i++) await ex.execute({ rule: rule('PAYOUT_HOLD'), event: event({ eventId: `AEV-EX-${String(i + 10).padStart(6, '0')}`, type: 'PAYOUT_REQUESTED', amount: 100 }), decision: decision() });
    expect(auditTypes()).toEqual(['account_security.would_have_rollup']);
    const [e] = audit.record.mock.calls[0];
    expect(e.summary).toMatchObject({ total: 200, payoutHold: 200, stepUp: 0, revokeSession: 0, lock: 0 });
    expect(sanitizeAuditEvent(e).summary).toEqual(e.summary);
    await ex.execute({ rule: rule('LOCK'), event: event(), decision: decision() });
    ex.flushRollup();
    expect(audit.record.mock.calls[1][0].summary).toMatchObject({ total: 1, lock: 1 });
    ex.flushRollup();
    expect(audit.record).toHaveBeenCalledTimes(2);   // nothing pending: no empty entry
  });
});

describe('promoted modes (unit tests only; promotions are the user\'s)', () => {
  it('flag records and alerts through the audit log; the summary survives the sanitizer intact', async () => {
    modes['TS-ATO-STEP-UP'] = 'flag';
    const r = await ex.execute({ rule: rule('STEP_UP'), event: event(), decision: decision() });
    expect(r.outcome).toBe('flagged');
    const [e] = audit.record.mock.calls[0];
    expect(e).toMatchObject({ type: 'account_security.action_flagged', actor: 'ato-prevention', subject: { kind: 'account', id: 'SLR-E1' }, refs: [r.actionId, r.eventId] });
    expect(sanitizeAuditEvent(e).summary).toEqual(e.summary);
    expect(Object.keys(e.summary).sort()).toEqual(['action', 'chainScore', 'effectiveBand', 'mode', 'outcome', 'policyId', 'policyVersion', 'reasonCodes', 'score', 'stage', 'weightsVersion']);
  });
  it('escalate opens an account_security case with the recommended action and no PII', async () => {
    modes['TS-ATO-REVOKE-SESSION'] = 'escalate';
    const r = await ex.execute({ rule: rule('REVOKE_SESSION'), event: event(), decision: decision() });
    expect(r.outcome).toBe('case_opened');
    const [c] = rows('cases');
    expect(c).toMatchObject({ caseId: r.caseId, type: 'account_security', checkpoint: 'ATO_ACTION', status: 'OPEN', priority: 'HIGH', sellerId: 'SLR-E1', entityId: r.eventId, entityType: 'AUTH_EVENT', recommendedAction: 'REVOKE_SESSION', policyId: 'TS-ATO-REVOKE-SESSION', policyVersion: 3, actionId: r.actionId, agentId: 'ATO_PREVENTION' });
    expect(JSON.stringify(c)).not.toMatch(/198\.19|UA-SECRET|example\.test|btok_/);
    expect((await sessions.get('SES-EX-1')).status).toBe('ACTIVE');   // escalate never applies
    expect(auditTypes()).toEqual(['account_security.case_opened']);
  });
  it('block applies step-up (enrolled method), revoke and hold; each is audited', async () => {
    for (const p of ['TS-ATO-STEP-UP', 'TS-ATO-REVOKE-SESSION', 'TS-ATO-PAYOUT-HOLD']) modes[p] = 'block';
    const s = await ex.execute({ rule: rule('STEP_UP'), event: event(), decision: decision() });
    expect(s).toMatchObject({ outcome: 'applied', challengeId: expect.stringMatching(/^CHL-/) });
    expect(rows('step_up_challenges')).toEqual([expect.objectContaining({ method: 'push', status: 'ISSUED', sessionId: 'SES-EX-1' })]);
    expect(issued).toEqual([s.challengeId]);
    const v = await ex.execute({ rule: rule('REVOKE_SESSION'), event: event(), decision: decision() });
    expect(v.outcome).toBe('applied');
    expect(await sessions.get('SES-EX-1')).toMatchObject({ status: 'REVOKED', revokedReason: 'ato_policy', revokedAt: TS });
    const h = await ex.execute({ rule: rule('PAYOUT_HOLD'), event: event({ eventId: 'AEV-EX-000003', type: 'PAYOUT_REQUESTED', amount: 4200 }), decision: decision() });
    const [hold] = rows('ato_payout_holds');
    expect(hold).toMatchObject({ holdId: h.holdId, status: 'HELD', amount: 4200, heldAt: TS, expiresAt: new Date(Date.parse(TS) + HOLD_TTL_MS).toISOString(), extendedUntil: null, caseId: null, runId: RUN });
    expect(auditTypes()).toEqual(['account_security.action_applied', 'account_security.action_applied', 'account_security.payout_hold_changed', 'account_security.action_applied']);
  });
  it('TS-ATO-LOCK is never automatic: at block it opens a CRITICAL case and changes no account state', async () => {
    modes['TS-ATO-LOCK'] = 'block';
    const r = await ex.execute({ rule: rule('LOCK'), event: event(), decision: decision() });
    expect(r).toMatchObject({ mode: 'block', outcome: 'case_opened' });
    expect(r.reasonCodes).toContain('lock_never_automatic');
    expect(rows('cases')).toEqual([expect.objectContaining({ priority: 'CRITICAL', recommendedAction: 'LOCK', type: 'account_security' })]);
    expect((await identities.get('SLR-E1')).state).toBe('ACTIVE');
    expect((await sessions.get('SES-EX-1')).status).toBe('ACTIVE');
    expect(rows('ato_payout_holds')).toEqual([]);
  });
});

describe('fail-safe and isolation', () => {
  it('no registry -> shadow with reason registry_unavailable; draft/retired -> no record', async () => {
    const noReg = new ActionExecutor({ getDb: () => db, getRegistry: () => null, getAudit: () => audit, sessions, identities, stepUp: null, holds: new PayoutHoldStore({ getDb: () => db }), log: vi.fn() });
    const r = await noReg.execute({ rule: rule('REVOKE_SESSION'), event: event(), decision: decision() });
    expect(r).toMatchObject({ mode: 'shadow', outcome: 'would_have', policyVersion: null });
    expect(r.reasonCodes).toContain('registry_unavailable');
    modes['TS-ATO-STEP-UP'] = 'draft';
    expect(await ex.execute({ rule: rule('STEP_UP'), event: event(), decision: decision() })).toBeNull();
    expect(ex.stats.policyOff).toBe(1);
  });
  it('a failing write is counted and logged by code only; a throwing audit never breaks the action', async () => {
    const log = vi.fn();
    const broken = { ...db, getById: async () => null, insert: async () => { throw Object.assign(new Error('boom slr-e1@example.test'), { code: 'EX_WRITE' }); } };
    const bad = new ActionExecutor({ getDb: () => broken, getRegistry: () => registry, getAudit: () => audit, sessions, identities, stepUp: null, holds: null, log });
    expect(await bad.execute({ rule: rule('REVOKE_SESSION'), event: event(), decision: decision() })).toBeNull();
    expect(bad.stats).toMatchObject({ failed: 1, lastFailureCode: 'EX_WRITE' });
    expect(log).toHaveBeenCalledWith('[ato] action TS-ATO-REVOKE-SESSION failed for AEV-EX-000001: EX_WRITE');
    modes['TS-ATO-REVOKE-SESSION'] = 'flag';
    audit.record = () => { throw new Error('audit down'); };
    expect((await ex.execute({ rule: rule('REVOKE_SESSION'), event: event(), decision: decision() })).outcome).toBe('flagged');
  });
  it('the five account_security audit types exist (additive)', () => {
    for (const t of ['account_security.action_applied', 'account_security.action_flagged', 'account_security.case_opened', 'account_security.payout_hold_changed', 'account_security.would_have_rollup']) expect(AUDIT_EVENT_TYPES).toContain(t);
    expect(AUDIT_EVENT_TYPES).toContain('policy.promoted');
  });
});

describe('PayoutHoldStore', () => {
  it('create is idempotent per event; extend keeps a hold past 72 h; expireDue releases due holds only', async () => {
    const holds = new PayoutHoldStore({ getDb: () => db });
    const a = await holds.create({ sellerId: 'SLR-E1', eventId: 'E1', amount: 10, ts: TS, runId: RUN, simulated: true, actionId: 'ACT-1', policyVersion: 1 });
    expect(a.created).toBe(true);
    expect((await holds.create({ sellerId: 'SLR-E1', eventId: 'E1', amount: 10, ts: TS, runId: RUN, simulated: true, actionId: 'ACT-1', policyVersion: 1 })).created).toBe(false);
    const b = await holds.create({ sellerId: 'SLR-E1', eventId: 'E2', amount: 20, ts: TS, runId: RUN, simulated: true, actionId: 'ACT-2', policyVersion: 1 });
    await holds.extend(b.hold.holdId, '2026-12-20T00:00:00.000Z', { caseId: 'CASE-ATO-1' });
    const due = await holds.expireDue('2026-12-14T00:00:00.000Z');
    expect(due.map(h => [h.holdId, h.status, h.releaseReason])).toEqual([[a.hold.holdId, 'EXPIRED', 'expired']]);
    expect((await holds.get(b.hold.holdId))).toMatchObject({ status: 'HELD', extendedUntil: '2026-12-20T00:00:00.000Z', caseId: 'CASE-ATO-1' });
    await expect(holds.extend(b.hold.holdId, '2026-12-01T00:00:00.000Z', { caseId: 'CASE-ATO-1' })).rejects.toMatchObject({ code: 'invalid_hold_change' });
    expect((await holds.release(b.hold.holdId, 'analyst_release', '2026-12-15T00:00:00.000Z')).status).toBe('RELEASED');
    expect(db.calls.filter(c => c.op === 'query' && c.table === 'ato_payout_holds').at(-1).where).toBe("data->>'status' = ? AND data->>'expiresAt' < ?");
  });
});
```

`backend/services/case-queue/__tests__/ato-cases.test.js`:

```js
// Plan ATO-2 ruling 16: executor cases (type account_security) are admin-gated like trust_safety cases.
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
const TOKEN = 'ato-case-token';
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
beforeEach(() => { rows.clear(); rows.set('CASE-ATO-1', { caseId: 'CASE-ATO-1', type: 'account_security', checkpoint: 'ATO_ACTION', priority: 'CRITICAL', status: 'OPEN', sellerId: 'S1', recommendedAction: 'LOCK', createdAt: '2026-12-10T00:00:00Z' }); });
const send = (method, path, body, token) => fetch(base + path, { method, headers: { 'content-type': 'application/json', ...(token ? { 'x-safety-admin-token': token } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });

describe('account_security cases', () => {
  it('status, assign and notes need the admin token', async () => {
    expect((await send('PATCH', '/CASE-ATO-1/status', { status: 'RESOLVED' })).status).toBe(401);
    expect((await send('PATCH', '/CASE-ATO-1/assign', { assignee: 'x' })).status).toBe(401);
    expect((await send('POST', '/CASE-ATO-1/notes', { author: 'x', text: 'y' })).status).toBe(401);
    expect(rows.get('CASE-ATO-1').status).toBe('OPEN');
    expect((await send('PATCH', '/CASE-ATO-1/status', { status: 'IN_REVIEW' }, TOKEN)).status).toBe(200);
  });
  it('list reads mark them redacted without the token', async () => {
    const body = await (await send('GET', '/')).json();
    expect(body.data.find(c => c.caseId === 'CASE-ATO-1')).toMatchObject({ redacted: true, recommendedAction: 'LOCK' });
  });
});
```

- [ ] **Step 2: Run to verify it fails**

Run: `npx vitest run backend/services/ato/__tests__/decide.test.js backend/services/ato/__tests__/executor.test.js backend/services/case-queue/__tests__/ato-cases.test.js`
Expected: FAIL. Missing modules (`../decide.js`, `../executor.js`, `../payout-holds.js`); the case-queue test returns 200 instead of 401.

- [ ] **Step 3: Rules and decision helpers**

`backend/services/ato/config/ato-actions-v1.json`:

```json
{
  "version": "ato-actions-v1",
  "description": "ATO prevention rules (spec §7; plan ATO-2 ruling 7). A rule fires when the event type matches, the effective band (max of event and kill-chain band, after the agent verdict) reaches minBand, the kill chain reached minStage (if given) and the event has a session (if required). The policy's mode then decides what happens (shadow: would-have record only).",
  "rules": [
    { "policyId": "TS-ATO-STEP-UP", "action": "STEP_UP", "types": ["LOGIN_SUCCESS", "PASSWORD_RESET_COMPLETED", "EMAIL_CHANGED", "PHONE_CHANGED", "MFA_RESET", "BANK_CHANGED", "PAYOUT_REQUESTED"], "minBand": "grey", "requiresSession": true },
    { "policyId": "TS-ATO-REVOKE-SESSION", "action": "REVOKE_SESSION", "types": ["LOGIN_SUCCESS", "PASSWORD_RESET_COMPLETED", "EMAIL_CHANGED", "PHONE_CHANGED", "MFA_RESET", "BANK_CHANGED", "PAYOUT_REQUESTED"], "minBand": "high", "requiresSession": true },
    { "policyId": "TS-ATO-PAYOUT-HOLD", "action": "PAYOUT_HOLD", "types": ["PAYOUT_REQUESTED"], "minBand": "grey", "requiresSession": false },
    { "policyId": "TS-ATO-LOCK", "action": "LOCK", "types": ["BANK_CHANGED", "PAYOUT_REQUESTED"], "minBand": "high", "minStage": "CASHOUT_SETUP", "requiresSession": false }
  ]
}
```

`backend/services/ato/decide.js`:

```js
// backend/services/ato/decide.js
/** Pure decision helpers (plan ATO-2 rulings 7, 14): the effective band and the rules that fire. Label-blind. */
import { readFileSync } from 'fs';
import { BAND_RANK } from '../../agents/core/account-security/bands.js';
import { STAGE_RANK } from '../../agents/core/account-security/kill-chain.js';
import { AUTH_EVENT_TYPES } from '../../agents/core/account-security/event-types.js';
import { ATO_POLICIES } from './policies/ato-pack.js';

const RULES_URL = new URL('./config/ato-actions-v1.json', import.meta.url);
const ACTION_OF = new Map(ATO_POLICIES.map(p => [p.policyId, p.action]));
const bad = (why) => Object.assign(new Error(`invalid action rules: ${why}`), { code: 'action_rules_invalid' });

/** Any text -> a safe reason code (lower-case [a-z0-9_], at most 60 characters). */
export const reasonCode = (text) => String(text).toLowerCase().replace(/[^a-z0-9_]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 60);

export function validateActionRules(cfg) {
  if (!cfg || typeof cfg.version !== 'string' || !Array.isArray(cfg.rules) || !cfg.rules.length) throw bad('shape');
  for (const r of cfg.rules) {
    if (!ACTION_OF.has(r.policyId)) throw bad(`unknown policy ${r.policyId}`);
    if (ACTION_OF.get(r.policyId) !== r.action) throw bad(`action ${r.action} does not match ${r.policyId}`);
    if (!Object.hasOwn(BAND_RANK, r.minBand)) throw bad('minBand');
    if (r.minStage !== undefined && !Object.hasOwn(STAGE_RANK, r.minStage)) throw bad('minStage');
    if (!Array.isArray(r.types) || !r.types.length || r.types.some(t => !AUTH_EVENT_TYPES.includes(t))) throw bad('types');
    if (typeof r.requiresSession !== 'boolean') throw bad('requiresSession');
  }
  return cfg;
}

export function loadActionRules(url = RULES_URL) {
  let parsed;
  try { parsed = JSON.parse(readFileSync(url, 'utf8')); } catch (err) { throw Object.assign(new Error('action rules are not readable JSON', { cause: err }), { code: 'action_rules_parse' }); }
  return Object.freeze(validateActionRules(parsed));
}
export const ACTION_RULES = loadActionRules();

export function effectiveBandOf({ eventBand, chainBand, chainStage, review = null }) {
  const chainHigher = BAND_RANK[chainBand] > BAND_RANK[eventBand];
  let band = chainHigher ? chainBand : eventBand;
  const reasons = [`event_${eventBand}`];
  if (chainHigher) reasons.push(`chain_${chainBand}`);
  const verdict = review?.verdict ?? null;
  if (verdict === 'BLOCK') {
    if (band !== 'high') { band = 'high'; reasons.push('agent_block'); }
  } else if (verdict === 'ALLOW') {
    if (band !== 'low' && STAGE_RANK[chainStage] < STAGE_RANK.CASHOUT_SETUP) { band = 'low'; reasons.push('agent_allow'); }
    else if (band !== 'low') reasons.push('agent_allow_ignored_cashout_chain');
  } else if (verdict) {
    reasons.push(reasonCode(`agent_${verdict}`));
  }
  if (review?.status === 'skipped') reasons.push(reasonCode(`review_skipped_${review.reason}`));
  return { band, reasons };
}

export function firedRules(rules, { type, band, stage, hasSession }) {
  return rules.rules.filter(r => r.types.includes(type)
    && BAND_RANK[band] >= BAND_RANK[r.minBand]
    && (r.minStage === undefined || STAGE_RANK[stage] >= STAGE_RANK[r.minStage])
    && (!r.requiresSession || hasSession));
}
```

- [ ] **Step 4: Payout holds** — `backend/services/ato/payout-holds.js`:

```js
// backend/services/ato/payout-holds.js
/** ato_payout_holds (spec §7; plan ATO-2 ruling 10). A hold is a row here, never a change to the live payouts table
 *  (simulated payouts are PAYOUT_REQUESTED auth events). It expires 72 h after heldAt unless a case extended it. */
import { createHash } from 'crypto';
import { rowData, queryAllByRun } from '../../agents/core/account-security/fields.js';

const TABLE = 'ato_payout_holds';
const PK = 'hold_id';
export const HOLD_TTL_MS = 259200000;
export const holdIdFor = (eventId) => `HLD-${createHash('sha256').update(`hld:${eventId}`).digest('hex').slice(0, 16)}`;
const invalid = (why) => Object.assign(new Error(`invalid hold change: ${why}`), { code: 'invalid_hold_change' });

export class PayoutHoldStore {
  constructor({ getDb }) { this.getDb = getDb; }

  async get(holdId) { return holdId ? rowData(await this.getDb().getById(TABLE, PK, holdId)) : null; }

  async create({ sellerId, eventId, amount, ts, runId = null, simulated = false, actionId = null, policyVersion = null }) {
    const holdId = holdIdFor(eventId);
    const existing = await this.get(holdId);
    if (existing) return { hold: existing, created: false };
    const hold = {
      holdId, sellerId, eventId, amount: Number.isFinite(amount) ? amount : null, status: 'HELD', heldAt: ts,
      expiresAt: new Date(Date.parse(ts) + HOLD_TTL_MS).toISOString(), extendedUntil: null, caseId: null,
      releasedAt: null, releaseReason: null, actionId, policyVersion, runId, simulated: simulated === true
    };
    await this.getDb().insert(TABLE, PK, holdId, hold);
    return { hold, created: true };
  }

  async extend(holdId, untilIso, { caseId }) {
    const h = await this.get(holdId);
    if (!h || h.status !== 'HELD' || !caseId || !(untilIso > h.expiresAt)) throw invalid('extend');
    const next = { ...h, extendedUntil: untilIso, caseId };
    await this.getDb().insert(TABLE, PK, holdId, next);
    return next;
  }

  async release(holdId, reason, atIso) {
    const h = await this.get(holdId);
    if (!h || h.status !== 'HELD') throw invalid('release');
    const next = { ...h, status: 'RELEASED', releasedAt: atIso, releaseReason: String(reason).slice(0, 40) };
    await this.getDb().insert(TABLE, PK, holdId, next);
    return next;
  }

  /** Holds past expiresAt (bounded in the WHERE clause) and not extended past now -> EXPIRED. */
  async expireDue(nowIso, limit = 500) {
    const rows = (await this.getDb().query(TABLE, "data->>'status' = ? AND data->>'expiresAt' < ?", ['HELD', nowIso], limit)).map(rowData)
      .filter(h => h && h.status === 'HELD' && h.expiresAt < nowIso && !(h.extendedUntil && h.extendedUntil >= nowIso));
    const out = [];
    for (const h of rows) {
      const next = { ...h, status: 'EXPIRED', releasedAt: nowIso, releaseReason: 'expired' };
      await this.getDb().insert(TABLE, PK, h.holdId, next);
      out.push(next);
    }
    return out;
  }

  listByRun(runId, limit = 1000) { return queryAllByRun(this.getDb(), TABLE, runId, limit); }
}
```

- [ ] **Step 5: Audit types (core, additive)** — `backend/agents/core/safety/governance/audit-log.js`. Append to the `AUDIT_EVENT_TYPES` array, after `'audit.selftest'`:

```js
  'account_security.action_applied', 'account_security.action_flagged', 'account_security.case_opened',
  'account_security.payout_hold_changed', 'account_security.would_have_rollup'
```

Nothing else in that file changes.

- [ ] **Step 6: The executor** — `backend/services/ato/executor.js`:

```js
// backend/services/ato/executor.js
/**
 * ATO action executor (spec §7; plan ATO-2 rulings 7, 8, 10, 11). For one fired rule on one event it reads the policy's
 * mode and version from the policy registry and does exactly what the mode says:
 *   shadow -> would_have (record only) | flag -> flagged (record + audit alert) | escalate -> case_opened (analyst case
 *   with the recommended action) | block -> applied for STEP_UP (challenge), REVOKE_SESSION (session revoked) and
 *   PAYOUT_HOLD (72 h hold). TS-ATO-LOCK is never automatic: at escalate AND block it opens a CRITICAL case.
 * No registry -> shadow (reason registry_unavailable): the executor never applies without a readable mode. draft/retired
 * -> nothing. Action ids are a hash of (policyId, dedupe key): idempotent under re-delivery and one action per session /
 * payout / chain. Records carry ids, scores, versions, stage and reason codes only (no PII). Never throws: a failure is
 * counted and logged by code. Audit (R8): individual notifyAudit entries for flagged, case_opened, applied and hold
 * changes; shadow records roll up (counts per policy) every 5 min or 200 records. Never consults ground truth.
 */
import { createHash } from 'crypto';
import { notifyAudit } from '../../agents/core/safety/governance/notify.js';
import { ACCOUNT_FIELD, errorCode } from './constants.js';

const TABLE = 'ato_actions';
const PK = 'action_id';
export const OUTCOMES = Object.freeze(['would_have', 'flagged', 'case_opened', 'applied']);
export const ROLLUP_EVERY_MS = 300000;
export const ROLLUP_MAX = 200;
const ACTOR = 'ato-prevention';
const ROLLUP_KEYS = Object.freeze({ 'TS-ATO-STEP-UP': 'stepUp', 'TS-ATO-REVOKE-SESSION': 'revokeSession', 'TS-ATO-PAYOUT-HOLD': 'payoutHold', 'TS-ATO-LOCK': 'lock' });
const hash = (s, n) => createHash('sha256').update(s).digest('hex').slice(0, n);
export const actionIdFor = (policyId, key) => `ACT-${hash(`${policyId}:${key}`, 20)}`;

export function dedupeKeyFor(action, { eventId, sessionId = null, sellerId = null, chainStartedAt = null }) {
  if (action === 'STEP_UP' || action === 'REVOKE_SESSION') return `session:${sessionId ?? eventId}`;
  if (action === 'PAYOUT_HOLD') return `event:${eventId}`;
  return `chain:${sellerId}:${chainStartedAt ?? eventId}`;
}

export class ActionExecutor {
  constructor({ getDb, getRegistry = () => null, getAudit = () => null, stepUp = null, sessions = null, identities = null, holds = null, clock = Date.now, log = (m) => console.warn(m), onChallengeIssued = null }) {
    Object.assign(this, { getDb, getRegistry, getAudit, stepUp, sessions, identities, holds, clock, log, onChallengeIssued });
    this.stats = { decided: 0, wouldHave: 0, flagged: 0, casesOpened: 0, applied: 0, deduped: 0, policyOff: 0, failed: 0, lastFailureCode: null };
    this.rollup = { counts: {}, total: 0, since: null };
  }

  _now() { return new Date(this.clock()).toISOString(); }

  _mode(policyId) {
    const reg = this.getRegistry?.() ?? null;
    if (!reg) return { mode: 'shadow', version: null, fallback: 'registry_unavailable' };
    const p = reg.get(policyId);
    if (!p) return { mode: 'shadow', version: null, fallback: 'policy_not_registered' };
    return { mode: p.mode, version: p.version ?? null, fallback: null };
  }

  async execute({ rule, event, decision }) {
    try {
      return await this._execute(rule, event, decision);
    } catch (err) {
      this.stats.failed++;
      this.stats.lastFailureCode = errorCode(err);
      this.log(`[ato] action ${rule.policyId} failed for ${event.eventId}: ${errorCode(err)}`);
      return null;
    }
  }

  async _execute(rule, event, d) {
    const { mode, version, fallback } = this._mode(rule.policyId);
    if (mode === 'draft' || mode === 'retired') { this.stats.policyOff++; return null; }
    const sellerId = event[ACCOUNT_FIELD];
    const actionId = actionIdFor(rule.policyId, dedupeKeyFor(rule.action, { eventId: event.eventId, sessionId: event.sessionId ?? null, sellerId, chainStartedAt: d.chain?.startedAt ?? null }));
    const db = this.getDb();
    if (await db.getById(TABLE, PK, actionId)) { this.stats.deduped++; return null; }
    const record = {
      actionId, policyId: rule.policyId, policyVersion: version, mode, action: rule.action, outcome: null,
      [ACCOUNT_FIELD]: sellerId, sessionId: event.sessionId ?? null, eventId: event.eventId, eventType: event.type,
      score: d.score, effectiveBand: d.effectiveBand, chainScore: d.chain?.score ?? 0, killChainStage: d.chain?.stage ?? 'NONE',
      weightsVersion: d.weightsVersion ?? null, reasonCodes: [...d.reasonCodes, ...(fallback ? [fallback] : [])],
      agentReview: d.agentReview ?? null, caseId: null, holdId: null, challengeId: null,
      ts: event.ts, decidedAt: this._now(), runId: event.runId ?? null, simulated: event.simulated === true
    };
    if (mode === 'shadow') record.outcome = 'would_have';
    else if (mode === 'flag') record.outcome = 'flagged';
    else if (mode === 'escalate' || (mode === 'block' && rule.action === 'LOCK')) {
      if (rule.action === 'LOCK') record.reasonCodes.push('lock_never_automatic');
      record.caseId = await this._openCase(record);
      record.outcome = 'case_opened';
    } else if (mode === 'block') {
      await this._apply(record, event);
      record.outcome = 'applied';
    } else {
      record.outcome = 'would_have';
      record.reasonCodes.push('unknown_mode');
    }
    await db.insert(TABLE, PK, actionId, record);
    this.stats.decided++;
    this.stats[{ would_have: 'wouldHave', flagged: 'flagged', case_opened: 'casesOpened', applied: 'applied' }[record.outcome]]++;
    this._audit(record);
    return record;
  }

  async _openCase(record) {
    const db = this.getDb();
    const caseId = `CASE-ATO-${hash(`case:${record.actionId}`, 12).toUpperCase()}`;
    if (!(await db.getById('cases', 'case_id', caseId))) {
      await db.insert('cases', 'case_id', caseId, {
        caseId, type: 'account_security', checkpoint: 'ATO_ACTION',
        priority: record.action === 'LOCK' ? 'CRITICAL' : record.effectiveBand === 'high' ? 'HIGH' : 'MEDIUM',
        status: 'OPEN', sellerId: record[ACCOUNT_FIELD], entityId: record.eventId, entityType: 'AUTH_EVENT',
        decision: record.action, recommendedAction: record.action, riskScore: record.score, reasoning: record.reasonCodes.join(', '),
        agentId: 'ATO_PREVENTION', policyId: record.policyId, policyVersion: record.policyVersion, actionId: record.actionId,
        mode: record.mode, killChainStage: record.killChainStage, createdAt: this._now()
      });
    }
    return caseId;
  }

  async _apply(record, event) {
    const sellerId = record[ACCOUNT_FIELD];
    if (record.action === 'STEP_UP') {
      const identity = await this.identities.get(sellerId);
      const method = identity?.mfa?.enabled && identity.mfa.method ? identity.mfa.method : 'sms';
      const { challenge, created } = await this.stepUp.issue({ accountId: sellerId, sessionId: record.sessionId, eventId: record.eventId, method, ts: event.ts, runId: record.runId, simulated: record.simulated });
      record.challengeId = challenge.challengeId;
      if (created && this.onChallengeIssued) {
        try { await this.onChallengeIssued(challenge); } catch (err) { record.reasonCodes.push(`responder_error_${errorCode(err).toLowerCase().replace(/[^a-z0-9_]/g, '_')}`); }
      }
    } else if (record.action === 'REVOKE_SESSION') {
      const s = await this.sessions.get(record.sessionId);
      if (s && s.status !== 'REVOKED') await this.sessions.save({ ...s, status: 'REVOKED', revokedReason: 'ato_policy', revokedAt: event.ts });
    } else if (record.action === 'PAYOUT_HOLD') {
      const { hold, created } = await this.holds.create({ sellerId, eventId: record.eventId, amount: event.amount, ts: event.ts, runId: record.runId, simulated: record.simulated, actionId: record.actionId, policyVersion: record.policyVersion });
      record.holdId = hold.holdId;
      if (created) this._notify('account_security.payout_hold_changed', record, { holdStatus: 'HELD', policyId: record.policyId, policyVersion: record.policyVersion }, [record.actionId, hold.holdId]);
    }
  }

  _summary(r) {
    return { policyId: r.policyId, policyVersion: r.policyVersion, mode: r.mode, action: r.action, outcome: r.outcome, score: r.score, effectiveBand: r.effectiveBand, chainScore: r.chainScore, stage: r.killChainStage, weightsVersion: r.weightsVersion, reasonCodes: r.reasonCodes };
  }

  _notify(type, record, summary, refs) {
    notifyAudit(this.getAudit?.() ?? null, { type, actor: ACTOR, subject: { kind: 'account', id: record[ACCOUNT_FIELD] }, summary, refs });
  }

  _audit(record) {
    if (record.outcome === 'would_have') { this._rollup(record); return; }
    const type = { flagged: 'account_security.action_flagged', case_opened: 'account_security.case_opened', applied: 'account_security.action_applied' }[record.outcome];
    this._notify(type, record, this._summary(record), [record.actionId, record.eventId, ...(record.caseId ? [record.caseId] : [])]);
  }

  _rollup(record) {
    if (this.rollup.since === null) this.rollup.since = this._now();
    const key = ROLLUP_KEYS[record.policyId];
    this.rollup.counts[key] = (this.rollup.counts[key] || 0) + 1;
    this.rollup.total++;
    if (this.rollup.total >= ROLLUP_MAX || this.clock() - Date.parse(this.rollup.since) >= ROLLUP_EVERY_MS) this.flushRollup();
  }

  /** Writes the pending would-have counts as one audit entry (no ids). Called on size/time and on stop. */
  flushRollup() {
    if (!this.rollup.total) return;
    const summary = { windowStart: this.rollup.since, windowEnd: this._now(), total: this.rollup.total, ...Object.fromEntries(Object.values(ROLLUP_KEYS).map(k => [k, this.rollup.counts[k] || 0])) };
    this.rollup = { counts: {}, total: 0, since: null };
    notifyAudit(this.getAudit?.() ?? null, { type: 'account_security.would_have_rollup', actor: ACTOR, subject: { kind: 'policy_pack', id: 'ato' }, summary, refs: [] });
  }

  status() { return { ...this.stats, rollupPending: this.rollup.total }; }
}
```

- [ ] **Step 7: Case queue gate** — `backend/services/case-queue/index.js`. Replace `const isSafetyCase = (c) => c?.type === 'trust_safety';` with:

```js
// trust_safety cases carry (PII-redacted) message text; account_security cases (ATO prevention, plan ATO-2 ruling 16)
// feed promotion evidence later, so both are admin-gated for mutations and read redacted without the token.
const GATED_CASE_TYPES = new Set(['trust_safety', 'account_security']);
const isSafetyCase = (c) => GATED_CASE_TYPES.has(c?.type);
```

- [ ] **Step 8: Label wall** — append `'services/ato/decide.js'`, `'services/ato/executor.js'` and `'services/ato/payout-holds.js'` to `DETECTION_ENTRIES`.

- [ ] **Step 9: Run the tests**

Run: `npx vitest run backend/services/ato backend/services/case-queue backend/agents/core/safety/__tests__/audit-log.test.js backend/agents/core/safety/__tests__/audit-hooks.test.js`
Expected: PASS (all, including the existing `safety-gate.test.js`).

- [ ] **Step 10: Commit**

```bash
git add backend/services/ato/config/ato-actions-v1.json backend/services/ato/decide.js backend/services/ato/payout-holds.js backend/services/ato/executor.js backend/agents/core/safety/governance/audit-log.js backend/services/case-queue/index.js backend/services/ato/__tests__/decide.test.js backend/services/ato/__tests__/executor.test.js backend/services/case-queue/__tests__/ato-cases.test.js backend/services/ato/__tests__/label-wall.test.js
git commit -m "feat(ato): action executor (spec §7 modes, lock never automatic, 72 h payout holds, cases, audit + would-have rollup)

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---
### Task 8: Prevention pipeline — kill chain → effective band → (review) → rules → executor; ingestion hook; failure-isolated boot; sweeper

**Files:**
- Create: `backend/services/ato/prevention.js`
- Modify: `backend/services/ato/executor.js` (add `auditHoldChange(hold)`), `backend/services/ato/api.js` (whitelist `preventionFailed`), `backend/services/ato/ingestion.js` (`setPrevention`, post-commit hook, `preventionFailed`), `backend/services/ato/boot.js` (attach/stop prevention), `backend/gateway/server.js` (pass `getSafetyRuntime`), `.env.example` (`ATO_PREVENTION=true`)
- Modify: `backend/services/ato/__tests__/label-wall.test.js` (append `'services/ato/prevention.js'`), `backend/services/ato/__tests__/boot.test.js` (prevention cases)
- Test: `backend/services/ato/__tests__/prevention.test.js` (create)

**Interfaces:**
- Consumes:
  - `createKillChainTracker` (Task 2).
  - `ACTION_RULES`, `effectiveBandOf`, `firedRules`, `reasonCode` (Task 7); `ActionExecutor`, `PayoutHoldStore` (Task 7).
  - `StepUpStore`, `StepUpService` (Task 6); `SessionStore`, `IdentityStore`.
  - `isMissingAtoTable` (Task 1).
  - Ingestion's local `raw` (Task 3).
- Produces:
  - `REVIEWABLE_TYPES`, `SWEEP_EVERY_MS = 600000`.
  - `AtoPrevention`:
    - `handle(event, { raw }) -> records[] | { deferred: true } | null`;
    - `sweep()`;
    - `start()`;
    - `stop({ timeoutMs })`;
    - `status()`.
  - The **reviewer contract** (implemented in Task 9): `reviewer.enqueue(job, onSettled)`, where `job = { event, chain, band }` and `onSettled(review)` is called exactly once with `review = { status: 'done', verdict } | { status: 'skipped', reason, verdict? }`; `reviewer.stop({ timeoutMs })`; `reviewer.status()`.
  - `createAtoPrevention({ getDb, getRegistry, getAudit, reviewer, onChallengeIssued, clock, log }) -> AtoPrevention`.
  - `AtoIngestion.setPrevention(p)`; status key `preventionFailed`.
  - `startAtoServices({ …, getSafetyRuntime, createReviewer, loadPrevention })` → `runtime.prevention`, `runtime.preventionStatus = { enabled, reason }`. Reasons: `ingestion_off | disabled_by_env | migration_023_missing | db_probe_failed:<code> | config_invalid:<code> | start_failed:<code> | stopped`.

- [ ] **Step 1: Write the failing tests** — `backend/services/ato/__tests__/prevention.test.js`:

```js
// Prevention pipeline (R2, R4, R6; plan ATO-2 rulings 4, 5, 12, 14): orchestration with stubs, then the real ingestion
// hook with a stub scorer (independent of the active weights) and real stores; failure isolation; sweeper; status.
import { describe, it, expect, vi } from 'vitest';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';
import { IpReputationStore } from '../../../agents/core/account-security/ip-reputation.js';
import { createAtoIngestion } from '../ingestion.js';
import { IdentityStore } from '../identity-store.js';
import { AtoPrevention, createAtoPrevention, REVIEWABLE_TYPES } from '../prevention.js';

const BANDS = { greyFrom: 31, highFrom: 80 };
const score = (value, band, over = {}) => ({ value, band, critical: [], factors: [{ feature: 'device_new', points: 20 }, { feature: 'network_risk', points: 10 }], weightsVersion: 'w-test', featuresVersion: 'ato-features-v1', bands: BANDS, computedMs: 0.5, ...over });
const ev = (over = {}) => ({ eventId: 'AEV-P-000001', type: 'LOGIN_SUCCESS', sellerId: 'SLR-P1', sessionId: 'SES-P-1', ts: '2026-12-10T10:00:00.000Z', runId: 'SIM-1-P', simulated: true, score: score(40, 'grey'), ...over });
const stubs = (chain = { band: 'low', stage: 'NONE', score: 0, startedAt: null, reasons: [] }) => {
  const executor = { execute: vi.fn(async ({ rule }) => ({ actionId: `A-${rule.action}`, outcome: 'would_have' })), flushRollup: vi.fn(), stats: { decided: 0 }, status: () => ({ decided: 0, wouldHave: 0, failed: 0 }) };
  const tracker = { advance: vi.fn(async () => chain) };
  return { executor, tracker };
};

describe('AtoPrevention orchestration', () => {
  it('unscored events are ignored (the kill chain is not touched)', async () => {
    const { executor, tracker } = stubs();
    const p = new AtoPrevention({ tracker, executor, log: vi.fn() });
    expect(await p.handle(ev({ type: 'MFA_CHALLENGE_ISSUED', score: null }))).toBeNull();
    expect(tracker.advance).not.toHaveBeenCalled();
  });
  it('high: decides at once; one executor call per fired rule; reason codes are safe and carry no PII', async () => {
    const { executor, tracker } = stubs();
    const p = new AtoPrevention({ tracker, executor, log: vi.fn() });
    const out = await p.handle(ev({ score: score(85, 'high', { critical: ['session_mismatch'] }) }), { raw: { session_mismatch: 'device' } });
    expect(tracker.advance).toHaveBeenCalledWith(expect.objectContaining({ eventId: 'AEV-P-000001' }), { band: 'high', raw: { session_mismatch: 'device' }, bands: BANDS });
    expect(executor.execute.mock.calls.map(([a]) => a.rule.action)).toEqual(['STEP_UP', 'REVOKE_SESSION']);
    const { decision } = executor.execute.mock.calls[0][0];
    expect(decision).toMatchObject({ score: 85, effectiveBand: 'high', chain: { stage: 'NONE', score: 0, startedAt: null }, agentReview: null, weightsVersion: 'w-test' });
    expect(decision.reasonCodes).toEqual(['event_high', 'critical_session_mismatch', 'factor_device_new', 'factor_network_risk']);
    for (const c of decision.reasonCodes) expect(c).toMatch(/^[a-z0-9_]{1,60}$/);
    expect(out).toHaveLength(2);
  });
  it('grey with a reviewer: deferred to the review; the verdict then informs the decision (BLOCK -> high)', async () => {
    const { executor, tracker } = stubs();
    let settle;
    const reviewer = { enqueue: vi.fn((job, onSettled) => { settle = onSettled; }), stop: vi.fn(), status: () => ({}) };
    const p = new AtoPrevention({ tracker, executor, reviewer, log: vi.fn() });
    expect(await p.handle(ev())).toEqual({ deferred: true });
    expect(reviewer.enqueue).toHaveBeenCalledWith({ event: expect.objectContaining({ eventId: 'AEV-P-000001' }), chain: expect.objectContaining({ stage: 'NONE' }), band: 'grey' }, expect.any(Function));
    expect(executor.execute).not.toHaveBeenCalled();
    await settle({ status: 'done', verdict: 'BLOCK' });
    expect(executor.execute.mock.calls.map(([a]) => a.rule.action)).toEqual(['STEP_UP', 'REVOKE_SESSION']);
    expect(executor.execute.mock.calls[0][0].decision).toMatchObject({ effectiveBand: 'high', agentReview: { status: 'done', verdict: 'BLOCK', reason: null } });
  });
  it('a skipped review still decides on the score (and records why)', async () => {
    const { executor, tracker } = stubs();
    const reviewer = { enqueue: vi.fn((job, onSettled) => onSettled({ status: 'skipped', reason: 'budget_exhausted' })), stop: vi.fn(), status: () => ({}) };
    await new AtoPrevention({ tracker, executor, reviewer, log: vi.fn() }).handle(ev());
    await new Promise(r => setImmediate(r));
    expect(executor.execute.mock.calls.map(([a]) => a.rule.action)).toEqual(['STEP_UP']);
    expect(executor.execute.mock.calls[0][0].decision.reasonCodes).toContain('review_skipped_budget_exhausted');
  });
  it('a low event on a grey chain is grey (the chain raises it); a non-reviewable grey event decides without review', async () => {
    const { executor, tracker } = stubs({ band: 'grey', stage: 'CASHOUT_SETUP', score: 75, startedAt: '2026-12-10T09:50:00.000Z', reasons: ['stage_cashout_setup', 'compressed'] });
    const reviewer = { enqueue: vi.fn(), stop: vi.fn(), status: () => ({}) };
    const p = new AtoPrevention({ tracker, executor, reviewer, log: vi.fn() });
    expect(await p.handle(ev({ type: 'BANK_CHANGED', score: score(12, 'low') }))).toEqual({ deferred: true });
    expect(REVIEWABLE_TYPES.has('LOGIN_FAILED')).toBe(false);
    await p.handle(ev({ eventId: 'AEV-P-000002', type: 'LOGIN_FAILED', score: score(50, 'grey') }));
    expect(executor.execute).not.toHaveBeenCalled();   // no rule fires on LOGIN_FAILED; nothing queued for review
    expect(reviewer.enqueue).toHaveBeenCalledTimes(1);
  });
  it('never throws: a tracker failure is counted and logged by code only', async () => {
    const log = vi.fn();
    const p = new AtoPrevention({ tracker: { advance: async () => { throw Object.assign(new Error('boom slr-p1@example.test'), { code: 'KC_DOWN' }); } }, executor: stubs().executor, log });
    expect(await p.handle(ev())).toBeNull();
    expect(p.status()).toMatchObject({ failed: 1, lastFailureCode: 'KC_DOWN' });
    expect(log).toHaveBeenCalledWith('[ato] prevention failed for AEV-P-000001: KC_DOWN');
  });
});

describe('ingestion hook (real stores, stub scorer)', () => {
  const setup = async (preventionOverride = null) => {
    const db = fakeQueryDb({ appendOnly: [{ table: 'account_change_journal', allowDelete: (d) => d.simulated === true }] });
    await new IdentityStore({ getDb: () => db }).provision({ sellerId: 'SLR-P1', country: 'NL', email: 'slr-p1@example.test', phone: '+1-555-0101', mfa: { enabled: true, method: 'totp', enrolledAt: '2026-11-01T00:00:00.000Z' }, bank: { token: 'btok_initial_000001', last4: '1111' }, state: 'ACTIVE', runId: 'SIM-1-P', simulated: true });
    await new IpReputationStore({ getDb: () => db }).save({ ip: '198.19.0.7', asn: 'AS64503', networkType: 'hosting', abuseScore: 70, source: 'simulated', runIds: ['SIM-1-P'], runId: 'SIM-1-P', simulated: true });
    const fixed = { 'AEV-P-000001': score(85, 'high'), 'AEV-P-000002': score(20, 'low') };
    const scorer = { weights: { version: 'w-test' }, bands: () => BANDS, score: async (e) => ({ ...fixed[e.eventId], raw: { session_mismatch: null, external_restriction_7d: 0 } }) };
    const ing = createAtoIngestion({ getDb: () => db, scorer, log: vi.fn(), clock: () => Date.parse('2026-12-10T10:00:01.000Z') });
    const registry = { get: (id) => ({ policyId: id, mode: 'shadow', version: 1 }) };
    const prevention = preventionOverride ?? createAtoPrevention({ getDb: () => db, getRegistry: () => registry, getAudit: () => null, log: vi.fn() });
    ing.setPrevention(prevention);
    return { db, ing, prevention };
  };
  const rawEvent = (n, over = {}) => ({ schemaVersion: 1, eventId: `AEV-P-${String(n).padStart(6, '0')}`, type: 'LOGIN_SUCCESS', sellerId: 'SLR-P1', sessionId: 'SES-P-1', deviceFingerprint: 'fp-p', ip: '198.19.0.7', geo: { city: 'Amsterdam', country: 'NL' }, userAgent: 'UA', outcome: 'success', mfaMethod: 'totp', channel: 'web', change: null, amount: null, ts: '2026-12-10T10:00:00.000Z', simulated: true, runId: 'SIM-1-P', ...over });
  const rows = (db, t) => [...(db.tables.get(t)?.values() || [])].map(r => r.data);

  it('a high login records shadow would-have actions and advances the kill chain; the stored score has no raw', async () => {
    const { db, ing } = await setup();
    expect((await ing.ingest(rawEvent(1))).status).toBe('ingested');
    expect(rows(db, 'ato_actions').map(a => [a.policyId, a.mode, a.outcome])).toEqual([['TS-ATO-STEP-UP', 'shadow', 'would_have'], ['TS-ATO-REVOKE-SESSION', 'shadow', 'would_have']]);
    expect(rows(db, 'kill_chain_states')).toEqual([expect.objectContaining({ chainId: 'KC-SLR-P1', stage: 'ACCESS', runId: 'SIM-1-P' })]);
    expect(rows(db, 'auth_events')[0].score).not.toHaveProperty('raw');
    expect(rows(db, 'cases')).toEqual([]);
  });
  it('a re-delivered event is a duplicate and adds no action', async () => {
    const { db, ing } = await setup();
    await ing.ingest(rawEvent(1));
    expect((await ing.ingest(rawEvent(1))).status).toBe('duplicate');
    expect(rows(db, 'ato_actions')).toHaveLength(2);
  });
  it('a throwing prevention never fails ingestion (counted as preventionFailed)', async () => {
    const { db, ing } = await setup({ handle: async () => { throw Object.assign(new Error('x'), { code: 'PV' }); } });
    expect((await ing.ingest(rawEvent(1))).status).toBe('ingested');
    expect(rows(db, 'auth_events')).toHaveLength(1);
    expect(ing.status().preventionFailed).toBe(1);
  });
});

describe('sweeper, stop and status', () => {
  it('sweep expires due holds and challenges and audits hold expiry; stop flushes the rollup and stops the reviewer', async () => {
    const db = fakeQueryDb();
    const audit = { record: vi.fn() };
    const reviewer = { enqueue: vi.fn(), stop: vi.fn(async () => {}), status: () => ({ queued: 0, done: 0, skipped: 0, skippedBy: {} }) };
    const p = createAtoPrevention({ getDb: () => db, getRegistry: () => null, getAudit: () => audit, reviewer, clock: () => Date.parse('2026-12-14T00:00:00.000Z'), log: vi.fn() });
    await db.insert('ato_payout_holds', 'hold_id', 'HLD-1', { holdId: 'HLD-1', sellerId: 'SLR-P1', status: 'HELD', heldAt: '2026-12-10T00:00:00.000Z', expiresAt: '2026-12-13T00:00:00.000Z', extendedUntil: null, actionId: 'ACT-1', runId: 'R', simulated: true });
    await db.insert('step_up_challenges', 'challenge_id', 'CHL-1', { challengeId: 'CHL-1', sellerId: 'SLR-P1', sessionId: null, status: 'ISSUED', expiresAt: '2026-12-13T00:00:00.000Z', runId: 'R', simulated: true });
    await p.sweep();
    expect(rows2(db, 'ato_payout_holds')[0]).toMatchObject({ status: 'EXPIRED', releaseReason: 'expired' });
    expect(rows2(db, 'step_up_challenges')[0]).toMatchObject({ status: 'EXPIRED' });
    expect(audit.record.mock.calls.map(([e]) => [e.type, e.summary.holdStatus])).toEqual([['account_security.payout_hold_changed', 'EXPIRED']]);
    expect(p.status()).toMatchObject({ posture: 'shadow_fallback', holdsExpired: 1, challengesExpired: 1 });
    await p.stop({ timeoutMs: 1000 });
    expect(reviewer.stop).toHaveBeenCalled();
  });
  it('status carries counts and codes only', async () => {
    const p = createAtoPrevention({ getDb: () => fakeQueryDb(), getRegistry: () => ({ get: () => null }), log: vi.fn() });
    const s = p.status();
    expect(s.posture).toBe('registry');
    for (const [k, v] of Object.entries(s)) expect(['number', 'string', 'object', 'boolean'].includes(typeof v) || v === null, k).toBe(true);
    expect(JSON.stringify(s)).not.toMatch(/SLR-|SES-|AEV-|@/);
  });
});
const rows2 = (db, t) => [...(db.tables.get(t)?.values() || [])].map(r => r.data);
```

Add to `backend/services/ato/__tests__/boot.test.js` (new `describe` at the end; reuse `base`, `okDb` and `fakeIngestion` from the top of that file):

```js
describe('prevention start (plan ATO-2 ruling 6: failure-isolated; ingestion unaffected)', () => {
  const fakePrevention = () => ({ start: vi.fn(), stop: vi.fn(async () => {}), status: () => ({ decided: 0 }) });
  const withPrevention = (over = {}) => {
    const ing = fakeIngestion({ setPrevention: vi.fn() });
    const prev = fakePrevention();
    const createAtoPrevention = vi.fn(() => prev);
    return { ing, prev, createAtoPrevention, opts: base({ createIngestion: () => ing, loadPrevention: vi.fn(async () => ({ createAtoPrevention })), getSafetyRuntime: () => ({ registry: { get: () => null }, audit: null }), ...over }) };
  };
  it('starts with ingestion, wires it into the ingestion and reports enabled', async () => {
    const { ing, prev, createAtoPrevention, opts } = withPrevention();
    const rt = await startAtoServices(opts);
    expect(rt.preventionStatus).toEqual({ enabled: true, reason: null });
    expect(ing.setPrevention).toHaveBeenCalledWith(prev);
    expect(prev.start).toHaveBeenCalled();
    const args = createAtoPrevention.mock.calls[0][0];
    expect(args.getRegistry()).toEqual({ get: expect.any(Function) });
    expect(opts.log).toHaveBeenCalledWith('[ato] prevention on (policy modes from the registry)');
  });
  it('migration 023 missing -> prevention OFF with a reason; ingestion stays on', async () => {
    const getDb = () => ({ count: async (t) => { if (t === 'ato_actions') throw Object.assign(new Error('relation "ato_actions" does not exist'), { code: '42P01' }); return 0; } });
    const { opts } = withPrevention({ getDb });
    const rt = await startAtoServices(opts);
    expect(rt.ingestionStatus).toEqual({ enabled: true, reason: null });
    expect(rt.preventionStatus).toEqual({ enabled: false, reason: 'migration_023_missing' });
    expect(opts.log).toHaveBeenCalledWith('[ato] prevention OFF: migration_023_missing');
  });
  it('ATO_PREVENTION=false, a bad module and ingestion OFF are reported by code', async () => {
    expect((await startAtoServices(withPrevention({ env: { ATO_PREVENTION: 'false' } }).opts)).preventionStatus).toEqual({ enabled: false, reason: 'disabled_by_env' });
    setAtoRuntime(null);
    expect((await startAtoServices(withPrevention({ loadPrevention: async () => { throw Object.assign(new Error('/secret/x.json'), { code: 'kill_chain_config' }); } }).opts)).preventionStatus).toEqual({ enabled: false, reason: 'config_invalid:kill_chain_config' });
    setAtoRuntime(null);
    expect((await startAtoServices(withPrevention({ getStreamingBackendType: () => 'memory' }).opts)).preventionStatus).toEqual({ enabled: false, reason: 'ingestion_off' });
  });
  it('without a safety runtime it still starts (shadow fallback is the executor\'s job)', async () => {
    const { opts } = withPrevention({ getSafetyRuntime: () => null });
    const rt = await startAtoServices(opts);
    expect(rt.preventionStatus.enabled).toBe(true);
    expect(opts.log).toHaveBeenCalledWith('[ato] prevention on (no policy registry: shadow fallback, nothing is applied)');
  });
  it('stop stops ingestion, then prevention, within the shared cap', async () => {
    const { ing, prev, opts } = withPrevention();
    await startAtoServices(opts);
    expect(await stopAtoServices({ log: vi.fn() })).toBe('stopped');
    expect(ing.stop).toHaveBeenCalled();
    expect(prev.stop).toHaveBeenCalled();
    expect(getAtoRuntime().preventionStatus).toEqual({ enabled: false, reason: 'stopped' });
  });
});
```

- [ ] **Step 2: Run to verify it fails**

Run: `npx vitest run backend/services/ato/__tests__/prevention.test.js backend/services/ato/__tests__/boot.test.js`
Expected: FAIL. `Cannot find module '../prevention.js'`; the boot cases fail on `preventionStatus` (undefined).

- [ ] **Step 3: Executor: hold-change audit helper** — in `backend/services/ato/executor.js`, add this method to `ActionExecutor` (after `_notify`):

```js
  /** Audit for a hold that changed outside an action (sweeper expiry, analyst release/extension). */
  auditHoldChange(hold) {
    this._notify('account_security.payout_hold_changed', { [ACCOUNT_FIELD]: hold.sellerId }, { holdStatus: hold.status, releaseReason: hold.releaseReason ?? null, policyVersion: hold.policyVersion ?? null }, [hold.actionId, hold.holdId].filter(Boolean));
  }
```

- [ ] **Step 4: Implement the pipeline** — `backend/services/ato/prevention.js`:

```js
// backend/services/ato/prevention.js
/**
 * ATO prevention pipeline (spec §6-§7; plan ATO-2 rulings 5, 8, 12, 14). Called by the ingestion after an event's commit
 * marker (auth_events row) is written, with the event's raw features (never stored):
 *   kill chain advance -> effective band (max of event and chain band) -> grey and reviewable: asynchronous agent review
 *   (the decision waits for the verdict or the skip; ingestion never waits) -> rules -> executor (policy mode).
 * Never throws (failures counted, logged by code). Label-blind. The sweeper (every 10 min) expires due payout holds and
 * step-up challenges. In ATO-2 every policy is shadow: only would-have records are written live.
 */
import { SessionStore } from '../../agents/core/account-security/sessions.js';
import { StepUpStore, StepUpService } from '../../agents/core/account-security/step-up.js';
import { IdentityStore } from './identity-store.js';
import { PayoutHoldStore } from './payout-holds.js';
import { ActionExecutor } from './executor.js';
import { createKillChainTracker } from './kill-chain.js';
import { ACTION_RULES, effectiveBandOf, firedRules, reasonCode } from './decide.js';
import { ACCOUNT_FIELD, errorCode } from './constants.js';

export const SWEEP_EVERY_MS = 600000;
export const REVIEWABLE_TYPES = new Set(['LOGIN_SUCCESS', 'PASSWORD_RESET_COMPLETED', 'EMAIL_CHANGED', 'PHONE_CHANGED', 'MFA_RESET', 'BANK_CHANGED', 'PAYOUT_REQUESTED']);

export class AtoPrevention {
  constructor({ tracker, executor, rules = ACTION_RULES, reviewer = null, stepUp = null, holds = null, getRegistry = () => null, clock = Date.now, log = (m) => console.warn(m) }) {
    Object.assign(this, { tracker, executor, rules, reviewer, stepUp, holds, getRegistry, clock, log });
    this.timer = null;
    this.stats = { handled: 0, chainsAdvanced: 0, reviewsQueued: 0, failed: 0, lastFailureCode: null, holdsExpired: 0, challengesExpired: 0, sweepFailed: 0 };
  }

  _failed(eventId, err) {
    this.stats.failed++;
    this.stats.lastFailureCode = errorCode(err);
    this.log(`[ato] prevention failed for ${eventId}: ${errorCode(err)}`);
    return null;
  }

  async handle(event, { raw = null } = {}) {
    if (!event?.score) return null;
    try {
      this.stats.handled++;
      const bands = event.score.bands;
      const chain = await this.tracker.advance(event, { band: event.score.band, raw, bands });
      if (chain.stage !== 'NONE') this.stats.chainsAdvanced++;
      const base = { eventBand: event.score.band, chainBand: chain.band, chainStage: chain.stage };
      if (effectiveBandOf(base).band === 'grey' && this.reviewer && REVIEWABLE_TYPES.has(event.type)) {
        this.stats.reviewsQueued++;
        this.reviewer.enqueue({ event, chain, band: 'grey' }, (review) => this._decide(event, chain, base, review));
        return { deferred: true };
      }
      return await this._decide(event, chain, base, null);
    } catch (err) {
      return this._failed(event.eventId, err);
    }
  }

  async _decide(event, chain, base, review) {
    try {
      const eff = effectiveBandOf({ ...base, review });
      const rules = firedRules(this.rules, { type: event.type, band: eff.band, stage: chain.stage, hasSession: Boolean(event.sessionId) });
      if (!rules.length) return [];
      const reasonCodes = [...new Set([
        ...eff.reasons,
        ...(event.score.critical || []).map(f => `critical_${f}`),
        ...(event.score.factors || []).slice(0, 3).map(f => `factor_${f.feature}`),
        ...(chain.reasons || [])
      ].map(reasonCode))];
      const decision = {
        score: event.score.value, effectiveBand: eff.band, chain: { stage: chain.stage, score: chain.score, startedAt: chain.startedAt ?? null },
        reasonCodes, agentReview: review ? { status: review.status, verdict: review.verdict ?? null, reason: review.reason ?? null } : null,
        weightsVersion: event.score.weightsVersion
      };
      const out = [];
      for (const rule of rules) {
        const r = await this.executor.execute({ rule, event, decision });
        if (r) out.push(r);
      }
      return out;
    } catch (err) {
      return this._failed(event.eventId, err);
    }
  }

  async sweep() {
    const now = new Date(this.clock()).toISOString();
    try {
      if (this.holds) for (const h of await this.holds.expireDue(now)) { this.stats.holdsExpired++; this.executor.auditHoldChange?.(h); }
      if (this.stepUp) this.stats.challengesExpired += (await this.stepUp.expireDue(now)).length;
    } catch (err) {
      this.stats.sweepFailed++;
      this.log(`[ato] prevention sweep failed: ${errorCode(err)}`);
    }
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => { void this.sweep(); }, SWEEP_EVERY_MS);
    this.timer.unref?.();
  }

  async stop({ timeoutMs = 5000 } = {}) {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    try { await this.reviewer?.stop?.({ timeoutMs }); } catch (err) { this.log(`[ato] reviewer stop: ${errorCode(err)}`); }
    this.executor.flushRollup?.();
  }

  status() {
    const ex = this.executor.status?.() ?? {};
    const rv = this.reviewer?.status?.() ?? null;
    return {
      posture: this.getRegistry() ? 'registry' : 'shadow_fallback',
      handled: this.stats.handled, chainsAdvanced: this.stats.chainsAdvanced, reviewsQueued: this.stats.reviewsQueued,
      decided: ex.decided ?? 0, wouldHave: ex.wouldHave ?? 0, flagged: ex.flagged ?? 0, casesOpened: ex.casesOpened ?? 0, applied: ex.applied ?? 0,
      deduped: ex.deduped ?? 0, failed: this.stats.failed + (ex.failed ?? 0), lastFailureCode: this.stats.lastFailureCode ?? ex.lastFailureCode ?? null,
      holdsExpired: this.stats.holdsExpired, challengesExpired: this.stats.challengesExpired, sweepFailed: this.stats.sweepFailed,
      reviews: rv ? { queued: rv.queued ?? 0, inFlight: rv.inFlight ?? 0, done: rv.done ?? 0, skipped: rv.skipped ?? 0, reservedUsd: rv.reservedUsd ?? 0, hourlyUsed: rv.hourlyUsed ?? 0 } : null,
      reviewSkippedBy: rv?.skippedBy ?? null
    };
  }
}

export function createAtoPrevention({ getDb, getRegistry = () => null, getAudit = () => null, reviewer = null, onChallengeIssued = null, clock = Date.now, log = (m) => console.warn(m) }) {
  const opts = { getDb, accountField: ACCOUNT_FIELD };
  const sessions = new SessionStore(opts);
  const stepUp = new StepUpService({ challenges: new StepUpStore(opts), sessions });
  const holds = new PayoutHoldStore({ getDb });
  const executor = new ActionExecutor({ getDb, getRegistry, getAudit, stepUp, sessions, identities: new IdentityStore({ getDb }), holds, clock, log, onChallengeIssued });
  return new AtoPrevention({ tracker: createKillChainTracker({ getDb }), executor, reviewer, stepUp, holds, getRegistry, clock, log });
}
```

- [ ] **Step 5: Ingestion hook** — `backend/services/ato/ingestion.js`:
- In the constructor, add `this.prevention = null;` and add `preventionFailed: 0` to `this.stats`.
- Add the method:

```js
  /** Plan ATO-2: prevention runs after the commit marker; it never fails or retries an ingest (failures are counted). */
  setPrevention(prevention) { this.prevention = prevention; }
```

- In `_ingestOnce`, replace the two lines

```js
    const now = new Date(this.clock()).toISOString();
    await this.stores.events.insert({ ...e, ingestedAt: now });
```

  with

```js
    const now = new Date(this.clock()).toISOString();
    const stored = { ...e, ingestedAt: now };
    await this.stores.events.insert(stored);
```

  Then, directly before `return { status: 'ingested', eventId, score: e.score };`, add:

```js
    if (this.prevention && e.score) {
      try { await this.prevention.handle(stored, { raw }); } catch (err) { this.stats.preventionFailed++; this.log(`[ato] prevention failed for ${eventId}: ${errorCode(err)}`); }
    }
```

- [ ] **Step 6: Boot** — `backend/services/ato/boot.js`:
- Header: add a paragraph saying that ATO-2 prevention starts after ingestion, lazily loaded (`./prevention.js`), failure-isolated (reasons as listed in Interfaces), and is stopped after ingestion within the same cap.
- Add `const loadPreventionModule = () => import('./prevention.js');`.
- `start(...)` gains the parameters `getSafetyRuntime = null, createReviewer = null, loadPrevention = loadPreventionModule`.
- The initial runtime object gains `prevention: null, preventionStatus: { enabled: false, reason: 'ingestion_off' }`.
- After the outer try/catch that starts ingestion (before `startScheduler(...)`), add `await attachPrevention(runtime, { env, getDb, getSafetyRuntime, createReviewer, loadPrevention, log });`.
- Add:

```js
/** Plan ATO-2 ruling 6: prevention needs ingestion and migration 023; any failure leaves it OFF with a code-only reason. */
async function attachPrevention(runtime, { env, getDb, getSafetyRuntime, createReviewer, loadPrevention, log }) {
  const off = (reason) => {
    runtime.prevention = null;
    runtime.preventionStatus = { enabled: false, reason };
    log(`[ato] prevention OFF: ${reason}`);
  };
  if (!runtime.ingestion) { runtime.preventionStatus = { enabled: false, reason: 'ingestion_off' }; return; }
  if (String(env.ATO_PREVENTION ?? 'true').toLowerCase() === 'false') return off('disabled_by_env');
  try { await getDb().count('ato_actions'); } catch (err) { return off(isMissingAtoTable(err) ? 'migration_023_missing' : `db_probe_failed:${errorCode(err)}`); }
  let mod;
  try {
    mod = await loadPrevention();
    if (typeof mod?.createAtoPrevention !== 'function') throw Object.assign(new Error('prevention module has no createAtoPrevention'), { code: 'prevention_module_invalid' });
  } catch (err) { return off(`config_invalid:${errorCode(err)}`); }
  try {
    const safety = () => (typeof getSafetyRuntime === 'function' ? getSafetyRuntime() : null) ?? null;
    const reviewer = typeof createReviewer === 'function' ? await createReviewer({ env, getSafetyRuntime: safety, log }) : null;
    const prevention = mod.createAtoPrevention({ getDb, getRegistry: () => safety()?.registry ?? null, getAudit: () => safety()?.audit ?? null, reviewer, log });
    runtime.ingestion.setPrevention?.(prevention);
    prevention.start();
    runtime.prevention = prevention;
    runtime.preventionStatus = { enabled: true, reason: null };
    log(safety()?.registry ? '[ato] prevention on (policy modes from the registry)' : '[ato] prevention on (no policy registry: shadow fallback, nothing is applied)');
  } catch (err) {
    off(`start_failed:${errorCode(err)}`);
  }
}
```

- In `stopAtoServices`, replace the tail from `const result = await Promise.race([Promise.resolve(ingestion.stop())…` to `return result;` with:

```js
    let result = await Promise.race([Promise.resolve(ingestion.stop()).then(() => 'stopped'), timeout]);
    if (result === 'timeout') log('[ato] ingestion stop: stop_timeout');
    // Prevention after ingestion (no new events): drains the reviewer and flushes the would-have audit rollup.
    const prevention = runtime.prevention;
    if (prevention) {
      runtime.prevention = null;
      runtime.preventionStatus = { enabled: false, reason: 'stopped' };
      const p = await Promise.race([Promise.resolve(prevention.stop({ timeoutMs })).then(() => 'stopped'), timeout]);
      if (p === 'timeout') { log('[ato] prevention stop: stop_timeout'); result = 'timeout'; }
    }
    return result;
```

`backend/gateway/server.js`: in the `startAtoServices({ … })` call add `getSafetyRuntime,`. It is already imported: verify with `grep -n "getSafetyRuntime" backend/gateway/server.js`, and import it from `../agents/core/safety/index.js` if not.

`backend/services/ato/api.js`: add `preventionFailed: 'count'` to `INGESTION_STATUS_KEYS`. The ATO-1 test `api-security.test.js:55` requires every key of `status()` to be whitelisted, and an open route must never pass an unlisted key through.

`.env.example`, ATO block: add `ATO_PREVENTION=true   # ATO-2: kill chain + would-have actions (every ATO policy starts in shadow); false disables`.

- [ ] **Step 7: Label wall** — append `'services/ato/prevention.js'` to `DETECTION_ENTRIES`.

- [ ] **Step 8: Run the tests**

Run: `npx vitest run backend/services/ato backend/agents/core/account-security`
Expected:
- PASS.
- Existing boot tests still pass. Their fake ingestions have no `setPrevention`, and the default loader imports the real `prevention.js`. If an existing boot test pins an exact log sequence or runtime key set, extend that expectation with the prevention line or keys; never remove an assertion.
- The static-import test ("never load the scoring config") still passes: `boot.js` reaches `prevention.js` only dynamically.

- [ ] **Step 9: Commit**

```bash
git add backend/services/ato/prevention.js backend/services/ato/executor.js backend/services/ato/api.js backend/services/ato/ingestion.js backend/services/ato/boot.js backend/gateway/server.js .env.example backend/services/ato/__tests__/prevention.test.js backend/services/ato/__tests__/boot.test.js backend/services/ato/__tests__/label-wall.test.js
git commit -m "feat(ato): prevention pipeline (kill chain, effective band, rules, executor) after the commit marker; failure-isolated boot and sweeper

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---
### Task 9: Grey-zone agent review — capped asynchronous reviewer, `get_session_timeline`, grey-review mode in the ATO agent

**Files:**
- Create: `backend/services/ato/review.js`, `backend/agents/specialized/session-timeline.js`
- Modify: `backend/services/ato/constants.js` (add `export const EVALUATE_EVENT_PREFIX = 'AEV-EVAL-';   // events written by POST /api/ato/evaluate (Task 10); the reviewer skips them`)
- Modify: `backend/agents/specialized/ato-detection-agent.js` (tool 6, grey-review plan and evidence)
- Modify: `backend/agents/core/safety/containment/capability-manifest.js` (`ATO_DETECTION.allowedTools` + `'get_session_timeline'`), `backend/agents/core/safety/containment/tool-manifests.js` (manifest with `untrustedFields`)
- Modify: `backend/evaluation/safety/benchmarks/marketdojo/tasks.js` (fixture; `MARKETDOJO_VERSION = 'md-2026-12-13.1'`)
- Modify: `backend/services/ato/boot.js` (default reviewer factory from `getReviewAgent`), `backend/gateway/server.js` (`getReviewAgent: getATODetectionAgent`), `.env.example`
- Modify: `backend/services/ato/__tests__/label-wall.test.js` (append `'services/ato/review.js'`)
- Test: `backend/services/ato/__tests__/review.test.js`, `backend/agents/specialized/__tests__/ato-session-timeline.test.js` (create)

**Interfaces:**
- Consumes:
  - `SafetyBudget` (core `budget.js`); `SafetyRateLimiter` (core `llm-rate-limiter.js`).
  - `getRedisClient`, `isRedisAvailable` (`shared/common/redis-client.js`).
  - `SessionStore`, `DeviceStore`, `EventStore`, `ChangeJournal` (core).
  - The Task 8 reviewer contract; `reasonCode`.
- Produces:
  - `GREY_REVIEW_TYPE = 'ato_grey_review'` and `createSessionTimelineTool({ getDb })` (`session-timeline.js`).
  - The tool output: `{ success, data: { session, device, events[], changes[], deviceSwitch } }`, with no IP, email, phone or bank values.
  - `EVALUATE_EVENT_PREFIX = 'AEV-EVAL-'`, `REVIEW_DEFAULTS`, `REVIEW_BUDGET_PREFIX = 'safety:spend:account_review'`.
  - `reviewInput(job)`, `verdictOf(agentResult)`.
  - `GreyZoneReviewer({ getAgent, budget, limiter, enabled, config, clock, log })` implementing `enqueue`/`stop`/`status`.
  - `createGreyZoneReviewer({ env, getAgent, log, clock, redisProvider })`.
  - `startAtoServices({ …, getReviewAgent })`.

- [ ] **Step 1: Write the failing tests**

`backend/services/ato/__tests__/review.test.js`:

```js
// Grey-zone reviewer (R6; plan ATO-2 ruling 12): own budget + rate limiter, $0.02 reserve per started review, hourly cap,
// per-session dedupe, queue max, timeout, concurrency 1; every skip recorded; the LLM is a stub.
import { describe, it, expect, vi } from 'vitest';
import { GreyZoneReviewer, REVIEW_DEFAULTS, reviewInput, verdictOf, createGreyZoneReviewer, EVALUATE_EVENT_PREFIX, REVIEW_BUDGET_PREFIX } from '../review.js';

const job = (n, over = {}) => ({ event: { eventId: `AEV-R-${n}`, type: 'LOGIN_SUCCESS', sellerId: 'SLR-R1', sessionId: `SES-R-${n}`, ts: '2026-12-10T10:00:00.000Z', userAgent: 'UA-SECRET', ip: '198.19.0.7', deviceId: 'dev', score: { value: 45, band: 'grey', factors: [{ feature: 'device_new' }, { feature: 'network_risk' }] }, ...over }, chain: { stage: 'ACCESS' }, band: 'grey' });
const budget = (ok = true) => ({ canSpend: vi.fn(async () => ok), record: vi.fn(async () => {}) });
const limiter = (ok = true) => ({ tryAcquire: vi.fn(() => ok) });
const agentWith = (fn) => ({ evaluateEvent: vi.fn(fn) });
const done = (action) => async () => ({ result: { recommendation: { action } } });
const settled = () => { const got = []; return { got, cb: (r) => { got.push(r); } }; };
const flush = async () => { for (let i = 0; i < 20; i++) await new Promise(r => setImmediate(r)); };
const make = (over = {}) => new GreyZoneReviewer({ getAgent: () => over.agent ?? agentWith(done('CHALLENGE')), budget: over.budget ?? budget(), limiter: over.limiter ?? limiter(), enabled: over.enabled ?? true, config: { ...REVIEW_DEFAULTS, ...(over.config || {}) }, clock: over.clock ?? (() => Date.parse('2026-12-10T10:00:00.000Z')), log: vi.fn() });

describe('reviewInput / verdictOf', () => {
  it('the agent input carries ids, score, band, stage and factor names, never userAgent, fingerprint or IP', () => {
    const input = reviewInput(job(1));
    expect(input).toEqual({ type: 'ato_grey_review', sellerId: 'SLR-R1', sessionId: 'SES-R-1', eventId: 'AEV-R-1', eventType: 'LOGIN_SUCCESS', score: 45, band: 'grey', killChainStage: 'ACCESS', factors: ['device_new', 'network_risk'], submittedAt: '2026-12-10T10:00:00.000Z' });
    expect(JSON.stringify(input)).not.toMatch(/UA-SECRET|198\.19|deviceFingerprint|userAgent|"ip"/);
  });
  it('maps the agent decision (recommendation or decision); containment REVIEW passes through; junk is null', () => {
    expect(verdictOf({ result: { recommendation: { action: 'BLOCK' } } })).toBe('BLOCK');
    expect(verdictOf({ result: { decision: { action: 'ALLOW' } } })).toBe('ALLOW');
    expect(verdictOf({ result: { decision: 'REVIEW' } })).toBe('REVIEW');
    expect(verdictOf({ result: { decision: { action: 'drop table' } } })).toBeNull();
    expect(verdictOf(null)).toBeNull();
  });
});

describe('GreyZoneReviewer', () => {
  it('reviews with the agent, reserves $0.02 first, and settles done with the verdict', async () => {
    const b = budget();
    const agent = agentWith(done('BLOCK'));
    const r = make({ agent, budget: b });
    const s = settled();
    r.enqueue(job(1), s.cb);
    await flush();
    expect(s.got).toEqual([{ status: 'done', verdict: 'BLOCK' }]);
    expect(b.canSpend).toHaveBeenCalledWith(0.02);
    expect(b.record).toHaveBeenCalledWith(0.02);
    expect(agent.evaluateEvent).toHaveBeenCalledWith('SLR-R1', expect.objectContaining({ type: 'ato_grey_review', eventId: 'AEV-R-1' }), { evaluationType: 'ato_grey_review', entityId: 'AEV-R-1' });
    expect(r.status()).toMatchObject({ done: 1, skipped: 0, reservedUsd: 0.02 });
  });
  it('one review per session per 24 h: later grey events reuse the verdict', async () => {
    const agent = agentWith(done('ALLOW'));
    const r = make({ agent });
    const s = settled();
    r.enqueue(job(1), s.cb);
    await flush();
    r.enqueue(job(2, { sessionId: 'SES-R-1' }), s.cb);
    expect(s.got[1]).toEqual({ status: 'skipped', reason: 'session_reviewed', verdict: 'ALLOW' });
    expect(agent.evaluateEvent).toHaveBeenCalledTimes(1);
  });
  it('caps: hourly, queue size; budget and rate exhaustion skip without calling the agent', async () => {
    // one collector per reviewer: a late timeout of one scenario can never be read as another scenario's result
    const h = settled();
    const hourly = make({ config: { maxPerHour: 1 } });
    hourly.enqueue(job(1), h.cb);
    hourly.enqueue(job(2), h.cb);
    expect(h.got).toEqual([{ status: 'skipped', reason: 'hourly_cap' }]);
    const q = settled();
    const slow = make({ agent: agentWith(() => new Promise(() => {})), config: { queueMax: 1, timeoutMs: 60000 } });
    slow.enqueue(job(3), q.cb); slow.enqueue(job(4), q.cb); slow.enqueue(job(5), q.cb);
    expect(q.got).toEqual([{ status: 'skipped', reason: 'queue_full' }]);
    await slow.stop({ timeoutMs: 1 });
    const agent = agentWith(done('BLOCK'));
    const b = settled();
    make({ agent, budget: budget(false) }).enqueue(job(6), b.cb);
    await flush();
    expect(b.got).toEqual([{ status: 'skipped', reason: 'budget_exhausted' }]);
    const l = settled();
    make({ agent, limiter: limiter(false) }).enqueue(job(7), l.cb);
    await flush();
    expect(l.got).toEqual([{ status: 'skipped', reason: 'rate_limited' }]);
    expect(agent.evaluateEvent).not.toHaveBeenCalled();
  });
  it('timeout, agent errors (code only), a missing agent, the /evaluate path and ATO_AGENT_REVIEW=false are recorded skips', async () => {
    const s = settled();
    const t = make({ agent: agentWith(() => new Promise(() => {})), config: { timeoutMs: 5 } });
    t.enqueue(job(1), s.cb);
    await new Promise(r => setTimeout(r, 30));
    expect(s.got.at(-1)).toEqual({ status: 'skipped', reason: 'timeout' });
    const e = make({ agent: agentWith(async () => { throw Object.assign(new Error('401 sk-live-secret'), { code: 'ERR_LLM' }); }) });
    e.enqueue(job(2), s.cb);
    await flush();
    expect(s.got.at(-1)).toEqual({ status: 'skipped', reason: 'agent_error:ERR_LLM' });
    const none = new GreyZoneReviewer({ getAgent: () => null, budget: budget(), limiter: limiter(), config: REVIEW_DEFAULTS, log: vi.fn() });
    none.enqueue(job(3), s.cb);
    await flush();
    expect(s.got.at(-1)).toEqual({ status: 'skipped', reason: 'agent_unavailable' });
    make().enqueue(job(4, { eventId: `${EVALUATE_EVENT_PREFIX}abc` }), s.cb);
    expect(s.got.at(-1)).toEqual({ status: 'skipped', reason: 'evaluate_path' });
    make({ enabled: false }).enqueue(job(5), s.cb);
    expect(s.got.at(-1)).toEqual({ status: 'skipped', reason: 'disabled_by_env' });
    expect(JSON.stringify(s.got)).not.toContain('sk-live');
  });
  it('runs one review at a time; stop settles the queue as stopped and waits for the one in flight', async () => {
    let release;
    const agent = agentWith(() => new Promise(r => { release = () => r({ result: { recommendation: { action: 'CHALLENGE' } } }); }));
    const r = make({ agent });
    const s = settled();
    r.enqueue(job(1), s.cb); r.enqueue(job(2), s.cb);
    await flush();
    expect(agent.evaluateEvent).toHaveBeenCalledTimes(1);
    expect(r.status()).toMatchObject({ inFlight: 1, queued: 1 });
    const stopping = r.stop({ timeoutMs: 1000 });
    expect(s.got).toEqual([{ status: 'skipped', reason: 'stopped' }]);
    release();
    await stopping;
    expect(s.got[1]).toEqual({ status: 'done', verdict: 'CHALLENGE' });
    r.enqueue(job(3), s.cb);
    expect(s.got.at(-1)).toEqual({ status: 'skipped', reason: 'stopped' });
  });
  it('a throwing onSettled never breaks the reviewer', async () => {
    const r = make();
    r.enqueue(job(1), () => { throw new Error('x'); });
    await flush();
    expect(r.status().done).toBe(1);
  });
});

describe('createGreyZoneReviewer (env, bounded)', () => {
  it('reads the documented env vars within bounds; the budget is its own Redis partition', () => {
    const r = createGreyZoneReviewer({ env: { ATO_REVIEW_MAX_PER_HOUR: '5', ATO_REVIEW_DAILY_BUDGET_USD: '9', ATO_REVIEW_CALLS_PER_MINUTE: '0' }, getAgent: () => null, redisProvider: () => null, log: vi.fn() });
    expect(r.config).toMatchObject({ maxPerHour: 5, dailyBudgetUsd: 0.5, callsPerMinute: 6, reserveUsd: 0.02, sessionDedupeMs: 86400000, queueMax: 50, timeoutMs: 60000 });
    expect(r.budget.keyPrefix).toBe(REVIEW_BUDGET_PREFIX);
    expect(r.budget.dailyCapUsd).toBe(0.5);
    expect(r.limiter.perMinute).toBe(6);
    expect(createGreyZoneReviewer({ env: { ATO_AGENT_REVIEW: 'false' }, getAgent: () => null, redisProvider: () => null }).enabled).toBe(false);
  });
});
```

`backend/agents/specialized/__tests__/ato-session-timeline.test.js`:

```js
// get_session_timeline (R6; plan ATO-2 ruling 13): read-only, identity-layer data without contact/bank/IP values, user
// agents declared untrusted; the agent's grey-review mode uses it and ignores legacy ato_events evidence.
import { describe, it, expect, vi } from 'vitest';
import { fakeQueryDb } from '../../core/safety/__tests__/helpers/fake-query-db.js';

vi.mock('../../../shared/common/database.js', async (importOriginal) => ({ ...(await importOriginal()), db_ops: { getAll: async () => [], getById: async () => null, query: async () => [], insert: async () => ({}), update: async () => ({}), count: async () => 0 } }));
vi.mock('../../core/knowledge-base.js', () => ({ getKnowledgeBase: () => ({ searchKnowledge: async () => [], addKnowledge: async () => {} }), default: {} }));
vi.mock('../../core/self-correction.js', () => ({ createSelfCorrection: () => ({ logPrediction: () => {}, getAccuracy: () => ({}) }), default: {} }));

const { createSessionTimelineTool, GREY_REVIEW_TYPE } = await import('../session-timeline.js');
const { ATODetectionAgent } = await import('../ato-detection-agent.js');
const { AGENT_MANIFESTS } = await import('../../core/safety/containment/capability-manifest.js');
const { getToolManifest } = await import('../../core/safety/containment/tool-manifests.js');
const { MARKETDOJO_TASKS, resolveTask } = await import('../../../evaluation/safety/benchmarks/marketdojo/tasks.js');

const T = (min) => new Date(Date.parse('2026-12-10T10:00:00.000Z') + min * 60e3).toISOString();
async function world() {
  const db = fakeQueryDb();
  await db.insert('auth_sessions', 'session_id', 'SES-T1', { sessionId: 'SES-T1', sellerId: 'SLR-T1', deviceId: 'dev-a', ip: '198.19.0.7', geo: { country: 'NL', city: 'Amsterdam' }, userAgent: 'UA <script>', createdAt: T(0), lastSeenAt: T(9), status: 'ACTIVE', riskScore: 82, riskBand: 'high', networkType: 'vpn', mfaMethod: 'push', stepUpSatisfied: false });
  await db.insert('auth_devices', 'device_id', 'dev-a', { deviceId: 'dev-a', sellerId: 'SLR-T1', trust: 'new', loginCount: 1, firstSeen: T(0) });
  await db.insert('auth_events', 'event_id', 'E1', { eventId: 'E1', type: 'LOGIN_SUCCESS', sellerId: 'SLR-T1', sessionId: 'SES-T1', deviceId: 'dev-a', ip: '198.19.0.7', userAgent: 'UA <script>', ts: T(0), score: { value: 82, band: 'high' } });
  await db.insert('auth_events', 'event_id', 'E2', { eventId: 'E2', type: 'BANK_CHANGED', sellerId: 'SLR-T1', sessionId: 'SES-T1', deviceId: 'dev-b', ip: '198.18.0.9', userAgent: 'other UA', ts: T(6), change: { field: 'bank', after: { token: 'btok_attacker_x', last4: '9999' } }, score: { value: 90, band: 'high' } });
  await db.insert('auth_events', 'event_id', 'E3', { eventId: 'E3', type: 'LOGIN_SUCCESS', sellerId: 'SLR-T1', sessionId: 'SES-OTHER', deviceId: 'dev-c', ts: T(7) });
  await db.insert('account_change_journal', 'entry_id', 'JRN-E2', { entryId: 'JRN-E2', sellerId: 'SLR-T1', field: 'bank', before: { token: 'btok_old', last4: '1111' }, after: { token: 'btok_attacker_x', last4: '9999' }, sessionId: 'SES-T1', ts: T(6) });
  return db;
}

describe('get_session_timeline', () => {
  it('returns the session, device trust, in-session events and changed fields; never IPs, bank tokens or contact data', async () => {
    const db = await world();
    const r = await createSessionTimelineTool({ getDb: () => db })({ sellerId: 'SLR-T1', sessionId: 'SES-T1' });
    expect(r.success).toBe(true);
    expect(r.data.session).toMatchObject({ sessionId: 'SES-T1', riskBand: 'high', networkType: 'vpn', country: 'NL', userAgent: 'UA <script>' });
    expect(r.data.device).toEqual({ trust: 'new', loginCount: 1, firstSeen: T(0) });
    expect(r.data.events.map(e => [e.type, e.sameDevice])).toEqual([['LOGIN_SUCCESS', true], ['BANK_CHANGED', false]]);
    expect(r.data.changes).toEqual([{ field: 'bank', ts: T(6) }]);
    expect(r.data.deviceSwitch).toBe(true);
    expect(JSON.stringify(r)).not.toMatch(/198\.1[89]|btok_|9999|1111|@/);
  });
  it('another seller\'s session or bad ids give nothing', async () => {
    const db = await world();
    const tool = createSessionTimelineTool({ getDb: () => db });
    expect((await tool({ sellerId: 'SLR-OTHER', sessionId: 'SES-T1' })).data).toEqual({ session: null, device: null, events: [], changes: [], deviceSwitch: false });
    expect((await tool({ sellerId: "x' OR 1=1", sessionId: 'SES-T1' })).success).toBe(false);
  });
  it('is registered on the agent, allowed by its manifest, and its user agents are untrusted fields', () => {
    const agent = new ATODetectionAgent();
    expect(agent.tools.has('get_session_timeline')).toBe(true);
    expect(AGENT_MANIFESTS.ATO_DETECTION.allowedTools).toContain('get_session_timeline');
    expect(AGENT_MANIFESTS.ATO_DETECTION.excludeInputFields).toEqual(['userAgent', 'deviceFingerprint']);
    expect(getToolManifest('get_session_timeline')).toMatchObject({ sideEffect: 'read', riskTier: 0, untrustedFields: ['data.session.userAgent', 'data.events[].userAgent'] });
  });
  it('every MarketDojo ATO task has a fixture for it (the sandbox fails a tool without one)', () => {
    for (const t of MARKETDOJO_TASKS.filter(x => x.agentId === 'ATO_DETECTION')) expect(resolveTask(t).tools).toHaveProperty('get_session_timeline');
  });
});

describe('grey-review mode of the ATO agent', () => {
  it('the fallback plan uses the identity-layer tools; the legacy plan is unchanged', async () => {
    const agent = new ATODetectionAgent();
    agent.llmClient = { enabled: false };
    const grey = await agent.plan({}, { input: { type: GREY_REVIEW_TYPE, sellerId: 'SLR-T1', sessionId: 'SES-T1', eventType: 'BANK_CHANGED' } });
    expect(grey.actions.map(a => a.type)).toEqual(['get_session_timeline', 'get_session_risk_profile', 'search_knowledge_base', 'retrieve_memory']);
    expect(grey.actions[0].params).toEqual({ sellerId: 'SLR-T1', sessionId: 'SES-T1' });
    const legacy = await agent.plan({}, { input: { sellerId: 'SLR-T1', eventType: 'LOGIN', deviceFingerprint: 'f' } });
    expect(legacy.actions.map(a => a.type)).toEqual(['check_device_trust', 'detect_impossible_travel', 'check_login_velocity', 'check_credential_patterns', 'get_session_risk_profile', 'search_knowledge_base', 'retrieve_memory']);
  });
  it('analyzeEvidence: grey mode ignores the legacy ato_events tools and reads the timeline; legacy mode is unchanged', () => {
    const agent = new ATODetectionAgent();
    const legacyEvidence = [{ source: 'check_device_trust', success: true, data: { isKnownDevice: false } }];
    const timeline = [{ source: 'get_session_timeline', success: true, data: { session: { riskBand: 'high' }, device: { trust: 'new' }, changes: [{ field: 'bank' }], deviceSwitch: true } }];
    expect(agent.analyzeEvidence(legacyEvidence).map(f => f.factor)).toEqual(['UNKNOWN_DEVICE']);
    expect(agent.analyzeEvidence(legacyEvidence, { greyReview: true })).toEqual([]);
    expect(agent.analyzeEvidence(timeline, { greyReview: true }).map(f => f.factor)).toEqual(['IN_SESSION_DEVICE_SWITCH', 'NEW_DEVICE_SESSION', 'HIGH_RISK_SESSION', 'IN_SESSION_BANK_CHANGE']);
    expect(agent.analyzeEvidence([{ source: 'get_session_timeline', success: true, data: { session: null, device: null, events: [], changes: [], deviceSwitch: false } }])).toEqual([]);
  });
});
```

- [ ] **Step 2: Run to verify it fails**

Run: `npx vitest run backend/services/ato/__tests__/review.test.js backend/agents/specialized/__tests__/ato-session-timeline.test.js`
Expected: FAIL. Missing modules `../review.js` and `../session-timeline.js`.

- [ ] **Step 3: The tool** — `backend/agents/specialized/session-timeline.js`:

```js
// backend/agents/specialized/session-timeline.js
/**
 * get_session_timeline (ATO spec §6; plan ATO-2 ruling 13): read-only view of one session from the identity layer for
 * the ATO agent's grey-zone review. Returns no IP, email, phone or bank values (only which fields changed). User agents
 * are attacker-controlled text: tool-manifests.js declares them untrustedFields (quarantined under enforce containment).
 * Every limited read is bounded by the session's createdAt. Uses the database factory (new code).
 */
import { SessionStore } from '../core/account-security/sessions.js';
import { DeviceStore } from '../core/account-security/devices.js';
import { EventStore } from '../core/account-security/events.js';
import { ChangeJournal } from '../core/account-security/journal.js';

export const GREY_REVIEW_TYPE = 'ato_grey_review';
const ACCOUNT = 'sellerId';
const ID_RE = /^[A-Za-z0-9:_.-]{1,128}$/;
const EMPTY = Object.freeze({ session: null, device: null, events: [], changes: [], deviceSwitch: false });
const factoryDb = async () => (await import('../../shared/common/database-factory.js')).getDbOps();

export function createSessionTimelineTool({ getDb = null } = {}) {
  return async ({ sellerId, sessionId } = {}) => {
    if (!ID_RE.test(String(sellerId ?? '')) || !ID_RE.test(String(sessionId ?? ''))) return { success: false, error: 'sellerId and sessionId are required' };
    const db = getDb ? getDb() : await factoryDb();
    if (!db) return { success: false, error: 'database unavailable' };
    const g = () => db;
    const s = await new SessionStore({ getDb: g, accountField: ACCOUNT }).get(sessionId);
    if (!s || s.sellerId !== sellerId) return { success: true, data: { ...EMPTY, events: [], changes: [] } };
    const [device, events, journal] = await Promise.all([
      s.deviceId ? new DeviceStore({ getDb: g, accountField: ACCOUNT }).get(s.deviceId) : null,
      new EventStore({ getDb: g, accountField: ACCOUNT }).list({ by: 'account', key: sellerId, sinceIso: s.createdAt, limit: 200, order: 'asc' }),
      new ChangeJournal({ getDb: g, accountField: ACCOUNT, actors: ['seller', 'analyst', 'system'] }).list(sellerId, { sinceIso: s.createdAt, limit: 100 })
    ]);
    const inSession = events.filter(e => e.sessionId === sessionId);
    return {
      success: true,
      data: {
        session: {
          sessionId, status: s.status ?? null, createdAt: s.createdAt, lastSeenAt: s.lastSeenAt ?? null, networkType: s.networkType ?? null,
          country: s.geo?.country ?? null, city: s.geo?.city ?? null, riskScore: s.riskScore ?? null, riskBand: s.riskBand ?? null,
          mfaMethod: s.mfaMethod ?? null, stepUpSatisfied: s.stepUpSatisfied === true, userAgent: s.userAgent ?? null
        },
        device: device ? { trust: device.trust ?? null, loginCount: device.loginCount ?? 0, firstSeen: device.firstSeen ?? null } : null,
        events: inSession.slice(-50).map(e => ({
          type: e.type, ts: e.ts, outcome: e.outcome ?? null, country: e.geo?.country ?? null, city: e.geo?.city ?? null,
          networkType: e.networkType ?? null, score: e.score?.value ?? null, band: e.score?.band ?? null,
          sameDevice: !e.deviceId || !s.deviceId || e.deviceId === s.deviceId, userAgent: e.userAgent ?? null
        })),
        changes: journal.filter(j => j.sessionId === sessionId).map(j => ({ field: j.field, ts: j.ts })),
        deviceSwitch: inSession.some(e => e.deviceId && s.deviceId && e.deviceId !== s.deviceId)
      }
    };
  };
}
```

- [ ] **Step 4: The agent** — `backend/agents/specialized/ato-detection-agent.js`:
- Import: `import { GREY_REVIEW_TYPE, createSessionTimelineTool } from './session-timeline.js';`
- At the end of `registerTools()` (after `retrieve_memory`):

```js
    // Tool 6 (ATO-2): the identity-layer session timeline for grey-zone reviews (read-only; user agents untrusted)
    this.registerTool('get_session_timeline', 'Session timeline from the identity layer: session, device trust, in-session auth events and changed fields (user agents are untrusted text)', createSessionTimelineTool());
```

- In `plan()`, directly after `const input = context.input || {};`:

```js
    if (input.type === GREY_REVIEW_TYPE) {
      // ATO-2 grey-zone review: the legacy ato_events tools have no data for identity-layer sessions
      return {
        goal: 'Review a grey-band ATO event',
        actions: [
          { type: 'get_session_timeline', params: { sellerId: input.sellerId, sessionId: input.sessionId } },
          { type: 'get_session_risk_profile', params: { sellerId: input.sellerId } },
          { type: 'search_knowledge_base', params: { query: `ato ${input.eventType || ''} ${input.sellerId || ''}`, sellerId: input.sellerId } },
          { type: 'retrieve_memory', params: { context: `ato grey review ${input.eventType || ''}` } }
        ],
        fallback: { type: 'default_block', reason: 'incomplete_ato_evaluation' }
      };
    }
```

- In `observe()`, change `const riskFactors = this.analyzeEvidence(evidence);` to `const riskFactors = this.analyzeEvidence(evidence, { greyReview: context.input?.type === GREY_REVIEW_TYPE });`.
- `analyzeEvidence(evidence)` becomes `analyzeEvidence(evidence, { greyReview = false } = {})`.
  - First line inside `evidence.forEach(e => {`, after the `if (!e.success || !e.data) return;` guard: `if (greyReview && LEGACY_EVENT_TOOLS.has(e.source)) return;`
  - Before the closing of the `forEach` callback, add:

```js
      if (e.source === 'get_session_timeline') {
        if (e.data.deviceSwitch) factors.push({ factor: 'IN_SESSION_DEVICE_SWITCH', severity: 'CRITICAL', score: 40 });
        if (e.data.device?.trust === 'new') factors.push({ factor: 'NEW_DEVICE_SESSION', severity: 'HIGH', score: 25 });
        if (e.data.session?.riskBand === 'high') factors.push({ factor: 'HIGH_RISK_SESSION', severity: 'HIGH', score: 25 });
        if ((e.data.changes || []).some(c => c.field === 'bank')) factors.push({ factor: 'IN_SESSION_BANK_CHANGE', severity: 'HIGH', score: 20 });
      }
```

  - At module level (after the imports): `const LEGACY_EVENT_TOOLS = new Set(['check_device_trust', 'detect_impossible_travel', 'check_login_velocity', 'check_credential_patterns']);   // read the legacy ato_events table`

`capability-manifest.js`: in `ATO_DETECTION.allowedTools`, insert `'get_session_timeline'` after `'get_session_risk_profile'`.

`tool-manifests.js`: after `get_session_risk_profile: read(),` add `get_session_timeline: read(INTERNAL, { untrustedFields: ['data.session.userAgent', 'data.events[].userAgent'] }),`.

`marketdojo/tasks.js`:
- Add `get_session_timeline: { session: null, device: null, events: [], changes: [], deviceSwitch: false },` to `ATO_CLEAN_TOOLS`. `ATO_RISKY_TOOLS` inherits it through the spread.
- Set `MARKETDOJO_VERSION = 'md-2026-12-13.1'`. A new fixture changes what an LLM-planned run can see, so runs record the new task-set version.

- [ ] **Step 5: The reviewer** — `backend/services/ato/review.js`:

```js
// backend/services/ato/review.js
/**
 * Grey-zone agent review (spec §6; R6; plan ATO-2 ruling 12). Grey, reviewable events go to the existing (privileged)
 * ATO agent asynchronously; ingestion never waits. Paid calls are bounded by this reviewer's own SafetyBudget (Redis key
 * prefix safety:spend:account_review, daily cap ATO_REVIEW_DAILY_BUDGET_USD, default $0.50, at most $3) charged with a
 * fixed $0.02 reserve per started review (the agent's calls go through the shared LLM client; their true cost is in the
 * cost tracker under ATO_DETECTION), its own SafetyRateLimiter (ATO_REVIEW_CALLS_PER_MINUTE, default 6, at least 1),
 * at most ATO_REVIEW_MAX_PER_HOUR (default 20) reviews per rolling hour, one review per session per 24 h (later grey events
 * of the session reuse the verdict), a queue of 50, a 60 s timeout and concurrency 1. Every skip is settled with a reason;
 * the agent input never carries userAgent, deviceFingerprint or IP (they stay quarantined). In ATO-2 the verdict informs
 * would-have actions only.
 */
import { SafetyBudget } from '../../agents/core/safety/budget.js';
import { SafetyRateLimiter } from '../../agents/core/safety/llm-rate-limiter.js';
import { getRedisClient, isRedisAvailable } from '../../shared/common/redis-client.js';
import { GREY_REVIEW_TYPE } from '../../agents/specialized/session-timeline.js';
import { errorCode, EVALUATE_EVENT_PREFIX } from './constants.js';

export { EVALUATE_EVENT_PREFIX };
export const REVIEW_BUDGET_PREFIX = 'safety:spend:account_review';
export const REVIEW_DEFAULTS = Object.freeze({ maxPerHour: 20, sessionDedupeMs: 86400000, queueMax: 50, timeoutMs: 60000, reserveUsd: 0.02, dailyBudgetUsd: 0.5, callsPerMinute: 6 });
const HOUR = 3600000;
const VERDICT_RE = /^[A-Z_]{1,20}$/;

export function reviewInput({ event, chain, band }) {
  return {
    type: GREY_REVIEW_TYPE, sellerId: event.sellerId, sessionId: event.sessionId ?? null, eventId: event.eventId, eventType: event.type,
    score: event.score?.value ?? null, band, killChainStage: chain?.stage ?? 'NONE',
    factors: (event.score?.factors || []).slice(0, 5).map(f => f.feature), submittedAt: event.ts
  };
}

export function verdictOf(result) {
  const rec = result?.result?.recommendation || result?.result?.decision;
  const action = rec && typeof rec === 'object' ? rec.action : rec;
  return typeof action === 'string' && VERDICT_RE.test(action) ? action : null;
}

export class GreyZoneReviewer {
  constructor({ getAgent, budget, limiter, enabled = true, config = REVIEW_DEFAULTS, clock = Date.now, log = (m) => console.warn(m) }) {
    Object.assign(this, { getAgent, budget, limiter, enabled, config, clock, log });
    this.queue = [];
    this.inFlight = 0;
    this.current = null;
    this.hourly = [];
    this.sessions = new Map();
    this.stopped = false;
    this.stats = { queuedTotal: 0, done: 0, skipped: 0, skippedBy: {}, reservedUsd: 0 };
  }

  _settle(cb, review) {
    try { const r = cb(review); if (r && typeof r.then === 'function') r.then(undefined, () => {}); } catch { /* the decision path counts its own failures */ }
  }

  _skip(cb, reason, verdict) {
    this.stats.skipped++;
    const k = String(reason).slice(0, 80);
    this.stats.skippedBy[k] = (this.stats.skippedBy[k] || 0) + 1;
    this._settle(cb, verdict ? { status: 'skipped', reason, verdict } : { status: 'skipped', reason });
  }

  enqueue(job, onSettled) {
    if (!this.enabled) return this._skip(onSettled, 'disabled_by_env');
    if (this.stopped) return this._skip(onSettled, 'stopped');
    if (String(job.event.eventId).startsWith(EVALUATE_EVENT_PREFIX)) return this._skip(onSettled, 'evaluate_path');
    const key = job.event.sessionId ?? `event:${job.event.eventId}`;
    const now = this.clock();
    const prior = this.sessions.get(key);
    if (prior && now - prior.at < this.config.sessionDedupeMs) return this._skip(onSettled, 'session_reviewed', prior.verdict ?? undefined);
    this.hourly = this.hourly.filter(t => now - t < HOUR);
    if (this.hourly.length >= this.config.maxPerHour) return this._skip(onSettled, 'hourly_cap');
    if (this.queue.length >= this.config.queueMax) return this._skip(onSettled, 'queue_full');
    this.sessions.set(key, { at: now, verdict: null });
    this.hourly.push(now);
    this.queue.push({ job, cb: onSettled, key });
    this.stats.queuedTotal++;
    this._pump();
  }

  _pump() {
    if (this.inFlight > 0 || !this.queue.length || this.stopped) return;
    const item = this.queue.shift();
    this.inFlight++;
    this.current = this._run(item).finally(() => { this.inFlight--; this.current = null; this._pump(); });
  }

  async _run({ job, cb, key }) {
    if (!(await this.budget.canSpend(this.config.reserveUsd))) return this._skip(cb, 'budget_exhausted');
    if (!this.limiter.tryAcquire()) return this._skip(cb, 'rate_limited');
    let agent = null;
    try { agent = await this.getAgent?.(); } catch { agent = null; }
    if (!agent || typeof agent.evaluateEvent !== 'function') return this._skip(cb, 'agent_unavailable');
    try { await this.budget.record(this.config.reserveUsd); this.stats.reservedUsd = Math.round((this.stats.reservedUsd + this.config.reserveUsd) * 1e6) / 1e6; } catch { /* the reserve is best effort */ }
    let timer;
    const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve('timeout'), this.config.timeoutMs); timer.unref?.(); });
    try {
      const input = reviewInput(job);
      const res = await Promise.race([agent.evaluateEvent(input.sellerId, input, { evaluationType: GREY_REVIEW_TYPE, entityId: job.event.eventId }), timeout]);
      if (res === 'timeout') return this._skip(cb, 'timeout');
      const verdict = verdictOf(res);
      this.sessions.set(key, { at: this.clock(), verdict });
      this.stats.done++;
      this._settle(cb, { status: 'done', verdict });
    } catch (err) {
      this._skip(cb, `agent_error:${errorCode(err)}`);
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
      skippedBy: { ...this.stats.skippedBy }, reservedUsd: this.stats.reservedUsd, hourlyUsed: this.hourly.filter(t => now - t < HOUR).length
    };
  }
}

const bounded = (v, dflt, min, max) => { const n = Number(v); return v !== undefined && v !== '' && Number.isFinite(n) && n >= min && n <= max ? n : dflt; };

export function createGreyZoneReviewer({ env = process.env, getAgent, log = (m) => console.warn(m), clock = Date.now, redisProvider = () => (isRedisAvailable() ? getRedisClient() : null) } = {}) {
  const config = {
    ...REVIEW_DEFAULTS,
    maxPerHour: bounded(env.ATO_REVIEW_MAX_PER_HOUR, REVIEW_DEFAULTS.maxPerHour, 0, 1000),
    dailyBudgetUsd: bounded(env.ATO_REVIEW_DAILY_BUDGET_USD, REVIEW_DEFAULTS.dailyBudgetUsd, 0, 3),
    callsPerMinute: bounded(env.ATO_REVIEW_CALLS_PER_MINUTE, REVIEW_DEFAULTS.callsPerMinute, 1, 120)
  };
  const budget = new SafetyBudget({ dailyCapUsd: config.dailyBudgetUsd, redisProvider, keyPrefix: REVIEW_BUDGET_PREFIX, defaultCapUsd: REVIEW_DEFAULTS.dailyBudgetUsd });
  const limiter = new SafetyRateLimiter({ perMinute: config.callsPerMinute });
  return new GreyZoneReviewer({ getAgent, budget, limiter, enabled: String(env.ATO_AGENT_REVIEW ?? 'true').toLowerCase() !== 'false', config, clock, log });
}
```

- [ ] **Step 6: Wire it into boot and the gateway** — `backend/services/ato/boot.js`:
- `start(...)` gains the parameter `getReviewAgent = null`, passed to `attachPrevention`.
- In `attachPrevention`, replace the line `const reviewer = typeof createReviewer === 'function' ? await createReviewer({ env, getSafetyRuntime: safety, log }) : null;` with:

```js
    const factory = typeof createReviewer === 'function' ? createReviewer
      : typeof getReviewAgent === 'function' ? async ({ env: e, log: l }) => (await import('./review.js')).createGreyZoneReviewer({ env: e, getAgent: getReviewAgent, log: l })
      : null;
    let reviewer = null;
    if (factory) {
      try { reviewer = await factory({ env, getSafetyRuntime: safety, log }); } catch (err) { log(`[ato] grey-zone review OFF: ${errorCode(err)}`); }
    }
```

  (`attachPrevention`'s parameter object gains `getReviewAgent`.)
- `backend/gateway/server.js`: add `getReviewAgent: getATODetectionAgent,` to the `startAtoServices({ … })` call. `getATODetectionAgent` is already imported at line 654.
- `.env.example`, ATO block, documented and **not** added to `.env`:

```
ATO_AGENT_REVIEW=true                # ATO-2 grey-zone agent review (paid: gpt-4o-mini via the ATO agent); false = decide on the score alone
ATO_REVIEW_DAILY_BUDGET_USD=0.5      # reserve-based daily cap of the review partition (max 3)
ATO_REVIEW_MAX_PER_HOUR=20
ATO_REVIEW_CALLS_PER_MINUTE=6
```

- Add to `boot.test.js` (inside the prevention `describe` from Task 8):

```js
  it('with getReviewAgent (and no injected factory) a reviewer is built; a factory failure leaves prevention on without review', async () => {
    const { createAtoPrevention, opts } = withPrevention({ getReviewAgent: () => ({ evaluateEvent: async () => null }) });
    await startAtoServices(opts);
    expect(createAtoPrevention.mock.calls[0][0].reviewer).toMatchObject({ config: expect.objectContaining({ maxPerHour: 20 }) });
    setAtoRuntime(null);
    const failing = withPrevention({ createReviewer: async () => { throw Object.assign(new Error('x'), { code: 'RV' }); } });
    const rt = await startAtoServices(failing.opts);
    expect(rt.preventionStatus.enabled).toBe(true);
    expect(failing.createAtoPrevention.mock.calls[0][0].reviewer).toBeNull();
    expect(failing.opts.log).toHaveBeenCalledWith('[ato] grey-zone review OFF: RV');
  });
```

- [ ] **Step 7: Label wall** — append `'services/ato/review.js'` to `DETECTION_ENTRIES`.

- [ ] **Step 8: Run the tests**

Run: `npx vitest run backend/services/ato backend/agents/specialized/__tests__ backend/agents/core/safety/__tests__/capability-manifest.test.js backend/evaluation/safety/benchmarks/__tests__/marketdojo-sandbox.test.js backend/agents/core/account-security`
Expected: PASS, including the existing agent and MarketDojo suites.

- [ ] **Step 9: Commit**

```bash
git add backend/services/ato/constants.js backend/services/ato/review.js backend/agents/specialized/session-timeline.js backend/agents/specialized/ato-detection-agent.js backend/agents/core/safety/containment/capability-manifest.js backend/agents/core/safety/containment/tool-manifests.js backend/evaluation/safety/benchmarks/marketdojo/tasks.js backend/services/ato/boot.js backend/gateway/server.js .env.example backend/services/ato/__tests__/review.test.js backend/services/ato/__tests__/boot.test.js backend/services/ato/__tests__/label-wall.test.js backend/agents/specialized/__tests__/ato-session-timeline.test.js
git commit -m "feat(ato): grey-zone agent review (own budget + limiter, hourly cap, session dedupe) and get_session_timeline

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---
### Task 10: `POST /api/ato/evaluate` thin wrapper — one auth event through the ATO-1 pipeline, response and agent path unchanged

**Files:**
- Create: `backend/services/ato/evaluate.js`
- Modify: `backend/services/business/seller-ato/index.js` (one fire-and-forget call after the 202)
- Modify: `backend/services/business/__tests__/seller-ato-router.test.js` (pins the 202 keys and the recorder call), `backend/services/ato/__tests__/label-wall.test.js` (append `'services/ato/evaluate.js'`)
- Test: `backend/services/ato/__tests__/evaluate.test.js` (create)

**Interfaces:**
- Consumes: `IdentityStore`; `AUTH_TOPIC`, `SELLER_ID_RE`, `EVALUATE_EVENT_PREFIX`, `errorCode` (`constants.js`); `getAtoRuntime` (`runtime.js`); `getDbOps` (database factory); `normalizeAuthEvent` (tests only).
- Produces:
  - `EVALUATE_TYPE_MAP`.
  - `createEvaluateRecorder({ getDb, getRuntime, clock, rand, log }) -> { record(body) -> { status: 'produced', eventId } | { status: 'skipped', reason } | { status: 'failed', reason }, stats }`. It never throws.
  - `getEvaluateRecorder()` (lazy singleton on the gateway runtime and the database factory).

- [ ] **Step 1: Write the failing tests** — `backend/services/ato/__tests__/evaluate.test.js`:

```js
// /evaluate thin wrapper (R7; plan ATO-2 ruling 15): one simulated-tagged auth event for a seller with an identity,
// through Kafka (the ATO-1 pipeline); mapped types only; never throws; no PII in logs.
import { describe, it, expect, vi } from 'vitest';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';
import { normalizeAuthEvent } from '../../../agents/core/account-security/event-schema.js';
import { IdentityStore } from '../identity-store.js';
import { createAtoIngestion } from '../ingestion.js';
import { createEvaluateRecorder, EVALUATE_TYPE_MAP } from '../evaluate.js';
import { EVALUATE_EVENT_PREFIX } from '../constants.js';

const NOW = Date.parse('2026-12-13T09:00:00.000Z');
const setup = async ({ ingestionOn = true, produce = vi.fn(async () => {}) } = {}) => {
  const db = fakeQueryDb();
  await new IdentityStore({ getDb: () => db }).provision({ sellerId: 'SLR-V1', country: 'US', email: 'slr-v1@example.test', phone: '+1-555-0102', mfa: { enabled: false, method: null, enrolledAt: null }, bank: { token: 'btok_v1_00000001', last4: '1234' }, state: 'ACTIVE', runId: 'SIM-1212-20261213T0117', simulated: true });
  const runtime = { ingestionStatus: { enabled: ingestionOn, reason: ingestionOn ? null : 'stopped' }, streaming: { produce } };
  let n = 0;
  const rec = createEvaluateRecorder({ getDb: () => db, getRuntime: () => runtime, clock: () => NOW, rand: () => `r${++n}`, log: vi.fn() });
  return { db, produce, rec };
};

describe('createEvaluateRecorder', () => {
  it('produces one auth event (key sellerId) tagged with the identity\'s run, that the ingestion validator accepts', async () => {
    const { produce, rec } = await setup();
    const r = await rec.record({ sellerId: 'SLR-V1', eventType: 'LOGIN_ATTEMPT', deviceInfo: { fingerprint: 'FP-ABC' }, location: { country: 'US' } });
    expect(r).toEqual({ status: 'produced', eventId: `${EVALUATE_EVENT_PREFIX}r1` });
    const [[topic, key, ev]] = produce.mock.calls;
    expect([topic, key]).toEqual(['auth.events', 'SLR-V1']);
    expect(ev).toEqual({ schemaVersion: 1, eventId: 'AEV-EVAL-r1', type: 'LOGIN_SUCCESS', sellerId: 'SLR-V1', sessionId: 'SES-EVAL-r2', deviceFingerprint: 'FP-ABC', ip: null, geo: { country: 'US', city: null }, userAgent: null, outcome: 'success', mfaMethod: null, channel: 'web', change: null, amount: null, ts: '2026-12-13T09:00:00.000Z', simulated: true, runId: 'SIM-1212-20261213T0117' });
    expect(normalizeAuthEvent(ev, { accountField: 'sellerId' }).ok).toBe(true);
  });
  it('maps only types that need no change payload; everything else is skipped with a reason', async () => {
    const { produce, rec } = await setup();
    expect(EVALUATE_TYPE_MAP).toMatchObject({ LOGIN: 'LOGIN_SUCCESS', SESSION_START: 'LOGIN_SUCCESS', LOGIN_FAILED: 'LOGIN_FAILED', PASSWORD_CHANGE: 'PASSWORD_RESET_COMPLETED' });
    expect((await rec.record({ sellerId: 'SLR-V1', eventType: 'password_change' }))).toMatchObject({ status: 'produced' });
    expect(produce.mock.calls[0][2]).toMatchObject({ type: 'PASSWORD_RESET_COMPLETED', sessionId: null, geo: null, deviceFingerprint: null });
    for (const t of ['BANK_CHANGE', 'EMAIL_CHANGE', 'MFA_DISABLED', 'API_KEY_CREATED', undefined]) expect(await rec.record({ sellerId: 'SLR-V1', eventType: t })).toEqual({ status: 'skipped', reason: 'unmapped_type' });
    expect(rec.stats.skippedBy.unmapped_type).toBe(5);
  });
  it('skips sellers without an identity, invalid ids, and an ingestion that is off; never reads the db then', async () => {
    const { rec } = await setup();
    expect(await rec.record({ sellerId: 'SLR-NOBODY', eventType: 'LOGIN' })).toEqual({ status: 'skipped', reason: 'no_identity' });
    expect(await rec.record({ sellerId: "x'; DROP", eventType: 'LOGIN' })).toEqual({ status: 'skipped', reason: 'invalid_seller' });
    const off = await setup({ ingestionOn: false });
    const before = off.db.calls.length;   // provisioning in setup already read the db
    expect(await off.rec.record({ sellerId: 'SLR-V1', eventType: 'LOGIN' })).toEqual({ status: 'skipped', reason: 'ingestion_off' });
    expect(off.db.calls.length).toBe(before);
  });
  it('a bad fingerprint or country is dropped, not forwarded', async () => {
    const { produce, rec } = await setup();
    await rec.record({ sellerId: 'SLR-V1', eventType: 'LOGIN', deviceInfo: { fingerprint: 'x'.repeat(500) }, location: { country: 'United States' } });
    expect(produce.mock.calls[0][2]).toMatchObject({ deviceFingerprint: null, geo: null });
  });
  it('a produce failure is reported by code only and never throws', async () => {
    const log = vi.fn();
    const db = fakeQueryDb();
    await new IdentityStore({ getDb: () => db }).provision({ sellerId: 'SLR-V1', runId: 'SIM-1-X', simulated: true, state: 'ACTIVE' });
    const rec = createEvaluateRecorder({ getDb: () => db, getRuntime: () => ({ ingestionStatus: { enabled: true }, streaming: { produce: async () => { throw Object.assign(new Error('broker kafka://u:secret@host'), { code: 'KAFKA_DOWN' }); } } }), log });
    expect(await rec.record({ sellerId: 'SLR-V1', eventType: 'LOGIN' })).toEqual({ status: 'failed', reason: 'KAFKA_DOWN' });
    expect(log).toHaveBeenCalledWith('[ato] /evaluate auth event failed: KAFKA_DOWN');
    expect(JSON.stringify(log.mock.calls)).not.toContain('secret');
  });
  it('the produced event is ingested by the ATO-1 pipeline under the identity\'s run (cleanup by run removes it)', async () => {
    const { db, produce, rec } = await setup();
    await rec.record({ sellerId: 'SLR-V1', eventType: 'LOGIN', deviceInfo: { fingerprint: 'FP-1' }, location: { country: 'US' } });
    const ing = createAtoIngestion({ getDb: () => db, getThresholds: () => ({}), log: vi.fn() });
    expect((await ing.ingest(produce.mock.calls[0][2])).status).toBe('ingested');
    expect([...db.tables.get('auth_events').values()][0].data).toMatchObject({ eventId: 'AEV-EVAL-r1', runId: 'SIM-1212-20261213T0117', simulated: true });
  });
});
```

Add to `backend/services/business/__tests__/seller-ato-router.test.js`:
- With the other hoisted state: `const rec = vi.hoisted(() => ({ calls: [], impl: async () => ({ status: 'skipped', reason: 'ingestion_off' }) }));`
- With the other mocks: `vi.mock('../../ato/evaluate.js', () => ({ getEvaluateRecorder: () => ({ record: (body) => { rec.calls.push(body); return rec.impl(body); } }) }));`
- In `beforeEach`, add `rec.calls.length = 0; rec.impl = async () => ({ status: 'skipped', reason: 'ingestion_off' });`.
- New tests inside `describe('POST /api/ato/evaluate is unchanged (R1)'…)`:

```js
  it('ATO-2 thin wrapper: after the unchanged 202 it hands the body to the auth-event recorder once', async () => {
    table('sellers').set('SLR-1', { sellerId: 'SLR-1' });
    state.agentResult = { result: { recommendation: { action: 'ALLOW', reason: 'r' }, overallRisk: { score: 10 }, reasoning: 'ok', agentId: 'ATO_DETECTION' } };
    const body = { sellerId: 'SLR-1', eventType: 'LOGIN_ATTEMPT', deviceInfo: { fingerprint: 'f' }, location: { country: 'US' } };
    const res = await fetch(`${base}/evaluate`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    expect(res.status).toBe(202);
    expect(Object.keys(await res.json()).sort()).toEqual(['correlationId', 'eventId', 'message', 'status', 'success']);
    await flush();
    expect(rec.calls).toEqual([body]);
    expect([...table('ato_events').values()][0]).toMatchObject({ outcome: 'ALLOWED' });   // the agent path still runs
  });
  it('a failing recorder never changes the response or the agent path', async () => {
    table('sellers').set('SLR-1', { sellerId: 'SLR-1' });
    rec.impl = async () => { throw new Error('boom'); };
    state.agentResult = { result: { recommendation: { action: 'BLOCK', reason: 'r' }, overallRisk: { score: 82 }, reasoning: 'why', agentId: 'ATO_DETECTION' } };
    const res = await fetch(`${base}/evaluate`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sellerId: 'SLR-1', eventType: 'LOGIN' }) });
    expect(res.status).toBe(202);
    await flush();
    expect([...table('cases').values()]).toHaveLength(1);
  });
  it('no recorder call for an unknown seller (404 first)', async () => {
    await fetch(`${base}/evaluate`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sellerId: 'NOPE' }) });
    expect(rec.calls).toEqual([]);
  });
```

- [ ] **Step 2: Run to verify it fails**

Run: `npx vitest run backend/services/ato/__tests__/evaluate.test.js backend/services/business/__tests__/seller-ato-router.test.js`
Expected: FAIL. `Cannot find module '../evaluate.js'`; the router test finds no recorder call.

- [ ] **Step 3: Implement** — `backend/services/ato/evaluate.js`:

```js
// backend/services/ato/evaluate.js
/**
 * POST /api/ato/evaluate as a thin wrapper (spec §3; R7; plan ATO-2 ruling 15). The route keeps its response and its
 * existing agent evaluation (cost unchanged); after the 202 it hands the body here, and this writes ONE auth event
 * through the ATO-1 pipeline (Kafka auth.events, key sellerId; the gateway ingestion validates, scores and runs
 * prevention). Only for a seller that has an identity: the event carries that identity's runId and simulated: true, so
 * cleanup by run removes it, and an eventId prefixed AEV-EVAL- (the grey-zone reviewer skips those: the route already
 * runs the agent). Only types that need no change payload are mapped. Never throws; logs carry codes only.
 */
import { randomBytes } from 'crypto';
import { IdentityStore } from './identity-store.js';
import { AUTH_TOPIC, SELLER_ID_RE, EVALUATE_EVENT_PREFIX, errorCode } from './constants.js';
import { getAtoRuntime } from './runtime.js';

export const EVALUATE_TYPE_MAP = Object.freeze({
  LOGIN: 'LOGIN_SUCCESS', LOGIN_ATTEMPT: 'LOGIN_SUCCESS', LOGIN_SUCCESS: 'LOGIN_SUCCESS', SESSION_START: 'LOGIN_SUCCESS',
  LOGIN_FAILED: 'LOGIN_FAILED', FAILED_LOGIN: 'LOGIN_FAILED',
  PASSWORD_CHANGE: 'PASSWORD_RESET_COMPLETED', PASSWORD_RESET: 'PASSWORD_RESET_COMPLETED'
});
const COUNTRY_RE = /^[A-Z]{2}$/;

export function createEvaluateRecorder({ getDb, getRuntime = getAtoRuntime, clock = Date.now, rand = () => randomBytes(6).toString('hex'), log = (m) => console.warn(m) }) {
  const stats = { produced: 0, skipped: 0, failed: 0, skippedBy: {} };
  const skip = (reason) => { stats.skipped++; stats.skippedBy[reason] = (stats.skippedBy[reason] || 0) + 1; return { status: 'skipped', reason }; };
  return {
    stats,
    async record(body = {}) {
      try {
        const rt = getRuntime?.() ?? null;
        if (!rt?.ingestionStatus?.enabled || typeof rt.streaming?.produce !== 'function') return skip('ingestion_off');
        const sellerId = body?.sellerId;
        if (!SELLER_ID_RE.test(String(sellerId ?? ''))) return skip('invalid_seller');
        const type = EVALUATE_TYPE_MAP[String(body?.eventType ?? '').toUpperCase()];
        if (!type) return skip('unmapped_type');
        const identity = await new IdentityStore({ getDb }).get(sellerId);
        if (!identity?.runId) return skip('no_identity');
        const fp = typeof body?.deviceInfo?.fingerprint === 'string' && body.deviceInfo.fingerprint.length >= 1 && body.deviceInfo.fingerprint.length <= 128 ? body.deviceInfo.fingerprint : null;
        const country = COUNTRY_RE.test(String(body?.location?.country ?? '')) ? body.location.country : null;
        const event = {
          schemaVersion: 1, eventId: `${EVALUATE_EVENT_PREFIX}${rand()}`, type, sellerId,
          sessionId: type === 'LOGIN_SUCCESS' ? `SES-EVAL-${rand()}` : null, deviceFingerprint: fp, ip: null,
          geo: country ? { country, city: null } : null, userAgent: null, outcome: type === 'LOGIN_FAILED' ? 'failure' : 'success',
          mfaMethod: null, channel: 'web', change: null, amount: null, ts: new Date(clock()).toISOString(), simulated: true, runId: identity.runId
        };
        await rt.streaming.produce(AUTH_TOPIC, sellerId, event);
        stats.produced++;
        return { status: 'produced', eventId: event.eventId };
      } catch (err) {
        stats.failed++;
        log(`[ato] /evaluate auth event failed: ${errorCode(err)}`);
        return { status: 'failed', reason: errorCode(err) };
      }
    }
  };
}

let singleton = null;
/** The gateway's recorder: database factory + the ATO runtime. The factory module is imported on first use, so importing
 *  the router stays side-effect free; getDbOps() is read on every call (the db is initialised at boot). */
export function getEvaluateRecorder() {
  if (!singleton) {
    let factory = null;
    const recorder = createEvaluateRecorder({ getDb: () => factory.getDbOps() });
    singleton = {
      stats: recorder.stats,
      async record(body) {
        factory ??= await import('../../shared/common/database-factory.js');
        return recorder.record(body);
      }
    };
  }
  return singleton;
}
```

`backend/services/business/seller-ato/index.js`:
- Import: `import { getEvaluateRecorder } from '../../ato/evaluate.js';`
- Directly after the `res.status(202).json({ … });` block, insert:

```js
    // ATO-2 thin wrapper (spec §3): one auth event through the ATO-1 pipeline. Fire-and-forget, never awaited: the
    // response above and the agent evaluation below are unchanged (the recorder skips sellers without an identity).
    Promise.resolve().then(() => getEvaluateRecorder().record({ sellerId, eventType, deviceInfo, location })).catch(() => {});
```

- [ ] **Step 4: Label wall** — append `'services/ato/evaluate.js'` to `DETECTION_ENTRIES`.

- [ ] **Step 5: Run the tests**

Run: `npx vitest run backend/services/ato backend/services/business/__tests__/seller-ato-router.test.js`
Expected: PASS. The original router tests (202 keys, decision, risk event, case, 404) are unchanged and green.

- [ ] **Step 6: Commit**

```bash
git add backend/services/ato/evaluate.js backend/services/business/seller-ato/index.js backend/services/ato/__tests__/evaluate.test.js backend/services/business/__tests__/seller-ato-router.test.js backend/services/ato/__tests__/label-wall.test.js
git commit -m "feat(ato): /evaluate writes one auth event through the ATO-1 pipeline (response and agent path unchanged)

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---
### Task 11: Security API — prevention status (whitelisted), actions by mode and kill-chain funnel on the cached open overview, admin action list and timeline additions

**Files:**
- Create: `backend/services/ato/action-store.js`
- Modify: `backend/services/ato/overview.js` (`summarizeActions`, `summarizeChains`), `backend/services/ato/api.js`, `backend/gateway/server.js` (router gets `getRegistry`)
- Modify: `backend/services/ato/__tests__/label-wall.test.js` (append `'services/ato/action-store.js'`)
- Test: `backend/services/ato/__tests__/api-prevention.test.js` (create)

**Interfaces:**
- Consumes: `KillChainStore`, `KILL_CHAIN_STAGES` (Task 2; core only, so `api.js` still never reaches the scoring config); `ATO_POLICY_IDS` (Task 5); `isMissingAtoTable` (Task 1); `createSingleFlightCache`, `componentStatus`, `whitelist` (existing `api.js`); `requireSafetyAdminRead`.
- Produces:
  - `ActionStore({ getDb })`, with `listSince(sinceIso, limit) -> { actions, truncated }`, `listBySeller(sellerId, sinceIso, limit)` and `listByRun(runId)`.
  - `summarizeActions(actions, { truncated }) -> { total, byOutcome, byPolicy: { [policyId]: { would_have, flagged, case_opened, applied, modes } }, truncated }`.
  - `summarizeChains(chains, { truncated }) -> { chains, withAccess, funnel: { ACCESS, PERSISTENCE, CASHOUT_SETUP, CASHOUT }, funnelFromAccess: {…}, truncated }`.
  - `PREVENTION_STATUS_KEYS`; `INGESTION_STATUS_KEYS.preventionFailed`.
  - `createAtoSecurityRouter({ getDb, getRuntime, getRegistry, adminRead, now, overviewTtlMs })`.
  - Open `GET /overview` adds `prevention: { actions, killChain, modes } | null` and `preventionMigrationRequired`.
  - Admin `GET /actions?hours&limit&policyId&outcome`.
  - Admin timeline adds `actions[]` and `killChain`.
  - `actionView(a)`, `chainView(c)`.

- [ ] **Step 1: Write the failing tests** — `backend/services/ato/__tests__/api-prevention.test.js`:

```js
// ATO-2 API (R9; plan ATO-2 ruling 18): open routes aggregates only (whitelisted status, cached overview), admin-only
// action records and kill chains; prevention aggregates degrade to null without migration 023.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import express from 'express';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';
import { requireSafetyAdminRead } from '../../trust-safety/api/admin-auth.js';
import { IdentityStore } from '../identity-store.js';
import { createAtoSecurityRouter, PREVENTION_STATUS_KEYS } from '../api.js';
import { summarizeActions, summarizeChains } from '../overview.js';

const TOKEN = 'ato2-admin';
const now = Date.parse('2026-12-13T10:00:00.000Z');
const ago = (min) => new Date(now - min * 60e3).toISOString();
const action = (n, policyId, outcome, mode, sellerId = 'SLR-A2', ts = ago(30)) => ({ actionId: `ACT-${String(n).padStart(20, '0')}`, policyId, policyVersion: 1, mode, action: 'STEP_UP', outcome, sellerId, sessionId: 'SES-A2-1', eventId: `AEV-A2-${n}`, eventType: 'LOGIN_SUCCESS', score: 50, effectiveBand: 'grey', chainScore: 20, killChainStage: 'ACCESS', weightsVersion: 'ato-weights-v2', reasonCodes: ['event_grey'], agentReview: { status: 'skipped', verdict: null, reason: 'hourly_cap' }, caseId: null, holdId: null, challengeId: null, ts, decidedAt: ts, runId: 'SIM-2-API', simulated: true });
const chain = (sellerId, stages, ts = ago(20)) => ({ chainId: `KC-${sellerId}`, sellerId, hits: stages.map(stage => ({ stage, ts, eventId: `AEV-${sellerId}-${stage}` })), stage: stages.at(-1), score: 60, reasons: stages.map(s => `stage_${s.toLowerCase()}`), startedAt: ts, lastEventTs: ts, runId: 'SIM-2-API', simulated: true });
let server, base, db;
const registry = { list: () => [{ policyId: 'TS-ATO-STEP-UP', mode: 'shadow' }, { policyId: 'TS-ATO-LOCK', mode: 'shadow' }, { policyId: 'TS-AGENT-PROMPT-INJECTION', mode: 'block' }] };
const runtime = {
  ingestionStatus: { enabled: true, reason: null }, ingestion: { status: () => ({ ingested: 3, preventionFailed: 0 }) },
  schedulerStatus: { enabled: false, reason: 'disabled_by_env' }, scheduler: null,
  preventionStatus: { enabled: true, reason: null },
  prevention: { status: () => ({ posture: 'registry', decided: 4, wouldHave: 4, applied: 0, failed: 0, reviews: { queued: 0, inFlight: 0, done: 1, skipped: 2 }, reviewSkippedBy: { hourly_cap: 2, 'agent_error:ERR': 0 }, lastSellerId: 'SLR-LEAK', lastEvent: { ip: '198.19.0.9' } }) }
};

beforeAll(async () => {
  db = fakeQueryDb();
  await new IdentityStore({ getDb: () => db }).provision({ sellerId: 'SLR-A2', email: 'slr-a2@example.test', phone: '+1-555-0199', mfa: { enabled: true, method: 'sms' }, bank: { token: 'btok_a2_0000001', last4: '4242' }, state: 'ACTIVE', runId: 'SIM-2-API', simulated: true });
  await db.insert('auth_events', 'event_id', 'AEV-A2-1', { eventId: 'AEV-A2-1', type: 'LOGIN_SUCCESS', sellerId: 'SLR-A2', sessionId: 'SES-A2-1', ip: '198.19.0.7', ts: ago(30), score: { value: 50, band: 'grey', weightsVersion: 'ato-weights-v2', computedMs: 1, bands: { greyFrom: 31, highFrom: 80 } }, runId: 'SIM-2-API', simulated: true });
  const acts = [action(1, 'TS-ATO-STEP-UP', 'would_have', 'shadow'), action(2, 'TS-ATO-STEP-UP', 'would_have', 'shadow', 'SLR-B2'), action(3, 'TS-ATO-PAYOUT-HOLD', 'would_have', 'shadow'), action(4, 'TS-ATO-LOCK', 'would_have', 'shadow'), action(5, 'TS-ATO-STEP-UP', 'would_have', 'shadow', 'SLR-OLD', ago(60 * 30))];
  for (const a of acts) await db.insert('ato_actions', 'action_id', a.actionId, a);
  for (const c of [chain('SLR-A2', ['ACCESS', 'CASHOUT_SETUP', 'CASHOUT']), chain('SLR-B2', ['CASHOUT_SETUP', 'CASHOUT']), chain('SLR-C2', ['PERSISTENCE'])]) await db.insert('kill_chain_states', 'chain_id', c.chainId, c);
  const PREV = ['ato_actions', 'kill_chain_states'];
  const gone = (t) => Object.assign(new Error(`relation "${t}" does not exist`), { code: '42P01' });
  const missing023 = { ...db, query: async (t, ...rest) => { if (PREV.includes(t)) throw gone(t); return db.query(t, ...rest); }, getById: async (t, ...rest) => { if (PREV.includes(t)) throw gone(t); return db.getById(t, ...rest); } };
  const app = express();
  const mk = (getDb) => createAtoSecurityRouter({ getDb, getRuntime: () => runtime, getRegistry: () => registry, adminRead: requireSafetyAdminRead({ getToken: () => TOKEN }), now: () => now });
  app.use('/api/ato/security', mk(() => db));
  app.use('/no023', mk(() => missing023));
  server = app.listen(0);
  base = `http://127.0.0.1:${server.address().port}`;
});
afterAll(() => server.close());
const get = (path, admin) => fetch(base + path, { headers: admin ? { 'X-Safety-Admin-Token': admin } : {} });

describe('open routes (aggregates only)', () => {
  it('/status adds a whitelisted prevention component (unknown keys and ids dropped)', async () => {
    const body = await (await get('/api/ato/security/status')).json();
    expect(body.data.prevention).toMatchObject({ enabled: true, reason: null, posture: 'registry', decided: 4, wouldHave: 4, reviews: { queued: 0, inFlight: 0, done: 1, skipped: 2 }, reviewSkippedBy: { hourly_cap: 2 } });
    expect(body.data.ingestion.preventionFailed).toBe(0);
    expect(JSON.stringify(body)).not.toMatch(/SLR-LEAK|198\.19|lastSellerId|lastEvent/);
    for (const k of Object.keys(body.data.prevention)) expect(Object.hasOwn(PREVENTION_STATUS_KEYS, k), k).toBe(true);
  });
  it('/overview adds actions by policy and outcome, the kill-chain funnel and the ATO policy modes, with no ids', async () => {
    const body = await (await get('/api/ato/security/overview?hours=24')).json();
    expect(body.data.prevention.actions).toEqual({ total: 4, byOutcome: { would_have: 4, flagged: 0, case_opened: 0, applied: 0 }, byPolicy: {
      'TS-ATO-STEP-UP': { would_have: 2, flagged: 0, case_opened: 0, applied: 0, modes: { shadow: 2 } },
      'TS-ATO-PAYOUT-HOLD': { would_have: 1, flagged: 0, case_opened: 0, applied: 0, modes: { shadow: 1 } },
      'TS-ATO-LOCK': { would_have: 1, flagged: 0, case_opened: 0, applied: 0, modes: { shadow: 1 } } }, truncated: false });
    expect(body.data.prevention.killChain).toEqual({ chains: 3, withAccess: 1, funnel: { ACCESS: 1, PERSISTENCE: 1, CASHOUT_SETUP: 2, CASHOUT: 2 }, funnelFromAccess: { ACCESS: 1, PERSISTENCE: 0, CASHOUT_SETUP: 1, CASHOUT: 1 }, truncated: false });
    expect(body.data.prevention.modes).toEqual({ 'TS-ATO-STEP-UP': 'shadow', 'TS-ATO-LOCK': 'shadow' });
    expect(body.data.preventionMigrationRequired).toBe(false);
    expect(JSON.stringify(body.data.prevention)).not.toMatch(/ACT-|SLR-|SES-|KC-|AEV-|198\.19|example\.test/);
  });
  it('without migration 023 the overview still answers 200 with prevention null', async () => {
    const res = await get('/no023/overview?hours=24');
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data).toMatchObject({ prevention: null, preventionMigrationRequired: true, scored: 1 });
  });
});

describe('admin routes', () => {
  it('/actions needs the token, filters and returns action records (no contact data)', async () => {
    expect((await get('/api/ato/security/actions')).status).toBe(401);
    const body = await (await get('/api/ato/security/actions?hours=24&policyId=TS-ATO-STEP-UP', TOKEN)).json();
    expect(body.data.actions.map(a => a.actionId)).toEqual(['ACT-00000000000000000002', 'ACT-00000000000000000001'].sort().reverse());
    expect(body.data.actions[0]).toMatchObject({ policyId: 'TS-ATO-STEP-UP', mode: 'shadow', outcome: 'would_have', killChainStage: 'ACCESS', weightsVersion: 'ato-weights-v2', agentReview: { status: 'skipped', reason: 'hourly_cap' } });
    expect((await get('/api/ato/security/actions?outcome=bogus', TOKEN)).status).toBe(400);
    expect((await get('/api/ato/security/actions?policyId=TS-OTHER', TOKEN)).status).toBe(400);
    expect(JSON.stringify(body)).not.toMatch(/example\.test|btok_|198\.19/);
  });
  it('the seller timeline adds the seller\'s action records and kill chain', async () => {
    const body = await (await get('/api/ato/security/sellers/SLR-A2/timeline', TOKEN)).json();
    expect(body.data.actions.map(a => a.policyId).sort()).toEqual(['TS-ATO-LOCK', 'TS-ATO-PAYOUT-HOLD', 'TS-ATO-STEP-UP']);
    expect(body.data.killChain).toMatchObject({ stage: 'CASHOUT', score: 60, hits: [{ stage: 'ACCESS' }, { stage: 'CASHOUT_SETUP' }, { stage: 'CASHOUT' }] });
    const no023 = await (await get('/no023/sellers/SLR-A2/timeline', TOKEN)).json();
    expect(no023.data).toMatchObject({ actions: [], killChain: null });
  });
});

describe('summaries', () => {
  it('summarizeChains counts each stage present in the window, and the funnel from ACCESS', () => {
    expect(summarizeChains([]).funnel).toEqual({ ACCESS: 0, PERSISTENCE: 0, CASHOUT_SETUP: 0, CASHOUT: 0 });
    expect(summarizeActions([{ policyId: 'P', outcome: 'weird', mode: 'shadow' }]).byOutcome).toEqual({ would_have: 0, flagged: 0, case_opened: 0, applied: 0 });
  });
});
```

- [ ] **Step 2: Run to verify it fails**

Run: `npx vitest run backend/services/ato/__tests__/api-prevention.test.js`
Expected: FAIL. `PREVENTION_STATUS_KEYS` is not exported; `summarizeChains` is not a function.

- [ ] **Step 3: Action store** — `backend/services/ato/action-store.js`:

```js
// backend/services/ato/action-store.js — ato_actions reads for the API (every limited query bounds ts in its WHERE clause).
import { rowData, queryAllByRun } from '../../agents/core/account-security/fields.js';

const TABLE = 'ato_actions';
const byTsDesc = (a, b) => String(b.ts).localeCompare(String(a.ts)) || String(b.actionId).localeCompare(String(a.actionId));

export class ActionStore {
  constructor({ getDb }) { this.getDb = getDb; }

  async listSince(sinceIso, limit = 20000) {
    const rows = (await this.getDb().query(TABLE, "data->>'ts' >= ?", [sinceIso], limit + 1)).map(rowData).filter(a => a && a.ts >= sinceIso);
    return { actions: rows.sort(byTsDesc).slice(0, limit), truncated: rows.length > limit };
  }

  async listBySeller(sellerId, sinceIso, limit = 200) {
    const rows = (await this.getDb().query(TABLE, "data->>'sellerId' = ? AND data->>'ts' >= ?", [sellerId, sinceIso], limit * 2)).map(rowData)
      .filter(a => a && a.sellerId === sellerId && a.ts >= sinceIso);
    return rows.sort(byTsDesc).slice(0, limit);
  }

  listByRun(runId, limit = 1000) { return queryAllByRun(this.getDb(), TABLE, runId, limit); }
}
```

- [ ] **Step 4: Summaries** — append to `backend/services/ato/overview.js`:

```js
import { KILL_CHAIN_STAGES } from '../../agents/core/account-security/kill-chain.js';

const OUTCOME_KEYS = Object.freeze(['would_have', 'flagged', 'case_opened', 'applied']);
const zeroOutcomes = () => Object.fromEntries(OUTCOME_KEYS.map(k => [k, 0]));

/** Actions in a window by policy, outcome and mode (open: counts only, no ids). */
export function summarizeActions(actions, { truncated = false } = {}) {
  const byOutcome = zeroOutcomes();
  const byPolicy = {};
  for (const a of actions) {
    const p = (byPolicy[a.policyId] ||= { ...zeroOutcomes(), modes: {} });
    if (OUTCOME_KEYS.includes(a.outcome)) { p[a.outcome]++; byOutcome[a.outcome]++; }
    p.modes[a.mode] = (p.modes[a.mode] || 0) + 1;
  }
  return { total: actions.length, byOutcome, byPolicy, truncated };
}

/** Kill chains active in a window: chains with each stage in their window, overall and among chains that reached ACCESS. */
export function summarizeChains(chains, { truncated = false } = {}) {
  const zero = () => Object.fromEntries(KILL_CHAIN_STAGES.map(s => [s, 0]));
  const funnel = zero();
  const funnelFromAccess = zero();
  let withAccess = 0;
  for (const c of chains) {
    const stages = new Set((c.hits || []).map(h => h.stage));
    const access = stages.has('ACCESS');
    if (access) withAccess++;
    for (const s of KILL_CHAIN_STAGES) if (stages.has(s)) { funnel[s]++; if (access) funnelFromAccess[s]++; }
  }
  return { chains: chains.length, withAccess, funnel, funnelFromAccess, truncated };
}
```

(Put the `import` line at the top of the file, next to the existing import.)

- [ ] **Step 5: API** — `backend/services/ato/api.js`:
- Imports:

```js
import { KillChainStore } from '../../agents/core/account-security/kill-chain-store.js';
import { ATO_POLICY_IDS } from './policies/ato-pack.js';
import { ActionStore } from './action-store.js';
import { summarizeEvents, summarizeActions, summarizeChains } from './overview.js';
```

  (Replace the existing `summarizeEvents` import line.)
- Constants, after `SCHEDULER_STATUS_KEYS`:

```js
export const PREVENTION_STATUS_KEYS = Object.freeze({
  ...COMMON_KEYS, posture: 'code', handled: 'count', chainsAdvanced: 'count', reviewsQueued: 'count', decided: 'count', wouldHave: 'count',
  flagged: 'count', casesOpened: 'count', applied: 'count', deduped: 'count', failed: 'count', lastFailureCode: 'code',
  holdsExpired: 'count', challengesExpired: 'count', sweepFailed: 'count', reviews: 'counts', reviewSkippedBy: 'counts'
});
const ATO_POLICY_SET = new Set(Object.values(ATO_POLICY_IDS));
const OUTCOMES = ['would_have', 'flagged', 'case_opened', 'applied'];
const TIMELINE_DAYS = 30;
export const ACTIONS_PAGE_MAX = 500;
```

- (`INGESTION_STATUS_KEYS.preventionFailed` was added in Task 8.)
- Views, after `journalView`:

```js
export const actionView = (a) => ({
  actionId: a.actionId, policyId: a.policyId, policyVersion: a.policyVersion ?? null, mode: a.mode, action: a.action, outcome: a.outcome,
  sellerId: a.sellerId, sessionId: a.sessionId ?? null, eventId: a.eventId, eventType: a.eventType, score: a.score ?? null,
  effectiveBand: a.effectiveBand ?? null, chainScore: a.chainScore ?? null, killChainStage: a.killChainStage ?? null, weightsVersion: a.weightsVersion ?? null,
  reasonCodes: Array.isArray(a.reasonCodes) ? a.reasonCodes : [], agentReview: a.agentReview ? { status: a.agentReview.status, verdict: a.agentReview.verdict ?? null, reason: a.agentReview.reason ?? null } : null,
  caseId: a.caseId ?? null, holdId: a.holdId ?? null, challengeId: a.challengeId ?? null, ts: a.ts
});
export const chainView = (c) => (c ? { stage: c.stage, score: c.score, reasons: c.reasons || [], startedAt: c.startedAt ?? null, lastEventTs: c.lastEventTs ?? null, hits: (c.hits || []).map(h => ({ stage: h.stage, ts: h.ts })) } : null);
```

- `createAtoSecurityRouter({ getDb, getRuntime, getRegistry = () => null, adminRead = …, now = Date.now, overviewTtlMs = OVERVIEW_TTL_MS })`. Inside:

```js
  const actionStore = () => new ActionStore({ getDb });
  const chainStore = () => new KillChainStore({ getDb, accountField: ACCOUNT_FIELD });
  const policyModes = () => {
    try { return Object.fromEntries((getRegistry?.()?.list?.() || []).filter(p => ATO_POLICY_SET.has(p.policyId)).map(p => [p.policyId, p.mode])); } catch { return {}; }
  };
  /** Prevention reads degrade to null (never 503) without migration 023. */
  const softPrevention = async (fn, fallback) => {
    try { return { value: await fn(), missing: false }; } catch (err) { if (isMissingAtoTable(err)) return { value: fallback, missing: true }; throw err; }
  };
```

- `/status`: add the prevention component to `data`, only when the runtime has one (every ATO-2 boot runtime does; ATO-1 test runtimes and `null` do not, so their exact `/status` bodies are unchanged):

```js
      ...(rt && 'preventionStatus' in rt ? { prevention: componentStatus(rt.preventionStatus, rt.prevention, PREVENTION_STATUS_KEYS) } : {})
```
- `/overview`, inside the cached loader, replace `return { hours, since, ...summarizeEvents(events, { truncated }) };` with:

```js
        const p = await softPrevention(async () => {
          const [{ actions, truncated: at }, { chains, truncated: ct }] = await Promise.all([actionStore().listSince(since, WINDOW_SCAN), chainStore().listActiveSince(since, WINDOW_SCAN)]);
          return { actions: summarizeActions(actions, { truncated: at }), killChain: summarizeChains(chains, { truncated: ct }), modes: policyModes() };
        }, null);
        return { hours, since, ...summarizeEvents(events, { truncated }), prevention: p.value, preventionMigrationRequired: p.missing };
```

- New admin route, after `/events`:

```js
  router.get('/actions', adminRead, async (req, res) => {
    try {
      const hours = intParam(req.query, 'hours', 24, 1, MAX_HOURS);
      const limit = intParam(req.query, 'limit', 100, 1, ACTIONS_PAGE_MAX);
      const policyId = enumParam(req.query, 'policyId', [...ATO_POLICY_SET]);
      const outcome = enumParam(req.query, 'outcome', OUTCOMES);
      const { actions, truncated } = await actionStore().listSince(sinceOf(hours, now()), WINDOW_SCAN);
      const picked = actions.filter(a => (!policyId || a.policyId === policyId) && (!outcome || a.outcome === outcome)).slice(0, limit);
      res.json({ success: true, data: { hours, truncated, actions: picked.map(actionView) } });
    } catch (err) { fail(res, err); }
  });
```

- In `/sellers/:sellerId/timeline`, after the existing `Promise.all`, add

```js
      const since = new Date(now() - TIMELINE_DAYS * 86400e3).toISOString();
      const [acts, chainRow] = await Promise.all([
        softPrevention(() => actionStore().listBySeller(sellerId, since, 200), []),
        softPrevention(() => chainStore().get(sellerId), null)
      ]);
```

  and add `actions: acts.value.map(actionView), killChain: chainView(chainRow.value)` to the response `data`.

`backend/gateway/server.js`: the router mount becomes `createAtoSecurityRouter({ getDb: getDbOps, getRuntime: getAtoRuntime, getRegistry: () => getSafetyRuntime()?.registry ?? null })`.

- [ ] **Step 6: Label wall** — append `'services/ato/action-store.js'` to `DETECTION_ENTRIES`.

- [ ] **Step 7: Run the tests**

Run: `npx vitest run backend/services/ato`
Expected: PASS, including:
- the ATO-1 `api-security.test.js` (its routers pass no `getRegistry`; `/overview` now also returns `prevention`, and the open-route leak checks still hold);
- the boot test's static-import check (`api.js` reaches only core kill-chain modules, never `scoring.js`).

- [ ] **Step 8: Commit**

```bash
git add backend/services/ato/action-store.js backend/services/ato/overview.js backend/services/ato/api.js backend/gateway/server.js backend/services/ato/__tests__/api-prevention.test.js backend/services/ato/__tests__/label-wall.test.js
git commit -m "feat(ato): API prevention status, actions by mode and kill-chain funnel (open, cached aggregates), admin action records

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---
### Task 12: ATO Overview — actions by mode and the kill-chain funnel; prevention status; timeline actions and kill chain

**Files:**
- Create: `src/components/ato/ActionsByModeCard.jsx`, `src/components/ato/KillChainFunnelCard.jsx`
- Modify: `src/components/ato/atoFormat.js` (`POLICY_LABELS`, `actionRows`, `funnelRows`), `src/components/ato/IngestionStatusCard.jsx`, `src/pages/ato/AtoOverview.jsx`, `src/pages/ato/SellerSecurityTimeline.jsx`
- Test: `backend/services/ato/__tests__/ui-ato-format.test.js` (extend)

**Interfaces:**
- Consumes:
  - `GET /api/ato/security/overview?hours=` → `data.prevention = { actions: { byPolicy, byOutcome, total, truncated }, killChain: { chains, withAccess, funnel, funnelFromAccess, truncated }, modes } | null`, plus `data.preventionMigrationRequired` (Task 11).
  - `GET /status` → `data.prevention` (Task 11).
  - The admin timeline's `actions[]` and `killChain` (Task 11).
  - `atoRequest`, `BAND_CLASS` (`atoApi.js`); `fmtTime` (`atoFormat.js`).
- Produces:
  - `POLICY_LABELS`.
  - `actionRows(prevention) -> [{ policyId, label, mode, would_have, flagged, case_opened, applied }]`, in pack order, with every ATO policy present.
  - `funnelRows(funnel) -> [{ stage, label, count, pct }]`, where `pct` is relative to the first stage, or `0`.
  - `allShadow(prevention) -> boolean`.

- [ ] **Step 1: Write the failing test** — append to `backend/services/ato/__tests__/ui-ato-format.test.js`:

```js
import { actionRows, funnelRows, allShadow, POLICY_LABELS } from '../../../../src/components/ato/atoFormat.js';

describe('ATO-2 UI helpers (Task 12)', () => {
  const prevention = { actions: { byPolicy: { 'TS-ATO-STEP-UP': { would_have: 5, flagged: 0, case_opened: 0, applied: 0, modes: { shadow: 5 } }, 'TS-ATO-LOCK': { would_have: 1, flagged: 0, case_opened: 0, applied: 0, modes: { shadow: 1 } } } }, modes: { 'TS-ATO-STEP-UP': 'shadow', 'TS-ATO-REVOKE-SESSION': 'shadow', 'TS-ATO-PAYOUT-HOLD': 'shadow', 'TS-ATO-LOCK': 'shadow' } };
  it('one row per ATO policy in pack order, zeros where nothing was recorded, mode from the registry', () => {
    expect(actionRows(prevention).map(r => [r.policyId, r.mode, r.would_have, r.applied])).toEqual([['TS-ATO-STEP-UP', 'shadow', 5, 0], ['TS-ATO-REVOKE-SESSION', 'shadow', 0, 0], ['TS-ATO-PAYOUT-HOLD', 'shadow', 0, 0], ['TS-ATO-LOCK', 'shadow', 1, 0]]);
    expect(actionRows(null)).toEqual([]);
    expect(Object.keys(POLICY_LABELS)).toEqual(['TS-ATO-STEP-UP', 'TS-ATO-REVOKE-SESSION', 'TS-ATO-PAYOUT-HOLD', 'TS-ATO-LOCK']);
  });
  it('allShadow is true only when every known mode is shadow', () => {
    expect(allShadow(prevention)).toBe(true);
    expect(allShadow({ ...prevention, modes: { ...prevention.modes, 'TS-ATO-STEP-UP': 'block' } })).toBe(false);
    expect(allShadow({ modes: {} })).toBe(false);
  });
  it('funnel rows in stage order with a percentage of the first stage', () => {
    expect(funnelRows({ ACCESS: 4, PERSISTENCE: 2, CASHOUT_SETUP: 2, CASHOUT: 1 }).map(r => [r.stage, r.count, r.pct])).toEqual([['ACCESS', 4, 100], ['PERSISTENCE', 2, 50], ['CASHOUT_SETUP', 2, 50], ['CASHOUT', 1, 25]]);
    expect(funnelRows({ ACCESS: 0, PERSISTENCE: 0, CASHOUT_SETUP: 3, CASHOUT: 0 }).map(r => r.pct)).toEqual([0, 0, 0, 0]);
    expect(funnelRows(null)).toEqual([]);
  });
});
```

- [ ] **Step 2: Run to verify it fails**

Run: `npx vitest run backend/services/ato/__tests__/ui-ato-format.test.js`
Expected: FAIL. `actionRows` is not exported.

- [ ] **Step 3: Helpers** — append to `src/components/ato/atoFormat.js`:

```js
// ATO-2: the four ATO_PACK policies in pack order (labels only; modes come from the API).
export const POLICY_LABELS = Object.freeze({
  'TS-ATO-STEP-UP': 'Step-up MFA',
  'TS-ATO-REVOKE-SESSION': 'Revoke session',
  'TS-ATO-PAYOUT-HOLD': 'Payout hold (72 h)',
  'TS-ATO-LOCK': 'Account lock (analyst only)'
})
const OUTCOMES = ['would_have', 'flagged', 'case_opened', 'applied']
export function actionRows(prevention) {
  if (!prevention) return []
  return Object.keys(POLICY_LABELS).map(policyId => {
    const p = prevention.actions?.byPolicy?.[policyId] || {}
    return { policyId, label: POLICY_LABELS[policyId], mode: prevention.modes?.[policyId] ?? 'unknown', ...Object.fromEntries(OUTCOMES.map(o => [o, Number(p[o]) || 0])) }
  })
}
export function allShadow(prevention) {
  const modes = Object.values(prevention?.modes || {})
  return modes.length > 0 && modes.every(m => m === 'shadow')
}
const STAGES = [['ACCESS', 'Access'], ['PERSISTENCE', 'Persistence'], ['CASHOUT_SETUP', 'Cash-out setup'], ['CASHOUT', 'Cash-out']]
export function funnelRows(funnel) {
  if (!funnel) return []
  const first = Number(funnel.ACCESS) || 0
  return STAGES.map(([stage, label]) => {
    const count = Number(funnel[stage]) || 0
    return { stage, label, count, pct: first > 0 ? Math.round((count / first) * 100) : 0 }
  })
}
```

- [ ] **Step 4: Cards**

`src/components/ato/ActionsByModeCard.jsx`:

```jsx
// src/components/ato/ActionsByModeCard.jsx — ATO-2 actions by policy and outcome (open aggregates from the cached /overview).
import { useEffect, useState } from 'react'
import { ShieldCheck } from 'lucide-react'
import { atoRequest } from './atoApi'
import { actionRows, allShadow } from './atoFormat'

const WINDOWS = [[24, '24 h'], [72, '3 d'], [168, '7 d'], [720, '30 d']]
const MODE_CLASS = { shadow: 'bg-gray-700/60 text-gray-300', flag: 'bg-sky-500/15 text-sky-300', escalate: 'bg-amber-500/15 text-amber-300', block: 'bg-red-500/15 text-red-300' }

export default function ActionsByModeCard() {
  const [hours, setHours] = useState(24)
  const [data, setData] = useState(null)
  const [error, setError] = useState(null)
  useEffect(() => {
    let live = true
    setData(null)
    atoRequest(`/overview?hours=${hours}`).then(d => { if (live) { setData(d); setError(null) } }).catch(e => { if (live) setError(e.message) })
    return () => { live = false }
  }, [hours])
  const p = data?.prevention
  const rows = actionRows(p)
  return (
    <section className="rounded-xl border border-gray-800 bg-gray-900/60 p-4">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <h2 className="flex items-center gap-2 text-sm font-semibold uppercase tracking-wide text-gray-400"><ShieldCheck className="h-4 w-4" />Actions by mode</h2>
        <div className="flex gap-1">
          {WINDOWS.map(([h, label]) => (
            <button key={h} type="button" onClick={() => setHours(h)} className={`rounded-md px-2 py-1 text-xs ${hours === h ? 'bg-indigo-500/30 text-white' : 'text-gray-400 hover:text-white'}`}>{label}</button>
          ))}
        </div>
      </div>
      {error && <p className="text-xs text-red-300">{error}</p>}
      {data && !p && <p className="text-sm text-amber-300">{data.preventionMigrationRequired ? 'Prevention tables are missing: apply migration 023.' : 'Prevention data is unavailable.'}</p>}
      {p && (
        <>
          {allShadow(p) && <p className="mb-3 rounded-lg bg-gray-800/60 p-2 text-xs text-gray-300">Every ATO policy is in shadow: these are would-have actions. Nothing was stepped up, revoked, held or locked. Promotions go through the policy gates and are the operator's decision.</p>}
          <div className="overflow-x-auto">
            <table className="w-full min-w-[640px] text-left text-xs">
              <thead className="text-gray-500"><tr><th className="py-1">Policy</th><th>Mode</th><th className="text-right">Would-have</th><th className="text-right">Flagged</th><th className="text-right">Case opened</th><th className="text-right">Applied</th></tr></thead>
              <tbody>
                {rows.map(r => (
                  <tr key={r.policyId} className="border-t border-gray-800 text-gray-300">
                    <td className="py-1"><div>{r.label}</div><div className="font-mono text-[10px] text-gray-500">{r.policyId}</div></td>
                    <td><span className={`rounded px-1.5 py-0.5 ${MODE_CLASS[r.mode] || 'text-gray-500'}`}>{r.mode}</span></td>
                    <td className="text-right tabular-nums">{r.would_have}</td><td className="text-right tabular-nums">{r.flagged}</td>
                    <td className="text-right tabular-nums">{r.case_opened}</td><td className="text-right tabular-nums">{r.applied}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="mt-2 text-xs text-gray-500">The account lock is never automatic: at escalate or block it opens a priority analyst case. Payout holds expire after 72 h unless a case extends them.{p.actions?.truncated ? ' Window truncated at 20,000 actions.' : ''}</p>
        </>
      )}
    </section>
  )
}
```

`src/components/ato/KillChainFunnelCard.jsx`:

```jsx
// src/components/ato/KillChainFunnelCard.jsx — kill chains active in the window, by stage (open aggregates, no ids).
import { useEffect, useState } from 'react'
import { Workflow } from 'lucide-react'
import { atoRequest } from './atoApi'
import { funnelRows } from './atoFormat'

const Bars = ({ rows, tone }) => (
  <div className="space-y-1.5">
    {rows.map(r => (
      <div key={r.stage} className="flex items-center gap-2 text-xs">
        <div className="w-28 shrink-0 text-gray-400">{r.label}</div>
        <div className="h-3 flex-1 rounded bg-gray-800"><div className={`h-3 rounded ${tone}`} style={{ width: `${Math.max(r.count ? 3 : 0, r.pct)}%` }} /></div>
        <div className="w-16 shrink-0 text-right tabular-nums text-gray-300">{r.count}</div>
      </div>
    ))}
  </div>
)

export default function KillChainFunnelCard() {
  const [data, setData] = useState(null)
  const [error, setError] = useState(null)
  useEffect(() => {
    let live = true
    atoRequest('/overview?hours=168').then(d => { if (live) setData(d) }).catch(e => { if (live) setError(e.message) })
    return () => { live = false }
  }, [])
  const kc = data?.prevention?.killChain
  return (
    <section className="rounded-xl border border-gray-800 bg-gray-900/60 p-4">
      <h2 className="mb-3 flex items-center gap-2 text-sm font-semibold uppercase tracking-wide text-gray-400"><Workflow className="h-4 w-4" />Kill chain (last 7 days)</h2>
      {error && <p className="text-xs text-red-300">{error}</p>}
      {data && !kc && <p className="text-sm text-gray-500">No kill-chain data (prevention off or migration 023 missing).</p>}
      {kc && (
        <div className="grid gap-6 md:grid-cols-2">
          <div>
            <p className="mb-2 text-xs text-gray-500">Chains that started with risky access ({kc.withAccess})</p>
            <Bars rows={funnelRows(kc.funnelFromAccess)} tone="bg-red-500/60" />
          </div>
          <div>
            <p className="mb-2 text-xs text-gray-500">All active chains by stage reached ({kc.chains})</p>
            <Bars rows={funnelRows(kc.funnel).map(r => ({ ...r, pct: kc.chains ? Math.round((r.count / kc.chains) * 100) : 0 }))} tone="bg-amber-500/50" />
          </div>
        </div>
      )}
      <p className="mt-3 text-xs text-gray-500">Stages: access (risky login or in-session device/IP switch) → persistence (email, phone or MFA change) → cash-out setup (bank change) → cash-out (payout request), in a 7-day window. A chain without risky access is never scored high.</p>
    </section>
  )
}
```

- [ ] **Step 5: Page and status card**
- `src/pages/ato/AtoOverview.jsx`: import both cards. Render them after `<ScoreOverviewCard />`, in a `<div className="grid gap-6 xl:grid-cols-2">` wrapping `<ActionsByModeCard />` and `<KillChainFunnelCard />`. Replace the subtitle sentence with: `Every simulated login and sensitive action is scored deterministically and tracked in a per-seller kill chain. ATO action policies start in shadow: actions are recorded as would-have until promoted. Ground truth is never shown here.`
- `src/components/ato/IngestionStatusCard.jsx`:
  - After the scheduler line, add:

```jsx
      {status?.prevention && <p className="mt-1 text-xs text-gray-500">Prevention: {status.prevention.enabled ? `on (${String(status.prevention.posture ?? 'registry')}) · ${status.prevention.wouldHave ?? 0} would-have · ${status.prevention.applied ?? 0} applied · reviews ${status.prevention.reviews?.done ?? 0} done / ${status.prevention.reviews?.skipped ?? 0} skipped` : `off (${String(status.prevention.reason)})`}</p>}
```

  - Replace the last paragraph (`ATO-1 records scores only…`) with `<p className="mt-2 text-xs text-gray-500">ATO action policies start in shadow (would-have records only); only the operator promotes them.</p>`.

- [ ] **Step 6: Timeline** — `src/pages/ato/SellerSecurityTimeline.jsx`:
- Import: add `ShieldCheck, Workflow` to the lucide import and `POLICY_LABELS` to the atoFormat import.
- Directly after the Score history `Section`, add:

```jsx
          {data.killChain && (
            <Section icon={Workflow} title={`Kill chain (stage ${data.killChain.stage}, score ${data.killChain.score})`}>
              <div className="flex flex-wrap gap-2 text-xs">
                {data.killChain.hits.map((h, i) => <span key={`${h.stage}-${h.ts}-${i}`} className="rounded bg-gray-800 px-2 py-1 text-gray-300">{h.stage} · {fmtTime(h.ts)}</span>)}
              </div>
              <p className="mt-2 text-xs text-gray-500">Reasons: {data.killChain.reasons.join(', ') || '—'}</p>
            </Section>
          )}
          <Section icon={ShieldCheck} title={`Prevention actions (${(data.actions || []).length}, last 30 days)`}>
            {(data.actions || []).length === 0 ? <p className="text-sm text-gray-500">No actions recorded.</p> : (
              <div className="max-h-80 overflow-auto">
                <table className="w-full min-w-[820px] text-left text-xs">
                  <thead className="text-gray-500"><tr><th className="py-1">At</th><th>Policy</th><th>Mode</th><th>Outcome</th><th>Event</th><th className="text-right">Score</th><th>Band</th><th>Stage</th><th>Agent</th><th>Reasons</th></tr></thead>
                  <tbody>
                    {data.actions.map(a => (
                      <tr key={a.actionId} className="border-t border-gray-800 align-top text-gray-300">
                        <td className="whitespace-nowrap py-1">{fmtTime(a.ts)}</td><td>{POLICY_LABELS[a.policyId] ?? a.policyId}</td><td>{a.mode}</td><td>{a.outcome}</td>
                        <td className="font-mono">{a.eventType}</td><td className="text-right tabular-nums">{a.score ?? '—'}</td><td><Band band={a.effectiveBand} /></td><td>{a.killChainStage}</td>
                        <td>{a.agentReview ? (a.agentReview.verdict ?? `skipped: ${a.agentReview.reason}`) : '—'}</td>
                        <td className="max-w-xs text-gray-400">{a.reasonCodes.slice(0, 5).join(', ')}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Section>
```

- [ ] **Step 7: Run**

Run: `npx vitest run backend/services/ato/__tests__/ui-ato-format.test.js && npx vite build`
Expected: PASS; the build succeeds.

- [ ] **Step 8: Commit**

```bash
git add src/components/ato/ActionsByModeCard.jsx src/components/ato/KillChainFunnelCard.jsx src/components/ato/atoFormat.js src/components/ato/IngestionStatusCard.jsx src/pages/ato/AtoOverview.jsx src/pages/ato/SellerSecurityTimeline.jsx backend/services/ato/__tests__/ui-ato-format.test.js
git commit -m "feat(ato): Overview actions by mode and kill-chain funnel; prevention status; timeline actions and kill chain

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---
### Task 13: Enforced-posture prevention evaluation ($0, in-process, private registry copy) — stop-before-cash-out, friction, oracle precision

**Files:**
- Create: `backend/evaluation/ato/prevention-eval.js`, `backend/evaluation/ato/prevention-eval-cli.js`
- Modify: `package.json` (script `ato:evaluate-prevention`)
- Test: `backend/evaluation/ato/__tests__/prevention-eval.test.js` (create)

**Interfaces:**
- Consumes: `replayPlan`, `REPLAY_BANDS` (Task 3); `planFor`, `ACCOUNT_TAKEOVER_TYPES` (Task 3); `ATO_WEIGHTS` (`scoring.js`, the active file); `PolicyRegistry` (core); `ATO_PACK` (Task 5); `createAtoPrevention` (Task 8, which exposes `prevention.stepUp`); `createStepUpResponder` (Task 6).
- Produces:
  - `POSTURES = ['as_configured','enforced']`.
  - `privateRegistry({ posture }) -> PolicyRegistry`. In-memory store, ATO_PACK only: `shadow`, or `block` for every policy when enforced. It never reads or writes `safety_policies`.
  - `evaluatePrevention({ seed, posture, weights, bands, sellers, minutes, historyDays }) -> report`.
  - `summarizePrevention({ plan, db, posture }) -> report`, where report = `{ seed, posture, events, benignLogins, actions: { byPolicy: { [policyId]: { [outcome]: n } } }, friction: { stepUpsPer1000BenignLogins, benignStepUps, benignStepUpFailures, benignRevokes, benignHolds, benignHeldUsd, falseLockCases }, attacks: { byType: { [type]: { labels, withCashout, stoppedBeforeCashout, firstStopStages: { [stage]: n } } }, heldUsd, attackPayoutUsd }, oraclePrecision: { [policyId]: { actions, onAttack, precision } } }`.
  - CLI `runPreventionEvalCli({ argv, log })`.

- [ ] **Step 1: Write the failing tests** — `backend/evaluation/ato/__tests__/prevention-eval.test.js`:

```js
// Enforced-posture evaluation (R5; plan ATO-2 rulings 9, 17): a private registry copy in memory, the simulator responder
// answering challenges, a private in-memory db; no policy row, live table, Kafka or LLM is touched. Free.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { evaluatePrevention, privateRegistry, POSTURES } from '../prevention-eval.js';

const SMALL = { sellers: 8, minutes: 30, historyDays: 6 };

describe('privateRegistry', () => {
  it('holds only the ATO pack, shadow or (enforced) block, in memory', async () => {
    const shadow = await privateRegistry({ posture: 'as_configured' });
    const enforced = await privateRegistry({ posture: 'enforced' });
    expect(shadow.list().map(p => [p.policyId, p.mode])).toEqual([['TS-ATO-STEP-UP', 'shadow'], ['TS-ATO-REVOKE-SESSION', 'shadow'], ['TS-ATO-PAYOUT-HOLD', 'shadow'], ['TS-ATO-LOCK', 'shadow']]);
    expect(enforced.list().every(p => p.mode === 'block')).toBe(true);
    expect(POSTURES).toEqual(['as_configured', 'enforced']);
  });
  it('the module never reaches the database factory, Kafka or an LLM client', () => {
    const src = readFileSync(new URL('../prevention-eval.js', import.meta.url), 'utf8') + readFileSync(new URL('../prevention-eval-cli.js', import.meta.url), 'utf8');
    expect(src).not.toMatch(/database-factory|database\.js|streaming-factory|llm-client|openai/);
  });
});

describe('evaluatePrevention', () => {
  it('as configured (shadow): only would-have records; nothing applied, held, challenged or opened', async () => {
    const r = await evaluatePrevention({ seed: 7, posture: 'as_configured', ...SMALL });
    const outcomes = Object.values(r.actions.byPolicy).flatMap(p => Object.keys(p));
    expect(outcomes.every(o => o === 'would_have')).toBe(true);
    expect(r.friction).toMatchObject({ benignStepUps: 0, benignRevokes: 0, benignHolds: 0, falseLockCases: 0 });
    expect(r.attacks.heldUsd).toBe(0);
  });
  it('enforced: actions apply, every challenge is answered, the lock is never applied, and the report is deterministic', async () => {
    const a = await evaluatePrevention({ seed: 7, posture: 'enforced', ...SMALL });
    const b = await evaluatePrevention({ seed: 7, posture: 'enforced', ...SMALL });
    expect(b).toEqual(a);
    const applied = Object.values(a.actions.byPolicy).reduce((t, p) => t + (p.applied || 0), 0);
    expect(applied).toBeGreaterThan(0);
    expect(a.actions.byPolicy['TS-ATO-LOCK']?.applied ?? 0).toBe(0);
    expect(a.challenges.ISSUED ?? 0).toBe(0);   // the responder answered every issued challenge
    for (const t of Object.values(a.attacks.byType)) expect(t.stoppedBeforeCashout).toBeLessThanOrEqual(t.withCashout);
    for (const [, v] of Object.entries(a.oraclePrecision)) expect(v.precision === null || (v.precision >= 0 && v.precision <= 1)).toBe(true);
    expect(JSON.stringify(a)).not.toMatch(/SLR-CAL-|SES-CAL-|AEV-CAL-/);   // counts and rates only
  });
});
```

- [ ] **Step 2: Run to verify it fails**

Run: `npx vitest run backend/evaluation/ato/__tests__/prevention-eval.test.js`
Expected: FAIL. `Cannot find module '../prevention-eval.js'`.

- [ ] **Step 3: Implement** — `backend/evaluation/ato/prevention-eval.js`:

```js
// backend/evaluation/ato/prevention-eval.js
/**
 * Enforced-posture prevention evaluation (R5; plan ATO-2 rulings 9, 17). Free and offline: a seeded plan is replayed
 * through the real ingestion + prevention on a private in-memory db, with a PRIVATE in-memory policy registry holding
 * only the ATO pack (shadow as configured, or block for every policy when enforced). The simulator step-up responder
 * answers every issued challenge (it reads the plan's labels; this tree may). The agent review is off (no LLM): grey
 * events decide on the score. Nothing reads or writes safety_policies, a live table, Kafka or an LLM. Reports carry
 * counts and rates only. Oracle precision uses simulator ground truth: it is reported here only and never feeds gates.
 * The plan was generated without defences, so attacker events after a stop still arrive; they count as prevented.
 */
import { PolicyRegistry } from '../../agents/core/safety/policy-registry.js';
import { ATO_PACK } from '../../services/ato/policies/ato-pack.js';
import { createAtoPrevention } from '../../services/ato/prevention.js';
import { createStepUpResponder } from '../../services/ato/simulator/step-up-responder.js';
import { ATO_WEIGHTS } from '../../services/ato/scoring.js';
import { replayPlan, REPLAY_BANDS } from './replay.js';
import { planFor, DATASET_DEFAULTS } from './datasets.js';

export const POSTURES = Object.freeze(['as_configured', 'enforced']);
const rows = (db, t) => [...(db.tables.get(t)?.values() || [])].map(r => r.data);
const round = (x, d = 4) => (x === null ? null : Math.round(x * 10 ** d) / 10 ** d);

export async function privateRegistry({ posture }) {
  const saved = new Map();
  const store = {
    loadAll: async () => [...saved.values()].map(p => structuredClone(p)),
    load: async (id) => (saved.has(id) ? structuredClone(saved.get(id)) : null),
    save: async (p) => { saved.set(p.policyId, structuredClone(p)); }
  };
  const registry = new PolicyRegistry({ store, audit: null });
  await registry.init();
  for (const def of ATO_PACK.policies) await registry.register({ ...def, mode: posture === 'enforced' ? 'block' : 'shadow' });
  return registry;
}

export function summarizePrevention({ plan, db, posture }) {
  const labelOf = new Map();
  for (const l of plan.labels) for (const id of l.eventIds) labelOf.set(id, l);
  const events = new Map(plan.events.map(e => [e.eventId, e]));
  const actions = rows(db, 'ato_actions');
  const holds = rows(db, 'ato_payout_holds');
  const challenges = rows(db, 'step_up_challenges');
  const cases = rows(db, 'cases');
  const attackedSellers = new Set(plan.labels.map(l => l.sellerId));
  const benign = (eventId) => !labelOf.has(eventId);
  const byPolicy = {};
  for (const a of actions) { const p = (byPolicy[a.policyId] ||= {}); p[a.outcome] = (p[a.outcome] || 0) + 1; }
  const benignLogins = plan.events.filter(e => e.type === 'LOGIN_SUCCESS' && benign(e.eventId)).length;
  const appliedOn = (action, pred) => actions.filter(a => a.action === action && a.outcome === 'applied' && pred(a.eventId));
  const benignStepUps = appliedOn('STEP_UP', benign).length;
  const benignHoldRows = holds.filter(h => benign(h.eventId));
  const friction = {
    stepUpsPer1000BenignLogins: benignLogins ? round((benignStepUps / benignLogins) * 1000, 2) : null,
    benignStepUps,
    benignStepUpFailures: challenges.filter(c => c.status === 'FAILED' && benign(c.eventId)).length,
    benignRevokes: appliedOn('REVOKE_SESSION', benign).length,
    benignHolds: benignHoldRows.length,
    benignHeldUsd: benignHoldRows.reduce((t, h) => t + (h.amount || 0), 0),
    falseLockCases: cases.filter(c => c.recommendedAction === 'LOCK' && !attackedSellers.has(c.sellerId)).length
  };
  const byType = {};
  let heldUsd = 0;
  let attackPayoutUsd = 0;
  for (const l of plan.labels) {
    const t = (byType[l.attackType] ||= { labels: 0, withCashout: 0, stoppedBeforeCashout: 0, firstStopStages: {} });
    t.labels++;
    const mine = new Set(l.eventIds);
    const payouts = l.eventIds.map(id => events.get(id)).filter(e => e?.type === 'PAYOUT_REQUESTED');
    attackPayoutUsd += payouts.reduce((s, e) => s + (e.amount || 0), 0);
    heldUsd += holds.filter(h => mine.has(h.eventId)).reduce((s, h) => s + (h.amount || 0), 0);
    const stops = [
      ...actions.filter(a => mine.has(a.eventId) && a.outcome === 'applied' && (a.action === 'REVOKE_SESSION' || a.action === 'PAYOUT_HOLD')).map(a => ({ ts: a.ts, stage: a.killChainStage })),
      ...challenges.filter(c => mine.has(c.eventId) && c.status === 'FAILED').map(c => ({ ts: c.issuedAt, stage: actions.find(a => a.challengeId === c.challengeId)?.killChainStage ?? 'NONE' }))
    ].sort((a, b) => a.ts.localeCompare(b.ts));
    if (stops.length) t.firstStopStages[stops[0].stage] = (t.firstStopStages[stops[0].stage] || 0) + 1;
    if (payouts.length) {
      t.withCashout++;
      const cashoutTs = payouts.map(e => e.ts).sort()[0];
      if (stops.some(s => s.ts <= cashoutTs)) t.stoppedBeforeCashout++;
    }
  }
  const oraclePrecision = {};
  for (const a of actions) {
    if (posture === 'enforced' ? !['applied', 'case_opened'].includes(a.outcome) : a.outcome !== 'would_have') continue;
    const o = (oraclePrecision[a.policyId] ||= { actions: 0, onAttack: 0, precision: null });
    o.actions++;
    if (labelOf.has(a.eventId)) o.onAttack++;
  }
  for (const o of Object.values(oraclePrecision)) o.precision = o.actions ? round(o.onAttack / o.actions) : null;
  const challengeStatus = {};
  for (const c of challenges) challengeStatus[c.status] = (challengeStatus[c.status] || 0) + 1;
  return { seed: plan.seed, posture, events: plan.events.length, benignLogins, actions: { byPolicy }, challenges: challengeStatus, friction, attacks: { byType, heldUsd, attackPayoutUsd }, oraclePrecision };
}

export async function evaluatePrevention({ seed, posture = 'enforced', weights = ATO_WEIGHTS, bands = REPLAY_BANDS, sellers = DATASET_DEFAULTS.sellers, minutes = DATASET_DEFAULTS.minutes, historyDays = DATASET_DEFAULTS.historyDays }) {
  if (!POSTURES.includes(posture)) throw new Error(`posture must be one of ${POSTURES.join(', ')}`);
  const plan = planFor(seed, { sellers, minutes, historyDays });
  const registry = await privateRegistry({ posture });
  const responder = createStepUpResponder({ labels: plan.labels, seed });
  const clock = () => Date.parse(plan.windows.anchor);
  const { db } = await replayPlan({
    plan, weights, bands,
    beforeIngest: async ({ getDb, ingestion }) => {
      const prevention = createAtoPrevention({
        getDb, getRegistry: () => registry, getAudit: () => null, clock, log: () => {},
        onChallengeIssued: async (challenge) => {
          const { outcome, delayMs } = responder.respond(challenge);
          await prevention.stepUp.resolve(challenge.challengeId, outcome, new Date(Date.parse(challenge.issuedAt) + delayMs).toISOString());
        }
      });
      ingestion.setPrevention(prevention);
    }
  });
  return summarizePrevention({ plan, db, posture });
}
```

`backend/evaluation/ato/prevention-eval-cli.js`:

```js
// backend/evaluation/ato/prevention-eval-cli.js
/**
 * npm run ato:evaluate-prevention -- [--seeds 201,202,203,204,205,206] [--posture both|enforced|as_configured] [--sellers 30]
 * Free and offline (in-process replay; private in-memory registry and db; no Kafka, no LLM). Prints, per posture and over
 * all seeds: attacks stopped before cash-out by type, first-stop stages, dollars held, legitimate friction and the
 * simulator "oracle precision" per policy (evaluation-only; it never feeds the promotion gates).
 */
import path from 'path';
import { fileURLToPath } from 'url';
import { parseFlags } from '../safety/classifier/cli-args.js';
import { evaluatePrevention, POSTURES } from './prevention-eval.js';

const FLAGS = Object.freeze({ seeds: 'value', posture: 'value', sellers: 'value' });
export const USAGE = 'Usage: npm run ato:evaluate-prevention -- [--seeds 201,...] [--posture both|enforced|as_configured] [--sellers 30]\n  Free and offline. Prints stop-before-cash-out by attack type, friction and oracle precision.';

function merge(reports) {
  const out = { seeds: reports.map(r => r.seed), benignLogins: 0, friction: { benignStepUps: 0, benignStepUpFailures: 0, benignRevokes: 0, benignHolds: 0, benignHeldUsd: 0, falseLockCases: 0 }, byType: {}, heldUsd: 0, attackPayoutUsd: 0, oracle: {} };
  for (const r of reports) {
    out.benignLogins += r.benignLogins;
    for (const k of Object.keys(out.friction)) out.friction[k] += r.friction[k];
    out.heldUsd += r.attacks.heldUsd;
    out.attackPayoutUsd += r.attacks.attackPayoutUsd;
    for (const [t, v] of Object.entries(r.attacks.byType)) {
      const m = (out.byType[t] ||= { labels: 0, withCashout: 0, stoppedBeforeCashout: 0, firstStopStages: {} });
      m.labels += v.labels; m.withCashout += v.withCashout; m.stoppedBeforeCashout += v.stoppedBeforeCashout;
      for (const [s, n] of Object.entries(v.firstStopStages)) m.firstStopStages[s] = (m.firstStopStages[s] || 0) + n;
    }
    for (const [p, v] of Object.entries(r.oraclePrecision)) { const o = (out.oracle[p] ||= { actions: 0, onAttack: 0 }); o.actions += v.actions; o.onAttack += v.onAttack; }
  }
  out.friction.stepUpsPer1000BenignLogins = out.benignLogins ? Math.round((out.friction.benignStepUps / out.benignLogins) * 100000) / 100 : null;
  return out;
}

export async function runPreventionEvalCli({ argv = process.argv, log = console.log } = {}) {
  const parsed = parseFlags(argv.slice(2), FLAGS);
  if (parsed.help) { log(USAGE); return 0; }
  const v = parsed.values;
  const seeds = (v.seeds ?? '201,202,203,204,205,206').split(',').map(s => s.trim());
  if (seeds.some(s => !/^\d{1,9}$/.test(s))) throw new Error('--seeds must be comma-separated integers');
  const postures = v.posture === undefined || v.posture === 'both' ? [...POSTURES] : [v.posture];
  if (postures.some(p => !POSTURES.includes(p))) throw new Error('--posture must be both, enforced or as_configured');
  const sellers = v.sellers === undefined ? 30 : Number(v.sellers);
  if (!Number.isInteger(sellers) || sellers < 8 || sellers > 100) throw new Error('--sellers must be an integer 8-100');
  for (const posture of postures) {
    const reports = [];
    for (const seed of seeds.map(Number)) reports.push(await evaluatePrevention({ seed, posture, sellers }));
    const m = merge(reports);
    log(`ato:evaluate-prevention posture=${posture} seeds=${m.seeds.join(',')} (agent review off, $0)`);
    for (const [t, x] of Object.entries(m.byType)) log(`  ${t}: ${x.labels} labels; stopped before cash-out ${x.stoppedBeforeCashout}/${x.withCashout}; first stop at ${JSON.stringify(x.firstStopStages)}`);
    log(`  held $${m.heldUsd} of $${m.attackPayoutUsd} attack payouts`);
    log(`  friction: ${JSON.stringify(m.friction)} over ${m.benignLogins} benign logins`);
    log(`  oracle precision (simulator ground truth, never a gate input): ${JSON.stringify(Object.fromEntries(Object.entries(m.oracle).map(([p, o]) => [p, o.actions ? Math.round((o.onAttack / o.actions) * 1000) / 1000 : null])))}`);
  }
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runPreventionEvalCli().then((code) => process.exit(code)).catch((err) => { console.error(`ato:evaluate-prevention: ${err.message}`); process.exit(1); });
}
```

`package.json` scripts: add `"ato:evaluate-prevention": "node backend/evaluation/ato/prevention-eval-cli.js",`.

- [ ] **Step 4: Run the tests and one free CLI run**

```bash
npx vitest run backend/evaluation/ato
npm run ato:evaluate-prevention -- --help
npm run ato:evaluate-prevention -- --seeds 201,202 --posture both
```

Expected: tests PASS. The CLI prints both postures. Report its lines verbatim; 14b runs the default six seeds.

- [ ] **Step 5: Commit**

```bash
git add backend/evaluation/ato/prevention-eval.js backend/evaluation/ato/prevention-eval-cli.js backend/evaluation/ato/__tests__/prevention-eval.test.js package.json
git commit -m "feat(ato): enforced-posture prevention evaluation (private registry copy, simulator responder, stop-before-cash-out, friction, oracle precision)

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---
### Task 14a (subagent): Live integration test, shared integration helpers, docs, unit verification

**Files:**
- Create: `backend/services/ato/__tests__/helpers/stack.js`, `backend/services/ato/__tests__/ato-2.integration.js`
- Modify: `backend/services/ato/__tests__/ato-1.integration.js` (use the shared helpers; no assertion changes), `CLAUDE.md`

**Interfaces:**
- Consumes: everything above. Also `PolicyRegistry` (core) with a read-only store; `GroundTruthStore` (the test may read labels; tests are outside the wall); `getATODetectionAgent` (paid case only); `SafetyBudget`, `SafetyRateLimiter`.
- Produces:
  - `snapshotSafety(db) -> { policies, modes, manifests, controls }`, where `policies` is the full rows as stable JSON.
  - `countTables(db, tables)`.
  - `waitForConsumerReady(ingestion, group, ms)`.
  - The ATO-2 integration file, run by the controller in 14b. The ATO-2 docs section, with the real numbers left out (14b adds them).

- [ ] **Step 1: Shared helpers** — `backend/services/ato/__tests__/helpers/stack.js`:

```js
// Shared by the ATO integration suites (F5: one copy). Production stack only; read-only snapshots.
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const stable = (v) => JSON.stringify(v, (_k, x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.keys(x).sort().map(k => [k, x[k]])) : x));

export async function snapshotSafety(db) {
  const policies = (await db.getAll('safety_policies', 1000, 0)).map(r => r.data).sort((a, b) => a.policyId.localeCompare(b.policyId));
  return {
    policies: Object.fromEntries(policies.map(p => [p.policyId, stable(p)])),
    modes: JSON.stringify(policies.map(p => [p.policyId, p.mode])),
    manifests: JSON.stringify((await db.getAll('capability_manifests', 500, 0)).map(r => [r.agent_id, r.data.mode]).sort()),
    controls: JSON.stringify((await db.getById('safety_controls', 'control_id', 'global'))?.data ?? null)
  };
}

export async function countTables(db, tables) {
  return Object.fromEntries(await Promise.all(tables.map(async t => [t, await db.count(t)])));
}

/** A new consumer group starts at "latest": wait until it is Stable before producing (scanners-b2b pattern). */
export async function waitForConsumerReady(ingestion, group, ms = 45000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const consumer = ingestion.group?._kafkaConsumer;
    if (consumer) {
      try {
        const g = await consumer.describeGroup();
        if (g?.state === 'Stable' && g.members?.length > 0) { await sleep(2000); return; }
      } catch { /* group still forming */ }
    }
    await sleep(500);
  }
  throw new Error(`Kafka consumer group ${group} did not become Stable within ${ms} ms`);
}
```

In `ato-1.integration.js`:
- Replace its local `waitForConsumerReady` with `await waitForConsumerReady(ing, GROUP);` (import from `./helpers/stack.js`).
- Keep its own `snapshot()`/`counts()` signatures, but implement them via `snapshotSafety`/`countTables`: `snapshot` returns `{ modes, manifests, controls }` from `snapshotSafety`.
- No assertion changes.

- [ ] **Step 2: The integration test** — `backend/services/ato/__tests__/ato-2.integration.js`:

```js
// backend/services/ato/__tests__/ato-2.integration.js
/**
 * ATO-2 on the production stack: Postgres with migrations 022 + 023, real Kafka, the gateway STOPPED (own consumer
 * group). The ATO_PACK rows must already exist (the gateway registers them at boot; 14b boots it once first). The policy
 * registry is loaded through a READ-ONLY store: this suite never writes a policy row. Free unless ATO_IT_REVIEW=1, which
 * adds real grey-zone agent reviews under a private $0.10 budget (at most 3 reviews). One simulator run (8 free sellers,
 * 6 days of history, all five campaigns) is deleted by runId at the end, prevention tables included.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomBytes } from 'crypto';
import { initializeDb, getDbOps, getDbBackendType } from '../../../shared/common/database-factory.js';
import { getStreamingBackend, getStreamingBackendType } from '../../../streaming/streaming-factory.js';
import { getEventBus } from '../../../gateway/websocket/event-bus.js';
import { PolicyRegistry, createDbPolicyStore } from '../../../agents/core/safety/policy-registry.js';
import { SafetyBudget } from '../../../agents/core/safety/budget.js';
import { SafetyRateLimiter } from '../../../agents/core/safety/llm-rate-limiter.js';
import { EventStore } from '../../../agents/core/account-security/events.js';
import { ATO_TABLES, PREVENTION_TABLES } from '../tables.js';
import { createAtoIngestion } from '../ingestion.js';
import { createAtoPrevention } from '../prevention.js';
import { GreyZoneReviewer, REVIEW_DEFAULTS } from '../review.js';
import { ATO_WEIGHTS } from '../scoring.js';
import { ATO_POLICY_IDS } from '../policies/ato-pack.js';
import { ACCOUNT_FIELD, AUTH_TOPIC } from '../constants.js';
import { planRun } from '../simulator/plan.js';
import { selectSellers, writeRun } from '../simulator/runner.js';
import { cleanupRun, countRunRows } from '../simulator/cleanup.js';
import { GroundTruthStore } from '../simulator/ground-truth-store.js';
import { snapshotSafety, countTables, waitForConsumerReady } from './helpers/stack.js';

const tag = randomBytes(3).toString('hex');
const SEED = parseInt(tag, 16);
const RUN_ID = `SIM-IT2-${tag}`;
const GROUP = `ato-ingestion-it2-${tag}`;
const PAID = process.env.ATO_IT_REVIEW === '1';
const OTHER_TABLES = ['sellers', 'ato_events', 'profile_updates', 'risk_events', 'seller_risk_profiles', 'cases', 'payouts', 'safety_labels'];
const PII = /@example\.test|btok_|\b(?:100\.64|100\.96|198\.1[89]|203\.0\.113)\.\d+\.\d+\b|Mozilla|python-requests|curl\//;
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const db = () => getDbOps();
let streaming, ing, prevention, reviewer, plan, ingested, unsubscribe, before, countsBefore, labels;
const leaked = [];
const readOnly = () => { const live = createDbPolicyStore(getDbOps); return { loadAll: live.loadAll, load: live.load, save: async () => { throw new Error('read-only policy store (ATO-2 integration never writes policies)'); } }; };

beforeAll(async () => {
  await initializeDb();
  if (getDbBackendType() !== 'postgres') throw new Error('ato-2.integration requires DB_BACKEND=postgres');
  for (const t of [...Object.keys(ATO_TABLES), ...Object.keys(PREVENTION_TABLES)]) await db().count(t);   // throws if 022/023 missing
  before = await snapshotSafety(db());
  countsBefore = await countTables(db(), OTHER_TABLES);
  const registry = new PolicyRegistry({ store: readOnly() });
  await registry.init();
  for (const id of Object.values(ATO_POLICY_IDS)) if (registry.get(id)?.mode !== 'shadow') throw new Error(`${id} must exist in shadow: boot the gateway once after Task 5 (it registers ATO_PACK), then stop it`);
  streaming = await getStreamingBackend();
  if (getStreamingBackendType() !== 'kafka') throw new Error('ato-2.integration requires STREAMING_BACKEND=kafka with Kafka reachable');
  unsubscribe = getEventBus().subscribe('*', (event) => { if (event.type === 'auth:events' || JSON.stringify(event.data ?? '').includes(RUN_ID)) leaked.push(event.type); });
  if (PAID) {
    const { getATODetectionAgent } = await import('../../../agents/specialized/ato-detection-agent.js');
    reviewer = new GreyZoneReviewer({
      getAgent: () => getATODetectionAgent(),
      budget: new SafetyBudget({ dailyCapUsd: 0.10, redisProvider: () => null, keyPrefix: `safety:spend:ato-it-${tag}`, defaultCapUsd: 0.10 }),
      limiter: new SafetyRateLimiter({ perMinute: 6 }), config: { ...REVIEW_DEFAULTS, maxPerHour: 3 }, log: (m) => console.warn(m)
    });
  }
  ing = createAtoIngestion({ getDb: getDbOps, groupId: GROUP, log: (m) => console.warn(m) });
  prevention = createAtoPrevention({ getDb: getDbOps, getRegistry: () => registry, getAudit: () => null, reviewer: reviewer ?? null, log: (m) => console.warn(m) });
  ing.setPrevention(prevention);
  await ing.start({ streaming });
  await waitForConsumerReady(ing, GROUP);
  const sellers = await selectSellers({ getDb: getDbOps, count: 8, seed: SEED });
  plan = planRun({ runId: RUN_ID, seed: SEED, sellers, anchorMs: Math.floor(Date.now() / 60000) * 60000, minutes: 30, historyDays: 6 });
  await writeRun({ plan, getDb: getDbOps, produce: (t, k, v) => streaming.produce(t, k, v) });
  const events = new EventStore({ getDb: getDbOps, accountField: ACCOUNT_FIELD });
  const end = Date.now() + 240000;
  do {
    ingested = await events.listByRun(RUN_ID, plan.events.length + 10);
    if (ingested.length >= plan.events.length) break;
    await sleep(1000);
  } while (Date.now() < end);
  if (PAID) { const t = Date.now() + 180000; while (Date.now() < t && (reviewer.status().inFlight || reviewer.status().queued)) await sleep(1000); }
  await sleep(2000);   // let deferred decisions settle
  labels = await new GroundTruthStore({ getDb: getDbOps }).listByRun(RUN_ID);
}, 600000);

afterAll(async () => {
  const warn = (what) => (err) => console.warn(`[ato-2 cleanup] ${what} failed:`, String(err?.code || err?.message || err).slice(0, 200));
  try { unsubscribe?.(); } catch (err) { warn('unsubscribe')(err); }
  try { await ing?.stop(); await prevention?.stop({ timeoutMs: 5000 }); } catch (err) { warn('stop')(err); }
  try {
    const consumer = ing?.group?._kafkaConsumer;
    if (consumer) await consumer.disconnect();
    if (streaming?.admin?.deleteGroups) await streaming.admin.deleteGroups([`${GROUP}-${AUTH_TOPIC.replace(/\./g, '-')}`]);
  } catch (err) { warn('kafka consumer group')(err); }
  try {
    const left = await countRunRows({ getDb: getDbOps, runId: RUN_ID });
    if (Object.values(left).some(n => n > 0)) { await cleanupRun({ getDb: getDbOps, runId: RUN_ID }); console.warn(`[ato-2 cleanup] safety-net cleanup of ${RUN_ID}`); }
  } catch (err) { warn('run cleanup')(err); }
});

const runActions = async () => (await db().query('ato_actions', "data->>'runId' = ?", [RUN_ID], 10000)).map(r => r.data).filter(a => a.runId === RUN_ID);

describe('ATO-2 on the real stack (all policies shadow)', () => {
  it('every event was ingested once and scored with the active weights', () => {
    expect(ingested.length).toBe(plan.events.length);
    for (const e of ingested.filter(x => x.score)) expect(e.score.weightsVersion).toBe(ATO_WEIGHTS.version);
  });

  it('prevention recorded would-have actions only, each with policy version, score, weights, stage and reason codes, no PII', async () => {
    const actions = await runActions();
    console.log(`[ato-2] ${RUN_ID}: ${actions.length} would-have actions ${JSON.stringify(actions.reduce((m, a) => ({ ...m, [a.policyId]: (m[a.policyId] || 0) + 1 }), {}))}; prevention ${JSON.stringify(prevention.status())}`);
    expect(actions.length).toBeGreaterThan(0);
    for (const a of actions) {
      expect(a).toMatchObject({ mode: 'shadow', outcome: 'would_have', policyVersion: expect.any(Number), weightsVersion: ATO_WEIGHTS.version, runId: RUN_ID, simulated: true, caseId: null, holdId: null, challengeId: null });
      expect(Object.values(ATO_POLICY_IDS)).toContain(a.policyId);
      expect(typeof a.score).toBe('number');
      expect(Array.isArray(a.reasonCodes) && a.reasonCodes.length > 0).toBe(true);
    }
    expect(JSON.stringify(actions)).not.toMatch(PII);
    expect(JSON.stringify(actions)).not.toMatch(/phishing|sim_swap|session_hijack|mfa_fatigue|credential_stuffing|CMP-|GT-/);
  });

  it('kill chains advanced; an attacked seller reached cash-out setup or beyond (labels read by the test only)', async () => {
    const chains = (await db().query('kill_chain_states', "data->>'runId' = ?", [RUN_ID], 1000)).map(r => r.data).filter(c => c.runId === RUN_ID);
    expect(chains.length).toBeGreaterThan(0);
    const attacked = new Set(labels.filter(l => l.attackType !== 'credential_stuffing').map(l => l.sellerId));
    const reached = chains.filter(c => attacked.has(c.sellerId)).map(c => c.stage);
    console.log(`[ato-2] chains ${chains.length}; attacked-seller stages ${JSON.stringify(reached)}`);
    expect(reached.some(s => s === 'CASHOUT_SETUP' || s === 'CASHOUT')).toBe(true);
  });

  it('nothing was applied: no challenge, hold or case was written for the run', async () => {
    const rows = await countRunRows({ getDb: getDbOps, runId: RUN_ID });
    expect(rows).toMatchObject({ step_up_challenges: 0, ato_payout_holds: 0 });
    expect(await countTables(db(), ['cases'])).toEqual({ cases: countsBefore.cases });
  });

  it.runIf(PAID)('paid: grey-zone reviews ran under the private cap; verdicts are on the action records', async () => {
    const s = reviewer.status();
    console.log(`[ato-2] reviews ${JSON.stringify(s)}`);
    expect(s.done + s.skipped).toBeGreaterThan(0);
    expect(s.reservedUsd).toBeLessThanOrEqual(0.10);
    const reviewed = (await runActions()).filter(a => a.agentReview);
    expect(reviewed.length).toBeGreaterThan(0);
    for (const a of reviewed) expect(a.agentReview).toMatchObject({ status: expect.stringMatching(/^(done|skipped)$/) });
  });

  it('nothing reached the WebSocket bus', () => {
    expect(leaked).toEqual([]);
  });

  it('no policy, containment or control change; no other production table changed', async () => {
    const after = await snapshotSafety(db());
    expect(after.policies).toEqual(before.policies);
    expect(after.manifests).toBe(before.manifests);
    expect(after.controls).toBe(before.controls);
    expect(await countTables(db(), OTHER_TABLES)).toEqual(countsBefore);
  });

  it('cleanup by runId removes every row of the run, prevention tables included', async () => {
    await ing.stop();
    await prevention.stop({ timeoutMs: 5000 });
    await cleanupRun({ getDb: getDbOps, runId: RUN_ID });
    const left = await countRunRows({ getDb: getDbOps, runId: RUN_ID });
    expect(Object.values(left).every(n => n === 0)).toBe(true);
    expect(left).toMatchObject({ ato_actions: 0, kill_chain_states: 0, step_up_challenges: 0, ato_payout_holds: 0 });
  });
});
```

- [ ] **Step 3: Docs** — `CLAUDE.md`: add `## ATO — prevention & kill chain (ATO-2)` after the ATO-1 section. Cover:
- **Spec / plan:** `docs/superpowers/specs/2026-12-12-ato-design.md` · `docs/superpowers/plans/2026-12-13-ato-2-prevention-kill-chain.md`.
- **Migration 023** (`023-ato-prevention.pg.sql`, also in `init-postgres.sql`):
  - Tables `kill_chain_states`, `step_up_challenges`, `ato_actions`, `ato_payout_holds`.
  - Without it: prevention OFF (`migration_023_missing`); ingestion and scoring unaffected; overview `prevention: null`.
- **Weights:**
  - `ato-weights-v2` from `npm run ato:calibrate` (offline, free; train 101–106, held-out 201–206, 30 sellers).
  - Objective and targets per plan ruling 3.
  - Active only if the held-out targets were met (`scoring.js` `ACTIVE_WEIGHTS_FILE`). Report `backend/evaluation/ato/reports/ato-weights-v2-calibration.json`.
- **Kill chain:**
  - Core engine (`account-security/kill-chain.js`, domain-neutral) and config `kill-chain-v1.json`.
  - 7-day window; stages; compression; `bank_to_payout_72h`; messaging precursor; no high without ACCESS.
  - Effective band = max(event, chain).
- **ATO_PACK** (`services/ato/policies/ato-pack.js`):
  - `TS-ATO-STEP-UP`, `TS-ATO-REVOKE-SESSION`, `TS-ATO-PAYOUT-HOLD` and `TS-ATO-LOCK`, all registered in **shadow** at gateway boot (`initSafety` packs).
  - Non-content scope (`account_action`/`account_event`): no cascade or paid layer ever runs for them.
  - Coverage shows them as unmapped until ATO-4.
- **Executor** (`executor.js`):
  - shadow `would_have`; flag `flagged` + audit; escalate `case_opened` (type `account_security`, admin-gated in the case queue); block applies step-up / revoke / 72 h hold.
  - LOCK never automatic (CRITICAL case). No registry → shadow.
  - Deterministic action ids (dedupe).
  - Audit types `account_security.*`; would-have rollup per 5 min / 200.
- **Step-up:** core challenges (10 min TTL). The simulator responder is used only in tests and `npm run ato:evaluate-prevention`; the live gateway wires none (everything is shadow).
- **Grey-zone review** (`review.js`):
  - Paid. Own budget (`safety:spend:account_review`, `ATO_REVIEW_DAILY_BUDGET_USD` default 0.5, reserve $0.02 per review), own limiter (6/min), 20/h, one review per session per 24 h, 60 s timeout, concurrency 1.
  - Skips are recorded. `ATO_AGENT_REVIEW=false` disables it.
  - New agent tool `get_session_timeline` (user agents are untrusted fields).
- **`/evaluate`:** response and agent path unchanged. Additionally one auth event (`AEV-EVAL-…`, the identity's runId) for sellers with an identity; the reviewer skips those events.
- **API:**
  - `/status.prevention` (whitelisted).
  - `/overview.prevention` (actions by policy/outcome, kill-chain funnel, ATO modes; cached).
  - Admin `/actions`; the timeline gains `actions` + `killChain`.
- **UI:** Overview cards "Actions by mode" and "Kill chain"; prevention line on the ingestion card; timeline sections.
- **Evaluation:** `npm run ato:evaluate-prevention -- [--seeds] [--posture both]` (free; enforced posture on a private registry copy; stop-before-cash-out, friction, oracle precision, which never feeds gates).
- **Known limits:**
  - A live step-up challenge issued after a user promotion would expire (no live responder in ATO-2).
  - Promotion evidence (labels on action records) arrives with ATO-3.
  - The review reserve is a fixed estimate (true cost in the cost tracker).
  - The plan's post-stop attacker events still arrive in the evaluation (counted as prevented).
- **Tests:**
  - Unit: the Global Constraints command.
  - Integration (gateway stopped): `npm run test:integration:ato` (`ATO_IT_REVIEW=1` adds ≤ 3 paid reviews, private $0.10 cap).

- [ ] **Step 4: Unit verification** (report counts)
  - The unit command in Global Constraints: all green.
  - `npx vite build`: success.
  - Whole-repo `npx vitest run` vs `$SCRATCH/ato2-vitest-baseline.txt`: report only new failures.
  - `npm run ato:calibrate -- --help` and `npm run ato:evaluate-prevention -- --help` print usage.
  - `node -e "import('./backend/services/ato/boot.js').then(() => console.log('ok'))"` prints `ok`.

- [ ] **Step 5: Commit**

```bash
git add backend/services/ato/__tests__/helpers/stack.js backend/services/ato/__tests__/ato-2.integration.js backend/services/ato/__tests__/ato-1.integration.js CLAUDE.md
git commit -m "test(ato): ATO-2 integration on the real stack (shadow-only actions, kill chains, read-only registry, cleanup); docs

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 14b (controller only): migration, boot (ATO_PACK registered), evaluation, live run with capped paid reviews, live verification, results commit

Paid ceiling for this task: **$3**. Every paid step below is capped:
- live reviews: reserve-based $0.50/day and 20/h;
- integration: $0.10 private, 3 reviews;
- `/evaluate`: one call.

Stop and report if a measured per-review cost exceeds the $0.02 reserve.

- [ ] **Step 1: Apply migration 023**

```bash
cd /Users/ranakhan/ClaudeCodeTest/fraud-detection-dashboard
docker exec -i fraud-detection-dashboard-postgres-1 psql -U fraud_user -d fraud_detection < backend/shared/common/migrations/023-ato-prevention.pg.sql
docker exec -i fraud-detection-dashboard-postgres-1 psql -U fraud_user -d fraud_detection < backend/shared/common/migrations/023-ato-prevention.pg.sql   # idempotent: no error
PSQL="docker exec fraud-detection-dashboard-postgres-1 psql -U fraud_user -d fraud_detection -At"
for t in kill_chain_states step_up_challenges ato_actions ato_payout_holds; do $PSQL -c "select '$t', count(*) from $t"; done   # expect 0 each
```

- [ ] **Step 2: Restart the gateway from the repo root** (this registers `ATO_PACK`)

Expect in the log:
- `[safety] Initialized: 29 policies … packs=[marketplace, ato]`;
- `[ato] ingestion on (Kafka auth.events, group ato-ingestion)`;
- `[ato] prevention on (policy modes from the registry)`.

Then:
- `curl -s localhost:3001/api/ato/security/status | jq '.data.prevention'`: `enabled: true, posture: "registry"`.
- Snapshot rule (R1):

```bash
$PSQL -c "select policy_id, data::text from safety_policies order by 1" > "$SCRATCH/ato2-policies-after-boot.txt"
diff <(grep -v '^TS-ATO-' "$SCRATCH/ato2-policies-after-boot.txt") "$SCRATCH/ato2-policies-before.txt" && echo "25 existing policies byte-identical"
$PSQL -c "select policy_id, data->>'mode', data->>'version' from safety_policies where policy_id like 'TS-ATO-%' order by 1"   # expect 4 rows, shadow, 1
$PSQL -c "select agent_id, data::text from capability_manifests order by 1" | diff - "$SCRATCH/ato2-containment-before.txt" && echo "containment identical"
$PSQL -c "select data from safety_controls where control_id='global'" | diff - "$SCRATCH/ato2-controls-before.txt" && echo "controls identical"
$PSQL -c "select data->>'type', count(*) from safety_audit_log where (data->>'seq')::bigint > $(cat "$SCRATCH/ato2-audit-before.txt") group by 1"   # expect policy.registered 4
curl -s localhost:3001/api/trust-safety/governance/coverage | jq '[.data.errors[] | select(.subject.id | startswith("TS-ATO-"))] | length'   # expect 4 (unmapped until ATO-4; ruling 2)
```

If any existing policy row differs, stop and report. Do not "fix" it; no mode is ever changed.

- [ ] **Step 3: Offline evaluation (free)**

```bash
npm run ato:evaluate-prevention -- --posture both
cat backend/evaluation/ato/reports/ato-weights-v2-calibration.json | jq '{meetsTargets, v1: .v1.heldOut, v2: .v2.heldOut, critical: .v2.critical}'
```

Record:
- per attack type, stopped-before-cash-out in the enforced posture;
- first-stop stages;
- dollars held;
- friction (step-ups per 1,000 benign logins, false lock cases);
- oracle precision per policy (labelled as simulator ground truth).

- [ ] **Step 4: Live run (paid via grey-zone reviews, capped)**

```bash
curl -s localhost:3001/api/ato/security/status | jq '.data.prevention.reviews'       # before (reservedUsd, done, skipped)
npm run ato:simulate -- --seed 1213 --minutes 60 --sellers 30 --wait
sleep 120   # deferred decisions settle (reviews are asynchronous)
curl -s localhost:3001/api/ato/security/status | jq '.data.prevention'
curl -s 'localhost:3001/api/ato/security/overview?hours=720' | jq '.data | {bands, weightsVersions, prevention}'
```

Report:
- ingested vs planned; benign bands and bands per attack (from `--wait`);
- would-have actions by policy;
- the kill-chain funnel;
- reviews done/skipped (by reason);
- `reservedUsd`.

Measure the real review spend from the cost tracker's persisted rows for `ATO_DETECTION`:
- inspect `\d agent_costs` first (schema not verified while planning);
- compare the per-review cost with the $0.02 reserve.

Keep the run for the UI and record its runId. `SIM-1212-20261213T0117` from ATO-1 is also kept, with 84 sellers free before this run.

- [ ] **Step 5: `/evaluate` (one paid call, existing agent path)**
- `POST /api/ato/evaluate` with `{ sellerId: <a seller of the new run>, eventType: 'LOGIN_ATTEMPT', deviceInfo: { fingerprint: 'FP-14B' }, location: { country: 'US' } }`.
- Expect 202 with keys `correlationId, eventId, message, status, success`.
- Within 30 s: one `auth_events` row `AEV-EVAL-…` with that run's runId: `$PSQL -c "select data->>'eventId', data->>'runId' from auth_events where data->>'eventId' like 'AEV-EVAL-%'"`.
- The `ato_events` row gets the agent decision as before. The prevention reviewer skipped it (`reviewSkippedBy.evaluate_path` +1).

- [ ] **Step 6: Live verification**
  - **Open routes:** `/overview` carries no ids (`grep -c` for `SLR-|SES-|AEV-|ACT-` in the prevention part = 0). `/status` prevention keys are whitelisted.
  - **Admin:** `/actions` is 401 without the token and 200 with it (header from `.env`, value never printed). A seller timeline shows `actions` and `killChain`.
  - **WS privacy:** a WS client subscribed to `*` during a small second run (`--seed 1214 --sellers 8 --history-days 6 --minutes 30 --campaigns none --wait`) sees no identity or action events. Clean that run up afterwards.
  - **UI** (headless browser, no token in the browser):
    - `/ato` shows "Actions by mode" (shadow banner, four rows) and "Kill chain".
    - The ingestion card shows prevention on.
    - `/ato/sellers/:id` renders the kill chain and actions; check them via the API with the token.
  - **Integration:**
    - Stop the gateway. Run `npm run test:integration:ato` (ATO-1 + ATO-2, free), then `ATO_IT_REVIEW=1 npm run test:integration:ato -- -t "paid"` (≤ 3 reviews, $0.10 private cap). Report the `[ato-2]` lines.
    - Restart the gateway.
  - **Snapshots:**
    - The 25 existing policies are byte-identical to `ato2-policies-before.txt`, plus exactly the 4 `TS-ATO-*` shadow rows.
    - Containment and controls are identical.
    - Row counts are unchanged except `ato_events` +1 and `cases` +0/+1 (the single `/evaluate` call). `safety_labels` is unchanged.

- [ ] **Step 7: Record results and commit**

Add the real numbers to the ATO-2 section of `CLAUDE.md`:
- migration and boot lines;
- the snapshot verdicts;
- calibration (v1 vs v2 held-out, adopted or not);
- enforced-posture evaluation;
- live run (runId, events, bands, would-have actions by policy, funnel, reviews and spend);
- the `/evaluate` check, WS check, integration results;
- total money spent.

```bash
git add CLAUDE.md
git commit -m "docs(ato): record ATO-2 real results (calibration, enforced-posture evaluation, live shadow run, review spend)

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

## Open questions and spec conflicts (recommended rulings)

1. **Calibration targets may be unreachable** with the ATO-1 feature set. For example, a SIM-swap login from the victim's home city on a new mobile device may not reach grey without hurting benign friction.
   - *Ruling (3):* adopt v2 only if the held-out targets are met. Otherwise v1 stays active and the controller decides.
   - Options for the controller: adopt v2 anyway as "best available", relax a target, or add features (ATO-4 model work).
2. **Promotion evidence path.** Spec §7 says promotion evidence comes from analyst case outcomes through the label store. ATO-2 opens cases only above shadow and has no case-to-label bridge.
   - *Ruling (17):* defer it to ATO-3 (recovery cases, second reviewer). In ATO-2 no gate can pass without an explicit, reasoned override by the user.
   - Alternative: a small admin label endpoint on action records in ATO-2. It is not taken because it would duplicate the trust-safety supersede/second-reviewer logic.
3. **Coverage errors.** After boot, `/governance/coverage` lists 4 `unmapped_subject` errors for the ATO policies. That is by design ("a new, unmapped policy shows up as an error").
   - *Ruling (2):* leave them until ATO-4 maps MITRE ATT&CK / NIST SP 800-63B (verified identifiers only).
   - Alternative: map them now to existing catalogue items (risk of inventing mappings).
4. **Live step-up responder.** No responder is wired into the gateway (ruling 9). If the user promotes `TS-ATO-STEP-UP` to `block`, challenges expire unanswered.
   - Alternative: inject the simulator responder through the gateway, the way the scheduler is injected (label-wall safe). Recommended only together with a promotion decision.
5. **Review reserve vs true cost.** The $0.02/review reserve is an estimate: the agent's calls go through the shared LLM client, so they cannot be capped per call without wrapping the global client. 14b measures the real cost.
   - If the real cost is higher, raise `REVIEW_DEFAULTS.reserveUsd` (one constant) before any longer live run.
6. **Funnel semantics.** The funnel counts chains that have each stage in their 7-day window, overall and among chains that started with ACCESS. Stages need not be ordered: a SIM swap starts with PERSISTENCE.
   - Alternative: a strict ordered funnel. It is not taken because it would hide SIM-swap chains.

## Self-review (writing-plans checklist)

**Spec coverage:**

| Spec / brief item | Task |
|---|---|
| §2 ATO-2: `ATO_PACK` shadow policies | 5 |
| §2 ATO-2: action executor with mode semantics | 7, 8 |
| §2 ATO-2: simulated step-up | 6, 13 |
| §2 ATO-2: kill-chain state machine | 2, 8 |
| §2 ATO-2: grey-zone agent + `get_session_timeline` | 9 |
| §2 ATO-2: audit hooks | 7 |
| §2 ATO-2: Overview actions + funnel | 11, 12 |
| §2 ATO-2: budget ≤ $3 controller-only | ruling 20, 14b |
| §3 `/evaluate` thin wrapper | 10 |
| §3 code layout (core neutral, services seller, evaluation reads GT) | 2, 3, 6–13 |
| §5 step-up outcomes per actor | 6 |
| §6 kill chain: 7-day window, stages, compression, bank → payout 72 h, messaging precursor | 2 |
| §6 grey zone → agent async; privileged manifest; quarantined UA/fingerprint; new tool | 9 |
| §7 four policies shadow | 5 |
| §7 mode semantics | 7 |
| §7 lock never automatic (unit test at block) | 7 |
| §7 payout hold 72 h unless a case extends | 7, 8 |
| §7 audit (`notifyAudit`, never awaited) | 7 |
| §7 promotion via existing gates (no mode change by tasks) | 5, Global Constraints |
| §7 oracle precision display (evaluation only) | 13 |
| §11 actions by mode, kill-chain funnel; admin data behind the token | 11, 12 |
| §12 unit: kill-chain transitions, mode semantics incl. lock, label wall | 2, 7, 6–10 |
| §12 integration: production stack, real LLM for the grey-zone path, no policy/containment/control change, cleanup by runId | 14a, 14b |
| §13 constraints | Global Constraints |
| R1 snapshot rule (25 identical + 4 new) | 5, 14a, 14b |
| R2 registry usable without extension, verified | ruling 2, 5 |
| R3 calibration first, held-out ≥ 30 sellers, explicit targets | 3, 4 |
| R4 core engine / seller wiring / migration 023 / ts-bounded queries | 1, 2, 11 |
| R5 responder simulator-side, enforced posture in memory, label wall extended | 6, 13 |
| R6 caps, dedupe, skip reasons, verdict on the record, stubs in unit tests | 9 |
| R7 response pinned; cost unchanged | 10 |
| R8 audit granularity | ruling 11, 7 |
| R9 open aggregates, whitelist, cache | 11 |
| R10 ≤ 16 tasks | ruling 1 |
| Lessons: open-route/WS leaks | 11 (whitelist, no ids), 14a/14b WS checks |
| Lessons: failure isolation / boot without migration | 8 |
| Lessons: vacuous tests | Each Step 2 names the expected failure; scanners have self-tests; integration asserts counts > 0 |
| Lessons: duplicated helpers | one query-db (ruling 19), shared integration helpers, `reasonCode`, `queryAllByRun` reuse |
| Lessons: interfaces verified on main | Task 0 list |
| Lessons: label leakage | hashed ids, leakage regexes in executor, tracker and integration tests |
| Lessons: insertion order | every limited query bounds ts (store tests assert the WHERE clause) |
| Lessons: stale briefs | `historyDays ≥ 6` in every plan call; live bands 31/80 |

**Placeholder scan:**
- Every code step has complete code or an exact edit with its anchor.
- The weights file and report in Task 4 are generated by the specified CLI (its acceptance is defined).
- Real-world numbers come from 14b.

**Type and name consistency:**
- `scoreAuthEvent` returns `raw` (Task 3); ingestion strips it and passes it to `prevention.handle(stored, { raw })` (Task 8).
- `stepFromEvent(event, { band, raw })` is used by `createKillChainTracker` (Task 2) and `evaluateWeights` (Task 4).
- `effectiveBandOf` / `firedRules` (Task 7) are used by `AtoPrevention._decide` (Task 8).
- Executor `decision` = `{ score, effectiveBand, chain: { stage, score, startedAt }, reasonCodes, agentReview, weightsVersion }` (Tasks 7, 8).
- Reviewer contract `enqueue(job, onSettled)` with `job = { event, chain, band }` (Tasks 8, 9). `review = { status, verdict?, reason? }` is consumed by `effectiveBandOf` (Task 7).
- `prevention.stepUp` (Task 8) is used by the evaluation (Task 13).
- `PREVENTION_TABLES` (Task 1) is used by cleanup (Task 1) and integration (Task 14a).
- `ACTION_RULES.rules[].action` matches the `ATO_POLICIES` actions (validated in Task 7).
- `EVALUATE_EVENT_PREFIX` lives in `constants.js` (Task 9) and is used by `review.js` (Task 9) and `evaluate.js` (Task 10).
- Status keys from `AtoPrevention.status()` (Task 8) match `PREVENTION_STATUS_KEYS` (Task 11).
