# Know Your Agent (KYA) — Agentic Commerce Identity, Mandates and Liability — Design

**Date:** 2026-12-19
**Status:** Approved in brainstorming (scope, credentials, integration, threats, approach 1 with four phases), pending spec review
**Branches:** `feature/kya-1` … `feature/kya-4` (one per phase, stacked after `feature/payments-4`, each merged on the user's decision)
**Program context:** Fourth deep sub-project, after:
1. AI Trust & Safety — `docs/superpowers/specs/2026-12-05-ai-trust-safety-design.md` (merged)
2. ATO — `docs/superpowers/specs/2026-12-12-ato-design.md` (merged)
3. Payments Risk — `docs/superpowers/specs/2026-12-16-payments-risk-design.md` (P1 merged; P2–P4 on branches)
4. **Know Your Agent** (this spec, phases K1 … K4; feeds Payments risk, uses the P3 dispute and ledger lifecycle)

---

## 1. Goals

AI shopping agents browse and buy on the marketplace on behalf of buyers. KYA answers, for every agent request and every agent-initiated checkout:

| Question | Answered by |
|---|---|
| **Who built and runs this agent?** | Operator registry with business verification (KYB), reputation and status |
| **Is this request really from that agent?** | Ed25519 keys registered per agent; every request signed (HTTP Message Signatures, RFC 9421 shape); replay protection |
| **Did a buyer authorise this purchase?** | Buyer-signed mandate: spend cap, merchant/category scope, expiry, revocation; checked per checkout |
| **Is the agent behaving like itself and its buyer's intent?** | Hijack detection (prompt injection on pages the agent read; purchase outside stated intent), behaviour features, agent-farm detection |
| **Who carries the loss when an agent purchase is disputed?** | Mandate and signature evidence in representment; liability assigned to buyer, operator or platform in the ledger |

There is no real agent network. KYA protects a **simulated, production-shaped agent layer**: real cryptography (Node `crypto` Ed25519; no new dependency), real HTTP ingress on the gateway, real tables, real Kafka, real Redis/Neo4j, real LLM where an LLM is used, fed by a seeded simulator of operators, agents, keys, buyers, mandates and attacks with ground-truth labels. Offline, reproducible, $0 by default.

### Success criteria
- **Cryptographic floor (hard, test-enforced, also measured live):** 0 accepted requests with a forged signature, wrong key, revoked or expired key, replayed nonce, or a timestamp outside the window. A signature is never "probably valid".
- **Mandates:** 0 out-of-scope agent checkouts classified as in-scope (over cap, wrong merchant/category, expired, revoked, cumulative spend exceeded under concurrency).
- Verification p95 < 10 ms (signature + key lookup + mandate check, excluding the optional LLM path).
- KYA's result feeds the Payments score as versioned features; scores of non-agent checkouts are byte-identical to before (test-enforced).
- KYA actions are policies in the existing registry, created in `shadow`, promoted only by the user. Operator suspension, key revocation on the platform's initiative, and liability assignment against an operator are analyst-only.
- Hijack detection, agent-farm detection and the model are measured on held-out seeds with honest precision on benign lookalikes; friendly-fraud dispute win rate is reported with vs without mandate evidence.

### Non-goals
- A real agent protocol deployment, real wallets, real passkeys or real card networks; claims of conformance to any external standard (all external identifiers are marked `unverified` unless verified against a repo source).
- Governing the platform's own 23 internal agents (that is the AI T&S containment layer).
- Seller-side agents (possible later extension; the core is domain-neutral so it carries over).
- Automatic operator suspension, key revocation by the platform, refunds or liability postings.
- Modifying ATO code or `payment-risk-agent.js`; changing Payments behaviour for non-agent checkouts.

---

## 2. Phases

| Phase | Delivers | Paid budget |
|---|---|---|
| **K1 Identity & credentials** | Migrations; operator registry + KYB checks + analyst activation; agents and Ed25519 keys (register, rotate, revoke, validity windows); signed agent ingress route (RFC 9421-shaped, Ed25519) with nonce/timestamp replay protection; buyer credentials and buyer-signed mandates (create, scope, spend tracking, revoke); simulator (operators, agents, buyers, mandates, benign agent shopping, impersonation/replay/forgery attacks); Kafka ingestion; Overview, Operators, Agents & Keys, Mandates pages | $0 |
| **K2 Verification → Payments** | Per-checkout KYA result (signature, key, mandate scope, operator standing) as versioned Payments features + a `kya` reason family; `KYA_PACK` in shadow; hijack detection (existing safety cascade scans page text the agent read for injection; intent/purchase mismatch); mandate-abuse attacks in the simulator; verification evaluation; Verifications page | ≤ $2 (LLM judge on the hijack path only; controller-only, capped) |
| **K3 Behaviour & reputation** | Agent behaviour features (bursts, BIN spread, scalping, coupon reuse, cross-buyer sharing); operator reputation (decayed, explainable); Redis counters + Neo4j operator–agent–key–buyer–device graph for agent farms; `kya-risk-v1` model (scikit-learn → ONNX → Triton) shadow; malicious-operator attacks; isolated benchmark; Agent Farms and Benchmark pages | ≤ $2 (benchmark paid configurations; controller-only, capped) |
| **K4 Disputes & liability** | Agent-purchase chargebacks in the P3 lifecycle; mandate + signature + request-log evidence in representment (cited-field check extended); liability rules (buyer / operator / platform) with analyst confirmation; operator reserve account and recovery postings in the ledger; friendly-fraud evaluation; governance (fairness across operators and agent types, coverage, model and policy cards); Liability page | ≤ $2 (representment drafter on agent disputes; controller-only, capped) |

Total paid ≤ $6. Each phase: its own implementation plan, task-by-task subagent build with reviews, a final whole-branch review, controller-run live verification with real numbers in CLAUDE.md, and a merge decision by the user. K1 starts after Payments P4 is complete (one implementer at a time in the repo).

---

## 3. Architecture

New domain module on the safety core (approach 1, mirroring Payments and ATO). KYA never writes Payments tables; Payments reads KYA's result.

```
simulator (operators, agents, buyers, mandates, attacks)
   │  signed HTTP (RFC 9421 shape, Ed25519)
   ▼
gateway agent ingress /api/kya/agent/*  ──► verifier (core) ──► kya_requests (verdict, reasons)
   │  (checkout requests)                        │ nonce store (Redis)
   ▼                                             ▼
Kafka kya.requests ──► KYA ingestion ──► Kafka payments.checkout (with agentRequestRef)
                                                 │
                              Payments ingestion ─┴─► scorer (+ versioned kya features) ──► pay_scores
                                                         │
                                      KYA executor (KYA_PACK, shadow) ──► kya_actions
                                                         │
                         P3 disputes (agent purchases) ──► liability service ──► ledger (OPERATOR_RESERVE)
```

| Location | Contents |
|---|---|
| `backend/agents/core/agent-identity/` | Domain-neutral: signature base construction and Ed25519 verification (RFC 9421 subset), key-status rules, replay-window rules, mandate schema + scope check + cumulative-spend rule, trust result and reason codes, behaviour features (K3), liability rules (K4). Never names buyers, sellers, merchants or the marketplace (uses principal, counterparty, scope); never imports `services/`, `evaluation/` or the gateway. |
| `backend/services/kya/` | Registry (operators, agents, keys), KYB checks, mandate service, ingress route + nonce store, ingestion, verification service, executor + `policies/kya-pack.js`, hijack detector adapter, reputation, campaigns, liability service + ledger adapter, API, Overview (TTL cache, status whitelist), boot, cleanup. |
| `backend/services/kya/simulator/` | Seeded simulator and signer; ground-truth store. Simulated private keys exist only in simulator memory, derived from the seed; never persisted, logged or sent anywhere but the signature. |
| `backend/evaluation/kya/` | Replay, calibration, verification/hijack/farm evaluations, training export, benchmark, friendly-fraud evaluation. |
| `backend/ml-training/kya/` | Python trainer (K3); may read labels. |
| `src/pages/kya/`, `src/components/kya/` | UI (§10). |

**Reused unchanged:** policy registry and pack bootstrap (shadow, kill switch, fail-closed controls); audit log; case queue; per-reviewer tokens; safety cascade (rules, similarity, moderation, judge) through its public entry point for hijack scanning; Triton client pattern; Redis/Neo4j campaign pattern with HMAC keys; benchmark harness and `capLlmClient` (`backend/evaluation/safety/benchmarks/capped-llm.js`); governance cards, fairness and coverage; P3 dispute service, representment cited-field check and ledger adapter (extended additively).

**Existing code touched (additively):** Payments features file and weights (new versioned `kya` features, zero for non-agent checkouts); `pay_checkouts.agent_request_ref` (nullable); P3 evidence phrases/cited fields for mandate evidence (K4); ledger account `OPERATOR_RESERVE` (K4).

---

## 4. Data model (migrations 030 onward)

Every table carries `runId` and `simulated`; migrations idempotent with an `init-postgres` block; the gateway boots and runs (failure-isolated) when a migration is not applied; cleanup by `runId` (kept runs survive).

| Table | Phase | Holds |
|---|---|---|
| `kya_operators` | K1 | Operator id (`KOP-`), legal-name hash + country, KYB result and reason codes, status (`pending`, `active`, `restricted`, `suspended`), reputation (K3) |
| `kya_agents` | K1 | Agent id (`KAG-`), operator, declared purpose/categories, status |
| `kya_keys` | K1 | Key id (JWK thumbprint), agent, public key (JWK), `valid_from`, `valid_to`, status (`active`, `rotated`, `revoked`), revocation reason |
| `kya_principal_credentials` | K1 | Buyer credential public key (simulated passkey), principal id, status |
| `kya_mandates` | K1 | Mandate id (`KMD-`), principal, agent, scope (cap, currency, counterparty list or categories, per-purchase limit), `expires_at`, spent amount, status, principal signature |
| `kya_requests` | K1 | Signed request log: key id, nonce hash, created/expires, covered components, verdict, reason codes (no bodies, no identity values) |
| `kya_verifications` | K2 | Per checkout: trust result (`verified`, `unverified`, `invalid`), reasons, mandate check result, hijack signals, versioned |
| `kya_actions` | K2 | Would-have/executed actions per policy, mode at decision time |
| `kya_campaigns` | K3 | Agent farms (own id prefix), hashed members, status |
| `kya_liability` | K4 | Per agent dispute: rule applied, proposed and confirmed liable party, analyst, journal entry ids |
| `kya_ground_truth` | K1 | Simulator labels; readable only by simulator, evaluation and trainer |

**Identity data:** private keys never stored by the platform. Public keys and key ids are not secret but are admin-only. Principal ids, mandate scopes, counterparty lists and request logs never appear on open routes, Kafka logs, the WebSocket or application logs. Hashes use `KYA_HASH_KEY` (`.env`, 64 hex, required, no fallback, never printed).

**Kafka topics:** `kya.requests`, `kya.registry` (operator/agent/key/mandate lifecycle events).

---

## 5. Credentials and verification (K1, K2)

- **Agent request signing:** RFC 9421-shaped `Signature-Input` / `Signature` headers, `alg` ed25519; covered components `@method`, `@target-uri`, `content-digest` (for bodies), plus `created`, `expires`, `nonce`, `keyid` parameters; a `Signature-Agent`-style header naming the operator's key directory, which the platform serves from its registry (Web Bot Auth draft shape, `unverified`). Clock window 60 s past / 5 s future; `expires` ≤ 300 s after `created`.
- **Replay:** nonce hash stored in Redis with TTL = window; a seen nonce is `invalid`. Redis unavailable → `unverified` with code `replay_check_unavailable` (never `verified`).
- **Key lifecycle:** register (operator-authenticated), rotate (overlap window), revoke (operator or analyst); verification uses the key status at the request's `created` time and rejects keys outside validity.
- **Mandate:** canonical JSON (sorted keys, fixed number format) signed by the principal credential; scope = per-purchase cap, cumulative cap, currency, counterparty list and/or categories (every list present must match), expiry. Each agent checkout reserves against the mandate under a lock; concurrent checkouts cannot exceed the cumulative cap. Revocation is immediate.
- **Trust result:** `invalid` (any cryptographic or mandate failure), `unverified` (no signature, unknown agent, operator not active, dependency unavailable), `verified` (all checks pass). Reason codes only; deterministic; no LLM. A `restricted` operator's agents still verify; the restriction is in the verdict's codes for later policies to use, and `pending` or `suspended` operators count as not active.
- **Ingress route:** off unless `KYA_INGRESS_ENABLED=true`; signature is the only authentication; rate-limited per key id and per IP hash; body size bounded; responds with codes only.

## 6. Detection and policies (K2, K3)

**Payments features (versioned):** `kya_present`, `kya_result`, `kya_mandate_headroom`, `kya_operator_standing`, `kya_hijack_signal` (K2); behaviour and reputation features (K3). Zero/absent for non-agent checkouts; Payments weights recalibrated on calibration seeds only.

**Hijack detection (K2):** agent browse requests carry the page ids the agent read. Listing text of those pages passes through the existing safety cascade's deterministic and similarity layers ($0) for prompt-injection patterns; only cascade-escalated cases reach the LLM judge (paid, capped, controller-only in live runs; off by default). Intent mismatch: the purchase is outside the mandate's declared categories or the agent's declared purpose. Signals are raise-only.

**`KYA_PACK`** (existing pack bootstrap; all created in `shadow`; policies 35 → 39 in K2, 40 with TS-KYA-MODEL in K3):

| Policy | Action |
|---|---|
| TS-KYA-REFUSE | Refuse the checkout (`invalid`: bad signature, revoked key, replay, mandate violation) |
| TS-KYA-STEPUP | Require principal confirmation (`unverified` agent or operator not active) |
| TS-KYA-REVIEW | Manual review before fulfilment (hijack signal) |
| TS-KYA-RESTRICT | Recommend operator restriction to an analyst (never automatic) |
| TS-KYA-MODEL (K3) | Raise-only model blend |

**Agent farms (K3):** Redis counters (HMAC keys, TTL, bounded, failure-soft) and Neo4j graph (hashed ids, KYA-namespaced labels, idempotent MERGE, bounded batches) over operator, agent, key, principal, device and card fingerprint; campaign boost capped at the grey band.

**Operator reputation (K3):** decayed score from verification failures, disputes lost, hijack incidents and farm membership; every change explainable by reason codes; reputation only recommends restriction.

## 7. Disputes and liability (K4)

- Agent-purchase chargebacks flow through the P3 lifecycle unchanged; the representment packet may cite mandate fields (signed scope, expiry, principal signature valid), signature verification result and request-log entries. The "no invented facts" check covers them.
- **Liability rules (core, deterministic, proposed only):** valid signature + in-scope signed mandate + verified agent → **principal** (friendly fraud; contest); agent acted outside the mandate or with a key later shown compromised before revocation → **operator** (recover from `OPERATOR_RESERVE`); platform accepted an `invalid` checkout while the policy was in shadow → **platform** (existing loss path). An analyst confirms; postings are balanced, idempotent, analyst-initiated.

## 8. Simulator

Seeded, compressed clock, off by default, per `runId`. Actors: operators (benign, sloppy, malicious), agents, keys, principals with credentials, mandates. Benign agent shopping with lookalikes (high-volume legitimate shopping agents, gift purchases, mandate edits). Attacks: K1 forged signature, wrong/revoked/expired key, replay, clock skew, unregistered agent, impersonation of a known agent's key id; K2 over-cap, out-of-scope, expired/revoked mandate, concurrent cap race, injected listing text redirecting purchases; K3 agent farms (card testing, scalping, coupon abuse, reselling) under malicious operators; K4 friendly-fraud disputes on valid agent purchases, disputes after key compromise. Label wall: ground truth only in `kya_ground_truth`; ids and vocabulary never encode labels.

## 9. Signals consumed and emitted

- **Consumed:** Payments checkout events and dispute outcomes (read); safety cascade verdicts (through its public API); ATO risk events read-only for operator/device linkage.
- **Emitted:** `risk_events` domain `kya` (kinds `agent_invalid`, `mandate_violation`, `hijack_suspected`, `farm_detected`, `liability_assigned`) with no identity data; risk-profile wiring deferred to the user (same decision as Payments).

## 10. UI

Sidebar "Trust & Safety" gains **Agents (KYA)**: Overview (open, counts only), Operators + KYB queue (admin), Agents & Keys (admin), Mandates (admin, masked principal), Verifications (admin, K2), Agent Farms and Benchmark (K3), Liability (admin, K4). Dark Tailwind, `lucide-react`, React children only, existing token helpers, no new WebSocket event, no identity data on open routes.

## 11. Testing and rollout

- **Unit (offline):** signature base construction against fixed vectors; every forgery/replay/window/key-status case; mandate canonicalisation and scope; concurrent spend reservation; trust result mapping; non-agent Payments scores unchanged; label wall; no private key persisted or logged; failure isolation and boot-without-migration.
- **Adversarial:** crypto paths (signature over a different component set, key id swap, algorithm confusion, header smuggling, oversize bodies), mandate paths (race, revoke-in-flight, currency/rounding), money paths (double liability posting, operator reserve overdraw), identity leaks.
- **Integration per phase (production stack):** gateway ingress over real HTTP, Postgres, Kafka, Redis, Neo4j, Triton (K3), real LLM on paid paths; no policy, containment or control change; cleanup by `runId`.
- **Seeds:** KYA reserves the 3xxx block: calibration 3101–3106; held-out 3201–3206 (K2), 3301–3306 (K3), 3401–3406 (K4); training range named in the K3 plan; each held-out range spent once.
- **Rollout:** ingress and simulator off by default; every KYA policy starts in `shadow`; only the user promotes.

## 12. Global constraints (all phases)

All Payments §12 constraints apply verbatim, plus: `agents/core/agent-identity/` never imports `services/`, `evaluation/` or the gateway and never names buyers, sellers, merchants or the marketplace; no private key is persisted, logged or sent; signatures are verified with Node `crypto` only (no new crypto dependency); `KYA_HASH_KEY` required with no fallback; Payments behaviour for non-agent checkouts unchanged; ATO code and `payment-risk-agent.js` unmodified.

## 13. Decisions made in brainstorming

1. Scope: external AI shopping agents acting for buyers (agentic commerce).
2. Credentials: real cryptography — Ed25519 keys per agent, RFC 9421-shaped signed requests, buyer-signed scoped mandates.
3. Integration: KYA's result feeds Payments risk as features plus shadow KYA policies; liability tracked in disputes.
4. Threats: impersonation and replay; mandate abuse incl. hijacked agents; malicious operators and agent farms; friendly-fraud disputes.
5. Architecture: new domain module (approach 1), four phases K1–K4, stacked after Payments P4.

## 14. Open for the user at K1 start

- Adding `KYA_HASH_KEY` to `.env` (the controller can generate it with `openssl rand -hex 32` and append it without printing, on the user's approval).
