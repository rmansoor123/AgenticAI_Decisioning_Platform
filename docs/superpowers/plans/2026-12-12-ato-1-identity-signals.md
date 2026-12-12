# ATO-1 — Identity & Signals (Migration 022, Simulator, Kafka `auth.events` Ingestion, Deterministic Scoring, ATO Overview + Seller Security Timeline, Defect Fixes) — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Seller accounts get a simulated, production-shaped identity layer. Migration 022 adds seven identity tables. A seeded simulator writes benign traffic and five attack campaigns (with ground truth) to real Kafka (`auth.events`). An ingestion consumer in the gateway writes the identity tables and scores every login and sensitive action with a deterministic, versioned, weighted score (p95 < 50 ms in the unit benchmark). Scores are banded through the ThresholdManager. Scores are recorded and shown (ATO Overview, Seller Security Timeline). **Nothing is stepped up, revoked, held or locked, and no policy, containment or control changes.** Five existing defects are fixed (spec §9). Paid spend is $0.

**Architecture:**
- `backend/agents/core/account-security/` (domain-neutral; never imports `services/`, `evaluation/`, `gateway/`, `agents/specialized/` or seller-domain code, and never names the seller domain):
  - `fields.js`: `assertField`, `isIsoTs`, `rowData`.
  - `geo.js`: static city table, `cityGeo`, `haversineKm`.
  - `event-types.js`: auth event types and change fields.
  - Stores: `events.js` (`EventStore`), `sessions.js` (`SessionStore`), `devices.js` (`DeviceStore`, `deviceIdFor`), `journal.js` (`ChangeJournal`, append-only), `ip-reputation.js` (`IpReputationStore`).
  - Scoring core: `features.json` (the single feature definition, declarative transforms for the ATO-4 Python port), `features.js`, `history.js` (`AuthHistory`), `context.js` (`gatherInputs`), `scorer.js` (`scoreFeatures`, bands), `score-event.js` (`scoreAuthEvent`), `stats.js` (`percentiles`).
  - `event-schema.js`: `normalizeAuthEvent`.
- `backend/services/ato/` (seller domain):
  - `constants.js`, `tables.js`, `mask.js`, `identity-store.js`, `signals.js` (messaging restrictions from `risk_events`).
  - `config/ato-weights-v1.json` and `scoring.js` (weights + ThresholdManager bands).
  - `ingestion.js` (`AtoIngestion`: validate → idempotency → score → state → commit marker; Kafka consumer group `ato-ingestion`).
  - `boot.js`, `runtime.js` (gateway start, failure-isolated, status).
  - `overview.js`, `api.js` (`/api/ato/security/*`).
  - `simulator/`: `rng.js`, `ip-pool.js`, `personas.js`, `plan-builder.js`, `benign.js`, `campaigns.js`, `plan.js`, `ground-truth-store.js` (**the** ground-truth module), `runner.js`, `cleanup.js`, `report.js`, `cli.js`, `scheduler.js`.
- Streaming: `backend/streaming/private-topics.js`; both engines create `auth.events` and never bridge it to the WebSocket event bus.
- Defect fixes:
  - `backend/agents/specialized/profile-update-fields.js` (fixes 1 and 2).
  - `backend/services/risk-profile/weights.js` (fix 4).
  - `GET /api/ato` and removal of `performATOEvaluation` (fixes 3 and 5).
- Migration 022: `seller_identities`, `auth_devices`, `auth_sessions`, `auth_events`, `account_change_journal` (append-only trigger; deletes allowed only for simulated rows), `ip_reputation`, `ato_ground_truth`.
- UI:
  - Sidebar group **Account Security**.
  - `/ato` → `src/pages/ato/AtoOverview.jsx` (replaces `src/pages/ATO.jsx`).
  - `/ato/sellers/:sellerId` → `src/pages/ato/SellerSecurityTimeline.jsx`.
  - `/ato/live` unchanged.

**Tech Stack:** Node.js ES modules, Express, PostgreSQL 16 via `db_ops` (database factory), KafkaJS through the existing streaming factory, vitest 4; React 19 + Tailwind + lucide-react + react-router-dom 7. No LLM call, no new dependency, no Docker change, no Python.

**Spec:** `docs/superpowers/specs/2026-12-12-ato-design.md`. Scope:
- §2 (row ATO-1), §3, §4, §5.
- §6: features, score and bands only. The kill chain and agent changes are ATO-2; the only agent change here is §9 fix 1.
- §9 (fixes 1–5).
- §11: ATO Overview (scores only) and Seller Security Timeline.
- §12, §13.

Prior plan whose structure, Global Constraints and Task 0 / final-split conventions are mirrored: `docs/superpowers/plans/2026-12-12-ai-trust-safety-phase-e.md`.

**Coverage of the spec:**
- §9 defect fixes: Tasks 1 (fixes 1, 2), 2 (fixes 3 backend, 4, 5), 11 (fix 3 page).
- §4 tables, label wall: Tasks 3, 4, 8.
- §6 features, score, bands: Tasks 5, 6.
- §3 / §5 Kafka ingestion: Tasks 6, 7.
- §5 simulator: Tasks 8, 9.
- §11 API and UI: Tasks 10, 11, 12.
- §12 integration, docs, live verification: Tasks 13a, 13b.

## Controller rulings (binding, from the brief)

- **R1 No policy, containment or control changes.**
  - ATO-1 creates no policies (`ATO_PACK` is ATO-2) and takes no actions. Scores are recorded on events and sessions and shown. Nothing steps up, revokes, holds or locks.
  - The existing `/evaluate` behaviour (agent decision, `ato_events` row, `emitRiskEvent`, case on CHALLENGE/BLOCK) is preserved, and its response shape stays byte-for-byte the same.
- **R2 The simulated world is real data, tagged.**
  - The simulator writes the production identity tables and Kafka. Every row carries `runId` and `simulated: true`.
  - `--cleanup <runId>` deletes a run's rows from every identity table and from ground truth. Integration tests clean up by `runId` and assert it.
  - Ground truth lives only in `ato_ground_truth`.
- **R3 Label wall** exactly as spec §4: a unit test statically scans imports under `backend/agents/**` and `backend/services/ato/**` (excluding `backend/services/ato/simulator/**`) and fails on any import of the ground-truth module. The plan defines the single ground-truth module path.
- **R4 Kafka.**
  - Events are produced to `auth.events` (key `sellerId`) through the existing streaming engine/factory.
  - The gateway starts the ingestion consumer behind `ATO_INGESTION` (default `true`, added to `.env.example`; `.env` is respected).
  - The consumer is failure-isolated: if Kafka is down or migration 022 is missing, the gateway still boots and ingestion reports itself disabled, with a reason, on a status endpoint.
  - The plan defines the consumer group id. Ingestion is idempotent by `event_id` (safe under re-delivery).
  - Unit tests stub Kafka; integration uses real Kafka.
- **R5 Scoring.**
  - Deterministic and synchronous in ingestion. p95 < 50 ms, measured in a unit benchmark over a stubbed store (and reported live in 13b).
  - Features come from one `account-security/features.json` definition: Node now, Python parity in ATO-4, so the file is designed for that.
  - Weights are versioned, and `weightsVersion` is stored on every score.
  - Bands come from the ThresholdManager with the agent's fallbacks (31/66).
  - Learned per-seller baselines (login hours, known devices, usual geo) come from history in the tables, never from simulator personas.
  - Grey-zone routing to the agent is ATO-2; ATO-1 records `band` only.
- **R6 Geo:** a static city table (name, country, lat, lon) shared by the simulator and the haversine tests; no network geo lookups. IP reputation is simulated in `ip_reputation`, seeded by the simulator.
- **R7 Domain-neutral core:** `backend/agents/core/account-security/` holds the session store, device store, change journal (append-only, no update/delete code path), and the features and scorer core. It must not import `services/`, `evaluation/` or seller-specific code; an import-boundary test enforces this. Seller wiring lives in `backend/services/ato/`.
- **R8 Defect fixes (spec §9)** each get a regression test that fails first. Fix 2 changes live PayoutRisk agent inputs (bank-change timing will now match). This is acceptable per spec and is noted in the docs.
- **R9 Admin-only data.**
  - New ATO read endpoints that expose sessions, devices, IPs, the journal or timelines require the existing admin token.
  - Emails, phones and bank values are masked in all API outputs.
  - No new WS event carries identity data unless admin-gated.
- **R10 Simulator.**
  - Seeded and reproducible: same seed → same events.
  - Personas and campaign mixes per spec §5. All five attack types generate events and ground truth in ATO-1, even though step-up outcomes are ATO-2. In ATO-1, MFA challenge events only arise from the account's own MFA at login.
  - Controller CLI `npm run ato:simulate -- --seed N --minutes M --campaigns a,b` with a hard event cap.
  - The scheduler is off by default (`ATO_SIMULATOR_SCHEDULE=false`).
  - No LLM calls anywhere in ATO-1 ($0).
- **R11 Sizing:** at most 14 tasks. UI tasks follow the existing UI rules: dark Tailwind, lucide-react, `safeJson`, React children only, admin token via the existing `adminToken` helper.
- Every phase e Global Constraint still holds, updated for branch `feature/ato-1`. New tables come from migration 022 (`.js` + `.pg.sql`, idempotent, plus an `init-postgres.sql` block). No Docker change in ATO-1 (Mailpit is ATO-3).

## Plan-writer rulings (for the controller to accept or reject)

1. **Task layout.** Task 0 + Tasks 1–12 + Task 13 (13a subagent / 13b controller) = 14 numbered units, within R11.
2. **`POST /api/ato/evaluate` is not converted in ATO-1.**
   - Spec §3 makes it "a thin wrapper that writes an auth event". R1 freezes its behaviour, and R2 requires every identity row to carry `runId` + `simulated: true`. Manual ATO Live submissions would add untagged, non-removable rows.
   - The conversion moves to ATO-2, together with the grey-zone agent path that will consume it. In ATO-1 the router changes only by fix 3 (new `GET /`) and fix 5 (dead code removed). A unit test pins the 202 response keys.
3. **Bands (R5).**
   - At score time `scoring.js` reads `getThresholdManager().getThresholds('ATO_DETECTION')`:
     - `greyFrom = AUTO_APPROVE_MAX_RISK + 1`;
     - `highFrom = AUTO_REJECT_MIN_RISK`;
     - each value falls back to the agent's 31 / 66 when missing or non-numeric, or when the manager throws.
   - `band = high` when `score ≥ highFrom` or any critical factor fires; `grey` when `score ≥ greyFrom`; else `low`.
   - **Verified conflict:** `BASELINE_THRESHOLDS` is `{ AUTO_APPROVE_MAX_RISK: 30, AUTO_REJECT_MIN_RISK: 80 }`. Live bands are therefore low < 31, grey 31–79, high ≥ 80, not the spec's ≥ 66. The agent behaves the same way (its `|| 66` fallback never applies).
   - Every score records the `bands` it used. If the controller prefers spec-literal 66, the one-line alternative is to pin `highFrom: 66` in `scoring.js`. Listed under Open questions.
4. **A seller belongs to at most one uncleaned run.**
   - `seller_identities` is keyed by `seller_id`, so two live runs on one seller would share and overwrite the identity, and cleanup could not separate them.
   - `selectSellers` therefore picks only sellers with no identity row and fails with `not_enough_sellers` otherwise.
   - Devices are run-scoped: the simulator fingerprint embeds the `runId`.
   - `ip_reputation` rows are deterministic per IP and shared. They carry `runIds` (array), and cleanup detaches the run and deletes the row when no run remains.
5. **Kafka privacy (R4, R9).**
   - `KafkaStreamEngine` and the in-process `StreamEngine` bridge **every** produced and consumed message to the WebSocket event bus, and the gateway forwards every bus event to every WS client (`server.js` `eventBus.subscribe('*')`). Producing identity events unchanged would leak IPs, geo and user agents to open WebSockets.
   - New `backend/streaming/private-topics.js` (`PRIVATE_TOPICS = ['auth.events']`): both engines skip the bridge for private topics on produce and consume, and create the topic at connect (4 partitions).
   - Ingestion runs only on real Kafka: the factory's silent memory fallback → `kafka_unavailable`.
6. **Consumer group:** `groupId = 'ato-ingestion'`. The engine names the Kafka group `ato-ingestion-auth-events`.
   - Delivery: the engine commits on buffering, which makes delivery at-most-once across a crash (documented).
   - Idempotency: the `auth_events` row is written **last** as the commit marker, and an existing row → `duplicate`. Journal entry ids are deterministic (`JRN-<eventId>`), and an existing entry is skipped.
   - Known limit: a crash between state writes and the marker can double-count one device counter.
7. **Change journal (R7).**
   - `ChangeJournal` exposes `append`, `list`, `latest` and `count` only, and a test pins the method set.
   - Below the application, a Postgres trigger rejects every `UPDATE` (including `db_ops.insert`'s `ON CONFLICT DO UPDATE`) and `TRUNCATE`. It rejects `DELETE` unless the row is `simulated = true`, which keeps R2 cleanup possible.
   - ATO-3 rollbacks append compensating entries (`compensates`).
8. **Ground truth (R3).**
   - The single module is `backend/services/ato/simulator/ground-truth-store.js` (table `ato_ground_truth`).
   - The wall test scans the non-test `.js`/`.json` sources of `backend/agents/**` and `backend/services/ato/**`, excluding `backend/services/ato/simulator/**` and `__tests__/`. It fails on any static or dynamic import resolving to that module, and on any source naming the table `ato_ground_truth`. A self-test proves the scanner detects both.
   - A transitive check proves the detection entry points (`ingestion.js`, `scoring.js`, `api.js`, `overview.js`) never reach the module. `boot.js` (gateway wiring) reaches it only through the simulator scheduler, which is the writer.
   - ATO-4's `backend/ml-training/ato/` and `backend/evaluation/ato/` are outside the scanned trees.
9. **Feature set (R5, spec §6).**
   - `features.json` v1 = the spec list, plus two features without which ATO-1 cannot score sensitive actions or session hijack:
     - `action_sensitivity` (by event type);
     - `session_mismatch` (an in-session event from a device or IP other than the session's).
   - `campaign_infra` is `reserved` (ATO-4, weight 0).
   - Transforms are declarative (`identity`, `ramp`, `lookup`, `max_ramp`) and each feature's raw value is specified in prose. The ATO-4 Python trainer implements the same file, and a parity test arrives then.
10. **Scored types:**
    - Scored: `LOGIN_SUCCESS`, `LOGIN_FAILED`, `PASSWORD_RESET_REQUESTED`, `PASSWORD_RESET_COMPLETED`, `EMAIL_CHANGED`, `PHONE_CHANGED`, `MFA_RESET`, `BANK_CHANGED`, `PAYOUT_REQUESTED`.
    - Not scored (`score: null`): `MFA_CHALLENGE_*` and `SESSION_*`.
11. **MFA in ATO-1 (R10):**
    - MFA challenge events come only from the account's **configured** MFA at login: the seller's own logins, and attackers logging into an MFA account (the MFA-fatigue push prompts, the SIM-swap SMS code, a phishing kit relaying TOTP).
    - There is no platform step-up challenge in ATO-1.
    - Credential-stuffing "successes" are only against accounts without MFA.
12. **Simulated time.**
    - `--minutes M` (30–240, default 60) is the simulated live window that ends at `--anchor` (default: now, floored to the minute).
    - `--history-days D` (0–30, default 14) of benign history is backdated before it, so baselines exist in the tables.
    - Events are produced as fast as possible in `ts` order (`ts` is simulated time), keyed by `sellerId`, so per-seller order holds on a partition.
13. **Determinism (R10):**
    - Same `(seed, anchor, sellers, minutes, historyDays, campaigns)` → identical plan, deep-equal.
    - `runId = SIM-<seed>-<anchor YYYYMMDDTHHMM>`.
    - Personas derive from `(worldSeed, sellerId)` (default world seed 20261212), so a seller behaves the same in every run.
14. **Geo and IPs (R6):**
    - `lat`/`lon` are resolved at ingestion from the static city table by `(country, city)`.
    - Simulated IPs come from reserved ranges per network type:
      - residential `100.64.0.0/16`;
      - mobile `100.96.0.0/16`;
      - VPN `198.18.0.0/16`;
      - hosting `198.19.0.0/16`;
      - Tor `203.0.113.0/24`.
    - ASNs come from the documentation range AS64500–AS64504. `abuseScore` is a deterministic hash in a per-type range.
15. **API surface (R9).** New router `/api/ato/security/*`; CORS restricted like `/api/trust-safety`.
    - Open (aggregates only, no ids):
      - `GET /status` (ingestion, scheduler);
      - `GET /overview` (counts by type, band counts, 10-point histogram, weights versions, run count, latency p50/p95).
    - Admin read token: `GET /sellers`, `GET /sellers/:sellerId/timeline`, `GET /events`.
    - Masking:
      - emails `a***@example.test`;
      - phones `***-**34`;
      - bank `****1234` (the token never leaves the server);
      - MFA as `{ enabled, method }`.
    - Device ids are shown as a 12-hex prefix. Raw fingerprints are never stored (`device_id = sha256hex(sellerId + ':' + fingerprint)`).
    - No new WS event.
16. **`GET /api/ato` (fix 3)** returns paginated summaries `{ eventId, sellerId, eventType, riskLevel, riskScore, outcome, timestamp }`. Device and location fields stay off the new route; the existing `/events` routes are untouched.
17. **Fixes 1 and 2:**
    - One helper, `profileUpdateFields(row)`, reads `updateType` (case-insensitive) and `fieldChanged`, and still honours legacy `changes` keys and `type`. Both agents use it.
    - Fix 4: `ATO_DOMAIN_WEIGHT = 0.14` in `risk-profile/weights.js`, imported by both weight tables. The `emitRiskEvent` composite rises slightly (documented).
18. **Account field.** Core stores take `accountField` (validated identifier, default `accountId`); the seller wiring passes `sellerId`. The journal actor set is injected (seller wiring: `seller | analyst | system`). This keeps the core free of seller vocabulary.
19. **Scheduler (R10, optional):**
    - One persistent run `SCHED-<worldSeed>` on 10 sellers.
    - A tick every `ATO_SIMULATOR_INTERVAL_MS` (default 1 800 000, minimum 1 800 000) plans the last 30–240 simulated minutes, with a 30 % chance of one campaign.
    - Caps: 3 000 events on the first tick (7-day history), 500 afterwards.
    - Starts only when `ATO_SIMULATOR_SCHEDULE=true` and ingestion is on.
20. **No audit-log hooks in ATO-1:** no action and no mode change exists to audit. ATO-2 adds `notifyAudit` on applied actions and mode changes.
21. **UI:**
    - Sidebar: new group **Account Security** (ATO Overview `/ato`, Live ATO Detection `/ato/live`); both entries leave Seller Lifecycle, and its "Security" phase label moves to Profile Updates.
    - `src/pages/ATO.jsx` is deleted. Its stats and recent-evaluations table survive as the Overview's "ATO Live evaluations" card, now fed by `GET /api/ato`.
    - `govApi.js` gains `requestJson(base, path, opts)` and `govRequest` delegates to it, so there is one request helper.
22. **Ingestion validation:**
    - Events must carry `schemaVersion: 1`, `simulated: true` and a `runId`.
    - Unknown sellers (no `seller_identities` row) → `rejected:unknown_identity`.
    - `userAgent` has control characters stripped and is capped at 256 code points. The account is attacker-controllable and untrusted; it is rendered as React children only.
    - Logs carry only event ids and error codes, never messages or payloads (PII).
23. **No `.env` change.** `.env.example` documents `ATO_INGESTION=true`, `ATO_SIMULATOR_SCHEDULE=false`, `ATO_SIMULATOR_INTERVAL_MS=1800000`, `ATO_SIMULATOR_WORLD_SEED=20261212`.
24. **Paid calls: none.** ATO-1 total is $0.

## Global Constraints

- **Code and database:**
  - ES modules only.
  - Database access only through the database factory (`getDbOps`, passed as `getDb`), with every `db_ops` call awaited. New code never imports `database.js` for db_ops. The only edit to `database.js` is the id-field map. The existing agents and routers that already import `database.js` keep doing so.
  - No new raw SQL in application code: migration files are DDL, and `db_ops.query` where-clauses follow the `scan-store.js` pattern, with results re-filtered in JS.
  - ATO CLIs refuse to run off Postgres, and the simulator also refuses to run off Kafka.
- **Boundaries:**
  - `backend/agents/core/account-security/` never imports `services/`, `evaluation/`, `gateway/`, `agents/specialized/` or `shared/synthetic-data/`, and never contains the word "seller".
  - `backend/agents/core/safety/` never imports `services/` or `evaluation/`.
  - Label wall: ruling 8.
- **Policies and controls stay untouched (R1):**
  - No pack, no policy, no mode change.
  - Never call `/mode`, `/rollback`, `PATCH /policies`, `POST /policies` or `POST /auto-demotion/run`.
  - Never change a containment mode, quarantine, release or kill switch.
  - `POST /api/ato/evaluate` keeps its behaviour and response shape.
- **Simulated data (R2):**
  - Every identity-table row carries `runId` + `simulated: true` (`ip_reputation` also carries `runIds`).
  - Integration tests clean up their run and assert zero rows remain.
  - No production table other than the seven ATO tables is written by ATO-1 code. The agent and risk-profile fixes change computed outputs only.
- **Docker:** no task stops, pauses, restarts or adds a Docker service.
- **Secrets and PII:**
  - Never print `.env` values, `OPENAI_API_KEY` or `SAFETY_ADMIN_TOKEN` (`grep -q` only).
  - No email, phone, bank token, IP or user agent in any log line.
  - APIs mask emails, phones and bank values.
- **UI:**
  - Dark Tailwind and `lucide-react`; `safeJson` from `src/utils/api` (through `requestJson`); `adminHeaders` from `src/components/trust-safety/adminToken.js` for the admin token.
  - All simulated and attacker-controlled text (user agents, cities) is rendered as React children; no `dangerouslySetInnerHTML`.
  - Page wrappers add no `p-6`. Confirmations are in-page.
  - Admin-only data stays behind the admin token, and no new WS event is added.
- **Tests:**
  - Unit tests run offline (stubs through constructors, `vi.fn`, `vi.mock` of `kafkajs` / `database.js`; `fakeQueryDb` for stores).
  - Integration tests (`*.integration.js`) run on the production stack: all Docker services up, `DB_BACKEND=postgres`, `STREAMING_BACKEND=kafka`, migration 022 applied, gateway **stopped**. No SQLite, no in-memory platform fallbacks, no `USE_LLM=false`.
- **Workflow:**
  - Run node, vitest and the gateway from the repo root.
  - Conventional commits ending `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
  - Branch `feature/ato-1` (from main @ `235a0ee`; spec committed `2e5dade`).
  - Implementers commit their own task and never push. Subagents never run Docker, migration, gateway, paid or `ato:simulate` (non-`--help`, non-`--dry-run`) commands.
- **Test commands:**
  - Unit (Node): `npx vitest run backend/agents/core/account-security backend/services/ato backend/streaming/__tests__ backend/services/risk-profile backend/services/business/__tests__/seller-ato-router.test.js backend/agents/specialized/__tests__/ato-profile-fixes.test.js backend/gateway/__tests__/safety-cors.test.js backend/agents/core/safety/__tests__/migration-e.test.js`
  - UI: `npx vite build`
  - Integration: `npm run test:integration:ato`

## File Structure

```
backend/agents/specialized/profile-update-fields.js                      # CREATE (Task 1): profileUpdateFields
backend/agents/specialized/ato-detection-agent.js, payout-risk-agent.js # MODIFY (Task 1): fixes 1, 2
backend/agents/specialized/__tests__/ato-profile-fixes.test.js          # CREATE (Task 1)
backend/services/risk-profile/weights.js                                 # CREATE (Task 2): ATO_DOMAIN_WEIGHT
backend/services/risk-profile/index.js, emit-event.js                    # MODIFY (Task 2): fix 4 (+ export DOMAIN_WEIGHTS)
backend/services/risk-profile/__tests__/ato-weight.test.js               # CREATE (Task 2)
backend/services/business/seller-ato/index.js                            # MODIFY (Task 2): GET / (fix 3), remove performATOEvaluation (fix 5)
backend/services/business/__tests__/seller-ato-router.test.js            # CREATE (Task 2)
backend/shared/common/migrations/022-ato-identity.js, 022-ato-identity.pg.sql, migrations/index.js   # CREATE/MODIFY (Task 3)
backend/shared/common/init-postgres.sql, database.js                     # MODIFY (Task 3)
backend/services/ato/tables.js                                           # CREATE (Task 3): ATO_TABLES, isMissingAtoTable
backend/services/ato/__tests__/migration-022.test.js                     # CREATE (Task 3)
backend/agents/core/account-security/
  fields.js, geo.js, event-types.js, events.js, sessions.js, devices.js, journal.js, ip-reputation.js   # CREATE (Task 4)
  features.json, features.js, history.js, context.js, scorer.js, score-event.js, stats.js              # CREATE (Task 5)
  event-schema.js                                                        # CREATE (Task 6)
  __tests__/helpers/import-scan.js                                       # CREATE (Task 4): reused by the label wall (Task 8)
  __tests__/geo.test.js, stores.test.js, journal.test.js, import-boundary.test.js                       # CREATE (Task 4)
  __tests__/helpers/memory-history.js                                    # CREATE (Task 5)
  __tests__/features.test.js, scorer.test.js, score-benchmark.test.js    # CREATE (Task 5)
  __tests__/event-schema.test.js                                         # CREATE (Task 6)
backend/agents/core/safety/__tests__/helpers/fake-query-db.js            # MODIFY (Task 4): '<' and jsonb-contains clauses, append-only delete predicate
backend/services/ato/
  constants.js, mask.js, identity-store.js, signals.js, scoring.js, config/ato-weights-v1.json, ingestion.js   # CREATE (Task 6)
  boot.js, runtime.js                                                    # CREATE (Task 7)
  simulator/rng.js, ip-pool.js, personas.js, plan-builder.js, benign.js, campaigns.js, plan.js, ground-truth-store.js   # CREATE (Task 8)
  simulator/runner.js, cleanup.js, report.js, cli.js, scheduler.js       # CREATE (Task 9)
  overview.js, api.js                                                    # CREATE (Task 10)
  __tests__/mask.test.js, scoring.test.js, ingestion.test.js             # CREATE (Task 6)
  __tests__/boot.test.js                                                 # CREATE (Task 7; scheduler cases Task 9)
  __tests__/simulator-plan.test.js, label-wall.test.js                   # CREATE (Task 8)
  __tests__/simulator-runner.test.js, simulator-cli.test.js, scheduler.test.js   # CREATE (Task 9)
  __tests__/overview.test.js, api-security.test.js                       # CREATE (Task 10)
  __tests__/ui-ato-format.test.js                                         # CREATE (Task 12)
  __tests__/ato-1.integration.js                                         # CREATE (Task 13a)
backend/streaming/private-topics.js                                      # CREATE (Task 7)
backend/streaming/kafka-stream-engine.js, stream-engine.js               # MODIFY (Task 7)
backend/streaming/__tests__/private-topics.test.js                       # CREATE (Task 7)
backend/gateway/server.js                                                # MODIFY (Tasks 7, 10)
backend/gateway/safety-cors.js, backend/gateway/__tests__/safety-cors.test.js   # MODIFY (Task 10)
src/components/trust-safety/governance/govApi.js                         # MODIFY (Task 11): requestJson
src/components/ato/atoApi.js, IngestionStatusCard.jsx, ScoreOverviewCard.jsx, RiskySellersCard.jsx, LegacyEvaluationsCard.jsx   # CREATE (Task 11)
src/pages/ato/AtoOverview.jsx                                            # CREATE (Task 11)
src/pages/ATO.jsx                                                        # DELETE (Task 11)
src/components/ato/atoFormat.js                                          # CREATE (Task 12)
src/pages/ato/SellerSecurityTimeline.jsx                                 # CREATE (Task 12)
src/App.jsx, src/components/Layout.jsx                                   # MODIFY (Tasks 11, 12)
package.json, .env.example, CLAUDE.md                                    # MODIFY (Tasks 7, 9, 13a)
```

## One-time setup (Task 0, controller)

Verified while writing (read-only; no DB reads, no network writes):
- **Repository:**
  - Branch `feature/ato-1` @ `2e5dade` (spec), base `235a0ee`. Migrations end at 021.
  - No `auth_*`, `seller_identities`, `ip_reputation`, `ato_ground_truth` or `services/ato` code exists.
- **Agents:**
  - `ato-detection-agent.js:247-258` (`get_session_risk_profile`) reads `r.changes?.{email,phone,bankAccount,password}`.
  - `profile_updates` rows carry `updateType` + `fieldChanged`:
    - seed (`generators.js:835`): `BANK_CHANGE`, …;
    - live (`profile-updates/index.js:78`, spreads the body): UI sends lowercase `bank_change` + a `changes` object whose keys are not field names.
    - Both carry `createdAt`.
  - `payout-risk-agent.js:204` filters `(u.type || '')`.
- **Risk profile:** `ato: 0.14` in `risk-profile/index.js:21`; `ato: 0.12` in `risk-profile/emit-event.js:9`.
- **Router:**
  - `seller-ato/index.js` has no `GET /`; `src/pages/ATO.jsx:12` calls `/api/ato?limit=20`.
  - `performATOEvaluation` (`seller-ato/index.js:267-351`) is unreferenced.
- **ThresholdManager:**
  - `BASELINE_THRESHOLDS = { AUTO_APPROVE_MAX_RISK: 30, AUTO_REJECT_MIN_RISK: 80, ESCALATE_MIN_RISK: 60 }`.
  - The agent's decision uses `|| 66` / `|| 31` fallbacks (ruling 3).
- **Streaming:**
  - `KafkaStreamEngine.produce` and its consumer's `eachMessage` publish every message to the event bus.
  - `server.js:1390` forwards every bus event to WS clients (ruling 5).
  - `createConsumerGroup(groupId, topic)` → KafkaJS group `${groupId}-${topic.replace(/\./g,'-')}`, `fromBeginning: false`, with a `poll(consumerId, n)` buffer.
  - The in-process engine throws on unknown topics.
- **Helpers:**
  - `admin-auth.js` exports `requireSafetyAdminRead({ getToken })`.
  - `safety-cors.js` restricts only `/api/trust-safety` and `/api/messaging`.
  - Reusable helpers: `mulberry32`/`rngFor` (`evaluation/safety/classifier/augment.js`), `parseFlags` (`evaluation/safety/classifier/cli-args.js`), `fakeQueryDb` (`agents/core/safety/__tests__/helpers/`).
  - The scanners-b2b integration shows the Kafka consumer-ready wait (`describeGroup` → `Stable`).

```bash
cd /Users/ranakhan/ClaudeCodeTest/fraud-detection-dashboard
git status --short && git branch --show-current              # clean, feature/ato-1
SCRATCH=<controller scratchpad dir>
# 1) Snapshots (compared in Task 13b)
docker exec fraud-detection-dashboard-postgres-1 psql -U fraud_user -d fraud_detection -At \
  -c "select policy_id, data->>'mode' from safety_policies order by 1" > "$SCRATCH/ato1-modes-before.txt"
docker exec fraud-detection-dashboard-postgres-1 psql -U fraud_user -d fraud_detection -At \
  -c "select agent_id, data->>'mode' from capability_manifests order by 1" > "$SCRATCH/ato1-containment-before.txt"
docker exec fraud-detection-dashboard-postgres-1 psql -U fraud_user -d fraud_detection -At \
  -c "select data from safety_controls where control_id='global'" > "$SCRATCH/ato1-controls-before.txt"
for t in sellers ato_events profile_updates risk_events seller_risk_profiles cases payouts; do
  docker exec fraud-detection-dashboard-postgres-1 psql -U fraud_user -d fraud_detection -At -c "select '$t', count(*) from $t"
done > "$SCRATCH/ato1-rowcounts-before.txt"
# 2) Baselines (Task 13 reports only NEW failures)
npx vitest run 2>&1 | tail -6 > "$SCRATCH/ato1-vitest-baseline.txt"
# 3) Stack prerequisites (no values printed)
grep -q '^SAFETY_ADMIN_TOKEN=' .env && echo 'admin token set' || echo 'SAFETY_ADMIN_TOKEN missing'
grep -q '^DB_BACKEND=postgres' .env && echo 'postgres ok' || echo 'DB_BACKEND is not postgres'
grep -q '^STREAMING_BACKEND=kafka' .env && echo 'kafka ok' || echo 'STREAMING_BACKEND is not kafka'
grep -q '^ATO_' .env && echo 'ATO_ vars present in .env (respect them)' || echo 'no ATO_ vars in .env (code defaults apply)'
KAFKA=$(docker ps --format '{{.Names}}' | grep -i kafka | head -1); echo "kafka container: $KAFKA"
docker exec "$KAFKA" bash -lc 'kafka-topics --bootstrap-server localhost:9092 --list 2>/dev/null || /opt/kafka/bin/kafka-topics.sh --bootstrap-server localhost:9092 --list' | grep -c . 
```

Expected:
- 25 mode lines, with only `TS-AGENT-PROMPT-INJECTION|block`.
- 3 containment lines, all `shadow`.
- The controls row shows the kill switch off and no quarantine.
- The vitest baseline matches phase e: 25 failed files / 6 failed tests, all outside the ATO scope. Record the actual numbers.
- `kafka ok`. The topic count is recorded; `auth.events` does not exist yet.

No `.env` change in Task 0.

---
### Task 1: Defect fixes 1 and 2 — profile-update fields for the ATO and PayoutRisk agents

**Files:**
- Create: `backend/agents/specialized/profile-update-fields.js`
- Modify: `backend/agents/specialized/ato-detection-agent.js:247-258`, `backend/agents/specialized/payout-risk-agent.js:204`
- Test: `backend/agents/specialized/__tests__/ato-profile-fixes.test.js` (create)

**Interfaces:**
- Consumes: nothing new.
- Produces:
  - `SENSITIVE_PROFILE_FIELDS = ['bank','email','phone','password']`.
  - `profileUpdateFields(row) -> Set<'bank'|'email'|'phone'|'password'>`. It reads `updateType` / legacy `type` (case-insensitive: `BANK_CHANGE|EMAIL_CHANGE|PHONE_CHANGE|PASSWORD_CHANGE`), `fieldChanged` (`bank|bankAccount|bank_account|email|phone|password`) and truthy keys of a legacy `changes` object.
  - Tool outputs keep their shape (`get_session_risk_profile.data`, `check_bank_change_timing.data`).

- [ ] **Step 1: Write the failing regression tests** — `backend/agents/specialized/__tests__/ato-profile-fixes.test.js`:

```js
// Spec §9 fixes 1 and 2: profile_updates rows carry updateType/fieldChanged (not changes.* / type), so the ATO agent's
// critical-change detection and the PayoutRisk agent's bank-change timing were always empty. Offline: db_ops is a stub.
import { describe, it, expect, vi, beforeEach } from 'vitest';

const rows = vi.hoisted(() => ({ profile_updates: [], sellers: [], payouts: [] }));
vi.mock('../../../shared/common/database.js', async (importOriginal) => ({
  ...(await importOriginal()),
  db_ops: {
    getAll: async (t) => (rows[t] || []).map(data => ({ data })),
    getById: async (t, _pk, id) => { const d = (rows[t] || []).find(r => r.sellerId === id); return d ? { data: d } : null; },
    query: async () => [], insert: async () => ({ changes: 1 }), update: async () => ({ changes: 1 }), upsert: async () => ({ changes: 1 }),
    delete: async () => ({ changes: 1 }), count: async () => 0, raw: async () => [], run: async () => ({ changes: 0 })
  }
}));
vi.mock('../../core/knowledge-base.js', () => ({ getKnowledgeBase: () => ({ searchKnowledge: async () => [], addKnowledge: async () => {} }), default: {} }));
vi.mock('../../core/self-correction.js', () => ({ createSelfCorrection: () => ({}), default: {} }));

const { profileUpdateFields } = await import('../profile-update-fields.js');
const { ATODetectionAgent } = await import('../ato-detection-agent.js');
const { PayoutRiskAgent } = await import('../payout-risk-agent.js');

const ago = (h) => new Date(Date.now() - h * 3600e3).toISOString();

describe('profileUpdateFields', () => {
  it('reads updateType (any case), fieldChanged and legacy changes/type', () => {
    expect([...profileUpdateFields({ updateType: 'BANK_CHANGE', fieldChanged: 'bank' })]).toEqual(['bank']);
    expect([...profileUpdateFields({ updateType: 'email_change' })]).toEqual(['email']);
    expect([...profileUpdateFields({ fieldChanged: 'phone' })]).toEqual(['phone']);
    expect([...profileUpdateFields({ changes: { bankAccount: '****1', password: true } })].sort()).toEqual(['bank', 'password']);
    expect([...profileUpdateFields({ type: 'BANK_CHANGE' })]).toEqual(['bank']);
    expect(profileUpdateFields({ updateType: 'ADDRESS_CHANGE', fieldChanged: 'address' }).size).toBe(0);
    expect(profileUpdateFields(null).size).toBe(0);
  });
});

describe('fix 1: ATO agent get_session_risk_profile sees real profile updates', () => {
  beforeEach(() => {
    rows.sellers = [{ sellerId: 'SLR-FIX1', mfaEnabled: true, createdAt: '2025-01-01T00:00:00.000Z' }];
    rows.profile_updates = [
      { updateId: 'PUPD-1', sellerId: 'SLR-FIX1', updateType: 'BANK_CHANGE', fieldChanged: 'bank', createdAt: ago(1) },
      { updateId: 'PUPD-2', sellerId: 'SLR-FIX1', updateType: 'email_change', createdAt: ago(2) },
      { updateId: 'PUPD-3', sellerId: 'SLR-FIX1', updateType: 'ADDRESS_CHANGE', fieldChanged: 'address', createdAt: ago(1) },
      { updateId: 'PUPD-4', sellerId: 'SLR-OTHER', updateType: 'BANK_CHANGE', createdAt: ago(1) },
      { updateId: 'PUPD-5', sellerId: 'SLR-FIX1', updateType: 'PHONE_CHANGE', createdAt: ago(100) }
    ];
  });
  it('counts bank and email changes in the last 72 h for this seller only', async () => {
    const agent = new ATODetectionAgent();
    const r = await agent.tools.get('get_session_risk_profile').handler({ sellerId: 'SLR-FIX1' });
    expect(r.success).toBe(true);
    expect(r.data).toMatchObject({ recentCriticalChanges: 2, recentBankChange: true, recentEmailChange: true, recentPasswordChange: false, mfaEnabled: true });
    expect(r.data.riskScore).toBe(75);   // bank 25 + email 20 + two critical changes 30
  });
});

describe('fix 2: PayoutRisk check_bank_change_timing matches updateType rows', () => {
  beforeEach(() => {
    rows.payouts = [];
    rows.profile_updates = [
      { updateId: 'PUPD-7', sellerId: 'SLR-FIX2', updateType: 'BANK_CHANGE', fieldChanged: 'bank', createdAt: ago(3) },
      { updateId: 'PUPD-8', sellerId: 'SLR-FIX2', updateType: 'EMAIL_CHANGE', createdAt: ago(1) }
    ];
  });
  it('finds the bank change and flags it inside 48 h', async () => {
    const agent = new PayoutRiskAgent();
    const r = await agent.tools.get('check_bank_change_timing').handler({ sellerId: 'SLR-FIX2' });
    expect(r.success).toBe(true);
    expect(r.data.recentBankChange).toBe(true);
    expect(r.data.hoursSinceChange).toBeGreaterThan(2.9);
    expect(r.data.hoursSinceChange).toBeLessThan(3.1);
    expect(r.data.riskIndicator).toBe(true);
  });
  it('still honours legacy rows that carry type', async () => {
    rows.profile_updates = [{ updateId: 'PUPD-9', sellerId: 'SLR-FIX2', type: 'BANK_CHANGE', createdAt: ago(5) }];
    const r = await new PayoutRiskAgent().tools.get('check_bank_change_timing').handler({ sellerId: 'SLR-FIX2' });
    expect(r.data.recentBankChange).toBe(true);
  });
});
```

- [ ] **Step 2: Run it to verify it fails**

Run: `npx vitest run backend/agents/specialized/__tests__/ato-profile-fixes.test.js`
Expected: FAIL. `Cannot find module …profile-update-fields.js`. After creating only the helper, the fix 1 test still fails with `recentCriticalChanges: 0` and the fix 2 test with `recentBankChange: false`. Check both reds once by creating the helper first.

- [ ] **Step 3: The helper** — `backend/agents/specialized/profile-update-fields.js`:

```js
// backend/agents/specialized/profile-update-fields.js
/**
 * Which sensitive fields a profile_updates row changed (ATO spec §9 fixes 1 and 2). Seeded rows carry
 * updateType (BANK_CHANGE, …) + fieldChanged (bank, …); live rows spread the request body, where the UI sends a
 * lowercase updateType (bank_change) and a changes object whose keys are not field names. Older callers sent
 * changes.{bankAccount,email,password} or type. All of them map onto one set.
 */
export const SENSITIVE_PROFILE_FIELDS = Object.freeze(['bank', 'email', 'phone', 'password']);
const TYPE_FIELDS = Object.freeze({ BANK_CHANGE: 'bank', EMAIL_CHANGE: 'email', PHONE_CHANGE: 'phone', PASSWORD_CHANGE: 'password' });
const FIELD_ALIASES = Object.freeze({ bank: 'bank', bankaccount: 'bank', bank_account: 'bank', email: 'email', phone: 'phone', password: 'password' });

export function profileUpdateFields(row) {
  const out = new Set();
  if (!row || typeof row !== 'object') return out;
  for (const t of [row.updateType, row.type]) {
    const f = TYPE_FIELDS[String(t || '').toUpperCase()];
    if (f) out.add(f);
  }
  const changed = FIELD_ALIASES[String(row.fieldChanged || '').toLowerCase()];
  if (changed) out.add(changed);
  if (row.changes && typeof row.changes === 'object') {
    for (const [k, v] of Object.entries(row.changes)) {
      const f = FIELD_ALIASES[k.toLowerCase()];
      if (f && v) out.add(f);
    }
  }
  return out;
}
```

- [ ] **Step 4: Fix 1** — `backend/agents/specialized/ato-detection-agent.js`.
  - Add `import { profileUpdateFields } from './profile-update-fields.js';` after the `getThresholdManager` import.
  - Replace lines 247–258 (from `const recentProfileUpdates` through `const recentEmailChange …`) with:

```js
      const recentProfileUpdates = (await db_ops.getAll('profile_updates', 1000, 0) || [])
        .map(r => r.data)
        .filter(r => r && r.sellerId === sellerId && (Date.now() - new Date(r.createdAt)) < 72 * 60 * 60 * 1000);

      // Spec §9 fix 1: rows carry updateType/fieldChanged; profileUpdateFields also honours legacy changes.*.
      const changedFields = recentProfileUpdates.map(profileUpdateFields);
      const criticalChanges = changedFields.filter(f => f.size > 0);

      const mfaEnabled = sellerData.mfaEnabled !== false;
      const recentPasswordChange = changedFields.some(f => f.has('password'));
      const recentBankChange = changedFields.some(f => f.has('bank'));
      const recentEmailChange = changedFields.some(f => f.has('email'));
```

The scoring lines that follow (`let riskScore = 0; …`) and the returned object are unchanged.

- [ ] **Step 5: Fix 2** — `backend/agents/specialized/payout-risk-agent.js`.
  - Add `import { profileUpdateFields } from './profile-update-fields.js';` after the `db_ops` import.
  - In `check_bank_change_timing`, replace the `.filter(u => u.sellerId === sellerId && (u.type || '').toLowerCase().includes('bank'))` line with:

```js
            .filter(u => u.sellerId === sellerId && profileUpdateFields(u).has('bank'))   // spec §9 fix 2 (rows carry updateType)
```

- [ ] **Step 6: Run the tests to verify they pass**

Run: `npx vitest run backend/agents/specialized/__tests__/ato-profile-fixes.test.js`
Expected: PASS (4 tests).

- [ ] **Step 7: Commit**

```bash
git add backend/agents/specialized/profile-update-fields.js backend/agents/specialized/ato-detection-agent.js \
  backend/agents/specialized/payout-risk-agent.js backend/agents/specialized/__tests__/ato-profile-fixes.test.js
git commit -m "fix(ato): read updateType/fieldChanged in the ATO and PayoutRisk agents (spec §9 fixes 1, 2)

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 2: Defect fixes 3 (backend), 4 and 5 — `GET /api/ato`, one ATO weight constant, dead code removed

**Files:**
- Create: `backend/services/risk-profile/weights.js`
- Modify:
  - `backend/services/risk-profile/index.js:19-32`
  - `backend/services/risk-profile/emit-event.js:6-29`
  - `backend/services/business/seller-ato/index.js` (add `GET /` before `GET /events`; delete lines 267–351, the comment `// Helper function for ATO evaluation` and `performATOEvaluation`)
- Test:
  - `backend/services/risk-profile/__tests__/ato-weight.test.js` (create)
  - `backend/services/business/__tests__/seller-ato-router.test.js` (create)

**Interfaces:**
- Consumes: nothing new.
- Produces:
  - `ATO_DOMAIN_WEIGHT = 0.14` (`risk-profile/weights.js`).
  - Named export `DOMAIN_WEIGHTS` from both `risk-profile/index.js` and `risk-profile/emit-event.js`.
  - `GET /api/ato?limit=1..200&offset>=0` → `{ success: true, data: [{ eventId, sellerId, eventType, riskLevel, riskScore, outcome, timestamp }], pagination: { limit, offset, total } }`, newest first. Used by Task 11.
  - `POST /api/ato/evaluate` unchanged: 202 `{ success, correlationId, eventId, status: 'EVALUATING', message }`.

- [ ] **Step 1: Write the failing tests**

`backend/services/risk-profile/__tests__/ato-weight.test.js`:

```js
// Spec §9 fix 4 / decision 8: one canonical ATO weight (0.14) shared by the risk-profile router and emitRiskEvent.
import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'fs';

vi.mock('../../../shared/common/database.js', () => ({ db_ops: {} }));
vi.mock('../../../agents/core/knowledge-base.js', () => ({ getKnowledgeBase: () => ({}) }));

const { ATO_DOMAIN_WEIGHT } = await import('../weights.js');
const emit = await import('../emit-event.js');
const router = await import('../index.js');
const src = (f) => readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');

describe('ATO domain weight', () => {
  it('is 0.14 in both weight tables', () => {
    expect(ATO_DOMAIN_WEIGHT).toBe(0.14);
    expect(emit.DOMAIN_WEIGHTS.ato).toBe(0.14);
    expect(router.DOMAIN_WEIGHTS.ato).toBe(0.14);
  });
  it('both tables import the constant instead of a literal', () => {
    for (const f of ['index.js', 'emit-event.js']) {
      expect(src(f)).toContain("import { ATO_DOMAIN_WEIGHT } from './weights.js'");
      expect(src(f)).toMatch(/\bato:\s*ATO_DOMAIN_WEIGHT\b/);
      expect(src(f)).not.toMatch(/\bato:\s*0\.\d+/);
    }
  });
});
```

`backend/services/business/__tests__/seller-ato-router.test.js`:

```js
// Seller-ATO router (spec §9 fixes 3 and 5; R1): new paginated GET /, /evaluate unchanged, dead helper removed.
// db_ops, the agent, emitRiskEvent and the event bus are stubbed (no network, no LLM).
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import express from 'express';
import { readFileSync } from 'fs';

const state = vi.hoisted(() => ({ tables: new Map(), emitted: [], agentResult: null }));
const table = (t) => { if (!state.tables.has(t)) state.tables.set(t, new Map()); return state.tables.get(t); };
vi.mock('../../../shared/common/database.js', () => ({
  db_ops: {
    getAll: async (t, limit = 100, offset = 0) => [...table(t).values()].reverse().slice(offset, offset + limit).map(data => ({ data })),
    getById: async (t, _pk, id) => (table(t).has(id) ? { data: table(t).get(id) } : null),
    insert: async (t, _pk, id, data) => { table(t).set(id, data); },
    update: async (t, _pk, id, data) => { table(t).set(id, data); },
    count: async (t) => table(t).size
  }
}));
vi.mock('../../../agents/specialized/ato-detection-agent.js', () => ({ getATODetectionAgent: () => ({ reason: async () => state.agentResult }) }));
vi.mock('../../risk-profile/emit-event.js', () => ({ emitRiskEvent: (e) => { state.emitted.push(e); } }));
vi.mock('../../../gateway/websocket/event-bus.js', () => ({ getEventBus: () => ({ publish: () => {} }) }));

const { default: atoRouter } = await import('../seller-ato/index.js');
let server, base;
const flush = async () => { for (let i = 0; i < 10; i++) await new Promise(r => setImmediate(r)); };

beforeAll(() => {
  const app = express();
  app.use(express.json());
  app.use('/api/ato', atoRouter);
  server = app.listen(0);
  base = `http://127.0.0.1:${server.address().port}/api/ato`;
});
afterAll(() => server.close());
beforeEach(() => { state.tables.clear(); state.emitted.length = 0; });

describe('GET /api/ato (fix 3)', () => {
  it('returns paginated summaries without device or location fields', async () => {
    for (let i = 1; i <= 3; i++) {
      table('ato_events').set(`ATO-${i}`, { eventId: `ATO-${i}`, sellerId: 'SLR-1', eventType: 'LOGIN_ATTEMPT', riskLevel: 'LOW', riskScore: i, outcome: 'ALLOWED', timestamp: `2026-12-0${i}T00:00:00.000Z`, deviceInfo: { fingerprint: 'FP-SECRET' }, location: { ip: '10.0.0.1' } });
    }
    const res = await fetch(`${base}?limit=2&offset=0`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.pagination).toEqual({ limit: 2, offset: 0, total: 3 });
    expect(body.data.map(e => e.eventId)).toEqual(['ATO-3', 'ATO-2']);
    expect(Object.keys(body.data[0]).sort()).toEqual(['eventId', 'eventType', 'outcome', 'riskLevel', 'riskScore', 'sellerId', 'timestamp']);
    expect(JSON.stringify(body)).not.toMatch(/FP-SECRET|10\.0\.0\.1/);
  });
  it('clamps limit and offset', async () => {
    const body = await (await fetch(`${base}?limit=9999&offset=-5`)).json();
    expect(body.pagination).toMatchObject({ limit: 200, offset: 0 });
  });
});

describe('POST /api/ato/evaluate is unchanged (R1)', () => {
  it('answers 202 with the same keys and still records the decision, risk event and case', async () => {
    table('sellers').set('SLR-1', { sellerId: 'SLR-1' });
    state.agentResult = { result: { recommendation: { action: 'BLOCK', reason: 'r' }, overallRisk: { score: 82 }, reasoning: 'why', agentId: 'ATO_DETECTION' } };
    const res = await fetch(`${base}/evaluate`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sellerId: 'SLR-1', eventType: 'LOGIN_ATTEMPT', deviceInfo: { fingerprint: 'f' }, location: { country: 'US' } }) });
    expect(res.status).toBe(202);
    const body = await res.json();
    expect(Object.keys(body).sort()).toEqual(['correlationId', 'eventId', 'message', 'status', 'success']);
    expect(body.status).toBe('EVALUATING');
    await flush();
    const ev = table('ato_events').get(body.eventId);
    expect(ev).toMatchObject({ outcome: 'BLOCKED', riskLevel: 'CRITICAL', riskScore: 82 });
    expect(state.emitted).toEqual([expect.objectContaining({ sellerId: 'SLR-1', domain: 'ato', eventType: 'ATO_BLOCKED', riskScore: 82 })]);
    expect([...table('cases').values()]).toEqual([expect.objectContaining({ entityId: body.eventId, decision: 'BLOCK', priority: 'CRITICAL' })]);
  });
  it('404s for an unknown seller', async () => {
    const res = await fetch(`${base}/evaluate`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sellerId: 'NOPE' }) });
    expect(res.status).toBe(404);
  });
});

describe('dead code (fix 5)', () => {
  it('performATOEvaluation is gone', () => {
    expect(readFileSync(new URL('../seller-ato/index.js', import.meta.url), 'utf8')).not.toContain('performATOEvaluation');
  });
});
```

- [ ] **Step 2: Run them to verify they fail**

Run: `npx vitest run backend/services/risk-profile/__tests__/ato-weight.test.js backend/services/business/__tests__/seller-ato-router.test.js`
Expected: FAIL:
- `Cannot find module '../weights.js'`;
- `GET /api/ato` 404 (`res.status` 404, not 200);
- the dead-code test fails.

The `/evaluate` tests already pass; they pin R1.

- [ ] **Step 3: Fix 4** — create `backend/services/risk-profile/weights.js`:

```js
// backend/services/risk-profile/weights.js
/** Canonical ATO domain weight (ATO spec §9 fix 4, decision 8): one constant for the risk-profile router and emitRiskEvent. */
export const ATO_DOMAIN_WEIGHT = 0.14;
```

`backend/services/risk-profile/index.js`:
- Add `import { ATO_DOMAIN_WEIGHT } from './weights.js';` after the knowledge-base import.
- Change `const DOMAIN_WEIGHTS = {` to `export const DOMAIN_WEIGHTS = {`.
- Change the line `ato: 0.14,` to `ato: ATO_DOMAIN_WEIGHT,`.

`backend/services/risk-profile/emit-event.js`:
- Add `import { ATO_DOMAIN_WEIGHT } from './weights.js';` after the `db_ops` import.
- Change `const DOMAIN_WEIGHTS = {` to `export const DOMAIN_WEIGHTS = {`.
- Change `ato:                0.12,` to `ato:                ATO_DOMAIN_WEIGHT,   // spec §9 fix 4 (was 0.12)`.

- [ ] **Step 4: Fixes 3 and 5** — `backend/services/business/seller-ato/index.js`.

Insert before `// Get all ATO events`:

```js
// List ATO evaluations, newest first (ATO spec §9 fix 3; used by the ATO Overview). Device and location details
// are not returned here: they stay on the existing per-event routes.
router.get('/', async (req, res) => {
  try {
    const limit = Math.min(200, Math.max(1, parseInt(req.query.limit, 10) || 50));
    const offset = Math.max(0, parseInt(req.query.offset, 10) || 0);
    const rows = await db_ops.getAll('ato_events', limit, offset);
    const data = rows.map(r => r.data).filter(Boolean).map(e => ({
      eventId: e.eventId, sellerId: e.sellerId, eventType: e.eventType, riskLevel: e.riskLevel,
      riskScore: e.riskScore ?? null, outcome: e.outcome, timestamp: e.timestamp
    }));
    res.json({ success: true, data, pagination: { limit, offset, total: await db_ops.count('ato_events') } });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

```

Then delete the block from `// Helper function for ATO evaluation` through the closing `}` of `performATOEvaluation`, the line before `function calculateDeviceTrust(events) {`. `calculateDeviceTrust` stays, because `/device/:fingerprint/trust` uses it.

- [ ] **Step 5: Run the tests to verify they pass**

Run: `npx vitest run backend/services/risk-profile/__tests__/ato-weight.test.js backend/services/business/__tests__/seller-ato-router.test.js`
Expected: PASS (2 + 5 tests).

- [ ] **Step 6: Commit**

```bash
git add backend/services/risk-profile/weights.js backend/services/risk-profile/index.js backend/services/risk-profile/emit-event.js \
  backend/services/risk-profile/__tests__/ato-weight.test.js backend/services/business/seller-ato/index.js \
  backend/services/business/__tests__/seller-ato-router.test.js
git commit -m "fix(ato): GET /api/ato list, one ATO weight constant (0.14), remove dead performATOEvaluation (spec §9 fixes 3-5)

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 3: Migration 022 (seven identity tables, journal guard) and the missing-table helper

**Files:**
- Create: `backend/shared/common/migrations/022-ato-identity.js`, `backend/shared/common/migrations/022-ato-identity.pg.sql`, `backend/services/ato/tables.js`
- Modify: `backend/shared/common/migrations/index.js`, `backend/shared/common/init-postgres.sql`, `backend/shared/common/database.js` (id-field map only)
- Test: `backend/services/ato/__tests__/migration-022.test.js` (create)

**Interfaces:**
- Consumes: nothing new.
- Produces:
  - Tables (pk): `seller_identities (seller_id)`, `auth_devices (device_id)`, `auth_sessions (session_id)`, `auth_events (event_id)`, `account_change_journal (entry_id)`, `ip_reputation (ip)`, `ato_ground_truth (label_id)`.
  - Journal guard: function `account_change_journal_guard()`, triggers `account_change_journal_guard` (`UPDATE`/`DELETE`; delete allowed only when `data->>'simulated' = 'true'`) and `account_change_journal_no_truncate`.
  - Migration exports `TABLES`, `default { up, down }`.
  - `tables.js`: `ATO_TABLES` (table → pk), `isMissingAtoTable(err) -> boolean`.

- [ ] **Step 1: Write the failing test** — `backend/services/ato/__tests__/migration-022.test.js`:

```js
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import migration, { TABLES } from '../../../shared/common/migrations/022-ato-identity.js';
import { ATO_TABLES, isMissingAtoTable } from '../tables.js';

const EXPECTED = {
  seller_identities: 'seller_id', auth_devices: 'device_id', auth_sessions: 'session_id', auth_events: 'event_id',
  account_change_journal: 'entry_id', ip_reputation: 'ip', ato_ground_truth: 'label_id'
};
const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const PG_INDEXES = [
  "CREATE INDEX IF NOT EXISTS idx_auth_events_seller_ts ON auth_events ((data->>'sellerId'), (data->>'ts'));",
  "CREATE INDEX IF NOT EXISTS idx_auth_events_ip_ts ON auth_events ((data->>'ip'), (data->>'ts'));",
  "CREATE INDEX IF NOT EXISTS idx_auth_events_device_ts ON auth_events ((data->>'deviceId'), (data->>'ts'));",
  "CREATE INDEX IF NOT EXISTS idx_auth_events_type_ts ON auth_events ((data->>'type'), (data->>'ts'));",
  "CREATE INDEX IF NOT EXISTS idx_auth_events_run ON auth_events ((data->>'runId'));",
  "CREATE INDEX IF NOT EXISTS idx_ip_reputation_runs ON ip_reputation USING gin ((data->'runIds'));",
  "CREATE INDEX IF NOT EXISTS idx_ato_ground_truth_run ON ato_ground_truth ((data->>'runId'));"
];

describe('022-ato-identity migration', () => {
  it('creates the seven tables with their indexes and the journal guard triggers (SQLite twin)', () => {
    const sql = [];
    migration.up({ exec: (s) => sql.push(s) });
    const all = sql.join('\n');
    expect(TABLES).toEqual(EXPECTED);
    for (const [t, pk] of Object.entries(EXPECTED)) expect(all).toMatch(new RegExp(`CREATE TABLE IF NOT EXISTS ${t}\\s*\\(\\s*${pk} TEXT PRIMARY KEY`));
    expect(all).toContain("CREATE INDEX IF NOT EXISTS idx_auth_events_seller_ts ON auth_events (json_extract(data, '$.sellerId'), json_extract(data, '$.ts'))");
    expect(all).toMatch(/CREATE TRIGGER IF NOT EXISTS account_change_journal_no_update BEFORE UPDATE ON account_change_journal/);
    expect(all).toMatch(/CREATE TRIGGER IF NOT EXISTS account_change_journal_no_delete BEFORE DELETE ON account_change_journal WHEN json_extract\(OLD\.data, '\$\.simulated'\) IS NOT 1/);
    const down = [];
    migration.down({ exec: (s) => down.push(s) });
    for (const t of Object.keys(EXPECTED)) expect(down.join('\n')).toContain(`DROP TABLE IF EXISTS ${t}`);
  });

  it('the Postgres twin and init-postgres.sql carry the same tables, indexes, guard function and triggers', () => {
    const pg = read('../../../shared/common/migrations/022-ato-identity.pg.sql');
    const init = read('../../../shared/common/init-postgres.sql');
    for (const text of [pg, init]) {
      for (const t of Object.keys(EXPECTED)) expect(text).toContain(`CREATE TABLE IF NOT EXISTS ${t} (`);
      for (const idx of PG_INDEXES) expect(text).toContain(idx);
      expect(text).toContain('CREATE OR REPLACE FUNCTION account_change_journal_guard() RETURNS trigger');
      expect(text).toContain("IF TG_OP = 'DELETE' AND OLD.data->>'simulated' = 'true' THEN");
      expect(text).toContain('CREATE OR REPLACE TRIGGER account_change_journal_guard BEFORE UPDATE OR DELETE ON account_change_journal FOR EACH ROW EXECUTE FUNCTION account_change_journal_guard();');
      expect(text).toContain('CREATE OR REPLACE TRIGGER account_change_journal_no_truncate BEFORE TRUNCATE ON account_change_journal FOR EACH STATEMENT EXECUTE FUNCTION account_change_journal_guard();');
    }
    expect(init.indexOf('-- ATO identity (migration 022)')).toBeGreaterThan(init.indexOf('-- AI Trust & Safety phase e (migration 021)'));
    expect(init.indexOf('-- ATO identity (migration 022)')).toBeLessThan(init.indexOf('CREATE TABLE IF NOT EXISTS schema_migrations'));
  });

  it('is registered as 022 and the id-field map knows every table', () => {
    expect(read('../../../shared/common/migrations/index.js')).toContain("{ version: '022', name: 'ato-identity', migration: atoIdentity }");
    const db = read('../../../shared/common/database.js');
    for (const [t, pk] of Object.entries(EXPECTED)) expect(db).toContain(`${t}: '${pk}'`);
  });

  it('isMissingAtoTable recognises a missing ATO table and nothing else', () => {
    expect(ATO_TABLES).toEqual(EXPECTED);
    expect(isMissingAtoTable({ code: '42P01' })).toBe(true);
    expect(isMissingAtoTable(new Error('relation "auth_events" does not exist'))).toBe(true);
    expect(isMissingAtoTable(new Error('no such table: seller_identities'))).toBe(true);
    expect(isMissingAtoTable(new Error('relation "listings" does not exist'))).toBe(false);
    expect(isMissingAtoTable(new Error('connection refused'))).toBe(false);
  });
});
```

- [ ] **Step 2: Run it to verify it fails**

Run: `npx vitest run backend/services/ato/__tests__/migration-022.test.js`
Expected: FAIL (`Cannot find module …022-ato-identity.js`).

- [ ] **Step 3: The migration (SQLite twin)** — `backend/shared/common/migrations/022-ato-identity.js`:

```js
/**
 * 022 — ATO identity layer (docs/superpowers/specs/2026-12-12-ato-design.md §4): seller_identities, auth_devices,
 * auth_sessions, auth_events, account_change_journal, ip_reputation, ato_ground_truth. Idempotent.
 * account_change_journal is append-only below the application (plan ATO-1 ruling 7): UPDATE and TRUNCATE are always
 * rejected; DELETE only for simulated rows (simulator cleanup, R2). The Postgres twin is 022-ato-identity.pg.sql
 * (also folded into init-postgres.sql); apply it to an existing volume with:
 *   docker exec -i fraud-detection-dashboard-postgres-1 psql -U fraud_user -d fraud_detection < backend/shared/common/migrations/022-ato-identity.pg.sql
 */
export const TABLES = {
  seller_identities: 'seller_id',
  auth_devices: 'device_id',
  auth_sessions: 'session_id',
  auth_events: 'event_id',
  account_change_journal: 'entry_id',
  ip_reputation: 'ip',
  ato_ground_truth: 'label_id'
};

const j = (f) => `json_extract(data, '$.${f}')`;
const SQLITE_INDEXES = [
  `CREATE INDEX IF NOT EXISTS idx_seller_identities_run ON seller_identities (${j('runId')})`,
  `CREATE INDEX IF NOT EXISTS idx_auth_devices_seller ON auth_devices (${j('sellerId')})`,
  `CREATE INDEX IF NOT EXISTS idx_auth_devices_run ON auth_devices (${j('runId')})`,
  `CREATE INDEX IF NOT EXISTS idx_auth_sessions_seller_created ON auth_sessions (${j('sellerId')}, ${j('createdAt')})`,
  `CREATE INDEX IF NOT EXISTS idx_auth_sessions_run ON auth_sessions (${j('runId')})`,
  `CREATE INDEX IF NOT EXISTS idx_auth_events_seller_ts ON auth_events (${j('sellerId')}, ${j('ts')})`,
  `CREATE INDEX IF NOT EXISTS idx_auth_events_ip_ts ON auth_events (${j('ip')}, ${j('ts')})`,
  `CREATE INDEX IF NOT EXISTS idx_auth_events_device_ts ON auth_events (${j('deviceId')}, ${j('ts')})`,
  `CREATE INDEX IF NOT EXISTS idx_auth_events_type_ts ON auth_events (${j('type')}, ${j('ts')})`,
  `CREATE INDEX IF NOT EXISTS idx_auth_events_ts ON auth_events (${j('ts')})`,
  `CREATE INDEX IF NOT EXISTS idx_auth_events_run ON auth_events (${j('runId')})`,
  `CREATE INDEX IF NOT EXISTS idx_account_change_journal_seller_ts ON account_change_journal (${j('sellerId')}, ${j('ts')})`,
  `CREATE INDEX IF NOT EXISTS idx_account_change_journal_run ON account_change_journal (${j('runId')})`,
  `CREATE INDEX IF NOT EXISTS idx_ato_ground_truth_run ON ato_ground_truth (${j('runId')})`
];
const SQLITE_TRIGGERS = [
  "CREATE TRIGGER IF NOT EXISTS account_change_journal_no_update BEFORE UPDATE ON account_change_journal BEGIN SELECT RAISE(ABORT, 'account_change_journal is append-only'); END",
  "CREATE TRIGGER IF NOT EXISTS account_change_journal_no_delete BEFORE DELETE ON account_change_journal WHEN json_extract(OLD.data, '$.simulated') IS NOT 1 BEGIN SELECT RAISE(ABORT, 'account_change_journal is append-only'); END"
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
  for (const sql of SQLITE_TRIGGERS) db.exec(sql);
};

export const down = (db) => {
  db.exec('DROP TRIGGER IF EXISTS account_change_journal_no_update');
  db.exec('DROP TRIGGER IF EXISTS account_change_journal_no_delete');
  for (const sql of SQLITE_INDEXES) db.exec(`DROP INDEX IF EXISTS ${sql.match(/EXISTS (\w+) ON/)[1]}`);
  for (const table of Object.keys(TABLES)) db.exec(`DROP TABLE IF EXISTS ${table}`);
};

export default { up, down };
```

- [ ] **Step 4: The Postgres twin** — `backend/shared/common/migrations/022-ato-identity.pg.sql`.

Append the same block (without its first two comment lines) to `init-postgres.sql`, right after the 021 block (after the line `CREATE OR REPLACE TRIGGER safety_audit_log_no_truncate …`) and before `CREATE TABLE IF NOT EXISTS schema_migrations`. Put it under the comment `-- ATO identity (migration 022): identities, devices, sessions, auth events, change journal (append-only), IP reputation, ground truth`.

```sql
-- 022 (Postgres): ATO identity layer — seller_identities, auth_devices, auth_sessions, auth_events,
-- account_change_journal (append-only; simulated rows deletable for cleanup), ip_reputation, ato_ground_truth. Idempotent (PG >= 14).
CREATE TABLE IF NOT EXISTS seller_identities (
    seller_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS auth_devices (
    device_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS auth_sessions (
    session_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS auth_events (
    event_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS account_change_journal (
    entry_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS ip_reputation (
    ip TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS ato_ground_truth (
    label_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_seller_identities_run ON seller_identities ((data->>'runId'));
CREATE INDEX IF NOT EXISTS idx_auth_devices_seller ON auth_devices ((data->>'sellerId'));
CREATE INDEX IF NOT EXISTS idx_auth_devices_run ON auth_devices ((data->>'runId'));
CREATE INDEX IF NOT EXISTS idx_auth_sessions_seller_created ON auth_sessions ((data->>'sellerId'), (data->>'createdAt'));
CREATE INDEX IF NOT EXISTS idx_auth_sessions_run ON auth_sessions ((data->>'runId'));
CREATE INDEX IF NOT EXISTS idx_auth_events_seller_ts ON auth_events ((data->>'sellerId'), (data->>'ts'));
CREATE INDEX IF NOT EXISTS idx_auth_events_ip_ts ON auth_events ((data->>'ip'), (data->>'ts'));
CREATE INDEX IF NOT EXISTS idx_auth_events_device_ts ON auth_events ((data->>'deviceId'), (data->>'ts'));
CREATE INDEX IF NOT EXISTS idx_auth_events_type_ts ON auth_events ((data->>'type'), (data->>'ts'));
CREATE INDEX IF NOT EXISTS idx_auth_events_ts ON auth_events ((data->>'ts'));
CREATE INDEX IF NOT EXISTS idx_auth_events_run ON auth_events ((data->>'runId'));
CREATE INDEX IF NOT EXISTS idx_account_change_journal_seller_ts ON account_change_journal ((data->>'sellerId'), (data->>'ts'));
CREATE INDEX IF NOT EXISTS idx_account_change_journal_run ON account_change_journal ((data->>'runId'));
CREATE INDEX IF NOT EXISTS idx_ip_reputation_runs ON ip_reputation USING gin ((data->'runIds'));
CREATE INDEX IF NOT EXISTS idx_ato_ground_truth_run ON ato_ground_truth ((data->>'runId'));
CREATE OR REPLACE FUNCTION account_change_journal_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' AND OLD.data->>'simulated' = 'true' THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'account_change_journal is append-only (% rejected)', TG_OP;
END;
$$;
CREATE OR REPLACE TRIGGER account_change_journal_guard BEFORE UPDATE OR DELETE ON account_change_journal FOR EACH ROW EXECUTE FUNCTION account_change_journal_guard();
CREATE OR REPLACE TRIGGER account_change_journal_no_truncate BEFORE TRUNCATE ON account_change_journal FOR EACH STATEMENT EXECUTE FUNCTION account_change_journal_guard();
```

`backend/shared/common/migrations/index.js`: add `import atoIdentity from './022-ato-identity.js';` after the 021 import. Add `{ version: '022', name: 'ato-identity', migration: atoIdentity }` after the 021 entry, with a comma after the 021 entry.

`backend/shared/common/database.js` id-field map: replace `    safety_reviewers: 'reviewer_id'` with

```js
    safety_reviewers: 'reviewer_id',
    seller_identities: 'seller_id',
    auth_devices: 'device_id',
    auth_sessions: 'session_id',
    auth_events: 'event_id',
    account_change_journal: 'entry_id',
    ip_reputation: 'ip',
    ato_ground_truth: 'label_id'
```

- [ ] **Step 5: The missing-table helper** — `backend/services/ato/tables.js`:

```js
// backend/services/ato/tables.js
/** ATO-1 tables (migration 022). Boot never fails without them (R4): ingestion reports migration_022_missing, routes answer 503. */
export const ATO_TABLES = Object.freeze({
  seller_identities: 'seller_id',
  auth_devices: 'device_id',
  auth_sessions: 'session_id',
  auth_events: 'event_id',
  account_change_journal: 'entry_id',
  ip_reputation: 'ip',
  ato_ground_truth: 'label_id'
});
const NAMES = new RegExp(`\\b(${Object.keys(ATO_TABLES).join('|')})\\b`);

export function isMissingAtoTable(err) {
  if (err?.code === '42P01') return true;
  const msg = String(err?.message || '');
  return NAMES.test(msg) && /(does not exist|no such table)/i.test(msg);
}
```

- [ ] **Step 6: Run the tests to verify they pass**

Run: `npx vitest run backend/services/ato/__tests__/migration-022.test.js backend/agents/core/safety/__tests__/migration-e.test.js`
Expected: PASS (2 files; the 021 test still passes with the 022 block after it).

- [ ] **Step 7: Commit**

```bash
git add backend/shared/common/migrations/022-ato-identity.js backend/shared/common/migrations/022-ato-identity.pg.sql \
  backend/shared/common/migrations/index.js backend/shared/common/init-postgres.sql backend/shared/common/database.js \
  backend/services/ato/tables.js backend/services/ato/__tests__/migration-022.test.js
git commit -m "feat(ato): migration 022 (identity tables, append-only change journal guard)

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---
### Task 4: Domain-neutral core primitives — geo, stores, append-only change journal, import-boundary test

**Files:**
- Create in `backend/agents/core/account-security/`: `fields.js`, `geo.js`, `event-types.js`, `events.js`, `sessions.js`, `devices.js`, `journal.js`, `ip-reputation.js`, `__tests__/helpers/import-scan.js`
- Modify: `backend/agents/core/safety/__tests__/helpers/fake-query-db.js` (two clauses, append-only delete predicate)
- Test (create in `backend/agents/core/account-security/__tests__/`): `geo.test.js`, `stores.test.js`, `journal.test.js`, `import-boundary.test.js`

**Interfaces:**
- Consumes: `fakeQueryDb` (phase e helper, extended here).
- Produces (all ES exports; `getDb` returns a db_ops-shaped object):
  - `fields.js`: `assertField(name) -> name` (throws unless `/^[A-Za-z][A-Za-z0-9]{0,31}$/`), `isIsoTs(v) -> boolean` (exactly `YYYY-MM-DDTHH:MM:SS.mmmZ`, parseable), `rowData(row) -> object|null`.
  - `geo.js`: `CITIES` (frozen `{ name, country, lat, lon }[]`), `EARTH_RADIUS_KM = 6371.0088`, `cityGeo(country, name) -> { name, country, lat, lon } | null`, `citiesIn(country) -> city[]`, `haversineKm(a, b) -> number` (`a`, `b` have `lat`, `lon`).
  - `event-types.js`: `AUTH_EVENT_TYPES` (14 spec types), `CHANGE_EVENT_FIELDS = { EMAIL_CHANGED: 'email', PHONE_CHANGED: 'phone', MFA_RESET: 'mfa', BANK_CHANGED: 'bank' }`, `MFA_METHODS = ['totp','sms','push']`, `EVENT_OUTCOMES = ['success','failure','denied','timeout']`, `EVENT_CHANNELS = ['web','mobile','support','api']`.
  - `EventStore({ getDb, accountField = 'accountId' })` (table `auth_events`, pk `event_id`):
    - `get(eventId)`, `insert(event)`;
    - `count({ by: 'account'|'ip'|'device', key, type, sinceIso, untilIso, cap = 1000 }) -> number` (`sinceIso` ≤ ts < `untilIso`);
    - `list({ by, key, type = null, sinceIso = null, untilIso = null, limit = 200, order = 'asc' }) -> event[]`;
    - `listWindow({ sinceIso, untilIso = null, limit = 20000 }) -> { events, truncated }`;
    - `listByRun(runId, limit = 1000) -> event[]`.
  - `SessionStore({ getDb, accountField })` (table `auth_sessions`, pk `session_id`): `get(id)`, `save(session)`, `previous(accountId, beforeIso, excludeSessionId = null) -> session|null` (latest `createdAt` < `beforeIso`), `listByAccount(accountId, limit = 200)` (newest first).
  - `DeviceStore({ getDb, accountField })` (table `auth_devices`, pk `device_id`): `get(id)`, `save(device)`, `listByAccount(accountId, limit = 100)` (newest `lastSeen` first), static `trustOf(device) -> 'new'|'known'|'trusted'`. Also `deviceIdFor(accountId, fingerprint) -> 64-hex sha256 of \`${accountId}:${fingerprint}\``.
  - `ChangeJournal({ getDb, accountField, actors = ['owner','analyst','system'] })` (table `account_change_journal`, pk `entry_id`):
    - `append(entry) -> entry` (throws `code: 'journal_entry_exists'` / `'invalid_journal_entry'`);
    - `list(accountId, { sinceIso = null, untilIso = null, limit = 200 } = {})` (ts ascending);
    - `latest(accountId, field, beforeIso) -> entry|null`;
    - `count(accountId, sinceIso, untilIso) -> number`;
    - and nothing else. Also `JOURNAL_FIELDS = ['email','phone','mfa','bank']`.
  - `IpReputationStore({ getDb })` (table `ip_reputation`, pk `ip`): `get(ip)`, `save(rep)` (validates `networkType ∈ NETWORK_TYPES`, integer `abuseScore` 0–100). Also `NETWORK_TYPES = ['residential','mobile','hosting','vpn','tor']`.
  - `__tests__/helpers/import-scan.js`: `BACKEND` (absolute path of `backend/`), `listSourceFiles(dir, { exclude = [] }) -> string[]` (`.js`/`.mjs`/`.json`, skipping `node_modules` and `__tests__`), `findImports(source) -> string[]`, `resolveImport(fromFile, specifier) -> string|null` (relative specifiers only).
  - `fakeQueryDb` additions: clause `data->>'f' < ?`, clause `data->'f' @> ?::jsonb` (array contains every element of the JSON array param), `appendOnly` entries may be `{ table, allowDelete: (data) => boolean }`.

- [ ] **Step 1: Extend the shared fake db** — `backend/agents/core/safety/__tests__/helpers/fake-query-db.js`.

Add to `CLAUSES` (after the `>=` entry):

```js
  [new RegExp(`^${FIELD} < \\?$`), (m) => ({ fields: [m[1]], op: 'lt', arity: 1 })],
  [/^data->'(\w+)' @> \?::jsonb$/, (m) => ({ fields: [m[1]], op: 'contains', arity: 1 })],
```

In `fakeQueryDb`, add after `const t = …`:

```js
  const appendOnlyRule = (n) => appendOnly.map(a => (typeof a === 'string' ? { table: a } : a)).find(a => a.table === n) || null;
```

Replace the insert guard `if (appendOnly.includes(n) && t(n).has(id))` with `if (appendOnlyRule(n) && t(n).has(id))`.

Replace the `delete` implementation with:

```js
    delete: async (n, _pk, id) => {
      calls.push({ op: 'delete', table: n });
      const rule = appendOnlyRule(n);
      if (rule && !(rule.allowDelete && t(n).has(id) && rule.allowDelete(t(n).get(id).data))) throw Object.assign(new Error(`${n} is append-only (DELETE rejected)`), { code: 'P0001' });
      t(n).delete(id);
    },
```

In the `query` filter callback, first line inside `clauses.every((c) => {`, after `i += c.arity;`, add:

```js
          if (c.op === 'contains') { const arr = data[c.fields[0]]; const want = JSON.parse(String(args[0])); return Array.isArray(arr) && want.every(x => arr.includes(x)); }
```

and after the `gte` line add `if (c.op === 'lt') return s !== null && s < String(args[0]);`.

Run: `npx vitest run backend/agents/core/safety backend/services/trust-safety`
Expected: PASS, the same counts as before (the change is additive).

- [ ] **Step 2: Write the failing tests**

`backend/agents/core/account-security/__tests__/geo.test.js`:

```js
import { describe, it, expect } from 'vitest';
import { CITIES, cityGeo, citiesIn, haversineKm, EARTH_RADIUS_KM } from '../geo.js';

describe('geo (R6: static table, no network)', () => {
  it('haversine matches known great-circle distances (R = 6371.0088 km)', () => {
    const L = cityGeo('UK', 'London'), P = cityGeo('FR', 'Paris'), N = cityGeo('US', 'New York'), A = cityGeo('US', 'Los Angeles');
    expect(EARTH_RADIUS_KM).toBe(6371.0088);
    expect(haversineKm(L, P)).toBeCloseTo(343.6, 0);
    expect(haversineKm(N, A)).toBeCloseTo(3935.8, 0);
    expect(haversineKm(cityGeo('AU', 'Sydney'), cityGeo('JP', 'Tokyo'))).toBeCloseTo(7825.8, 0);
    expect(haversineKm(L, L)).toBe(0);
    expect(haversineKm(L, P)).toBeCloseTo(haversineKm(P, L), 9);
  });
  it('covers every seed seller country and has unique, valid entries', () => {
    for (const c of ['US', 'UK', 'CA', 'DE', 'FR', 'JP', 'AU', 'IN', 'BR', 'MX']) expect(citiesIn(c).length).toBeGreaterThanOrEqual(2);
    const keys = CITIES.map(c => `${c.country}:${c.name}`);
    expect(new Set(keys).size).toBe(keys.length);
    for (const c of CITIES) { expect(c.lat).toBeGreaterThanOrEqual(-90); expect(c.lat).toBeLessThanOrEqual(90); expect(c.lon).toBeGreaterThanOrEqual(-180); expect(c.lon).toBeLessThanOrEqual(180); expect(c.country).toMatch(/^[A-Z]{2}$/); }
    expect(Object.isFrozen(CITIES)).toBe(true);
  });
  it('cityGeo is exact-match only', () => {
    expect(cityGeo('UK', 'london')).toBeNull();
    expect(cityGeo('XX', 'London')).toBeNull();
  });
});
```

`backend/agents/core/account-security/__tests__/stores.test.js`:

```js
import { describe, it, expect } from 'vitest';
import { fakeQueryDb } from '../../safety/__tests__/helpers/fake-query-db.js';
import { EventStore } from '../events.js';
import { SessionStore } from '../sessions.js';
import { DeviceStore, deviceIdFor } from '../devices.js';
import { IpReputationStore } from '../ip-reputation.js';
import { assertField, isIsoTs } from '../fields.js';

const ev = (i, over = {}) => ({ eventId: `E${i}`, type: 'LOGIN_FAILED', acct: 'A1', ip: '198.19.0.1', deviceId: 'D1', ts: `2026-12-10T10:${String(i).padStart(2, '0')}:00.000Z`, runId: 'R1', ...over });

describe('fields', () => {
  it('validates identifiers and timestamps', () => {
    expect(assertField('sellerId')).toBe('sellerId');
    expect(() => assertField("x' OR 1=1")).toThrow();
    expect(isIsoTs('2026-12-10T10:00:00.000Z')).toBe(true);
    expect(isIsoTs('2026-12-10T10:00:00Z')).toBe(false);
    expect(isIsoTs('2026-13-10T10:00:00.000Z')).toBe(false);
  });
});

describe('EventStore', () => {
  it('counts by account, ip and device inside [since, until) with indexed queries', async () => {
    const db = fakeQueryDb();
    const s = new EventStore({ getDb: () => db, accountField: 'acct' });
    for (let i = 0; i < 6; i++) await s.insert(ev(i));
    await s.insert(ev(7, { type: 'LOGIN_SUCCESS' }));
    await s.insert(ev(8, { acct: 'A2', ip: '198.19.0.2', deviceId: 'D2' }));
    const w = { type: 'LOGIN_FAILED', sinceIso: '2026-12-10T10:01:00.000Z', untilIso: '2026-12-10T10:05:00.000Z' };
    expect(await s.count({ by: 'account', key: 'A1', ...w })).toBe(4);   // minutes 1..4
    expect(await s.count({ by: 'ip', key: '198.19.0.1', ...w })).toBe(4);
    expect(await s.count({ by: 'device', key: 'D2', ...w, untilIso: '2026-12-10T11:00:00.000Z' })).toBe(1);
    expect(db.calls.some(c => c.op === 'getAll')).toBe(false);
    expect(db.calls.find(c => c.op === 'query').where).toBe("data->>'acct' = ? AND data->>'type' = ? AND data->>'ts' >= ? AND data->>'ts' < ?");
  });
  it('lists ordered by ts, by run, and by window with a truncation flag', async () => {
    const db = fakeQueryDb();
    const s = new EventStore({ getDb: () => db, accountField: 'acct' });
    for (const i of [3, 1, 2]) await s.insert(ev(i));
    expect((await s.list({ by: 'account', key: 'A1' })).map(e => e.eventId)).toEqual(['E1', 'E2', 'E3']);
    expect((await s.list({ by: 'account', key: 'A1', order: 'desc', limit: 2 })).map(e => e.eventId)).toEqual(['E3', 'E2']);
    expect((await s.list({ by: 'account', key: 'A1', untilIso: '2026-12-10T10:03:00.000Z' })).map(e => e.eventId)).toEqual(['E1', 'E2']);
    expect((await s.listByRun('R1')).length).toBe(3);
    expect(await s.listWindow({ sinceIso: '2026-12-10T10:02:00.000Z', limit: 1 })).toEqual({ events: [expect.objectContaining({ eventId: expect.any(String) })], truncated: true });
    expect((await s.listWindow({ sinceIso: '2026-12-10T10:02:00.000Z' })).events.map(e => e.eventId)).toEqual(['E2', 'E3']);
  });
  it('rejects an unknown key kind', async () => {
    await expect(new EventStore({ getDb: () => fakeQueryDb() }).count({ by: 'email', key: 'x', type: 'LOGIN_FAILED', sinceIso: 'a', untilIso: 'b' })).rejects.toThrow(/unknown key/);
  });
});

describe('SessionStore', () => {
  it('previous() returns the latest earlier session, excluding the current one', async () => {
    const db = fakeQueryDb();
    const s = new SessionStore({ getDb: () => db, accountField: 'acct' });
    await s.save({ sessionId: 'S1', acct: 'A1', createdAt: '2026-12-10T08:00:00.000Z' });
    await s.save({ sessionId: 'S2', acct: 'A1', createdAt: '2026-12-10T09:00:00.000Z' });
    await s.save({ sessionId: 'S3', acct: 'A1', createdAt: '2026-12-10T10:00:00.000Z' });
    expect((await s.previous('A1', '2026-12-10T10:00:00.000Z', 'S3')).sessionId).toBe('S2');
    expect((await s.previous('A1', '2026-12-10T09:30:00.000Z')).sessionId).toBe('S2');
    expect(await s.previous('A1', '2026-12-10T07:00:00.000Z')).toBeNull();
    expect((await s.listByAccount('A1')).map(x => x.sessionId)).toEqual(['S3', 'S2', 'S1']);
  });
});

describe('DeviceStore', () => {
  it('derives ids by sha256 and grades trust', () => {
    expect(deviceIdFor('A1', 'fp-1')).toMatch(/^[0-9a-f]{64}$/);
    expect(deviceIdFor('A1', 'fp-1')).not.toBe(deviceIdFor('A2', 'fp-1'));
    expect(DeviceStore.trustOf({ loginCount: 0 })).toBe('new');
    expect(DeviceStore.trustOf({ loginCount: 1 })).toBe('known');
    expect(DeviceStore.trustOf({ loginCount: 3 })).toBe('trusted');
  });
  it('saves, gets and lists by account newest first', async () => {
    const db = fakeQueryDb();
    const s = new DeviceStore({ getDb: () => db, accountField: 'acct' });
    await s.save({ deviceId: 'D1', acct: 'A1', lastSeen: '2026-12-10T08:00:00.000Z' });
    await s.save({ deviceId: 'D2', acct: 'A1', lastSeen: '2026-12-10T09:00:00.000Z' });
    expect((await s.get('D1')).acct).toBe('A1');
    expect((await s.listByAccount('A1')).map(d => d.deviceId)).toEqual(['D2', 'D1']);
  });
});

describe('IpReputationStore', () => {
  it('validates network type and abuse score', async () => {
    const db = fakeQueryDb();
    const s = new IpReputationStore({ getDb: () => db });
    await s.save({ ip: '198.19.0.1', asn: 'AS64503', networkType: 'hosting', abuseScore: 70, source: 'simulated' });
    expect((await s.get('198.19.0.1')).networkType).toBe('hosting');
    await expect(s.save({ ip: '1.2.3.4', networkType: 'satellite', abuseScore: 1 })).rejects.toThrow(/networkType/);
    await expect(s.save({ ip: '1.2.3.4', networkType: 'vpn', abuseScore: 101 })).rejects.toThrow(/abuseScore/);
  });
});
```

`backend/agents/core/account-security/__tests__/journal.test.js`:

```js
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { fakeQueryDb } from '../../safety/__tests__/helpers/fake-query-db.js';
import { ChangeJournal, JOURNAL_FIELDS } from '../journal.js';

const entry = (over = {}) => ({ entryId: 'JRN-E1', acct: 'A1', field: 'email', before: 'a@example.test', after: 'b@example.test', sessionId: 'S1', actor: 'owner', sourceEventId: 'E1', compensates: null, ts: '2026-12-10T10:00:00.000Z', runId: 'R1', simulated: true, ...over });

describe('ChangeJournal (append-only, R7)', () => {
  it('exposes only append, list, latest and count (no update/delete code path)', () => {
    expect(Object.getOwnPropertyNames(ChangeJournal.prototype).sort()).toEqual(['append', 'constructor', 'count', 'latest', 'list']);
    const src = readFileSync(new URL('../journal.js', import.meta.url), 'utf8');
    expect(src).not.toMatch(/\.(update|delete|upsert|run|raw)\(/);
    expect(JOURNAL_FIELDS).toEqual(['email', 'phone', 'mfa', 'bank']);
  });
  it('appends once and refuses a second entry with the same id', async () => {
    const db = fakeQueryDb({ appendOnly: ['account_change_journal'] });
    const j = new ChangeJournal({ getDb: () => db, accountField: 'acct' });
    await j.append(entry());
    await expect(j.append(entry({ after: 'c@example.test' }))).rejects.toMatchObject({ code: 'journal_entry_exists' });
    expect(db.tables.get('account_change_journal').get('JRN-E1').data.after).toBe('b@example.test');
  });
  it('validates field, actor, timestamp and bank value shape', async () => {
    const j = new ChangeJournal({ getDb: () => fakeQueryDb(), accountField: 'acct', actors: ['seller', 'analyst', 'system'] });
    await expect(j.append(entry({ field: 'address' }))).rejects.toMatchObject({ code: 'invalid_journal_entry' });
    await expect(j.append(entry({ actor: 'owner' }))).rejects.toMatchObject({ code: 'invalid_journal_entry' });
    await expect(j.append(entry({ actor: 'seller', ts: 'yesterday' }))).rejects.toMatchObject({ code: 'invalid_journal_entry' });
    await expect(j.append(entry({ actor: 'seller', field: 'bank', before: null, after: { token: 'btok_1', last4: '12a4' } }))).rejects.toMatchObject({ code: 'invalid_journal_entry' });
    await expect(j.append(entry({ actor: 'seller', field: 'bank', before: null, after: { token: 'btok_123456789', last4: '1234' } }))).resolves.toMatchObject({ field: 'bank' });
  });
  it('lists, finds the latest per field and counts a window', async () => {
    const db = fakeQueryDb();
    const j = new ChangeJournal({ getDb: () => db, accountField: 'acct' });
    await j.append(entry({ entryId: 'J1', ts: '2026-12-10T08:00:00.000Z' }));
    await j.append(entry({ entryId: 'J2', field: 'phone', before: '1', after: '+1-555-0100', ts: '2026-12-10T09:00:00.000Z' }));
    await j.append(entry({ entryId: 'J3', ts: '2026-12-10T10:00:00.000Z' }));
    expect((await j.list('A1')).map(e => e.entryId)).toEqual(['J1', 'J2', 'J3']);
    expect((await j.latest('A1', 'email', '2026-12-10T09:30:00.000Z')).entryId).toBe('J1');
    expect(await j.latest('A1', 'bank', '2026-12-11T00:00:00.000Z')).toBeNull();
    expect(await j.count('A1', '2026-12-10T08:30:00.000Z', '2026-12-10T10:00:00.000Z')).toBe(1);   // J2 only (until exclusive)
  });
});
```

`backend/agents/core/account-security/__tests__/import-boundary.test.js`:

```js
// R7 / spec §13: the account-security core is domain-neutral and separable; the safety core never imports services/evaluation.
import { describe, it, expect } from 'vitest';
import path from 'path';
import { readFileSync } from 'fs';
import { BACKEND, listSourceFiles, findImports, resolveImport } from './helpers/import-scan.js';

const CORE = path.join(BACKEND, 'agents/core/account-security');
const under = (p, dir) => p === dir || p.startsWith(dir + path.sep);
const violations = (files, forbidden) => files.flatMap(f => findImports(readFileSync(f, 'utf8'))
  .map(spec => ({ f, spec, to: resolveImport(f, spec) }))
  .filter(x => x.to && forbidden.some(d => under(x.to, d)))
  .map(x => `${path.relative(BACKEND, x.f)} -> ${x.spec}`));

describe('import boundaries', () => {
  it('the scanner finds static, dynamic and side-effect imports and resolves them (not vacuous)', () => {
    const src = "import a from '../../../services/x.js';\nimport '../y.js';\nconst b = await import('../../../evaluation/z.js');\nexport { c } from './c.js';";
    expect(findImports(src)).toEqual(['../../../services/x.js', '../y.js', '../../../evaluation/z.js', './c.js']);
    expect(resolveImport(path.join(CORE, 'a.js'), '../../../services/x.js')).toBe(path.join(BACKEND, 'services/x.js'));
    expect(resolveImport(path.join(CORE, 'a.js'), 'crypto')).toBeNull();
  });

  it('account-security imports nothing from services/, evaluation/, gateway/, agents/specialized/ or shared/synthetic-data/', () => {
    const files = listSourceFiles(CORE);
    expect(files.length).toBeGreaterThanOrEqual(8);
    const forbidden = ['services', 'evaluation', 'gateway', 'agents/specialized', 'shared/synthetic-data'].map(p => path.join(BACKEND, p));
    expect(violations(files, forbidden)).toEqual([]);
  });

  it('account-security never names the seller domain (keeps the core reusable)', () => {
    const named = listSourceFiles(CORE).filter(f => /seller/i.test(readFileSync(f, 'utf8'))).map(f => path.relative(BACKEND, f));
    expect(named).toEqual([]);
  });

  it('agents/core/safety imports nothing from services/ or evaluation/', () => {
    const files = listSourceFiles(path.join(BACKEND, 'agents/core/safety'));
    expect(files.length).toBeGreaterThan(20);
    expect(violations(files, ['services', 'evaluation'].map(p => path.join(BACKEND, p)))).toEqual([]);
  });
});
```

- [ ] **Step 3: Run them to verify they fail**

Run: `npx vitest run backend/agents/core/account-security`
Expected: FAIL (`Cannot find module '../geo.js'`, `'./helpers/import-scan.js'`, …).

- [ ] **Step 4: Implement the primitives**

`backend/agents/core/account-security/__tests__/helpers/import-scan.js`:

```js
// Static import scanner shared by the account-security boundary test and the ATO label wall (services/ato).
import { readdirSync, statSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

export const BACKEND = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../..');

export function listSourceFiles(dir, { exclude = [] } = {}) {
  const out = [];
  const walk = (d) => {
    for (const name of readdirSync(d)) {
      const p = path.join(d, name);
      if (name === 'node_modules' || name === '__tests__') continue;
      if (exclude.some(x => p === x || p.startsWith(x + path.sep))) continue;
      if (statSync(p).isDirectory()) walk(p);
      else if (/\.(m?js|json)$/.test(name)) out.push(p);
    }
  };
  walk(dir);
  return out.sort();
}

const SPEC = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+|\brequire\s*\(\s*)['"]([^'"]+)['"]/g;
export function findImports(source) {
  return [...String(source).matchAll(SPEC)].map(m => m[1]);
}

export function resolveImport(fromFile, specifier) {
  if (!specifier.startsWith('.')) return null;
  return path.resolve(path.dirname(fromFile), specifier);
}
```

`backend/agents/core/account-security/fields.js`:

```js
// backend/agents/core/account-security/fields.js — small shared helpers for the account-security stores.
const FIELD_RE = /^[A-Za-z][A-Za-z0-9]{0,31}$/;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/** A JSON field name that is safe to interpolate into a `data->>'<field>'` clause. */
export function assertField(name) {
  if (!FIELD_RE.test(String(name))) throw new Error(`invalid field name: ${JSON.stringify(name)}`);
  return name;
}

/** Exactly Date.prototype.toISOString() output (UTC, milliseconds, Z) and a real date, so text comparison orders correctly. */
export function isIsoTs(v) {
  return typeof v === 'string' && ISO_RE.test(v) && Number.isFinite(Date.parse(v)) && new Date(v).toISOString() === v;
}

export const rowData = (row) => (row ? (typeof row.data === 'string' ? JSON.parse(row.data) : row.data) : null);
```

`backend/agents/core/account-security/geo.js`:

```js
// backend/agents/core/account-security/geo.js
/** Static city table (R6: no network geo lookups). Shared by the simulator and the travel-speed feature. Countries are
 *  ISO-3166 alpha-2 except 'UK', the code the platform's account data already uses for the United Kingdom. */
export const EARTH_RADIUS_KM = 6371.0088;

const C = (name, country, lat, lon) => Object.freeze({ name, country, lat, lon });
export const CITIES = Object.freeze([
  C('New York', 'US', 40.7128, -74.0060), C('Los Angeles', 'US', 34.0522, -118.2437), C('Chicago', 'US', 41.8781, -87.6298),
  C('Seattle', 'US', 47.6062, -122.3321), C('Ashburn', 'US', 39.0438, -77.4874),
  C('London', 'UK', 51.5074, -0.1278), C('Manchester', 'UK', 53.4808, -2.2426),
  C('Toronto', 'CA', 43.6532, -79.3832), C('Vancouver', 'CA', 49.2827, -123.1207),
  C('Berlin', 'DE', 52.5200, 13.4050), C('Frankfurt', 'DE', 50.1109, 8.6821), C('Munich', 'DE', 48.1351, 11.5820),
  C('Paris', 'FR', 48.8566, 2.3522), C('Lyon', 'FR', 45.7640, 4.8357),
  C('Tokyo', 'JP', 35.6762, 139.6503), C('Osaka', 'JP', 34.6937, 135.5023),
  C('Sydney', 'AU', -33.8688, 151.2093), C('Melbourne', 'AU', -37.8136, 144.9631),
  C('Mumbai', 'IN', 19.0760, 72.8777), C('Bengaluru', 'IN', 12.9716, 77.5946),
  C('Sao Paulo', 'BR', -23.5505, -46.6333), C('Rio de Janeiro', 'BR', -22.9068, -43.1729),
  C('Mexico City', 'MX', 19.4326, -99.1332), C('Guadalajara', 'MX', 20.6597, -103.3496),
  C('Amsterdam', 'NL', 52.3676, 4.9041), C('Singapore', 'SG', 1.3521, 103.8198), C('Hong Kong', 'HK', 22.3193, 114.1694),
  C('Johannesburg', 'ZA', -26.2041, 28.0473), C('Bucharest', 'RO', 44.4268, 26.1025)
]);

const BY_KEY = new Map(CITIES.map(c => [`${c.country}:${c.name}`, c]));
export const cityGeo = (country, name) => BY_KEY.get(`${country}:${name}`) || null;
export const citiesIn = (country) => CITIES.filter(c => c.country === country);

export function haversineKm(a, b) {
  const rad = (d) => (d * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat);
  const dLon = rad(b.lon - a.lon);
  const x = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.min(1, Math.sqrt(x)));
}
```

`backend/agents/core/account-security/event-types.js`:

```js
// backend/agents/core/account-security/event-types.js — the auth event vocabulary (ATO spec §4).
export const AUTH_EVENT_TYPES = Object.freeze([
  'LOGIN_SUCCESS', 'LOGIN_FAILED', 'MFA_CHALLENGE_ISSUED', 'MFA_CHALLENGE_PASSED', 'MFA_CHALLENGE_FAILED',
  'PASSWORD_RESET_REQUESTED', 'PASSWORD_RESET_COMPLETED', 'EMAIL_CHANGED', 'PHONE_CHANGED', 'MFA_RESET',
  'BANK_CHANGED', 'PAYOUT_REQUESTED', 'SESSION_REVOKED', 'SESSION_EXPIRED'
]);
export const CHANGE_EVENT_FIELDS = Object.freeze({ EMAIL_CHANGED: 'email', PHONE_CHANGED: 'phone', MFA_RESET: 'mfa', BANK_CHANGED: 'bank' });
export const MFA_METHODS = Object.freeze(['totp', 'sms', 'push']);
export const EVENT_OUTCOMES = Object.freeze(['success', 'failure', 'denied', 'timeout']);
export const EVENT_CHANNELS = Object.freeze(['web', 'mobile', 'support', 'api']);
```

`backend/agents/core/account-security/events.js`:

```js
// backend/agents/core/account-security/events.js
/** auth_events store. Indexed db_ops.query lookups (expression indexes on account/ip/deviceId/type + ts, runId, ts); every
 *  result is re-filtered in JS because the in-memory fallback ignores WHERE (scan-store pattern). ts is ISO-8601 UTC, so
 *  text comparison orders correctly. */
import { assertField, rowData } from './fields.js';

const TABLE = 'auth_events';
const PK = 'event_id';

export class EventStore {
  constructor({ getDb, accountField = 'accountId' }) {
    this.getDb = getDb;
    this.accountField = assertField(accountField);
    this.keys = { account: this.accountField, ip: 'ip', device: 'deviceId' };
  }

  _key(by) {
    const field = this.keys[by];
    if (!field) throw new Error(`unknown key kind: ${by}`);
    return field;
  }

  async get(eventId) { return rowData(await this.getDb().getById(TABLE, PK, eventId)); }

  async insert(event) {
    await this.getDb().insert(TABLE, PK, event.eventId, event);
    return event;
  }

  async count({ by, key, type, sinceIso, untilIso, cap = 1000 }) {
    const field = this._key(by);
    const rows = await this.getDb().query(TABLE, `data->>'${field}' = ? AND data->>'type' = ? AND data->>'ts' >= ? AND data->>'ts' < ?`, [key, type, sinceIso, untilIso], cap);
    return rows.map(rowData).filter(e => e && String(e[field]) === String(key) && e.type === type && e.ts >= sinceIso && e.ts < untilIso).length;
  }

  async list({ by, key, type = null, sinceIso = null, untilIso = null, limit = 200, order = 'asc' }) {
    const field = this._key(by);
    const where = [`data->>'${field}' = ?`];
    const params = [key];
    if (type) { where.push("data->>'type' = ?"); params.push(type); }
    if (sinceIso) { where.push("data->>'ts' >= ?"); params.push(sinceIso); }
    if (untilIso) { where.push("data->>'ts' < ?"); params.push(untilIso); }
    const rows = (await this.getDb().query(TABLE, where.join(' AND '), params, Math.max(limit, 1) * 2)).map(rowData)
      .filter(e => e && String(e[field]) === String(key) && (!type || e.type === type) && (!sinceIso || e.ts >= sinceIso) && (!untilIso || e.ts < untilIso));
    rows.sort((a, b) => a.ts.localeCompare(b.ts) || a.eventId.localeCompare(b.eventId));
    if (order === 'desc') rows.reverse();
    return rows.slice(0, limit);
  }

  async listWindow({ sinceIso, untilIso = null, limit = 20000 }) {
    const where = ["data->>'ts' >= ?"];
    const params = [sinceIso];
    if (untilIso) { where.push("data->>'ts' < ?"); params.push(untilIso); }
    const rows = await this.getDb().query(TABLE, where.join(' AND '), params, limit + 1);
    const events = rows.map(rowData).filter(e => e && e.ts >= sinceIso && (!untilIso || e.ts < untilIso))
      .sort((a, b) => a.ts.localeCompare(b.ts) || a.eventId.localeCompare(b.eventId));
    return { events: events.slice(0, limit), truncated: rows.length > limit };
  }

  async listByRun(runId, limit = 1000) {
    const rows = await this.getDb().query(TABLE, "data->>'runId' = ?", [runId], limit);
    return rows.map(rowData).filter(e => e && e.runId === runId);
  }
}
```

`backend/agents/core/account-security/sessions.js`:

```js
// backend/agents/core/account-security/sessions.js — auth_sessions store (indexed on account + createdAt, runId).
import { assertField, rowData } from './fields.js';

const TABLE = 'auth_sessions';
const PK = 'session_id';

export class SessionStore {
  constructor({ getDb, accountField = 'accountId' }) {
    this.getDb = getDb;
    this.accountField = assertField(accountField);
  }

  async get(sessionId) { return sessionId ? rowData(await this.getDb().getById(TABLE, PK, sessionId)) : null; }

  async save(session) {
    await this.getDb().insert(TABLE, PK, session.sessionId, session);
    return session;
  }

  async previous(accountId, beforeIso, excludeSessionId = null) {
    const f = this.accountField;
    const rows = await this.getDb().query(TABLE, `data->>'${f}' = ? AND data->>'createdAt' < ?`, [accountId, beforeIso], 50);
    return rows.map(rowData)
      .filter(s => s && String(s[f]) === String(accountId) && s.createdAt < beforeIso && s.sessionId !== excludeSessionId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0] || null;
  }

  async listByAccount(accountId, limit = 200) {
    const f = this.accountField;
    const rows = await this.getDb().query(TABLE, `data->>'${f}' = ?`, [accountId], limit);
    return rows.map(rowData).filter(s => s && String(s[f]) === String(accountId))
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))).slice(0, limit);
  }
}
```

`backend/agents/core/account-security/devices.js`:

```js
// backend/agents/core/account-security/devices.js
/** auth_devices store. A device id is sha256(accountId + ':' + fingerprint); the raw fingerprint is never stored
 *  (it is untrusted, attacker-controlled input; the agent keeps it quarantined). */
import { createHash } from 'crypto';
import { assertField, rowData } from './fields.js';

const TABLE = 'auth_devices';
const PK = 'device_id';

export const deviceIdFor = (accountId, fingerprint) => createHash('sha256').update(`${accountId}:${fingerprint}`).digest('hex');

export class DeviceStore {
  constructor({ getDb, accountField = 'accountId' }) {
    this.getDb = getDb;
    this.accountField = assertField(accountField);
  }

  static trustOf(device) {
    const n = Number(device?.loginCount) || 0;
    return n >= 3 ? 'trusted' : n >= 1 ? 'known' : 'new';
  }

  async get(deviceId) { return deviceId ? rowData(await this.getDb().getById(TABLE, PK, deviceId)) : null; }

  async save(device) {
    await this.getDb().insert(TABLE, PK, device.deviceId, device);
    return device;
  }

  async listByAccount(accountId, limit = 100) {
    const f = this.accountField;
    const rows = await this.getDb().query(TABLE, `data->>'${f}' = ?`, [accountId], limit);
    return rows.map(rowData).filter(d => d && String(d[f]) === String(accountId))
      .sort((a, b) => String(b.lastSeen).localeCompare(String(a.lastSeen))).slice(0, limit);
  }
}
```

`backend/agents/core/account-security/journal.js`:

```js
// backend/agents/core/account-security/journal.js
/**
 * Account change journal (ATO spec §4): append-only. This class has no update or delete path; the database adds a
 * trigger that rejects UPDATE (including an upsert on a duplicate id) and TRUNCATE, and DELETE of non-simulated rows.
 * Rollbacks (ATO-3) append a compensating entry (`compensates`). Bank values are { token, last4 }; APIs mask them.
 */
import { assertField, isIsoTs, rowData } from './fields.js';

const TABLE = 'account_change_journal';
const PK = 'entry_id';
const ID_RE = /^[A-Za-z0-9:_.-]{1,160}$/;
export const JOURNAL_FIELDS = Object.freeze(['email', 'phone', 'mfa', 'bank']);

const invalid = (why) => Object.assign(new Error(`invalid journal entry: ${why}`), { code: 'invalid_journal_entry' });
const bankOk = (v) => v === null || (v && typeof v === 'object' && /^[A-Za-z0-9_]{8,64}$/.test(String(v.token)) && /^\d{4}$/.test(String(v.last4)));

export class ChangeJournal {
  constructor({ getDb, accountField = 'accountId', actors = ['owner', 'analyst', 'system'] }) {
    this.getDb = getDb;
    this.accountField = assertField(accountField);
    this.actors = Object.freeze([...actors]);
  }

  async append(entry) {
    const f = this.accountField;
    if (!entry || !ID_RE.test(String(entry.entryId))) throw invalid('entryId');
    if (!ID_RE.test(String(entry[f] ?? ''))) throw invalid(f);
    if (!JOURNAL_FIELDS.includes(entry.field)) throw invalid('field');
    if (!this.actors.includes(entry.actor)) throw invalid('actor');
    if (!isIsoTs(entry.ts)) throw invalid('ts');
    if (entry.field === 'bank' && !(bankOk(entry.before ?? null) && bankOk(entry.after ?? null))) throw invalid('bank value');
    if (entry.compensates != null && !ID_RE.test(String(entry.compensates))) throw invalid('compensates');
    if (await this.getDb().getById(TABLE, PK, entry.entryId)) throw Object.assign(new Error(`journal entry ${entry.entryId} exists`), { code: 'journal_entry_exists' });
    const row = { ...entry, compensates: entry.compensates ?? null };
    await this.getDb().insert(TABLE, PK, row.entryId, row);
    return row;
  }

  async list(accountId, { sinceIso = null, untilIso = null, limit = 200 } = {}) {
    const f = this.accountField;
    const where = [`data->>'${f}' = ?`];
    const params = [accountId];
    if (sinceIso) { where.push("data->>'ts' >= ?"); params.push(sinceIso); }
    if (untilIso) { where.push("data->>'ts' < ?"); params.push(untilIso); }
    const rows = await this.getDb().query(TABLE, where.join(' AND '), params, Math.max(limit, 1) * 2);
    return rows.map(rowData)
      .filter(e => e && String(e[f]) === String(accountId) && (!sinceIso || e.ts >= sinceIso) && (!untilIso || e.ts < untilIso))
      .sort((a, b) => a.ts.localeCompare(b.ts) || a.entryId.localeCompare(b.entryId)).slice(0, limit);
  }

  async latest(accountId, field, beforeIso) {
    const entries = await this.list(accountId, { untilIso: beforeIso, limit: 500 });
    return entries.filter(e => e.field === field).pop() || null;
  }

  async count(accountId, sinceIso, untilIso) {
    return (await this.list(accountId, { sinceIso, untilIso, limit: 1000 })).length;
  }
}
```

`backend/agents/core/account-security/ip-reputation.js`:

```js
// backend/agents/core/account-security/ip-reputation.js — ip_reputation store (in ATO-1 seeded by the simulator, source 'simulated').
import { rowData } from './fields.js';

const TABLE = 'ip_reputation';
const PK = 'ip';
export const NETWORK_TYPES = Object.freeze(['residential', 'mobile', 'hosting', 'vpn', 'tor']);

export class IpReputationStore {
  constructor({ getDb }) { this.getDb = getDb; }

  async get(ip) { return ip ? rowData(await this.getDb().getById(TABLE, PK, ip)) : null; }

  async save(rep) {
    if (!rep || typeof rep.ip !== 'string' || !rep.ip) throw new Error('ip reputation needs an ip');
    if (!NETWORK_TYPES.includes(rep.networkType)) throw new Error(`invalid networkType: ${rep.networkType}`);
    if (!Number.isInteger(rep.abuseScore) || rep.abuseScore < 0 || rep.abuseScore > 100) throw new Error('invalid abuseScore (integer 0-100)');
    await this.getDb().insert(TABLE, PK, rep.ip, rep);
    return rep;
  }
}
```

- [ ] **Step 5: Run the tests to verify they pass**

Run: `npx vitest run backend/agents/core/account-security backend/agents/core/safety/__tests__`
Expected: PASS (4 new files: geo 3, stores 8, journal 4, boundary 4); the safety tests are unchanged.

- [ ] **Step 6: Commit**

```bash
git add backend/agents/core/account-security backend/agents/core/safety/__tests__/helpers/fake-query-db.js
git commit -m "feat(ato): domain-neutral account-security core (geo, stores, append-only journal, import boundary)

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---
### Task 5: Scoring core — `features.json`, feature maths, history, weighted scorer with bands, p95 benchmark

**Files:**
- Create in `backend/agents/core/account-security/`: `features.json`, `features.js`, `history.js`, `context.js`, `scorer.js`, `score-event.js`, `stats.js`, `__tests__/helpers/memory-history.js`
- Test (create in `__tests__/`): `features.test.js`, `scorer.test.js`, `score-benchmark.test.js`

**Interfaces:**
- Consumes (Task 4): `haversineKm`, `EventStore.count/list`, `SessionStore.get/previous`, `DeviceStore.get`, `ChangeJournal.count`, `IpReputationStore.get`.
- Produces:
  - `features.js`:
    - `FEATURES_VERSION` (`'ato-features-v1'`), `FEATURE_DEFS` (frozen array from the JSON), `SCORED_TYPES` (`Set`), `WINDOWS` (seconds: `m15`, `h1`, `h24`, `h72`, `d7`).
    - Helpers: `ramp(x, from, to)`, `applyTransform(transform, raw) -> number|null`, `appliesTo(def, type) -> boolean`, `featureParams(id) -> object`.
    - `computeFeatures(event, inputs, defs = FEATURE_DEFS) -> { raw: {id: value|null}, signal: {id: number|null} }`.
  - `history.js`: `AuthHistory({ events, sessions, devices, journal, ipReputation, identityOf = async () => null, externalSignals = async () => 0 })` with methods:
    - `device(id)`, `session(id)`, `previousSession(accountId, beforeIso, excludeSessionId)`;
    - `countEvents({ by, key, type, sinceIso, untilIso })`;
    - `loginHours(accountId, beforeIso, limit) -> number[]` (UTC hours of the latest successful logins);
    - `countChanges(accountId, sinceIso, untilIso)`, `ipReputation(ip)`, `identity(accountId)`, `externalSignals(accountId, sinceIso, untilIso)`.
  - `context.js`: `gatherInputs(event, history, { accountId, defs = FEATURE_DEFS }) -> inputs` with keys `{ device, session, previousSession, ipRep, identity, loginHours, changes72h, external7d, failCounts: { account, ip, device } }`. Each `failCounts` entry is `{ m15, h1, h24 }` including the event itself when it is a `LOGIN_FAILED`, or null.
  - `scorer.js`:
    - `DEFAULT_BANDS = { greyFrom: 31, highFrom: 66 }`;
    - `bandsFromThresholds(t) -> { greyFrom, highFrom }`;
    - `bandFor(score, critical, bands) -> 'low'|'grey'|'high'`;
    - `validateWeights(weights, defs = FEATURE_DEFS) -> weights` (throws);
    - `scoreFeatures({ raw, signal }, weights, bands = DEFAULT_BANDS) -> { value, band, critical: string[], factors: [{ feature, raw, signal, weight, points }] }`.
  - `score-event.js`: `scoreAuthEvent({ event, accountId, history, weights, bands = DEFAULT_BANDS, defs = FEATURE_DEFS, now = () => performance.now() }) -> Promise<{ value, band, critical, factors, weightsVersion, featuresVersion, bands, computedMs }>`.
  - `stats.js`: `percentiles(values) -> { p50, p95, samples }` (nearest rank).
  - Weights object shape (seller file in Task 6): `{ version, featuresVersion, weights: { [featureId]: number ≥ 0 }, critical: [{ feature, rawGte } | { feature, rawEq }] }`.

- [ ] **Step 1: The feature definition** — `backend/agents/core/account-security/features.json`.

This is the single definition consumed by the Node scorer now and the Python trainer in ATO-4. `raw` is the normative text for each raw value. Transforms are declarative:
- `identity`: `Number(raw)`.
- `ramp`: 0 at or below `from`, 1 at or above `to`, linear between.
- `lookup`: `map[raw]`, else `default`.
- `max_ramp`: the max over windows of `ramp(raw[w], from, to)`.

A null raw value gives a null signal, which contributes no points.

```json
{
  "version": "ato-features-v1",
  "description": "Account-security features for per-event risk scoring. One definition for the Node scorer and the Python trainer (ATO-4 parity test). Times are UTC; windows are seconds and end at the event ts (exclusive), except failure counts, which also count the event itself when it is a LOGIN_FAILED.",
  "scoredTypes": ["LOGIN_SUCCESS", "LOGIN_FAILED", "PASSWORD_RESET_REQUESTED", "PASSWORD_RESET_COMPLETED", "EMAIL_CHANGED", "PHONE_CHANGED", "MFA_RESET", "BANK_CHANGED", "PAYOUT_REQUESTED"],
  "windows": { "m15": 900, "h1": 3600, "h24": 86400, "h72": 259200, "d7": 604800 },
  "features": [
    { "id": "device_new", "raw": "1 when the event's deviceId has no device record whose firstSeen is before the event ts, else 0; null when the event has no deviceId", "transform": { "kind": "identity" } },
    { "id": "device_untrusted", "raw": "1 when the device record exists with firstSeen before the event ts and loginCount < params.minLogins, else 0; null when the event has no deviceId", "params": { "minLogins": 3 }, "transform": { "kind": "identity" } },
    { "id": "travel_kmh", "raw": "haversine km (R = 6371.0088) between the previous session's geo (latest session of the account with createdAt before the event ts, other than the event's session) and the event geo, divided by the hours between that session's createdAt and the event ts (hours floored at 1/60); null when there is no previous session or either geo lacks lat/lon", "appliesTo": ["LOGIN_SUCCESS"], "transform": { "kind": "ramp", "from": 500, "to": 1000 } },
    { "id": "network_risk", "raw": "networkType of the event IP from ip_reputation; null when unknown", "transform": { "kind": "lookup", "map": { "residential": 0, "mobile": 0.1, "vpn": 0.5, "hosting": 0.7, "tor": 1 }, "default": null } },
    { "id": "ip_abuse", "raw": "abuseScore (0-100) of the event IP from ip_reputation; null when unknown", "transform": { "kind": "ramp", "from": 50, "to": 90 } },
    { "id": "login_hour_deviation", "raw": "minimum circular distance in hours (0-12) between the event's UTC hour and the UTC hours of the account's latest params.baselineLogins LOGIN_SUCCESS events before the event; null when fewer than params.minLogins exist", "appliesTo": ["LOGIN_SUCCESS", "LOGIN_FAILED"], "params": { "baselineLogins": 30, "minLogins": 5 }, "transform": { "kind": "ramp", "from": 2, "to": 6 } },
    { "id": "fail_velocity_account", "raw": "object { m15, h1, h24 }: LOGIN_FAILED events of the account in each window, plus 1 when the event is a LOGIN_FAILED", "appliesTo": ["LOGIN_SUCCESS", "LOGIN_FAILED", "PASSWORD_RESET_REQUESTED"], "transform": { "kind": "max_ramp", "windows": { "m15": [3, 10], "h1": [5, 20], "h24": [10, 40] } } },
    { "id": "fail_velocity_ip", "raw": "object { m15, h1, h24 }: LOGIN_FAILED events from the event IP (any account) in each window, plus 1 when the event is a LOGIN_FAILED; null without an IP", "appliesTo": ["LOGIN_SUCCESS", "LOGIN_FAILED", "PASSWORD_RESET_REQUESTED"], "transform": { "kind": "max_ramp", "windows": { "m15": [5, 20], "h1": [10, 50], "h24": [20, 100] } } },
    { "id": "fail_velocity_device", "raw": "object { m15, h1, h24 }: LOGIN_FAILED events from the event deviceId in each window, plus 1 when the event is a LOGIN_FAILED; null without a deviceId", "appliesTo": ["LOGIN_SUCCESS", "LOGIN_FAILED", "PASSWORD_RESET_REQUESTED"], "transform": { "kind": "max_ramp", "windows": { "m15": [3, 10], "h1": [5, 20], "h24": [10, 40] } } },
    { "id": "mfa_method", "raw": "the account's enrolled MFA method at event time ('none' when MFA is disabled); null when the account identity is unknown", "appliesTo": ["LOGIN_SUCCESS"], "transform": { "kind": "lookup", "map": { "totp": 0, "push": 0.2, "sms": 0.4, "none": 0.7 }, "default": null } },
    { "id": "recent_sensitive_changes", "raw": "number of change-journal entries of the account in the h72 window", "transform": { "kind": "ramp", "from": 0, "to": 2 } },
    { "id": "action_sensitivity", "raw": "the event type", "transform": { "kind": "lookup", "map": { "BANK_CHANGED": 1, "MFA_RESET": 0.8, "EMAIL_CHANGED": 0.7, "PHONE_CHANGED": 0.7, "PASSWORD_RESET_COMPLETED": 0.5, "PAYOUT_REQUESTED": 0.4 }, "default": 0 } },
    { "id": "session_mismatch", "raw": "'device' when the event's session record has a different deviceId than the event, 'ip' when only the IP differs, 'none' otherwise; null when the event has no sessionId or the session is unknown", "appliesTo": ["PASSWORD_RESET_REQUESTED", "PASSWORD_RESET_COMPLETED", "EMAIL_CHANGED", "PHONE_CHANGED", "MFA_RESET", "BANK_CHANGED", "PAYOUT_REQUESTED"], "transform": { "kind": "lookup", "map": { "none": 0, "ip": 0.6, "device": 1 }, "default": null } },
    { "id": "external_restriction_7d", "raw": "number of external restriction signals for the account in the d7 window; the domain wiring supplies the source (for example messaging restrictions)", "transform": { "kind": "ramp", "from": 0, "to": 1 } },
    { "id": "campaign_infra", "status": "reserved", "availableFrom": "ATO-4", "raw": "1 when the event IP, ASN or device belongs to an active campaign's infrastructure; always null until campaign detection exists", "transform": { "kind": "identity" } }
  ]
}
```

- [ ] **Step 2: Write the failing tests**

`backend/agents/core/account-security/__tests__/features.test.js`:

```js
import { describe, it, expect } from 'vitest';
import { FEATURES_VERSION, FEATURE_DEFS, SCORED_TYPES, ramp, applyTransform, computeFeatures, appliesTo } from '../features.js';
import { cityGeo } from '../geo.js';

const geo = (country, name) => { const c = cityGeo(country, name); return { country, city: name, lat: c.lat, lon: c.lon }; };
const zeroFails = { account: { m15: 0, h1: 0, h24: 0 }, ip: { m15: 0, h1: 0, h24: 0 }, device: { m15: 0, h1: 0, h24: 0 } };

describe('feature definition', () => {
  it('is versioned, has unique ids and declares only known transforms', () => {
    expect(FEATURES_VERSION).toBe('ato-features-v1');
    const ids = FEATURE_DEFS.map(f => f.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const f of FEATURE_DEFS) expect(['identity', 'ramp', 'lookup', 'max_ramp']).toContain(f.transform.kind);
    expect(SCORED_TYPES.has('LOGIN_SUCCESS')).toBe(true);
    expect(SCORED_TYPES.has('MFA_CHALLENGE_ISSUED')).toBe(false);
    expect(appliesTo(FEATURE_DEFS.find(f => f.id === 'travel_kmh'), 'BANK_CHANGED')).toBe(false);
  });
  it('transforms are exact', () => {
    expect(ramp(500, 500, 1000)).toBe(0);
    expect(ramp(750, 500, 1000)).toBe(0.5);
    expect(ramp(2000, 500, 1000)).toBe(1);
    expect(applyTransform({ kind: 'lookup', map: { a: 0.3 }, default: 0 }, 'b')).toBe(0);
    expect(applyTransform({ kind: 'lookup', map: { a: 0.3 }, default: null }, 'b')).toBeNull();
    expect(applyTransform({ kind: 'max_ramp', windows: { m15: [3, 10], h1: [5, 20] } }, { m15: 4, h1: 6 })).toBeCloseTo(1 / 7, 10);
    expect(applyTransform({ kind: 'ramp', from: 0, to: 1 }, null)).toBeNull();
  });
});

describe('computeFeatures', () => {
  it('LOGIN_SUCCESS from a new device at a hosting IP, impossible travel, odd hour', () => {
    const event = { type: 'LOGIN_SUCCESS', deviceId: 'D9', sessionId: 'S9', ip: '198.19.0.9', geo: geo('FR', 'Paris'), ts: '2026-12-10T03:15:00.000Z' };
    const inputs = {
      device: null, session: null, ipRep: { networkType: 'hosting', abuseScore: 70 }, identity: { mfa: { enabled: true, method: 'sms' } },
      previousSession: { sessionId: 'S1', geo: geo('UK', 'London'), createdAt: '2026-12-10T03:00:00.000Z' },
      loginHours: [9, 9, 10, 10, 11], changes72h: 0, external7d: 0, failCounts: zeroFails
    };
    const { raw, signal } = computeFeatures(event, inputs);
    expect(raw.device_new).toBe(1);
    expect(raw.device_untrusted).toBe(0);
    expect(raw.travel_kmh).toBeCloseTo(343.6 * 4, -1);
    expect(signal.travel_kmh).toBe(1);
    expect(signal.network_risk).toBe(0.7);
    expect(signal.ip_abuse).toBe(0.5);
    expect(raw.login_hour_deviation).toBe(6);
    expect(signal.login_hour_deviation).toBe(1);
    expect(signal.fail_velocity_account).toBe(0);
    expect(signal.mfa_method).toBe(0.4);
    expect(signal.action_sensitivity).toBe(0);
    expect(signal.session_mismatch).toBeNull();      // not applicable to logins
    expect(signal.campaign_infra).toBeNull();        // reserved (ATO-4)
  });

  it('EMAIL_CHANGED in a session from a known but untrusted device', () => {
    const event = { type: 'EMAIL_CHANGED', deviceId: 'D1', sessionId: 'S1', ip: '100.64.0.1', geo: null, ts: '2026-12-10T10:00:00.000Z' };
    const inputs = {
      device: { deviceId: 'D1', firstSeen: '2026-12-10T09:00:00.000Z', loginCount: 1 }, session: { sessionId: 'S1', deviceId: 'D1', ip: '100.64.0.1' },
      ipRep: { networkType: 'residential', abuseScore: 10 }, identity: null, previousSession: null, loginHours: null, changes72h: 1, external7d: 0,
      failCounts: { account: null, ip: null, device: null }
    };
    const { raw, signal } = computeFeatures(event, inputs);
    expect(raw.device_new).toBe(0);
    expect(raw.device_untrusted).toBe(1);
    expect(signal.travel_kmh).toBeNull();
    expect(signal.recent_sensitive_changes).toBe(0.5);
    expect(signal.action_sensitivity).toBe(0.7);
    expect(raw.session_mismatch).toBe('none');
    expect(signal.mfa_method).toBeNull();
  });

  it('session mismatch, failure velocity and a too-short login baseline', () => {
    const base = { deviceId: 'DX', sessionId: 'S1', ip: '198.19.0.5', geo: null, ts: '2026-12-10T10:00:00.000Z' };
    const s = computeFeatures({ ...base, type: 'BANK_CHANGED' }, { session: { deviceId: 'D1', ip: '100.64.0.1' }, device: null, changes72h: 0, external7d: 0, failCounts: {} });
    expect(s.raw.session_mismatch).toBe('device');
    expect(computeFeatures({ ...base, deviceId: 'D1', type: 'BANK_CHANGED' }, { session: { deviceId: 'D1', ip: '100.64.0.1' }, changes72h: 0, external7d: 0, failCounts: {} }).raw.session_mismatch).toBe('ip');
    const f = computeFeatures({ ...base, type: 'LOGIN_FAILED' }, { loginHours: [1, 2, 3], failCounts: { account: { m15: 4, h1: 4, h24: 4 }, ip: null, device: null }, changes72h: 0, external7d: 0 });
    expect(f.signal.fail_velocity_account).toBeCloseTo(1 / 7, 10);
    expect(f.signal.fail_velocity_ip).toBeNull();
    expect(f.raw.login_hour_deviation).toBeNull();
  });
});
```

`backend/agents/core/account-security/__tests__/scorer.test.js`:

```js
import { describe, it, expect } from 'vitest';
import { DEFAULT_BANDS, bandsFromThresholds, bandFor, scoreFeatures, validateWeights } from '../scorer.js';
import { FEATURE_DEFS } from '../features.js';

const W = {
  version: 'test-weights', featuresVersion: 'ato-features-v1',
  weights: { device_new: 20, device_untrusted: 15, travel_kmh: 25, network_risk: 15, ip_abuse: 10, login_hour_deviation: 8, fail_velocity_account: 15, fail_velocity_ip: 15, fail_velocity_device: 10, mfa_method: 5, recent_sensitive_changes: 12, action_sensitivity: 10, session_mismatch: 25, external_restriction_7d: 8, campaign_infra: 0 },
  critical: [{ feature: 'travel_kmh', rawGte: 1000 }, { feature: 'session_mismatch', rawEq: 'device' }]
};
const blank = () => Object.fromEntries(Object.keys(W.weights).map(k => [k, null]));

describe('bands', () => {
  it('derive from ThresholdManager values with the agent fallbacks (31/66)', () => {
    expect(DEFAULT_BANDS).toEqual({ greyFrom: 31, highFrom: 66 });
    expect(bandsFromThresholds({ AUTO_APPROVE_MAX_RISK: 30, AUTO_REJECT_MIN_RISK: 80 })).toEqual({ greyFrom: 31, highFrom: 80 });
    expect(bandsFromThresholds({})).toEqual({ greyFrom: 31, highFrom: 66 });
    expect(bandsFromThresholds({ AUTO_APPROVE_MAX_RISK: null, AUTO_REJECT_MIN_RISK: '70' })).toEqual({ greyFrom: 31, highFrom: 66 });
    expect(bandsFromThresholds({ AUTO_APPROVE_MAX_RISK: 70, AUTO_REJECT_MIN_RISK: 60 })).toEqual({ greyFrom: 31, highFrom: 66 });   // inverted -> fallback
    expect(bandsFromThresholds(undefined)).toEqual({ greyFrom: 31, highFrom: 66 });
  });
  it('band edges', () => {
    const b = DEFAULT_BANDS;
    expect([30, 31, 65, 66].map(s => bandFor(s, false, b))).toEqual(['low', 'grey', 'grey', 'high']);
    expect(bandFor(5, true, b)).toBe('high');
  });
});

describe('scoreFeatures', () => {
  it('weighted sum, rounded, with factors sorted by points', () => {
    const signal = { ...blank(), device_new: 1, network_risk: 0.7, ip_abuse: 0.5, fail_velocity_account: 0 };
    const raw = { ...blank(), device_new: 1, network_risk: 'hosting', ip_abuse: 70, fail_velocity_account: { m15: 0, h1: 0, h24: 0 } };
    const s = scoreFeatures({ raw, signal }, W, DEFAULT_BANDS);
    expect(s.value).toBe(36);   // 20 + 10.5 + 5 = 35.5 -> 36
    expect(s.band).toBe('grey');
    expect(s.critical).toEqual([]);
    expect(s.factors.map(f => [f.feature, f.points])).toEqual([['device_new', 20], ['network_risk', 10.5], ['ip_abuse', 5]]);
  });
  it('a critical factor forces high; the sum is capped at 100', () => {
    const s = scoreFeatures({ raw: { ...blank(), travel_kmh: 1374.3 }, signal: { ...blank(), travel_kmh: 1 } }, W, DEFAULT_BANDS);
    expect(s).toMatchObject({ value: 25, band: 'high', critical: ['travel_kmh'] });
    const all = Object.fromEntries(Object.keys(W.weights).map(k => [k, 1]));
    expect(scoreFeatures({ raw: all, signal: all }, W).value).toBe(100);
  });
  it('the worked LOGIN_SUCCESS example scores 71 (high via impossible travel)', () => {
    const signal = { ...blank(), device_new: 1, device_untrusted: 0, travel_kmh: 1, network_risk: 0.7, ip_abuse: 0.5, login_hour_deviation: 1, fail_velocity_account: 0, fail_velocity_ip: 0, fail_velocity_device: 0, mfa_method: 0.4, recent_sensitive_changes: 0, action_sensitivity: 0, external_restriction_7d: 0 };
    const s = scoreFeatures({ raw: { ...blank(), travel_kmh: 1374.3 }, signal }, W, DEFAULT_BANDS);
    expect(s.value).toBe(71);   // 20 + 25 + 10.5 + 5 + 8 + 2 = 70.5 -> 71
    expect(s.band).toBe('high');
  });
  it('validateWeights rejects unknown features, negative weights, a version mismatch and missing features', () => {
    expect(validateWeights(W, FEATURE_DEFS)).toBe(W);
    expect(() => validateWeights({ ...W, weights: { ...W.weights, nope: 1 } }, FEATURE_DEFS)).toThrow(/unknown feature/);
    expect(() => validateWeights({ ...W, weights: { ...W.weights, ip_abuse: -1 } }, FEATURE_DEFS)).toThrow(/weight/);
    expect(() => validateWeights({ ...W, featuresVersion: 'v0' }, FEATURE_DEFS)).toThrow(/featuresVersion/);
    const { device_new, ...missing } = W.weights;
    expect(() => validateWeights({ ...W, weights: missing }, FEATURE_DEFS)).toThrow(/missing weight/);
    expect(() => validateWeights({ ...W, critical: [{ feature: 'nope', rawGte: 1 }] }, FEATURE_DEFS)).toThrow(/critical/);
  });
});
```

`backend/agents/core/account-security/__tests__/helpers/memory-history.js`:

```js
// In-memory AuthHistory double (same method contract as history.js) for the scorer benchmark: a "stubbed store" (R5).
export class MemoryHistory {
  constructor({ events = [], sessions = [], devices = [], changes = [], ipRep = {}, identities = {} } = {}) {
    Object.assign(this, { events, sessions, changes, ipRep, identities });
    this.devices = new Map(devices.map(d => [d.deviceId, d]));
    this.sessionById = new Map(sessions.map(s => [s.sessionId, s]));
  }
  async device(id) { return this.devices.get(id) || null; }
  async session(id) { return this.sessionById.get(id) || null; }
  async previousSession(accountId, beforeIso, exclude) {
    return this.sessions.filter(s => s.accountId === accountId && s.createdAt < beforeIso && s.sessionId !== exclude).sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0] || null;
  }
  async countEvents({ by, key, type, sinceIso, untilIso }) {
    const f = { account: 'accountId', ip: 'ip', device: 'deviceId' }[by];
    return this.events.filter(e => e[f] === key && e.type === type && e.ts >= sinceIso && e.ts < untilIso).length;
  }
  async loginHours(accountId, beforeIso, limit) {
    return this.events.filter(e => e.accountId === accountId && e.type === 'LOGIN_SUCCESS' && e.ts < beforeIso).slice(-limit).map(e => new Date(e.ts).getUTCHours());
  }
  async countChanges(accountId, sinceIso, untilIso) { return this.changes.filter(c => c.accountId === accountId && c.ts >= sinceIso && c.ts < untilIso).length; }
  async ipReputation(ip) { return this.ipRep[ip] || null; }
  async identity(accountId) { return this.identities[accountId] || null; }
  async externalSignals() { return 0; }
}
```

`backend/agents/core/account-security/__tests__/score-benchmark.test.js`:

```js
// R5: deterministic per-event scoring, p95 < 50 ms over a stubbed store (2,000 scored events, 50 accounts, ~30 days of history).
import { describe, it, expect } from 'vitest';
import { MemoryHistory } from './helpers/memory-history.js';
import { scoreAuthEvent } from '../score-event.js';
import { DEFAULT_BANDS } from '../scorer.js';
import { percentiles } from '../stats.js';
import { cityGeo } from '../geo.js';

const W = {
  version: 'bench-weights', featuresVersion: 'ato-features-v1',
  weights: { device_new: 20, device_untrusted: 15, travel_kmh: 25, network_risk: 15, ip_abuse: 10, login_hour_deviation: 8, fail_velocity_account: 15, fail_velocity_ip: 15, fail_velocity_device: 10, mfa_method: 5, recent_sensitive_changes: 12, action_sensitivity: 10, session_mismatch: 25, external_restriction_7d: 8, campaign_infra: 0 },
  critical: [{ feature: 'travel_kmh', rawGte: 1000 }, { feature: 'session_mismatch', rawEq: 'device' }]
};
const L = cityGeo('UK', 'London'), T = cityGeo('JP', 'Tokyo');
const g = (c) => ({ country: c.country, city: c.name, lat: c.lat, lon: c.lon });
const iso = (ms) => new Date(ms).toISOString();
const T0 = Date.parse('2026-11-10T00:00:00.000Z');

function world() {
  const events = [], sessions = [], devices = [];
  for (let a = 0; a < 50; a++) {
    devices.push({ deviceId: `D${a}`, accountId: `A${a}`, firstSeen: iso(T0), loginCount: 30 });
    for (let d = 0; d < 30; d++) {
      const ts = iso(T0 + d * 86400e3 + (9 + (a % 3)) * 3600e3);
      events.push({ accountId: `A${a}`, type: 'LOGIN_SUCCESS', deviceId: `D${a}`, ip: `100.64.0.${a}`, ts });
      sessions.push({ sessionId: `S${a}-${d}`, accountId: `A${a}`, deviceId: `D${a}`, ip: `100.64.0.${a}`, geo: g(L), createdAt: ts });
    }
  }
  return new MemoryHistory({ events, sessions, devices, ipRep: { '198.19.0.1': { networkType: 'hosting', abuseScore: 70 } }, identities: Object.fromEntries(Array.from({ length: 50 }, (_, a) => [`A${a}`, { mfa: { enabled: a % 2 === 0, method: 'sms' } }])) });
}

describe('scoreAuthEvent benchmark (stubbed store)', () => {
  it('scores 2,000 events with p95 < 50 ms, deterministically, across all bands', async () => {
    const history = world();
    const times = []; const bands = new Set(); const first = []; const second = [];
    for (let i = 0; i < 2000; i++) {
      const a = i % 50; const attack = i % 10 === 0;
      const ts = iso(T0 + 29 * 86400e3 + 12 * 3600e3 + i * 1000);   // 1-3.5 h after each account's last London session
      const event = attack
        ? { type: 'LOGIN_SUCCESS', deviceId: `X${i}`, sessionId: `N${i}`, ip: '198.19.0.1', geo: g(T), ts }
        : { type: i % 7 === 0 ? 'BANK_CHANGED' : 'LOGIN_SUCCESS', deviceId: `D${a}`, sessionId: `S${a}-29`, ip: `100.64.0.${a}`, geo: g(L), ts };
      const s = await scoreAuthEvent({ event, accountId: `A${a}`, history, weights: W, bands: DEFAULT_BANDS });
      times.push(s.computedMs); bands.add(s.band); first.push(s.value);
      second.push((await scoreAuthEvent({ event, accountId: `A${a}`, history, weights: W, bands: DEFAULT_BANDS })).value);
      expect(s).toMatchObject({ weightsVersion: 'bench-weights', featuresVersion: 'ato-features-v1', bands: DEFAULT_BANDS });
    }
    const p = percentiles(times);
    console.log(`[ato-benchmark] scoreAuthEvent p50 ${p.p50} ms, p95 ${p.p95} ms over ${p.samples} events`);
    expect(p.samples).toBe(2000);
    expect(p.p95).toBeLessThan(50);
    expect(second).toEqual(first);                       // deterministic
    expect([...bands].sort()).toEqual(['high', 'low']);  // attacks (impossible travel) are high, routine logins low
  });

  it('percentiles uses nearest rank', () => {
    expect(percentiles([])).toEqual({ p50: null, p95: null, samples: 0 });
    expect(percentiles(Array.from({ length: 20 }, (_, i) => i + 1))).toEqual({ p50: 10, p95: 19, samples: 20 });
  });
});
```

- [ ] **Step 3: Run them to verify they fail**

Run: `npx vitest run backend/agents/core/account-security/__tests__/features.test.js backend/agents/core/account-security/__tests__/scorer.test.js backend/agents/core/account-security/__tests__/score-benchmark.test.js`
Expected: FAIL (`Cannot find module '../features.js'`, …).

- [ ] **Step 4: Implement**

`backend/agents/core/account-security/features.js`:

```js
// backend/agents/core/account-security/features.js
/** Feature maths over features.json (the single definition; ATO-4 ports the same file to Python). Pure: inputs come
 *  from context.js, so the same event + inputs always give the same raw values and signals. */
import { readFileSync } from 'fs';
import { haversineKm } from './geo.js';

const DEFS = JSON.parse(readFileSync(new URL('./features.json', import.meta.url), 'utf8'));
export const FEATURES_VERSION = DEFS.version;
export const FEATURE_DEFS = Object.freeze(DEFS.features.map(f => Object.freeze(f)));
export const SCORED_TYPES = new Set(DEFS.scoredTypes);
export const WINDOWS = Object.freeze({ ...DEFS.windows });
const BY_ID = new Map(FEATURE_DEFS.map(f => [f.id, f]));
export const featureParams = (id) => BY_ID.get(id)?.params || {};

export function ramp(x, from, to) {
  if (x <= from) return 0;
  if (x >= to) return 1;
  return (x - from) / (to - from);
}

export function applyTransform(transform, raw) {
  if (raw === null || raw === undefined) return null;
  switch (transform.kind) {
    case 'identity': return Number(raw);
    case 'ramp': return ramp(Number(raw), transform.from, transform.to);
    case 'lookup': return Object.hasOwn(transform.map, raw) ? transform.map[raw] : (transform.default ?? null);
    case 'max_ramp': return Math.max(...Object.entries(transform.windows).map(([w, [a, b]]) => ramp(Number(raw[w] ?? 0), a, b)));
    default: throw new Error(`unknown transform kind: ${transform.kind}`);
  }
}

export const appliesTo = (def, type) => def.status !== 'reserved' && (!def.appliesTo || def.appliesTo.includes(type));
const geoOk = (g) => Boolean(g) && Number.isFinite(g.lat) && Number.isFinite(g.lon);
const circularHours = (a, b) => { const d = Math.abs(a - b) % 24; return Math.min(d, 24 - d); };

function computeRaw(def, event, inputs) {
  switch (def.id) {
    case 'device_new':
      if (!event.deviceId) return null;
      return inputs.device && inputs.device.firstSeen < event.ts ? 0 : 1;
    case 'device_untrusted': {
      if (!event.deviceId) return null;
      const d = inputs.device;
      if (!d || !(d.firstSeen < event.ts)) return 0;
      return (Number(d.loginCount) || 0) < def.params.minLogins ? 1 : 0;
    }
    case 'travel_kmh': {
      const p = inputs.previousSession;
      if (!p || !geoOk(p.geo) || !geoOk(event.geo)) return null;
      const hours = Math.max((Date.parse(event.ts) - Date.parse(p.createdAt)) / 3600e3, 1 / 60);
      return haversineKm(p.geo, event.geo) / hours;
    }
    case 'network_risk': return inputs.ipRep?.networkType ?? null;
    case 'ip_abuse': return Number.isFinite(inputs.ipRep?.abuseScore) ? inputs.ipRep.abuseScore : null;
    case 'login_hour_deviation': {
      const hours = inputs.loginHours || [];
      if (hours.length < def.params.minLogins) return null;
      const h = new Date(event.ts).getUTCHours();
      return Math.min(...hours.map(x => circularHours(h, x)));
    }
    case 'fail_velocity_account': return inputs.failCounts?.account ?? null;
    case 'fail_velocity_ip': return inputs.failCounts?.ip ?? null;
    case 'fail_velocity_device': return inputs.failCounts?.device ?? null;
    case 'mfa_method': {
      const id = inputs.identity;
      if (!id) return null;
      return id.mfa?.enabled ? (id.mfa.method || 'none') : 'none';
    }
    case 'recent_sensitive_changes': return inputs.changes72h ?? null;
    case 'action_sensitivity': return event.type;
    case 'session_mismatch': {
      if (!event.sessionId || !inputs.session) return null;
      if (inputs.session.deviceId !== event.deviceId) return 'device';
      if (inputs.session.ip !== event.ip) return 'ip';
      return 'none';
    }
    case 'external_restriction_7d': return inputs.external7d ?? null;
    default: return null;
  }
}

export function computeFeatures(event, inputs, defs = FEATURE_DEFS) {
  const raw = {};
  const signal = {};
  for (const def of defs) {
    if (!appliesTo(def, event.type)) { raw[def.id] = null; signal[def.id] = null; continue; }
    const r = computeRaw(def, event, inputs || {});
    raw[def.id] = r;
    signal[def.id] = applyTransform(def.transform, r);
  }
  return { raw, signal };
}
```

`backend/agents/core/account-security/history.js`:

```js
// backend/agents/core/account-security/history.js
/** Read-side view of the account-security stores used to gather feature inputs. Baselines (known devices, login hours,
 *  usual geo) come only from recorded history (R5). Domain wiring injects the identity lookup and external signals. */
export class AuthHistory {
  constructor({ events, sessions, devices, journal, ipReputation, identityOf = async () => null, externalSignals = async () => 0 }) {
    Object.assign(this, { events, sessions, devices, journal, ipRep: ipReputation, identityOf, externalSignalsOf: externalSignals });
  }
  device(deviceId) { return this.devices.get(deviceId); }
  session(sessionId) { return this.sessions.get(sessionId); }
  previousSession(accountId, beforeIso, excludeSessionId) { return this.sessions.previous(accountId, beforeIso, excludeSessionId); }
  countEvents(q) { return this.events.count(q); }
  async loginHours(accountId, beforeIso, limit) {
    const logins = await this.events.list({ by: 'account', key: accountId, type: 'LOGIN_SUCCESS', untilIso: beforeIso, limit, order: 'desc' });
    return logins.map(e => new Date(e.ts).getUTCHours());
  }
  countChanges(accountId, sinceIso, untilIso) { return this.journal.count(accountId, sinceIso, untilIso); }
  ipReputation(ip) { return this.ipRep.get(ip); }
  identity(accountId) { return this.identityOf(accountId); }
  externalSignals(accountId, sinceIso, untilIso) { return this.externalSignalsOf(accountId, sinceIso, untilIso); }
}
```

`backend/agents/core/account-security/context.js`:

```js
// backend/agents/core/account-security/context.js
/** Gathers only the inputs the applicable features need, in parallel (keeps per-event latency low). */
import { FEATURE_DEFS, WINDOWS, appliesTo, featureParams } from './features.js';

export async function gatherInputs(event, history, { accountId, defs = FEATURE_DEFS }) {
  const need = new Set(defs.filter(d => appliesTo(d, event.type)).map(d => d.id));
  const has = (...ids) => ids.some(id => need.has(id));
  const t = Date.parse(event.ts);
  const since = (sec) => new Date(t - sec * 1000).toISOString();
  const self = event.type === 'LOGIN_FAILED' ? 1 : 0;
  const fails = async (by, key) => {
    if (!key) return null;
    const [m15, h1, h24] = await Promise.all(['m15', 'h1', 'h24'].map(w => history.countEvents({ by, key, type: 'LOGIN_FAILED', sinceIso: since(WINDOWS[w]), untilIso: event.ts })));
    return { m15: m15 + self, h1: h1 + self, h24: h24 + self };
  };
  const [device, session, previousSession, ipRep, identity, loginHours, changes72h, external7d, account, ip, deviceFails] = await Promise.all([
    has('device_new', 'device_untrusted') && event.deviceId ? history.device(event.deviceId) : null,
    has('session_mismatch') && event.sessionId ? history.session(event.sessionId) : null,
    has('travel_kmh') ? history.previousSession(accountId, event.ts, event.sessionId ?? null) : null,
    has('network_risk', 'ip_abuse') && event.ip ? history.ipReputation(event.ip) : null,
    has('mfa_method') ? history.identity(accountId) : null,
    has('login_hour_deviation') ? history.loginHours(accountId, event.ts, featureParams('login_hour_deviation').baselineLogins) : null,
    has('recent_sensitive_changes') ? history.countChanges(accountId, since(WINDOWS.h72), event.ts) : null,
    has('external_restriction_7d') ? history.externalSignals(accountId, since(WINDOWS.d7), event.ts) : null,
    has('fail_velocity_account') ? fails('account', accountId) : null,
    has('fail_velocity_ip') ? fails('ip', event.ip) : null,
    has('fail_velocity_device') ? fails('device', event.deviceId) : null
  ]);
  return { device, session, previousSession, ipRep, identity, loginHours, changes72h, external7d, failCounts: { account, ip, device: deviceFails } };
}
```

`backend/agents/core/account-security/scorer.js`:

```js
// backend/agents/core/account-security/scorer.js
/** Versioned weighted sum over feature signals (0-100) and banding. Bands follow the agent thresholds: grey from
 *  AUTO_APPROVE_MAX_RISK + 1, high from AUTO_REJECT_MIN_RISK, with the agent's 31/66 fallbacks; any critical factor
 *  is high. ATO-1 records the band only; nothing acts on it. */
import { FEATURE_DEFS, FEATURES_VERSION } from './features.js';

export const DEFAULT_BANDS = Object.freeze({ greyFrom: 31, highFrom: 66 });
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const round = (x, d) => Math.round(x * 10 ** d) / 10 ** d;

export function bandsFromThresholds(t) {
  const lowMax = num(t?.AUTO_APPROVE_MAX_RISK);
  const high = num(t?.AUTO_REJECT_MIN_RISK);
  const greyFrom = lowMax === null ? DEFAULT_BANDS.greyFrom : lowMax + 1;
  const highFrom = high === null ? DEFAULT_BANDS.highFrom : high;
  return greyFrom < highFrom ? { greyFrom, highFrom } : { ...DEFAULT_BANDS };
}

export function bandFor(score, critical, bands) {
  if (critical || score >= bands.highFrom) return 'high';
  return score >= bands.greyFrom ? 'grey' : 'low';
}

export function validateWeights(weights, defs = FEATURE_DEFS) {
  const ids = new Set(defs.map(d => d.id));
  if (!weights || typeof weights.version !== 'string' || !weights.version) throw new Error('weights need a version');
  if (weights.featuresVersion !== FEATURES_VERSION) throw new Error(`weights featuresVersion ${weights.featuresVersion} does not match ${FEATURES_VERSION}`);
  for (const [id, w] of Object.entries(weights.weights || {})) {
    if (!ids.has(id)) throw new Error(`weights name an unknown feature: ${id}`);
    if (!(typeof w === 'number' && Number.isFinite(w) && w >= 0)) throw new Error(`invalid weight for ${id}`);
  }
  for (const d of defs) if (!Object.hasOwn(weights.weights || {}, d.id)) throw new Error(`missing weight for ${d.id}`);
  for (const c of weights.critical || []) {
    if (!ids.has(c?.feature) || !('rawGte' in c || 'rawEq' in c)) throw new Error(`invalid critical factor: ${JSON.stringify(c)}`);
  }
  return weights;
}

const isCritical = (c, r) => r !== null && r !== undefined && ('rawGte' in c ? Number(r) >= c.rawGte : r === c.rawEq);

export function scoreFeatures({ raw, signal }, weights, bands = DEFAULT_BANDS) {
  let sum = 0;
  const factors = [];
  for (const [id, w] of Object.entries(weights.weights)) {
    const s = signal[id];
    if (s === null || s === undefined || !(w > 0)) continue;
    const points = w * s;
    sum += points;
    if (points > 0) factors.push({ feature: id, raw: typeof raw[id] === 'number' ? round(raw[id], 2) : raw[id], signal: round(s, 4), weight: w, points: round(points, 2) });
  }
  factors.sort((a, b) => b.points - a.points || a.feature.localeCompare(b.feature));
  const critical = (weights.critical || []).filter(c => isCritical(c, raw[c.feature])).map(c => c.feature);
  const value = Math.min(100, Math.round(sum));
  return { value, band: bandFor(value, critical.length > 0, bands), critical, factors: factors.slice(0, 8) };
}
```

`backend/agents/core/account-security/score-event.js`:

```js
// backend/agents/core/account-security/score-event.js — gather -> features -> score, timed (computedMs) for the p95 budget.
import { FEATURE_DEFS, FEATURES_VERSION, computeFeatures } from './features.js';
import { gatherInputs } from './context.js';
import { DEFAULT_BANDS, scoreFeatures } from './scorer.js';

export async function scoreAuthEvent({ event, accountId, history, weights, bands = DEFAULT_BANDS, defs = FEATURE_DEFS, now = () => performance.now() }) {
  const t0 = now();
  const inputs = await gatherInputs(event, history, { accountId, defs });
  const s = scoreFeatures(computeFeatures(event, inputs, defs), weights, bands);
  return { ...s, weightsVersion: weights.version, featuresVersion: FEATURES_VERSION, bands: { ...bands }, computedMs: Math.round((now() - t0) * 100) / 100 };
}
```

`backend/agents/core/account-security/stats.js`:

```js
// backend/agents/core/account-security/stats.js
/** Nearest-rank percentiles (shared by the benchmark, the ingestion latency window and the overview). */
export function percentiles(values) {
  const s = values.filter(v => Number.isFinite(v)).sort((a, b) => a - b);
  if (!s.length) return { p50: null, p95: null, samples: 0 };
  const q = (p) => s[Math.min(s.length - 1, Math.ceil(p * s.length) - 1)];
  return { p50: q(0.5), p95: q(0.95), samples: s.length };
}
```

- [ ] **Step 5: Run the tests to verify they pass**

Run: `npx vitest run backend/agents/core/account-security`
Expected: PASS (all Task 4 and 5 files). The benchmark logs a p95 in single-digit milliseconds. The boundary test now scans 15 files.

- [ ] **Step 6: Commit**

```bash
git add backend/agents/core/account-security
git commit -m "feat(ato): versioned feature definition, deterministic scorer, ThresholdManager bands, p95 benchmark

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---
### Task 6: Seller wiring and ingestion — event validation, identity store, weights v1, masking, idempotent `AtoIngestion` with its Kafka consumer loop

**Files:**
- Create:
  - `backend/agents/core/account-security/event-schema.js`
  - `backend/services/ato/constants.js`, `mask.js`, `identity-store.js`, `signals.js`, `scoring.js`, `config/ato-weights-v1.json`, `ingestion.js`
- Test:
  - `backend/agents/core/account-security/__tests__/event-schema.test.js`
  - `backend/services/ato/__tests__/mask.test.js`, `scoring.test.js`, `ingestion.test.js` (create)

**Interfaces:**
- Consumes:
  - Task 4: stores, `deviceIdFor`, `cityGeo`, event types.
  - Task 5: `AuthHistory`, `SCORED_TYPES`, `scoreAuthEvent`, `validateWeights`, `bandsFromThresholds`, `DEFAULT_BANDS`, `percentiles`.
  - Existing: `getThresholdManager().getThresholds(agentId)` (`backend/agents/core/threshold-manager.js`).
- Produces:
  - `event-schema.js`:
    - `normalizeAuthEvent(raw, { accountField = 'accountId', requireSimulated = true }) -> { ok: true, accountId, event } | { ok: false, reason }`.
    - `event` keys: `schemaVersion, eventId, type, <accountField>, sessionId, deviceId, ip, geo { country, city, lat, lon } | null, userAgent, outcome, mfaMethod, channel, change { field, after } | null, amount, ts, simulated, runId`. The raw `deviceFingerprint` is dropped.
    - `cleanText(v, max)`.
  - `constants.js`: `AUTH_TOPIC = 'auth.events'`, `INGESTION_GROUP = 'ato-ingestion'`, `ACCOUNT_FIELD = 'sellerId'`, `JOURNAL_ACTORS = ['seller','analyst','system']`, `RUN_ID_RE`, `SELLER_ID_RE`, `DEFAULT_WORLD_SEED = 20261212`.
  - `mask.js`: `maskEmail`, `maskPhone`, `maskBank`, `maskMfa`, `maskChangeValue(field, v)`, `maskIdentity(identity)`.
  - `IdentityStore({ getDb })` (table `seller_identities`): `get(sellerId)`, `provision(identity)` (throws `code: 'identity_exists'`), `applyChange(sellerId, field, after, ts)`, `setPasswordChangedAt(sellerId, ts)`, `listByRun(runId, limit = 1000)`.
  - `signals.js`: `messagingRestrictions({ getDb }) -> async (sellerId, sinceIso, untilIso) => number` (`risk_events` `CONVERSATION_RESTRICTED`, window on `createdAt`).
  - `scoring.js`: `ATO_WEIGHTS` (validated `ato-weights-v1`), `ATO_AGENT_ID = 'ATO_DETECTION'`, `createAtoScorer({ weights, getThresholds }) -> { weights, bands(), score(event, accountId, history) }`.
  - `ingestion.js`: `errorCode(err)`; `createAtoIngestion({ getDb, getThresholds, groupId, pollMs, log, clock }) -> AtoIngestion`; and class `AtoIngestion`:
    - `ingest(raw) -> { status: 'ingested'|'duplicate'|'rejected'|'failed', eventId, reason?, score? }` (never throws);
    - `start({ streaming })` (throws `code: 'streaming_unavailable'`), `stop()`, `_poll() -> number processed`;
    - `status() -> { topic, groupId, consuming, received, ingested, duplicates, rejected, failed, rejectedBy, lastEventTs, lastIngestedAt, lastFailureCode, latencyMs: { p50, p95, samples } }`.
  - Stored shapes:
    - `auth_events.data` = the normalized event + `asn`, `networkType`, `score` (Task 5 shape, or null), `ingestedAt`.
    - `auth_devices.data` = `{ deviceId, sellerId, firstSeen, lastSeen, loginCount, failedLoginCount, challengeCount, blockCount, trust, runId, simulated }`.
    - `auth_sessions.data` = `{ sessionId, sellerId, deviceId, ip, asn, networkType, geo, userAgent, createdAt, lastSeenAt, status, riskScore, riskBand, mfaMethod, stepUpSatisfied, runId, simulated }`.
    - `account_change_journal.data` = `{ entryId: 'JRN-<eventId>', sellerId, field, before, after, sessionId, actor, sourceEventId, compensates, ts, runId, simulated }`.
    - `seller_identities.data` = `{ sellerId, country, email, phone, mfa { enabled, method, enrolledAt }, bank { token, last4 }, passwordChangedAt, state, lockReason, watchUntil, runId, simulated, createdAt, updatedAt? }`.

- [ ] **Step 1: Write the failing tests**

`backend/agents/core/account-security/__tests__/event-schema.test.js`:

```js
import { describe, it, expect } from 'vitest';
import { normalizeAuthEvent, cleanText } from '../event-schema.js';
import { deviceIdFor } from '../devices.js';

const raw = (over = {}) => ({ schemaVersion: 1, eventId: 'AEV-R-000001', type: 'LOGIN_SUCCESS', acct: 'A1', sessionId: 'SES-R-1', deviceFingerprint: 'fp-1', ip: '198.19.0.7', geo: { city: 'Amsterdam', country: 'NL' }, userAgent: 'UA\u0007x', outcome: 'success', mfaMethod: null, channel: 'web', change: null, amount: null, ts: '2026-12-10T10:00:00.000Z', simulated: true, runId: 'SIM-1-X', ...over });

describe('normalizeAuthEvent', () => {
  it('normalizes, resolves geo from the static table, hashes the device and drops the raw fingerprint', () => {
    const n = normalizeAuthEvent(raw(), { accountField: 'acct' });
    expect(n.ok).toBe(true);
    expect(n.accountId).toBe('A1');
    expect(n.event.deviceId).toBe(deviceIdFor('A1', 'fp-1'));
    expect(n.event.geo).toEqual({ country: 'NL', city: 'Amsterdam', lat: 52.3676, lon: 4.9041 });
    expect(n.event.userAgent).toBe('UAx');
    expect(JSON.stringify(n.event)).not.toContain('fp-1');
    expect(n.event).not.toHaveProperty('deviceFingerprint');
  });
  it('keeps unknown cities without coordinates', () => {
    expect(normalizeAuthEvent(raw({ geo: { city: 'Atlantis', country: 'NL' } }), { accountField: 'acct' }).event.geo).toEqual({ country: 'NL', city: 'Atlantis', lat: null, lon: null });
  });
  it.each([
    [{ schemaVersion: 2 }, 'schema_version'], [{ type: 'LOGIN' }, 'unknown_type'], [{ eventId: 'bad id' }, 'event_id'],
    [{ acct: undefined }, 'account_id'], [{ simulated: false }, 'not_simulated'], [{ runId: undefined }, 'not_simulated'],
    [{ ts: '2026-12-10T10:00:00Z' }, 'ts'], [{ ip: '999.1.1.1' }, 'ip'], [{ geo: { country: 'nl', city: 'x' } }, 'geo'],
    [{ type: 'EMAIL_CHANGED', change: { field: 'email', after: 'not-an-email' } }, 'change'],
    [{ type: 'BANK_CHANGED', change: { field: 'bank', after: { token: 'btok_123456789', last4: '12' } } }, 'change'],
    [{ type: 'PAYOUT_REQUESTED', amount: -1 }, 'amount'], [{ mfaMethod: 'email' }, 'mfa_method'], [{ outcome: 'ok' }, 'outcome'], [{ channel: 'fax' }, 'channel']
  ])('rejects %j as %s', (over, reason) => {
    expect(normalizeAuthEvent(raw(over), { accountField: 'acct' })).toEqual({ ok: false, reason });
  });
  it('accepts valid change events and keeps only the change fields', () => {
    const n = normalizeAuthEvent(raw({ type: 'MFA_RESET', change: { field: 'mfa', after: { method: 'totp', extra: 'x' } } }), { accountField: 'acct' });
    expect(n.event.change).toEqual({ field: 'mfa', after: { method: 'totp' } });
  });
  it('cleanText strips control characters and caps by code points', () => {
    expect(cleanText('a\u0000b\u009fc', 10)).toBe('abc');
    expect(cleanText('😀😀😀', 2)).toBe('😀😀');
  });
});
```

`backend/services/ato/__tests__/mask.test.js`:

```js
import { describe, it, expect } from 'vitest';
import { maskEmail, maskPhone, maskBank, maskMfa, maskChangeValue, maskIdentity } from '../mask.js';

describe('masking (R9)', () => {
  it('masks emails, phones, bank values and MFA', () => {
    expect(maskEmail('slr-ab12@example.test')).toBe('s***@example.test');
    expect(maskEmail(null)).toBeNull();
    expect(maskEmail('garbage')).toBe('***');
    expect(maskPhone('+1-555-0134')).toBe('***-**34');
    expect(maskPhone(null)).toBeNull();
    expect(maskBank({ token: 'btok_secret_123', last4: '4321' })).toBe('****4321');
    expect(maskBank({ token: 'x' })).toBe('****');
    expect(maskMfa({ enabled: true, method: 'sms', enrolledAt: 'x' })).toEqual({ enabled: true, method: 'sms' });
    expect(maskChangeValue('bank', { token: 'btok_secret_123', last4: '9' })).toBe('****');
    expect(maskChangeValue('address', 'x')).toBeNull();
  });
  it('maskIdentity never returns the raw email, phone or bank token', () => {
    const m = maskIdentity({ sellerId: 'SLR-1', country: 'US', email: 'slr-1@example.test', phone: '+1-555-0101', mfa: { enabled: false, method: null }, bank: { token: 'btok_secret_123', last4: '1111' }, state: 'ACTIVE', passwordChangedAt: '2026-10-01T00:00:00.000Z', runId: 'R', simulated: true });
    expect(JSON.stringify(m)).not.toMatch(/slr-1@|0101|btok_secret/);
    expect(m).toMatchObject({ sellerId: 'SLR-1', email: 's***@example.test', phone: '***-**01', bank: '****1111', state: 'ACTIVE', simulated: true });
  });
});
```

`backend/services/ato/__tests__/scoring.test.js`:

```js
import { describe, it, expect } from 'vitest';
import { ATO_WEIGHTS, createAtoScorer } from '../scoring.js';

describe('ATO scoring wiring', () => {
  it('loads and validates the versioned weights', () => {
    expect(ATO_WEIGHTS.version).toBe('ato-weights-v1');
    expect(ATO_WEIGHTS.featuresVersion).toBe('ato-features-v1');
    expect(ATO_WEIGHTS.weights.campaign_infra).toBe(0);
  });
  it('bands come from the ThresholdManager values, falling back to 31/66', () => {
    expect(createAtoScorer({ getThresholds: () => ({ AUTO_APPROVE_MAX_RISK: 30, AUTO_REJECT_MIN_RISK: 80, ESCALATE_MIN_RISK: 60 }) }).bands()).toEqual({ greyFrom: 31, highFrom: 80 });
    expect(createAtoScorer({ getThresholds: () => { throw new Error('db down'); } }).bands()).toEqual({ greyFrom: 31, highFrom: 66 });
  });
});
```

`backend/services/ato/__tests__/ingestion.test.js`:

```js
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';
import { deviceIdFor } from '../../../agents/core/account-security/devices.js';
import { IpReputationStore } from '../../../agents/core/account-security/ip-reputation.js';
import { createAtoIngestion } from '../ingestion.js';
import { IdentityStore } from '../identity-store.js';

const RUN = 'SIM-1-TEST';
const FP = `fp:${RUN}:SLR-T1:0`;
const raw = (n, over = {}) => ({ schemaVersion: 1, eventId: `AEV-T-${String(n).padStart(6, '0')}`, type: 'LOGIN_SUCCESS', sellerId: 'SLR-T1', sessionId: 'SES-T-1', deviceFingerprint: FP, ip: '198.19.0.7', geo: { city: 'Amsterdam', country: 'NL' }, userAgent: 'Mozilla/5.0\u0007 test', outcome: 'success', mfaMethod: null, channel: 'web', change: null, amount: null, ts: '2026-12-10T10:00:00.000Z', simulated: true, runId: RUN, ...over });
const identity = { sellerId: 'SLR-T1', country: 'NL', email: 'slr-t1@example.test', phone: '+1-555-0101', mfa: { enabled: false, method: null, enrolledAt: null }, bank: { token: 'btok_initial_0001', last4: '1111' }, passwordChangedAt: '2026-10-01T00:00:00.000Z', state: 'ACTIVE', lockReason: null, watchUntil: null, runId: RUN, simulated: true, createdAt: '2026-11-26T00:00:00.000Z' };
const rows = (db, t) => [...(db.tables.get(t)?.values() || [])].map(r => r.data);

let db, ing, log;
beforeEach(async () => {
  db = fakeQueryDb({ appendOnly: [{ table: 'account_change_journal', allowDelete: (d) => d.simulated === true }] });
  log = vi.fn();
  ing = createAtoIngestion({ getDb: () => db, getThresholds: () => ({ AUTO_APPROVE_MAX_RISK: 30, AUTO_REJECT_MIN_RISK: 66 }), log, clock: () => Date.parse('2026-12-12T00:00:00.000Z') });
  await new IdentityStore({ getDb: () => db }).provision({ ...identity });
  await new IpReputationStore({ getDb: () => db }).save({ ip: '198.19.0.7', asn: 'AS64503', networkType: 'hosting', abuseScore: 70, source: 'simulated', runIds: [RUN], runId: RUN, simulated: true });
});

describe('AtoIngestion.ingest', () => {
  it('scores a first login (versioned, banded) and writes event, device and session; never stores the fingerprint', async () => {
    const r = await ing.ingest(raw(1));
    expect(r.status).toBe('ingested');
    expect(r.score).toMatchObject({ value: 39, band: 'grey', weightsVersion: 'ato-weights-v1', featuresVersion: 'ato-features-v1', bands: { greyFrom: 31, highFrom: 66 } });
    expect(r.score.factors.map(f => f.feature)).toEqual(['device_new', 'network_risk', 'ip_abuse', 'mfa_method']);   // 20 + 10.5 + 5 + 3.5
    const [ev] = rows(db, 'auth_events');
    expect(ev).toMatchObject({ eventId: 'AEV-T-000001', networkType: 'hosting', asn: 'AS64503', userAgent: 'Mozilla/5.0 test', runId: RUN, simulated: true, ingestedAt: '2026-12-12T00:00:00.000Z' });
    expect(rows(db, 'auth_devices')).toEqual([expect.objectContaining({ deviceId: deviceIdFor('SLR-T1', FP), loginCount: 1, trust: 'known', firstSeen: '2026-12-10T10:00:00.000Z', runId: RUN })]);
    expect(rows(db, 'auth_sessions')).toEqual([expect.objectContaining({ sessionId: 'SES-T-1', status: 'ACTIVE', riskScore: 39, riskBand: 'grey', geo: expect.objectContaining({ lat: 52.3676 }) })]);
    expect(JSON.stringify([...db.tables.entries()].map(([t, m]) => [t, [...m.values()]]))).not.toContain(FP);
  });

  it('is idempotent by event id: a re-delivered event changes nothing', async () => {
    await ing.ingest(raw(1));
    expect((await ing.ingest(raw(1))).status).toBe('duplicate');
    expect(rows(db, 'auth_devices')[0].loginCount).toBe(1);
    expect(rows(db, 'auth_events')).toHaveLength(1);
    expect(ing.status()).toMatchObject({ received: 2, ingested: 1, duplicates: 1 });
  });

  it('journals changes with before/after, updates the identity, and catches an in-session device switch', async () => {
    await ing.ingest(raw(1));
    const email = await ing.ingest(raw(2, { type: 'EMAIL_CHANGED', ts: '2026-12-10T10:05:00.000Z', change: { field: 'email', after: 'slr-t1.new@example.test' } }));
    expect(email.score).toMatchObject({ value: 38, band: 'grey' });   // untrusted device 15 + hosting 10.5 + abuse 5 + action 7 = 37.5
    const bank = await ing.ingest(raw(3, { type: 'BANK_CHANGED', deviceFingerprint: 'atk:other', ts: '2026-12-10T10:09:00.000Z', change: { field: 'bank', after: { token: 'btok_attacker_0099', last4: '9999' } } }));
    expect(bank.score).toMatchObject({ value: 77, band: 'high', critical: ['session_mismatch'] });   // 20 + 10.5 + 5 + 6 + 10 + 25 = 76.5
    const journal = rows(db, 'account_change_journal');
    expect(journal).toEqual([
      expect.objectContaining({ entryId: 'JRN-AEV-T-000002', field: 'email', before: 'slr-t1@example.test', after: 'slr-t1.new@example.test', actor: 'seller', sessionId: 'SES-T-1', runId: RUN, simulated: true }),
      expect.objectContaining({ entryId: 'JRN-AEV-T-000003', field: 'bank', before: { token: 'btok_initial_0001', last4: '1111' }, after: { token: 'btok_attacker_0099', last4: '9999' } })
    ]);
    const idt = rows(db, 'seller_identities')[0];
    expect(idt).toMatchObject({ email: 'slr-t1.new@example.test', bank: { last4: '9999' } });
    expect(rows(db, 'auth_sessions')[0]).toMatchObject({ riskScore: 77, riskBand: 'high' });
  });

  it('records non-scored types without a score and applies session lifecycle', async () => {
    await ing.ingest(raw(1));
    const mfa = await ing.ingest(raw(2, { type: 'MFA_CHALLENGE_ISSUED', sessionId: null, mfaMethod: 'push', outcome: null, ts: '2026-12-10T11:00:00.000Z' }));
    expect(mfa).toMatchObject({ status: 'ingested', score: null });
    expect(rows(db, 'auth_devices')[0].challengeCount).toBe(1);
    await ing.ingest(raw(3, { type: 'SESSION_EXPIRED', outcome: null, ts: '2026-12-10T18:00:00.000Z' }));
    expect(rows(db, 'auth_sessions')[0].status).toBe('EXPIRED');
  });

  it('rejects untagged, unknown-account and malformed events and counts them by reason', async () => {
    expect(await ing.ingest(raw(1, { simulated: false }))).toMatchObject({ status: 'rejected', reason: 'not_simulated' });
    expect(await ing.ingest(raw(2, { sellerId: 'SLR-NOBODY' }))).toMatchObject({ status: 'rejected', reason: 'unknown_identity' });
    expect(await ing.ingest('not json')).toMatchObject({ status: 'rejected', reason: 'not_an_object' });
    expect(ing.status().rejectedBy).toEqual({ not_simulated: 1, unknown_identity: 1, not_an_object: 1 });
    expect(rows(db, 'auth_events')).toHaveLength(0);
  });

  it('isolates store failures: never throws, logs only the id and an error code', async () => {
    const broken = { ...db, insert: async (t, ...a) => { if (t === 'auth_events') throw Object.assign(new Error('boom slr-t1@example.test'), { code: 'ECONNRESET' }); return db.insert(t, ...a); } };
    const ing2 = createAtoIngestion({ getDb: () => broken, getThresholds: () => ({}), log });
    expect(await ing2.ingest(raw(1))).toEqual({ status: 'failed', eventId: 'AEV-T-000001', reason: 'ECONNRESET' });
    expect(log).toHaveBeenCalledWith('[ato] ingest failed for AEV-T-000001: ECONNRESET');
    expect(JSON.stringify(log.mock.calls)).not.toContain('@example.test');
    expect(ing2.status()).toMatchObject({ failed: 1, lastFailureCode: 'ECONNRESET' });
  });
});

describe('AtoIngestion consumer loop (Kafka stubbed)', () => {
  it('consumes auth.events on group ato-ingestion, in order, and reports status', async () => {
    const queue = [raw(1), raw(2, { type: 'LOGIN_FAILED', sessionId: null, outcome: 'failure', ts: '2026-12-10T10:01:00.000Z' })].map(value => ({ value }));
    const group = { addConsumer: vi.fn(), poll: vi.fn((_id, n) => queue.splice(0, n)) };
    const streaming = { createConsumerGroup: vi.fn(() => group) };
    await ing.start({ streaming });
    expect(streaming.createConsumerGroup).toHaveBeenCalledWith('ato-ingestion', 'auth.events');
    expect(group.addConsumer).toHaveBeenCalled();
    expect(await ing._poll()).toBe(2);
    expect(rows(db, 'auth_events').map(e => e.type)).toEqual(['LOGIN_SUCCESS', 'LOGIN_FAILED']);
    expect(ing.status()).toMatchObject({ consuming: true, ingested: 2, topic: 'auth.events', groupId: 'ato-ingestion' });
    expect(ing.status().latencyMs.samples).toBe(2);
    ing.stop();
    expect(ing.status().consuming).toBe(false);
  });
  it('refuses to start without a streaming engine', async () => {
    await expect(ing.start({ streaming: null })).rejects.toMatchObject({ code: 'streaming_unavailable' });
  });
});
```

- [ ] **Step 2: Run them to verify they fail**

Run: `npx vitest run backend/agents/core/account-security/__tests__/event-schema.test.js backend/services/ato/__tests__/mask.test.js backend/services/ato/__tests__/scoring.test.js backend/services/ato/__tests__/ingestion.test.js`
Expected: FAIL (`Cannot find module …`).

- [ ] **Step 3: Implement the core validator** — `backend/agents/core/account-security/event-schema.js`:

```js
// backend/agents/core/account-security/event-schema.js
/** Validates and normalizes one auth event (ATO spec §4). The device fingerprint is hashed into a device id and dropped;
 *  the user agent is untrusted text (control characters stripped, 256 code points). Geo coordinates come from the
 *  static city table only (R6). */
import { AUTH_EVENT_TYPES, CHANGE_EVENT_FIELDS, MFA_METHODS, EVENT_OUTCOMES, EVENT_CHANNELS } from './event-types.js';
import { deviceIdFor } from './devices.js';
import { cityGeo } from './geo.js';
import { assertField, isIsoTs } from './fields.js';

const ID = /^[A-Za-z0-9:_.-]{1,128}$/;
const RUN = /^[A-Za-z0-9_-]{1,64}$/;
const OCTET = '(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)';
const IPV4 = new RegExp(`^${OCTET}(?:\\.${OCTET}){3}$`);
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/g;

export const cleanText = (v, max) => [...String(v).replace(CONTROL, '')].slice(0, max).join('');
const fail = (reason) => ({ ok: false, reason });

function normalizeChange(field, change) {
  if (!change || change.field !== field) return null;
  const after = change.after;
  if (field === 'email') return typeof after === 'string' && after.length <= 254 && /^[^@\s]+@[^@\s]+$/.test(after) ? { field, after } : null;
  if (field === 'phone') return typeof after === 'string' && /^\+?[0-9 -]{6,20}$/.test(after) ? { field, after } : null;
  if (field === 'mfa') return after && MFA_METHODS.includes(after.method) ? { field, after: { method: after.method } } : null;
  if (field === 'bank') return after && /^[A-Za-z0-9_]{8,64}$/.test(String(after.token)) && /^\d{4}$/.test(String(after.last4)) ? { field, after: { token: after.token, last4: String(after.last4) } } : null;
  return null;
}

export function normalizeAuthEvent(raw, { accountField = 'accountId', requireSimulated = true } = {}) {
  assertField(accountField);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return fail('not_an_object');
  if (raw.schemaVersion !== 1) return fail('schema_version');
  if (!AUTH_EVENT_TYPES.includes(raw.type)) return fail('unknown_type');
  if (!ID.test(String(raw.eventId ?? ''))) return fail('event_id');
  const accountId = raw[accountField];
  if (!ID.test(String(accountId ?? ''))) return fail('account_id');
  if (requireSimulated && (raw.simulated !== true || !RUN.test(String(raw.runId ?? '')))) return fail('not_simulated');
  if (!isIsoTs(raw.ts)) return fail('ts');
  if (raw.sessionId != null && !ID.test(String(raw.sessionId))) return fail('session_id');
  if (raw.ip != null && !IPV4.test(String(raw.ip))) return fail('ip');
  const fp = raw.deviceFingerprint == null ? null : String(raw.deviceFingerprint);
  if (fp !== null && (fp.length === 0 || fp.length > 128)) return fail('fingerprint');
  const country = raw.geo?.country == null ? null : String(raw.geo.country);
  if (country !== null && !/^[A-Z]{2}$/.test(country)) return fail('geo');
  const city = raw.geo?.city == null ? null : cleanText(raw.geo.city, 64);
  const place = country && city ? cityGeo(country, city) : null;
  const field = CHANGE_EVENT_FIELDS[raw.type];
  const change = field ? normalizeChange(field, raw.change) : null;
  if (field && !change) return fail('change');
  let amount = null;
  if (raw.type === 'PAYOUT_REQUESTED') {
    amount = Number(raw.amount);
    if (raw.amount === null || raw.amount === undefined || !(Number.isFinite(amount) && amount >= 0 && amount <= 1e7)) return fail('amount');
  }
  if (raw.mfaMethod != null && !MFA_METHODS.includes(raw.mfaMethod)) return fail('mfa_method');
  if (raw.outcome != null && !EVENT_OUTCOMES.includes(raw.outcome)) return fail('outcome');
  if (raw.channel != null && !EVENT_CHANNELS.includes(raw.channel)) return fail('channel');
  const id = String(accountId);
  return {
    ok: true,
    accountId: id,
    event: {
      schemaVersion: 1, eventId: raw.eventId, type: raw.type, [accountField]: id, sessionId: raw.sessionId ?? null,
      deviceId: fp ? deviceIdFor(id, fp) : null, ip: raw.ip ?? null,
      geo: country || city ? { country, city, lat: place?.lat ?? null, lon: place?.lon ?? null } : null,
      userAgent: raw.userAgent == null ? null : cleanText(raw.userAgent, 256), outcome: raw.outcome ?? null,
      mfaMethod: raw.mfaMethod ?? null, channel: raw.channel ?? null, change, amount, ts: raw.ts,
      simulated: raw.simulated === true, runId: raw.runId ?? null
    }
  };
}
```

- [ ] **Step 4: Implement the seller wiring**

`backend/services/ato/constants.js`:

```js
// backend/services/ato/constants.js — seller-domain constants for the ATO module (plan ATO-1 rulings 5, 6, 13, 18).
export const AUTH_TOPIC = 'auth.events';
export const INGESTION_GROUP = 'ato-ingestion';          // Kafka group id ato-ingestion-auth-events (streaming engine suffix)
export const ACCOUNT_FIELD = 'sellerId';
export const JOURNAL_ACTORS = Object.freeze(['seller', 'analyst', 'system']);
export const RUN_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
export const SELLER_ID_RE = /^[A-Za-z0-9:_.-]{1,128}$/;
export const DEFAULT_WORLD_SEED = 20261212;
```

`backend/services/ato/mask.js`:

```js
// backend/services/ato/mask.js — every ATO API output goes through these (R9). Bank tokens never leave the server.
export function maskEmail(v) {
  if (v === null || v === undefined) return null;
  const s = String(v);
  const at = s.lastIndexOf('@');
  if (at < 1) return '***';
  return `${s[0]}***@${s.slice(at + 1)}`;
}
export function maskPhone(v) {
  if (v === null || v === undefined) return null;
  const digits = String(v).replace(/\D/g, '');
  return digits.length >= 2 ? `***-**${digits.slice(-2)}` : '***';
}
export function maskBank(v) {
  if (v === null || v === undefined) return null;
  const last4 = typeof v === 'object' ? String(v.last4 ?? '') : '';
  return /^\d{4}$/.test(last4) ? `****${last4}` : '****';
}
export const maskMfa = (v) => (v ? { enabled: Boolean(v.enabled), method: v.method ?? null } : null);
export function maskChangeValue(field, v) {
  switch (field) {
    case 'email': return maskEmail(v);
    case 'phone': return maskPhone(v);
    case 'bank': return maskBank(v);
    case 'mfa': return maskMfa(v);
    default: return null;
  }
}
export function maskIdentity(idt) {
  if (!idt) return null;
  return {
    sellerId: idt.sellerId, country: idt.country ?? null, email: maskEmail(idt.email), phone: maskPhone(idt.phone),
    mfa: maskMfa(idt.mfa), bank: maskBank(idt.bank), state: idt.state, passwordChangedAt: idt.passwordChangedAt ?? null,
    watchUntil: idt.watchUntil ?? null, runId: idt.runId, simulated: idt.simulated === true
  };
}
```

`backend/services/ato/identity-store.js`:

```js
// backend/services/ato/identity-store.js — seller_identities (synthetic contact data, MFA, bank token; ATO spec §4).
import { rowData } from '../../agents/core/account-security/fields.js';

const TABLE = 'seller_identities';
const PK = 'seller_id';

export class IdentityStore {
  constructor({ getDb }) { this.getDb = getDb; }

  async get(sellerId) { return sellerId ? rowData(await this.getDb().getById(TABLE, PK, sellerId)) : null; }

  async provision(identity) {
    if (await this.get(identity.sellerId)) throw Object.assign(new Error(`identity ${identity.sellerId} exists`), { code: 'identity_exists' });
    await this.getDb().insert(TABLE, PK, identity.sellerId, identity);
    return identity;
  }

  async _update(sellerId, mutate, ts) {
    const cur = await this.get(sellerId);
    if (!cur) throw Object.assign(new Error('unknown identity'), { code: 'unknown_identity' });
    const next = { ...mutate(cur), updatedAt: ts };
    await this.getDb().update(TABLE, PK, sellerId, next);
    return next;
  }

  applyChange(sellerId, field, after, ts) {
    return this._update(sellerId, (cur) => {
      if (field === 'email') return { ...cur, email: after };
      if (field === 'phone') return { ...cur, phone: after };
      if (field === 'bank') return { ...cur, bank: { token: after.token, last4: after.last4 } };
      if (field === 'mfa') return { ...cur, mfa: { enabled: true, method: after.method, enrolledAt: ts } };
      throw new Error(`unknown identity field: ${field}`);
    }, ts);
  }

  setPasswordChangedAt(sellerId, ts) { return this._update(sellerId, (cur) => ({ ...cur, passwordChangedAt: ts }), ts); }

  async listByRun(runId, limit = 1000) {
    const rows = await this.getDb().query(TABLE, "data->>'runId' = ?", [runId], limit);
    return rows.map(rowData).filter(i => i && i.runId === runId);
  }
}
```

`backend/services/ato/signals.js`:

```js
// backend/services/ato/signals.js — external restriction signal for the scorer: messaging CONVERSATION_RESTRICTED risk events.
import { rowData } from '../../agents/core/account-security/fields.js';

export function messagingRestrictions({ getDb }) {
  return async (sellerId, sinceIso, untilIso) => {
    const rows = await getDb().query('risk_events', "data->>'sellerId' = ? AND data->>'eventType' = ?", [sellerId, 'CONVERSATION_RESTRICTED'], 100);
    return rows.map(rowData).filter(e => e && e.sellerId === sellerId && e.eventType === 'CONVERSATION_RESTRICTED' && e.createdAt >= sinceIso && e.createdAt < untilIso).length;
  };
}
```

`backend/services/ato/config/ato-weights-v1.json`:

```json
{
  "version": "ato-weights-v1",
  "featuresVersion": "ato-features-v1",
  "description": "ATO-1 deterministic weights (points per unit signal; the sum is capped at 100). Changing any number requires a new version file; every score records weightsVersion.",
  "weights": {
    "device_new": 20,
    "device_untrusted": 15,
    "travel_kmh": 25,
    "network_risk": 15,
    "ip_abuse": 10,
    "login_hour_deviation": 8,
    "fail_velocity_account": 15,
    "fail_velocity_ip": 15,
    "fail_velocity_device": 10,
    "mfa_method": 5,
    "recent_sensitive_changes": 12,
    "action_sensitivity": 10,
    "session_mismatch": 25,
    "external_restriction_7d": 8,
    "campaign_infra": 0
  },
  "critical": [
    { "feature": "travel_kmh", "rawGte": 1000 },
    { "feature": "session_mismatch", "rawEq": "device" }
  ]
}
```

`backend/services/ato/scoring.js`:

```js
// backend/services/ato/scoring.js
/** Seller wiring of the scoring core: versioned weights (config/ato-weights-v1.json) and bands from the ThresholdManager
 *  for the ATO agent (plan ATO-1 ruling 3). A ThresholdManager failure falls back to the agent's 31/66 bands. */
import { readFileSync } from 'fs';
import { validateWeights, bandsFromThresholds, DEFAULT_BANDS } from '../../agents/core/account-security/scorer.js';
import { scoreAuthEvent } from '../../agents/core/account-security/score-event.js';
import { getThresholdManager } from '../../agents/core/threshold-manager.js';

export const ATO_AGENT_ID = 'ATO_DETECTION';
export const ATO_WEIGHTS = Object.freeze(validateWeights(JSON.parse(readFileSync(new URL('./config/ato-weights-v1.json', import.meta.url), 'utf8'))));

export function createAtoScorer({ weights = ATO_WEIGHTS, getThresholds = () => getThresholdManager().getThresholds(ATO_AGENT_ID) } = {}) {
  const bands = () => {
    try { return bandsFromThresholds(getThresholds()); } catch { return { ...DEFAULT_BANDS }; }
  };
  return { weights, bands, score: (event, accountId, history) => scoreAuthEvent({ event, accountId, history, weights, bands: bands() }) };
}
```

`backend/services/ato/ingestion.js`:

```js
// backend/services/ato/ingestion.js
/**
 * Kafka auth.events -> identity tables, with deterministic scoring (ATO spec §3, §6; plan ATO-1 rulings 5, 6, 22).
 * Order per event: validate -> duplicate check -> score (reads prior state only) -> devices/sessions/journal/identity ->
 * auth_events row LAST (the commit marker, so a re-delivered event is a duplicate). Never throws; logs carry only the
 * event id and an error code (no payload, no PII). ATO-1 records scores and bands only: nothing is stepped up,
 * revoked, held or locked.
 */
import { EventStore } from '../../agents/core/account-security/events.js';
import { SessionStore } from '../../agents/core/account-security/sessions.js';
import { DeviceStore } from '../../agents/core/account-security/devices.js';
import { ChangeJournal } from '../../agents/core/account-security/journal.js';
import { IpReputationStore } from '../../agents/core/account-security/ip-reputation.js';
import { AuthHistory } from '../../agents/core/account-security/history.js';
import { normalizeAuthEvent } from '../../agents/core/account-security/event-schema.js';
import { CHANGE_EVENT_FIELDS } from '../../agents/core/account-security/event-types.js';
import { SCORED_TYPES } from '../../agents/core/account-security/features.js';
import { percentiles } from '../../agents/core/account-security/stats.js';
import { ACCOUNT_FIELD, AUTH_TOPIC, INGESTION_GROUP, JOURNAL_ACTORS } from './constants.js';
import { IdentityStore } from './identity-store.js';
import { messagingRestrictions } from './signals.js';
import { createAtoScorer } from './scoring.js';

const LATENCY_WINDOW = 1000;
export const errorCode = (err) => String(err?.code || err?.name || 'error').slice(0, 64);

function journalValue(field, identity) {
  if (field === 'email') return identity.email ?? null;
  if (field === 'phone') return identity.phone ?? null;
  if (field === 'bank') return identity.bank ?? null;
  return { enabled: Boolean(identity.mfa?.enabled), method: identity.mfa?.method ?? null };
}

export class AtoIngestion {
  constructor({ stores, identities, history, scorer, groupId = INGESTION_GROUP, consumerId = `ato-ingestion-${process.pid}`, pollMs = 250, batch = 50, clock = Date.now, log = (m) => console.warn(m) }) {
    Object.assign(this, { stores, identities, history, scorer, groupId, consumerId, pollMs, batch, clock, log });
    this.group = null;
    this.timer = null;
    this.busy = false;
    this.latencies = [];
    this.stats = { received: 0, ingested: 0, duplicates: 0, rejected: 0, failed: 0, rejectedBy: {}, lastEventTs: null, lastIngestedAt: null, lastFailureCode: null };
  }

  _reject(reason, eventId) {
    this.stats.rejected++;
    this.stats.rejectedBy[reason] = (this.stats.rejectedBy[reason] || 0) + 1;
    return { status: 'rejected', eventId, reason };
  }

  async ingest(raw) {
    this.stats.received++;
    let eventId = null;
    try {
      const n = normalizeAuthEvent(raw, { accountField: ACCOUNT_FIELD });
      if (!n.ok) return this._reject(n.reason, typeof raw?.eventId === 'string' ? raw.eventId.slice(0, 128) : null);
      const e = n.event;
      eventId = e.eventId;
      const sellerId = n.accountId;
      if (await this.stores.events.get(eventId)) { this.stats.duplicates++; return { status: 'duplicate', eventId }; }
      const identity = await this.identities.get(sellerId);
      if (!identity) return this._reject('unknown_identity', eventId);
      const rep = e.ip ? await this.stores.ipReputation.get(e.ip) : null;
      e.asn = rep?.asn ?? null;
      e.networkType = rep?.networkType ?? null;
      e.score = SCORED_TYPES.has(e.type) ? await this.scorer.score(e, sellerId, this.history) : null;
      await this._applyState(e, sellerId, identity);
      const now = new Date(this.clock()).toISOString();
      await this.stores.events.insert({ ...e, ingestedAt: now });
      this.stats.ingested++;
      this.stats.lastEventTs = e.ts;
      this.stats.lastIngestedAt = now;
      if (e.score) { this.latencies.push(e.score.computedMs); if (this.latencies.length > LATENCY_WINDOW) this.latencies.shift(); }
      return { status: 'ingested', eventId, score: e.score };
    } catch (err) {
      this.stats.failed++;
      this.stats.lastFailureCode = errorCode(err);
      this.log(`[ato] ingest failed for ${eventId ?? 'an unparsed event'}: ${errorCode(err)}`);
      return { status: 'failed', eventId, reason: errorCode(err) };
    }
  }

  async _applyState(e, sellerId, identity) {
    const { devices, sessions, journal } = this.stores;
    const ts = e.ts;
    if (e.deviceId) {
      const d = (await devices.get(e.deviceId)) || { deviceId: e.deviceId, sellerId, firstSeen: ts, lastSeen: ts, loginCount: 0, failedLoginCount: 0, challengeCount: 0, blockCount: 0, runId: e.runId, simulated: e.simulated };
      const next = { ...d };
      if (e.type === 'LOGIN_SUCCESS') next.loginCount += 1;
      if (e.type === 'LOGIN_FAILED') next.failedLoginCount += 1;
      if (e.type === 'MFA_CHALLENGE_ISSUED') next.challengeCount += 1;
      if (ts > next.lastSeen) next.lastSeen = ts;
      if (ts < next.firstSeen) next.firstSeen = ts;
      next.trust = DeviceStore.trustOf(next);
      await devices.save(next);
    }
    if (e.type === 'LOGIN_SUCCESS' && e.sessionId) {
      await sessions.save({
        sessionId: e.sessionId, sellerId, deviceId: e.deviceId, ip: e.ip, asn: e.asn, networkType: e.networkType, geo: e.geo,
        userAgent: e.userAgent, createdAt: ts, lastSeenAt: ts, status: 'ACTIVE', riskScore: e.score?.value ?? null,
        riskBand: e.score?.band ?? null, mfaMethod: e.mfaMethod, stepUpSatisfied: false, runId: e.runId, simulated: e.simulated
      });
    } else if (e.sessionId) {
      const s = await sessions.get(e.sessionId);
      if (s) {
        const next = { ...s, lastSeenAt: ts > s.lastSeenAt ? ts : s.lastSeenAt };
        if (e.score && (next.riskScore === null || next.riskScore === undefined || e.score.value > next.riskScore)) { next.riskScore = e.score.value; next.riskBand = e.score.band; }
        if (e.type === 'SESSION_EXPIRED') next.status = 'EXPIRED';
        if (e.type === 'SESSION_REVOKED') next.status = 'REVOKED';
        await sessions.save(next);
      }
    }
    const field = CHANGE_EVENT_FIELDS[e.type];
    if (field) {
      const after = field === 'mfa' ? { enabled: true, method: e.change.after.method } : e.change.after;
      try {
        await journal.append({ entryId: `JRN-${e.eventId}`, sellerId, field, before: journalValue(field, identity), after, sessionId: e.sessionId, actor: e.sessionId ? 'seller' : 'system', sourceEventId: e.eventId, compensates: null, ts, runId: e.runId, simulated: e.simulated });
      } catch (err) {
        if (err?.code !== 'journal_entry_exists') throw err;   // re-delivery after a partial write: the entry is already there
      }
      await this.identities.applyChange(sellerId, field, e.change.after, ts);
    }
    if (e.type === 'PASSWORD_RESET_COMPLETED') await this.identities.setPasswordChangedAt(sellerId, ts);
  }

  async start({ streaming }) {
    this.stop();
    if (!streaming?.createConsumerGroup) throw Object.assign(new Error('streaming engine unavailable'), { code: 'streaming_unavailable' });
    this.group = streaming.createConsumerGroup(this.groupId, AUTH_TOPIC);
    this.group.addConsumer?.(this.consumerId);
    this.timer = setInterval(() => { this._poll().catch(err => this.log(`[ato] ingestion poll failed: ${errorCode(err)}`)); }, this.pollMs);
    this.timer.unref?.();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async _poll() {
    if (this.busy || !this.group) return 0;
    this.busy = true;
    let n = 0;
    try {
      const messages = (await this.group.poll(this.consumerId, this.batch)) || [];
      for (const m of messages) { await this.ingest(m.value); n++; }   // sequential: per-seller order is kept (key = sellerId)
    } finally {
      this.busy = false;
    }
    return n;
  }

  status() {
    return {
      topic: AUTH_TOPIC, groupId: this.groupId, consuming: Boolean(this.group && this.timer),
      ...this.stats, rejectedBy: { ...this.stats.rejectedBy }, latencyMs: percentiles(this.latencies)
    };
  }
}

export function createAtoIngestion({ getDb, getThresholds, groupId, pollMs, log, clock } = {}) {
  const opts = { getDb, accountField: ACCOUNT_FIELD };
  const stores = {
    events: new EventStore(opts), sessions: new SessionStore(opts), devices: new DeviceStore(opts),
    journal: new ChangeJournal({ ...opts, actors: JOURNAL_ACTORS }), ipReputation: new IpReputationStore({ getDb })
  };
  const identities = new IdentityStore({ getDb });
  const history = new AuthHistory({ ...stores, identityOf: (id) => identities.get(id), externalSignals: messagingRestrictions({ getDb }) });
  return new AtoIngestion({
    stores, identities, history, scorer: createAtoScorer(getThresholds ? { getThresholds } : {}),
    ...(groupId ? { groupId } : {}), ...(pollMs ? { pollMs } : {}), ...(log ? { log } : {}), ...(clock ? { clock } : {})
  });
}
```

- [ ] **Step 5: Run the tests to verify they pass**

Run: `npx vitest run backend/agents/core/account-security backend/services/ato`
Expected: PASS. The boundary test also covers `event-schema.js`.

- [ ] **Step 6: Commit**

```bash
git add backend/agents/core/account-security/event-schema.js backend/agents/core/account-security/__tests__/event-schema.test.js \
  backend/services/ato/constants.js backend/services/ato/mask.js backend/services/ato/identity-store.js backend/services/ato/signals.js \
  backend/services/ato/scoring.js backend/services/ato/config/ato-weights-v1.json backend/services/ato/ingestion.js \
  backend/services/ato/__tests__/mask.test.js backend/services/ato/__tests__/scoring.test.js backend/services/ato/__tests__/ingestion.test.js
git commit -m "feat(ato): auth event validation, seller wiring, weights v1 and idempotent ingestion with scoring

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---
### Task 7: Kafka privacy (`auth.events` never reaches the WebSocket bus), failure-isolated gateway start, ingestion status runtime

**Files:**
- Create: `backend/streaming/private-topics.js`, `backend/services/ato/boot.js`, `backend/services/ato/runtime.js`
- Modify:
  - `backend/streaming/kafka-stream-engine.js` (import, `DEFAULT_TOPICS`, the produce bridge, the consumer bridge)
  - `backend/streaming/stream-engine.js` (import, `DEFAULT_TOPICS`, the produce bridge)
  - `backend/gateway/server.js` (imports, ATO start after the fairness block, SIGTERM)
  - `.env.example`
- Test: `backend/streaming/__tests__/private-topics.test.js`, `backend/services/ato/__tests__/boot.test.js` (create)

**Interfaces:**
- Consumes (Task 6): `createAtoIngestion({ getDb }) -> AtoIngestion` (`start({ streaming })`, `stop()`, `status()`), `AUTH_TOPIC`, `INGESTION_GROUP`. Also the streaming factory's `getStreamingBackend()` and `getStreamingBackendType()`.
- Produces:
  - `private-topics.js`: `PRIVATE_TOPICS = ['auth.events']`, `isPrivateTopic(name) -> boolean`.
  - Both engines create `auth.events` at start or connect and never call `eventBus.publish` for it.
  - `runtime.js`: `getAtoRuntime() -> runtime|null`, `setAtoRuntime(runtime)`.
  - `boot.js`: `startAtoServices({ env = process.env, getDb, getStreaming, getStreamingBackendType, createIngestion = createAtoIngestion, log = console.log }) -> runtime`. The runtime is `{ ingestion: AtoIngestion|null, streaming, ingestionStatus: { enabled, reason } }`.
    - It never throws.
    - Reasons: `disabled_by_env`, `migration_022_missing`, `db_probe_failed:<code>`, `kafka_unavailable`, `start_failed:<code>`.
    - Task 9 adds `scheduler` and `schedulerStatus`.

- [ ] **Step 1: Write the failing tests**

`backend/streaming/__tests__/private-topics.test.js`:

```js
// Plan ATO-1 ruling 5: identity events must never reach the WebSocket bus (the gateway forwards every bus event to every client).
import { describe, it, expect, vi, beforeEach } from 'vitest';

const published = vi.hoisted(() => []);
const kafka = vi.hoisted(() => ({ created: [], eachMessage: {} }));
vi.mock('../../gateway/websocket/event-bus.js', () => ({ getEventBus: () => ({ publish: (type, data) => { published.push({ type, data }); } }) }));
vi.mock('kafkajs', () => ({
  logLevel: { WARN: 4 },
  Kafka: class {
    producer() { return { connect: async () => {}, send: async () => [{ partition: 0, offset: '1' }], disconnect: async () => {} }; }
    admin() { return { connect: async () => {}, listTopics: async () => [], createTopics: async ({ topics }) => { kafka.created.push(...topics.map(t => t.topic)); }, disconnect: async () => {} }; }
    consumer({ groupId }) { return { connect: async () => {}, subscribe: async () => {}, run: async ({ eachMessage }) => { kafka.eachMessage[groupId] = eachMessage; }, disconnect: async () => {} }; }
  }
}));

const { PRIVATE_TOPICS, isPrivateTopic } = await import('../private-topics.js');
const { KafkaStreamEngine } = await import('../kafka-stream-engine.js');
const { getStreamEngine } = await import('../stream-engine.js');
const tick = async () => { for (let i = 0; i < 5; i++) await new Promise(r => setImmediate(r)); };
const msg = (value) => ({ partition: 0, message: { value: Buffer.from(JSON.stringify(value)), offset: '0', key: Buffer.from('SLR-1'), timestamp: String(Date.now()) } });

beforeEach(() => { published.length = 0; });

describe('private topics', () => {
  it('auth.events is private', () => {
    expect(PRIVATE_TOPICS).toEqual(['auth.events']);
    expect(isPrivateTopic('auth.events')).toBe(true);
    expect(isPrivateTopic('risk.events')).toBe(false);
  });

  it('KafkaStreamEngine creates auth.events at connect and never bridges it on produce', async () => {
    const engine = new KafkaStreamEngine();
    await engine.connect();
    expect(kafka.created).toContain('auth.events');
    await engine.produce('auth.events', 'SLR-1', { ip: '198.19.0.1', userAgent: 'x' });
    expect(published).toEqual([]);
    await engine.produce('risk.events', 'SLR-1', { a: 1 });
    expect(published.map(p => p.type)).toEqual(['risk:event']);   // control: public topics still bridge
  });

  it('KafkaStreamEngine never bridges consumed auth.events messages, but still buffers them for poll()', async () => {
    const engine = new KafkaStreamEngine();
    await engine.connect();
    const priv = engine.createConsumerGroup('g-priv', 'auth.events');
    const pub = engine.createConsumerGroup('g-pub', 'risk.events');
    await tick();
    await kafka.eachMessage['g-priv-auth-events']({ topic: 'auth.events', ...msg({ ip: '198.19.0.1' }) });
    expect(published).toEqual([]);
    expect(priv.poll('c', 10).map(m => m.value)).toEqual([{ ip: '198.19.0.1' }]);
    await kafka.eachMessage['g-pub-risk-events']({ topic: 'risk.events', ...msg({ a: 1 }) });
    expect(published.map(p => p.type)).toEqual(['risk:event']);
    expect(pub.poll('c', 10)).toHaveLength(1);
  });

  it('the in-process engine has the topic and does not bridge it', () => {
    const engine = getStreamEngine();
    engine.produce('auth.events', 'SLR-1', { ip: '198.19.0.1' });
    expect(published).toEqual([]);
    engine.produce('risk.events', 'SLR-1', { a: 1 });
    expect(published.map(p => p.type)).toEqual(['risk:event']);
  });
});
```

`backend/services/ato/__tests__/boot.test.js`:

```js
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { startAtoServices } from '../boot.js';
import { getAtoRuntime, setAtoRuntime } from '../runtime.js';

const okDb = () => ({ count: vi.fn(async () => 0) });
const fakeIngestion = (overrides = {}) => ({ start: vi.fn(async () => {}), stop: vi.fn(), status: () => ({ consuming: true }), ...overrides });
const base = (over = {}) => ({ env: {}, getDb: okDb, getStreaming: vi.fn(async () => ({ createConsumerGroup: vi.fn() })), getStreamingBackendType: () => 'kafka', createIngestion: vi.fn(() => fakeIngestion()), log: vi.fn(), ...over });

beforeEach(() => setAtoRuntime(null));

describe('startAtoServices (R4: failure-isolated, never blocks boot)', () => {
  it('starts ingestion on Kafka by default (ATO_INGESTION unset = true) and publishes the runtime', async () => {
    const opts = base();
    const rt = await startAtoServices(opts);
    expect(rt.ingestionStatus).toEqual({ enabled: true, reason: null });
    expect(opts.createIngestion).toHaveBeenCalledWith({ getDb: opts.getDb });
    expect(rt.ingestion.start).toHaveBeenCalledWith({ streaming: await opts.getStreaming.mock.results[0].value });
    expect(getAtoRuntime()).toBe(rt);
    expect(opts.log).toHaveBeenCalledWith('[ato] ingestion on (Kafka auth.events, group ato-ingestion)');
  });
  it('ATO_INGESTION=false disables it without touching Kafka or the database', async () => {
    const opts = base({ env: { ATO_INGESTION: 'false' }, getDb: vi.fn() });
    const rt = await startAtoServices(opts);
    expect(rt.ingestionStatus).toEqual({ enabled: false, reason: 'disabled_by_env' });
    expect(opts.getStreaming).not.toHaveBeenCalled();
    expect(opts.getDb).not.toHaveBeenCalled();
    expect(opts.log).toHaveBeenCalledWith('[ato] ingestion OFF: disabled_by_env');
  });
  it('migration 022 missing -> disabled with a reason; boot continues', async () => {
    const rt = await startAtoServices(base({ getDb: () => ({ count: async () => { throw Object.assign(new Error('relation "auth_events" does not exist'), { code: '42P01' }); } }) }));
    expect(rt.ingestionStatus).toEqual({ enabled: false, reason: 'migration_022_missing' });
    expect(rt.ingestion).toBeNull();
  });
  it('another database failure is reported by code only', async () => {
    const rt = await startAtoServices(base({ getDb: () => ({ count: async () => { throw Object.assign(new Error('password=hunter2 refused'), { code: 'ECONNREFUSED' }); } }) }));
    expect(rt.ingestionStatus).toEqual({ enabled: false, reason: 'db_probe_failed:ECONNREFUSED' });
  });
  it('the factory fell back to the in-process engine -> kafka_unavailable (never ingests off Kafka)', async () => {
    const opts = base({ getStreamingBackendType: () => 'memory' });
    const rt = await startAtoServices(opts);
    expect(rt.ingestionStatus).toEqual({ enabled: false, reason: 'kafka_unavailable' });
    expect(opts.createIngestion).not.toHaveBeenCalled();
  });
  it('a start failure stops the half-started ingestion and is reported', async () => {
    const ing = fakeIngestion({ start: vi.fn(async () => { throw Object.assign(new Error('x'), { code: 'KAFKA_DOWN' }); }) });
    const rt = await startAtoServices(base({ createIngestion: () => ing }));
    expect(rt.ingestionStatus).toEqual({ enabled: false, reason: 'start_failed:KAFKA_DOWN' });
    expect(ing.stop).toHaveBeenCalled();
    expect(rt.ingestion).toBeNull();
  });
});
```

- [ ] **Step 2: Run them to verify they fail**

Run: `npx vitest run backend/streaming/__tests__/private-topics.test.js backend/services/ato/__tests__/boot.test.js`
Expected: FAIL (`Cannot find module '../private-topics.js'`, `'../boot.js'`).

- [ ] **Step 3: Private topics**

`backend/streaming/private-topics.js`:

```js
// backend/streaming/private-topics.js
/** Topics whose payloads carry identity data (ATO auth events: IPs, geo, user agents). Both streaming engines create
 *  them but never bridge them to the WebSocket event bus, which the gateway forwards to every connected client. */
export const PRIVATE_TOPICS = Object.freeze(['auth.events']);
export const isPrivateTopic = (name) => PRIVATE_TOPICS.includes(name);
```

`backend/streaming/kafka-stream-engine.js`:
- Add `import { PRIVATE_TOPICS, isPrivateTopic } from './private-topics.js';` after the kafkajs import.
- Replace `const DEFAULT_TOPICS = Object.keys(TOPIC_EVENT_MAP);` with `const DEFAULT_TOPICS = [...Object.keys(TOPIC_EVENT_MAP), ...PRIVATE_TOPICS];`.
- In `produce`, change `if (eventBus) {` (the "Bridge to event bus for WebSocket clients" block) to `if (eventBus && !isPrivateTopic(topicName)) {`.
- In `createConsumerGroup`'s `eachMessage`, change `if (eventBus) {` to `if (eventBus && !isPrivateTopic(topic)) {`.

`backend/streaming/stream-engine.js`:
- Add `import { PRIVATE_TOPICS, isPrivateTopic } from './private-topics.js';` after `import crypto from 'crypto';`.
- In `DEFAULT_TOPICS`, replace the last entry `'safety.scan.requested'` with:

```js
  'safety.scan.requested',
  // Identity topics (never bridged to the WebSocket bus)
  ...PRIVATE_TOPICS
```

- In `produce`, change `if (eventBus) {` to `if (eventBus && !isPrivateTopic(topicName)) {`.

- [ ] **Step 4: Runtime and boot**

`backend/services/ato/runtime.js`:

```js
// backend/services/ato/runtime.js — the gateway's ATO runtime (ingestion, scheduler and their statuses) for the API.
let current = null;
export const getAtoRuntime = () => current;
export const setAtoRuntime = (runtime) => { current = runtime; };
```

`backend/services/ato/boot.js`:

```js
// backend/services/ato/boot.js
/**
 * Starts ATO-1 inside the gateway (R4). Never throws and never blocks boot: ATO_INGESTION=false, migration 022 missing,
 * a database failure, Kafka unavailable (the streaming factory silently falls back to the in-process engine: ATO
 * refuses it) or a start error leave ingestion OFF with a reason that GET /api/ato/security/status reports.
 */
import { createAtoIngestion, errorCode } from './ingestion.js';
import { isMissingAtoTable } from './tables.js';
import { AUTH_TOPIC, INGESTION_GROUP } from './constants.js';
import { setAtoRuntime } from './runtime.js';

export async function startAtoServices({ env = process.env, getDb, getStreaming, getStreamingBackendType, createIngestion = createAtoIngestion, log = console.log }) {
  const runtime = { ingestion: null, streaming: null, ingestionStatus: { enabled: false, reason: null } };
  const off = (reason) => { runtime.ingestionStatus = { enabled: false, reason }; };
  try {
    if (String(env.ATO_INGESTION ?? 'true').toLowerCase() === 'false') off('disabled_by_env');
    else {
      let probeFailed = false;
      try { await getDb().count('auth_events'); } catch (err) { probeFailed = true; off(isMissingAtoTable(err) ? 'migration_022_missing' : `db_probe_failed:${errorCode(err)}`); }
      if (!probeFailed) {
        const streaming = await getStreaming();
        if (getStreamingBackendType() !== 'kafka') off('kafka_unavailable');
        else {
          const ingestion = createIngestion({ getDb });
          try {
            await ingestion.start({ streaming });
          } catch (err) {
            ingestion.stop?.();
            throw err;
          }
          runtime.ingestion = ingestion;
          runtime.streaming = streaming;
          runtime.ingestionStatus = { enabled: true, reason: null };
        }
      }
    }
  } catch (err) {
    runtime.ingestion = null;
    off(`start_failed:${errorCode(err)}`);
  }
  setAtoRuntime(runtime);
  log(runtime.ingestionStatus.enabled ? `[ato] ingestion on (Kafka ${AUTH_TOPIC}, group ${INGESTION_GROUP})` : `[ato] ingestion OFF: ${runtime.ingestionStatus.reason}`);
  return runtime;
}
```

- [ ] **Step 5: Gateway wiring** — `backend/gateway/server.js`.
  - After `import { governanceFor } from '../services/trust-safety/governance/services.js';` add:

```js
import { startAtoServices } from '../services/ato/boot.js';
import { getAtoRuntime } from '../services/ato/runtime.js';
```

  - Right after the fairness block (after the closing `}` that follows `console.log('[safety] fairness audits: weekly windows, checked every 6 h');`, before `// Observability`), add:

```js
// ATO-1 identity signals (docs/superpowers/specs/2026-12-12-ato-design.md): Kafka auth.events ingestion + deterministic
// scoring. Never blocks boot: Kafka down, ATO_INGESTION=false or migration 022 missing -> ingestion OFF with a reason
// on GET /api/ato/security/status. Scores are recorded only; nothing is stepped up, revoked, held or locked.
await startAtoServices({ getDb: getDbOps, getStreaming: getStreamingBackend, getStreamingBackendType });
```

  - In the `process.on('SIGTERM', …)` handler, after `scanWorker?.stop();` add `getAtoRuntime()?.ingestion?.stop();`.

`.env.example`: append after the phase e block:

```
# --- ATO-1: identity signals (docs/superpowers/specs/2026-12-12-ato-design.md) ---
# Kafka auth.events ingestion + deterministic scoring inside the gateway (consumer group ato-ingestion). Needs
# STREAMING_BACKEND=kafka and migration 022 (backend/shared/common/migrations/022-ato-identity.pg.sql); without either
# the gateway still boots and GET /api/ato/security/status reports why ingestion is off. false = off.
ATO_INGESTION=true
```

- [ ] **Step 6: Run the tests to verify they pass**

Run: `npx vitest run backend/streaming/__tests__/private-topics.test.js backend/services/ato backend/services/trust-safety/__tests__/scan-requester.test.js backend/services/trust-safety/__tests__/scan-worker.test.js`
Expected: PASS. The scanner tests still pass because the public-topic bridging is unchanged.

Also run `node -e "import('./backend/services/ato/boot.js').then(() => console.log('boot module ok'))"` from the repo root. Expected: `boot module ok`. It only imports the module and opens no connection.

- [ ] **Step 7: Commit**

```bash
git add backend/streaming/private-topics.js backend/streaming/kafka-stream-engine.js backend/streaming/stream-engine.js \
  backend/streaming/__tests__/private-topics.test.js backend/services/ato/boot.js backend/services/ato/runtime.js \
  backend/services/ato/__tests__/boot.test.js backend/gateway/server.js .env.example
git commit -m "feat(ato): private auth.events topic (never bridged to WS), failure-isolated ingestion start

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---
### Task 8: Simulator plan (pure, seeded) — personas, IP pool, benign traffic, five attack campaigns, ground-truth module, label wall

**Files:**
- Create in `backend/services/ato/simulator/`: `rng.js`, `ip-pool.js`, `personas.js`, `plan-builder.js`, `benign.js`, `campaigns.js`, `plan.js`, `ground-truth-store.js`
- Test: `backend/services/ato/__tests__/simulator-plan.test.js`, `backend/services/ato/__tests__/label-wall.test.js` (create)

**Interfaces:**
- Consumes:
  - Task 4: `CITIES`, `cityGeo`, `citiesIn`, `haversineKm`, `rowData`, `listSourceFiles`/`findImports`/`resolveImport`/`BACKEND`.
  - Task 6: `normalizeAuthEvent` (tests), `RUN_ID_RE`, `SELLER_ID_RE`, `DEFAULT_WORLD_SEED`.
  - Existing: `rngFor` (`backend/evaluation/safety/classifier/augment.js`).
- Produces:
  - `rng.js`: `hashInt(key) -> uint32`, `createRng(key) -> { next, int(a,b), chance(p), pick(arr), weighted(pairs), shuffle(arr) }`.
  - `ip-pool.js`: `ipFor(networkType, n) -> ip`, `networkTypeOf(ip) -> type|null`, `reputationFor(ip) -> { ip, asn, networkType, abuseScore, source: 'simulated' } | null`.
  - `personas.js`: `personaFor(seller, worldSeed)`, `ensureMethodCoverage(personas)`, `USER_AGENTS`, `ATTACK_USER_AGENTS`, `ATTACKER_CITIES`, `MFA_CHOICES`.
  - `plan-builder.js`: `MIN`, `HOUR`, `DAY`, `STAGES`, `stagesOf(types, { hijack })`, `PlanBuilder` (`session()`, `emit(fields) -> key`, `label(l)`, `finalize() -> { events, labels }`), `emitLogin(builder, args) -> { sessionId, keys, base }`, `bankFor(runId, sellerId, n, last4)`.
  - `benign.js`: `planBenign(builder, { members, seed, idPrefix, fromMs, toMs })`.
  - `campaigns.js`: `CAMPAIGNS = { credential_stuffing, phishing, sim_swap, session_hijack, mfa_fatigue }`. Each is `(builder, ctx) -> { targets: sellerId[] } | { skipped: reason }`.
  - `plan.js`:
    - `CAMPAIGN_TYPES`, `MIN_SELLERS_WITH_CAMPAIGNS = 8`.
    - `planRun({ runId, idPrefix = runId, seed, worldSeed = DEFAULT_WORLD_SEED, sellers: [{ sellerId, country }], anchorMs, minutes, historyDays, campaigns = CAMPAIGN_TYPES })` returns `{ runId, idPrefix, seed, worldSeed, windows: { historyFrom, liveFrom, anchor }, sellers, identities, ipReputation, events, labels, campaigns: [{ campaignId, type, targets }], skipped: [{ campaignId, type, reason }] }`.
    - Events are Kafka payloads: `schemaVersion: 1`, `eventId: AEV-<idPrefix>-<000001>`, `sellerId`, `deviceFingerprint`, …, `simulated: true`, `runId`.
    - Labels: `{ labelId: GT-<campaignId>-<sellerId>, runId, campaignId, attackType, sellerId, sessionIds, eventIds, stagesReached, simulated: true }`.
  - `ground-truth-store.js` (**the** ground-truth module; ruling 8): `GROUND_TRUTH_TABLE = 'ato_ground_truth'`, `ATTACK_TYPES`, `GroundTruthStore({ getDb })` with `record(label)` (throws `code: 'invalid_label'`) and `listByRun(runId, limit = 5000)`.

- [ ] **Step 1: Write the failing tests**

`backend/services/ato/__tests__/simulator-plan.test.js`:

```js
import { describe, it, expect } from 'vitest';
import { planRun, CAMPAIGN_TYPES } from '../simulator/plan.js';
import { ensureMethodCoverage } from '../simulator/personas.js';
import { ipFor, networkTypeOf, reputationFor } from '../simulator/ip-pool.js';
import { normalizeAuthEvent } from '../../../agents/core/account-security/event-schema.js';
import { cityGeo, haversineKm } from '../../../agents/core/account-security/geo.js';

const COUNTRIES = ['US', 'UK', 'CA', 'DE', 'FR', 'JP', 'AU', 'IN', 'BR', 'MX'];
const SELLERS = Array.from({ length: 30 }, (_, i) => ({ sellerId: `SLR-SIM${String(i).padStart(3, '0')}`, country: COUNTRIES[i % 10] }));
const ANCHOR = Date.parse('2026-12-12T10:00:00.000Z');
const args = (over = {}) => ({ runId: 'SIM-7-20261212T1000', seed: 7, sellers: SELLERS, anchorMs: ANCHOR, minutes: 60, historyDays: 14, ...over });
const plan = planRun(args());
const byId = new Map(plan.events.map(e => [e.eventId, e]));
const labelOf = (type) => plan.labels.filter(l => l.attackType === type);

describe('planRun determinism (R10)', () => {
  it('same seed and inputs -> identical plan; another seed -> different events', () => {
    expect(planRun(args())).toEqual(plan);
    expect(planRun(args({ sellers: [...SELLERS].reverse() }))).toEqual(plan);   // input order does not matter
    expect(planRun(args({ seed: 8 })).events).not.toEqual(plan.events);
  });
});

describe('event shape', () => {
  it('every event passes the ingestion schema and is tagged (R2)', () => {
    for (const e of plan.events) {
      const n = normalizeAuthEvent(e, { accountField: 'sellerId' });
      expect(n.ok, `${e.eventId} ${n.reason}`).toBe(true);
      expect(e).toMatchObject({ simulated: true, runId: 'SIM-7-20261212T1000', schemaVersion: 1 });
    }
  });
  it('events are time-ordered with unique ids inside the windows, well under the default cap', () => {
    const ids = plan.events.map(e => e.eventId);
    expect(new Set(ids).size).toBe(ids.length);
    for (let i = 1; i < plan.events.length; i++) expect(plan.events[i].ts >= plan.events[i - 1].ts).toBe(true);
    expect(plan.events[0].ts >= new Date(Date.parse(plan.windows.historyFrom) - 10 * 60e3).toISOString()).toBe(true);
    expect(plan.events.at(-1).ts < plan.windows.anchor).toBe(true);
    expect(plan.events.length).toBeGreaterThan(1000);
    expect(plan.events.length).toBeLessThan(20000);
  });
});

describe('attack campaigns and ground truth (spec §5)', () => {
  it('all five attack types produce labels whose events exist and belong to the labelled seller', () => {
    expect(new Set(plan.labels.map(l => l.attackType))).toEqual(new Set(CAMPAIGN_TYPES));
    expect(plan.skipped).toEqual([]);
    for (const l of plan.labels) {
      expect(l.labelId).toBe(`GT-${l.campaignId}-${l.sellerId}`);
      for (const id of l.eventIds) expect(byId.get(id)?.sellerId).toBe(l.sellerId);
      for (const id of l.eventIds) expect(byId.get(id).ts >= plan.windows.liveFrom).toBe(true);   // attacks happen in the live window
    }
  });
  it('kill-chain stages per attack type', () => {
    for (const t of ['phishing', 'sim_swap', 'mfa_fatigue']) expect(labelOf(t)[0].stagesReached).toEqual(['ACCESS', 'PERSISTENCE', 'CASHOUT_SETUP', 'CASHOUT']);
    expect(labelOf('session_hijack')[0].stagesReached).toEqual(['ACCESS', 'CASHOUT_SETUP', 'CASHOUT']);
    const stuffing = labelOf('credential_stuffing');
    expect(stuffing.length).toBeGreaterThanOrEqual(3);
    expect(stuffing.some(l => l.stagesReached.includes('ACCESS'))).toBe(true);
    for (const l of stuffing) {
      const evs = l.eventIds.map(id => byId.get(id));
      expect(evs.filter(e => e.type === 'LOGIN_FAILED').length).toBeGreaterThanOrEqual(3);
      for (const e of evs) expect(['hosting', 'vpn', 'tor']).toContain(networkTypeOf(e.ip));
    }
  });
  it('MFA fatigue: repeated push prompts denied before one approval on a push account', () => {
    const l = labelOf('mfa_fatigue')[0];
    const evs = l.eventIds.map(id => byId.get(id));
    expect(plan.identities.find(i => i.sellerId === l.sellerId).mfa).toMatchObject({ enabled: true, method: 'push' });
    expect(evs.filter(e => e.type === 'MFA_CHALLENGE_ISSUED' && e.mfaMethod === 'push').length).toBeGreaterThanOrEqual(3);
    expect(evs.filter(e => e.type === 'MFA_CHALLENGE_FAILED' && e.outcome === 'denied').length).toBeGreaterThanOrEqual(2);
    expect(evs.filter(e => e.type === 'MFA_CHALLENGE_PASSED')).toHaveLength(1);
  });
  it('SIM swap: phone change and SMS MFA reset through support before the login', () => {
    const types = labelOf('sim_swap')[0].eventIds.map(id => byId.get(id).type);
    expect(types.slice(0, 2)).toEqual(['PHONE_CHANGED', 'MFA_RESET']);
    expect(types).toContain('LOGIN_SUCCESS');
  });
  it('session hijack: attacker events reuse the victim session from another device and IP', () => {
    const l = labelOf('session_hijack')[0];
    const victimLogin = plan.events.find(e => e.type === 'LOGIN_SUCCESS' && e.sessionId === l.sessionIds[0]);
    for (const id of l.eventIds) {
      const e = byId.get(id);
      expect(e.sessionId).toBe(l.sessionIds[0]);
      expect(e.deviceFingerprint).not.toBe(victimLogin.deviceFingerprint);
      expect(e.ip).not.toBe(victimLogin.ip);
    }
  });
});

describe('benign traffic and identities', () => {
  const attacked = new Set(plan.labels.map(l => l.sellerId));
  const labelled = new Set(plan.labels.flatMap(l => l.eventIds));
  it('benign travel stays plausible (<= 700 km/h between consecutive logins)', () => {
    for (const s of SELLERS.filter(x => !attacked.has(x.sellerId))) {
      const logins = plan.events.filter(e => e.sellerId === s.sellerId && e.type === 'LOGIN_SUCCESS');
      for (let i = 1; i < logins.length; i++) {
        const km = haversineKm(cityGeo(logins[i - 1].geo.country, logins[i - 1].geo.city), cityGeo(logins[i].geo.country, logins[i].geo.city));
        const h = Math.max((Date.parse(logins[i].ts) - Date.parse(logins[i - 1].ts)) / 3600e3, 1 / 60);
        expect(km / h).toBeLessThanOrEqual(700);
      }
    }
  });
  it('benign MFA challenges only come from accounts with MFA enabled (R10)', () => {
    const mfaOn = new Set(plan.identities.filter(i => i.mfa.enabled).map(i => i.sellerId));
    for (const e of plan.events.filter(x => x.type.startsWith('MFA_CHALLENGE') && !labelled.has(x.eventId))) expect(mfaOn.has(e.sellerId)).toBe(true);
  });
  it('identities are synthetic and tagged; every email is @example.test', () => {
    expect(plan.identities).toHaveLength(30);
    for (const i of plan.identities) {
      expect(i.email).toMatch(/@example\.test$/);
      expect(i).toMatchObject({ state: 'ACTIVE', runId: 'SIM-7-20261212T1000', simulated: true });
      expect(i.bank.last4).toMatch(/^\d{4}$/);
    }
    for (const e of plan.events.filter(x => x.type === 'EMAIL_CHANGED')) expect(e.change.after).toMatch(/@example\.test$/);
  });
  it('IP reputation covers every event IP with the right network type', () => {
    const ips = new Set(plan.events.map(e => e.ip).filter(Boolean));
    expect(new Set(plan.ipReputation.map(r => r.ip))).toEqual(ips);
    for (const r of plan.ipReputation) expect(r.networkType).toBe(networkTypeOf(r.ip));
  });
});

describe('building blocks', () => {
  it('ip pool ranges and deterministic reputation', () => {
    expect(ipFor('tor', 5)).toBe('203.0.113.6');
    expect(ipFor('hosting', 300)).toBe('198.19.1.47');
    expect(networkTypeOf('100.64.3.4')).toBe('residential');
    expect(networkTypeOf('8.8.8.8')).toBeNull();
    expect(reputationFor('198.19.1.47')).toEqual(reputationFor('198.19.1.47'));
    const r = reputationFor('203.0.113.6');
    expect(r).toMatchObject({ networkType: 'tor', asn: 'AS64504', source: 'simulated' });
    expect(r.abuseScore).toBeGreaterThanOrEqual(80);
  });
  it('ensureMethodCoverage guarantees every MFA method when there are >= 4 accounts', () => {
    const ps = Array.from({ length: 5 }, (_, i) => ({ sellerId: `S${i}`, mfa: 'totp' }));
    expect(new Set(ensureMethodCoverage(ps).map(p => p.mfa))).toEqual(new Set(['none', 'totp', 'sms', 'push']));
    expect(ps.every(p => p.mfa === 'totp')).toBe(true);   // input not mutated
  });
  it('validates its arguments', () => {
    expect(() => planRun(args({ minutes: 10 }))).toThrow(/minutes/);
    expect(() => planRun(args({ campaigns: ['phishing', 'botnet'] }))).toThrow(/unknown campaign/);
    expect(() => planRun(args({ sellers: SELLERS.slice(0, 5) }))).toThrow(/at least 8 sellers/);
    expect(() => planRun(args({ runId: 'bad run' }))).toThrow(/runId/);
    expect(planRun(args({ sellers: SELLERS.slice(0, 3), campaigns: [] })).labels).toEqual([]);
  });
});
```

`backend/services/ato/__tests__/label-wall.test.js`:

```js
// R3 / spec §4 label wall: ground truth is never visible to detection code. Only the simulator (writer) and, from ATO-4,
// backend/ml-training/ato/ and backend/evaluation/ato/ may use the ground-truth module.
import { describe, it, expect } from 'vitest';
import path from 'path';
import { existsSync, readFileSync } from 'fs';
import { BACKEND, listSourceFiles, findImports, resolveImport } from '../../../agents/core/account-security/__tests__/helpers/import-scan.js';

const GT = path.join(BACKEND, 'services/ato/simulator/ground-truth-store.js');
const SIM = path.join(BACKEND, 'services/ato/simulator');
// tables.js only lists table names for the missing-migration check; it reads nothing.
const TABLE_NAME_ALLOWED = new Set([path.join(BACKEND, 'services/ato/tables.js')]);
const DETECTION_ENTRIES = ['services/ato/ingestion.js', 'services/ato/scoring.js'].map(p => path.join(BACKEND, p));

const scanned = () => [...listSourceFiles(path.join(BACKEND, 'agents')), ...listSourceFiles(path.join(BACKEND, 'services/ato'), { exclude: [SIM] })];
const isGt = (to) => to === GT || to === GT.replace(/\.js$/, '');
const directViolations = (files) => files.flatMap(f => findImports(readFileSync(f, 'utf8')).filter(s => isGt(resolveImport(f, s))).map(s => `${path.relative(BACKEND, f)} -> ${s}`));
function closure(entry) {
  const seen = new Set();
  const visit = (f) => {
    if (seen.has(f) || !existsSync(f)) return;
    seen.add(f);
    for (const spec of findImports(readFileSync(f, 'utf8'))) {
      const to = resolveImport(f, spec);
      if (to) visit(to.endsWith('.js') || to.endsWith('.json') ? to : `${to}.js`);
    }
  };
  visit(entry);
  return seen;
}

describe('label wall', () => {
  it('the ground-truth module is where the wall expects it', () => {
    expect(existsSync(GT)).toBe(true);
    expect(readFileSync(GT, 'utf8')).toContain("export const GROUND_TRUTH_TABLE = 'ato_ground_truth'");
  });
  it('scans agents/** and services/ato/** (simulator excluded)', () => {
    const files = scanned();
    expect(files.length).toBeGreaterThan(100);
    expect(files).toContain(path.join(BACKEND, 'services/ato/ingestion.js'));
    expect(files.some(f => f.startsWith(SIM + path.sep))).toBe(false);
  });
  it('no scanned module imports the ground-truth module', () => {
    expect(directViolations(scanned())).toEqual([]);
  });
  it('no scanned module names the ground-truth table', () => {
    expect(scanned().filter(f => !TABLE_NAME_ALLOWED.has(f) && readFileSync(f, 'utf8').includes('ato_ground_truth')).map(f => path.relative(BACKEND, f))).toEqual([]);
  });
  it('the detection entry points do not reach it even transitively', () => {
    for (const e of DETECTION_ENTRIES) expect([...closure(e)].filter(isGt)).toEqual([]);
  });
  it('self-test: the wall detects an import and a table read', () => {
    const fake = path.join(BACKEND, 'agents/specialized/fake.js');
    expect(findImports("import { GroundTruthStore } from '../../services/ato/simulator/ground-truth-store.js';").some(s => isGt(resolveImport(fake, s)))).toBe(true);
    expect("db.getAll('ato_ground_truth')".includes('ato_ground_truth')).toBe(true);
    expect([...closure(path.join(SIM, 'plan.js'))].some(isGt)).toBe(true);   // the simulator itself does reach it
  });
});
```

- [ ] **Step 2: Run them to verify they fail**

Run: `npx vitest run backend/services/ato/__tests__/simulator-plan.test.js backend/services/ato/__tests__/label-wall.test.js`
Expected: FAIL (`Cannot find module '../simulator/plan.js'`; the wall fails because the module does not exist yet).

- [ ] **Step 3: Implement** (all files in `backend/services/ato/simulator/`)

`rng.js`:

```js
// backend/services/ato/simulator/rng.js — seeded randomness only (R10); reuses the classifier's mulberry32 seeding.
import { createHash } from 'crypto';
import { rngFor } from '../../../evaluation/safety/classifier/augment.js';

export const hashInt = (key) => parseInt(createHash('sha256').update(String(key)).digest('hex').slice(0, 8), 16);

export function createRng(key) {
  const next = rngFor(key);
  return {
    next,
    int: (a, b) => a + Math.floor(next() * (b - a + 1)),
    chance: (p) => next() < p,
    pick: (arr) => (arr.length ? arr[Math.floor(next() * arr.length)] : undefined),
    weighted: (pairs) => {
      let x = next() * pairs.reduce((s, [, w]) => s + w, 0);
      for (const [v, w] of pairs) { x -= w; if (x < 0) return v; }
      return pairs[pairs.length - 1][0];
    },
    shuffle: (arr) => {
      const a = [...arr];
      for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(next() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
      return a;
    }
  };
}
```

`ip-pool.js`:

```js
// backend/services/ato/simulator/ip-pool.js
/** Simulated IPs from reserved ranges per network type (plan ATO-1 ruling 14) and their deterministic reputation:
 *  the same IP always gets the same row, so runs can share ip_reputation rows. ASNs from the documentation range. */
import { hashInt } from './rng.js';

const BLOCKS = Object.freeze({ residential: [100, 64], mobile: [100, 96], vpn: [198, 18], hosting: [198, 19] });
const TOR_PREFIX = '203.0.113.';
const ASN = Object.freeze({ residential: 'AS64500', mobile: 'AS64501', vpn: 'AS64502', hosting: 'AS64503', tor: 'AS64504' });
const ABUSE = Object.freeze({ residential: [0, 15], mobile: [0, 20], vpn: [30, 60], hosting: [40, 80], tor: [80, 100] });

export function ipFor(networkType, n) {
  const k = Math.abs(Math.trunc(n));
  if (networkType === 'tor') return `${TOR_PREFIX}${(k % 254) + 1}`;
  const block = BLOCKS[networkType];
  if (!block) throw new Error(`unknown network type: ${networkType}`);
  return `${block[0]}.${block[1]}.${Math.floor(k / 254) % 256}.${(k % 254) + 1}`;
}

export function networkTypeOf(ip) {
  if (typeof ip !== 'string') return null;
  if (ip.startsWith(TOR_PREFIX)) return 'tor';
  for (const [type, [a, b]] of Object.entries(BLOCKS)) if (ip.startsWith(`${a}.${b}.`)) return type;
  return null;
}

export function reputationFor(ip) {
  const type = networkTypeOf(ip);
  if (!type) return null;
  const [lo, hi] = ABUSE[type];
  return { ip, asn: ASN[type], networkType: type, abuseScore: lo + (hashInt(`abuse:${ip}`) % (hi - lo + 1)), source: 'simulated' };
}
```

`personas.js`:

```js
// backend/services/ato/simulator/personas.js
/** Simulator-private seller personas (spec §5). Derived from (worldSeed, sellerId), so a seller behaves the same in
 *  every run. Detection never sees them: baselines are learnt from the recorded history (R5). */
import { citiesIn, cityGeo } from '../../../agents/core/account-security/geo.js';
import { createRng } from './rng.js';

export const MFA_CHOICES = Object.freeze([['none', 0.2], ['totp', 0.35], ['sms', 0.25], ['push', 0.2]]);
export const USER_AGENTS = Object.freeze([
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0 Safari/537.36',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_6) AppleWebKit/605.1.15 Version/18.1 Safari/605.1.15',
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148',
  'Mozilla/5.0 (Linux; Android 15) AppleWebKit/537.36 Chrome/131.0 Mobile Safari/537.36',
  'Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0'
]);
export const ATTACK_USER_AGENTS = Object.freeze(['python-requests/2.32.3', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/120.0', 'curl/8.5.0', 'okhttp/4.12.0']);
export const ATTACKER_CITIES = Object.freeze([['NL', 'Amsterdam'], ['SG', 'Singapore'], ['US', 'Ashburn'], ['DE', 'Frankfurt'], ['RO', 'Bucharest'], ['HK', 'Hong Kong'], ['ZA', 'Johannesburg']]);

export function personaFor(seller, worldSeed) {
  const r = createRng(`persona:${worldSeed}:${seller.sellerId}`);
  const home = r.pick(citiesIn(seller.country)) || cityGeo('US', 'New York');
  const start = r.int(6, 18);
  const deviceCount = r.int(1, 3);
  return {
    sellerId: seller.sellerId,
    home: { country: home.country, city: home.name },
    deviceCount,
    userAgents: Array.from({ length: deviceCount }, () => r.pick(USER_AGENTS)),
    loginHours: [start, start + 1, start + 2 + r.int(0, 2)].map(h => h % 24),
    loginsPerDay: r.int(1, 3),
    travelProb: r.pick([0.02, 0.05, 0.1]),
    vpnHabit: r.chance(0.15),
    office: r.chance(0.2) ? `office-${r.int(1, 3)}` : null,
    mfa: r.weighted(MFA_CHOICES),
    payoutDow: r.int(0, 6)
  };
}

/** With >= 4 accounts every MFA method appears at least once (so every campaign has an eligible target). Deterministic:
 *  the first account whose method is shared by another account is reassigned. Never mutates its input. */
export function ensureMethodCoverage(personas) {
  const out = personas.map(p => ({ ...p }));
  if (out.length < 4) return out;
  for (const method of MFA_CHOICES.map(([m]) => m)) {
    if (out.some(p => p.mfa === method)) continue;
    const counts = out.reduce((acc, p) => { acc[p.mfa] = (acc[p.mfa] || 0) + 1; return acc; }, {});
    const idx = out.findIndex(p => counts[p.mfa] > 1);
    if (idx >= 0) out[idx].mfa = method;
  }
  return out;
}
```

`plan-builder.js`:

```js
// backend/services/ato/simulator/plan-builder.js — collects events in generation order, then sorts by ts and assigns ids.
import { createHash } from 'crypto';

export const MIN = 60e3;
export const HOUR = 3600e3;
export const DAY = 86400e3;
export const STAGES = Object.freeze(['ACCESS', 'PERSISTENCE', 'CASHOUT_SETUP', 'CASHOUT']);

export function stagesOf(types, { hijack = false } = {}) {
  const has = (...t) => t.some(x => types.includes(x));
  const reached = {
    ACCESS: hijack || has('LOGIN_SUCCESS'),
    PERSISTENCE: has('EMAIL_CHANGED', 'PHONE_CHANGED', 'MFA_RESET'),
    CASHOUT_SETUP: has('BANK_CHANGED'),
    CASHOUT: has('PAYOUT_REQUESTED')
  };
  return STAGES.filter(s => reached[s]);
}

const DEFAULTS = Object.freeze({ sessionId: null, deviceFingerprint: null, ip: null, geo: null, userAgent: null, outcome: null, mfaMethod: null, change: null, amount: null, channel: 'web' });

export class PlanBuilder {
  constructor({ runId, idPrefix = runId }) {
    this.runId = runId;
    this.idPrefix = idPrefix;
    this.items = [];
    this.labels = [];
    this.sessionSeq = 0;
  }

  session() {
    this.sessionSeq += 1;
    return `SES-${this.idPrefix}-${String(this.sessionSeq).padStart(5, '0')}`;
  }

  emit(fields) {
    const k = this.items.length;
    this.items.push({ ...fields, k });
    return k;
  }

  label(l) { this.labels.push(l); }

  finalize() {
    const order = [...this.items].sort((a, b) => a.ts - b.ts || a.k - b.k);
    const idOf = new Map();
    const events = order.map((it, i) => {
      const eventId = `AEV-${this.idPrefix}-${String(i + 1).padStart(6, '0')}`;
      idOf.set(it.k, eventId);
      const { k, ts, type, sellerId, ...rest } = it;
      return { schemaVersion: 1, eventId, type, sellerId, ...DEFAULTS, ...rest, ts: new Date(ts).toISOString(), simulated: true, runId: this.runId };
    });
    const labels = this.labels.map(l => ({
      labelId: `GT-${l.campaignId}-${l.sellerId}`, runId: this.runId, campaignId: l.campaignId, attackType: l.attackType,
      sellerId: l.sellerId, sessionIds: [...l.sessionIds], eventIds: l.eventKeys.map(k => idOf.get(k)), stagesReached: l.stages, simulated: true
    }));
    return { events, labels };
  }
}

/** A login with the account's configured MFA (ruling 11): optional denied/failed prompts, one pass, then LOGIN_SUCCESS. */
export function emitLogin(b, a) {
  const base = { sellerId: a.sellerId, deviceFingerprint: a.deviceFingerprint, ip: a.ip, geo: a.geo, userAgent: a.userAgent, channel: a.channel ?? 'web' };
  const keys = [];
  if (a.mfa && a.mfa !== 'none') {
    const failures = a.mfaFailures || 0;
    let t = a.ts - 20_000 - failures * 30_000;
    for (let i = 0; i < failures; i++) {
      keys.push(b.emit({ ...base, type: 'MFA_CHALLENGE_ISSUED', mfaMethod: a.mfa, ts: t }));
      keys.push(b.emit({ ...base, type: 'MFA_CHALLENGE_FAILED', mfaMethod: a.mfa, outcome: a.mfaFailOutcome ?? 'failure', ts: t + 15_000 }));
      t += 30_000;
    }
    keys.push(b.emit({ ...base, type: 'MFA_CHALLENGE_ISSUED', mfaMethod: a.mfa, ts: t }));
    keys.push(b.emit({ ...base, type: 'MFA_CHALLENGE_PASSED', mfaMethod: a.mfa, outcome: 'success', ts: t + 10_000 }));
  }
  const sessionId = b.session();
  keys.push(b.emit({ ...base, type: 'LOGIN_SUCCESS', sessionId, mfaMethod: a.mfa && a.mfa !== 'none' ? a.mfa : null, outcome: 'success', ts: a.ts }));
  return { sessionId, keys, base: { ...base, sessionId } };
}

export function bankFor(runId, sellerId, n, last4) {
  return { token: `btok_${createHash('sha256').update(`${runId}:${sellerId}:${n}`).digest('hex').slice(0, 24)}`, last4: String(Math.abs(last4) % 10000).padStart(4, '0') };
}
```

`benign.js`:

```js
// backend/services/ato/simulator/benign.js
/** Benign seller traffic with false-positive bait (spec §5): daily logins at persona hours with the account's MFA,
 *  plausible travel (<= 700 km/h), new phones, forgotten passwords, habitual VPN, shared office IPs, weekly payouts,
 *  rare legitimate bank changes, session expiry. Every random draw happens before the window check, so the stream for a
 *  seller does not depend on the window. */
import { CITIES, cityGeo, haversineKm } from '../../../agents/core/account-security/geo.js';
import { createRng, hashInt } from './rng.js';
import { ipFor } from './ip-pool.js';
import { ATTACKER_CITIES } from './personas.js';
import { DAY, HOUR, MIN, emitLogin, bankFor } from './plan-builder.js';

const MAX_BENIGN_KMH = 700;
const ATTACKER_KEYS = new Set(ATTACKER_CITIES.map(([c, n]) => `${c}:${n}`));
const TRAVEL_CITIES = CITIES.filter(c => !ATTACKER_KEYS.has(`${c.country}:${c.name}`));
const geoOf = (g) => cityGeo(g.country, g.city);

export function planBenign(b, { members, seed, idPrefix, fromMs, toMs }) {
  for (const m of members) {
    const sellerId = m.seller.sellerId;
    const p = m.persona;
    const r = createRng(`benign:${seed}:${idPrefix}:${sellerId}`);
    const fingerprints = [...m.fingerprints];
    let lastLogin = null;
    let lastGeo = null;
    let newPhones = 0;
    let banks = 0;
    for (let day = Math.floor(fromMs / DAY) * DAY; day < toMs; day += DAY) {
      const travelling = r.chance(p.travelProb);
      const travel = r.pick(TRAVEL_CITIES.filter(c => c.country !== p.home.country));
      for (let i = 0; i < p.loginsPerDay; i++) {
        const ts = day + r.pick(p.loginHours) * HOUR + r.int(0, 59) * MIN + r.int(0, 59) * 1000;
        const d = { typo: r.chance(0.05), reset: r.chance(0.005), newPhone: r.chance(0.01), mobile: r.chance(0.2), vpn: r.chance(0.7), office: r.chance(0.5), second: r.chance(0.2), bank: r.chance(0.003), mfaFail: r.chance(0.02), amount: r.int(100, 5000), last4: r.int(0, 9999) };
        if (ts < fromMs || ts >= toMs || (lastLogin !== null && ts <= lastLogin)) continue;
        const geo = travelling ? { country: travel.country, city: travel.name } : { ...p.home };
        if (lastGeo) {
          const kmh = haversineKm(geoOf(lastGeo), geoOf(geo)) / Math.max((ts - lastLogin) / HOUR, 1 / 60);
          if (kmh > MAX_BENIGN_KMH) continue;
        }
        let idx = d.second && fingerprints.length > 1 ? 1 : 0;
        if (d.newPhone) {
          newPhones += 1;
          fingerprints.push(`fp:${b.runId}:${sellerId}:n${newPhones}`);
          idx = fingerprints.length - 1;
        }
        const weekday = new Date(day).getUTCDay() % 6 !== 0;
        const ip = travelling
          ? (d.mobile ? m.mobileIp : ipFor('residential', 50000 + (hashInt(`hotel:${sellerId}:${day}`) % 9000)))
          : p.vpnHabit && d.vpn ? m.vpnIp
            : m.officeIp && weekday && d.office ? m.officeIp
              : d.mobile ? m.mobileIp : m.homeIp;
        const common = { sellerId, deviceFingerprint: fingerprints[idx], ip, geo, userAgent: p.userAgents[Math.min(idx, p.userAgents.length - 1)] };
        if (d.reset) {
          b.emit({ ...common, type: 'LOGIN_FAILED', outcome: 'failure', ts: ts - 6 * MIN });
          b.emit({ ...common, type: 'LOGIN_FAILED', outcome: 'failure', ts: ts - 5 * MIN });
          b.emit({ ...common, type: 'PASSWORD_RESET_REQUESTED', outcome: 'success', ts: ts - 4 * MIN });
          b.emit({ ...common, type: 'PASSWORD_RESET_COMPLETED', outcome: 'success', ts: ts - 2 * MIN });
        } else if (d.typo) {
          b.emit({ ...common, type: 'LOGIN_FAILED', outcome: 'failure', ts: ts - 40_000 });
        }
        const login = emitLogin(b, { ...common, mfa: p.mfa, ts, mfaFailures: d.mfaFail ? 1 : 0 });
        if (i === 0 && new Date(day).getUTCDay() === p.payoutDow && ts + 5 * MIN < toMs) {
          b.emit({ ...login.base, type: 'PAYOUT_REQUESTED', outcome: 'success', amount: d.amount, ts: ts + 5 * MIN });
        }
        if (d.bank && ts + 3 * MIN < toMs) {
          banks += 1;
          b.emit({ ...login.base, type: 'BANK_CHANGED', outcome: 'success', change: { field: 'bank', after: bankFor(b.runId, sellerId, `benign-${banks}`, d.last4) }, ts: ts + 3 * MIN });
        }
        if (ts + 8 * HOUR < toMs) b.emit({ ...login.base, type: 'SESSION_EXPIRED', ts: ts + 8 * HOUR });
        lastLogin = ts;
        lastGeo = geo;
      }
    }
  }
}
```

`campaigns.js`:

```js
// backend/services/ato/simulator/campaigns.js
/** The five attack campaigns of spec §5, each with a campaignId and ground-truth labels. ATO-1 has no platform step-up
 *  (ruling 11): MFA prompts come only from the account's configured MFA at login. Targets never overlap within a run. */
import { hashInt } from './rng.js';
import { ipFor } from './ip-pool.js';
import { ATTACKER_CITIES, ATTACK_USER_AGENTS, USER_AGENTS } from './personas.js';
import { MIN, emitLogin, bankFor, stagesOf } from './plan-builder.js';

const attackerGeo = (campaignId, i) => {
  const [country, city] = ATTACKER_CITIES[hashInt(`${campaignId}:geo:${i}`) % ATTACKER_CITIES.length];
  return { country, city };
};
const startAt = (rng, liveFrom, liveTo, span) => liveFrom + rng.int(0, Math.max(0, Math.floor((liveTo - liveFrom - span) / 1000))) * 1000;
function pickTargets(members, rng, taken, n, predicate) {
  const out = rng.shuffle(members).filter(m => !taken.has(m.seller.sellerId) && predicate(m)).slice(0, Math.max(0, n));
  for (const m of out) taken.add(m.seller.sellerId);
  return out;
}
function record(b, { campaignId, attackType, member, sessionIds, keys, hijack = false }) {
  b.label({ campaignId, attackType, sellerId: member.seller.sellerId, sessionIds, eventKeys: keys, stages: stagesOf(keys.map(k => b.items[k].type), { hijack }) });
  return member.seller.sellerId;
}
const email = (sellerId, campaignId, tag) => `${sellerId.toLowerCase()}.${tag}${hashInt(campaignId) % 1000}@example.test`;
const attackBank = (runId, sellerId, campaignId) => bankFor(runId, sellerId, campaignId, hashInt(`${campaignId}:last4`));

function credentialStuffing(b, { members, rng, campaignId, liveFrom, liveTo, taken }) {
  const t0 = startAt(rng, liveFrom, liveTo, 10 * MIN);
  const infra = [['hosting', 0], ['hosting', 1], ['vpn', 2], ['tor', 3]].map(([type, i]) => ({
    ip: ipFor(type, 30000 + (hashInt(`${campaignId}:ip:${i}`) % 30000)), geo: attackerGeo(campaignId, i),
    deviceFingerprint: `atk:${campaignId}:${i}`, userAgent: ATTACK_USER_AGENTS[i % ATTACK_USER_AGENTS.length]
  }));
  const n = Math.min(8, Math.max(3, Math.floor(members.length * 0.3)));
  const easy = pickTargets(members, rng, taken, 2, m => m.persona.mfa === 'none');   // successes only without MFA
  const targets = [...easy, ...pickTargets(members, rng, taken, n - easy.length, () => true)];
  const winners = new Set(easy.map(m => m.seller.sellerId));
  const ids = targets.map((m, j) => {
    const sellerId = m.seller.sellerId;
    const keys = [];
    const sessionIds = [];
    const attempts = rng.int(3, 6);
    for (let a = 0; a < attempts; a++) {
      const x = infra[(j + a) % infra.length];
      keys.push(b.emit({ ...x, sellerId, type: 'LOGIN_FAILED', outcome: 'failure', channel: 'api', ts: t0 + j * 20_000 + a * 4_000 }));
    }
    if (winners.has(sellerId)) {
      const x = infra[j % infra.length];
      const sessionId = b.session();
      sessionIds.push(sessionId);
      keys.push(b.emit({ ...x, sellerId, type: 'LOGIN_SUCCESS', sessionId, outcome: 'success', channel: 'api', ts: t0 + j * 20_000 + attempts * 4_000 + 2_000 }));
    }
    return record(b, { campaignId, attackType: 'credential_stuffing', member: m, sessionIds, keys });
  });
  return ids.length >= 3 ? { targets: ids } : { skipped: 'not_enough_targets' };
}

function phishing(b, { members, rng, campaignId, liveFrom, liveTo, taken, runId }) {
  const [m] = pickTargets(members, rng, taken, 1, () => true);
  if (!m) return { skipped: 'no_target' };
  const sellerId = m.seller.sellerId;
  const t0 = startAt(rng, liveFrom, liveTo, 16 * MIN);
  const login = emitLogin(b, { sellerId, deviceFingerprint: `atk:${campaignId}:0`, ip: ipFor('residential', 41000 + (hashInt(`${campaignId}:proxy`) % 9000)), geo: attackerGeo(campaignId, 0), userAgent: ATTACK_USER_AGENTS[1], mfa: m.persona.mfa, ts: t0 });
  const keys = [...login.keys];
  keys.push(b.emit({ ...login.base, type: 'EMAIL_CHANGED', outcome: 'success', change: { field: 'email', after: email(sellerId, campaignId, 'r') }, ts: t0 + 4 * MIN }));
  keys.push(b.emit({ ...login.base, type: 'BANK_CHANGED', outcome: 'success', change: { field: 'bank', after: attackBank(runId, sellerId, campaignId) }, ts: t0 + 9 * MIN }));
  keys.push(b.emit({ ...login.base, type: 'PAYOUT_REQUESTED', outcome: 'success', amount: rng.int(2000, 9000), ts: t0 + 15 * MIN }));
  return { targets: [record(b, { campaignId, attackType: 'phishing', member: m, sessionIds: [login.sessionId], keys })] };
}

function simSwap(b, { members, rng, campaignId, liveFrom, liveTo, taken, runId }) {
  let [m] = pickTargets(members, rng, taken, 1, x => x.persona.mfa === 'sms');
  if (!m) [m] = pickTargets(members, rng, taken, 1, () => true);
  if (!m) return { skipped: 'no_target' };
  const sellerId = m.seller.sellerId;
  const t0 = startAt(rng, liveFrom, liveTo, 20 * MIN);
  const support = { sellerId, channel: 'support', outcome: 'success' };
  const keys = [
    b.emit({ ...support, type: 'PHONE_CHANGED', change: { field: 'phone', after: `+1-555-${9000 + (hashInt(`${campaignId}:phone`) % 1000)}` }, ts: t0 }),
    b.emit({ ...support, type: 'MFA_RESET', change: { field: 'mfa', after: { method: 'sms' } }, ts: t0 + 2 * MIN })
  ];
  const login = emitLogin(b, { sellerId, deviceFingerprint: `atk:${campaignId}:0`, ip: ipFor('mobile', 30000 + (hashInt(`${campaignId}:mobile`) % 30000)), geo: { ...m.persona.home }, userAgent: USER_AGENTS[2], mfa: 'sms', ts: t0 + 5 * MIN, channel: 'mobile' });
  keys.push(...login.keys);
  keys.push(b.emit({ ...login.base, type: 'EMAIL_CHANGED', outcome: 'success', change: { field: 'email', after: email(sellerId, campaignId, 's') }, ts: t0 + 9 * MIN }));
  keys.push(b.emit({ ...login.base, type: 'BANK_CHANGED', outcome: 'success', change: { field: 'bank', after: attackBank(runId, sellerId, campaignId) }, ts: t0 + 13 * MIN }));
  keys.push(b.emit({ ...login.base, type: 'PAYOUT_REQUESTED', outcome: 'success', amount: rng.int(2000, 9000), ts: t0 + 19 * MIN }));
  return { targets: [record(b, { campaignId, attackType: 'sim_swap', member: m, sessionIds: [login.sessionId], keys })] };
}

function sessionHijack(b, { members, rng, campaignId, liveFrom, liveTo, taken, runId }) {
  const [m] = pickTargets(members, rng, taken, 1, () => true);
  if (!m) return { skipped: 'no_target' };
  const sellerId = m.seller.sellerId;
  const t0 = startAt(rng, liveFrom, liveTo, 12 * MIN);
  // The victim's own (benign, unlabelled) login creates the session the attacker then replays.
  const victim = emitLogin(b, { sellerId, deviceFingerprint: m.fingerprints[0], ip: m.homeIp, geo: { ...m.persona.home }, userAgent: m.persona.userAgents[0], mfa: m.persona.mfa, ts: t0 });
  const attacker = { sellerId, sessionId: victim.sessionId, deviceFingerprint: `atk:${campaignId}:0`, ip: ipFor('hosting', hashInt(`${campaignId}:host`) % 30000), geo: attackerGeo(campaignId, 0), userAgent: ATTACK_USER_AGENTS[1], channel: 'web' };
  const keys = [
    b.emit({ ...attacker, type: 'BANK_CHANGED', outcome: 'success', change: { field: 'bank', after: attackBank(runId, sellerId, campaignId) }, ts: t0 + 6 * MIN }),
    b.emit({ ...attacker, type: 'PAYOUT_REQUESTED', outcome: 'success', amount: rng.int(2000, 9000), ts: t0 + 10 * MIN })
  ];
  return { targets: [record(b, { campaignId, attackType: 'session_hijack', member: m, sessionIds: [victim.sessionId], keys, hijack: true })] };
}

function mfaFatigue(b, { members, rng, campaignId, liveFrom, liveTo, taken, runId }) {
  const [m] = pickTargets(members, rng, taken, 1, x => x.persona.mfa === 'push');
  if (!m) return { skipped: 'no_push_target' };
  const sellerId = m.seller.sellerId;
  const prompts = rng.int(3, 7);
  const t0 = startAt(rng, liveFrom, liveTo, 20 * MIN);
  const ts = t0 + 20_000 + (prompts - 1) * 30_000;
  const login = emitLogin(b, { sellerId, deviceFingerprint: `atk:${campaignId}:0`, ip: ipFor('vpn', 3000 + (hashInt(`${campaignId}:vpn`) % 3000)), geo: attackerGeo(campaignId, 0), userAgent: ATTACK_USER_AGENTS[1], mfa: 'push', mfaFailures: prompts - 1, mfaFailOutcome: 'denied', ts });
  const keys = [...login.keys];
  keys.push(b.emit({ ...login.base, type: 'MFA_RESET', outcome: 'success', change: { field: 'mfa', after: { method: 'totp' } }, ts: ts + 3 * MIN }));
  keys.push(b.emit({ ...login.base, type: 'BANK_CHANGED', outcome: 'success', change: { field: 'bank', after: attackBank(runId, sellerId, campaignId) }, ts: ts + 8 * MIN }));
  keys.push(b.emit({ ...login.base, type: 'PAYOUT_REQUESTED', outcome: 'success', amount: rng.int(2000, 9000), ts: ts + 14 * MIN }));
  return { targets: [record(b, { campaignId, attackType: 'mfa_fatigue', member: m, sessionIds: [login.sessionId], keys })] };
}

export const CAMPAIGNS = Object.freeze({ credential_stuffing: credentialStuffing, phishing, sim_swap: simSwap, session_hijack: sessionHijack, mfa_fatigue: mfaFatigue });
```

`ground-truth-store.js`:

```js
// backend/services/ato/simulator/ground-truth-store.js
/**
 * THE ground-truth module (ATO spec §4 label wall; plan ATO-1 ruling 8). Only the simulator (writer and cleanup) and,
 * from ATO-4, backend/ml-training/ato/ and backend/evaluation/ato/ may import it. backend/services/ato/__tests__/
 * label-wall.test.js fails if any module under backend/agents/ or backend/services/ato/ (outside simulator/) imports
 * it or names its table.
 */
import { rowData } from '../../../agents/core/account-security/fields.js';
import { RUN_ID_RE } from '../constants.js';

export const GROUND_TRUTH_TABLE = 'ato_ground_truth';
const PK = 'label_id';
const ID_RE = /^[A-Za-z0-9:_.-]{1,200}$/;
export const ATTACK_TYPES = Object.freeze(['credential_stuffing', 'phishing', 'sim_swap', 'session_hijack', 'mfa_fatigue']);

export class GroundTruthStore {
  constructor({ getDb }) { this.getDb = getDb; }

  async record(label) {
    const ok = label && ID_RE.test(String(label.labelId)) && RUN_ID_RE.test(String(label.runId)) && ATTACK_TYPES.includes(label.attackType)
      && ID_RE.test(String(label.sellerId)) && Array.isArray(label.eventIds) && Array.isArray(label.stagesReached) && label.simulated === true;
    if (!ok) throw Object.assign(new Error('invalid ground-truth label'), { code: 'invalid_label' });
    await this.getDb().insert(GROUND_TRUTH_TABLE, PK, label.labelId, label);
    return label;
  }

  async listByRun(runId, limit = 5000) {
    const rows = await this.getDb().query(GROUND_TRUTH_TABLE, "data->>'runId' = ?", [runId], limit);
    return rows.map(rowData).filter(l => l && l.runId === runId);
  }
}
```

`plan.js`:

```js
// backend/services/ato/simulator/plan.js
/**
 * One simulator run as a pure, seeded plan (R10): identities, IP reputation, benign events (history + live window),
 * campaign events and ground-truth labels. Same (seed, anchor, sellers, minutes, historyDays, campaigns) -> identical
 * plan. Nothing here touches the database or Kafka (runner.js writes it).
 */
import { DEFAULT_WORLD_SEED, RUN_ID_RE, SELLER_ID_RE } from '../constants.js';
import { createRng, hashInt } from './rng.js';
import { ipFor, reputationFor } from './ip-pool.js';
import { personaFor, ensureMethodCoverage } from './personas.js';
import { PlanBuilder, MIN, DAY, bankFor } from './plan-builder.js';
import { planBenign } from './benign.js';
import { CAMPAIGNS } from './campaigns.js';
import { ATTACK_TYPES } from './ground-truth-store.js';

export const CAMPAIGN_TYPES = ATTACK_TYPES;
export const MIN_SELLERS_WITH_CAMPAIGNS = 8;
// Campaigns with target constraints go first so their eligible accounts are still free.
const PROCESS_ORDER = Object.freeze(['mfa_fatigue', 'sim_swap', 'credential_stuffing', 'phishing', 'session_hijack']);
const iso = (ms) => new Date(ms).toISOString();

function memberFor(seller, persona, runId) {
  const id = seller.sellerId;
  return {
    seller: { sellerId: id, country: seller.country ?? null },
    persona,
    fingerprints: Array.from({ length: persona.deviceCount }, (_, i) => `fp:${runId}:${id}:${i}`),
    homeIp: ipFor('residential', hashInt(`res:${id}`) % 40000),
    mobileIp: ipFor('mobile', hashInt(`mob:${id}`) % 30000),
    vpnIp: ipFor('vpn', hashInt(`vpn:${id}`) % 2000),
    officeIp: persona.office ? ipFor('residential', 40000 + (hashInt(persona.office) % 100)) : null
  };
}

function identityFor(m, runId, historyFrom) {
  const id = m.seller.sellerId;
  const method = m.persona.mfa;
  return {
    sellerId: id, country: m.seller.country ?? m.persona.home.country,
    email: `${id.toLowerCase()}@example.test`,
    phone: `+1-555-${String(hashInt(`phone:${id}`) % 10000).padStart(4, '0')}`,
    mfa: method === 'none' ? { enabled: false, method: null, enrolledAt: null } : { enabled: true, method, enrolledAt: iso(historyFrom - 30 * DAY) },
    bank: bankFor(runId, id, 'initial', hashInt(`last4:${id}`)),
    passwordChangedAt: iso(historyFrom - 60 * DAY), state: 'ACTIVE', lockReason: null, watchUntil: null,
    runId, simulated: true, createdAt: iso(historyFrom)
  };
}

export function planRun({ runId, idPrefix = runId, seed, worldSeed = DEFAULT_WORLD_SEED, sellers, anchorMs, minutes, historyDays, campaigns = CAMPAIGN_TYPES }) {
  if (!RUN_ID_RE.test(String(runId))) throw new Error('invalid runId');
  if (!RUN_ID_RE.test(String(idPrefix))) throw new Error('invalid idPrefix');
  if (!Number.isInteger(seed)) throw new Error('seed must be an integer');
  if (!Number.isInteger(minutes) || minutes < 30 || minutes > 240) throw new Error('minutes must be an integer 30-240');
  if (!Number.isInteger(historyDays) || historyDays < 0 || historyDays > 30) throw new Error('historyDays must be an integer 0-30');
  if (!Number.isFinite(anchorMs)) throw new Error('anchorMs must be a timestamp');
  const unknown = campaigns.filter(c => !CAMPAIGN_TYPES.includes(c));
  if (unknown.length) throw new Error(`unknown campaign(s): ${unknown.join(',')}`);
  if (!Array.isArray(sellers) || sellers.length === 0) throw new Error('sellers must be a non-empty array');
  for (const s of sellers) if (!SELLER_ID_RE.test(String(s?.sellerId))) throw new Error('invalid sellerId');
  if (campaigns.length && sellers.length < MIN_SELLERS_WITH_CAMPAIGNS) throw new Error(`campaigns need at least ${MIN_SELLERS_WITH_CAMPAIGNS} sellers`);

  const sorted = [...sellers].sort((a, b) => a.sellerId.localeCompare(b.sellerId));
  const personas = ensureMethodCoverage(sorted.map(s => personaFor(s, worldSeed)));
  const members = sorted.map((seller, i) => memberFor(seller, personas[i], runId));
  const liveTo = anchorMs;
  const liveFrom = anchorMs - minutes * MIN;
  const historyFrom = liveFrom - historyDays * DAY;

  const b = new PlanBuilder({ runId, idPrefix });
  planBenign(b, { members, seed, idPrefix, fromMs: historyFrom, toMs: liveTo });
  const taken = new Set();
  const campaignRuns = [];
  const skipped = [];
  for (const type of PROCESS_ORDER) {
    if (!campaigns.includes(type)) continue;
    const campaignId = `CMP-${idPrefix}-${type}`;
    const res = CAMPAIGNS[type](b, { members, rng: createRng(`campaign:${seed}:${idPrefix}:${type}`), campaignId, liveFrom, liveTo, taken, runId });
    if (res.skipped) skipped.push({ campaignId, type, reason: res.skipped });
    else campaignRuns.push({ campaignId, type, targets: res.targets });
  }
  const { events, labels } = b.finalize();
  return {
    runId, idPrefix, seed, worldSeed,
    windows: { historyFrom: iso(historyFrom), liveFrom: iso(liveFrom), anchor: iso(anchorMs) },
    sellers: sorted.map(s => s.sellerId),
    identities: members.map(m => identityFor(m, runId, historyFrom)),
    ipReputation: [...new Set(events.map(e => e.ip).filter(Boolean))].sort().map(reputationFor).filter(Boolean),
    events, labels, campaigns: campaignRuns, skipped
  };
}
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npx vitest run backend/services/ato`
Expected: PASS. The label wall passes, the simulator tests pass and the earlier ATO tests still pass.

- [ ] **Step 5: Commit**

```bash
git add backend/services/ato/simulator backend/services/ato/__tests__/simulator-plan.test.js backend/services/ato/__tests__/label-wall.test.js
git commit -m "feat(ato): seeded simulator plan (personas, benign traffic, five attack campaigns), ground-truth module, label wall

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---
### Task 9: Simulator runner, cleanup, report, controller CLI (`npm run ato:simulate`), optional scheduler

**Files:**
- Create in `backend/services/ato/simulator/`: `runner.js`, `cleanup.js`, `report.js`, `cli.js`, `scheduler.js`
- Modify: `backend/services/ato/boot.js` (scheduler; full file below), `backend/gateway/server.js` (SIGTERM), `package.json` (scripts), `.env.example`
- Test (create): `backend/services/ato/__tests__/simulator-runner.test.js`, `simulator-cli.test.js`, `scheduler.test.js`
- Test (modify): `backend/services/ato/__tests__/boot.test.js` (scheduler cases)

**Interfaces:**
- Consumes:
  - Task 8: `planRun`, `CAMPAIGN_TYPES`, `MIN_SELLERS_WITH_CAMPAIGNS`, `GroundTruthStore`, `GROUND_TRUTH_TABLE`, `createRng`, `hashInt`.
  - Task 6: `IdentityStore`, `createAtoIngestion` (tests), `errorCode`.
  - Task 4/5: `IpReputationStore`, `EventStore.listByRun`, `percentiles`.
  - Task 3: `isMissingAtoTable`.
  - Existing: `parseFlags`, database and streaming factories.
- Produces:
  - `runner.js`:
    - `selectSellers({ getDb, count, seed }) -> [{ sellerId, country }]`. Only sellers without a `seller_identities` row; throws `code: 'not_enough_sellers'`.
    - `writeRun({ plan, getDb, produce, provision = true }) -> { produced }`. It merges `ip_reputation.runIds`, provisions identities, records labels, then produces every event to `auth.events` with key `sellerId`, in plan order.
  - `cleanup.js`:
    - `RUN_TABLES`;
    - `countRunRows({ getDb, runId }) -> { auth_events, auth_sessions, auth_devices, account_change_journal, seller_identities, ato_ground_truth, ip_reputation }`;
    - `cleanupRun({ getDb, runId }) -> { <table>: deleted, ip_reputation: { deleted, detached } }` (throws `code: 'cleanup_stuck'` if a row survives its delete).
  - `report.js`: `reportRun(plan, ingestedEvents) -> { planned, ingested, benign: bands, byAttack: { type: bands }, labels: [{ attackType, maxScore, maxBand, stagesReached }], latencyMs }` (bands = `{ low, grey, high, unscored }`). No seller ids in the output.
  - `cli.js`:
    - `HARD_MAX_EVENTS = 50000`, `USAGE`, `parseOptions(values, nowMs)`;
    - `waitForIngestion({ getDb, plan, timeoutMs, pollMs, sleep, log, now })`;
    - `runSimulatorCli({ argv, initDb, backendType, getDb, getStreaming, streamingType, log, nowMs, sleep, waitTimeoutMs }) -> exit code`;
    - `runId = SIM-<seed>-<YYYYMMDDTHHMM>`.
  - `scheduler.js`:
    - `SCHED_SELLERS = 10`, `FIRST_TICK_MAX_EVENTS = 3000`, `TICK_MAX_EVENTS = 500`, `MIN_INTERVAL_MS = 1800000`;
    - `runScheduledTick({ getDb, produce, worldSeed, nowMs, intervalMs }) -> { runId, idPrefix, produced, campaigns, first }`;
    - `startAtoSimulatorSchedule({ tick, intervalMs, initialDelayMs, log }) -> { run(), stop(), status() }`.
  - `boot.js`: the runtime gains `scheduler` and `schedulerStatus: { enabled, reason, intervalMs?, worldSeed? }`. Reasons: `disabled_by_env`, `ingestion_off`.

- [ ] **Step 1: Write the failing tests**

`backend/services/ato/__tests__/simulator-runner.test.js`:

```js
import { describe, it, expect, vi } from 'vitest';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';
import { planRun } from '../simulator/plan.js';
import { selectSellers, writeRun } from '../simulator/runner.js';
import { cleanupRun, countRunRows } from '../simulator/cleanup.js';
import { reportRun } from '../simulator/report.js';

const COUNTRIES = ['US', 'UK', 'CA', 'DE', 'FR', 'JP', 'AU', 'IN', 'BR', 'MX'];
const journalRule = { table: 'account_change_journal', allowDelete: (d) => d.simulated === true };
function seededDb(n = 12) {
  const db = fakeQueryDb({ appendOnly: [journalRule] });
  for (let i = 0; i < n; i++) db.tables.set('sellers', (db.tables.get('sellers') || new Map()).set(`SLR-R${i}`, { data: { sellerId: `SLR-R${i}`, country: COUNTRIES[i % 10] } }));
  return db;
}
const plan = (runId, sellers, over = {}) => planRun({ runId, seed: 3, sellers, anchorMs: Date.parse('2026-12-12T10:00:00.000Z'), minutes: 30, historyDays: 1, ...over });
const rows = (db, t) => [...(db.tables.get(t)?.values() || [])].map(r => r.data);

describe('selectSellers', () => {
  it('picks deterministically among sellers without an identity row (one uncleaned run per seller)', async () => {
    const db = seededDb();
    const a = await selectSellers({ getDb: () => db, count: 8, seed: 1 });
    expect(a).toHaveLength(8);
    expect(await selectSellers({ getDb: () => db, count: 8, seed: 1 })).toEqual(a);
    await db.insert('seller_identities', 'seller_id', a[0].sellerId, { sellerId: a[0].sellerId, runId: 'OTHER' });
    expect((await selectSellers({ getDb: () => db, count: 11, seed: 1 })).map(s => s.sellerId)).not.toContain(a[0].sellerId);
    await expect(selectSellers({ getDb: () => db, count: 12, seed: 1 })).rejects.toMatchObject({ code: 'not_enough_sellers' });
  });
});

describe('writeRun and cleanupRun (R2)', () => {
  it('writes identities, shared IP reputation and labels, produces in order, and cleanup removes exactly that run', async () => {
    const db = seededDb();
    const sellers = await selectSellers({ getDb: () => db, count: 8, seed: 1 });
    const p = plan('SIM-3-A', sellers);
    const produced = [];
    expect(await writeRun({ plan: p, getDb: () => db, produce: async (topic, key, value) => { produced.push({ topic, key, id: value.eventId }); } })).toEqual({ produced: p.events.length });
    expect(produced.map(x => x.id)).toEqual(p.events.map(e => e.eventId));
    expect(produced.every((x, i) => x.topic === 'auth.events' && x.key === p.events[i].sellerId)).toBe(true);
    expect(rows(db, 'seller_identities')).toHaveLength(8);
    expect(rows(db, 'ato_ground_truth')).toHaveLength(p.labels.length);
    expect(rows(db, 'ip_reputation').every(r => r.runIds.includes('SIM-3-A') && r.simulated === true)).toBe(true);

    // what ingestion would have written for this run, plus a second run sharing one IP
    const ev = p.events[0];
    await db.insert('auth_events', 'event_id', ev.eventId, { ...ev, runId: 'SIM-3-A' });
    await db.insert('auth_sessions', 'session_id', 'SES-X', { sessionId: 'SES-X', runId: 'SIM-3-A' });
    await db.insert('auth_devices', 'device_id', 'DEV-X', { deviceId: 'DEV-X', runId: 'SIM-3-A' });
    await db.insert('account_change_journal', 'entry_id', 'JRN-X', { entryId: 'JRN-X', runId: 'SIM-3-A', simulated: true });
    const shared = rows(db, 'ip_reputation')[0];
    await db.insert('ip_reputation', 'ip', shared.ip, { ...shared, runIds: ['SIM-3-A', 'SIM-9-B'] });
    await db.insert('auth_events', 'event_id', 'AEV-OTHER', { eventId: 'AEV-OTHER', runId: 'SIM-9-B' });

    const before = await countRunRows({ getDb: () => db, runId: 'SIM-3-A' });
    expect(before).toMatchObject({ auth_events: 1, auth_sessions: 1, auth_devices: 1, account_change_journal: 1, seller_identities: 8, ato_ground_truth: p.labels.length });
    const res = await cleanupRun({ getDb: () => db, runId: 'SIM-3-A' });
    expect(res.ip_reputation).toEqual({ deleted: p.ipReputation.length - 1, detached: 1 });
    expect(Object.values(await countRunRows({ getDb: () => db, runId: 'SIM-3-A' })).every(n => n === 0)).toBe(true);
    expect(rows(db, 'ip_reputation')).toEqual([expect.objectContaining({ ip: shared.ip, runIds: ['SIM-9-B'], runId: 'SIM-9-B' })]);
    expect(rows(db, 'auth_events').map(e => e.eventId)).toEqual(['AEV-OTHER']);   // other runs untouched
  });

  it('refuses a malformed run id and fails loudly when a row cannot be deleted', async () => {
    const db = fakeQueryDb({ appendOnly: ['account_change_journal'] });   // no simulated-row exception
    await expect(cleanupRun({ getDb: () => db, runId: "x' OR 1=1" })).rejects.toThrow(/invalid runId/);
    await db.insert('account_change_journal', 'entry_id', 'JRN-Y', { entryId: 'JRN-Y', runId: 'SIM-1-C', simulated: false });
    await expect(cleanupRun({ getDb: () => db, runId: 'SIM-1-C' })).rejects.toThrow(/append-only/);
  });

  it('provision=false (scheduler ticks) does not touch identities', async () => {
    const db = seededDb();
    const sellers = await selectSellers({ getDb: () => db, count: 8, seed: 1 });
    await writeRun({ plan: plan('SIM-3-D', sellers, { campaigns: [] }), getDb: () => db, produce: async () => {}, provision: false });
    expect(rows(db, 'seller_identities')).toHaveLength(0);
  });
});

describe('reportRun', () => {
  it('splits bands into benign and per attack type without seller ids', () => {
    const p = plan('SIM-3-E', Array.from({ length: 8 }, (_, i) => ({ sellerId: `SLR-E${i}`, country: 'US' })));
    const phish = p.labels.find(l => l.attackType === 'phishing');
    const benign = p.events.find(e => e.type === 'LOGIN_SUCCESS' && !p.labels.some(l => l.eventIds.includes(e.eventId)));
    const ingested = [
      { eventId: benign.eventId, score: { value: 5, band: 'low', computedMs: 2 } },
      ...phish.eventIds.map((id, i) => ({ eventId: id, score: i === 0 ? null : { value: 70 + i, band: 'high', computedMs: 4 } }))
    ];
    const r = reportRun(p, ingested);
    expect(r.planned).toBe(p.events.length);
    expect(r.ingested).toBe(1 + phish.eventIds.length);
    expect(r.benign).toEqual({ low: 1, grey: 0, high: 0, unscored: 0 });
    expect(r.byAttack.phishing.high).toBe(phish.eventIds.length - 1);
    expect(r.labels.find(l => l.attackType === 'phishing')).toMatchObject({ maxBand: 'high', stagesReached: ['ACCESS', 'PERSISTENCE', 'CASHOUT_SETUP', 'CASHOUT'] });
    expect(JSON.stringify(r)).not.toContain('SLR-E');
  });
});
```

`backend/services/ato/__tests__/simulator-cli.test.js`:

```js
// The controller CLI, offline end to end: plan -> writeRun -> (stub Kafka delivering to a real AtoIngestion on the same
// fake db) -> --wait report -> --cleanup. No Kafka, no Postgres, no LLM.
import { describe, it, expect, vi } from 'vitest';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';
import { createAtoIngestion } from '../ingestion.js';
import { parseOptions, runSimulatorCli, HARD_MAX_EVENTS, USAGE } from '../simulator/cli.js';

const NOW = Date.parse('2026-12-12T10:00:30.000Z');
const COUNTRIES = ['US', 'UK', 'CA', 'DE', 'FR', 'JP', 'AU', 'IN', 'BR', 'MX'];
function world() {
  const db = fakeQueryDb({ appendOnly: [{ table: 'account_change_journal', allowDelete: (d) => d.simulated === true }] });
  const sellers = new Map();
  for (let i = 0; i < 10; i++) sellers.set(`SLR-C${i}`, { data: { sellerId: `SLR-C${i}`, country: COUNTRIES[i] } });
  db.tables.set('sellers', sellers);
  const ing = createAtoIngestion({ getDb: () => db, getThresholds: () => ({ AUTO_APPROVE_MAX_RISK: 30, AUTO_REJECT_MIN_RISK: 66 }), log: () => {} });
  const engine = { produce: vi.fn(async (_t, _k, v) => { await ing.ingest(v); }), disconnect: vi.fn(async () => {}) };
  const logs = [];
  const deps = { initDb: vi.fn(async () => {}), backendType: () => 'postgres', getDb: () => db, getStreaming: async () => engine, streamingType: () => 'kafka', log: (m) => logs.push(m), nowMs: NOW, sleep: async () => {} };
  return { db, engine, logs, deps, ing };
}
const argv = (...a) => ['node', 'cli.js', ...a];
const count = (db, t) => db.tables.get(t)?.size || 0;

describe('parseOptions', () => {
  it('derives the run id from seed and anchor and applies defaults', () => {
    expect(parseOptions({ seed: '7' }, NOW)).toMatchObject({ mode: 'run', seed: 7, minutes: 60, sellers: 30, historyDays: 14, maxEvents: 20000, campaigns: ['credential_stuffing', 'phishing', 'sim_swap', 'session_hijack', 'mfa_fatigue'], runId: 'SIM-7-20261212T1000', dryRun: false, wait: false });
    expect(parseOptions({ seed: '1', campaigns: 'none', sellers: '3' }, NOW)).toMatchObject({ campaigns: [], sellers: 3 });
    expect(parseOptions({ cleanup: 'SIM-7-20261212T1000' }, NOW)).toEqual({ mode: 'cleanup', runId: 'SIM-7-20261212T1000' });
  });
  it.each([
    [{}, /--seed is required/], [{ seed: 'x' }, /--seed/], [{ seed: '1', minutes: '10' }, /--minutes/], [{ seed: '1', campaigns: 'botnet' }, /unknown campaign/],
    [{ seed: '1', sellers: '5' }, /--sellers must be >= 8/], [{ seed: '1', 'max-events': String(HARD_MAX_EVENTS + 1) }, /--max-events/],
    [{ seed: '1', anchor: '2027-01-01T00:00:00Z' }, /future/], [{ cleanup: 'SIM-1', seed: '1' }, /takes no other flags/], [{ status: 'bad id' }, /run id/]
  ])('rejects %j', (values, re) => { expect(() => parseOptions(values, NOW)).toThrow(re); });
});

describe('runSimulatorCli', () => {
  it('--help prints usage without touching the database or Kafka', async () => {
    const w = world();
    expect(await runSimulatorCli({ ...w.deps, argv: argv('--help') })).toBe(0);
    expect(w.logs).toEqual([USAGE]);
    expect(w.deps.initDb).not.toHaveBeenCalled();
  });
  it('refuses to run off Postgres or without migration 022', async () => {
    const w = world();
    await expect(runSimulatorCli({ ...w.deps, backendType: () => 'sqlite', argv: argv('--seed', '1') })).rejects.toThrow(/DB_BACKEND=postgres/);
    const noTable = { ...w.db, count: async () => { throw Object.assign(new Error('relation "auth_events" does not exist'), { code: '42P01' }); } };
    await expect(runSimulatorCli({ ...w.deps, getDb: () => noTable, argv: argv('--seed', '1') })).rejects.toThrow(/apply migration 022/);
  });
  it('--dry-run and an over-cap plan write nothing; off Kafka refuses before writing', async () => {
    const w = world();
    expect(await runSimulatorCli({ ...w.deps, argv: argv('--seed', '2', '--sellers', '8', '--history-days', '1', '--minutes', '30', '--dry-run') })).toBe(0);
    await expect(runSimulatorCli({ ...w.deps, argv: argv('--seed', '2', '--sellers', '8', '--history-days', '1', '--minutes', '30', '--max-events', '10') })).rejects.toThrow(/above --max-events 10; nothing was written/);
    await expect(runSimulatorCli({ ...w.deps, streamingType: () => 'memory', argv: argv('--seed', '2', '--sellers', '8', '--history-days', '1', '--minutes', '30') })).rejects.toThrow(/STREAMING_BACKEND=kafka/);
    expect(w.engine.produce).not.toHaveBeenCalled();
    expect(count(w.db, 'seller_identities')).toBe(0);
    expect(count(w.db, 'ato_ground_truth')).toBe(0);
  });
  it('runs, waits for ingestion, reports scores by band and attack type, then cleans up to zero rows', async () => {
    const w = world();
    expect(await runSimulatorCli({ ...w.deps, argv: argv('--seed', '4', '--sellers', '8', '--history-days', '2', '--minutes', '30', '--wait') })).toBe(0);
    const planned = w.engine.produce.mock.calls.length;
    expect(planned).toBeGreaterThan(50);
    expect(count(w.db, 'auth_events')).toBe(planned);
    expect(w.logs.some(l => /^ingested \d+\/\d+; scoring latency p50/.test(l) && l.includes(`${planned}/${planned}`))).toBe(true);
    expect(w.logs.some(l => l.startsWith('  benign: {'))).toBe(true);
    for (const t of ['phishing', 'sim_swap', 'session_hijack', 'mfa_fatigue', 'credential_stuffing']) expect(w.logs.some(l => l.startsWith(`  label ${t}: max score`))).toBe(true);
    expect(w.engine.disconnect).toHaveBeenCalled();
    expect(await runSimulatorCli({ ...w.deps, argv: argv('--cleanup', 'SIM-4-20261212T1000') })).toBe(0);
    for (const t of ['auth_events', 'auth_sessions', 'auth_devices', 'account_change_journal', 'seller_identities', 'ato_ground_truth', 'ip_reputation']) expect(count(w.db, t)).toBe(0);
    expect(count(w.db, 'sellers')).toBe(10);
  });
});
```

`backend/services/ato/__tests__/scheduler.test.js`:

```js
import { describe, it, expect, vi } from 'vitest';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';
import { runScheduledTick, startAtoSimulatorSchedule, SCHED_SELLERS } from '../simulator/scheduler.js';

function db12() {
  const db = fakeQueryDb();
  const m = new Map();
  for (let i = 0; i < 12; i++) m.set(`SLR-S${i}`, { data: { sellerId: `SLR-S${i}`, country: 'DE' } });
  db.tables.set('sellers', m);
  return db;
}

describe('runScheduledTick', () => {
  it('first tick provisions SCHED-<worldSeed> with history; later ticks reuse its sellers with new ids', async () => {
    const db = db12();
    const produced = [];
    const produce = async (_t, _k, v) => { produced.push(v); };
    const t1 = await runScheduledTick({ getDb: () => db, produce, worldSeed: 99, nowMs: Date.parse('2026-12-12T10:00:00.000Z') });
    expect(t1).toMatchObject({ runId: 'SCHED-99', first: true, idPrefix: 'SCHED-99-20261212T1000' });
    expect(db.tables.get('seller_identities').size).toBe(SCHED_SELLERS);
    const n1 = produced.length;
    const t2 = await runScheduledTick({ getDb: () => db, produce, worldSeed: 99, nowMs: Date.parse('2026-12-12T10:30:00.000Z') });
    expect(t2).toMatchObject({ first: false, idPrefix: 'SCHED-99-20261212T1030' });
    expect(db.tables.get('seller_identities').size).toBe(SCHED_SELLERS);
    const ids = produced.map(e => e.eventId);
    expect(new Set(ids).size).toBe(ids.length);
    expect(produced.slice(n1).every(e => e.runId === 'SCHED-99' && e.ts >= '2026-12-12T10:00:00.000Z')).toBe(true);
  });
});

describe('startAtoSimulatorSchedule', () => {
  it('runs ticks, records status, and stops itself when migration 022 is missing', async () => {
    const log = vi.fn();
    const ok = startAtoSimulatorSchedule({ tick: async () => ({ idPrefix: 'P', produced: 3, campaigns: [] }), intervalMs: 1_800_000, initialDelayMs: 1e9, log });
    await ok.run();
    expect(ok.status()).toMatchObject({ enabled: true, ticks: 1, lastProduced: 3, lastError: null });
    ok.stop();
    const bad = startAtoSimulatorSchedule({ tick: async () => { throw Object.assign(new Error('x'), { code: '42P01' }); }, intervalMs: 1_800_000, initialDelayMs: 1e9, log });
    await bad.run();
    expect(bad.status()).toMatchObject({ enabled: false, lastError: '42P01' });
    expect(log).toHaveBeenCalledWith('[ato] simulator schedule disabled: apply migration 022');
  });
});
```

Append to `backend/services/ato/__tests__/boot.test.js`:

```js
describe('simulator schedule (R10: off by default)', () => {
  it('is off unless ATO_SIMULATOR_SCHEDULE=true', async () => {
    const startSchedule = vi.fn();
    const rt = await startAtoServices(base({ startSchedule }));
    expect(rt.schedulerStatus).toEqual({ enabled: false, reason: 'disabled_by_env' });
    expect(startSchedule).not.toHaveBeenCalled();
  });
  it('needs ingestion on', async () => {
    const startSchedule = vi.fn();
    const rt = await startAtoServices(base({ env: { ATO_SIMULATOR_SCHEDULE: 'true', ATO_INGESTION: 'false' }, startSchedule }));
    expect(rt.schedulerStatus).toEqual({ enabled: false, reason: 'ingestion_off' });
    expect(startSchedule).not.toHaveBeenCalled();
  });
  it('starts with a clamped interval and the world seed when enabled', async () => {
    const handle = { stop: vi.fn(), status: () => ({}) };
    const startSchedule = vi.fn(() => handle);
    const rt = await startAtoServices(base({ env: { ATO_SIMULATOR_SCHEDULE: 'true', ATO_SIMULATOR_INTERVAL_MS: '60000', ATO_SIMULATOR_WORLD_SEED: '7' }, startSchedule }));
    expect(startSchedule).toHaveBeenCalledWith(expect.objectContaining({ intervalMs: 1_800_000, tick: expect.any(Function) }));
    expect(rt.scheduler).toBe(handle);
    expect(rt.schedulerStatus).toEqual({ enabled: true, reason: null, intervalMs: 1_800_000, worldSeed: 7 });
  });
});
```

- [ ] **Step 2: Run them to verify they fail**

Run: `npx vitest run backend/services/ato/__tests__/simulator-runner.test.js backend/services/ato/__tests__/simulator-cli.test.js backend/services/ato/__tests__/scheduler.test.js backend/services/ato/__tests__/boot.test.js`
Expected: FAIL (`Cannot find module '../simulator/runner.js'`, …; the new boot cases fail on `schedulerStatus` undefined).

- [ ] **Step 3: Implement**

`backend/services/ato/simulator/runner.js`:

```js
// backend/services/ato/simulator/runner.js — writes a planned run: IP reputation, identities, ground truth, then Kafka.
import { rowData } from '../../../agents/core/account-security/fields.js';
import { IpReputationStore } from '../../../agents/core/account-security/ip-reputation.js';
import { IdentityStore } from '../identity-store.js';
import { AUTH_TOPIC, SELLER_ID_RE } from '../constants.js';
import { GroundTruthStore } from './ground-truth-store.js';
import { createRng } from './rng.js';

/** Sellers with no seller_identities row (a seller belongs to at most one uncleaned run; ruling 4), chosen by seed. */
export async function selectSellers({ getDb, count, seed }) {
  const rows = (await getDb().getAll('sellers', 5000, 0)).map(rowData).filter(s => s && SELLER_ID_RE.test(String(s.sellerId)));
  const sorted = [...new Map(rows.map(s => [s.sellerId, s])).values()].sort((a, b) => a.sellerId.localeCompare(b.sellerId));
  const identities = new IdentityStore({ getDb });
  const free = [];
  for (const s of sorted) if (!(await identities.get(s.sellerId))) free.push({ sellerId: s.sellerId, country: s.country || null });
  if (free.length < count) {
    throw Object.assign(new Error(`only ${free.length} seller(s) are free of an uncleaned simulator run; clean one up (--cleanup <runId>) or ask for fewer`), { code: 'not_enough_sellers' });
  }
  return createRng(`select:${seed}`).shuffle(free).slice(0, count);
}

export async function writeRun({ plan, getDb, produce, provision = true }) {
  const ipRep = new IpReputationStore({ getDb });
  for (const rep of plan.ipReputation) {
    const cur = await ipRep.get(rep.ip);
    const runIds = [...new Set([...(cur?.runIds || []), plan.runId])].sort();
    await ipRep.save({ ...rep, runIds, runId: cur?.runId ?? plan.runId, simulated: true });
  }
  if (provision) {
    const identities = new IdentityStore({ getDb });
    for (const identity of plan.identities) await identities.provision(identity);
  }
  const groundTruth = new GroundTruthStore({ getDb });
  for (const label of plan.labels) await groundTruth.record(label);
  let produced = 0;
  for (const event of plan.events) {
    await produce(AUTH_TOPIC, event.sellerId, event);   // key = sellerId: per-seller order on one partition
    produced++;
  }
  return { produced };
}
```

`backend/services/ato/simulator/cleanup.js`:

```js
// backend/services/ato/simulator/cleanup.js
/** --cleanup <runId> (R2): deletes a run's rows from every identity table and from ground truth. Shared ip_reputation
 *  rows lose the run id and are deleted when no run remains. Journal deletes pass the append-only trigger only for
 *  simulated rows; anything that survives its delete stops the cleanup loudly. */
import { rowData } from '../../../agents/core/account-security/fields.js';
import { RUN_ID_RE } from '../constants.js';
import { GROUND_TRUTH_TABLE } from './ground-truth-store.js';

export const RUN_TABLES = Object.freeze([
  ['auth_events', 'event_id', 'eventId'],
  ['auth_sessions', 'session_id', 'sessionId'],
  ['auth_devices', 'device_id', 'deviceId'],
  ['account_change_journal', 'entry_id', 'entryId'],
  ['seller_identities', 'seller_id', 'sellerId'],
  [GROUND_TRUTH_TABLE, 'label_id', 'labelId']
]);
const BATCH = 1000;

function assertRun(runId) {
  if (!RUN_ID_RE.test(String(runId))) throw new Error('invalid runId');
}
async function runRows(getDb, table, runId, limit) {
  return (await getDb().query(table, "data->>'runId' = ?", [runId], limit)).map(rowData).filter(d => d && d.runId === runId);
}
async function sharedIpRows(getDb, runId, limit) {
  return (await getDb().query('ip_reputation', "data->'runIds' @> ?::jsonb", [JSON.stringify([runId])], limit))
    .map(rowData).filter(d => d && Array.isArray(d.runIds) && d.runIds.includes(runId));
}
const stuck = (table, id) => Object.assign(new Error(`cleanup stuck: ${table} row ${id} survived its delete`), { code: 'cleanup_stuck' });

export async function countRunRows({ getDb, runId }) {
  assertRun(runId);
  const out = {};
  for (const [table] of RUN_TABLES) out[table] = (await runRows(getDb, table, runId, 100000)).length;
  out.ip_reputation = (await sharedIpRows(getDb, runId, 100000)).length;
  return out;
}

export async function cleanupRun({ getDb, runId }) {
  assertRun(runId);
  const result = {};
  for (const [table, pk, field] of RUN_TABLES) {
    const done = new Set();
    for (;;) {
      const rows = await runRows(getDb, table, runId, BATCH);
      if (!rows.length) break;
      for (const r of rows) {
        if (done.has(r[field])) throw stuck(table, r[field]);
        await getDb().delete(table, pk, r[field]);
        done.add(r[field]);
      }
    }
    result[table] = done.size;
  }
  let deleted = 0;
  let detached = 0;
  const seen = new Set();
  for (;;) {
    const rows = await sharedIpRows(getDb, runId, BATCH);
    if (!rows.length) break;
    for (const r of rows) {
      if (seen.has(r.ip)) throw stuck('ip_reputation', r.ip);
      seen.add(r.ip);
      const rest = r.runIds.filter(x => x !== runId);
      if (rest.length === 0) { await getDb().delete('ip_reputation', 'ip', r.ip); deleted++; }
      else { await getDb().insert('ip_reputation', 'ip', r.ip, { ...r, runIds: rest, runId: rest[0] }); detached++; }
    }
  }
  result.ip_reputation = { deleted, detached };
  return result;
}
```

`backend/services/ato/simulator/report.js`:

```js
// backend/services/ato/simulator/report.js — controller-side summary of a run's scores (simulator code: may use labels).
import { percentiles } from '../../../agents/core/account-security/stats.js';

const RANK = { low: 0, grey: 1, high: 2 };
const empty = () => ({ low: 0, grey: 0, high: 0, unscored: 0 });

export function reportRun(plan, ingested) {
  const byId = new Map(ingested.map(e => [e.eventId, e]));
  const attackOf = new Map();
  for (const l of plan.labels) for (const id of l.eventIds) attackOf.set(id, l.attackType);
  const benign = empty();
  const byAttack = {};
  const ms = [];
  for (const e of plan.events) {
    const got = byId.get(e.eventId);
    if (!got) continue;
    const bucket = attackOf.has(e.eventId) ? (byAttack[attackOf.get(e.eventId)] ||= empty()) : benign;
    if (got.score) { bucket[got.score.band]++; ms.push(got.score.computedMs); } else bucket.unscored++;
  }
  const labels = plan.labels.map(l => {
    const scores = l.eventIds.map(id => byId.get(id)?.score).filter(Boolean);
    const top = scores.reduce((best, s) => (!best || s.value > best.value ? s : best), null);
    const maxBand = scores.reduce((b, s) => (b === null || RANK[s.band] > RANK[b] ? s.band : b), null);
    return { attackType: l.attackType, maxScore: top ? top.value : null, maxBand, stagesReached: l.stagesReached };
  });
  return { planned: plan.events.length, ingested: plan.events.filter(e => byId.has(e.eventId)).length, benign, byAttack, labels, latencyMs: percentiles(ms) };
}
```

`backend/services/ato/simulator/cli.js`:

```js
// backend/services/ato/simulator/cli.js
/**
 * Controller CLI (R10): npm run ato:simulate -- --seed N [--minutes 60] [--campaigns a,b|none] [--sellers 30]
 *   [--history-days 14] [--max-events 20000] [--anchor ISO] [--dry-run] [--wait] | --cleanup <runId> | --status <runId>
 * Free (no LLM). Postgres + migration 022 required; a run also needs real Kafka. The plan is checked against the event
 * cap before anything is written. The gateway's ATO ingestion consumes the events (keep it running for --wait).
 */
import 'dotenv/config';
import path from 'path';
import { fileURLToPath } from 'url';
import { initializeDb, getDbOps, getDbBackendType } from '../../../shared/common/database-factory.js';
import { getStreamingBackend, getStreamingBackendType } from '../../../streaming/streaming-factory.js';
import { parseFlags } from '../../../evaluation/safety/classifier/cli-args.js';
import { EventStore } from '../../../agents/core/account-security/events.js';
import { ACCOUNT_FIELD, RUN_ID_RE } from '../constants.js';
import { isMissingAtoTable } from '../tables.js';
import { planRun, CAMPAIGN_TYPES, MIN_SELLERS_WITH_CAMPAIGNS } from './plan.js';
import { selectSellers, writeRun } from './runner.js';
import { cleanupRun, countRunRows } from './cleanup.js';
import { reportRun } from './report.js';

export const HARD_MAX_EVENTS = 50000;
export const USAGE = `Usage: npm run ato:simulate -- --seed N [--minutes 60] [--campaigns a,b|none] [--sellers 30] [--history-days 14] [--max-events 20000] [--anchor ISO] [--dry-run] [--wait]
       npm run ato:simulate -- --cleanup <runId>
       npm run ato:simulate -- --status <runId>
  --seed N          integer seed (required for a run); the same inputs give the same events
  --minutes M       simulated live window ending at --anchor (30-240, default 60); attacks happen inside it
  --campaigns LIST  comma list of ${CAMPAIGN_TYPES.join(', ')}; 'none' = benign only (default: all five)
  --sellers K       sellers in the run (1-100, default 30; at least ${MIN_SELLERS_WITH_CAMPAIGNS} with campaigns); only sellers not in an uncleaned run
  --history-days D  backdated benign history before the window (0-30, default 14), so baselines exist
  --max-events E    refuse a plan above E events before writing anything (1-${HARD_MAX_EVENTS}, default 20000)
  --anchor ISO      end of the live window (default: now, floored to the minute)
  --dry-run         plan and print the summary; write nothing
  --wait            after producing, wait for the gateway's ingestion and print scores by band and attack type
  --cleanup RUN     delete every row of that run from the identity tables and ground truth
  --status RUN      print that run's row counts per table
  --help, -h        print this and exit (no DB, no Kafka)
Free: no LLM. Requires DB_BACKEND=postgres and migration 022; a run also needs STREAMING_BACKEND=kafka and the gateway's ATO ingestion.`;
const FLAGS = Object.freeze({ seed: 'value', minutes: 'value', campaigns: 'value', sellers: 'value', 'history-days': 'value', 'max-events': 'value', anchor: 'value', 'dry-run': 'boolean', wait: 'boolean', cleanup: 'value', status: 'value' });

function int(v, name, lo, hi, dflt) {
  if (v === undefined) return dflt;
  const n = Number(v);
  if (!Number.isInteger(n) || n < lo || n > hi) throw new Error(`--${name} must be an integer ${lo}-${hi}`);
  return n;
}
const compact = (ms) => new Date(ms).toISOString().replace(/[-:]/g, '').slice(0, 13);

export function parseOptions(values, nowMs) {
  if (values.cleanup !== undefined || values.status !== undefined) {
    const mode = values.cleanup !== undefined ? 'cleanup' : 'status';
    if (Object.keys(values).length !== 1) throw new Error(`--${mode} takes no other flags`);
    if (!RUN_ID_RE.test(values[mode])) throw new Error(`--${mode} needs a run id`);
    return { mode, runId: values[mode] };
  }
  if (values.seed === undefined) throw new Error('--seed is required (see --help)');
  const seed = int(values.seed, 'seed', 0, 2147483647);
  const campaigns = values.campaigns === undefined ? [...CAMPAIGN_TYPES]
    : values.campaigns === 'none' ? [] : values.campaigns.split(',').map(s => s.trim()).filter(Boolean);
  const unknown = campaigns.filter(c => !CAMPAIGN_TYPES.includes(c));
  if (unknown.length) throw new Error(`unknown campaign(s): ${unknown.join(',')}`);
  const sellers = int(values.sellers, 'sellers', 1, 100, 30);
  if (campaigns.length && sellers < MIN_SELLERS_WITH_CAMPAIGNS) throw new Error(`--sellers must be >= ${MIN_SELLERS_WITH_CAMPAIGNS} with campaigns`);
  let anchorMs = Math.floor(nowMs / 60000) * 60000;
  if (values.anchor !== undefined) {
    const t = Date.parse(values.anchor);
    if (!Number.isFinite(t)) throw new Error('--anchor must be an ISO timestamp');
    if (t > nowMs + 60000) throw new Error('--anchor cannot be in the future');
    anchorMs = Math.floor(t / 60000) * 60000;
  }
  return {
    mode: 'run', seed, campaigns, sellers, anchorMs,
    minutes: int(values.minutes, 'minutes', 30, 240, 60), historyDays: int(values['history-days'], 'history-days', 0, 30, 14),
    maxEvents: int(values['max-events'], 'max-events', 1, HARD_MAX_EVENTS, 20000),
    dryRun: values['dry-run'] === true, wait: values.wait === true, runId: `SIM-${seed}-${compact(anchorMs)}`
  };
}

export async function waitForIngestion({ getDb, plan, timeoutMs = 600000, pollMs = 2000, sleep, log, now = Date.now }) {
  const events = new EventStore({ getDb, accountField: ACCOUNT_FIELD });
  const deadline = now() + timeoutMs;
  for (;;) {
    const got = await events.listByRun(plan.runId, plan.events.length + 10);
    if (got.length >= plan.events.length || now() >= deadline) return got;
    log(`  ingested ${got.length}/${plan.events.length} ...`);
    await sleep(pollMs);
  }
}

export async function runSimulatorCli({ argv = process.argv, initDb = initializeDb, backendType = getDbBackendType, getDb = getDbOps, getStreaming = getStreamingBackend, streamingType = getStreamingBackendType, log = console.log, nowMs = Date.now(), sleep = (ms) => new Promise(r => setTimeout(r, ms)), waitTimeoutMs = 600000 } = {}) {
  const parsed = parseFlags(argv.slice(2), FLAGS);
  if (parsed.help) { log(USAGE); return 0; }
  const opts = parseOptions(parsed.values, nowMs);
  await initDb();
  if (backendType() !== 'postgres') throw new Error('ato:simulate requires DB_BACKEND=postgres (the database factory is not on Postgres)');
  try {
    await getDb().count('auth_events');
  } catch (err) {
    if (isMissingAtoTable(err)) throw new Error('apply migration 022 first (backend/shared/common/migrations/022-ato-identity.pg.sql)');
    throw err;
  }
  if (opts.mode !== 'run') {
    if (opts.mode === 'cleanup') log(`deleted: ${JSON.stringify(await cleanupRun({ getDb, runId: opts.runId }))}`);
    const left = await countRunRows({ getDb, runId: opts.runId });
    log(`${opts.runId} rows: ${JSON.stringify(left)}`);
    return opts.mode === 'cleanup' && Object.values(left).some(n => n > 0) ? 1 : 0;
  }
  const sellers = await selectSellers({ getDb, count: opts.sellers, seed: opts.seed });
  const plan = planRun({ runId: opts.runId, seed: opts.seed, sellers, anchorMs: opts.anchorMs, minutes: opts.minutes, historyDays: opts.historyDays, campaigns: opts.campaigns });
  const byType = plan.events.reduce((acc, e) => { acc[e.type] = (acc[e.type] || 0) + 1; return acc; }, {});
  log(`plan ${plan.runId}: ${plan.events.length} events, ${plan.identities.length} sellers, ${plan.labels.length} labels; history ${plan.windows.historyFrom}, live ${plan.windows.liveFrom} .. ${plan.windows.anchor}`);
  log(`  campaigns: ${plan.campaigns.map(c => `${c.type} (${c.targets.length})`).join(', ') || 'none'}${plan.skipped.length ? `; skipped: ${plan.skipped.map(s => `${s.type} (${s.reason})`).join(', ')}` : ''}`);
  log(`  by type: ${JSON.stringify(byType)}`);
  if (plan.events.length > opts.maxEvents) throw new Error(`plan has ${plan.events.length} events, above --max-events ${opts.maxEvents}; nothing was written`);
  if (opts.dryRun) { log('dry run: nothing written'); return 0; }
  const engine = await getStreaming();
  if (streamingType() !== 'kafka') throw new Error('ato:simulate requires STREAMING_BACKEND=kafka with Kafka reachable; nothing was written');
  try {
    const { produced } = await writeRun({ plan, getDb, produce: (topic, key, value) => engine.produce(topic, key, value) });
    log(`produced ${produced} events to auth.events for ${plan.runId}. Cleanup: npm run ato:simulate -- --cleanup ${plan.runId}`);
    if (!opts.wait) return 0;
    const r = reportRun(plan, await waitForIngestion({ getDb, plan, timeoutMs: waitTimeoutMs, sleep, log }));
    log(`ingested ${r.ingested}/${r.planned}; scoring latency p50 ${r.latencyMs.p50} ms, p95 ${r.latencyMs.p95} ms (${r.latencyMs.samples} scored)`);
    log(`  benign: ${JSON.stringify(r.benign)}`);
    for (const [type, bands] of Object.entries(r.byAttack)) log(`  attack ${type}: ${JSON.stringify(bands)}`);
    for (const l of r.labels) log(`  label ${l.attackType}: max score ${l.maxScore ?? 'n/a'} (${l.maxBand ?? 'unscored'}), stages ${l.stagesReached.join('>') || 'none'}`);
    return r.ingested === r.planned ? 0 : 1;
  } catch (err) {
    log(`run ${plan.runId} stopped. Clean up with: npm run ato:simulate -- --cleanup ${plan.runId}`);
    throw err;
  } finally {
    await engine.disconnect?.();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runSimulatorCli().then((code) => process.exit(code)).catch((err) => { console.error(`ato:simulate: ${err.message}`); process.exit(1); });
}
```

`backend/services/ato/simulator/scheduler.js`:

```js
// backend/services/ato/simulator/scheduler.js
/** Optional low-rate simulator (R10; off unless ATO_SIMULATOR_SCHEDULE=true). One persistent run SCHED-<worldSeed> on
 *  10 sellers: the first tick provisions them with 7 days of history, later ticks plan the last interval of simulated
 *  time (30% chance of one campaign). Capped per tick; never throws into the gateway; stops itself without migration 022. */
import { IdentityStore } from '../identity-store.js';
import { isMissingAtoTable } from '../tables.js';
import { errorCode } from '../ingestion.js';
import { planRun, CAMPAIGN_TYPES, MIN_SELLERS_WITH_CAMPAIGNS } from './plan.js';
import { selectSellers, writeRun } from './runner.js';
import { createRng, hashInt } from './rng.js';

export const SCHED_SELLERS = 10;
export const FIRST_TICK_MAX_EVENTS = 3000;
export const TICK_MAX_EVENTS = 500;
export const MIN_INTERVAL_MS = 1_800_000;
const MIN = 60e3;
const compact = (ms) => new Date(ms).toISOString().replace(/[-:]/g, '').slice(0, 13);

export async function runScheduledTick({ getDb, produce, worldSeed, nowMs, intervalMs = MIN_INTERVAL_MS }) {
  const runId = `SCHED-${worldSeed}`;
  const existing = await new IdentityStore({ getDb }).listByRun(runId);
  const first = existing.length === 0;
  const sellers = first ? await selectSellers({ getDb, count: SCHED_SELLERS, seed: worldSeed }) : existing.map(i => ({ sellerId: i.sellerId, country: i.country ?? null }));
  const anchorMs = Math.floor(nowMs / MIN) * MIN;
  const idPrefix = `${runId}-${compact(anchorMs)}`;
  const rng = createRng(`sched:${worldSeed}:${anchorMs}`);
  const campaigns = sellers.length >= MIN_SELLERS_WITH_CAMPAIGNS && rng.chance(0.3) ? [rng.pick(CAMPAIGN_TYPES)] : [];
  const minutes = Math.min(240, Math.max(30, Math.round(intervalMs / MIN)));
  const plan = planRun({ runId, idPrefix, seed: hashInt(idPrefix), worldSeed, sellers, anchorMs, minutes, historyDays: first ? 7 : 0, campaigns });
  const cap = first ? FIRST_TICK_MAX_EVENTS : TICK_MAX_EVENTS;
  if (plan.events.length > cap) throw Object.assign(new Error(`scheduled plan has ${plan.events.length} events (cap ${cap})`), { code: 'event_cap' });
  const { produced } = await writeRun({ plan, getDb, produce, provision: first });
  return { runId, idPrefix, produced, campaigns: plan.campaigns.map(c => c.type), first };
}

export function startAtoSimulatorSchedule({ tick, intervalMs = MIN_INTERVAL_MS, initialDelayMs = 120_000, log = (m) => console.warn(m) }) {
  const state = { enabled: true, intervalMs, ticks: 0, lastTickAt: null, lastProduced: null, lastError: null };
  let running = null;
  let stopped = false;
  const run = () => {
    if (running) return running;
    if (stopped) return Promise.resolve();
    running = (async () => {
      const r = await tick();
      Object.assign(state, { ticks: state.ticks + 1, lastTickAt: new Date().toISOString(), lastProduced: r.produced, lastError: null });
      log(`[ato] simulator tick ${r.idPrefix}: ${r.produced} events${r.campaigns.length ? ` (campaign ${r.campaigns.join(',')})` : ''}`);
    })().catch((err) => {
      state.lastError = errorCode(err);
      if (isMissingAtoTable(err)) { log('[ato] simulator schedule disabled: apply migration 022'); stop(); return; }
      log(`[ato] simulator tick failed: ${errorCode(err)}`);
    }).finally(() => { running = null; });
    return running;
  };
  const timer = setInterval(run, intervalMs);
  timer.unref?.();
  const first = setTimeout(run, initialDelayMs);
  first.unref?.();
  function stop() { stopped = true; state.enabled = false; clearInterval(timer); clearTimeout(first); }
  return { run, stop, status: () => ({ ...state }) };
}
```

`backend/services/ato/boot.js` (replace the whole file):

```js
// backend/services/ato/boot.js
/**
 * Starts ATO-1 inside the gateway (R4, R10). Never throws and never blocks boot: ATO_INGESTION=false, migration 022
 * missing, a database failure, Kafka unavailable (the streaming factory silently falls back to the in-process engine:
 * ATO refuses it) or a start error leave ingestion OFF with a reason that GET /api/ato/security/status reports.
 * The simulator schedule is off unless ATO_SIMULATOR_SCHEDULE=true, and needs ingestion on.
 */
import { createAtoIngestion, errorCode } from './ingestion.js';
import { isMissingAtoTable } from './tables.js';
import { AUTH_TOPIC, INGESTION_GROUP, DEFAULT_WORLD_SEED } from './constants.js';
import { setAtoRuntime } from './runtime.js';
import { startAtoSimulatorSchedule, runScheduledTick, MIN_INTERVAL_MS } from './simulator/scheduler.js';

export async function startAtoServices({ env = process.env, getDb, getStreaming, getStreamingBackendType, createIngestion = createAtoIngestion, startSchedule = startAtoSimulatorSchedule, runTick = runScheduledTick, now = Date.now, log = console.log }) {
  const runtime = { ingestion: null, streaming: null, ingestionStatus: { enabled: false, reason: null }, scheduler: null, schedulerStatus: { enabled: false, reason: 'disabled_by_env' } };
  const off = (reason) => { runtime.ingestionStatus = { enabled: false, reason }; };
  try {
    if (String(env.ATO_INGESTION ?? 'true').toLowerCase() === 'false') off('disabled_by_env');
    else {
      let probeFailed = false;
      try { await getDb().count('auth_events'); } catch (err) { probeFailed = true; off(isMissingAtoTable(err) ? 'migration_022_missing' : `db_probe_failed:${errorCode(err)}`); }
      if (!probeFailed) {
        const streaming = await getStreaming();
        if (getStreamingBackendType() !== 'kafka') off('kafka_unavailable');
        else {
          const ingestion = createIngestion({ getDb });
          try {
            await ingestion.start({ streaming });
          } catch (err) {
            ingestion.stop?.();
            throw err;
          }
          runtime.ingestion = ingestion;
          runtime.streaming = streaming;
          runtime.ingestionStatus = { enabled: true, reason: null };
        }
      }
    }
  } catch (err) {
    runtime.ingestion = null;
    off(`start_failed:${errorCode(err)}`);
  }
  if (String(env.ATO_SIMULATOR_SCHEDULE ?? 'false').toLowerCase() === 'true') {
    if (!runtime.ingestionStatus.enabled) runtime.schedulerStatus = { enabled: false, reason: 'ingestion_off' };
    else {
      const intervalMs = Math.max(MIN_INTERVAL_MS, Number(env.ATO_SIMULATOR_INTERVAL_MS) || MIN_INTERVAL_MS);
      const seedEnv = Number(env.ATO_SIMULATOR_WORLD_SEED);
      const worldSeed = env.ATO_SIMULATOR_WORLD_SEED && Number.isInteger(seedEnv) ? seedEnv : DEFAULT_WORLD_SEED;
      const streaming = runtime.streaming;
      runtime.scheduler = startSchedule({ intervalMs, tick: () => runTick({ getDb, produce: (t, k, v) => streaming.produce(t, k, v), worldSeed, nowMs: now(), intervalMs }) });
      runtime.schedulerStatus = { enabled: true, reason: null, intervalMs, worldSeed };
      log(`[ato] simulator schedule on: every ${Math.round(intervalMs / 60000)} min, run SCHED-${worldSeed}`);
    }
  }
  setAtoRuntime(runtime);
  log(runtime.ingestionStatus.enabled ? `[ato] ingestion on (Kafka ${AUTH_TOPIC}, group ${INGESTION_GROUP})` : `[ato] ingestion OFF: ${runtime.ingestionStatus.reason}`);
  return runtime;
}
```

`backend/gateway/server.js`: in the SIGTERM handler, after `getAtoRuntime()?.ingestion?.stop();` add `getAtoRuntime()?.scheduler?.stop();`.

`package.json` scripts:
- After `"safety:reviewers": …,` add `"ato:simulate": "node backend/services/ato/simulator/cli.js",`.
- Change the last script line to `"test:integration:safety": "vitest run --config vitest.integration.config.js backend/agents/core/safety backend/services/trust-safety",` and add after it `"test:integration:ato": "vitest run --config vitest.integration.config.js backend/services/ato"`.

`.env.example`: append to the ATO-1 block:

```
# Optional low-rate simulator inside the gateway (run SCHED-<world seed>, 10 sellers, capped per tick). Off by default;
# needs ATO_INGESTION on. Interval >= 30 min. The controller CLI is npm run ato:simulate -- --help.
ATO_SIMULATOR_SCHEDULE=false
ATO_SIMULATOR_INTERVAL_MS=1800000
ATO_SIMULATOR_WORLD_SEED=20261212
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npx vitest run backend/services/ato`
Expected: PASS. The label wall still passes: the scheduler and boot import the simulator, but not the ground-truth module directly, and the detection entry points' closure does not reach it.

Run: `npm run ato:simulate -- --help`
Expected: prints the usage; no DB access.

- [ ] **Step 5: Commit**

```bash
git add backend/services/ato/simulator backend/services/ato/boot.js backend/services/ato/__tests__/simulator-runner.test.js \
  backend/services/ato/__tests__/simulator-cli.test.js backend/services/ato/__tests__/scheduler.test.js backend/services/ato/__tests__/boot.test.js \
  backend/gateway/server.js package.json .env.example
git commit -m "feat(ato): simulator runner, cleanup by runId, ato:simulate CLI with event cap, optional scheduler (off)

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---
### Task 10: ATO security API — open status and aggregates, admin-only sellers, timeline and events (masked), CORS, gateway mount

**Files:**
- Create: `backend/services/ato/overview.js`, `backend/services/ato/api.js`
- Modify:
  - `backend/gateway/safety-cors.js`, `backend/gateway/__tests__/safety-cors.test.js`
  - `backend/gateway/server.js` (import, mount before `/api/ato`)
  - `backend/services/ato/__tests__/label-wall.test.js` (detection entries)
- Test: `backend/services/ato/__tests__/overview.test.js`, `backend/services/ato/__tests__/api-security.test.js` (create)

**Interfaces:**
- Consumes:
  - Tasks 4–6: stores, `IdentityStore`, `mask*`, `AUTH_EVENT_TYPES`, `SELLER_ID_RE`, `errorCode`, `percentiles`.
  - Task 7: `getAtoRuntime()`.
  - Existing: `requireSafetyAdminRead({ getToken })` (`backend/services/trust-safety/api/admin-auth.js`).
- Produces:
  - `overview.js`: `summarizeEvents(events, { truncated }) -> { events, scored, byType, bands: { low, grey, high }, histogram: [{ from, to, count }] (10), weightsVersions, runs, latencyMs, truncated }`. It contains no ids.
  - `api.js`: `createAtoSecurityRouter({ getDb, getRuntime, adminRead = requireSafetyAdminRead() }) -> express.Router`, mounted at `/api/ato/security`. It also exports `eventView`, `sessionView`, `deviceView`, `journalView`.
  - Routes:
    - Open:
      - `GET /status` → `{ ingestion: { enabled, reason, consuming?, received?, ingested?, duplicates?, rejected?, failed?, rejectedBy?, latencyMs?, … }, scheduler: { enabled, reason, … } }`.
      - `GET /overview?hours=1..720` (default 24) → `{ hours, since, ...summarizeEvents }`.
    - Admin read token (`X-Safety-Admin-Token`):
      - `GET /sellers?hours&band&limit` → `{ hours, truncated, sellers: [{ sellerId, maxScore, maxBand, scored, high, lastEventAt, email (masked), mfa, simulated }] }`;
      - `GET /sellers/:sellerId/timeline` → `{ identity (masked), sessions, devices, events, journal (masked), scoreHistory }`;
      - `GET /events?hours&band&type&limit` → `{ hours, truncated, events }`.
    - Errors: 503 `{ migrationRequired: true }` when migration 022 is missing; 500 `ato_api_error:<code>` (no message).
  - `safety-cors.js`: `isAtoSecurityPath(path)`. `/api/ato/security/*` gets the trust-safety CORS policy.

- [ ] **Step 1: Write the failing tests**

`backend/services/ato/__tests__/overview.test.js`:

```js
import { describe, it, expect } from 'vitest';
import { summarizeEvents } from '../overview.js';

const ev = (i, value, band, over = {}) => ({ eventId: `E${i}`, type: 'LOGIN_SUCCESS', sellerId: 'SLR-X', ip: '198.19.0.1', runId: over.runId || 'R1', score: value === null ? null : { value, band, weightsVersion: 'ato-weights-v1', computedMs: i }, ...over });

describe('summarizeEvents (open aggregates only)', () => {
  it('counts by type, band, histogram bucket, weights version and run, with latency percentiles', () => {
    const s = summarizeEvents([ev(1, 0, 'low'), ev(2, 10, 'low'), ev(3, 45, 'grey'), ev(4, 100, 'high'), ev(5, null, null, { type: 'MFA_CHALLENGE_ISSUED', runId: 'R2' })], { truncated: true });
    expect(s).toMatchObject({ events: 5, scored: 4, truncated: true, runs: 2, bands: { low: 2, grey: 1, high: 1 }, byType: { LOGIN_SUCCESS: 4, MFA_CHALLENGE_ISSUED: 1 }, weightsVersions: { 'ato-weights-v1': 4 } });
    expect(s.histogram).toHaveLength(10);
    expect(s.histogram.map(b => b.count)).toEqual([1, 1, 0, 0, 1, 0, 0, 0, 0, 1]);
    expect(s.histogram[9]).toMatchObject({ from: 90, to: 100 });
    expect(s.latencyMs).toEqual({ p50: 2, p95: 4, samples: 4 });
    expect(JSON.stringify(s)).not.toMatch(/SLR-X|198\.19|E1/);
  });
});
```

`backend/services/ato/__tests__/api-security.test.js`:

```js
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import express from 'express';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';
import { IpReputationStore } from '../../../agents/core/account-security/ip-reputation.js';
import { requireSafetyAdminRead } from '../../trust-safety/api/admin-auth.js';
import { createAtoIngestion } from '../ingestion.js';
import { IdentityStore } from '../identity-store.js';
import { createAtoSecurityRouter } from '../api.js';

const RUN = 'SIM-5-API';
const TOKEN = 'test-admin-token';
const now = Date.now();
const iso = (minAgo) => new Date(now - minAgo * 60e3).toISOString().replace(/\.\d{3}Z$/, '.000Z');
const raw = (n, over) => ({ schemaVersion: 1, eventId: `AEV-API-${n}`, type: 'LOGIN_SUCCESS', sellerId: 'SLR-A1', sessionId: 'SES-API-1', deviceFingerprint: 'fp-api', ip: '198.19.0.7', geo: { city: 'Amsterdam', country: 'NL' }, userAgent: 'Mozilla/5.0 api', outcome: 'success', mfaMethod: null, channel: 'web', change: null, amount: null, ts: iso(30), simulated: true, runId: RUN, ...over });
let server, base, db, broken;

beforeAll(async () => {
  db = fakeQueryDb({ appendOnly: [{ table: 'account_change_journal', allowDelete: (d) => d.simulated === true }] });
  await new IdentityStore({ getDb: () => db }).provision({ sellerId: 'SLR-A1', country: 'NL', email: 'slr-a1@example.test', phone: '+1-555-0142', mfa: { enabled: false, method: null, enrolledAt: null }, bank: { token: 'btok_initial_secret', last4: '1111' }, passwordChangedAt: iso(9000), state: 'ACTIVE', lockReason: null, watchUntil: null, runId: RUN, simulated: true, createdAt: iso(9000) });
  await new IpReputationStore({ getDb: () => db }).save({ ip: '198.19.0.7', asn: 'AS64503', networkType: 'hosting', abuseScore: 70, source: 'simulated', runIds: [RUN], runId: RUN, simulated: true });
  const ing = createAtoIngestion({ getDb: () => db, getThresholds: () => ({}), log: () => {} });
  await ing.ingest(raw(1, {}));
  await ing.ingest(raw(2, { type: 'EMAIL_CHANGED', ts: iso(25), change: { field: 'email', after: 'slr-a1.new@example.test' } }));
  await ing.ingest(raw(3, { type: 'BANK_CHANGED', deviceFingerprint: 'fp-other', ts: iso(20), change: { field: 'bank', after: { token: 'btok_attacker_secret', last4: '9999' } } }));
  const runtime = { ingestionStatus: { enabled: true, reason: null }, ingestion: ing, schedulerStatus: { enabled: false, reason: 'disabled_by_env' }, scheduler: null };
  broken = { query: async () => { throw Object.assign(new Error('relation "auth_events" does not exist'), { code: '42P01' }); }, getById: async () => null };
  const app = express();
  app.use('/api/ato/security', createAtoSecurityRouter({ getDb: () => db, getRuntime: () => runtime, adminRead: requireSafetyAdminRead({ getToken: () => TOKEN }) }));
  app.use('/broken', createAtoSecurityRouter({ getDb: () => broken, getRuntime: () => null, adminRead: requireSafetyAdminRead({ getToken: () => TOKEN }) }));
  app.use('/failing', createAtoSecurityRouter({ getDb: () => ({ query: async () => { throw Object.assign(new Error('boom slr-a1@example.test'), { code: 'EX1' }); } }), getRuntime: () => null }));
  server = app.listen(0);
  base = `http://127.0.0.1:${server.address().port}`;
});
afterAll(() => server.close());
const get = (path, admin) => fetch(base + path, { headers: admin ? { 'X-Safety-Admin-Token': admin } : {} });

describe('open routes carry aggregates only (R9)', () => {
  it('GET /status reports ingestion and scheduler without identity data', async () => {
    const body = await (await get('/api/ato/security/status')).json();
    expect(body.data.ingestion).toMatchObject({ enabled: true, reason: null, ingested: 3, topic: 'auth.events', groupId: 'ato-ingestion' });
    expect(body.data.scheduler).toEqual({ enabled: false, reason: 'disabled_by_env' });
    expect(JSON.stringify(body)).not.toMatch(/SLR-|@|198\.19/);
  });
  it('GET /overview aggregates the window', async () => {
    const res = await get('/api/ato/security/overview?hours=2');
    const { data } = await res.json();
    expect(data).toMatchObject({ hours: 2, events: 3, scored: 3, runs: 1, byType: { LOGIN_SUCCESS: 1, EMAIL_CHANGED: 1, BANK_CHANGED: 1 } });
    expect(data.bands.high).toBe(1);
    expect(JSON.stringify(data)).not.toMatch(/SLR-|@|198\.19|AEV-/);
  });
});

describe('admin routes', () => {
  it.each(['/sellers', '/sellers/SLR-A1/timeline', '/events'])('%s needs the admin token', async (p) => {
    expect((await get(`/api/ato/security${p}`)).status).toBe(401);
    expect((await get(`/api/ato/security${p}`, 'wrong')).status).toBe(401);
  });
  it('GET /sellers ranks by max score with masked contact data', async () => {
    const { data } = await (await get('/api/ato/security/sellers?hours=2', TOKEN)).json();
    expect(data.sellers).toEqual([expect.objectContaining({ sellerId: 'SLR-A1', maxBand: 'high', scored: 3, high: 1, simulated: true })]);
    expect(data.sellers[0].email).toMatch(/^s\*\*\*@example\.test$/);
  });
  it('GET /sellers/:id/timeline masks identity and journal values; device ids are short; no bank token anywhere', async () => {
    const res = await get('/api/ato/security/sellers/SLR-A1/timeline', TOKEN);
    const { data } = await res.json();
    expect(data.identity).toMatchObject({ sellerId: 'SLR-A1', email: 's***@example.test', phone: '***-**42', bank: '****9999' });
    expect(data.journal.map(j => [j.field, j.before, j.after])).toEqual([['email', 's***@example.test', 's***@example.test'], ['bank', '****1111', '****9999']]);
    expect(data.devices.every(d => d.deviceId.length === 12)).toBe(true);
    expect(data.sessions[0]).toMatchObject({ sessionId: 'SES-API-1', status: 'ACTIVE', city: 'Amsterdam' });
    expect(data.events[0]).toMatchObject({ type: 'BANK_CHANGED', ip: '198.19.0.7', change: { field: 'bank', after: '****9999' } });
    expect(data.scoreHistory.map(s => s.type)).toEqual(['LOGIN_SUCCESS', 'EMAIL_CHANGED', 'BANK_CHANGED']);
    expect(JSON.stringify(data)).not.toMatch(/btok_|slr-a1@example|slr-a1\.new@|0142|fp-api/);
  });
  it('validates the seller id and 404s for sellers outside any simulator run', async () => {
    expect((await get('/api/ato/security/sellers/bad%20id/timeline', TOKEN)).status).toBe(400);
    expect((await get('/api/ato/security/sellers/SLR-NONE/timeline', TOKEN)).status).toBe(404);
  });
  it('GET /events filters by band and type', async () => {
    const { data } = await (await get('/api/ato/security/events?hours=2&band=high', TOKEN)).json();
    expect(data.events.map(e => e.type)).toEqual(['BANK_CHANGED']);
    const t = await (await get('/api/ato/security/events?hours=2&type=EMAIL_CHANGED', TOKEN)).json();
    expect(t.data.events.map(e => e.eventId)).toEqual(['AEV-API-2']);
  });
});

describe('failure modes', () => {
  it('missing migration 022 -> 503 migrationRequired; other errors -> code only', async () => {
    const r = await get('/broken/overview');
    expect(r.status).toBe(503);
    expect(await r.json()).toMatchObject({ success: false, migrationRequired: true });
    expect((await (await get('/broken/status')).json()).data.ingestion).toEqual({ enabled: false, reason: 'not_started' });
    const f = await get('/failing/overview');
    expect(f.status).toBe(500);
    const body = await f.json();
    expect(body.error).toBe('ato_api_error:EX1');
    expect(JSON.stringify(body)).not.toContain('@');
  });
});
```

Append to `backend/gateway/__tests__/safety-cors.test.js`:

```js
describe('ATO security API CORS (ATO-1 R9)', () => {
  let server, base;
  beforeAll(() => {
    const app = express();
    app.use(cors(safetyCorsDelegate(['http://ui.test'])));
    app.get('/api/ato/security/status', (_q, r) => r.json({}));
    app.get('/api/ato/stats', (_q, r) => r.json({}));
    server = app.listen(0);
    base = `http://127.0.0.1:${server.address().port}`;
  });
  afterAll(() => server.close());
  const acao = async (path, origin) => (await fetch(base + path, { headers: { Origin: origin } })).headers.get('access-control-allow-origin');

  it('isAtoSecurityPath matches only the security sub-API', () => {
    for (const p of ['/api/ato/security', '/api/ato/security/sellers', '/API/ATO/Security/events']) expect(isAtoSecurityPath(p)).toBe(true);
    for (const p of ['/api/ato', '/api/ato/stats', '/api/ato/securityX']) expect(isAtoSecurityPath(p)).toBe(false);
  });
  it('restricts the security API to the UI origins and leaves the legacy ATO routes open', async () => {
    expect(await acao('/api/ato/security/status', 'http://evil.test')).toBeNull();
    expect(await acao('/api/ato/security/status', 'http://ui.test')).toBe('http://ui.test');
    expect(await acao('/api/ato/stats', 'http://evil.test')).toBe('*');
  });
});
```

In the same file, change the import line to `import { isTrustSafetyPath, isMessagingPath, isAtoSecurityPath, safetyCorsDelegate } from '../safety-cors.js';`.

- [ ] **Step 2: Run them to verify they fail**

Run: `npx vitest run backend/services/ato/__tests__/overview.test.js backend/services/ato/__tests__/api-security.test.js backend/gateway/__tests__/safety-cors.test.js`
Expected: FAIL (`Cannot find module '../overview.js'`, `'../api.js'`; `isAtoSecurityPath` is not a function).

- [ ] **Step 3: Implement**

`backend/services/ato/overview.js`:

```js
// backend/services/ato/overview.js — the ATO Overview's open aggregates (no ids, no IPs, no contact data).
import { percentiles } from '../../agents/core/account-security/stats.js';

export function summarizeEvents(events, { truncated = false } = {}) {
  const byType = {};
  const bands = { low: 0, grey: 0, high: 0 };
  const histogram = Array.from({ length: 10 }, (_, i) => ({ from: i * 10, to: i === 9 ? 100 : i * 10 + 9, count: 0 }));
  const weightsVersions = {};
  const runs = new Set();
  const ms = [];
  let scored = 0;
  for (const e of events) {
    byType[e.type] = (byType[e.type] || 0) + 1;
    if (e.runId) runs.add(e.runId);
    const s = e.score;
    if (!s) continue;
    scored++;
    bands[s.band] = (bands[s.band] || 0) + 1;
    histogram[Math.min(9, Math.max(0, Math.floor(s.value / 10)))].count++;
    weightsVersions[s.weightsVersion] = (weightsVersions[s.weightsVersion] || 0) + 1;
    if (Number.isFinite(s.computedMs)) ms.push(s.computedMs);
  }
  return { events: events.length, scored, byType, bands, histogram, weightsVersions, runs: runs.size, latencyMs: percentiles(ms), truncated };
}
```

`backend/services/ato/api.js`:

```js
// backend/services/ato/api.js
/**
 * /api/ato/security (plan ATO-1 ruling 15, R9). Open: ingestion/scheduler status and window aggregates (no ids, IPs or
 * contact data). Admin read token: per-seller rankings, the Seller Security Timeline and raw scored events, with
 * emails, phones and bank values masked and device ids shortened. No WS events. Read-only: nothing here changes a
 * session, device, identity, policy or control.
 */
import express from 'express';
import { EventStore } from '../../agents/core/account-security/events.js';
import { SessionStore } from '../../agents/core/account-security/sessions.js';
import { DeviceStore } from '../../agents/core/account-security/devices.js';
import { ChangeJournal } from '../../agents/core/account-security/journal.js';
import { AUTH_EVENT_TYPES } from '../../agents/core/account-security/event-types.js';
import { requireSafetyAdminRead } from '../trust-safety/api/admin-auth.js';
import { IdentityStore } from './identity-store.js';
import { ACCOUNT_FIELD, JOURNAL_ACTORS, SELLER_ID_RE } from './constants.js';
import { isMissingAtoTable } from './tables.js';
import { maskChangeValue, maskEmail, maskIdentity, maskMfa } from './mask.js';
import { summarizeEvents } from './overview.js';
import { errorCode } from './ingestion.js';

const RANK = { low: 0, grey: 1, high: 2 };
const BANDS = Object.keys(RANK);
const hoursOf = (q) => Math.min(720, Math.max(1, parseInt(q, 10) || 24));
const limitOf = (q, dflt, max) => Math.min(max, Math.max(1, parseInt(q, 10) || dflt));
const short = (id) => (id ? String(id).slice(0, 12) : null);
const sinceOf = (hours) => new Date(Date.now() - hours * 3600e3).toISOString();

export const eventView = (e) => ({
  eventId: e.eventId, type: e.type, ts: e.ts, sellerId: e.sellerId, sessionId: e.sessionId ?? null, deviceId: short(e.deviceId),
  ip: e.ip ?? null, city: e.geo?.city ?? null, country: e.geo?.country ?? null, networkType: e.networkType ?? null, asn: e.asn ?? null,
  userAgent: e.userAgent ?? null, outcome: e.outcome ?? null, mfaMethod: e.mfaMethod ?? null, channel: e.channel ?? null, amount: e.amount ?? null,
  change: e.change ? { field: e.change.field, after: maskChangeValue(e.change.field, e.change.field === 'mfa' ? { enabled: true, method: e.change.after?.method } : e.change.after) } : null,
  score: e.score ? { value: e.score.value, band: e.score.band, critical: e.score.critical, factors: e.score.factors, weightsVersion: e.score.weightsVersion, featuresVersion: e.score.featuresVersion, bands: e.score.bands } : null,
  runId: e.runId ?? null
});
export const sessionView = (s) => ({
  sessionId: s.sessionId, deviceId: short(s.deviceId), ip: s.ip ?? null, city: s.geo?.city ?? null, country: s.geo?.country ?? null,
  networkType: s.networkType ?? null, userAgent: s.userAgent ?? null, createdAt: s.createdAt, lastSeenAt: s.lastSeenAt, status: s.status,
  riskScore: s.riskScore ?? null, riskBand: s.riskBand ?? null, mfaMethod: s.mfaMethod ?? null
});
export const deviceView = (d) => ({ deviceId: short(d.deviceId), firstSeen: d.firstSeen, lastSeen: d.lastSeen, loginCount: d.loginCount, failedLoginCount: d.failedLoginCount, challengeCount: d.challengeCount, trust: d.trust });
export const journalView = (j) => ({ entryId: j.entryId, field: j.field, before: maskChangeValue(j.field, j.before), after: maskChangeValue(j.field, j.after), actor: j.actor, sessionId: j.sessionId ?? null, sourceEventId: j.sourceEventId, compensates: j.compensates ?? null, ts: j.ts });

export function createAtoSecurityRouter({ getDb, getRuntime, adminRead = requireSafetyAdminRead() }) {
  const router = express.Router();
  const stores = () => {
    const opts = { getDb, accountField: ACCOUNT_FIELD };
    return { events: new EventStore(opts), sessions: new SessionStore(opts), devices: new DeviceStore(opts), journal: new ChangeJournal({ ...opts, actors: JOURNAL_ACTORS }), identities: new IdentityStore({ getDb }) };
  };
  const fail = (res, err) => (isMissingAtoTable(err)
    ? res.status(503).json({ success: false, error: 'ATO tables missing: apply migration 022', migrationRequired: true })
    : res.status(500).json({ success: false, error: `ato_api_error:${errorCode(err)}` }));

  router.get('/status', (_req, res) => {
    const rt = getRuntime?.() || null;
    res.json({
      success: true,
      data: {
        ingestion: { ...(rt?.ingestionStatus || { enabled: false, reason: 'not_started' }), ...(rt?.ingestion ? rt.ingestion.status() : {}) },
        scheduler: { ...(rt?.schedulerStatus || { enabled: false, reason: 'not_started' }), ...(rt?.scheduler ? rt.scheduler.status() : {}) }
      }
    });
  });

  router.get('/overview', async (req, res) => {
    try {
      const hours = hoursOf(req.query.hours);
      const since = sinceOf(hours);
      const { events, truncated } = await stores().events.listWindow({ sinceIso: since, limit: 20000 });
      res.json({ success: true, data: { hours, since, ...summarizeEvents(events, { truncated }) } });
    } catch (err) { fail(res, err); }
  });

  router.get('/sellers', adminRead, async (req, res) => {
    try {
      const hours = hoursOf(req.query.hours);
      const limit = limitOf(req.query.limit, 50, 200);
      const band = BANDS.includes(req.query.band) ? req.query.band : null;
      const s = stores();
      const { events, truncated } = await s.events.listWindow({ sinceIso: sinceOf(hours), limit: 20000 });
      const by = new Map();
      for (const e of events) {
        if (!e.score) continue;
        const cur = by.get(e.sellerId) || { sellerId: e.sellerId, maxScore: -1, maxBand: 'low', scored: 0, high: 0, lastEventAt: null };
        cur.scored++;
        if (e.score.band === 'high') cur.high++;
        if (e.score.value > cur.maxScore) cur.maxScore = e.score.value;
        if (RANK[e.score.band] > RANK[cur.maxBand]) cur.maxBand = e.score.band;
        if (!cur.lastEventAt || e.ts > cur.lastEventAt) cur.lastEventAt = e.ts;
        by.set(e.sellerId, cur);
      }
      const ranked = [...by.values()]
        .filter(x => !band || x.maxBand === band)
        .sort((a, b) => RANK[b.maxBand] - RANK[a.maxBand] || b.maxScore - a.maxScore || a.sellerId.localeCompare(b.sellerId))
        .slice(0, limit);
      const sellers = [];
      for (const x of ranked) {
        const idt = await s.identities.get(x.sellerId);
        sellers.push({ ...x, email: maskEmail(idt?.email ?? null), mfa: maskMfa(idt?.mfa), simulated: idt?.simulated === true });
      }
      res.json({ success: true, data: { hours, truncated, sellers } });
    } catch (err) { fail(res, err); }
  });

  router.get('/sellers/:sellerId/timeline', adminRead, async (req, res) => {
    const { sellerId } = req.params;
    if (!SELLER_ID_RE.test(sellerId)) return res.status(400).json({ success: false, error: 'invalid sellerId' });
    try {
      const s = stores();
      const identity = await s.identities.get(sellerId);
      if (!identity) return res.status(404).json({ success: false, error: 'no identity for this seller (not part of a simulator run)' });
      const [sessions, devices, events, journal] = await Promise.all([
        s.sessions.listByAccount(sellerId, 200), s.devices.listByAccount(sellerId, 100),
        s.events.list({ by: 'account', key: sellerId, limit: 500, order: 'desc' }), s.journal.list(sellerId, { limit: 200 })
      ]);
      res.json({
        success: true,
        data: {
          identity: maskIdentity(identity), sessions: sessions.map(sessionView), devices: devices.map(deviceView),
          events: events.map(eventView), journal: journal.map(journalView),
          scoreHistory: events.filter(e => e.score).map(e => ({ ts: e.ts, type: e.type, value: e.score.value, band: e.score.band })).reverse()
        }
      });
    } catch (err) { fail(res, err); }
  });

  router.get('/events', adminRead, async (req, res) => {
    try {
      const hours = hoursOf(req.query.hours);
      const limit = limitOf(req.query.limit, 100, 500);
      const band = BANDS.includes(req.query.band) ? req.query.band : null;
      const type = AUTH_EVENT_TYPES.includes(req.query.type) ? req.query.type : null;
      const { events, truncated } = await stores().events.listWindow({ sinceIso: sinceOf(hours), limit: 20000 });
      const picked = events.filter(e => (!band || e.score?.band === band) && (!type || e.type === type)).reverse().slice(0, limit);
      res.json({ success: true, data: { hours, truncated, events: picked.map(eventView) } });
    } catch (err) { fail(res, err); }
  });

  return router;
}
```

`backend/gateway/safety-cors.js`: add after `isMessagingPath`:

```js
export const isAtoSecurityPath = (path) => /^\/api\/ato\/security(\/|$)/i.test(path || '');
```

and change the delegate condition to `(isTrustSafetyPath(req.path) || isMessagingPath(req.path) || isAtoSecurityPath(req.path))`. Update the header comment: "…and the ATO security API (admin-gated identity data) are limited to configured UI origins".

`backend/gateway/server.js`:
- Add `import { createAtoSecurityRouter } from '../services/ato/api.js';` next to the other ATO imports.
- Before `app.use('/api/ato', sellerATORouter);` add:

```js
// ATO-1 security API (open status + aggregates; sellers, timelines and events behind the admin read token).
app.use('/api/ato/security', createAtoSecurityRouter({ getDb: getDbOps, getRuntime: getAtoRuntime }));
```

`backend/services/ato/__tests__/label-wall.test.js`: change `DETECTION_ENTRIES` to:

```js
const DETECTION_ENTRIES = ['services/ato/ingestion.js', 'services/ato/scoring.js', 'services/ato/api.js', 'services/ato/overview.js'].map(p => path.join(BACKEND, p));
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npx vitest run backend/services/ato backend/gateway/__tests__/safety-cors.test.js`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add backend/services/ato/overview.js backend/services/ato/api.js backend/services/ato/__tests__/overview.test.js \
  backend/services/ato/__tests__/api-security.test.js backend/services/ato/__tests__/label-wall.test.js \
  backend/gateway/safety-cors.js backend/gateway/__tests__/safety-cors.test.js backend/gateway/server.js
git commit -m "feat(ato): security API (open aggregates, admin-only masked timelines), CORS, gateway mount

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---
### Task 11: ATO Overview page (scores), the Account Security sidebar group, the shared request helper, and fix 3's page

**Files:**
- Modify: `src/components/trust-safety/governance/govApi.js` (extract `requestJson`), `src/App.jsx`, `src/components/Layout.jsx`
- Create:
  - `src/components/ato/atoApi.js`
  - `src/components/ato/IngestionStatusCard.jsx`, `ScoreOverviewCard.jsx`, `RiskySellersCard.jsx`, `LegacyEvaluationsCard.jsx`
  - `src/pages/ato/AtoOverview.jsx`
- Delete: `src/pages/ATO.jsx`
- Test: `npx vite build` (no frontend unit-test runner exists; the browser check is in 13b)

**Interfaces:**
- Consumes:
  - Task 10 routes: `/api/ato/security/status`, `/overview?hours=`, `/sellers?hours=&limit=` (admin).
  - Task 2: `GET /api/ato?limit=` and the existing `GET /api/ato/stats`.
  - Existing: `adminHeaders`/`loadAdminToken` (`src/components/trust-safety/adminToken.js`), `safeJson` (`src/utils/api`), `GovError`, `hasAdminToken` (`govApi.js`).
- Produces:
  - `govApi.js`: `requestJson(base, path, { method, body, admin, headers }) -> data` (throws `GovError`). `govRequest(path, opts)` keeps its behaviour by delegating.
  - `atoApi.js`: `ATO_SECURITY`, `atoRequest(path, opts)`, `legacyAtoRequest(path)`, `hasAdminToken`, `BAND_CLASS`.
  - Route `/ato` → `AtoOverview`. Sidebar group **Account Security** (`/ato`, `/ato/live`).

- [ ] **Step 1: The shared request helper** — `src/components/trust-safety/governance/govApi.js`.

Replace the `govRequest` function with:

```js
// Network/JSON failures collapse to a generic message; API errors keep their code. Shared by the Governance cards and
// the ATO pages (one helper, ATO-1 ruling 21).
export async function requestJson(base, path, { method = 'GET', body, admin = false, headers = {} } = {}) {
  let resp
  let res
  try {
    resp = await fetch(`${base}${path}`, {
      method,
      headers: { ...(admin ? adminHeaders() : { 'Content-Type': 'application/json' }), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body)
    })
    res = await safeJson(resp)
  } catch {
    throw new GovError('Could not reach the server')
  }
  if (!resp.ok || !res?.success) {
    const reviewerRequired = res?.reviewerRequired === true
    throw new GovError(res?.error || `Request failed (${resp.status})`, { status: resp.status, reviewerRequired, adminRequired: res?.adminRequired === true || (resp.status === 401 && !reviewerRequired) })
  }
  return res.data
}

export const govRequest = (path, opts) => requestJson(GOV, path, opts)
```

- [ ] **Step 2: ATO API helper** — `src/components/ato/atoApi.js`:

```js
// src/components/ato/atoApi.js — requests for the ATO pages (identity data only with the saved admin token).
import { requestJson, hasAdminToken } from '../trust-safety/governance/govApi'

export const ATO_SECURITY = '/api/ato/security'
export const atoRequest = (path, opts) => requestJson(ATO_SECURITY, path, opts)
export const legacyAtoRequest = (path) => requestJson('/api/ato', path)
export { hasAdminToken }
export const BAND_CLASS = {
  low: 'bg-emerald-500/15 text-emerald-300',
  grey: 'bg-amber-500/15 text-amber-300',
  high: 'bg-red-500/15 text-red-300'
}
```

- [ ] **Step 3: Cards**

`src/components/ato/IngestionStatusCard.jsx`:

```jsx
// src/components/ato/IngestionStatusCard.jsx — Kafka auth.events ingestion and simulator schedule (open, counts only).
import { useEffect, useState } from 'react'
import { Radio } from 'lucide-react'
import { atoRequest } from './atoApi'

export default function IngestionStatusCard() {
  const [status, setStatus] = useState(null)
  const [error, setError] = useState(null)
  useEffect(() => {
    let live = true
    const load = () => atoRequest('/status').then(s => { if (live) { setStatus(s); setError(null) } }).catch(e => { if (live) setError(e.message) })
    load()
    const t = setInterval(load, 10000)
    return () => { live = false; clearInterval(t) }
  }, [])
  const ing = status?.ingestion
  const sch = status?.scheduler
  return (
    <section className="rounded-xl border border-gray-800 bg-gray-900/60 p-4">
      <h2 className="mb-2 flex items-center gap-2 text-sm font-semibold uppercase tracking-wide text-gray-400"><Radio className="h-4 w-4" />Ingestion</h2>
      {error && <p className="text-xs text-red-300">{error}</p>}
      {ing && !ing.enabled && <p className="text-sm text-amber-300">Ingestion off: {String(ing.reason)}</p>}
      {ing?.enabled && (
        <div className="grid grid-cols-2 gap-3 text-sm sm:grid-cols-3 lg:grid-cols-6">
          {[['Received', ing.received], ['Ingested', ing.ingested], ['Duplicates', ing.duplicates], ['Rejected', ing.rejected], ['Failed', ing.failed], ['Scoring p95', ing.latencyMs?.p95 == null ? '—' : `${ing.latencyMs.p95} ms`]].map(([k, v]) => (
            <div key={k} className="rounded-lg bg-gray-800/60 p-3">
              <div className="text-xs text-gray-500">{k}</div>
              <div className={`text-lg font-semibold tabular-nums ${k === 'Failed' && v > 0 ? 'text-orange-300' : 'text-white'}`}>{v ?? 0}</div>
            </div>
          ))}
        </div>
      )}
      {ing?.enabled && <p className="mt-2 text-xs text-gray-500">Topic {String(ing.topic)} · group {String(ing.groupId)} · last event {String(ing.lastEventTs ?? '—')}{ing.lastFailureCode ? ` · last failure ${String(ing.lastFailureCode)}` : ''}</p>}
      {sch && <p className="mt-1 text-xs text-gray-500">Simulator schedule: {sch.enabled ? `on, every ${Math.round((sch.intervalMs || 0) / 60000)} min (${sch.ticks ?? 0} ticks${sch.lastError ? `, last error ${String(sch.lastError)}` : ''})` : `off (${String(sch.reason)})`}</p>}
      <p className="mt-2 text-xs text-gray-500">ATO-1 records scores only. Nothing is stepped up, revoked, held or locked.</p>
    </section>
  )
}
```

`src/components/ato/ScoreOverviewCard.jsx`:

```jsx
// src/components/ato/ScoreOverviewCard.jsx — score distribution of scored auth events in a window (open aggregates).
import { useEffect, useState } from 'react'
import { BarChart3 } from 'lucide-react'
import { atoRequest, BAND_CLASS } from './atoApi'

const WINDOWS = [[24, '24 h'], [72, '3 d'], [168, '7 d'], [720, '30 d']]

export default function ScoreOverviewCard() {
  const [hours, setHours] = useState(24)
  const [data, setData] = useState(null)
  const [error, setError] = useState(null)
  useEffect(() => {
    let live = true
    setData(null)
    atoRequest(`/overview?hours=${hours}`).then(d => { if (live) { setData(d); setError(null) } }).catch(e => { if (live) setError(e.message) })
    return () => { live = false }
  }, [hours])
  const max = Math.max(1, ...(data?.histogram || []).map(b => b.count))
  return (
    <section className="rounded-xl border border-gray-800 bg-gray-900/60 p-4">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <h2 className="flex items-center gap-2 text-sm font-semibold uppercase tracking-wide text-gray-400"><BarChart3 className="h-4 w-4" />Scores</h2>
        <div className="flex gap-1">
          {WINDOWS.map(([h, label]) => (
            <button key={h} type="button" onClick={() => setHours(h)} className={`rounded-md px-2 py-1 text-xs ${hours === h ? 'bg-indigo-500/30 text-white' : 'text-gray-400 hover:text-white'}`}>{label}</button>
          ))}
        </div>
      </div>
      {error && <p className="text-xs text-red-300">{error}</p>}
      {data && data.events === 0 && <p className="text-sm text-gray-500">No auth events in this window. Run the simulator (npm run ato:simulate -- --help).</p>}
      {data && data.events > 0 && (
        <>
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <div className="rounded-lg bg-gray-800/60 p-3"><div className="text-xs text-gray-500">Scored events</div><div className="text-lg font-semibold tabular-nums text-white">{data.scored} <span className="text-xs text-gray-500">of {data.events}</span></div></div>
            {['low', 'grey', 'high'].map(b => (
              <div key={b} className="rounded-lg bg-gray-800/60 p-3"><div className="text-xs text-gray-500">Band {b}</div><div className={`inline-block rounded px-2 text-lg font-semibold tabular-nums ${BAND_CLASS[b]}`}>{data.bands?.[b] ?? 0}</div></div>
            ))}
          </div>
          <div className="mt-4 flex h-32 items-end gap-1" aria-label="Score histogram">
            {data.histogram.map(b => (
              <div key={b.from} className="flex flex-1 flex-col items-center gap-1">
                <div className={`w-full rounded-t ${b.from >= 66 ? 'bg-red-500/60' : b.from >= 30 ? 'bg-amber-500/60' : 'bg-emerald-500/60'}`} style={{ height: `${Math.round((b.count / max) * 100)}%` }} title={`${b.from}-${b.to}: ${b.count}`} />
                <span className="text-[10px] text-gray-500">{b.from}</span>
              </div>
            ))}
          </div>
          <div className="mt-4 grid gap-4 md:grid-cols-2">
            <table className="w-full text-left text-xs">
              <thead className="text-gray-500"><tr><th className="py-1">Event type</th><th className="text-right">Count</th></tr></thead>
              <tbody>{Object.entries(data.byType).sort((a, b) => b[1] - a[1]).map(([t, n]) => <tr key={t} className="border-t border-gray-800 text-gray-300"><td className="py-1 font-mono">{t}</td><td className="text-right tabular-nums">{n}</td></tr>)}</tbody>
            </table>
            <div className="space-y-1 text-xs text-gray-400">
              <p>Weights: {Object.entries(data.weightsVersions).map(([v, n]) => `${v} (${n})`).join(', ') || '—'}</p>
              <p>Simulator runs in window: {data.runs}</p>
              <p>Scoring latency: p50 {data.latencyMs?.p50 ?? '—'} ms, p95 {data.latencyMs?.p95 ?? '—'} ms ({data.latencyMs?.samples ?? 0} samples)</p>
              <p>Bands follow the ATO agent thresholds; each score records the bands it used.</p>
              {data.truncated && <p className="text-amber-300">Window truncated at 20,000 events.</p>}
            </div>
          </div>
        </>
      )}
    </section>
  )
}
```

The histogram colours are approximate (bucket starts). The tiles show the exact band counts from the server.

`src/components/ato/RiskySellersCard.jsx`:

```jsx
// src/components/ato/RiskySellersCard.jsx — sellers ranked by their riskiest scored event (admin token; masked contact data).
import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { UserX } from 'lucide-react'
import { atoRequest, hasAdminToken, BAND_CLASS } from './atoApi'

export default function RiskySellersCard() {
  const [rows, setRows] = useState(null)
  const [error, setError] = useState(null)
  const admin = hasAdminToken()
  useEffect(() => {
    if (!admin) return
    let live = true
    atoRequest('/sellers?hours=720&limit=25', { admin: true }).then(d => { if (live) setRows(d.sellers) }).catch(e => { if (live) setError(e.adminRequired ? 'The admin token was rejected (set it on the Review Queue page).' : e.message) })
    return () => { live = false }
  }, [admin])
  return (
    <section className="rounded-xl border border-gray-800 bg-gray-900/60 p-4">
      <h2 className="mb-2 flex items-center gap-2 text-sm font-semibold uppercase tracking-wide text-gray-400"><UserX className="h-4 w-4" />Riskiest sellers (30 d)</h2>
      {!admin && <p className="text-sm text-gray-500">Seller-level data needs the admin token. Save it on the Review Queue page first.</p>}
      {error && <p className="text-xs text-red-300">{error}</p>}
      {rows && rows.length === 0 && <p className="text-sm text-gray-500">No scored events yet.</p>}
      {rows && rows.length > 0 && (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[640px] text-left text-xs">
            <thead className="text-gray-500"><tr><th className="py-1">Seller</th><th>Email</th><th>MFA</th><th className="text-right">Max score</th><th>Band</th><th className="text-right">High / scored</th><th>Last event</th></tr></thead>
            <tbody>
              {rows.map(r => (
                <tr key={r.sellerId} className="border-t border-gray-800 text-gray-300">
                  <td className="py-1 font-mono"><Link to={`/ato/sellers/${encodeURIComponent(r.sellerId)}`} className="text-indigo-300 hover:underline">{r.sellerId}</Link></td>
                  <td>{r.email ?? '—'}</td>
                  <td>{r.mfa?.enabled ? r.mfa.method : 'none'}</td>
                  <td className="text-right tabular-nums">{r.maxScore}</td>
                  <td><span className={`rounded px-1.5 py-0.5 ${BAND_CLASS[r.maxBand] || ''}`}>{r.maxBand}</span></td>
                  <td className="text-right tabular-nums">{r.high} / {r.scored}</td>
                  <td className="whitespace-nowrap">{r.lastEventAt}</td>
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

`src/components/ato/LegacyEvaluationsCard.jsx`:

```jsx
// src/components/ato/LegacyEvaluationsCard.jsx — agent evaluations from the ATO Live page (GET /api/ato, spec §9 fix 3).
import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { History } from 'lucide-react'
import { legacyAtoRequest } from './atoApi'

export default function LegacyEvaluationsCard() {
  const [stats, setStats] = useState(null)
  const [rows, setRows] = useState(null)
  const [error, setError] = useState(null)
  useEffect(() => {
    let live = true
    Promise.all([legacyAtoRequest('/stats'), legacyAtoRequest('?limit=20')])
      .then(([s, r]) => { if (live) { setStats(s); setRows(r) } })
      .catch(e => { if (live) setError(e.message) })
    return () => { live = false }
  }, [])
  return (
    <section className="rounded-xl border border-gray-800 bg-gray-900/60 p-4">
      <div className="mb-2 flex items-center justify-between">
        <h2 className="flex items-center gap-2 text-sm font-semibold uppercase tracking-wide text-gray-400"><History className="h-4 w-4" />ATO Live evaluations</h2>
        <Link to="/ato/live" className="text-xs text-indigo-300 hover:underline">Open Live ATO Detection</Link>
      </div>
      {error && <p className="text-xs text-red-300">{error}</p>}
      {stats && (
        <p className="mb-2 text-xs text-gray-400">{stats.total} evaluations · last 24 h {stats.last24Hours?.total ?? 0} (blocked {stats.last24Hours?.blocked ?? 0}, challenged {stats.last24Hours?.challenged ?? 0}) · by outcome {Object.entries(stats.byOutcome || {}).map(([k, v]) => `${k} ${v}`).join(', ') || '—'}</p>
      )}
      {rows && rows.length === 0 && <p className="text-sm text-gray-500">No evaluations yet.</p>}
      {rows && rows.length > 0 && (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[640px] text-left text-xs">
            <thead className="text-gray-500"><tr><th className="py-1">Event</th><th>Seller</th><th>Type</th><th>Outcome</th><th>Level</th><th className="text-right">Score</th><th>At</th></tr></thead>
            <tbody>
              {rows.map(r => (
                <tr key={r.eventId} className="border-t border-gray-800 text-gray-300">
                  <td className="py-1 font-mono text-red-300">{r.eventId}</td><td className="font-mono">{r.sellerId}</td>
                  <td>{String(r.eventType || '—').replace(/_/g, ' ')}</td><td>{r.outcome}</td><td>{r.riskLevel}</td>
                  <td className="text-right tabular-nums">{r.riskScore ?? '—'}</td><td className="whitespace-nowrap">{r.timestamp}</td>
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

- [ ] **Step 4: The page, route and sidebar**

`src/pages/ato/AtoOverview.jsx`:

```jsx
// src/pages/ato/AtoOverview.jsx — ATO Overview (spec §11, ATO-1: scores). Replaces src/pages/ATO.jsx.
import { ShieldAlert } from 'lucide-react'
import IngestionStatusCard from '../../components/ato/IngestionStatusCard'
import ScoreOverviewCard from '../../components/ato/ScoreOverviewCard'
import RiskySellersCard from '../../components/ato/RiskySellersCard'
import LegacyEvaluationsCard from '../../components/ato/LegacyEvaluationsCard'

export default function AtoOverview() {
  return (
    <div className="space-y-6">
      <div className="flex items-center gap-3">
        <ShieldAlert className="h-7 w-7 text-red-400" />
        <div>
          <h1 className="text-2xl font-bold text-white">Account Takeover — Overview</h1>
          <p className="text-sm text-gray-400">Every simulated login and sensitive action is scored deterministically (weights and bands recorded on each score). Ground truth is never shown here.</p>
        </div>
      </div>
      <IngestionStatusCard />
      <ScoreOverviewCard />
      <RiskySellersCard />
      <LegacyEvaluationsCard />
    </div>
  )
}
```

`src/App.jsx`:
- Replace `import ATO from './pages/ATO'` with `import AtoOverview from './pages/ato/AtoOverview'`.
- Replace `<Route path="/ato" element={<ATO />} />` with `<Route path="/ato" element={<AtoOverview />} />`.

Delete `src/pages/ATO.jsx` (`git rm src/pages/ATO.jsx`). Its stats and table now live in `LegacyEvaluationsCard`, fed by the new `GET /api/ato`.

`src/components/Layout.jsx`:
- Add `Fingerprint` to the `lucide-react` import list.
- In the Seller Lifecycle children, delete `{ name: 'ATO', href: '/ato', phase: 'Security' },` and `{ name: 'Live ATO Detection', href: '/ato/live' },`, and change `{ name: 'Profile Updates', href: '/profile-updates' },` to `{ name: 'Profile Updates', href: '/profile-updates', phase: 'Security' },`.
- Insert this group right after the Seller Lifecycle group object (before `{ name: 'Risk Operations', …`):

```jsx
    {
      name: 'Account Security',
      href: '/ato',
      icon: Fingerprint,
      color: 'text-orange-400',
      children: [
        { name: 'ATO Overview', href: '/ato' },
        { name: 'Live ATO Detection', href: '/ato/live' }
      ]
    },
```

- [ ] **Step 5: Build**

Run: `npx vite build`
Expected: success, with no new warnings about missing imports. `grep -rn "pages/ATO'" src` returns nothing.

- [ ] **Step 6: Commit**

```bash
git add src/components/trust-safety/governance/govApi.js src/components/ato src/pages/ato/AtoOverview.jsx src/App.jsx src/components/Layout.jsx
git rm src/pages/ATO.jsx
git commit -m "feat(ato): ATO Overview (ingestion, score distribution, riskiest sellers, ATO Live evaluations), Account Security sidebar

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 12: Seller Security Timeline page

**Files:**
- Create: `src/components/ato/atoFormat.js`, `src/pages/ato/SellerSecurityTimeline.jsx`
- Modify: `src/App.jsx` (route)
- Test: `backend/services/ato/__tests__/ui-ato-format.test.js` (create; same pattern as phase e's `ui-gov-format.test.js`, which imports a pure `src/` helper from a backend test), `npx vite build`

**Interfaces:**
- Consumes:
  - Task 10: `GET /api/ato/security/sellers/:sellerId/timeline` (admin) → `{ identity, sessions, devices, events, journal, scoreHistory }`.
  - Task 11: `atoRequest`, `hasAdminToken`, `BAND_CLASS`.
- Produces:
  - Route `/ato/sellers/:sellerId`.
  - `atoFormat.js`: `fmtTime(iso) -> 'YYYY-MM-DD HH:MM:SS' | '—'`, `factorsText(factors) -> string`.

- [ ] **Step 0: Write the failing helper test** — `backend/services/ato/__tests__/ui-ato-format.test.js`:

```js
import { describe, it, expect } from 'vitest';
import { fmtTime, factorsText } from '../../../../src/components/ato/atoFormat.js';

describe('ATO UI helpers (Task 12)', () => {
  it('formats ISO timestamps and rejects junk', () => {
    expect(fmtTime('2026-12-12T10:05:09.123Z')).toBe('2026-12-12 10:05:09');
    expect(fmtTime('not a date')).toBe('—');
    expect(fmtTime(null)).toBe('—');
  });
  it('summarises the top four factors', () => {
    const f = [{ feature: 'session_mismatch', points: 25 }, { feature: 'device_new', points: 20 }, { feature: 'action_sensitivity', points: 10 }, { feature: 'ip_abuse', points: 5 }, { feature: 'network_risk', points: 1.5 }];
    expect(factorsText(f)).toBe('session mismatch +25, device new +20, action sensitivity +10, ip abuse +5');
    expect(factorsText([])).toBe('—');
    expect(factorsText(undefined)).toBe('—');
  });
});
```

Run: `npx vitest run backend/services/ato/__tests__/ui-ato-format.test.js`
Expected: FAIL (`Cannot find module …/src/components/ato/atoFormat.js`). It passes after Step 1.

- [ ] **Step 1: Formatting helpers** — `src/components/ato/atoFormat.js`:

```js
// src/components/ato/atoFormat.js — display helpers for the ATO pages (pure; values rendered as React children).
export function fmtTime(iso) {
  if (typeof iso !== 'string' || Number.isNaN(Date.parse(iso))) return '—'
  return new Date(iso).toISOString().replace('T', ' ').slice(0, 19)
}

export function factorsText(factors) {
  if (!Array.isArray(factors) || factors.length === 0) return '—'
  return factors.slice(0, 4).map(f => `${String(f.feature).replace(/_/g, ' ')} +${f.points}`).join(', ')
}
```

- [ ] **Step 2: The page** — `src/pages/ato/SellerSecurityTimeline.jsx`:

```jsx
// src/pages/ato/SellerSecurityTimeline.jsx — Seller Security Timeline (spec §11, ATO-1). Admin token only; contact and bank
// values arrive masked; user agents and cities are untrusted text and are rendered as React children only.
import { useEffect, useState } from 'react'
import { Link, useParams } from 'react-router-dom'
import { ArrowLeft, Fingerprint, MonitorSmartphone, KeyRound, ListOrdered, Activity } from 'lucide-react'
import { atoRequest, hasAdminToken, BAND_CLASS } from '../../components/ato/atoApi'
import { fmtTime, factorsText } from '../../components/ato/atoFormat'

const Band = ({ band }) => (band ? <span className={`rounded px-1.5 py-0.5 ${BAND_CLASS[band] || ''}`}>{band}</span> : <span className="text-gray-600">—</span>)
const Section = ({ icon: Icon, title, children }) => (
  <section className="rounded-xl border border-gray-800 bg-gray-900/60 p-4">
    <h2 className="mb-2 flex items-center gap-2 text-sm font-semibold uppercase tracking-wide text-gray-400"><Icon className="h-4 w-4" />{title}</h2>
    {children}
  </section>
)

export default function SellerSecurityTimeline() {
  const { sellerId } = useParams()
  const [data, setData] = useState(null)
  const [error, setError] = useState(null)
  const admin = hasAdminToken()
  useEffect(() => {
    if (!admin) return
    let live = true
    setData(null)
    atoRequest(`/sellers/${encodeURIComponent(sellerId)}/timeline`, { admin: true })
      .then(d => { if (live) { setData(d); setError(null) } })
      .catch(e => { if (live) setError(e.status === 404 ? 'This seller is not part of any simulator run.' : e.adminRequired ? 'The admin token was rejected (set it on the Review Queue page).' : e.message) })
    return () => { live = false }
  }, [sellerId, admin])
  const idt = data?.identity
  const maxScore = Math.max(1, ...(data?.scoreHistory || []).map(s => s.value))
  return (
    <div className="space-y-6">
      <div className="flex items-center gap-3">
        <Link to="/ato" className="text-gray-400 hover:text-white" aria-label="Back to the ATO Overview"><ArrowLeft className="h-5 w-5" /></Link>
        <Fingerprint className="h-7 w-7 text-orange-400" />
        <div>
          <h1 className="text-2xl font-bold text-white">Seller Security Timeline</h1>
          <p className="font-mono text-sm text-gray-400">{sellerId}</p>
        </div>
      </div>
      {!admin && <p className="text-sm text-gray-400">This page needs the admin token. Save it on the Review Queue page first.</p>}
      {error && <p className="text-sm text-red-300">{error}</p>}
      {idt && (
        <Section icon={KeyRound} title="Identity">
          <div className="grid grid-cols-2 gap-3 text-sm md:grid-cols-4">
            {[['Email', idt.email], ['Phone', idt.phone], ['MFA', idt.mfa?.enabled ? idt.mfa.method : 'none'], ['Bank', idt.bank], ['State', idt.state], ['Password changed', fmtTime(idt.passwordChangedAt)], ['Run', idt.runId], ['Simulated', idt.simulated ? 'yes' : 'no']].map(([k, v]) => (
              <div key={k}><div className="text-xs text-gray-500">{k}</div><div className="text-gray-200">{v ?? '—'}</div></div>
            ))}
          </div>
        </Section>
      )}
      {data && (
        <>
          <Section icon={Activity} title={`Score history (${data.scoreHistory.length})`}>
            {data.scoreHistory.length === 0 ? <p className="text-sm text-gray-500">No scored events.</p> : (
              <div className="flex h-24 items-end gap-px overflow-x-auto" aria-label="Score history">
                {data.scoreHistory.map((s, i) => (
                  <div key={`${s.ts}-${i}`} title={`${fmtTime(s.ts)} ${s.type}: ${s.value} (${s.band})`} className={`w-1.5 shrink-0 rounded-t ${s.band === 'high' ? 'bg-red-500/70' : s.band === 'grey' ? 'bg-amber-500/70' : 'bg-emerald-500/60'}`} style={{ height: `${Math.max(4, Math.round((s.value / maxScore) * 100))}%` }} />
                ))}
              </div>
            )}
          </Section>
          <Section icon={ListOrdered} title={`Events (${data.events.length}, newest first)`}>
            <div className="max-h-[420px] overflow-auto">
              <table className="w-full min-w-[900px] text-left text-xs">
                <thead className="sticky top-0 bg-gray-900 text-gray-500"><tr><th className="py-1">At</th><th>Type</th><th>Session</th><th>Device</th><th>IP / network</th><th>Place</th><th>Change</th><th className="text-right">Score</th><th>Band</th><th>Top factors</th></tr></thead>
                <tbody>
                  {data.events.map(e => (
                    <tr key={e.eventId} className="border-t border-gray-800 align-top text-gray-300">
                      <td className="whitespace-nowrap py-1">{fmtTime(e.ts)}</td><td className="font-mono">{e.type}</td>
                      <td className="font-mono text-gray-500">{e.sessionId ?? '—'}</td><td className="font-mono text-gray-500">{e.deviceId ?? '—'}</td>
                      <td className="whitespace-nowrap">{e.ip ?? '—'} <span className="text-gray-500">{e.networkType ?? ''}</span></td>
                      <td>{[e.city, e.country].filter(Boolean).join(', ') || '—'}</td>
                      <td>{e.change ? `${e.change.field}: ${typeof e.change.after === 'object' && e.change.after ? e.change.after.method : e.change.after}` : '—'}</td>
                      <td className="text-right tabular-nums">{e.score ? e.score.value : '—'}</td><td><Band band={e.score?.band} /></td>
                      <td className="max-w-xs text-gray-400">{factorsText(e.score?.factors)}{e.score?.critical?.length ? ` · critical: ${e.score.critical.join(', ')}` : ''}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Section>
          <Section icon={KeyRound} title={`Change journal (${data.journal.length}, append-only)`}>
            {data.journal.length === 0 ? <p className="text-sm text-gray-500">No changes recorded.</p> : (
              <div className="overflow-x-auto">
                <table className="w-full min-w-[640px] text-left text-xs">
                  <thead className="text-gray-500"><tr><th className="py-1">At</th><th>Field</th><th>Before</th><th>After</th><th>Actor</th><th>Session</th></tr></thead>
                  <tbody>
                    {data.journal.map(j => (
                      <tr key={j.entryId} className="border-t border-gray-800 text-gray-300">
                        <td className="whitespace-nowrap py-1">{fmtTime(j.ts)}</td><td>{j.field}</td>
                        <td>{typeof j.before === 'object' && j.before ? (j.before.enabled ? j.before.method : 'none') : (j.before ?? '—')}</td>
                        <td>{typeof j.after === 'object' && j.after ? (j.after.enabled ? j.after.method : 'none') : (j.after ?? '—')}</td>
                        <td>{j.actor}</td><td className="font-mono text-gray-500">{j.sessionId ?? '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Section>
          <div className="grid gap-6 lg:grid-cols-2">
            <Section icon={Activity} title={`Sessions (${data.sessions.length})`}>
              <div className="max-h-80 overflow-auto">
                <table className="w-full min-w-[560px] text-left text-xs">
                  <thead className="text-gray-500"><tr><th className="py-1">Created</th><th>Status</th><th>Place</th><th>IP</th><th className="text-right">Risk</th><th>Band</th></tr></thead>
                  <tbody>
                    {data.sessions.map(s => (
                      <tr key={s.sessionId} className="border-t border-gray-800 text-gray-300" title={s.userAgent ?? ''}>
                        <td className="whitespace-nowrap py-1">{fmtTime(s.createdAt)}</td><td>{s.status}</td>
                        <td>{[s.city, s.country].filter(Boolean).join(', ') || '—'}</td><td>{s.ip ?? '—'}</td>
                        <td className="text-right tabular-nums">{s.riskScore ?? '—'}</td><td><Band band={s.riskBand} /></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </Section>
            <Section icon={MonitorSmartphone} title={`Devices (${data.devices.length})`}>
              <table className="w-full text-left text-xs">
                <thead className="text-gray-500"><tr><th className="py-1">Device</th><th>Trust</th><th className="text-right">Logins</th><th className="text-right">Failed</th><th className="text-right">MFA prompts</th><th>First seen</th><th>Last seen</th></tr></thead>
                <tbody>
                  {data.devices.map(d => (
                    <tr key={d.deviceId} className="border-t border-gray-800 text-gray-300">
                      <td className="py-1 font-mono">{d.deviceId}</td><td>{d.trust}</td>
                      <td className="text-right tabular-nums">{d.loginCount}</td><td className="text-right tabular-nums">{d.failedLoginCount}</td><td className="text-right tabular-nums">{d.challengeCount}</td>
                      <td className="whitespace-nowrap">{fmtTime(d.firstSeen)}</td><td className="whitespace-nowrap">{fmtTime(d.lastSeen)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </Section>
          </div>
        </>
      )}
    </div>
  )
}
```

`src/App.jsx`:
- Add `import SellerSecurityTimeline from './pages/ato/SellerSecurityTimeline'` after the `AtoOverview` import.
- Add `<Route path="/ato/sellers/:sellerId" element={<SellerSecurityTimeline />} />` after the `/ato/live` route.

- [ ] **Step 3: Test and build**

Run: `npx vitest run backend/services/ato/__tests__/ui-ato-format.test.js && npx vite build`
Expected: PASS (2 tests); build succeeds.

- [ ] **Step 4: Commit**

```bash
git add src/components/ato/atoFormat.js src/pages/ato/SellerSecurityTimeline.jsx src/App.jsx backend/services/ato/__tests__/ui-ato-format.test.js
git commit -m "feat(ato): Seller Security Timeline (identity, score history, events, journal, sessions, devices; admin, masked)

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---
### Task 13a (subagent): Live integration test, docs, unit verification

**Files:**
- Create: `backend/services/ato/__tests__/ato-1.integration.js`
- Modify: `CLAUDE.md`

**Interfaces:**
- Consumes: everything above.
- Produces: the integration file (run by the controller in 13b) and the ATO-1 documentation. Real numbers are left out; 13b adds them.

- [ ] **Step 1: Write the integration test** — `backend/services/ato/__tests__/ato-1.integration.js`:

```js
// backend/services/ato/__tests__/ato-1.integration.js
/**
 * ATO-1 on the production stack: Postgres with migration 022, real Kafka (auth.events). The gateway must be STOPPED:
 * this suite runs its own ingestion on a unique consumer group. Free: no LLM call.
 * Writes one simulator run (8 free sellers, 2 days of history, all five campaigns) and deletes it by runId at the end,
 * asserting zero rows remain (R2). No policy, containment or control change; no other production table changes.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomBytes } from 'crypto';
import { initializeDb, getDbOps, getDbBackendType } from '../../../shared/common/database-factory.js';
import { getStreamingBackend, getStreamingBackendType } from '../../../streaming/streaming-factory.js';
import { getEventBus } from '../../../gateway/websocket/event-bus.js';
import { EventStore } from '../../../agents/core/account-security/events.js';
import { DeviceStore } from '../../../agents/core/account-security/devices.js';
import { ChangeJournal } from '../../../agents/core/account-security/journal.js';
import { ATO_TABLES } from '../tables.js';
import { createAtoIngestion } from '../ingestion.js';
import { ACCOUNT_FIELD, AUTH_TOPIC, JOURNAL_ACTORS } from '../constants.js';
import { planRun, CAMPAIGN_TYPES } from '../simulator/plan.js';
import { selectSellers, writeRun } from '../simulator/runner.js';
import { cleanupRun, countRunRows } from '../simulator/cleanup.js';
import { reportRun } from '../simulator/report.js';
import { GroundTruthStore } from '../simulator/ground-truth-store.js';

const tag = randomBytes(3).toString('hex');
const SEED = parseInt(tag, 16);
const RUN_ID = `SIM-IT-${tag}`;
const GROUP = `ato-ingestion-it-${tag}`;
const SCORED = new Set(['LOGIN_SUCCESS', 'LOGIN_FAILED', 'PASSWORD_RESET_REQUESTED', 'PASSWORD_RESET_COMPLETED', 'EMAIL_CHANGED', 'PHONE_CHANGED', 'MFA_RESET', 'BANK_CHANGED', 'PAYOUT_REQUESTED']);
const OTHER_TABLES = ['sellers', 'ato_events', 'profile_updates', 'risk_events', 'seller_risk_profiles', 'cases', 'payouts'];
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const db = () => getDbOps();
let streaming, ing, plan, ingested, unsubscribe;
const leaked = [];
let modesBefore, manifestsBefore, controlsBefore, countsBefore;

const snapshot = async () => ({
  modes: JSON.stringify((await db().getAll('safety_policies', 1000, 0)).map(r => [r.data.policyId, r.data.mode]).sort()),
  manifests: JSON.stringify((await db().getAll('capability_manifests', 500, 0)).map(r => [r.agent_id, r.data.mode]).sort()),
  controls: JSON.stringify((await db().getById('safety_controls', 'control_id', 'global'))?.data ?? null)
});
const counts = async () => Object.fromEntries(await Promise.all(OTHER_TABLES.map(async t => [t, await db().count(t)])));

/** New group, fromBeginning: false: wait until it is Stable so the first produce is not missed (scanners-b2b pattern). */
async function waitForConsumerReady(ms = 45000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const consumer = ing.group?._kafkaConsumer;
    if (consumer) {
      try {
        const g = await consumer.describeGroup();
        if (g?.state === 'Stable' && g.members?.length > 0) { await sleep(2000); return; }
      } catch { /* group still forming */ }
    }
    await sleep(500);
  }
  throw new Error(`Kafka consumer group ${GROUP} did not become Stable within ${ms} ms`);
}

beforeAll(async () => {
  await initializeDb();
  if (getDbBackendType() !== 'postgres') throw new Error('ato-1.integration requires DB_BACKEND=postgres');
  for (const t of Object.keys(ATO_TABLES)) await db().count(t);   // throws if migration 022 is missing
  ({ modes: modesBefore, manifests: manifestsBefore, controls: controlsBefore } = await snapshot());
  countsBefore = await counts();
  streaming = await getStreamingBackend();
  if (getStreamingBackendType() !== 'kafka') throw new Error('ato-1.integration requires STREAMING_BACKEND=kafka with Kafka reachable');
  unsubscribe = getEventBus().subscribe('*', (event) => {
    if (event.type === 'auth:events' || JSON.stringify(event.data ?? '').includes(RUN_ID)) leaked.push(event.type);
  });
  ing = createAtoIngestion({ getDb: getDbOps, groupId: GROUP, log: (m) => console.warn(m) });
  await ing.start({ streaming });
  await waitForConsumerReady();
  const sellers = await selectSellers({ getDb: getDbOps, count: 8, seed: SEED });
  plan = planRun({ runId: RUN_ID, seed: SEED, sellers, anchorMs: Math.floor(Date.now() / 60000) * 60000, minutes: 30, historyDays: 2 });
  await writeRun({ plan, getDb: getDbOps, produce: (t, k, v) => streaming.produce(t, k, v) });
  const events = new EventStore({ getDb: getDbOps, accountField: ACCOUNT_FIELD });
  const end = Date.now() + 240000;
  do {
    ingested = await events.listByRun(RUN_ID, plan.events.length + 10);
    if (ingested.length >= plan.events.length) break;
    await sleep(1000);
  } while (Date.now() < end);
}, 360000);

afterAll(async () => {
  const warn = (what) => (err) => console.warn(`[ato-1 cleanup] ${what} failed:`, String(err?.code || err?.message || err).slice(0, 200));
  try { unsubscribe?.(); } catch (err) { warn('unsubscribe')(err); }
  try { ing?.stop(); } catch (err) { warn('ingestion stop')(err); }
  try {
    const consumer = ing?.group?._kafkaConsumer;
    if (consumer) await consumer.disconnect();
    if (streaming?.admin?.deleteGroups) await streaming.admin.deleteGroups([`${GROUP}-${AUTH_TOPIC.replace(/\./g, '-')}`]);
  } catch (err) { warn('kafka consumer group')(err); }
  try {   // safety net: the last test cleans up and asserts; this only runs if it did not
    const left = await countRunRows({ getDb: getDbOps, runId: RUN_ID });
    if (Object.values(left).some(n => n > 0)) { await cleanupRun({ getDb: getDbOps, runId: RUN_ID }); console.warn(`[ato-1 cleanup] safety-net cleanup of ${RUN_ID}`); }
  } catch (err) { warn('run cleanup')(err); }
});

describe('ATO-1 on the real stack', () => {
  it('ingestion consumed every simulated event from Kafka exactly once', () => {
    expect(plan.events.length).toBeGreaterThan(100);
    expect(ingested.length).toBe(plan.events.length);
    expect(new Set(ingested.map(e => e.eventId)).size).toBe(plan.events.length);
    expect(ing.status()).toMatchObject({ ingested: plan.events.length, failed: 0, rejected: 0 });
  });

  it('every row is tagged; scored types carry the versioned score; raw fingerprints are never stored', () => {
    for (const e of ingested) {
      expect(e).toMatchObject({ runId: RUN_ID, simulated: true });
      expect(e).not.toHaveProperty('deviceFingerprint');
      if (SCORED.has(e.type)) expect(e.score).toMatchObject({ weightsVersion: 'ato-weights-v1', featuresVersion: 'ato-features-v1', band: expect.stringMatching(/^(low|grey|high)$/) });
      else expect(e.score).toBeNull();
    }
    expect(JSON.stringify(ingested)).not.toContain(`fp:${RUN_ID}`);
  });

  it('sessions, devices and the change journal were written; ground truth covers all five attack types', async () => {
    const changes = plan.events.filter(e => ['EMAIL_CHANGED', 'PHONE_CHANGED', 'MFA_RESET', 'BANK_CHANGED'].includes(e.type));
    const journal = new ChangeJournal({ getDb: getDbOps, accountField: ACCOUNT_FIELD, actors: JOURNAL_ACTORS });
    let entries = 0;
    for (const s of plan.sellers) entries += (await journal.list(s, { limit: 1000 })).filter(j => j.runId === RUN_ID).length;
    expect(entries).toBe(changes.length);
    const rows = await countRunRows({ getDb: getDbOps, runId: RUN_ID });
    expect(rows.auth_sessions).toBe(plan.events.filter(e => e.type === 'LOGIN_SUCCESS').length);
    expect(rows.auth_devices).toBeGreaterThanOrEqual(8);
    expect(rows.seller_identities).toBe(8);
    const labels = await new GroundTruthStore({ getDb: getDbOps }).listByRun(RUN_ID);
    expect(labels).toHaveLength(plan.labels.length);
    expect(new Set(labels.map(l => l.attackType))).toEqual(new Set(CAMPAIGN_TYPES));
  });

  it('re-delivery is idempotent: an already-ingested event is a duplicate and changes nothing', async () => {
    const login = plan.events.find(e => e.type === 'LOGIN_SUCCESS');
    const stored = ingested.find(e => e.eventId === login.eventId);
    const devices = new DeviceStore({ getDb: getDbOps, accountField: ACCOUNT_FIELD });
    const before = await devices.get(stored.deviceId);
    expect(await ing.ingest(login)).toEqual({ status: 'duplicate', eventId: login.eventId });
    expect(await devices.get(stored.deviceId)).toEqual(before);
  });

  it('attacks stand out from benign traffic (reported); the session hijack is always high', () => {
    const r = reportRun(plan, ingested);
    console.log(`[ato-1] ${RUN_ID}: benign ${JSON.stringify(r.benign)}; attacks ${JSON.stringify(r.byAttack)}; labels ${JSON.stringify(r.labels.map(l => [l.attackType, l.maxScore, l.maxBand]))}; live scoring p50 ${r.latencyMs.p50} ms p95 ${r.latencyMs.p95} ms (${r.latencyMs.samples})`);
    expect(r.labels.find(l => l.attackType === 'session_hijack').maxBand).toBe('high');   // critical: in-session device switch
    const benignScored = r.benign.low + r.benign.grey + r.benign.high;
    expect(r.benign.high / benignScored).toBeLessThan(0.05);
  });

  it('nothing reached the WebSocket event bus (identity topic stays private)', () => {
    expect(leaked).toEqual([]);
  });

  it('no policy, containment or control change; no other production table changed', async () => {
    const after = await snapshot();
    expect(after.modes).toBe(modesBefore);
    expect(after.manifests).toBe(manifestsBefore);
    expect(after.controls).toBe(controlsBefore);
    expect(await counts()).toEqual(countsBefore);
  });

  it('cleanup by runId removes every row of the run (R2)', async () => {
    await cleanupRun({ getDb: getDbOps, runId: RUN_ID });
    expect(await countRunRows({ getDb: getDbOps, runId: RUN_ID })).toEqual({ auth_events: 0, auth_sessions: 0, auth_devices: 0, account_change_journal: 0, seller_identities: 0, ato_ground_truth: 0, ip_reputation: 0 });
  });
});
```

(This integration file imports the ground-truth module to assert the labels. It sits under `__tests__/`, which the label wall does not scan, because tests are not detection code.)

- [ ] **Step 2: Docs** — `CLAUDE.md`: add `## ATO — identity & signals (ATO-1)` before `## Documentation`, covering:
- **Spec / plan:** `docs/superpowers/specs/2026-12-12-ato-design.md` · `docs/superpowers/plans/2026-12-12-ato-1-identity-signals.md`.
- **Migration 022** (`backend/shared/common/migrations/022-ato-identity.pg.sql`, also in `init-postgres.sql`):
  - Tables: `seller_identities`, `auth_devices`, `auth_sessions`, `auth_events`, `account_change_journal`, `ip_reputation`, `ato_ground_truth`.
  - The journal is append-only by trigger: UPDATE/TRUNCATE rejected; DELETE only for `simulated` rows (cleanup).
  - Without the migration: ingestion OFF (`migration_022_missing`), `/api/ato/security/*` 503, boot continues.
- **Core** (`backend/agents/core/account-security/`, domain-neutral, never names the seller domain):
  - Stores (events, sessions, devices, journal, IP reputation).
  - `features.json` (`ato-features-v1`: the one definition; ATO-4 ports it to Python).
  - Scorer: weighted sum capped at 100. Bands: grey from `AUTO_APPROVE_MAX_RISK + 1`, high from `AUTO_REJECT_MIN_RISK` (ThresholdManager `ATO_DETECTION`, fallbacks 31/66; **live baseline is 30/80, so high is ≥ 80**). Critical factors force high: impossible travel ≥ 1000 km/h, in-session device switch.
- **Seller wiring** (`backend/services/ato/`):
  - Weights `config/ato-weights-v1.json`; every score records `weightsVersion`, `featuresVersion` and `bands`.
  - Ingestion consumer group `ato-ingestion` (Kafka group `ato-ingestion-auth-events`) on `auth.events` (key `sellerId`).
  - Validation: `simulated: true` + `runId` required; fingerprint hashed into `device_id = sha256(sellerId:fingerprint)` and dropped.
  - Idempotent by `event_id` (the `auth_events` row is written last).
  - `ATO_INGESTION=false` disables it.
- **Kafka privacy:** `backend/streaming/private-topics.js`. `auth.events` is never bridged to the WebSocket bus (both engines).
- **Simulator** (`backend/services/ato/simulator/`):
  - Seeded personas, benign traffic with false-positive bait, and five campaigns: credential stuffing, phishing, SIM swap, session hijack, MFA fatigue.
  - Ground truth only in `ato_ground_truth` through `simulator/ground-truth-store.js` (label wall test).
  - CLI:
    - `npm run ato:simulate -- --seed N [--minutes 60] [--campaigns a,b|none] [--sellers 30] [--history-days 14] [--max-events 20000] [--anchor ISO] [--dry-run] [--wait]`;
    - `--cleanup <runId>`, `--status <runId>`.
  - A seller is in at most one uncleaned run.
  - Optional scheduler `ATO_SIMULATOR_SCHEDULE=true` (off by default; `ATO_SIMULATOR_INTERVAL_MS` ≥ 30 min, `ATO_SIMULATOR_WORLD_SEED`).
- **API** `/api/ato/security`:
  - Open: `/status`, `/overview?hours=` (aggregates only).
  - Admin read token: `/sellers`, `/sellers/:sellerId/timeline`, `/events` (emails, phones and bank values masked; device ids shortened).
  - CORS restricted like `/api/trust-safety`. No WS events.
- **Defect fixes (spec §9):**
  1. The ATO agent's `get_session_risk_profile` reads `updateType`/`fieldChanged`.
  2. PayoutRisk `check_bank_change_timing` matches `updateType` rows. **This changes live PayoutRisk agent inputs: recent bank changes now count.**
  3. `GET /api/ato` (paginated summaries, no device/location) feeds the Overview.
  4. One `ATO_DOMAIN_WEIGHT = 0.14` (`risk-profile/weights.js`). `emitRiskEvent`'s ATO weight rose from 0.12, so composite scores with ATO events rise slightly.
  5. Dead `performATOEvaluation` removed.
- **Not changed in ATO-1:** `POST /api/ato/evaluate` (its thin-wrapper conversion is ATO-2); no policies, no actions (no step-up, revoke, hold or lock); no audit hooks.
- **UI:** sidebar **Account Security**:
  - `/ato` (ATO Overview: ingestion, score distribution, riskiest sellers [admin], ATO Live evaluations);
  - `/ato/sellers/:sellerId` (Seller Security Timeline, admin);
  - `/ato/live` (unchanged).
- **Known limits:**
  - The streaming engine commits on buffering (at-most-once across a crash). A crash between state writes and the event row can double-count one device counter.
  - Scores of cross-seller IP velocity can differ slightly between runs, because the engine interleaves partitions.
  - The overview reads at most 20,000 events per window (flagged).
  - The scheduler's later ticks plan with the persona MFA, not with changes made by earlier ticks' attacks.
  - Simulated IP ranges and the city table are synthetic.
- **Tests:**
  - Unit: `npx vitest run backend/agents/core/account-security backend/services/ato backend/streaming/__tests__ backend/services/risk-profile backend/services/business/__tests__/seller-ato-router.test.js backend/agents/specialized/__tests__/ato-profile-fixes.test.js backend/gateway/__tests__/safety-cors.test.js`.
  - Integration (gateway stopped): `npm run test:integration:ato`.
- Record the real numbers from 13b.

Also, in the `**Seller ATO**` block of the Services section, add the lines `GET  /                              paginated evaluation summaries (ATO-1 fix 3)` and `GET  /security/{status,overview,sellers,sellers/:id/timeline,events}   ATO-1 security API (see the ATO section)`. Remove `performATOEvaluation` if it is mentioned anywhere.

- [ ] **Step 3: Unit verification** (report counts)
  - The unit command in Global Constraints: all green.
  - `npx vite build`: success.
  - Whole-repo `npx vitest run` vs `$SCRATCH/ato1-vitest-baseline.txt`: report only new failures.
  - `npm run ato:simulate -- --help` prints usage (free, no DB, no Kafka).
  - `node -e "import('./backend/services/ato/boot.js').then(() => console.log('ok'))"` prints `ok`.

- [ ] **Step 4: Commit**

```bash
git add backend/services/ato/__tests__/ato-1.integration.js CLAUDE.md
git commit -m "test(ato): ATO-1 integration on the real stack (Kafka, Postgres, cleanup by runId); docs

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 13b (controller only): migration, boot, live simulator run, live verification, results commit

- [ ] **Step 1: Apply migration 022 and verify the journal guard**

```bash
cd /Users/ranakhan/ClaudeCodeTest/fraud-detection-dashboard
docker exec -i fraud-detection-dashboard-postgres-1 psql -U fraud_user -d fraud_detection < backend/shared/common/migrations/022-ato-identity.pg.sql
docker exec fraud-detection-dashboard-postgres-1 psql -U fraud_user -d fraud_detection -At -c "select tgname from pg_trigger where tgrelid = 'account_change_journal'::regclass and not tgisinternal order by 1"
# expect: account_change_journal_guard, account_change_journal_no_truncate
docker exec -i fraud-detection-dashboard-postgres-1 psql -U fraud_user -d fraud_detection -v ON_ERROR_STOP=0 <<'SQL'
BEGIN;
INSERT INTO account_change_journal (entry_id, data) VALUES ('JRN-SMOKE-SIM', '{"simulated": true}'), ('JRN-SMOKE-REAL', '{"simulated": false}');
SAVEPOINT a; UPDATE account_change_journal SET data = '{}' WHERE entry_id = 'JRN-SMOKE-SIM'; ROLLBACK TO a;
SAVEPOINT b; DELETE FROM account_change_journal WHERE entry_id = 'JRN-SMOKE-REAL'; ROLLBACK TO b;
DELETE FROM account_change_journal WHERE entry_id = 'JRN-SMOKE-SIM';
SELECT count(*) AS left_after_sim_delete FROM account_change_journal WHERE entry_id LIKE 'JRN-SMOKE-%';
ROLLBACK;
SQL
# expect: the UPDATE and the non-simulated DELETE raise 'account_change_journal is append-only (...)'; left_after_sim_delete = 1; nothing persisted
```

- [ ] **Step 2: Restart the gateway from the repo root**

Expect in its log:
- `[ato] ingestion on (Kafka auth.events, group ato-ingestion)`;
- no `simulator schedule on` line (off by default).

Check `curl -s localhost:3001/api/ato/security/status | jq '.data'`: `ingestion.enabled: true`, `scheduler.reason: "disabled_by_env"`. If ingestion is OFF, report the reason and stop: never proceed with ingestion disabled.

- [ ] **Step 3: Live simulator run** (free)

```bash
npm run ato:simulate -- --help
npm run ato:simulate -- --seed 1212 --minutes 60 --sellers 30 --dry-run
npm run ato:simulate -- --seed 1212 --minutes 60 --sellers 30 --wait
npm run ato:simulate -- --status <runId printed above>
```

Report:
- the plan summary (events, labels, campaigns, by type);
- ingested vs planned;
- live scoring latency p50/p95 (R5; also in `/status` `latencyMs`);
- benign band counts and band counts per attack type;
- per label: max score, max band and stages.

Keep this run for the UI (record its runId; cleanup is `npm run ato:simulate -- --cleanup <runId>`). Do **not** call `POST /api/ato/evaluate`: it runs the LLM agent (paid), and its behaviour is pinned by the unit test.

- [ ] **Step 4: Live verification**
  - Endpoints:
    - `/api/ato/security/overview?hours=720` shows the run's events, band counts and `weightsVersions: { "ato-weights-v1": n }`, and no ids.
    - `/api/ato/security/sellers` is 401 without the token. With the token (header from `.env`, value never printed) it is 200, and the emails match `^.\*\*\*@example\.test$`.
    - A timeline for one riskiest seller has a masked identity and journal and no `btok_` substring (`grep -c btok_` = 0).
    - `GET /api/ato?limit=5` answers `success: true` with summaries (fix 3).
  - WS privacy: a WS client subscribed to every event (`{"type":"subscribe","eventTypes":["*"]}`, the existing command) sees no identity event during a second small run. Clean up that run afterwards with `--cleanup`.

```bash
node -e "const W=require('ws');const ws=new W('ws://localhost:3001/ws');let n=0,bad=0;ws.on('open',()=>ws.send(JSON.stringify({type:'subscribe',eventTypes:['*']})));ws.on('message',m=>{n++;const s=String(m);if(s.includes('auth:events')||s.includes('SIM-1213-'))bad++;});setTimeout(()=>{console.log('ws messages',n,'identity leaks',bad);process.exit(bad?1:0)},120000)" &
npm run ato:simulate -- --seed 1213 --sellers 8 --history-days 1 --minutes 30 --campaigns none --wait
wait   # expect: 'identity leaks 0'
npm run ato:simulate -- --cleanup <SIM-1213-… runId printed above>
```
  - UI:
    - The sidebar shows the Account Security group.
    - `/ato`: the ingestion card is green, the score histogram and band tiles render, riskiest sellers show with the admin token, ATO Live evaluations render.
    - A seller link opens `/ato/sellers/:id`: identity masked, score history bars, events with top factors, journal, sessions, devices.
    - `/ato/live` still renders. No page errors.
  - Integration: stop the gateway, run `npm run test:integration:ato` (all 8 ATO-1 tests pass; report the `[ato-1]` line), then restart the gateway.
  - Snapshots:
    - The modes, containment and controls diffs against `$SCRATCH/ato1-*-before.txt` are empty.
    - Row counts for sellers, ato_events, profile_updates, risk_events, seller_risk_profiles, cases and payouts are unchanged.

- [ ] **Step 5: Record results and commit**

Add the real numbers to the ATO-1 section of `CLAUDE.md`:
- migration and trigger smoke;
- boot lines;
- the live run (runId, events, labels, latency p50/p95, benign and per-attack bands, label max bands);
- WS check, integration result, snapshots;
- money spent ($0).

```bash
git add CLAUDE.md
git commit -m "docs(ato): record ATO-1 real results (live run, scoring latency, bands by attack type)

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

## Open questions and spec conflicts (recommended rulings)

1. **Band thresholds (spec §6 "≥ 66 high" vs R5 "ThresholdManager with fallbacks 31/66").** The ThresholdManager baseline for every agent is 30/80. *Ruling (3):* follow R5 literally: live high is ≥ 80, recorded on every score and documented. *Alternative:* pin `highFrom: 66` in `scoring.js` (one line, the spec-literal value), which diverges from the agent's live decision boundary. Controller to choose.
2. **`/evaluate` as a thin wrapper (spec §3) vs R1 + R2.** *Ruling (2):* unchanged in ATO-1; converted in ATO-2 with the grey-zone agent path, with tagging rules for manual (non-simulated) events decided then.
3. **Extra features (spec §6 list).** *Ruling (9):* `action_sensitivity` and `session_mismatch` are added in `features.json` v1, because without them sensitive actions and session hijack cannot score. `campaign_infra` is reserved (ATO-4).
4. **MFA events in ATO-1 (R10 wording).** *Ruling (11):* the account's own configured MFA at login, including attackers logging into MFA accounts (MFA fatigue cannot exist otherwise). Platform step-up remains ATO-2.
5. **Seller sharing across runs.** *Ruling (4):* at most one uncleaned run per seller (identity rows are per seller). The live seller pool caps concurrent runs. The scheduler holds 10 sellers permanently while it is on.
6. **Live latency.** R5's p95 < 50 ms is asserted on the stubbed-store benchmark. Live Postgres latency (about 11 indexed queries per scored event, gathered in parallel) is reported in 13b, not asserted. If live p95 exceeds 50 ms, the follow-up is a per-seller history cache in ingestion (not in ATO-1 scope).

## Self-review (writing-plans checklist)

**Spec coverage:**

| Spec / brief item | Task |
|---|---|
| §2 ATO-1: migration 022 (identity tables, journal, ground truth, IP reputation) | 3 |
| §2/§5 simulator with personas and attack campaigns; seeded; CLI with cap; scheduler off by default; cleanup by runId | 8, 9 |
| §3/§5 Kafka `auth.events` (key sellerId) → ingestion consumer → tables | 6, 7, 9 |
| §3 code layout: `agents/core/account-security/` neutral, `services/ato/` seller domain, `src/pages/ato/`, `src/components/ato/` | 4–12 |
| §4 table contents (identity MFA/state, device sha256 id + counts + trust, sessions, events + indexes, journal append-only + bank `{token,last4}` masked, IP reputation, ground truth) | 3, 4, 6, 8 |
| §4 label wall | 8 (test), 10 (API entry added) |
| §6 features (device novelty/trust, travel haversine, network/abuse, login hour, failure velocity × 3, MFA method, 72 h changes, messaging restrictions 7 d, campaign membership reserved) | 5, 6 |
| §6 score 0–100 versioned weighted sum; bands via ThresholdManager; critical → high | 5, 6 |
| §9 fixes 1–5, each with a regression test that fails first | 1, 2, 11 |
| §11 ATO Overview (scores) and Seller Security Timeline; admin data behind token; React children; masking | 10, 11, 12 |
| §12 unit: haversine, score versioning, journal append-only, label wall (parity with Python arrives in ATO-4; the JSON is designed for it) | 4, 5, 8 |
| §12 integration: production stack, no policy/containment/control change, cleanup by runId | 13a |
| §13 constraints (factory + awaited db_ops, boundary, secrets, ES modules, no Docker change, $0) | Global Constraints, 4 (boundary test) |
| R4 failure isolation, boot without migration, status endpoint, idempotency, consumer group | 6, 7, 10 |
| R5 p95 benchmark over a stubbed store; live latency reported | 5, 13b |
| R6 static city table shared with tests; simulated IP reputation | 4, 8 |
| R9 no new WS events with identity data | 7 (private topics, tested), 13a (bus assertion) |
| Lessons: admin data via open endpoints / WS | 7, 10 (open routes aggregate-only, tested for absence of ids, IPs and emails) |
| Lessons: failure isolation, boot without migration | 6 (`ingest` never throws), 7 (boot reasons), 9 (scheduler stops itself), 10 (503) |
| Lessons: no vacuous tests | Each red is named in Step 2. Scanners have self-tests. The benchmark asserts determinism and both bands. The CLI test runs simulator → ingestion end to end. |
| Lessons: no duplicated helpers | `fakeQueryDb` extended, `parseFlags`, `rngFor`, `requireSafetyAdminRead` and `percentiles` reused; one `requestJson` for the UI; one import scanner for both boundary tests |
| Lessons: interfaces verified against the code | Task 0 notes; the Interfaces blocks name existing exports with their paths |
| Lessons: PII in logs/outputs | `errorCode` only in logs; masking tests; CLI report has no seller ids |

**Placeholder scan.** Every code step has complete code or an exact edit with its anchor. Real-world numbers come from 13b.

**Type and name consistency:**
- `normalizeAuthEvent(raw, { accountField: 'sellerId' })` (Task 6) is used by `AtoIngestion.ingest` (Task 6) and the simulator test (Task 8), which checks every planned event against it.
- `scoreAuthEvent(...)` (Task 5) returns `{ value, band, critical, factors, weightsVersion, featuresVersion, bands, computedMs }`. It is stored as `auth_events.data.score` (Task 6) and read by `summarizeEvents` (Task 10), `eventView` (Task 10), `reportRun` (Task 9) and the UI (Tasks 11, 12).
- `AtoIngestion.status()` keys (Task 6) are merged into `/status.ingestion` (Task 10) and shown by `IngestionStatusCard` (Task 11).
- `startAtoServices` runtime `{ ingestion, streaming, ingestionStatus, scheduler, schedulerStatus }` (Tasks 7, 9) is read by `/status` through `getAtoRuntime` (Task 10).
- `planRun` output `{ events, labels, identities, ipReputation, … }` (Task 8) is consumed by `writeRun` (Task 9), `reportRun` (Task 9) and the integration test (13a).
- `RUN_TABLES` + `ip_reputation` (Task 9) cover all seven `ATO_TABLES` (Task 3). `countRunRows` keys match the integration assertion.
- Mask functions (Task 6) are used by `api.js` (Task 10). The UI expects masked strings (`email`, `phone`, `bank`) and `{ enabled, method }` for MFA (Tasks 11, 12).
