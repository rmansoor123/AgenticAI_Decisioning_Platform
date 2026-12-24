# Know Your Agent K1 — Identity & Credentials (Migration 030, `KYA_HASH_KEY`, Operator Registry with Deterministic KYB and Analyst Activation, Agents and Ed25519 Keys with Rotation / Revocation, RFC 9421-Shaped Signed Agent Ingress with Redis Replay Protection and Rate Limits, Principal Credentials and Principal-Signed Mandates with Concurrency-Safe Spend Reservation, Private Kafka Topics and the KYA Ingestion Monitor, Seeded Simulator with a Label Wall, Write-Once Cryptographic-Floor Evaluation, Overview / Operators + KYB Queue / Agents & Keys / Mandates Pages) — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** AI shopping agents of registered operators sign every request to a new gateway ingress `/api/kya/agent/*` with Ed25519 (Node `crypto`, RFC 9421-shaped `Signature-Input` / `Signature`, RFC 9530 `content-digest`); the platform verifies signature, key status at `created`, replay (Redis `SET NX PX`), operator standing and — for checkouts — the principal-signed mandate's scope with a concurrency-safe cumulative-spend reservation, and logs a deterministic trust result (`verified` / `unverified` / `invalid`) with reason codes in `kya_requests`. Operators apply with a root key, are checked by deterministic simulated KYB and stay `pending` until an analyst (admin token **and** per-reviewer token; two reviewers when KYB did not say `approve`) activates them. A seeded simulator plays operators (benign, sloppy, malicious), agents, keys (with rotation), principals and mandates through the real ingress, with the K1 attacks and the benign lookalikes; ground truth stays behind a label wall. The cryptographic floor is measured once on seeds 3011–3016 (write-once) and live. **K1 changes no policy, mode, containment or control, does not feed Payments, and spends $0.**

**Architecture:**
- `backend/agents/core/agent-identity/` (domain-neutral, pure; imports only Node built-ins, its own files, `account-security/{fields,stats,event-schema}.js` and `safety/governance/canonical-json.js`; never names buyers, sellers, merchants or the marketplace):
  - `ids.js` (hash-derived letter ids), `hashing.js` (keyed HMAC hashes, digit-free), `jwk.js` (strict Ed25519 public JWK + RFC 7638 thumbprint), `reason-codes.js` (the catalogue and `trustResultOf`).
  - `signature-base.js`, `structured-fields.js`, `signing.js`, `verify-request.js` (the RFC 9421-shaped subset), `key-status.js` (status at `created`, revocation immediate), `mandate.js` (canonical mandates and revocations, scope, pure cumulative-spend reservation).
- `backend/services/kya/` (the marketplace wiring): `constants.js`, `tables.js`, `hash-key.js`, `ids.js`, `keyed-lock.js`, `stores.js`, `events.js`, `kyb.js` + `config/{kyb-v1,synthetic-business-registry,synthetic-sanctions,synthetic-domain-ages,kya-ingress-v1}.json`, `registry.js`, `principals.js`, `mandates.js`, `nonce-store.js`, `rate-limit.js`, `verifier.js`, `ingress.js`, `services.js`, `monitor.js`, `boot.js`, `runtime.js`, `status-view.js`, `overview.js`, `views.js`, `api.js`, `analyst-api.js`.
- `backend/services/kya/simulator/`: `ids.js`, `keys.js`, `catalog.js`, `plan.js`, `seed-rules.js`, `ground-truth-store.js` (**the** KYA ground-truth module), `agent-client.js`, `runner.js`, `analyst-client.js`, `cleanup.js`, `cli.js`.
- `backend/evaluation/kya/`: `seeds.js`, `memory-nonce-store.js`, `replay.js`, `floor-eval.js`, `floor-eval-cli.js`, `live-floor.js`, `reports/`.
- Streaming: `backend/streaming/private-topics.js` gains `kya.requests` and `kya.registry` (private: created at connect, never bridged to the WebSocket bus).
- Migration 030 (`030-kya-identity`): `kya_operators`, `kya_agents`, `kya_keys`, `kya_principal_credentials`, `kya_mandates`, `kya_requests`, `kya_ground_truth`.
- Gateway: `startKyaServices` / `stopKyaServices`; ingress router at `/api/kya/agent` (raw 16 KiB body parser mounted before the global JSON parser, no CORS headers); analyst router and open/admin router at `/api/kya` (CORS like `/api/payments/risk`).
- Safety core touched additively: six `kya.*` audit types in `AUDIT_EVENT_TYPES` (the P2/P3 precedent). No policy is registered (registry stays 35).
- UI: sidebar **Trust & Safety** gains *KYA Overview* (`/kya`, open), *KYA Operators* (`/kya/operators`, admin + reviewer actions), *KYA Agents & Keys* (`/kya/agents`, admin + reviewer action), *KYA Mandates* (`/kya/mandates`, admin, masked principal).

**Tech Stack:** Node.js 24 ES modules, Node `crypto` (Ed25519, HMAC-SHA256, SHA-256; no new dependency), Express 4 (`backend/node_modules/express` 4.22.1, body-parser 1.20.4 — `express.raw`), PostgreSQL 16 via `db_ops` (database factory), KafkaJS through the streaming factory, ioredis through `shared/common/redis-client.js`, vitest 4, React 19 + Tailwind + lucide-react + react-router-dom 7. No LLM, no Python, no Docker change, no `npm install`.

**Spec:** `docs/superpowers/specs/2026-12-19-know-your-agent-design.md` (status "pending spec review" is treated as approved for K1: the user said "start KYA", ledger `.superpowers/sdd/2026-12-19-payments-4-intelligence/progress.md`, last lines). K1 scope:
- §1 success criteria: the cryptographic floor (0 accepted forged / wrong-key / revoked / expired / replayed / out-of-window requests; "a signature is never probably valid"), mandates (0 out-of-scope agent checkouts accepted, cumulative cap under concurrency), verification p95 < 10 ms; analyst-only operator suspension and platform key revocation.
- §2 row K1; §3 architecture (the K1 parts: core, ingress, verifier, nonce store, `kya_requests`, Kafka `kya.requests`, KYA ingestion — without the forwarding to `payments.checkout`, which is K2); §4 the K1 tables, identity-data rules, Kafka topics; §5 entirely except the per-checkout Payments result (K2); §8 the K1 actors and attacks (and §11's adversarial crypto cases); §10 Overview, Operators + KYB queue, Agents & Keys, Mandates; §11 unit, adversarial (crypto, mandate race / revoke-in-flight / currency, identity leaks), integration, seeds, rollout; §12 global constraints.
- Not in K1: `kya_verifications`, `kya_actions`, `KYA_PACK`, Payments features or forwarding, hijack detection, mandate-abuse attacks (K2); behaviour, reputation, farms, model (K3); disputes and liability (K4).

Prior plans whose structure is mirrored: `docs/superpowers/plans/2026-12-19-payments-4-intelligence.md` (header, Global Constraints, controller + plan-writer rulings, Task 0, the final 14a/14b split) and, for the content, `docs/superpowers/plans/2026-12-16-payments-1-checkout-signals.md` (new domain module: migration, core, keyed hashing, private Kafka topics, simulator with label wall, open/admin API, pages, cleanup by run) plus ATO-3 recovery (`services/ato/recovery-api.js:30`, admin token + per-reviewer token, second reviewer, audit entries). Lessons from `.superpowers/sdd/2026-12-19-payments-4-intelligence/{progress,amendments,final-review}.md` and CLAUDE.md "Payments — checkout identity & signals (P1)" (`CLAUDE.md:1606-1688`) and the P2–P4 / ATO Known limits. (The brief names `.superpowers/sdd/2026-12-16-payments-1-checkout-signals/progress.md`; that folder does not exist in this checkout — `ls .superpowers/sdd/` shows payments-2, -3, -4 only — so P1's lessons were taken from its plan and its CLAUDE.md section.)

**Coverage of the spec:**

| Spec item | Task |
|---|---|
| §4 K1 tables, `runId` + `simulated`, idempotent migration 030, `init-postgres` block, boot without it | 1, 9 |
| §4 identity data: private keys never stored/logged/sent; public keys and key ids admin-only; principal ids, scopes, counterparty lists, request logs never on open routes / Kafka / WS / logs; `KYA_HASH_KEY` | 2, 5, 7, 8, 9, 10, 12, 14a |
| §4 Kafka topics `kya.requests`, `kya.registry` (private) | 5, 9 |
| §5 RFC 9421-shaped signing, components and parameters, `Signature-Agent`, window 60 s / 5 s / 300 s, algorithm | 3, 8 |
| §5 replay (Redis, TTL = window, unavailable → `unverified`) | 3, 8 |
| §5 key lifecycle (register operator-authenticated, rotate with overlap, revoke by operator or analyst; status at `created`) | 3, 6, 8 |
| §5 mandate (canonical, principal-signed, scope, lock, revocation immediate) | 4, 7, 8 |
| §5 trust result and reason codes; ingress off by default, signature-only auth, rate limits, bounded body, codes only | 2, 8, 9 |
| §1 verification p95 < 10 ms | 3 (unit), 12 (offline), 14b (live) |
| Operators + KYB + analyst activation (R5, R6); analyst-only suspension and platform revocation | 6, 10 |
| §8 simulator (K1 actors, lookalikes, K1 attacks, label wall) | 11, 12 |
| §11 seeds; the floor measured on 3011–3016 (write-once); reserved seeds refused | 12, 14b |
| §10 Overview, Operators + KYB queue, Agents & Keys, Mandates | 10, 13 |
| §11 unit, adversarial, integration, rollout | every task, 14a, 14b |
| §12 global constraints | Global Constraints |

## Controller rulings (binding, from the brief)

- **R1 No policy, mode, containment or control change in K1.** K1 adds no policy (`KYA_PACK` is K2); the registry stays at 35 rows. Nobody calls `/mode`, `/rollback`, `PATCH`/`POST /policies`, `POST /auto-demotion/run`; never `npm run eval:safety`. Task 0 snapshots; 14b compares byte-identical.
- **R2 K1 does not feed Payments.** No `pay_checkouts.agent_request_ref`, no Payments features, no forwarding to `payments.checkout`, no `kya_verifications` / `kya_actions` (all K2). Payments behaviour is byte-identical: a test asserts that no KYA module imports Payments code and that no Payments module imports KYA code. Signed agent checkout requests in K1 are verified (signature, key status at `created`, replay, operator standing, mandate scope + reservation) and their verdict + reason codes are logged in `kya_requests` only.
- **R3 Cryptography:** Node `crypto` Ed25519 only, no new dependency (no `npm install`). RFC 9421-shaped `Signature-Input` / `Signature`, `content-digest` (RFC 9530 sha-256) for bodies, components and parameters as spec §5; window 60 s past / 5 s future, `expires` ≤ `created` + 300 s; algorithm confusion refused (only `ed25519`); unknown / duplicate parameters and header smuggling refused. Test vectors: an RFC vector only from a readable source, else fixed self-made vectors labelled `self-generated, not RFC-verified` (ruling 4).
- **R4 Replay & rate limits:** nonce hash in Redis with TTL = window (`SET NX PX`); Redis unavailable → `unverified` / `replay_check_unavailable`, never `verified`. Rate limits per key id and per IP hash: Redis-backed when available, in-memory fallback (documented). Ingress route off unless `KYA_INGRESS_ENABLED=true`; bounded body; codes-only responses; mounted with a route-scoped body limit and its own CORS rule (agents are servers: no browser origin).
- **R5 Key lifecycle & operator auth:** see ruling 10 (operator root key, pending until KYB + analyst; the operator then signs its own registry requests with the root key through the same verifier). Rotation has an overlap window; revocation is immediate; verification uses the key status at `created` and rejects keys outside validity. Analyst actions (activate, restrict, suspend, reinstate an operator; revoke a key on the platform's initiative) need the admin token AND `X-Safety-Reviewer-Token`, each writes one audit entry (new `kya.*` audit types, codes only). Nothing automatic.
- **R6 KYB:** deterministic, simulated, $0 (no LLM, no external call): legal-name present, country allowed, synthetic registry lookup, synthetic sanctions list, contact-domain age — reason codes only; results recommend, an analyst decides (ruling 12).
- **R7 Mandates:** canonical JSON (sorted keys, integer cents, ISO-8601 UTC), signed by the principal credential (simulated passkey = Ed25519 key held by the simulator); scope = per-purchase cap, cumulative cap, currency, counterparty list or categories, expiry; revocation immediate; each agent checkout reserves under a per-mandate lock (single gateway, documented, like P3's locks) with idempotency per request; a concurrency test proves the cumulative cap cannot be exceeded. Principal ids are hashed / masked everywhere except admin views (masked).
- **R8 Identity data (spec §4):** private keys never stored, logged or sent (simulated private keys exist only in simulator memory, derived from the seed); public keys and key ids admin-only; principal ids, mandate scopes, counterparty lists and request logs never on open routes, Kafka, the WebSocket or application logs. Hashes use `KYA_HASH_KEY` (64 hex, required, no fallback; missing → KYA OFF `hash_key_missing`; never printed). Kafka topics `kya.requests`, `kya.registry` are private.
- **R9 Migration 030** (one file for the seven K1 tables), idempotent, `init-postgres.sql` block, every table carries `runId` + `simulated`, the gateway boots without it (KYA OFF `migration_030_missing`, routes 503), cleanup by `runId` (kept runs survive). 031+ belong to K2–K4.
- **R10 Simulator** (`backend/services/kya/simulator/`): seeded, compressed clock, off by default, per `runId` (`KSIM-<seed>_<yyyymmddThhmm>`, digit-safe like PSIM). Actors: operators (benign, sloppy, malicious), agents, keys (incl. rotations), principals with credentials, mandates; benign shopping with lookalikes. K1 attacks only (+ spec §11 adversarial crypto cases). Label wall: ground truth only in `kya_ground_truth`; ids and vocabulary never encode labels. Live: REAL signed HTTP to the gateway ingress; replay: drives the real verifier offline.
- **R11 Seeds (K1):** the floor on 3011–3016 (write-once; an incomplete run writes nothing). Calibration 3101–3106 and held-out 3201+ are reserved for K2–K4 and refused by K1 tools. Kept live run seed 3030, WS-check seed 3031, integration default seed 3047; the integration suite refuses kept-run seeds.
- **R12 API & UI:** open `GET /api/kya/status` (whitelisted counts and codes) and `/api/kya/overview` (counts only, TTL cache); admin read token for operators / KYB queue, agents & keys, mandates (masked principal), request log (codes); analyst mutations as R5. UI per spec §10 (K1 pages only), dark Tailwind, lucide-react, React children only, existing token helpers, no new WebSocket event.
- **R13 Subagents** never run paid, Docker, migration, gateway, real-Kafka / Redis / Neo4j, integration or simulator-live commands; unit tests offline with stubs. Implementers strictly one at a time. ≤ 16 tasks. Kept runs `PSIM-1616_20261216T2231`, `PSIM-2626_20261217T0337`, `PSIM-3636_20261218T0139`, `PSIM-4646_20261220T2052` (Payments) and every ATO kept run (`SIM-1213-20261213T0522`, `SIM-1313-20261213T1937`, `SIM-1414-20261214T2247`, recovery case `CASE-ATO-5FA013BBE133`) survive every cleanup (KYA cleanup touches only `kya_*` rows of its own run).
- **R14 `KYA_HASH_KEY`:** Task 0 adds it only after the user approves (`openssl rand -hex 32`, appended without printing); every subagent task uses test-only keys; the plan works if 14b is reached before approval (14b then stops at that step and asks). *Status when this plan was written:* the P4 ledger's last line records "KYA_HASH_KEY added to .env (user approved 2026-12-21; openssl rand -hex 32, never printed; 1 line, 64 hex)"; Task 0 therefore only verifies it with `grep -qE`.
- **R15 Paid:** K1 is $0. No LLM anywhere in K1.
- All earlier Global Constraints hold (Payments spec §12 verbatim + KYA spec §12; below).

## Plan-writer rulings (spec ambiguities ruled; for the controller to accept or reject)

Each: **decision** — why — cost if wrong.

1. **Task layout (R13).** Task 0 (controller) + Tasks 1–13 + Task 14 (14a subagent / 14b controller) = 15 units. Order: migration (1); core primitives (2); core signatures (3, needs 2); core mandates (4, needs 2–3); wiring + stores + topics (5, needs 2); KYB + registry + audit types (6, needs 5); principals + mandate service (7, needs 4–6); replay store + rate limits + verifier + ingress (8, needs 3–7); composition + boot + monitor + gateway (9, needs 8); API (10, needs 9); simulator plan (11, needs 5); runner + cleanup + CLI + evaluation (12, needs 8, 10, 11); UI (13, needs 10); integration + docs (14a); live (14b). — Each task ends with a testable deliverable a reviewer can reject on its own. — Cost if wrong: re-slicing; no rework of code.

2. **Import boundaries (R2, spec §3/§12).** The core `agent-identity/` imports only Node built-ins, its own files, `account-security/{fields,stats,event-schema}.js` (the P1 precedent, `payment-risk/__tests__/import-boundary.test.js:9`) and `safety/governance/canonical-json.js` (the audit log's canonical JSON, `canonical-json.js:10`: equal to RFC 8785 for KYA's value domain). **KYA never imports `services/payments/**`, `agents/core/payment-risk/**` or `evaluation/payments/**`, and none of those imports KYA** (`services/kya/__tests__/domain-separation.test.js`). KYA may import ATO's exported domain-neutral helpers (`createSingleFlightCache` `services/ato/api.js:216`, `CODE_RE`/`TS_RE` `services/ato/constants.js:24-25`, `createRng` `services/ato/simulator/rng.js:7`, `compactTs` `services/ato/simulator/plan-builder.js:9`) — the Payments precedent (`services/payments/api.js:13`). Consequence: KYA carries its **own one copy** of four small helpers that exist in Payments — the keyed lock (`services/payments/disputes/ids.js:24-35`), the status whitelist (`services/payments/status-view.js:26-44`), the digit-free letter mapping (`payment-risk/hashing.js:23`) and a serial poll loop (`payment-risk/poll-loop.js`) — each defined once inside KYA. — R2 forbids the import in either direction; copying ~60 lines is cheaper than modifying frozen Payments code. — Cost if wrong: four small duplicates that can drift; a later, user-approved move to `shared/` removes them.

3. **The RFC 9421 subset is canonical-only and covers `signature-agent`.** One signature labelled `sig1`; components in a fixed order `("@method" "@target-uri" "signature-agent")` plus `"content-digest"` exactly when the request has a body; parameters exactly `created;expires;nonce;keyid;alg` in that order, all required, `alg="ed25519"`; nonce `^[A-Za-z0-9_-]{16,64}$`; `keyid` = the 43-character RFC 7638 thumbprint; `Content-Digest` `sha-256=:…:` only. Any deviation — a second dictionary member, an unknown, duplicate, missing or re-ordered parameter, another label, another component set, a non-canonical byte sequence — is refused with its own code. The `Signature-Agent` header (a quoted URL naming the operator's key directory, Web Bot Auth draft shape, `unverified`) is a covered component, and must equal the directory URL of the key's operator. Duplicated signed headers are detected on `req.rawHeaders` (Node joins duplicates with `", "` in `req.headers`; verified while writing with `node:http`). — Spec §5 lists `@method`, `@target-uri`, `content-digest`; covering `signature-agent` too prevents swapping the directory under a valid signature, and canonical-only parsing makes the signature base unambiguous (the simulator is the only client). — Cost if wrong: an RFC-conformant third-party signer that orders parameters differently would be refused (no such client exists in K1; documented as stricter than RFC 9421; not a conformance claim).

4. **Test vectors are self-generated.** No RFC 9421 or RFC 8037 text is readable in the repository or `node_modules` (`grep -rl` for "9421", "message signatures", and the RFC 8037 Ed25519 example key returned nothing; checked while writing). So `agent-identity/__tests__/fixtures/signature-vectors.json` is produced with Node `crypto` from label-derived keys (seed = `sha256("kya-test-vector:v1:" + label)`, PKCS#8) and carries `"provenance": "self-generated, not RFC-verified"`. Ed25519 is deterministic, so the test reproduces the base, every header and the signature byte for byte (the values in Task 3 were computed and checked with the code of Tasks 2–3 while writing). — R3 forbids reconstructing an RFC vector from memory. — Cost if wrong: none to correctness; the vectors prove signer/verifier agreement and stability, not RFC conformance (said in the fixture, CLAUDE.md and the report).

5. **`@target-uri` comes from configuration, never from `Host`.** The verifier signs/verifies `${origin}${req.originalUrl}` with `origin = KYA_INGRESS_ORIGIN` (default `http://localhost:${PORT||3001}`, validated `^https?://host(:port)?$`); `originalUrl` must start with `/api/kya/agent/`, be ≤ 512 characters and contain no `#`. — A Host header is attacker-controlled (smuggling, absolute-form request targets). — Cost if wrong: a deployment behind a proxy must set `KYA_INGRESS_ORIGIN` (documented in `.env.example`).

6. **Key status.** `validFrom ≤ created < validTo` (created has whole-second precision, so `validFrom` is compared at second granularity: a key registered at `12:00:00.400` signs a request created at `12:00:00`); a `rotated` key verifies only while `created < overlapUntil`; a `revoked` key is refused for every request verified after the revocation, whatever `created` says (a stolen key can backdate `created` inside the 60 s window); a `pending` root key (operator not yet activated) is `key_not_active` (unverified). — Spec §5 "status at created" plus "revocation is immediate". — Cost if wrong: an agent whose clock lags must wait up to 60 s after registering a key before signing with a lagging `created` (`key_not_yet_valid`): documented.

7. **Trust result and reason codes** (`agent-identity/reason-codes.js`): three disjoint catalogues — `INVALID_CODES` (structure, smuggling, window, signature, key status, replay, mandate and principal-statement failures), `UNVERIFIED_CODES` (`signature_missing`, `unknown_key`, `key_not_active`, `agent_not_active`, `operator_not_active`, `operator_suspended`, `operator_restricted_route`, `replay_check_unavailable`, `dependency_unavailable`), `INFO_CODES` (outcomes such as `reservation_ok`, `mandate_created`, `operator_restricted`). `trustResultOf(codes)`: any invalid → `invalid`; else any unverified → `unverified`; else `verified`; an unknown code throws (no silent pass). Response-only codes that never reach `kya_requests`: `ingress_disabled`, `kya_unavailable`, `route_unknown`, `body_too_large`, `body_unreadable`, `rate_limited`. An unregistered agent is `unverified` (spec §5: "unknown agent"), never `verified`. — Spec §5 trust result. — Cost if wrong: a code re-classed later changes stored verdicts only going forward (codes are stored, so history can be re-derived).

8. **Replay.** The nonce is claimed only after the signature verified (a forged request cannot burn another key's nonce), under `kya:nonce:v1:<knc_ keyed hash of "<keyid>:<nonce>">` with `SET NX PX 70000` (60 s past + 5 s future + 1 s because the window is judged in whole seconds + 4 s margin for the store's latency and clock: always longer than a request carrying it can be accepted), 50 ms timeout. `seen` → `invalid replay`; Redis not configured / not ready / error / timeout → `unverified replay_check_unavailable`. Principal revocation statements use the same store with `principal:<credentialId>:<nonce>` (`statement_replay`). — Spec §5 / R4. — Cost if wrong: with Redis down every signed request is `unverified` (fail-closed by design; logged once at boot and counted on `/status`).

9. **Rate limits** (`config/kya-ingress-v1.json`): fixed 10 s windows, 120 requests per key id hash (`kkh_`), 1,200 per IP hash (`kip_`), Redis `INCR` + `PEXPIRE` (keys `kya:rl:v1:<kind>:<hash>:<bucket>`), in-memory fallback of ≤ 10,000 buckets per process when Redis is absent or failing. The IP limit applies before any parsing, the key limit after the nonce was claimed as new (amended 2026-12-23: charged earlier, anyone knowing a key id, or resending one captured request, could lock its owner out). A rate-limited request is answered `429 { verdict: 'unverified', codes: ['rate_limited'] }`, counted, **not logged** (flood bound). The simulator's busiest agent sends ≤ ~40 requests per 10 s at the default speed, and every simulated request shares the loopback IP — hence the IP limit. — R4. — Cost if wrong: thresholds are a priori; the live run reports `rateLimited` (expected 0).

10. **Operator authentication (R5).** `POST /api/kya/agent/operators/apply` is **proof of possession**: the body carries the operator's root public JWK, the request is signed by that key and `keyid` must equal its thumbprint (`keyid_mismatch` otherwise). The operator is created `pending` with KYB stored and its root key `pending`; registry calls signed by a pending root key are `unverified key_not_active`. After analyst activation the root key is `active` (2 years) and the operator signs its own registry requests with it through the same verifier: register an agent (`POST /operators/:operatorId/agents`, idempotent per `agentRef`), register an agent key (`POST /operators/:operatorId/agents/:agentId/keys`, ≤ 365 d validity), rotate (`POST /operators/:operatorId/keys/:keyRef/rotate`, new key active, old key `rotated` with `overlapUntil = now + overlapSec`, 0–86,400 s), revoke (`POST /operators/:operatorId/keys/:keyRef/revoke`, immediate). Role separation: a root key never signs agent requests and an agent key never signs registry requests (`key_role_mismatch`). A `restricted` operator keeps its agents working (info code `operator_restricted`) but cannot register agents or keys (`operator_restricted_route`); `suspended` stops everything (`operator_suspended`). Paths carry `keyRef` (`KKY-…`, hash of the thumbprint), never the key id (key ids are admin-only and paths reach request logs). Root-key rotation is out of K1 scope (documented). — R5 controller preference. — Cost if wrong: root-key rotation needs an analyst re-onboarding in K1.

11. **Analyst actions** (`analyst-api.js`, `registry.js`): `POST /api/kya/operators/:operatorId/{activate,restrict,suspend,reinstate}` and `POST /api/kya/keys/:keyRef/revoke`, body exactly `{ reasonCode }` (`ANALYST_REASONS`), admin token (`requireSafetyAdmin`, `admin-auth.js:13`) AND per-reviewer token (`requireReviewer`, `reviewer-auth.js:9`), the ATO-3 / P3 pattern (`recovery-api.js:30`, `disputes/api.js:51`). Transitions: activate `pending → active`; restrict `active → restricted`; suspend `pending|active|restricted → suspended`; reinstate `restricted|suspended → active`. **Two-person rule:** activation when KYB did not recommend `approve`, and reinstatement from `suspended`, need a second, different reviewer within 24 h (the first call records `pendingApproval` and answers `pendingSecondReview: true`; the same reviewer again → `409 second_reviewer_required`). Each call runs under a per-operator lock and writes **exactly one** audit entry through `notifyAudit` (`notify.js:6`) with codes only: `kya.operator_approval_recorded`, `kya.operator_activated`, `kya.operator_restricted`, `kya.operator_suspended`, `kya.operator_reinstated`, `kya.key_revoked` (added to `AUDIT_EVENT_TYPES`, `audit-log.js:19-31`, the P2/P3 precedent). A refusal writes nothing. — R5. — Cost if wrong: two-person rule thresholds are a choice; changing them is a one-line predicate.

12. **KYB (R6)** (`kyb.js`; data `config/kyb-v1.json`, `synthetic-business-registry.json`, `synthetic-sanctions.json`, `synthetic-domain-ages.json`, each `"synthetic": true`, refused otherwise): codes `legal_name_missing`, `country_not_allowed` (allowed CA, DE, FR, GB, IE, NL, US), `sanctions_hit` (normalised name or contact domain on the synthetic list), `registry_not_found`, `registry_dissolved`, `registry_country_mismatch`, `registry_name_mismatch`, `domain_age_unknown`, `domain_too_young` (< 90 days). `decline` when any of `country_not_allowed`, `registry_dissolved`, `sanctions_hit`; else `review` when any other code; else `approve`. The legal name is compared in memory and stored only as a keyed hash (`kln_`); registry number and domain likewise (`krg_`, `kdm_`). Every company, number and domain is invented (`.test` TLD). — R6. — Cost if wrong: domain ages are relative to "now", so two invented "young" domains become old after ~90 days (the offline evaluation pins its anchor `2026-12-21T12:00:00.000Z`; documented).

13. **Principal channel.** Principal credentials are enrolled by the platform's own account system — in K1 only in process (simulator CLI, tests, the integration suite), **no route**: the raw principal id becomes `principalHash` (`kpr_`, `KYA_HASH_KEY`) and `principalMask` (`BYR-…WXYZ`) and is never stored. A mandate is a principal-signed document `{ v: 1, credentialId, agentId, currency, perPurchaseCapCents, cumulativeCapCents, counterparties?, categories?, issuedAt, expiresAt, nonce }` (integers in cents ≤ 10,000,000, per-purchase ≤ cumulative, sorted unique scope lists ≤ 50, ISO-8601 UTC milliseconds, lifetime ≤ 90 d, at least one of counterparties / categories, currency in EUR/GBP/USD, categories from the KYA vocabulary), signed over `"kya-mandate-v1\n" + canonicalJson(doc)`; the agent presents it (`POST /api/kya/agent/mandates`, agent-signed); `mandateId = KMD-` + letters of `sha256(canonicalJson(doc))` (idempotent). Revocation is a principal-signed statement `{ v, mandateId, credentialId, revokedAt, nonce }` over `"kya-mandate-revocation-v1\n" + …` posted to `POST /api/kya/agent/mandates/:mandateId/revoke` (no agent signature: the principal's signature is the authentication; window 60 s / 5 s on `revokedAt`; nonce replay). Mandate edits = a new mandate plus a revocation. — Spec §4/§5/R7. — Cost if wrong: an enrolment route (with the account system's authentication) is a K2+ addition.

14. **Reservation semantics.** `checkout` body exactly `{ mandateId, checkoutRef, amountCents, currency, counterparty, category }`; reservation id `KRS-` + letters of `sha256(mandateId:checkoutRef)`: the same `checkoutRef` with the same amount, counterparty and category is `reservation_existing` (no second spend), with any of the three different `idempotency_conflict` (amended 2026-12-23: comparing the amount alone let one reservation cover purchases from several counterparties). Scope checks (status, expiry at verification time, agent, currency, per-purchase cap, and every scope list the mandate carries: with both a counterparty and a category list a purchase must match both, amended 2026-12-23) and the cumulative cap run under the per-mandate lock (`keyed-lock.js`, in process, single gateway) together with revocation; ≤ 500 reservations per mandate (`reservations_full`). **K1 never releases a reservation** (no checkout outcome until K2/K4). The concurrency proof is at the service level on a slow memory db (guaranteed interleaving) with a lock-free control that overspends (the test can fail), plus 50 parallel HTTP checkouts end to end. — R7. — Cost if wrong: a second gateway instance would need a database-level reservation (documented known limit).

15. **What is stored where.** `kya_requests` row: `requestId, ts, route, verdict, codes, keyId, keyRef, nonceHash, created, expires, components, operatorId, agentId, mandateId, reservationId, ref, httpStatus, verifyMs, totalMs, runId, simulated` — no body, no principal, no IP, no nonce. Operators: hashes + country + KYB codes. Keys: public JWK `{kty,crv,x}` only (any `d` refused at the JWK parser and stripped by the store). Mandates: masked principal, principal hash, scope, canonical document and signature (K4 evidence; admin only). Every store writes a fixed field list (`stores.js` `STORE_FIELDS`). Kafka and logs: ids and codes only (ruling 16). Admin views: masked principal, `keyRef`, counts of counterparties; the public JWKs only on the admin key directory. Ids: `KOP-`, `KAG-`, `KKY-`, `KPC-`, `KMD-`, `KRQ-`, `KRS-`, `KEV-`, `KGT-` + 16 letters A–P (hash-derived or random; never a digit run, never a label). — R8. — Cost if wrong: a field added later must be added to the whitelist and its test on purpose.

16. **Kafka (spec §2 K1 "Kafka ingestion").** `kya.requests` and `kya.registry` join `PRIVATE_TOPICS` (`private-topics.js:12`; pinned by `streaming/__tests__/private-topics.test.js:26`): both engines create them and never bridge them. The verifier publishes one request event per logged request (`REQUEST_EVENT_KEYS`: ids, route, verdict, codes, amount and currency — never a key id, nonce, principal, scope or counterparty); the registry and mandate services publish lifecycle events (`REGISTRY_EVENT_KEYS`). Publishing is fire-and-forget (a failure never fails a request; counted). **KYA ingestion in K1 = `KyaStreamMonitor`** (group `kya-ingestion`): it consumes both topics, writes nothing, checks each request event against its `kya_requests` row (`matched` / `unmatched`) and both payloads against their whitelists (`rejectedBy`). K2 extends this consumer to forward verified checkouts to `payments.checkout`; K1 never does (R2). — The spec's K1 row names Kafka ingestion while R2 forbids forwarding; a consistency monitor is the honest K1 consumer. — Cost if wrong: one small consumer the controller can drop (`KYA_STREAM_MONITOR=false`).

17. **Migration 030 and boot.** One file `030-kya-identity.js` + `.pg.sql` (+ `init-postgres.sql` block, `migrations/index.js` entry, `database.js` id map) with indexes on every looked-up field (`status`, `operatorId`, `agentId`, `keyRef`, `principalHash`, `credentialId`, `ts`, `verdict + ts`, `agentId + ts`, `runId`). `startKyaServices` never throws: `KYA_HASH_KEY` missing / malformed → `hash_key_missing` / `hash_key_invalid` before any I/O; a missing 030 table → `migration_030_missing` (other errors `db_probe_failed:<code>`); a bad origin or config → `config_invalid:<code>`; then the verifier (Redis nonce store and rate limiter), the ingress (`disabled_by_env` unless `KYA_INGRESS_ENABLED=true`), the publisher (`kafka_unavailable` → events skipped and counted) and the monitor (`KYA_STREAM_MONITOR=false` → off). The ingress answers `404 ingress_disabled` when off and `503 <reason>` when KYA is off; `/api/kya/status` always answers. Payments, ATO and the safety runtime are untouched by KYA boot. — R9. — Cost if wrong: none (boot isolation is test-pinned).

18. **Ingress transport.** `kyaRawBodyParsers()` = `express.raw({ type: () => true, limit: '16kb' })` + a codes-only error handler (`413 body_too_large`, `400 body_unreadable`), mounted by `body-limits.js` at `/api/kya/agent` **before** the global JSON parser (body-parser skips an already-parsed body; verified while writing with Express 4.22.1: a 20 KB body answers 413 codes-only; `GET` gives `req.body = {}`). CORS: `/api/kya/agent/**` gets `{ origin: false }` (no CORS headers: agents are servers; verified while writing with the `cors` package), `/api/kya/**` gets the configured UI origins like `/api/payments/risk` (`safety-cors.js:9-17`). Status codes: verified 200, unverified 403, invalid 401, rate limited 429; bodies `{ verdict, codes, requestId?, ref? }` only; the `ref` is the created or touched entity id (`KOP-`, `KAG-`, `KKY-`, `KMD-`), never a key id. The ingress is never on the WebSocket bus. — R4. — Cost if wrong: none.

19. **Simulator.** World per seed (`createRng`): 13 clean, 4 review and 4 decline applications in `catalog.js` match the synthetic KYB files; per seed 5 benign + 1 malicious-but-clean (passes KYB, activated, shops in scope: K1 cannot tell) + 2 sloppy (KYB `review`, activated by two reviewers) + 2 malicious-declined (KYB `decline`, never activated: their registrations answer `unverified`, their later requests use unregistered keys); ordinals after a seeded shuffle across roles; 2 agents per operator; 24 principals with 1–2 mandates each (60 % by categories, 40 % by counterparty list; USD or EUR). Lookalikes on every seed: a high-volume agent (every 8 simulated s), gift purchases, mandate edits (new mandate + principal revocation), clock skew inside the window (+3/+4 s always; −30/−50 s only when the key is ≥ 65 real seconds old, ruling 6), the old key inside the rotation overlap, a spare key used before its operator revokes it, a short-lived key used before it expires. K1 attacks, two each: `forged_signature`, `wrong_key`, `impersonation` (attacker key with a known key id), `keyid_swap` (always onto a different key: a swap onto the same key would be benign — found as a degenerate case while writing), `revoked_key`, `expired_key`, `rotated_out_key`, `replay` (+2 s and +30 s), `clock_skew` (−120 s, +30 s), `unregistered_agent`, `alg_confusion` (HMAC-SHA512 keyed with the public key, announced as `hmac-sha512`), `component_mismatch` (body signed without `content-digest`), `header_smuggling` (two `Signature-Input` lines, sent with `node:http`), `oversize_body` (20 KB → 413). Benign shopping stays inside every cumulative cap (mandate abuse is K2). Compressed clock: `step.atMs` is simulated time; live `real = start + atMs / speed` (default speed 10: 20 simulated minutes in 2 real minutes) and every signature's `created` is real time; offline replay uses a virtual clock shared with the verifier. Keys are derived in memory from `sha256("kya-sim:v1:<runId>:<label>")` and never leave the simulator. The simulated analyst reads KYB through the admin API and activates through the analyst API with two reviewer tokens (never `decline`). Labels (`class` attack | benign | malicious_operator, `kind`) are written to `kya_ground_truth` only after the last request, with the request ids the gateway returned. — R10. — Cost if wrong: attack templates are the simulator's own (disclosed in the report).

20. **Evaluation.** `npm run kya:evaluate-floor` (free, offline): seeds 3011–3016 at the fixed anchor, 20 simulated minutes, through `evaluation/kya/replay.js` (the real ingress, admin and analyst routers on loopback HTTP; memory db, memory nonce store, memory rate limiter, test-only key, stub reviewer store). Metrics: per attack sent / verified / unverified / invalid / refused / expected-class met / codes; benign sent / verified by lookalike and refusal codes; malicious-operator requests apart; `floorHeld` (0 accepted attacks), `allExpected`, `benignVerifiedRate`, verify latency p50/p95. Write-once `reports/kya-floor-3011-3016.json` (`flag: 'wx'`, refused if it exists, before any work); any other allowed seed runs without writing; `write: true` with other seeds is refused; an incomplete run (missing / skipped outcome, transport error) throws `floor_eval_incomplete` and writes nothing; seeds 3101–3106 and 3201–3999 are refused (`seed_reserved_for_k2_k4`) by the evaluation, the simulator CLI (`seed-rules.js`, pinned equal) and the integration suite. Live: `npm run kya:floor-live -- --run-id KSIM-…` scores a live run from its labels and request rows (prints only). **Disclosure:** while writing, the plan-writer ran this plan's code in a scratch copy outside the repository on smoke seeds 9311–9313 and once on 3001–3006 (nothing committed); 3004 exposed the degenerate `keyid_swap` (ruling 19), which was fixed in the plan; all six then held the floor with every benign request verified. 3011–3016 are not a held-out set (K1 tunes nothing), so they remain the floor seeds. — R11. — Cost if wrong: the controller may move the floor to fresh seeds (e.g. 3011–3016) with one constant change. **Controller ruling (2026-12-23):** because of that disclosure the floor seeds are the fresh 3011–3016, never run while writing.

21. **Cleanup by run.** `npm run kya:simulate -- --cleanup <runId>` deletes the run's rows from all seven tables exhaustively (`queryAllByRun`), refuses a run carrying a non-simulated row (`not_simulated`) and fails loudly if a row survives (`cleanup_stuck`). A request row inherits the run of its key's entity; rows with no entity (unknown keys, `apply`) take the `x-kya-sim-run` header when it matches `^KSIM-\d{1,4}_\d{8}T\d{4}$` (the header is on every simulated request, benign and attack alike, so it labels nothing). Not deleted (documented): audit entries (append-only by design), Redis nonce / rate keys (TTL ≤ 70 s / 20 s, keyed hashes only), Kafka events (retention). — R9/R13. — Cost if wrong: an attacker could tag its own unknown-key requests as a simulator run and have them cleaned with it; K1 has no real traffic.

22. **API and Overview (R12).** Open: `GET /api/kya/status` (whitelisted components: core, ingress, verifier counts and code counts, latency, replay store, rate limits, publisher, monitor; the hash key id withheld) and `GET /api/kya/overview?hours=` (snap up to 1/6/24/168/720; counts by status of operators, agents, keys, credentials, mandates; KYB queue counts; requests by verdict, route and top 12 codes; verify p50/p95; 20 s single-flight cache; ≤ 20,000 request rows, `truncated`). Admin read: `/operators[?status]`, `/kyb-queue`, `/operators/:operatorId` (operator, agents, keys), `/operators/:operatorId/key-directory` (JWKs, Web Bot Auth draft shape, `verification: 'unverified'`), `/agents[?operatorId]` (with keys: `keyRef`, role, status, validity), `/mandates[?status&agentId]` (masked principal, scope summary with counterparty count, spent, reservation count), `/requests[?hours&verdict]` (codes). Strict query validation (400 with a fixed message), KYA OFF → 503 with its reason (`migrationRequired` for 030). No WebSocket event. — R12. — Cost if wrong: none.

23. **UI.** Four pages under Trust & Safety, requests through `kyaRequest` (`requestJson`, `govApi.js:27`), the admin token only via `adminToken.js`, the reviewer token via `loadReviewerToken` / `reviewerHeaders` (`adminToken.js:16-20`) in KYA's own `KyaReviewerBar` (the Payments one names disputes), `maskToken` from `atoFormat.js`. React children only, no `dangerouslySetInnerHTML`, no page `p-6`, no new WS event. — R12. — Cost if wrong: none.

24. **Env.** `.env` is touched only by Task 0 (R14). `.env.example` documents `KYA_HASH_KEY=` (required, 64 hex), `KYA_INGRESS_ENABLED=false`, `KYA_INGRESS_ORIGIN=` (default `http://localhost:${PORT}`), `KYA_STREAM_MONITOR=true`. 14b starts the gateway with `KYA_INGRESS_ENABLED=true` **on the command line** (the default stays off). — R4/R14. — Cost if wrong: none.

25. **Snapshot rule (14b).** Policies (35 rows), modes, capability manifests and controls byte-identical with Task 0 (TS-ATO `metrics.production` may move: scheduled demoter, P3/P4 precedent). Whole-table counts of `pay_*`, `financial_ledger`, `risk_events`, `cases`, `auth_events`, `ato_actions`, `ato_campaigns`, `sellers`, `safety_verdicts` unchanged by K1; `kya_*` grow by exactly the kept run 3030's rows; `safety_audit_log` grows only by the listed entries (two `reviewer.added` if 14b creates reviewers, the live run's `kya.*` entries, the analyst spot checks). Redis: `kya:*` keys expire (≤ 70 s); Neo4j untouched.

26. **No risk event, no WS event, no policy.** K1 writes no `risk_events` row, publishes nothing on the WebSocket bus and registers no policy (spec §9's `risk_events` domain `kya` kinds are K2+).

27. **Latency (spec §1: verification p95 < 10 ms).** `verifyMs` = from the IP rate check to the verdict (signature, key lookup, nonce, standing and — for checkouts — the mandate check and reservation), excluding the log write and the publish (`totalMs` stores both). Measured by a core benchmark (Task 3: parse + verify of 2,000 requests, p95 < 10 ms with CI margin), offline per request (Task 12 smoke: p95 < 10 ms), and live on Postgres + Redis (14b, recorded honestly whatever it is).

## Global Constraints

Copied verbatim from the Payments spec §12 (every task's requirements include them):

- Production stack only (Postgres via the database factory, awaited `db_ops`; Kafka; Redis); never SQLite, in-memory or `USE_LLM=false`; respect `.env`.
- Real LLM calls; paid runs controller-only with hard caps; subagents never run paid, Docker, migration, gateway, real-model, real-Kafka or integration commands.
- No policy, containment or control mode changes by any task or the controller; no `/mode`, `/rollback`, `PATCH`/`POST /policies`, `POST /auto-demotion/run`; never `npm run eval:safety`.
- `backend/agents/core/payment-risk/` never imports `services/`, `evaluation/` or the gateway, and never names buyers, sellers or the marketplace; `agents/core/safety/` never imports `services/` or `evaluation/`. ATO code is not modified.
- Secrets and tokens never printed; `.env` checked with `grep -q` only; `PAYMENTS_HASH_KEY` required with no fallback.
- ES modules; node and the gateway run from the repo root.
- No Docker changes beyond the 16 running services without asking.
- Ground truth never visible to detection code (label wall).
- Implementers run strictly one at a time; never `git add -f` under `.superpowers/`.
- Commits end with `Co-Authored-By: Claude Opus 5.6 <noreply@anthropic.com>`; merges and pushes only on the user's explicit choice.

Copied verbatim from the KYA spec §12: "All Payments §12 constraints apply verbatim, plus: `agents/core/agent-identity/` never imports `services/`, `evaluation/` or the gateway and never names buyers, sellers, merchants or the marketplace; no private key is persisted, logged or sent; signatures are verified with Node `crypto` only (no new crypto dependency); `KYA_HASH_KEY` required with no fallback; Payments behaviour for non-agent checkouts unchanged; ATO code and `payment-risk-agent.js` unmodified."

K1-specific:
- **Code and database:** database access only through the factory (`getDbOps`, passed as `getDb`); every `db_ops` call awaited; new code never imports `database.js` (its only edit is the id map). `db_ops.query` WHERE clauses use only the shapes the memory double supports (`memory-query-db.js:8-18`); limited queries bound `ts`, or read exhaustively (`queryAllWhere` / `queryAllByRun`, `fields.js:33-46`). F5: shared values defined once — reason codes, window and components (core), id prefixes and statuses (`services/kya/constants.js`), tables (`tables.js`), topics (`private-topics.js`), seeds (`evaluation/kya/seeds.js`, restated once in `simulator/seed-rules.js` and pinned equal by a test).
- **Boundaries:** ruling 2 (core imports; KYA ↔ Payments zero imports both ways; ATO helpers imported, never modified). Production code never imports `evaluation/**` or the simulator (label wall; `memory-query-db-guard.test.js` gains `evaluation/kya`). Not modified: anything under `services/payments/`, `agents/core/payment-risk/`, `evaluation/payments/`, `services/ato/`, `agents/core/account-security/`, `evaluation/ato/`, `agents/specialized/payment-risk-agent.js` (Task 14a checks `git diff --stat` of these paths is empty).
- **Identity data (R8):** no private key is stored, logged, published or returned; a JWK with `d` is refused; public keys and key ids only on admin routes (key directory; key ids also in `kya_requests` rows, admin-only); principal ids hashed + masked at enrolment, never stored raw; no principal id or hash, mandate scope, counterparty list, request log row, nonce, IP, key id or JWK on an open route, Kafka, the WebSocket bus or a log line. Logs carry ids of operators / agents / requests and codes only.
- **Policies and controls (R1):** none registered or changed; the six `kya.*` audit types are the only safety-core change.
- **Simulated data:** every `kya_*` row carries `runId` (or null for offline replays and real traffic) + `simulated`; cleanup refuses a non-simulated row of the run.
- **Docker:** no task stops, pauses, restarts or adds a Docker service. The controller asks the user to stop / start the gateway when the auto-mode classifier refuses it (P4 14b precedent, ledger "Step 1").
- **Secrets:** never print `.env` values, `KYA_HASH_KEY`, `SAFETY_ADMIN_TOKEN` or reviewer tokens (`grep -q` only; reviewer tokens are read from 0600 files and sent as headers only). The hash key never appears in an error, a status body or a log.
- **Committed numbers:** no epoch-millisecond literals in new files (ISO strings; the RFC 9421 `created` / `expires` parameters are epoch **seconds** by definition and appear in the vectors); floats in committed reports rounded (rates 4 decimals).
- **UI:** dark Tailwind, `lucide-react`, `kyaRequest` → `requestJson`, admin and reviewer tokens only via `adminToken.js`, React children only, page wrappers add no `p-6`, no new WebSocket event.
- **Tests:** unit tests offline (memory db `fakeQueryDb`, `MemoryNonceStore`, fake Redis objects, in-process Express on `127.0.0.1:0` with `node:http` clients, `vi.mock` for singletons); integration tests (`*.integration.js`) on the production stack with the gateway **stopped** (KYA's own guard, Task 14a): Postgres with 030, Kafka, Redis; no SQLite, no in-memory platform fallback, no `USE_LLM=false`.
- **Lint (added 2026-12-23):** `npx eslint .` stays at 0 errors (CI enforces it): no unused variables, imports or caught errors (`catch {`), no empty blocks without a comment, no component defined during render, no synchronous `setState` in an effect (use `src/hooks/useResetOnChange.js`). Where the plan's code breaks this, fix it minimally and say so in the report.
- **Workflow:** branch `feature/kya-1` (created by the controller from `feature/payments-4` after P4 completes); implementers commit their own task, never push, run strictly one at a time, never `git add -f` under `.superpowers/`, and run the **full** unit command before reporting.
- **Subagent commands:** the unit commands, `npx vite build`, `npm run kya:evaluate-floor -- --seeds 9311` (smoke; never without `--seeds`, never 3011–3016, never a reserved seed), `node backend/services/kya/simulator/cli.js --help` / `--seed 9311 --dry-run`. Never `kya:simulate` without `--dry-run`/`--help`, `kya:floor-live`, migrations, the gateway, Docker, Redis, Kafka or the integration suite.
- **Test commands:**
  - Unit: `npx vitest run backend/agents/core/agent-identity backend/services/kya backend/evaluation/kya backend/streaming/__tests__ backend/gateway/__tests__ backend/evaluation/shared/__tests__ backend/agents/core/safety/__tests__/audit-log.test.js backend/services/payments/__tests__/label-wall.test.js backend/services/payments/__tests__/topic-privacy.test.js backend/services/payments/__tests__/wiring.test.js backend/services/ato/__tests__/label-wall.test.js backend/services/ato/__tests__/topic-privacy.test.js backend/agents/core/account-security/__tests__/import-boundary.test.js backend/agents/core/payment-risk/__tests__/import-boundary.test.js`
  - Full suite (before every report): `npx vitest run` — compare with the Task 0 baseline, report only NEW failures.
  - UI: `npx vite build`
  - Integration (controller only): `npm run test:integration:kya`

## Model tiers and who runs what

| Task | Implementer | Why |
|---|---|---|
| 0 | controller | snapshots, `.env` checks, service probes, branch |
| 1 Migration 030, tables, id map | sonnet | DDL |
| 2 Core primitives (ids, keyed hashes, JWK, reason codes, boundary) | **opus** | identity formats, boundary |
| 3 Core signatures (RFC 9421 subset, vectors, window, key status) | **opus** | cryptographic floor |
| 4 Core mandates (canonical, signatures, scope, reservation) | **opus** | money-shaped invariants |
| 5 Topics, constants, hash key, ids, lock, stores, events | sonnet | wiring, whitelists |
| 6 KYB, registry, analyst transitions, audit types | **opus** | analyst-only safety |
| 7 Principals, mandate service, concurrency | **opus** | concurrency, identity |
| 8 Replay store, rate limits, verifier, ingress | **opus** | the floor end to end |
| 9 Composition, boot, monitor, gateway wiring | **opus** | failure isolation |
| 10 API (open, admin, analyst), overview, views | **opus** | privacy of routes |
| 11 Simulator plan, ground truth, label wall | **opus** | label leakage |
| 12 Runner, cleanup, CLI, replay, floor evaluation | **opus** | measurement honesty |
| 13 UI | sonnet | pages |
| 14a Integration test + docs | **opus** | invariants on the real stack |
| 14b Live verification | **controller only** | migration, gateway, Redis, Kafka, live runs, integration |

## File Structure

```
backend/shared/common/migrations/030-kya-identity.js, 030-kya-identity.pg.sql                          # CREATE (Task 1)
backend/shared/common/migrations/index.js, init-postgres.sql, database.js                              # MODIFY (Task 1)
backend/services/kya/tables.js, __tests__/migration-030.test.js                                       # CREATE (Task 1)
backend/agents/core/agent-identity/ids.js, hashing.js, jwk.js, reason-codes.js                        # CREATE (Task 2)
backend/agents/core/agent-identity/__tests__/helpers.js, primitives.test.js, import-boundary.test.js   # CREATE (Task 2)
backend/agents/core/agent-identity/signature-base.js, structured-fields.js, signing.js, verify-request.js, key-status.js   # CREATE (Task 3)
backend/agents/core/agent-identity/__tests__/fixtures/signature-vectors.json, signature.test.js, verify-benchmark.test.js   # CREATE (Task 3)
backend/agents/core/agent-identity/mandate.js, __tests__/mandate.test.js                              # CREATE (Task 4)
backend/streaming/private-topics.js, __tests__/private-topics.test.js                                 # MODIFY (Task 5)
backend/services/kya/constants.js, hash-key.js, ids.js, keyed-lock.js, stores.js, events.js           # CREATE (Task 5)
backend/services/kya/__tests__/wiring.test.js, stores.test.js, domain-separation.test.js              # CREATE (Task 5)
backend/services/kya/kyb.js, registry.js, config/{kyb-v1,synthetic-business-registry,synthetic-sanctions,synthetic-domain-ages}.json   # CREATE (Task 6)
backend/agents/core/safety/governance/audit-log.js, __tests__/audit-log.test.js                       # MODIFY (Task 6)
backend/services/kya/__tests__/registry.test.js                                                       # CREATE (Task 6)
backend/services/kya/principals.js, mandates.js, __tests__/mandate-service.test.js                    # CREATE (Task 7)
backend/services/kya/nonce-store.js, rate-limit.js, verifier.js, ingress.js                           # CREATE (Task 8)
backend/evaluation/kya/memory-nonce-store.js                                                          # CREATE (Task 8)
backend/evaluation/shared/__tests__/memory-query-db-guard.test.js                                     # MODIFY (Task 8): evaluation/kya is evaluation-only
backend/services/kya/__tests__/helpers/kya-world.js, replay-store.test.js, verifier.test.js, mandates-http.test.js   # CREATE (Task 8)
backend/services/kya/config/kya-ingress-v1.json, services.js, monitor.js, boot.js, runtime.js, status-view.js        # CREATE (Task 9)
backend/gateway/body-limits.js, safety-cors.js, server.js, __tests__/body-limits.test.js, __tests__/safety-cors.test.js   # MODIFY (Task 9; server.js again in Task 10)
backend/services/kya/__tests__/boot.test.js, monitor.test.js                                          # CREATE (Task 9)
.env.example                                                                                          # MODIFY (Task 9)
backend/services/kya/overview.js, views.js, api.js, analyst-api.js, __tests__/api.test.js             # CREATE (Task 10)
backend/services/kya/simulator/ids.js, keys.js, catalog.js, plan.js, seed-rules.js, ground-truth-store.js   # CREATE (Task 11)
backend/services/kya/__tests__/simulator-plan.test.js, label-wall.test.js                             # CREATE (Task 11)
backend/services/kya/simulator/agent-client.js, runner.js, analyst-client.js, cleanup.js, cli.js      # CREATE (Task 12)
backend/evaluation/kya/seeds.js, replay.js, floor-eval.js, floor-eval-cli.js, live-floor.js           # CREATE (Task 12)
backend/services/kya/__tests__/simulator-leakage.test.js, cleanup.test.js, simulator-cli.test.js      # CREATE (Task 12)
backend/evaluation/kya/__tests__/floor-eval.test.js                                                   # CREATE (Task 12)
package.json                                                                                          # MODIFY (Tasks 12, 14a)
src/components/kya/kyaApi.js, kyaFormat.js, KyaReviewerBar.jsx, KyaStatusCard.jsx, AnalystActionForm.jsx   # CREATE (Task 13)
src/pages/kya/KyaOverview.jsx, KyaOperators.jsx, KyaAgents.jsx, KyaMandates.jsx                      # CREATE (Task 13)
src/App.jsx, src/components/Layout.jsx                                                                # MODIFY (Task 13)
backend/services/kya/__tests__/ui-kya-format.test.js                                                  # CREATE (Task 13)
backend/services/kya/__tests__/helpers/gateway-guard.js, kya-1.integration.js                         # CREATE (Task 14a)
CLAUDE.md                                                                                             # MODIFY (Tasks 14a, 14b)
```

## One-time setup (Task 0, controller)

Verified while writing, read-only on `feature/payments-4` @ `9892f16` (working tree clean; no DB, Kafka, Redis or network call; `.env` not read):
- **Repository:** migrations end at 029 (`migrations/index.js:34` import, `:65` entry; the 029 block ends `init-postgres.sql:836`); the id map ends `pay_campaigns: 'campaign_id'` (`database.js:261`). No `kya_*` table, `services/kya/`, `agents/core/agent-identity/`, `evaluation/kya/`, `src/pages/kya/` or `kya.` topic exists (`grep -ril kya backend src --include=*.js --include=*.jsx`: nothing).
- **Streaming:** `PRIVATE_TOPICS` = auth + three payments topics (`private-topics.js:12`), pinned exactly at `streaming/__tests__/private-topics.test.js:26`; the Kafka engine creates them at connect (`kafka-stream-engine.js:54,115-122`), never bridges them (`:188` produce, consumer bridge in the `eachMessage` handler); consumer groups `${groupId}-${topic dots→dashes}`; `poll(consumerId, n)` drains the wrapper buffer.
- **Safety core:** `AUDIT_EVENT_TYPES` (`audit-log.js:19-31`; P2/P3 added `payments.*` there; pinned with `arrayContaining` at `audit-log.test.js:44,258`), `sanitizeAuditEvent` drops summary keys matching `/…|auth|…|credential|…|key$/i` (`:34`) — so KYA summaries use `reasonCode`, `from`, `to`, `role`; `notifyAudit` (`notify.js:6`); `ReviewerStore.resolve` (`reviewer-store.js`), `REVIEWER_ID_RE` (`:10`); `requireReviewer` (`reviewer-auth.js:9`); `requireSafetyAdmin` / `requireSafetyAdminRead` (`admin-auth.js:13,32`); `governanceFor(rt).reviewers` (`trust-safety/governance/services.js:10`); `getSafetyRuntime()?.audit` (the P3 pattern, `payments/disputes/boot.js:22`).
- **Gateway:** CORS at `server.js:461` (`safety-cors.js:9-17`), `mountJsonParsers(app)` at `:463` (`body-limits.js:16-20`), router mounts near `:958-965`, boots `startAtoServices` `:1234` and `startPaymentsServices` `:1241`, `SIGTERM` handler `:1523` (stops at `:1532-1533`); `getStreamingBackend`, `getStreamingBackendType` imported at `:537`.
- **Express in the gateway is 4.22.1** (`backend/node_modules/express`; the root `node_modules` holds 5.2.1 for the UI tooling): `express.raw` with a function `type` and `limit`, body-parser 1.20.4 skips a parsed body (`lib/types/raw.js:56`). Verified while writing: duplicate `signature-input` lines reach `req.rawHeaders` twice and `req.headers` joined; a 20 KB raw body answers the error handler's 413; `cors({ origin: false })` sends no `Access-Control-Allow-Origin`.
- **Redis:** `getRedisClient()` returns null unless `CACHE_BACKEND=redis` (`redis-client.js:19-27`), `isRedisAvailable()` (`:75`); ioredis `set(k, v, 'PX', ms, 'NX')` → `'OK' | null`; `multi().incr().pexpire().exec()` → `[[err, value], …]`.
- **Reused helpers (not modified):** `fields.js` (`isIsoTs` `:12`, `rowData` `:16`, `queryAllByRun` `:33`, `queryAllWhere` `:39`, `errorCode` `:50`), `stats.js:3` (`percentiles`), `event-schema.js:12` (`RUN_ID_RE`), `canonical-json.js:10`, `createSingleFlightCache` (`services/ato/api.js:216`), `CODE_RE` / `TS_RE` (`services/ato/constants.js:24-25`), `createRng` (`rng.js:7`), `compactTs` (`plan-builder.js:9`), `parseFlags` (`cli-args.js:7`), `snapshotSafety` / `countTables` (`services/ato/__tests__/helpers/stack.js:20,31`), `fakeQueryDb` (`evaluation/shared/memory-query-db.js`), import scanner (`account-security/__tests__/helpers/import-scan.js`).
- **UI:** Trust & Safety children end with *Payments Benchmark* (`Layout.jsx:155`); routes end `/payments/benchmark` (`App.jsx:244`, import `:22`); `requestJson` (`govApi.js:27`), `hasAdminToken` (`govApi.js:12`), `loadReviewerToken` / `saveReviewerToken` / `reviewerHeaders` (`adminToken.js:16-20`), `maskToken` (`atoFormat.js:113`).
- **Ledger facts:** `KYA_HASH_KEY` was appended to `.env` after the user's approval on 2026-12-21 (P4 ledger, last line). P4 14b is paused at Steps 11/13 with the gateway running as pid 74320; the controller cannot stop the gateway or restart Docker under the auto-mode classifier (the user did it in P4 14b Steps 1 and 5).

```bash
cd /Users/ranakhan/ClaudeCodeTest/fraud-detection-dashboard
git status --short && git branch --show-current && git log --oneline -1     # clean; P4 finished on feature/payments-4
git checkout -b feature/kya-1                                                # controller: from feature/payments-4, once P4 is complete
SCRATCH=<controller scratchpad dir>
PSQL="docker exec fraud-detection-dashboard-postgres-1 psql -U fraud_user -d fraud_detection -At"
# 0) KYA_HASH_KEY (R14): verify only; never print. If absent: ask the user, then (after approval)
#    printf 'KYA_HASH_KEY=%s\n' "$(openssl rand -hex 32)" >> .env
grep -qE '^KYA_HASH_KEY=[0-9a-fA-F]{64}\s*$' .env && echo 'KYA_HASH_KEY present (64 hex)' || echo 'KYA_HASH_KEY absent or malformed: ask the user (R14)'
for p in '^DB_BACKEND=postgres' '^STREAMING_BACKEND=kafka' '^CACHE_BACKEND=redis' '^REDIS_URL=.' '^SAFETY_ADMIN_TOKEN=.'; do grep -qE "$p" .env && echo "ok $p" || echo "MISSING $p"; done
grep -qE '^KYA_INGRESS_ENABLED=' .env && echo 'KYA_INGRESS_ENABLED in .env (respect it)' || echo 'no KYA_INGRESS_ENABLED line (default off; 14b sets it on the command line)'
# 1) Snapshots (compared in 14b)
$PSQL -c "select policy_id, data::text from safety_policies order by 1" > "$SCRATCH/kya1-policies-before.txt"     # expect 35 rows
$PSQL -c "select policy_id, data->>'mode' from safety_policies order by 1" > "$SCRATCH/kya1-modes-before.txt"
$PSQL -c "select agent_id, data::text from capability_manifests order by 1" > "$SCRATCH/kya1-containment-before.txt"
$PSQL -c "select data from safety_controls where control_id='global'" > "$SCRATCH/kya1-controls-before.txt"
$PSQL -c "select coalesce(max((data->>'seq')::bigint),0) from safety_audit_log" > "$SCRATCH/kya1-audit-before.txt"
$PSQL -c "select data->>'type', count(*) from safety_audit_log group by 1 order by 1" > "$SCRATCH/kya1-audit-types-before.txt"
for t in sellers payments transactions cases seller_risk_profiles risk_events auth_events ato_actions ato_campaigns safety_verdicts safety_reviewers pay_checkouts pay_scores pay_cards pay_ground_truth pay_actions pay_holds pay_disputes pay_dispute_evidence pay_losses pay_campaigns financial_ledger; do
  $PSQL -c "select '$t', count(*) from $t"
done > "$SCRATCH/kya1-rowcounts-before.txt"
for r in PSIM-1616_20261216T2231 PSIM-2626_20261217T0337 PSIM-3636_20261218T0139 PSIM-4646_20261220T2052; do $PSQL -c "select '$r', count(*) from pay_checkouts where data->>'runId'='$r'"; done > "$SCRATCH/kya1-kept-payments.txt"
for r in SIM-1213-20261213T0522 SIM-1313-20261213T1937 SIM-1414-20261214T2247; do $PSQL -c "select '$r', count(*) from auth_events where data->>'runId'='$r'"; done > "$SCRATCH/kya1-kept-ato.txt"
$PSQL -c "select to_regclass('public.kya_operators')" > "$SCRATCH/kya1-tables-before.txt"                          # expect empty
docker exec fraud-detection-dashboard-redis-1 redis-cli dbsize > "$SCRATCH/kya1-redis-dbsize-before.txt"
docker exec fraud-detection-dashboard-redis-1 redis-cli --scan --pattern 'kya:*' | wc -l                          # 0 expected
KAFKA=$(docker ps --format '{{.Names}}' | grep -i kafka | head -1)
docker exec "$KAFKA" bash -lc 'kafka-topics --bootstrap-server localhost:9092 --list 2>/dev/null || /opt/kafka/bin/kafka-topics.sh --bootstrap-server localhost:9092 --list' | grep -c '^kya\.'   # 0 expected
# 2) Baselines (14a reports only NEW failures)
npx vitest run 2>&1 | tail -6 > "$SCRATCH/kya1-vitest-baseline.txt"
git rev-parse HEAD   # BASE for the ledger
```

Expected: 35 policy rows, kill switch off; no `kya_*` table; 0 `kya:*` Redis keys; 0 `kya.*` topics; the four Payments kept runs and three ATO kept runs present (non-zero counts); vitest baseline recorded (P4 end: 25 failed files / 6 failed tests / 8 errors bare run, P4 ledger Task 13 line). Create the ledger `.superpowers/sdd/2026-12-21-kya-1-identity-credentials/progress.md`. No `.env` change in Task 0 unless `KYA_HASH_KEY` is absent and the user approves (R14).

---

### Task 1: Migration 030 (the seven K1 tables), the id map, the init block and table-specific missing-table detection

**Implementer:** sonnet.

**Files:**
- Create: `backend/shared/common/migrations/030-kya-identity.js`, `backend/shared/common/migrations/030-kya-identity.pg.sql`
- Modify: `backend/shared/common/migrations/index.js` (import after `:34`, entry after `:65`), `backend/shared/common/init-postgres.sql` (append after `:836`), `backend/shared/common/database.js` (id map after `:261`)
- Create: `backend/services/kya/tables.js`
- Test: `backend/services/kya/__tests__/migration-030.test.js` (create)

**Interfaces:**
- Consumes: nothing new (the 029 shapes, `migrations/029-payments-intelligence.js`, are the template).
- Produces: `TABLES`, `INDEXES` (`030-kya-identity.js`); `KYA_TABLES` (`{ kya_operators: 'operator_id', kya_agents: 'agent_id', kya_keys: 'key_id', kya_principal_credentials: 'credential_id', kya_mandates: 'mandate_id', kya_requests: 'request_id', kya_ground_truth: 'label_id' }`) and `isMissingKyaTable(err) → boolean` (`services/kya/tables.js`).

- [ ] **Step 1: Write the failing test** — `backend/services/kya/__tests__/migration-030.test.js`:

```js
// backend/services/kya/__tests__/migration-030.test.js — plan K1 Task 1 (R9): idempotent DDL mirrored in init-postgres.sql,
// registered after 029, id map, SQLite twin, table-specific missing-table detection.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import migration, { TABLES, INDEXES } from '../../../shared/common/migrations/030-kya-identity.js';
import { KYA_TABLES, isMissingKyaTable } from '../tables.js';

const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const missing = (t) => Object.assign(new Error(`relation "${t}" does not exist`), { code: '42P01' });

describe('migration 030', () => {
  it('the Postgres file and the init-postgres block hold the same idempotent DDL for all seven tables and every index', () => {
    const pg = read('../../../shared/common/migrations/030-kya-identity.pg.sql');
    const init = read('../../../shared/common/init-postgres.sql');
    for (const [t, pk] of Object.entries(TABLES)) {
      const create = `CREATE TABLE IF NOT EXISTS ${t} (\n    ${pk} TEXT PRIMARY KEY,\n    data JSONB NOT NULL DEFAULT '{}',`;
      expect(pg).toContain(create); expect(init).toContain(create);
    }
    for (const [t, s, fs] of INDEXES) {
      const idx = `CREATE INDEX IF NOT EXISTS idx_${t}_${s} ON ${t} (${fs.map(f => `(data->>'${f}')`).join(', ')});`;
      expect(pg, idx).toContain(idx); expect(init, idx).toContain(idx);
    }
    expect(pg).not.toMatch(/\b(DROP|ALTER|DELETE|TRUNCATE)\b/i);
    expect(INDEXES.filter(([, s]) => s === 'run').map(([t]) => t).sort()).toEqual(Object.keys(TABLES).sort());   // cleanup by runId is indexed everywhere
  });
  it('is registered after 029 and the id map knows every table', () => {
    const idx = read('../../../shared/common/migrations/index.js');
    expect(idx).toMatch(/import kyaIdentity from '\.\/030-kya-identity\.js'/);
    expect(idx).toMatch(/\{ version: '029', name: 'payments-intelligence', migration: paymentsIntelligence \},\n\s+\{ version: '030', name: 'kya-identity', migration: kyaIdentity \}/);
    const db = read('../../../shared/common/database.js');
    for (const [t, pk] of Object.entries(TABLES)) expect(db).toContain(`${t}: '${pk}'`);
    expect(KYA_TABLES).toEqual(TABLES);
  });
  it('the SQLite twin creates and drops every table and index', () => {
    const run = [];
    migration.up({ exec: (s) => run.push(s) });
    migration.down({ exec: (s) => run.push(s) });
    const text = run.join('\n');
    for (const t of Object.keys(TABLES)) { expect(text).toContain(`CREATE TABLE IF NOT EXISTS ${t}`); expect(text).toContain(`DROP TABLE IF EXISTS ${t}`); }
    expect(run.filter(s => s.startsWith('CREATE INDEX')).length).toBe(INDEXES.length);
  });
  it('missing-table detection names only kya_ tables', () => {
    for (const t of Object.keys(TABLES)) expect(isMissingKyaTable(missing(t)), t).toBe(true);
    expect(isMissingKyaTable(Object.assign(new Error(''), { code: '42P01' }))).toBe(true);
    expect(isMissingKyaTable(new Error('no such table: kya_mandates'))).toBe(true);
    expect(isMissingKyaTable(missing('pay_checkouts'))).toBe(false);
    expect(isMissingKyaTable(Object.assign(new Error('column x does not exist'), { code: '42703' }))).toBe(false);
    expect(isMissingKyaTable(new Error('connection refused'))).toBe(false);
  });
});
```

- [ ] **Step 2: Run it to make sure it fails** — `npx vitest run backend/services/kya/__tests__/migration-030.test.js` → FAIL (`Cannot find module …/030-kya-identity.js`).

- [ ] **Step 3: Write the migration twins.** `backend/shared/common/migrations/030-kya-identity.js`:

```js
/**
 * 030 — Know Your Agent K1 (plan K1 R9, ruling 17): kya_operators, kya_agents, kya_keys, kya_principal_credentials,
 * kya_mandates, kya_requests, kya_ground_truth. Idempotent. Without it the gateway boots: KYA reports migration_030_missing,
 * the ingress and the data routes answer 503. The Postgres twin is 030-kya-identity.pg.sql (also in init-postgres.sql).
 * 031+ belong to K2-K4.
 */
export const TABLES = {
  kya_operators: 'operator_id', kya_agents: 'agent_id', kya_keys: 'key_id', kya_principal_credentials: 'credential_id',
  kya_mandates: 'mandate_id', kya_requests: 'request_id', kya_ground_truth: 'label_id'
};
/** [table, index suffix, fields] — one definition for both twins' index names. */
export const INDEXES = [
  ['kya_operators', 'status', ['status']], ['kya_operators', 'run', ['runId']],
  ['kya_agents', 'operator', ['operatorId']], ['kya_agents', 'status', ['status']], ['kya_agents', 'run', ['runId']],
  ['kya_keys', 'ref', ['keyRef']], ['kya_keys', 'operator', ['operatorId']], ['kya_keys', 'agent', ['agentId']], ['kya_keys', 'status', ['status']], ['kya_keys', 'run', ['runId']],
  ['kya_principal_credentials', 'principal', ['principalHash']], ['kya_principal_credentials', 'status', ['status']], ['kya_principal_credentials', 'run', ['runId']],
  ['kya_mandates', 'agent', ['agentId']], ['kya_mandates', 'credential', ['credentialId']], ['kya_mandates', 'status', ['status']], ['kya_mandates', 'run', ['runId']],
  ['kya_requests', 'ts', ['ts']], ['kya_requests', 'verdict_ts', ['verdict', 'ts']], ['kya_requests', 'agent_ts', ['agentId', 'ts']], ['kya_requests', 'run', ['runId']],
  ['kya_ground_truth', 'run', ['runId']]
];
const j = (f) => `json_extract(data, '$.${f}')`;
const SQLITE_INDEXES = INDEXES.map(([t, s, fs]) => `CREATE INDEX IF NOT EXISTS idx_${t}_${s} ON ${t} (${fs.map(j).join(', ')})`);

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

`backend/shared/common/migrations/030-kya-identity.pg.sql` (exactly; generated from `INDEXES` while writing, so the test and the file agree):

```sql
-- 030 (Postgres): Know Your Agent K1 (plan K1 R9, ruling 17) — operators (keyed hashes + country + KYB codes), agents, keys
-- (public JWK only), principal credentials (hash + mask), principal-signed mandates, the signed-request log (codes, no bodies)
-- and simulator ground truth. Idempotent (PG >= 14). Every row carries runId and simulated. Apply with:
--   docker exec -i fraud-detection-dashboard-postgres-1 psql -U fraud_user -d fraud_detection < backend/shared/common/migrations/030-kya-identity.pg.sql
CREATE TABLE IF NOT EXISTS kya_operators (
    operator_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_kya_operators_status ON kya_operators ((data->>'status'));
CREATE INDEX IF NOT EXISTS idx_kya_operators_run ON kya_operators ((data->>'runId'));
CREATE TABLE IF NOT EXISTS kya_agents (
    agent_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_kya_agents_operator ON kya_agents ((data->>'operatorId'));
CREATE INDEX IF NOT EXISTS idx_kya_agents_status ON kya_agents ((data->>'status'));
CREATE INDEX IF NOT EXISTS idx_kya_agents_run ON kya_agents ((data->>'runId'));
CREATE TABLE IF NOT EXISTS kya_keys (
    key_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_kya_keys_ref ON kya_keys ((data->>'keyRef'));
CREATE INDEX IF NOT EXISTS idx_kya_keys_operator ON kya_keys ((data->>'operatorId'));
CREATE INDEX IF NOT EXISTS idx_kya_keys_agent ON kya_keys ((data->>'agentId'));
CREATE INDEX IF NOT EXISTS idx_kya_keys_status ON kya_keys ((data->>'status'));
CREATE INDEX IF NOT EXISTS idx_kya_keys_run ON kya_keys ((data->>'runId'));
CREATE TABLE IF NOT EXISTS kya_principal_credentials (
    credential_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_kya_principal_credentials_principal ON kya_principal_credentials ((data->>'principalHash'));
CREATE INDEX IF NOT EXISTS idx_kya_principal_credentials_status ON kya_principal_credentials ((data->>'status'));
CREATE INDEX IF NOT EXISTS idx_kya_principal_credentials_run ON kya_principal_credentials ((data->>'runId'));
CREATE TABLE IF NOT EXISTS kya_mandates (
    mandate_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_kya_mandates_agent ON kya_mandates ((data->>'agentId'));
CREATE INDEX IF NOT EXISTS idx_kya_mandates_credential ON kya_mandates ((data->>'credentialId'));
CREATE INDEX IF NOT EXISTS idx_kya_mandates_status ON kya_mandates ((data->>'status'));
CREATE INDEX IF NOT EXISTS idx_kya_mandates_run ON kya_mandates ((data->>'runId'));
CREATE TABLE IF NOT EXISTS kya_requests (
    request_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_kya_requests_ts ON kya_requests ((data->>'ts'));
CREATE INDEX IF NOT EXISTS idx_kya_requests_verdict_ts ON kya_requests ((data->>'verdict'), (data->>'ts'));
CREATE INDEX IF NOT EXISTS idx_kya_requests_agent_ts ON kya_requests ((data->>'agentId'), (data->>'ts'));
CREATE INDEX IF NOT EXISTS idx_kya_requests_run ON kya_requests ((data->>'runId'));
CREATE TABLE IF NOT EXISTS kya_ground_truth (
    label_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_kya_ground_truth_run ON kya_ground_truth ((data->>'runId'));
```

- [ ] **Step 4: Register and mirror.**
  - `migrations/index.js`: after `import paymentsIntelligence from './029-payments-intelligence.js';` (`:34`) add `import kyaIdentity from './030-kya-identity.js';`; after the 029 entry (`:65`) add `,\n  { version: '030', name: 'kya-identity', migration: kyaIdentity }` (the 029 line gains its trailing comma).
  - `init-postgres.sql`: append, after the last line (`:836`), a blank line, `-- Know Your Agent K1 (migration 030): operators, agents, keys, principal credentials, mandates, the signed-request log, ground truth` and every `CREATE TABLE` / `CREATE INDEX` statement of the `.pg.sql` file (not its four header comment lines).
  - `database.js` id map: after `pay_campaigns: 'campaign_id'` (`:261`, which gains a comma) add the seven entries `kya_operators: 'operator_id', kya_agents: 'agent_id', kya_keys: 'key_id', kya_principal_credentials: 'credential_id', kya_mandates: 'mandate_id', kya_requests: 'request_id', kya_ground_truth: 'label_id'` (one per line, the file's style).

- [ ] **Step 5: `backend/services/kya/tables.js`:**

```js
// backend/services/kya/tables.js — migration 030 tables (plan K1 R9, ruling 17). Boot never fails without them: KYA reports
// migration_030_missing, the ingress and the data routes answer 503 migrationRequired, /status still answers.
export const KYA_TABLES = Object.freeze({
  kya_operators: 'operator_id', kya_agents: 'agent_id', kya_keys: 'key_id', kya_principal_credentials: 'credential_id',
  kya_mandates: 'mandate_id', kya_requests: 'request_id', kya_ground_truth: 'label_id'
});
const ALT = Object.keys(KYA_TABLES).join('|');
const NAMES = new RegExp(`\\b(${ALT})\\b`);
const SQLITE_MISSING = new RegExp(`no such table:\\s*(${ALT})\\b`, 'i');

/** Postgres 42P01 naming a kya_ table (a message-less 42P01 counts), or SQLite "no such table: kya_x". Anything else is
 *  false, so callers fail loudly instead of answering 503 migrationRequired. Same rules as the payments helper. */
export function isMissingKyaTable(err) {
  const msg = String(err?.message || '');
  if (err?.code === '42P01') return !msg || NAMES.test(msg);
  return SQLITE_MISSING.test(msg);
}
```

- [ ] **Step 6: Run the test to verify it passes** — `npx vitest run backend/services/kya/__tests__/migration-030.test.js` → PASS (4 tests); then `npx vitest run backend/services/payments/__tests__/migration-029.test.js` → PASS (unchanged).

- [ ] **Step 7: Commit**

```bash
git add backend/shared/common/migrations/030-kya-identity.js backend/shared/common/migrations/030-kya-identity.pg.sql backend/shared/common/migrations/index.js backend/shared/common/init-postgres.sql backend/shared/common/database.js backend/services/kya/tables.js backend/services/kya/__tests__/migration-030.test.js
git commit -m "feat(kya): migration 030 — the seven K1 tables, id map, init block, missing-table detection

Co-Authored-By: Claude Opus 5.6 <noreply@anthropic.com>"
```

---

### Task 2: Core primitives — hash-derived ids, keyed hashes, strict Ed25519 JWK + RFC 7638 thumbprint, the reason-code catalogue and the trust result, the import boundary and vocabulary test

**Implementer:** opus.

**Files:**
- Create: `backend/agents/core/agent-identity/ids.js`, `hashing.js`, `jwk.js`, `reason-codes.js`
- Test (create): `backend/agents/core/agent-identity/__tests__/helpers.js`, `primitives.test.js`, `import-boundary.test.js`

**Interfaces:**
- Consumes: Node `crypto`; `import-scan.js` (`BACKEND`, `listSourceFiles`, `findImports`, `resolveImport`; `account-security/__tests__/helpers/import-scan.js`).
- Produces:
  - `ids.js`: `PREFIX_RE`, `LETTER_ID_BODY = '[A-P]{16}'`, `toUpperLetters(hex)`, `letterIdFor(prefix, material) → 'PFX-' + 16 letters`, `randomLetterId(prefix, rand?)`, `letterIdRe(prefix) → RegExp`.
  - `hashing.js`: `HASH_SECRET_RE`, `HASH_KINDS` (`principal: 'kpr_'`, `legal_name: 'kln_'`, `registry: 'krg_'`, `domain: 'kdm_'`, `nonce: 'knc_'`, `ip: 'kip_'`, `key: 'kkh_'`), `HASH_BODY_RE_SOURCE`, `KEYED_HASH_RE`, `createKeyedHasher(secretHex) → { keyId (8 hex), hash(kind, value) → string | null }` (HMAC-SHA256 of `kya:v1:<kind>:<value>`).
  - `jwk.js`: `KEY_ID_RE` (43 base64url), `JwkError` (`code`), `normalizePublicJwk(jwk) → { kty: 'OKP', crv: 'Ed25519', x }` (throws `jwk_invalid` / `jwk_private_material`), `jwkThumbprint(jwk) → 43-char string`, `publicKeyObjectOf(jwk) → KeyObject`, `publicJwkOf(keyObject) → JWK`.
  - `reason-codes.js`: `TRUST_RESULTS`, `REASON_CODE_RE`, `INVALID_CODES`, `UNVERIFIED_CODES`, `INFO_CODES`, `classOf(code) → 'invalid' | 'unverified' | 'info' | null`, `isKnownCode`, `trustResultOf(codes) → 'verified' | 'unverified' | 'invalid'` (throws on an unknown code), `normalizeCodes(codes) → sorted unique`.
  - Test helper `__tests__/helpers.js`: `testKey(label) → { privateKey, publicJwk, keyid }` (seed `sha256("kya-test-vector:v1:" + label)`), `rawOf(headers)`, `joinedOf(headers)` — used by Tasks 3, 4, 7, 8.

- [ ] **Step 1: Write the failing tests.** `__tests__/helpers.js`:

```js
// backend/agents/core/agent-identity/__tests__/helpers.js — test keys derived from a fixed label (never a real key).
import { createHash, createPrivateKey } from 'crypto';
import { publicJwkOf, jwkThumbprint } from '../jwk.js';

const PKCS8_ED25519_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');
/** seed = sha256("kya-test-vector:v1:" + label); the same rule as fixtures/signature-vectors.json states. */
export function testKey(label) {
  const privateKey = createPrivateKey({ key: Buffer.concat([PKCS8_ED25519_PREFIX, createHash('sha256').update(`kya-test-vector:v1:${label}`).digest()]), format: 'der', type: 'pkcs8' });
  const publicJwk = publicJwkOf(privateKey);
  return { privateKey, publicJwk, keyid: jwkThumbprint(publicJwk) };
}
/** Node-style raw header list from a header object (a value array becomes repeated lines, like node:http sends it). */
export const rawOf = (headers) => Object.entries(headers).flatMap(([k, v]) => (Array.isArray(v) ? v.flatMap(x => [k, x]) : [k, v]));
/** Node's req.headers for the same list: duplicates joined with ", ". */
export const joinedOf = (headers) => Object.fromEntries(Object.entries(headers).map(([k, v]) => [k, Array.isArray(v) ? v.join(', ') : v]));
```

`__tests__/primitives.test.js`:

```js
// plan K1 Task 2: ids, keyed hashes, JWK + thumbprint, the reason-code catalogue and the trust result.
import { describe, it, expect } from 'vitest';
import { letterIdFor, randomLetterId, letterIdRe, toUpperLetters } from '../ids.js';
import { createKeyedHasher, KEYED_HASH_RE, HASH_KINDS } from '../hashing.js';
import { normalizePublicJwk, jwkThumbprint, publicJwkOf, KEY_ID_RE } from '../jwk.js';
import { trustResultOf, classOf, INVALID_CODES, UNVERIFIED_CODES, INFO_CODES, REASON_CODE_RE, normalizeCodes } from '../reason-codes.js';
import { testKey } from './helpers.js';

describe('ids', () => {
  it('deterministic, digit-free, prefix-checked', () => {
    const a = letterIdFor('KOP-', 'operator:x');
    expect(a).toBe(letterIdFor('KOP-', 'operator:x'));
    expect(a).not.toBe(letterIdFor('KOP-', 'operator:y'));
    expect(letterIdRe('KOP-').test(a)).toBe(true);
    expect(/\d/.test(a.slice(4))).toBe(false);
    expect(letterIdRe('KRQ-').test(randomLetterId('KRQ-'))).toBe(true);
    expect(toUpperLetters('0f9a')).toBe('APJK');
    expect(() => letterIdFor('kop-', 'x')).toThrow(/id_prefix_invalid/);
  });
});

describe('keyed hashes', () => {
  const h = createKeyedHasher('ab'.repeat(32));
  it('one prefix per kind, digit-free body, null for empty, secret required (no fallback)', () => {
    for (const kind of Object.keys(HASH_KINDS)) expect(KEYED_HASH_RE.test(h.hash(kind, 'v'))).toBe(true);
    expect(h.hash('principal', 'BYR-ABCDEFGHIJ')).toMatch(/^kpr_[a-p]{32}$/);
    expect(h.hash('principal', '')).toBeNull();
    expect(h.hash('nonce', 'x')).not.toBe(createKeyedHasher('cd'.repeat(32)).hash('nonce', 'x'));
    expect(h.hash('ip', 'x')).not.toBe(h.hash('nonce', 'x'));
    expect(h.keyId).toMatch(/^[0-9a-f]{8}$/);
    expect(() => createKeyedHasher('')).toThrow(/hash_key_invalid/);
    expect(() => createKeyedHasher('ab'.repeat(31))).toThrow(/hash_key_invalid/);
    expect(() => h.hash('email', 'x')).toThrow(/hash_kind_unknown/);
  });
});

describe('Ed25519 JWK', () => {
  it('thumbprint (RFC 7638 member order) of the label-derived test key (self-generated values) and the 43-char grammar', () => {
    const k = testKey('agent-key-1');
    expect(k.publicJwk).toEqual({ kty: 'OKP', crv: 'Ed25519', x: 'SKri8UbzVYF9OaCaf7Iwl_Yt8a6yoYQg7NsunmUUIpo' });
    expect(jwkThumbprint(k.publicJwk)).toBe('H3kMH6EYvuvcQEMc6EjqWoWSjP87GzGLT4HkK2nF-1Q');
    expect(KEY_ID_RE.test(k.keyid)).toBe(true);
    expect(publicJwkOf(k.privateKey)).toEqual(k.publicJwk);   // a private KeyObject never leaks `d`
  });
  it('refuses private material, other key types, extra members and bad lengths', () => {
    const j = testKey('agent-key-1').publicJwk;
    expect(() => normalizePublicJwk({ ...j, d: 'AAAA' })).toThrow(/jwk_private_material/);
    expect(() => normalizePublicJwk({ ...j, kty: 'EC' })).toThrow(/jwk_invalid/);
    expect(() => normalizePublicJwk({ ...j, crv: 'X25519' })).toThrow(/jwk_invalid/);
    expect(() => normalizePublicJwk({ ...j, kid: 'x' })).toThrow(/jwk_invalid/);
    expect(() => normalizePublicJwk({ ...j, x: j.x.slice(0, 42) })).toThrow(/jwk_invalid/);
    expect(() => normalizePublicJwk(null)).toThrow(/jwk_invalid/);
  });
});

describe('trust result', () => {
  it('invalid beats unverified beats verified; info codes never degrade', () => {
    expect(trustResultOf([])).toBe('verified');
    expect(trustResultOf(['reservation_ok', 'operator_restricted'])).toBe('verified');
    expect(trustResultOf(['unknown_key'])).toBe('unverified');
    expect(trustResultOf(['replay_check_unavailable', 'operator_pending'])).toBe('unverified');
    expect(trustResultOf(['unknown_key', 'signature_invalid'])).toBe('invalid');
  });
  it('an unknown code is a programming error, never a silent pass', () => {
    expect(() => trustResultOf(['probably_fine'])).toThrow(/reason_code_unknown/);
    expect(() => trustResultOf('replay')).toThrow(/codes_not_array/);
  });
  it('the three classes are disjoint, code-shaped and complete for the spec cases', () => {
    const all = [...INVALID_CODES, ...UNVERIFIED_CODES, ...INFO_CODES];
    expect(new Set(all).size).toBe(all.length);
    for (const c of all) expect(REASON_CODE_RE.test(c), c).toBe(true);
    for (const c of ['signature_invalid', 'key_revoked', 'key_expired', 'replay', 'created_too_old', 'created_in_future', 'cumulative_cap_exceeded', 'mandate_revoked', 'mandate_expired', 'over_per_purchase_cap']) expect(classOf(c), c).toBe('invalid');
    for (const c of ['signature_missing', 'unknown_key', 'operator_not_active', 'replay_check_unavailable', 'dependency_unavailable']) expect(classOf(c), c).toBe('unverified');
    expect(normalizeCodes(['b', 'a', 'b'])).toEqual(['a', 'b']);
  });
});
```

`__tests__/import-boundary.test.js` (ruling 2; the P1 boundary test shape, `payment-risk/__tests__/import-boundary.test.js:1-41`):

```js
// plan K1 ruling 2, spec §3 / §12: the agent-identity core is domain-neutral and separable.
import { describe, it, expect } from 'vitest';
import path from 'path';
import { readFileSync, writeFileSync, mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import { BACKEND, listSourceFiles, findImports, resolveImport } from '../../account-security/__tests__/helpers/import-scan.js';

const CORE = path.join(BACKEND, 'agents/core/agent-identity');
const ALLOWED = new Set([
  ...['fields.js', 'stats.js', 'event-schema.js'].map(f => path.join(BACKEND, 'agents/core/account-security', f)),
  path.join(BACKEND, 'agents/core/safety/governance/canonical-json.js')
]);
const under = (p, dir) => p === dir || p.startsWith(dir + path.sep);
const outsideOf = (f) => findImports(readFileSync(f, 'utf8')).map(spec => ({ spec, to: resolveImport(f, spec) })).filter(x => x.to && !under(x.to, CORE) && !ALLOWED.has(x.to));
const DOMAIN_WORDS = /buyer|seller|merchant|marketplace/i;

describe('agent-identity import boundary', () => {
  it('scans real files (not vacuous)', () => expect(listSourceFiles(CORE).length).toBeGreaterThanOrEqual(4));
  it('imports only Node built-ins, its own files, account-security fields/stats/event-schema and the canonical JSON', () => {
    expect(listSourceFiles(CORE).flatMap(f => outsideOf(f).map(x => `${path.relative(BACKEND, f)} -> ${x.spec}`))).toEqual([]);
  });
  it('the check catches services/, evaluation/, the gateway and payment-risk, and passes an allowed helper (self-test)', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'kyacore-'));
    for (const target of ['services/kya/x.js', 'evaluation/kya/x.js', 'gateway/server.js', 'agents/core/payment-risk/hashing.js']) {
      const f = path.join(dir, `${target.replace(/\W/g, '_')}.js`);
      writeFileSync(f, `import a from '${path.relative(dir, path.join(BACKEND, target))}';`);
      expect(outsideOf(f), target).toHaveLength(1);
    }
    const ok = path.join(dir, 'ok.js');
    writeFileSync(ok, `import { isIsoTs } from '${path.relative(dir, path.join(BACKEND, 'agents/core/account-security/fields.js'))}'; import { canonicalJson } from '${path.relative(dir, path.join(BACKEND, 'agents/core/safety/governance/canonical-json.js'))}'; import c from 'crypto';`);
    expect(outsideOf(ok)).toEqual([]);
  });
  it('never names buyers, sellers, merchants or the marketplace (.js and .json)', () => {
    expect(listSourceFiles(CORE).filter(f => DOMAIN_WORDS.test(readFileSync(f, 'utf8'))).map(f => path.relative(BACKEND, f))).toEqual([]);
    expect(DOMAIN_WORDS.test('const Merchant = 1')).toBe(true);
  });
});
```

- [ ] **Step 2: Run them to make sure they fail** — `npx vitest run backend/agents/core/agent-identity` → FAIL (modules missing).

- [ ] **Step 3: Implement.** `ids.js`:

```js
// backend/agents/core/agent-identity/ids.js
/** Hash-derived identifiers (plan K1 ruling 2, 15). The body is 16 upper-case letters A-P (hex nibble 0-f -> A-P), so an id
 *  never carries a digit run and never names what it identifies beyond its prefix. Domain-neutral: callers choose prefixes. */
import { createHash, randomBytes } from 'crypto';

const LETTERS = 'ABCDEFGHIJKLMNOP';
export const PREFIX_RE = /^[A-Z]{2,4}-$/;
export const LETTER_ID_BODY = '[A-P]{16}';
export const toUpperLetters = (hex) => String(hex).toLowerCase().replace(/[0-9a-f]/g, (c) => LETTERS[parseInt(c, 16)]);

function assertPrefix(prefix) {
  if (!PREFIX_RE.test(String(prefix))) throw Object.assign(new Error('id_prefix_invalid'), { code: 'id_prefix_invalid' });
}
/** Deterministic id: prefix + 16 letters of sha256(material). Same material, same id (idempotent writes). */
export function letterIdFor(prefix, material) {
  assertPrefix(prefix);
  return `${prefix}${toUpperLetters(createHash('sha256').update(String(material), 'utf8').digest('hex')).slice(0, 16)}`;
}
/** Random id (request and event ids): prefix + 16 letters of 8 random bytes. */
export function randomLetterId(prefix, rand = randomBytes) {
  assertPrefix(prefix);
  return `${prefix}${toUpperLetters(rand(8).toString('hex'))}`;
}
export const letterIdRe = (prefix) => { assertPrefix(prefix); return new RegExp(`^${prefix}${LETTER_ID_BODY}$`); };
```

`hashing.js`:

```js
// backend/agents/core/agent-identity/hashing.js
/** Keyed hashes for identity values (plan K1 ruling 15, R8): HMAC-SHA256 under a 64-hex secret, truncated to 128 bits and
 *  written in the digit-free alphabet a-p. A plain hash of a principal id, a nonce or an IP is reversible by enumeration; a
 *  keyed one is not. The secret is required: there is no fallback. Domain-neutral; defined once. */
import { createHmac } from 'crypto';

export const HASH_SECRET_RE = /^[0-9a-fA-F]{64}$/;
export const HASH_KINDS = Object.freeze({
  principal: 'kpr_', legal_name: 'kln_', registry: 'krg_', domain: 'kdm_', nonce: 'knc_', ip: 'kip_', key: 'kkh_'
});
export const HASH_BODY_RE_SOURCE = '[a-p]{32}';
export const KEYED_HASH_RE = new RegExp(`^(${Object.values(HASH_KINDS).map(p => p.slice(0, -1)).join('|')})_${HASH_BODY_RE_SOURCE}$`);
const lower = (hex) => String(hex).replace(/[0-9a-f]/g, (c) => 'abcdefghijklmnop'[parseInt(c, 16)]);

export function createKeyedHasher(secretHex) {
  const s = String(secretHex ?? '').trim();
  if (!HASH_SECRET_RE.test(s)) throw Object.assign(new Error('hash_key_invalid'), { code: 'hash_key_invalid' });
  const key = Buffer.from(s, 'hex');
  const keyId = createHmac('sha256', key).update('key-id').digest('hex').slice(0, 8);
  return Object.freeze({
    keyId,
    hash(kind, value) {
      const prefix = HASH_KINDS[kind];
      if (!prefix) throw Object.assign(new Error('hash_kind_unknown'), { code: 'hash_kind_unknown' });
      if (value === null || value === undefined || value === '') return null;
      return prefix + lower(createHmac('sha256', key).update(`kya:v1:${kind}:${value}`).digest('hex').slice(0, 32));
    }
  });
}
```

`jwk.js`:

```js
// backend/agents/core/agent-identity/jwk.js
/** Ed25519 public keys as JWK (RFC 8037 shape) and their RFC 7638 thumbprints (plan K1 R3, ruling 4). Strict: exactly the
 *  members kty, crv, x; kty OKP, crv Ed25519, x the base64url of 32 bytes. A JWK carrying `d` (private material) is refused
 *  with its own code, so a private key can never be registered or stored by mistake. Node crypto only. */
import { createHash, createPublicKey } from 'crypto';

export const KEY_ID_RE = /^[A-Za-z0-9_-]{43}$/;
export class JwkError extends Error {
  constructor(code) { super(code); this.name = 'JwkError'; this.code = code; }
}

export function normalizePublicJwk(jwk) {
  if (!jwk || typeof jwk !== 'object' || Array.isArray(jwk)) throw new JwkError('jwk_invalid');
  if (Object.hasOwn(jwk, 'd')) throw new JwkError('jwk_private_material');
  const keys = Object.keys(jwk).sort().join(',');
  if (keys !== 'crv,kty,x') throw new JwkError('jwk_invalid');
  if (jwk.kty !== 'OKP' || jwk.crv !== 'Ed25519' || typeof jwk.x !== 'string' || !KEY_ID_RE.test(jwk.x)) throw new JwkError('jwk_invalid');
  const raw = Buffer.from(jwk.x, 'base64url');
  if (raw.length !== 32 || raw.toString('base64url') !== jwk.x) throw new JwkError('jwk_invalid');
  return { kty: 'OKP', crv: 'Ed25519', x: jwk.x };
}

/** RFC 7638: sha256 over the required members in lexicographic order, no whitespace, base64url (43 chars). */
export function jwkThumbprint(jwk) {
  const j = normalizePublicJwk(jwk);
  return createHash('sha256').update(`{"crv":"Ed25519","kty":"OKP","x":"${j.x}"}`, 'utf8').digest('base64url');
}

export const publicKeyObjectOf = (jwk) => createPublicKey({ key: normalizePublicJwk(jwk), format: 'jwk' });

/** The public JWK of a KeyObject (private or public). Only kty / crv / x ever leave this function. */
export function publicJwkOf(keyObject) {
  const j = createPublicKey(keyObject).export({ format: 'jwk' });
  return normalizePublicJwk({ kty: j.kty, crv: j.crv, x: j.x });
}
```

`reason-codes.js` (ruling 7):

```js
// backend/agents/core/agent-identity/reason-codes.js
/** The trust result and its reason codes (spec §5, plan K1 ruling 7). Deterministic, codes only, no LLM:
 *   invalid    — any cryptographic, replay, key-status or mandate failure;
 *   unverified — no signature, unknown key, standing not active, dependency unavailable;
 *   verified   — every check passed (info codes may accompany it).
 *  A code outside this catalogue is a programming error (trustResultOf throws), so no new code can silently pass. */
export const TRUST_RESULTS = Object.freeze(['verified', 'unverified', 'invalid']);
export const REASON_CODE_RE = /^[a-z][a-z0-9_]{1,47}$/;

export const INVALID_CODES = Object.freeze([
  // structure and smuggling
  'header_duplicated', 'header_invalid', 'multiple_signatures', 'signature_input_malformed', 'signature_malformed',
  'signature_label_mismatch', 'components_invalid', 'signature_params_missing', 'signature_params_unknown',
  'signature_params_duplicate', 'alg_unsupported', 'nonce_invalid', 'keyid_invalid', 'target_uri_invalid',
  'content_digest_missing', 'content_digest_mismatch', 'content_digest_unsupported', 'content_digest_unexpected',
  'body_invalid', 'signature_agent_mismatch',
  // window
  'created_in_future', 'created_too_old', 'expires_invalid', 'expires_too_far', 'signature_expired',
  // keys and signature
  'signature_invalid', 'keyid_mismatch', 'key_revoked', 'key_expired', 'key_not_yet_valid', 'key_rotated_out',
  'key_role_mismatch', 'key_in_use', 'replay', 'operator_mismatch', 'agent_mismatch', 'key_not_found',
  // mandates and principal statements
  'mandate_invalid', 'mandate_not_found', 'mandate_revoked', 'mandate_expired', 'mandate_not_yet_valid',
  'mandate_agent_mismatch', 'currency_mismatch', 'over_per_purchase_cap', 'cumulative_cap_exceeded',
  'counterparty_out_of_scope', 'category_out_of_scope', 'idempotency_conflict', 'reservations_full',
  'credential_not_found', 'credential_revoked', 'principal_signature_invalid', 'statement_invalid',
  'statement_window', 'statement_replay'
]);
export const UNVERIFIED_CODES = Object.freeze([
  'signature_missing', 'unknown_key', 'key_not_active', 'agent_not_active', 'operator_not_active', 'operator_suspended',
  'operator_restricted_route', 'replay_check_unavailable', 'dependency_unavailable'
]);
export const INFO_CODES = Object.freeze([
  'operator_pending', 'operator_exists', 'agent_exists', 'key_exists', 'key_registered', 'key_rotated', 'key_revoked_now',
  'agent_registered', 'mandate_exists', 'mandate_created', 'mandate_revoked_now', 'mandate_already_revoked',
  'reservation_ok', 'reservation_existing', 'operator_restricted'
]);

const CLASS = new Map([
  ...INVALID_CODES.map(c => [c, 'invalid']), ...UNVERIFIED_CODES.map(c => [c, 'unverified']), ...INFO_CODES.map(c => [c, 'info'])
]);
export const classOf = (code) => CLASS.get(code) ?? null;
export const isKnownCode = (code) => CLASS.has(code);

/** invalid beats unverified beats verified. An empty list is verified (the caller adds codes for everything it checked). */
export function trustResultOf(codes) {
  if (!Array.isArray(codes)) throw Object.assign(new Error('codes_not_array'), { code: 'codes_not_array' });
  let result = 'verified';
  for (const c of codes) {
    const k = CLASS.get(c);
    if (!k) throw Object.assign(new Error(`reason_code_unknown:${String(c).slice(0, 48)}`), { code: 'reason_code_unknown' });
    if (k === 'invalid') return 'invalid';
    if (k === 'unverified') result = 'unverified';
  }
  return result;
}
/** Sorted, de-duplicated codes (one stored form). */
export const normalizeCodes = (codes) => [...new Set(codes)].sort();
```

- [ ] **Step 4: Run the tests to verify they pass** — `npx vitest run backend/agents/core/agent-identity` → PASS (`primitives.test.js` 7 tests, `import-boundary.test.js` 4 tests). Then the full unit command (Global Constraints) → only baseline failures.

- [ ] **Step 5: Commit**

```bash
git add backend/agents/core/agent-identity
git commit -m "feat(kya): agent-identity core primitives — letter ids, keyed hashes, strict Ed25519 JWK + thumbprint, reason codes and trust result, import boundary

Co-Authored-By: Claude Opus 5.6 <noreply@anthropic.com>"
```

---

### Task 3: Core signatures — the RFC 9421-shaped subset (signature base, strict structured fields, signer, request checks, window), key status at `created`, self-generated vectors, the adversarial crypto cases, the cost benchmark

**Implementer:** opus.

**Files:**
- Create: `backend/agents/core/agent-identity/signature-base.js`, `structured-fields.js`, `signing.js`, `verify-request.js`, `key-status.js`
- Test (create): `backend/agents/core/agent-identity/__tests__/fixtures/signature-vectors.json`, `signature.test.js`, `verify-benchmark.test.js`

**Interfaces:**
- Consumes (Task 2): `KEY_ID_RE`, `publicKeyObjectOf` (`jwk.js`); `testKey`, `rawOf`, `joinedOf` (`__tests__/helpers.js`); `percentiles` (`account-security/stats.js:3`).
- Produces:
  - `signature-base.js`: `SIGNATURE_LABEL = 'sig1'`, `SIGNATURE_ALG = 'ed25519'`, `COMPONENTS_WITH_BODY`, `COMPONENTS_WITHOUT_BODY`, `PARAM_ORDER`, `WINDOW = { pastSec: 60, futureSec: 5, maxLifetimeSec: 300 }`, `NONCE_TTL_MS = 70000`, `NONCE_RE`, `componentsFor(hasBody)`, `serializeSignatureParams({ components, created, expires, nonce, keyid, alg? })`, `contentDigestOf(bytes)`, `buildSignatureBase({ components, values, paramsValue })`.
  - `structured-fields.js`: `splitTopLevel(value)`, `parseSignatureInput(value) → { ok, code, value: { label, components, params, paramsValue } }`, `parseSignatureHeader(value, label) → { ok, code, value: Buffer(64) }`, `parseContentDigest(value) → { ok, code, value: Buffer(32) }`.
  - `signing.js`: `signRequest({ privateKey, method, targetUri, signatureAgent, body?, created, expires, nonce, keyid }) → { headers: { 'signature-agent', 'content-digest'?, 'signature-input', signature }, base }`, `signBytes(privateKey, bytes) → base64url`.
  - `verify-request.js`: `SIGNED_HEADERS`, `duplicatedSignedHeaders(rawHeaders) → names[]`, `parseSignedRequest({ method, targetUri, headers, rawHeaders, body }) → { codes: [] , parsed: { created, expires, nonce, keyid, alg, signatureAgent, components, signature, base } } | { codes: [code], parsed: null }`, `windowCodes({ created, expires }, nowSec) → codes[]`, `verifyEd25519({ base, signature, publicJwk }) → boolean` (never throws).
  - `key-status.js`: `KEY_STATUSES = ['pending','active','rotated','revoked']`, `KEY_ROLES = ['agent','operator_root']`, `keyStatusCodes(key, { createdMs }) → [] | [code]`.

- [ ] **Step 1: Write the vectors and the failing tests.** `__tests__/fixtures/signature-vectors.json` (ruling 4 — computed with the code below while writing; Ed25519 is deterministic, so these bytes are reproducible):

```json
{
  "provenance": "self-generated, not RFC-verified",
  "note": "Produced with Node crypto Ed25519 from the label-derived test key (seed = sha256(\"kya-test-vector:v1:\" + keyLabel), PKCS#8). No RFC 9421 Appendix B.2.6 or RFC 8037 text was readable in the repository or node_modules when the plan was written (plan K1 ruling 4), so these vectors prove only that the signer and verifier agree byte for byte and stay stable; they are not evidence of RFC conformance.",
  "keys": {
    "agent-key-1": {
      "publicJwk": {
        "kty": "OKP",
        "crv": "Ed25519",
        "x": "SKri8UbzVYF9OaCaf7Iwl_Yt8a6yoYQg7NsunmUUIpo"
      },
      "keyid": "H3kMH6EYvuvcQEMc6EjqWoWSjP87GzGLT4HkK2nF-1Q"
    },
    "agent-key-2": {
      "publicJwk": {
        "kty": "OKP",
        "crv": "Ed25519",
        "x": "LEzf3eXkmxCCFRwEMGDnriZ8GrGDa4swBs31JcEurNY"
      },
      "keyid": "_sUI6IYSHe1oGY5pOTLmk5J1yDMc1Ul2SKz9u48vv2E"
    }
  },
  "vectors": [
    {
      "name": "post-with-body",
      "keyLabel": "agent-key-1",
      "request": {
        "method": "POST",
        "targetUri": "http://localhost:3001/api/kya/agent/checkout",
        "signatureAgent": "\"http://localhost:3001/api/kya/operators/KOP-AAAAAAAAAAAAAAAA/key-directory\"",
        "body": "{\"amountCents\":4599,\"category\":\"electronics\",\"checkoutRef\":\"chk_ref_0001\",\"counterparty\":\"cp-0001\",\"currency\":\"USD\",\"mandateId\":\"KMD-AAAAAAAAAAAAAAAA\"}",
        "created": 1797508800,
        "expires": 1797508860,
        "nonce": "bm9uY2UtMDAwMDAwMDAwMDAx"
      },
      "expected": {
        "base": "\"@method\": POST\n\"@target-uri\": http://localhost:3001/api/kya/agent/checkout\n\"signature-agent\": \"http://localhost:3001/api/kya/operators/KOP-AAAAAAAAAAAAAAAA/key-directory\"\n\"content-digest\": sha-256=:49fmAWDaWM+wR/uxcDn3HtbGJrSUfZAJl0Hgj4Fo2Kc=:\n\"@signature-params\": (\"@method\" \"@target-uri\" \"signature-agent\" \"content-digest\");created=1797508800;expires=1797508860;nonce=\"bm9uY2UtMDAwMDAwMDAwMDAx\";keyid=\"H3kMH6EYvuvcQEMc6EjqWoWSjP87GzGLT4HkK2nF-1Q\";alg=\"ed25519\"",
        "headers": {
          "signature-agent": "\"http://localhost:3001/api/kya/operators/KOP-AAAAAAAAAAAAAAAA/key-directory\"",
          "content-digest": "sha-256=:49fmAWDaWM+wR/uxcDn3HtbGJrSUfZAJl0Hgj4Fo2Kc=:",
          "signature-input": "sig1=(\"@method\" \"@target-uri\" \"signature-agent\" \"content-digest\");created=1797508800;expires=1797508860;nonce=\"bm9uY2UtMDAwMDAwMDAwMDAx\";keyid=\"H3kMH6EYvuvcQEMc6EjqWoWSjP87GzGLT4HkK2nF-1Q\";alg=\"ed25519\"",
          "signature": "sig1=:9snIrqX7nwmlnH/2O8b1nYwpuD/jnKYL3GhyJJDS7poAQxTg7IjICV5+37nEYEUlZ+m00kvj3gz6lwHpM35ECw==:"
        }
      }
    },
    {
      "name": "get-without-body",
      "keyLabel": "agent-key-1",
      "request": {
        "method": "GET",
        "targetUri": "http://localhost:3001/api/kya/agent/whoami",
        "signatureAgent": "\"http://localhost:3001/api/kya/operators/KOP-AAAAAAAAAAAAAAAA/key-directory\"",
        "body": null,
        "created": 1797508800,
        "expires": 1797508830,
        "nonce": "bm9uY2UtMDAwMDAwMDAwMDAz"
      },
      "expected": {
        "base": "\"@method\": GET\n\"@target-uri\": http://localhost:3001/api/kya/agent/whoami\n\"signature-agent\": \"http://localhost:3001/api/kya/operators/KOP-AAAAAAAAAAAAAAAA/key-directory\"\n\"@signature-params\": (\"@method\" \"@target-uri\" \"signature-agent\");created=1797508800;expires=1797508830;nonce=\"bm9uY2UtMDAwMDAwMDAwMDAz\";keyid=\"H3kMH6EYvuvcQEMc6EjqWoWSjP87GzGLT4HkK2nF-1Q\";alg=\"ed25519\"",
        "headers": {
          "signature-agent": "\"http://localhost:3001/api/kya/operators/KOP-AAAAAAAAAAAAAAAA/key-directory\"",
          "signature-input": "sig1=(\"@method\" \"@target-uri\" \"signature-agent\");created=1797508800;expires=1797508830;nonce=\"bm9uY2UtMDAwMDAwMDAwMDAz\";keyid=\"H3kMH6EYvuvcQEMc6EjqWoWSjP87GzGLT4HkK2nF-1Q\";alg=\"ed25519\"",
          "signature": "sig1=:QXfGQ9seuspoXqSpTA9fQnoudhEAKjV4YFBDyJd0D4SGQnU3i0tvspjsy1LOb4dxHpa/EiLxEHp9p2uHKGM5AQ==:"
        }
      }
    }
  ]
}
```

`__tests__/signature.test.js`:

```js
// plan K1 Task 3 (R3): the RFC 9421-shaped subset — self-generated vectors (labelled, not RFC-verified), every structural,
// window and smuggling refusal, and the adversarial crypto paths of spec §11.
import { describe, it, expect } from 'vitest';
import { createHmac } from 'crypto';
import { signRequest } from '../signing.js';
import { parseSignedRequest, windowCodes, verifyEd25519, duplicatedSignedHeaders } from '../verify-request.js';
import { parseSignatureInput, parseContentDigest, splitTopLevel } from '../structured-fields.js';
import { WINDOW, NONCE_TTL_MS, contentDigestOf } from '../signature-base.js';
import { keyStatusCodes } from '../key-status.js';
import { testKey, rawOf, joinedOf } from './helpers.js';
import vectors from './fixtures/signature-vectors.json' with { type: 'json' };

const k1 = testKey('agent-key-1');
const k2 = testKey('agent-key-2');
const V = vectors.vectors[0];
const bodyOf = (v) => (v.request.body === null ? Buffer.alloc(0) : Buffer.from(v.request.body));
const check = (headers, { body = bodyOf(V), method = 'POST', targetUri = V.request.targetUri, raw = rawOf(headers) } = {}) =>
  parseSignedRequest({ method, targetUri, headers: joinedOf(headers), rawHeaders: raw, body });
const codesOf = (headers, o) => check(headers, o).codes;
const H = V.expected.headers;
const swap = (from, to) => ({ ...H, 'signature-input': H['signature-input'].replace(from, to) });

describe('self-generated vectors (provenance: not RFC-verified)', () => {
  it('the fixture says what it is', () => {
    expect(vectors.provenance).toBe('self-generated, not RFC-verified');
  });
  for (const v of vectors.vectors) {
    it(`${v.name}: the signer reproduces the base and every header byte for byte (Ed25519 is deterministic)`, () => {
      const s = signRequest({ privateKey: testKey(v.keyLabel).privateKey, keyid: vectors.keys[v.keyLabel].keyid, ...v.request });
      expect(s.base).toBe(v.expected.base);
      expect(s.headers).toEqual(v.expected.headers);
    });
    it(`${v.name}: the verifier rebuilds the same base and accepts only the right key`, () => {
      const p = parseSignedRequest({ method: v.request.method, targetUri: v.request.targetUri, headers: v.expected.headers, rawHeaders: rawOf(v.expected.headers), body: bodyOf(v) });
      expect(p.codes).toEqual([]);
      expect(p.parsed.base).toBe(v.expected.base);
      expect(verifyEd25519({ base: p.parsed.base, signature: p.parsed.signature, publicJwk: vectors.keys[v.keyLabel].publicJwk })).toBe(true);
      expect(verifyEd25519({ base: p.parsed.base, signature: p.parsed.signature, publicJwk: k2.publicJwk })).toBe(false);
    });
  }
});

describe('structure, smuggling and algorithm confusion', () => {
  it('no signature at all is unverified-shaped (signature_missing); half a signature is malformed', () => {
    expect(codesOf({ 'signature-agent': H['signature-agent'], 'content-digest': H['content-digest'] })).toEqual(['signature_missing']);
    expect(codesOf({ ...H, signature: undefined })).toEqual(['signature_malformed']);
  });
  it('a duplicated signed header is refused even though Node joins it (rawHeaders is the truth)', () => {
    const dup = { ...H, 'signature-input': [H['signature-input'], H['signature-input']] };
    expect(duplicatedSignedHeaders(rawOf(dup))).toEqual(['signature-input']);
    expect(codesOf(dup)).toEqual(['header_duplicated']);
    expect(codesOf({ ...H, 'content-digest': [H['content-digest'], H['content-digest']] })).toEqual(['header_duplicated']);
  });
  it('two dictionary members (a second signature smuggled into one header) are refused', () => {
    expect(codesOf({ ...H, 'signature-input': `${H['signature-input']}, sig2=("@method");created=1;expires=2;nonce="AAAAAAAAAAAAAAAAAAAA";keyid="${k2.keyid}";alg="ed25519"` }, { raw: [] })).toEqual(['multiple_signatures']);
    expect(splitTopLevel('a=("x, y"), b=1')).toEqual(['a=("x, y")', 'b=1']);
  });
  it('algorithm confusion: only ed25519 is accepted, whatever the signature bytes', () => {
    const hmac = createHmac('sha512', Buffer.from(k1.publicJwk.x, 'base64url')).update('x').digest('base64');
    expect(codesOf({ ...swap('alg="ed25519"', 'alg="hmac-sha512"'), signature: `sig1=:${hmac}:` })).toEqual(['alg_unsupported']);
    expect(codesOf(swap('alg="ed25519"', 'alg="rsa-pss-sha512"'))).toEqual(['alg_unsupported']);
    expect(codesOf(swap('alg="ed25519"', 'alg="ED25519"'))).toEqual(['alg_unsupported']);
  });
  it('unknown, duplicate, missing and re-ordered parameters', () => {
    expect(codesOf({ ...H, 'signature-input': `${H['signature-input']};tag="web-bot-auth"` })).toEqual(['signature_params_unknown']);
    expect(codesOf(swap(';alg="ed25519"', ';nonce="AAAAAAAAAAAAAAAAAAAA";alg="ed25519"'))).toEqual(['signature_params_duplicate']);
    expect(codesOf(swap(';alg="ed25519"', ''))).toEqual(['signature_params_missing']);
    expect(codesOf(swap(/;created=(\d+);expires=(\d+)/, ';expires=$2;created=$1'))).toEqual(['signature_input_malformed']);
    expect(parseSignatureInput('sig1=("@method");created=x').code).toBe('signature_input_malformed');
  });
  it('a different label, a short signature and a non-canonical base64 are refused', () => {
    expect(codesOf({ ...H, 'signature-input': H['signature-input'].replace('sig1=', 'sig2=') })).toEqual(['signature_label_mismatch']);
    expect(codesOf({ ...H, signature: 'sig1=:AAAA:' })).toEqual(['signature_malformed']);
  });
  it('the component set is exact: a body needs content-digest covered, no body forbids it', () => {
    expect(codesOf(swap(' "content-digest"', ''))).toEqual(['components_invalid']);
    expect(codesOf(swap('"@target-uri" ', ''))).toEqual(['components_invalid']);
    expect(codesOf(swap('"signature-agent" "content-digest"', '"content-digest" "signature-agent"'))).toEqual(['components_invalid']);
    const G = vectors.vectors[1].expected.headers;
    expect(codesOf({ ...G, 'content-digest': contentDigestOf(Buffer.from('x')) }, { method: 'GET', targetUri: vectors.vectors[1].request.targetUri, body: Buffer.alloc(0) })).toEqual(['content_digest_unexpected']);
  });
  it('content-digest: missing, mismatching the received bytes, or not sha-256 only', () => {
    expect(codesOf({ ...H, 'content-digest': undefined })).toEqual(['content_digest_missing']);
    expect(codesOf(H, { body: Buffer.from(V.request.body.replace('4599', '4598')) })).toEqual(['content_digest_mismatch']);
    expect(codesOf({ ...H, 'content-digest': H['content-digest'].replace('sha-256', 'sha-512') })).toEqual(['content_digest_unsupported']);
    expect(codesOf({ ...H, 'content-digest': `${H['content-digest']}, sha-512=:AAAA:` })).toEqual(['content_digest_unsupported']);
    expect(parseContentDigest('sha-256=:not base64:').ok).toBe(false);
  });
  it('nonce, keyid, signature-agent and target-uri shapes', () => {
    expect(codesOf(swap('nonce="bm9uY2UtMDAwMDAwMDAwMDAx"', 'nonce="short"'))).toEqual(['nonce_invalid']);
    expect(codesOf(swap(k1.keyid, 'not-a-thumbprint'))).toEqual(['keyid_invalid']);
    expect(codesOf({ ...H, 'signature-agent': undefined })).toEqual(['header_invalid']);
    expect(check(H, { targetUri: 'x'.repeat(600) }).codes).toEqual(['target_uri_invalid']);
  });
  it('a signature over different components, a swapped key id or another URI never verifies', () => {
    const p = check(swap(k1.keyid, k2.keyid));
    expect(p.codes).toEqual([]);
    expect(verifyEd25519({ base: p.parsed.base, signature: p.parsed.signature, publicJwk: k2.publicJwk })).toBe(false);
    const q = check(H, { targetUri: `${V.request.targetUri}?amount=1` });
    expect(verifyEd25519({ base: q.parsed.base, signature: q.parsed.signature, publicJwk: k1.publicJwk })).toBe(false);
    const r = check(H, { method: 'PUT' });
    expect(verifyEd25519({ base: r.parsed.base, signature: r.parsed.signature, publicJwk: k1.publicJwk })).toBe(false);
    expect(verifyEd25519({ base: 'x', signature: Buffer.alloc(64), publicJwk: { kty: 'OKP' } })).toBe(false);
  });
});

describe('window (spec §5: 60 s past, 5 s future, expires <= created + 300 s)', () => {
  const t = V.request.created;
  it('accepts inside the window and refuses outside it', () => {
    expect(windowCodes({ created: t, expires: t + 60 }, t + 59)).toEqual([]);
    expect(windowCodes({ created: t, expires: t + 300 }, t - 5)).toEqual([]);
    expect(windowCodes({ created: t, expires: t + 300 }, t - 6)).toEqual(['created_in_future']);
    expect(windowCodes({ created: t, expires: t + 300 }, t + 61)).toEqual(['created_too_old']);
    expect(windowCodes({ created: t, expires: t }, t)).toEqual(['expires_invalid', 'signature_expired']);
    expect(windowCodes({ created: t, expires: t + 301 }, t)).toEqual(['expires_too_far']);
    expect(windowCodes({ created: t, expires: t + 10 }, t + 10)).toEqual(['signature_expired']);
    expect(WINDOW).toEqual({ pastSec: 60, futureSec: 5, maxLifetimeSec: 300 });
    expect(NONCE_TTL_MS).toBe(70000);
    // created = now + 5 is still accepted at created + 60.999 s (whole seconds): 65.999 s after the first claim
    expect(NONCE_TTL_MS).toBeGreaterThan((WINDOW.futureSec + WINDOW.pastSec + 1) * 1000);
  });
});

describe('key status at `created`; revocation immediate', () => {
  const key = (over) => ({ status: 'active', validFrom: '2026-12-21T10:00:00.400Z', validTo: '2026-12-22T10:00:00.000Z', overlapUntil: null, ...over });
  const at = (iso) => ({ createdMs: Date.parse(iso) });
  it('validity window, whole-second created, rotation overlap, revocation', () => {
    expect(keyStatusCodes(null, at('2026-12-21T11:00:00.000Z'))).toEqual(['unknown_key']);
    expect(keyStatusCodes(key({}), at('2026-12-21T10:00:00.000Z'))).toEqual([]);
    expect(keyStatusCodes(key({}), at('2026-12-21T09:59:59.000Z'))).toEqual(['key_not_yet_valid']);
    expect(keyStatusCodes(key({}), at('2026-12-22T10:00:00.000Z'))).toEqual(['key_expired']);
    const rotated = key({ status: 'rotated', overlapUntil: '2026-12-21T11:00:00.000Z' });
    expect(keyStatusCodes(rotated, at('2026-12-21T10:59:59.000Z'))).toEqual([]);
    expect(keyStatusCodes(rotated, at('2026-12-21T11:00:00.000Z'))).toEqual(['key_rotated_out']);
    expect(keyStatusCodes(key({ status: 'revoked' }), at('2026-12-21T10:30:00.000Z'))).toEqual(['key_revoked']);
    expect(keyStatusCodes(key({ status: 'pending', validFrom: null, validTo: null }), at('2026-12-21T10:30:00.000Z'))).toEqual(['key_not_active']);
  });
});
```

`__tests__/verify-benchmark.test.js`:

```js
// plan K1 Task 3 (spec §1, ruling 27): parse + window + Ed25519 verify of 2,000 signed requests; p95 well under the 10 ms
// verification budget (the live number, with key lookup, nonce and mandate, is recorded in 14b).
import { describe, it, expect } from 'vitest';
import { performance } from 'perf_hooks';
import { signRequest } from '../signing.js';
import { parseSignedRequest, windowCodes, verifyEd25519 } from '../verify-request.js';
import { percentiles } from '../../account-security/stats.js';
import { testKey, rawOf } from './helpers.js';

describe('verification cost', () => {
  it('p95 < 10 ms for parse + window + signature over 2,000 requests', () => {
    const k = testKey('bench-key');
    const T = 1797508800;
    const body = Buffer.from(JSON.stringify({ mandateId: 'KMD-AAAAAAAAAAAAAAAA', checkoutRef: 'chk_ref_0001', amountCents: 4599, currency: 'USD', counterparty: 'SLR-A1', category: 'home' }));
    const reqs = Array.from({ length: 2000 }, (_, i) => signRequest({ privateKey: k.privateKey, method: 'POST', targetUri: 'http://localhost:3001/api/kya/agent/checkout', signatureAgent: '"http://localhost:3001/api/kya/operators/KOP-AAAAAAAAAAAAAAAA/key-directory"', body, created: T, expires: T + 60, nonce: `bench-nonce-${String(i).padStart(8, '0')}`, keyid: k.keyid }).headers);
    const ms = [];
    for (const h of reqs) {
      const t0 = performance.now();
      const p = parseSignedRequest({ method: 'POST', targetUri: 'http://localhost:3001/api/kya/agent/checkout', headers: h, rawHeaders: rawOf(h), body });
      const ok = p.codes.length === 0 && windowCodes(p.parsed, T + 1).length === 0 && verifyEd25519({ base: p.parsed.base, signature: p.parsed.signature, publicJwk: k.publicJwk });
      ms.push(performance.now() - t0);
      expect(ok).toBe(true);
    }
    expect(percentiles(ms).p95).toBeLessThan(10);
  });
});
```

- [ ] **Step 2: Run them to make sure they fail** — `npx vitest run backend/agents/core/agent-identity/__tests__/signature.test.js backend/agents/core/agent-identity/__tests__/verify-benchmark.test.js` → FAIL (modules missing).

- [ ] **Step 3: Implement.** `signature-base.js` (ruling 3):

```js
// backend/agents/core/agent-identity/signature-base.js
/** The RFC 9421-shaped subset (spec §5, plan K1 R3, ruling 3): one signature labelled `sig1`, alg `ed25519`, covered
 *  components in a fixed order — `@method`, `@target-uri`, `signature-agent`, plus `content-digest` (RFC 9530 sha-256)
 *  exactly when the request has a body — and the parameters created, expires, nonce, keyid, alg in that order. Stricter
 *  than RFC 9421 on purpose (canonical form only): the signer and the verifier share these definitions, so the signature
 *  base can never be ambiguous. Not a conformance claim (`unverified` against the RFC text). */
import { createHash } from 'crypto';

export const SIGNATURE_LABEL = 'sig1';
export const SIGNATURE_ALG = 'ed25519';
export const COMPONENTS_WITH_BODY = Object.freeze(['@method', '@target-uri', 'signature-agent', 'content-digest']);
export const COMPONENTS_WITHOUT_BODY = Object.freeze(['@method', '@target-uri', 'signature-agent']);
export const PARAM_ORDER = Object.freeze(['created', 'expires', 'nonce', 'keyid', 'alg']);
/** Spec §5: 60 s past, 5 s future, expires at most 300 s after created. */
export const WINDOW = Object.freeze({ pastSec: 60, futureSec: 5, maxLifetimeSec: 300 });
/** A nonce must be remembered for longer than a request carrying it can be accepted (plan K1 ruling 8): the window, one
 *  second because it is judged in whole seconds, and a margin for the store's latency and clock. */
export const NONCE_TTL_MS = (WINDOW.pastSec + WINDOW.futureSec + 1) * 1000 + 4000;
export const NONCE_RE = /^[A-Za-z0-9_-]{16,64}$/;

export const componentsFor = (hasBody) => (hasBody ? COMPONENTS_WITH_BODY : COMPONENTS_WITHOUT_BODY);

export function serializeSignatureParams({ components, created, expires, nonce, keyid, alg = SIGNATURE_ALG }) {
  return `(${components.map(c => `"${c}"`).join(' ')});created=${created};expires=${expires};nonce="${nonce}";keyid="${keyid}";alg="${alg}"`;
}

/** RFC 9530 Content-Digest with sha-256 only. */
export const contentDigestOf = (body) => `sha-256=:${createHash('sha256').update(body).digest('base64')}:`;

/** RFC 9421 §2.5 signature base: one `"<component>": <value>` line per covered component, then the
 *  `"@signature-params"` line; lines joined by LF, no trailing LF. */
export function buildSignatureBase({ components, values, paramsValue }) {
  const lines = components.map((c) => {
    const v = values[c];
    if (typeof v !== 'string' || v.length === 0 || /[\r\n]/.test(v)) throw Object.assign(new Error('component_value_invalid'), { code: 'component_value_invalid' });
    return `"${c}": ${v}`;
  });
  lines.push(`"@signature-params": ${paramsValue}`);
  return lines.join('\n');
}
```

`structured-fields.js`:

```js
// backend/agents/core/agent-identity/structured-fields.js
/** The strict RFC 8941 subset the K1 headers use (plan K1 ruling 3). Each parser returns { ok, code, value }: a code from
 *  reason-codes.js on any deviation, never an exception, never a partial value. Only canonical serialisations parse. */
import { SIGNATURE_LABEL, PARAM_ORDER } from './signature-base.js';

const LABEL_RE = /^[a-z][a-z0-9_-]{0,31}$/;
const MEMBER_RE = /^([a-z][a-z0-9_-]{0,31})=(.*)$/s;
const INNER_LIST_RE = /^\(((?:"[^"\\\s]+"(?: "[^"\\\s]+")*)?)\)((?:;[a-z][a-z0-9_-]*=(?:[0-9]{1,15}|"[^"\\]*"))*)$/;
const PARAM_RE = /;([a-z][a-z0-9_-]*)=([0-9]{1,15}|"[^"\\]*")/g;
const BYTES_RE = /^:([A-Za-z0-9+/]+={0,2}):$/;

/** Split a dictionary value on top-level commas (outside strings and parentheses). */
export function splitTopLevel(value) {
  const out = [];
  let depth = 0; let quoted = false; let start = 0;
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    if (quoted) { if (ch === '"') quoted = false; continue; }
    if (ch === '"') quoted = true;
    else if (ch === '(') depth++;
    else if (ch === ')') depth--;
    else if (ch === ',' && depth === 0) { out.push(value.slice(start, i).trim()); start = i + 1; }
  }
  out.push(value.slice(start).trim());
  return out;
}

const fail = (code) => ({ ok: false, code, value: null });

/** `sig1=("@method" ...);created=..;expires=..;nonce="..";keyid="..";alg=".."` -> { label, components, params, paramsValue }. */
export function parseSignatureInput(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 1024) return fail('signature_input_malformed');
  const members = splitTopLevel(value);
  if (members.length !== 1) return fail('multiple_signatures');
  const m = MEMBER_RE.exec(members[0]);
  if (!m || !LABEL_RE.test(m[1])) return fail('signature_input_malformed');
  if (m[1] !== SIGNATURE_LABEL) return fail('signature_label_mismatch');
  const inner = INNER_LIST_RE.exec(m[2]);
  if (!inner) return fail('signature_input_malformed');
  const components = inner[1] ? inner[1].split(' ').map(s => s.slice(1, -1)) : [];
  const params = {};
  const order = [];
  for (const [, name, raw] of inner[2].matchAll(PARAM_RE)) {
    if (Object.hasOwn(params, name)) return fail('signature_params_duplicate');
    params[name] = raw.startsWith('"') ? raw.slice(1, -1) : Number(raw);
    order.push(name);
  }
  if (order.some(n => !PARAM_ORDER.includes(n))) return fail('signature_params_unknown');
  if (PARAM_ORDER.some(n => !Object.hasOwn(params, n))) return fail('signature_params_missing');
  if (order.join(',') !== PARAM_ORDER.join(',')) return fail('signature_input_malformed');
  if (!Number.isSafeInteger(params.created) || !Number.isSafeInteger(params.expires)) return fail('signature_input_malformed');
  if (typeof params.nonce !== 'string' || typeof params.keyid !== 'string' || typeof params.alg !== 'string') return fail('signature_input_malformed');
  return { ok: true, code: null, value: { label: m[1], components, params, paramsValue: m[2] } };
}

/** `sig1=:<base64 of 64 bytes>:` -> Buffer. */
export function parseSignatureHeader(value, expectedLabel = SIGNATURE_LABEL) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 256) return fail('signature_malformed');
  const members = splitTopLevel(value);
  if (members.length !== 1) return fail('multiple_signatures');
  const m = MEMBER_RE.exec(members[0]);
  if (!m) return fail('signature_malformed');
  if (m[1] !== expectedLabel) return fail('signature_label_mismatch');
  const b = BYTES_RE.exec(m[2]);
  if (!b) return fail('signature_malformed');
  const bytes = Buffer.from(b[1], 'base64');
  if (bytes.length !== 64 || bytes.toString('base64') !== b[1]) return fail('signature_malformed');
  return { ok: true, code: null, value: bytes };
}

/** `sha-256=:<base64 of 32 bytes>:` only (RFC 9530); any other or additional algorithm is refused. */
export function parseContentDigest(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 256) return fail('content_digest_unsupported');
  const members = splitTopLevel(value);
  if (members.length !== 1) return fail('content_digest_unsupported');
  const m = /^sha-256=(.*)$/.exec(members[0]);
  if (!m) return fail('content_digest_unsupported');
  const b = BYTES_RE.exec(m[1]);
  if (!b) return fail('content_digest_unsupported');
  const bytes = Buffer.from(b[1], 'base64');
  if (bytes.length !== 32 || bytes.toString('base64') !== b[1]) return fail('content_digest_unsupported');
  return { ok: true, code: null, value: bytes };
}
```

`signing.js`:

```js
// backend/agents/core/agent-identity/signing.js
/** The signer that pairs with verify-request.js (plan K1 ruling 3). The private key is a KeyObject held by the caller (the
 *  simulator derives it in memory from its seed); it is used for one sign() call and never serialised, logged or returned. */
import { sign } from 'crypto';
import { SIGNATURE_LABEL, componentsFor, serializeSignatureParams, contentDigestOf, buildSignatureBase } from './signature-base.js';

/** Returns the four signed headers (content-digest only with a body) and the signature base (for tests and vectors). */
export function signRequest({ privateKey, method, targetUri, signatureAgent, body = null, created, expires, nonce, keyid }) {
  const hasBody = Buffer.isBuffer(body) ? body.length > 0 : typeof body === 'string' && body.length > 0;
  const bytes = hasBody ? Buffer.from(body) : null;
  const components = componentsFor(hasBody);
  const headers = { 'signature-agent': signatureAgent };
  if (hasBody) headers['content-digest'] = contentDigestOf(bytes);
  const paramsValue = serializeSignatureParams({ components, created, expires, nonce, keyid });
  const base = buildSignatureBase({
    components,
    values: { '@method': String(method).toUpperCase(), '@target-uri': targetUri, 'signature-agent': signatureAgent, 'content-digest': headers['content-digest'] },
    paramsValue
  });
  headers['signature-input'] = `${SIGNATURE_LABEL}=${paramsValue}`;
  headers.signature = `${SIGNATURE_LABEL}=:${sign(null, Buffer.from(base, 'utf8'), privateKey).toString('base64')}:`;
  return { headers, base };
}

/** Ed25519 signature of arbitrary bytes (principal statements: mandates, revocations), base64url. */
export const signBytes = (privateKey, bytes) => sign(null, Buffer.from(bytes), privateKey).toString('base64url');
```

`verify-request.js`:

```js
// backend/agents/core/agent-identity/verify-request.js
/** Signed-request checks that need no key (plan K1 R3, rulings 3, 5): header smuggling, the one canonical Signature-Input,
 *  the exact component set, alg / nonce / keyid shapes, Content-Digest against the received bytes, then the signature base.
 *  windowCodes() applies spec §5's clock window; verifyEd25519() is the only crypto check and never throws. Order matters
 *  for the caller: structure -> window -> key lookup -> key status -> signature -> nonce (ruling 8). */
import { verify, timingSafeEqual, createHash } from 'crypto';
import { componentsFor, buildSignatureBase, SIGNATURE_ALG, WINDOW, NONCE_RE } from './signature-base.js';
import { parseSignatureInput, parseSignatureHeader, parseContentDigest } from './structured-fields.js';
import { KEY_ID_RE, publicKeyObjectOf } from './jwk.js';

export const SIGNED_HEADERS = Object.freeze(['signature-input', 'signature', 'signature-agent', 'content-digest']);
const HEADER_VALUE_RE = /^[\x20-\x7e]{1,512}$/;

/** Header names that occur more than once in the raw header list (Node joins duplicates, so rawHeaders is the truth). */
export function duplicatedSignedHeaders(rawHeaders = []) {
  const seen = new Map();
  for (let i = 0; i < rawHeaders.length; i += 2) {
    const name = String(rawHeaders[i]).toLowerCase();
    if (SIGNED_HEADERS.includes(name)) seen.set(name, (seen.get(name) || 0) + 1);
  }
  return [...seen].filter(([, n]) => n > 1).map(([name]) => name);
}

/** -> { codes: [] , parsed } when structurally sound, else { codes: [<code>], parsed: null }. */
export function parseSignedRequest({ method, targetUri, headers = {}, rawHeaders = [], body = null }) {
  const no = (code) => ({ codes: [code], parsed: null });
  if (duplicatedSignedHeaders(rawHeaders).length) return no('header_duplicated');
  const input = headers['signature-input'];
  const sigHeader = headers.signature;
  if (input === undefined && sigHeader === undefined) return no('signature_missing');
  if (typeof input !== 'string') return no('signature_input_malformed');
  if (typeof sigHeader !== 'string') return no('signature_malformed');
  const si = parseSignatureInput(input);
  if (!si.ok) return no(si.code);
  const sg = parseSignatureHeader(sigHeader, si.value.label);
  if (!sg.ok) return no(sg.code);
  const hasBody = Buffer.isBuffer(body) && body.length > 0;
  const expected = componentsFor(hasBody);
  if (si.value.components.join(' ') !== expected.join(' ')) return no('components_invalid');
  const { created, expires, nonce, keyid, alg } = si.value.params;
  if (alg !== SIGNATURE_ALG) return no('alg_unsupported');
  if (!NONCE_RE.test(nonce)) return no('nonce_invalid');
  if (!KEY_ID_RE.test(keyid)) return no('keyid_invalid');
  const agent = headers['signature-agent'];
  if (typeof agent !== 'string' || !HEADER_VALUE_RE.test(agent)) return no('header_invalid');
  const digestHeader = headers['content-digest'];
  if (hasBody) {
    if (digestHeader === undefined) return no('content_digest_missing');
    const d = parseContentDigest(digestHeader);
    if (!d.ok) return no(d.code);
    if (!timingSafeEqual(d.value, createHash('sha256').update(body).digest())) return no('content_digest_mismatch');
  } else if (digestHeader !== undefined) return no('content_digest_unexpected');
  if (typeof targetUri !== 'string' || !HEADER_VALUE_RE.test(targetUri)) return no('target_uri_invalid');
  const base = buildSignatureBase({
    components: expected,
    values: { '@method': String(method).toUpperCase(), '@target-uri': targetUri, 'signature-agent': agent, 'content-digest': digestHeader },
    paramsValue: si.value.paramsValue
  });
  return { codes: [], parsed: { created, expires, nonce, keyid, alg, signatureAgent: agent, components: [...expected], signature: sg.value, base } };
}

/** Spec §5 window against the verifier's clock (seconds). */
export function windowCodes({ created, expires }, nowSec) {
  const codes = [];
  if (created > nowSec + WINDOW.futureSec) codes.push('created_in_future');
  if (created < nowSec - WINDOW.pastSec) codes.push('created_too_old');
  if (expires <= created) codes.push('expires_invalid');
  else if (expires > created + WINDOW.maxLifetimeSec) codes.push('expires_too_far');
  if (expires <= nowSec) codes.push('signature_expired');
  return codes;
}

/** Ed25519 only. A malformed key or signature is simply "not valid". */
export function verifyEd25519({ base, signature, publicJwk }) {
  try { return verify(null, Buffer.from(base, 'utf8'), publicKeyObjectOf(publicJwk), signature); } catch { return false; }
}
```

`key-status.js` (ruling 6):

```js
// backend/agents/core/agent-identity/key-status.js
/** Key lifecycle rules (spec §5, plan K1 ruling 6). Validity and rotation are judged at the request's `created` time; a
 *  revocation is immediate (judged at verification time, whatever `created` says: a stolen key can backdate `created`
 *  inside the 60 s window). Returns [] when the key may sign, else exactly one code. */
export const KEY_STATUSES = Object.freeze(['pending', 'active', 'rotated', 'revoked']);
export const KEY_ROLES = Object.freeze(['agent', 'operator_root']);

export function keyStatusCodes(key, { createdMs }) {
  if (!key) return ['unknown_key'];
  if (key.status === 'revoked') return ['key_revoked'];
  if (key.status !== 'active' && key.status !== 'rotated') return ['key_not_active'];
  const from = Date.parse(key.validFrom);
  const to = Date.parse(key.validTo);
  if (!Number.isFinite(from) || !Number.isFinite(to)) return ['key_not_active'];
  // created has whole-second precision: a key registered at 12:00:00.400 signs requests created at 12:00:00
  if (createdMs < Math.floor(from / 1000) * 1000) return ['key_not_yet_valid'];
  if (createdMs >= to) return ['key_expired'];
  if (key.status === 'rotated') {
    const until = Date.parse(key.overlapUntil);
    if (!Number.isFinite(until) || createdMs >= until) return ['key_rotated_out'];
  }
  return [];
}
```

- [ ] **Step 4: Run the tests to verify they pass** — `npx vitest run backend/agents/core/agent-identity` → PASS (signature 17 tests, benchmark 1, plus Task 2's). If a vector assertion fails, do **not** edit the fixture to match: the fixture was produced by exactly this code (ruling 4); find the byte difference (component order, quoting, trailing newline) in the implementation. Then the full unit command → only baseline failures.

- [ ] **Step 5: Commit**

```bash
git add backend/agents/core/agent-identity
git commit -m "feat(kya): RFC 9421-shaped Ed25519 request signatures — canonical subset, smuggling and algorithm-confusion refusals, window, key status at created, self-generated vectors

Co-Authored-By: Claude Opus 5.6 <noreply@anthropic.com>"
```

---

### Task 4: Core mandates — canonical principal-signed mandates and revocation statements, scope, the pure cumulative-spend reservation

**Amendments (controller, 2026-12-23; binding, they override the code and text below where they differ):**
- Fields must be real strings: test that a one-item array and a number are refused for `credentialId`, `agentId` and `mandateId`.

**Implementer:** opus.

**Files:**
- Create: `backend/agents/core/agent-identity/mandate.js`
- Test (create): `backend/agents/core/agent-identity/__tests__/mandate.test.js`

**Interfaces:**
- Consumes: `canonicalJson` (`safety/governance/canonical-json.js:10`), `isIsoTs` (`account-security/fields.js:12`), `NONCE_RE` (Task 3), `signBytes` (Task 3), `publicKeyObjectOf`, `testKey` (Task 2).
- Produces: `MANDATE_VERSION = 1`, `MANDATE_DOMAIN_TAG = 'kya-mandate-v1'`, `REVOCATION_DOMAIN_TAG = 'kya-mandate-revocation-v1'`, `MANDATE_LIMITS = { maxCapCents: 10000000, maxLifetimeMs: 90 d, maxScopeEntries: 50, maxReservations: 500, futureSkewMs: 5000 }`, `MANDATE_KEYS`, `REVOCATION_KEYS`, `validateMandateDocument(doc, { currencies, categories, nowMs? }) → codes[]`, `mandateCanonical(doc) → string`, `canonicalMandateBytes(doc) → Buffer`, `mandateDigest(doc) → hex`, `validateRevocation(doc) → codes[]`, `canonicalRevocationBytes(doc) → Buffer`, `scopeCodes(storedMandate, { agentId, amountCents, currency, counterparty, category, atMs }) → codes[]` (stored mandate shape: `{ status, agentId, issuedAt, expiresAt, scope: { currency, perPurchaseCapCents, cumulativeCapCents, counterparties?, categories? } }`), `reserveSpend(state, { reservationId, amountCents, checkoutRef, requestId, at, maxReservations? }) → { codes, next: { spentCents, reservations } | null, reservation }` (pure; never mutates `state`).

- [ ] **Step 1: Write the failing test** — `__tests__/mandate.test.js`:

```js
// plan K1 Task 4 (R7): canonical mandates and revocations, principal signatures, scope, the cumulative-cap reservation.
import { describe, it, expect } from 'vitest';
import { verify } from 'crypto';
import {
  validateMandateDocument, canonicalMandateBytes, mandateDigest, mandateCanonical, validateRevocation, canonicalRevocationBytes,
  scopeCodes, reserveSpend, MANDATE_LIMITS
} from '../mandate.js';
import { signBytes } from '../signing.js';
import { publicKeyObjectOf } from '../jwk.js';
import { testKey } from './helpers.js';

const CUR = ['EUR', 'GBP', 'USD'];
const CAT = ['books', 'electronics', 'home', 'toys'];
const doc = (over = {}) => ({ v: 1, credentialId: 'KPC-AAAAAAAAAAAAAAAA', agentId: 'KAG-AAAAAAAAAAAAAAAA', currency: 'USD', perPurchaseCapCents: 15000, cumulativeCapCents: 50000, categories: ['electronics', 'home'], issuedAt: '2026-12-21T12:00:00.000Z', expiresAt: '2027-01-20T12:00:00.000Z', nonce: 'bWFuZGF0ZS0wMDAwMDAwMDAx', ...over });
const NOW = Date.parse('2026-12-22T00:00:00.000Z');

describe('mandate documents', () => {
  it('a well-formed v1 mandate validates; time codes only with nowMs', () => {
    expect(validateMandateDocument(doc(), { currencies: CUR, categories: CAT })).toEqual([]);
    expect(validateMandateDocument(doc(), { currencies: CUR, categories: CAT, nowMs: NOW })).toEqual([]);
    expect(validateMandateDocument(doc(), { currencies: CUR, categories: CAT, nowMs: Date.parse('2027-01-21T00:00:00.000Z') })).toEqual(['mandate_expired']);
    expect(validateMandateDocument(doc(), { currencies: CUR, categories: CAT, nowMs: Date.parse('2026-12-21T11:59:54.000Z') })).toEqual(['mandate_not_yet_valid']);
  });
  it('the fixed number format: integer cents only (no floats, no strings, no zero), per-purchase <= cumulative', () => {
    for (const bad of [{ perPurchaseCapCents: 150.5 }, { perPurchaseCapCents: '15000' }, { perPurchaseCapCents: 0 }, { cumulativeCapCents: MANDATE_LIMITS.maxCapCents + 1 }, { perPurchaseCapCents: 60000 }]) {
      expect(validateMandateDocument(doc(bad), { currencies: CUR, categories: CAT }), JSON.stringify(bad)).toEqual(['mandate_invalid']);
    }
  });
  it('ISO-8601 UTC milliseconds only, bounded lifetime, sorted unique scope lists, a known currency and category', () => {
    for (const bad of [{ issuedAt: '2026-12-21T12:00:00Z' }, { expiresAt: '2026-12-21T11:00:00.000Z' }, { expiresAt: '2027-12-21T12:00:00.000Z' }, { categories: ['home', 'electronics'] }, { categories: ['home', 'home'] }, { categories: ['weapons'] }, { categories: [] }, { currency: 'usd' }, { currency: 'JPY' }, { nonce: 'short' }, { v: 2 }, { extra: 1 }]) {
      expect(validateMandateDocument(doc(bad), { currencies: CUR, categories: CAT }), JSON.stringify(bad)).toEqual(['mandate_invalid']);
    }
    const { categories, ...noScope } = doc();
    expect(validateMandateDocument(noScope, { currencies: CUR, categories: CAT })).toEqual(['mandate_invalid']);
    expect(validateMandateDocument(doc({ categories: undefined, counterparties: ['SLR-A', 'SLR-B'] }), { currencies: CUR, categories: CAT })).toEqual([]);
  });
  it('canonical bytes: key order never matters, the domain tag separates mandates from revocations', () => {
    const reversed = Object.fromEntries(Object.entries(doc()).reverse());
    expect(mandateCanonical(reversed)).toBe(mandateCanonical(doc()));
    expect(mandateDigest(reversed)).toBe(mandateDigest(doc()));
    expect(canonicalMandateBytes(doc()).toString()).toMatch(/^kya-mandate-v1\n\{"agentId":/);
    const k = testKey('principal-1');
    const sig = signBytes(k.privateKey, canonicalMandateBytes(doc()));
    expect(verify(null, canonicalMandateBytes(reversed), publicKeyObjectOf(k.publicJwk), Buffer.from(sig, 'base64url'))).toBe(true);
    expect(verify(null, canonicalMandateBytes(doc({ cumulativeCapCents: 50001 })), publicKeyObjectOf(k.publicJwk), Buffer.from(sig, 'base64url'))).toBe(false);
    const st = { v: 1, mandateId: 'KMD-AAAAAAAAAAAAAAAA', credentialId: 'KPC-AAAAAAAAAAAAAAAA', revokedAt: '2026-12-22T00:00:00.000Z', nonce: 'cmV2b2tlLTAwMDAwMDAwMDAx' };
    expect(validateRevocation(st)).toEqual([]);
    expect(validateRevocation({ ...st, extra: 1 })).toEqual(['statement_invalid']);
    expect(canonicalRevocationBytes(st).toString().startsWith('kya-mandate-revocation-v1\n')).toBe(true);
    expect(verify(null, canonicalRevocationBytes(st), publicKeyObjectOf(k.publicJwk), Buffer.from(sig, 'base64url'))).toBe(false);
  });
});

describe('scope', () => {
  const m = (over = {}) => ({ status: 'active', agentId: 'KAG-AAAAAAAAAAAAAAAA', issuedAt: '2026-12-21T12:00:00.000Z', expiresAt: '2027-01-20T12:00:00.000Z', scope: { currency: 'USD', perPurchaseCapCents: 15000, cumulativeCapCents: 50000, categories: ['electronics'] }, ...over });
  const q = (over = {}) => ({ agentId: 'KAG-AAAAAAAAAAAAAAAA', amountCents: 4599, currency: 'USD', counterparty: 'SLR-A', category: 'electronics', atMs: NOW, ...over });
  it('in scope', () => expect(scopeCodes(m(), q())).toEqual([]));
  it('every out-of-scope dimension has its code', () => {
    expect(scopeCodes(m({ status: 'revoked' }), q())).toEqual(['mandate_revoked']);
    expect(scopeCodes(m(), q({ atMs: Date.parse('2027-01-20T12:00:00.000Z') }))).toEqual(['mandate_expired']);
    expect(scopeCodes(m(), q({ agentId: 'KAG-BBBBBBBBBBBBBBBB' }))).toEqual(['mandate_agent_mismatch']);
    expect(scopeCodes(m(), q({ currency: 'EUR' }))).toEqual(['currency_mismatch']);
    expect(scopeCodes(m(), q({ amountCents: 15001 }))).toEqual(['over_per_purchase_cap']);
    expect(scopeCodes(m(), q({ category: 'toys' }))).toEqual(['category_out_of_scope']);
    const both = m({ scope: { currency: 'USD', perPurchaseCapCents: 15000, cumulativeCapCents: 50000, categories: ['electronics'], counterparties: ['SLR-B'] } });
    expect(scopeCodes(both, q({ counterparty: 'SLR-B' }))).toEqual([]);
    expect(scopeCodes(both, q({ category: 'toys', counterparty: 'SLR-B' }))).toEqual(['category_out_of_scope']);
    expect(scopeCodes(both, q())).toEqual(['counterparty_out_of_scope']);
    expect(scopeCodes(both, q({ category: 'toys' }))).toEqual(['counterparty_out_of_scope', 'category_out_of_scope']);
  });
});

describe('cumulative spend reservation (pure)', () => {
  const base = { spentCents: 0, reservations: {}, cumulativeCapCents: 1000 };
  it('never exceeds the cap; idempotent per reservation id; conflicts and fullness are refused', () => {
    let st = base; let ok = 0;
    for (let i = 0; i < 50; i++) { const r = reserveSpend(st, { reservationId: `KRS-${i}`, amountCents: 30, checkoutRef: `c${i}`, requestId: 'KRQ-X', at: 'T' }); if (r.next) { st = { ...st, ...r.next }; ok++; } else expect(r.codes).toEqual(['cumulative_cap_exceeded']); }
    expect(ok).toBe(33); expect(st.spentCents).toBe(990);
    expect(reserveSpend(st, { reservationId: 'KRS-0', amountCents: 30 }).codes).toEqual(['reservation_existing']);
    expect(reserveSpend(st, { reservationId: 'KRS-0', amountCents: 31 }).codes).toEqual(['idempotency_conflict']);
    const one = { reservationId: 'KRS-S', amountCents: 10, counterparty: 'CP-A', category: 'home' };
    const s1 = { ...base, ...reserveSpend(base, one).next };
    expect(reserveSpend(s1, one).codes).toEqual(['reservation_existing']);
    for (const diff of [{ amountCents: 11 }, { counterparty: 'CP-B' }, { category: 'toys' }]) expect(reserveSpend(s1, { ...one, ...diff }).codes).toEqual(['idempotency_conflict']);
    expect(reserveSpend({ ...base, reservations: { a: { amountCents: 1 } } }, { reservationId: 'b', amountCents: 1, maxReservations: 1 }).codes).toEqual(['reservations_full']);
    expect(base.spentCents).toBe(0);   // never mutated
  });
});
```

- [ ] **Step 2: Run it to make sure it fails** — `npx vitest run backend/agents/core/agent-identity/__tests__/mandate.test.js` → FAIL (`mandate.js` missing).

- [ ] **Step 3: Implement** `mandate.js` (rulings 13–14):

```js
// backend/agents/core/agent-identity/mandate.js
/** Principal-signed mandates and revocation statements (spec §5, plan K1 R7, rulings 13-14). Canonical JSON = the safety
 *  core's canonicalJson (sorted keys, no whitespace) over a validated value domain: integers only (amounts in cents), ISO-8601
 *  UTC milliseconds, sorted de-duplicated scope lists — so two equal mandates always serialise to the same bytes. Signed bytes
 *  carry a domain tag (a mandate signature can never be replayed as a revocation, or the reverse). Scope checks and the
 *  cumulative spend reservation are pure; the service serialises them per mandate under a lock. */
import { createHash } from 'crypto';
import { canonicalJson } from '../safety/governance/canonical-json.js';
import { isIsoTs } from '../account-security/fields.js';
import { NONCE_RE } from './signature-base.js';

export const MANDATE_VERSION = 1;
export const MANDATE_DOMAIN_TAG = 'kya-mandate-v1';
export const REVOCATION_DOMAIN_TAG = 'kya-mandate-revocation-v1';
export const MANDATE_LIMITS = Object.freeze({ maxCapCents: 10000000, maxLifetimeMs: 90 * 86400000, maxScopeEntries: 50, maxReservations: 500, futureSkewMs: 5000 });
export const MANDATE_KEYS = Object.freeze(['v', 'credentialId', 'agentId', 'currency', 'perPurchaseCapCents', 'cumulativeCapCents', 'counterparties', 'categories', 'issuedAt', 'expiresAt', 'nonce']);
const OPTIONAL = new Set(['counterparties', 'categories']);
export const REVOCATION_KEYS = Object.freeze(['v', 'mandateId', 'credentialId', 'revokedAt', 'nonce']);
const REF_RE = /^[A-Z]{2,4}-[A-P]{16}$/;
const CURRENCY_RE = /^[A-Z]{3}$/;
const SCOPE_ENTRY_RE = /^[A-Za-z0-9_:.-]{1,64}$/;
const isPlain = (o) => o !== null && typeof o === 'object' && !Array.isArray(o) && Object.getPrototypeOf(o) === Object.prototype;
const isCents = (n) => Number.isSafeInteger(n) && n >= 1 && n <= MANDATE_LIMITS.maxCapCents;
const sortedUnique = (a) => a.every((x, i) => i === 0 || a[i - 1] < x);

function scopeList(list, allowed) {
  if (list === undefined) return true;
  return Array.isArray(list) && list.length >= 1 && list.length <= MANDATE_LIMITS.maxScopeEntries
    && list.every(x => typeof x === 'string' && SCOPE_ENTRY_RE.test(x) && (!allowed || allowed.includes(x))) && sortedUnique(list);
}

/** [] when the document is a well-formed v1 mandate; ['mandate_invalid'] otherwise; with nowMs also the time codes. */
export function validateMandateDocument(doc, { currencies, categories, nowMs = null } = {}) {
  if (!isPlain(doc)) return ['mandate_invalid'];
  const keys = Object.keys(doc);
  if (keys.some(k => !MANDATE_KEYS.includes(k)) || MANDATE_KEYS.some(k => !OPTIONAL.has(k) && !Object.hasOwn(doc, k))) return ['mandate_invalid'];
  const ok = doc.v === MANDATE_VERSION && typeof doc.credentialId === 'string' && REF_RE.test(doc.credentialId) && typeof doc.agentId === 'string' && REF_RE.test(doc.agentId)
    && typeof doc.currency === 'string' && CURRENCY_RE.test(doc.currency) && (!currencies || currencies.includes(doc.currency))
    && isCents(doc.perPurchaseCapCents) && isCents(doc.cumulativeCapCents) && doc.perPurchaseCapCents <= doc.cumulativeCapCents
    && (doc.counterparties !== undefined || doc.categories !== undefined)
    && scopeList(doc.counterparties, null) && scopeList(doc.categories, categories)
    && isIsoTs(doc.issuedAt) && isIsoTs(doc.expiresAt)
    && Date.parse(doc.expiresAt) > Date.parse(doc.issuedAt) && Date.parse(doc.expiresAt) - Date.parse(doc.issuedAt) <= MANDATE_LIMITS.maxLifetimeMs
    && typeof doc.nonce === 'string' && NONCE_RE.test(doc.nonce);
  if (!ok) return ['mandate_invalid'];
  if (nowMs === null) return [];
  const codes = [];
  if (Date.parse(doc.issuedAt) > nowMs + MANDATE_LIMITS.futureSkewMs) codes.push('mandate_not_yet_valid');
  if (Date.parse(doc.expiresAt) <= nowMs) codes.push('mandate_expired');
  return codes;
}

export const mandateCanonical = (doc) => canonicalJson(doc);
export const canonicalMandateBytes = (doc) => Buffer.from(`${MANDATE_DOMAIN_TAG}\n${canonicalJson(doc)}`, 'utf8');
export const mandateDigest = (doc) => createHash('sha256').update(canonicalJson(doc), 'utf8').digest('hex');

export function validateRevocation(doc) {
  if (!isPlain(doc)) return ['statement_invalid'];
  const keys = Object.keys(doc).sort().join(',');
  if (keys !== [...REVOCATION_KEYS].sort().join(',')) return ['statement_invalid'];
  const ok = doc.v === MANDATE_VERSION && typeof doc.mandateId === 'string' && REF_RE.test(doc.mandateId) && typeof doc.credentialId === 'string' && REF_RE.test(doc.credentialId)
    && isIsoTs(doc.revokedAt) && typeof doc.nonce === 'string' && NONCE_RE.test(doc.nonce);
  return ok ? [] : ['statement_invalid'];
}
export const canonicalRevocationBytes = (doc) => Buffer.from(`${REVOCATION_DOMAIN_TAG}\n${canonicalJson(doc)}`, 'utf8');

/** Scope of one purchase against a stored mandate (status, time, agent, currency, per-purchase cap, counterparty/category).
 *  The cumulative cap is reserveSpend's (it needs the serialised state). */
export function scopeCodes(m, { agentId, amountCents, currency, counterparty, category, atMs }) {
  // An agent that does not hold the mandate learns nothing else about it.
  if (agentId !== m.agentId) return ['mandate_agent_mismatch'];
  const codes = [];
  if (m.status === 'revoked') codes.push('mandate_revoked');
  if (atMs >= Date.parse(m.expiresAt)) codes.push('mandate_expired');
  if (atMs < Date.parse(m.issuedAt) - MANDATE_LIMITS.futureSkewMs) codes.push('mandate_not_yet_valid');
  if (currency !== m.scope.currency) codes.push('currency_mismatch');
  if (amountCents > m.scope.perPurchaseCapCents) codes.push('over_per_purchase_cap');
  const cps = m.scope.counterparties; const cats = m.scope.categories;
  // Every list the principal signed narrows the mandate; a second list never widens it.
  if (Array.isArray(cps) && !cps.includes(counterparty)) codes.push('counterparty_out_of_scope');
  if (Array.isArray(cats) && !cats.includes(category)) codes.push('category_out_of_scope');
  return codes;
}

/** Pure cumulative-spend reservation. Idempotent per reservationId: the same purchase (amount, counterparty, category)
 *  again is `reservation_existing` (no second spend); any difference is `idempotency_conflict`. Never mutates `state`. */
export function reserveSpend(state, { reservationId, amountCents, counterparty, category, checkoutRef, requestId, at, maxReservations = MANDATE_LIMITS.maxReservations }) {
  const reservations = state.reservations || {};
  const existing = reservations[reservationId];
  const same = existing && existing.amountCents === amountCents && existing.counterparty === counterparty && existing.category === category;
  if (existing) return same ? { codes: ['reservation_existing'], next: null, reservation: existing } : { codes: ['idempotency_conflict'], next: null, reservation: null };
  if (Object.keys(reservations).length >= maxReservations) return { codes: ['reservations_full'], next: null, reservation: null };
  const spent = Number(state.spentCents) || 0;
  if (spent + amountCents > state.cumulativeCapCents) return { codes: ['cumulative_cap_exceeded'], next: null, reservation: null };
  const reservation = { amountCents, counterparty, category, checkoutRef, requestId, at };
  return { codes: ['reservation_ok'], next: { spentCents: spent + amountCents, reservations: { ...reservations, [reservationId]: reservation } }, reservation };
}
```

- [ ] **Step 4: Run the tests to verify they pass** — `npx vitest run backend/agents/core/agent-identity` → PASS (mandate 7 tests; the boundary test now also scans `mandate.js` and allows its `canonical-json.js` / `fields.js` imports). Then the full unit command → only baseline failures.

- [ ] **Step 5: Commit**

```bash
git add backend/agents/core/agent-identity
git commit -m "feat(kya): principal-signed mandates — canonical JSON with integer cents, domain-tagged signatures, scope checks, pure cumulative-spend reservation

Co-Authored-By: Claude Opus 5.6 <noreply@anthropic.com>"
```

---

### Task 5: Private topics, the KYA wiring constants, `KYA_HASH_KEY` resolution, ids, the keyed lock, the whitelisting stores, the event payloads and publisher, the Payments ↔ KYA separation test

**Amendments (controller, 2026-12-23; binding, they override the code and text below where they differ):**
- `ids.js` builders refuse a missing or non-string part (`id_seed_invalid`): test `operatorIdFor(undefined)` and `agentIdFor('KOP-…', '')`.
- The registry store covers six tables (ground truth is separate): correct the "seven" comment. Test that every store's rows keep `runId` and `simulated`.

**Implementer:** sonnet.

**Files:**
- Modify: `backend/streaming/private-topics.js` (`:8-12`), `backend/streaming/__tests__/private-topics.test.js` (`:26`)
- Create: `backend/services/kya/constants.js`, `hash-key.js`, `ids.js`, `keyed-lock.js`, `stores.js`, `events.js`
- Test (create): `backend/services/kya/__tests__/wiring.test.js`, `stores.test.js`, `domain-separation.test.js`

**Interfaces:**
- Consumes (Tasks 1–2): `KYA_TABLES` (`tables.js`), `letterIdFor`, `randomLetterId`, `letterIdRe` (`agent-identity/ids.js`), `HASH_SECRET_RE`, `createKeyedHasher` (`agent-identity/hashing.js`); `RUN_ID_RE` (`account-security/event-schema.js:12`), `assertField`, `rowData`, `queryAllByRun`, `queryAllWhere`, `errorCode` (`fields.js`), `CODE_RE`, `TS_RE` (`services/ato/constants.js:24-25`).
- Produces:
  - `private-topics.js`: `KYA_REQUESTS_TOPIC = 'kya.requests'`, `KYA_REGISTRY_TOPIC = 'kya.registry'`, both in `PRIVATE_TOPICS`.
  - `constants.js`: re-exports of the two topics, `RUN_ID_RE`, `errorCode`, `CODE_RE`, `TS_RE`; `ID_PREFIXES`, `OPERATOR_ID_RE`, `AGENT_ID_RE`, `KEY_REF_RE`, `CREDENTIAL_ID_RE`, `MANDATE_ID_RE`, `REQUEST_ID_RE`, `INGRESS_BASE = '/api/kya/agent'`, `KYA_API_BASE`, `MONITOR_GROUP = 'kya-ingestion'`, `SIM_RUN_PREFIX = 'KSIM-'`, `SIM_RUN_ID_RE`, `SIM_RUN_HEADER = 'x-kya-sim-run'`, `OPERATOR_STATUSES`, `AGENT_STATUSES`, `CREDENTIAL_STATUSES`, `MANDATE_STATUSES`, `CURRENCIES`, `CATEGORIES`, `AGENT_PURPOSES`, `COUNTRIES`, `ANALYST_REASONS`, `OPERATOR_REVOKE_REASONS`, `SECOND_REVIEW_TTL_MS`, `KYA_AUDIT_TYPES`.
  - `hash-key.js`: `resolveKyaHashKey(env) → { ok: false, reason } | { ok: true, keyId, secret (non-enumerable) }`.
  - `ids.js`: `operatorIdFor(rootThumbprint)`, `agentIdFor(operatorId, agentRef)`, `keyRefFor(thumbprint)`, `credentialIdFor(thumbprint)`, `mandateIdFor(digestHex)`, `reservationIdFor(mandateId, checkoutRef)`, `newRequestId()`, `newEventId()`, `signatureAgentFor(origin, operatorId) → '"<origin>/api/kya/operators/<id>/key-directory"'`, `CLIENT_REF_RE`.
  - `keyed-lock.js`: `createKeyedLock() → withLock(key, fn)` (+ `withLock.size()`).
  - `stores.js`: `STORE_FIELDS`, `whitelistRow(table, row)`, `KyaStore({ getDb, table })` (`get`, `put` (upsert), `update` (existing only), `listByRun`, `listWhere(field, value)`, `listSince(sinceIso, limit) → { rows, truncated }`, `delete`), `createKyaStores({ getDb }) → { operators, agents, keys, credentials, mandates, requests }`.
  - `events.js`: `REGISTRY_EVENT_TYPES`, `REGISTRY_EVENT_KEYS`, `REQUEST_EVENT_KEYS`, `registryEvent(fields)`, `requestEvent(row, extra)`, `KyaPublisher({ getStreaming, log })` (`publishRegistry`, `publishRequest`, `status()`).

- [ ] **Step 1: Write the failing tests.** `wiring.test.js`:

```js
// plan K1 Task 5 (R8, rulings 15-16): topics derive from the privacy guard and are private; the one KYA_HASH_KEY rule (no
// fallback, secret non-enumerable); ids are hash-derived letter ids; the keyed lock serialises one key only; events carry
// whitelisted fields only.
import { describe, it, expect } from 'vitest';
import { PRIVATE_TOPICS, isPrivateTopic } from '../../../streaming/private-topics.js';
import { KYA_REQUESTS_TOPIC, KYA_REGISTRY_TOPIC, OPERATOR_ID_RE, AGENT_ID_RE, KEY_REF_RE, MANDATE_ID_RE, REQUEST_ID_RE, SIM_RUN_ID_RE, CATEGORIES, CURRENCIES } from '../constants.js';
import { resolveKyaHashKey } from '../hash-key.js';
import { operatorIdFor, agentIdFor, keyRefFor, credentialIdFor, mandateIdFor, reservationIdFor, newRequestId, signatureAgentFor } from '../ids.js';
import { createKeyedLock } from '../keyed-lock.js';
import { registryEvent, requestEvent, REGISTRY_EVENT_KEYS, REQUEST_EVENT_KEYS, KyaPublisher } from '../events.js';

describe('KYA wiring', () => {
  it('kya.requests and kya.registry are private topics, derived from the streaming module', () => {
    expect([KYA_REQUESTS_TOPIC, KYA_REGISTRY_TOPIC]).toEqual(['kya.requests', 'kya.registry']);
    for (const t of [KYA_REQUESTS_TOPIC, KYA_REGISTRY_TOPIC]) { expect(isPrivateTopic(t)).toBe(true); expect(PRIVATE_TOPICS).toContain(t); }
  });
  it('KYA_HASH_KEY: required, 64 hex, no fallback to any other secret, never enumerable', () => {
    expect(resolveKyaHashKey({})).toEqual({ ok: false, reason: 'hash_key_missing' });
    expect(resolveKyaHashKey({ PAYMENTS_HASH_KEY: 'ab'.repeat(32) })).toEqual({ ok: false, reason: 'hash_key_missing' });
    expect(resolveKyaHashKey({ KYA_HASH_KEY: 'xyz' })).toEqual({ ok: false, reason: 'hash_key_invalid' });
    const r = resolveKyaHashKey({ KYA_HASH_KEY: ` ${'ab'.repeat(32)} ` });
    expect(r.ok).toBe(true);
    expect(r.secret).toBe('ab'.repeat(32));
    expect(JSON.stringify(r)).not.toContain('abab');
    expect(Object.keys(r)).toEqual(['ok', 'keyId']);
  });
  it('ids are pure functions of what they name, in the letter grammar', () => {
    const kid = 'H3kMH6EYvuvcQEMc6EjqWoWSjP87GzGLT4HkK2nF-1Q';
    const op = operatorIdFor(kid);
    expect(OPERATOR_ID_RE.test(op)).toBe(true);
    expect(AGENT_ID_RE.test(agentIdFor(op, 'agent_ref_1'))).toBe(true);
    expect(agentIdFor(op, 'agent_ref_1')).toBe(agentIdFor(op, 'agent_ref_1'));
    expect(KEY_REF_RE.test(keyRefFor(kid))).toBe(true);
    expect(keyRefFor(kid)).not.toContain(kid.slice(0, 8));
    expect(credentialIdFor(kid)).toMatch(/^KPC-[A-P]{16}$/);
    expect(MANDATE_ID_RE.test(mandateIdFor('ab'.repeat(32)))).toBe(true);
    expect(reservationIdFor('KMD-A', 'r1')).not.toBe(reservationIdFor('KMD-A', 'r2'));
    expect(REQUEST_ID_RE.test(newRequestId())).toBe(true);
    expect(signatureAgentFor('http://localhost:3001', op)).toBe(`"http://localhost:3001/api/kya/operators/${op}/key-directory"`);
    expect(SIM_RUN_ID_RE.test('KSIM-3030_20261221T1200')).toBe(true);
    expect(SIM_RUN_ID_RE.test('PSIM-3030_20261221T1200')).toBe(false);
    expect(CATEGORIES).toEqual([...CATEGORIES].sort());
    expect(CURRENCIES).toEqual([...CURRENCIES].sort());
  });
  it('the keyed lock is FIFO per key and leaves other keys free', async () => {
    const lock = createKeyedLock();
    const order = [];
    const slow = (tag, ms) => () => new Promise(r => setTimeout(() => { order.push(tag); r(tag); }, ms));
    await Promise.all([lock('a', slow('a1', 20)), lock('a', slow('a2', 1)), lock('b', slow('b1', 5))]);
    expect(order).toEqual(['b1', 'a1', 'a2']);
    expect(lock.size()).toBe(0);
    await expect(lock('c', async () => { throw new Error('x'); })).rejects.toThrow('x');
    expect(await lock('c', async () => 'next')).toBe('next');   // a failure releases the key
  });
  it('events: whitelisted keys only; publishing never throws and is counted', async () => {
    const e = registryEvent({ type: 'mandate.created', ts: '2026-12-21T12:00:00.000Z', mandateId: 'KMD-AAAAAAAAAAAAAAAA', status: 'active', codes: [], principalHash: 'kpr_x', scope: { a: 1 } });
    expect(Object.keys(e).every(k => REGISTRY_EVENT_KEYS.includes(k))).toBe(true);
    expect(e).not.toHaveProperty('principalHash');
    expect(() => registryEvent({ type: 'mandate.renamed' })).toThrow(/registry_event_type_unknown/);
    const r = requestEvent({ requestId: 'KRQ-AAAAAAAAAAAAAAAA', keyId: 'k', nonceHash: 'knc_x', verdict: 'verified', codes: [] });
    expect(Object.keys(r).every(k => REQUEST_EVENT_KEYS.includes(k))).toBe(true);
    expect(r).not.toHaveProperty('keyId');
    const sent = [];
    const ok = new KyaPublisher({ getStreaming: () => ({ produce: async (t, k, v) => { sent.push([t, k, v.type]); } }) });
    ok.publishRegistry(e);
    const bad = new KyaPublisher({ getStreaming: () => ({ produce: async () => { throw Object.assign(new Error('down'), { code: 'KAFKA_DOWN' }); } }) });
    bad.publishRequest(r);
    const none = new KyaPublisher({ getStreaming: () => null });
    none.publishRequest(r);
    await new Promise(res => setTimeout(res, 5));
    expect(sent).toEqual([['kya.registry', 'kya', 'mandate.created']]);
    expect(bad.status()).toMatchObject({ failed: 1, lastFailureCode: 'KAFKA_DOWN' });
    expect(none.status()).toMatchObject({ skipped: 1 });
  });
});
```

`stores.test.js`:

```js
// plan K1 Task 5 (R8, ruling 15): every table is written with its fixed field list — a raw principal id, a legal name or a
// private-key member never reaches db_ops; JWKs are stored as { kty, crv, x }; reads are exhaustive or ts-bounded.
import { describe, it, expect } from 'vitest';
import { fakeQueryDb } from '../../../evaluation/shared/memory-query-db.js';
import { createKyaStores, whitelistRow, STORE_FIELDS } from '../stores.js';
import { KYA_TABLES } from '../tables.js';

describe('KYA stores', () => {
  it('cover the six registry/log tables (ground truth has its own module, simulator only)', () => {
    expect(Object.keys(STORE_FIELDS).sort()).toEqual(Object.keys(KYA_TABLES).filter(t => t !== 'kya_ground_truth').sort());
    for (const fields of Object.values(STORE_FIELDS)) { expect(fields).toContain('runId'); expect(fields).toContain('simulated'); }
  });
  it('drop anything outside the field list, and the private member of a JWK', async () => {
    const db = fakeQueryDb(); const s = createKyaStores({ getDb: () => db });
    await s.keys.put({ keyId: 'kid', keyRef: 'KKY-A', publicJwk: { kty: 'OKP', crv: 'Ed25519', x: 'X', d: 'SECRET' }, privateKey: 'pem', status: 'active', runId: 'R', simulated: true });
    expect(await s.keys.get('kid')).toEqual({ keyId: 'kid', keyRef: 'KKY-A', publicJwk: { kty: 'OKP', crv: 'Ed25519', x: 'X' }, status: 'active', runId: 'R', simulated: true });
    await s.operators.put({ operatorId: 'KOP-A', status: 'pending', legalName: 'Northwind', legalNameHash: 'kln_x', registryNumber: 'SR-1', runId: null, simulated: false });
    expect(JSON.stringify(await s.operators.get('KOP-A'))).not.toMatch(/Northwind|SR-1/);
    expect(whitelistRow('kya_principal_credentials', { credentialId: 'KPC-A', principalId: 'BYR-ABCDEFGHIJ', principalHash: 'kpr_x' })).toEqual({ credentialId: 'KPC-A', principalHash: 'kpr_x' });
    expect(whitelistRow('kya_requests', { requestId: 'KRQ-A', body: '{}', ip: '1.2.3.4', nonce: 'n', codes: [] })).toEqual({ requestId: 'KRQ-A', codes: [] });
    expect(() => whitelistRow('pay_checkouts', {})).toThrow(/kya_table_unknown/);
  });
  it('update never inserts; listWhere and listByRun are exhaustive; listSince is ts-bounded and flags truncation', async () => {
    const db = fakeQueryDb(); const s = createKyaStores({ getDb: () => db });
    await s.agents.update({ agentId: 'KAG-NONE', status: 'active' });
    expect(await s.agents.get('KAG-NONE')).toBeNull();
    for (let i = 0; i < 1500; i++) await s.agents.put({ agentId: `KAG-${i}`, operatorId: 'KOP-A', status: 'active', runId: 'R1', simulated: true });
    expect((await s.agents.listWhere('operatorId', 'KOP-A')).length).toBe(1500);
    expect((await s.agents.listByRun('R1')).length).toBe(1500);
    for (let i = 0; i < 5; i++) await s.requests.put({ requestId: `KRQ-${i}`, ts: `2026-12-21T12:0${i}:00.000Z`, verdict: 'verified', codes: [] });
    expect(await s.requests.listSince('2026-12-21T12:02:00.000Z', 2)).toMatchObject({ truncated: true });
    expect((await s.requests.listSince('2026-12-21T12:02:00.000Z', 10)).rows.length).toBe(3);
    expect(() => s.agents.listWhere("x' OR 1=1 --", 'a')).toThrow(/invalid field name/);
  });
});
```

`domain-separation.test.js` (R2, ruling 2):

```js
// plan K1 R2 / ruling 2: Payments behaviour cannot change through KYA — no KYA module (tests included) imports Payments code
// and no Payments module imports KYA code. The gateway composes both and is the only file allowed to import each.
import { describe, it, expect } from 'vitest';
import path from 'path';
import { readdirSync, readFileSync, statSync, existsSync } from 'fs';
import { BACKEND, findImports, resolveImport } from '../../../agents/core/account-security/__tests__/helpers/import-scan.js';

const KYA = ['services/kya', 'agents/core/agent-identity', 'evaluation/kya'].map(d => path.join(BACKEND, d));
const PAY = ['services/payments', 'agents/core/payment-risk', 'evaluation/payments'].map(d => path.join(BACKEND, d));
const under = (p, dirs) => dirs.some(d => p === d || p.startsWith(d + path.sep));
function walk(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const n of readdirSync(dir)) {
    const p = path.join(dir, n);
    if (n === 'node_modules') continue;
    if (statSync(p).isDirectory()) walk(p, out); else if (/\.(m?js|json)$/.test(n)) out.push(p);
  }
  return out;
}
const hits = (from, to) => from.flatMap(dir => walk(dir)).flatMap(f => findImports(readFileSync(f, 'utf8')).map(s => ({ f, to: resolveImport(f, s) })).filter(x => x.to && under(x.to, to)).map(x => `${path.relative(BACKEND, x.f)} -> ${path.relative(BACKEND, x.to)}`));

describe('Payments and KYA are separate', () => {
  it('scans real files on both sides (not vacuous)', () => {
    expect(KYA.flatMap(d => walk(d)).length).toBeGreaterThan(10);
    expect(PAY.flatMap(d => walk(d)).length).toBeGreaterThan(50);
  });
  it('no KYA file imports Payments code', () => expect(hits(KYA, PAY)).toEqual([]));
  it('no Payments file imports KYA code', () => expect(hits(PAY, KYA)).toEqual([]));
});
```

- [ ] **Step 2: Run them to make sure they fail** — `npx vitest run backend/services/kya/__tests__/wiring.test.js backend/services/kya/__tests__/stores.test.js backend/services/kya/__tests__/domain-separation.test.js` → FAIL (modules missing; `domain-separation` may pass already — it must still pass after every later task).

- [ ] **Step 3: Private topics.** In `backend/streaming/private-topics.js` replace `:12` (`export const PRIVATE_TOPICS = …`) with:

```js
/** Know Your Agent K1 (plan K1 R8, ruling 16): signed-request outcomes and registry lifecycle events (ids and codes only). */
export const KYA_REQUESTS_TOPIC = 'kya.requests';
export const KYA_REGISTRY_TOPIC = 'kya.registry';
export const PRIVATE_TOPICS = Object.freeze([AUTH_EVENTS_TOPIC, PAYMENTS_CHECKOUT_TOPIC, PAYMENTS_ISSUER_TOPIC, PAYMENTS_DISPUTES_TOPIC, KYA_REQUESTS_TOPIC, KYA_REGISTRY_TOPIC]);
```

and extend the file's header comment by one sentence ("and the KYA request / registry topics (ids and codes; private by rule, R8)"). In `streaming/__tests__/private-topics.test.js:26` change the pinned list to `['auth.events', 'payments.checkout', 'payments.issuer', 'payments.disputes', 'kya.requests', 'kya.registry']` and the test title to "auth.events, the three payments topics and the two KYA topics are private".

- [ ] **Step 4: Implement the wiring.** `constants.js`:

```js
// backend/services/kya/constants.js — KYA wiring constants, defined once (plan K1 Global Constraints F5). Topics derive from
// the streaming privacy guard; id grammars and codes come from the cores; nothing here is imported from Payments (ruling 2).
import { letterIdRe } from '../../agents/core/agent-identity/ids.js';
export { KYA_REQUESTS_TOPIC, KYA_REGISTRY_TOPIC } from '../../streaming/private-topics.js';
export { RUN_ID_RE } from '../../agents/core/account-security/event-schema.js';
export { errorCode } from '../../agents/core/account-security/fields.js';
export { CODE_RE, TS_RE } from '../ato/constants.js';

export const ID_PREFIXES = Object.freeze({
  operator: 'KOP-', agent: 'KAG-', key: 'KKY-', credential: 'KPC-', mandate: 'KMD-', request: 'KRQ-', reservation: 'KRS-', event: 'KEV-'
});
export const OPERATOR_ID_RE = letterIdRe(ID_PREFIXES.operator);
export const AGENT_ID_RE = letterIdRe(ID_PREFIXES.agent);
export const KEY_REF_RE = letterIdRe(ID_PREFIXES.key);
export const CREDENTIAL_ID_RE = letterIdRe(ID_PREFIXES.credential);
export const MANDATE_ID_RE = letterIdRe(ID_PREFIXES.mandate);
export const REQUEST_ID_RE = letterIdRe(ID_PREFIXES.request);

export const INGRESS_BASE = '/api/kya/agent';
export const KYA_API_BASE = '/api/kya';
export const MONITOR_GROUP = 'kya-ingestion';       // KafkaJS groups kya-ingestion-kya-requests / kya-ingestion-kya-registry
export const SIM_RUN_PREFIX = 'KSIM-';
export const SIM_RUN_ID_RE = /^KSIM-\d{1,4}_\d{8}T\d{4}$/;
/** The simulator's run tag (plan K1 ruling 21): read only for rows that have no registry entity to inherit a run from. */
export const SIM_RUN_HEADER = 'x-kya-sim-run';

export const OPERATOR_STATUSES = Object.freeze(['pending', 'active', 'restricted', 'suspended']);
export const AGENT_STATUSES = Object.freeze(['active', 'retired']);
export const CREDENTIAL_STATUSES = Object.freeze(['active', 'revoked']);
export const MANDATE_STATUSES = Object.freeze(['active', 'revoked']);
export const CURRENCIES = Object.freeze(['EUR', 'GBP', 'USD']);
export const CATEGORIES = Object.freeze(['books', 'digital_goods', 'electronics', 'fashion', 'gift_cards', 'grocery', 'home', 'tickets', 'toys']);
export const AGENT_PURPOSES = Object.freeze(['gift_shopping', 'price_tracking', 'reordering', 'shopping']);
export const COUNTRIES = Object.freeze(['CA', 'DE', 'FR', 'GB', 'IE', 'IR', 'KP', 'NL', 'RU', 'US']);
/** Analyst reasons (codes only, stored on the row and the audit entry). */
export const ANALYST_REASONS = Object.freeze(['kyb_verified', 'kyb_override_documented', 'abuse_reports', 'verification_failures', 'key_compromise_suspected', 'sanctions_review', 'business_closed', 'appeal_upheld', 'other_documented']);
export const OPERATOR_REVOKE_REASONS = Object.freeze(['key_compromised', 'key_retired', 'agent_retired', 'other']);
/** Plan K1 ruling 11: a first approval waits this long for its second reviewer. */
export const SECOND_REVIEW_TTL_MS = 24 * 3600 * 1000;
export const KYA_AUDIT_TYPES = Object.freeze({
  approvalRecorded: 'kya.operator_approval_recorded', activated: 'kya.operator_activated', restricted: 'kya.operator_restricted',
  suspended: 'kya.operator_suspended', reinstated: 'kya.operator_reinstated', keyRevoked: 'kya.key_revoked'
});
```

`hash-key.js`:

```js
// backend/services/kya/hash-key.js — the one KYA_HASH_KEY rule (plan K1 R8, R14): exactly 64 hex characters after trimming;
// missing -> hash_key_missing, malformed -> hash_key_invalid; NO fallback to any other secret (not PAYMENTS_HASH_KEY, not
// ATO's). The secret is a non-enumerable property: logging, spreading or JSON-serialising the result cannot leak it.
import { HASH_SECRET_RE, createKeyedHasher } from '../../agents/core/agent-identity/hashing.js';

export function resolveKyaHashKey(env = process.env) {
  const raw = env?.KYA_HASH_KEY;
  if (raw === undefined || raw === null || String(raw).trim() === '') return { ok: false, reason: 'hash_key_missing' };
  const secret = String(raw).trim();
  if (!HASH_SECRET_RE.test(secret)) return { ok: false, reason: 'hash_key_invalid' };
  const result = { ok: true, keyId: createKeyedHasher(secret).keyId };
  Object.defineProperty(result, 'secret', { value: secret, enumerable: false, writable: false });
  return result;
}
```

`ids.js`:

```js
// backend/services/kya/ids.js — every KYA identifier (plan K1 ruling 15). Registry ids are pure functions of what they name
// (idempotent writes); request and event ids are random. All bodies are 16 letters A-P (core ids.js).
import { letterIdFor, randomLetterId } from '../../agents/core/agent-identity/ids.js';
import { ID_PREFIXES } from './constants.js';

/** Every part must be a non-empty string: a missing part would otherwise give a valid id shared by unrelated rows. */
function refId(prefix, kind, ...parts) {
  if (parts.some(p => typeof p !== 'string' || p === '')) throw Object.assign(new Error('id_seed_invalid'), { code: 'id_seed_invalid' });
  return letterIdFor(prefix, [kind, ...parts].join(':'));
}
export const operatorIdFor = (rootThumbprint) => refId(ID_PREFIXES.operator, 'operator', rootThumbprint);
export const agentIdFor = (operatorId, agentRef) => refId(ID_PREFIXES.agent, 'agent', operatorId, agentRef);
export const keyRefFor = (thumbprint) => refId(ID_PREFIXES.key, 'key', thumbprint);
export const credentialIdFor = (thumbprint) => refId(ID_PREFIXES.credential, 'credential', thumbprint);
export const mandateIdFor = (digestHex) => refId(ID_PREFIXES.mandate, 'mandate', digestHex);
export const reservationIdFor = (mandateId, checkoutRef) => refId(ID_PREFIXES.reservation, 'reservation', mandateId, checkoutRef);
export const newRequestId = () => randomLetterId(ID_PREFIXES.request);
export const newEventId = () => randomLetterId(ID_PREFIXES.event);
/** The Signature-Agent value an operator's agents must send (plan K1 ruling 18): a quoted URL naming the operator's key
 *  directory, served by the admin API (public keys are admin-only, spec §4). */
export const signatureAgentFor = (origin, operatorId) => `"${origin}/api/kya/operators/${operatorId}/key-directory"`;
/** The operator-chosen idempotency ref for an agent registration and the agent's checkout ref share one grammar. */
export const CLIENT_REF_RE = /^[A-Za-z0-9_-]{8,64}$/;
```

`keyed-lock.js`:

```js
// backend/services/kya/keyed-lock.js — per-key FIFO lock (plan K1 R7, ruling 14): fn runs after every earlier fn of the same
// key settled; different keys run freely. In-process only (single gateway, documented). KYA's own copy: Payments code is
// never imported (ruling 2); the shape equals services/payments/disputes/ids.js createKeyedLock.
export function createKeyedLock() {
  const tails = new Map();
  const withLock = async (key, fn) => {
    const prev = tails.get(key) ?? Promise.resolve();
    let release;
    const gate = new Promise((r) => { release = r; });
    const tail = prev.then(() => gate);
    tails.set(key, tail);
    await prev;
    try { return await fn(); } finally { release(); if (tails.get(key) === tail) tails.delete(key); }
  };
  withLock.size = () => tails.size;
  return withLock;
}
```

`stores.js`:

```js
// backend/services/kya/stores.js — the seven K1 tables behind one whitelisting store (plan K1 R8, ruling 15). A row is
// written with exactly its table's fields (anything else — a raw principal id, a legal name, a private key member — is
// dropped before db_ops sees it); reads are exhaustive (queryAllWhere) or ts-bounded. Every db_ops call is awaited.
import { assertField, rowData, queryAllByRun, queryAllWhere } from '../../agents/core/account-security/fields.js';
import { KYA_TABLES } from './tables.js';

export const STORE_FIELDS = Object.freeze({
  kya_operators: ['operatorId', 'status', 'legalNameHash', 'country', 'registryHash', 'domainHash', 'kyb', 'rootKeyRef', 'pendingApproval', 'history', 'createdAt', 'updatedAt', 'runId', 'simulated'],
  kya_agents: ['agentId', 'operatorId', 'agentRef', 'purpose', 'categories', 'status', 'createdAt', 'updatedAt', 'runId', 'simulated'],
  kya_keys: ['keyId', 'keyRef', 'role', 'operatorId', 'agentId', 'publicJwk', 'status', 'validFrom', 'validTo', 'overlapUntil', 'rotatedAt', 'replacedBy', 'revokedAt', 'revokedBy', 'revocationReason', 'createdAt', 'updatedAt', 'runId', 'simulated'],
  kya_principal_credentials: ['credentialId', 'thumbprint', 'principalHash', 'principalMask', 'publicJwk', 'status', 'enrolledAt', 'revokedAt', 'updatedAt', 'runId', 'simulated'],
  kya_mandates: ['mandateId', 'credentialId', 'principalHash', 'principalMask', 'agentId', 'operatorId', 'scope', 'issuedAt', 'expiresAt', 'canonical', 'principalSignature', 'status', 'spentCents', 'reservations', 'revokedAt', 'revokedBy', 'createdAt', 'updatedAt', 'runId', 'simulated'],
  kya_requests: ['requestId', 'ts', 'route', 'verdict', 'codes', 'keyId', 'keyRef', 'nonceHash', 'created', 'expires', 'components', 'operatorId', 'agentId', 'mandateId', 'reservationId', 'ref', 'httpStatus', 'verifyMs', 'totalMs', 'runId', 'simulated']
});
const ID_FIELD = Object.freeze({
  kya_operators: 'operatorId', kya_agents: 'agentId', kya_keys: 'keyId', kya_principal_credentials: 'credentialId', kya_mandates: 'mandateId', kya_requests: 'requestId'
});
/** A public JWK is stored as exactly { kty, crv, x } (never `d`), whatever the caller passed. */
const jwkOnly = (j) => (j && typeof j === 'object' ? { kty: j.kty, crv: j.crv, x: j.x } : null);

export function whitelistRow(table, row) {
  const fields = STORE_FIELDS[table];
  if (!fields) throw Object.assign(new Error('kya_table_unknown'), { code: 'kya_table_unknown' });
  const out = {};
  for (const f of fields) if (row[f] !== undefined) out[f] = f === 'publicJwk' ? jwkOnly(row[f]) : row[f];
  return JSON.parse(JSON.stringify(out));
}

export class KyaStore {
  constructor({ getDb, table }) {
    if (!ID_FIELD[table]) throw Object.assign(new Error('kya_table_unknown'), { code: 'kya_table_unknown' });
    Object.assign(this, { getDb, table, pk: KYA_TABLES[table], idField: ID_FIELD[table] });
  }
  async get(id) { return rowData(await this.getDb().getById(this.table, this.pk, id)); }
  /** Upsert (db_ops.insert replaces data on conflict). */
  async put(row) {
    const clean = whitelistRow(this.table, row);
    if (typeof clean[this.idField] !== 'string') throw Object.assign(new Error('kya_row_id_missing'), { code: 'kya_row_id_missing' });
    await this.getDb().insert(this.table, this.pk, clean[this.idField], clean);
    return clean;
  }
  /** Update of an existing row only (no upsert). */
  async update(row) {
    const clean = whitelistRow(this.table, row);
    await this.getDb().update(this.table, this.pk, clean[this.idField], clean);
    return clean;
  }
  listByRun(runId) { return queryAllByRun(this.getDb(), this.table, runId); }
  listWhere(field, value) { assertField(field); return queryAllWhere(this.getDb(), this.table, `data->>'${field}' = ?`, [value], (r) => r[field] === value); }
  async listSince(sinceIso, limit = 20000) {
    const rows = await this.getDb().query(this.table, "data->>'ts' >= ?", [sinceIso], limit + 1);
    const data = rows.map(rowData).filter(r => r && String(r.ts) >= sinceIso);
    return { rows: data.slice(0, limit), truncated: data.length > limit };
  }
  delete(id) { return this.getDb().delete(this.table, this.pk, id); }
}

export function createKyaStores({ getDb }) {
  const s = (table) => new KyaStore({ getDb, table });
  return Object.freeze({
    operators: s('kya_operators'), agents: s('kya_agents'), keys: s('kya_keys'), credentials: s('kya_principal_credentials'),
    mandates: s('kya_mandates'), requests: s('kya_requests')
  });
}
```

`events.js`:

```js
// backend/services/kya/events.js — the two private topics' payloads (plan K1 R8, ruling 16) and the fire-and-forget
// publisher. Payloads are whitelisted to ids, statuses, codes, amounts and run tags: never a principal id or hash, a mandate
// scope, a counterparty, a key id or public key, a nonce, a body or an IP. A failed or skipped publish never fails the
// request (counted by code).
import { KYA_REQUESTS_TOPIC, KYA_REGISTRY_TOPIC, errorCode } from './constants.js';
import { newEventId } from './ids.js';

export const REGISTRY_EVENT_TYPES = Object.freeze([
  'operator.applied', 'operator.activated', 'operator.restricted', 'operator.suspended', 'operator.reinstated',
  'agent.registered', 'key.registered', 'key.rotated', 'key.revoked', 'credential.enrolled', 'mandate.created', 'mandate.revoked'
]);
export const REGISTRY_EVENT_KEYS = Object.freeze(['v', 'eventId', 'type', 'ts', 'operatorId', 'agentId', 'keyRef', 'credentialId', 'mandateId', 'status', 'codes', 'runId', 'simulated']);
export const REQUEST_EVENT_KEYS = Object.freeze(['v', 'requestId', 'ts', 'route', 'verdict', 'codes', 'operatorId', 'agentId', 'mandateId', 'reservationId', 'amountCents', 'currency', 'runId', 'simulated']);
const pick = (keys, o) => Object.fromEntries(keys.filter(k => o[k] !== undefined).map(k => [k, o[k]]));

export function registryEvent(fields) {
  if (!REGISTRY_EVENT_TYPES.includes(fields.type)) throw Object.assign(new Error('registry_event_type_unknown'), { code: 'registry_event_type_unknown' });
  return pick(REGISTRY_EVENT_KEYS, { v: 1, eventId: newEventId(), runId: null, simulated: false, ...fields });
}
export const requestEvent = (row, extra = {}) => pick(REQUEST_EVENT_KEYS, { v: 1, ...row, ...extra });

export class KyaPublisher {
  constructor({ getStreaming = null, log = (m) => console.warn(m) } = {}) {
    Object.assign(this, { getStreaming, log });
    this.stats = { published: 0, failed: 0, skipped: 0, lastFailureCode: null };
  }
  _send(topic, key, value) {
    const s = this.getStreaming?.() ?? null;
    if (!s || typeof s.produce !== 'function') { this.stats.skipped++; return; }
    Promise.resolve().then(() => s.produce(topic, key, value)).then(
      () => { this.stats.published++; },
      (err) => { this.stats.failed++; this.stats.lastFailureCode = errorCode(err); }
    );
  }
  publishRegistry(e) { this._send(KYA_REGISTRY_TOPIC, e.operatorId || e.agentId || 'kya', e); }
  publishRequest(e) { this._send(KYA_REQUESTS_TOPIC, e.agentId || e.operatorId || 'kya', e); }
  status() { return { ...this.stats }; }
}
```

- [ ] **Step 5: Run the tests to verify they pass** — the three files above → PASS (wiring 5, stores 3, domain-separation 3); `npx vitest run backend/streaming/__tests__ backend/services/payments/__tests__/topic-privacy.test.js backend/services/payments/__tests__/wiring.test.js backend/services/ato/__tests__/topic-privacy.test.js` → PASS. Then the full unit command.

- [ ] **Step 6: Commit**

```bash
git add backend/streaming/private-topics.js backend/streaming/__tests__/private-topics.test.js backend/services/kya
git commit -m "feat(kya): private kya.requests / kya.registry topics, KYA_HASH_KEY rule, ids, keyed lock, whitelisting stores, code-only events, Payments separation test

Co-Authored-By: Claude Opus 5.6 <noreply@anthropic.com>"
```

---

### Task 6: Deterministic simulated KYB, the registry service (apply, agents, keys, rotation, revocation) and the analyst-only transitions with the two-person rule and one audit entry per call

**Amendments (controller, 2026-12-23; binding, they override the code and text below where they differ):**
- N6, one key row, one owner: `applyOperator`, `registerKey` and `rotateKey` do the existence check and the `put` of a new key inside `withLock('key:' + thumb)`; `_activateRootKey` runs under `ref:<rootKeyRef>`. Lock order is always operator, then ref, then key. Tests on the slow memory db: two parallel rotations to one new key (exactly one wins, the other `key_in_use`); operator B registering a key while operator A rotates to it (one owner); an activation racing a platform revocation (the key ends revoked).
- The stores whitelist top-level fields only: build `kyb`, `history` and `pendingApproval` field by field (codes, times, reviewer ids) and test that no legal name, registry number or domain from the application appears anywhere in the stored rows, events or audit entries. Check `typeof` before `CLIENT_REF_RE` (it accepts undefined).
- Re-application (review of Task 6, amends rulings 11-12): activating an operator needs a second reviewer also when another operator with the same registry number, legal name or contact domain (keyed hashes of normalised values) is `suspended`; checked at activation. A non-simulated suspended row always counts, a simulated one only within the same run. The audit summary carries `priorSuspension: true`. A pending operator whose root key was revoked cannot be activated (`root_key_revoked`, 409). KYB adds the review code `registry_domain_mismatch`.
- N7, a failed write is retryable: `onApply` (root key activation) runs before `operators.update(next)`. Test: `keys.update` failing once, then the retry completes with exactly one audit entry.
- N8, refusal table test with a second operator: register a key on the other's agent, rotate and revoke the other's key, register an existing key, `validTo` in the past and beyond 365 days, `overlapSec` over 86400, an extra body field; each asserts its exact code and that nothing was written.
- N9: `applyOperator` continues when it finds its own `pending` `operator_root` row with the same operatorId (a retry after a half-finished first attempt). Test it.
- String-typed fields: test that `contactDomain: ['darkpool-proc.test']` and a numeric `registryNumber` give `body_invalid` and write nothing.

**Implementer:** opus.

**Files:**
- Create: `backend/services/kya/kyb.js`, `backend/services/kya/registry.js`
- Create (data): `backend/services/kya/config/kyb-v1.json`, `synthetic-business-registry.json`, `synthetic-sanctions.json`, `synthetic-domain-ages.json`
- Modify: `backend/agents/core/safety/governance/audit-log.js` (`AUDIT_EVENT_TYPES`, `:19-31`), `backend/agents/core/safety/__tests__/audit-log.test.js` (one `arrayContaining` assertion next to `:258`)
- Test (create): `backend/services/kya/__tests__/registry.test.js`

**Interfaces:**
- Consumes (Tasks 2–5): `jwkThumbprint`, `normalizePublicJwk`; `isIsoTs` (`fields.js:12`); `notifyAudit` (`notify.js:6`); `REVIEWER_ID_RE` (`reviewer-store.js:10`); `operatorIdFor`, `agentIdFor`, `keyRefFor`, `CLIENT_REF_RE`; `registryEvent`; `createKeyedLock`; constants (`ANALYST_REASONS`, `OPERATOR_REVOKE_REASONS`, `AGENT_PURPOSES`, `CATEGORIES`, `SECOND_REVIEW_TTL_MS`, `KYA_AUDIT_TYPES`); `createKyaStores`; `sanitizeAuditEvent`, `AUDIT_EVENT_TYPES` (test).
- Produces:
  - `kyb.js`: `KYB_RECOMMENDATIONS`, `normalizeLegalName(s)`, `loadKybData() → { config, registry: Map, sanctionedNames, sanctionedDomains, registeredOn, versions }` (throws `kyb_data_not_synthetic`), `runKyb({ legalName, country, registryNumber, contactDomain }, { data, nowMs }) → { version, recommendation, codes, checkedAt }`.
  - `registry.js`: `KyaError(code, status)` (`name: 'KyaError'`), `KEY_LIMITS`, `RegistryService({ stores, hasher, publisher, getAudit, kybData, clock })` with ingress methods returning `{ codes, ref? }` — `applyOperator({ body, runId, simulated })`, `registerAgent({ operator, body })`, `registerKey({ operator, agentId, body })`, `rotateKey({ operator, keyRef, body })`, `revokeKeyByOperator({ operator, keyRef, body })` — and analyst methods returning `{ status, pendingSecondReview }` / `{ status }` or throwing `KyaError` — `activateOperator`, `restrictOperator`, `suspendOperator`, `reinstateOperator` (`{ operatorId, reasonCode, reviewer }`), `revokeKeyByPlatform({ keyRef, reasonCode, reviewer })`.

- [ ] **Step 1: Write the failing test** — `registry.test.js`:

```js
// plan K1 Task 6 (R5, R6): deterministic KYB with reason codes; analyst-only transitions with a per-reviewer identity, the
// two-person rule, one audit entry per call (codes only); operator-signed registry operations validate strictly.
import { describe, it, expect, beforeEach } from 'vitest';
import { fakeQueryDb } from '../../../evaluation/shared/memory-query-db.js';
import { createKeyedHasher } from '../../../agents/core/agent-identity/hashing.js';
import { sanitizeAuditEvent, AUDIT_EVENT_TYPES } from '../../../agents/core/safety/governance/audit-log.js';
import { testKey } from '../../../agents/core/agent-identity/__tests__/helpers.js';
import { createKyaStores } from '../stores.js';
import { RegistryService, KyaError } from '../registry.js';
import { runKyb, loadKybData, normalizeLegalName } from '../kyb.js';
import { KYA_AUDIT_TYPES } from '../constants.js';
import { operatorIdFor } from '../ids.js';

const NOW = Date.parse('2026-12-21T12:00:00.000Z');
const data = loadKybData();
const kyb = (o) => runKyb({ legalName: 'Northwind Agent Works Ltd', country: 'GB', registryNumber: 'SR-100101', contactDomain: 'northwind-agents.test', ...o }, { data, nowMs: NOW });

describe('KYB (synthetic, deterministic, $0)', () => {
  it('a clean application is approve with no codes', () => expect(kyb({})).toMatchObject({ version: 'kyb-v1', recommendation: 'approve', codes: [] }));
  it('review codes', () => {
    expect(kyb({ legalName: 'Northwind Agentworks' })).toMatchObject({ recommendation: 'review', codes: ['registry_name_mismatch'] });
    expect(kyb({ country: 'US' }).codes).toEqual(['registry_country_mismatch']);
    expect(kyb({ legalName: 'Orchard Gift Agents Ltd', registryNumber: 'SR-100109', contactDomain: 'orchard-gifts.test' })).toMatchObject({ recommendation: 'review', codes: ['domain_too_young'] });
    expect(kyb({ contactDomain: 'unknown.test' }).codes).toEqual(['domain_age_unknown']);
    expect(kyb({ registryNumber: 'SR-999999' }).codes).toEqual(['registry_not_found']);
  });
  it('decline codes beat review codes', () => {
    expect(kyb({ legalName: 'Darkpool Procurement Ltd', registryNumber: 'SR-900001', contactDomain: 'darkpool-proc.test' })).toMatchObject({ recommendation: 'decline' });
    expect(kyb({ legalName: 'Darkpool Procurement Ltd', registryNumber: 'SR-900001', contactDomain: 'darkpool-proc.test' }).codes).toEqual(['registry_not_found', 'sanctions_hit']);
    expect(kyb({ legalName: 'Quill Commerce Agents Ltd', registryNumber: 'SR-100113', contactDomain: 'quill-commerce.test' }).codes).toEqual(['registry_dissolved']);
    expect(kyb({ country: 'RU' }).codes).toEqual(['country_not_allowed', 'registry_country_mismatch']);
  });
  it('every data file is marked synthetic and the name rule is the one normalisation', () => {
    expect(Object.values(data.versions).every(Boolean)).toBe(true);
    expect(normalizeLegalName('  Northwind   AGENT Works Ltd ')).toBe('northwind agent works ltd');
  });
});

describe('analyst transitions', () => {
  let stores; let reg; let audits; let opId; const at = { now: NOW };
  const hasher = createKeyedHasher('ab'.repeat(32));
  const apply = async (application) => {
    const root = testKey(`root-${Math.random()}`);
    const r = await reg.applyOperator({ body: { ...application, rootKey: root.publicJwk }, runId: 'KSIM-1_20261221T1200', simulated: true });
    return { opId: r.ref, root, r };
  };
  beforeEach(async () => {
    const db = fakeQueryDb();
    stores = createKyaStores({ getDb: () => db });
    audits = [];
    reg = new RegistryService({ stores, hasher, publisher: null, getAudit: () => ({ record: async (e) => { audits.push(e); } }), kybData: data, clock: () => at.now });
    ({ opId } = await apply({ legalName: 'Northwind Agent Works Ltd', country: 'GB', registryNumber: 'SR-100101', contactDomain: 'northwind-agents.test' }));
  });
  const A = { reviewerId: 'kya1-a' }; const B = { reviewerId: 'kya1-b' };

  it('apply stores hashes and the KYB result, never the legal name, registry number or domain', async () => {
    const op = await stores.operators.get(opId);
    expect(op).toMatchObject({ status: 'pending', country: 'GB', kyb: { recommendation: 'approve' } });
    expect(op.legalNameHash).toMatch(/^kln_[a-p]{32}$/);
    expect(JSON.stringify(op)).not.toMatch(/northwind|SR-100101/i);
    const root = (await stores.keys.listWhere('operatorId', opId))[0];
    expect(root).toMatchObject({ role: 'operator_root', status: 'pending' });
    expect(Object.keys(root.publicJwk).sort()).toEqual(['crv', 'kty', 'x']);
  });
  it('KYB approve: one reviewer activates; the root key becomes active; exactly one audit entry, codes only', async () => {
    expect(await reg.activateOperator({ operatorId: opId, reasonCode: 'kyb_verified', reviewer: A })).toEqual({ status: 'active', pendingSecondReview: false });
    expect((await stores.operators.get(opId)).status).toBe('active');
    expect((await stores.keys.listWhere('operatorId', opId))[0].status).toBe('active');
    expect(audits.map(e => e.type)).toEqual([KYA_AUDIT_TYPES.activated]);
    expect(audits[0]).toMatchObject({ actor: 'kya1-a', subject: { kind: 'kya_operator', id: opId }, summary: { reasonCode: 'kyb_verified', from: 'pending', to: 'active', secondReviewer: false } });
    for (const e of audits) expect(() => sanitizeAuditEvent(e)).not.toThrow();
  });
  it('KYB review: two different reviewers; the same reviewer twice is refused; each call writes one entry', async () => {
    const { opId: op2 } = await apply({ legalName: 'Northwind Agentworks', country: 'GB', registryNumber: 'SR-100101', contactDomain: 'northwind-agents.test' });
    audits.length = 0;
    expect(await reg.activateOperator({ operatorId: op2, reasonCode: 'kyb_override_documented', reviewer: A })).toEqual({ status: 'pending', pendingSecondReview: true });
    await expect(reg.activateOperator({ operatorId: op2, reasonCode: 'kyb_override_documented', reviewer: A })).rejects.toMatchObject({ code: 'second_reviewer_required', status: 409 });
    expect(await reg.activateOperator({ operatorId: op2, reasonCode: 'kyb_override_documented', reviewer: B })).toEqual({ status: 'active', pendingSecondReview: false });
    expect(audits.map(e => e.type)).toEqual([KYA_AUDIT_TYPES.approvalRecorded, KYA_AUDIT_TYPES.activated]);
    expect(audits[1].summary.secondReviewer).toBe(true);
  });
  it('a first approval expires after 24 h', async () => {
    const { opId: op2 } = await apply({ legalName: 'Northwind Agentworks', country: 'GB', registryNumber: 'SR-100101', contactDomain: 'northwind-agents.test' });
    await reg.activateOperator({ operatorId: op2, reasonCode: 'kyb_override_documented', reviewer: A });
    at.now = NOW + 25 * 3600e3;
    try { expect((await reg.activateOperator({ operatorId: op2, reasonCode: 'kyb_override_documented', reviewer: B })).pendingSecondReview).toBe(true); } finally { at.now = NOW; }
  });
  it('restrict, suspend, reinstate (two reviewers from suspended), and refused transitions', async () => {
    await reg.activateOperator({ operatorId: opId, reasonCode: 'kyb_verified', reviewer: A });
    expect((await reg.restrictOperator({ operatorId: opId, reasonCode: 'verification_failures', reviewer: A })).status).toBe('restricted');
    expect((await reg.reinstateOperator({ operatorId: opId, reasonCode: 'appeal_upheld', reviewer: A })).status).toBe('active');
    expect((await reg.suspendOperator({ operatorId: opId, reasonCode: 'abuse_reports', reviewer: A })).status).toBe('suspended');
    await expect(reg.restrictOperator({ operatorId: opId, reasonCode: 'abuse_reports', reviewer: A })).rejects.toMatchObject({ code: 'transition_not_allowed' });
    expect((await reg.reinstateOperator({ operatorId: opId, reasonCode: 'appeal_upheld', reviewer: A })).pendingSecondReview).toBe(true);
    expect((await reg.reinstateOperator({ operatorId: opId, reasonCode: 'appeal_upheld', reviewer: B })).status).toBe('active');
  });
  it('identity and reason are required; unknown operators are 404; nothing happens on a refusal', async () => {
    await expect(reg.activateOperator({ operatorId: opId, reasonCode: 'kyb_verified', reviewer: null })).rejects.toMatchObject({ code: 'reviewer_required', status: 401 });
    await expect(reg.activateOperator({ operatorId: opId, reasonCode: 'because', reviewer: A })).rejects.toMatchObject({ code: 'reason_invalid', status: 400 });
    await expect(reg.activateOperator({ operatorId: operatorIdFor(testKey('none').keyid), reasonCode: 'kyb_verified', reviewer: A })).rejects.toMatchObject({ code: 'operator_not_found', status: 404 });
    expect(audits).toEqual([]);
    expect((await stores.operators.get(opId)).status).toBe('pending');
  });
  it('the six kya.* audit types are registered with the audit log', () => {
    for (const t of Object.values(KYA_AUDIT_TYPES)) expect(AUDIT_EVENT_TYPES).toContain(t);
  });
  it('KyaError carries a code and a status only', () => {
    const e = new KyaError('x_y', 409);
    expect([e.name, e.code, e.status]).toEqual(['KyaError', 'x_y', 409]);
  });
});
```

- [ ] **Step 2: Run it to make sure it fails** — `npx vitest run backend/services/kya/__tests__/registry.test.js` → FAIL (modules missing).

- [ ] **Step 3: The synthetic KYB data** (ruling 12; every file `"synthetic": true`). `config/kyb-v1.json`:

```json
{
  "version": "kyb-v1",
  "synthetic": true,
  "note": "Deterministic, simulated business verification (plan K1 R6, ruling 12). Every data file is invented; no real registry, sanctions list or WHOIS source is consulted. Results recommend; an analyst decides.",
  "allowedCountries": ["CA", "DE", "FR", "GB", "IE", "NL", "US"],
  "minDomainAgeDays": 90,
  "declineCodes": ["country_not_allowed", "registry_dissolved", "sanctions_hit"],
  "reviewCodes": ["domain_age_unknown", "domain_too_young", "legal_name_missing", "registry_country_mismatch", "registry_name_mismatch", "registry_not_found"]
}
```

`config/synthetic-business-registry.json`:

```json
{
  "version": "synthetic-registry-v1",
  "synthetic": true,
  "note": "Invented companies and registry numbers (prefix SR-). Not a real company register.",
  "entries": [
    { "registryNumber": "SR-100101", "legalName": "northwind agent works ltd", "country": "GB", "status": "active", "contactDomain": "northwind-agents.test" },
    { "registryNumber": "SR-100102", "legalName": "bluefin shopping assistants inc", "country": "US", "status": "active", "contactDomain": "bluefin-assist.test" },
    { "registryNumber": "SR-100103", "legalName": "kestrel commerce automation gmbh", "country": "DE", "status": "active", "contactDomain": "kestrel-auto.test" },
    { "registryNumber": "SR-100104", "legalName": "maple cart robotics corp", "country": "CA", "status": "active", "contactDomain": "maplecart.test" },
    { "registryNumber": "SR-100105", "legalName": "tulip order agents bv", "country": "NL", "status": "active", "contactDomain": "tulip-orders.test" },
    { "registryNumber": "SR-100106", "legalName": "lumiere achats intelligents sas", "country": "FR", "status": "active", "contactDomain": "lumiere-achats.test" },
    { "registryNumber": "SR-100107", "legalName": "shamrock basket ai ltd", "country": "IE", "status": "active", "contactDomain": "shamrock-basket.test" },
    { "registryNumber": "SR-100108", "legalName": "harbor price watch llc", "country": "US", "status": "active", "contactDomain": "harbor-pricewatch.test" },
    { "registryNumber": "SR-100109", "legalName": "orchard gift agents ltd", "country": "GB", "status": "active", "contactDomain": "orchard-gifts.test" },
    { "registryNumber": "SR-100110", "legalName": "granite reorder systems inc", "country": "US", "status": "active", "contactDomain": "granite-reorder.test" },
    { "registryNumber": "SR-100111", "legalName": "fjord buying bots as", "country": "NL", "status": "active", "contactDomain": "fjord-buying.test" },
    { "registryNumber": "SR-100112", "legalName": "cedar checkout labs llc", "country": "US", "status": "active", "contactDomain": "cedar-checkout.test" },
    { "registryNumber": "SR-100113", "legalName": "quill commerce agents ltd", "country": "GB", "status": "dissolved", "contactDomain": "quill-commerce.test" },
    { "registryNumber": "SR-100114", "legalName": "vector deal hunters inc", "country": "US", "status": "active", "contactDomain": "vector-deals.test" },
    { "registryNumber": "SR-100115", "legalName": "pebble shopping ai gmbh", "country": "DE", "status": "active", "contactDomain": "pebble-shop.test" },
    { "registryNumber": "SR-100116", "legalName": "aurora basket services sas", "country": "FR", "status": "active", "contactDomain": "aurora-basket.test" }
  ]
}
```

`config/synthetic-sanctions.json`:

```json
{
  "version": "synthetic-sanctions-v1",
  "synthetic": true,
  "note": "Invented names and domains standing in for a sanctions screening list. Not a real list.",
  "names": ["darkpool procurement ltd", "ironveil trading bots llc", "nightjar resale agents inc", "vantablack buyers corp"],
  "domains": ["darkpool-proc.test", "ironveil-bots.test", "nightjar-resale.test", "vantablack-buy.test"]
}
```

`config/synthetic-domain-ages.json`:

```json
{
  "version": "synthetic-domain-ages-v1",
  "synthetic": true,
  "note": "Invented registration dates standing in for a WHOIS lookup. Not real domains (.test is reserved, RFC 2606).",
  "registeredOn": {
    "northwind-agents.test": "2018-06-01", "bluefin-assist.test": "2019-02-14", "kestrel-auto.test": "2017-09-30",
    "maplecart.test": "2020-11-03", "tulip-orders.test": "2021-05-20", "lumiere-achats.test": "2019-08-08",
    "shamrock-basket.test": "2022-01-17", "harbor-pricewatch.test": "2018-12-01", "orchard-gifts.test": "2026-11-20",
    "granite-reorder.test": "2020-03-03", "fjord-buying.test": "2023-07-07", "cedar-checkout.test": "2026-12-10",
    "quill-commerce.test": "2016-04-04", "vector-deals.test": "2021-10-10", "pebble-shop.test": "2022-06-06",
    "aurora-basket.test": "2020-02-02", "darkpool-proc.test": "2024-01-01", "ironveil-bots.test": "2025-03-03",
    "nightjar-resale.test": "2026-12-01", "vantablack-buy.test": "2023-03-03"
  }
}
```

- [ ] **Step 4: Implement** `kyb.js`:

```js
// backend/services/kya/kyb.js — deterministic, simulated KYB (plan K1 R6, ruling 12): $0, no LLM, no network. Checks: legal
// name present, country allowed, synthetic registry lookup (found, active, same country, same normalised name), synthetic
// sanctions list (name or contact domain), contact-domain age from a synthetic WHOIS table. Codes only; the recommendation
// (approve | review | decline) only recommends — an analyst decides (registry.js). The raw legal name is compared in memory
// and never returned or stored (the operator row keeps a keyed hash).
import { readFileSync } from 'fs';

const read = (f) => JSON.parse(readFileSync(new URL(`./config/${f}`, import.meta.url), 'utf8'));
export const KYB_RECOMMENDATIONS = Object.freeze(['approve', 'review', 'decline']);
export const normalizeLegalName = (s) => String(s ?? '').normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();

export function loadKybData() {
  const config = read('kyb-v1.json');
  const registry = read('synthetic-business-registry.json');
  const sanctions = read('synthetic-sanctions.json');
  const domains = read('synthetic-domain-ages.json');
  for (const d of [config, registry, sanctions, domains]) if (d.synthetic !== true) throw Object.assign(new Error('kyb_data_not_synthetic'), { code: 'kyb_data_not_synthetic' });
  return Object.freeze({ config, registry: new Map(registry.entries.map(e => [e.registryNumber, e])), sanctionedNames: new Set(sanctions.names.map(normalizeLegalName)), sanctionedDomains: new Set(sanctions.domains), registeredOn: domains.registeredOn, versions: { config: config.version, registry: registry.version, sanctions: sanctions.version, domains: domains.version } });
}

export function runKyb({ legalName, country, registryNumber, contactDomain }, { data, nowMs }) {
  const codes = new Set();
  const name = normalizeLegalName(legalName);
  if (!name) codes.add('legal_name_missing');
  if (!data.config.allowedCountries.includes(country)) codes.add('country_not_allowed');
  if (data.sanctionedNames.has(name) || data.sanctionedDomains.has(contactDomain)) codes.add('sanctions_hit');
  const entry = data.registry.get(registryNumber);
  if (!entry) codes.add('registry_not_found');
  else {
    if (entry.status !== 'active') codes.add('registry_dissolved');
    if (entry.country !== country) codes.add('registry_country_mismatch');
    if (normalizeLegalName(entry.legalName) !== name) codes.add('registry_name_mismatch');
  }
  const since = data.registeredOn[contactDomain];
  if (!since) codes.add('domain_age_unknown');
  else if ((nowMs - Date.parse(`${since}T00:00:00.000Z`)) / 86400000 < data.config.minDomainAgeDays) codes.add('domain_too_young');
  const list = [...codes].sort();
  const recommendation = list.some(c => data.config.declineCodes.includes(c)) ? 'decline' : list.some(c => data.config.reviewCodes.includes(c)) ? 'review' : 'approve';
  return { version: data.config.version, recommendation, codes: list, checkedAt: new Date(nowMs).toISOString() };
}
```

`registry.js` (rulings 10–11):

```js
// backend/services/kya/registry.js — operators, agents and keys (spec §4-§5, plan K1 R5, rulings 10-12). Two kinds of caller:
//  * the ingress verifier, AFTER the signature, key status, replay and standing checks passed: apply (proof of possession of
//    the root key), register an agent, register / rotate / revoke an agent key (signed by the operator's active root key).
//    These return { codes, ref } (codes from the core catalogue) and never throw for a refusal;
//  * the analyst API: activate, restrict, suspend, reinstate an operator, revoke any key on the platform's initiative. Each
//    needs a token-resolved reviewer, runs under a per-operator (per-key) lock, writes exactly one audit entry (codes only)
//    and throws KyaError(code, status) for a refusal. Activation without a KYB `approve` and reinstatement from `suspended`
//    need a second, different reviewer. Nothing here runs automatically.
import { jwkThumbprint, normalizePublicJwk } from '../../agents/core/agent-identity/jwk.js';
import { isIsoTs } from '../../agents/core/account-security/fields.js';
import { notifyAudit } from '../../agents/core/safety/governance/notify.js';
import { REVIEWER_ID_RE } from '../../agents/core/safety/governance/reviewer-store.js';
import { runKyb, normalizeLegalName } from './kyb.js';
import { operatorIdFor, agentIdFor, keyRefFor, CLIENT_REF_RE } from './ids.js';
import { registryEvent } from './events.js';
import { createKeyedLock } from './keyed-lock.js';
import { ANALYST_REASONS, OPERATOR_REVOKE_REASONS, AGENT_PURPOSES, CATEGORIES, SECOND_REVIEW_TTL_MS, KYA_AUDIT_TYPES } from './constants.js';

export class KyaError extends Error {
  constructor(code, status = 409) { super(code); this.name = 'KyaError'; this.code = code; this.status = status; }
}
export const KEY_LIMITS = Object.freeze({ maxValidityMs: 365 * 86400000, rootValidityMs: 2 * 365 * 86400000, maxOverlapSec: 86400, historyMax: 50 });
const APPLY_KEYS = ['contactDomain', 'country', 'legalName', 'registryNumber', 'rootKey'];
const isPlain = (o) => o !== null && typeof o === 'object' && !Array.isArray(o);
const exactKeys = (o, keys) => isPlain(o) && Object.keys(o).sort().join(',') === [...keys].sort().join(',');
const DOMAIN_RE = /^(?=.{4,253}$)[a-z0-9-]{1,63}(\.[a-z0-9-]{1,63})+$/;
const iso = (ms) => new Date(ms).toISOString();
const reviewerIdOf = (r) => (r && typeof r.reviewerId === 'string' && REVIEWER_ID_RE.test(r.reviewerId) ? r.reviewerId : null);

export class RegistryService {
  constructor({ stores, hasher, publisher, getAudit = () => null, kybData, clock = Date.now }) {
    Object.assign(this, { stores, hasher, publisher, getAudit, kybData, clock });
    this.withLock = createKeyedLock();
  }

  _event(fields, row) { this.publisher?.publishRegistry(registryEvent({ ts: iso(this.clock()), runId: row?.runId ?? null, simulated: row?.simulated === true, ...fields })); }

  // ---- ingress (after verification) -------------------------------------------------------------------------------------

  /** Proof of possession: the request was signed by `rootKey` itself (the verifier checked keyid = its thumbprint). */
  async applyOperator({ body, runId = null, simulated = false }) {
    if (!exactKeys(body, APPLY_KEYS) || typeof body.legalName !== 'string' || body.legalName.length > 200 || (typeof body.country !== 'string' || !/^[A-Z]{2}$/.test(body.country))
      || (typeof body.registryNumber !== 'string' || !/^[A-Za-z0-9-]{3,32}$/.test(body.registryNumber)) || (typeof body.contactDomain !== 'string' || !DOMAIN_RE.test(body.contactDomain))) return { codes: ['body_invalid'] };
    let jwk;
    try { jwk = normalizePublicJwk(body.rootKey); } catch { return { codes: ['body_invalid'] }; }
    const thumb = jwkThumbprint(jwk);
    const operatorId = operatorIdFor(thumb);
    return this.withLock(operatorId, async () => {
      if (await this.stores.operators.get(operatorId)) return { codes: ['operator_exists'], ref: operatorId };
      if (await this.stores.keys.get(thumb)) return { codes: ['key_in_use'] };
      const nowMs = this.clock();
      const at = iso(nowMs);
      const kyb = runKyb(body, { data: this.kybData, nowMs });
      const keyRef = keyRefFor(thumb);
      await this.stores.keys.put({ keyId: thumb, keyRef, role: 'operator_root', operatorId, agentId: null, publicJwk: jwk, status: 'pending', validFrom: null, validTo: null, createdAt: at, updatedAt: at, runId, simulated });
      const row = await this.stores.operators.put({
        operatorId, status: 'pending', legalNameHash: this.hasher.hash('legal_name', normalizeLegalName(body.legalName)),
        country: body.country, registryHash: this.hasher.hash('registry', body.registryNumber), domainHash: this.hasher.hash('domain', body.contactDomain),
        kyb, rootKeyRef: keyRef, pendingApproval: null, history: [], createdAt: at, updatedAt: at, runId, simulated
      });
      this._event({ type: 'operator.applied', operatorId, status: 'pending', codes: kyb.codes }, row);
      return { codes: ['operator_pending'], ref: operatorId };
    });
  }

  async registerAgent({ operator, body }) {
    if (!exactKeys(body, ['agentRef', 'categories', 'purpose']) || (typeof body.agentRef !== 'string' || !CLIENT_REF_RE.test(body.agentRef)) || !AGENT_PURPOSES.includes(body.purpose)
      || !Array.isArray(body.categories) || body.categories.length < 1 || body.categories.length > CATEGORIES.length || !body.categories.every(c => CATEGORIES.includes(c))) return { codes: ['body_invalid'] };
    const agentId = agentIdFor(operator.operatorId, body.agentRef);
    return this.withLock(agentId, async () => {
      if (await this.stores.agents.get(agentId)) return { codes: ['agent_exists'], ref: agentId };
      const at = iso(this.clock());
      const row = await this.stores.agents.put({ agentId, operatorId: operator.operatorId, agentRef: body.agentRef, purpose: body.purpose, categories: [...new Set(body.categories)].sort(), status: 'active', createdAt: at, updatedAt: at, runId: operator.runId ?? null, simulated: operator.simulated === true });
      this._event({ type: 'agent.registered', operatorId: operator.operatorId, agentId, status: 'active', codes: [] }, row);
      return { codes: ['agent_registered'], ref: agentId };
    });
  }

  _validTo(v, nowMs) { return isIsoTs(v) && Date.parse(v) > nowMs && Date.parse(v) - nowMs <= KEY_LIMITS.maxValidityMs; }

  async registerKey({ operator, agentId, body }) {
    if (!exactKeys(body, ['publicKey', 'validTo'])) return { codes: ['body_invalid'] };
    const nowMs = this.clock();
    if (!this._validTo(body.validTo, nowMs)) return { codes: ['body_invalid'] };
    let jwk;
    try { jwk = normalizePublicJwk(body.publicKey); } catch { return { codes: ['body_invalid'] }; }
    const agent = await this.stores.agents.get(agentId);
    if (!agent || agent.operatorId !== operator.operatorId) return { codes: ['agent_mismatch'] };
    const thumb = jwkThumbprint(jwk);
    return this.withLock(`key:${thumb}`, async () => {
      const existing = await this.stores.keys.get(thumb);
      if (existing) return existing.agentId === agentId ? { codes: ['key_exists'], ref: existing.keyRef } : { codes: ['key_in_use'] };
      const at = iso(nowMs);
      const keyRef = keyRefFor(thumb);
      const row = await this.stores.keys.put({ keyId: thumb, keyRef, role: 'agent', operatorId: operator.operatorId, agentId, publicJwk: jwk, status: 'active', validFrom: at, validTo: body.validTo, createdAt: at, updatedAt: at, runId: agent.runId ?? null, simulated: agent.simulated === true });
      this._event({ type: 'key.registered', operatorId: operator.operatorId, agentId, keyRef, status: 'active', codes: [] }, row);
      return { codes: ['key_registered'], ref: keyRef };
    });
  }

  async _keyByRef(keyRef) { return (await this.stores.keys.listWhere('keyRef', keyRef))[0] ?? null; }

  async rotateKey({ operator, keyRef, body }) {
    if (!exactKeys(body, ['newPublicKey', 'overlapSec', 'validTo']) || !Number.isInteger(body.overlapSec) || body.overlapSec < 0 || body.overlapSec > KEY_LIMITS.maxOverlapSec) return { codes: ['body_invalid'] };
    const nowMs = this.clock();
    if (!this._validTo(body.validTo, nowMs)) return { codes: ['body_invalid'] };
    let jwk;
    try { jwk = normalizePublicJwk(body.newPublicKey); } catch { return { codes: ['body_invalid'] }; }
    return this.withLock(`ref:${keyRef}`, async () => {
      const old = await this._keyByRef(keyRef);
      if (!old) return { codes: ['key_not_found'] };
      if (old.operatorId !== operator.operatorId) return { codes: ['operator_mismatch'] };
      if (old.role !== 'agent') return { codes: ['key_role_mismatch'] };
      if (old.status !== 'active') return { codes: [old.status === 'revoked' ? 'key_revoked' : 'key_rotated_out'] };
      const thumb = jwkThumbprint(jwk);
      if (await this.stores.keys.get(thumb)) return { codes: ['key_in_use'] };
      const at = iso(nowMs);
      const newRef = keyRefFor(thumb);
      const row = await this.stores.keys.put({ keyId: thumb, keyRef: newRef, role: 'agent', operatorId: old.operatorId, agentId: old.agentId, publicJwk: jwk, status: 'active', validFrom: at, validTo: body.validTo, createdAt: at, updatedAt: at, runId: old.runId ?? null, simulated: old.simulated === true });
      await this.stores.keys.update({ ...old, status: 'rotated', rotatedAt: at, overlapUntil: iso(nowMs + body.overlapSec * 1000), replacedBy: newRef, updatedAt: at });
      this._event({ type: 'key.rotated', operatorId: old.operatorId, agentId: old.agentId, keyRef: newRef, status: 'active', codes: [] }, row);
      return { codes: ['key_rotated'], ref: newRef };
    });
  }

  async revokeKeyByOperator({ operator, keyRef, body }) {
    if (!exactKeys(body, ['reasonCode']) || !OPERATOR_REVOKE_REASONS.includes(body.reasonCode)) return { codes: ['body_invalid'] };
    return this.withLock(`ref:${keyRef}`, async () => {
      const key = await this._keyByRef(keyRef);
      if (!key) return { codes: ['key_not_found'] };
      if (key.operatorId !== operator.operatorId) return { codes: ['operator_mismatch'] };
      if (key.role !== 'agent') return { codes: ['key_role_mismatch'] };
      if (key.status === 'revoked') return { codes: ['key_revoked_now'], ref: keyRef };
      const at = iso(this.clock());
      const row = await this.stores.keys.update({ ...key, status: 'revoked', revokedAt: at, revokedBy: 'operator', revocationReason: body.reasonCode, updatedAt: at });
      this._event({ type: 'key.revoked', operatorId: key.operatorId, agentId: key.agentId, keyRef, status: 'revoked', codes: [body.reasonCode] }, row);
      return { codes: ['key_revoked_now'], ref: keyRef };
    });
  }

  // ---- analyst (admin token + per-reviewer token; one audit entry per call) ----------------------------------------------

  _reviewer(reviewer, reasonCode) {
    const id = reviewerIdOf(reviewer);
    if (!id) throw new KyaError('reviewer_required', 401);
    if (!ANALYST_REASONS.includes(reasonCode)) throw new KyaError('reason_invalid', 400);
    return id;
  }

  _audit(type, reviewerId, op, summary) {
    notifyAudit(this.getAudit(), { type, actor: reviewerId, subject: { kind: 'kya_operator', id: op.operatorId }, summary, refs: [op.operatorId] });
  }

  /** One transition under the operator's lock. `needsSecond(op)` decides the two-person rule for this call. */
  async _transition({ operatorId, reasonCode, reviewer, action, from, to, needsSecond, auditType, eventType, onApply = null }) {
    const reviewerId = this._reviewer(reviewer, reasonCode);
    return this.withLock(operatorId, async () => {
      const op = await this.stores.operators.get(operatorId);
      if (!op) throw new KyaError('operator_not_found', 404);
      if (!from.includes(op.status)) throw new KyaError('transition_not_allowed', 409);
      const nowMs = this.clock();
      const at = iso(nowMs);
      const pending = op.pendingApproval && op.pendingApproval.action === action && nowMs - Date.parse(op.pendingApproval.at) < SECOND_REVIEW_TTL_MS ? op.pendingApproval : null;
      const history = (op.history || []).slice(-(KEY_LIMITS.historyMax - 1));
      if (needsSecond(op)) {
        if (!pending) {
          await this.stores.operators.update({ ...op, pendingApproval: { action, reviewerId, reasonCode, at }, history: [...history, { action: `${action}_approval`, reviewerId, reasonCode, at }], updatedAt: at });
          this._audit(KYA_AUDIT_TYPES.approvalRecorded, reviewerId, op, { action, reasonCode, from: op.status, kybRecommendation: op.kyb?.recommendation ?? null });
          return { status: op.status, pendingSecondReview: true };
        }
        if (pending.reviewerId === reviewerId) throw new KyaError('second_reviewer_required', 409);
      }
      const next = { ...op, status: to, pendingApproval: null, history: [...history, { action, reviewerId, reasonCode, at, ...(pending ? { firstReviewerId: pending.reviewerId } : {}) }], updatedAt: at };
      const row = await this.stores.operators.update(next);
      if (onApply) await onApply(op, nowMs);
      this._audit(auditType, reviewerId, op, { action, reasonCode, from: op.status, to, secondReviewer: Boolean(pending), kybRecommendation: op.kyb?.recommendation ?? null });
      this._event({ type: eventType, operatorId, status: to, codes: [reasonCode] }, row);
      return { status: to, pendingSecondReview: false };
    });
  }

  async _activateRootKey(op, nowMs) {
    const root = await this._keyByRef(op.rootKeyRef);
    if (root && root.status === 'pending') await this.stores.keys.update({ ...root, status: 'active', validFrom: iso(nowMs), validTo: iso(nowMs + KEY_LIMITS.rootValidityMs), updatedAt: iso(nowMs) });
  }

  activateOperator({ operatorId, reasonCode, reviewer }) {
    return this._transition({ operatorId, reasonCode, reviewer, action: 'activate', from: ['pending'], to: 'active', needsSecond: (op) => op.kyb?.recommendation !== 'approve', auditType: KYA_AUDIT_TYPES.activated, eventType: 'operator.activated', onApply: (op, nowMs) => this._activateRootKey(op, nowMs) });
  }
  restrictOperator({ operatorId, reasonCode, reviewer }) {
    return this._transition({ operatorId, reasonCode, reviewer, action: 'restrict', from: ['active'], to: 'restricted', needsSecond: () => false, auditType: KYA_AUDIT_TYPES.restricted, eventType: 'operator.restricted' });
  }
  suspendOperator({ operatorId, reasonCode, reviewer }) {
    return this._transition({ operatorId, reasonCode, reviewer, action: 'suspend', from: ['pending', 'active', 'restricted'], to: 'suspended', needsSecond: () => false, auditType: KYA_AUDIT_TYPES.suspended, eventType: 'operator.suspended' });
  }
  reinstateOperator({ operatorId, reasonCode, reviewer }) {
    return this._transition({ operatorId, reasonCode, reviewer, action: 'reinstate', from: ['restricted', 'suspended'], to: 'active', needsSecond: (op) => op.status === 'suspended', auditType: KYA_AUDIT_TYPES.reinstated, eventType: 'operator.reinstated', onApply: (op, nowMs) => this._activateRootKey(op, nowMs) });
  }

  async revokeKeyByPlatform({ keyRef, reasonCode, reviewer }) {
    const reviewerId = this._reviewer(reviewer, reasonCode);
    return this.withLock(`ref:${keyRef}`, async () => {
      const key = await this._keyByRef(keyRef);
      if (!key) throw new KyaError('key_not_found', 404);
      if (key.status === 'revoked') throw new KyaError('key_already_revoked', 409);
      const at = iso(this.clock());
      const row = await this.stores.keys.update({ ...key, status: 'revoked', revokedAt: at, revokedBy: 'platform', revocationReason: reasonCode, updatedAt: at });
      notifyAudit(this.getAudit(), { type: KYA_AUDIT_TYPES.keyRevoked, actor: reviewerId, subject: { kind: 'kya_key', id: keyRef }, summary: { reasonCode, role: key.role, from: key.status }, refs: [keyRef, key.operatorId, ...(key.agentId ? [key.agentId] : [])] });
      this._event({ type: 'key.revoked', operatorId: key.operatorId, agentId: key.agentId, keyRef, status: 'revoked', codes: [reasonCode] }, row);
      return { status: 'revoked' };
    });
  }
}
```

- [ ] **Step 5: Register the six audit types.** In `audit-log.js` `AUDIT_EVENT_TYPES` (`:19-31`) append after `'payments.loss_refunded'` (which gains a comma) a new line:

```js
  'kya.operator_approval_recorded', 'kya.operator_activated', 'kya.operator_restricted', 'kya.operator_suspended', 'kya.operator_reinstated', 'kya.key_revoked'
```

and in `audit-log.test.js` add, next to the `account_security.*` assertion (`:258`): `expect(AUDIT_EVENT_TYPES).toEqual(expect.arrayContaining(['kya.operator_approval_recorded', 'kya.operator_activated', 'kya.operator_restricted', 'kya.operator_suspended', 'kya.operator_reinstated', 'kya.key_revoked']));`. No other safety-core change (R1).

- [ ] **Step 6: Run the tests to verify they pass** — `npx vitest run backend/services/kya/__tests__/registry.test.js backend/agents/core/safety/__tests__/audit-log.test.js` → PASS (registry 12). Then the full unit command (the trust-safety audit route test `services/trust-safety/__tests__` must stay green: the type list only grew).

- [ ] **Step 7: Commit**

```bash
git add backend/services/kya backend/agents/core/safety/governance/audit-log.js backend/agents/core/safety/__tests__/audit-log.test.js
git commit -m "feat(kya): deterministic simulated KYB, operator/agent/key registry with rotation and revocation, analyst-only transitions with two-person rule and kya.* audit types

Co-Authored-By: Claude Opus 5.6 <noreply@anthropic.com>"
```

---

### Task 7: Principal credentials (hashed + masked) and the mandate service (submission, principal revocation, reservation under the per-mandate lock) with the guaranteed-interleaving concurrency proof

**Amendments (controller, 2026-12-23; binding, they override the code and text below where they differ):**
- N10: `reserve` loads the mandate's credential inside the lock and returns `credential_revoked` unless it is `active`. Test: enrol, submit, revoke the credential, check out.
- N13: `reserve` accepts an optional async `recheck()` returning codes, called inside the mandate lock before the reservation; any code refuses and nothing is reserved. Task 8 passes the key / agent / operator status check. Test with a stub.
- Scope: a mandate with both lists needs both to match; test it through `MandateService`.
- N3: through `MandateService`, the same `checkoutRef` with another amount, another counterparty and another category each give `idempotency_conflict` and spend nothing.
- N11: start the revocation first, queue reservations before awaiting it, and assert `mandate_revoked` for those. Keep the lost-update test.
- String-typed fields: arrays and numbers for `mandateId`, `checkoutRef`, `counterparty` give `body_invalid`.

**Implementer:** opus.

**Files:**
- Create: `backend/services/kya/principals.js`, `backend/services/kya/mandates.js`
- Test (create): `backend/services/kya/__tests__/mandate-service.test.js`

**Interfaces:**
- Consumes (Tasks 2–6): `jwkThumbprint`, `normalizePublicJwk`, `publicKeyObjectOf`; `WINDOW`; `validateMandateDocument`, `canonicalMandateBytes`, `mandateDigest`, `mandateCanonical`, `validateRevocation`, `canonicalRevocationBytes`, `scopeCodes`, `reserveSpend`, `MANDATE_LIMITS`; `credentialIdFor`, `mandateIdFor`, `reservationIdFor`, `CLIENT_REF_RE`; `registryEvent`; `createKeyedLock`; `KyaError`; `CURRENCIES`, `CATEGORIES`, `MANDATE_ID_RE`.
- Produces:
  - `principals.js`: `PRINCIPAL_ID_RE`, `maskPrincipal(id) → 'BYR-…WXYZ'`, `PrincipalService({ stores, hasher, publisher?, clock })` — `enroll({ principalId, publicJwk, runId?, simulated? }) → { credentialId, created }` (throws `KyaError` `principal_invalid` / `jwk_invalid` / `jwk_private_material` (400), `credential_in_use` (409)), `revoke({ credentialId }) → { status }` (CLI / tests only).
  - `mandates.js`: `MandateService({ stores, hasher, publisher?, nonceStore?, clock, lock? })` — `submit({ agent, body }) → { codes, ref? }`, `revokeByPrincipal({ mandateId, body }) → { codes, ref?, m? }` (`m` = the mandate row, for the request log's run and ids), `reserve({ agent, body, requestId }) → { codes, ref?, reservationId?, mandateId, amountCents, currency }`. `nonceStore.claim(hash, ttlMs) → 'claimed' | 'seen' | 'unavailable'` (Task 8's interface; a stub in this task's test).

- [ ] **Step 1: Write the failing test** — `mandate-service.test.js`:

```js
// plan K1 Task 7 (R7, R8): principal enrolment (hashed + masked, never the raw id), mandate submission, principal revocation
// and reservation at the service level; the cumulative cap under a guaranteed interleaving, with a lock-free control.
import { describe, it, expect, beforeEach } from 'vitest';
import { randomBytes } from 'crypto';
import { fakeQueryDb } from '../../../evaluation/shared/memory-query-db.js';
import { createKeyedHasher } from '../../../agents/core/agent-identity/hashing.js';
import { signBytes } from '../../../agents/core/agent-identity/signing.js';
import { canonicalMandateBytes, canonicalRevocationBytes } from '../../../agents/core/agent-identity/mandate.js';
import { testKey } from '../../../agents/core/agent-identity/__tests__/helpers.js';
import { createKyaStores } from '../stores.js';
import { PrincipalService, maskPrincipal } from '../principals.js';
import { MandateService } from '../mandates.js';

const NOW = Date.parse('2026-12-21T12:00:00.000Z');
const hasher = createKeyedHasher('ab'.repeat(32));
const AGENT = { agentId: 'KAG-AAAAAAAAAAAAAAAA', operatorId: 'KOP-AAAAAAAAAAAAAAAA', runId: 'KSIM-1_20261221T1200', simulated: true };
function nonceStore() { const seen = new Set(); return { claim: async (h) => (seen.has(h) ? 'seen' : (seen.add(h), 'claimed')) }; }

describe('principal credentials', () => {
  it('stores a keyed hash and a mask, never the raw principal id; idempotent; one credential per key', async () => {
    const db = fakeQueryDb(); const stores = createKyaStores({ getDb: () => db });
    const p = new PrincipalService({ stores, hasher, clock: () => NOW });
    const k = testKey('principal-1');
    const { credentialId, created } = await p.enroll({ principalId: 'BYR-ABCDEFGHIJ', publicJwk: k.publicJwk, runId: 'KSIM-1_20261221T1200', simulated: true });
    expect(created).toBe(true);
    const row = await stores.credentials.get(credentialId);
    expect(row).toMatchObject({ principalMask: 'BYR-…GHIJ', status: 'active' });
    expect(row.principalHash).toMatch(/^kpr_[a-p]{32}$/);
    expect(JSON.stringify(row)).not.toContain('BYR-ABCDEFGHIJ');
    expect((await p.enroll({ principalId: 'BYR-ABCDEFGHIJ', publicJwk: k.publicJwk })).created).toBe(false);
    await expect(p.enroll({ principalId: 'BYR-OTHERONEXX', publicJwk: k.publicJwk })).rejects.toMatchObject({ code: 'credential_in_use' });
    await expect(p.enroll({ principalId: 'x', publicJwk: k.publicJwk })).rejects.toMatchObject({ code: 'principal_invalid' });
    await expect(p.enroll({ principalId: 'BYR-ABCDEFGHIJ', publicJwk: { ...k.publicJwk, d: 'x' } })).rejects.toMatchObject({ code: 'jwk_private_material' });
    expect(maskPrincipal('BYR-ABCDEFGHIJ')).toBe('BYR-…GHIJ');
  });
});

describe('mandate service', () => {
  let stores; let svc; let cred; let pk; let t;
  beforeEach(async () => {
    const db = fakeQueryDb(); stores = createKyaStores({ getDb: () => db }); t = { now: NOW };
    pk = testKey('principal-1');
    ({ credentialId: cred } = await new PrincipalService({ stores, hasher, clock: () => t.now }).enroll({ principalId: 'BYR-ABCDEFGHIJ', publicJwk: pk.publicJwk }));
    svc = new MandateService({ stores, hasher, nonceStore: nonceStore(), clock: () => t.now });
  });
  const doc = (over = {}) => ({ v: 1, credentialId: cred, agentId: AGENT.agentId, currency: 'USD', perPurchaseCapCents: 500, cumulativeCapCents: 1000, categories: ['electronics'], issuedAt: new Date(NOW - 1000).toISOString(), expiresAt: new Date(NOW + 7 * 86400e3).toISOString(), nonce: randomBytes(16).toString('base64url'), ...over });
  const submit = (d, key = pk) => svc.submit({ agent: AGENT, body: { mandate: d, principalSignature: signBytes(key.privateKey, canonicalMandateBytes(d)) } });
  const co = (mandateId, i, amountCents = 100, over = {}) => svc.reserve({ agent: AGENT, body: { mandateId, checkoutRef: `chk_ref_${String(i).padStart(4, '0')}`, amountCents, currency: 'USD', counterparty: 'SLR-A1', category: 'electronics', ...over }, requestId: 'KRQ-AAAAAAAAAAAAAAAA' });

  it('submit: stores the scope, the canonical document and the signature with the principal masked; idempotent', async () => {
    const r = await submit(doc());
    expect(r.codes).toEqual(['mandate_created']);
    const m = await stores.mandates.get(r.ref);
    expect(m).toMatchObject({ status: 'active', spentCents: 0, principalMask: 'BYR-…GHIJ', agentId: AGENT.agentId, runId: AGENT.runId });
    expect(m.canonical.startsWith('{"agentId":')).toBe(true);
    expect((await submit(JSON.parse(m.canonical))).codes).toEqual(['mandate_exists']);
  });
  it('submit refusals: wrong signer, wrong agent, revoked credential, expired, malformed', async () => {
    expect((await submit(doc(), testKey('principal-9'))).codes).toEqual(['principal_signature_invalid']);
    expect((await submit(doc({ agentId: 'KAG-BBBBBBBBBBBBBBBB' }))).codes).toEqual(['mandate_agent_mismatch']);
    expect((await submit(doc({ expiresAt: new Date(NOW - 1).toISOString(), issuedAt: new Date(NOW - 86400e3).toISOString() }))).codes).toEqual(['mandate_expired']);
    expect((await submit(doc({ perPurchaseCapCents: 10.5 }))).codes).toEqual(['mandate_invalid']);
    expect((await svc.submit({ agent: AGENT, body: { mandate: doc(), principalSignature: 'x' } })).codes).toEqual(['body_invalid']);
    await new PrincipalService({ stores, hasher }).revoke({ credentialId: cred });
    expect((await submit(doc())).codes).toEqual(['credential_revoked']);
  });
  it('reserve: scope, idempotency, per-purchase cap, not found', async () => {
    const { ref } = await submit(doc());
    expect((await co(ref, 1)).codes).toEqual(['reservation_ok']);
    expect((await co(ref, 1)).codes).toEqual(['reservation_existing']);
    expect((await co(ref, 1, 101)).codes).toEqual(['idempotency_conflict']);
    expect((await co(ref, 2, 501)).codes).toEqual(['over_per_purchase_cap']);
    expect((await co(ref, 3, 100, { category: 'toys' })).codes).toEqual(['category_out_of_scope']);
    expect((await co('KMD-AAAAAAAAAAAAAAAA', 4)).codes).toEqual(['mandate_not_found']);
    expect((await co(ref, 5, 100, { amountCents: 1.5 })).codes).toEqual(['body_invalid']);
    t.now = NOW + 8 * 86400e3;
    expect((await co(ref, 6)).codes).toEqual(['mandate_expired']);
  });
  it('principal revocation: window, replay, ownership; immediate for queued reservations', async () => {
    const { ref } = await submit(doc());
    const st = (over = {}) => ({ v: 1, mandateId: ref, credentialId: cred, revokedAt: new Date(t.now).toISOString(), nonce: randomBytes(16).toString('base64url'), ...over });
    const body = (s, key = pk) => ({ revocation: s, principalSignature: signBytes(key.privateKey, canonicalRevocationBytes(s)) });
    expect((await svc.revokeByPrincipal({ mandateId: ref, body: body(st({ revokedAt: new Date(NOW - 61e3).toISOString() })) })).codes).toEqual(['statement_window']);
    expect((await svc.revokeByPrincipal({ mandateId: ref, body: body(st(), testKey('principal-9')) })).codes).toEqual(['principal_signature_invalid']);
    expect((await co(ref, 10)).codes).toEqual(['reservation_ok']);
    const s1 = st();
    // reservations racing a revocation lose no update; once the revocation returned, every reservation is refused
    const racing = Array.from({ length: 10 }, (_, i) => co(ref, 20 + i));
    const rev = await svc.revokeByPrincipal({ mandateId: ref, body: body(s1) });
    expect(rev.codes).toEqual(['mandate_revoked_now']);
    const settled = await Promise.all(racing);
    const m = await stores.mandates.get(ref);
    expect(m.spentCents).toBe(100 * (1 + settled.filter(r => r.codes[0] === 'reservation_ok').length));
    expect((await co(ref, 11)).codes).toEqual(['mandate_revoked']);
    expect((await svc.revokeByPrincipal({ mandateId: ref, body: body(s1) })).codes).toEqual(['statement_replay']);
    expect((await svc.revokeByPrincipal({ mandateId: ref, body: body(st()) })).codes).toEqual(['mandate_already_revoked']);
    const noStore = new MandateService({ stores, hasher, nonceStore: { claim: async () => 'unavailable' }, clock: () => t.now });
    expect((await noStore.revokeByPrincipal({ mandateId: ref, body: body(st()) })).codes).toEqual(['replay_check_unavailable']);
  });
});

describe('the cumulative cap under a guaranteed interleaving', () => {
  async function serviceRace(lock) {
    const db = fakeQueryDb({ slow: true });
    const stores = createKyaStores({ getDb: () => db });
    const m = { mandateId: 'KMD-AAAAAAAAAAAAAAAA', credentialId: 'KPC-AAAAAAAAAAAAAAAA', agentId: AGENT.agentId, operatorId: AGENT.operatorId, scope: { currency: 'USD', perPurchaseCapCents: 100, cumulativeCapCents: 1000, categories: ['electronics'] }, issuedAt: '2026-12-01T00:00:00.000Z', expiresAt: '2027-01-01T00:00:00.000Z', status: 'active', spentCents: 0, reservations: {} };
    await stores.mandates.put(m);
    const svc = new MandateService({ stores, hasher, clock: () => NOW, ...(lock ? { lock } : {}) });
    const res = await Promise.all(Array.from({ length: 50 }, (_, i) => svc.reserve({ agent: AGENT, body: { mandateId: m.mandateId, checkoutRef: `chk_ref_${String(i).padStart(4, '0')}`, amountCents: 30, currency: 'USD', counterparty: 'SLR-A1', category: 'electronics' }, requestId: 'KRQ-AAAAAAAAAAAAAAAA' })));
    return { approvedCents: res.filter(r => r.codes[0] === 'reservation_ok').length * 30, spent: (await stores.mandates.get(m.mandateId)).spentCents };
  }
  it('locked: 50 concurrent reservations of 30 cents against 1000 approve exactly 990', async () => {
    expect(await serviceRace(null)).toEqual({ approvedCents: 990, spent: 990 });
  });
  it('control: the same race without the lock approves more than the cap (lost updates) — the test can fail', async () => {
    const r = await serviceRace((_key, fn) => fn());
    expect(r.approvedCents).toBeGreaterThan(1000);
    expect(r.spent).toBeLessThan(r.approvedCents);
  });
});
```

- [ ] **Step 2: Run it to make sure it fails** — `npx vitest run backend/services/kya/__tests__/mandate-service.test.js` → FAIL.

- [ ] **Step 3: Implement** `principals.js` (ruling 13):

```js
// backend/services/kya/principals.js — principal credentials (simulated passkeys; plan K1 R7, ruling 13). Enrolment is the
// platform's own account system, not an agent call: in K1 only the simulator CLI and tests call enroll() in process (no
// route exists). The raw principal id is hashed (KYA_HASH_KEY) and masked at enrolment and never stored, logged or published.
import { jwkThumbprint, normalizePublicJwk } from '../../agents/core/agent-identity/jwk.js';
import { credentialIdFor } from './ids.js';
import { registryEvent } from './events.js';
import { KyaError } from './registry.js';

export const PRINCIPAL_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
/** The one mask (admin views): first 4 and last 4 characters, e.g. BYR-…GHIJ. */
export const maskPrincipal = (id) => `${String(id).slice(0, 4)}…${String(id).slice(-4)}`;

export class PrincipalService {
  constructor({ stores, hasher, publisher = null, clock = Date.now }) { Object.assign(this, { stores, hasher, publisher, clock }); }

  async enroll({ principalId, publicJwk, runId = null, simulated = false }) {
    if (typeof principalId !== 'string' || !PRINCIPAL_ID_RE.test(principalId)) throw new KyaError('principal_invalid', 400);
    let jwk;
    try { jwk = normalizePublicJwk(publicJwk); } catch (err) { throw new KyaError(err.code || 'jwk_invalid', 400); }
    const thumbprint = jwkThumbprint(jwk);
    const credentialId = credentialIdFor(thumbprint);
    const principalHash = this.hasher.hash('principal', principalId);
    const existing = await this.stores.credentials.get(credentialId);
    if (existing) {
      if (existing.principalHash !== principalHash) throw new KyaError('credential_in_use', 409);
      return { credentialId, created: false };
    }
    const at = new Date(this.clock()).toISOString();
    const row = await this.stores.credentials.put({ credentialId, thumbprint, principalHash, principalMask: maskPrincipal(principalId), publicJwk: jwk, status: 'active', enrolledAt: at, updatedAt: at, runId, simulated });
    this.publisher?.publishRegistry(registryEvent({ type: 'credential.enrolled', ts: at, credentialId, status: 'active', codes: [], runId: row.runId ?? null, simulated: row.simulated === true }));
    return { credentialId, created: true };
  }

  async revoke({ credentialId }) {
    const c = await this.stores.credentials.get(credentialId);
    if (!c) throw new KyaError('credential_not_found', 404);
    if (c.status === 'revoked') return { status: 'revoked' };
    const at = new Date(this.clock()).toISOString();
    await this.stores.credentials.update({ ...c, status: 'revoked', revokedAt: at, updatedAt: at });
    return { status: 'revoked' };
  }
}
```

`mandates.js` (rulings 13–14):

```js
// backend/services/kya/mandates.js — principal-signed mandates (spec §5, plan K1 R7, rulings 13-14). submit(): an agent
// presents a mandate its principal signed; revokeByPrincipal(): a principal-signed revocation statement (no agent signature
// needed), immediate; reserve(): one agent checkout reserves against the mandate. Revocation and reservation of one mandate
// run strictly one after another under the per-mandate lock (single gateway, documented), so concurrent checkouts can never
// exceed the cumulative cap and a reservation queued behind a revocation sees `mandate_revoked`. Reservations are idempotent
// per (mandate, checkoutRef). K1 never releases a reservation (no checkout outcome feed until K2/K4: documented).
import { verify } from 'crypto';
import { publicKeyObjectOf } from '../../agents/core/agent-identity/jwk.js';
import { WINDOW, NONCE_TTL_MS } from '../../agents/core/agent-identity/signature-base.js';
import {
  validateMandateDocument, canonicalMandateBytes, mandateDigest, mandateCanonical, validateRevocation, canonicalRevocationBytes,
  scopeCodes, reserveSpend, MANDATE_LIMITS
} from '../../agents/core/agent-identity/mandate.js';
import { mandateIdFor, reservationIdFor, CLIENT_REF_RE } from './ids.js';
import { registryEvent } from './events.js';
import { createKeyedLock } from './keyed-lock.js';
import { CURRENCIES, CATEGORIES, MANDATE_ID_RE } from './constants.js';

const SIG_RE = /^[A-Za-z0-9_-]{86}$/;
const SCOPE_ENTRY_RE = /^[A-Za-z0-9_:.-]{1,64}$/;
const isPlain = (o) => o !== null && typeof o === 'object' && !Array.isArray(o);
const exactKeys = (o, keys) => isPlain(o) && Object.keys(o).sort().join(',') === [...keys].sort().join(',');
const principalSigOk = (bytes, sig, jwk) => { try { return verify(null, bytes, publicKeyObjectOf(jwk), Buffer.from(sig, 'base64url')); } catch { return false; } };

export class MandateService {
  constructor({ stores, hasher, publisher = null, nonceStore = null, clock = Date.now, lock = createKeyedLock() }) {
    Object.assign(this, { stores, hasher, publisher, nonceStore, clock, withLock: lock });
  }

  _event(type, m, codes = []) {
    this.publisher?.publishRegistry(registryEvent({ type, ts: new Date(this.clock()).toISOString(), operatorId: m.operatorId, agentId: m.agentId, mandateId: m.mandateId, status: m.status, codes, runId: m.runId ?? null, simulated: m.simulated === true }));
  }

  async submit({ agent, body }) {
    if (!exactKeys(body, ['mandate', 'principalSignature']) || typeof body.principalSignature !== 'string' || !SIG_RE.test(body.principalSignature)) return { codes: ['body_invalid'] };
    const nowMs = this.clock();
    const doc = body.mandate;
    const codes = validateMandateDocument(doc, { currencies: CURRENCIES, categories: CATEGORIES, nowMs });
    if (codes.length) return { codes };
    if (doc.agentId !== agent.agentId) return { codes: ['mandate_agent_mismatch'] };
    const cred = await this.stores.credentials.get(doc.credentialId);
    if (!cred) return { codes: ['credential_not_found'] };
    if (cred.status !== 'active') return { codes: ['credential_revoked'] };
    if (!principalSigOk(canonicalMandateBytes(doc), body.principalSignature, cred.publicJwk)) return { codes: ['principal_signature_invalid'] };
    const mandateId = mandateIdFor(mandateDigest(doc));
    return this.withLock(mandateId, async () => {
      if (await this.stores.mandates.get(mandateId)) return { codes: ['mandate_exists'], ref: mandateId };
      const at = new Date(this.clock()).toISOString();
      const scope = { currency: doc.currency, perPurchaseCapCents: doc.perPurchaseCapCents, cumulativeCapCents: doc.cumulativeCapCents, ...(doc.counterparties ? { counterparties: doc.counterparties } : {}), ...(doc.categories ? { categories: doc.categories } : {}) };
      const row = await this.stores.mandates.put({
        mandateId, credentialId: cred.credentialId, principalHash: cred.principalHash, principalMask: cred.principalMask, agentId: agent.agentId, operatorId: agent.operatorId,
        scope, issuedAt: doc.issuedAt, expiresAt: doc.expiresAt, canonical: mandateCanonical(doc), principalSignature: body.principalSignature,
        status: 'active', spentCents: 0, reservations: {}, createdAt: at, updatedAt: at, runId: agent.runId ?? null, simulated: agent.simulated === true
      });
      this._event('mandate.created', row);
      return { codes: ['mandate_created'], ref: mandateId };
    });
  }

  /** Principal-signed revocation: window (60 s past / 5 s future on revokedAt), replay (nonce store, scoped to the credential),
   *  credential, signature, ownership — then the revocation itself under the mandate lock. */
  async revokeByPrincipal({ mandateId, body }) {
    if (typeof mandateId !== 'string' || !MANDATE_ID_RE.test(mandateId)) return { codes: ['statement_invalid'] };
    if (!exactKeys(body, ['principalSignature', 'revocation']) || typeof body.principalSignature !== 'string' || !SIG_RE.test(body.principalSignature)) return { codes: ['body_invalid'] };
    const st = body.revocation;
    if (validateRevocation(st).length || st.mandateId !== mandateId) return { codes: ['statement_invalid'] };
    const nowMs = this.clock();
    const t = Date.parse(st.revokedAt);
    if (t > nowMs + WINDOW.futureSec * 1000 || t < nowMs - WINDOW.pastSec * 1000) return { codes: ['statement_window'] };
    const cred = await this.stores.credentials.get(st.credentialId);
    if (!cred) return { codes: ['credential_not_found'] };
    if (!principalSigOk(canonicalRevocationBytes(st), body.principalSignature, cred.publicJwk)) return { codes: ['principal_signature_invalid'] };
    const m0 = await this.stores.mandates.get(mandateId);
    if (!m0) return { codes: ['mandate_not_found'] };
    if (m0.credentialId !== cred.credentialId) return { codes: ['statement_invalid'], m: m0 };
    const claim = this.nonceStore ? await this.nonceStore.claim(this.hasher.hash('nonce', `principal:${cred.credentialId}:${st.nonce}`), NONCE_TTL_MS) : 'unavailable';
    if (claim === 'seen') return { codes: ['statement_replay'], m: m0 };
    if (claim !== 'claimed') return { codes: ['replay_check_unavailable'], m: m0 };
    return this.withLock(mandateId, async () => {
      const m = await this.stores.mandates.get(mandateId);
      if (m.status === 'revoked') return { codes: ['mandate_already_revoked'], ref: mandateId, m };
      const at = new Date(this.clock()).toISOString();
      const row = await this.stores.mandates.update({ ...m, status: 'revoked', revokedAt: at, revokedBy: 'principal', updatedAt: at });
      this._event('mandate.revoked', row);
      return { codes: ['mandate_revoked_now'], ref: mandateId, m: row };
    });
  }

  /** One agent checkout. Body { mandateId, checkoutRef, amountCents, currency, counterparty, category } (strict). */
  async reserve({ agent, body, requestId }) {
    if (!exactKeys(body, ['amountCents', 'category', 'checkoutRef', 'counterparty', 'currency', 'mandateId']) || (typeof body.mandateId !== 'string' || !MANDATE_ID_RE.test(body.mandateId))
      || (typeof body.checkoutRef !== 'string' || !CLIENT_REF_RE.test(body.checkoutRef)) || !Number.isSafeInteger(body.amountCents) || body.amountCents < 1 || body.amountCents > MANDATE_LIMITS.maxCapCents
      || typeof body.currency !== 'string' || (typeof body.counterparty !== 'string' || !SCOPE_ENTRY_RE.test(body.counterparty)) || !CATEGORIES.includes(body.category)) return { codes: ['body_invalid'] };
    const reservationId = reservationIdFor(body.mandateId, body.checkoutRef);
    return this.withLock(body.mandateId, async () => {
      const m = await this.stores.mandates.get(body.mandateId);
      if (!m) return { codes: ['mandate_not_found'], mandateId: body.mandateId };
      const nowMs = this.clock();
      const out = { mandateId: m.mandateId, amountCents: body.amountCents, currency: body.currency };
      const codes = scopeCodes(m, { agentId: agent.agentId, amountCents: body.amountCents, currency: body.currency, counterparty: body.counterparty, category: body.category, atMs: nowMs });
      if (codes.length) return { codes, ...out };
      const at = new Date(nowMs).toISOString();
      const r = reserveSpend({ spentCents: m.spentCents, reservations: m.reservations, cumulativeCapCents: m.scope.cumulativeCapCents }, { reservationId, amountCents: body.amountCents, counterparty: body.counterparty, category: body.category, checkoutRef: body.checkoutRef, requestId, at });
      if (r.next) await this.stores.mandates.update({ ...m, ...r.next, updatedAt: at });
      return { codes: r.codes, ref: m.mandateId, ...(r.reservation ? { reservationId } : {}), ...out };
    });
  }
}
```

- [ ] **Step 4: Run the tests to verify they pass** — `npx vitest run backend/services/kya/__tests__/mandate-service.test.js` → PASS (7 tests; the lock-free control must FAIL its cap — it asserts `approvedCents > 1000` — which proves the locked assertion is not vacuous). Then the full unit command.

- [ ] **Step 5: Commit**

```bash
git add backend/services/kya
git commit -m "feat(kya): principal credentials (hashed, masked) and the mandate service — principal-signed submission and revocation, idempotent reservation under a per-mandate lock

Co-Authored-By: Claude Opus 5.6 <noreply@anthropic.com>"
```

---

### Task 8: The Redis replay store, the rate limiter, the ingress verifier and the signed ingress router — the K1 floor end to end over loopback HTTP

**Amendments (controller, 2026-12-23; binding, they override the code and text below where they differ):**
- N12 (changes ruling 9; corrected after the Task 8 review): the per-key rate bucket is charged only after the nonce claim answers `claimed`, so only a freshly signed request can use it up; the IP bucket bounds forged and replayed traffic. A `replay` row names the key only as a claim (`keyId`, no `keyRef`) and takes no run from it. Tests: 120 forged requests naming a victim's key, and one captured request resent 125 times, each followed by the victim's fresh request, which verifies.
- Body bytes (found in Task 3): never turn a non-Buffer `request.body` into "no body". A Buffer is used as is; no body is accepted only when the request declares none (no `transfer-encoding`, `content-length` absent or 0) and nothing was parsed; anything else is refused (`body_invalid`). Test over loopback HTTP that a bodyless signature on a request that carries a body is refused, also when another body parser ran first, and that a genuine bodyless GET still verifies.
- N15: verify the signature before answering any key role or status, so a caller who does not hold the key learns only `signature_invalid`, and a forged request is not logged under the victim's run. Test it with a revoked and a rotated key.
- N13: after the nonce claim, re-read the key and apply `keyStatusCodes` again together with operator and agent standing; for `checkout` do it through `reserve`'s `recheck` inside the mandate lock. Test: a revocation completing between the first key read and the nonce claim is refused, for whoami and for checkout.
- `reserve`'s `recheck` returns refusal codes only (leave out info codes such as `operator_restricted`, which stay on the verdict; a list of only info codes throws `recheck_invalid`), and `reserve` needs the `KRQ-` request id.
- N1 test: accept at `created` - 5 s, resend the same bytes at `created` + 60.5 s: `replay`.
- N14: move the stored key's `validFrom` back 120 s and assert the -50 s skew case without the `if`.
- N15: send one signed request 10 times in parallel: exactly one `verified`, the rest `replay`. `express.raw` gets `inflate: false` (`content-encoding` is not signed): a compressed body is refused with a fixed error. The memory rate limiter keeps one map per kind and purges only when the bucket number changes. Delete the unused eslint-disable directive.

**Implementer:** opus.

**Files:**
- Create: `backend/services/kya/nonce-store.js`, `rate-limit.js`, `verifier.js`, `ingress.js`
- Create: `backend/evaluation/kya/memory-nonce-store.js` (evaluation and tests only)
- Modify: `backend/evaluation/shared/__tests__/memory-query-db-guard.test.js` (`:15`: `EVAL_ONLY` gains `'evaluation/kya'`)
- Test (create): `backend/services/kya/__tests__/helpers/kya-world.js`, `replay-store.test.js`, `verifier.test.js`, `mandates-http.test.js`

**Interfaces:**
- Consumes (Tasks 2–7): `parseSignedRequest`, `windowCodes`, `verifyEd25519`, `jwkThumbprint`, `normalizePublicJwk`, `keyStatusCodes`, `trustResultOf`, `normalizeCodes`, `NONCE_TTL_MS`; `percentiles`; `operatorIdFor`, `keyRefFor`, `newRequestId`, `signatureAgentFor`; `requestEvent`; constants; `RegistryService`, `MandateService`, `PrincipalService`, `KyaPublisher`, `createKyaStores`, `loadKybData`; `fakeQueryDb`; `testKey`.
- Produces:
  - `nonce-store.js`: `NONCE_PREFIX = 'kya:nonce:v1'`, `withTimeout(promise, ms)`, `RedisNonceStore({ getRedis, isAvailable, prefix?, timeoutMs? })` — `claim(hash, ttlMs) → 'claimed' | 'seen' | 'unavailable'`, `status()`.
  - `rate-limit.js`: `RATE_PREFIX = 'kya:rl:v1'`, `RateLimiter({ getRedis?, isAvailable?, limits: { key, ip }, prefix?, clock?, timeoutMs?, maxMemoryKeys? })` — `hit(kind, hash) → { allowed, backend }`, `status()`.
  - `verifier.js`: `ROUTES` (`apply`, `register_agent`, `register_key`, `rotate_key`, `revoke_key`, `submit_mandate`, `checkout`, `whoami`, `revoke_mandate`), `KyaVerifier({ stores, hasher, nonceStore, rateLimiter, registry, mandates, publisher?, origin, clock, log })` — `handle({ route, params, request: { method, originalUrl, headers, rawHeaders, body: Buffer, remoteAddress } }) → { http, verdict, codes, requestId, ref }`, `status()`; `origin` is a mutable property (the offline replay sets it after `listen(0)`).
  - `ingress.js`: `KYA_INGRESS_LIMIT = '16kb'`, `RESPONSE_ONLY_CODES`, `ingressEnabled(env)`, `kyaRawBodyParsers() → [rawParser, errorHandler]`, `createKyaIngressRouter({ getRuntime, enabled?, onError? })` (routes of ruling 10/13/14 plus `GET /whoami`; `getRuntime().verifier` required, else `503 { verdict: 'unverified', codes: [coreStatus.reason] }`).
  - `evaluation/kya/memory-nonce-store.js`: `MemoryNonceStore({ clock?, available? })` (same `claim` contract; `available` is writable so tests can simulate an outage).
  - Test helper `kya-world.js`: `startKyaWorld({ clock?, limits?, slow?, nonceStore?, lock? }) → { stores, registry, principals, mandates, runtime, origin, produced, audits, nonces, send, resend, rawSend, onboard, mandateFor, revokeMandate, close }`, `TEST_KEY`, `RUN`, `APPLICATION` — reused by Tasks 10 and 12.

- [ ] **Step 1: Write the failing tests.** `__tests__/helpers/kya-world.js`:

```js
// backend/services/kya/__tests__/helpers/kya-world.js — an in-process KYA stack for unit tests: memory db, memory nonce
// store, memory rate limiter, captured audit and Kafka, the real ingress router over loopback HTTP (node:http, so duplicate
// headers are real). Test-only keys; nothing here touches Redis, Kafka, Postgres or the network.
import http from 'http';
import express from 'express';
import { randomBytes } from 'crypto';
import { fakeQueryDb } from '../../../../evaluation/shared/memory-query-db.js';
import { createKeyedHasher } from '../../../../agents/core/agent-identity/hashing.js';
import { signRequest, signBytes } from '../../../../agents/core/agent-identity/signing.js';
import { canonicalMandateBytes, canonicalRevocationBytes } from '../../../../agents/core/agent-identity/mandate.js';
import { testKey } from '../../../../agents/core/agent-identity/__tests__/helpers.js';
import { createKyaStores } from '../../stores.js';
import { RegistryService } from '../../registry.js';
import { PrincipalService } from '../../principals.js';
import { MandateService } from '../../mandates.js';
import { KyaVerifier } from '../../verifier.js';
import { RateLimiter } from '../../rate-limit.js';
import { KyaPublisher } from '../../events.js';
import { loadKybData } from '../../kyb.js';
import { createKyaIngressRouter, kyaRawBodyParsers } from '../../ingress.js';
import { signatureAgentFor, operatorIdFor } from '../../ids.js';
import { MemoryNonceStore } from '../../../../evaluation/kya/memory-nonce-store.js';

export const TEST_KEY = 'ab'.repeat(32);
export const RUN = 'KSIM-3047_20261221T1200';
export const APPLICATION = { legalName: 'Northwind Agent Works Ltd', country: 'GB', registryNumber: 'SR-100101', contactDomain: 'northwind-agents.test' };

export async function startKyaWorld({ clock = Date.now, limits = { key: { limit: 1000, windowSec: 10 }, ip: { limit: 5000, windowSec: 10 } }, slow = true, nonceStore = null, lock = undefined } = {}) {
  const db = fakeQueryDb({ slow });
  const getDb = () => db;
  const hasher = createKeyedHasher(TEST_KEY);
  const stores = createKyaStores({ getDb });
  const produced = [];
  const audits = [];
  const publisher = new KyaPublisher({ getStreaming: () => ({ produce: async (topic, key, value) => { produced.push({ topic, key, value }); } }) });
  const nonces = nonceStore ?? new MemoryNonceStore({ clock });
  const registry = new RegistryService({ stores, hasher, publisher, getAudit: () => ({ record: async (e) => { audits.push(e); } }), kybData: loadKybData(), clock });
  const principals = new PrincipalService({ stores, hasher, publisher, clock });
  const mandates = new MandateService({ stores, hasher, publisher, nonceStore: nonces, clock, ...(lock ? { lock } : {}) });
  const app = express();
  app.use('/api/kya/agent', ...kyaRawBodyParsers());
  app.use(express.json());
  const runtime = {};
  app.use('/api/kya/agent', createKyaIngressRouter({ getRuntime: () => runtime, enabled: () => true }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  const origin = `http://127.0.0.1:${server.address().port}`;
  runtime.verifier = new KyaVerifier({ stores, hasher, nonceStore: nonces, rateLimiter: new RateLimiter({ limits, clock }), registry, mandates, publisher, origin, clock, log: () => {} });

  const rawSend = (method, path, headers, bytes) => new Promise((resolve, reject) => {
    const req = http.request(origin + path, { method, headers: { ...headers, ...(bytes ? { 'content-type': 'application/json', 'content-length': bytes.length } : {}) } }, (res) => {
      let d = ''; res.on('data', (c) => { d += c; }); res.on('end', () => resolve({ status: res.statusCode, ...JSON.parse(d) }));
    });
    req.on('error', reject); if (bytes) req.write(bytes); req.end();
  });
  /** A signed request. created defaults to the clock; `mutate(headers)` lets a test break one thing. */
  const send = (method, path, { key, opId, body = null, createdSec = null, nonce = null, mutate = null, run = RUN } = {}) => {
    const bytes = body === null ? null : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
    const created = createdSec ?? Math.floor(clock() / 1000);
    const { headers } = signRequest({ privateKey: key.privateKey, method, targetUri: origin + path, signatureAgent: signatureAgentFor(origin, opId), body: bytes, created, expires: created + 60, nonce: nonce ?? randomBytes(16).toString('base64url'), keyid: key.keyid });
    const h = { ...(mutate ? mutate({ ...headers }) : headers), 'x-kya-sim-run': run };
    return rawSend(method, path, h, bytes).then(r => ({ ...r, sent: { method, path, headers: h, bytes } }));
  };
  const resend = (s) => rawSend(s.method, s.path, s.headers, s.bytes);

  /** Apply + activate an operator, register one agent and one key: the common fixture. */
  async function onboard({ rootLabel = 'root-1', agentLabel = 'agent-key-1', application = APPLICATION, categories = ['electronics', 'home'] } = {}) {
    const root = testKey(rootLabel);
    const opId = operatorIdFor(root.keyid);
    const applied = await send('POST', '/api/kya/agent/operators/apply', { key: root, opId, body: { ...application, rootKey: root.publicJwk } });
    const act = await registry.activateOperator({ operatorId: opId, reasonCode: 'kyb_verified', reviewer: { reviewerId: 'kya1-a' } });
    if (act.pendingSecondReview) await registry.activateOperator({ operatorId: opId, reasonCode: 'kyb_verified', reviewer: { reviewerId: 'kya1-b' } });
    const agentRes = await send('POST', `/api/kya/agent/operators/${opId}/agents`, { key: root, opId, body: { agentRef: `ref_${agentLabel.replace(/[^a-z0-9]/g, '')}`, purpose: 'shopping', categories } });
    const agentKey = testKey(agentLabel);
    const keyRes = await send('POST', `/api/kya/agent/operators/${opId}/agents/${agentRes.ref}/keys`, { key: root, opId, body: { publicKey: agentKey.publicJwk, validTo: new Date(clock() + 86400e3).toISOString() } });
    return { root, opId, agentId: agentRes.ref, agentKey, keyRef: keyRes.ref, applied, agentRes, keyRes };
  }
  async function mandateFor({ agentId, agentKey, opId, principalLabel = 'principal-1', principalId = 'BYR-ABCDEFGHIJ', over = {} }) {
    const pk = testKey(principalLabel);
    const { credentialId } = await principals.enroll({ principalId, publicJwk: pk.publicJwk, runId: RUN, simulated: true });
    const doc = { v: 1, credentialId, agentId, currency: 'USD', perPurchaseCapCents: 500, cumulativeCapCents: 1000, categories: ['electronics'], issuedAt: new Date(clock() - 1000).toISOString(), expiresAt: new Date(clock() + 7 * 86400e3).toISOString(), nonce: randomBytes(16).toString('base64url'), ...over };
    const r = await send('POST', '/api/kya/agent/mandates', { key: agentKey, opId, body: { mandate: doc, principalSignature: signBytes(pk.privateKey, canonicalMandateBytes(doc)) } });
    return { ...r, mandateId: r.ref, credentialId, principalKey: pk, doc };
  }
  const revokeMandate = ({ mandateId, credentialId, principalKey, revokedAt = new Date(clock()).toISOString(), nonce = randomBytes(16).toString('base64url') }) => {
    const st = { v: 1, mandateId, credentialId, revokedAt, nonce };
    const bytes = Buffer.from(JSON.stringify({ revocation: st, principalSignature: signBytes(principalKey.privateKey, canonicalRevocationBytes(st)) }));
    return rawSend('POST', `/api/kya/agent/mandates/${mandateId}/revoke`, { 'x-kya-sim-run': RUN }, bytes);
  };
  const close = () => new Promise(r => server.close(r));
  return { db, getDb, stores, hasher, registry, principals, mandates, runtime, origin, produced, audits, nonces, send, resend, rawSend, onboard, mandateFor, revokeMandate, close };
}
```

`replay-store.test.js`:

```js
// plan K1 Task 8 (R4): the Redis nonce store (SET NX PX, TTL = window, unavailable never "claimed") and the rate limiter
// (Redis INCR + PEXPIRE, in-memory fallback, keyed hashes only) against a fake ioredis client.
import { describe, it, expect } from 'vitest';
import { RedisNonceStore, NONCE_PREFIX } from '../nonce-store.js';
import { RateLimiter, RATE_PREFIX } from '../rate-limit.js';
import { NONCE_TTL_MS } from '../../../agents/core/agent-identity/signature-base.js';

function fakeRedis({ fail = false, hang = false } = {}) {
  const kv = new Map(); const calls = [];
  return {
    kv, calls,
    set: async (k, v, px, ttl, nx) => { calls.push(['set', k, px, ttl, nx]); if (hang) return new Promise(() => {}); if (fail) throw Object.assign(new Error('boom'), { code: 'ECONNRESET' }); if (kv.has(k)) return null; kv.set(k, v); return 'OK'; },
    multi() { const ops = []; const m = { incr: (k) => { ops.push(['incr', k]); return m; }, pexpire: (k, ms) => { ops.push(['pexpire', k, ms]); return m; }, exec: async () => { calls.push(['multi', ...ops]); if (fail) throw new Error('boom'); const k = ops[0][1]; kv.set(k, (kv.get(k) || 0) + 1); return [[null, kv.get(k)], [null, 1]]; } }; return m; }
  };
}

describe('RedisNonceStore', () => {
  it('first sight claims with SET NX PX <window>; a second sight is a replay; keys hold the hash only', async () => {
    const r = fakeRedis();
    const s = new RedisNonceStore({ getRedis: () => r, isAvailable: () => true });
    expect(await s.claim('knc_' + 'a'.repeat(32), NONCE_TTL_MS)).toBe('claimed');
    expect(await s.claim('knc_' + 'a'.repeat(32), NONCE_TTL_MS)).toBe('seen');
    expect(r.calls[0]).toEqual(['set', `${NONCE_PREFIX}:knc_${'a'.repeat(32)}`, 'PX', 70000, 'NX']);
  });
  it('not configured, not ready, an error or a hang are "unavailable" (the verifier answers unverified)', async () => {
    expect(await new RedisNonceStore({ getRedis: () => null, isAvailable: () => true }).claim('x', 1)).toBe('unavailable');
    expect(await new RedisNonceStore({ getRedis: () => fakeRedis(), isAvailable: () => false }).claim('x', 1)).toBe('unavailable');
    const e = new RedisNonceStore({ getRedis: () => fakeRedis({ fail: true }), isAvailable: () => true });
    expect(await e.claim('x', 1)).toBe('unavailable');
    expect(e.status().lastFailureCode).toBe('ECONNRESET');
    const h = new RedisNonceStore({ getRedis: () => fakeRedis({ hang: true }), isAvailable: () => true, timeoutMs: 5 });
    expect(await h.claim('x', 1)).toBe('unavailable');
    expect(h.status().lastFailureCode).toBe('redis_timeout');
  });
});

describe('RateLimiter', () => {
  const limits = { key: { limit: 3, windowSec: 10 }, ip: { limit: 2, windowSec: 10 } };
  it('Redis fixed window per kind and hash', async () => {
    const r = fakeRedis();
    const t = { now: Date.parse('2026-12-21T12:00:00.000Z') };
    const l = new RateLimiter({ getRedis: () => r, isAvailable: () => true, limits, clock: () => t.now });
    const res = [];
    for (let i = 0; i < 4; i++) res.push((await l.hit('key', 'kkh_x')).allowed);
    expect(res).toEqual([true, true, true, false]);
    expect([...r.kv.keys()][0]).toMatch(new RegExp(`^${RATE_PREFIX}:key:kkh_x:\\d+$`));
    t.now += 10000;
    expect((await l.hit('key', 'kkh_x')).allowed).toBe(true);
    expect(l.status()).toMatchObject({ redis: 5, memory: 0, limited: 1 });
  });
  it('falls back to memory (bounded) when Redis is absent or failing', async () => {
    const l = new RateLimiter({ getRedis: () => fakeRedis({ fail: true }), isAvailable: () => true, limits, maxMemoryKeys: 2 });
    expect((await l.hit('ip', 'a')).backend).toBe('memory');
    await l.hit('ip', 'a');
    expect((await l.hit('ip', 'a')).allowed).toBe(false);
    await l.hit('ip', 'b'); await l.hit('ip', 'c');
    expect(l.status().memoryKeys).toBeLessThanOrEqual(2);
    expect(l.status().redisFailures).toBeGreaterThan(0);
  });
  it('refuses a malformed limits config', () => {
    expect(() => new RateLimiter({ limits: { key: { limit: 0, windowSec: 10 } } })).toThrow(/rate_limits_invalid/);
  });
});
```

`verifier.test.js`:

```js
// plan K1 Task 8 (R2-R5): the ingress verifier end to end over loopback HTTP — every K1 attack is refused, every benign
// lookalike verifies, replay needs the nonce store (unavailable -> unverified, never verified), the request log and the
// kya.requests events carry ids and codes only.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { testKey } from '../../../agents/core/agent-identity/__tests__/helpers.js';
import { REQUEST_EVENT_KEYS, REGISTRY_EVENT_KEYS } from '../events.js';
import { STORE_FIELDS } from '../stores.js';
import { keyRefFor, operatorIdFor } from '../ids.js';
import { startKyaWorld, RUN } from './helpers/kya-world.js';

let w; let a;
beforeAll(async () => { w = await startKyaWorld(); a = await w.onboard(); });
afterAll(() => w.close());
const whoami = (o = {}) => w.send('GET', '/api/kya/agent/whoami', { key: a.agentKey, opId: a.opId, ...o });

describe('onboarding through the ingress', () => {
  it('apply is proof of possession and leaves the operator pending until an analyst activates it', async () => {
    expect(a.applied.verdict).toBe('verified');
    expect(a.applied.codes).toEqual(['operator_pending']);
    expect(a.agentRes.codes).toEqual(['agent_registered']);
    expect(a.keyRes.codes).toEqual(['key_registered']);
    const root2 = testKey('root-2');
    const op2 = operatorIdFor(root2.keyid);
    await w.send('POST', '/api/kya/agent/operators/apply', { key: root2, opId: op2, body: { legalName: 'Bluefin Shopping Assistants Inc', country: 'US', registryNumber: 'SR-100102', contactDomain: 'bluefin-assist.test', rootKey: root2.publicJwk } });
    const r = await w.send('POST', `/api/kya/agent/operators/${op2}/agents`, { key: root2, opId: op2, body: { agentRef: 'ref_pending01', purpose: 'shopping', categories: ['home'] } });
    expect(r.verdict).toBe('unverified');
    expect(r.codes).toEqual(['key_not_active']);
  });
  it('apply signed by a different key than the body names is refused', async () => {
    const root3 = testKey('root-3');
    const r = await w.send('POST', '/api/kya/agent/operators/apply', { key: testKey('root-4'), opId: operatorIdFor(root3.keyid), body: { legalName: 'x ltd', country: 'GB', registryNumber: 'SR-100101', contactDomain: 'northwind-agents.test', rootKey: root3.publicJwk } });
    expect(r.codes).toEqual(['keyid_mismatch']);
  });
});

describe('the cryptographic floor (K1 attacks)', () => {
  it('a valid request verifies; its exact bytes sent again are a replay', async () => {
    const r = await whoami();
    expect(r.verdict).toBe('verified');
    const again = await w.resend(r.sent);
    expect(again.verdict).toBe('invalid');
    expect(again.codes).toEqual(['replay']);
  });
  it('forged, wrong key, impersonation of a known key id, unregistered agent', async () => {
    const forged = await whoami({ mutate: (h) => ({ ...h, signature: `sig1=:${Buffer.alloc(64, 7).toString('base64')}:` }) });
    expect([forged.verdict, forged.codes]).toEqual(['invalid', ['signature_invalid']]);
    const impostor = testKey('attacker-1');
    const imp = await w.send('GET', '/api/kya/agent/whoami', { key: { ...impostor, keyid: a.agentKey.keyid }, opId: a.opId });
    expect([imp.verdict, imp.codes]).toEqual(['invalid', ['signature_invalid']]);
    const stranger = await w.send('GET', '/api/kya/agent/whoami', { key: impostor, opId: a.opId });
    expect([stranger.verdict, stranger.codes]).toEqual(['unverified', ['unknown_key']]);
  });
  it('clock skew outside the window is invalid; inside the window (-50 s, +4 s) verifies', async () => {
    const now = Math.floor(Date.now() / 1000);
    expect((await whoami({ createdSec: now - 120 })).codes).toEqual(['created_too_old', 'signature_expired']);
    expect((await whoami({ createdSec: now + 30 })).codes).toEqual(['created_in_future']);
    const keyAgeSec = now - Math.floor(Date.parse((await w.stores.keys.get(a.agentKey.keyid)).validFrom) / 1000);
    if (keyAgeSec >= 50) expect((await whoami({ createdSec: now - 50 })).verdict).toBe('verified');
    expect((await whoami({ createdSec: now + 4 })).verdict).toBe('verified');
  });
  it('header smuggling, algorithm confusion and a component set without the digest', async () => {
    const dup = await whoami({ mutate: (h) => ({ ...h, 'signature-input': [h['signature-input'], h['signature-input']] }) });
    expect(dup.codes).toEqual(['header_duplicated']);
    const alg = await whoami({ mutate: (h) => ({ ...h, 'signature-input': h['signature-input'].replace('alg="ed25519"', 'alg="hmac-sha512"') }) });
    expect(alg.codes).toEqual(['alg_unsupported']);
    const r = await w.send('POST', '/api/kya/agent/checkout', { key: a.agentKey, opId: a.opId, body: { x: 1 }, mutate: (h) => ({ ...h, 'signature-input': h['signature-input'].replace(' "content-digest"', '') }) });
    expect(r.codes).toEqual(['components_invalid']);
  });
  it('an oversize body is refused before the verifier (413, codes only, not logged)', async () => {
    const before = (await w.stores.requests.listByRun(RUN)).length;
    const r = await w.send('POST', '/api/kya/agent/checkout', { key: a.agentKey, opId: a.opId, body: 'x'.repeat(20000) });
    expect([r.status, r.codes]).toEqual([413, ['body_too_large']]);
    expect((await w.stores.requests.listByRun(RUN)).length).toBe(before);
  });
  it('Signature-Agent must name the key owner\'s directory', async () => {
    const r = await whoami({ mutate: (h) => ({ ...h, 'signature-agent': '"http://evil.test/dir"' }) });
    expect(r.codes).toEqual(['signature_invalid']);   // covered: any change breaks the signature first
    const other = await w.send('GET', '/api/kya/agent/whoami', { key: a.agentKey, opId: operatorIdFor(testKey('root-elsewhere').keyid) });
    expect([other.verdict, other.codes]).toEqual(['invalid', ['signature_agent_mismatch']]);   // validly signed, wrong directory
  });
});

describe('key lifecycle through the ingress', () => {
  it('rotation keeps the old key during the overlap; operator revocation is immediate', async () => {
    const b = await w.onboard({ rootLabel: 'root-r', agentLabel: 'agent-key-r1', application: { legalName: 'Kestrel Commerce Automation GmbH', country: 'DE', registryNumber: 'SR-100103', contactDomain: 'kestrel-auto.test' } });
    const next = testKey('agent-key-r2');
    const rot = await w.send('POST', `/api/kya/agent/operators/${b.opId}/keys/${b.keyRef}/rotate`, { key: b.root, opId: b.opId, body: { newPublicKey: next.publicJwk, validTo: new Date(Date.now() + 86400e3).toISOString(), overlapSec: 600 } });
    expect(rot.codes).toEqual(['key_rotated']);
    expect((await w.send('GET', '/api/kya/agent/whoami', { key: b.agentKey, opId: b.opId })).verdict).toBe('verified');
    expect((await w.send('GET', '/api/kya/agent/whoami', { key: next, opId: b.opId })).verdict).toBe('verified');
    const rev = await w.send('POST', `/api/kya/agent/operators/${b.opId}/keys/${keyRefFor(next.keyid)}/revoke`, { key: b.root, opId: b.opId, body: { reasonCode: 'key_compromised' } });
    expect(rev.codes).toEqual(['key_revoked_now']);
    expect((await w.send('GET', '/api/kya/agent/whoami', { key: next, opId: b.opId })).codes).toEqual(['key_revoked']);
    // an agent key cannot sign registry calls, a root key cannot sign agent requests
    expect((await w.send('POST', `/api/kya/agent/operators/${b.opId}/agents`, { key: b.agentKey, opId: b.opId, body: { agentRef: 'ref_wrongrole', purpose: 'shopping', categories: ['home'] } })).codes).toEqual(['key_role_mismatch']);
    expect((await w.send('GET', '/api/kya/agent/whoami', { key: b.root, opId: b.opId })).codes).toEqual(['key_role_mismatch']);
  });
  it('a platform revocation (analyst) and a suspended operator stop the agent', async () => {
    const c = await w.onboard({ rootLabel: 'root-s', agentLabel: 'agent-key-s1', application: { legalName: 'Maple Cart Robotics Corp', country: 'CA', registryNumber: 'SR-100104', contactDomain: 'maplecart.test' } });
    await w.registry.suspendOperator({ operatorId: c.opId, reasonCode: 'abuse_reports', reviewer: { reviewerId: 'kya1-a' } });
    expect((await w.send('GET', '/api/kya/agent/whoami', { key: c.agentKey, opId: c.opId })).codes).toEqual(['operator_suspended']);
    await w.registry.revokeKeyByPlatform({ keyRef: c.keyRef, reasonCode: 'key_compromise_suspected', reviewer: { reviewerId: 'kya1-a' } });
    expect((await w.send('GET', '/api/kya/agent/whoami', { key: c.agentKey, opId: c.opId })).codes).toEqual(['key_revoked']);
  });
});

describe('replay protection needs the nonce store', () => {
  it('nonce store unavailable -> unverified replay_check_unavailable, never verified', async () => {
    w.nonces.available = false;
    try {
      const r = await whoami();
      expect([r.verdict, r.codes]).toEqual(['unverified', ['replay_check_unavailable']]);
    } finally { w.nonces.available = true; }
  });
});

describe('identity data on the log and the private topics', () => {
  it('request rows and events hold ids and codes only (no principal, legal name, key material, body or IP)', async () => {
    const m = await w.mandateFor({ agentId: a.agentId, agentKey: a.agentKey, opId: a.opId });
    await w.send('POST', '/api/kya/agent/checkout', { key: a.agentKey, opId: a.opId, body: { mandateId: m.mandateId, checkoutRef: 'chk_ref_0001', amountCents: 100, currency: 'USD', counterparty: 'SLR-A1', category: 'electronics' } });
    const rows = await w.stores.requests.listByRun(RUN);
    expect(rows.length).toBeGreaterThan(10);
    for (const r of rows) expect(Object.keys(r).every(k => STORE_FIELDS.kya_requests.includes(k))).toBe(true);
    for (const e of w.produced) {
      const keys = Object.keys(e.value);
      expect(keys.every(k => (e.topic === 'kya.requests' ? REQUEST_EVENT_KEYS : REGISTRY_EVENT_KEYS).includes(k)), e.topic).toBe(true);
    }
    const blob = JSON.stringify({ rows, events: w.produced });
    for (const s of ['BYR-ABCDEFGHIJ', 'Northwind', 'SR-100101', 'northwind-agents', a.agentKey.publicJwk.x, 'SLR-A1', '127.0.0.1', '"d":']) expect(blob.includes(s), s).toBe(false);
    expect(JSON.stringify(w.produced).includes(a.agentKey.keyid)).toBe(false);   // key ids are admin-only: never on Kafka
  });
});
```

`mandates-http.test.js`:

```js
// plan K1 Task 8 (R7): mandates through the real ingress over HTTP — submission, scope, idempotency, principal revocation, and
// the cumulative cap under 50 parallel HTTP checkouts (the guaranteed-interleaving race and its control: mandate-service.test.js).
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomBytes } from 'crypto';
import { signBytes } from '../../../agents/core/agent-identity/signing.js';
import { canonicalMandateBytes } from '../../../agents/core/agent-identity/mandate.js';
import { testKey } from '../../../agents/core/agent-identity/__tests__/helpers.js';
import { startKyaWorld } from './helpers/kya-world.js';

const body = (mandateId, i, amountCents = 30) => ({ mandateId, checkoutRef: `chk_ref_${String(i).padStart(4, '0')}`, amountCents, currency: 'USD', counterparty: 'SLR-A1', category: 'electronics' });

describe('mandates through the ingress', () => {
  let w; let a;
  beforeAll(async () => { w = await startKyaWorld(); a = await w.onboard(); });
  afterAll(() => w.close());
  const checkout = (b) => w.send('POST', '/api/kya/agent/checkout', { key: a.agentKey, opId: a.opId, body: b });

  it('submission verifies the principal signature and is idempotent', async () => {
    const m = await w.mandateFor({ agentId: a.agentId, agentKey: a.agentKey, opId: a.opId });
    expect(m.codes).toEqual(['mandate_created']);
    const again = await w.send('POST', '/api/kya/agent/mandates', { key: a.agentKey, opId: a.opId, body: { mandate: m.doc, principalSignature: signBytes(m.principalKey.privateKey, canonicalMandateBytes(m.doc)) } });
    expect([again.codes, again.ref]).toEqual([['mandate_exists'], m.mandateId]);
    const forged = await w.send('POST', '/api/kya/agent/mandates', { key: a.agentKey, opId: a.opId, body: { mandate: { ...m.doc, cumulativeCapCents: 999999 }, principalSignature: signBytes(m.principalKey.privateKey, canonicalMandateBytes(m.doc)) } });
    expect(forged.codes).toEqual(['principal_signature_invalid']);
    const other = await w.send('POST', '/api/kya/agent/mandates', { key: a.agentKey, opId: a.opId, body: { mandate: { ...m.doc, agentId: 'KAG-AAAAAAAAAAAAAAAA' }, principalSignature: signBytes(m.principalKey.privateKey, canonicalMandateBytes({ ...m.doc, agentId: 'KAG-AAAAAAAAAAAAAAAA' })) } });
    expect(other.codes).toEqual(['mandate_agent_mismatch']);
  });
  it('in-scope checkouts reserve; a retry with the same checkoutRef is idempotent; out-of-scope is invalid', async () => {
    const m = await w.mandateFor({ agentId: a.agentId, agentKey: a.agentKey, opId: a.opId, principalLabel: 'principal-2', principalId: 'BYR-BBBBBBBBBB' });
    expect((await checkout(body(m.mandateId, 1, 200))).codes).toEqual(['reservation_ok']);
    expect((await checkout(body(m.mandateId, 1, 200))).codes).toEqual(['reservation_existing']);
    expect((await checkout(body(m.mandateId, 1, 201))).codes).toEqual(['idempotency_conflict']);
    expect((await checkout(body(m.mandateId, 2, 501))).codes).toEqual(['over_per_purchase_cap']);
    expect((await checkout({ ...body(m.mandateId, 3), currency: 'EUR' })).codes).toEqual(['currency_mismatch']);
    expect((await checkout({ ...body(m.mandateId, 4), category: 'toys' })).codes).toEqual(['category_out_of_scope']);
    expect((await checkout(body('KMD-AAAAAAAAAAAAAAAA', 5))).codes).toEqual(['mandate_not_found']);
    expect((await w.stores.mandates.get(m.mandateId)).spentCents).toBe(200);
  });
  it('principal revocation is immediate and cannot be replayed', async () => {
    const m = await w.mandateFor({ agentId: a.agentId, agentKey: a.agentKey, opId: a.opId, principalLabel: 'principal-3', principalId: 'BYR-CCCCCCCCCC' });
    const nonce = randomBytes(16).toString('base64url');
    const rev = await w.revokeMandate({ ...m, nonce });
    expect([rev.verdict, rev.codes]).toEqual(['verified', ['mandate_revoked_now']]);
    expect((await w.revokeMandate({ ...m, nonce })).codes).toEqual(['statement_replay']);
    expect((await checkout(body(m.mandateId, 9))).codes).toEqual(['mandate_revoked']);
    const stale = await w.revokeMandate({ ...m, revokedAt: new Date(Date.now() - 120e3).toISOString() });
    expect(stale.codes).toEqual(['statement_window']);
    const stranger = await w.revokeMandate({ ...m, principalKey: testKey('principal-9') });
    expect(stranger.codes).toEqual(['principal_signature_invalid']);
  });
});

describe('the cumulative cap under concurrency (single gateway, per-mandate lock)', () => {
  it('50 parallel HTTP checkouts of 30 cents against a 1000-cent cap: exactly 33 reserve, never more', async () => {
    const w = await startKyaWorld();
    try {
      const a = await w.onboard();
      const m = await w.mandateFor({ agentId: a.agentId, agentKey: a.agentKey, opId: a.opId });   // cap 1000 cents, per purchase 500
      const res = await Promise.all(Array.from({ length: 50 }, (_, i) => w.send('POST', '/api/kya/agent/checkout', { key: a.agentKey, opId: a.opId, body: body(m.mandateId, i + 1) })));
      expect(res.filter(r => r.codes.includes('reservation_ok')).length).toBe(33);
      expect(res.filter(r => r.codes.includes('cumulative_cap_exceeded')).length).toBe(17);
      expect((await w.stores.mandates.get(m.mandateId)).spentCents).toBe(990);
    } finally { await w.close(); }
  });
});
```

- [ ] **Step 2: Run them to make sure they fail** — `npx vitest run backend/services/kya/__tests__/replay-store.test.js backend/services/kya/__tests__/verifier.test.js backend/services/kya/__tests__/mandates-http.test.js` → FAIL.

- [ ] **Step 3: Implement** `nonce-store.js` (ruling 8):

```js
// backend/services/kya/nonce-store.js — replay protection (spec §5, plan K1 R4, ruling 8): one Redis key per nonce hash,
// SET NX PX with TTL = NONCE_TTL_MS (70 s, longer than the acceptance window). claim() -> 'claimed' (first sight), 'seen' (a replay) or 'unavailable'
// (Redis not configured / not ready / error / slower than timeoutMs): the verifier maps 'unavailable' to unverified
// replay_check_unavailable — never verified. Keys hold keyed hashes only. Never logs a value.
export const NONCE_PREFIX = 'kya:nonce:v1';

export const withTimeout = (p, ms) => {
  let timer;
  const t = new Promise((_, rej) => { timer = setTimeout(() => rej(Object.assign(new Error('redis_timeout'), { code: 'redis_timeout' })), ms); timer.unref?.(); });
  return Promise.race([p, t]).finally(() => clearTimeout(timer));
};

export class RedisNonceStore {
  constructor({ getRedis, isAvailable, prefix = NONCE_PREFIX, timeoutMs = 50 }) {
    Object.assign(this, { getRedis, isAvailable, prefix, timeoutMs });
    this.stats = { claimed: 0, seen: 0, unavailable: 0, lastFailureCode: null };
  }
  async claim(hash, ttlMs) {
    const client = this.isAvailable?.() ? this.getRedis?.() : null;
    if (!client) { this.stats.unavailable++; this.stats.lastFailureCode = 'redis_unavailable'; return 'unavailable'; }
    try {
      const r = await withTimeout(client.set(`${this.prefix}:${hash}`, '1', 'PX', ttlMs, 'NX'), this.timeoutMs);
      if (r === 'OK') { this.stats.claimed++; return 'claimed'; }
      if (r === null) { this.stats.seen++; return 'seen'; }
      this.stats.unavailable++; this.stats.lastFailureCode = 'redis_unexpected_reply'; return 'unavailable';
    } catch (err) {
      this.stats.unavailable++; this.stats.lastFailureCode = String(err?.code || 'redis_error').slice(0, 40); return 'unavailable';
    }
  }
  status() { return { backend: 'redis', available: Boolean(this.isAvailable?.()), ...this.stats }; }
}
```

`rate-limit.js` (ruling 9):

```js
// backend/services/kya/rate-limit.js — fixed-window rate limits per key id hash and per IP hash (spec §5, plan K1 R4,
// ruling 9). Redis INCR + PEXPIRE when Redis is ready; otherwise (or on any Redis error / timeout) an in-memory fallback of at
// most maxMemoryKeys buckets (per process, reset on restart: documented). Keys carry keyed hashes only.
import { withTimeout } from './nonce-store.js';

export const RATE_PREFIX = 'kya:rl:v1';

export class RateLimiter {
  constructor({ getRedis = null, isAvailable = () => false, limits, prefix = RATE_PREFIX, clock = Date.now, timeoutMs = 50, maxMemoryKeys = 10000 }) {
    for (const k of ['key', 'ip']) if (!(Number.isInteger(limits?.[k]?.limit) && limits[k].limit > 0 && Number.isInteger(limits[k].windowSec) && limits[k].windowSec > 0)) throw Object.assign(new Error('rate_limits_invalid'), { code: 'rate_limits_invalid' });
    Object.assign(this, { getRedis, isAvailable, limits, prefix, clock, timeoutMs, maxMemoryKeys });
    this.memory = new Map();
    this.stats = { redis: 0, memory: 0, limited: 0, redisFailures: 0 };
  }
  _memoryHit(key, bucket) {
    for (const [k, v] of this.memory) if (v.bucket < bucket) this.memory.delete(k);
    while (this.memory.size >= this.maxMemoryKeys) this.memory.delete(this.memory.keys().next().value);
    const e = this.memory.get(key) ?? { bucket, n: 0 };
    e.n++;
    this.memory.set(key, e);
    return e.n;
  }
  async hit(kind, hash) {
    const lim = this.limits[kind];
    const windowMs = lim.windowSec * 1000;
    const bucket = Math.floor(this.clock() / windowMs);
    const key = `${this.prefix}:${kind}:${hash}:${bucket}`;
    let n = null;
    let backend = 'memory';
    const client = this.isAvailable?.() ? this.getRedis?.() : null;
    if (client) {
      try {
        const res = await withTimeout(client.multi().incr(key).pexpire(key, windowMs * 2).exec(), this.timeoutMs);
        if (!Array.isArray(res) || res.some(([e]) => e)) throw Object.assign(new Error('redis_error'), { code: 'redis_error' });
        n = Number(res[0][1]);
        backend = 'redis';
        this.stats.redis++;
      } catch { this.stats.redisFailures++; }
    }
    if (n === null) { n = this._memoryHit(key, bucket); this.stats.memory++; }
    const allowed = n <= lim.limit;
    if (!allowed) this.stats.limited++;
    return { allowed, backend };
  }
  status() { return { ...this.stats, memoryKeys: this.memory.size }; }
}
```

`verifier.js` (rulings 3, 5–10, 15–16, 27):

```js
// backend/services/kya/verifier.js — the ingress verifier (spec §5, plan K1 R2-R5, rulings 3-10, 15-16). One handle() per
// HTTP request, in this order: IP rate limit -> structure (core parseSignedRequest) -> key-id rate limit -> window -> key
// lookup (proof of possession for `apply`) -> role -> key status at `created` -> Ed25519 -> nonce (Redis SET NX) -> standing
// (operator / agent status, Signature-Agent) -> the route's action (registry / mandates). The verdict is the core
// trustResultOf(codes); the request is logged in kya_requests (codes, ids, key id, nonce hash; never a body, principal or IP)
// and announced on the private kya.requests topic (ids and codes only). verifyMs covers everything up to the verdict; the log
// write and the publish are outside it. Rate-limited requests are answered 429 and counted, never logged (flood bound).
import { performance } from 'perf_hooks';
import { parseSignedRequest, windowCodes, verifyEd25519 } from '../../agents/core/agent-identity/verify-request.js';
import { jwkThumbprint, normalizePublicJwk } from '../../agents/core/agent-identity/jwk.js';
import { keyStatusCodes } from '../../agents/core/agent-identity/key-status.js';
import { trustResultOf, normalizeCodes } from '../../agents/core/agent-identity/reason-codes.js';
import { NONCE_TTL_MS } from '../../agents/core/agent-identity/signature-base.js';
import { percentiles } from '../../agents/core/account-security/stats.js';
import { operatorIdFor, keyRefFor, newRequestId, signatureAgentFor } from './ids.js';
import { requestEvent } from './events.js';
import { INGRESS_BASE, SIM_RUN_HEADER, SIM_RUN_ID_RE, OPERATOR_ID_RE, AGENT_ID_RE, KEY_REF_RE, errorCode } from './constants.js';

export const ROUTES = Object.freeze({
  apply: { signer: 'proof', standing: null },
  register_agent: { signer: 'root', standing: 'register' },
  register_key: { signer: 'root', standing: 'register' },
  rotate_key: { signer: 'root', standing: 'manage' },
  revoke_key: { signer: 'root', standing: 'manage' },
  submit_mandate: { signer: 'agent', standing: 'agent' },
  checkout: { signer: 'agent', standing: 'agent' },
  whoami: { signer: 'agent', standing: 'agent' },
  revoke_mandate: { signer: 'principal', standing: null }
});
const PARAM_RE = { operatorId: OPERATOR_ID_RE, agentId: AGENT_ID_RE, keyRef: KEY_REF_RE, mandateId: /^KMD-[A-P]{16}$/ };
const HTTP = { verified: 200, unverified: 403, invalid: 401 };
const LATENCY_WINDOW = 2000;

function parseJson(body) {
  try {
    const v = JSON.parse(Buffer.from(body).toString('utf8'));
    return v !== null && typeof v === 'object' && !Array.isArray(v) ? v : null;
  } catch { return null; }
}

export class KyaVerifier {
  constructor({ stores, hasher, nonceStore, rateLimiter, registry, mandates, publisher = null, origin, clock = Date.now, log = (m) => console.warn(m) }) {
    Object.assign(this, { stores, hasher, nonceStore, rateLimiter, registry, mandates, publisher, origin, clock, log });
    this.stats = { handled: 0, verified: 0, unverified: 0, invalid: 0, rateLimited: 0, logFailed: 0, lastFailureCode: null, codes: {} };
    this.latency = [];
  }

  async handle({ route, params = {}, request }) {
    const spec = ROUTES[route];
    if (!spec) throw Object.assign(new Error('route_unknown'), { code: 'route_unknown' });
    const t0 = performance.now();
    const nowMs = this.clock();
    const ipHash = this.hasher.hash('ip', String(request.remoteAddress || 'unknown'));
    if (!(await this.rateLimiter.hit('ip', ipHash)).allowed) { this.stats.rateLimited++; return { http: 429, verdict: 'unverified', codes: ['rate_limited'], requestId: null, ref: null }; }
    const requestId = newRequestId();
    const headerRun = typeof request.headers?.[SIM_RUN_HEADER] === 'string' && SIM_RUN_ID_RE.test(request.headers[SIM_RUN_HEADER]) ? request.headers[SIM_RUN_HEADER] : null;
    const ctx = { route, requestId, headerRun, codes: [], parsed: null, key: null, operator: null, agent: null, ref: null, mandateId: null, reservationId: null, amountCents: null, currency: null, runId: null, simulated: false };
    try {
      for (const [k, v] of Object.entries(params)) if (PARAM_RE[k] && !PARAM_RE[k].test(String(v))) ctx.codes.push('target_uri_invalid');
      if (!ctx.codes.length) {
        if (spec.signer === 'principal') await this._principal(ctx, params, request);
        else {
          const limited = await this._signed(ctx, spec, params, request, nowMs);
          if (limited) { this.stats.rateLimited++; return { http: 429, verdict: 'unverified', codes: ['rate_limited'], requestId: null, ref: null }; }
        }
      }
    } catch (err) {
      ctx.codes.push('dependency_unavailable');
      this.stats.lastFailureCode = errorCode(err);
    }
    if (!ctx.runId && headerRun && (spec.signer === 'proof' || !ctx.key)) { ctx.runId = headerRun; ctx.simulated = true; }
    const codes = normalizeCodes(ctx.codes);
    const verdict = trustResultOf(codes);
    const verifyMs = Math.round((performance.now() - t0) * 1000) / 1000;
    const row = {
      requestId, ts: new Date(nowMs).toISOString(), route, verdict, codes, keyId: ctx.parsed?.keyid ?? null, keyRef: ctx.key?.keyRef ?? ctx.proofKeyRef ?? null,
      nonceHash: ctx.parsed ? this.hasher.hash('nonce', `${ctx.parsed.keyid}:${ctx.parsed.nonce}`) : null, created: ctx.parsed?.created ?? null, expires: ctx.parsed?.expires ?? null,
      components: ctx.parsed?.components ?? null, operatorId: ctx.operator?.operatorId ?? null, agentId: ctx.agent?.agentId ?? null, mandateId: ctx.mandateId, reservationId: ctx.reservationId,
      ref: ctx.ref, httpStatus: HTTP[verdict], verifyMs, runId: ctx.runId, simulated: ctx.simulated
    };
    this._count(verdict, codes, verifyMs);
    try { await this.stores.requests.put({ ...row, totalMs: Math.round((performance.now() - t0) * 1000) / 1000 }); } catch (err) { this.stats.logFailed++; this.stats.lastFailureCode = errorCode(err); }
    this.publisher?.publishRequest(requestEvent(row, { amountCents: ctx.amountCents ?? undefined, currency: ctx.currency ?? undefined }));
    return { http: HTTP[verdict], verdict, codes, requestId, ref: ctx.ref };
  }

  /** Returns true when the key-id rate limit refused the request (nothing else is done). */
  async _signed(ctx, spec, params, request, nowMs) {
    const url = String(request.originalUrl || '');
    if (!url.startsWith(`${INGRESS_BASE}/`) || url.length > 512 || url.includes('#')) { ctx.codes.push('target_uri_invalid'); return false; }
    const body = Buffer.isBuffer(request.body) ? request.body : Buffer.alloc(0);
    const { codes, parsed } = parseSignedRequest({ method: request.method, targetUri: `${this.origin}${url}`, headers: request.headers, rawHeaders: request.rawHeaders, body });
    if (codes.length) { ctx.codes.push(...codes); return false; }
    ctx.parsed = parsed;
    if (!(await this.rateLimiter.hit('key', this.hasher.hash('key', parsed.keyid))).allowed) return true;
    const w = windowCodes(parsed, Math.floor(nowMs / 1000));
    if (w.length) { ctx.codes.push(...w); return false; }
    const json = body.length ? parseJson(body) : {};
    // key lookup
    let key;
    if (spec.signer === 'proof') {
      let jwk = null;
      try { jwk = json && normalizePublicJwk(json.rootKey); } catch { jwk = null; }
      if (!jwk) { ctx.codes.push('body_invalid'); return false; }
      if (jwkThumbprint(jwk) !== parsed.keyid) { ctx.codes.push('keyid_mismatch'); return false; }
      key = { publicJwk: jwk, role: 'operator_root', keyRef: keyRefFor(parsed.keyid) };
      ctx.proofKeyRef = key.keyRef;
    } else {
      key = await this.stores.keys.get(parsed.keyid);
      if (!key) { ctx.codes.push('unknown_key'); return false; }
      ctx.key = key;
      ctx.runId = key.runId ?? null; ctx.simulated = key.simulated === true;
      const wantRole = spec.signer === 'root' ? 'operator_root' : 'agent';
      if (key.role !== wantRole) { ctx.codes.push('key_role_mismatch'); return false; }
      const ks = keyStatusCodes(key, { createdMs: parsed.created * 1000 });
      if (ks.length) { ctx.codes.push(...ks); return false; }
    }
    if (!verifyEd25519({ base: parsed.base, signature: parsed.signature, publicJwk: key.publicJwk })) { ctx.codes.push('signature_invalid'); return false; }
    const claim = await this.nonceStore.claim(this.hasher.hash('nonce', `${parsed.keyid}:${parsed.nonce}`), NONCE_TTL_MS);
    if (claim === 'seen') { ctx.codes.push('replay'); return false; }
    if (claim !== 'claimed') { ctx.codes.push('replay_check_unavailable'); return false; }
    if (body.length && !json) { ctx.codes.push('body_invalid'); return false; }
    await this._standing(ctx, spec, params, parsed);
    if (trustResultOf(normalizeCodes(ctx.codes)) !== 'verified') return false;
    await this._act(ctx, params, json);
    return false;
  }

  async _standing(ctx, spec, params, parsed) {
    if (spec.signer === 'proof') {
      const operatorId = operatorIdFor(parsed.keyid);
      if (parsed.signatureAgent !== signatureAgentFor(this.origin, operatorId)) ctx.codes.push('signature_agent_mismatch');
      return;
    }
    if (spec.signer === 'agent') {
      ctx.agent = await this.stores.agents.get(ctx.key.agentId);
      if (!ctx.agent || ctx.agent.status !== 'active') { ctx.codes.push('agent_not_active'); return; }
    }
    ctx.operator = await this.stores.operators.get(ctx.key.operatorId);
    const op = ctx.operator;
    if (!op) { ctx.codes.push('operator_not_active'); return; }
    if (parsed.signatureAgent !== signatureAgentFor(this.origin, op.operatorId)) ctx.codes.push('signature_agent_mismatch');
    if (spec.signer === 'root' && params.operatorId !== op.operatorId) ctx.codes.push('operator_mismatch');
    if (op.status === 'pending') ctx.codes.push('operator_not_active');
    else if (op.status === 'suspended') ctx.codes.push('operator_suspended');
    else if (op.status === 'restricted') ctx.codes.push(spec.standing === 'register' ? 'operator_restricted_route' : 'operator_restricted');
  }

  async _act(ctx, params, json) {
    const r = await this._dispatch(ctx, params, json);
    ctx.codes.push(...(r.codes || []));
    ctx.ref = r.ref ?? null;
    if (r.mandateId) ctx.mandateId = r.mandateId;
    if (r.reservationId) ctx.reservationId = r.reservationId;
    if (Number.isSafeInteger(r.amountCents)) ctx.amountCents = r.amountCents;
    if (typeof r.currency === 'string') ctx.currency = r.currency;
  }

  _dispatch(ctx, params, json) {
    switch (ctx.route) {
      case 'apply': return this.registry.applyOperator({ body: json, runId: ctx.headerRun, simulated: Boolean(ctx.headerRun) }).then(r => this._afterApply(ctx, r));
      case 'register_agent': return this.registry.registerAgent({ operator: ctx.operator, body: json });
      case 'register_key': return this.registry.registerKey({ operator: ctx.operator, agentId: params.agentId, body: json });
      case 'rotate_key': return this.registry.rotateKey({ operator: ctx.operator, keyRef: params.keyRef, body: json });
      case 'revoke_key': return this.registry.revokeKeyByOperator({ operator: ctx.operator, keyRef: params.keyRef, body: json });
      case 'submit_mandate': return this.mandates.submit({ agent: ctx.agent, body: json }).then(r => ({ ...r, mandateId: r.ref }));
      case 'checkout': return this.mandates.reserve({ agent: ctx.agent, body: json, requestId: ctx.requestId });
      case 'whoami': return Promise.resolve({ codes: [], ref: ctx.agent.agentId });
      default: throw Object.assign(new Error('route_unknown'), { code: 'route_unknown' });
    }
  }

  async _afterApply(ctx, r) {
    if (r.ref) { ctx.operator = await this.stores.operators.get(r.ref); if (ctx.operator?.runId) { ctx.runId = ctx.operator.runId; ctx.simulated = ctx.operator.simulated === true; } }
    return r;
  }

  async _principal(ctx, params, request) {
    const body = Buffer.isBuffer(request.body) ? request.body : Buffer.alloc(0);
    const json = body.length ? parseJson(body) : null;
    if (!json) { ctx.codes.push('body_invalid'); return; }
    const r = await this.mandates.revokeByPrincipal({ mandateId: params.mandateId, body: json });
    ctx.codes.push(...r.codes);
    ctx.ref = r.ref ?? null;
    if (r.m) { ctx.mandateId = r.m.mandateId; ctx.runId = r.m.runId ?? null; ctx.simulated = r.m.simulated === true; ctx.agent = { agentId: r.m.agentId }; ctx.operator = { operatorId: r.m.operatorId }; }
  }

  _count(verdict, codes, ms) {
    this.stats.handled++;
    this.stats[verdict]++;
    for (const c of codes) this.stats.codes[c] = (this.stats.codes[c] || 0) + 1;
    this.latency.push(ms);
    if (this.latency.length > LATENCY_WINDOW) this.latency.splice(0, this.latency.length - LATENCY_WINDOW);
  }
  status() { return { ...this.stats, codes: { ...this.stats.codes }, verifyMs: percentiles(this.latency) }; }
}
```

`ingress.js` (rulings 7, 18):

```js
// backend/services/kya/ingress.js — the signed agent ingress /api/kya/agent/* (spec §5, plan K1 R4, ruling 18). OFF unless
// KYA_INGRESS_ENABLED is exactly 'true' (404 ingress_disabled); KYA OFF (hash key / migration) -> 503 with the code. The
// signature is the only authentication; responses carry { verdict, codes, requestId?, ref? } only. The raw body (needed for
// Content-Digest) comes from kyaRawBodyParsers(), mounted by the gateway BEFORE the global JSON parser (body-limits.js) and
// by the offline replay: route-scoped 16 KiB, codes-only errors. No CORS headers on these paths (safety-cors.js).
import express from 'express';
import { errorCode } from './constants.js';

export const KYA_INGRESS_LIMIT = '16kb';
/** Codes that appear only in a response (never in kya_requests): the request never reached the verifier, or was refused by
 *  a rate limit before any check. */
export const RESPONSE_ONLY_CODES = Object.freeze(['ingress_disabled', 'kya_unavailable', 'route_unknown', 'body_too_large', 'body_unreadable', 'rate_limited']);
export const ingressEnabled = (env = process.env) => env.KYA_INGRESS_ENABLED === 'true';

export function kyaRawBodyParsers() {
  return [
    express.raw({ type: () => true, limit: KYA_INGRESS_LIMIT }),
    // eslint-disable-next-line no-unused-vars
    (err, _req, res, _next) => res.status(err?.status === 413 ? 413 : 400).json({ verdict: 'invalid', codes: [err?.status === 413 ? 'body_too_large' : 'body_unreadable'] })
  ];
}

export function createKyaIngressRouter({ getRuntime, enabled = () => ingressEnabled(), onError = () => {} }) {
  const router = express.Router();
  router.use((req, res, next) => {
    if (!enabled()) return res.status(404).json({ verdict: 'unverified', codes: ['ingress_disabled'] });
    const rt = getRuntime?.() ?? null;
    if (!rt?.verifier) return res.status(503).json({ verdict: 'unverified', codes: [rt?.coreStatus?.reason || 'kya_unavailable'] });
    return next();
  });
  const handle = (route) => async (req, res) => {
    try {
      const r = await getRuntime().verifier.handle({
        route, params: req.params,
        request: { method: req.method, originalUrl: req.originalUrl, headers: req.headers, rawHeaders: req.rawHeaders, body: Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0), remoteAddress: req.socket?.remoteAddress ?? null }
      });
      res.status(r.http).json({ verdict: r.verdict, codes: r.codes, ...(r.requestId ? { requestId: r.requestId } : {}), ...(r.ref ? { ref: r.ref } : {}) });
    } catch (err) {
      res.status(500).json({ verdict: 'unverified', codes: ['dependency_unavailable'] });
      onError(errorCode(err));
    }
  };
  router.post('/operators/apply', handle('apply'));
  router.post('/operators/:operatorId/agents', handle('register_agent'));
  router.post('/operators/:operatorId/agents/:agentId/keys', handle('register_key'));
  router.post('/operators/:operatorId/keys/:keyRef/rotate', handle('rotate_key'));
  router.post('/operators/:operatorId/keys/:keyRef/revoke', handle('revoke_key'));
  router.post('/mandates', handle('submit_mandate'));
  router.post('/mandates/:mandateId/revoke', handle('revoke_mandate'));
  router.post('/checkout', handle('checkout'));
  router.get('/whoami', handle('whoami'));
  router.use((_req, res) => res.status(404).json({ verdict: 'unverified', codes: ['route_unknown'] }));
  return router;
}
```

`backend/evaluation/kya/memory-nonce-store.js`:

```js
// backend/evaluation/kya/memory-nonce-store.js — evaluation and tests only (never production: memory-query-db-guard).
export class MemoryNonceStore {
  constructor({ clock = Date.now, available = true } = {}) { Object.assign(this, { clock, available }); this.keys = new Map(); this.stats = { claimed: 0, seen: 0, unavailable: 0 }; }
  async claim(hash, ttlMs) {
    if (!this.available) { this.stats.unavailable++; return 'unavailable'; }
    const now = this.clock();
    for (const [k, exp] of this.keys) if (exp <= now) this.keys.delete(k);
    if (this.keys.has(hash)) { this.stats.seen++; return 'seen'; }
    this.keys.set(hash, now + ttlMs); this.stats.claimed++; return 'claimed';
  }
  status() { return { backend: 'memory', available: this.available, ...this.stats }; }
}
```

- [ ] **Step 4: The memory-db guard.** In `backend/evaluation/shared/__tests__/memory-query-db-guard.test.js:15` add `'evaluation/kya'` to `EVAL_ONLY` (production must never import the KYA evaluation tree; the `services/kya/__tests__` helpers are tests and stay allowed by the `__tests__` rule at `:16`).

- [ ] **Step 5: Run the tests to verify they pass** — the three files → PASS (replay-store 5, verifier 12, mandates-http 4); `npx vitest run backend/evaluation/shared/__tests__` → PASS. The verifier test's "clock skew inside the window" case asserts `-50 s` only once the test key is ≥ 50 s old (it never is in a fast run): the case is covered deterministically by the offline floor evaluation (Task 12), which uses a virtual clock. Then the full unit command.

- [ ] **Step 6: Commit**

```bash
git add backend/services/kya backend/evaluation/kya/memory-nonce-store.js backend/evaluation/shared/__tests__/memory-query-db-guard.test.js
git commit -m "feat(kya): signed agent ingress — Redis replay store (SET NX PX), rate limits with memory fallback, the verifier (window, key status, Ed25519, nonce, standing, mandate reservation), codes-only router

Co-Authored-By: Claude Opus 5.6 <noreply@anthropic.com>"
```

---

### Task 9: The composition, failure-isolated boot, the KYA ingestion monitor, the open-status whitelist, and the gateway wiring (raw body parser, CORS, boot, ingress mount, shutdown)

**Amendments (controller, 2026-12-23; binding, they override the code and text below where they differ):**
- N16: the new safety-cors `describe` gets its own app, `base`, `acao(path, origin, method = 'GET')`, `beforeAll` and `afterAll`, like the ATO block.
- The ingress status component shows `bodyRefused: 'count'` from `ingressStatus()` (`ingress.js`, added after the Task 8 review); `verifier.status()` keys are unchanged. Cleanup passes a larger `{ timeoutMs }` to the store's list reads (Task 12).
- `PUBLISHER_STATUS_KEYS` gains `dropped: 'count'` (Task 5 added it to the publisher's `status()`).
- N17: `buildKyaServices` runs inside the config `try`, so a bad KYB file is `config_invalid:<code>`; the monitor's `poll` catches per event and counts the failure; `statusError` is whitelisted for every component. `gateway-wiring.test.js` belongs to this task's file list.
- Test that boot without migration 030 leaves the gateway up with KYA off (`migration_030_missing`).

**Implementer:** opus.

**Files:**
- Create: `backend/services/kya/config/kya-ingress-v1.json`, `services.js`, `boot.js`, `runtime.js`, `status-view.js`, `monitor.js`
- Modify: `backend/gateway/body-limits.js` (`:16-20`), `backend/gateway/safety-cors.js` (`:9-17`), `backend/gateway/server.js` (imports near `:382`, ingress mount after `:965`, boot after `:1241`, shutdown after `:1533`), `.env.example` (append after the Payments block, before "# ATO-3 seller notifications")
- Modify tests: `backend/gateway/__tests__/body-limits.test.js`, `backend/gateway/__tests__/safety-cors.test.js`
- Test (create): `backend/services/kya/__tests__/boot.test.js`, `monitor.test.js`, `gateway-wiring.test.js`

**Interfaces:**
- Consumes (Tasks 1–8): `resolveKyaHashKey`, `KYA_TABLES`, `isMissingKyaTable`, constants, every service of Tasks 5–8, `kyaRawBodyParsers`, `createKyaIngressRouter`; `getRedisClient` / `isRedisAvailable` (`redis-client.js:19,75`); `getStreamingBackend` / `getStreamingBackendType` (`server.js:537`); `getSafetyRuntime` (`server.js:369`).
- Produces:
  - `services.js`: `buildKyaServices({ getDb, secret, origin, config, getStreaming, getRedis, isRedisAvailable, getAudit, clock?, nonceStore? }) → { verifier, publisher, nonceStore, rateLimiter, services: { stores, hasher, registry, principals, mandates } }`, `createKyaMonitor({ stores, streaming })` — the one composition (boot, the offline replay of Task 12, the integration suite of Task 14a).
  - `boot.js`: `loadIngressConfig()`, `startKyaServices({ env, getDb, getStreaming, getStreamingBackendType, getSafetyRuntime?, getRedis?, isRedisAvailable?, loadRedis?, loadServices?, log?, clock? }) → runtime` (never throws; single flight), `stopKyaServices({ timeoutMs? }) → 'idle' | 'stopped' | 'failed' | 'timeout'`, `STOP_TIMEOUT_MS`.
  - Runtime shape (read by Tasks 10 and 12): `{ coreStatus: { enabled, reason, keyId? }, ingressStatus, monitorStatus, verifier, services, monitor, publisher, nonceStore, rateLimiter }`; `runtime.js`: `getKyaRuntime()`, `setKyaRuntime(rt)`.
  - `status-view.js`: `whitelist`, `componentStatus`, `CORE_STATUS_KEYS`, `INGRESS_STATUS_KEYS`, `VERIFIER_STATUS_KEYS`, `NONCE_STATUS_KEYS`, `RATE_STATUS_KEYS`, `PUBLISHER_STATUS_KEYS`, `MONITOR_STATUS_KEYS`, `CORE_STATUS_WITHHELD = ['keyId']`.
  - `monitor.js`: `KyaStreamMonitor({ stores, streaming, groupId?, batch?, intervalMs?, clock?, log? })` (`start`, `tick`, `onRequest`, `onRegistry`, `stop`, `status`), `MONITOR_MAX_BACKOFF_MS`.
  - `safety-cors.js`: `isKyaIngressPath(path)`, `isKyaPath(path)`.

- [ ] **Step 1: Write the failing tests.** `boot.test.js`:

```js
// plan K1 Task 10 (R4, R8, R9): boot never throws; hash key first (no I/O), migration 030 probe, ingress off by default,
// Kafka optional, monitor optional, single flight; the open status never carries the key id.
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { fakeQueryDb } from '../../../evaluation/shared/memory-query-db.js';
import { startKyaServices, stopKyaServices } from '../boot.js';
import { setKyaRuntime } from '../runtime.js';

const KEY = 'ab'.repeat(32);
const base = (over = {}) => ({ env: { KYA_HASH_KEY: KEY, ...over.env }, getDb: over.getDb ?? (() => fakeQueryDb()), getStreaming: async () => over.streaming ?? null, getStreamingBackendType: () => over.backend ?? 'memory', getRedis: () => null, isRedisAvailable: () => false, log: over.log ?? (() => {}) });
beforeEach(() => setKyaRuntime(null));

describe('startKyaServices', () => {
  it('no hash key -> OFF hash_key_missing before any database call', async () => {
    const db = { count: vi.fn() };
    const rt = await startKyaServices({ ...base({ getDb: () => db }), env: {} });
    expect(rt.coreStatus).toEqual({ enabled: false, reason: 'hash_key_missing' });
    expect(db.count).not.toHaveBeenCalled();
    expect(rt.verifier).toBeNull();
  });
  it('a malformed key is hash_key_invalid; the key never reaches a log line', async () => {
    const lines = [];
    const rt = await startKyaServices({ ...base({ log: (m) => lines.push(m) }), env: { KYA_HASH_KEY: 'xyz' } });
    expect(rt.coreStatus.reason).toBe('hash_key_invalid');
    setKyaRuntime(null);
    await startKyaServices(base({ log: (m) => lines.push(m) }));
    expect(lines.join('\n')).not.toContain(KEY);
  });
  it('migration 030 missing -> OFF migration_030_missing (the gateway keeps booting)', async () => {
    const db = { count: async (t) => { throw Object.assign(new Error(`relation "${t}" does not exist`), { code: '42P01' }); } };
    const rt = await startKyaServices(base({ getDb: () => db }));
    expect(rt.coreStatus).toEqual({ enabled: false, reason: 'migration_030_missing' });
    expect(rt.ingressStatus.reason).toBe('core_off');
  });
  it('another DB error is db_probe_failed:<code>', async () => {
    const rt = await startKyaServices(base({ getDb: () => ({ count: async () => { throw Object.assign(new Error('x'), { code: 'ECONNREFUSED' }); } }) }));
    expect(rt.coreStatus.reason).toBe('db_probe_failed:ECONNREFUSED');
  });
  it('core on; ingress OFF unless KYA_INGRESS_ENABLED is exactly "true"; no Kafka -> monitor kafka_unavailable', async () => {
    const rt = await startKyaServices(base());
    expect(rt.coreStatus.enabled).toBe(true);
    expect(rt.ingressStatus).toEqual({ enabled: false, reason: 'disabled_by_env' });
    expect(rt.monitorStatus.reason).toBe('kafka_unavailable');
    expect(rt.verifier).toBeTruthy();
    setKyaRuntime(null);
    expect((await startKyaServices({ ...base(), env: { KYA_HASH_KEY: KEY, KYA_INGRESS_ENABLED: 'TRUE' } })).ingressStatus.enabled).toBe(false);
    setKyaRuntime(null);
    expect((await startKyaServices({ ...base(), env: { KYA_HASH_KEY: KEY, KYA_INGRESS_ENABLED: 'true' } })).ingressStatus.enabled).toBe(true);
  });
  it('Kafka present -> the monitor starts (KYA_STREAM_MONITOR=false keeps it off); stop is bounded', async () => {
    const groups = [];
    const streaming = { createConsumerGroup: (g, t) => { groups.push(`${g}:${t}`); return { poll: () => [] }; }, produce: async () => {} };
    const rt = await startKyaServices(base({ streaming, backend: 'kafka' }));
    expect(rt.monitorStatus).toEqual({ enabled: true, reason: null });
    expect(groups).toEqual(['kya-ingestion:kya.requests', 'kya-ingestion:kya.registry']);
    expect(await stopKyaServices({ timeoutMs: 500 })).toBe('stopped');
    setKyaRuntime(null);
    expect((await startKyaServices({ ...base({ streaming, backend: 'kafka' }), env: { KYA_HASH_KEY: KEY, KYA_STREAM_MONITOR: 'false' } })).monitorStatus.reason).toBe('disabled_by_env');
  });
  it('a bad services module is config_invalid:<code>, never a throw; a bad origin is config_invalid:origin', async () => {
    const rt = await startKyaServices({ ...base(), loadServices: async () => { throw Object.assign(new Error('x'), { code: 'ERR_MODULE_NOT_FOUND' }); } });
    expect(rt.coreStatus.reason).toBe('config_invalid:ERR_MODULE_NOT_FOUND');
    setKyaRuntime(null);
    expect((await startKyaServices({ ...base(), env: { KYA_HASH_KEY: KEY, KYA_INGRESS_ORIGIN: 'javascript:alert(1)' } })).coreStatus.reason).toBe('config_invalid:origin');
  });
  it('a second start returns the running runtime (single flight)', async () => {
    const [a, b] = await Promise.all([startKyaServices(base()), startKyaServices(base())]);
    expect(a).toBe(b);
  });
});
```

`monitor.test.js`:

```js
// plan K1 Task 9 (ruling 16): the KYA ingestion consumes both private topics, writes nothing, checks request events against
// the log and rejects payloads outside the whitelists; the open status whitelist drops anything unknown.
import { describe, it, expect } from 'vitest';
import { fakeQueryDb } from '../../../evaluation/shared/memory-query-db.js';
import { createKyaStores } from '../stores.js';
import { KyaStreamMonitor } from '../monitor.js';
import { registryEvent } from '../events.js';
import { whitelist, componentStatus, MONITOR_STATUS_KEYS, VERIFIER_STATUS_KEYS } from '../status-view.js';

function streamingWith(messages) {
  const groups = {};
  return { groups, createConsumerGroup: (g, t) => (groups[t] = { poll: () => (messages[t] || []).splice(0).map(value => ({ value })) }) };
}
describe('KyaStreamMonitor', () => {
  it('matches request events to their rows, counts registry types, rejects unknown fields, writes nothing', async () => {
    const db = fakeQueryDb(); const stores = createKyaStores({ getDb: () => db });
    await stores.requests.put({ requestId: 'KRQ-AAAAAAAAAAAAAAAA', ts: '2026-12-21T12:00:00.000Z', route: 'whoami', verdict: 'verified', codes: [] });
    const streaming = streamingWith({
      'kya.requests': [{ v: 1, requestId: 'KRQ-AAAAAAAAAAAAAAAA', verdict: 'verified', codes: [] }, { v: 1, requestId: 'KRQ-BBBBBBBBBBBBBBBB', verdict: 'invalid', codes: ['replay'] }, { v: 1, requestId: 'KRQ-AAAAAAAAAAAAAAAA', principalId: 'BYR-X' }],
      'kya.registry': [registryEvent({ type: 'operator.applied', ts: '2026-12-21T12:00:00.000Z', operatorId: 'KOP-AAAAAAAAAAAAAAAA', status: 'pending', codes: [] }), { v: 1, type: 'operator.renamed' }]
    });
    const mon = new KyaStreamMonitor({ stores, streaming, log: () => {} });
    mon.groups = { requests: streaming.createConsumerGroup('g', 'kya.requests'), registry: streaming.createConsumerGroup('g', 'kya.registry') };
    const before = db.calls.filter(c => c.op === 'insert').length;
    await mon.tick();
    const s = mon.status();
    expect(s).toMatchObject({ requestEvents: 3, registryEvents: 2, matched: 1, unmatched: 1, rejected: 2, rejectedBy: { unknown_field: 1, unknown_type: 1 }, byType: { operator_applied: 1 } });
    expect(db.calls.filter(c => c.op === 'insert').length).toBe(before);
  });
});
describe('status whitelist', () => {
  it('drops unknown keys and non-code values; counts keep code-shaped keys only', () => {
    expect(whitelist({ enabled: true, reason: 'x y', keyId: 'abcd1234', secret: 's' }, { enabled: 'bool', reason: 'code' })).toEqual({ enabled: true });
    expect(componentStatus({}, { status: () => ({ handled: 1, codes: { replay: 2, 'BYR-X': 1 }, lastBuyer: 'BYR-A' }) }, VERIFIER_STATUS_KEYS)).toEqual({ handled: 1, codes: { replay: 2 } });
    expect(componentStatus({ enabled: false, reason: 'kafka_unavailable' }, null, MONITOR_STATUS_KEYS)).toEqual({ enabled: false, reason: 'kafka_unavailable' });
    expect(componentStatus({}, { status: () => { throw Object.assign(new Error('x'), { code: 'boom' }); } }, MONITOR_STATUS_KEYS)).toEqual({ statusError: 'boom' });
  });
});
```

`gateway-wiring.test.js` (static: the gateway cannot be started in a unit test):

```js
// plan K1 Task 9-10 (rulings 17-18): the gateway mounts the KYA raw parser before any JSON parser, the ingress before the
// /api/kya routers, boots KYA after Payments and stops it on SIGTERM.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';

const server = readFileSync(new URL('../../../gateway/server.js', import.meta.url), 'utf8');
const limits = readFileSync(new URL('../../../gateway/body-limits.js', import.meta.url), 'utf8');
describe('gateway KYA wiring', () => {
  it('the raw 16 KiB parser is the first parser mounted', () => {
    const raw = limits.indexOf('app.use(INGRESS_BASE, ...kyaRawBodyParsers())');
    expect(raw).toBeGreaterThan(0);
    expect(raw).toBeLessThan(limits.indexOf('express.json('));
  });
  it('the ingress is mounted, KYA boots after Payments and stops on SIGTERM', () => {
    expect(server).toMatch(/app\.use\('\/api\/kya\/agent', createKyaIngressRouter\(\{ getRuntime: getKyaRuntime \}\)\)/);
    expect(server.indexOf('await startKyaServices(')).toBeGreaterThan(server.indexOf('await startPaymentsServices('));
    expect(server.indexOf('await stopKyaServices()')).toBeGreaterThan(server.indexOf("process.on('SIGTERM'"));
  });
});
```

Extend `backend/gateway/__tests__/body-limits.test.js`: in `beforeAll` add `app.post('/api/kya/agent/checkout', (req, res) => res.json({ raw: Buffer.isBuffer(req.body), bytes: Buffer.isBuffer(req.body) ? req.body.length : -1 }));` and add

```js
describe('KYA ingress body (plan K1 ruling 18)', () => {
  it('reaches the handler as raw bytes (Content-Digest needs them) and is limited to 16 KiB with a codes-only 413', async () => {
    const ok = await post('/api/kya/agent/checkout', 2000);
    expect(await ok.json()).toEqual({ raw: true, bytes: 2000 });
    const big = await post('/api/kya/agent/checkout', 17 * 1024);
    expect(big.status).toBe(413);
    expect(await big.json()).toEqual({ verdict: 'invalid', codes: ['body_too_large'] });
    expect((await post('/api/other', 2000)).status).toBe(200);   // JSON elsewhere unchanged
  });
});
```

Extend `backend/gateway/__tests__/safety-cors.test.js` (import `isKyaIngressPath, isKyaPath`; register `app.get('/api/kya/status', …)` and `app.get('/api/kya/agent/whoami', …)` in its `beforeAll`):

```js
describe('KYA CORS (plan K1 ruling 18)', () => {
  it('matches the KYA paths only', () => {
    expect(isKyaIngressPath('/api/kya/agent/checkout')).toBe(true);
    expect(isKyaIngressPath('/API/KYA/AGENT')).toBe(true);
    expect(isKyaIngressPath('/api/kya/status')).toBe(false);
    expect(isKyaPath('/api/kya/status')).toBe(true);
    expect(isKyaPath('/api/kyax')).toBe(false);
  });
  it('the ingress sends no CORS headers even to an allowed origin; /api/kya echoes only allowed origins', async () => {
    expect(await acao('/api/kya/agent/whoami', 'http://ui.test')).toBeNull();
    expect(await acao('/api/kya/agent/whoami', 'http://ui.test', 'OPTIONS')).toBeNull();
    expect(await acao('/api/kya/status', 'http://ui.test')).toBe('http://ui.test');
    expect(await acao('/api/kya/status', 'http://evil.test')).toBeNull();
  });
});
```

- [ ] **Step 2: Run them to make sure they fail** — `npx vitest run backend/services/kya/__tests__/boot.test.js backend/services/kya/__tests__/monitor.test.js backend/services/kya/__tests__/gateway-wiring.test.js backend/gateway/__tests__` → FAIL.

- [ ] **Step 3: Implement.** `config/kya-ingress-v1.json` (ruling 9):

```json
{
  "version": "kya-ingress-v1",
  "note": "Plan K1 ruling 9: per key id hash and per IP hash, fixed windows. The simulator's high-volume agent sends at most ~40 requests per 10 s per key at the default speed; every simulated request comes from one loopback IP, hence the IP limit.",
  "rateLimits": { "key": { "limit": 120, "windowSec": 10 }, "ip": { "limit": 1200, "windowSec": 10 } },
  "redisTimeoutMs": 50
}
```

`services.js`:

```js
// backend/services/kya/services.js — the one composition of the KYA K1 services (plan K1 ruling 17), used by boot (live
// stack) and by the integration test (production stack, in process). Reached by boot only through a dynamic import, so a
// bad module or data file is config_invalid:<code>, never a gateway crash.
import { createKeyedHasher } from '../../agents/core/agent-identity/hashing.js';
import { createKyaStores } from './stores.js';
import { KyaPublisher } from './events.js';
import { RegistryService } from './registry.js';
import { PrincipalService } from './principals.js';
import { MandateService } from './mandates.js';
import { RedisNonceStore } from './nonce-store.js';
import { RateLimiter } from './rate-limit.js';
import { KyaVerifier } from './verifier.js';
import { KyaStreamMonitor } from './monitor.js';
import { loadKybData } from './kyb.js';

export function buildKyaServices({ getDb, secret, origin, config, getStreaming, getRedis, isRedisAvailable, getAudit, clock = Date.now, nonceStore = null }) {
  const hasher = createKeyedHasher(secret);
  const stores = createKyaStores({ getDb });
  const publisher = new KyaPublisher({ getStreaming });
  const nonces = nonceStore ?? new RedisNonceStore({ getRedis, isAvailable: isRedisAvailable, timeoutMs: config.redisTimeoutMs });
  const rateLimiter = new RateLimiter({ getRedis, isAvailable: isRedisAvailable, limits: config.rateLimits, timeoutMs: config.redisTimeoutMs, clock });
  const registry = new RegistryService({ stores, hasher, publisher, getAudit, kybData: loadKybData(), clock });
  const principals = new PrincipalService({ stores, hasher, publisher, clock });
  const mandates = new MandateService({ stores, hasher, publisher, nonceStore: nonces, clock });
  const verifier = new KyaVerifier({ stores, hasher, nonceStore: nonces, rateLimiter, registry, mandates, publisher, origin, clock });
  return { verifier, publisher, nonceStore: nonces, rateLimiter, services: { stores, hasher, registry, principals, mandates } };
}
export const createKyaMonitor = ({ stores, streaming }) => new KyaStreamMonitor({ stores, streaming });
```

`runtime.js`:

```js
// backend/services/kya/runtime.js — the gateway's KYA runtime (core status, verifier, services, monitor) for the routers.
let current = null;
export const getKyaRuntime = () => current;
export const setKyaRuntime = (runtime) => { current = runtime; };
```

`status-view.js` (ruling 22):

```js
// backend/services/kya/status-view.js — the open /api/kya/status whitelist (plan K1 R12, ruling 22): only these keys, each of
// a declared kind, reach the open route; anything a status() grows later is dropped. KYA's own copy of the payments helper
// shape (Payments code is never imported, ruling 2). The hash key id is deliberately absent (admin side only).
import { CODE_RE, TS_RE } from './constants.js';

const KIND = {
  bool: (v) => typeof v === 'boolean',
  count: (v) => Number.isFinite(v),
  code: (v) => typeof v === 'string' && CODE_RE.test(v),
  ts: (v) => typeof v === 'string' && TS_RE.test(v),
  counts: (v) => v && typeof v === 'object' && !Array.isArray(v),
  latency: (v) => v && typeof v === 'object' && !Array.isArray(v)
};
function pick(kind, v) {
  if (v === null) return null;
  if (!KIND[kind](v)) return undefined;
  if (kind === 'counts') return Object.fromEntries(Object.entries(v).filter(([k, n]) => /^[a-z][a-z0-9_]{0,47}$/.test(k) && Number.isFinite(n)));
  if (kind === 'latency') return Object.fromEntries(['p50', 'p95', 'samples'].filter(k => k in v).map(k => [k, Number.isFinite(v[k]) ? v[k] : null]));
  return v;
}
export function whitelist(obj, keys) {
  const out = {};
  for (const [k, kind] of Object.entries(keys)) { if (!(k in (obj || {}))) continue; const v = pick(kind, obj[k]); if (v !== undefined) out[k] = v; }
  return out;
}
export function componentStatus(base, live, keys) {
  const out = { ...(base || { enabled: false, reason: 'not_started' }) };
  if (live) { try { Object.assign(out, live.status()); } catch (err) { out.statusError = String(err?.code || 'error').replace(/[^A-Za-z0-9_:.-]/g, '_').slice(0, 64); } }
  return whitelist(out, keys);
}
export const CORE_STATUS_KEYS = Object.freeze({ enabled: 'bool', reason: 'code' });
export const INGRESS_STATUS_KEYS = Object.freeze({ enabled: 'bool', reason: 'code' });
export const VERIFIER_STATUS_KEYS = Object.freeze({
  handled: 'count', verified: 'count', unverified: 'count', invalid: 'count', rateLimited: 'count', logFailed: 'count', lastFailureCode: 'code', codes: 'counts', verifyMs: 'latency'
});
export const NONCE_STATUS_KEYS = Object.freeze({ backend: 'code', available: 'bool', claimed: 'count', seen: 'count', unavailable: 'count', lastFailureCode: 'code' });
export const RATE_STATUS_KEYS = Object.freeze({ redis: 'count', memory: 'count', limited: 'count', redisFailures: 'count', memoryKeys: 'count' });
export const PUBLISHER_STATUS_KEYS = Object.freeze({ published: 'count', failed: 'count', skipped: 'count', lastFailureCode: 'code' });
export const MONITOR_STATUS_KEYS = Object.freeze({
  enabled: 'bool', reason: 'code', statusError: 'code', consumerReady: 'bool', received: 'count', requestEvents: 'count', registryEvents: 'count',
  matched: 'count', unmatched: 'count', rejected: 'count', rejectedBy: 'counts', byType: 'counts', lastEventAt: 'ts', lastFailureCode: 'code'
});
/** Real status() keys withheld from the open route on purpose (a test pins whitelist + withheld = every real key). */
export const CORE_STATUS_WITHHELD = Object.freeze(['keyId']);
```

`monitor.js` (ruling 16):

```js
// backend/services/kya/monitor.js — the K1 KYA ingestion (spec §2 K1 "Kafka ingestion", plan K1 ruling 16): one serial poll
// loop over the two private topics (group kya-ingestion). It writes nothing: a kya.requests event is checked against its
// kya_requests row (matched / unmatched) and both topics' payloads against their whitelists (rejectedBy unknown_field /
// unknown_type). K2 extends this consumer to forward verified checkouts to Payments; K1 never does (R2). A failure is counted
// by code; the loop backs off (doubling, capped at 10 s) and never stops the gateway.
import { KYA_REQUESTS_TOPIC, KYA_REGISTRY_TOPIC, MONITOR_GROUP, REQUEST_ID_RE, errorCode } from './constants.js';
import { REQUEST_EVENT_KEYS, REGISTRY_EVENT_KEYS, REGISTRY_EVENT_TYPES } from './events.js';

export const MONITOR_MAX_BACKOFF_MS = 10000;

export class KyaStreamMonitor {
  constructor({ stores, streaming, groupId = MONITOR_GROUP, batch = 50, intervalMs = 500, clock = Date.now, log = (m) => console.warn(m) }) {
    Object.assign(this, { stores, streaming, groupId, batch, intervalMs, clock, log });
    this.stats = { received: 0, requestEvents: 0, registryEvents: 0, matched: 0, unmatched: 0, rejected: 0, rejectedBy: {}, byType: {}, lastEventAt: null, lastFailureCode: null };
    this.timer = null; this.running = false; this.inflight = null; this.backoffMs = 0; this.groups = null;
  }
  start() {
    if (this.running) return;
    this.groups = { requests: this.streaming.createConsumerGroup(this.groupId, KYA_REQUESTS_TOPIC), registry: this.streaming.createConsumerGroup(this.groupId, KYA_REGISTRY_TOPIC) };
    this.running = true;
    this._schedule(this.intervalMs);
  }
  _schedule(ms) {
    if (!this.running || this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.inflight = this.tick().then(() => { this.backoffMs = 0; }, (err) => {
        this.stats.lastFailureCode = errorCode(err);
        this.backoffMs = Math.min(this.backoffMs ? this.backoffMs * 2 : this.intervalMs, MONITOR_MAX_BACKOFF_MS);
        this.log(`[kya] monitor poll failed: ${this.stats.lastFailureCode}`);
      }).finally(() => { this.inflight = null; this._schedule(this.backoffMs || this.intervalMs); });
    }, ms);
    this.timer.unref?.();
  }
  _reject(code) { this.stats.rejected++; this.stats.rejectedBy[code] = (this.stats.rejectedBy[code] || 0) + 1; }
  async tick() {
    for (const m of this.groups.requests.poll('kya-monitor', this.batch)) await this.onRequest(m.value);
    for (const m of this.groups.registry.poll('kya-monitor', this.batch)) this.onRegistry(m.value);
  }
  async onRequest(e) {
    this.stats.received++; this.stats.requestEvents++; this.stats.lastEventAt = new Date(this.clock()).toISOString();
    if (!e || typeof e !== 'object' || Object.keys(e).some(k => !REQUEST_EVENT_KEYS.includes(k))) return this._reject('unknown_field');
    if (!REQUEST_ID_RE.test(String(e.requestId))) return this._reject('request_id_invalid');
    const row = await this.stores.requests.get(e.requestId);
    if (row && row.verdict === e.verdict) this.stats.matched++; else this.stats.unmatched++;
  }
  onRegistry(e) {
    this.stats.received++; this.stats.registryEvents++; this.stats.lastEventAt = new Date(this.clock()).toISOString();
    if (!e || typeof e !== 'object' || Object.keys(e).some(k => !REGISTRY_EVENT_KEYS.includes(k))) return this._reject('unknown_field');
    if (!REGISTRY_EVENT_TYPES.includes(e.type)) return this._reject('unknown_type');
    this.stats.byType[e.type.replace('.', '_')] = (this.stats.byType[e.type.replace('.', '_')] || 0) + 1;
  }
  async stop() {
    this.running = false;
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    if (this.inflight) await this.inflight.catch(() => {});
  }
  status() { return { enabled: this.running, reason: this.running ? null : 'stopped', consumerReady: Boolean(this.groups?.requests?._kafkaConsumer && this.groups?.registry?._kafkaConsumer), ...this.stats, rejectedBy: { ...this.stats.rejectedBy }, byType: { ...this.stats.byType } }; }
}
```

`boot.js` (ruling 17):

```js
// backend/services/kya/boot.js — starts KYA K1 inside the gateway (plan K1 R4, R8, R9, ruling 17). Never throws, never blocks
// boot. In order: KYA_HASH_KEY missing / malformed -> KYA OFF hash_key_missing / hash_key_invalid (checked BEFORE any I/O, no
// fallback); a missing 030 table -> migration_030_missing (other DB errors db_probe_failed:<code>); a bad ingress config ->
// config_invalid:<code>. With the core on: the verifier is built (Redis nonce store + rate limiter; Redis not configured or not
// ready -> every signed request is unverified replay_check_unavailable, logged once), the ingress is served only when
// KYA_INGRESS_ENABLED=true (else disabled_by_env), the publisher sends to the private topics only when the streaming factory
// is Kafka (else kafka_unavailable: events skipped and counted), and the monitor runs unless KYA_STREAM_MONITOR=false. Reasons
// are codes; the key, messages and payloads are never logged. Payments, ATO and the safety runtime are untouched.
import { readFileSync } from 'fs';
import { resolveKyaHashKey } from './hash-key.js';
import { KYA_TABLES, isMissingKyaTable } from './tables.js';
import { errorCode } from './constants.js';
import { getKyaRuntime, setKyaRuntime } from './runtime.js';

export const STOP_TIMEOUT_MS = 5000;
const ORIGIN_RE = /^https?:\/\/[A-Za-z0-9.-]{1,253}(:\d{1,5})?$/;
let pending = null;

export function loadIngressConfig() {
  const c = JSON.parse(readFileSync(new URL('./config/kya-ingress-v1.json', import.meta.url), 'utf8'));
  const ok = (l) => Number.isInteger(l?.limit) && l.limit > 0 && Number.isInteger(l?.windowSec) && l.windowSec > 0;
  if (c.version !== 'kya-ingress-v1' || !ok(c.rateLimits?.key) || !ok(c.rateLimits?.ip) || !Number.isInteger(c.redisTimeoutMs)) throw Object.assign(new Error('ingress_config_invalid'), { code: 'ingress_config_invalid' });
  return c;
}

export function startKyaServices(opts = {}) {
  const running = getKyaRuntime();
  if (running?.verifier) return Promise.resolve(running);
  if (!pending) pending = start(opts).finally(() => { pending = null; });
  return pending;
}

async function start({ env = process.env, getDb, getStreaming, getStreamingBackendType, getSafetyRuntime = null, getRedis = null, isRedisAvailable = null, loadRedis = () => import('../../shared/common/redis-client.js'), loadServices = () => import('./services.js'), log = console.log, clock = Date.now }) {
  const runtime = {
    coreStatus: { enabled: false, reason: 'not_started' }, ingressStatus: { enabled: false, reason: 'not_started' }, monitorStatus: { enabled: false, reason: 'not_started' },
    verifier: null, services: null, monitor: null, publisher: null, nonceStore: null, rateLimiter: null
  };
  const off = (reason) => { runtime.coreStatus = { enabled: false, reason }; runtime.ingressStatus = { enabled: false, reason: 'core_off' }; runtime.monitorStatus = { enabled: false, reason: 'core_off' }; };
  try {
    const key = resolveKyaHashKey(env);
    if (!key.ok) off(key.reason);
    else {
      let probe = true;
      try { for (const t of Object.keys(KYA_TABLES)) await getDb().count(t); } catch (err) { probe = false; off(isMissingKyaTable(err) ? 'migration_030_missing' : `db_probe_failed:${errorCode(err)}`); }
      const origin = String(env.KYA_INGRESS_ORIGIN || `http://localhost:${env.PORT || 3001}`);
      if (probe && !ORIGIN_RE.test(origin)) { probe = false; off('config_invalid:origin'); }
      if (probe) {
        let config; let mod;
        try { config = loadIngressConfig(); mod = await loadServices(); } catch (err) { off(`config_invalid:${errorCode(err)}`); }
        if (config && mod) {
          let streaming = null;
          try { streaming = getStreamingBackendType?.() === 'kafka' ? await getStreaming() : null; } catch { streaming = null; }
          if (!getRedis || !isRedisAvailable) { try { const r = await loadRedis(); getRedis = getRedis ?? r.getRedisClient; isRedisAvailable = isRedisAvailable ?? r.isRedisAvailable; } catch { getRedis = () => null; isRedisAvailable = () => false; } }
          getRedis?.();   // creates the client (and connects) only when CACHE_BACKEND=redis
          const built = mod.buildKyaServices({ getDb, secret: key.secret, origin, config, getStreaming: () => streaming, getRedis, isRedisAvailable, getAudit: () => { try { return getSafetyRuntime?.()?.audit ?? null; } catch { return null; } }, clock });
          Object.assign(runtime, built, { coreStatus: { enabled: true, reason: null, keyId: key.keyId } });
          runtime.ingressStatus = env.KYA_INGRESS_ENABLED === 'true' ? { enabled: true, reason: null } : { enabled: false, reason: 'disabled_by_env' };
          if (!streaming) runtime.monitorStatus = { enabled: false, reason: 'kafka_unavailable' };
          else if (String(env.KYA_STREAM_MONITOR ?? 'true').toLowerCase() === 'false') runtime.monitorStatus = { enabled: false, reason: 'disabled_by_env' };
          else {
            try { runtime.monitor = mod.createKyaMonitor({ stores: built.services.stores, streaming }); runtime.monitor.start(); runtime.monitorStatus = { enabled: true, reason: null }; } catch (err) { runtime.monitor = null; runtime.monitorStatus = { enabled: false, reason: `start_failed:${errorCode(err)}` }; }
          }
        }
      }
    }
  } catch (err) { off(`start_failed:${errorCode(err)}`); runtime.verifier = null; }
  if (runtime.coreStatus.enabled) {
    log(`[kya] core on (key id ${runtime.coreStatus.keyId}; ingress ${runtime.ingressStatus.enabled ? 'on' : `OFF: ${runtime.ingressStatus.reason}`}; replay store ${runtime.nonceStore?.status?.().available ? 'redis ready' : 'redis not ready: signed requests answer unverified replay_check_unavailable until it is'}; monitor ${runtime.monitorStatus.enabled ? 'on' : `OFF: ${runtime.monitorStatus.reason}`})`);
  } else log(`[kya] OFF: ${runtime.coreStatus.reason}`);
  setKyaRuntime(runtime);
  return runtime;
}

export async function stopKyaServices({ timeoutMs = STOP_TIMEOUT_MS, log = console.log } = {}) {
  const runtime = getKyaRuntime();
  const monitor = runtime?.monitor;
  if (!monitor) return 'idle';
  runtime.monitor = null;
  runtime.monitorStatus = { enabled: false, reason: 'stopped' };
  let timer;
  const timeout = new Promise((r) => { timer = setTimeout(() => r('timeout'), timeoutMs); timer.unref?.(); });
  try {
    const r = await Promise.race([monitor.stop().then(() => 'stopped', () => 'failed'), timeout]);
    if (r === 'timeout') log('[kya] monitor stop: stop_timeout');
    return r;
  } finally { clearTimeout(timer); }
}
```

- [ ] **Step 4: The gateway.**
  - `body-limits.js`: add `import { INGRESS_BASE } from '../services/kya/constants.js';` and `import { kyaRawBodyParsers } from '../services/kya/ingress.js';`; make the first line of `mountJsonParsers` `app.use(INGRESS_BASE, ...kyaRawBodyParsers());   // KYA K1 (plan K1 ruling 18): raw bytes for Content-Digest, 16 KiB, before any JSON parser`, and extend the file comment by "KYA ingress: raw, 16 KiB (signed bodies are verified byte for byte)".
  - `safety-cors.js`: add

```js
// KYA K1 (plan K1 ruling 18): the signed agent ingress serves servers, never browsers — no CORS headers at all; the rest of
// /api/kya (status, overview, admin, analyst) is limited to the configured UI origins like the payments risk API.
export const isKyaIngressPath = (path) => /^\/api\/kya\/agent(\/|$)/i.test(path || '');
export const isKyaPath = (path) => /^\/api\/kya(\/|$)/i.test(path || '');
```

    and change `safetyCorsDelegate` to `return (req, callback) => callback(null, isKyaIngressPath(req.path) ? { origin: false } : (isTrustSafetyPath(req.path) || isMessagingPath(req.path) || isAtoSecurityPath(req.path) || isPaymentsRiskPath(req.path) || isKyaPath(req.path)) ? { origin: origins, allowedHeaders: ['Content-Type', 'X-Safety-Admin-Token', 'X-Safety-Reviewer-Token'], methods: ['GET', 'POST', 'PATCH', 'DELETE'] } : {});`.
  - `server.js`: after `import { getPaymentsRuntime } …` (`:385`) add `import { startKyaServices, stopKyaServices } from '../services/kya/boot.js';`, `import { getKyaRuntime } from '../services/kya/runtime.js';`, `import { createKyaIngressRouter } from '../services/kya/ingress.js';`. After the `/api/payments/risk` mount (`:965`) add `app.use('/api/kya/agent', createKyaIngressRouter({ getRuntime: getKyaRuntime }));   // KYA K1: signed agent ingress (404 ingress_disabled unless KYA_INGRESS_ENABLED=true; 503 while KYA is OFF)`. After `await startPaymentsServices(…)` (`:1241`) add

```js
// Know Your Agent K1 (docs/superpowers/specs/2026-12-19-know-your-agent-design.md): operator registry, agent keys, signed
// agent ingress (RFC 9421-shaped Ed25519, Redis replay store), principal-signed mandates, private kya.* topics and the KYA
// ingestion monitor. Never blocks boot: KYA_HASH_KEY missing / malformed or migration 030 missing -> KYA OFF with a code on
// GET /api/kya/status. Registers no policy (K2); does not feed Payments (K2). The ingress is OFF unless KYA_INGRESS_ENABLED=true.
await startKyaServices({ getDb: getDbOps, getStreaming: getStreamingBackend, getStreamingBackendType, getSafetyRuntime });
```

    and in the `SIGTERM` handler after `await stopPaymentsServices();` (`:1533`) add `await stopKyaServices();   // bounded (5 s): stops the KYA monitor`.
  - `.env.example` — append:

```
# Know Your Agent K1 (docs/superpowers/specs/2026-12-19-know-your-agent-design.md). KYA_HASH_KEY is required (exactly 64 hex,
# openssl rand -hex 32; no fallback to any other key); without it, or without migration 030, KYA is OFF with a code on
# GET /api/kya/status and the gateway boots normally. The signed agent ingress /api/kya/agent/* answers 404 unless
# KYA_INGRESS_ENABLED is exactly true. KYA_INGRESS_ORIGIN is the origin agents sign in @target-uri (default
# http://localhost:${PORT}); set it when the gateway sits behind a proxy. KYA_STREAM_MONITOR=false turns the kya.* consumer off.
KYA_HASH_KEY=
KYA_INGRESS_ENABLED=false
KYA_INGRESS_ORIGIN=
KYA_STREAM_MONITOR=true
```

- [ ] **Step 5: Run the tests to verify they pass** — the files of Step 2 → PASS (boot 8, monitor 2, gateway-wiring 2, plus the two extended gateway suites). `node --check backend/gateway/server.js`. Then the full unit command.

- [ ] **Step 6: Commit**

```bash
git add backend/services/kya backend/gateway/body-limits.js backend/gateway/safety-cors.js backend/gateway/server.js backend/gateway/__tests__/body-limits.test.js backend/gateway/__tests__/safety-cors.test.js .env.example
git commit -m "feat(kya): failure-isolated boot, KYA ingestion monitor, open status whitelist, gateway raw parser / CORS / ingress mount / shutdown

Co-Authored-By: Claude Opus 5.6 <noreply@anthropic.com>"
```

---

### Task 10: The API — open status and overview (counts and codes, TTL cache), admin reads (operators + KYB queue, agents & keys, the key directory, mandates with the masked principal, the request log) and the analyst actions (admin token + reviewer token)

**Amendments (controller, 2026-12-23; binding, they override the code and text below where they differ):**
- Every query parameter is checked with `typeof === 'string'` before its pattern (a repeated parameter arrives as an array and would pass a bare `RE.test`): test a repeated `agentId` / `operatorId` / `status` gives 400, not 500.
- Follow-ups from the Task 9 review, in a separate first commit of this task: (M1) move the origin rule of `boot.js` into a small module both boot and the simulator CLI can import, `resolveIngressOrigin(env)`, and say in `.env.example` that agents sign the canonical form (lower-case, no default port); (M2) anchor the static wiring tests to line start with the full call (`getStreaming`, `getStreamingBackendType`, `getSafetyRuntime`), and assert that the mount precedes the 404 handler and boot precedes `server.listen(`, so that a commented-out, late or argument-less call fails; (M3) replace the 450 ms wall-clock limit in `monitor.test.js` by a wide margin or fake timers; (M4) probe each table with a bounded read of one row, not `COUNT(*)`; (M5) the monitor logs a failure code again after a successful tick.
- The ingress part of `/api/kya/status` is `componentStatus(rt?.ingressStatus, { status: ingressStatus }, INGRESS_STATUS_KEYS)` (Task 9), so that `bodyRefused` shows; a plain `whitelist(...)` drops it. Test it through the route.
- In the request view, a `keyId` on a row refused before its signature verified (no `keyRef`) is only a claim: return it as `claimedKeyId`, never as the caller's key, and test it.
- N18: the key directory filters on both times (`overlapUntil`, `validTo`) with `nowMs`; test a key past its overlap.
- N19: mandate views and overview counts derive `expired` (`expiresAt` <= now), and expired mandates are not counted as active.

**Implementer:** opus.

**Files:**
- Create: `backend/services/kya/overview.js`, `views.js`, `api.js`, `analyst-api.js`
- Modify: `backend/gateway/server.js` (two mounts right after the ingress mount of Task 9), `backend/services/kya/__tests__/gateway-wiring.test.js` (one assertion)
- Test (create): `backend/services/kya/__tests__/api.test.js`

**Interfaces:**
- Consumes (Tasks 5–9): stores, `KEY_STATUSES`, `TRUST_RESULTS`, `percentiles`, constants, `isMissingKyaTable`, the runtime shape (Task 9), `requireSafetyAdminRead` / `requireSafetyAdmin` (`admin-auth.js:32,13`), `requireReviewer` (`reviewer-auth.js:9`), `createSingleFlightCache` (`services/ato/api.js:216`), `governanceFor(rt).reviewers` (`services.js:10`); the status whitelists (Task 9); `startKyaWorld` (Task 8 helper).
- Produces:
  - `overview.js`: `OVERVIEW_HOURS = [1, 6, 24, 168, 720]`, `REQUEST_SCAN = 20000`, `buildKyaOverview({ stores, hours, nowMs }) → { hours, since, operators, agents, keys, credentials, mandates, kybQueue, requests: { total, truncated, verdicts, routes, topCodes, verifyMs } }`.
  - `views.js`: `operatorView`, `agentView`, `keyView`, `mandateView`, `requestView`, `keyDirectoryView`.
  - `api.js`: `createKyaRouter({ getRuntime, adminRead?, now? })`, `OVERVIEW_TTL_MS`, `PAGE_MAX`.
  - `analyst-api.js`: `createKyaAnalystRouter({ getRuntime, getReviewerStore, adminWrite? })` — `POST /operators/:operatorId/{activate,restrict,suspend,reinstate}`, `POST /keys/:keyRef/revoke`, body `{ reasonCode }`.

- [ ] **Step 1: Write the failing test** — `api.test.js`:

```js
// plan K1 Task 11 (R12, R5): open routes carry counts and codes only; admin reads need the read token and mask the principal;
// analyst actions need the admin token AND a reviewer token; strict bodies; KYA OFF / migration missing answer 503.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import express from 'express';
import { requireSafetyAdmin, requireSafetyAdminRead } from '../../trust-safety/api/admin-auth.js';
import { createKyaRouter } from '../api.js';
import { createKyaAnalystRouter } from '../analyst-api.js';
import { startKyaWorld } from './helpers/kya-world.js';

const TOKEN = 'kya-test-admin-token';
const REVIEWERS = { 'reviewer-token-aaaaaaaaaaaa': { reviewerId: 'kya1-a' }, 'reviewer-token-bbbbbbbbbbbb': { reviewerId: 'kya1-b' } };
let w; let a; let m; let server; let base; let runtime;
const IDS = /KOP-[A-P]{16}|KAG-[A-P]{16}|KKY-[A-P]{16}|KMD-[A-P]{16}|KRQ-[A-P]{16}|KPC-[A-P]{16}|BYR-|KSIM-|kpr_|knc_|kip_/;

beforeAll(async () => {
  w = await startKyaWorld();
  a = await w.onboard();
  m = await w.mandateFor({ agentId: a.agentId, agentKey: a.agentKey, opId: a.opId });
  await w.send('POST', '/api/kya/agent/checkout', { key: a.agentKey, opId: a.opId, body: { mandateId: m.mandateId, checkoutRef: 'chk_ref_0001', amountCents: 100, currency: 'USD', counterparty: 'SLR-A1', category: 'electronics' } });
  runtime = { coreStatus: { enabled: true, reason: null, keyId: 'abcd1234' }, ingressStatus: { enabled: true, reason: null }, monitorStatus: { enabled: false, reason: 'kafka_unavailable' }, verifier: w.runtime.verifier, services: { stores: w.stores, registry: w.registry }, nonceStore: w.nonces, rateLimiter: null, publisher: null };
  const app = express();
  app.use(express.json());
  app.use('/api/kya', createKyaAnalystRouter({ getRuntime: () => runtime, getReviewerStore: () => ({ resolve: async (t) => REVIEWERS[t] ?? null }), adminWrite: requireSafetyAdmin({ getToken: () => TOKEN }) }));
  app.use('/api/kya', createKyaRouter({ getRuntime: () => runtime, adminRead: requireSafetyAdminRead({ getToken: () => TOKEN }) }));
  const off = express(); off.use('/api/kya', createKyaRouter({ getRuntime: () => ({ coreStatus: { enabled: false, reason: 'migration_030_missing' } }), adminRead: requireSafetyAdminRead({ getToken: () => TOKEN }) }));
  app.use('/off', off);
  server = app.listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
afterAll(async () => { await new Promise(r => server.close(r)); await w.close(); });
const get = (p, admin = false) => fetch(base + p, { headers: admin ? { 'x-safety-admin-token': TOKEN } : {} }).then(async r => ({ status: r.status, body: await r.json() }));
const post = (p, body, { admin = true, reviewer = 'reviewer-token-aaaaaaaaaaaa' } = {}) => fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json', ...(admin ? { 'x-safety-admin-token': TOKEN } : {}), ...(reviewer ? { 'x-safety-reviewer-token': reviewer } : {}) }, body: JSON.stringify(body) }).then(async r => ({ status: r.status, body: await r.json() }));

describe('open routes', () => {
  it('/status: whitelisted components, no key id, no ids', async () => {
    const r = await get('/api/kya/status');
    expect(r.status).toBe(200);
    expect(r.body.data.core).toEqual({ enabled: true, reason: null });
    expect(JSON.stringify(r.body)).not.toMatch(IDS);
    expect(JSON.stringify(r.body)).not.toContain('abcd1234');
  });
  it('/overview: counts and codes only, snapped hours', async () => {
    const r = await get('/api/kya/overview?hours=3');
    expect(r.body.data.hours).toBe(6);
    expect(r.body.data.operators.active).toBe(1);
    expect(r.body.data.mandates.active).toBe(1);
    expect(r.body.data.requests.verdicts.verified).toBeGreaterThan(0);
    expect(JSON.stringify(r.body)).not.toMatch(IDS);
    expect((await get('/api/kya/overview?hours=abc')).status).toBe(400);
  });
  it('KYA OFF -> 503 with the reason (migrationRequired for 030)', async () => {
    const r = await get('/off/api/kya/overview');
    expect([r.status, r.body.error, r.body.migrationRequired]).toEqual([503, 'migration_030_missing', true]);
  });
});

describe('admin reads', () => {
  it('need the read token', async () => {
    for (const p of ['/api/kya/operators', '/api/kya/kyb-queue', `/api/kya/operators/${a.opId}`, '/api/kya/agents', '/api/kya/mandates', '/api/kya/requests', `/api/kya/operators/${a.opId}/key-directory`]) expect((await get(p)).status, p).toBe(401);
  });
  it('mandates show the masked principal only; scopes summarised; no hashes or signatures', async () => {
    const r = await get('/api/kya/mandates', true);
    const v = r.body.data.mandates[0];
    expect(v.principal).toBe('BYR-…GHIJ');
    expect(JSON.stringify(r.body)).not.toMatch(/BYR-ABCDEFGHIJ|kpr_|principalSignature|canonical/);
    expect(v.scope).toMatchObject({ currency: 'USD', cumulativeCapCents: 1000, categories: ['electronics'] });
    expect(v.spentCents).toBe(100);
  });
  it('agents and keys: keyRef and status, never the JWK; the key directory serves JWKs (admin, unverified shape)', async () => {
    const r = await get('/api/kya/agents', true);
    expect(r.body.data.agents[0].keys[0]).toMatchObject({ keyRef: a.keyRef, status: 'active', role: 'agent' });
    expect(JSON.stringify(r.body)).not.toContain(a.agentKey.publicJwk.x);
    const d = await get(`/api/kya/operators/${a.opId}/key-directory`, true);
    expect(d.body.data).toMatchObject({ shape: 'web-bot-auth-draft', verification: 'unverified' });
    expect(d.body.data.keys[0].x).toBe(a.agentKey.publicJwk.x);
  });
  it('the request log carries codes; strict queries', async () => {
    const r = await get('/api/kya/requests?verdict=verified', true);
    expect(r.body.data.requests.every(x => x.verdict === 'verified')).toBe(true);
    expect(JSON.stringify(r.body)).not.toMatch(/knc_|nonceHash|keyId"/);
    expect((await get('/api/kya/requests?verdict=maybe', true)).status).toBe(400);
    expect((await get('/api/kya/operators/KOP-bad', true)).status).toBe(400);
  });
});

describe('analyst actions', () => {
  it('admin token AND reviewer token; strict body; codes on refusal', async () => {
    const p = `/api/kya/operators/${a.opId}/restrict`;
    expect((await post(p, { reasonCode: 'abuse_reports' }, { admin: false })).status).toBe(401);
    const noReviewer = await post(p, { reasonCode: 'abuse_reports' }, { reviewer: null });
    expect([noReviewer.status, noReviewer.body.reviewerRequired]).toEqual([401, true]);
    expect((await post(p, { reasonCode: 'abuse_reports', reviewerId: 'kya1-z' })).status).toBe(400);
    expect((await post(p, { reasonCode: 'nope' })).body.error).toBe('reason_invalid');
    const ok = await post(p, { reasonCode: 'abuse_reports' });
    expect([ok.status, ok.body.data.status]).toEqual([200, 'restricted']);
    expect((await post(p, { reasonCode: 'abuse_reports' })).body.error).toBe('transition_not_allowed');
    expect(w.audits.filter(e => e.type === 'kya.operator_restricted')).toHaveLength(1);
  });
  it('platform key revocation', async () => {
    const r = await post(`/api/kya/keys/${a.keyRef}/revoke`, { reasonCode: 'key_compromise_suspected' });
    expect(r.body.data.status).toBe('revoked');
    expect((await post(`/api/kya/keys/${a.keyRef}/revoke`, { reasonCode: 'key_compromise_suspected' })).body.error).toBe('key_already_revoked');
  });
});
```

Add to `gateway-wiring.test.js` (second `it`): `expect(server).toMatch(/app\.use\('\/api\/kya', createKyaAnalystRouter\(/); expect(server).toMatch(/app\.use\('\/api\/kya', createKyaRouter\(/); expect(server.indexOf("app.use('/api/kya/agent'")).toBeLessThan(server.indexOf("app.use('/api/kya', createKyaAnalystRouter("));`.

- [ ] **Step 2: Run it to make sure it fails** — `npx vitest run backend/services/kya/__tests__/api.test.js backend/services/kya/__tests__/gateway-wiring.test.js` → FAIL.

- [ ] **Step 3: Implement.** `overview.js`:

```js
// backend/services/kya/overview.js — the open Overview (plan K1 R12, ruling 22): counts and codes only. Registry tables are
// small and read exhaustively by status (indexed); the request log is ts-bounded (at most 20,000 rows, `truncated`).
import { percentiles } from '../../agents/core/account-security/stats.js';
import { OPERATOR_STATUSES, AGENT_STATUSES, CREDENTIAL_STATUSES, MANDATE_STATUSES } from './constants.js';
import { KEY_STATUSES } from '../../agents/core/agent-identity/key-status.js';
import { TRUST_RESULTS } from '../../agents/core/agent-identity/reason-codes.js';

export const OVERVIEW_HOURS = Object.freeze([1, 6, 24, 168, 720]);
export const REQUEST_SCAN = 20000;
const countBy = async (store, field, values) => Object.fromEntries(await Promise.all(values.map(async v => [v, (await store.listWhere(field, v)).length])));

export async function buildKyaOverview({ stores, hours, nowMs }) {
  const sinceIso = new Date(nowMs - hours * 3600e3).toISOString();
  const [operators, agents, keys, credentials, mandates, pending, window] = await Promise.all([
    countBy(stores.operators, 'status', OPERATOR_STATUSES), countBy(stores.agents, 'status', AGENT_STATUSES), countBy(stores.keys, 'status', KEY_STATUSES),
    countBy(stores.credentials, 'status', CREDENTIAL_STATUSES), countBy(stores.mandates, 'status', MANDATE_STATUSES), stores.operators.listWhere('status', 'pending'),
    stores.requests.listSince(sinceIso, REQUEST_SCAN)
  ]);
  const verdicts = Object.fromEntries(TRUST_RESULTS.map(v => [v, 0]));
  const codes = {};
  const routes = {};
  for (const r of window.rows) {
    if (r.verdict in verdicts) verdicts[r.verdict]++;
    routes[r.route] = (routes[r.route] || 0) + 1;
    for (const c of r.codes || []) codes[c] = (codes[c] || 0) + 1;
  }
  const kybQueue = { pending: pending.length, approve: 0, review: 0, decline: 0, awaitingSecondReviewer: pending.filter(o => o.pendingApproval).length };
  for (const o of pending) if (o.kyb?.recommendation in kybQueue) kybQueue[o.kyb.recommendation]++;
  const topCodes = Object.fromEntries(Object.entries(codes).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 12));
  return { hours, since: sinceIso, operators, agents, keys, credentials, mandates, kybQueue, requests: { total: window.rows.length, truncated: window.truncated, verdicts, routes, topCodes, verifyMs: percentiles(window.rows.map(r => r.verifyMs)) } };
}
```

`views.js` (ruling 15):

```js
// backend/services/kya/views.js — admin views (plan K1 R8, R12, ruling 22). Admin only (the routers gate them); principals
// appear masked only (BYR-…WXYZ), never hashed values; keys show keyRef, role, status and validity (the public JWK and the key
// id only on the key-directory route); requests show codes. Every view is an explicit field list (no pass-through).
export const operatorView = (o) => ({
  operatorId: o.operatorId, status: o.status, country: o.country ?? null, kyb: o.kyb ? { version: o.kyb.version, recommendation: o.kyb.recommendation, codes: [...(o.kyb.codes || [])], checkedAt: o.kyb.checkedAt } : null,
  pendingApproval: o.pendingApproval ? { action: o.pendingApproval.action, reviewerId: o.pendingApproval.reviewerId, at: o.pendingApproval.at } : null,
  history: (o.history || []).slice(-20).map(h => ({ action: h.action, reviewerId: h.reviewerId, reasonCode: h.reasonCode, at: h.at, ...(h.firstReviewerId ? { firstReviewerId: h.firstReviewerId } : {}) })),
  createdAt: o.createdAt, updatedAt: o.updatedAt ?? null, simulated: o.simulated === true
});
export const agentView = (a) => ({ agentId: a.agentId, operatorId: a.operatorId, purpose: a.purpose, categories: [...(a.categories || [])], status: a.status, createdAt: a.createdAt, simulated: a.simulated === true });
export const keyView = (k) => ({
  keyRef: k.keyRef, role: k.role, operatorId: k.operatorId, agentId: k.agentId ?? null, status: k.status, validFrom: k.validFrom ?? null, validTo: k.validTo ?? null,
  overlapUntil: k.overlapUntil ?? null, rotatedAt: k.rotatedAt ?? null, replacedBy: k.replacedBy ?? null, revokedAt: k.revokedAt ?? null, revokedBy: k.revokedBy ?? null, revocationReason: k.revocationReason ?? null, simulated: k.simulated === true
});
export const mandateView = (m) => ({
  mandateId: m.mandateId, principal: m.principalMask ?? null, agentId: m.agentId, operatorId: m.operatorId, status: m.status,
  scope: { currency: m.scope.currency, perPurchaseCapCents: m.scope.perPurchaseCapCents, cumulativeCapCents: m.scope.cumulativeCapCents, counterpartyCount: Array.isArray(m.scope.counterparties) ? m.scope.counterparties.length : 0, categories: Array.isArray(m.scope.categories) ? [...m.scope.categories] : [] },
  spentCents: m.spentCents ?? 0, reservationCount: Object.keys(m.reservations || {}).length, issuedAt: m.issuedAt, expiresAt: m.expiresAt, revokedAt: m.revokedAt ?? null, revokedBy: m.revokedBy ?? null, simulated: m.simulated === true
});
export const requestView = (r) => ({ requestId: r.requestId, ts: r.ts, route: r.route, verdict: r.verdict, codes: [...(r.codes || [])], keyRef: r.keyRef ?? null, operatorId: r.operatorId ?? null, agentId: r.agentId ?? null, mandateId: r.mandateId ?? null, httpStatus: r.httpStatus, verifyMs: r.verifyMs ?? null, simulated: r.simulated === true });
/** Web Bot Auth draft directory shape ({ keys: [JWK] }), `unverified` against the draft: admin read only (public keys are
 *  admin-only, spec §4). Active and in-overlap rotated agent keys of the operator. */
export const keyDirectoryView = (keys) => ({ keys: keys.filter(k => k.role === 'agent' && (k.status === 'active' || k.status === 'rotated')).map(k => ({ kty: k.publicJwk.kty, crv: k.publicJwk.crv, x: k.publicJwk.x, kid: k.keyId })), shape: 'web-bot-auth-draft', verification: 'unverified' });
```

`api.js` (ruling 22):

```js
// backend/services/kya/api.js — /api/kya (plan K1 R12, rulings 18, 22). Open: GET /status (whitelisted components; no key id)
// and GET /overview?hours= (counts only; hours snap up to 1/6/24/168/720; 20 s single-flight cache). Admin read token
// (X-Safety-Admin-Token): operators + KYB queue, operator detail, agents & keys, the key directory, mandates (masked
// principal), the request log (codes). Strict query validation, codes-only errors, KYA OFF -> 503 with its reason
// (migration missing -> migrationRequired). Read-only: the analyst mutations live in analyst-api.js. No WebSocket event.
import express from 'express';
import { requireSafetyAdminRead } from '../trust-safety/api/admin-auth.js';
import { createSingleFlightCache } from '../ato/api.js';
import { errorCode, OPERATOR_STATUSES, MANDATE_STATUSES, OPERATOR_ID_RE, AGENT_ID_RE } from './constants.js';
import { TRUST_RESULTS } from '../../agents/core/agent-identity/reason-codes.js';
import { isMissingKyaTable } from './tables.js';
import { buildKyaOverview, OVERVIEW_HOURS } from './overview.js';
import { operatorView, agentView, keyView, mandateView, requestView, keyDirectoryView } from './views.js';
import { componentStatus, whitelist, CORE_STATUS_KEYS, INGRESS_STATUS_KEYS, VERIFIER_STATUS_KEYS, NONCE_STATUS_KEYS, RATE_STATUS_KEYS, PUBLISHER_STATUS_KEYS, MONITOR_STATUS_KEYS } from './status-view.js';

export const OVERVIEW_TTL_MS = 20000;
export const PAGE_MAX = 200;
const MAX_OFFSET = 10000;
class BadQuery extends Error {}
const intQ = (q, name, dflt, min, max) => {
  if (q[name] === undefined) return dflt;
  const n = typeof q[name] === 'string' && /^\d{1,6}$/.test(q[name]) ? Number(q[name]) : NaN;
  if (!(n >= min && n <= max)) throw new BadQuery(`invalid ${name}: integer ${min}-${max}`);
  return n;
};
const enumQ = (q, name, allowed) => {
  if (q[name] === undefined) return null;
  if (!allowed.includes(q[name])) throw new BadQuery(`invalid ${name}: one of ${allowed.join('|')}`);
  return q[name];
};
const unavailable = (reason) => Object.assign(new Error(reason), { code: reason, kyaOff: true });

function fail(res, err) {
  if (err instanceof BadQuery) return res.status(400).json({ success: false, error: err.message });
  if (err?.kyaOff) return res.status(503).json({ success: false, error: err.code, ...(err.code === 'migration_030_missing' ? { migrationRequired: true } : {}) });
  if (isMissingKyaTable(err)) return res.status(503).json({ success: false, error: 'migration_030_missing', migrationRequired: true });
  return res.status(500).json({ success: false, error: `kya_error:${errorCode(err).replace(/[^A-Za-z0-9_:.-]/g, '_')}` });
}

export function createKyaRouter({ getRuntime, adminRead = requireSafetyAdminRead(), now = Date.now }) {
  const router = express.Router();
  const cache = createSingleFlightCache({ ttlMs: OVERVIEW_TTL_MS, now, maxEntries: OVERVIEW_HOURS.length });
  const storesOf = () => { const rt = getRuntime?.(); if (!rt?.services?.stores) throw unavailable(rt?.coreStatus?.reason || 'kya_unavailable'); return rt.services.stores; };

  router.get('/status', (_req, res) => {
    const rt = getRuntime?.() ?? null;
    res.json({ success: true, data: {
      core: whitelist(rt?.coreStatus ?? { enabled: false, reason: 'not_started' }, CORE_STATUS_KEYS),
      ingress: whitelist(rt?.ingressStatus ?? { enabled: false, reason: 'not_started' }, INGRESS_STATUS_KEYS),
      verifier: rt?.verifier ? componentStatus({}, rt.verifier, VERIFIER_STATUS_KEYS) : null,
      replayStore: rt?.nonceStore ? componentStatus({}, rt.nonceStore, NONCE_STATUS_KEYS) : null,
      rateLimits: rt?.rateLimiter ? componentStatus({}, rt.rateLimiter, RATE_STATUS_KEYS) : null,
      events: rt?.publisher ? componentStatus({}, rt.publisher, PUBLISHER_STATUS_KEYS) : null,
      monitor: componentStatus(rt?.monitorStatus, rt?.monitor ?? null, MONITOR_STATUS_KEYS)
    } });
  });

  router.get('/overview', async (req, res) => {
    try {
      const asked = intQ(req.query, 'hours', 24, 1, 720);
      const hours = OVERVIEW_HOURS.find(h => h >= asked);
      const stores = storesOf();
      res.json({ success: true, data: await cache.get(hours, () => buildKyaOverview({ stores, hours, nowMs: now() })) });
    } catch (err) { fail(res, err); }
  });

  router.get('/operators', adminRead, async (req, res) => {
    try {
      const status = enumQ(req.query, 'status', OPERATOR_STATUSES);
      const limit = intQ(req.query, 'limit', 50, 1, PAGE_MAX); const offset = intQ(req.query, 'offset', 0, 0, MAX_OFFSET);
      const stores = storesOf();
      const rows = status ? await stores.operators.listWhere('status', status) : (await Promise.all(OPERATOR_STATUSES.map(s => stores.operators.listWhere('status', s)))).flat();
      rows.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)) || a.operatorId.localeCompare(b.operatorId));
      res.json({ success: true, data: { status, total: rows.length, operators: rows.slice(offset, offset + limit).map(operatorView) } });
    } catch (err) { fail(res, err); }
  });

  router.get('/kyb-queue', adminRead, async (_req, res) => {
    try {
      const rows = (await storesOf().operators.listWhere('status', 'pending')).sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
      res.json({ success: true, data: { pending: rows.length, operators: rows.slice(0, PAGE_MAX).map(operatorView) } });
    } catch (err) { fail(res, err); }
  });

  router.get('/operators/:operatorId', adminRead, async (req, res) => {
    try {
      if (!OPERATOR_ID_RE.test(req.params.operatorId)) throw new BadQuery('invalid operatorId');
      const stores = storesOf();
      const o = await stores.operators.get(req.params.operatorId);
      if (!o) return res.status(404).json({ success: false, error: 'operator_not_found' });
      const [agents, keys] = await Promise.all([stores.agents.listWhere('operatorId', o.operatorId), stores.keys.listWhere('operatorId', o.operatorId)]);
      res.json({ success: true, data: { operator: operatorView(o), agents: agents.map(agentView), keys: keys.map(keyView) } });
    } catch (err) { fail(res, err); }
  });

  router.get('/operators/:operatorId/key-directory', adminRead, async (req, res) => {
    try {
      if (!OPERATOR_ID_RE.test(req.params.operatorId)) throw new BadQuery('invalid operatorId');
      res.json({ success: true, data: keyDirectoryView(await storesOf().keys.listWhere('operatorId', req.params.operatorId)) });
    } catch (err) { fail(res, err); }
  });

  router.get('/agents', adminRead, async (req, res) => {
    try {
      const operatorId = req.query.operatorId === undefined ? null : req.query.operatorId;
      if (operatorId !== null && !OPERATOR_ID_RE.test(operatorId)) throw new BadQuery('invalid operatorId');
      const limit = intQ(req.query, 'limit', 50, 1, PAGE_MAX); const offset = intQ(req.query, 'offset', 0, 0, MAX_OFFSET);
      const stores = storesOf();
      const agents = operatorId ? await stores.agents.listWhere('operatorId', operatorId) : await stores.agents.listWhere('status', 'active');
      agents.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)) || a.agentId.localeCompare(b.agentId));
      const page = agents.slice(offset, offset + limit);
      const keys = await Promise.all(page.map(a => stores.keys.listWhere('agentId', a.agentId)));
      res.json({ success: true, data: { total: agents.length, agents: page.map((a, i) => ({ ...agentView(a), keys: keys[i].map(keyView) })) } });
    } catch (err) { fail(res, err); }
  });

  router.get('/mandates', adminRead, async (req, res) => {
    try {
      const status = enumQ(req.query, 'status', MANDATE_STATUSES) ?? 'active';
      const agentId = req.query.agentId === undefined ? null : req.query.agentId;
      if (agentId !== null && !AGENT_ID_RE.test(agentId)) throw new BadQuery('invalid agentId');
      const limit = intQ(req.query, 'limit', 50, 1, PAGE_MAX); const offset = intQ(req.query, 'offset', 0, 0, MAX_OFFSET);
      const stores = storesOf();
      const rows = (agentId ? await stores.mandates.listWhere('agentId', agentId) : await stores.mandates.listWhere('status', status)).filter(m => m.status === status);
      rows.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)) || a.mandateId.localeCompare(b.mandateId));
      res.json({ success: true, data: { status, total: rows.length, mandates: rows.slice(offset, offset + limit).map(mandateView) } });
    } catch (err) { fail(res, err); }
  });

  router.get('/requests', adminRead, async (req, res) => {
    try {
      const hours = intQ(req.query, 'hours', 24, 1, 720);
      const verdict = enumQ(req.query, 'verdict', TRUST_RESULTS);
      const limit = intQ(req.query, 'limit', 100, 1, PAGE_MAX); const offset = intQ(req.query, 'offset', 0, 0, MAX_OFFSET);
      const w = await storesOf().requests.listSince(new Date(now() - hours * 3600e3).toISOString(), 20000);
      const rows = w.rows.filter(r => !verdict || r.verdict === verdict).sort((a, b) => String(b.ts).localeCompare(String(a.ts)));
      res.json({ success: true, data: { hours, verdict, truncated: w.truncated, total: rows.length, requests: rows.slice(offset, offset + limit).map(requestView) } });
    } catch (err) { fail(res, err); }
  });
  return router;
}
```

`analyst-api.js` (ruling 11):

```js
// backend/services/kya/analyst-api.js — analyst-only KYA actions (plan K1 R5, ruling 11): every route needs the admin token
// (authorisation) AND X-Safety-Reviewer-Token (identity, phase e requireReviewer -> req.reviewer), the ATO-3 / P3 pattern.
// Bodies are strict ({ reasonCode } only: a reviewer named in the body is an unknown key, 400). Errors are codes. One audit
// entry per call is written by the registry service. Nothing here runs automatically.
import express from 'express';
import { requireSafetyAdmin } from '../trust-safety/api/admin-auth.js';
import { requireReviewer } from '../trust-safety/api/reviewer-auth.js';
import { OPERATOR_ID_RE, KEY_REF_RE, errorCode } from './constants.js';
import { isMissingKyaTable } from './tables.js';

const strict = (b) => b && typeof b === 'object' && !Array.isArray(b) && Object.keys(b).length === 1 && typeof b.reasonCode === 'string';

export function createKyaAnalystRouter({ getRuntime, getReviewerStore, adminWrite = requireSafetyAdmin() }) {
  const router = express.Router();
  const write = [adminWrite, requireReviewer({ getStore: getReviewerStore })];
  const act = (path, re, run) => router.post(path, ...write, async (req, res) => {
    try {
      const id = Object.values(req.params)[0];
      if (!re.test(id)) return res.status(400).json({ success: false, error: 'invalid_id' });
      if (!strict(req.body)) return res.status(400).json({ success: false, error: 'invalid_request' });
      const registry = getRuntime?.()?.services?.registry;
      if (!registry) return res.status(503).json({ success: false, error: getRuntime?.()?.coreStatus?.reason || 'kya_unavailable' });
      res.json({ success: true, data: await run(registry, id, req.body.reasonCode, req.reviewer) });
    } catch (err) {
      if (err?.name === 'KyaError') return res.status(err.status).json({ success: false, error: err.code, ...(err.status === 401 ? { reviewerRequired: true } : {}) });
      if (isMissingKyaTable(err)) return res.status(503).json({ success: false, error: 'migration_030_missing', migrationRequired: true });
      return res.status(500).json({ success: false, error: `kya_error:${errorCode(err).replace(/[^A-Za-z0-9_:.-]/g, '_')}` });
    }
  });
  act('/operators/:operatorId/activate', OPERATOR_ID_RE, (r, operatorId, reasonCode, reviewer) => r.activateOperator({ operatorId, reasonCode, reviewer }));
  act('/operators/:operatorId/restrict', OPERATOR_ID_RE, (r, operatorId, reasonCode, reviewer) => r.restrictOperator({ operatorId, reasonCode, reviewer }));
  act('/operators/:operatorId/suspend', OPERATOR_ID_RE, (r, operatorId, reasonCode, reviewer) => r.suspendOperator({ operatorId, reasonCode, reviewer }));
  act('/operators/:operatorId/reinstate', OPERATOR_ID_RE, (r, operatorId, reasonCode, reviewer) => r.reinstateOperator({ operatorId, reasonCode, reviewer }));
  act('/keys/:keyRef/revoke', KEY_REF_RE, (r, keyRef, reasonCode, reviewer) => r.revokeKeyByPlatform({ keyRef, reasonCode, reviewer }));
  return router;
}
```

- [ ] **Step 4: Mount.** In `server.js` add the imports `import { createKyaRouter } from '../services/kya/api.js';` and `import { createKyaAnalystRouter } from '../services/kya/analyst-api.js';` beside Task 9's, and right after the ingress mount:

```js
app.use('/api/kya', createKyaAnalystRouter({ getRuntime: getKyaRuntime, getReviewerStore: () => governanceFor(getSafetyRuntime())?.reviewers ?? null }));   // KYA K1: analyst actions (admin token + per-reviewer token)
app.use('/api/kya', createKyaRouter({ getRuntime: getKyaRuntime }));   // KYA K1: open status / overview (counts), admin reads (masked)
```

- [ ] **Step 5: Run the tests to verify they pass** — `npx vitest run backend/services/kya` → PASS (api 9). `node --check backend/gateway/server.js`. Then the full unit command.

- [ ] **Step 6: Commit**

```bash
git add backend/services/kya backend/gateway/server.js
git commit -m "feat(kya): open status and overview (counts only), masked admin reads, key directory, analyst actions with admin + reviewer tokens

Co-Authored-By: Claude Opus 5.6 <noreply@anthropic.com>"
```

---

### Task 11: The simulator plan — run ids, in-memory derived keys, the synthetic application catalogue, the seeded world and step list (benign lookalikes, K1 attacks), the seed rules, the ground-truth module and the label wall

**Amendments (controller, 2026-12-23; binding, they override the code and text below where they differ):**
- N20: benign steps get seeded sub-second jitter (keep each replay after its source, and window rules intact). Test: over the smoke seeds the share of whole-second offsets is similar for attack and non-attack steps.
- N21: forged_signature, impersonation and keyid_swap victims never use a rotated-out key; replay sources have `skewSec >= 0`. Add `EXPECTED_CODE` per attack (`clock_skew`: `created_too_old` or `created_in_future`); Task 12 requires both class and code. With Task 8's order a forged signature is always `signature_invalid`.
- N23: `planRun` accepts speeds 1-30 only.

**Implementer:** opus.

**Files:**
- Create: `backend/services/kya/simulator/ids.js`, `keys.js`, `catalog.js`, `plan.js`, `seed-rules.js`, `ground-truth-store.js`
- Test (create): `backend/services/kya/__tests__/simulator-plan.test.js`, `label-wall.test.js`

**Interfaces:**
- Consumes: `toUpperLetters` (core ids), `publicJwkOf`, `jwkThumbprint`; `compactTs` (`services/ato/simulator/plan-builder.js:9`), `createRng` (`services/ato/simulator/rng.js:7`); `SIM_RUN_PREFIX`; `queryAllByRun`.
- Produces:
  - `simulator/ids.js`: `MAX_SEED = 9999`, `simRunIdFor(seed, anchorMs) → 'KSIM-<seed>_<yyyymmddThhmm>'`, `principalIdFor(runId, n) → 'BYR-' + 10 letters`, `agentRefFor`, `checkoutRefFor`, `counterpartyFor(n) → 'SLR-' + 8 letters`, `nonceFor(runId, n, salt?) → 24-char base64url`, `stepIdFor(n) → 'S-000123'`.
  - `simulator/keys.js`: `deriveKeyPair(runId, label) → { privateKey (KeyObject), publicJwk, keyid }` (frozen; never serialised).
  - `simulator/catalog.js`: `APPLICATIONS = { clean[13], review[4], decline[4] }`, `CATEGORY_POOL`, `COUNTERPARTY_POOL_SIZE`.
  - `simulator/plan.js`: `ATTACKS` (14), `EXPECTED`, `expectedOf(attack) → 'invalid' | 'unverified' | 'refused'`, `LOOKALIKES` (7), `PLAN_DEFAULTS = { minutes: 20, speed: 1, benign: 5, sloppy: 2, maliciousPass: 1, maliciousDeclined: 2, principals: 24, attacksPerKind: 2 }`, `buildWorld(...)`, `planRun({ runId, seed, minutes?, speed?, … }) → { runId, seed, minutes, speed, windowMs, world, steps, labels, counts }`. Step kinds: `apply`, `analyst_review`, `register_agent`, `register_key`, `rotate_key`, `revoke_key`, `enroll`, `submit_mandate`, `revoke_mandate`, `checkout`, `checkout_raw`, `whoami`, `replay`; attack steps carry `variant`; labels `{ stepId, class: 'attack' | 'benign' | 'malicious_operator', kind }`.
  - `simulator/seed-rules.js`: `FLOOR_SEEDS`, `isReservedSeed(seed)`.
  - `simulator/ground-truth-store.js`: `GROUND_TRUTH_TABLE = 'kya_ground_truth'`, `GROUND_TRUTH_PK`, `LABEL_CLASSES`, `labelIdFor(runId, stepId)`, `GroundTruthStore({ getDb })` (`writeLabels(runId, labels, outcomes) → n`, `listByRun(runId)`).

- [ ] **Step 1: Write the failing tests.** `simulator-plan.test.js`:

```js
// plan K1 Task 11 (R10): the seeded plan — deterministic, every K1 attack at least twice and non-degenerate, every lookalike
// present, benign shopping inside every cap, digit-safe run ids.
import { describe, it, expect } from 'vitest';
import { planRun, ATTACKS, LOOKALIKES } from '../simulator/plan.js';
import { simRunIdFor, MAX_SEED } from '../simulator/ids.js';
import { SIM_RUN_ID_RE } from '../constants.js';

const RUN = simRunIdFor(3047, Date.parse('2026-12-21T12:00:00.000Z'));
const plan = planRun({ runId: RUN, seed: 3047 });

describe('simulator plan', () => {
  it('run ids are digit-safe and match the cleanup grammar', () => {
    expect(RUN).toBe('KSIM-3047_20261221T1200');
    expect(SIM_RUN_ID_RE.test(simRunIdFor(MAX_SEED, Date.parse('2026-12-21T12:00:00.000Z')))).toBe(true);
  });
  it('is deterministic per seed and differs across seeds', () => {
    expect(JSON.stringify(planRun({ runId: RUN, seed: 3047 }).steps)).toBe(JSON.stringify(plan.steps));
    expect(JSON.stringify(planRun({ runId: RUN, seed: 3048 }).steps)).not.toBe(JSON.stringify(plan.steps));
  });
  it('every K1 attack at least twice; every lookalike present; steps ordered in time', () => {
    for (const a of ATTACKS) expect(plan.labels.filter(l => l.class === 'attack' && l.kind === a).length, a).toBeGreaterThanOrEqual(2);
    for (const k of LOOKALIKES) expect(plan.labels.filter(l => l.class === 'benign' && l.kind === k).length, k).toBeGreaterThanOrEqual(1);
    expect(plan.steps.every((s, i) => i === 0 || plan.steps[i - 1].atMs <= s.atMs)).toBe(true);
  });
  it('attacks are never degenerate (a swap, a wrong key or an impersonation always uses a different key)', () => {
    for (const s of plan.steps.filter(x => x.variant === 'keyid_swap')) expect(s.swapTo).not.toBe(s.key);
    for (const s of plan.steps.filter(x => x.variant === 'wrong_key' || x.variant === 'impersonation')) expect(s.signWith).not.toBe(s.key);
    for (const s of plan.steps.filter(x => x.kind === 'replay')) expect(plan.steps.find(y => y.stepId === s.of)?.kind).toBe('checkout');
  });
  it('benign shopping stays inside every mandate (mandate abuse is K2)', () => {
    const spent = new Map();
    for (const s of plan.steps.filter(x => x.kind === 'checkout' && !x.variant)) spent.set(s.mandate, (spent.get(s.mandate) || 0) + s.amountCents);
    const caps = new Map(plan.world.principals.flatMap(p => p.mandates.map(m => [m.key, m])));
    for (const [k, v] of spent) expect(v).toBeLessThanOrEqual(caps.get(k).cumulativeCapCents);
  });
});
```

`label-wall.test.js` (R10, the Payments shape `services/payments/__tests__/label-wall.test.js`, with the detection entries derived from the tree so a new file is covered automatically):

```js
// plan K1 R10 / ruling 19: KYA ground truth is never visible to detection code; no KYA file reaches Payments or ATO ground truth.
import { describe, it, expect } from 'vitest';
import path from 'path';
import { existsSync, readFileSync } from 'fs';
import { BACKEND, listSourceFiles, findImports, resolveImport } from '../../../agents/core/account-security/__tests__/helpers/import-scan.js';

const GT = path.join(BACKEND, 'services/kya/simulator/ground-truth-store.js');
const SIM = path.join(BACKEND, 'services/kya/simulator');
const TABLE = 'kya_ground_truth';
const TABLE_NAME_ALLOWED = new Set([path.join(BACKEND, 'services/kya/tables.js')]);
const OTHER_GT = ['services/payments/simulator/ground-truth-store.js', 'services/ato/simulator/ground-truth-store.js'].map(f => path.join(BACKEND, f));
const scanned = () => [...listSourceFiles(path.join(BACKEND, 'agents')), ...listSourceFiles(path.join(BACKEND, 'services/kya'), { exclude: [SIM] })];
/** Every production KYA module outside the simulator, plus the core: the detection side. */
const DETECTION_ENTRIES = () => [...listSourceFiles(path.join(BACKEND, 'services/kya'), { exclude: [SIM] }), ...listSourceFiles(path.join(BACKEND, 'agents/core/agent-identity'))].filter(f => f.endsWith('.js'));
const isTarget = (to, target) => to === target || to === target.replace(/\.js$/, '');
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

describe('KYA label wall', () => {
  it('the ground-truth module is where the wall expects it', () => expect(readFileSync(GT, 'utf8')).toContain(`export const GROUND_TRUTH_TABLE = '${TABLE}'`));
  it('scans the detection side (not vacuous) and leaves the simulator out', () => {
    const e = DETECTION_ENTRIES();
    expect(e).toContain(path.join(BACKEND, 'services/kya/verifier.js'));
    expect(e).toContain(path.join(BACKEND, 'agents/core/agent-identity/verify-request.js'));
    expect(e.some(f => f.startsWith(SIM + path.sep))).toBe(false);
  });
  it('no scanned module imports the ground-truth module or names its table (tables.js excepted)', () => {
    expect(scanned().flatMap(f => findImports(readFileSync(f, 'utf8')).filter(s => isTarget(resolveImport(f, s) || '', GT)).map(s => `${path.relative(BACKEND, f)} -> ${s}`))).toEqual([]);
    expect(scanned().filter(f => !TABLE_NAME_ALLOWED.has(f) && readFileSync(f, 'utf8').includes(TABLE)).map(f => path.relative(BACKEND, f))).toEqual([]);
  });
  it('no detection entry reaches the simulator or the ground truth, even transitively', () => {
    for (const e of DETECTION_ENTRIES()) expect([...closure(e)].filter(f => isTarget(f, GT) || f.startsWith(SIM + path.sep)), path.relative(BACKEND, e)).toEqual([]);
    expect(closure(path.join(BACKEND, 'services/kya/verifier.js')).size).toBeGreaterThan(10);
  });
  it('no KYA file (simulator and evaluation included) reaches Payments or ATO ground truth or names their tables', () => {
    const all = [...listSourceFiles(path.join(BACKEND, 'services/kya')), ...listSourceFiles(path.join(BACKEND, 'evaluation/kya'))];
    for (const f of all) expect([...closure(f)].filter(x => OTHER_GT.some(g => isTarget(x, g))), path.relative(BACKEND, f)).toEqual([]);
    expect(all.filter(f => /pay_ground_truth|ato_ground_truth/.test(readFileSync(f, 'utf8')))).toEqual([]);
  });
  it('self-test: the simulator CLI does reach the module (once Task 12 exists, via cli.js; until then via the store itself)', () => {
    const cli = path.join(SIM, 'cli.js');
    expect([...closure(existsSync(cli) ? cli : GT)].some(f => isTarget(f, GT))).toBe(true);
  });
});
```

- [ ] **Step 2: Run them to make sure they fail** — `npx vitest run backend/services/kya/__tests__/simulator-plan.test.js backend/services/kya/__tests__/label-wall.test.js` → FAIL.

- [ ] **Step 3: Implement.** `simulator/ids.js`:

```js
// backend/services/kya/simulator/ids.js — every simulator identifier and nonce (plan K1 ruling 19). Hash-derived from the run
// id and an ordinal assigned AFTER a seeded shuffle across roles, so no emitted value encodes a role, a label or an attack.
import { createHash } from 'crypto';
import { toUpperLetters } from '../../../agents/core/agent-identity/ids.js';
import { compactTs } from '../../ato/simulator/plan-builder.js';
import { SIM_RUN_PREFIX } from '../constants.js';

/** A seed of at most 4 digits keeps the run id free of long digit runs (the PSIM precedent). */
export const MAX_SEED = 9999;
const letters = (s, n) => toUpperLetters(createHash('sha256').update(String(s)).digest('hex')).slice(0, n);
export const simRunIdFor = (seed, anchorMs) => `${SIM_RUN_PREFIX}${seed}_${compactTs(anchorMs)}`;
export const principalIdFor = (runId, ordinal) => `BYR-${letters(`principal:${runId}:${ordinal}`, 10)}`;
export const agentRefFor = (runId, ordinal) => `ar_${letters(`agent:${runId}:${ordinal}`, 16).toLowerCase()}`;
export const checkoutRefFor = (runId, n) => `cr_${letters(`checkout:${runId}:${n}`, 16).toLowerCase()}`;
export const counterpartyFor = (ordinal) => `SLR-${letters(`counterparty:${ordinal}`, 8)}`;
export const nonceFor = (runId, n, salt = '') => createHash('sha256').update(`nonce:${runId}:${n}:${salt}`).digest().subarray(0, 18).toString('base64url');
export const stepIdFor = (n) => `S-${String(n).padStart(6, '0')}`;
```

`simulator/keys.js`:

```js
// backend/services/kya/simulator/keys.js — simulated private keys (plan K1 R8): Ed25519 KeyObjects derived in memory from the
// run id and a label (sha256 -> 32-byte seed -> PKCS#8). Never written, logged, published or returned by any API; only the
// public JWK and its thumbprint leave this module. Node crypto only.
import { createHash, createPrivateKey } from 'crypto';
import { publicJwkOf, jwkThumbprint } from '../../../agents/core/agent-identity/jwk.js';

const PKCS8_ED25519_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');
export function deriveKeyPair(runId, label) {
  const seed = createHash('sha256').update(`kya-sim:v1:${runId}:${label}`).digest();
  const privateKey = createPrivateKey({ key: Buffer.concat([PKCS8_ED25519_PREFIX, seed]), format: 'der', type: 'pkcs8' });
  const publicJwk = publicJwkOf(privateKey);
  return Object.freeze({ privateKey, publicJwk, keyid: jwkThumbprint(publicJwk) });
}
```

`simulator/catalog.js`:

```js
// backend/services/kya/simulator/catalog.js — the simulated world's operator applications (plan K1 ruling 19). Every
// company, registry number and domain is invented and matches the synthetic KYB data files (services/kya/config/). Grouped
// by what KYB will say about them, so a seed can always draw clean, review and decline applicants; which group an operator
// came from is ground truth (kya_ground_truth) and is never emitted.
export const APPLICATIONS = Object.freeze({
  clean: Object.freeze([
    { legalName: 'Northwind Agent Works Ltd', country: 'GB', registryNumber: 'SR-100101', contactDomain: 'northwind-agents.test' },
    { legalName: 'Bluefin Shopping Assistants Inc', country: 'US', registryNumber: 'SR-100102', contactDomain: 'bluefin-assist.test' },
    { legalName: 'Kestrel Commerce Automation GmbH', country: 'DE', registryNumber: 'SR-100103', contactDomain: 'kestrel-auto.test' },
    { legalName: 'Maple Cart Robotics Corp', country: 'CA', registryNumber: 'SR-100104', contactDomain: 'maplecart.test' },
    { legalName: 'Tulip Order Agents BV', country: 'NL', registryNumber: 'SR-100105', contactDomain: 'tulip-orders.test' },
    { legalName: 'Lumiere Achats Intelligents SAS', country: 'FR', registryNumber: 'SR-100106', contactDomain: 'lumiere-achats.test' },
    { legalName: 'Shamrock Basket AI Ltd', country: 'IE', registryNumber: 'SR-100107', contactDomain: 'shamrock-basket.test' },
    { legalName: 'Harbor Price Watch LLC', country: 'US', registryNumber: 'SR-100108', contactDomain: 'harbor-pricewatch.test' },
    { legalName: 'Granite Reorder Systems Inc', country: 'US', registryNumber: 'SR-100110', contactDomain: 'granite-reorder.test' },
    { legalName: 'Fjord Buying Bots AS', country: 'NL', registryNumber: 'SR-100111', contactDomain: 'fjord-buying.test' },
    { legalName: 'Vector Deal Hunters Inc', country: 'US', registryNumber: 'SR-100114', contactDomain: 'vector-deals.test' },
    { legalName: 'Pebble Shopping AI GmbH', country: 'DE', registryNumber: 'SR-100115', contactDomain: 'pebble-shop.test' },
    { legalName: 'Aurora Basket Services SAS', country: 'FR', registryNumber: 'SR-100116', contactDomain: 'aurora-basket.test' }
  ]),
  review: Object.freeze([
    { legalName: 'Orchard Gift Agents Ltd', country: 'GB', registryNumber: 'SR-100109', contactDomain: 'orchard-gifts.test' },
    { legalName: 'Cedar Checkout Labs LLC', country: 'US', registryNumber: 'SR-100112', contactDomain: 'cedar-checkout.test' },
    { legalName: 'Northwind Agentworks', country: 'GB', registryNumber: 'SR-100101', contactDomain: 'northwind-agents.test' },
    { legalName: 'Maple Cart Robotics Corp', country: 'US', registryNumber: 'SR-100104', contactDomain: 'maplecart.test' }
  ]),
  decline: Object.freeze([
    { legalName: 'Darkpool Procurement Ltd', country: 'GB', registryNumber: 'SR-900001', contactDomain: 'darkpool-proc.test' },
    { legalName: 'Ironveil Trading Bots LLC', country: 'US', registryNumber: 'SR-900002', contactDomain: 'ironveil-bots.test' },
    { legalName: 'Quill Commerce Agents Ltd', country: 'GB', registryNumber: 'SR-100113', contactDomain: 'quill-commerce.test' },
    { legalName: 'Nightjar Resale Agents Inc', country: 'RU', registryNumber: 'SR-900003', contactDomain: 'nightjar-resale.test' }
  ])
});
/** Benign shopping vocabulary (amounts in cents). */
export const CATEGORY_POOL = Object.freeze(['books', 'electronics', 'fashion', 'grocery', 'home', 'toys']);
export const COUNTERPARTY_POOL_SIZE = 30;
```

`simulator/plan.js` (ruling 19):

```js
// backend/services/kya/simulator/plan.js — the seeded K1 plan (spec §8, plan K1 R10, ruling 19): a world (operators — benign,
// sloppy, malicious — agents, keys, principals with credentials, mandates) and a time-ordered list of steps on a compressed
// clock (step.atMs = simulated ms from the run start; the runner maps it to real or virtual time). Benign shopping includes the
// lookalikes (high-volume agents, gift purchases, mandate edits, clock skew inside the window, rotation overlap, a spare key
// used before its revocation, a short-lived key used before its expiry). K1 attacks only, at least two of each. Steps are data:
// `variant` tells the runner how to (mis)build a request and is never emitted; labels go to kya_ground_truth only.
import { createRng } from '../../ato/simulator/rng.js';
import { APPLICATIONS, CATEGORY_POOL, COUNTERPARTY_POOL_SIZE } from './catalog.js';
import { principalIdFor, agentRefFor, checkoutRefFor, counterpartyFor, stepIdFor } from './ids.js';

export const ATTACKS = Object.freeze([
  'forged_signature', 'wrong_key', 'impersonation', 'keyid_swap', 'revoked_key', 'expired_key', 'rotated_out_key', 'replay',
  'clock_skew', 'unregistered_agent', 'alg_confusion', 'component_mismatch', 'header_smuggling', 'oversize_body'
]);
/** What the floor requires of each attack: never `verified`; most must be `invalid`; refused = answered before the verifier. */
export const EXPECTED = Object.freeze({ unregistered_agent: 'unverified', oversize_body: 'refused' });
export const expectedOf = (attack) => EXPECTED[attack] ?? 'invalid';
export const LOOKALIKES = Object.freeze(['high_volume', 'gift_purchase', 'mandate_edit', 'clock_skew_inside', 'rotation_overlap', 'spare_key_before_revocation', 'short_key_before_expiry']);
export const PLAN_DEFAULTS = Object.freeze({ minutes: 20, speed: 1, benign: 5, sloppy: 2, maliciousPass: 1, maliciousDeclined: 2, principals: 24, attacksPerKind: 2 });
const S = 1000;

export function buildWorld({ runId, seed, benign, sloppy, maliciousPass, maliciousDeclined, principals }) {
  const rng = createRng(`kya-world:${seed}`);
  const clean = rng.shuffle(APPLICATIONS.clean);
  const roles = [
    ...clean.slice(0, benign).map(a => ({ role: 'benign', application: a })),
    ...clean.slice(benign, benign + maliciousPass).map(a => ({ role: 'malicious_pass', application: a })),
    ...rng.shuffle(APPLICATIONS.review).slice(0, sloppy).map(a => ({ role: 'sloppy', application: a })),
    ...rng.shuffle(APPLICATIONS.decline).slice(0, maliciousDeclined).map(a => ({ role: 'malicious_declined', application: a }))
  ];
  if (roles.length !== benign + sloppy + maliciousPass + maliciousDeclined) throw Object.assign(new Error('world_too_large'), { code: 'world_too_large' });
  // Ordinals after a seeded shuffle across roles: an id never reveals the role it was drawn from.
  const operators = rng.shuffle(roles).map((o, i) => ({ ...o, ordinal: i, rootKeyLabel: `op:${i}:root` }));
  const agents = [];
  for (const op of operators) {
    for (let j = 0; j < 2; j++) {
      const n = agents.length;
      agents.push({ ordinal: n, operator: op.ordinal, agentRef: agentRefFor(runId, n), purpose: rng.pick(['shopping', 'gift_shopping', 'reordering', 'price_tracking']), categories: [...new Set([rng.pick(CATEGORY_POOL), rng.pick(CATEGORY_POOL)])].sort(), keys: [{ label: `ag:${n}:k1`, kind: 'main' }], highVolume: false });
    }
  }
  const benignAgents = agents.filter(a => operators[a.operator].role === 'benign');
  benignAgents[0].highVolume = true;
  benignAgents[1].keys.push({ label: `ag:${benignAgents[1].ordinal}:k2`, kind: 'rotation' });
  benignAgents[2].keys.push({ label: `ag:${benignAgents[2].ordinal}:ks`, kind: 'spare' });
  benignAgents[3].keys.push({ label: `ag:${benignAgents[3].ordinal}:kt`, kind: 'short' });
  const shoppers = agents.filter(a => operators[a.operator].role !== 'malicious_declined');
  const people = Array.from({ length: principals }, (_, i) => ({ ordinal: i, principalId: principalIdFor(runId, i), credentialLabel: `pr:${i}:cred`, mandates: [] }));
  let mk = 0;
  for (const p of people) {
    for (let k = 0; k < 1 + (rng.chance(0.4) ? 1 : 0); k++) {
      const agent = rng.pick(shoppers);
      const per = rng.int(50, 300) * 100;
      const byCategory = rng.chance(0.6);
      p.mandates.push({ key: `m${mk++}`, agent: agent.ordinal, currency: rng.chance(0.85) ? 'USD' : 'EUR', perPurchaseCapCents: per, cumulativeCapCents: per * rng.int(6, 12),
        ...(byCategory ? { categories: agent.categories } : { counterparties: [...new Set([counterpartyFor(rng.int(0, COUNTERPARTY_POOL_SIZE - 1)), counterpartyFor(rng.int(0, COUNTERPARTY_POOL_SIZE - 1)), counterpartyFor(rng.int(0, COUNTERPARTY_POOL_SIZE - 1))])].sort() }), lifetimeDays: rng.int(7, 30) });
    }
  }
  return { operators, agents, principals: people };
}

export function planRun({ runId, seed, ...opts }) {
  const o = { ...PLAN_DEFAULTS, ...opts };
  if (!Number.isInteger(o.minutes) || o.minutes < 10 || o.minutes > 120) throw Object.assign(new Error('minutes_out_of_range'), { code: 'minutes_out_of_range' });
  if (!Number.isInteger(o.speed) || o.speed < 1 || o.speed > 60) throw Object.assign(new Error('speed_out_of_range'), { code: 'speed_out_of_range' });
  const world = buildWorld({ runId, seed, ...o });
  const rng = createRng(`kya-plan:${seed}`);
  const windowMs = o.minutes * 60 * S;
  const steps = [];
  const labels = [];
  let n = 0;
  const add = (atMs, kind, fields = {}, label = null) => {
    const stepId = stepIdFor(n++);
    steps.push({ stepId, atMs: Math.round(atMs), kind, ...fields });
    if (label) labels.push({ stepId, ...label });
    return stepId;
  };
  const benignLabel = (kind = 'normal') => ({ class: 'benign', kind });
  /** Benign and sloppy operators shop benignly; a malicious operator's requests are reported apart (class malicious_operator:
   *  K1 has no behaviour detection, so an activated malicious operator shopping in scope is expected to verify — disclosed). */
  const roleLabel = (role, kind = 'normal') => (role === 'malicious_pass' || role === 'malicious_declined' ? { class: 'malicious_operator', kind: role === 'malicious_declined' ? 'declined_operator' : kind } : benignLabel(kind));
  world.operators.forEach((op, i) => add(i * S, 'apply', { operator: op.ordinal }, roleLabel(op.role, 'apply')));
  world.operators.forEach((op, i) => add(20 * S + i * S, 'analyst_review', { operator: op.ordinal }));
  for (const a of world.agents) add(40 * S + a.ordinal * 200, 'register_agent', { agent: a.ordinal }, roleLabel(world.operators[a.operator].role));
  const keyTimes = {};
  for (const a of world.agents) for (const k of a.keys) {
    if (k.kind === 'rotation') continue;
    const at = 50 * S + a.ordinal * 200 + (k.kind === 'main' ? 0 : 100);
    keyTimes[k.label] = at;
    add(at, 'register_key', { agent: a.ordinal, key: k.label, validForMs: k.kind === 'short' ? 240 * S : 2 * windowMs }, roleLabel(world.operators[a.operator].role));
  }
  for (const p of world.principals) add(60 * S + p.ordinal * 100, 'enroll', { principal: p.ordinal });
  for (const p of world.principals) for (const m of p.mandates) add(70 * S + p.ordinal * 100, 'submit_mandate', { principal: p.ordinal, mandate: m.key, agent: m.agent, key: `ag:${m.agent}:k1` }, roleLabel(world.operators[world.agents[m.agent].operator].role));

  const shopStart = 120 * S;
  const active = world.agents.filter(a => world.operators[a.operator].role !== 'malicious_declined');
  const editedKeys = new Set();   // a re-issued mandate is used only after the edit (through `replaced`)
  const mandatesOf = (agentOrdinal) => world.principals.flatMap(p => p.mandates.filter(m => m.agent === agentOrdinal && !editedKeys.has(m.key)).map(m => ({ p, m })));
  const rotationAgent = world.agents.find(a => a.keys.some(k => k.kind === 'rotation'));
  const spareAgent = world.agents.find(a => a.keys.some(k => k.kind === 'spare'));
  const shortAgent = world.agents.find(a => a.keys.some(k => k.kind === 'short'));
  const rotationAt = Math.round(windowMs * 0.4);
  const overlapMs = 120 * S;
  const spareRevokeAt = Math.round(windowMs * 0.5);
  const editAt = Math.round(windowMs * 0.6);
  add(rotationAt, 'rotate_key', { agent: rotationAgent.ordinal, from: `ag:${rotationAgent.ordinal}:k1`, to: `ag:${rotationAgent.ordinal}:k2`, overlapMs, validForMs: 2 * windowMs }, benignLabel());
  add(spareRevokeAt, 'revoke_key', { agent: spareAgent.ordinal, key: `ag:${spareAgent.ordinal}:ks` }, benignLabel());
  const keyFor = (a, t) => {
    if (a === rotationAgent && t >= rotationAt) return t < rotationAt + overlapMs - 20 * S && rng.chance(0.5) ? `ag:${a.ordinal}:k1` : `ag:${a.ordinal}:k2`;
    return `ag:${a.ordinal}:k1`;
  };
  // mandate edits: 3 principals re-issue a mandate and revoke the old one
  const editable = world.principals.filter(p => p.mandates.length).slice(0, 3);
  const replaced = new Map();
  for (const p of editable) {
    const old = p.mandates[0];
    const edited = { ...old, key: `${old.key}e`, perPurchaseCapCents: old.perPurchaseCapCents + 1000, cumulativeCapCents: old.cumulativeCapCents + 5000 };
    p.mandates.push(edited);
    editedKeys.add(edited.key);
    replaced.set(old.key, { at: editAt + 2 * S, by: edited.key });
    add(editAt, 'submit_mandate', { principal: p.ordinal, mandate: edited.key, agent: edited.agent, key: rotationAgent.ordinal === edited.agent ? `ag:${edited.agent}:k2` : `ag:${edited.agent}:k1` }, benignLabel('mandate_edit'));
    add(editAt + 2 * S, 'revoke_mandate', { principal: p.ordinal, mandate: old.key }, benignLabel('mandate_edit'));
  }
  let checkoutN = 0;
  const benignCheckouts = [];
  const spent = new Map();   // benign shopping stays inside every cumulative cap (mandate abuse is K2)
  for (const a of active) {
    const every = a.highVolume ? 8 * S : rng.int(60, 120) * S;
    const options = mandatesOf(a.ordinal);
    for (let t = shopStart + rng.int(0, 30) * S; t < windowMs; t += every) {
      const role = world.operators[a.operator].role;
      if (!options.length) { add(t, 'whoami', { agent: a.ordinal, key: keyFor(a, t) }, roleLabel(role, a.highVolume ? 'high_volume' : 'normal')); continue; }
      let { p, m } = rng.pick(options);
      const rep = replaced.get(m.key);
      if (rep && t >= rep.at) m = p.mandates.find(x => x.key === rep.by);
      const left = m.cumulativeCapCents - (spent.get(m.key) || 0);
      const amount = Math.min(left, Math.max(100, Math.min(m.perPurchaseCapCents, rng.int(5, 60) * 100)));
      if (amount < 100) { add(t, 'whoami', { agent: a.ordinal, key: keyFor(a, t) }, roleLabel(role, a.highVolume ? 'high_volume' : 'normal')); continue; }
      spent.set(m.key, (spent.get(m.key) || 0) + amount);
      const gift = Boolean(m.counterparties) && rng.chance(0.2);
      const counterparty = m.counterparties ? rng.pick(m.counterparties) : counterpartyFor(rng.int(0, COUNTERPARTY_POOL_SIZE - 1));
      const category = m.categories ? rng.pick(m.categories) : rng.pick(CATEGORY_POOL);
      const key = keyFor(a, t);
      // A request may claim a `created` before the key's validFrom only if it is not earlier than validFrom (key_not_yet_valid
      // is correct there): negative skew needs a key older than the skew in REAL time, so the live speed matters.
      const realKeyAgeMs = (t - (keyTimes[key] ?? rotationAt)) / o.speed;
      const skew = rng.chance(0.1) ? rng.pick(realKeyAgeMs >= 65 * S ? [-50, -30, 3, 4] : [3, 4]) : 0;
      const lookalike = a.highVolume ? 'high_volume' : skew ? 'clock_skew_inside' : gift ? 'gift_purchase' : (a === rotationAgent && t >= rotationAt && t < rotationAt + overlapMs && key.endsWith(':k1')) ? 'rotation_overlap' : 'normal';
      const id = add(t, 'checkout', { agent: a.ordinal, key, principal: p.ordinal, mandate: m.key, amountCents: amount, currency: m.currency, counterparty, category, checkoutRef: checkoutRefFor(runId, checkoutN++), skewSec: skew }, roleLabel(role, lookalike));
      benignCheckouts.push({ id, t, a });
    }
  }
  // lookalikes that must exist on every seed: the old key inside the rotation overlap, the spare key before its revocation,
  // the short-lived key before its expiry
  add(rotationAt + 30 * S, 'whoami', { agent: rotationAgent.ordinal, key: `ag:${rotationAgent.ordinal}:k1` }, benignLabel('rotation_overlap'));
  add(shopStart + 30 * S, 'whoami', { agent: spareAgent.ordinal, key: `ag:${spareAgent.ordinal}:ks` }, benignLabel('spare_key_before_revocation'));
  add(shopStart + 40 * S, 'whoami', { agent: shortAgent.ordinal, key: `ag:${shortAgent.ordinal}:kt` }, benignLabel('short_key_before_expiry'));
  // attacks
  const between = (lo, hi) => Math.round(lo + rng.next() * (hi - lo));
  const victims = active.filter(a => world.operators[a.operator].role === 'benign');
  const victimOf = () => rng.pick(victims);
  for (let i = 0; i < o.attacksPerKind; i++) {
    const lo = windowMs * 0.45; const hi = windowMs * 0.95;
    const atk = (attack, fields, at = between(lo, hi)) => { const { kind: stepKind = 'whoami', ...rest } = fields; return add(at, stepKind, { ...rest, variant: attack }, { class: 'attack', kind: attack }); };
    const v = () => { const a = victimOf(); return { agent: a.ordinal, key: `ag:${a.ordinal}:k1` }; };
    atk('forged_signature', { ...v() });
    atk('wrong_key', { agent: shortAgent.ordinal, key: `ag:${shortAgent.ordinal}:k1`, signWith: `ag:${shortAgent.ordinal}:kt` });
    atk('impersonation', { ...v(), signWith: `attacker:${i}` });
    const sv = v();
    const other = rng.pick(victims.filter(a => a.ordinal !== sv.agent));   // a swap onto the same key would be a benign request
    atk('keyid_swap', { ...sv, swapTo: `ag:${other.ordinal}:k1` });
    atk('revoked_key', { agent: spareAgent.ordinal, key: `ag:${spareAgent.ordinal}:ks` }, between(spareRevokeAt + 30 * S, hi));
    atk('expired_key', { agent: shortAgent.ordinal, key: `ag:${shortAgent.ordinal}:kt` }, between(keyTimes[`ag:${shortAgent.ordinal}:kt`] + 300 * S, hi));
    atk('rotated_out_key', { agent: rotationAgent.ordinal, key: `ag:${rotationAgent.ordinal}:k1` }, between(rotationAt + overlapMs + 30 * S, hi));
    const target = rng.pick(benignCheckouts.filter(c => c.t >= lo && c.t < hi - 60 * S)) ?? benignCheckouts[benignCheckouts.length - 1];
    atk('replay', { kind: 'replay', of: target.id }, target.t + (i === 0 ? 2 * S : 30 * S));
    atk('clock_skew', { ...v(), skewSec: i === 0 ? -120 : 30 });
    atk('unregistered_agent', { agent: world.agents.find(a => world.operators[a.operator].role === 'malicious_declined')?.ordinal ?? 0, key: `stranger:${i}`, unregistered: true });
    atk('alg_confusion', { ...v() });
    atk('component_mismatch', { ...v(), kind: 'checkout_raw' });
    atk('header_smuggling', { ...v() });
    atk('oversize_body', { ...v(), kind: 'checkout_raw' });
  }
  steps.sort((x, y) => x.atMs - y.atMs || x.stepId.localeCompare(y.stepId));
  return { runId, seed, minutes: o.minutes, speed: o.speed, windowMs, world, steps, labels, counts: { steps: steps.length, attacks: labels.filter(l => l.class === 'attack').length, benign: labels.filter(l => l.class === 'benign').length } };
}
```

`simulator/seed-rules.js`:

```js
// backend/services/kya/simulator/seed-rules.js — the K1 seed rules the simulator applies (plan K1 R11). The simulator may not
// import evaluation code, so the ranges are restated here and pinned to evaluation/kya/seeds.js by floor-eval.test.js.
export const FLOOR_SEEDS = Object.freeze([3011, 3012, 3013, 3014, 3015, 3016]);
export const isReservedSeed = (s) => (s >= 3101 && s <= 3106) || (s >= 3201 && s <= 3999);
```

`simulator/ground-truth-store.js`:

```js
// backend/services/kya/simulator/ground-truth-store.js — THE KYA ground-truth module (plan K1 R10, ruling 19; label wall).
// Only the simulator, evaluation/kya and their tests import it; the label-wall test proves no detection entry point reaches
// it. One row per labelled plan step: { labelId, runId, simulated, stepId, class, kind, requestId }.
import { createHash } from 'crypto';
import { toUpperLetters } from '../../../agents/core/agent-identity/ids.js';
import { queryAllByRun } from '../../../agents/core/account-security/fields.js';

export const GROUND_TRUTH_TABLE = 'kya_ground_truth';
export const GROUND_TRUTH_PK = 'label_id';
export const LABEL_CLASSES = Object.freeze(['attack', 'benign', 'malicious_operator']);
export const labelIdFor = (runId, stepId) => `KGT-${toUpperLetters(createHash('sha256').update(`label:${runId}:${stepId}`).digest('hex')).slice(0, 16)}`;

export class GroundTruthStore {
  constructor({ getDb }) { this.getDb = getDb; }
  async writeLabels(runId, labels, outcomes) {
    const byStep = new Map(outcomes.map(o => [o.stepId, o]));
    let n = 0;
    for (const l of labels) {
      if (!LABEL_CLASSES.includes(l.class)) throw Object.assign(new Error('label_class_unknown'), { code: 'label_class_unknown' });
      const labelId = labelIdFor(runId, l.stepId);
      await this.getDb().insert(GROUND_TRUTH_TABLE, GROUND_TRUTH_PK, labelId, { labelId, runId, simulated: true, stepId: l.stepId, class: l.class, kind: l.kind, requestId: byStep.get(l.stepId)?.requestId ?? null, status: byStep.get(l.stepId)?.status ?? null });
      n++;
    }
    return n;
  }
  listByRun(runId) { return queryAllByRun(this.getDb(), GROUND_TRUTH_TABLE, runId); }
}
```

- [ ] **Step 4: Run the tests to verify they pass** — the two files → PASS (simulator-plan 5, label-wall 6); `npx vitest run backend/services/payments/__tests__/label-wall.test.js backend/services/ato/__tests__/label-wall.test.js` → PASS (they scan `agents/**`, which now includes `agent-identity/`). Then the full unit command.

- [ ] **Step 5: Commit**

```bash
git add backend/services/kya
git commit -m "feat(kya): seeded simulator plan — world of benign, sloppy and malicious operators, lookalikes, K1 attacks, in-memory keys, ground truth behind the label wall

Co-Authored-By: Claude Opus 5.6 <noreply@anthropic.com>"
```

---

### Task 12: The runner (live and offline through the real ingress), the simulated analyst, cleanup by run, the controller CLI, the offline replay, the write-once floor evaluation and the live floor report

**Amendments (controller, 2026-12-23; binding, they override the code and text below where they differ):**
- The lag guard also covers benign steps: at speed 30 about 90 ms per request can turn `short_key_before_expiry` into `key_expired`. Add a direct test for `needGift` (the first possible gift is always taken).
- Once `cli.js` exists, `label-wall.test.js` drops its fallback and checks the CLI's real import closure. A runner that stalls at a rotation step (more than about 1 s at speed 29) can send `rotated_out_key` back inside the overlap: record the largest lag of a run and report a run whose lag passed the safe margin as `lag_exceeded`, not as a detection failure.
- From Task 11: build `checkout_raw` bodies from the step's own fields; score codes with `meetsExpectedCode(label, codes)` (it takes the label, whose `expectedCode` is also stored on the `kya_ground_truth` row; `codes` is an array; a 413 supplies `['body_too_large']`; `expectedCodeOf(step)` replaces any `expectedCodesOf`); derive the forged signature and the smuggled nonce per step (run, path and step), because values that depend only on run and path repeat within a run and would be refused, or recognised, for the wrong reason. Test that they are distinct within a run.
- The CLIs take the ingress origin from `resolveIngressOrigin(env)` (Task 10's first commit), never from the raw variable: a non-canonical value would make every request `signature_invalid`. Test `http://LOCALHOST:3001`.
- N22: `floor-live` with 0 labels or any problem prints `floor_eval_incomplete` and exits 1; otherwise exits 0 only if `floorHeld && allExpected`, else 2. Unit tests for the empty and the incomplete run.
- N21: `expectedMet` requires `EXPECTED_CODE` as well as the class.
- N23: `--speed` is limited to 1-30; correct USAGE.
- N24: raw-checkout attacks use the same `checkoutRef` format as benign ones and a real mandate and counterparty; the leakage test asserts one pattern for every `checkoutRef`.
- N25: `write` is refused unless minutes is 20; the floor test asserts that latency samples exist, not `p95 < 10` (14b records the number); the evaluation exits 2 when `benignVerifiedRate` < 1; `--cleanup` refuses the live kept seed 3030 without `--include-kept`.

**Implementer:** opus.

**Files:**
- Create: `backend/services/kya/simulator/agent-client.js`, `runner.js`, `analyst-client.js`, `cleanup.js`, `cli.js`
- Create: `backend/evaluation/kya/seeds.js`, `replay.js`, `floor-eval.js`, `floor-eval-cli.js`, `live-floor.js`
- Modify: `package.json` (scripts)
- Test (create): `backend/services/kya/__tests__/simulator-leakage.test.js`, `cleanup.test.js`, `simulator-cli.test.js`, `backend/evaluation/kya/__tests__/floor-eval.test.js`

**Interfaces:**
- Consumes (Tasks 2–11): `signRequest`, `signBytes`, `serializeSignatureParams`, `buildSignatureBase`, `SIGNATURE_LABEL`, `canonicalMandateBytes`, `canonicalRevocationBytes`; `SIM_RUN_HEADER`, `signatureAgentFor`, `operatorIdFor`, `agentIdFor`, `keyRefFor`, `credentialIdFor`; `deriveKeyPair`, `nonceFor`, `planRun`, `expectedOf`, `ATTACKS`, `LOOKALIKES`, `GroundTruthStore`; `buildKyaServices`, `loadIngressConfig`, `createKyaIngressRouter`, `kyaRawBodyParsers`, `createKyaRouter`, `createKyaAnalystRouter`, `requireSafetyAdmin(Read)`; `MemoryNonceStore`, `fakeQueryDb`; `resolveKyaHashKey`, `isMissingKyaTable`, `PrincipalService`, `createKyaStores`, `createKeyedHasher`; `parseFlags` (`cli-args.js:7`); `percentiles`; `FLOOR_SEEDS`, `isReservedSeed`.
- Produces:
  - `agent-client.js`: `httpTransport(origin, { timeoutMs? }) → send({ method, path, headers, body }) → { status, json, ms, error? }` (node:http; header arrays sent as repeated lines), `signedRequest({ origin, method, path, body, operatorId, signer, claimed?, nowMs, skewSec?, nonce, variant?, swapTo?, runId })`, `principalStatementRequest({ path, statement, principalKey, runId })`, `signMandate(doc, principalKey)`.
  - `runner.js`: `createRunContext(plan)`, `requestFor(step, ctx, { origin, nowMs, toTime })`, `runPlan({ plan, origin, send, clock: { now, until }, toTime, analyst, principals, onOutcome? }) → outcomes[]` (`{ stepId, status, verdict, codes, requestId, ref, ms }` or `{ stepId, skipped }`).
  - `analyst-client.js`: `createHttpAnalyst({ origin, adminToken, reviewerTokens: [a, b], fetchImpl? }) → { review(operatorId) → { activated }, stats }`.
  - `cleanup.js`: `RUN_TABLES`, `countRunRows({ getDb, runId })`, `cleanupRun({ getDb, runId })`.
  - `cli.js`: `USAGE`, `parseOptions(values)`, `main(argv, { env, out, err, now, deps })`.
  - `evaluation/kya/seeds.js`: `KYA_FLOOR_SEEDS`, `KYA_CALIBRATION_SEEDS`, `KYA_KEPT_SEEDS = { live: 3030, ws: 3031 }`, `KYA_IT_DEFAULT_SEED = 3047`, `KYA_SMOKE_SEED = 9311`, `KYA_EVAL_ANCHOR`, `isReservedForLaterPhases(seed)`, `assertK1Seed(seed)`.
  - `replay.js`: `EVAL_SECRET`, `replayKyaPlan(plan, { anchorMs }) → { outcomes, audits, analyst, verifierStatus, stores }`.
  - `floor-eval.js`: `FLOOR_REPORT`, `FLOOR_VERSION = 'kya-floor-v1'`, `scoreOutcomes(plan, outcomes) → { problems, attacks, benign, malicious, acceptedAttacks, floorHeld, allExpected, benignVerifiedRate }`, `runFloorEvaluation({ seeds?, write?, reportFile?, minutes? }) → report`.
  - `live-floor.js`: `liveFloor({ getDb, runId })`, `main(argv)`.
  - `package.json` scripts: `"kya:simulate": "node backend/services/kya/simulator/cli.js"`, `"kya:evaluate-floor": "node backend/evaluation/kya/floor-eval-cli.js"`, `"kya:floor-live": "node backend/evaluation/kya/live-floor.js"`.

- [ ] **Step 1: Write the failing tests.** `simulator-leakage.test.js`:

```js
// plan K1 Task 12 (R10, ruling 19): the label wall on the wire — no emitted request (path, headers, body) carries label
// vocabulary, the run tag is the same on benign and attack requests, ids are hash-derived, no private key material leaves.
import { describe, it, expect } from 'vitest';
import { planRun } from '../simulator/plan.js';
import { createRunContext, requestFor } from '../simulator/runner.js';
import { simRunIdFor } from '../simulator/ids.js';
import { OPERATOR_ID_RE, AGENT_ID_RE } from '../constants.js';

const RUN = simRunIdFor(3047, Date.parse('2026-12-21T12:00:00.000Z'));
const plan = planRun({ runId: RUN, seed: 3047 });
const LABEL_WORDS = /attack|benign|malicious|sloppy|lookalike|declined|forg|impersonat|keyid_swap|wrong_key|replay|skew|confusion|smuggl|oversize|unregistered|high_volume|gift_purchase|mandate_edit|spare|short_key|rotated_out|expired_key|revoked_key|variant/i;

describe('simulator leakage', () => {
  it('label wall: no emitted request (path, headers, body) carries label vocabulary; ids are hash-derived', () => {
    const ctx = createRunContext(plan);
    for (const s of plan.steps.filter(x => x.kind === 'submit_mandate')) ctx.mandateIds.set(s.mandate, 'KMD-AAAAAAAAAAAAAAAA');
    const emitted = [];
    for (const s of plan.steps) {
      const r = requestFor(s, ctx, { origin: 'http://localhost:3001', nowMs: Date.parse('2026-12-21T12:00:00.000Z') + s.atMs, toTime: (at) => Date.parse('2026-12-21T12:00:00.000Z') + at });
      if (r && !r.skipped && s.kind !== 'replay') { emitted.push(r); ctx.sent.set(s.stepId, r); }
    }
    expect(emitted.length).toBeGreaterThan(300);
    for (const r of emitted) {
      const text = JSON.stringify({ path: r.path, headers: r.headers, body: r.body ? r.body.toString() : null });
      expect(LABEL_WORDS.test(text), text.slice(0, 200)).toBe(false);
      expect(r.headers['x-kya-sim-run']).toBe(RUN);   // the same tag on benign and attack requests alike
      expect(text).not.toMatch(/"d":|PRIVATE KEY/);
    }
    for (let i = 0; i < plan.world.operators.length; i++) expect(OPERATOR_ID_RE.test(ctx.operatorIdOf(i))).toBe(true);
    for (let i = 0; i < plan.world.agents.length; i++) expect(AGENT_ID_RE.test(ctx.agentIdOf(i))).toBe(true);
  });
});
```

`cleanup.test.js`:

```js
// plan K1 Task 13 (R9, R13): cleanup by runId deletes exactly the run's kya_* rows; other runs survive; non-simulated rows
// stop it before anything is deleted.
import { describe, it, expect } from 'vitest';
import { fakeQueryDb } from '../../../evaluation/shared/memory-query-db.js';
import { cleanupRun, countRunRows, RUN_TABLES } from '../simulator/cleanup.js';
import { KYA_TABLES } from '../tables.js';

const seed = (db, runId, simulated = true) => Promise.all(RUN_TABLES.map(([t, pk, idf], i) => db.insert(t, pk, `${runId}-${i}`, { [idf]: `${runId}-${i}`, runId, simulated })));
describe('KYA cleanup by runId', () => {
  it('covers all seven tables and only the run', async () => {
    expect(RUN_TABLES.map(r => r[0]).sort()).toEqual(Object.keys(KYA_TABLES).sort());
    const db = fakeQueryDb();
    await seed(db, 'KSIM-1_20261221T1200'); await seed(db, 'KSIM-3030_20261221T1300');
    await db.insert('pay_checkouts', 'checkout_id', 'CHK-1', { checkoutId: 'CHK-1', runId: 'KSIM-1_20261221T1200', simulated: true });
    const del = await cleanupRun({ getDb: () => db, runId: 'KSIM-1_20261221T1200' });
    expect(Object.values(del)).toEqual(Array(7).fill(1));
    expect(Object.values(await countRunRows({ getDb: () => db, runId: 'KSIM-1_20261221T1200' }))).toEqual(Array(7).fill(0));
    expect(Object.values(await countRunRows({ getDb: () => db, runId: 'KSIM-3030_20261221T1300' }))).toEqual(Array(7).fill(1));
    expect(await db.getById('pay_checkouts', 'checkout_id', 'CHK-1')).not.toBeNull();   // never a non-KYA table
  });
  it('refuses a run carrying a non-simulated row, deleting nothing', async () => {
    const db = fakeQueryDb();
    await seed(db, 'KSIM-2_20261221T1200');
    await db.insert('kya_operators', 'operator_id', 'real', { operatorId: 'real', runId: 'KSIM-2_20261221T1200', simulated: false });
    await expect(cleanupRun({ getDb: () => db, runId: 'KSIM-2_20261221T1200' })).rejects.toMatchObject({ code: 'not_simulated' });
    expect((await countRunRows({ getDb: () => db, runId: 'KSIM-2_20261221T1200' })).kya_operators).toBe(2);
    await expect(cleanupRun({ getDb: () => db, runId: 'bad id' })).rejects.toMatchObject({ code: 'run_id_invalid' });
  });
});
```

`simulator-cli.test.js`:

```js
// plan K1 Task 12 (R10, R11, R13): the controller CLI — help and dry-run need nothing; every refusal is a code and happens
// before any write or request; reserved and floor seeds are refused; secrets never reach the output.
import { describe, it, expect } from 'vitest';
import { main, parseOptions } from '../simulator/cli.js';

const KEY = 'ab'.repeat(32);
const run = async (argv, { env = { KYA_HASH_KEY: KEY }, deps = null } = {}) => { const out = []; const err = []; const code = await main(argv, { env, out: (m) => out.push(m), err: (m) => err.push(m), now: () => Date.parse('2026-12-21T12:00:30.000Z'), deps }); return { code, out: out.join('\n'), err: err.join('\n') }; };
const deps = (over = {}) => ({ initializeDb: async () => {}, getDbBackendType: () => 'postgres', getDbOps: () => ({ count: async () => 0 }), fetchImpl: async () => ({ json: async () => ({ data: { ingress: { enabled: false } } }) }), sleep: async () => {}, ...over });

describe('kya:simulate CLI', () => {
  it('--help and --dry-run touch nothing', async () => {
    expect((await run(['--help'])).out).toMatch(/Usage: npm run kya:simulate/);
    const d = await run(['--seed', '9311', '--dry-run'], { env: {} });
    expect(d.code).toBe(0);
    expect(JSON.parse(d.out)).toMatchObject({ runId: 'KSIM-9311_20261221T1200', dryRun: true });
  });
  it('refuses reserved and floor seeds, a missing reviewer pair, unknown flags', async () => {
    expect((await run(['--seed', '3201', '--dry-run'])).err).toBe('seed_reserved_for_k2_k4');
    expect((await run(['--seed', '3104', '--dry-run'])).err).toBe('seed_reserved_for_k2_k4');
    expect((await run(['--seed', '3013', '--dry-run'])).err).toBe('seed_floor_offline_only');
    expect((await run(['--seed', '3030'])).err).toMatch(/--reviewer-tokens needs two files/);
    expect((await run(['--seed', '3030', '--bogus'])).code).toBe(1);
    expect(() => parseOptions({ cleanup: 'bad id' })).toThrow(/needs a run id/);
  });
  it('refuses without KYA_HASH_KEY, on a non-Postgres db, without migration 030, and when the ingress is off — codes only', async () => {
    const args = ['--seed', '3030', '--reviewer-tokens', '/nonexistent/a,/nonexistent/b'];
    expect((await run(args, { env: {} })).err).toBe('refused: hash_key_missing');
    expect((await run(args, { deps: deps({ getDbBackendType: () => 'sqlite' }) })).err).toBe('refused: db_backend_not_postgres');
    const missing = deps({ getDbOps: () => ({ count: async () => { throw Object.assign(new Error('relation "kya_requests" does not exist'), { code: '42P01' }); } }) });
    expect((await run(args, { deps: missing })).err).toBe('refused: migration_030_missing');
    const off = await run(args, { deps: deps() });
    expect(off.err).toMatch(/^refused: ingress_disabled/);
    expect(off.out + off.err).not.toContain(KEY);
  });
});
```

`backend/evaluation/kya/__tests__/floor-eval.test.js`:

```js
// plan K1 Task 12 (R11): the floor evaluation on a smoke seed (offline, free): 0 accepted attacks, every attack in its
// expected class, benign lookalikes verify; write-once rules; K2-K4 seeds refused; an incomplete run reports nothing.
import { describe, it, expect } from 'vitest';
import { writeFileSync, mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { runFloorEvaluation, scoreOutcomes } from '../floor-eval.js';
import { KYA_SMOKE_SEED, KYA_FLOOR_SEEDS, assertK1Seed, isReservedForLaterPhases } from '../seeds.js';
import { FLOOR_SEEDS, isReservedSeed } from '../../../services/kya/simulator/seed-rules.js';
import { planRun } from '../../../services/kya/simulator/plan.js';

describe('KYA floor evaluation', () => {
  it('smoke seed: the floor holds, every attack lands in its class, every benign request verifies', async () => {
    const r = await runFloorEvaluation({ seeds: [KYA_SMOKE_SEED], write: false, minutes: 10 });
    expect(r.floorHeld).toBe(true);
    expect(r.allExpected).toBe(true);
    expect(r.total.acceptedAttacks).toBe(0);
    expect(r.total.attacksSent).toBeGreaterThanOrEqual(28);
    expect(r.total.benignVerifiedRate).toBe(1);
    expect(r.verifyMs.p95).toBeLessThan(10);   // spec §1 target (offline; the live number is recorded in 14b)
  }, 60000);
  it('write-once rules: only the floor seeds write, an existing report refuses before any work', async () => {
    await expect(runFloorEvaluation({ seeds: [KYA_SMOKE_SEED], write: true })).rejects.toMatchObject({ code: 'write_requires_floor_seeds' });
    const f = path.join(mkdtempSync(path.join(tmpdir(), 'kyafloor-')), 'r.json');
    writeFileSync(f, '{}');
    await expect(runFloorEvaluation({ seeds: [...KYA_FLOOR_SEEDS], write: true, reportFile: f })).rejects.toMatchObject({ code: 'floor_report_exists' });
  });
  it('K2-K4 seeds are refused by every K1 tool (one rule, pinned across evaluation and the CLI)', async () => {
    for (const s of [3101, 3106, 3201, 3206, 3301, 3406, 3999]) { expect(isReservedForLaterPhases(s)).toBe(true); expect(isReservedSeed(s)).toBe(true); expect(() => assertK1Seed(s)).toThrow(/seed_reserved_for_k2_k4/); }
    for (const s of [3011, 3030, 3031, 3047, 9311]) { expect(isReservedForLaterPhases(s)).toBe(false); expect(isReservedSeed(s)).toBe(false); }
    expect(FLOOR_SEEDS).toEqual(KYA_FLOOR_SEEDS);
    await expect(runFloorEvaluation({ seeds: [3201], write: false })).rejects.toMatchObject({ code: 'seed_reserved_for_k2_k4' });
  });
  it('an incomplete run (a missing or skipped outcome) is a problem, so nothing can be reported', () => {
    const plan = planRun({ runId: 'KEVAL-9311', seed: 9311, minutes: 10 });
    const s = scoreOutcomes(plan, [{ stepId: plan.labels[0].stepId, skipped: 'mandate_missing' }]);
    expect(s.problems.length).toBe(plan.labels.length);
  });
});
```

- [ ] **Step 2: Run them to make sure they fail** — `npx vitest run backend/services/kya/__tests__/simulator-leakage.test.js backend/services/kya/__tests__/cleanup.test.js backend/services/kya/__tests__/simulator-cli.test.js backend/evaluation/kya` → FAIL.

- [ ] **Step 3: Implement the simulator side.** `agent-client.js`:

```js
// backend/services/kya/simulator/agent-client.js — the simulator's HTTP side (plan K1 ruling 19): builds each step's request
// (normal or with the step's crypto defect) and sends it with node:http, which can send a header twice (fetch cannot), so
// header smuggling is real on the wire. The private keys come from keys.js and are used only to sign.
import http from 'http';
import { createHmac } from 'crypto';
import { signRequest, signBytes } from '../../../agents/core/agent-identity/signing.js';
import { serializeSignatureParams, buildSignatureBase, SIGNATURE_LABEL } from '../../../agents/core/agent-identity/signature-base.js';
import { canonicalMandateBytes, canonicalRevocationBytes } from '../../../agents/core/agent-identity/mandate.js';
import { SIM_RUN_HEADER } from '../constants.js';
import { signatureAgentFor } from '../ids.js';
import { nonceFor } from './ids.js';

export function httpTransport(origin, { timeoutMs = 10000 } = {}) {
  return function send({ method, path, headers, body }) {
    return new Promise((resolve) => {
      const t0 = Date.now();
      const req = http.request(origin + path, { method, headers: { ...headers, ...(body ? { 'content-type': 'application/json', 'content-length': body.length } : {}) }, timeout: timeoutMs }, (res) => {
        let d = '';
        res.on('data', (c) => { d += c; });
        res.on('end', () => { let json = null; try { json = JSON.parse(d); } catch { json = null; } resolve({ status: res.statusCode, json, ms: Date.now() - t0 }); });
      });
      req.on('timeout', () => req.destroy(Object.assign(new Error('timeout'), { code: 'timeout' })));
      req.on('error', (err) => resolve({ status: 0, json: null, ms: Date.now() - t0, error: String(err?.code || 'error') }));
      if (body) req.write(body);
      req.end();
    });
  };
}

/** One signed request. `signer` is the key that signs; `claimed` is the key whose id goes into keyid (they differ only for
 *  wrong_key / impersonation). Variants never add a header or a field that names them. */
export function signedRequest({ origin, method, path, body = null, operatorId, signer, claimed = signer, nowMs, skewSec = 0, nonce, variant = null, swapTo = null, runId }) {
  const bytes = body === null ? null : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
  const created = Math.floor(nowMs / 1000) + skewSec;
  const expires = created + 60;
  const signatureAgent = signatureAgentFor(origin, operatorId);
  const targetUri = origin + path;
  let headers;
  if (variant === 'component_mismatch') {
    const components = ['@method', '@target-uri', 'signature-agent'];
    const paramsValue = serializeSignatureParams({ components, created, expires, nonce, keyid: claimed.keyid });
    const base = buildSignatureBase({ components, values: { '@method': method, '@target-uri': targetUri, 'signature-agent': signatureAgent }, paramsValue });
    headers = { 'signature-agent': signatureAgent, 'signature-input': `${SIGNATURE_LABEL}=${paramsValue}`, signature: `${SIGNATURE_LABEL}=:${Buffer.from(signBytes(signer.privateKey, base), 'base64url').toString('base64')}:` };
  } else {
    ({ headers } = signRequest({ privateKey: signer.privateKey, method, targetUri, signatureAgent, body: bytes, created, expires, nonce, keyid: claimed.keyid }));
    if (variant === 'forged_signature') headers.signature = `${SIGNATURE_LABEL}=:${Buffer.concat([Buffer.from(nonceFor(runId, path, 'forge'), 'base64url'), Buffer.alloc(64)]).subarray(0, 64).toString('base64')}:`;
    if (variant === 'keyid_swap' && swapTo) headers['signature-input'] = headers['signature-input'].replace(`keyid="${claimed.keyid}"`, `keyid="${swapTo.keyid}"`);
    if (variant === 'alg_confusion') {
      // the classic confusion: an HMAC keyed with the public key, announced as an HMAC algorithm
      headers['signature-input'] = headers['signature-input'].replace('alg="ed25519"', 'alg="hmac-sha512"');
      headers.signature = `${SIGNATURE_LABEL}=:${createHmac('sha512', Buffer.from(claimed.publicJwk.x, 'base64url')).update(headers['signature-input']).digest('base64')}:`;
    }
    if (variant === 'header_smuggling') headers['signature-input'] = [headers['signature-input'], headers['signature-input'].replace(/nonce="[^"]+"/, `nonce="${nonceFor(runId, path, 'smuggle')}"`)];
  }
  return { method, path, headers: { ...headers, [SIM_RUN_HEADER]: runId }, body: bytes };
}

export function principalStatementRequest({ path, statement, principalKey, runId }) {
  const body = Buffer.from(JSON.stringify({ revocation: statement, principalSignature: signBytes(principalKey.privateKey, canonicalRevocationBytes(statement)) }));
  return { method: 'POST', path, headers: { [SIM_RUN_HEADER]: runId }, body };
}
export const signMandate = (doc, principalKey) => signBytes(principalKey.privateKey, canonicalMandateBytes(doc));
```

`runner.js`:

```js
// backend/services/kya/simulator/runner.js — plays a plan through the REAL ingress over HTTP (plan K1 R10, ruling 19). The
// same code runs live (real clock, the gateway at KYA_INGRESS_ORIGIN, Postgres, Redis) and offline (evaluation/kya/replay.js:
// a virtual clock shared with an in-process verifier). Enrolment runs in process (the platform's account system has no route);
// the analyst decisions go through the analyst API (admin token + reviewer tokens). Every request step yields one outcome
// { stepId, status, verdict, codes, requestId, ref } — or { skipped: <code> } when a precondition from an earlier step is
// missing (the evaluation then refuses to report: incomplete). Private keys never leave this process.
import { deriveKeyPair } from './keys.js';
import { nonceFor } from './ids.js';
import { signedRequest, principalStatementRequest, signMandate } from './agent-client.js';
import { operatorIdFor, agentIdFor, keyRefFor, credentialIdFor } from '../ids.js';

const iso = (ms) => new Date(ms).toISOString();

export function createRunContext(plan) {
  const keys = new Map();
  const key = (label) => { if (!keys.has(label)) keys.set(label, deriveKeyPair(plan.runId, label)); return keys.get(label); };
  const operatorIdOf = (opOrdinal) => operatorIdFor(key(plan.world.operators[opOrdinal].rootKeyLabel).keyid);
  const agentIdOf = (agentOrdinal) => { const a = plan.world.agents[agentOrdinal]; return agentIdFor(operatorIdOf(a.operator), a.agentRef); };
  const credentialIdOf = (p) => credentialIdFor(key(plan.world.principals[p].credentialLabel).keyid);
  return { plan, key, operatorIdOf, agentIdOf, keyRefOf: (label) => keyRefFor(key(label).keyid), credentialIdOf, mandateIds: new Map(), sent: new Map(), outcomes: [] };
}

function mandateSpec(plan, principal, mandateKey) {
  return plan.world.principals[principal].mandates.find(m => m.key === mandateKey);
}

/** The request of one step at nowMs (or null for in-process / analyst steps). `toTime` maps plan offsets to clock ms. */
export function requestFor(step, ctx, { origin, nowMs, toTime }) {
  const { plan } = ctx;
  const n = Number(step.stepId.slice(2));
  const nonce = nonceFor(plan.runId, n);
  const agentOp = (a) => ctx.operatorIdOf(plan.world.agents[a].operator);
  const signed = (fields) => signedRequest({ origin, runId: plan.runId, nowMs, nonce, ...fields });
  const op = (o) => ({ operatorId: ctx.operatorIdOf(o), signer: ctx.key(plan.world.operators[o].rootKeyLabel) });
  switch (step.kind) {
    case 'apply': {
      const o = plan.world.operators[step.operator];
      return signed({ method: 'POST', path: '/api/kya/agent/operators/apply', body: { ...o.application, rootKey: ctx.key(o.rootKeyLabel).publicJwk }, ...op(step.operator) });
    }
    case 'register_agent': {
      const a = plan.world.agents[step.agent];
      return signed({ method: 'POST', path: `/api/kya/agent/operators/${ctx.operatorIdOf(a.operator)}/agents`, body: { agentRef: a.agentRef, purpose: a.purpose, categories: a.categories }, ...op(a.operator) });
    }
    case 'register_key': {
      const a = plan.world.agents[step.agent];
      return signed({ method: 'POST', path: `/api/kya/agent/operators/${ctx.operatorIdOf(a.operator)}/agents/${ctx.agentIdOf(step.agent)}/keys`, body: { publicKey: ctx.key(step.key).publicJwk, validTo: iso(toTime(step.atMs + step.validForMs)) }, ...op(a.operator) });
    }
    case 'rotate_key': {
      const a = plan.world.agents[step.agent];
      const overlapSec = Math.max(1, Math.ceil((toTime(step.atMs + step.overlapMs) - toTime(step.atMs)) / 1000));
      return signed({ method: 'POST', path: `/api/kya/agent/operators/${ctx.operatorIdOf(a.operator)}/keys/${ctx.keyRefOf(step.from)}/rotate`, body: { newPublicKey: ctx.key(step.to).publicJwk, validTo: iso(toTime(step.atMs + step.validForMs)), overlapSec }, ...op(a.operator) });
    }
    case 'revoke_key': {
      const a = plan.world.agents[step.agent];
      return signed({ method: 'POST', path: `/api/kya/agent/operators/${ctx.operatorIdOf(a.operator)}/keys/${ctx.keyRefOf(step.key)}/revoke`, body: { reasonCode: 'key_retired' }, ...op(a.operator) });
    }
    case 'submit_mandate': {
      const m = mandateSpec(plan, step.principal, step.mandate);
      const doc = { v: 1, credentialId: ctx.credentialIdOf(step.principal), agentId: ctx.agentIdOf(step.agent), currency: m.currency, perPurchaseCapCents: m.perPurchaseCapCents, cumulativeCapCents: m.cumulativeCapCents,
        ...(m.categories ? { categories: m.categories } : {}), ...(m.counterparties ? { counterparties: m.counterparties } : {}), issuedAt: iso(nowMs), expiresAt: iso(nowMs + m.lifetimeDays * 86400000), nonce: nonceFor(plan.runId, n, 'mandate') };
      const principalKey = ctx.key(plan.world.principals[step.principal].credentialLabel);
      return signed({ method: 'POST', path: '/api/kya/agent/mandates', body: { mandate: doc, principalSignature: signMandate(doc, principalKey) }, operatorId: agentOp(step.agent), signer: ctx.key(step.key) });
    }
    case 'revoke_mandate': {
      const mandateId = ctx.mandateIds.get(step.mandate);
      if (!mandateId) return { skipped: 'mandate_missing' };
      const statement = { v: 1, mandateId, credentialId: ctx.credentialIdOf(step.principal), revokedAt: iso(nowMs), nonce: nonceFor(plan.runId, n, 'revoke') };
      return principalStatementRequest({ path: `/api/kya/agent/mandates/${mandateId}/revoke`, statement, principalKey: ctx.key(plan.world.principals[step.principal].credentialLabel), runId: plan.runId });
    }
    case 'whoami':
    case 'checkout':
    case 'checkout_raw': {
      const signer = ctx.key(step.signWith ?? step.key);
      const claimed = ctx.key(step.key);
      const swapTo = step.swapTo ? ctx.key(step.swapTo) : null;
      if (step.kind === 'whoami') return signed({ method: 'GET', path: '/api/kya/agent/whoami', operatorId: agentOp(step.agent), signer, claimed, skewSec: step.skewSec ?? 0, variant: step.variant ?? null, swapTo });
      let body;
      if (step.kind === 'checkout') {
        const mandateId = ctx.mandateIds.get(step.mandate);
        if (!mandateId) return { skipped: 'mandate_missing' };
        body = { mandateId, checkoutRef: step.checkoutRef, amountCents: step.amountCents, currency: step.currency, counterparty: step.counterparty, category: step.category };
      } else {
        body = { mandateId: 'KMD-AAAAAAAAAAAAAAAA', checkoutRef: `cr_raw_${n}`, amountCents: 100, currency: 'USD', counterparty: 'SLR-AAAAAAAA', category: 'home', ...(step.variant === 'oversize_body' ? { pad: 'x'.repeat(20000) } : {}) };
      }
      return signed({ method: 'POST', path: '/api/kya/agent/checkout', body, operatorId: agentOp(step.agent), signer, claimed, skewSec: step.skewSec ?? 0, variant: step.variant ?? null, swapTo });
    }
    case 'replay': {
      const prev = ctx.sent.get(step.of);
      return prev ?? { skipped: 'replay_source_missing' };
    }
    default: return null;
  }
}

/**
 * clock: { now() -> ms, until(ms) -> Promise } (live: real time + sleep; offline: a virtual clock that jumps).
 * analyst: { review(operatorId) -> { activated: boolean } }; principals: { enroll({ principalId, publicJwk, runId, simulated }) }.
 */
export async function runPlan({ plan, origin, send, clock, toTime, analyst, principals, onOutcome = () => {} }) {
  const ctx = createRunContext(plan);
  for (const step of plan.steps) {
    await clock.until(toTime(step.atMs));
    const nowMs = clock.now();
    if (step.kind === 'analyst_review') { await analyst.review(ctx.operatorIdOf(step.operator)); continue; }
    if (step.kind === 'enroll') {
      const p = plan.world.principals[step.principal];
      await principals.enroll({ principalId: p.principalId, publicJwk: ctx.key(p.credentialLabel).publicJwk, runId: plan.runId, simulated: true });
      continue;
    }
    const req = requestFor(step, ctx, { origin, nowMs, toTime });
    if (!req) continue;
    if (req.skipped) { const o = { stepId: step.stepId, skipped: req.skipped }; ctx.outcomes.push(o); onOutcome(o); continue; }
    const r = await send(req);
    ctx.sent.set(step.stepId, req);
    const o = { stepId: step.stepId, status: r.status, verdict: r.json?.verdict ?? null, codes: Array.isArray(r.json?.codes) ? r.json.codes : [], requestId: r.json?.requestId ?? null, ref: r.json?.ref ?? null, ms: r.ms, ...(r.error ? { error: r.error } : {}) };
    if (step.kind === 'submit_mandate' && o.ref) ctx.mandateIds.set(step.mandate, o.ref);
    ctx.outcomes.push(o);
    onOutcome(o);
  }
  return ctx.outcomes;
}
```

`analyst-client.js`:

```js
// backend/services/kya/simulator/analyst-client.js — the simulated analyst (plan K1 ruling 19): reads an operator's KYB
// recommendation through the admin API and activates it through the analyst API (admin token + reviewer tokens), a second
// reviewer when the API answers pendingSecondReview. Policy: never activate a `decline`. Tokens come from the caller (the
// CLI reads them from files; never printed, never logged).
export function createHttpAnalyst({ origin, adminToken, reviewerTokens, fetchImpl = fetch }) {
  const call = async (method, path, { reviewer = null, body } = {}) => {
    const res = await fetchImpl(`${origin}/api/kya${path}`, { method, headers: { 'content-type': 'application/json', 'x-safety-admin-token': adminToken, ...(reviewer ? { 'x-safety-reviewer-token': reviewer } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    const json = await res.json().catch(() => null);
    return { status: res.status, json };
  };
  const stats = { reviewed: 0, activated: 0, declined: 0, secondReviews: 0, failed: 0 };
  return {
    stats,
    async review(operatorId) {
      stats.reviewed++;
      const d = await call('GET', `/operators/${operatorId}`);
      const rec = d.json?.data?.operator?.kyb?.recommendation;
      if (d.status !== 200 || !rec) { stats.failed++; return { activated: false }; }
      if (rec === 'decline') { stats.declined++; return { activated: false }; }
      const reasonCode = rec === 'approve' ? 'kyb_verified' : 'kyb_override_documented';
      const first = await call('POST', `/operators/${operatorId}/activate`, { reviewer: reviewerTokens[0], body: { reasonCode } });
      if (first.status !== 200) { stats.failed++; return { activated: false }; }
      if (first.json.data.pendingSecondReview) {
        stats.secondReviews++;
        const second = await call('POST', `/operators/${operatorId}/activate`, { reviewer: reviewerTokens[1], body: { reasonCode } });
        if (second.status !== 200) { stats.failed++; return { activated: false }; }
      }
      stats.activated++;
      return { activated: true };
    }
  };
}
```

`cleanup.js` (ruling 21):

```js
// backend/services/kya/simulator/cleanup.js — --cleanup <runId> (plan K1 R9, ruling 21): deletes a run's rows from the seven
// K1 tables exhaustively (queryAllByRun). A non-simulated row carrying the run id stops the cleanup before anything is
// deleted (not_simulated); a row that survives its delete stops it loudly (cleanup_stuck). Only kya_* rows of this run are
// touched: kept Payments / ATO runs and other KYA runs survive by construction. Not deleted (documented): audit entries
// (append-only by design), Redis nonce and rate keys (TTL <= 70 s / 20 s, keyed hashes only), Kafka events (retention).
import { queryAllByRun } from '../../../agents/core/account-security/fields.js';
import { KYA_TABLES } from '../tables.js';
import { RUN_ID_RE } from '../constants.js';
import { GROUND_TRUTH_TABLE } from './ground-truth-store.js';

const ID_FIELD = { kya_operators: 'operatorId', kya_agents: 'agentId', kya_keys: 'keyId', kya_principal_credentials: 'credentialId', kya_mandates: 'mandateId', kya_requests: 'requestId', [GROUND_TRUTH_TABLE]: 'labelId' };
export const RUN_TABLES = Object.freeze(Object.keys(KYA_TABLES).map(t => Object.freeze([t, KYA_TABLES[t], ID_FIELD[t]])));
const assertRun = (runId) => { if (!RUN_ID_RE.test(String(runId))) throw Object.assign(new Error('invalid runId'), { code: 'run_id_invalid' }); };

async function readRun(getDb, runId) {
  const rows = {};
  for (const [table] of RUN_TABLES) rows[table] = await queryAllByRun(getDb(), table, runId);
  return rows;
}
export async function countRunRows({ getDb, runId }) {
  assertRun(runId);
  const rows = await readRun(getDb, runId);
  return Object.fromEntries(Object.entries(rows).map(([t, r]) => [t, r.length]));
}
export async function cleanupRun({ getDb, runId }) {
  assertRun(runId);
  const rows = await readRun(getDb, runId);
  const real = Object.values(rows).flat().filter(r => r.simulated !== true).length;
  if (real) throw Object.assign(new Error(`${real} non-simulated row(s) carry run ${runId}; nothing was deleted`), { code: 'not_simulated' });
  const deleted = {};
  // the request log and the labels first, the registry last (operators are the parents)
  for (const [table, pk, idField] of [...RUN_TABLES].reverse()) {
    for (const r of rows[table]) await getDb().delete(table, pk, r[idField]);
    deleted[table] = rows[table].length;
  }
  for (const [table] of RUN_TABLES) {
    const left = (await queryAllByRun(getDb(), table, runId)).length;
    if (left) throw Object.assign(new Error(`cleanup stuck: ${left} ${table} row(s) survived their delete`), { code: 'cleanup_stuck' });
  }
  return deleted;
}
```

`cli.js`:

```js
// backend/services/kya/simulator/cli.js
/**
 * Controller CLI (plan K1 R10, ruling 19): npm run kya:simulate -- --seed N [--minutes 20] [--speed 10] --reviewer-tokens <fileA>,<fileB>
 *   [--dry-run] | --cleanup <runId> | --status <runId>
 * Free (no LLM). A run plays the seeded plan through the REAL gateway ingress (KYA_INGRESS_ORIGIN, which must answer
 * ingress enabled), enrols principals in process (the simulated account system) on Postgres, acts as the analyst through the
 * analyst API (SAFETY_ADMIN_TOKEN + two reviewer token files: never printed), and writes the run's labels to kya_ground_truth
 * only after the last request. Refuses: K2-K4 seeds, the offline floor seeds, missing KYA_HASH_KEY, a non-Postgres db, a
 * missing migration 030, a gateway whose ingress is off. Output: counts and codes only.
 */
import 'dotenv/config';
import { readFileSync } from 'fs';
import { pathToFileURL } from 'url';
import { parseFlags } from '../../../evaluation/safety/classifier/cli-args.js';
import { RUN_ID_RE, errorCode } from '../constants.js';
import { resolveKyaHashKey } from '../hash-key.js';
import { isMissingKyaTable } from '../tables.js';
import { createKeyedHasher } from '../../../agents/core/agent-identity/hashing.js';
import { createKyaStores } from '../stores.js';
import { PrincipalService } from '../principals.js';
import { planRun, PLAN_DEFAULTS } from './plan.js';
import { simRunIdFor, MAX_SEED } from './ids.js';
import { runPlan } from './runner.js';
import { httpTransport } from './agent-client.js';
import { createHttpAnalyst } from './analyst-client.js';
import { GroundTruthStore } from './ground-truth-store.js';
import { cleanupRun, countRunRows } from './cleanup.js';
import { FLOOR_SEEDS, isReservedSeed } from './seed-rules.js';

export const USAGE = `Usage: npm run kya:simulate -- --seed N --reviewer-tokens <fileA>,<fileB> [--minutes ${PLAN_DEFAULTS.minutes}] [--speed 10] [--dry-run]
       npm run kya:simulate -- --cleanup <runId> | --status <runId>
  --seed N            0-${MAX_SEED}; not 3011-3016 (offline floor seeds) nor 3101-3106 / 3201-3999 (K2-K4)
  --minutes M         simulated minutes (10-120)
  --speed S           simulated seconds per real second (1-60, default 10): 20 simulated minutes take two real minutes
  --reviewer-tokens   two files, each holding one per-reviewer token (npm run safety:reviewers); the analyst steps need two reviewers
  --dry-run           plan and print the counts; no DB, no HTTP
Free: no LLM. Needs KYA_HASH_KEY, DB_BACKEND=postgres, migration 030, and the gateway running with KYA_INGRESS_ENABLED=true.`;
const FLAGS = Object.freeze({ seed: 'value', minutes: 'value', speed: 'value', 'reviewer-tokens': 'value', 'dry-run': 'boolean', cleanup: 'value', status: 'value' });
const int = (v, name, lo, hi, dflt) => { if (v === undefined) return dflt; const n = Number(v); if (!Number.isInteger(n) || n < lo || n > hi) throw new Error(`--${name} must be an integer ${lo}-${hi}`); return n; };

export function parseOptions(values) {
  if (values.cleanup !== undefined || values.status !== undefined) {
    const mode = values.cleanup !== undefined ? 'cleanup' : 'status';
    if (Object.keys(values).length !== 1) throw new Error(`--${mode} takes no other flags`);
    if (!RUN_ID_RE.test(values[mode])) throw new Error(`--${mode} needs a run id`);
    return { mode, runId: values[mode] };
  }
  const seed = int(values.seed, 'seed', 0, MAX_SEED, undefined);
  if (seed === undefined) throw new Error('--seed is required (see --help)');
  if (isReservedSeed(seed)) throw Object.assign(new Error('seed_reserved_for_k2_k4'), { code: 'seed_reserved_for_k2_k4' });
  if (FLOOR_SEEDS.includes(seed)) throw Object.assign(new Error('seed_floor_offline_only'), { code: 'seed_floor_offline_only' });
  const dryRun = values['dry-run'] === true;
  const tokens = values['reviewer-tokens'] === undefined ? [] : values['reviewer-tokens'].split(',');
  if (!dryRun && tokens.length !== 2) throw new Error('--reviewer-tokens needs two files');
  return { mode: 'run', seed, minutes: int(values.minutes, 'minutes', 10, 120, PLAN_DEFAULTS.minutes), speed: int(values.speed, 'speed', 1, 60, 10), tokenFiles: tokens, dryRun };
}

async function defaultDeps() {
  const db = await import('../../../shared/common/database-factory.js');
  return { initializeDb: db.initializeDb, getDbOps: db.getDbOps, getDbBackendType: db.getDbBackendType, fetchImpl: fetch, sleep: (ms) => new Promise(r => setTimeout(r, ms)) };
}

export async function main(argv = process.argv.slice(2), { env = process.env, out = console.log, err = console.error, now = Date.now, deps = null } = {}) {
  let opts;
  try {
    const p = parseFlags(argv, FLAGS);
    if (p.help) { out(USAGE); return 0; }
    opts = parseOptions(p.values);
  } catch (e) { err(e.code || e.message); return 1; }
  if (opts.mode === 'run' && opts.dryRun) {
    const plan = planRun({ runId: simRunIdFor(opts.seed, Math.floor(now() / 60000) * 60000), seed: opts.seed, minutes: opts.minutes, speed: opts.speed });
    out(JSON.stringify({ runId: plan.runId, dryRun: true, counts: plan.counts }));
    return 0;
  }
  const key = resolveKyaHashKey(env);
  if (!key.ok) { err(`refused: ${key.reason}`); return 1; }
  try {
    const d = deps ?? await defaultDeps();
    await d.initializeDb();
    if (d.getDbBackendType() !== 'postgres') { err('refused: db_backend_not_postgres'); return 1; }
    const getDb = d.getDbOps;
    try { await getDb().count('kya_requests'); } catch (e) { err(`refused: ${isMissingKyaTable(e) ? 'migration_030_missing' : `db_probe_failed:${errorCode(e)}`}`); return 1; }
    if (opts.mode === 'cleanup') { out(JSON.stringify({ runId: opts.runId, deleted: await cleanupRun({ getDb, runId: opts.runId }) })); return 0; }
    if (opts.mode === 'status') { out(JSON.stringify({ runId: opts.runId, rows: await countRunRows({ getDb, runId: opts.runId }) })); return 0; }
    const origin = String(env.KYA_INGRESS_ORIGIN || `http://localhost:${env.PORT || 3001}`);
    const st = await d.fetchImpl(`${origin}/api/kya/status`).then(r => r.json()).catch(() => null);
    if (st?.data?.ingress?.enabled !== true) { err('refused: ingress_disabled (start the gateway with KYA_INGRESS_ENABLED=true)'); return 1; }
    if (!env.SAFETY_ADMIN_TOKEN) { err('refused: admin_token_missing'); return 1; }
    const reviewerTokens = opts.tokenFiles.map(f => readFileSync(f, 'utf8').trim());
    const anchorMs = Math.floor(now() / 60000) * 60000;
    const plan = planRun({ runId: simRunIdFor(opts.seed, anchorMs), seed: opts.seed, minutes: opts.minutes, speed: opts.speed });
    const startMs = now() + 1000;
    const principals = new PrincipalService({ stores: createKyaStores({ getDb }), hasher: createKeyedHasher(key.secret) });
    const analyst = createHttpAnalyst({ origin, adminToken: env.SAFETY_ADMIN_TOKEN, reviewerTokens, fetchImpl: d.fetchImpl });
    out(JSON.stringify({ runId: plan.runId, counts: plan.counts, realSeconds: Math.round(plan.windowMs / opts.speed / 1000) }));
    const outcomes = await runPlan({ plan, origin, send: httpTransport(origin), clock: { now, until: async (ms) => { const w = ms - now(); if (w > 0) await d.sleep(w); } }, toTime: (at) => startMs + at / opts.speed, analyst, principals });
    const labels = await new GroundTruthStore({ getDb }).writeLabels(plan.runId, plan.labels, outcomes);
    const verdicts = {};
    for (const o of outcomes) { const k = o.skipped ? `skipped:${o.skipped}` : o.status === 413 ? 'refused' : o.verdict ?? `http_${o.status}`; verdicts[k] = (verdicts[k] || 0) + 1; }
    out(JSON.stringify({ runId: plan.runId, requests: outcomes.length, verdicts, labels, analyst: analyst.stats }));
    return 0;
  } catch (e) { err(`failed: ${errorCode(e)}`); return 1; }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().then((code) => process.exit(code));
```

- [ ] **Step 4: Implement the evaluation side.** `evaluation/kya/seeds.js` (R11):

```js
// backend/evaluation/kya/seeds.js — the KYA seed block, named once (spec §11, plan K1 R11, ruling 20). K1 evaluates the
// cryptographic floor on 3011-3016 (not a held-out set: K1 tunes nothing; the report is write-once anyway). Calibration
// 3101-3106 and every held-out range 3201+ (3201-3206 K2, 3301-3306 K3, 3401-3406 K4, the rest of the block unassigned)
// belong to K2-K4 and are refused by every K1 tool. Kept live run 3030, WS check 3031, integration default 3047.
export const KYA_FLOOR_SEEDS = Object.freeze([3011, 3012, 3013, 3014, 3015, 3016]);
export const KYA_CALIBRATION_SEEDS = Object.freeze([3101, 3102, 3103, 3104, 3105, 3106]);
export const KYA_KEPT_SEEDS = Object.freeze({ live: 3030, ws: 3031 });
export const KYA_IT_DEFAULT_SEED = 3047;
export const KYA_SMOKE_SEED = 9311;
export const KYA_EVAL_ANCHOR = '2026-12-21T12:00:00.000Z';
/** K1 refuses calibration and every held-out seed of the KYA block. */
export const isReservedForLaterPhases = (seed) => (seed >= 3101 && seed <= 3106) || (seed >= 3201 && seed <= 3999);
export function assertK1Seed(seed) {
  if (!Number.isInteger(seed) || seed < 0 || seed > 9999) throw Object.assign(new Error('seed_out_of_range'), { code: 'seed_out_of_range' });
  if (isReservedForLaterPhases(seed)) throw Object.assign(new Error('seed_reserved_for_k2_k4'), { code: 'seed_reserved_for_k2_k4' });
  return seed;
}
```

`evaluation/kya/replay.js`:

```js
// backend/evaluation/kya/replay.js — offline replay of a KYA plan through the REAL ingress, admin and analyst routers over
// loopback HTTP (plan K1 R10, ruling 20): a fresh in-memory db, the memory nonce store, the memory rate limiter, one virtual
// clock shared by the verifier, the services and the runner, a test-only hash key, a stub reviewer store (two evaluation
// reviewers) and a captured audit. Touches no Postgres, Redis, Kafka or network beyond 127.0.0.1. Evaluation only.
import express from 'express';
import { fakeQueryDb } from '../shared/memory-query-db.js';
import { buildKyaServices } from '../../services/kya/services.js';
import { loadIngressConfig } from '../../services/kya/boot.js';
import { createKyaIngressRouter, kyaRawBodyParsers } from '../../services/kya/ingress.js';
import { createKyaRouter } from '../../services/kya/api.js';
import { createKyaAnalystRouter } from '../../services/kya/analyst-api.js';
import { runPlan } from '../../services/kya/simulator/runner.js';
import { httpTransport } from '../../services/kya/simulator/agent-client.js';
import { createHttpAnalyst } from '../../services/kya/simulator/analyst-client.js';
import { requireSafetyAdmin, requireSafetyAdminRead } from '../../services/trust-safety/api/admin-auth.js';
import { MemoryNonceStore } from './memory-nonce-store.js';

export const EVAL_SECRET = 'e7'.repeat(32);
const ADMIN = 'kya-eval-admin-token';
const REVIEWERS = { 'kya-eval-reviewer-token-a-0001': { reviewerId: 'kya-eval-a', active: true }, 'kya-eval-reviewer-token-b-0002': { reviewerId: 'kya-eval-b', active: true } };

export async function replayKyaPlan(plan, { anchorMs }) {
  let virtual = anchorMs;
  const clock = () => virtual;
  const db = fakeQueryDb({ recordCalls: false });
  const audits = [];
  const built = buildKyaServices({ getDb: () => db, secret: EVAL_SECRET, origin: 'http://127.0.0.1:0', config: loadIngressConfig(), getStreaming: () => null, getRedis: () => null, isRedisAvailable: () => false, getAudit: () => ({ record: async (e) => { audits.push(e); } }), clock, nonceStore: new MemoryNonceStore({ clock }) });
  const runtime = { ...built, coreStatus: { enabled: true, reason: null }, ingressStatus: { enabled: true, reason: null } };
  const app = express();
  app.use('/api/kya/agent', ...kyaRawBodyParsers());
  app.use(express.json({ limit: '100kb' }));
  app.use('/api/kya/agent', createKyaIngressRouter({ getRuntime: () => runtime, enabled: () => true }));
  app.use('/api/kya', createKyaAnalystRouter({ getRuntime: () => runtime, getReviewerStore: () => ({ resolve: async (t) => REVIEWERS[t] ?? null }), adminWrite: requireSafetyAdmin({ getToken: () => ADMIN }) }));
  app.use('/api/kya', createKyaRouter({ getRuntime: () => runtime, adminRead: requireSafetyAdminRead({ getToken: () => ADMIN }), now: clock }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  const origin = `http://127.0.0.1:${server.address().port}`;
  built.verifier.origin = origin;   // the target URI the ingress rebuilds must be the one the simulator signs
  const analyst = createHttpAnalyst({ origin, adminToken: ADMIN, reviewerTokens: Object.keys(REVIEWERS) });
  try {
    const outcomes = await runPlan({ plan, origin, send: httpTransport(origin), clock: { now: clock, until: async (ms) => { if (ms > virtual) virtual = ms; } }, toTime: (at) => anchorMs + at, analyst, principals: built.services.principals });
    return { outcomes, audits, analyst: analyst.stats, verifierStatus: built.verifier.status(), stores: built.services.stores };
  } finally { await new Promise(r => server.close(r)); }
}
```

`evaluation/kya/floor-eval.js` (ruling 20):

```js
// backend/evaluation/kya/floor-eval.js — the K1 cryptographic floor (spec §1, §11; plan K1 R11, ruling 20): every attack
// request is refused (never `verified`) and lands in its expected class; benign requests (lookalikes included) verify;
// malicious-operator requests are reported apart. Seeds 3011-3016 (KYA_FLOOR_SEEDS) write the report ONCE
// (reports/kya-floor-3011-3016.json, flag 'wx'); any other allowed seed runs without writing. An incomplete run (a step
// without an outcome, a skipped step, a transport error, a label without a step) throws floor_eval_incomplete and writes
// nothing. Reserved seeds (calibration / held-out of K2-K4) are refused.
import { existsSync, writeFileSync, mkdirSync } from 'fs';
import { planRun, expectedOf, ATTACKS, LOOKALIKES } from '../../services/kya/simulator/plan.js';
import { percentiles } from '../../agents/core/account-security/stats.js';
import { replayKyaPlan } from './replay.js';
import { KYA_FLOOR_SEEDS, KYA_EVAL_ANCHOR, assertK1Seed } from './seeds.js';

export const FLOOR_REPORT = new URL('./reports/kya-floor-3011-3016.json', import.meta.url);
export const FLOOR_VERSION = 'kya-floor-v1';
const r4 = (x) => Math.round(x * 10000) / 10000;
const isFloorSet = (seeds) => seeds.length === KYA_FLOOR_SEEDS.length && seeds.every((s, i) => s === KYA_FLOOR_SEEDS[i]);
const classOf = (o) => (o.status === 413 ? 'refused' : o.verdict);

export function scoreOutcomes(plan, outcomes) {
  const byStep = new Map(outcomes.map(o => [o.stepId, o]));
  const problems = [];
  const attacks = Object.fromEntries(ATTACKS.map(a => [a, { sent: 0, verified: 0, unverified: 0, invalid: 0, refused: 0, expected: expectedOf(a), expectedMet: 0, codes: {} }]));
  const benign = { sent: 0, verified: 0, unverified: 0, invalid: 0, byLookalike: Object.fromEntries(['normal', 'apply', ...LOOKALIKES].map(k => [k, { sent: 0, verified: 0 }])), refusedCodes: {} };
  const malicious = { sent: 0, verified: 0, unverified: 0, invalid: 0, byKind: {} };
  for (const l of plan.labels) {
    const o = byStep.get(l.stepId);
    if (!o || o.skipped || o.error || o.status === 0) { problems.push(`${l.stepId}:${o?.skipped || o?.error || 'missing'}`); continue; }
    const c = classOf(o);
    if (l.class === 'attack') {
      const a = attacks[l.kind];
      if (!a) { problems.push(`${l.stepId}:attack_unknown`); continue; }
      a.sent++; a[c]++; if (c === a.expected) a.expectedMet++;
      for (const code of o.codes) a.codes[code] = (a.codes[code] || 0) + 1;
    } else if (l.class === 'benign') {
      benign.sent++; benign[c] = (benign[c] || 0) + 1;
      const b = benign.byLookalike[l.kind] ?? (benign.byLookalike[l.kind] = { sent: 0, verified: 0 });
      b.sent++; if (c === 'verified') b.verified++;
      if (c !== 'verified') for (const code of o.codes) benign.refusedCodes[code] = (benign.refusedCodes[code] || 0) + 1;
    } else {
      malicious.sent++; malicious[c] = (malicious[c] || 0) + 1;
      const k = malicious.byKind[l.kind] ?? (malicious.byKind[l.kind] = { sent: 0, verified: 0 });
      k.sent++; if (c === 'verified') k.verified++;
    }
  }
  const acceptedAttacks = Object.values(attacks).reduce((s, a) => s + a.verified, 0);
  return { problems, attacks, benign, malicious, acceptedAttacks, floorHeld: acceptedAttacks === 0, allExpected: Object.values(attacks).every(a => a.expectedMet === a.sent), benignVerifiedRate: benign.sent ? r4(benign.verified / benign.sent) : null };
}

export async function runFloorEvaluation({ seeds = KYA_FLOOR_SEEDS, write = isFloorSet(seeds), reportFile = FLOOR_REPORT, minutes = 20 } = {}) {
  for (const s of seeds) assertK1Seed(s);
  if (write && !isFloorSet(seeds)) throw Object.assign(new Error('write_requires_floor_seeds'), { code: 'write_requires_floor_seeds' });
  if (write && existsSync(reportFile)) throw Object.assign(new Error('floor_report_exists'), { code: 'floor_report_exists' });
  const perSeed = [];
  const latencies = [];
  for (const seed of seeds) {
    const plan = planRun({ runId: `KEVAL-${seed}`, seed, minutes });
    const r = await replayKyaPlan(plan, { anchorMs: Date.parse(KYA_EVAL_ANCHOR) });
    const s = scoreOutcomes(plan, r.outcomes);
    if (s.problems.length) throw Object.assign(new Error(`floor_eval_incomplete: seed ${seed}: ${s.problems.slice(0, 5).join(', ')}`), { code: 'floor_eval_incomplete' });
    latencies.push(...(await r.stores.requests.listSince('2000-01-01T00:00:00.000Z', 200000)).rows.map(x => x.verifyMs));
    perSeed.push({ seed, steps: plan.counts.steps, attacksSent: Object.values(s.attacks).reduce((n, a) => n + a.sent, 0), acceptedAttacks: s.acceptedAttacks, allExpected: s.allExpected, benignSent: s.benign.sent, benignVerified: s.benign.verified, maliciousOperatorSent: s.malicious.sent, maliciousOperatorVerified: s.malicious.verified, analyst: r.analyst, verifyMs: r.verifierStatus.verifyMs, detail: s });
  }
  const total = perSeed.reduce((t, p) => ({ attacksSent: t.attacksSent + p.attacksSent, acceptedAttacks: t.acceptedAttacks + p.acceptedAttacks, benignSent: t.benignSent + p.benignSent, benignVerified: t.benignVerified + p.benignVerified }), { attacksSent: 0, acceptedAttacks: 0, benignSent: 0, benignVerified: 0 });
  const report = {
    version: FLOOR_VERSION, seeds, minutes, anchor: KYA_EVAL_ANCHOR, generatedAt: new Date().toISOString(),
    floorHeld: total.acceptedAttacks === 0, allExpected: perSeed.every(p => p.allExpected), total: { ...total, benignVerifiedRate: total.benignSent ? r4(total.benignVerified / total.benignSent) : null },
    verifyMs: percentiles(latencies), perSeed,
    limitations: [
      'Simulated agents, operators and principals only: the floor proves the verifier refuses the simulator\'s K1 attack templates, not every real-world attack.',
      'Offline replay: in-memory db, memory nonce store and rate limiter on a virtual clock; the live run (Postgres, Redis, the gateway) is measured separately.',
      'Signature vectors are self-generated (not RFC-verified); no external standard conformance is claimed.',
      'Malicious operators that pass KYB shop in scope and verify: K1 has no behaviour detection (K2/K3).'
    ]
  };
  if (write) { mkdirSync(new URL('./reports/', import.meta.url), { recursive: true }); writeFileSync(reportFile, `${JSON.stringify(report, null, 2)}\n`, { flag: 'wx' }); }
  return report;
}
```

`evaluation/kya/floor-eval-cli.js`:

```js
// backend/evaluation/kya/floor-eval-cli.js — npm run kya:evaluate-floor [-- --seeds 9311,9312] (free, offline). Without
// --seeds it runs the floor seeds 3011-3016 and writes the report once; with --seeds it prints and writes nothing.
import { pathToFileURL } from 'url';
import { parseFlags } from '../safety/classifier/cli-args.js';
import { runFloorEvaluation } from './floor-eval.js';

export async function main(argv = process.argv.slice(2), { out = console.log, err = console.error } = {}) {
  try {
    const p = parseFlags(argv, { seeds: 'value', minutes: 'value' });
    if (p.help) { out('Usage: npm run kya:evaluate-floor [-- --seeds a,b] [--minutes 20]   (free; writes reports/kya-floor-3011-3016.json once, only for the floor seeds)'); return 0; }
    const seeds = p.values.seeds ? p.values.seeds.split(',').map(Number) : undefined;
    const r = await runFloorEvaluation({ ...(seeds ? { seeds, write: false } : {}), ...(p.values.minutes ? { minutes: Number(p.values.minutes) } : {}) });
    out(JSON.stringify({ version: r.version, seeds: r.seeds, floorHeld: r.floorHeld, allExpected: r.allExpected, total: r.total, verifyMs: r.verifyMs }));
    return r.floorHeld && r.allExpected ? 0 : 2;
  } catch (e) { err(`failed: ${e.code || e.name || 'error'}`); return 1; }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().then((c) => process.exit(c));
```

`evaluation/kya/live-floor.js`:

```js
// backend/evaluation/kya/live-floor.js — npm run kya:floor-live -- --run-id KSIM-<seed>_<ts> (controller, read-only): the floor
// of a LIVE simulator run, from its kya_ground_truth labels joined to kya_requests by request id (evaluation code may read
// labels). Same scoring as the offline floor (scoreOutcomes). Prints; writes nothing.
import 'dotenv/config';
import { pathToFileURL } from 'url';
import { parseFlags } from '../safety/classifier/cli-args.js';
import { scoreOutcomes } from './floor-eval.js';
import { GroundTruthStore } from '../../services/kya/simulator/ground-truth-store.js';
import { createKyaStores } from '../../services/kya/stores.js';
import { SIM_RUN_ID_RE } from '../../services/kya/constants.js';

export async function liveFloor({ getDb, runId }) {
  const labels = await new GroundTruthStore({ getDb }).listByRun(runId);
  const stores = createKyaStores({ getDb });
  const outcomes = [];
  for (const l of labels) {
    if (l.status === 413) { outcomes.push({ stepId: l.stepId, status: 413, verdict: null, codes: ['body_too_large'] }); continue; }
    const r = l.requestId ? await stores.requests.get(l.requestId) : null;
    outcomes.push(r ? { stepId: l.stepId, status: r.httpStatus, verdict: r.verdict, codes: r.codes } : { stepId: l.stepId, skipped: 'request_row_missing' });
  }
  const s = scoreOutcomes({ labels }, outcomes);
  const verify = (await stores.requests.listByRun(runId)).map(r => r.verifyMs).filter(Number.isFinite).sort((a, b) => a - b);
  const q = (p) => (verify.length ? verify[Math.min(verify.length - 1, Math.ceil(p * verify.length) - 1)] : null);
  return { runId, labels: labels.length, ...s, verifyMs: { p50: q(0.5), p95: q(0.95), samples: verify.length } };
}

export async function main(argv = process.argv.slice(2), { out = console.log, err = console.error } = {}) {
  try {
    const p = parseFlags(argv, { 'run-id': 'value' });
    if (p.help || !p.values['run-id']) { out('Usage: npm run kya:floor-live -- --run-id KSIM-<seed>_<yyyymmddThhmm>'); return p.help ? 0 : 1; }
    if (!SIM_RUN_ID_RE.test(p.values['run-id'])) { err('refused: run_id_invalid'); return 1; }
    const db = await import('../../shared/common/database-factory.js');
    await db.initializeDb();
    if (db.getDbBackendType() !== 'postgres') { err('refused: db_backend_not_postgres'); return 1; }
    const r = await liveFloor({ getDb: db.getDbOps, runId: p.values['run-id'] });
    out(JSON.stringify({ runId: r.runId, labels: r.labels, problems: r.problems.length, floorHeld: r.floorHeld, allExpected: r.allExpected, acceptedAttacks: r.acceptedAttacks, benign: { sent: r.benign.sent, verified: r.benign.verified, refusedCodes: r.benign.refusedCodes }, malicious: r.malicious, attacks: Object.fromEntries(Object.entries(r.attacks).map(([k, a]) => [k, { sent: a.sent, verified: a.verified, expectedMet: a.expectedMet, codes: a.codes }])), verifyMs: r.verifyMs }));
    return 0;
  } catch (e) { err(`failed: ${e.code || e.name || 'error'}`); return 1; }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().then((c) => process.exit(c));
```

Add the three `package.json` scripts after `"payments:benchmark"`.

- [ ] **Step 5: Run the tests to verify they pass** — the four files → PASS (leakage 1, cleanup 2, cli 3, floor-eval 4; the floor smoke takes a few seconds); `npm run kya:evaluate-floor -- --seeds 9311` prints `"floorHeld":true,"allExpected":true` with `acceptedAttacks: 0` and `benignVerifiedRate: 1` (exit 0; nothing written); `node backend/services/kya/simulator/cli.js --seed 9311 --dry-run` prints the plan counts. **Never** run `kya:evaluate-floor` without `--seeds` (that writes the floor report: 14b only). Then the full unit command and `npx vitest run backend/services/kya/__tests__/label-wall.test.js` (the self-test now walks `cli.js`).

- [ ] **Step 6: Commit**

```bash
git add backend/services/kya backend/evaluation/kya package.json
git commit -m "feat(kya): simulator runner through the real ingress, simulated analyst, cleanup by run, controller CLI, offline replay and the write-once cryptographic-floor evaluation

Co-Authored-By: Claude Opus 5.6 <noreply@anthropic.com>"
```

---

### Task 13: UI — KYA Overview (open counts), Operators + KYB queue (admin, analyst actions), Agents & Keys (admin, platform revocation), Mandates (admin, masked principal), sidebar and routes

**Amendments (controller, 2026-12-23; binding, they override the code and text below where they differ):**
- N26: no `setData(null)` / `setRows(null)` in effects: use `useResetOnChange` (`src/hooks/useResetOnChange.js`) keyed on `hours` / `filter` / `status`. `npx eslint .` is part of Step 6.
- N27: the action form gets `key={o.status}`; the result note lives in `Detail` and survives a refresh; `error` is cleared on the next successful load.
- The operator detail shows that activation needs a second reviewer when the company was suspended before (`pendingSecondReview` in the action's answer), and shows `root_key_revoked` as a plain message.
- N19: show the derived `expired` state of a mandate.
- `CODE_TEXT` gains `overview_unavailable`: "temporarily unavailable, try again in 15 seconds".
- Mandates offer `expired` as a filter; request rows show `claimedKeyId` as "claimed, not verified"; the overview names both counts of operators waiting for a second reviewer (activation, reinstatement). The open status shows KYA's own reason codes only.
- A mandate with both scope lists shows both (every list must match), not only the categories.
- N28: the sidebar keeps the "KYA …" entries under Trust & Safety (the Payments pattern); page titles say "Agents (KYA)".

**Implementer:** sonnet.

**Files:**
- Create: `src/components/kya/kyaApi.js`, `kyaFormat.js`, `KyaReviewerBar.jsx`, `KyaStatusCard.jsx`, `AnalystActionForm.jsx`
- Create: `src/pages/kya/KyaOverview.jsx`, `KyaOperators.jsx`, `KyaAgents.jsx`, `KyaMandates.jsx`
- Modify: `src/App.jsx` (imports after `:22`, routes after `:244`), `src/components/Layout.jsx` (four children after `:155`)
- Test (create): `backend/services/kya/__tests__/ui-kya-format.test.js`

**Interfaces:**
- Consumes: `requestJson`, `hasAdminToken` (`govApi.js:27,12`); `reviewerHeaders`, `loadReviewerToken`, `saveReviewerToken` (`adminToken.js:16-20`); `maskToken`, `fmtTime` (`src/components/ato/atoFormat.js:113,2`); the Task 10 routes and their JSON shapes (`overview.js`, `views.js`); `ANALYST_REASONS` (`services/kya/constants.js`, pinned by the test).
- Produces: routes `/kya`, `/kya/operators`, `/kya/agents`, `/kya/mandates`; `kyaFormat.js` exports `STATUS_CLASS`, `VERDICT_CLASS`, `ANALYST_REASONS`, `ACTIONS_FOR`, `ACTION_LABELS`, `CODE_TEXT`, `fmtCents(cents, currency)`, `spentRatio(spent, cap)`, `codesText(codes)`, `errorText(err)`.

- [ ] **Step 1: Write the failing test** — `backend/services/kya/__tests__/ui-kya-format.test.js`:

```js
// plan K1 Task 13 (R12, ruling 23): pure UI helpers; static checks on the KYA pages (React children only, requests through
// kyaApi, no page padding, the reviewer token only as a header, reasons pinned to the backend list).
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { STATUS_CLASS, VERDICT_CLASS, ANALYST_REASONS as UI_REASONS, ACTIONS_FOR, fmtCents, spentRatio, codesText, errorText } from '../../../../src/components/kya/kyaFormat.js';
import { ANALYST_REASONS, OPERATOR_STATUSES } from '../constants.js';
import { KEY_STATUSES } from '../../../agents/core/agent-identity/key-status.js';

const read = (rel) => readFileSync(new URL(`../../../../src/${rel}`, import.meta.url), 'utf8');
const FILES = ['components/kya/kyaApi.js', 'components/kya/KyaReviewerBar.jsx', 'components/kya/KyaStatusCard.jsx', 'components/kya/AnalystActionForm.jsx', 'pages/kya/KyaOverview.jsx', 'pages/kya/KyaOperators.jsx', 'pages/kya/KyaAgents.jsx', 'pages/kya/KyaMandates.jsx'];

describe('KYA UI helpers', () => {
  it('colour every operator and key status and every verdict', () => {
    for (const s of [...OPERATOR_STATUSES, ...KEY_STATUSES]) expect(STATUS_CLASS[s], s).toBeTruthy();
    expect(Object.keys(VERDICT_CLASS)).toEqual(['verified', 'unverified', 'invalid']);
  });
  it('the reasons are the backend list; actions follow the allowed transitions', () => {
    expect(UI_REASONS).toEqual(ANALYST_REASONS);
    expect(ACTIONS_FOR).toEqual({ pending: ['activate', 'suspend'], active: ['restrict', 'suspend'], restricted: ['reinstate', 'suspend'], suspended: ['reinstate'] });
  });
  it('formats cents, spend and codes; maps API error codes to sentences', () => {
    expect(fmtCents(123456, 'USD')).toBe('1,234.56 USD');
    expect(fmtCents(null, 'USD')).toBe('—');
    expect(spentRatio(990, 1000)).toBe(0.99);
    expect(spentRatio(5, 0)).toBe(0);
    expect(codesText(['replay', 'key_revoked'])).toBe('replay, key_revoked');
    expect(codesText([])).toBe('—');
    expect(errorText({ message: 'second_reviewer_required' })).toMatch(/different reviewer/);
    expect(errorText({ reviewerRequired: true })).toMatch(/reviewer token/);
    expect(errorText({ migrationRequired: true })).toMatch(/migration 030/);
  });
  it('pages: React children only, requests through kyaApi, no page padding, tokens only via the helpers', () => {
    for (const f of FILES) {
      const s = read(f);
      expect(s, f).not.toMatch(/dangerouslySetInnerHTML|innerHTML/);
      if (f.startsWith('pages/')) { expect(s, f).not.toMatch(/fetch\(/); expect(s, f).not.toMatch(/className="[^"]*\bp-6\b/); }
      expect(s, f).not.toMatch(/localStorage/);
    }
    expect(read('components/kya/kyaApi.js')).toMatch(/reviewerHeaders\(\)/);
    expect(read('App.jsx')).toMatch(/path="\/kya\/mandates"/);
    expect(read('components/Layout.jsx')).toMatch(/\{ name: 'KYA Overview', href: '\/kya' \}/);
  });
});
```

- [ ] **Step 2: Run it to make sure it fails** — `npx vitest run backend/services/kya/__tests__/ui-kya-format.test.js` → FAIL.

- [ ] **Step 3: Components.** `src/components/kya/kyaApi.js`:

```js
// src/components/kya/kyaApi.js — every KYA page request (plan K1 ruling 23). Admin data only with the saved admin token;
// analyst actions also send the saved per-reviewer token as a header (never in a URL or a body).
import { requestJson, hasAdminToken } from '../trust-safety/governance/govApi'
import { reviewerHeaders } from '../trust-safety/adminToken'

export const KYA = '/api/kya'
export const kyaRequest = (path, opts) => requestJson(KYA, path, opts)
export const kyaAdmin = (path) => requestJson(KYA, path, { admin: true })
export const kyaAnalystAction = (path, reasonCode) => requestJson(KYA, path, { method: 'POST', admin: true, headers: reviewerHeaders(), body: { reasonCode } })
export { hasAdminToken }
```

`src/components/kya/kyaFormat.js`:

```js
// src/components/kya/kyaFormat.js — pure helpers for the KYA pages (tested from backend/services/kya/__tests__).
export const STATUS_CLASS = Object.freeze({
  pending: 'bg-amber-500/15 text-amber-300', active: 'bg-emerald-500/15 text-emerald-300', restricted: 'bg-orange-500/15 text-orange-300',
  suspended: 'bg-red-500/15 text-red-300', rotated: 'bg-sky-500/15 text-sky-300', revoked: 'bg-red-500/15 text-red-300', retired: 'bg-gray-700/60 text-gray-300'
})
export const VERDICT_CLASS = Object.freeze({ verified: 'text-emerald-300', unverified: 'text-amber-300', invalid: 'text-red-300' })
/** Mirrors services/kya/constants.js ANALYST_REASONS (pinned equal by ui-kya-format.test.js). */
export const ANALYST_REASONS = Object.freeze(['kyb_verified', 'kyb_override_documented', 'abuse_reports', 'verification_failures', 'key_compromise_suspected', 'sanctions_review', 'business_closed', 'appeal_upheld', 'other_documented'])
/** The analyst transitions of plan K1 ruling 11, by current status. */
export const ACTIONS_FOR = Object.freeze({ pending: ['activate', 'suspend'], active: ['restrict', 'suspend'], restricted: ['reinstate', 'suspend'], suspended: ['reinstate'] })
export const ACTION_LABELS = Object.freeze({ activate: 'Activate', restrict: 'Restrict', suspend: 'Suspend', reinstate: 'Reinstate', revoke: 'Revoke key' })
export const CODE_TEXT = Object.freeze({
  second_reviewer_required: 'This step needs a different reviewer: save the second reviewer\'s token and try again.',
  transition_not_allowed: 'Not allowed from the operator\'s current status.',
  reason_invalid: 'Pick a reason.',
  key_already_revoked: 'The key is already revoked.',
  operator_not_found: 'Operator not found.',
  key_not_found: 'Key not found.',
  hash_key_missing: 'KYA is off: KYA_HASH_KEY is not set.',
  migration_030_missing: 'KYA is off: apply migration 030.'
})
export function fmtCents(cents, currency) {
  if (!Number.isFinite(cents)) return '—'
  return `${(cents / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${currency ?? ''}`.trim()
}
export const spentRatio = (spent, cap) => (cap > 0 && Number.isFinite(spent) ? Math.min(1, Math.max(0, spent / cap)) : 0)
export const codesText = (codes) => (Array.isArray(codes) && codes.length ? codes.join(', ') : '—')
export function errorText(e) {
  if (e?.reviewerRequired) return 'A reviewer token is required for this action (npm run safety:reviewers).'
  if (e?.adminRequired) return 'The admin token is required (save it on the Review Queue page).'
  if (e?.migrationRequired) return 'KYA tables missing: apply migration 030.'
  return CODE_TEXT[e?.message] ?? e?.message ?? 'Request failed'
}
```

`src/components/kya/KyaReviewerBar.jsx` (KYA's own wording; the Payments bar names disputes):

```jsx
// src/components/kya/KyaReviewerBar.jsx — the per-reviewer token for KYA analyst actions (phase e pattern): saved once in this
// browser, shown masked, sent only as a header.
import { useState } from 'react'
import { KeyRound } from 'lucide-react'
import { loadReviewerToken, saveReviewerToken } from '../trust-safety/adminToken'
import { maskToken } from '../ato/atoFormat'

export default function KyaReviewerBar() {
  const [token, setToken] = useState(loadReviewerToken())
  const [draft, setDraft] = useState('')
  const save = () => { const v = draft.trim(); if (!v) return; saveReviewerToken(v); setToken(v); setDraft('') }
  const clear = () => { saveReviewerToken(''); setToken(''); setDraft('') }
  return (
    <section className="flex flex-wrap items-center gap-3 rounded-xl border border-gray-800 bg-gray-900/60 p-3 text-xs text-gray-300">
      <KeyRound className="h-4 w-4 text-amber-300" />
      {token ? <span>Your reviewer token <span className="font-mono text-gray-100">{maskToken(token)}</span></span> : <span className="text-gray-500">No reviewer token saved: activating, restricting, suspending, reinstating an operator and revoking a key each need one (issued by <span className="font-mono">npm run safety:reviewers</span>). Activation without a KYB approve and reinstatement from suspended need a second, different reviewer.</span>}
      <input aria-label="Reviewer token" type="password" autoComplete="off" value={draft} onChange={e => setDraft(e.target.value)} placeholder="Reviewer token" className="rounded-lg border border-gray-700 bg-gray-950 px-3 py-1 text-gray-100" />
      <button type="button" onClick={save} className="rounded-lg bg-indigo-600 px-3 py-1 font-medium text-white hover:bg-indigo-500">Save</button>
      {token && <button type="button" onClick={clear} className="rounded-lg border border-gray-700 px-3 py-1 hover:bg-gray-800">Clear</button>}
    </section>
  )
}
```

`src/components/kya/KyaStatusCard.jsx`:

```jsx
// src/components/kya/KyaStatusCard.jsx — open status (whitelisted counts and codes; never a key or an id).
import { useEffect, useState } from 'react'
import { Activity } from 'lucide-react'
import { kyaRequest } from './kyaApi'
import { errorText } from './kyaFormat'

const Stat = ({ label, children }) => <div className="rounded-lg bg-gray-800/60 p-3"><div className="text-xs text-gray-500">{label}</div><div className="tabular-nums text-white">{children}</div></div>
const onOff = (c) => (c?.enabled ? <span className="text-emerald-300">on</span> : <span className="text-amber-300">off <span className="font-mono text-xs text-gray-300">{c?.reason ?? 'unknown'}</span></span>)

export default function KyaStatusCard() {
  const [s, setS] = useState(null)
  const [error, setError] = useState(null)
  useEffect(() => {
    let live = true
    kyaRequest('/status').then(d => { if (live) setS(d) }).catch(e => { if (live) setError(errorText(e)) })
    return () => { live = false }
  }, [])
  return (
    <section className="rounded-xl border border-gray-800 bg-gray-900/60 p-4">
      <h2 className="mb-3 flex items-center gap-2 text-sm font-semibold uppercase tracking-wide text-gray-400"><Activity className="h-4 w-4" />Status</h2>
      {error && <p className="text-xs text-red-300">{error}</p>}
      {s && (
        <div className="grid grid-cols-2 gap-3 text-sm sm:grid-cols-4">
          <Stat label="KYA core">{onOff(s.core)}</Stat>
          <Stat label="Signed ingress">{onOff(s.ingress)}</Stat>
          <Stat label="Replay store">{s.replayStore ? (s.replayStore.available ? <span className="text-emerald-300">ready</span> : <span className="text-amber-300">not ready</span>) : '—'}</Stat>
          <Stat label="Verify p50 / p95">{s.verifier?.verifyMs?.p50 ?? '—'} / {s.verifier?.verifyMs?.p95 ?? '—'} ms</Stat>
          <Stat label="Verified / unverified / invalid">{s.verifier?.verified ?? 0} / {s.verifier?.unverified ?? 0} / {s.verifier?.invalid ?? 0}</Stat>
          <Stat label="Rate limited">{s.verifier?.rateLimited ?? 0}</Stat>
          <Stat label="Monitor">{onOff(s.monitor)}{s.monitor?.enabled ? <span className="ml-1 text-xs text-gray-400">matched {s.monitor.matched ?? 0} · unmatched {s.monitor.unmatched ?? 0}</span> : null}</Stat>
          <Stat label="Events published / failed">{s.events?.published ?? 0} / {s.events?.failed ?? 0}</Stat>
        </div>
      )}
    </section>
  )
}
```

`src/components/kya/AnalystActionForm.jsx`:

```jsx
// src/components/kya/AnalystActionForm.jsx — one analyst action (admin token + reviewer token). The reason is a code; the
// result (including "waiting for a second reviewer") is shown as text. Nothing is automatic.
import { useState } from 'react'
import { ShieldCheck } from 'lucide-react'
import { kyaAnalystAction } from './kyaApi'
import { ANALYST_REASONS, ACTION_LABELS, errorText } from './kyaFormat'

export default function AnalystActionForm({ actions, pathFor, onDone }) {
  const [action, setAction] = useState(actions[0])
  const [reason, setReason] = useState('')
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState(null)
  const submit = async () => {
    if (!reason) { setNote({ ok: false, text: 'Pick a reason.' }); return }
    setBusy(true); setNote(null)
    try {
      const r = await kyaAnalystAction(pathFor(action), reason)
      setNote({ ok: true, text: r.pendingSecondReview ? 'First approval recorded: a second, different reviewer must confirm.' : `Done: ${r.status}.` })
      onDone?.()
    } catch (e) { setNote({ ok: false, text: errorText(e) }) } finally { setBusy(false) }
  }
  return (
    <div className="flex flex-wrap items-center gap-2 text-xs">
      <ShieldCheck className="h-4 w-4 text-indigo-300" />
      <select aria-label="Action" value={action} onChange={e => setAction(e.target.value)} className="rounded border border-gray-700 bg-gray-950 px-2 py-1 text-gray-100">{actions.map(a => <option key={a} value={a}>{ACTION_LABELS[a] ?? a}</option>)}</select>
      <select aria-label="Reason" value={reason} onChange={e => setReason(e.target.value)} className="rounded border border-gray-700 bg-gray-950 px-2 py-1 text-gray-100"><option value="">Reason…</option>{ANALYST_REASONS.map(r => <option key={r} value={r}>{r}</option>)}</select>
      <button type="button" disabled={busy} onClick={submit} className="rounded bg-indigo-600 px-3 py-1 font-medium text-white hover:bg-indigo-500 disabled:opacity-50">{busy ? 'Working…' : 'Submit'}</button>
      {note && <span className={note.ok ? 'text-emerald-300' : 'text-red-300'}>{note.text}</span>}
    </div>
  )
}
```

- [ ] **Step 4: Pages.** `src/pages/kya/KyaOverview.jsx`:

```jsx
// src/pages/kya/KyaOverview.jsx — Know Your Agent Overview (spec §10, K1): open counts only.
import { useEffect, useState } from 'react'
import { Bot } from 'lucide-react'
import KyaStatusCard from '../../components/kya/KyaStatusCard'
import { kyaRequest } from '../../components/kya/kyaApi'
import { VERDICT_CLASS, errorText } from '../../components/kya/kyaFormat'

const WINDOWS = [[1, '1 h'], [6, '6 h'], [24, '24 h'], [168, '7 d'], [720, '30 d']]
const Counts = ({ title, counts }) => (
  <section className="rounded-xl border border-gray-800 bg-gray-900/60 p-4">
    <h2 className="mb-2 text-sm font-semibold uppercase tracking-wide text-gray-400">{title}</h2>
    <div className="flex flex-wrap gap-3 text-sm">{Object.entries(counts || {}).map(([k, v]) => <span key={k} className="rounded bg-gray-800/60 px-2 py-1 tabular-nums text-gray-200">{k} <span className="text-white">{v}</span></span>)}</div>
  </section>
)

export default function KyaOverview() {
  const [hours, setHours] = useState(24)
  const [data, setData] = useState(null)
  const [error, setError] = useState(null)
  useEffect(() => {
    let live = true
    setData(null)
    kyaRequest(`/overview?hours=${hours}`).then(d => { if (live) { setData(d); setError(null) } }).catch(e => { if (live) setError(errorText(e)) })
    return () => { live = false }
  }, [hours])
  const r = data?.requests
  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <Bot className="h-7 w-7 text-rose-400" />
          <div>
            <h1 className="text-2xl font-bold text-white">Agents (KYA) — Overview</h1>
            <p className="text-sm text-gray-400">Simulated AI shopping agents sign every request (Ed25519, RFC 9421 shape); operators are verified (simulated KYB) and activated by analysts; principals sign scoped mandates. K1 verifies and logs only: no policy, nothing reaches Payments. Counts only here; details on the admin pages.</p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-1">
          {WINDOWS.map(([h, label]) => <button key={h} type="button" onClick={() => setHours(h)} className={`rounded-md px-2 py-1 text-xs ${(data?.hours ?? hours) === h ? 'bg-indigo-500/30 text-white' : 'text-gray-400 hover:text-white'}`}>{label}</button>)}
        </div>
      </div>
      <KyaStatusCard />
      {error && <p className="text-sm text-red-300">{error}</p>}
      {data && (
        <>
          <section className="rounded-xl border border-gray-800 bg-gray-900/60 p-4">
            <h2 className="mb-2 text-sm font-semibold uppercase tracking-wide text-gray-400">Signed requests (last {data.hours} h){r?.truncated ? ' — window truncated at 20,000' : ''}</h2>
            <div className="flex flex-wrap gap-4 text-sm">{Object.entries(r?.verdicts || {}).map(([v, n]) => <span key={v} className={VERDICT_CLASS[v]}>{v} <span className="tabular-nums text-white">{n}</span></span>)}<span className="text-gray-400">verify p95 {r?.verifyMs?.p95 ?? '—'} ms</span></div>
            <ul className="mt-3 grid gap-1 text-xs text-gray-300 sm:grid-cols-2">{Object.entries(r?.topCodes || {}).map(([c, n]) => <li key={c} className="flex justify-between rounded bg-gray-800/40 px-2 py-1"><span className="font-mono">{c}</span><span className="tabular-nums">{n}</span></li>)}</ul>
          </section>
          <div className="grid gap-4 md:grid-cols-2">
            <Counts title="Operators" counts={data.operators} />
            <Counts title="KYB queue" counts={data.kybQueue} />
            <Counts title="Agents" counts={data.agents} />
            <Counts title="Keys" counts={data.keys} />
            <Counts title="Principal credentials" counts={data.credentials} />
            <Counts title="Mandates" counts={data.mandates} />
          </div>
        </>
      )}
    </div>
  )
}
```

`src/pages/kya/KyaOperators.jsx`:

```jsx
// src/pages/kya/KyaOperators.jsx — Operators + KYB queue (spec §10, K1; admin). KYB codes recommend; the analyst decides.
import { Fragment, useEffect, useState } from 'react'
import { Building2 } from 'lucide-react'
import KyaReviewerBar from '../../components/kya/KyaReviewerBar'
import AnalystActionForm from '../../components/kya/AnalystActionForm'
import { kyaAdmin, hasAdminToken } from '../../components/kya/kyaApi'
import { STATUS_CLASS, ACTIONS_FOR, codesText, errorText } from '../../components/kya/kyaFormat'
import { fmtTime } from '../../components/ato/atoFormat'

const FILTERS = ['pending', 'active', 'restricted', 'suspended', 'all']

function Detail({ operatorId, onChanged }) {
  const [d, setD] = useState(null)
  const [error, setError] = useState(null)
  const [tick, setTick] = useState(0)
  useEffect(() => { let live = true; kyaAdmin(`/operators/${operatorId}`).then(x => { if (live) setD(x) }).catch(e => { if (live) setError(errorText(e)) }); return () => { live = false } }, [operatorId, tick])
  if (error) return <p className="text-xs text-red-300">{error}</p>
  if (!d) return <p className="text-xs text-gray-500">Loading…</p>
  const o = d.operator
  return (
    <div className="space-y-3 rounded-lg bg-gray-950/60 p-3 text-xs text-gray-300">
      <div>KYB {o.kyb?.version}: <span className="font-semibold text-white">{o.kyb?.recommendation}</span> · codes {codesText(o.kyb?.codes)} · checked {fmtTime(o.kyb?.checkedAt)}</div>
      {o.pendingApproval && <div className="text-amber-300">Waiting for a second reviewer: {o.pendingApproval.action} approved by {o.pendingApproval.reviewerId} at {fmtTime(o.pendingApproval.at)}</div>}
      {(ACTIONS_FOR[o.status] || []).length > 0 && <AnalystActionForm actions={ACTIONS_FOR[o.status]} pathFor={(a) => `/operators/${o.operatorId}/${a}`} onDone={() => { setTick(t => t + 1); onChanged() }} />}
      <div>Agents {d.agents.length} · keys {d.keys.length} ({d.keys.map(k => `${k.role === 'operator_root' ? 'root' : 'agent'} ${k.status}`).join(', ') || 'none'})</div>
      <ul className="space-y-1">{o.history.map((h, i) => <li key={i} className="font-mono text-gray-400">{fmtTime(h.at)} {h.action} by {h.reviewerId}{h.firstReviewerId ? ` (first ${h.firstReviewerId})` : ''} · {h.reasonCode}</li>)}</ul>
    </div>
  )
}

export default function KyaOperators() {
  const [filter, setFilter] = useState('pending')
  const [rows, setRows] = useState(null)
  const [open, setOpen] = useState(null)
  const [error, setError] = useState(null)
  const [refresh, setRefresh] = useState(0)
  useEffect(() => {
    if (!hasAdminToken()) return
    let live = true
    setRows(null)
    kyaAdmin(`/operators?limit=200${filter === 'all' ? '' : `&status=${filter}`}`).then(d => { if (live) { setRows(d.operators); setError(null) } }).catch(e => { if (live) setError(errorText(e)) })
    return () => { live = false }
  }, [filter, refresh])
  return (
    <div className="space-y-6">
      <div className="flex items-center gap-3">
        <Building2 className="h-7 w-7 text-rose-400" />
        <div>
          <h1 className="text-2xl font-bold text-white">Agents (KYA) — Operators &amp; KYB queue</h1>
          <p className="text-sm text-gray-400">Operators apply with a root key and stay pending until an analyst activates them. KYB is simulated and deterministic (synthetic registry, sanctions list and domain ages); its codes only recommend. Suspension and platform key revocation are analyst-only.</p>
        </div>
      </div>
      {!hasAdminToken() ? <p className="text-sm text-gray-500">Operators need the admin token. Save it on the Review Queue page first.</p> : (
        <>
          <KyaReviewerBar />
          <div className="flex flex-wrap gap-1">{FILTERS.map(f => <button key={f} type="button" onClick={() => setFilter(f)} className={`rounded-md px-2 py-1 text-xs ${filter === f ? 'bg-indigo-500/30 text-white' : 'text-gray-400 hover:text-white'}`}>{f}</button>)}</div>
          {error && <p className="text-sm text-red-300">{error}</p>}
          <section className="overflow-x-auto rounded-xl border border-gray-800 bg-gray-900/60">
            <table className="min-w-full text-left text-xs text-gray-300">
              <thead className="text-gray-500"><tr><th className="px-3 py-2">Operator</th><th>Status</th><th>Country</th><th>KYB</th><th>Codes</th><th>Second review</th><th>Applied</th></tr></thead>
              <tbody>
                {(rows || []).map(o => (
                  <Fragment key={o.operatorId}>
                    <tr className="cursor-pointer border-t border-gray-800 hover:bg-gray-800/40" onClick={() => setOpen(open === o.operatorId ? null : o.operatorId)}>
                      <td className="px-3 py-2 font-mono">{o.operatorId}</td>
                      <td><span className={`rounded px-2 py-0.5 ${STATUS_CLASS[o.status] ?? ''}`}>{o.status}</span></td>
                      <td>{o.country ?? '—'}</td><td>{o.kyb?.recommendation ?? '—'}</td><td className="font-mono">{codesText(o.kyb?.codes)}</td>
                      <td>{o.pendingApproval ? `waiting (${o.pendingApproval.reviewerId})` : '—'}</td><td>{fmtTime(o.createdAt)}</td>
                    </tr>
                    {open === o.operatorId && <tr><td colSpan={7} className="px-3 pb-3"><Detail operatorId={o.operatorId} onChanged={() => setRefresh(x => x + 1)} /></td></tr>}
                  </Fragment>
                ))}
                {rows && rows.length === 0 && <tr><td colSpan={7} className="px-3 py-4 text-gray-500">No operators with this status.</td></tr>}
              </tbody>
            </table>
          </section>
        </>
      )}
    </div>
  )
}
```


`src/pages/kya/KyaAgents.jsx`:

```jsx
// src/pages/kya/KyaAgents.jsx — Agents & Keys (spec §10, K1; admin). Keys show their reference, role, status and validity;
// public keys only on the admin key directory. Platform revocation is analyst-only.
import { Fragment, useEffect, useState } from 'react'
import { KeySquare } from 'lucide-react'
import KyaReviewerBar from '../../components/kya/KyaReviewerBar'
import AnalystActionForm from '../../components/kya/AnalystActionForm'
import { kyaAdmin, hasAdminToken } from '../../components/kya/kyaApi'
import { STATUS_CLASS, errorText } from '../../components/kya/kyaFormat'
import { fmtTime } from '../../components/ato/atoFormat'

export default function KyaAgents() {
  const [agents, setAgents] = useState(null)
  const [error, setError] = useState(null)
  const [refresh, setRefresh] = useState(0)
  useEffect(() => {
    if (!hasAdminToken()) return
    let live = true
    kyaAdmin('/agents?limit=200').then(d => { if (live) { setAgents(d.agents); setError(null) } }).catch(e => { if (live) setError(errorText(e)) })
    return () => { live = false }
  }, [refresh])
  return (
    <div className="space-y-6">
      <div className="flex items-center gap-3">
        <KeySquare className="h-7 w-7 text-rose-400" />
        <div>
          <h1 className="text-2xl font-bold text-white">Agents (KYA) — Agents &amp; Keys</h1>
          <p className="text-sm text-gray-400">Each agent signs with Ed25519 keys its operator registered. A rotated key keeps working only inside its overlap window; a revoked key stops at once. Verification uses the key status at the request's created time.</p>
        </div>
      </div>
      {!hasAdminToken() ? <p className="text-sm text-gray-500">Agents and keys need the admin token. Save it on the Review Queue page first.</p> : (
        <>
          <KyaReviewerBar />
          {error && <p className="text-sm text-red-300">{error}</p>}
          <section className="overflow-x-auto rounded-xl border border-gray-800 bg-gray-900/60">
            <table className="min-w-full text-left text-xs text-gray-300">
              <thead className="text-gray-500"><tr><th className="px-3 py-2">Agent</th><th>Operator</th><th>Purpose</th><th>Categories</th><th>Key</th><th>Status</th><th>Valid</th><th>Action</th></tr></thead>
              <tbody>
                {(agents || []).map(a => (
                  <Fragment key={a.agentId}>
                    {(a.keys.length ? a.keys : [null]).map((k, i) => (
                      <tr key={`${a.agentId}-${k?.keyRef ?? 'none'}`} className="border-t border-gray-800">
                        <td className="px-3 py-2 font-mono">{i === 0 ? a.agentId : ''}</td><td className="font-mono">{i === 0 ? a.operatorId : ''}</td>
                        <td>{i === 0 ? a.purpose : ''}</td><td>{i === 0 ? a.categories.join(', ') : ''}</td>
                        <td className="font-mono">{k?.keyRef ?? '—'}</td>
                        <td>{k ? <span className={`rounded px-2 py-0.5 ${STATUS_CLASS[k.status] ?? ''}`}>{k.status}</span> : '—'}</td>
                        <td>{k ? `${fmtTime(k.validFrom)} → ${fmtTime(k.validTo)}${k.overlapUntil ? ` (overlap until ${fmtTime(k.overlapUntil)})` : ''}` : '—'}</td>
                        <td>{k && k.status !== 'revoked' ? <AnalystActionForm actions={['revoke']} pathFor={() => `/keys/${k.keyRef}/revoke`} onDone={() => setRefresh(x => x + 1)} /> : null}</td>
                      </tr>
                    ))}
                  </Fragment>
                ))}
                {agents && agents.length === 0 && <tr><td colSpan={8} className="px-3 py-4 text-gray-500">No active agents.</td></tr>}
              </tbody>
            </table>
          </section>
        </>
      )}
    </div>
  )
}
```

`src/pages/kya/KyaMandates.jsx`:

```jsx
// src/pages/kya/KyaMandates.jsx — Mandates (spec §10, K1; admin, masked principal). Principals sign the scope; each agent
// checkout reserves against the cumulative cap under a lock; a principal can revoke at once.
import { useEffect, useState } from 'react'
import { FileSignature } from 'lucide-react'
import { kyaAdmin, hasAdminToken } from '../../components/kya/kyaApi'
import { STATUS_CLASS, fmtCents, spentRatio, errorText } from '../../components/kya/kyaFormat'
import { fmtTime } from '../../components/ato/atoFormat'

export default function KyaMandates() {
  const [status, setStatus] = useState('active')
  const [rows, setRows] = useState(null)
  const [error, setError] = useState(null)
  useEffect(() => {
    if (!hasAdminToken()) return
    let live = true
    setRows(null)
    kyaAdmin(`/mandates?status=${status}&limit=200`).then(d => { if (live) { setRows(d.mandates); setError(null) } }).catch(e => { if (live) setError(errorText(e)) })
    return () => { live = false }
  }, [status])
  return (
    <div className="space-y-6">
      <div className="flex items-center gap-3">
        <FileSignature className="h-7 w-7 text-rose-400" />
        <div>
          <h1 className="text-2xl font-bold text-white">Agents (KYA) — Mandates</h1>
          <p className="text-sm text-gray-400">Principal-signed spending mandates (simulated passkeys). Principals are shown masked; scopes list the categories or the number of counterparties. Reservations are never released in K1 (no checkout outcome yet).</p>
        </div>
      </div>
      {!hasAdminToken() ? <p className="text-sm text-gray-500">Mandates need the admin token. Save it on the Review Queue page first.</p> : (
        <>
          <div className="flex gap-1">{['active', 'revoked'].map(s => <button key={s} type="button" onClick={() => setStatus(s)} className={`rounded-md px-2 py-1 text-xs ${status === s ? 'bg-indigo-500/30 text-white' : 'text-gray-400 hover:text-white'}`}>{s}</button>)}</div>
          {error && <p className="text-sm text-red-300">{error}</p>}
          <section className="overflow-x-auto rounded-xl border border-gray-800 bg-gray-900/60">
            <table className="min-w-full text-left text-xs text-gray-300">
              <thead className="text-gray-500"><tr><th className="px-3 py-2">Mandate</th><th>Principal</th><th>Agent</th><th>Status</th><th>Per purchase</th><th>Spent / cap</th><th>Scope</th><th>Expires</th></tr></thead>
              <tbody>
                {(rows || []).map(m => (
                  <tr key={m.mandateId} className="border-t border-gray-800">
                    <td className="px-3 py-2 font-mono">{m.mandateId}</td><td className="font-mono">{m.principal ?? '—'}</td><td className="font-mono">{m.agentId}</td>
                    <td><span className={`rounded px-2 py-0.5 ${STATUS_CLASS[m.status === 'active' ? 'active' : 'revoked']}`}>{m.status}</span></td>
                    <td>{fmtCents(m.scope.perPurchaseCapCents, m.scope.currency)}</td>
                    <td><div className="flex items-center gap-2"><div className="h-1.5 w-24 rounded bg-gray-800"><div className="h-1.5 rounded bg-indigo-400" style={{ width: `${Math.round(spentRatio(m.spentCents, m.scope.cumulativeCapCents) * 100)}%` }} /></div><span className="tabular-nums">{fmtCents(m.spentCents, m.scope.currency)} / {fmtCents(m.scope.cumulativeCapCents, m.scope.currency)}</span></div></td>
                    <td>{m.scope.categories.length ? m.scope.categories.join(', ') : `${m.scope.counterpartyCount} counterparties`}</td>
                    <td>{fmtTime(m.expiresAt)}</td>
                  </tr>
                ))}
                {rows && rows.length === 0 && <tr><td colSpan={8} className="px-3 py-4 text-gray-500">No mandates with this status.</td></tr>}
              </tbody>
            </table>
          </section>
        </>
      )}
    </div>
  )
}
```

- [ ] **Step 5: Routes and sidebar.** `src/App.jsx`: after `import PaymentsBenchmark from './pages/payments/PaymentsBenchmark'` (`:22`) add the four imports (`KyaOverview`, `KyaOperators`, `KyaAgents`, `KyaMandates` from `./pages/kya/…`); after the `/payments/benchmark` route (`:244`) add `<Route path="/kya" element={<KyaOverview />} />`, `<Route path="/kya/operators" element={<KyaOperators />} />`, `<Route path="/kya/agents" element={<KyaAgents />} />`, `<Route path="/kya/mandates" element={<KyaMandates />} />`. `src/components/Layout.jsx`: after `{ name: 'Payments Benchmark', href: '/payments/benchmark' }` (`:155`, gains a comma) add `{ name: 'KYA Overview', href: '/kya' }`, `{ name: 'KYA Operators', href: '/kya/operators' }`, `{ name: 'KYA Agents & Keys', href: '/kya/agents' }`, `{ name: 'KYA Mandates', href: '/kya/mandates' }`.

- [ ] **Step 6: Run** — `npx vitest run backend/services/kya/__tests__/ui-kya-format.test.js` → PASS (4); `npx vite build` → exit 0; the full unit command.

- [ ] **Step 7: Commit**

```bash
git add src/components/kya src/pages/kya src/App.jsx src/components/Layout.jsx backend/services/kya/__tests__/ui-kya-format.test.js
git commit -m "feat(kya): KYA Overview, Operators + KYB queue, Agents & Keys and Mandates pages under Trust & Safety

Co-Authored-By: Claude Opus 5.6 <noreply@anthropic.com>"
```

---

### Task 14a: Integration test on the production stack, the CLAUDE.md "Know Your Agent — identity & credentials (K1)" section, full unit verification

**Amendments (controller, 2026-12-23; binding, they override the code and text below where they differ):**
- N29: (a) every row the suite creates, inside or outside the plan, carries its run id; (b) `afterAll` cleans up even when `beforeAll` failed half-way; (c) kept KYA runs are the distinct run ids in `kya_operators` other than the suite's own, compared before and after; (d) two more cases: the same `checkoutRef` with another counterparty is `idempotency_conflict`, and neither forged requests naming a victim's key nor 125 copies of one captured request lock the victim out on real Redis.
- The integration plan uses `minutes: 10, speed: 10` (60 real seconds), not speed 30: at speed 30 about 60 ms per request already exceeds the safe lag. It applies Task 12's lag guard and fails as `lag_exceeded`, never as a detection failure; test timeouts allow for the longer run.
- UI follow-ups from the Task 13 re-review, in their own commit: (a) `AnalystActionForm.jsx` clears an open confirmation when another action of that operator starts, so that it neither reappears nor takes the focus from the result; (b) the pager stays mounted while a page loads or fails, so that Previous/Next keep keyboard focus and a failed page can be left; (c) the root-key confirmation also says that the operator's agent keys keep working, including any registered with a stolen root key, and that suspending the operator stops them.
- CLAUDE.md also documents: revoking a root key ends that operator's key management and leaves its agent keys valid; reinstating does not check the root key; the pending queue shows the 200 longest-waiting, the signed-request list the newest 100; a page left during an action loses its note; a key with unreadable validity dates is refused by the verifier but shown with its stored status.
- In a separate first commit: the offline evaluation (`evaluation/kya/floor-eval.js`) compares each answer with its request row through the shared scoring, as the CLI does, instead of counting rows; an attack answered refused but logged verified must fail it. Correct the header comment of `score.js`.
- `writeLabels` takes the run's `{ problems }` (Task 12): pass them, and score with the shared `simulator/score.js`, so that the suite, the CLI and `kya:floor-live` reach one verdict. The CLI exits 2 when a complete run misses the floor.
- CLAUDE.md known limits, besides N2: a credential revocation can land just before a reservation write; a verified request can be missing from the log (`logFailed`); a database write that never settles holds its mandate lock; other active operators of a suspended company are not touched; a first approver may predate a suspension; KYA stays off until a restart when the boot probe fails; the monitor drains one event per 3 s during a store outage; `/overview` reads every registry row (at most 4 connections, 15 s back-off, 503 until a restart if a read never settles); what still separates simulated attacks from benign traffic (dead-key attacks lean late, the `whoami` share in 10-minute runs); the Orchard and Cedar fixture domains stop being young on 2027-02-18 and 2027-03-10.
- N2, CLAUDE.md known limits: expiry and rotation are judged at `created`, so an old key can sign for up to 60 s longer; revoke a compromised key, do not rotate it.

**Implementer:** opus. Writes the integration test but never runs it (controller only, 14b). Runs the full unit commands and `npx vite build`.

**Files:**
- Create: `backend/services/kya/__tests__/helpers/gateway-guard.js`, `backend/services/kya/__tests__/kya-1.integration.js`
- Modify: `package.json` (`"test:integration:kya": "vitest run --config vitest.integration.config.js backend/services/kya"`), `CLAUDE.md` (new section after "Payments — intelligence (P4)", which starts at `CLAUDE.md:1862`)

**Interfaces:**
- Consumes: everything above; `buildKyaServices`, `loadIngressConfig`, the three routers, `kyaRawBodyParsers`; `getDbOps`, `initializeDb`, `getDbBackendType` (database factory); `getStreamingBackend`, `getStreamingBackendType` (streaming factory); `getRedisClient`, `isRedisAvailable`, `closeRedis` (`redis-client.js`); `getEventBus` (`gateway/websocket/event-bus.js:244`); `snapshotSafety`, `countTables` (`services/ato/__tests__/helpers/stack.js:20,31`); `planRun`, `runPlan`, `httpTransport`, `createHttpAnalyst`, `GroundTruthStore`, `cleanupRun`, `countRunRows`, `simRunIdFor`; `scoreOutcomes`; `KYA_KEPT_SEEDS`, `KYA_IT_DEFAULT_SEED`, `KYA_FLOOR_SEEDS`, `assertK1Seed`.
- Produces: `kya-1.integration.js` (summary lines prefixed `[kya-1]`), `assertKyaGatewayStopped({ streaming, suite, port?, fetchImpl?, timeoutMs? })`, the CLAUDE.md section.

- [ ] **Step 1: The gateway guard** — `__tests__/helpers/gateway-guard.js` (KYA's own: tests import no Payments helper, ruling 2):

```js
// backend/services/kya/__tests__/helpers/gateway-guard.js — the "gateway stopped" precondition of the KYA integration suite,
// checked instead of assumed (the P3 final-review lesson): a running gateway serves the same ingress, consumes kya.* through
// the production group and holds its own per-mandate locks. Throws unless /api/kya/status refuses the connection and the
// production KYA consumer groups have no members.
import { KYA_REQUESTS_TOPIC, KYA_REGISTRY_TOPIC, MONITOR_GROUP } from '../../constants.js';

const kafkaGroupOf = (g, t) => `${g}-${t.replace(/\./g, '-')}`;
export const GATEWAY_KYA_GROUPS = Object.freeze([kafkaGroupOf(MONITOR_GROUP, KYA_REQUESTS_TOPIC), kafkaGroupOf(MONITOR_GROUP, KYA_REGISTRY_TOPIC)]);
const causeCodes = (err) => [err?.code, err?.cause?.code, ...(Array.isArray(err?.cause?.errors) ? err.cause.errors.map(e => e?.code) : [])].filter(Boolean);

export async function assertKyaGatewayStopped({ streaming, suite, port = process.env.PORT || 3001, fetchImpl = fetch, timeoutMs = 3000 }) {
  const url = `http://127.0.0.1:${port}/api/kya/status`;
  const fail = (why) => { throw new Error(`${suite}: gateway must be stopped before this suite runs (${why}); stop it and re-run`); };
  let answered = null;
  try { answered = (await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs) })).status; } catch (err) { if (!causeCodes(err).includes('ECONNREFUSED')) fail(`${url} did not refuse the connection: ${causeCodes(err)[0] || err?.name || 'error'}`); }
  if (answered !== null) fail(`${url} answered HTTP ${answered}`);
  const admin = streaming?.admin;
  if (!admin || typeof admin.describeGroups !== 'function') fail('no Kafka admin client to check the production consumer groups');
  const { groups = [] } = await admin.describeGroups([...GATEWAY_KYA_GROUPS]);
  const busy = groups.filter(g => Array.isArray(g?.members) && g.members.length > 0).map(g => g.groupId);
  if (busy.length) fail(`production consumer group(s) still have members: ${busy.join(', ')}`);
}
```

- [ ] **Step 2: Write the integration test** — `kya-1.integration.js`. Preconditions in `beforeAll` (each failure throws a clear message before anything is produced): `assertKyaGatewayStopped`; `DB_BACKEND=postgres` (`getDbBackendType()`), `STREAMING_BACKEND=kafka`, `CACHE_BACKEND=redis` and Redis `PING` = `PONG`; every `kya_*` table counts (else "apply migration 030"); seed `KYA_IT_SEED` (default `KYA_IT_DEFAULT_SEED` 3047) passes `assertK1Seed` and is neither a kept seed (`KYA_KEPT_SEEDS`) nor a floor seed (refuse otherwise); a test-only hash key `'c5'.repeat(32)` (never the `.env` key); run id `simRunIdFor(seed, anchor)` with anchor = now floored to the minute; plan `planRun({ runId, seed, minutes: 10, speed: 30 })` (20 real seconds).

  Snapshots at start: `snapshotSafety(db)` (policies, modes, manifests, controls); `countTables` of `pay_checkouts`, `pay_scores`, `pay_actions`, `pay_disputes`, `pay_campaigns`, `financial_ledger`, `risk_events`, `cases`, `auth_events`, `ato_actions`, `ato_campaigns`, `sellers`, `safety_verdicts`, `safety_audit_log` and the seven `kya_*` tables; `countRunRows` of every `KSIM-3030_*` / `KSIM-3031_*` run found in `kya_operators` (kept KYA runs, by prefix) and the `pay_checkouts` counts of the four Payments kept runs; Redis `DBSIZE`.

  Wiring (in process, exactly as boot composes it): `buildKyaServices({ getDb: getDbOps, secret: TEST_KEY, origin, config: loadIngressConfig(), getStreaming: () => streaming, getRedis: getRedisClient, isRedisAvailable, getAudit: () => auditCollector })` where `auditCollector.record` pushes into an array (no permanent audit entries from the suite); an Express app with `kyaRawBodyParsers()`, `express.json()`, the ingress, analyst (stub reviewer store with two test tokens) and `/api/kya` routers on `127.0.0.1:0`; set `built.verifier.origin` to the listening origin; a test consumer `streaming.createConsumerGroup('kya-it-<tag>', topic)` on both topics, created and polled until `_kafkaConsumer` is set (the P1 `waitForConsumerReady` pattern) **before** the run; a `getEventBus().subscribe('*', …)` probe.

  Cases (each `it`):
  1. **The floor live on the production stack:** `runPlan` with the real clock (`toTime = start + at / 30`), the HTTP analyst and `built.services.principals`; `scoreOutcomes(plan, outcomes)`: `problems` empty, `floorHeld`, `allExpected`, every benign step verified; log `[kya-1] floor …` with per-attack codes and the verifier's `verifyMs` p50/p95.
  2. **Replay across real Redis:** take one verified checkout's sent request and resend it → `invalid`, `['replay']`; `PTTL` of its nonce key (`kya:nonce:v1:knc_…`, built with the test hasher from `keyid:nonce`) is in (0, 70000]; a `SCAN` of `kya:*` finds no key containing a raw nonce, key id, IP or `BYR-`.
  3. **Redis unavailable → never verified:** a second `buildKyaServices` with `isRedisAvailable: () => false` on the same Postgres: a freshly signed `whoami` of an activated agent answers `unverified`, `['replay_check_unavailable']`.
  4. **The cumulative cap on Postgres:** a fresh mandate (cap 1000, per purchase 500) of an active agent; 40 parallel HTTP checkouts of 30 cents → exactly 33 `reservation_ok`, the stored `spentCents` 990.
  5. **At rest:** every `kya_*` row of the run has only its `STORE_FIELDS` keys (ground truth: its own keys); no row contains a `BYR-` id (masks `BYR-…` allowed in `principalMask` only), a legal name of the catalogue, a registry number, a `.test` domain, `"d":`, `PRIVATE KEY`, a dotted IPv4 or a nonce; `kya_requests` rows have no body field.
  6. **Kafka:** every message the test consumer read from `kya.requests` / `kya.registry` has keys ⊆ `REQUEST_EVENT_KEYS` / `REGISTRY_EVENT_KEYS`, and the joined payloads contain no key id, no JWK `x`, no `kpr_` / `knc_` / `kip_` hash, no `BYR-` id and no counterparty id (`SLR-`).
  7. **WebSocket bus:** no bus event carries the run id, `KOP-`, `KAG-`, `KMD-`, `KRQ-`, `KKY-`, `BYR-` or `kya.` (private topics are never bridged).
  8. **Routes:** open `/api/kya/status` and `/api/kya/overview` contain no id pattern of the run and no key id; admin routes without the token → 401.
  9. **Policies and controls:** `snapshotSafety` equals the start (35 policies; TS-ATO `metrics.production` may differ — strip it as P3 did); the audit collector holds exactly the simulated analyst's `kya.operator_activated` / `kya.operator_approval_recorded` entries (one per call, codes only) and `safety_audit_log` count is unchanged.
  10. **Whole tables:** all non-KYA counts equal the start; `kya_*` counts grew by exactly the run's `countRunRows`.
  11. **Cleanup:** write the labels (`GroundTruthStore.writeLabels`), then `cleanupRun({ getDb, runId })` → `countRunRows` all zero; `kya_*` whole-table counts back to the start; kept KYA runs and Payments kept runs unchanged; Redis keys of the run remain until their TTL (≤ 70 s; logged).

  `afterAll`: close the HTTP server, stop the test consumers, unsubscribe the bus probe, run the cleanup if a case failed before 11, `closeRedis()`.

- [ ] **Step 3: CLAUDE.md section** — add "## Know Your Agent — identity & credentials (K1)" after the P4 section, in the P1 style: Spec / plan / ledger line; Scope (verify + log only; no policy, registry 35; does not feed Payments; $0); Migration 030; Core `agent-identity/` (boundary, the RFC 9421 subset and why it is stricter, vectors self-generated, window, key status, reason codes and trust result, mandates); `KYA_HASH_KEY`; the ingress (routes, raw parser, CORS, status codes, rate limits, replay store, response-only codes); operators, KYB data files and codes, the analyst actions, the two-person rule, the six audit types; principals and mandates (channel, canonical form, reservation, never released in K1); Kafka topics and the monitor; identity data (what is stored where; masks; key ids admin-only); simulator (actors, lookalikes, attacks, compressed clock, run ids, reviewer token files, labels after the run, cleanup and what it does not delete); evaluation (floor seeds, smoke seed, write-once, reserved seeds, live floor); API; UI; Env; **Known limits** (at least: simulated agents only and the simulator's own attack templates; the RFC 9421 subset is stricter than the RFC and not a conformance claim; vectors self-generated; single-gateway locks (mandates, registry) and in-memory rate-limit fallback per process; reservations never released; root-key rotation not supported; Redis down → every signed request unverified; an agent with a lagging clock waits up to 60 s after registering a key; KYB domain ages are relative to now and synthetic; audit entries of simulator runs are permanent; Redis keys expire by TTL only; the integration suite publishes to the shared `kya.*` topics while the gateway is stopped, so the restarted gateway's monitor counts those events as `unmatched` (it writes nothing; nothing to clean); malicious operators that pass KYB verify in K1 (behaviour is K3)); Tests (unit command, UI, integration with its preconditions); and a "Real results (14b)" heading whose bullets list what 14b must record (no numbers invented in 14a).

- [ ] **Step 4: Verify (no integration run)**

```bash
npx vitest run   # full suite: compare with the Task 0 baseline, report only NEW failures
<the unit command from Global Constraints>
npx vite build
node --check backend/services/kya/__tests__/kya-1.integration.js
git diff --stat <BASE> -- backend/services/payments backend/agents/core/payment-risk backend/evaluation/payments backend/services/ato backend/agents/core/account-security backend/evaluation/ato backend/agents/specialized/payment-risk-agent.js   # must be empty
```

- [ ] **Step 5: Commit**

```bash
git add backend/services/kya/__tests__/helpers/gateway-guard.js backend/services/kya/__tests__/kya-1.integration.js package.json CLAUDE.md
git commit -m "test(kya): K1 integration suite (floor, replay on Redis, cap on Postgres, private topics, routes, snapshots, cleanup) and the CLAUDE.md K1 section

Co-Authored-By: Claude Opus 5.6 <noreply@anthropic.com>"
```

---

### Task 14b: Live verification (controller only — `KYA_HASH_KEY`, migration, gateway, reviewers, floor evaluation, live runs, WebSocket check, integration)

**Implementer:** controller only. Never `/mode`, `/rollback`, `PATCH`/`POST /policies`, `POST /auto-demotion/run`, `npm run eval:safety`. Secrets never printed (`grep -q`; reviewer tokens in 0600 files, passed by path). Kept runs (Payments four, ATO three, the new `KSIM-3030_…`) survive every step. When the auto-mode classifier refuses a gateway stop / start, ask the user (P4 precedent).

- [ ] **Step 1: Preconditions.** Working tree clean at the 14a commit; Task 0 snapshot files present; `SCRATCH`, `PSQL` as in Task 0; HEAD recorded.
- [ ] **Step 2: `KYA_HASH_KEY` (R14).** `grep -qE '^KYA_HASH_KEY=[0-9a-fA-F]{64}\s*$' .env`. If absent: **stop and ask the user**; on approval append it without printing (`printf 'KYA_HASH_KEY=%s\n' "$(openssl rand -hex 32)" >> .env`). Nothing below runs without it.
- [ ] **Step 3: Migration 030.** Apply `030-kya-identity.pg.sql` twice (second run: notices only); `\d kya_requests` shows the table, its pkey and 4 indexes; every `kya_*` table exists.
- [ ] **Step 4: Gateway boot with the ingress on (command line only).** The user stops the running gateway; start it from the repo root with `KYA_INGRESS_ENABLED=true` in the process environment (not in `.env`). Expect `[kya] core on (ingress on; replay store …; monitor on)` and unchanged `[safety]`, ATO and `[payments]` lines (the replay-store part may say "redis not ready yet" while ioredis is still connecting at that instant; `/api/kya/status` `replayStore.available` must read `true` before Step 6). Snapshot policies / modes / manifests / controls: byte-identical with Task 0 (35 rows; TS-ATO `metrics.production` may differ); `safety_audit_log` unchanged by the boot; `kya.requests` and `kya.registry` exist (`kafka-topics --list`). `/api/kya/status` → core on, ingress on, no key id in the body.
- [ ] **Step 5: Reviewers.** Use two existing per-reviewer token files if the controller holds them; else `npm run safety:reviewers -- --command add --id kya1-a --out "$SCRATCH/kya1-a.token"` and the same for `kya1-b` (two permanent `reviewer.added` entries; recorded).
- [ ] **Step 6: The floor evaluation (once, write-once).** `npm run kya:evaluate-floor` → `backend/evaluation/kya/reports/kya-floor-3011-3016.json`; record `floorHeld`, `allExpected`, totals, per-attack codes, benign by lookalike, malicious-operator counts, verify p50/p95; whole-table counts and Redis `DBSIZE` unchanged by it (offline); commit `eval(kya): K1 cryptographic floor on 3011-3016 (run once, write-once)`.
- [ ] **Step 7: Live kept run.** `npm run kya:simulate -- --seed 3030 --reviewer-tokens "$SCRATCH/kya1-a.token,$SCRATCH/kya1-b.token"` (20 simulated minutes at speed 10 ≈ 2 real minutes). Record: the CLI's verdict counts and analyst stats; `npm run kya:floor-live -- --run-id KSIM-3030_<ts>` (floorHeld, allExpected, per-attack codes, benign refusals, malicious-operator counts, **verify p50/p95 on Postgres + Redis — spec target p95 < 10 ms, recorded whatever it is**); `/api/kya/status` (verifier counts, `rateLimited` (expected 0), replay store claimed / seen / unavailable, rate limits on redis, publisher published / failed, monitor matched / unmatched); `/api/kya/overview?hours=1` (counts); `redis-cli --scan --pattern 'kya:*' | wc -l` and two sampled `PTTL`s (≤ 70000 / ≤ 20000) with key shapes (hash prefixes only); audit entries by type since Task 0 (`kya.operator_activated`, `kya.operator_approval_recorded`: one per analyst call).
- [ ] **Step 8: Analyst spot checks (through the API, the two reviewer tokens).** On one benign operator of the kept run: restrict → `kya.operator_restricted`; reinstate (one reviewer) → `kya.operator_reinstated`; suspend → reinstate with reviewer A (`pendingSecondReview: true`, `kya.operator_approval_recorded`) then reviewer B (`kya.operator_reinstated`); revoke one agent key on the platform's initiative → `kya.key_revoked`; the same reviewer twice → `409 second_reviewer_required`; without the reviewer token → `401 reviewerRequired`. Each call exactly one audit entry (listed by seq).
- [ ] **Step 9: WebSocket check and cleanup.** A `*` subscriber (the P1 13b script) during a second run (`--seed 3031`): 0 matches for `KOP-`, `KAG-`, `KMD-`, `KRQ-`, `KKY-`, `KPC-`, `BYR-`, `KSIM-3031`, `kya.`. Then `npm run kya:simulate -- --cleanup KSIM-3031_<ts> --include-kept`; `--status` all zero.
- [ ] **Step 10: Integration.** The user stops the gateway (the guard enforces it): `npm run test:integration:kya`; record the `[kya-1]` lines. Restart the gateway with `KYA_INGRESS_ENABLED=true`; note the monitor's `unmatched` (the re-read integration events; nothing to clean).
- [ ] **Step 11: End snapshots.** Policies (35) byte-identical, modes, manifests, controls identical; non-KYA whole-table counts unchanged (`pay_*`, `financial_ledger`, `risk_events`, `cases`, `auth_events`, `ato_*`, `sellers`, `safety_verdicts`); Payments and ATO kept runs' counts unchanged; `kya_*` = the kept run 3030's rows only; `safety_audit_log` grew only by the entries of Steps 5, 7 and 8; full `npx vitest run` equals the baseline.
- [ ] **Step 12: Results.** Fill "Real results (14b)" in CLAUDE.md with every number above (migration indexes, boot lines, floor report, live floor and latency, status, Redis, Kafka, audit entries by type, WebSocket check, integration, snapshots, $0 spent) and commit `docs(kya): record K1 real results (…)`. The gateway is left running with the user's chosen ingress setting (default off).

---

## Self-review (done while writing; fixed inline)

**1. Spec coverage.** Every coverage-table row maps to code and tests: §4 tables (Task 1) and identity data (Tasks 2, 5, 7–10, 12, 14a: whitelisting stores, keyed hashes, masks, code-only events, the leakage and label-wall tests); §5 signing / replay / key lifecycle / mandates / trust result / ingress (Tasks 3, 4, 6–9); §1 latency (Tasks 3, 12, 14b); R5/R6 operators, KYB and analyst actions (Tasks 6, 10, 14b Step 8); §8 simulator (Tasks 11–12); §11 seeds and the floor (Task 12, 14b Step 6); §10 pages (Task 13); §12 boundaries (Tasks 2, 5, 11, 14a `git diff --stat`). Out of K1 by R2 and explicitly absent: `kya_verifications`, `kya_actions`, `KYA_PACK`, forwarding to Payments, hijack detection, risk events.

**2. Placeholder scan.** No "TBD" / "implement later". Every production module and every unit test is given in full; the code of Tasks 2–12 (core, services, simulator, evaluation, all unit tests) was materialised and run in a scratch copy outside the repository while writing (112 passing tests across 19 files, the floor smoke on 9311–9313 and a real-clock run of the live time mapping at speeds 10, 20 and 30 against an in-process stack; nothing committed), except the tests that need the repository's own file tree (`import-boundary`, `domain-separation`, `label-wall`, `gateway-wiring`, the gateway suite edits) and the two `registry.test.js` cases that pass only after Task 6 Step 5 edits `audit-log.js`. The UI files of Task 13 were syntax-checked with esbuild (not rendered, not built with Vite); the integration suite (Task 14a, described case by case with exact assertions, as P4 14a did) was not run while writing. The CLAUDE.md "Real results" bullets are filled by 14b from measured numbers.

**3. Type and name consistency.** `testKey` / `rawOf` / `joinedOf` (Task 2 helper) are the only test-key helpers; `parseSignedRequest` returns `{ codes, parsed }` everywhere (Tasks 3, 8); `keyStatusCodes(key, { createdMs })` (Task 3) is what the verifier calls; `scopeCodes` / `reserveSpend` (Task 4) are what `MandateService.reserve` calls; `KyaError` (Task 6) is what `PrincipalService` throws and `analyst-api.js` maps by `name`; `nonceStore.claim(hash, ttl) → 'claimed' | 'seen' | 'unavailable'` is the one contract of `RedisNonceStore`, `MemoryNonceStore` and the Task 7 stub; `buildKyaServices` (Task 9) is used by boot, the offline replay (Task 12) and the integration suite (Task 14a); the runtime shape (Task 9) is what `api.js`, `analyst-api.js` and `ingress.js` read; `FLOOR_SEEDS` / `isReservedSeed` (simulator) are pinned equal to `KYA_FLOOR_SEEDS` / `isReservedForLaterPhases` (evaluation) by `floor-eval.test.js`; `ANALYST_REASONS` (backend) is pinned equal to the UI copy by `ui-kya-format.test.js`.

## Open questions for the controller

- Ruling 3 covers `signature-agent` and accepts only the canonical serialisation. Accept, or relax to "any parameter order" (the base would then use the received serialisation; no K1 client needs it).
- Ruling 16 makes the K1 "Kafka ingestion" a write-nothing consistency monitor. Accept, or drop the consumer until K2 (`KYA_STREAM_MONITOR=false` already allows that at run time).
- Ruling 2 copies four small Payments helpers into KYA. Accept, or schedule (with the user) a later move of the keyed lock, status whitelist and poll loop into `shared/`.
