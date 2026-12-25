# KYA K3 — Behaviour & Reputation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Measure how verified agents behave, keep an explainable decayed reputation per operator, find agent farms with honest precision on benign lookalikes, and run `kya-risk-v1` in shadow. Nothing in K3 restricts, refuses or blocks by itself.

**Architecture:** The ingress is untouched. The K2 forwarder calls one bounded, failure-soft observer before it publishes `payments.checkout`. The observer updates keyed Redis counters, computes behaviour features (domain-neutral core), scores the model and writes one `kya_behaviour` row. A periodic farm job builds a Neo4j graph of operators, agents, keys, principals, devices and instruments, and opens a farm only when shared infrastructure **and** abuse behaviour agree. Reputation is an event ledger with a derived summary on the operator row. Payments reads two new features; a farm or the model can raise KYA's own shadow decision to step-up at most.

**Tech Stack:** Node 24 ES modules, Express 4, Postgres JSONB (`db_ops` factory), KafkaJS factory, ioredis, neo4j-driver, Triton (KServe v2), scikit-learn → skl2onnx → ONNX, MLflow REST, vitest 4, React 19 + Tailwind + lucide-react.

**Spec:** `docs/superpowers/specs/2026-12-19-know-your-agent-design.md` (binding). Format and conventions: `docs/superpowers/plans/2026-12-21-kya-1-identity-credentials.md`.

**Status when written:** branch `feature/kya-1` @ `0254640`, K1 finished, no K2 code or K2 plan present. Everything taken from K2 is in "Assumed from K2" and is checked in Task 0 before any K3 task starts. Nothing was run against Docker, databases, Redis, Kafka, Neo4j, Triton, the gateway or a paid API while writing.

| Spec K3 item | Task |
|---|---|
| Migration 032, `kya_campaigns` | 1 |
| Behaviour features (bursts, BIN spread, scalping, coupon reuse, cross-buyer sharing) | 2, 4 |
| Operator reputation (decayed, explainable, only recommends) | 2, 4 |
| Malicious-operator attacks, benign lookalikes | 3 |
| Redis counters | 4 |
| Neo4j graph, agent farms, `farm_detected` risk events, grey-capped boost | 5 |
| `kya-risk-v1`, TS-KYA-MODEL (39 → 40) | 6 |
| Held-out evaluation 3301–3306, isolated benchmark, paid ≤ $2 | 7 |
| Agent Farms and Benchmark pages, integration, docs | 8a |
| Live verification | 8b (controller) |

---

## What P4 got wrong, and the K3 answer

| Measured in P4 | Cause | K3 design |
|---|---|---|
| Campaign precision 0.32 calibration, 0.38 held-out; every false campaign was a 3-member household | Shared infrastructure alone opened a campaign | A farm needs shared infrastructure **and** a met abuse family (R4). Sharing alone is stored nowhere and boosts nothing |
| Raising the minimum members would lose 4 of 6 rings | One threshold had to do two jobs | Member minimum stays 3; the behaviour evidence separates, not the size |
| The boost raised 17 held-out checkouts, all benign | It acted live on the weak rule | The boost needs an ACTIVE farm, is capped at grey/step-up, and is record-only while TS-KYA-MODEL is in shadow (R6) |
| `rules_model` caught 56 vs 52 of 73 but blocked $971 vs $6,664.61 | Grey → high replaced 3DS with manual review | A raise can only **add** step-up. It never selects review or refuse and never replaces an existing action (R6). The benchmark reports fraud money stopped per configuration, and a drop against `rules` is a named finding |
| The paid agent changed nothing | Every LLM decision was escalated by policy | No new LLM reviewer. The one paid configuration measures K2's existing hijack judge (R10) |
| 25 ms model timeout sensitive to load | Model call on the scoring path | Model call sits after the ingress, own timeout (50 ms), absence is a normal state |

---

## Global Constraints

- Production stack only: Postgres through the database factory with awaited `db_ops`, Kafka, Redis, Neo4j, Triton. Never SQLite, in-memory or `USE_LLM=false` in production code. Respect `.env`; never print a value from it (check with `grep -q` only).
- Real LLM calls; paid runs are controller-only with hard caps. Subagents never run paid, Docker, migration, gateway, real-model-serving, real-Kafka or integration commands.
- No policy, containment or control mode changes by any task or by the controller: no `/mode`, `/rollback`, `PATCH`/`POST /policies`, `POST /auto-demotion/run`; never `npm run eval:safety`.
- `agents/core/agent-identity/` never imports `services/`, `evaluation/`, the gateway or `payment-risk/`, and never names buyers, sellers, merchants or the marketplace. K3 core code says principal, counterparty, instrument, issuer range, device, destination, promo code.
- `agents/core/payment-risk/` and `agents/core/safety/` keep their own boundaries. ATO code and `payment-risk-agent.js` are not modified. KYA never writes a Payments table.
- Payments behaviour for non-agent checkouts is byte-identical (pinned by test).
- `KYA_HASH_KEY` required, no fallback. No private key persisted, logged or sent. No new dependency.
- **Label wall:** ground truth is readable only by the simulator, `evaluation/kya/` and `ml-training/kya/`. Ids, codes, configs and vocabulary visible to detection never encode a label.
- Identity data (principals, scopes, counterparties, hashes, key ids) never on open routes, Kafka logs, WebSocket or application logs. Logs and statuses carry codes and counts.
- `db_ops` WHERE shapes stay within what `memory-query-db` supports (`=`, `>=`, `<`, `IN`, jsonb `@>`, `::bigint`); limited reads bound `ts` or read exhaustively and report `truncated`.
- Shared values are defined once. Committed numbers: ISO strings, no epoch-ms literals, rates to 4 decimals.
- UI: dark Tailwind, `lucide-react`, React children only, existing token helpers, no `p-6` on page wrappers, no new WebSocket event, no setState in effects.
- Implementers run strictly one at a time. Unit tests are offline with stubs. Before each report: `npx eslint .` with 0 errors and the full `npx vitest run`, compared with the Task 0 baseline. Never `git add -f` under `.superpowers/`; no bare `git stash`.
- Kept runs survive every cleanup: `KSIM-3030_20261224T2247`, the K2 kept run, `PSIM-1616_20261216T2231`, `PSIM-2626_20261217T0337`, `PSIM-3636_20261218T0139`, `PSIM-4646_20261220T2052`, the three ATO runs and `CASE-ATO-5FA013BBE133`.
- Commits end with `Co-Authored-By: Claude Opus 5.6 <noreply@anthropic.com>`. Merges and pushes only when the user asks.

---

## Seeds (named once in `evaluation/kya/seeds.js`)

| Use | Seeds |
|---|---|
| **Training (this plan names it)** | **3501–3540 train, 3541–3550 validation, 3551–3560 test** |
| Calibration: farm thresholds, model bands, Payments weights | 3101–3106 (shared with K2, spec §11) |
| Held-out K3, spent once | 3301–3306 |
| Benchmark, spent once per configuration | 3701–3706 |
| Triton parity | 3590 |
| Live, kept | 3060 |
| Integration | 3063 |
| CLI smoke | 9331 |

The held-out and benchmark ranges never reach the trainer, calibration, a unit test or a dry run. Unit tests use seeds below 3000.

---

## Assumed from K2

Derived from the spec, not from code. Task 0 checks every line. A difference in a **name** is recorded in the ledger and mapped in the task brief. A missing **capability** uses the fallback given here, or stops for the controller where none is given.

| # | Assumption | Used in | Fallback |
|---|---|---|---|
| A1 | Migration 031 creates `kya_verifications` and `kya_actions`; nullable `pay_checkouts.agent_request_ref` holds the `KRQ-` request id | 1, 4, 5 | none: stop |
| A2 | `kya_verifications` row: `verificationId` (`KVR-`), `requestId`, `checkoutId`, `ts`, `operatorId`, `agentId`, `keyRef`, `mandateId`, `principalHash`, `trustResult`, `codes[]`, `mandateCodes[]`, `hijackCodes[]`, `mandateHeadroom` (0–1), `operatorStanding`, `version`, `runId`, `simulated` | 4, 5, 6 | missing fields are joined from `kya_requests` and `kya_mandates` |
| A3 | `kya_actions` row: `actionId`, `ts`, `subjectType` (`checkout` / `operator`), `subjectId`, `policyId`, `action`, `wouldExecute`, `executed`, `mode`, `reasons[]`, `runId`, `simulated` | 4, 6 | none: stop |
| A4 | A Kafka consumer of `kya.requests` in `services/kya/` builds the Payments event and publishes it. It has one place, after verification and before publish, that holds `{ verification, paymentsEvent }` | 4 | Task 4 adds the injected `beforeForward` there |
| A5 | The agent checkout reaches the forwarder with instrument data (card fingerprint, BIN, device fingerprint, shipping hash, item count, resale class), as the strict Payments event needs | 2–5 | none: stop. Without it there are no farms to detect |
| A6 | `services/kya/policies/kya-pack.js` exports `KYA_PACK` with 4 shadow policies, registered at boot; policy count 39 | 6 | none: stop |
| A7 | A pure K2 decision function returns the base action for a checkout: `allow`, `stepup`, `review` or `refuse`; its executor records `kya_actions` | 6 | none: stop |
| A8 | Payments has versioned `kya_*` features read through a gateway-injected facts reader keyed by `agent_request_ref`, and they stay outside the frozen `pay-risk-v1` input vector | 4 | none: stop |
| A9 | Hijack codes are a closed exported list, separate from trust codes | 2, 4 | none: stop |
| A10 | The K1 simulator accepts K2's checkout content and scenario steps; an offline replay in `evaluation/` runs a KYA plan through ingress, forwarder and Payments ingestion on `memory-query-db`. Assumed name: `replayAgentCommerce({ plan, hooks })` | 3, 6, 7 | Task 3 adds it (about half a day of agent work moves into K3) |
| A11 | K2 relaxed `domain-separation.test.js` for evaluation code if its replay needs Payments | 1 | Task 1 adds the allow-list in R1 |
| A12 | The hijack judge is off by default and accepts an injected LLM client | 7 | drop `all_judge` |
| A13 | Seeds 3060, 3063, 3590, 3501–3560, 3701–3706 and 9331 are unused by K2 | all | controller renames in the ledger before Task 1 |

---

## Rulings

Each: decision — why — cost if wrong.

**R1. Reuse across the Payments boundary is a named allow-list.** `domain-separation.test.js` gets an exact file-to-file list, nothing broader: `services/kya/behaviour/counters.js` → `agents/core/payment-risk/velocity-counters.js` (no imports, fully generic); `evaluation/kya/{farm-eval,benchmark}.js` → `evaluation/payments/{paid-ledger,intelligence-eval}.js`; plus K2's replay entry. The agent-identity core stays closed, and Payments still imports no KYA file. — Copying a tested timeout, overload and spend ledger is worse than one pinned import. — If the list grows, move the modules to a neutral folder; no data changes.

**R2. Observe after the ingress, before the forward, for at most 80 ms.** The ingress already misses its target (p95 12.0 ms vs 10 ms), so K3 adds no wait there. A slow or failed observer forwards the checkout without K3 features and counts a code. — Payments scoring needs the features at scoring time. — If 80 ms is too short under load, coverage drops and is visible in the status; nothing is delayed further.

**R3. Behaviour features are ratios and distinct counts, not volume.** Raw volume appears only in the burst feature, relative to the agent's own previous 24 hours. — Busy legitimate agents are the first lookalike. — A slow farm hides from bursts; the sharing features still see it.

**R4. A farm needs structure and behaviour.** Structure: at least 3 principals of one operator linked by a shared instrument, device or destination. Behaviour: at least one abuse family met by the same component (table in Task 2). IP never seeds or supports. Structure alone is counted as `structure_only` in the status and written nowhere else. — This is the direct answer to P4. — Farms with separate infrastructure per principal are missed; the held-out report names recall per attack kind.

**R5. Farms are per operator.** A component never joins two operators. Infrastructure shared across operators is reported on the farm as `crossOperatorLinks` (a count). — One malicious operator must not pull a benign one into a farm through a shared office device. — Colluding operators appear as several farms.

**R6. Raises add friction only.** KYA maps its actions to bands: `allow`=low, `stepup`=grey, `review`=high, `refuse`=critical. The farm boost and the model raise `allow` to `stepup` and nothing else. Both are gated by TS-KYA-MODEL's mode, so in shadow they are recorded as would-raise. — Meets "capped at the grey band" and "raise-only blend" and cannot repeat the lost-money failure. — A strong model signal cannot trigger review; a later phase can change that with evidence.

**R7. Payments gets two features:** `kya_behaviour_risk` (highest of the abuse-family evidence values, 0–1) and `kya_operator_reputation` (1 − score/100; 0 when unrated). Together they add at most 15 points, and at most what keeps a clean checkout below the grey floor. The farm boost never touches a Payments band. — Real effect on the score, bounded; no Payments executor change. — A weak contribution, reported by the calibration.

**R8. Reputation counts only what is attributable to the operator.** Failed signatures, unknown keys, bad digests, replays and rate limits never count: anyone can send those in an operator's name. Counted: failures found after a valid signature (dead key used, mandate violations), lost disputes, hijack incidents (low weight: the agent is a victim), ACTIVE farm membership. — Otherwise a competitor could destroy an operator's reputation with forged requests. — A captured key still harms its operator until it is revoked, which is intended.

**R9. The reputation ledger is its own table; the summary sits on `kya_operators`.** The spec puts reputation on the operator row, but analyst transitions replace the full row. `RegistryService.recordReputation` therefore writes only the `reputation` field inside the registry's existing per-operator lock and leaves `status`, `pendingApproval`, `history` and `updatedAt` alone. — Follows the spec without a lost update. — The lock is per process (known K1 limit).

**R10. The paid configuration is K2's hijack judge.** `all_judge` = rules + farms + model + judge. Cap $0.50 per run and $2.00 for the K3 ledger file. No K3 LLM reviewer. — P4's reviewer changed no outcome for $0.27. — If the judge is not worth measuring here, the configuration is cut and K3 costs $0.

**R11. Promo codes are new and optional.** The agent checkout body gains `promoCode` (`^prm_[a-z]{16}$`). It is hashed by the observer, never forwarded to Payments, and absent codes change nothing. — No promo field exists anywhere, and the spec requires coupon abuse. — One additive ingress field; an unknown field is still refused.

**R12. Unrated is a state.** Fewer than 20 attributable checkouts in 90 days → `unrated`, feature 0, no recommendation. — New operators must not look bad or good. — A new malicious operator is caught by behaviour, not reputation.

**R13. Accuracy targets are fixed now and are findings, not gates.** Held-out: farm precision ≥ 0.90 with lookalikes present, farm recall ≥ 0.70, at most 0.5 % of lookalike checkouts raised, no less fraud money stopped than `rules`. A miss is written in the report and CLAUDE.md; thresholds are not changed afterwards. — The held-out range is spent once.

**R14. Missing pieces switch off only K3.** Without 032: `intelligence_off: migration_032_missing`. Without Neo4j: no farm job. Without Triton: no model. K1 and K2 continue in every case.

---

## Model tiers and who runs what

| Task | Implementer | Reason | Can run beside another task? |
|---|---|---|---|
| 0 Setup | controller | snapshots, K2 check | no |
| 1 Migration, stores, seeds, allow-list | sonnet | wiring | no |
| 2 Core rules | **opus** | detection logic, boundary | no |
| 3 Simulator | **opus** | label leakage | no |
| 4 Observer, counters, reputation, Payments features | **opus** | failure isolation, privacy | no |
| 5 Farm graph and job | **opus** | precision, lifecycle | no |
| 6 Model | **opus** | parity, blend | no |
| 7 Evaluation and benchmark | **opus** | measurement honesty, money | no |
| 8a API, UI, integration test, docs | sonnet | pages | no |
| 8b Live verification | **controller only** | real stack, paid run | no |

**Cut first if time runs out, in this order:** (1) the paid `all_judge` configuration; (2) the graph drawing on the Agent Farms page (keep the table); (3) MLflow registration (keep the local card and hashes); (4) the `reselling` family and attack; (5) the `kya_behaviour_risk` Payments weight (record the feature at weight 0).
**Never cut:** the security tests, the label wall, the write-once held-out run, precision on lookalikes, cleanup, 8b.

---

## File Structure

```
backend/shared/common/migrations/032-kya-behaviour.{js,pg.sql}          1
backend/services/kya/k3-tables.js                                       1
backend/services/kya/behaviour/{stores,constants}.js                    1
backend/agents/core/agent-identity/behaviour-features.{js,json}         2
backend/agents/core/agent-identity/{farm-detect,reputation}.js          2
backend/services/kya/simulator/{commerce-world,farm-plan}.js            3
backend/services/kya/behaviour/{counters,observer,reputation-service,facts}.js   4
backend/services/kya/farms/{graph,service,risk-events}.js               5
backend/services/kya/config/{kya-behaviour-v1,kya-farm-v1,kya-reputation-v1}.json   2
backend/services/kya/model/{model-meta,model-scorer,decision,card}.js   6
backend/evaluation/kya/{training-export,farm-eval,farm-eval-cli,benchmark,benchmark-cli}.js   6, 7
backend/ml-training/kya/{kya_shared,kya_dataset,kya_train,kya_score_onnx}.py   6
backend/services/kya/{farms-api,benchmark-reports}.js                   8a
src/pages/kya/{AgentFarms,KyaBenchmark}.jsx, src/components/kya/farms/  8a
```

---

## Task 0: Setup (controller)

- [ ] Confirm K2 is finished: final review done, its live run recorded, `git status --short` empty. K3 does not start on a half-finished K2.
- [ ] Check A1–A13 against the code. Write one line each in `.superpowers/sdd/2026-12-24-kya-3-behaviour-reputation/progress.md`: `holds`, `renamed to …`, or `fallback used`. Copy Global Constraints and the resolved table to `constraints.md` there.
- [ ] Snapshots with K1's Task 0 commands (prefix `kya3-`), adding `kya_*` and `pay_scores` counts, all 39 policy rows, containment, controls, audit count, Redis `kya:*` key count, Neo4j node counts per label, and `ls backend/ml-training/model-repository`.
- [ ] `npx vitest run 2>&1 | tail -6 > "$SCRATCH/kya3-vitest-baseline.txt"`; record the base commit.
- [ ] Create a branch from K2's final commit: `git checkout -b feature/kya-3`.

---

## Task 1: Migration 032, stores, seeds, allow-list

**Files**
- Create: `migrations/032-kya-behaviour.js`, `migrations/032-kya-behaviour.pg.sql`, `services/kya/k3-tables.js`, `services/kya/behaviour/constants.js`, `services/kya/behaviour/stores.js`
- Modify: `migrations/index.js`, `init-postgres.sql`, `database.js` (id map), `services/kya/stores.js` (`reputation` added to the `kya_operators` field list), `services/kya/simulator/cleanup.js`, `services/kya/simulator/seed-rules.js`, `evaluation/kya/seeds.js`, `agents/core/agent-identity/hashing.js`, `services/kya/__tests__/domain-separation.test.js`
- Test: `services/kya/__tests__/migration-032.test.js`, `services/kya/behaviour/__tests__/stores.test.js`, `evaluation/kya/__tests__/seeds-k3.test.js`

**Tables** (JSONB pattern of 030; every row has `runId`, `simulated`)

| Table | PK | Fields |
|---|---|---|
| `kya_behaviour` | `behaviour_id` (`KBV-`) | behaviourId, requestId, checkoutId, ts, operatorId, agentId, keyRef, principalKey, instrumentKey, deviceKey, destinationKey, issuerRangeKey, promoKey, counterpartyKey, amountCents, units, resale, principalNew, features{}, families{}, codes[], featuresVersion, status, model{status,score,band,version}, farmId, decision{base,would,raised,mode,reasons[]}, runId, simulated |
| `kya_campaigns` | `campaign_id` (`KFM-`) | campaignId, status, operatorId, agentIds[], members[] (principal keys), infrastructure[], families[], evidence{}, crossOperatorLinks, checkoutCount, firstSeenAt, lastSeenAt, closedReason, supersededBy, version, keyId, runIds[], simulated |
| `kya_reputation_events` | `event_id` (`KRE-`) | eventId, operatorId, ts, code, weight, sourceType, sourceId, version, runId, simulated |

Indexes: `ts`, `operatorId`, `runId` on each where present; `requestId` on `kya_behaviour`; `status` and GIN on `runIds` for `kya_campaigns`.

**Interfaces — Produces**
- `KYA_K3_TABLES` and `isMissingK3Table(err)` in `k3-tables.js`. **Not** added to `KYA_TABLES`: boot probes every entry there and would turn off the K1 core when 032 is missing (R14).
- `createBehaviourStores(getDb) → { behaviour, campaigns, reputationEvents }`, built on the existing `KyaStore` with field whitelists.
- `hasher.hash(kind, value)` new kinds: `instrument` `kin_`, `device` `kdv_`, `destination` `kds_`, `issuer_range` `kir_`, `promo` `kpm_`, `counterparty` `kcp_`.
- `KYA_TRAIN_SEEDS`, `KYA_VALIDATION_SEEDS`, `KYA_TEST_SEEDS`, `KYA_K3_HELD_OUT_SEEDS`, `KYA_K3_BENCHMARK_SEEDS`, `KYA_PARITY_SEED`, `assertK3Seed(seed, purpose)` with purposes `train | validation | test | calibration | held_out | benchmark | parity | live | integration | smoke`. A seed used for another purpose throws `seed_purpose_mismatch`.

**Steps**
- [ ] Write the failing tests:
  - DDL is idempotent (`IF NOT EXISTS`), `init-postgres.sql` contains the same statements, 032 is registered after 031, the id map has all three tables.
  - `isMissingK3Table` is true for 42P01 naming a K3 table and false for a K1 table; `isMissingKyaTable` is unchanged.
  - Stores drop unknown fields and refuse raw values: a `principalKey` that is not `kpr_` + 32 letters, or a card fingerprint in any field, throws `field_invalid`.
  - Every new hash is digit-free and differs from the same value hashed under another kind.
  - All seed ranges are pairwise disjoint and disjoint from K1 and K2 seeds; `seed-rules.js` equals `seeds.js`; the live CLI refuses 3301–3306, 3501–3560 and 3701–3706; 3060 is a kept seed.
  - Cleanup of a simulated run removes the three new tables' rows of that run only, and works when 032 is missing.
  - The allow-list contains exactly the R1 pairs, and a planted extra import fails the check.
- [ ] Run them, see them fail, implement, run them green, then the full suite and eslint.
- [ ] Commit `feat(kya): K3 tables, stores, seed ranges and boundary allow-list`.

---

## Task 2: Core rules — behaviour features, farm detection, reputation

**Files**
- Create: `agents/core/agent-identity/behaviour-features.js`, `behaviour-features.json`, `farm-detect.js`, `reputation.js`; `services/kya/config/{kya-behaviour-v1,kya-farm-v1,kya-reputation-v1}.json`
- Test: `agents/core/agent-identity/__tests__/{behaviour-features,farm-detect,reputation}.test.js`

All three are pure: no clock, no I/O, config passed in. Bad config throws at load; bad input never throws but gives a code.

**Interfaces — Produces**

```js
// behaviour-features.js
export const BEHAVIOUR_VERSION;                       // 'kya-behaviour-v1'
export const BEHAVIOUR_FEATURE_IDS;                   // frozen, order = model input order
export function counterPlan(config);                  // → { [counterId]: { key, member, windowMinutes, smallAmountOnly? } }
export function behaviourFeatures({ counts, facts }); // → { raw: {id: number|null}, signals: {id: 0..1}, codes: [] }
export function toVector(raw);                        // → number[]; missing = -1
export function familyEvidence(raw, config);          // → { testing, scalping, promo_abuse, reselling: { value: 0..1, met: boolean } }
// farm-detect.js
export function detectFarms({ rows, config, nowIso }); // → { farms: [...], structureOnly: number }
// reputation.js
export const REPUTATION_CODES;                        // code → { weight, dailyCap }
export function reputationScore({ events, attributable, nowIso, config });
// → { state: 'rated'|'unrated', score: 0..100|null, reasons: [{ code, points, count }], recommend: boolean }
```

**Features** (single definition in `behaviour-features.json`; Python reads the same file)

| Id | Meaning | Window |
|---|---|---|
| `agent_burst` | agent checkouts in 10 min ÷ (own 24 h hourly mean + 1) | 10 min / 24 h |
| `range_instruments` | distinct instruments in one issuer range, per operator | 60 min |
| `small_share` | checkouts below 500 cents ÷ all, per agent | 60 min |
| `declined_share` | declined ÷ answered, per operator (from facts) | 24 h |
| `instruments_per_principal` | distinct instruments used by the principal | 24 h |
| `principals_per_instrument` | distinct principals on the instrument, per operator | 7 d |
| `principals_per_device` | distinct principals on the device, per operator | 7 d |
| `principals_per_destination` | distinct principals on the destination, per operator | 7 d |
| `counterparty_focus` | operator checkouts at this counterparty ÷ all operator checkouts | 60 min |
| `resale_share` | resale-class checkouts ÷ all, per operator | 24 h |
| `promo_principals` | distinct principals redeeming the promo code, per operator | 24 h |
| `promo_infra_ratio` | promo principals ÷ distinct instruments redeeming that code | 24 h |
| `new_principal_share` | principals enrolled under 24 h ÷ principals seen, per operator | 24 h |
| `mandate_headroom` | K2 value | – |

Ratios need at least 5 observations in the denominator; otherwise they are missing (`null`, vector −1, signal 0).

**Abuse families** (starting values; tuned on 3101–3106 only, one round)

| Family | All conditions |
|---|---|
| `testing` | `range_instruments` ≥ 8, `small_share` ≥ 0.8, `declined_share` ≥ 0.3 |
| `scalping` | `counterparty_focus` ≥ 0.6, `resale_share` ≥ 0.6, ≥ 6 principals, and `principals_per_instrument` or `principals_per_device` ≥ 3 |
| `promo_abuse` | `promo_principals` ≥ 5, `promo_infra_ratio` ≥ 2.5, `new_principal_share` ≥ 0.6 |
| `reselling` | `principals_per_destination` ≥ 5, `resale_share` ≥ 0.6, `principals_per_instrument` ≥ 3 |

`value` is the smallest of the condition ratios, clipped to 1. `met` requires every condition. A missing input makes a family not met.

**Farm rule** — union-find inside one operator over principals joined by an instrument, device or destination. The rest is easy to get subtly wrong, so it is given:

```js
// farm-detect.js — the core of detectFarms. A component is a farm only when structure AND behaviour hold (ruling R4).
for (const [operatorId, own] of groupBy(rows, r => r.operatorId)) {      // R5: never across operators
  for (const comp of componentsOf(own, config.linkKinds)) {              // linkKinds: instrument, device, destination
    if (comp.principals.size < config.minPrincipals) continue;
    // Evidence is recomputed on the component's own rows. A family met elsewhere in the operator must not
    // convict a household that happens to use the same agent.
    const families = familiesOf(comp.rows, config);
    const met = Object.keys(families).filter(f => families[f].met).sort();
    if (!met.length) { structureOnly++; continue; }
    // The members that carry the evidence, not everyone linked to them.
    const supporting = comp.rows.filter(r => met.some(f => supports(r, f, config)));
    const members = new Set(supporting.map(r => r.principalKey));
    if (members.size < config.minPrincipals) { structureOnly++; continue; }
    farms.push(farmOf({ operatorId, members, met, families, rows: supporting, nowIso }));
  }
}
```

`familiesOf(rows, config)` computes the same features from the component's rows (each feature over its own window, highest value) and passes them to `familyEvidence`. Rows are `kya_behaviour` rows plus `declined: true | false | null`, which Task 5 joins from `pay_checkouts` at tick time.

`supports(row, family)`: testing = small amount in the hot issuer range; scalping and reselling = resale-class row at the focus counterparty or destination; promo_abuse = row with the hot promo code. `farmOf` caps members at 200, sorts everything, and derives `KFM-` from the operator id and the smallest shared infrastructure key, so a rerun gives the same id.

**Reputation:** `score = clamp(100 − Σ weight × 2^(−ageDays / 30), 0, 100)`. Per code and day the weights are capped, and rate-type codes are scaled by `min(1, failures ÷ max(20, attributable))`, so a busy operator is not punished for volume.

| Code | Weight | Daily cap | Type |
|---|---|---|---|
| `rep_dead_key_used` | 6 | 12 | rate |
| `rep_mandate_violation` | 4 | 12 | rate |
| `rep_dispute_lost` | 8 | 24 | event |
| `rep_hijack_incident` | 3 | 6 | event |
| `rep_farm_active` | 40 | 40 | event |

`recommend` is true at score < 40 and state `rated`. `reasons` lists the points per code; they sum to 100 − score before clamping.

**Steps**
- [ ] Write the failing tests:
  - Features: each formula on hand-made counts; denominator 4 → missing, 5 → value; missing maps to −1 and 0; output order equals the JSON; unknown counters ignored; NaN and negative counts → code `counts_invalid`, no throw.
  - Farms, **must be found:** testing (12 instruments in one range, 90 % small, 50 % declined, 4 principals on one device); scalping (8 principals, 2 instruments, one counterparty); promo abuse (6 new principals, 2 instruments); reselling (6 principals, 1 destination, 2 instruments).
  - Farms, **must not be found:** household of 3, 4 and 5 sharing card, device and destination; office of 15 sharing device and destination; one principal sending gifts to 12 destinations; an agent with 400 unrelated checkouts; 40 principals using a public promo code with their own instruments; a resale-heavy launch day with 30 unconnected principals; a household inside an operator that also runs a farm (the farm is found, the household is not a member).
  - Two operators sharing one device never merge; the link count is reported.
  - Same input in another order → identical output. Family boundary values: just below is not met, equal is met.
  - Reputation: half after 30 days; daily cap; 20 failures in 10,000 checkouts cost less than 20 in 100; unrated below 20; reasons sum; an unknown code throws; no code of K1's signature, replay or rate-limit group exists in `REPUTATION_CODES`.
  - The boundary and domain-word tests cover the new files.
- [ ] Implement, run green, full suite, eslint.
- [ ] Commit `feat(kya): behaviour features, farm rule and decayed reputation in the core`.

---

## Task 3: Simulator — malicious operators and benign lookalikes

**Files**
- Create: `services/kya/simulator/commerce-world.js`, `services/kya/simulator/farm-plan.js`
- Modify: `services/kya/simulator/{plan,runner,ground-truth-store,score,cli}.js`, `services/kya/ingress.js` (optional `promoCode`, R11)
- Test: `services/kya/simulator/__tests__/{farm-plan,farm-label-wall}.test.js`, `services/kya/__tests__/ingress-promo.test.js`

**Interfaces**
- Consumes: `planRun`, `createRng`, K2's checkout content (A5, A10).
- Produces: `planRun({ …, commerce: { farms, lookalikes, background } })`. Without `commerce` the K1 and K2 plans are byte-identical.
- `FARM_KINDS = ['farm_card_testing', 'farm_scalping', 'farm_promo_abuse', 'farm_reselling']`
- `COMMERCE_LOOKALIKES = ['busy_agent', 'household', 'office', 'gift_buying', 'public_promo', 'launch_day', 'office_group_order', 'shared_kiosk']`
- Label: `{ stepId, class: 'malicious_operator' | 'benign', kind, groupId }`. `groupId` identifies the farm or lookalike group, in ground truth only. Farm kinds do not go into `ATTACKS`: these requests verify correctly, and K1's floor scoring treats every `ATTACKS` entry as something to refuse.

**Defaults per seed:** 600 checkouts; 2 farms of each kind (8–25 checkouts and 4–12 principals each); 8 households, 3 offices, 2 busy agents (80+ checkouts each), 10 gift buyers, 1 public promo (30 principals), 1 launch day (25 principals), 2 office group orders (one corporate card, 6–10 people, a public promo code), 1 shared kiosk (12 principals on one device); the rest is ordinary. One farm in four also has ordinary-looking checkouts. One malicious operator in three runs benign traffic too, and one benign operator hosts lookalikes next to a farm's infrastructure kind.

`office_group_order` resembles promo abuse on purpose. It stays in every dataset even if it costs precision.

**Steps**
- [ ] Write the failing tests:
  - Same seed → identical plan; `commerce` omitted → K1 plan hash unchanged.
  - Every farm and lookalike kind is present at default size; every step passes the verifier in the offline gateway.
  - **Label wall:** a scan of all generated ids, refs, promo codes, counterparties, names, headers and bodies finds no farm or lookalike word; promo codes of farms and of lookalikes have the same shape; amounts, spacing jitter and agent purposes come from pools shared by both classes; label and `groupId` appear only in `kya_ground_truth`; detection entries do not reach the simulator transitively.
  - `promoCode`: valid accepted and covered by the content digest; malformed or wrong type → `body_invalid`; any other extra key still refused; absent → unchanged behaviour; the value never appears in `kya_requests`, Kafka or logs.
  - The CLI refuses reserved seeds.
- [ ] Implement, run green, full suite, eslint.
- [ ] Commit `feat(kya): simulate agent farms and their benign lookalikes`.

---

## Task 4: Observer, counters, reputation service, Payments features

**Files**
- Create: `services/kya/behaviour/{counters,observer,reputation-service,facts}.js`
- Modify: K2's forwarder (injected `beforeForward`), `services/kya/{registry,boot,status-view,overview}.js`, `gateway/server.js` (composition only), the Payments feature definitions and weights K2 introduced
- Test: `services/kya/behaviour/__tests__/{counters,observer,reputation-service,facts}.test.js`, `services/kya/__tests__/boot-k3.test.js`, one Payments test for unchanged non-agent scores

**Interfaces — Produces**

```js
// counters.js
export const KYA_COUNTER_PREFIX = 'kya:beh:v1';
export function createBehaviourCounters({ store, config });      // wraps VelocityCounters; seeds = counterPlan(config)
// observer.js
export class BehaviourObserver {
  constructor({ counters, hasher, stores, facts, scorer = null, farmIndex = null, config, clock, timeoutMs = 80 });
  observe({ verification, paymentsEvent, promoCode });           // → { status: 'ok'|'partial'|'unavailable', reason }; never throws
  status();
}
// reputation-service.js
export class ReputationService {
  record({ operatorId, code, sourceType, sourceId, ts, runId, simulated });   // idempotent: id from operator+code+source
  recompute(operatorId);                                          // ledger → score → registry.recordReputation
  tick();                                                         // lost disputes, hijack incidents, stale summaries
}
// registry.js (added)
recordReputation(operatorId, { state, score, reasons, version, computedAt });
// facts.js
export function createK3Facts({ stores });                        // agentRequestRef → { behaviourRisk, operatorReputation } | null
```

**Behaviour**
- `VelocityCounters` returns counts for every seed; K3 uses the counts and sets `minDistinct: 1`, so its `hits` are ignored. Composite counter keys (operator + instrument) are built from keyed hashes before the call.
- The observer hashes every raw value with the KYA hasher **before** any counter or store call. Counters are namespaced per run tag (`sim:<runId>` or `live`), so a simulated run never changes a live operator's counts.
- Order inside the 80 ms: counters and facts in parallel, features, model (Task 6, absent here), then the row. A timeout forwards at once; a late row is still written with status `partial`.
- Only `verified` checkouts are observed. An invalid request must not move another operator's counters.
- The behaviour row id derives from `requestId`; a Kafka redelivery overwrites the same row and does not double-count (counter members are checkout ids or keyed hashes).
- `declined_share` comes from `pay_checkouts` (read only, by operator through `kya_behaviour`, at most 500 rows, cached 60 s).
- The reputation tick runs every 5 min, first run 45 s after boot, never at boot. It reads `pay_disputes` with `state = 'lost'` whose checkout has an `agent_request_ref`, bounded to 90 days.
- `recommend` creates one `kya_actions` row per operator per 24 h under TS-KYA-RESTRICT with the reason codes. There is no call path from reputation to `restrictOperator`, `suspend` or key revocation.

**Steps**
- [ ] Write the failing tests:
  - Failure isolation: counter store throws, hangs or is overloaded; hasher throws; database fails; each forwards the checkout within the budget with a code in the status. The ingress code path does not import the observer.
  - Privacy: with a recording store and logger, no raw fingerprint, BIN, promo code, principal id or counterparty appears in any counter key, row, log or status.
  - Redelivery gives identical counts and one row. Simulated and live counters do not mix.
  - **Poisoning:** 1,000 forged requests, replays and unknown keys naming an operator leave its reputation and counters unchanged. Dead-key use after a valid signature counts.
  - Registry race: `recordReputation` concurrent with an analyst suspension keeps the suspension, history and pending approval. A missing operator is not created.
  - Reputation never restricts: with score 0 and every policy mode, operator status is unchanged (stubbed registry records zero transition calls); an import scan confirms no path.
  - One recommendation per 24 h.
  - Payments: scores of 200 non-agent checkouts are byte-identical to before; the two features add at most 15 points; the `pay-risk-v1` input list is unchanged; facts missing or slow → features absent.
  - Boot: 032 missing → only K3 off; Redis missing → observer `unavailable`, forwarding works.
- [ ] Implement, run green, full suite, eslint.
- [ ] Commit `feat(kya): observe agent behaviour and keep operator reputation`.

---

## Task 5: Farm graph and job

**Files**
- Create: `services/kya/farms/{graph,service,risk-events}.js`
- Modify: `services/kya/{boot,status-view}.js`, `services/kya/behaviour/observer.js` (farm index), `services/kya/simulator/cleanup.js` (graph and index)
- Test: `services/kya/farms/__tests__/{graph,service,risk-events}.test.js`

**Interfaces — Produces**

```js
export const KYA_GRAPH_LABELS;   // { operator:'KyaOperator', agent:'KyaAgent', key:'KyaKey', principal:'KyaPrincipal', infra:'KyaInfra' }
export class Neo4jKyaGraph { ensureSchema(); upsert(rows, { batch }); linkedRows({ sinceIso, limit }); deleteRun(runId); }
export class FarmService { start(); stop(); tick(); activeFarmOf(row); status(); }   // options: scopeRunId (integration)
export function createFarmRiskEvents({ getDb, clock, maxPerHour });                   // RE-KYA- id, domain 'kya', kind 'farm_detected'
```

**Behaviour** — the lifecycle of `services/payments/campaigns/service.js`, with these differences:
- Tick every 5 min, first 30 s after boot. Window 7 days, at most 20,000 `kya_behaviour` rows, batches of 500, 10 s per transaction, idempotent `MERGE`, hashed ids only.
- The graph answers which rows are linked (`linkedRows`); `detectFarms` decides. Rows are validated against the key patterns before any write.
- The tick joins `declined` from `pay_checkouts` (read only, in chunks of 500 ids) before calling `detectFarms`; an unanswered checkout is `null`.
- A truncated read never closes or supersedes a farm. A farm with no new evidence for 24 h closes as `stale`; a farm whose evidence no longer holds on a complete read closes as `evidence_gone`. ACTIVE rows rebuild the index from Postgres when Neo4j is down.
- Opening a farm records `rep_farm_active` once and one risk event with `{ campaignId, families, memberCount, version }` only. No operator id in the risk event.
- Boost: `activeFarmOf` returns a farm only when the checkout's operator matches **and** its principal is a member. Sharing a device with a member is not enough (that was P4's benign boost).

**Steps**
- [ ] Write the failing tests:
  - Query shapes against a stub driver: only `Kya*` labels, parameters never concatenated, invalid keys refused before writing, `deleteRun` removes that run's nodes only, timeout and driver errors become codes.
  - Lifecycle: open, unchanged rerun writes nothing, grow, stale, evidence gone, truncated read closes nothing, Neo4j down keeps the index, `scopeRunId` touches no other run.
  - A non-member on a farm's device gets no farm. A household never gets an index entry.
  - One reputation event and one risk event per farm across ten ticks; the hourly cap holds; the event contains no hash, principal, operator or key id.
  - Payments' and ATO's graph labels are never read or written.
- [ ] Implement, run green, full suite, eslint.
- [ ] Commit `feat(kya): detect agent farms from shared infrastructure plus abuse behaviour`.

---

## Task 6: `kya-risk-v1` and TS-KYA-MODEL

**Files**
- Create: `evaluation/kya/training-export.js`, `ml-training/kya/{kya_shared,kya_dataset,kya_train,kya_score_onnx}.py`, `services/kya/model/{model-meta,model-scorer,decision,card}.js`, `ml-training/kya/artifacts/kya-risk-v1/{1/model.onnx,meta.json,model_card.json,config.pbtxt}` (trainer output, committed by the controller; served copy in `ml-training/model-repository/` only in 8b)
- Modify: `services/kya/policies/kya-pack.js`, `services/kya/behaviour/observer.js`, `services/kya/boot.js`, `package.json` (`kya:export-training`)
- Test: `services/kya/model/__tests__/{model-scorer,decision}.test.js`, `services/kya/policies/__tests__/kya-pack-k3.test.js`, `evaluation/kya/__tests__/{training-export,kya-parity}.test.js`, `ml-training/kya/test_kya_dataset.py`

**Model**
- One row per verified checkout. Input: `toVector(raw)` in `BEHAVIOUR_FEATURE_IDS` order, FP32, missing −1. Target: label class `malicious_operator` with a farm kind.
- Reputation is not an input: farm membership feeds reputation, and the model would learn the rule's own output. Operator, agent and run ids, timestamps and labels are refused by the dataset loader.
- Trainer: P4's `pay_train.py` parameters (`max_iter=300, learning_rate=0.08, max_leaf_nodes=31, min_samples_leaf=40, l2_regularization=1.0, early_stopping=False, class_weight='balanced', random_state=4`). Reuse `ml-training/ato/{ato_export,mlflow_rest}.py` through a path shim like `pay_shared.py`.
- One band only: `greyFrom`, from calibration seeds, at most 1 % of **lookalike** and at most 0.5 % of all benign checkouts at or above it.
- Exit codes as in P4: 2 parity, 3 split integrity, 4 ONNX parity, 5 staging hash mismatch. Staging is never overwritten silently.
- Card: data, splits, metrics per farm kind and per lookalike kind, leave-one-farm-kind-out recall, limits, "simulated data only".

**Interfaces — Produces**

```js
// model-scorer.js — uses account-security/inference-client.js directly (allowed); timeout 50 ms, clamp 5–200
export function createKyaModelScorer({ env, meta, fetchImpl });   // → { score(vector) → { status:'ok', score, band, version } | { status:'unavailable', reason }, status() }
// decision.js
export function blendDecision({ base, model, farm, mode });       // → { action, would, raised, reasons }
```

```js
// decision.js — the whole blend (ruling R6). A raise turns allow into step-up and changes nothing else.
const BLENDING = ['flag', 'escalate', 'block'];
export function blendDecision({ base, model = null, farm = null, mode = 'shadow' }) {
  const codes = [];
  if (farm?.status === 'ACTIVE') codes.push('farm');
  if (model?.status === 'ok' && model.band === 'grey') codes.push('model');
  if (base !== 'allow' || !codes.length) return { action: base, would: base, raised: false, reasons: [] };
  const live = BLENDING.includes(mode);
  return { action: live ? 'stepup' : base, would: 'stepup', raised: live, reasons: codes.map(c => (live ? `kya_${c}_raise` : `kya_${c}_would_raise`)) };
}
```

TS-KYA-MODEL: P4's model-policy shape, `mode: 'shadow'`, `action: 'model_blend'`, `automaticAtBlock: false`, in the KYA category. An unknown or unreadable mode, or the kill switch, counts as `shadow`.

**Steps**
- [ ] Write the failing tests:
  - Blend: all 4 base actions × model none/low/grey/unavailable × farm none/ACTIVE/CLOSED × all modes. `review` and `refuse` are never changed; the action is never lowered; shadow never changes the action.
  - Scorer: timeout, non-200, wrong shape, NaN, open breaker → `unavailable`; served file hash checked at load; missing model → status only.
  - Pack: 5 KYA policies, 40 in total, all in shadow; registration a second time changes no stored mode; an existing non-shadow mode is not overwritten.
  - Export: refuses held-out, benchmark and parity seeds; splits share no seed, run, operator or principal; rows are ordered by time.
  - Parity: Node and Python give identical vectors from one fixture of 50 rows, including missing values.
  - Python: a dataset with an id, label or reputation column fails.
- [ ] Implement, run green, full suite, eslint, `python3 -m pytest backend/ml-training/kya`.
- [ ] Commit `feat(kya): kya-risk-v1 trainer, scorer and shadow blend policy`.
- [ ] **Controller:** export and train (free, offline), check the exit code and card, commit the card and metadata. Do not place the model in the served repository yet (8b).

---

## Task 7: Calibration, held-out evaluation, benchmark

**Files**
- Create: `evaluation/kya/{farm-eval,farm-eval-cli,benchmark,benchmark-cli}.js`, `evaluation/kya/config/kya-benchmark-v1.json`
- Modify: `package.json` (`kya:evaluate-farms`, `kya:benchmark`), the K3 configs (calibration result), the Payments weights file (new version)
- Test: `evaluation/kya/__tests__/{farm-eval,benchmark}.test.js`

**Interfaces — Produces**
- `runFarmEvaluation({ seeds, heldOut, log })`, `farmMetrics(episodes)`, `writeFarmReport(report, { heldOut })` → `reports/kya-farm-held-out-3301-3306.json` (flag `wx`)
- `runKyaBenchmark({ configs, seeds, write, maxUsd })` → one `reports/benchmark/kya-benchmark-<config>-3701-3706.json` per configuration

**Metrics** (counts always beside rates)
- **Farms:** precision = farms whose members are at least 80 % principals of one malicious group ÷ all farms, with false and mixed farms listed by lookalike kind. Recall per farm kind and overall. Time from first abusive checkout to detection.
- **Lookalikes, per kind:** checkouts; share in a farm; share raised by farm, by model, by either; reputation points lost by their operators.
- **Model:** AUC, average precision, recall at the chosen band, per farm kind; leave-one-kind-out recall.
- **Reputation:** score distribution of benign, sloppy and malicious operators; wrong recommendations.
- **Money:** fraud amount stepped up, reviewed, refused and untouched, per configuration. "Stopped" for step-up uses P4's simulated confirmation assumption and says so.
- The four R13 targets with `met: true | false`.

**Benchmark configurations:** `rules` (K2 only), `rules_farms`, `rules_model`, `all`: free. `all_judge`: paid, controller only. Would-raise results are evaluated offline as if the policy blended; the report says that live is in shadow.

**Guards (reuse the pattern in P4's `benchmark.js`):** `held_out_requires_write`, `write_requires_benchmark_seeds`, `held_out_spent` when a report exists, `model_sha_mismatch`, `config_changed` when a config hash differs from the calibration report, `benchmark_incomplete` when any checkout was skipped, `usd_cap_reached`. Paid runs use `FileUsdCap` with `file: reports/benchmark/kya-paid-ledger.json`, `maxUsd` 0.50 and a `PBR-` run id, through `capLlmClient`. One paid configuration per call. Free configurations never import an LLM module.

**Steps**
- [ ] Write the failing tests: metrics on hand-made episodes (a false household farm lowers precision; an empty result is `null`, not 1); every guard; held-out refused without calibration; a second write fails; a crash before the end writes no report and is recorded as an attempt; the paid cap stops at the limit and survives a restart; `maxUsd` above 0.50 refused; a free run with an LLM stub that throws on use passes; reports contain no hashed identity.
- [ ] Implement, run green on small non-reserved seeds, full suite, eslint.
- [ ] Commit `feat(kya): farm evaluation and isolated benchmark`.
- [ ] **Controller, in this order:**
  1. Calibration on 3101–3106: one round for farm thresholds, one for the band, one for the two Payments weights. Commit configs with the calibration report.
  2. Independent review of the calibration commit.
  3. Held-out run on 3301–3306, once. Commit the report whatever it says.
  4. Free benchmark configurations on 3701–3706. Commit.
  5. The paid configuration happens in 8b.

---

## Task 8a: API, pages, integration test, documentation

**Files**
- Create: `services/kya/{farms-api,benchmark-reports}.js`, `src/pages/kya/{AgentFarms,KyaBenchmark}.jsx`, `src/components/kya/farms/{FarmTable,FarmDetail,FarmGraph}.jsx`, `services/kya/__tests__/k3.integration.test.js`
- Modify: `services/kya/{api,views,overview}.js`, `src/App.jsx`, `src/components/Layout.jsx`, the operator page (reputation card), `CLAUDE.md`, the K1/K2 integration suites (policy count 40)
- Test: `services/kya/__tests__/{farms-api,benchmark-reports}.test.js`, page tests in the existing style

| Route | Access | Returns |
|---|---|---|
| `GET /api/kya/farms?status=&limit=` | admin | campaignId, status, operatorId, families, member and checkout counts, first/last seen, closed reason |
| `GET /api/kya/farms/:id` | admin | the above, evidence values against thresholds, members masked, node counts by kind for the drawing |
| `GET /api/kya/operators/:id/reputation` | admin | state, score, reasons, last 50 events (code, points now, time) |
| `GET /api/kya/benchmark` | admin | whitelisted fields of committed reports |
| `GET /api/kya/status`, `/overview` | open (existing) | adds counts and component states only |

**Pages:** Agent Farms shows the reason for each farm in words ("8 principals share 2 cards; 92 % of purchases at one counterparty"), each condition beside its threshold, and "Shadow: nothing was blocked". Benchmark puts precision and lookalike results first, then money, then the model; a missed target is shown as missed. Operators gain a reputation card with reasons, `Unrated` as its own state, and "Recommendation only".

**Steps**
- [ ] Write the failing tests: every new route answers 401 without the admin token and 503 `migrationRequired` without 032; responses contain no full hash, key id or scope; open routes contain no operator or campaign id; only whitelisted report fields are served; a path in the report name is refused; pages render empty, error and unrated states; strings render as text.
- [ ] Write the integration test (seed 3063, `scopeRunId`, gateway stopped, not run by the implementer): a run with one farm of each kind and all lookalikes through real Postgres, Kafka, Redis, Neo4j and, when served, Triton. Asserts: behaviour rows for every verified checkout; farms opened; no household or office member; policy count 40 all in shadow; no operator status changed; cleanup leaves zero rows, keys and nodes of the run; kept runs unchanged.
- [ ] CLAUDE.md: a K3 section with commands, limits and placeholders the controller fills in 8b.
- [ ] Full suite, eslint, `npm run build`. Commit `feat(kya): Agent Farms and Benchmark pages, integration test, docs`.

---

## Task 8b: Live verification (controller only)

- [ ] Final whole-branch review by a fresh opus reviewer; fix findings before going live.
- [ ] Apply migration 032. Repeat it to prove it is idempotent.
- [ ] Place `kya-risk-v1` in the served repository. This needs `docker compose restart triton`, which briefly opens the ATO and Payments model breakers: **ask the user first**. Check the hash and parity on seed 3590 (tolerance 1e-5), and that the other three models answer again.
- [ ] Start the gateway. Confirm 40 policies, the new one in shadow, the other 39 rows unchanged.
- [ ] Live run on seed 3060 at default size. Record: observer p50/p95 and coverage; ingress p95 against K1/K2 (must not be worse beyond noise); farms found, false and missed; lookalikes touched; model availability and p95; reputation per operator class; consumer lag.
- [ ] Failure drills, only on programs the controller started, with the user's agreement for shared services: Triton unreachable through a wrong URL in a second start; Neo4j the same way. Checkouts keep flowing with codes in the status.
- [ ] Integration suites with the gateway stopped: `npm run test:integration:kya` and `:payments`.
- [ ] Paid configuration `all_judge` with `--max-usd 0.50`. Record the real cost. K3 total stays at or below $2.00.
- [ ] Look at both pages in the browser, with and without the admin token.
- [ ] Compare all Task 0 snapshots: policies, modes, containment, controls, kept runs, row counts outside the kept run 3060.
- [ ] Fill CLAUDE.md with the measured numbers, including every missed target. Commit. Do not merge or push.

---

## Interfaces for K4

| K4 needs | K3 provides |
|---|---|
| Behaviour evidence for a disputed agent purchase | `kya_behaviour` by `requestId` / `checkoutId`: features, families, codes, version, decision |
| Operator context for liability | `ReputationService.recompute`, the `reputation` summary, `kya_reputation_events` |
| Feeding confirmed liability back | `ReputationService.record({ code, sourceType: 'liability', sourceId, … })`. K4 adds `rep_liability_confirmed` to the config and `REPUTATION_CODES`, and should drop `rep_dispute_lost` for disputes ruled as friendly fraud |
| Farm context on a dispute | `FarmService.activeFarmOf(row)`, `kya_campaigns` by member |
| Fairness across operators and agent types | per-kind lookalike metrics, `kya_behaviour.decision`, `structure_only` count |
| Model and policy cards | `services/kya/model/card.js`, TS-KYA-MODEL |
| Simulator | `commerce` option, `groupId` in ground truth, `replayAgentCommerce` |
| Seeds and migration | 3401–3406 untouched; next migration 033 |

K4 must not read farm membership as proof of liability. It is a signal.

---

## Open questions (none blocks Task 1)

1. **Restarting Triton in 8b** interrupts two other models for some seconds. Needs the user's agreement.
2. **Retention:** `kya_behaviour` grows by one row per agent checkout, and `kya_requests` already has no retention. K3 documents it and does not add a job.
3. **One day for K2, K3 and K4:** K3 is eight sequential tasks plus reviews, one training run and one live run, and it cannot start before K2 is finished. The cut list above is the honest way to shorten it.
4. **Reputation and K4:** until K4 separates friendly fraud, a lost dispute counts against the operator even when the principal was at fault. The weight is modest and nothing acts on it.

## Self-review

- Every K3 item in the spec maps to a task (table at the top); K4 items (liability, reserve, governance) are not started here.
- The four P4 failures each have a design rule and a test: household cases in Tasks 2 and 5, member-only boost in Task 5, action never replaced in Task 6, money per configuration in Task 7.
- Names used across tasks: `BEHAVIOUR_FEATURE_IDS`, `familyEvidence`, `detectFarms`, `BehaviourObserver.observe`, `ReputationService.record`, `FarmService.activeFarmOf`, `blendDecision`.
- Not verified: everything under "Assumed from K2". No code in this plan has been executed.
