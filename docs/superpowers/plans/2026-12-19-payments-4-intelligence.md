# Payments P4 — Intelligence (`pay-risk-v1` Model → ONNX → Triton in Shadow, TS-PAY-MODEL Raise-Only Blend, Redis Card-Testing / BIN Counters, Neo4j Ring Graph and `pay_campaigns`, Campaign Boost Capped at Grey, Write-Once Held-Out Evaluation, Isolated Benchmark with Durable Paid Caps, Payments Fairness / PCI DSS and Network-Rule Coverage / Cards, Campaigns and Benchmark Pages) — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A trained model `pay-risk-v1` (scikit-learn HistGradientBoosting → ONNX, opset 17, zipmap off) is served by the existing Triton and scores every checkout in shadow beside the unchanged deterministic score; a new shadow policy `TS-PAY-MODEL` governs a raise-only blend (never lowers a band, never produces `critical`); real-time Redis counters (card testing, BIN attacks) and a Neo4j graph of keyed account / card / device / IP / shipping identifiers detect cross-account campaigns into `pay_campaigns`, and a checkout touching campaign infrastructure is boosted at most to `grey`; the model and the boost are measured once on fresh held-out seeds and whole held-out campaigns, an isolated seeded benchmark compares rules / rules + model / rules + agent / all without ever touching a live table (paid configurations capped at $1.00 per run by a durable ledger), payments fairness, PCI DSS / card-network coverage (every identifier `unverified` unless verified) and the model and policy cards join the governance pages, and two admin pages (Campaigns, Benchmark) show the results. Nothing is promoted; no existing policy, containment or control changes.

**Architecture:**
- `backend/agents/core/payment-risk/` (domain-neutral, pure): `model-vector.js` (the model input: every non-reserved `features.json` signal in file order, missing = −1), `band-raise.js` (raise-only model blend capped at `high`, campaign boost capped at `grey`), `velocity-counters.js` (distinct-member counters over an injected store), `campaign-ids.js` (digit-free `PCX-` ids), `campaign-detect.js` (edges → shared infrastructure → seeds → union-find campaigns); `hashing.js` gains `INFRA_PREFIXES` / `INFRA_KEY_RE` (Task 1) and `infraKey(kind, value)` (Task 7) (`pi<k>_` + 24 letters a–p under `PAYMENTS_HASH_KEY`).
- `backend/services/payments/model/`: `model-meta.js` (validated `meta.json`, staging and served paths, ONNX sha check), `model-scorer.js` (Triton backend through the core `account-security/inference-client.js`, lookup backend for offline evaluation, PSI drift window through the core `drift.js`), `card.js`.
- `backend/services/payments/campaigns/`: `config.js` (+ `config/pay-campaign-v1.json`), `keys.js` (the one infrastructure-key derivation), `store.js` (`pay_campaigns`), `counters.js` (Redis through ATO's domain-neutral `RedisCounterStore`, prefix `pay:infra:v1`), `neo4j-graph.js` (`PayAccount` / `PayInfra` / `PAY_USED`, keys only), `service.js` (graph tick, reconcile, in-memory ACTIVE index), `hook.js` (ingestion hook: counter hits + campaign hits), `boot.js`.
- `backend/services/payments/intelligence/`: `api.js` (admin campaigns + drift, open benchmark reports), `overview.js` (counts only), `benchmark-reports.js`.
- `backend/services/payments/governance/`: `extension.js`, `coverage-payments.js`, `fairness-source.js`, `fairness-cli.js`.
- Existing code touched additively: `policies/payments-pack.js` (TS-PAY-MODEL), `ingestion.js` (model step + hook), `executor.js` (one snapshot resolves the model mode; boost + blend; record fields), `prevention.js` (passes `model` / `campaign`), `boot.js`, `api.js`, `status-view.js`, `tables.js`, `constants.js`, `simulator/cleanup.js`, `gateway/server.js`, `agents/core/safety/governance/{fairness.js, frameworks.js}`, `services/trust-safety/governance/{fairness-runner.js, extensions.js}`, `evaluation/payments/{seeds.js, replay.js, dispute-eval.js}`.
- Migration 029 (`029-payments-intelligence`): `pay_campaigns` only (the model score is one JSONB key on the existing `pay_scores` row; no DDL is needed for it).
- `backend/evaluation/payments/`: `parity-fixture.js`, `training-export.js` (+ CLI), `onnx-scoring.js`, `memory-pay-graph.js`, `intelligence-eval.js` (+ CLI), `paid-ledger.js`, `benchmark.js` (+ CLI, `config/pay-benchmark-v1.json`).
- `backend/ml-training/payments/` (Python, may read labels): `pay_features.py`, `pay_shared.py`, `pay_dataset.py`, `pay_export.py`, `pay_train.py`, `pay_score_onnx.py`, `tests/`, `fixtures/feature-parity.json`; staging artifacts `artifacts/pay-risk-v1/{config.pbtxt, 1/model.onnx, meta.json, model_card.json}` (committed); the controller places them into `backend/ml-training/model-repository/pay-risk-v1/` in Task 14b.
- UI: `/payments/campaigns` (admin, hashed prefixes only), `/payments/benchmark` (stored reports), an intelligence card on `/payments` (counts only).

**Tech Stack:** Node.js ES modules, Express, PostgreSQL 16 via `db_ops` (database factory), KafkaJS through the streaming factory, ioredis through `shared/common/redis-client.js`, neo4j-driver through `graph/neo4j-client.js`, Triton 24.01 (KServe v2 HTTP) through the core inference client, MLflow 2.12.1 over REST (urllib), Python 3.13 (Anaconda: scikit-learn 1.7.2, skl2onnx 1.21.0, onnx 1.17.0, onnxruntime 1.23.2, numpy 2.2.6, pytest — all installed, verified with `python3 -c 'import sklearn, skl2onnx, onnx, onnxruntime, numpy'`), vitest 4, React 19 + Tailwind + lucide-react + react-force-graph-2d (root dependency). No new dependency, no Docker change.

**Spec:** `docs/superpowers/specs/2026-12-16-payments-risk-design.md`. P4 scope:
- §1 success criteria: "A trained model and attack-pattern detection are measured on held-out seeds and whole held-out campaigns, with an honest benchmark (detection by pattern, fraud dollars blocked, 3-D Secure challenges per 1,000 legitimate checkouts, false declines, chargeback rate, dispute win rate)."
- §2 row P4 (`pay-risk-v1` model (scikit-learn → ONNX → Triton), shadow; TS-PAY-MODEL; Redis card-testing/BIN counters and Neo4j ring graph; campaign boost capped at grey; isolated benchmark; fairness, coverage and cards; Campaigns and Benchmark pages; paid ≤ $2 controller-only, capped).
- §4 `pay_campaigns` (own id prefix, members, hashed infrastructure, status); `pay_scores` carries the model score versioned beside the deterministic score.
- §6 TS-PAY-MODEL (raise-only model score blend), shadow; total policies 34 → 35.
- §8 entirely (model, attack patterns, benchmark, governance); §9 (no new emitted kind; ATO linkage unchanged); §10 Campaigns (admin) and Benchmark pages; §11 unit (Node↔Python parity, failure isolation, boot-without-migration, label wall), adversarial identity paths, integration, live; §12 global constraints.
- Not in P4: risk-profile wiring of payments risk events (user's decision), the platform confidence calibrator (user's decision), promoting any policy.

Prior plans whose structure is mirrored: `docs/superpowers/plans/2026-12-17-payments-3-disputes.md` (Global Constraints, Task 0, controller + plan-writer rulings, write-once held-out report, 14a/14b split) and `docs/superpowers/plans/2026-12-14-ato-4-intelligence.md` (model → ONNX → Triton, Node↔Python parity, Redis counters, Neo4j graph, campaign boost, isolated benchmark, fairness / coverage / cards, Campaigns + Benchmark pages). Lessons from `.superpowers/sdd/2026-12-14-ato-4-intelligence/` (progress, amendments, final review), `.superpowers/sdd/2026-12-17-payments-3-disputes/` and `.superpowers/sdd/2026-12-16-payments-2-prevention/`, and the CLAUDE.md sections "ATO — intelligence (ATO-4)" (`CLAUDE.md:1535`) and Payments P1–P3 (`CLAUDE.md:1606-1862`).

**Coverage of the spec:**

| Spec item | Task |
|---|---|
| §4 `pay_campaigns` (runId / simulated, idempotent migration, init block, boot without it, cleanup by runId) | 1, 8 |
| §8 model features from the one `features.json`, Node↔Python parity | 2 |
| §8 training data from an offline export of simulator replays (never live tables); labels from ground truth plus dispute outcomes; whole campaigns held out | 3 |
| §8 HistGradientBoosting → ONNX (skl2onnx, opset 17, zipmap off) → Triton; leave-one-pattern-out AUC per pattern; MLflow via REST | 4, 14b |
| §4 / §8 model score versioned beside the deterministic score; fail-open with code-only reason; PSI drift per feature on an admin route | 5, 6 |
| §6 / §8 TS-PAY-MODEL (shadow) and the raise-only blend | 6 |
| §8 Redis counters (keyed hashes, TTL, bounded, failure-soft) for card testing and BIN attacks | 7 |
| §8 Neo4j graph account–card–device–IP–shipping (keyed ids only, idempotent MERGE, bounded batches) for reshipping rings; `pay_campaigns` | 8 |
| §8 campaign boost capped at grey; measured on benign lookalikes on held-out seeds; model measured on held-out seeds | 9, 14b |
| §8 benchmark: fresh seeded episode, isolated namespace, frozen configuration, four configurations, the six metrics, network thresholds `unverified`, paid controller-only, $1.00 hard cap per run via `capLlmClient`, cap breach → no report | 10, 14b |
| §8 governance: fairness (decline and 3-D Secure rates by country, card type, account-age band), coverage (PCI DSS, network rules), model and policy cards | 11 |
| §10 Campaigns (admin) and Benchmark pages; Overview counts | 12, 13 |
| §11 unit, adversarial identity paths, integration, live | every task, 14a, 14b |
| §12 global constraints | Global Constraints |

## Controller rulings (binding, from the brief)

- **R1 Modes.** P4 adds exactly one policy, `TS-PAY-MODEL`, through the existing `PAYMENTS_PACK` bootstrap (`registerPaymentsPack`, `services/payments/policies/register-pack.js:12-25`), created in `shadow`; total 34 → 35. The 34 existing policies, all containment modes and all controls stay byte-identical (controller snapshots before/after). Nobody calls `/mode`, `/rollback`, `PATCH`/`POST /policies`, `POST /auto-demotion/run`; never `npm run eval:safety`. The bootstrap is idempotent and never overwrites an existing mode (`policy-registry.js:197-209`: an existing row is only upgraded when `packVersion` rises; P4 keeps `packVersion: 1`).
- **R2 Model `pay-risk-v1`.** Per spec §8: HistGradientBoosting → ONNX (skl2onnx, opset 17, zipmap off) → Triton (`TRITON_URL`), shadow. Training data only from an offline export of simulator replays on named training seeds (never live tables). Whole campaigns held out; leave-one-pattern-out AUC per pattern; labels from ground truth plus dispute outcomes (offline only). Node↔Python feature parity test. MLflow via REST, failure-soft. Raise-only blend (can raise the band, at most to `high`; never lowers; the deterministic score is always stored and stands on any failure); fail-open with code-only reason; versioned model score stored beside the deterministic score. PSI drift per feature on an admin route. Who trains: see plan-writer ruling 2. Triton model-repository placement and loading are controller-only (Task 14b). No Docker change: the existing bind mount and default model-control mode that ATO-4 used.
- **R3 Seeds.** Calibration 1101–1106 only for threshold/blend choices. Spent held-out ranges 1201–1206, 1301–1306, 1401–1406, 1501–1506, 1601–1606 are never reused. Fresh P4 sets: training worlds 2001–2060 (train 2001–2040, validation 2041–2050, test 2051–2060), the model/boost held-out evaluation **1701–1706**, the benchmark episode **1801–1806**, the parity fixture 1990. Each held-out range is spent once (write-once report, no tuning on it).
- **R4 Attack patterns.** Redis counters per spec §8: HMAC keys under `PAYMENTS_HASH_KEY`, TTL, bounded cardinality, payments-namespaced keys (`pay:infra:v1:`), failure-soft; isolation is TTL-proof (keys of a run under another hash key never match). Neo4j: keyed ids only, payments-namespaced labels distinct from ATO's (`PayAccount`, `PayInfra`, `PAY_USED` vs `AtoAccount`, `AtoInfra`, `ATO_USED`), idempotent MERGE, bounded batches, cleanup by runId. Campaign boost raise-only and capped at `grey`; precision on benign lookalikes on held-out seeds reported honestly. `pay_campaigns` has its own id prefix `PCX-`; no raw identity anywhere.
- **R5 Benchmark.** A fresh seeded episode in an isolated namespace that provably never writes live tables (test-enforced + whole-table counts in 14b); frozen configuration; configurations `rules`, `rules_model`, `rules_agent`, `all` (plus `rules_no_campaign`); metrics per spec §8 with network thresholds marked `unverified`. Paid configurations controller-only, hard cap $1.00 per run via `capLlmClient` (`backend/evaluation/safety/benchmarks/capped-llm.js:50`), durable across restarts (plan-writer ruling 18); a cap breach stops the run and writes no report. P4 total paid ≤ $2.
- **R6 Governance.** Fairness adds decline and 3-D Secure rates by country, card type, account-age band using the phase e bucketing and minimum-cell rules (`agents/core/safety/governance/fairness.js:14` `FAIRNESS_CONFIG` = 20 checks / 5 subjects, `:19` `AGE_BANDS`, `:84-85` size buckets). Coverage maps to PCI DSS and card-network rules; every identifier verified against a repo source or marked `unverified` — never invented rule numbers. Model card and policy cards from the pack.
- **R7 Migration 029** (`pay_campaigns`; idempotent; init-postgres block; boot-without-migration isolation tested; cleanup by runId extended).
- **R8 UI.** Campaigns (admin, hashed / masked only) and Benchmark pages; Overview gains counts only. Dark Tailwind, lucide-react, React children only, existing token helpers, no new WS event, no identity on open routes.
- **R9 Not in P4:** risk-profile wiring of payments risk events (still the user's decision — do not wire); the platform confidence calibrator (user's decision — do not touch); promoting any policy.
- **R10 Subagents** never run paid, Docker, migration, gateway, Triton / real-model, real-Kafka, real-Redis / Neo4j or integration commands; unit tests offline with stubs. Implementers strictly one at a time. Sizing ≤ 16 tasks. Kept simulator runs `PSIM-1616_20261216T2231`, `PSIM-2626_20261217T0337`, `PSIM-3636_20261218T0139` (and the P4 kept run `PSIM-4646_…` once 14b makes it) survive every cleanup.
- All earlier Global Constraints hold (spec §12; production stack, database factory + awaited db_ops, ES modules, domain-neutral payment-risk core, label wall, no PAN, secrets never printed, node from repo root, commit trailer exactly `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`, never `git add -f` under `.superpowers/`).

## Plan-writer rulings (spec ambiguities ruled; for the controller to accept or reject)

1. **Task layout (R10 sizing).** Task 0 (controller) + Tasks 1–13 + Task 14 (14a subagent / 14b controller) = 15 units. Order and dependencies: migration 029 + store + cleanup (1); feature vector + Python port + parity (2, independent of 1); training export (3, needs 2); trainer + staging artifacts (4, needs 3); model meta + scorer (5, needs 4); model wiring + TS-PAY-MODEL (6, needs 5); counters + infrastructure keys + hook (7, needs 6 for the ingestion seam); graph + campaigns (8, needs 1, 7); boost + held-out evaluation tooling (9, needs 6, 8); benchmark (10, needs 9); governance (11, needs 6); API (12, needs 6, 8, 10); UI (13, needs 12); integration + docs (14a); live (14b).

2. **Who trains, and where the model lives.** ATO-4 precedent allowed subagent offline CPU training: its Task 4 implementer ran `python3 backend/ml-training/ato/ato_train.py --mlflow none` and committed the ONNX (`.superpowers/sdd/2026-12-14-ato-4-intelligence/progress.md`, line "Task 4: dispatched (BASE 5f9ac29, opus; --mlflow none; controller does the real MLflow run in 15b)"), and the controller retrained with MLflow in 15b and restarted Triton (same file, "15b step 1-2"). The ATO model repository is `backend/ml-training/model-repository/` (`CLAUDE.md:1546`), bind-mounted into Triton read-at-start (`docker-compose.yml:258` `./backend/ml-training/model-repository:/models`; `:259` `tritonserver --model-repository=/models --strict-model-config=false --exit-on-error=false --strict-readiness=false`, default model-control mode `none`, so a new model needs a restart: ATO-4 plan ruling 8, `docs/superpowers/plans/2026-12-14-ato-4-intelligence.md:141`). P4 therefore:
   - Task 4 (subagent, opus) runs the trainer offline with `--mlflow none` and writes the artifacts to a **staging** folder `backend/ml-training/payments/artifacts/pay-risk-v1/` (committed: `config.pbtxt`, `1/model.onnx`, `meta.json`, `model_card.json`) plus `backend/ml-training/payments/reports/pay-risk-v1-training.json`. The subagent never writes under `model-repository/`, never calls Triton or MLflow.
   - Task 14b (controller) re-exports, retrains with `--mlflow "$MLFLOW_TRACKING_URI"`, must reproduce the committed ONNX sha256 (else it reports and stops), copies the staging folder to `backend/ml-training/model-repository/pay-risk-v1/` (placement), commits, runs `docker compose restart triton` (the ATO-4 mechanism; not a compose change) and checks `/v2/models/pay-risk-v1/ready`. During the restart both `ato-risk-v1` and `pay-risk-v1` fail open (code `network` / `timeout`): documented.
   - Node serves only the **placed** copy (`SERVED_DIR`); before placement boot reports `model OFF: model_meta_missing` and the deterministic path is unchanged. Offline evaluation and the benchmark score the staging ONNX in process (its sha256 checked against `meta.json`); 14b checks staging and served files are byte-identical.

3. **Model input = every `features.json` signal in file order, missing = −1** (Task 2). `pay-features-v1` has 19 features and none is `reserved`; `MODEL_FEATURE_IDS` filters on `status !== 'reserved'` anyway (future-proof, ATO precedent `account-security/model-vector.js:8`). Every signal is in [0, 1] (ramps, inverse ramps, lookups with values in [0, 1], identity of a 0/1 linkage: `features.json` transforms), so −1 is out of range; Triton's JSON tensor cannot carry NaN. `MODEL_VECTOR_VERSION = FEATURES_VERSION`.

4. **Parity has three layers** (Tasks 2, 3, 4): a committed fixture `backend/ml-training/payments/fixtures/feature-parity.json` (cases captured from the production scoring path `scoreCheckout` with its existing `onInputs` / `onFeatures` hooks, `score-event.js:9-21`, on parity seed 1990, plus hand-made edge cases) checked exactly by a Node test and to 1e-12 by a pytest; the training export re-computes every row with `computeFeatures` before writing (`export_not_faithful`); the trainer re-computes every row's vector with `pay_features.py` and aborts on the first mismatch (`parity_mismatch`, exit 2).

5. **Labels: ground truth plus dispute outcomes, offline only** (Task 3). Per exported checkout: `yTruth` = 1 when the checkout belongs to a ground-truth label of a checkout-detectable pattern (`card_testing`, `bin_attack`, `stolen_card`, `reshipping_ring`, `ato_linked_spend`: `evaluation/payments/calibrate.js:15` `OBJECTIVE_PATTERNS`); `yDispute` = 1 when the checkout's planned chargeback (not coverage padding, `coverage: true` plan rows) ended `lost` with reason category `fraud` in the real dispute pipeline under the `submit_manual` analyst policy (`dispute-eval.js:61-120`, simulated issuer); training target `y = yTruth OR yDispute`. Friendly fraud (undetectable at checkout by construction) therefore becomes positive only through a lost dispute, as real labels arrive. A benign-by-truth checkout with `yDispute = 1` is label noise from the simulated issuer: counted per split (`positivesBySource`) and disclosed in the card. Metrics are reported against both `y` and `yTruth`.

6. **Splits, worlds and time.** Every seed is its own world (`planFor` run id `PCAL-<seed>`, merchants `SLR-PCAL-<seed>-NNN`, buyers derived from the run id: `evaluation/payments/datasets.js:12-19`, `simulator/ids.js:11`), so seed-disjoint splits are disjoint by account and by whole campaign (label). Anchors put each split strictly later than the previous one (events span `historyDays + minutes` before the anchor, `simulator/plan.js:36`): train 2001–2040 at `2026-09-10T12:00:00.000Z`, validation 2041–2050 at `2026-10-01T12:00:00.000Z`, test 2051–2060 at `2026-10-22T12:00:00.000Z`, calibration 1101–1106 at `PAY_DATASET_ANCHOR` (`2026-12-10T12:00:00.000Z`, `seeds.js:14`). The trainer asserts all three (`split_integrity`, exit 3).

7. **Classifier and bands.** `HistGradientBoostingClassifier(max_iter=300, learning_rate=0.08, max_leaf_nodes=31, min_samples_leaf=40, l2_regularization=1.0, early_stopping=False, class_weight='balanced', random_state=4)` — the ATO-4 parameters, fixed a priori, never tuned. Model score = `floor(100·fround(p) + 0.5)` (Node `Math.fround` parity, ATO precedent `services/ato/model/model-scorer.js:16`). Bands are chosen on the **calibration split (1101–1106) only** (R3): `highFrom` = the smallest integer score whose benign calibration rate at or above it is ≤ 0.5%; `greyFrom` = the same at ≤ 5%, floored at 10 (ATO-4 Task 4 ruling: a picked value below 10 is a drift hazard). Validation and test are reported, never used to choose.

8. **Blend semantics** (Task 6; core `band-raise.js` `applyModel`). The mode of `TS-PAY-MODEL` is resolved in the **same** registry + kill-switch snapshot as the four action policies (`executor.js:97-117` `_snapshot`; P2 review I1: one snapshot per decision); forced-shadow fallbacks apply unchanged. `shadow` / `draft` / `retired` / unknown → the band is unchanged and the record carries `model.wouldRaise` and reason `model_would_raise` when the model band is above the effective band. `flag` / `escalate` / `block` → `band = max(effective, min(modelBand, 'high'))`, reason `model_raise`. The model never produces `critical` (TS-PAY-DECLINE stays deterministic-only, like the agent, `payments-pack.js:26-28`), never lowers, and blends only on pass 1 (basis `deterministic`). A test proves that with TS-PAY-MODEL in shadow the fired rules, bands and action ids equal a run without a model.

9. **Where the model runs and what is stored** (Task 6). In ingestion, right after the deterministic score (`ingestion.js:123`) and before `scores.put` (`:125`), bounded by `PAYMENTS_MODEL_TIMEOUT_MS` (default 25, clamped 5–200) plus the core client's breaker (`account-security/inference-client.js:14`: 5 failures / 60 s, 30 s cool-down, half-open probe). The result is a sibling key `model = { version, value, band, status, reason, ms }` on the existing `pay_scores` row (`stores.js:44`); the deterministic fields are never touched. Fail-open: `status: 'unavailable'` with a code (`timeout`, `breaker_open`, `network`, `http_<n>`, `bad_output`, `bad_input`, `error`). The scoring p95 (`computedMs`) is unaffected; the model's own latency is `/status.model.latencyMs`. The ingest path grows by at most `timeoutMs + 5` ms per checkout (documented).

10. **Drift** (Tasks 4, 5, 6). Reference shares written by the trainer in `meta.json` with the core bin rules (`account-security/drift.js:4-20`: feature bins missing / 0 / (0, .25] / (.25, .5] / (.5, .75] / (.75, 1]; score bins of width 10): features over the train rows, score over the validation rows. The scorer keeps the last 5,000 vectors and scores in memory (restart resets: documented); `GET /api/payments/risk/model/drift` (admin read) returns `driftReport` (PSI per feature and for the score; warn ≥ 0.1, alert ≥ 0.25, `insufficient` below 200 samples, `drift.js:5-6,38-48`).

11. **Infrastructure keys** (Task 7). `createKeyedHasher` (`hashing.js:25-39`) gains `infraKey(kind, value)` = `pi<k>_` + 24 letters a–p of `HMAC-SHA256(PAYMENTS_HASH_KEY, "pay-infra:v1:<kind>:<value>")`, kinds `account` (`pia_`), `card` (`pic_`), `device` (`pid_`), `ip` (`pii_`), `bin` (`pib_`), `shipping` (`pis_`). Inputs are the stored values (`buyerId`, `cardFingerprint`, `deviceKey`, `ipKey`, `bin`, `shippingHash`), so the graph job can rebuild keys from `pay_checkouts` without any raw value. Digit-free (never PAN-shaped), distinct from every stored hash prefix (`hashing.js:9`), not joinable to `pay_checkouts` without the secret, one secret (no new env var). `KEYED_HASH_RE` is unchanged.

12. **Counters (Redis, real time)** (Task 7; config `services/payments/config/pay-campaign-v1.json`). Distinct-member sorted sets, member = keyed infrastructure key, score = event time: `device_cards` (cards per device, 24 h, hot ≥ 5), `ip_cards` (cards per IP, 1 h, hot ≥ 6), `bin_small_cards` (cards with an amount ≤ `features.json params.smallAmount` per BIN, 15 min, hot ≥ 8), `card_accounts` (accounts per card, 7 d, hot ≥ 3). Cap 500 members, TTL = window + 60 min, timeout 50 ms, 256 in flight; failure-soft (`unavailable` with a code; ingestion never waits longer). The store is ATO's domain-neutral `RedisCounterStore` (`services/ato/campaigns/redis-counter-store.js:8-31`, constructor `{ getRedis, isAvailable, prefix }`) with prefix `pay:infra:v1` — imported, never modified (precedent: `services/payments/executor.js:26` imports `../ato/constants.js`); the offline double is `evaluation/shared/memory-counter-store.js:4-14`. Thresholds are a priori; the one permitted adjustment round happens on calibration seeds (ruling 16).

13. **Graph and campaigns** (Task 8). Every 5 minutes (first tick 30 s after boot; never at boot) the service reads the last 30 days of `pay_checkouts` (≤ 20,000 rows; truncated reads never supersede), derives `account → card | device | ip | shipping` edges with ruling-11 keys, MERGEs them into Neo4j in batches of 500 (`PayAccount {key, runId, simulated, runIds}` -[`PAY_USED {edge, firstTs, lastTs}`]-> `PayInfra {key, kind}`; 10 s transaction bound raced client-side; constraints `pay_account_key`, `pay_infra_key`), asks Neo4j for infrastructure shared by 2–50 accounts, and seeds: `shipping` ≥ 3 accounts in 30 d, `device` ≥ 3 accounts in 7 d, `card` ≥ 3 accounts in 30 d; `ip` is reported only. Accounts sharing any seed are unioned; a campaign needs ≥ 3 members. Id `PCX-` + 16 letters A–P of `sha256("pay-campaign:v1:" + naming seed key)` (digit-free, no `CMP-`, pattern or label vocabulary); the naming seed is the one whose rule held first (the `minAccounts`-th smallest first use; ATO-4 Task 9 I1 lesson). `ACTIVE` while the last member activity is < 24 h old, else `CLOSED` (`closedReason` `stale` | `superseded` + `supersededBy`). A run-scoped tick (integration) reconciles only that run's campaigns (ATO-4 15a I1 lesson).

14. **`pay_campaigns` rows hold keys only** (Tasks 1, 8): `members` = account infra keys (`pia_…`, ≤ 200), `memberCount`, `infrastructure` = `[{ kind, key }]` (≤ 200), `seedKinds`, `checkoutIds` (≤ 100 `CHK-` ids, admin views only; a checkout id is not identity and admin checkout views already show it, `api.js:57-58`), `firstSeenAt`, `lastSeenAt`, `status`, `closedReason`, `supersededBy`, `keyId` (the hash key id), `version`, `runId` / `runIds` / `simulated`. No buyer id, card token, fingerprint, BIN, last 4, address hash, device or IP key, raw IP. Admin views show 12-letter prefixes of the infra keys.

15. **Boost: counter hits +15 points, campaign hits at least grey; both capped at grey** (Task 9; core `applyBoost`). Effective band = `max(band, min(bandFor(score + 15), 'grey'))` for a hot counter key; `max(band, 'grey')` when a keyed value of the checkout belongs to an ACTIVE campaign. Reason codes `campaign_counter_<seed>`, `campaign_graph_<kind>`; the action record gains `campaign: { version, hits }` (codes only). The boost runs in the executor before the model blend, on pass 1 only, never routes a checkout to the paid reviewer (the reviewer keys on the deterministic band, `prevention.js:167`), and in shadow changes would-have records only (ATO-4 precedent). `PAYMENTS_CAMPAIGNS=false` disables counters, graph and boost.

16. **Held-out evaluation of model and boost** (Task 9; 14b). `npm run payments:evaluate-intelligence` (free, offline: ONNX in process, memory counters, memory graph, campaign ticks every 5 simulated minutes). Calibration run (1101–1106) is reported and may justify **one** adjustment of the a-priori campaign thresholds (recorded in the ledger); the held-out run on **1701–1706** (`--held-out`) is write-once and refuses an incomplete run (`intelligence_eval_incomplete`, no file). It reports: model AUC / AP per pattern vs benign, label detection at model grey / high, benign model grey / high rates and by persona; campaigns detected (attack / false / mixed by ground truth), Jaccard per attack label, minutes to detection, false campaigns and benign accounts boosted by persona (the benign lookalikes: household, gifter, new_legit, privacy, traveller), benign grey and would-be 3-D Secure per 1,000 with the boost off / on (as configured and enforced).

17. **Benchmark design** (Task 10). Seeds **1801–1806** at `PAY_DATASET_ANCHOR`, default size (150 buyers, 20 merchants, 60 min, 14 d), all six patterns, a fresh private in-memory db, memory counter store, memory graph, private registry (the four action policies at `block` exactly as `prevention-eval.js:47-54`; TS-PAY-MODEL at `block` in `rules_model` and `all`, else shadow), private kill-switch-off controls, the P2 3-D Secure counterfactual (`prevention-eval.js:58-89`), frozen `pay-weights-v0`, `pay-actions-v2`, `pay-campaign-v1`, model sha. Configurations: `rules` (model shadow, boost on), `rules_no_campaign` (boost off), `rules_model`, `rules_agent` (paid), `all` (paid). Metrics per configuration: label detection by pattern (a label is detected when any of its checkouts was stopped or routed to review), fraud USD blocked (observed / simulated split), 3-D Secure challenges per 1,000 legitimate checkouts (all and net-new), false declines (count, per 1,000, USD), chargeback rate (planned chargebacks on authorized checkouts / authorized approved checkouts) beside network monitoring thresholds marked `unverified`, dispute win rate (the real P3 pipeline, `submit_manual`, on the chargebacks of authorized checkouts; simulated issuer disclosed), plus model / campaign / reviewer counters. Reports `backend/evaluation/payments/reports/benchmark/pay-benchmark-<config>-1801-1806.json`, write-once per configuration, written only by a complete run.

18. **Durable paid cap** (Task 10). `FileUsdCap` (`evaluation/payments/paid-ledger.js`) implements the `UsdCap` interface `capLlmClient` uses (`fits(usd)`, `record(usd)`, `spentUsd`, `maxUsd`; `evaluation/safety/classifier/generate-training.js:41-49`) over a synchronous, fsync'd JSON ledger `backend/evaluation/payments/reports/benchmark/paid-ledger.json` (committed in 14b): `fits` refuses when this run's spend + the attempt's worst case exceeds $1.00 **or** the ledger's P4 total + worst case exceeds $2.00; `record` writes through before returning, so a restart (or a crash after any attempt) continues from the recorded total. `capLlmClient` reserves each attempt's worst case before the call and settles afterwards (`capped-llm.js:50-90`), so the ledger never under-records. A cap refusal stops the reviewer and the run throws `usd_cap_reached`; no report is written.

19. **Paid agent path is sandboxed** (Task 10). A fresh `PaymentsGreyReviewAgent` (`agent/grey-review-agent.js:70`) on a fresh `LLMClient({ agentId: 'PAYMENT_RISK' })` wrapped by `capLlmClient(…, FileUsdCap)`, placed in the MarketDojo sandbox (`evaluation/safety/benchmarks/marketdojo/sandbox.js:119` `sandboxAgent`, cost on a private `createBenchCostTracker()`, `defense-runtime.js:94`), then the seven bounded tools are re-attached (they read only the in-memory review context, `agent/bounded-tools.js:7-13`), behind a `PaymentsGreyReviewer` (`review.js:86`) with an in-memory `SafetyBudget` (no Redis provider) and benchmark limits (`maxPerRun` 8 per seed). The shared clients are capped too (ATO-4 `capSharedClients`, `evaluation/ato/benchmark.js:357-379` pattern; safety-hooks refusal `:403-404`). A paid run refuses when the safety runtime's agent hooks are installed (gateway must be stopped). **Disclosure:** P2 found the platform confidence calibrator escalates every LLM-agent decision via POL-004 so grey reviews never raise (`CLAUDE.md` P2 Known limits); R9 forbids touching it, so `rules_agent` is expected to equal `rules` in detection; the report says so.

20. **Fairness for payments** (Task 11). One check per scored checkout in the window: `wouldBe` = the set of `three_ds` / `decline` actions recorded for it (any outcome), `effective` = those `executed`; subject = the checkout's account infra key (`pia_…`, in process only); groups `country` (the account country stored on the checkout), `card_type` (stored), `account_age` (the core `ageBand` of the stored account `createdAt` at the checkout ts). Core change (additive, defaults pinned unchanged): `computeFairness(checks, { rates, dimensions })` accepts a dimension list and counts distinct subjects as `check.subjectId ?? check.sellerId`; the runner passes a scope's `dimensions`. Stored with `scope: 'payments'`; the gateway starts a third scheduler; CLI `npm run payments:fairness` (own composition root; ATO's CLI is not modified).

21. **Coverage identifiers** (Task 11). No PCI DSS or card-network source exists in the repository (`grep -rl "PCI DSS"` finds only CLAUDE.md, the spec and the P2 plan). New catalogues in `frameworks.js`: `pci_dss` (v4.0.1 principal requirements 3, 6, 7, 8, 10, 12 — numbers and titles marked `unverified`; no sub-requirement numbers) and `card_network_rules` (program names only — Visa Acquirer Monitoring Program, Mastercard Excessive Chargeback Program, EMV 3-D Secure liability shift — `unverified`, no rule numbers). Task 0 optionally lets the controller verify them against primary sources (`coverage-sources.md`, ATO-4 ruling 19 precedent); Task 11 flips exactly the listed ones. The five TS-PAY policies and seven payments controls are mapped, so the four P2 `unmapped_subject` errors disappear.

22. **Network thresholds** (Task 10; `evaluation/payments/config/pay-benchmark-v1.json`). Shown beside the chargeback rate with `verification: 'unverified'` and the note "from general knowledge, not a repository source; verify against the current network rules before use": Visa VAMP (2025) and the earlier VDMP 0.9 % / 100 standard threshold, Mastercard ECP 1.5 % / 100 excessive threshold. They classify nothing.

23. **Cleanup** (Tasks 1, 8). `pay_campaigns` joins the run cleanup with ATO's spanning semantics: a campaign whose `runIds` all belong to cleaned runs is deleted; a campaign spanning a kept run is **detached** (the cleaned run's members, checkout ids and run id removed, `runIds` rewritten), never deleted (test with a kept run). `cleanupRun({ getDb, runId, graph })` then deletes the run's Neo4j `PayAccount` nodes and orphaned `PayInfra` nodes (bounded rounds; failure isolated and reported as `neo4j: { deleted } | { error }`). Redis keys are not deleted: they expire by TTL (≤ 7 d + 1 h) and hold keyed hashes only; the integration test uses a test-only hash key, so its keys can never match live ones.

24. **Label wall and leakage.** Every new production module joins `DETECTION_ENTRIES` (`services/payments/__tests__/label-wall.test.js:12-14`). Campaign ids, reason codes, records, Redis keys, Neo4j properties and reports never contain `CMP-`, `PGT-`, a pattern name, a persona name or `ring`. Evaluation and `ml-training/payments` may read labels; production never imports `evaluation/**` or `simulator/**`.

25. **Env.** `.env` is untouched (verified with `grep -q`: `TRITON_URL`, `MLFLOW_TRACKING_URI`, `REDIS_URL`, `CACHE_BACKEND=redis`, `GRAPH_BACKEND=neo4j`, `NEO4J_URL`, `NEO4J_PASSWORD`, `PAYMENTS_HASH_KEY` (64 hex) present; no `PAYMENTS_MODEL*` / `PAYMENTS_CAMPAIGNS*` line). `.env.example` documents `PAYMENTS_MODEL` (default on; `false` → OFF), `PAYMENTS_MODEL_TIMEOUT_MS` (25), `PAYMENTS_CAMPAIGNS` (default on).

26. **Paid estimate.** Code paths are $0 except the benchmark's `rules_agent` and `all`. 14b runs each once at `--max-usd 1.00` under the ledger's $2.00 P4 total. The live run keeps `PAYMENTS_AGENT_REVIEW` and `PAYMENTS_DISPUTE_DRAFTER` at their defaults (off), so it spends nothing. The P1–P3 paid integration cases are not run in P4.

27. **Snapshot rule (14b).** Policies: the 34 existing rows byte-identical; exactly one new row `TS-PAY-MODEL` in `shadow` at version 1; containment and controls identical. `safety_audit_log` grows by one `policy.registered` (TS-PAY-MODEL) plus would-have rollups; `safety_fairness_audits` by the stored payments audit(s). Whole-table counts of `pay_checkouts`, `pay_scores`, `pay_cards`, `pay_ground_truth`, `pay_actions`, `pay_holds`, `pay_disputes`, `pay_dispute_evidence`, `pay_losses`, `pay_campaigns`, `financial_ledger`, `risk_events`, `cases`, `safety_verdicts`, `agent_costs`, `agent_decisions`, plus Redis `DBSIZE` and Neo4j `PayAccount` / `PayInfra` / `AtoAccount` counts are unchanged across every benchmark run and every evaluation run; after the live run they grow by exactly the kept run's rows.

28. **No new risk event, no WS event.** P4 writes no `risk_events` row of any new kind; a model raise or a boost writes none; nothing is published on the WebSocket bus (`/status`, `/overview` counts only).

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

P4-specific:

- **Code and database:** database access only through `getDb` (the factory's `getDbOps`), every `db_ops` call awaited; new code never imports `database.js` (the only edit to `database.js` is the id map, `database.js:250-260`); `db_ops.query` clauses only in the shapes `evaluation/shared/memory-query-db.js:7-17` supports (`=`, `>=`, `<`, `IN`, `@> ?::jsonb`, …) on top-level fields, results re-filtered in JS; every limited query bounds its window in the WHERE clause or reads exhaustively (`queryAllWhere` / `queryAllByRun`, `account-security/fields.js:33-47`). Single definitions (F5): `MODEL_FEATURE_IDS` / `MODEL_MISSING` / `toModelVector` (core `model-vector.js`), `INFRA_PREFIXES` / `INFRA_KEY_RE` (core `hashing.js`), `applyModel` / `applyBoost` / `MODEL_MAX_BAND` (core `band-raise.js`), `CAMPAIGN_ID_PREFIX` / `CAMPAIGN_ID_RE` / `campaignIdFor` (core `campaign-ids.js`), `infraKeysOf` (`campaigns/keys.js`), the campaign config (`campaigns/config.js`), `PAYMENTS_MODEL_POLICY_ID` (`payments-pack.js`), every P4 seed set (`evaluation/payments/seeds.js`).
- **Boundaries:** `agents/core/payment-risk/` imports only Node built-ins, its own files and `account-security/{fields,stats,event-schema}.js` (`payment-risk/__tests__/import-boundary.test.js:9`; unchanged in P4). `services/payments/**` may import the domain-neutral core `account-security/{inference-client,drift,stats,fields,event-schema}.js` and ATO's `RedisCounterStore` (ruling 12); it never imports any other `services/ato/**` module added in P4. ATO code (`services/ato/**`, `agents/core/account-security/**`, `evaluation/ato/**`, `ml-training/ato/**`, `agents/specialized/ato-detection-agent.js`) and `agents/specialized/payment-risk-agent.js` are not modified. Production code never imports `evaluation/**`, test code or `services/payments/simulator/**`. Every new production module joins `DETECTION_ENTRIES`.
- **Identity:** no PAN; P4 ids digit-free (`PCX-` + 16 letters A–P; infra keys `pi<k>_` + 24 letters a–p); `pay_campaigns`, Redis, Neo4j, model records, reports, logs, audit summaries and open routes carry no buyer id, card token, fingerprint, last 4, BIN, address hash, device key, IP key or raw IP; open routes carry counts and codes only; admin routes show 12-letter key prefixes only.
- **Policies and controls:** one row added (`TS-PAY-MODEL`, shadow) by the pack bootstrap; nothing else (R1). Never change a containment mode, quarantine, release or the kill switch; never write `safety_labels`.
- **Simulated data:** every new row carries `runId` (or `runIds`) + `simulated`; `payments:simulate -- --cleanup` also cleans `pay_campaigns` (spanning semantics) and the run's Neo4j nodes; kept runs survive.
- **Paid:** unit tests stub every LLM, HTTP (Triton, MLflow), Redis and Neo4j call. Subagents never run paid, Docker, migration, gateway, Triton, MLflow-writing, real-Kafka, real-Redis / Neo4j, `payments:simulate` (other than `--help` / `--dry-run` through unit tests), held-out (`--held-out`, `1701–1706`, `1801–1806`) or integration commands. Free offline commands subagents may run: the unit commands, `npx vite build`, `npm run payments:export-training`, `python3 backend/ml-training/payments/pay_train.py --mlflow none`, `npm run payments:evaluate-intelligence` (calibration seeds, no `--held-out`), `npm run payments:benchmark -- --seeds 9801 --configs rules,rules_no_campaign,rules_model --no-write` (a non-held-out smoke seed).
- **Committed numbers:** no epoch-millisecond literals in new files (ISO strings); floats in committed reports rounded (USD 2 decimals, rates 4); no 13+ digit runs (`payment-risk/__tests__/no-pan.test.js` scans the new files; Task 1 extends its scope).
- **UI:** dark Tailwind, `lucide-react`, requests through `paymentsRequest` (`src/components/payments/paymentsApi.js:5`), the admin token only via the existing helpers (`src/components/trust-safety/adminToken.js` through `govApi`), React children only (no `dangerouslySetInnerHTML`; force-graph tooltips escaped), page wrappers add no `p-6`, no new WebSocket event.
- **Tests:** Node unit tests offline (`fakeQueryDb` / `createMemoryQueryDb`, stubs through constructors, `vi.mock` / `vi.hoisted` for singletons); Python tests offline (tiny synthetic data, a fake opener for MLflow); integration tests (`*.integration.js`) on the production stack with the gateway **stopped** (the shared guard `__tests__/helpers/gateway-guard.js`): Postgres with 026–029, Kafka, Redis, Neo4j, Triton serving `pay-risk-v1`; no SQLite, no in-memory platform fallback, no `USE_LLM=false`.
- **Workflow:** branch `feature/payments-4` (stacked on `feature/payments-3` @ `781b1ce`, itself on `feature/payments-2` @ `e4ca595`); implementers commit their own task, never push, run strictly one at a time, never `git add -f` under `.superpowers/`, and run the **full** unit command before reporting.
- **Test commands:**
  - Unit (Node): `npx vitest run backend/agents/core/payment-risk backend/services/payments backend/evaluation/payments backend/streaming/__tests__ backend/gateway/__tests__/safety-cors.test.js backend/evaluation/shared/__tests__ backend/services/ato/__tests__/label-wall.test.js backend/services/ato/__tests__/topic-privacy.test.js backend/services/ato/__tests__/ato-pack.test.js backend/agents/core/account-security/__tests__/import-boundary.test.js backend/agents/core/safety/__tests__/audit-log.test.js backend/agents/core/safety/__tests__/private-scope.test.js backend/agents/core/safety/__tests__/private-agent-view.test.js backend/agents/core/safety/__tests__/budget.test.js backend/agents/core/safety/__tests__/llm-rate-limiter.test.js backend/agents/core/safety/__tests__/fairness.test.js backend/agents/core/safety/__tests__/coverage.test.js backend/agents/specialized/__tests__ backend/services/trust-safety/__tests__ backend/services/case-queue backend/services/financial-platform/__tests__`
  - Unit (Python): `python3 -m pytest backend/ml-training/payments/tests -q` and (unchanged, proves the shared imports) `python3 -m pytest backend/ml-training/ato/tests -q`
  - UI: `npx vite build`
  - Integration (controller only): `npm run test:integration:payments`

## Model tiers and who runs what

| Task | Implementer | Why |
|---|---|---|
| 0 | controller | snapshots, `.env` checks, service probes |
| 1 Migration 029, `pay_campaigns` store, cleanup | sonnet | DDL + cleanup mechanics |
| 2 Model vector, Python feature port, parity fixture, P4 seeds | **opus** | parity correctness |
| 3 Training export (truth + dispute labels) | **opus** | label leakage, split integrity |
| 4 Trainer, ONNX, bands, staging artifacts, model card | **opus** | measurement honesty |
| 5 Model meta, scorer, card | sonnet | client wiring |
| 6 TS-PAY-MODEL, model step, blend, boot, status, drift | **opus** | decision path, policy safety |
| 7 Infrastructure keys, counters, ingestion hook | **opus** | privacy, failure isolation |
| 8 Graph, detection, campaign service, Neo4j cleanup | **opus** | privacy, idempotency, cleanup |
| 9 Boost, replay hooks, ONNX in process, held-out evaluation | **opus** | measurement honesty |
| 10 Benchmark, durable paid ledger, sandboxed agent | **opus** | money caps, isolation |
| 11 Fairness, coverage, cards, extension | sonnet | governance plumbing |
| 12 Intelligence API, overview counts | **opus** | privacy of routes |
| 13 UI | sonnet | pages |
| 14a Integration test + docs | **opus** | privacy and isolation invariants on the real stack |
| 14b Live verification | **controller only** | paid, Docker restart, migration, gateway, Triton, MLflow |

## File Structure

```
backend/shared/common/migrations/029-payments-intelligence.js, 029-payments-intelligence.pg.sql       # CREATE (Task 1)
backend/shared/common/migrations/index.js, init-postgres.sql, database.js                             # MODIFY (Task 1)
backend/services/payments/tables.js, simulator/cleanup.js                                              # MODIFY (Tasks 1, 8)
backend/agents/core/payment-risk/campaign-ids.js, hashing.js                                           # CREATE / MODIFY (Task 1; hashing again in Task 7)
backend/services/payments/campaigns/store.js                                                           # CREATE (Task 1)
backend/services/payments/__tests__/migration-029.test.js, campaign-store.test.js                      # CREATE (Task 1)
backend/services/payments/__tests__/payments-{1,2,3}.integration.js                                    # MODIFY (Task 1): cleanup key sets
backend/agents/core/payment-risk/__tests__/no-pan.test.js                                              # MODIFY (Task 1): scope
backend/agents/core/payment-risk/model-vector.js, __tests__/model-vector.test.js                       # CREATE (Task 2)
backend/evaluation/payments/seeds.js, parity-fixture.js, replay.js                                     # MODIFY / CREATE (Task 2)
backend/evaluation/payments/__tests__/feature-parity.test.js, seeds.test.js                            # CREATE (Task 2)
backend/ml-training/payments/pay_features.py, fixtures/feature-parity.json                             # CREATE (Task 2)
backend/ml-training/payments/tests/conftest.py, tests/test_features_parity.py                          # CREATE (Task 2)
backend/evaluation/payments/training-export.js, training-export-cli.js, dispute-eval.js                # CREATE / MODIFY (Task 3)
backend/evaluation/payments/__tests__/training-export.test.js                                          # CREATE (Task 3)
package.json, .gitignore                                                                               # MODIFY (Tasks 3, 9, 10, 11)
backend/ml-training/payments/pay_shared.py, pay_dataset.py, pay_export.py, pay_train.py, pay_score_onnx.py   # CREATE (Task 4)
backend/ml-training/payments/tests/helpers.py, test_dataset.py, test_train.py, test_score_onnx.py, test_shared.py   # CREATE (Task 4)
backend/ml-training/payments/artifacts/pay-risk-v1/{config.pbtxt, 1/model.onnx, meta.json, model_card.json}   # CREATE (Task 4, generated)
backend/ml-training/payments/reports/pay-risk-v1-training.json                                         # CREATE (Task 4, generated)
backend/services/payments/model/model-meta.js, model-scorer.js, card.js                                # CREATE (Task 5)
backend/services/payments/__tests__/model-meta.test.js, model-scorer.test.js                           # CREATE (Task 5)
backend/agents/core/payment-risk/band-raise.js, __tests__/band-raise.test.js                           # CREATE (Task 6), MODIFY (Task 9)
backend/services/payments/policies/payments-pack.js, ingestion.js, prevention.js, executor.js, boot.js, api.js, status-view.js, constants.js   # MODIFY (Task 6)
backend/services/payments/__tests__/model-wiring.test.js, payments-pack.test.js, boot.test.js, executor.test.js, label-wall.test.js   # CREATE / MODIFY (Task 6)
backend/agents/core/payment-risk/velocity-counters.js, __tests__/velocity-counters.test.js             # CREATE (Task 7)
backend/services/payments/config/pay-campaign-v1.json, campaigns/config.js, campaigns/keys.js, campaigns/counters.js, campaigns/hook.js   # CREATE (Task 7)
backend/services/payments/__tests__/campaign-counters.test.js                                          # CREATE (Task 7)
backend/agents/core/payment-risk/campaign-detect.js, __tests__/campaign-detect.test.js                 # CREATE (Task 8)
backend/services/payments/campaigns/neo4j-graph.js, service.js, boot.js                                # CREATE (Task 8)
backend/evaluation/payments/memory-pay-graph.js                                                        # CREATE (Task 8)
backend/services/payments/__tests__/campaign-service.test.js, neo4j-graph.test.js                      # CREATE (Task 8)
backend/evaluation/shared/__tests__/memory-query-db-guard.test.js                                      # MODIFY (Task 8): the new memory double
backend/evaluation/payments/onnx-scoring.js, intelligence-eval.js, intelligence-eval-cli.js            # CREATE (Task 9)
backend/evaluation/payments/__tests__/intelligence-eval.test.js                                        # CREATE (Task 9)
backend/services/payments/__tests__/campaign-boost.test.js                                             # CREATE (Task 9)
backend/evaluation/payments/paid-ledger.js, benchmark.js, benchmark-cli.js, config/pay-benchmark-v1.json   # CREATE (Task 10)
backend/evaluation/payments/__tests__/paid-ledger.test.js, benchmark.test.js                           # CREATE (Task 10)
backend/agents/core/safety/governance/fairness.js, frameworks.js                                       # MODIFY (Task 11)
backend/services/trust-safety/governance/fairness-runner.js, extensions.js                             # MODIFY (Task 11)
backend/services/payments/governance/extension.js, coverage-payments.js, fairness-source.js, fairness-cli.js   # CREATE (Task 11)
backend/services/payments/__tests__/payments-governance.test.js; agents/core/safety/__tests__/fairness.test.js, coverage.test.js   # CREATE / MODIFY (Task 11)
backend/gateway/server.js                                                                              # MODIFY (Tasks 11, 12)
backend/services/payments/intelligence/api.js, overview.js, benchmark-reports.js                       # CREATE (Task 12)
backend/services/payments/__tests__/api-intelligence.test.js                                           # CREATE (Task 12)
src/pages/payments/Campaigns.jsx, src/pages/payments/PaymentsBenchmark.jsx                             # CREATE (Task 13)
src/components/payments/intelligence/CampaignGraph.jsx, IntelligenceCard.jsx, intelligenceFormat.js    # CREATE (Task 13)
src/App.jsx, src/components/Layout.jsx, src/pages/payments/PaymentsOverview.jsx, src/components/trust-safety/governance/FairnessCard.jsx   # MODIFY (Task 13)
backend/services/payments/__tests__/ui-intelligence-format.test.js                                     # CREATE (Task 13)
backend/services/payments/__tests__/payments-4.integration.js                                          # CREATE (Task 14a)
CLAUDE.md, .env.example                                                                                # MODIFY (Tasks 6, 14a, 14b)
```

## One-time setup (Task 0, controller)

Verified while writing, read-only on `feature/payments-4` @ `781b1ce` (working tree clean; no DB, Kafka, Redis, Neo4j, Triton, MLflow or network call; `.env` checked with `grep -q` only):
- **Repository:** migrations end at 028 (`migrations/index.js:33,63`; the 028 block ends `init-postgres.sql:824`); id map ends `financial_ledger: 'entry_id'` (`database.js:260`). No `pay_campaigns`, `services/payments/{model,campaigns,intelligence,governance}/`, `backend/ml-training/payments/`, `TS-PAY-MODEL`, `PCX-` or `pay-risk-v1` exists (`grep -rl` over `backend src docs`: nothing). `backend/ml-training/model-repository/` holds `ato-risk-v1/` and `onboarding-risk-v1/` (config only). `.gitignore:36` ignores `/backend/ml-training/ato/data/` only.
- **Scoring seam:** `PaymentsIngestion._checkoutOnce` scores at `ingestion.js:123` (`const { raw, signal: _signal, ...score } = await this.scorer.score(...)`), stores `pay_scores` at `:125`, the commit marker at `:128`, admits pass 1 at `:134` (`p.admitCheckout({ checkout: row, score, raw })`); `createPaymentsIngestion({ getDb, secret, scorer, weights, ... })` at `:244-254`. `scoreCheckout` already offers `onInputs` / `onFeatures` (`agents/core/payment-risk/score-event.js:9-21`); `createCapturingScorer` passes only `onFeatures` (`evaluation/payments/replay.js:19-21`).
- **Prevention seam:** `PaymentsPrevention.admitCheckout({ checkout, score, raw })` (`prevention.js:141-153`) enqueues `executor.decide({ checkout, score, band: score?.band, basis: 'deterministic', raw })` (`:145`); the reviewer is enqueued on the deterministic `score.band === 'grey'` (`:167`). `PaymentsExecutor._snapshot(policyIds = Object.values(POLICY_BY_ACTION))` (`executor.js:97-117`), `modeOf` (`:118`), `_decide` (`:132-151`), the record (`:184-193`), `killSwitchOn` from `../ato/constants.js` (`:26`).
- **Pack:** `PAYMENTS_POLICY_IDS` (4, `payments-pack.js:14`), `PACK_VERSION = 1` (`:15`), `PAYMENTS_POLICIES` (`:19-40`), `POLICY_BY_ACTION` (`:43`), `PAYMENTS_PACK` (`:45`); `registerPaymentsPack` (`register-pack.js:12-25`, shadow-only check `:16`, log `:23`); gateway call `server.js:497`. `privateRegistry(posture)` registers `PAYMENTS_POLICIES` (`evaluation/payments/prevention-eval.js:47-54`); `overview.js:63` and `api.js:76-80` iterate `PAYMENTS_POLICY_IDS`.
- **Shared, domain-neutral helpers reused (not modified):** core `account-security/inference-client.js:14` (`createInferenceClient({ baseUrl, model, input, output, positiveIndex, timeoutMs, failures, windowMs, cooldownMs, fetchImpl, now })` → `{ infer, ready, status }`), `account-security/drift.js:4-48` (`FEATURE_BINS`, `driftReport`), `account-security/stats.js` (`percentiles`); ATO `services/ato/campaigns/redis-counter-store.js:8-31` (`RedisCounterStore({ getRedis, isAvailable, prefix })`); `evaluation/shared/memory-counter-store.js:4-14`; `shared/common/redis-client.js:17` (`getRedisClient`, null unless `CACHE_BACKEND=redis`), `:75` (`isRedisAvailable`); `graph/neo4j-client.js:18-36` (`getNeo4jDriver`); Python `backend/ml-training/ato/mlflow_rest.py` (`MlflowRest`) and `ato_export.py` (`export_onnx`, `onnx_probabilities`, `onnx_parity`, `describe`).
- **Paid machinery:** `capLlmClient(client, cap, { onStop })` (`evaluation/safety/benchmarks/capped-llm.js:50-90`), `UsdCap` (`evaluation/safety/classifier/generate-training.js:41-49`), `createBenchCostTracker` (`evaluation/safety/benchmarks/defense-runtime.js:94`), `sandboxAgent` / `sandboxLlmClient` (`marketdojo/sandbox.js:119`, `:85`), ATO-4's paid reviewer and shared-client caps (`evaluation/ato/benchmark.js:312-379`, safety-hooks refusal `:403-404`); `PaymentsGreyReviewAgent` (`agent/grey-review-agent.js:70-144`), `PaymentsGreyReviewer` (`review.js:86`), `createPaymentsReviewer` (`review.js:271`), `SafetyBudget` (no Redis provider → per-process counter, `agents/core/safety/budget.js:11-17`).
- **Governance:** `computeFairness(checks, config)` (`fairness.js:87`, `DIMENSIONS` `:15`, subjects counted as `sellerId`), `runFairnessAudit` (`trust-safety/governance/fairness-runner.js:34-46`), `fairnessScopes` (`:27`), `extensionFairnessScopes` (`extensions.js:33-37`), `registerGovernanceExtension` (`extensions.js:7`; the gateway registers ATO's at `server.js:492`), schedulers `server.js:1213-1216`, `FRAMEWORKS` (`frameworks.js:130-147`, item helpers `u()` `:11`), ATO's composition-root CLI (`services/ato/governance/fairness-cli.js`, npm `safety:fairness`).
- **`.env` (grep -q):** `PAYMENTS_HASH_KEY` (64 hex), `TRITON_URL`, `MLFLOW_TRACKING_URI`, `REDIS_URL`, `CACHE_BACKEND=redis`, `GRAPH_BACKEND=neo4j`, `NEO4J_URL`, `NEO4J_PASSWORD`, `USE_LLM=true`, `OPENAI_API_KEY`, `SAFETY_ADMIN_TOKEN` present; no `PAYMENTS_MODEL*` or `PAYMENTS_CAMPAIGNS*` line (code defaults: model on, campaigns on).
- **Python:** `/opt/anaconda3/bin/python3`: scikit-learn 1.7.2, skl2onnx 1.21.0, onnx 1.17.0, onnxruntime 1.23.2, numpy 2.2.6 (imported successfully while writing).

```bash
cd /Users/ranakhan/ClaudeCodeTest/fraud-detection-dashboard
git status --short && git branch --show-current && git log --oneline -1     # clean, feature/payments-4, 781b1ce
SCRATCH=<controller scratchpad dir>
PSQL="docker exec fraud-detection-dashboard-postgres-1 psql -U fraud_user -d fraud_detection -At"
NEO="docker exec fraud-detection-dashboard-neo4j-1 cypher-shell -u neo4j -p \"\$(grep '^NEO4J_PASSWORD=' .env | cut -d= -f2-)\""   # password never echoed
# 1) Services (16 running) and the endpoints the plan relies on (read-only; no values printed)
docker ps --format '{{.Names}}' | wc -l
curl -s -o /dev/null -w 'triton %{http_code}\n' http://localhost:8010/v2/health/ready
curl -s -o /dev/null -w 'ato-risk-v1 %{http_code}\n' http://localhost:8010/v2/models/ato-risk-v1/ready
curl -s -o /dev/null -w 'mlflow %{http_code}\n' http://localhost:5001/health
curl -s "http://localhost:5001/api/2.0/mlflow/experiments/get-by-name?experiment_name=pay-risk" | head -c 120; echo   # RESOURCE_DOES_NOT_EXIST expected
docker exec fraud-detection-dashboard-redis-1 redis-cli ping
docker exec fraud-detection-dashboard-redis-1 redis-cli --scan --pattern 'pay:infra:*' | wc -l                     # 0 expected
eval "$NEO 'MATCH (n) WHERE n:PayAccount OR n:PayInfra RETURN count(n)'"                                        # 0 expected
eval "$NEO 'MATCH (n) WHERE n:AtoAccount OR n:AtoInfra RETURN count(n)'" > "$SCRATCH/pay4-neo4j-ato-before.txt"
# 2) Snapshots (compared in 14b)
$PSQL -c "select policy_id, data::text from safety_policies order by 1" > "$SCRATCH/pay4-policies-before.txt"     # expect 34 rows (4 TS-PAY shadow)
$PSQL -c "select policy_id, data->>'mode' from safety_policies order by 1" > "$SCRATCH/pay4-modes-before.txt"
$PSQL -c "select agent_id, data::text from capability_manifests order by 1" > "$SCRATCH/pay4-containment-before.txt"
$PSQL -c "select data from safety_controls where control_id='global'" > "$SCRATCH/pay4-controls-before.txt"
$PSQL -c "select coalesce(max((data->>'seq')::bigint),0) from safety_audit_log" > "$SCRATCH/pay4-audit-before.txt"
for t in sellers payments buyer_checks transactions cases seller_risk_profiles risk_events auth_events ato_actions ato_campaigns safety_verdicts safety_fairness_audits agent_costs agent_decisions pay_checkouts pay_scores pay_cards pay_ground_truth pay_actions pay_holds pay_disputes pay_dispute_evidence pay_losses financial_ledger; do
  $PSQL -c "select '$t', count(*) from $t"
done > "$SCRATCH/pay4-rowcounts-before.txt"
$PSQL -c "select to_regclass('public.pay_campaigns')" > "$SCRATCH/pay4-campaigns-before.txt"                     # expect empty (table absent)
docker exec fraud-detection-dashboard-redis-1 redis-cli dbsize > "$SCRATCH/pay4-redis-dbsize-before.txt"
# 3) Baselines (14a reports only NEW failures)
npx vitest run 2>&1 | tail -6 > "$SCRATCH/pay4-vitest-baseline.txt"
python3 -m pytest backend/ml-training/ato/tests -q 2>&1 | tail -3 > "$SCRATCH/pay4-pytest-ato-baseline.txt"
# 4) .env prerequisites (no values printed)
for p in '^PAYMENTS_HASH_KEY=[0-9a-fA-F]{64}\s*$' '^TRITON_URL=.' '^MLFLOW_TRACKING_URI=.' '^REDIS_URL=.' '^CACHE_BACKEND=redis' '^GRAPH_BACKEND=neo4j' '^NEO4J_PASSWORD=.' '^USE_LLM=true' '^OPENAI_API_KEY=.' '^SAFETY_ADMIN_TOKEN=.' '^DB_BACKEND=postgres' '^STREAMING_BACKEND=kafka'; do grep -qE "$p" .env && echo "ok $p" || echo "MISSING $p"; done
grep -qE '^(PAYMENTS_MODEL|PAYMENTS_MODEL_TIMEOUT_MS|PAYMENTS_CAMPAIGNS)=' .env && echo 'P4 vars present in .env (respect them)' || echo 'no P4 vars in .env (code defaults: model on, campaigns on)'
```

5) **Coverage sources (optional; plan-writer ruling 21).** If the controller has network access, check each PCI DSS requirement number and title of Task 11 against the PCI SSC document library (PCI DSS v4.0.1) and each network program name against the Visa / Mastercard / EMVCo public pages; write `.superpowers/sdd/2026-12-19-payments-4-intelligence/coverage-sources.md` with one line per identifier: `id | title as published | verified | URL | retrieved date` or `id | — | not found`. Task 11's implementer flips exactly those to `verified` with the URL and date; everything else stays `unverified`. Skipping this step is acceptable (all `unverified`, as ATO-4 shipped).

Expected: 34 policy rows (4 `TS-PAY-*` shadow), kill switch off; `pay_campaigns` absent; Triton ready with `ato-risk-v1` ready; the kept runs `PSIM-1616_20261216T2231`, `PSIM-2626_20261217T0337`, `PSIM-3636_20261218T0139` present in `pay_checkouts`; record BASE = `git rev-parse HEAD`, the vitest baseline (P3 end: 25 failed files / 6 failed tests) and the ATO pytest baseline in the ledger. No `.env` change in Task 0.

---
### Task 1: Migration 029 (`pay_campaigns`), the campaign id and infrastructure-key formats, the campaign store, missing-table detection, cleanup by runId with spanning semantics

**Implementer:** sonnet.

**Files:**
- Create: `backend/shared/common/migrations/029-payments-intelligence.js`, `backend/shared/common/migrations/029-payments-intelligence.pg.sql`
- Modify: `backend/shared/common/migrations/index.js` (import after `:33`, entry after `:63`), `backend/shared/common/init-postgres.sql` (append after `:824`), `backend/shared/common/database.js` (id map after `:260`)
- Create: `backend/agents/core/payment-risk/campaign-ids.js`
- Modify: `backend/agents/core/payment-risk/hashing.js` (constants only; the `infraKey` method is Task 7)
- Modify: `backend/services/payments/tables.js` (after `:45`)
- Create: `backend/services/payments/campaigns/store.js`
- Modify: `backend/services/payments/simulator/cleanup.js` (`readRun` `:75-80`, `countRunRows` `:82-90`, `cleanupRun` `:92-119`)
- Test: `backend/services/payments/__tests__/migration-029.test.js`, `backend/services/payments/__tests__/campaign-store.test.js` (create)
- Modify tests (R7 key sets): `backend/services/payments/__tests__/payments-1.integration.js:203`, `payments-2.integration.js:466` (and its `:178` block if it lists keys), `payments-3.integration.js` (the cleanup key-set assertion near `:226`), `backend/agents/core/payment-risk/__tests__/no-pan.test.js:10-17` (scope)

**Interfaces:**
- Consumes: `rowData`, `queryAllWhere`, `queryAllByRun`, `errorCode` (`agents/core/account-security/fields.js:33-50`); `RUN_ID_RE` (`services/payments/constants.js:4`), `TS_RE`, `CHECKOUT_ID_RE` (`:5`); `toLetters` (`agents/core/payment-risk/hashing.js:23`).
- Produces:
  - `INTELLIGENCE_TABLES = { pay_campaigns: 'campaign_id' }`, `isMissingIntelligenceTable(err) → boolean` (`tables.js`).
  - Core `campaign-ids.js`: `CAMPAIGN_ID_PREFIX = 'PCX-'`, `CAMPAIGN_ID_RE = /^PCX-[A-P]{16}$/`, `campaignIdFor(seedKey) → string`.
  - Core `hashing.js`: `INFRA_PREFIXES` (`{ account: 'pia_', card: 'pic_', device: 'pid_', ip: 'pii_', bin: 'pib_', shipping: 'pis_' }`), `INFRA_KINDS`, `INFRA_BODY_RE_SOURCE = '[a-p]{24}'`, `INFRA_KEY_RE`, `infraKindOf(key) → kind | null`.
  - `CampaignStore({ getDb })`: `upsert(c) → row` (whitelisted, validated), `get(id)`, `listSince({ sinceIso, status, limit ≤ 500 }) → { campaigns, truncated }`, `listActive() → rows` (exhaustive), `listClosedSince(sinceIso) → rows`, `listSpanningRun(runId) → rows` (exhaustive), `delete(id)`, `detachRun(c, runId) → row` (pure: the row without the run's members / checkouts / run id); constants `CAMPAIGN_TABLE`, `CAMPAIGN_STATUSES`, `CLOSED_REASONS`, `CAMPAIGN_LIMITS`, `CAMPAIGN_VERSION = 'pay-campaign-v1'`.
  - `countRunRows` gains key `pay_campaigns`; `cleanupRun({ getDb, runId, graph = null })` gains `pay_campaigns` (campaigns touched: deleted or detached) and, only when `graph` is passed, `neo4j: { deleted } | { error }`.

- [ ] **Step 1: Write the failing tests**

`backend/services/payments/__tests__/migration-029.test.js`:

```js
// backend/services/payments/__tests__/migration-029.test.js — plan P4 Task 1 (R7): idempotent, mirrored in init-postgres.sql,
// registered, id map; missing-table detection is table-specific; cleanup covers pay_campaigns with spanning semantics and
// tolerates the table's absence; the graph hook is failure-isolated.
import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'fs';
import migration, { TABLES } from '../../../shared/common/migrations/029-payments-intelligence.js';
import { INTELLIGENCE_TABLES, isMissingIntelligenceTable, isMissingDisputeTable, isMissingPaymentsTable } from '../tables.js';
import { countRunRows, cleanupRun, RUN_TABLES } from '../simulator/cleanup.js';
import { CampaignStore } from '../campaigns/store.js';
import { campaignIdFor } from '../../../agents/core/payment-risk/campaign-ids.js';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';

const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const PG = [
  "CREATE TABLE IF NOT EXISTS pay_campaigns (\n    campaign_id TEXT PRIMARY KEY,\n    data JSONB NOT NULL DEFAULT '{}',",
  "CREATE INDEX IF NOT EXISTS idx_pay_campaigns_status_last ON pay_campaigns ((data->>'status'), (data->>'lastSeenAt'));",
  "CREATE INDEX IF NOT EXISTS idx_pay_campaigns_last ON pay_campaigns ((data->>'lastSeenAt'));",
  "CREATE INDEX IF NOT EXISTS idx_pay_campaigns_run ON pay_campaigns ((data->>'runId'));",
  "CREATE INDEX IF NOT EXISTS idx_pay_campaigns_runids ON pay_campaigns USING GIN ((data->'runIds') jsonb_path_ops);"
];
const missing = (t) => Object.assign(new Error(`relation "${t}" does not exist`), { code: '42P01' });
const key = (p, c) => `${p}_${c.repeat(24)}`;
const campaign = (over = {}) => ({
  campaignId: campaignIdFor('pis_' + 'a'.repeat(24)), status: 'ACTIVE', version: 'pay-campaign-v1', keyId: 'abcdabcd',
  members: [{ key: key('pia', 'b'), runId: 'PSIM-C' }, { key: key('pia', 'c'), runId: 'PSIM-C' }, { key: key('pia', 'd'), runId: 'PSIM-C' }],
  infrastructure: [{ kind: 'shipping', key: key('pis', 'a') }], seedKinds: ['shipping'],
  checkouts: [{ checkoutId: 'CHK-A1', runId: 'PSIM-C' }], firstSeenAt: '2026-12-10T10:00:00.000Z', lastSeenAt: '2026-12-10T11:00:00.000Z',
  detectedAt: '2026-12-10T11:05:00.000Z', updatedAt: '2026-12-10T11:05:00.000Z', simulated: true, ...over
});

describe('migration 029', () => {
  it('the Postgres file and the init-postgres block hold the same idempotent DDL', () => {
    const pg = read('../../../shared/common/migrations/029-payments-intelligence.pg.sql');
    const init = read('../../../shared/common/init-postgres.sql');
    for (const s of PG) { expect(pg).toContain(s); expect(init).toContain(s); }
    expect(pg).not.toMatch(/DROP|ALTER|DELETE/i);
  });
  it('is registered after 028 and the id map knows the table', () => {
    const idx = read('../../../shared/common/migrations/index.js');
    expect(idx).toMatch(/import paymentsIntelligence from '\.\/029-payments-intelligence\.js'/);
    expect(idx).toMatch(/\{ version: '029', name: 'payments-intelligence', migration: paymentsIntelligence \}/);
    expect(read('../../../shared/common/database.js')).toMatch(/pay_campaigns: 'campaign_id'/);
    expect(TABLES).toEqual({ pay_campaigns: 'campaign_id' });
    expect(INTELLIGENCE_TABLES).toEqual(TABLES);
  });
  it('the SQLite twin creates and drops the table and its indexes', () => {
    const run = [];
    const db = { exec: (s) => run.push(s) };
    migration.up(db); migration.down(db);
    expect(run.join('\n')).toMatch(/CREATE TABLE IF NOT EXISTS pay_campaigns/);
    expect(run.join('\n')).toMatch(/DROP TABLE IF EXISTS pay_campaigns/);
  });
  it('missing-table detection is specific to pay_campaigns', () => {
    expect(isMissingIntelligenceTable(missing('pay_campaigns'))).toBe(true);
    expect(isMissingIntelligenceTable(Object.assign(new Error(''), { code: '42P01' }))).toBe(true);
    expect(isMissingIntelligenceTable(new Error('no such table: pay_campaigns'))).toBe(true);
    expect(isMissingIntelligenceTable(missing('pay_losses'))).toBe(false);
    expect(isMissingIntelligenceTable(Object.assign(new Error('column x'), { code: '42703' }))).toBe(false);
    expect(isMissingDisputeTable(missing('pay_campaigns'))).toBe(false);
    expect(isMissingPaymentsTable(missing('pay_campaigns'))).toBe(false);
  });
  it('RUN_TABLES is unchanged: campaigns are cleaned with their own spanning rule', () => {
    expect(RUN_TABLES.map(t => t[0])).toEqual(['pay_checkouts', 'pay_scores', 'pay_cards', 'pay_ground_truth', 'risk_events', 'pay_actions', 'pay_holds', 'pay_disputes', 'pay_dispute_evidence', 'pay_losses']);
  });
});

describe('cleanup by runId: pay_campaigns', () => {
  it('counts, deletes a single-run campaign and leaves other runs alone', async () => {
    const db = fakeQueryDb();
    const store = new CampaignStore({ getDb: () => db });
    await store.upsert(campaign());
    const other = campaign({ campaignId: campaignIdFor('pis_' + 'e'.repeat(24)), members: [{ key: key('pia', 'f'), runId: 'PSIM-D' }, { key: key('pia', 'g'), runId: 'PSIM-D' }, { key: key('pia', 'h'), runId: 'PSIM-D' }], checkouts: [] });
    await store.upsert(other);
    expect(await countRunRows({ getDb: () => db, runId: 'PSIM-C' })).toMatchObject({ pay_campaigns: 1 });
    expect(await cleanupRun({ getDb: () => db, runId: 'PSIM-C' })).toMatchObject({ pay_campaigns: 1 });
    expect(await store.get(campaign().campaignId)).toBeNull();
    expect(await store.get(other.campaignId)).toMatchObject({ runIds: ['PSIM-D'] });
    expect(await countRunRows({ getDb: () => db, runId: 'PSIM-C' })).toMatchObject({ pay_campaigns: 0 });
  });
  it('detaches (never deletes) a campaign that spans a kept run', async () => {
    const db = fakeQueryDb();
    const store = new CampaignStore({ getDb: () => db });
    const span = campaign({ members: [{ key: key('pia', 'b'), runId: 'PSIM-C' }, { key: key('pia', 'c'), runId: 'PSIM-KEPT' }, { key: key('pia', 'd'), runId: 'PSIM-KEPT' }], checkouts: [{ checkoutId: 'CHK-A1', runId: 'PSIM-C' }, { checkoutId: 'CHK-K1', runId: 'PSIM-KEPT' }] });
    await store.upsert(span);
    const out = await cleanupRun({ getDb: () => db, runId: 'PSIM-C' });
    expect(out.pay_campaigns).toBe(1);
    const left = await store.get(span.campaignId);
    expect(left.runIds).toEqual(['PSIM-KEPT']);
    expect(left.members.map(m => m.runId)).toEqual(['PSIM-KEPT', 'PSIM-KEPT']);
    expect(left.checkouts.map(c => c.checkoutId)).toEqual(['CHK-K1']);
    expect(left.runId).toBe('PSIM-KEPT');
    expect(await countRunRows({ getDb: () => db, runId: 'PSIM-KEPT' })).toMatchObject({ pay_campaigns: 1 });
  });
  it('a mixed (live + simulated) campaign is detached, never deleted, and never blocks the cleanup', async () => {
    const db = fakeQueryDb();
    const store = new CampaignStore({ getDb: () => db });
    const mixed = campaign({ simulated: false, members: [{ key: key('pia', 'b'), runId: 'PSIM-C' }, { key: key('pia', 'c'), runId: null }, { key: key('pia', 'd'), runId: null }] });
    await store.upsert(mixed);
    await expect(cleanupRun({ getDb: () => db, runId: 'PSIM-C' })).resolves.toMatchObject({ pay_campaigns: 1 });
    expect((await store.get(mixed.campaignId)).members.map(m => m.runId)).toEqual([null, null]);
  });
  it('a missing 029 table holds no campaign; any other read error propagates', async () => {
    const base = fakeQueryDb();
    const no029 = { ...base, query: async (t, ...a) => { if (t === 'pay_campaigns') throw missing('pay_campaigns'); return base.query(t, ...a); } };
    expect(await countRunRows({ getDb: () => no029, runId: 'PSIM-C' })).toMatchObject({ pay_campaigns: 0 });
    const broken = { ...base, query: async (t, ...a) => { if (t === 'pay_campaigns') throw new Error('connection refused'); return base.query(t, ...a); } };
    await expect(countRunRows({ getDb: () => broken, runId: 'PSIM-C' })).rejects.toThrow(/connection refused/);
  });
  it('the graph hook runs after Postgres and is failure-isolated; no graph -> no neo4j key', async () => {
    const db = fakeQueryDb();
    const ok = { deleteRun: vi.fn(async () => 7) };
    expect(await cleanupRun({ getDb: () => db, runId: 'PSIM-C', graph: ok })).toMatchObject({ neo4j: { deleted: 7 } });
    expect(ok.deleteRun).toHaveBeenCalledWith('PSIM-C');
    const bad = { deleteRun: vi.fn(async () => { throw Object.assign(new Error('bolt down 10.0.0.1'), { code: 'ServiceUnavailable' }); }) };
    const out = await cleanupRun({ getDb: () => db, runId: 'PSIM-C', graph: bad });
    expect(out.neo4j).toEqual({ error: 'ServiceUnavailable' });
    expect(JSON.stringify(out)).not.toMatch(/10\.0\.0\.1/);
    expect(Object.keys(await cleanupRun({ getDb: () => db, runId: 'PSIM-C' }))).not.toContain('neo4j');
  });
});
```

`backend/services/payments/__tests__/campaign-store.test.js`:

```js
// backend/services/payments/__tests__/campaign-store.test.js — plan P4 Task 1 (ruling 14): keys only, whitelisted, bounded.
import { describe, it, expect } from 'vitest';
import { CampaignStore, CAMPAIGN_LIMITS, validateCampaign } from '../campaigns/store.js';
import { campaignIdFor, CAMPAIGN_ID_RE } from '../../../agents/core/payment-risk/campaign-ids.js';
import { INFRA_KEY_RE, infraKindOf, INFRA_PREFIXES } from '../../../agents/core/payment-risk/hashing.js';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';

const k = (p, c) => `${p}_${c.repeat(24)}`;
const base = () => ({
  campaignId: campaignIdFor(k('pis', 'a')), status: 'ACTIVE', version: 'pay-campaign-v1', keyId: 'abcdabcd',
  members: [{ key: k('pia', 'b'), runId: 'PSIM-C' }, { key: k('pia', 'c'), runId: 'PSIM-C' }, { key: k('pia', 'd'), runId: 'PSIM-C' }],
  infrastructure: [{ kind: 'shipping', key: k('pis', 'a') }], seedKinds: ['shipping'], checkouts: [{ checkoutId: 'CHK-A1', runId: 'PSIM-C' }],
  firstSeenAt: '2026-12-10T10:00:00.000Z', lastSeenAt: '2026-12-10T11:00:00.000Z', detectedAt: '2026-12-10T11:05:00.000Z', updatedAt: '2026-12-10T11:05:00.000Z', simulated: true
});

describe('campaign ids and infrastructure keys', () => {
  it('ids are PCX- + 16 letters A-P, stable, digit-free and never name a pattern', () => {
    const id = campaignIdFor(k('pis', 'a'));
    expect(id).toMatch(CAMPAIGN_ID_RE);
    expect(campaignIdFor(k('pis', 'a'))).toBe(id);
    expect(campaignIdFor(k('pis', 'b'))).not.toBe(id);
    expect(id).not.toMatch(/\d/);
  });
  it('infra keys: one prefix per kind, 24 letters a-p', () => {
    expect(Object.keys(INFRA_PREFIXES)).toEqual(['account', 'card', 'device', 'ip', 'bin', 'shipping']);
    expect(INFRA_KEY_RE.test(k('pid', 'p'))).toBe(true);
    expect(INFRA_KEY_RE.test(k('dvk', 'p'))).toBe(false);          // a stored hash is never an infra key
    expect(INFRA_KEY_RE.test('pid_' + 'q'.repeat(24))).toBe(false);
    expect(infraKindOf(k('pis', 'a'))).toBe('shipping');
    expect(infraKindOf('BYR-ABCDEFGHIJ')).toBeNull();
  });
});

describe('CampaignStore', () => {
  it('upsert keeps whitelisted fields only and derives runIds / runId / memberCount', async () => {
    const db = fakeQueryDb();
    const store = new CampaignStore({ getDb: () => db });
    const row = await store.upsert({ ...base(), buyerId: 'BYR-ABCDEFGHIJ', pattern: 'reshipping_ring', extra: 1 });
    expect(Object.keys(row).sort()).toEqual(['campaignId', 'checkoutCount', 'checkouts', 'detectedAt', 'firstSeenAt', 'infrastructure', 'keyId', 'lastSeenAt', 'memberCount', 'members', 'runId', 'runIds', 'seedKinds', 'simulated', 'status', 'updatedAt', 'version']);
    expect(row).toMatchObject({ runIds: ['PSIM-C'], runId: 'PSIM-C', memberCount: 3, checkoutCount: 1 });
    expect(JSON.stringify(await store.get(row.campaignId))).not.toMatch(/BYR-|reshipping|ring/);
  });
  it('refuses raw identity, digits in keys, unknown kinds, bad statuses and oversized lists', () => {
    const bad = (over) => expect(() => validateCampaign({ ...base(), ...over })).toThrow(/campaign_invalid/);
    bad({ members: [{ key: 'BYR-ABCDEFGHIJ', runId: 'PSIM-C' }] });
    bad({ members: [{ key: 'dvk_' + 'a'.repeat(32), runId: 'PSIM-C' }] });
    bad({ infrastructure: [{ kind: 'ip', key: '10.0.0.1' }] });
    bad({ infrastructure: [{ kind: 'asn', key: k('pii', 'a') }] });
    bad({ campaignId: 'PCX-1234' });
    bad({ status: 'OPEN' });
    bad({ status: 'CLOSED' });                                     // CLOSED needs a closedReason
    bad({ members: Array.from({ length: CAMPAIGN_LIMITS.members + 1 }, (_, i) => ({ key: k('pia', 'abcdefghijklmnop'[i % 16]), runId: null })) });
    bad({ checkouts: [{ checkoutId: '4111 1111 1111 1111', runId: null }] });
    expect(() => validateCampaign({ ...base(), status: 'CLOSED', closedReason: 'superseded', supersededBy: campaignIdFor(k('pis', 'z')) })).not.toThrow();
  });
  it('listSince bounds the window in the WHERE clause, listSpanningRun reads exhaustively by containment', async () => {
    const db = fakeQueryDb();
    const store = new CampaignStore({ getDb: () => db });
    await store.upsert(base());
    const r = await store.listSince({ sinceIso: '2026-12-10T00:00:00.000Z', status: 'ACTIVE' });
    expect(r.campaigns).toHaveLength(1);
    expect(db.calls.some(c => c.table === 'pay_campaigns' && /lastSeenAt/.test(c.where))).toBe(true);
    expect(await store.listSpanningRun('PSIM-C')).toHaveLength(1);
    expect(db.calls.some(c => /@> \?::jsonb/.test(c.where ?? ''))).toBe(true);
    expect(await store.listSpanningRun('PSIM-X')).toHaveLength(0);
  });
  it('detachRun removes only the run\'s members and checkouts', () => {
    const c = { ...base(), members: [{ key: k('pia', 'b'), runId: 'PSIM-C' }, { key: k('pia', 'c'), runId: 'PSIM-K' }, { key: k('pia', 'd'), runId: 'PSIM-K' }] };
    const d = new CampaignStore({ getDb: () => null }).detachRun(c, 'PSIM-C');
    expect(d.members).toHaveLength(2);
    expect(d.checkouts).toEqual([]);
    expect(d.runIds).toEqual(['PSIM-K']);
  });
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npx vitest run backend/services/payments/__tests__/migration-029.test.js backend/services/payments/__tests__/campaign-store.test.js`
Expected: FAIL (`Cannot find module '.../029-payments-intelligence.js'`).

- [ ] **Step 3: Write the migration**

`backend/shared/common/migrations/029-payments-intelligence.pg.sql`:

```sql
-- 029 (Postgres): Payments P4 (plan P4 Task 1, rulings 13-14, 23) — detected cross-account campaigns. Keyed infrastructure
-- keys only (pia_/pic_/pid_/pii_/pib_/pis_ + 24 letters), member and checkout run tags for cleanup by runId (spanning
-- campaigns are detached, never deleted). The model score needs no DDL (one JSONB key on pay_scores). Idempotent (PG >= 14).
-- Apply with:
--   docker exec -i fraud-detection-dashboard-postgres-1 psql -U fraud_user -d fraud_detection < backend/shared/common/migrations/029-payments-intelligence.pg.sql
CREATE TABLE IF NOT EXISTS pay_campaigns (
    campaign_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_pay_campaigns_status_last ON pay_campaigns ((data->>'status'), (data->>'lastSeenAt'));
CREATE INDEX IF NOT EXISTS idx_pay_campaigns_last ON pay_campaigns ((data->>'lastSeenAt'));
CREATE INDEX IF NOT EXISTS idx_pay_campaigns_run ON pay_campaigns ((data->>'runId'));
CREATE INDEX IF NOT EXISTS idx_pay_campaigns_runids ON pay_campaigns USING GIN ((data->'runIds') jsonb_path_ops);
```

Append the same statements to `backend/shared/common/init-postgres.sql` after line 824, under the header `-- Payments P4 (migration 029): detected campaigns (keyed infrastructure keys only)`.

`backend/shared/common/migrations/029-payments-intelligence.js`:

```js
/**
 * 029 — Payments P4 (plan P4 Task 1): pay_campaigns. Idempotent. Without it the gateway boots: payments campaign detection
 * reports migration_029_missing (counters, the model, ingestion, scoring, prevention and disputes are unaffected). The
 * Postgres twin is 029-payments-intelligence.pg.sql (also in init-postgres.sql).
 */
export const TABLES = { pay_campaigns: 'campaign_id' };

const j = (f) => `json_extract(data, '$.${f}')`;
const SQLITE_INDEXES = [
  `CREATE INDEX IF NOT EXISTS idx_pay_campaigns_status_last ON pay_campaigns (${j('status')}, ${j('lastSeenAt')})`,
  `CREATE INDEX IF NOT EXISTS idx_pay_campaigns_last ON pay_campaigns (${j('lastSeenAt')})`,
  `CREATE INDEX IF NOT EXISTS idx_pay_campaigns_run ON pay_campaigns (${j('runId')})`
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

`migrations/index.js`: add `import paymentsIntelligence from './029-payments-intelligence.js';` after line 33 and `{ version: '029', name: 'payments-intelligence', migration: paymentsIntelligence }` after line 63 (comma on the 028 line). `database.js`: add `pay_campaigns: 'campaign_id'` after `financial_ledger: 'entry_id'` (line 260; comma on 260).

- [ ] **Step 4: Missing-table detection** — append to `backend/services/payments/tables.js`:

```js
/** Migration 029 (plan P4 Task 1). Boot never fails without it: payments campaign detection reports migration_029_missing. */
export const INTELLIGENCE_TABLES = Object.freeze({ pay_campaigns: 'campaign_id' });
const INT_ALT = Object.keys(INTELLIGENCE_TABLES).join('|');
const INT_NAMES = new RegExp(`\\b(${INT_ALT})\\b`);
const INT_SQLITE_MISSING = new RegExp(`no such table:\\s*(${INT_ALT})\\b`, 'i');

/** Missing 029 table: Postgres 42P01 naming pay_campaigns (a message-less 42P01 counts), or SQLite "no such table".
 *  Same rules as isMissingPaymentsTable. */
export function isMissingIntelligenceTable(err) {
  const msg = String(err?.message || '');
  if (err?.code === '42P01') return !msg || INT_NAMES.test(msg);
  return INT_SQLITE_MISSING.test(msg);
}
```

- [ ] **Step 5: Core formats**

`backend/agents/core/payment-risk/campaign-ids.js`:

```js
// backend/agents/core/payment-risk/campaign-ids.js — the one campaign id format (plan P4 ruling 13; F5). Digit-free (letters
// A-P), derived from the naming seed's keyed infrastructure key, so an id never carries a pattern, a label or a raw value.
import { createHash } from 'crypto';
import { toLetters } from './hashing.js';

export const CAMPAIGN_ID_PREFIX = 'PCX-';
export const CAMPAIGN_ID_RE = /^PCX-[A-P]{16}$/;
export const campaignIdFor = (seedKey) => `${CAMPAIGN_ID_PREFIX}${toLetters(createHash('sha256').update(`pay-campaign:v1:${String(seedKey)}`).digest('hex')).slice(0, 16).toUpperCase()}`;
```

Append to `backend/agents/core/payment-risk/hashing.js` (after line 42; the `infraKey` method arrives in Task 7):

```js
/** Keyed infrastructure keys for counters, the graph and campaigns (plan P4 ruling 11): `pi<k>_` + 24 letters a-p. Distinct
 *  from every stored hash prefix (HASH_KINDS), digit-free, defined once (F5). */
export const INFRA_PREFIXES = Object.freeze({ account: 'pia_', card: 'pic_', device: 'pid_', ip: 'pii_', bin: 'pib_', shipping: 'pis_' });
export const INFRA_KINDS = Object.freeze(Object.keys(INFRA_PREFIXES));
export const INFRA_BODY_RE_SOURCE = '[a-p]{24}';
export const INFRA_KEY_RE = new RegExp(`^(${Object.values(INFRA_PREFIXES).map(p => p.slice(0, -1)).join('|')})_${INFRA_BODY_RE_SOURCE}$`);
const KIND_OF_PREFIX = Object.freeze(Object.fromEntries(Object.entries(INFRA_PREFIXES).map(([k, p]) => [p, k])));
export const infraKindOf = (key) => (typeof key === 'string' && INFRA_KEY_RE.test(key) ? KIND_OF_PREFIX[key.slice(0, 4)] : null);
```

- [ ] **Step 6: The store** — `backend/services/payments/campaigns/store.js`:

```js
// backend/services/payments/campaigns/store.js — pay_campaigns (plan P4 rulings 13-14, 23). Keyed infrastructure keys only:
// members are account infra keys with their run tag, infrastructure is { kind, key }, checkouts are CHK- ids (admin views
// only). Whitelisted fields, validated before every write; bounded lists. Limited reads bound lastSeenAt / updatedAt in the
// WHERE clause; per-run and ACTIVE reads are exhaustive (queryAllWhere never truncates).
import { rowData, queryAllWhere } from '../../../agents/core/account-security/fields.js';
import { CAMPAIGN_ID_RE } from '../../../agents/core/payment-risk/campaign-ids.js';
import { INFRA_KEY_RE, infraKindOf, INFRA_KINDS } from '../../../agents/core/payment-risk/hashing.js';
import { RUN_ID_RE, TS_RE, CHECKOUT_ID_RE } from '../constants.js';
import { INTELLIGENCE_TABLES } from '../tables.js';

export const CAMPAIGN_TABLE = 'pay_campaigns';
const PK = INTELLIGENCE_TABLES.pay_campaigns;
export const CAMPAIGN_VERSION = 'pay-campaign-v1';
export const CAMPAIGN_STATUSES = Object.freeze(['ACTIVE', 'CLOSED']);
export const CLOSED_REASONS = Object.freeze(['stale', 'superseded']);
export const CAMPAIGN_LIMITS = Object.freeze({ members: 200, infrastructure: 200, checkouts: 100, runIds: 50, seedKinds: 6 });
const KEY_ID_RE = /^[0-9a-f]{8}$/;
const bad = (field) => Object.assign(new Error(`campaign_invalid:${field}`), { code: `campaign_invalid:${field}` });
const runOk = (r) => r === null || RUN_ID_RE.test(String(r));
const byLastDesc = (a, b) => String(b.lastSeenAt).localeCompare(String(a.lastSeenAt)) || String(a.campaignId).localeCompare(String(b.campaignId));

export const runIdsOf = (c) => [...new Set([...(c.members || []).map(m => m.runId), ...(c.checkouts || []).map(x => x.runId)].filter(r => typeof r === 'string'))].sort().slice(0, CAMPAIGN_LIMITS.runIds);

export function validateCampaign(c) {
  if (!c || !CAMPAIGN_ID_RE.test(String(c.campaignId))) throw bad('campaignId');
  if (!CAMPAIGN_STATUSES.includes(c.status)) throw bad('status');
  if (c.status === 'CLOSED' && !CLOSED_REASONS.includes(c.closedReason)) throw bad('closedReason');
  if (c.closedReason === 'superseded' && !CAMPAIGN_ID_RE.test(String(c.supersededBy))) throw bad('supersededBy');
  if (c.version !== CAMPAIGN_VERSION) throw bad('version');
  if (!KEY_ID_RE.test(String(c.keyId))) throw bad('keyId');
  if (!Array.isArray(c.members) || c.members.length > CAMPAIGN_LIMITS.members || c.members.some(m => infraKindOf(m?.key) !== 'account' || !runOk(m.runId ?? null))) throw bad('members');
  if (!Array.isArray(c.infrastructure) || c.infrastructure.length > CAMPAIGN_LIMITS.infrastructure || c.infrastructure.some(i => !INFRA_KEY_RE.test(String(i?.key)) || infraKindOf(i.key) !== i.kind || i.kind === 'account')) throw bad('infrastructure');
  if (!Array.isArray(c.seedKinds) || c.seedKinds.length > CAMPAIGN_LIMITS.seedKinds || c.seedKinds.some(k => !INFRA_KINDS.includes(k))) throw bad('seedKinds');
  if (!Array.isArray(c.checkouts) || c.checkouts.length > CAMPAIGN_LIMITS.checkouts || c.checkouts.some(x => !CHECKOUT_ID_RE.test(String(x?.checkoutId)) || /\d{13,}/.test(String(x.checkoutId)) || !runOk(x.runId ?? null))) throw bad('checkouts');
  for (const f of ['firstSeenAt', 'lastSeenAt', 'detectedAt', 'updatedAt']) if (!TS_RE.test(String(c[f]))) throw bad(f);
  return c;
}

export class CampaignStore {
  constructor({ getDb }) { this.getDb = getDb; }

  /** Whitelisted fields only: nothing a caller adds (a buyer id, a pattern name) ever reaches the table. */
  async upsert(c) {
    const members = (c?.members || []).map(m => ({ key: m?.key, runId: m?.runId ?? null }));
    const checkouts = (c?.checkouts || []).map(x => ({ checkoutId: x?.checkoutId, runId: x?.runId ?? null }));
    const runIds = runIdsOf({ members, checkouts });
    const simulated = c?.simulated === true;
    const row = validateCampaign({
      campaignId: c?.campaignId, status: c?.status, version: c?.version, keyId: c?.keyId,
      members, memberCount: members.length, infrastructure: (c?.infrastructure || []).map(i => ({ kind: i?.kind, key: i?.key })),
      seedKinds: [...(c?.seedKinds || [])], checkouts, checkoutCount: checkouts.length,
      firstSeenAt: c?.firstSeenAt, lastSeenAt: c?.lastSeenAt, detectedAt: c?.detectedAt, updatedAt: c?.updatedAt,
      runIds, runId: simulated && runIds.length === 1 ? runIds[0] : null, simulated,
      ...(c?.closedReason ? { closedReason: c.closedReason } : {}), ...(c?.supersededBy ? { supersededBy: c.supersededBy } : {})
    });
    await this.getDb().insert(CAMPAIGN_TABLE, PK, row.campaignId, row);   // insert upserts on an existing id (db_ops)
    return row;
  }

  async get(id) { return CAMPAIGN_ID_RE.test(String(id)) ? rowData(await this.getDb().getById(CAMPAIGN_TABLE, PK, id)) : null; }
  async delete(id) { if (CAMPAIGN_ID_RE.test(String(id))) await this.getDb().delete(CAMPAIGN_TABLE, PK, id); }

  async listSince({ sinceIso, status = null, limit = 500 }) {
    if (!TS_RE.test(String(sinceIso))) throw bad('sinceIso');
    if (status !== null && !CAMPAIGN_STATUSES.includes(status)) throw bad('status');
    const lim = Math.min(500, Math.max(1, Math.trunc(Number(limit)) || 500));
    const where = ["data->>'lastSeenAt' >= ?"];
    const params = [sinceIso];
    if (status) { where.unshift("data->>'status' = ?"); params.unshift(status); }
    const rows = (await this.getDb().query(CAMPAIGN_TABLE, where.join(' AND '), params, lim + 1)).map(rowData)
      .filter(c => c && c.lastSeenAt >= sinceIso && (!status || c.status === status));
    return { campaigns: rows.sort(byLastDesc).slice(0, lim), truncated: rows.length > lim };
  }

  async listActive() { return (await queryAllWhere(this.getDb(), CAMPAIGN_TABLE, "data->>'status' = ?", ['ACTIVE'], (c) => c.status === 'ACTIVE')).sort(byLastDesc); }

  listClosedSince(sinceIso) {
    if (!TS_RE.test(String(sinceIso))) throw bad('sinceIso');
    return queryAllWhere(this.getDb(), CAMPAIGN_TABLE, "data->>'status' = ? AND data->>'updatedAt' >= ?", ['CLOSED', sinceIso], (c) => c.status === 'CLOSED' && c.updatedAt >= sinceIso);
  }

  /** Every campaign whose runIds contain runId (exhaustive; GIN-indexed containment). */
  listSpanningRun(runId) {
    if (!RUN_ID_RE.test(String(runId))) throw bad('runId');
    return queryAllWhere(this.getDb(), CAMPAIGN_TABLE, "data->'runIds' @> ?::jsonb", [JSON.stringify([runId])], (c) => runIdsOf(c).includes(runId));
  }

  /** The row without `runId`'s members, checkouts and run tag (pure; the caller upserts it). */
  detachRun(c, runId) {
    const members = (c.members || []).filter(m => m.runId !== runId);
    const checkouts = (c.checkouts || []).filter(x => x.runId !== runId);
    return { ...c, members, checkouts, memberCount: members.length, checkoutCount: checkouts.length, runIds: runIdsOf({ members, checkouts }) };
  }
}
```

- [ ] **Step 7: Cleanup** — in `backend/services/payments/simulator/cleanup.js`:
  - imports: add `INTELLIGENCE_TABLES, isMissingIntelligenceTable` to the `../tables.js` import (`:10`), `import { CampaignStore } from '../campaigns/store.js';`, and `errorCode` to the `../constants.js` import (`:9`).
  - add after `disputeCases` (`:72`):

```js
/** A run's campaigns (plan P4 ruling 23): every pay_campaigns row whose runIds contain the run; a missing 029 table holds none. */
async function runCampaigns(getDb, runId) {
  try { return await new CampaignStore({ getDb }).listSpanningRun(runId); } catch (err) { if (isMissingIntelligenceTable(err)) return []; throw err; }
}
```

  - `readRun` (`:75-80`): after `rows.cases = …` add `rows.pay_campaigns = await runCampaigns(getDb, runId);`
  - `countRunRows` (`:82-90`): add `out.pay_campaigns = rows.pay_campaigns.length;` before the ledger line.
  - `cleanupRun` signature `({ getDb, runId, graph = null })`. The `real` refusal must exclude campaigns (a campaign may mix live members; it is detached, never deleted): compute it over `Object.entries(rows).filter(([t]) => t !== 'pay_campaigns').flatMap(([, v]) => v)`. After the cases loop (`:109-110`) add:

```js
  // Plan P4 ruling 23: a campaign only this run (and other cleaned runs) touched is deleted; one spanning a kept run or with
  // live members is detached (the run's members, checkouts and tag removed), never deleted.
  const store = new CampaignStore({ getDb });
  for (const c of rows.pay_campaigns) {
    const rest = store.detachRun(c, runId);
    if (rest.runIds.length === 0 && c.simulated === true && rest.members.length === 0) await store.delete(c.campaignId);
    else await store.upsert({ ...rest, updatedAt: new Date().toISOString() });
  }
  deleted.pay_campaigns = rows.pay_campaigns.length;
```

  - after the ledger stuck-check (`:117-118`), before `return deleted;`:

```js
  const campaignsLeft = (await runCampaigns(getDb, runId)).length;
  if (campaignsLeft) throw Object.assign(new Error(`cleanup stuck: ${campaignsLeft} pay_campaigns row(s) still carry the run`), { code: 'cleanup_stuck' });
  // Plan P4 ruling 23: the run's Neo4j nodes, after Postgres (failure isolated, code only; never the message).
  if (graph && typeof graph.deleteRun === 'function') {
    try { deleted.neo4j = { deleted: await graph.deleteRun(runId) }; } catch (err) { deleted.neo4j = { error: errorCode(err) }; }
  }
```

  Update the module header comment to name `pay_campaigns` (spanning semantics) and the optional graph.

- [ ] **Step 8: Integration key sets and the no-PAN scope (R7)**
  - In `payments-1.integration.js:203`, `payments-2.integration.js:466` (and every other exact cleanup-key list in `payments-2`/`payments-3`, e.g. `payments-3.integration.js` near `:226`), insert `'pay_campaigns'` in sorted position: `['cases', 'financial_ledger', 'pay_actions', 'pay_campaigns', 'pay_cards', …]`.
  - In `no-pan.test.js:10-17` add `'backend/shared/common/migrations/029-payments-intelligence.js'`, `'backend/shared/common/migrations/029-payments-intelligence.pg.sql'`, `'backend/ml-training/payments'`, `'src/components/payments/intelligence'` to `SCOPE`.

- [ ] **Step 9: Run the tests**

Run: `npx vitest run backend/services/payments/__tests__/migration-029.test.js backend/services/payments/__tests__/campaign-store.test.js backend/services/payments/__tests__/migration-027.test.js backend/services/payments/__tests__/migration-028.test.js backend/services/payments/__tests__/simulator-runner.test.js backend/agents/core/payment-risk/__tests__/no-pan.test.js backend/agents/core/payment-risk/__tests__/import-boundary.test.js`
Expected: PASS. Then the full Node unit command from Global Constraints: no new failure against the Task 0 baseline.

- [ ] **Step 10: Commit**

```bash
git add backend/shared/common/migrations/029-payments-intelligence.js backend/shared/common/migrations/029-payments-intelligence.pg.sql backend/shared/common/migrations/index.js backend/shared/common/init-postgres.sql backend/shared/common/database.js backend/agents/core/payment-risk/campaign-ids.js backend/agents/core/payment-risk/hashing.js backend/services/payments/tables.js backend/services/payments/campaigns/store.js backend/services/payments/simulator/cleanup.js backend/services/payments/__tests__/migration-029.test.js backend/services/payments/__tests__/campaign-store.test.js backend/services/payments/__tests__/payments-1.integration.js backend/services/payments/__tests__/payments-2.integration.js backend/services/payments/__tests__/payments-3.integration.js backend/agents/core/payment-risk/__tests__/no-pan.test.js
git commit -m "feat(payments): migration 029 pay_campaigns, campaign id and infra-key formats, campaign store, cleanup with spanning semantics

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 2: One feature vector for Node and Python — the model vector, the P4 seed sets, the export views, the Python port and the parity fixture

**Implementer:** opus.

**Files:**
- Create: `backend/agents/core/payment-risk/model-vector.js`, `backend/agents/core/payment-risk/__tests__/model-vector.test.js`
- Modify: `backend/evaluation/payments/seeds.js` (append after `:25`), `backend/evaluation/payments/replay.js` (`createCapturingScorer` `:19-21`)
- Create: `backend/evaluation/payments/parity-fixture.js`, `backend/evaluation/payments/__tests__/feature-parity.test.js`, `backend/evaluation/payments/__tests__/seeds.test.js`
- Create: `backend/ml-training/payments/pay_features.py`, `backend/ml-training/payments/tests/conftest.py`, `backend/ml-training/payments/tests/test_features_parity.py`
- Create (generated, committed): `backend/ml-training/payments/fixtures/feature-parity.json`

**Interfaces:**
- Consumes: `FEATURE_DEFS`, `FEATURES_VERSION`, `computeFeatures`, `PARAMS`, `WINDOWS` (`features.js:7-13,96`); `scoreCheckout({ …, onInputs, onFeatures })` (`score-event.js:9`); `planFor(seed, opts)` (`datasets.js:14`); `replayPaymentsPlan({ plan, secret, weights, atoRows, capture })` (`replay.js:42`); `EVAL_SECRET`, `PAY_CALIBRATION_SEEDS` (`seeds.js:4,17`).
- Produces:
  - Core: `MODEL_MISSING = -1`, `MODEL_FEATURE_IDS` (19 ids, file order), `MODEL_VECTOR_VERSION` (= `'pay-features-v1'`), `toModelVector(signal, ids?) → number[]`.
  - Seeds: `PAY_TRAINING_SPLITS = { train: { seeds, anchor }, validation: {…}, test: {…} }`, `PAY_MODEL_BAND_SEEDS` (= calibration), `PAY_INTELLIGENCE_HELD_OUT_SEEDS` (1701–1706), `PAY_BENCHMARK_SEEDS` (1801–1806), `PAY_PARITY_SEED = 1990`, `PAY_SPENT_HELD_OUT_RANGES`, `PAY_SMOKE_SEED = 9801`.
  - `createCapturingScorer({ weights, capture, captureInputs = null })` (additive: `captureInputs(checkoutId, inputs, event)`).
  - `parity-fixture.js`: `exportEvent(e) → plain object`, `exportInputs(inputs) → plain object`, `buildParityCases({ seed, perPattern, benign }) → Promise<cases[]>`, `EDGE_CASES`, `writeParityFixture(path)`, `FIXTURE_PATH`.
  - Python `pay_features.py`: `load_defs()`, `model_feature_ids(defs)`, `compute_raw(fid, event, inputs, defs)`, `compute_signals(event, inputs, defs) → dict`, `to_model_vector(signals, ids) → list[float]`, `MISSING = -1.0`.

- [ ] **Step 1: Write the failing tests**

`backend/agents/core/payment-risk/__tests__/model-vector.test.js`:

```js
import { describe, it, expect } from 'vitest';
import { MODEL_FEATURE_IDS, MODEL_MISSING, MODEL_VECTOR_VERSION, toModelVector } from '../model-vector.js';
import { FEATURE_DEFS, FEATURES_VERSION, computeFeatures } from '../features.js';

describe('payments model vector (plan P4 ruling 3)', () => {
  it('every non-reserved feature in features.json order; version follows the features file', () => {
    expect(MODEL_FEATURE_IDS).toEqual(FEATURE_DEFS.filter(d => d.status !== 'reserved').map(d => d.id));
    expect(MODEL_FEATURE_IDS).toHaveLength(19);
    expect(MODEL_VECTOR_VERSION).toBe(FEATURES_VERSION);
  });
  it('a missing / non-finite signal is -1; every real signal is within [0, 1] so -1 is out of range', () => {
    const v = toModelVector({ card_velocity_h1: 0.5, card_devices_d7: null, device_cards_h24: Number.NaN });
    expect(v[0]).toBe(0.5);
    expect(v[1]).toBe(MODEL_MISSING);
    expect(v[2]).toBe(MODEL_MISSING);
    expect(v).toHaveLength(19);
    for (const d of FEATURE_DEFS) {
      if (d.transform.kind === 'lookup') for (const x of Object.values(d.transform.map)) expect(x >= 0 && x <= 1).toBe(true);
    }
    const { signal } = computeFeatures({ ts: '2026-12-10T12:00:00.000Z', amount: 1 }, {});
    for (const x of toModelVector(signal)) expect(x === MODEL_MISSING || (x >= 0 && x <= 1)).toBe(true);
  });
});
```

`backend/evaluation/payments/__tests__/seeds.test.js`:

```js
import { describe, it, expect } from 'vitest';
import * as S from '../seeds.js';

const all = (xs) => [...xs];
describe('P4 seed sets (R3)', () => {
  it('training worlds 2001-2060 split 40/10/10 with anchors strictly later than the previous split\'s events', () => {
    const { train, validation, test } = S.PAY_TRAINING_SPLITS;
    expect([train.seeds[0], train.seeds.at(-1), validation.seeds[0], validation.seeds.at(-1), test.seeds[0], test.seeds.at(-1)]).toEqual([2001, 2040, 2041, 2050, 2051, 2060]);
    const span = (S.PAY_DATASET_DEFAULTS.historyDays * 24 * 60 + S.PAY_DATASET_DEFAULTS.minutes) * 60000;
    expect(Date.parse(validation.anchor) - span).toBeGreaterThan(Date.parse(train.anchor));
    expect(Date.parse(test.anchor) - span).toBeGreaterThan(Date.parse(validation.anchor));
    expect(Date.parse(S.PAY_DATASET_ANCHOR) - span).toBeGreaterThan(Date.parse(test.anchor));
  });
  it('every set is disjoint from every other and from the spent held-out ranges', () => {
    const sets = {
      calibration: S.PAY_CALIBRATION_SEEDS, reference: S.PAY_REFERENCE_SEEDS, spent: S.PAY_SPENT_HELD_OUT_SEEDS, heldOutP1: S.PAY_HELD_OUT_SEEDS,
      heldOutP2: S.PAY_PREVENTION_HELD_OUT_SEEDS, heldOutP3: S.PAY_DISPUTE_HELD_OUT_SEEDS,
      training: [...S.PAY_TRAINING_SPLITS.train.seeds, ...S.PAY_TRAINING_SPLITS.validation.seeds, ...S.PAY_TRAINING_SPLITS.test.seeds],
      intelligence: S.PAY_INTELLIGENCE_HELD_OUT_SEEDS, benchmark: S.PAY_BENCHMARK_SEEDS, parity: [S.PAY_PARITY_SEED], smoke: [S.PAY_SMOKE_SEED]
    };
    const names = Object.keys(sets);
    for (const a of names) for (const b of names) if (a < b) expect(all(sets[a]).filter(x => all(sets[b]).includes(x)), `${a} vs ${b}`).toEqual([]);
    expect(S.PAY_MODEL_BAND_SEEDS).toBe(S.PAY_CALIBRATION_SEEDS);
    expect(all(S.PAY_SPENT_HELD_OUT_RANGES)).toEqual([...S.PAY_REFERENCE_SEEDS, ...S.PAY_SPENT_HELD_OUT_SEEDS, ...S.PAY_HELD_OUT_SEEDS, ...S.PAY_PREVENTION_HELD_OUT_SEEDS, ...S.PAY_DISPUTE_HELD_OUT_SEEDS]);
    expect(all(S.PAY_INTELLIGENCE_HELD_OUT_SEEDS)).toEqual([1701, 1702, 1703, 1704, 1705, 1706]);
    expect(all(S.PAY_BENCHMARK_SEEDS)).toEqual([1801, 1802, 1803, 1804, 1805, 1806]);
  });
});
```

`backend/evaluation/payments/__tests__/feature-parity.test.js`:

```js
// Plan P4 ruling 4, layer 1 (Node side): every committed fixture case recomputes EXACTLY from its exported event and inputs;
// a features.js change makes the fixture stale and this test fails until the fixture is regenerated.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { computeFeatures, FEATURES_VERSION } from '../../../agents/core/payment-risk/features.js';
import { toModelVector, MODEL_FEATURE_IDS } from '../../../agents/core/payment-risk/model-vector.js';
import { FIXTURE_PATH, buildParityCases, EDGE_CASES, exportEvent, exportInputs } from '../parity-fixture.js';
import { PATTERNS } from '../../../services/payments/simulator/plan.js';

const fixture = JSON.parse(readFileSync(FIXTURE_PATH, 'utf8'));

describe('Node <-> Python feature parity fixture', () => {
  it('is current: version, feature ids, size and coverage', () => {
    expect(fixture.featuresVersion).toBe(FEATURES_VERSION);
    expect(fixture.featureIds).toEqual(MODEL_FEATURE_IDS);
    expect(fixture.cases.length).toBeGreaterThanOrEqual(120);
    const kinds = new Set(fixture.cases.map(c => c.kind));
    for (const p of PATTERNS) expect(kinds.has(`pattern:${p}`), p).toBe(true);
    expect(kinds.has('benign')).toBe(true);
    expect(fixture.cases.filter(c => c.kind.startsWith('edge:')).length).toBe(EDGE_CASES.length);
    // every feature is null somewhere and > 0 somewhere (non-vacuous coverage of each branch)
    // account_history_d90 is a count that is never null (features.js:80); every other feature is missing somewhere
    const NEVER_NULL = new Set(['account_history_d90']);
    for (const [j, id] of MODEL_FEATURE_IDS.entries()) {
      if (!NEVER_NULL.has(id)) expect(fixture.cases.some(c => c.vector[j] === -1), `${id} missing somewhere`).toBe(true);
      expect(fixture.cases.some(c => c.vector[j] > 0), `${id} positive somewhere`).toBe(true);
    }
  });
  it('every case recomputes exactly from its exported event and inputs', () => {
    for (const c of fixture.cases) {
      const { signal } = computeFeatures(c.event, c.inputs);
      expect(signal, c.id).toEqual(c.signal);
      expect(toModelVector(signal), c.id).toEqual(c.vector);
    }
  });
  it('the export views drop everything the features do not read (no token, last 4, merchant, raw ip, label)', () => {
    const e = exportEvent({ checkoutId: 'CHK-1', ts: '2026-12-10T12:00:00.000Z', accountId: 'BYR-AAAA', merchantId: 'SLR-1', card: { token: 'ctok_x', fingerprint: 'cfp_x', bin: '990001', last4: '1234' }, deviceKey: 'dvk_x', ipKey: 'ipk_x', amount: 5, pattern: 'card_testing' });
    expect(JSON.stringify(e)).not.toMatch(/ctok_|1234|SLR-|card_testing/);
    const i = exportInputs({ byCard: [{ ts: '2026-12-10T11:00:00.000Z', checkoutId: 'CHK-0', accountId: 'BYR-AAAA', cardFingerprint: 'cfp_x', deviceKey: 'dvk_x', ipKey: 'ipk_x', bin: '990001', shippingHash: null, amount: 1, issuer: null, last4: '1234' }], linkage: { linked: true }, truncated: [], unavailable: [] });
    expect(JSON.stringify(i)).not.toMatch(/1234/);
    expect(i.linkage).toEqual({ linked: true });
  });
  it('regenerating on the parity seed reproduces the committed replay cases (deterministic capture)', async () => {
    const again = await buildParityCases({ seed: fixture.seed, perPattern: fixture.perPattern, benign: fixture.benign });
    expect(again.map(c => [c.id, c.vector])).toEqual(fixture.cases.filter(c => !c.kind.startsWith('edge:')).map(c => [c.id, c.vector]));
  }, 120000);
});
```

The edge cases below give every nullable feature a null (`no_keys`: no fingerprint, device, IP, shipping hash or `createdAt`; `unknown_lookup_values`: unknown card type, network type and resale class; `baseline_two_priors_null`; linkage `null` by default) and every feature a positive value (`cross_border_prepaid_tor`, `fraud_declines_and_3ds`, `shared_shipping_fan_in`, …).

`backend/ml-training/payments/tests/conftest.py`:

```python
import os
import sys

sys.path.insert(0, os.path.normpath(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..')))
```

`backend/ml-training/payments/tests/test_features_parity.py`:

```python
"""Plan P4 ruling 4, layer 1 (Python side): pay_features.py reproduces every fixture case to 1e-12."""
import json
import math
import os

import pay_features as F

HERE = os.path.dirname(os.path.abspath(__file__))
FIXTURE = os.path.normpath(os.path.join(HERE, '..', 'fixtures', 'feature-parity.json'))


def load():
    with open(FIXTURE, encoding='utf-8') as f:
        return json.load(f)


def test_fixture_is_for_this_features_file():
    fx = load()
    defs = F.load_defs()
    assert fx['featuresVersion'] == defs['version']
    assert fx['featureIds'] == F.model_feature_ids(defs)
    assert len(fx['cases']) >= 120


def test_every_case_matches_node():
    fx = load()
    defs = F.load_defs()
    ids = F.model_feature_ids(defs)
    for c in fx['cases']:
        sig = F.compute_signals(c['event'], c['inputs'], defs)
        for fid in ids:
            a, b = sig[fid], c['signal'][fid]
            if b is None:
                assert a is None, (c['id'], fid, a)
            else:
                assert a is not None and math.isclose(a, b, rel_tol=0, abs_tol=1e-12), (c['id'], fid, a, b)
        vec = F.to_model_vector(sig, ids)
        assert all(math.isclose(x, float(y), abs_tol=1e-12) for x, y in zip(vec, c['vector'])), c['id']


def test_a_wrong_port_is_caught():
    fx = load()
    defs = F.load_defs()
    case = next(c for c in fx['cases'] if (c['signal'].get('device_cards_h24') or 0) > 0)
    original = F.ramp
    try:
        F.ramp = lambda x, lo, hi: original(x, lo, hi + 1)
        sig = F.compute_signals(case['event'], case['inputs'], defs)
        assert not math.isclose(sig['device_cards_h24'], case['signal']['device_cards_h24'], abs_tol=1e-12)
    finally:
        F.ramp = original
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npx vitest run backend/agents/core/payment-risk/__tests__/model-vector.test.js backend/evaluation/payments/__tests__/seeds.test.js backend/evaluation/payments/__tests__/feature-parity.test.js && python3 -m pytest backend/ml-training/payments/tests -q`
Expected: FAIL (modules missing).

- [ ] **Step 3: Core model vector** — `backend/agents/core/payment-risk/model-vector.js`:

```js
// backend/agents/core/payment-risk/model-vector.js
/** The trained model's input (plan P4 ruling 3): the scorer's signals for every non-reserved feature of features.json, in
 *  file order, with a missing (null / non-finite) signal as -1 (every signal is in [0, 1], so -1 is out of range; a JSON
 *  tensor cannot carry NaN). Defined once here (F5); the Python trainer derives the same list from the same file. */
import { FEATURE_DEFS, FEATURES_VERSION } from './features.js';

export const MODEL_MISSING = -1;
export const MODEL_FEATURE_IDS = Object.freeze(FEATURE_DEFS.filter(d => d.status !== 'reserved').map(d => d.id));
export const MODEL_VECTOR_VERSION = FEATURES_VERSION;

export function toModelVector(signal, ids = MODEL_FEATURE_IDS) {
  return ids.map((id) => {
    const v = signal?.[id];
    return typeof v === 'number' && Number.isFinite(v) ? v : MODEL_MISSING;
  });
}
```

- [ ] **Step 4: Seeds** — append to `backend/evaluation/payments/seeds.js`:

```js
/** P4 (plan P4 rulings 5-6, R3): model training worlds, each seed its own world; anchors put every split strictly after the
 *  previous one's events (history + live window = 14 d + 60 min). Fit on train only; validation / test are reported. */
export const PAY_TRAINING_SPLITS = Object.freeze({
  train: Object.freeze({ seeds: range(2001, 2040), anchor: '2026-09-10T12:00:00.000Z' }),
  validation: Object.freeze({ seeds: range(2041, 2050), anchor: '2026-10-01T12:00:00.000Z' }),
  test: Object.freeze({ seeds: range(2051, 2060), anchor: '2026-10-22T12:00:00.000Z' })
});
/** Model bands (and the one permitted campaign-threshold check) are chosen on the calibration seeds only (R3). */
export const PAY_MODEL_BAND_SEEDS = PAY_CALIBRATION_SEEDS;
/** Fresh held-out seeds, each evaluated ONCE (write-once reports): the model + boost evaluation and the benchmark episode. */
export const PAY_INTELLIGENCE_HELD_OUT_SEEDS = range(1701, 1706);
export const PAY_BENCHMARK_SEEDS = range(1801, 1806);
/** The Node <-> Python parity fixture is captured on this seed only. */
export const PAY_PARITY_SEED = 1990;
/** Free smoke runs of the benchmark / evaluation CLIs (never a held-out seed; tests and subagents use it). */
export const PAY_SMOKE_SEED = 9801;
/** Every range already seen or spent before P4 (reference 1201-1206 and the held-out sets of P1-P3): never reused. */
export const PAY_SPENT_HELD_OUT_RANGES = Object.freeze([...PAY_REFERENCE_SEEDS, ...PAY_SPENT_HELD_OUT_SEEDS, ...PAY_HELD_OUT_SEEDS, ...PAY_PREVENTION_HELD_OUT_SEEDS, ...PAY_DISPUTE_HELD_OUT_SEEDS]);
```

- [ ] **Step 5: Capture hook** — `backend/evaluation/payments/replay.js:18-21` becomes:

```js
/** Same contract as createPaymentsScorer().score and the same function underneath; it hands { raw, signal } to `capture` and,
 *  when given, the gathered inputs and the scored (enriched) event to `captureInputs` (plan P4 Task 2; additive). */
export function createCapturingScorer({ weights, capture, captureInputs = null }) {
  return {
    weights,
    score: (event, history, transient) => scoreCheckout({
      event, history, transient, weights,
      onInputs: captureInputs ? (inputs) => captureInputs(event.checkoutId, inputs, event) : null,
      onFeatures: (f) => capture(event.checkoutId, f)
    })
  };
}
```

and in `replayPaymentsPlan` (`:42`) accept `captureInputs = null` and pass it: `scorer: capture ? createCapturingScorer({ weights, capture, captureInputs }) : null`.

- [ ] **Step 6: Export views and the fixture builder** — `backend/evaluation/payments/parity-fixture.js`:

```js
// backend/evaluation/payments/parity-fixture.js
/**
 * Node <-> Python parity (plan P4 ruling 4). exportEvent / exportInputs are the plain views of exactly what features.js reads
 * (the scored, enriched event and the gathered history rows): no card token, last 4, merchant, run id or label. The fixture
 * is captured from the production scoring path (scoreCheckout's onInputs / onFeatures through the real ingestion replay) on
 * PAY_PARITY_SEED, plus hand-made edge cases; ids are synthetic and every keyed hash is under the evaluation-only key.
 * Regenerate: node backend/evaluation/payments/parity-fixture.js --write
 */
import { writeFileSync } from 'fs';
import { fileURLToPath } from 'url';
import path from 'path';
import { computeFeatures, FEATURES_VERSION } from '../../agents/core/payment-risk/features.js';
import { MODEL_FEATURE_IDS, toModelVector } from '../../agents/core/payment-risk/model-vector.js';
import { PAYMENTS_WEIGHTS } from '../../services/payments/scoring.js';
import { CHECKOUT_TOPIC } from '../../services/payments/constants.js';
import { planFor } from './datasets.js';
import { replayPaymentsPlan } from './replay.js';
import { EVAL_SECRET, PAY_PARITY_SEED } from './seeds.js';

export const FIXTURE_PATH = fileURLToPath(new URL('../../ml-training/payments/fixtures/feature-parity.json', import.meta.url));
const pick = (o, keys) => (o && typeof o === 'object' ? Object.fromEntries(keys.filter(k => o[k] !== undefined).map(k => [k, o[k] ?? null])) : null);
const issuerView = (i) => (i ? pick(i, ['ts', 'decision', 'responseCode', 'threeDS']) : null);
const ROW_KEYS = ['ts', 'checkoutId', 'accountId', 'cardFingerprint', 'deviceKey', 'ipKey', 'bin', 'shippingHash', 'amount'];
const INPUT_KEYS = ['byCard', 'byDevice', 'byIp', 'byBin', 'byShipping', 'byAccount'];

export function exportEvent(e) {
  return {
    checkoutId: e.checkoutId ?? null, ts: e.ts, accountId: e.accountId ?? null, amount: e.amount ?? null,
    card: pick(e.card, ['fingerprint', 'bin']), cardInfo: pick(e.cardInfo, ['type', 'country']),
    deviceKey: e.deviceKey ?? null, ipKey: e.ipKey ?? null,
    billing: pick(e.billing, ['hash', 'country']), shipping: pick(e.shipping, ['hash', 'country']),
    account: pick(e.account, ['createdAt']), network: pick(e.network, ['ipCountry', 'networkType']), items: pick(e.items, ['resaleClass'])
  };
}

export function exportInputs(inputs) {
  const out = {};
  for (const k of INPUT_KEYS) out[k] = (inputs?.[k] || []).map(r => ({ ...pick(r, ROW_KEYS), issuer: issuerView(r.issuer) }));
  out.linkage = inputs?.linkage && typeof inputs.linkage.linked === 'boolean' ? { linked: inputs.linkage.linked } : null;
  return out;
}

const caseOf = (id, kind, event, inputs) => {
  const { signal } = computeFeatures(event, inputs);
  return { id, kind, event, inputs, signal, vector: toModelVector(signal) };
};

/** Replay cases: `perPattern` checkouts of each pattern and `benign` benign ones, in plan (ts) order, from one seed. */
export async function buildParityCases({ seed = PAY_PARITY_SEED, perPattern = 20, benign = 60 } = {}) {
  const { plan, fixture } = planFor(seed);
  const captured = new Map();
  await replayPaymentsPlan({ plan, secret: EVAL_SECRET, weights: PAYMENTS_WEIGHTS, atoRows: fixture.rows, capture: () => {}, captureInputs: (id, inputs, event) => captured.set(id, { event: exportEvent(event), inputs: exportInputs(inputs) }) });
  const patternOf = new Map(plan.labels.flatMap(l => l.checkoutIds.map(id => [id, l.pattern])));
  const taken = new Map();
  const out = [];
  for (const ev of plan.events) {
    if (ev.topic !== CHECKOUT_TOPIC || !captured.has(ev.value.checkoutId)) continue;
    const kind = patternOf.has(ev.value.checkoutId) ? `pattern:${patternOf.get(ev.value.checkoutId)}` : 'benign';
    const n = taken.get(kind) || 0;
    if (n >= (kind === 'benign' ? benign : perPattern)) continue;
    taken.set(kind, n + 1);
    const { event, inputs } = captured.get(ev.value.checkoutId);
    out.push(caseOf(`r${String(out.length).padStart(3, '0')}`, kind, event, inputs));
  }
  return out;
}

const T = '2026-12-10T12:00:00.000Z';
const ago = (ms) => new Date(Date.parse(T) - ms).toISOString();
const ev = (over = {}) => ({ checkoutId: 'CHK-EDGE', ts: T, accountId: 'BYR-EDGEAAAA', amount: 50, card: { fingerprint: 'cfp_' + 'a'.repeat(32), bin: '990001' }, cardInfo: { type: 'credit', country: 'US' }, deviceKey: 'dvk_' + 'a'.repeat(32), ipKey: 'ipk_' + 'a'.repeat(32), billing: { hash: 'adr_' + 'a'.repeat(32), country: 'US' }, shipping: { hash: 'adr_' + 'a'.repeat(32), country: 'US' }, account: { createdAt: ago(40 * 86400e3) }, network: { ipCountry: 'US', networkType: 'residential' }, items: { resaleClass: 'low' }, ...over });
const row = (over = {}) => ({ ts: ago(60e3), checkoutId: 'CHK-P', accountId: 'BYR-EDGEAAAA', cardFingerprint: 'cfp_' + 'a'.repeat(32), deviceKey: 'dvk_' + 'a'.repeat(32), ipKey: 'ipk_' + 'a'.repeat(32), bin: '990001', shippingHash: 'adr_' + 'a'.repeat(32), amount: 20, issuer: { ts: ago(50e3), decision: 'approved', responseCode: '00', threeDS: 'frictionless' }, ...over });
const inp = (over = {}) => ({ byCard: [], byDevice: [], byIp: [], byBin: [], byShipping: [], byAccount: [], linkage: null, ...over });

/** Hand-made edge cases (one per branch the replay may not reach). */
export const EDGE_CASES = Object.freeze([
  ['no_keys', ev({ card: { fingerprint: null, bin: null }, deviceKey: null, ipKey: null, shipping: { hash: null, country: 'US' }, account: { createdAt: null } }), inp()],
  ['cross_border_prepaid_tor', ev({ shipping: { hash: 'adr_' + 'b'.repeat(32), country: 'DE' }, cardInfo: { type: 'prepaid', country: 'GB' }, network: { ipCountry: 'US', networkType: 'tor' } }), inp({ linkage: { linked: true } })],
  ['same_country_mismatch', ev({ shipping: { hash: 'adr_' + 'c'.repeat(32), country: 'US' } }), inp({ linkage: { linked: false } })],
  ['window_edges', ev(), inp({ byDevice: [row({ ts: ago(86400e3), cardFingerprint: 'cfp_' + 'b'.repeat(32) }), row({ ts: T, cardFingerprint: 'cfp_' + 'c'.repeat(32) })] })],
  ['issuer_after_checkout_ignored', ev(), inp({ byCard: [row({ issuer: { ts: T, decision: 'declined', responseCode: '14', threeDS: 'challenge_failed' } })] })],
  ['small_amount_boundary', ev({ amount: 5 }), inp({ byBin: [row({ amount: 5 }), row({ amount: 5.01 })], byDevice: [row({ amount: 4.99 })] })],
  ['baseline_three_priors_even', ev({ amount: 300 }), inp({ byAccount: [row({ amount: 10 }), row({ amount: 30 }), row({ amount: 20 }), row({ amount: 40 })] })],
  ['baseline_two_priors_null', ev({ amount: 300 }), inp({ byAccount: [row({ amount: 10 }), row({ amount: 30 })] })],
  ['created_after_ts_age_zero', ev({ account: { createdAt: ago(-3600e3) } }), inp()],
  ['fraud_declines_and_3ds', ev(), inp({ byCard: [row({ issuer: { ts: ago(50e3), decision: 'declined', responseCode: 'N7', threeDS: 'abandoned' } }), row({ issuer: { ts: ago(40e3), decision: 'declined', responseCode: '51', threeDS: 'challenge_failed' } })], byDevice: [row({ issuer: { ts: ago(30e3), decision: 'declined', responseCode: '54', threeDS: 'not_attempted' } })] })],
  ['unknown_lookup_values', ev({ cardInfo: { type: 'charge', country: null }, network: { ipCountry: null, networkType: 'satellite' }, items: { resaleClass: 'unknown' } }), inp()],
  ['shared_shipping_fan_in', ev(), inp({ byShipping: [row({ accountId: 'BYR-EDGEBBBB' }), row({ accountId: 'BYR-EDGECCCC' }), row({ accountId: 'BYR-EDGEDDDD' })] })]
].map(([id, event, inputs]) => Object.freeze({ id, event, inputs })));

export async function writeParityFixture(file = FIXTURE_PATH, opts = {}) {
  const perPattern = opts.perPattern ?? 20;
  const benign = opts.benign ?? 60;
  const cases = [...(await buildParityCases({ seed: PAY_PARITY_SEED, perPattern, benign })), ...EDGE_CASES.map(c => caseOf(`edge-${c.id}`, `edge:${c.id}`, c.event, c.inputs))];
  const doc = { featuresVersion: FEATURES_VERSION, featureIds: [...MODEL_FEATURE_IDS], seed: PAY_PARITY_SEED, perPattern, benign, cases };
  writeFileSync(file, JSON.stringify(doc, null, 1) + '\n');
  return doc;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url) && process.argv.includes('--write')) {
  writeParityFixture().then(d => console.log(`wrote ${d.cases.length} cases`)).catch(err => { console.error(err.code || err.message); process.exit(1); });
}
```

- [ ] **Step 7: The Python port** — `backend/ml-training/payments/pay_features.py`:

```python
"""Payments checkout feature maths, ported line for line from backend/agents/core/payment-risk/features.js. The single
definition is features.json (plan P4 rulings 3-4). Pure: the same event and inputs give the same signals as the Node scorer
(fixture: tests/test_features_parity.py; every training row is re-checked by pay_dataset.verify_parity). Times are compared
as canonical ISO strings exactly like Node (toISOString: milliseconds and 'Z')."""
import json
import math
import os
from datetime import datetime, timedelta, timezone

HERE = os.path.dirname(os.path.abspath(__file__))
FEATURES_JSON = os.path.normpath(os.path.join(HERE, '..', '..', 'agents', 'core', 'payment-risk', 'features.json'))
MISSING = -1.0
DAY_MS = 86400000
EPOCH = datetime(1970, 1, 1, tzinfo=timezone.utc)


def load_defs(path=FEATURES_JSON):
    with open(path, encoding='utf-8') as f:
        return json.load(f)


def model_feature_ids(defs):
    return [d['id'] for d in defs['features'] if d.get('status') != 'reserved']


def ts_ms(iso):
    """Date.parse for the canonical UTC ISO strings the platform writes (integer milliseconds)."""
    dt = datetime.fromisoformat(iso.replace('Z', '+00:00'))
    return (dt - EPOCH) // timedelta(milliseconds=1)


def iso_of_ms(ms):
    """new Date(ms).toISOString()."""
    dt = EPOCH + timedelta(milliseconds=int(ms))
    return dt.strftime('%Y-%m-%dT%H:%M:%S.') + '%03dZ' % (int(ms) % 1000)


def _num(v):
    return v if isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v) else None


def ramp(x, lo, hi):
    if x <= lo:
        return 0.0
    if x >= hi:
        return 1.0
    return (x - lo) / (hi - lo)


def apply_transform(t, raw):
    if raw is None:
        return None
    kind = t['kind']
    if kind == 'identity':
        return float(raw)
    if kind == 'ramp':
        return ramp(float(raw), t['from'], t['to'])
    if kind == 'inv_ramp':
        return 1.0 - ramp(float(raw), t['from'], t['to'])
    if kind == 'lookup':
        if isinstance(raw, str) and raw in t['map']:
            return float(t['map'][raw])
        return t.get('default')
    raise ValueError('unknown transform kind: %s' % kind)


def _within(rows, e, w, defs):
    since = iso_of_ms(ts_ms(e['ts']) - defs['windows'][w] * 1000)
    return [r for r in (rows or []) if isinstance(r.get('ts'), str) and since <= r['ts'] < e['ts']]


def _issuer_before(r, e):
    i = r.get('issuer')
    return i if i and isinstance(i.get('ts'), str) and i['ts'] < e['ts'] else None


def _distinct(values):
    return len({v for v in values if v not in (None, '')})


def _median(xs):
    s = sorted(xs)
    m = len(s) // 2
    return s[m] if len(s) % 2 else (s[m - 1] + s[m]) / 2


def _get(o, *path):
    for p in path:
        if not isinstance(o, dict):
            return None
        o = o.get(p)
    return o


def ship_bill_kind(billing, shipping):
    if not _get(billing, 'hash') or not _get(shipping, 'hash'):
        return None
    if billing['hash'] == shipping['hash']:
        return 'none'
    return 'same_country' if billing.get('country') == shipping.get('country') else 'cross_border'


def account_age_days(created_at, ts):
    try:
        c, t = ts_ms(created_at), ts_ms(ts)
    except (TypeError, ValueError, AttributeError):
        return None
    return max(0, (t - c) // DAY_MS)


def compute_raw(fid, e, inp, defs):
    p = defs['params']
    small = lambda a: _num(a) is not None and a <= p['smallAmount']
    fraud_decline = lambda i: bool(i) and i.get('decision') == 'declined' and i.get('responseCode') in p['fraudDeclineCodes']
    failed_3ds = lambda i: bool(i) and i.get('threeDS') in p['failedThreeDs']
    fp = _get(e, 'card', 'fingerprint') or None
    dk, ik, binv, sh = e.get('deviceKey'), e.get('ipKey'), _get(e, 'card', 'bin'), _get(e, 'shipping', 'hash')
    W = lambda k, w: _within(inp.get(k), e, w, defs)
    if fid == 'card_velocity_h1':
        return len(W('byCard', 'h1')) if fp else None
    if fid == 'card_devices_d7':
        return _distinct([r.get('deviceKey') for r in W('byCard', 'd7')] + [dk]) if fp else None
    if fid == 'device_cards_h24':
        return _distinct([r.get('cardFingerprint') for r in W('byDevice', 'h24')] + [fp]) if dk else None
    if fid == 'ip_cards_h1':
        return _distinct([r.get('cardFingerprint') for r in W('byIp', 'h1')] + [fp]) if ik else None
    if fid == 'bin_small_m15':
        return len([r for r in W('byBin', 'm15') if small(r.get('amount'))]) + (1 if small(e.get('amount')) else 0) if binv else None
    if fid == 'small_device_h1':
        return len([r for r in W('byDevice', 'h1') if small(r.get('amount'))]) + (1 if small(e.get('amount')) else 0) if dk else None
    if fid == 'declines_device_h24':
        return len([r for r in W('byDevice', 'h24') if fraud_decline(_issuer_before(r, e))]) if dk else None
    if fid == 'declines_card_h24':
        return len([r for r in W('byCard', 'h24') if fraud_decline(_issuer_before(r, e))]) if fp else None
    if fid == 'three_ds_failed_card_d7':
        return len([r for r in W('byCard', 'd7') if failed_3ds(_issuer_before(r, e))]) if fp else None
    if fid == 'ship_bill_mismatch':
        return ship_bill_kind(e.get('billing'), e.get('shipping'))
    if fid == 'ship_accounts_d30':
        return _distinct([r.get('accountId') for r in W('byShipping', 'd30')] + [e.get('accountId')]) if sh else None
    if fid == 'account_age_days':
        return account_age_days(_get(e, 'account', 'createdAt'), e['ts'])
    if fid == 'account_history_d90':
        return len([r for r in W('byAccount', 'd90') if (_issuer_before(r, e) or {}).get('decision') == 'approved'])
    if fid == 'card_type':
        return _get(e, 'cardInfo', 'type')
    if fid == 'bin_ip_country':
        cc, ic = _get(e, 'cardInfo', 'country'), _get(e, 'network', 'ipCountry')
        return ('match' if cc == ic else 'mismatch') if cc and ic else None
    if fid == 'amount_vs_baseline':
        amounts = [r['amount'] for r in W('byAccount', 'd90') if (_issuer_before(r, e) or {}).get('decision') == 'approved' and _num(r.get('amount')) is not None]
        if len(amounts) < p['baselineMinPriors']:
            return None
        m = _median(amounts)
        return e['amount'] / m if m > 0 else None
    if fid == 'resale_class':
        return _get(e, 'items', 'resaleClass')
    if fid == 'network_risk':
        return _get(e, 'network', 'networkType')
    if fid == 'ato_linked_ip':
        l = inp.get('linkage')
        return (1 if l['linked'] else 0) if isinstance(l, dict) and isinstance(l.get('linked'), bool) else None
    return None


def compute_signals(event, inputs, defs):
    out = {}
    for d in defs['features']:
        r = compute_raw(d['id'], event, inputs or {}, defs)
        if isinstance(r, float) and not math.isfinite(r):
            r = None
        out[d['id']] = apply_transform(d['transform'], r)
    return out


def to_model_vector(signals, ids):
    return [float(signals[i]) if _num(signals.get(i)) is not None else MISSING for i in ids]
```

Port notes the implementer must keep (each is a Node behaviour): `account_age_days` returns null when either instant is unparseable (`features.js:29-33`); `Math.floor` on a negative difference then `max(0, …)`; `distinct` ignores null / undefined / `''`; `lookup` uses own-property membership (`Object.hasOwn`); a finite number raw passes through untouched (no rounding).

- [ ] **Step 8: Generate the fixture and run the tests**

Run:
```bash
node backend/evaluation/payments/parity-fixture.js --write
npx vitest run backend/agents/core/payment-risk/__tests__/model-vector.test.js backend/evaluation/payments/__tests__/seeds.test.js backend/evaluation/payments/__tests__/feature-parity.test.js
python3 -m pytest backend/ml-training/payments/tests -q
```
Expected: `wrote N cases` (N ≥ 120 + 12); all PASS. If a Python case differs, fix the port (never the fixture). Then the full Node unit command and both pytest commands: no new failure.

- [ ] **Step 9: Commit**

```bash
git add backend/agents/core/payment-risk/model-vector.js backend/agents/core/payment-risk/__tests__/model-vector.test.js backend/evaluation/payments/seeds.js backend/evaluation/payments/replay.js backend/evaluation/payments/parity-fixture.js backend/evaluation/payments/__tests__/feature-parity.test.js backend/evaluation/payments/__tests__/seeds.test.js backend/ml-training/payments/pay_features.py backend/ml-training/payments/tests/conftest.py backend/ml-training/payments/tests/test_features_parity.py backend/ml-training/payments/fixtures/feature-parity.json
git commit -m "feat(payments): model vector, P4 seed sets, Node<->Python feature parity fixture and pay_features.py

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 3: Offline training export — seeded replays to JSON Lines with ground-truth and dispute-outcome labels (no live table)

**Implementer:** opus.

**Files:**
- Create: `backend/evaluation/payments/training-export.js`, `backend/evaluation/payments/training-export-cli.js`, `backend/evaluation/payments/__tests__/training-export.test.js`
- Modify: `backend/evaluation/payments/dispute-eval.js` (`runDisputeEpisode` `:61-120`: additive `outcomes` and `disputeFilter`)
- Modify: `package.json` (script `payments:export-training`), `.gitignore` (after `:36`: `/backend/ml-training/payments/data/`)

**Interfaces:**
- Consumes: `planFor`, `replayPaymentsPlan({ …, capture, captureInputs })` (Task 2), `exportEvent`, `exportInputs` (Task 2), `computeFeatures`, `toModelVector`, `MODEL_FEATURE_IDS`, `PAY_TRAINING_SPLITS`, `PAY_CALIBRATION_SEEDS`, `PAY_DATASET_ANCHOR`, `PAY_DATASET_DEFAULTS`, `EVAL_SECRET`; `runDisputeEpisode({ seed, policy, dataset })`; `OBJECTIVE_PATTERNS` (`calibrate.js:15`).
- Produces:
  - `runDisputeEpisode(...)` result gains `outcomes: [{ checkoutId, state, category, coverage, decidedBy }]` (sorted by checkoutId); new option `disputeFilter(plannedDispute) → boolean` (default: all; used by Task 10). Existing reports unchanged (test).
  - `TRAINING_EXPORT_VERSION = 'pay-training-export-v1'`, `exportSeed(seed, { split, anchor }) → { rows, stats }`, `exportSplits({ outDir, splits = ['train','validation','test','calibration'], log }) → manifest`, `DEFAULT_OUT_DIR`, `TRAINING_SPLIT_NAMES`.
  - Row shape: `{ split, seed, runId, checkoutId, ts, accountId, labelId, pattern, persona, coverage, yTruth, yDispute, disputeState, y, event, inputs, vector }`.

- [ ] **Step 1: Write the failing test** — `backend/evaluation/payments/__tests__/training-export.test.js`:

```js
// Plan P4 rulings 4-6: faithful rows, truth + dispute labels, seed-disjoint whole campaigns, nothing live.
import { describe, it, expect, vi } from 'vitest';
import { mkdtempSync, readFileSync, existsSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { exportSeed, exportSplits, TRAINING_EXPORT_VERSION } from '../training-export.js';
import { runDisputeEpisode } from '../dispute-eval.js';
import { MODEL_FEATURE_IDS } from '../../../agents/core/payment-risk/model-vector.js';

// Isolation proof: any use of the live database factory during an export fails the test.
vi.mock('../../../shared/common/database-factory.js', async (orig) => ({ ...(await orig()), getDbOps: () => { throw new Error('live db touched'); }, initializeDb: () => { throw new Error('live db touched'); } }));

const SMALL = { buyers: 60, merchants: 5, minutes: 30, historyDays: 3 };

describe('training export', () => {
  it('every row is faithful, labelled from truth and disputes, and carries no card token / last 4 / merchant', async () => {
    const { rows, stats } = await exportSeed(9801, { split: 'train', anchor: '2026-09-10T12:00:00.000Z', dataset: SMALL });
    expect(rows.length).toBeGreaterThan(50);
    for (const r of rows) {
      expect(r.vector).toHaveLength(MODEL_FEATURE_IDS.length);
      expect(r.y).toBe(r.yTruth || r.yDispute ? 1 : 0);
      if (r.pattern === 'friendly_fraud') expect(r.yTruth).toBe(0);
    }
    expect(rows.some(r => r.yTruth === 1)).toBe(true);
    expect(stats.positivesBySource).toHaveProperty('dispute_only');
    const text = JSON.stringify(rows.map(r => ({ event: r.event, inputs: r.inputs })));
    expect(text).not.toMatch(/ctok_|"last4"|SLR-PCAL|"merchantId"/);
  }, 120000);
  it('runDisputeEpisode reports outcomes per checkout; the default (no filter) metrics are unchanged by the new fields', async () => {
    const a = await runDisputeEpisode({ seed: 9801, policy: 'submit_manual', dataset: SMALL });
    expect(Array.isArray(a.outcomes)).toBe(true);
    expect(a.outcomes.length).toBe(a.rows.length);
    for (const o of a.outcomes) expect(Object.keys(o).sort()).toEqual(['category', 'checkoutId', 'coverage', 'decidedBy', 'state']);
    const b = await runDisputeEpisode({ seed: 9801, policy: 'submit_manual', dataset: SMALL, disputeFilter: () => false });
    expect(b.rows).toEqual([]);
    expect(b.planned).toBe(0);
  }, 120000);
  it('exportSplits writes the manifest and one JSONL per split under the given dir only', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'pay-export-'));
    const m = await exportSplits({ outDir: dir, splits: ['train'], seedsOverride: { train: [9801] }, dataset: SMALL, log: () => {} });
    expect(m.version).toBe(TRAINING_EXPORT_VERSION);
    expect(m.featureIds).toEqual(MODEL_FEATURE_IDS);
    expect(m.splits.train.seeds).toEqual([9801]);
    expect(existsSync(path.join(dir, 'train.jsonl'))).toBe(true);
    const first = JSON.parse(readFileSync(path.join(dir, 'train.jsonl'), 'utf8').split('\n')[0]);
    expect(first.split).toBe('train');
  }, 120000);
  it('refuses a held-out or spent seed (never exported for training)', async () => {
    await expect(exportSplits({ outDir: mkdtempSync(path.join(tmpdir(), 'pay-export-')), splits: ['train'], seedsOverride: { train: [1701] }, log: () => {} })).rejects.toMatchObject({ code: 'seed_not_allowed' });
    await expect(exportSplits({ outDir: mkdtempSync(path.join(tmpdir(), 'pay-export-')), splits: ['train'], seedsOverride: { train: [1601] }, log: () => {} })).rejects.toMatchObject({ code: 'seed_not_allowed' });
  });
});
```

- [ ] **Step 2: Run it to verify it fails**

Run: `npx vitest run backend/evaluation/payments/__tests__/training-export.test.js`
Expected: FAIL (`Cannot find module '../training-export.js'`).

- [ ] **Step 3: `dispute-eval.js` outcomes and filter** — in `runDisputeEpisode` (`:61`) add the option `disputeFilter = null`; replace `for (const d of plan.disputes)` (`:77`) by `const planned = disputeFilter ? plan.disputes.filter(disputeFilter) : plan.disputes; for (const d of planned)`; return `planned: planned.length` instead of `plan.disputes.length` (`:120`); before `return`, add:

```js
  const outcomes = disputes.map(d => ({ checkoutId: d.checkoutId, state: d.state, category: d.reasonCategory, coverage: padded.has(d.checkoutId), decidedBy: d.outcome?.decidedBy ?? null })).sort((a, b) => a.checkoutId.localeCompare(b.checkoutId));
```

and include `outcomes` in the returned object. Nothing else changes (the committed P3 reports are reproduced: run `npm run payments:evaluate-disputes` before and after and diff the printed JSON — identical).

- [ ] **Step 4: The export** — `backend/evaluation/payments/training-export.js`:

```js
// backend/evaluation/payments/training-export.js
/**
 * Offline training export for pay-risk-v1 (plan P4 rulings 4-6). Each seed is replayed through the REAL ingestion on a private
 * in-memory db (replay.js); every scored checkout's enriched event and gathered inputs are captured at score time
 * (scoreCheckout onInputs), exported through the parity views and re-computed (export_not_faithful otherwise). Labels: yTruth
 * from the plan's ground truth (checkout-detectable patterns only), yDispute from the REAL dispute pipeline (submit_manual,
 * simulated issuer): a non-padded chargeback of category 'fraud' that ended lost. y = yTruth OR yDispute. This tree may read
 * labels (label wall). Nothing touches Postgres, Kafka, Redis, Neo4j, Triton or an LLM. Files go to
 * backend/ml-training/payments/data/ (gitignored).
 */
import { mkdirSync, writeFileSync, createWriteStream } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { computeFeatures, FEATURES_VERSION } from '../../agents/core/payment-risk/features.js';
import { MODEL_FEATURE_IDS, MODEL_MISSING, toModelVector } from '../../agents/core/payment-risk/model-vector.js';
import { PAYMENTS_WEIGHTS } from '../../services/payments/scoring.js';
import { CHECKOUT_TOPIC } from '../../services/payments/constants.js';
import { planFor } from './datasets.js';
import { replayPaymentsPlan } from './replay.js';
import { exportEvent, exportInputs } from './parity-fixture.js';
import { runDisputeEpisode } from './dispute-eval.js';
import { OBJECTIVE_PATTERNS } from './calibrate.js';
import { EVAL_SECRET, PAY_TRAINING_SPLITS, PAY_CALIBRATION_SEEDS, PAY_DATASET_ANCHOR, PAY_SPENT_HELD_OUT_RANGES, PAY_INTELLIGENCE_HELD_OUT_SEEDS, PAY_BENCHMARK_SEEDS } from './seeds.js';

export const TRAINING_EXPORT_VERSION = 'pay-training-export-v1';
export const TRAINING_SPLIT_NAMES = Object.freeze(['train', 'validation', 'test', 'calibration']);
export const DEFAULT_OUT_DIR = fileURLToPath(new URL('../../ml-training/payments/data/', import.meta.url));
const SPLITS = Object.freeze({ ...PAY_TRAINING_SPLITS, calibration: Object.freeze({ seeds: PAY_CALIBRATION_SEEDS, anchor: PAY_DATASET_ANCHOR }) });
const NEVER = new Set([...PAY_SPENT_HELD_OUT_RANGES, ...PAY_INTELLIGENCE_HELD_OUT_SEEDS, ...PAY_BENCHMARK_SEEDS]);
const err = (code, m) => Object.assign(new Error(m), { code });

export async function exportSeed(seed, { split, anchor, dataset = {} }) {
  const opts = { ...dataset, anchor };
  const { plan, fixture } = planFor(seed, opts);
  const features = new Map();
  const captured = new Map();
  await replayPaymentsPlan({ plan, secret: EVAL_SECRET, weights: PAYMENTS_WEIGHTS, atoRows: fixture.rows, capture: (id, f) => features.set(id, f), captureInputs: (id, inputs, event) => captured.set(id, { event: exportEvent(event), inputs: exportInputs(inputs) }) });
  const episode = await runDisputeEpisode({ seed, policy: 'submit_manual', dataset: opts });
  const lostFraud = new Map(episode.outcomes.map(o => [o.checkoutId, o]));
  const labelOf = new Map(plan.labels.flatMap(l => l.checkoutIds.map(id => [id, l])));
  const personaOf = new Map(plan.actors.map(a => [a.buyerId, a.persona]));
  const rows = [];
  const stats = { rows: 0, positives: 0, positivesBySource: { truth_only: 0, dispute_only: 0, both: 0 }, benignWithDisputeLabel: 0 };
  for (const ev of plan.events) {
    if (ev.topic !== CHECKOUT_TOPIC || !features.has(ev.value.checkoutId)) continue;
    const id = ev.value.checkoutId;
    const { event, inputs } = captured.get(id);
    const { signal } = computeFeatures(event, inputs);
    if (JSON.stringify(signal) !== JSON.stringify(features.get(id).signal)) throw err('export_not_faithful', `row ${id} does not recompute to the scored signals`);
    const label = labelOf.get(id) ?? null;
    const o = lostFraud.get(id) ?? null;
    const yTruth = label && OBJECTIVE_PATTERNS.includes(label.pattern) ? 1 : 0;
    const yDispute = o && !o.coverage && o.category === 'fraud' && o.state === 'lost' ? 1 : 0;
    const y = yTruth || yDispute ? 1 : 0;
    stats.rows++;
    if (y) { stats.positives++; stats.positivesBySource[yTruth && yDispute ? 'both' : yTruth ? 'truth_only' : 'dispute_only']++; }
    if (!label && yDispute) stats.benignWithDisputeLabel++;
    rows.push({ split, seed, runId: plan.runId, checkoutId: id, ts: ev.value.ts, accountId: ev.value.buyerId, labelId: label?.labelId ?? null, pattern: label?.pattern ?? null, persona: personaOf.get(ev.value.buyerId) ?? null, coverage: o?.coverage === true, yTruth, yDispute, disputeState: o?.state ?? null, y, event, inputs, vector: toModelVector(signal) });
  }
  return { rows, stats };
}

export async function exportSplits({ outDir = DEFAULT_OUT_DIR, splits = TRAINING_SPLIT_NAMES, seedsOverride = {}, dataset = {}, log = console.log } = {}) {
  for (const s of splits) if (!TRAINING_SPLIT_NAMES.includes(s)) throw err('unknown_split', `unknown split ${s}`);
  for (const s of splits) for (const seed of seedsOverride[s] ?? []) if (NEVER.has(seed)) throw err('seed_not_allowed', `seed ${seed} is held out or spent: never exported for training`);
  mkdirSync(outDir, { recursive: true });
  const manifest = { version: TRAINING_EXPORT_VERSION, featuresVersion: FEATURES_VERSION, featureIds: [...MODEL_FEATURE_IDS], missing: MODEL_MISSING, labelRule: 'y = yTruth (card_testing, bin_attack, stolen_card, reshipping_ring, ato_linked_spend) OR yDispute (non-padded fraud-category chargeback lost under submit_manual, simulated issuer)', splits: {} };
  for (const s of splits) {
    const seeds = seedsOverride[s] ?? SPLITS[s].seeds;
    const file = path.join(outDir, `${s}.jsonl`);
    const out = createWriteStream(file);
    const totals = { rows: 0, positives: 0, positivesBySource: { truth_only: 0, dispute_only: 0, both: 0 }, benignWithDisputeLabel: 0 };
    for (const seed of seeds) {
      const { rows, stats } = await exportSeed(seed, { split: s, anchor: SPLITS[s].anchor, dataset });
      for (const r of rows) out.write(JSON.stringify(r) + '\n');
      totals.rows += stats.rows; totals.positives += stats.positives; totals.benignWithDisputeLabel += stats.benignWithDisputeLabel;
      for (const k of Object.keys(totals.positivesBySource)) totals.positivesBySource[k] += stats.positivesBySource[k];
      log(`[export] ${s} seed ${seed}: ${stats.rows} rows, ${stats.positives} positive`);
    }
    await new Promise((resolve, reject) => { out.on('error', reject); out.end(resolve); });
    manifest.splits[s] = { seeds: [...seeds], anchor: SPLITS[s].anchor, file: `${s}.jsonl`, ...totals };
  }
  writeFileSync(path.join(outDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  return manifest;
}
```

`backend/evaluation/payments/training-export-cli.js`:

```js
// npm run payments:export-training -- [--splits train,validation,test,calibration] [--out dir]   (free, offline, $0)
import path from 'path';
import { fileURLToPath } from 'url';
import { exportSplits, TRAINING_SPLIT_NAMES } from './training-export.js';

export const USAGE = 'Usage: npm run payments:export-training -- [--splits train,validation,test,calibration] [--out <dir>]\nFree and offline: replays seeded plans in memory; never reads or writes a live table.';

export async function main(argv = process.argv.slice(2), { log = console.log } = {}) {
  if (argv.includes('--help') || argv.includes('-h')) { log(USAGE); return 0; }
  const get = (f) => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : undefined; };
  const known = new Set(['--splits', '--out']);
  for (let i = 0; i < argv.length; i += 2) if (!known.has(argv[i])) throw Object.assign(new Error(`unknown flag ${argv[i]}`), { code: 'bad_flag' });
  const splits = get('--splits') ? get('--splits').split(',') : [...TRAINING_SPLIT_NAMES];
  const m = await exportSplits({ splits, ...(get('--out') ? { outDir: path.resolve(get('--out')) } : {}), log });
  log(`[export] done: ${Object.entries(m.splits).map(([s, x]) => `${s} ${x.rows} rows / ${x.positives} positive`).join('; ')}`);
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then((c) => process.exit(c)).catch((e) => { console.error(`payments:export-training: ${e.code || 'error'}`); process.exit(1); });
}
```

`package.json`: add `"payments:export-training": "node backend/evaluation/payments/training-export-cli.js",` after `payments:evaluate-disputes` (`:40`). `.gitignore`: add `/backend/ml-training/payments/data/` after line 36.

- [ ] **Step 5: Run the tests**

Run: `npx vitest run backend/evaluation/payments/__tests__/training-export.test.js backend/evaluation/payments/__tests__/dispute-eval.test.js`
Expected: PASS. Then the full Node unit command.

- [ ] **Step 6: Produce the real export (free, offline)**

Run: `npm run payments:export-training`
Expected: four lines `[export] done …`; record per split rows / positives / `positivesBySource` / `benignWithDisputeLabel` in the task report (they go into the Task 4 card). About 66 seeds × ~3 s.

- [ ] **Step 7: Commit**

```bash
git add backend/evaluation/payments/training-export.js backend/evaluation/payments/training-export-cli.js backend/evaluation/payments/__tests__/training-export.test.js backend/evaluation/payments/dispute-eval.js package.json .gitignore
git commit -m "feat(payments): offline training export with ground-truth and dispute-outcome labels (seeded replays, no live table)

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---
### Task 4: The Python trainer — parity on every row, split integrity, fixed HGB, bands on the calibration split, leave-one-pattern-out, ONNX with parity, staging artifacts, model card, MLflow over REST

**Implementer:** opus. Runs `python3 backend/ml-training/payments/pay_train.py --mlflow none` (offline, CPU, free; plan-writer ruling 2). Never writes under `backend/ml-training/model-repository/`, never calls Triton or MLflow.

**Files:**
- Create: `backend/ml-training/payments/pay_shared.py`, `pay_dataset.py`, `pay_export.py`, `pay_train.py`, `pay_score_onnx.py`
- Create: `backend/ml-training/payments/tests/helpers.py`, `tests/test_dataset.py`, `tests/test_train.py`, `tests/test_score_onnx.py`, `tests/test_shared.py`
- Create (generated, committed): `backend/ml-training/payments/artifacts/pay-risk-v1/config.pbtxt`, `artifacts/pay-risk-v1/1/model.onnx`, `artifacts/pay-risk-v1/meta.json`, `artifacts/pay-risk-v1/model_card.json`, `backend/ml-training/payments/reports/pay-risk-v1-training.json`

**Interfaces:**
- Consumes: the Task 3 export (`backend/ml-training/payments/data/{manifest.json, train.jsonl, validation.jsonl, test.jsonl, calibration.jsonl}`); `pay_features.py` (Task 2); ATO's `mlflow_rest.MlflowRest` and `ato_export.{export_onnx, onnx_probabilities, onnx_parity, describe}` (read-only reuse through `pay_shared.py`).
- Produces:
  - `pay_dataset`: `SPLITS`, `load_manifest(dir)`, `load_split(dir, name)`, `verify_parity(rows, defs) → n` (raises `ParityMismatch`, `code = 'parity_mismatch'`), `assert_split_integrity(splits)` (raises `SplitIntegrityError`, `code = 'split_integrity'`), `matrix(rows, target='y') → (X float32, y int8)`.
  - `pay_export`: `MODEL_NAME = 'pay-risk-v1'`, `config_pbtxt(n_features) → str`.
  - `pay_train`: `PARAMS`, `TARGETS`, `GREY_FLOOR = 10`, `PATTERNS`, `LIMITATIONS`, `score_of(p)`, `pick_threshold(benign_scores, max_rate)`, `train(data_dir, out_dir, report_path, mlflow=None, opener=None) → result dict`, `main(argv) → exit code` (0 ok, 1 error, 2 parity_mismatch, 3 split_integrity, 4 onnx_parity).
  - `pay_score_onnx`: `score_rows(onnx_bytes, rows) → [{id, p}]`, CLI `--model --in --out` (JSONL in / out).
  - Artifacts: `meta.json` = `{ modelName, version, featuresVersion, featureIds, missing, input: { name: 'features', datatype: 'FP32', dims: [-1, 19] }, output: { name: 'probabilities', positiveIndex: 1 }, bands: { greyFrom, highFrom }, bandRule, bandSeeds, reference: { features: { <id>: { expected: [6 shares] } }, score: { expected: [10 shares] } }, sha256, exportVersion }`; `model_card.json` = `{ modelId, version, type, served, mode, featuresVersion, trainCount, valCount, testCount, calibrationCount, trainSeeds, valSeeds, testSeeds, bandSeeds, sha256, trainedAt, mlflowRunId, metrics, perPattern, leaveOnePatternOut, labels, limitations, disclosures }`.

- [ ] **Step 1: Write the failing tests**

`backend/ml-training/payments/tests/helpers.py`:

```python
"""Tiny synthetic, self-consistent export rows for offline trainer tests (no simulator, no network)."""
import json
import os
import random

import pay_features as F

DEFS = F.load_defs()
IDS = F.model_feature_ids(DEFS)


def event(i, risky, ts):
    return {
        'checkoutId': 'CHK-T%05d' % i, 'ts': ts, 'accountId': 'BYR-T%05d' % i, 'amount': 900 if risky else 40,
        'card': {'fingerprint': 'cfp_' + 'a' * 32, 'bin': '990001'}, 'cardInfo': {'type': 'prepaid' if risky else 'credit', 'country': 'GB' if risky else 'US'},
        'deviceKey': 'dvk_' + 'a' * 32, 'ipKey': 'ipk_' + 'a' * 32, 'billing': {'hash': 'adr_' + 'a' * 32, 'country': 'US'},
        'shipping': {'hash': 'adr_' + ('b' if risky else 'a') * 32, 'country': 'DE' if risky else 'US'},
        'account': {'createdAt': '2026-01-01T00:00:00.000Z'}, 'network': {'ipCountry': 'US', 'networkType': 'tor' if risky else 'residential'},
        'items': {'resaleClass': 'high' if risky else 'low'}
    }


def rows_for(split, seed, n, ts, start=0, noise=0.1, pattern='stolen_card'):
    rnd = random.Random(seed)
    out = []
    for i in range(start, start + n):
        risky = rnd.random() < 0.2
        flip = rnd.random() < noise
        ev = event(i, risky != flip, ts)
        inputs = {k: [] for k in ('byCard', 'byDevice', 'byIp', 'byBin', 'byShipping', 'byAccount')}
        inputs['linkage'] = None
        vec = F.to_model_vector(F.compute_signals(ev, inputs, DEFS), IDS)
        y = 1 if risky else 0
        out.append({'split': split, 'seed': seed, 'runId': 'PCAL-%d' % seed, 'checkoutId': ev['checkoutId'], 'ts': ts, 'accountId': '%s-%d' % (ev['accountId'], seed),
                    'labelId': ('PGT-%d-%d' % (seed, i)) if risky else None, 'pattern': pattern if risky else None, 'persona': None if risky else 'regular',
                    'coverage': False, 'yTruth': y, 'yDispute': 0, 'disputeState': None, 'y': y, 'event': ev, 'inputs': inputs, 'vector': vec})
    return out


def write_export(dir_, n=400):
    os.makedirs(dir_, exist_ok=True)
    splits = {'train': (1, '2026-09-10T12:00:00.000Z', 0), 'validation': (2, '2026-10-01T12:00:00.000Z', 10000),
              'test': (3, '2026-10-22T12:00:00.000Z', 20000), 'calibration': (4, '2026-12-10T12:00:00.000Z', 30000)}
    manifest = {'version': 'pay-training-export-v1', 'featuresVersion': DEFS['version'], 'featureIds': IDS, 'missing': -1, 'splits': {}}
    for name, (seed, ts, start) in splits.items():
        rows = rows_for(name, seed, n, ts, start)
        with open(os.path.join(dir_, name + '.jsonl'), 'w', encoding='utf-8') as f:
            for r in rows:
                f.write(json.dumps(r) + '\n')
        manifest['splits'][name] = {'seeds': [seed], 'anchor': ts, 'rows': len(rows), 'positives': sum(r['y'] for r in rows),
                                    'positivesBySource': {'truth_only': sum(r['y'] for r in rows), 'dispute_only': 0, 'both': 0}, 'benignWithDisputeLabel': 0}
    with open(os.path.join(dir_, 'manifest.json'), 'w', encoding='utf-8') as f:
        json.dump(manifest, f)
    return manifest
```

`backend/ml-training/payments/tests/test_dataset.py`:

```python
import copy

import pytest

import pay_dataset as D
import pay_features as F
from helpers import rows_for


def test_parity_passes_and_a_tampered_vector_is_caught():
    rows = rows_for('train', 1, 50, '2026-09-10T12:00:00.000Z')
    assert D.verify_parity(rows, F.load_defs()) == 50
    bad = copy.deepcopy(rows)
    bad[7]['vector'][3] = 0.123
    with pytest.raises(D.ParityMismatch):
        D.verify_parity(bad, F.load_defs())


def test_split_integrity_accounts_labels_and_time():
    a = rows_for('train', 1, 20, '2026-09-10T12:00:00.000Z')
    b = rows_for('validation', 2, 20, '2026-10-01T12:00:00.000Z', start=1000)
    D.assert_split_integrity({'train': a, 'validation': b})
    leak = copy.deepcopy(b)
    leak[0]['accountId'] = a[0]['accountId']
    with pytest.raises(D.SplitIntegrityError, match='account'):
        D.assert_split_integrity({'train': a, 'validation': leak})
    same_label = copy.deepcopy(b)
    lab = next(r['labelId'] for r in a if r['labelId'])
    same_label[0]['labelId'] = lab
    with pytest.raises(D.SplitIntegrityError, match='label'):
        D.assert_split_integrity({'train': a, 'validation': same_label})
    early = copy.deepcopy(b)
    early[0]['ts'] = '2026-09-01T00:00:00.000Z'
    with pytest.raises(D.SplitIntegrityError, match='time'):
        D.assert_split_integrity({'train': a, 'validation': early})
```

`backend/ml-training/payments/tests/test_train.py`:

```python
import hashlib
import json
import os

import numpy as np

import pay_dataset as D
import pay_features as F
import pay_train as T
from helpers import write_export

HERE = os.path.dirname(os.path.abspath(__file__))
STAGING = os.path.normpath(os.path.join(HERE, '..', 'artifacts', 'pay-risk-v1'))


def test_score_of_matches_node_rounding():
    assert T.score_of(0.005) == int(np.floor(float(np.float32(0.005)) * 100 + 0.5))
    assert T.score_of(1.0) == 100 and T.score_of(0.0) == 0


def test_pick_threshold():
    assert T.pick_threshold([0, 0, 10, 50, 90], 0.2) == 51
    assert T.pick_threshold([0] * 10, 0.0) == 1


def test_train_writes_consistent_artifacts_and_is_deterministic(tmp_path):
    data = tmp_path / 'data'
    write_export(str(data))
    out1, out2 = tmp_path / 'a', tmp_path / 'b'
    r1 = T.train(str(data), str(out1), str(tmp_path / 'r1.json'))
    r2 = T.train(str(data), str(out2), str(tmp_path / 'r2.json'))
    onnx = (out1 / '1' / 'model.onnx').read_bytes()
    meta = json.loads((out1 / 'meta.json').read_text())
    assert hashlib.sha256(onnx).hexdigest() == meta['sha256'] == r1['sha256'] == r2['sha256']
    assert meta['featureIds'] == F.model_feature_ids(F.load_defs()) and meta['missing'] == -1
    assert meta['input'] == {'name': 'features', 'datatype': 'FP32', 'dims': [-1, len(meta['featureIds'])]}
    assert meta['output'] == {'name': 'probabilities', 'positiveIndex': 1}
    assert 10 <= meta['bands']['greyFrom'] <= meta['bands']['highFrom'] <= 101
    assert meta['bandSeeds'] == [4]                                    # the calibration split only
    for fid in meta['featureIds']:
        assert len(meta['reference']['features'][fid]['expected']) == 6
    assert abs(sum(meta['reference']['score']['expected']) - 1) < 1e-6
    assert 'dims: [ -1, %d ]' % len(meta['featureIds']) in (out1 / 'config.pbtxt').read_text()
    assert 'name: "pay-risk-v1"' in (out1 / 'config.pbtxt').read_text()
    card = json.loads((out1 / 'model_card.json').read_text())
    assert card['sha256'] == meta['sha256'] and card['mode'] == 'shadow'
    assert set(card['leaveOnePatternOut']) <= set(T.PATTERNS)
    assert any('simulated' in l for l in card['limitations'])
    assert r1['onnxParity'] <= 1e-5


def test_parity_mismatch_aborts_with_exit_2(tmp_path):
    data = tmp_path / 'data'
    write_export(str(data))
    p = data / 'train.jsonl'
    lines = p.read_text().splitlines()
    row = json.loads(lines[0])
    row['vector'][0] = 0.4242
    lines[0] = json.dumps(row)
    p.write_text('\n'.join(lines) + '\n')
    assert T.main(['--data', str(data), '--out', str(tmp_path / 'o'), '--report', str(tmp_path / 'r.json'), '--mlflow', 'none']) == 2
    assert not (tmp_path / 'o' / 'meta.json').exists()


def test_mlflow_is_failure_soft_and_records_on_success(tmp_path):
    data = tmp_path / 'data'
    write_export(str(data))
    calls = []

    class Resp:
        def __init__(self, body):
            self.body = body

        def read(self):
            return json.dumps(self.body).encode()

        def __enter__(self):
            return self

        def __exit__(self, *a):
            return False

    def opener(req, timeout=10):
        calls.append((req.get_method(), req.full_url))
        if 'get-by-name' in req.full_url:
            return Resp({'experiment': {'experiment_id': '7'}})
        if 'runs/create' in req.full_url:
            return Resp({'run': {'info': {'run_id': 'r1', 'artifact_uri': 'mlflow-artifacts:/pay-risk/r1/artifacts'}}})
        return Resp({})

    r = T.train(str(data), str(tmp_path / 'o'), str(tmp_path / 'r.json'), mlflow='http://mlflow.invalid:5001', opener=opener)
    assert r['mlflow']['runId'] == 'r1' and any('log-batch' in u for _, u in calls)

    def broken(req, timeout=10):
        raise OSError('connection refused')

    r2 = T.train(str(data), str(tmp_path / 'o2'), str(tmp_path / 'r2.json'), mlflow='http://mlflow.invalid:5001', opener=broken)
    assert r2['mlflow']['status'].startswith('failed:')
    assert (tmp_path / 'o2' / 'meta.json').exists()


def test_committed_staging_artifacts_are_consistent():
    meta_path = os.path.join(STAGING, 'meta.json')
    assert os.path.exists(meta_path), 'run pay_train.py --mlflow none and commit the staging artifacts (Task 4 Step 6)'
    meta = json.load(open(meta_path))
    with open(os.path.join(STAGING, '1', 'model.onnx'), 'rb') as f:
        assert hashlib.sha256(f.read()).hexdigest() == meta['sha256']
    assert meta['featureIds'] == F.model_feature_ids(F.load_defs())
```

`backend/ml-training/payments/tests/test_score_onnx.py`:

```python
import numpy as np
from sklearn.ensemble import HistGradientBoostingClassifier

import pay_score_onnx as S
from pay_shared import export_onnx


def test_score_rows_round_trip():
    X = np.asarray([[0.0, 1.0], [1.0, 0.0], [0.5, 0.5], [-1.0, 0.2]] * 30, dtype=np.float32)
    y = np.asarray([0, 1, 0, 1] * 30)
    m = HistGradientBoostingClassifier(max_iter=10, random_state=0).fit(X, y)
    out = S.score_rows(export_onnx(m, 2), [{'id': 'CHK-1', 'vector': [0.0, 1.0]}, {'id': 'CHK-2', 'vector': [1.0, 0.0]}])
    assert [o['id'] for o in out] == ['CHK-1', 'CHK-2']
    assert abs(out[0]['p'] - m.predict_proba(X[:1])[0, 1]) < 1e-5
    assert S.score_rows(export_onnx(m, 2), []) == []
```

`backend/ml-training/payments/tests/test_shared.py`:

```python
import pay_shared


def test_reuses_the_ato_helpers_unchanged():
    assert pay_shared.MlflowRest.__module__ == 'mlflow_rest'
    assert pay_shared.export_onnx.__module__ == 'ato_export'
    assert callable(pay_shared.onnx_probabilities) and callable(pay_shared.onnx_parity) and callable(pay_shared.describe)
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `python3 -m pytest backend/ml-training/payments/tests -q`
Expected: FAIL (`ModuleNotFoundError: pay_dataset`).

- [ ] **Step 3: Shared imports and export helpers**

`backend/ml-training/payments/pay_shared.py`:

```python
"""Domain-neutral helpers reused from the ATO trainer WITHOUT modifying it (plan P4 rulings 2, 12): the urllib MLflow REST
client and the skl2onnx / onnxruntime helpers. This is the one place that puts the ATO folder on sys.path (appended, so a
payments module of the same name would win)."""
import os
import sys

ATO_DIR = os.path.normpath(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'ato'))
if ATO_DIR not in sys.path:
    sys.path.append(ATO_DIR)

from mlflow_rest import MlflowRest  # noqa: E402
from ato_export import export_onnx, onnx_probabilities, onnx_parity, describe  # noqa: E402

__all__ = ['MlflowRest', 'export_onnx', 'onnx_probabilities', 'onnx_parity', 'describe']
```

`backend/ml-training/payments/pay_export.py`:

```python
"""Triton config for pay-risk-v1 (plan P4 rulings 2, 9). Names and types are the skl2onnx output (zipmap off, opset 17):
input 'features' FP32 [-1, n]; outputs 'label' INT64 [-1] and 'probabilities' FP32 [-1, 2]."""
MODEL_NAME = 'pay-risk-v1'


def config_pbtxt(n_features):
    return '\n'.join([
        'name: "%s"' % MODEL_NAME,
        'platform: "onnxruntime_onnx"',
        'max_batch_size: 0',
        'input [', '  {', '    name: "features"', '    data_type: TYPE_FP32', '    dims: [ -1, %d ]' % n_features, '  }', ']',
        'output [', '  {', '    name: "label"', '    data_type: TYPE_INT64', '    dims: [ -1 ]', '  },',
        '  {', '    name: "probabilities"', '    data_type: TYPE_FP32', '    dims: [ -1, 2 ]', '  }', ']',
        'instance_group [', '  {', '    count: 1', '    kind: KIND_CPU', '  }', ']', ''
    ])
```

`backend/ml-training/payments/pay_score_onnx.py`:

```python
"""Scores model vectors with an ONNX file in process (offline evaluation and the benchmark; plan P4 rulings 2, 16-17)."""
import argparse
import json
import sys

import numpy as np

from pay_shared import onnx_probabilities


def score_rows(onnx_bytes, rows):
    if not rows:
        return []
    probs = onnx_probabilities(onnx_bytes, np.asarray([r['vector'] for r in rows], dtype=np.float32))
    return [{'id': r['id'], 'p': float(p)} for r, p in zip(rows, probs)]


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument('--model', required=True)
    ap.add_argument('--in', dest='inp', required=True)
    ap.add_argument('--out', required=True)
    a = ap.parse_args(argv)
    with open(a.model, 'rb') as f:
        b = f.read()
    with open(a.inp, encoding='utf-8') as f:
        rows = [json.loads(line) for line in f if line.strip()]
    with open(a.out, 'w', encoding='utf-8') as f:
        for o in score_rows(b, rows):
            f.write(json.dumps(o) + '\n')
    return 0


if __name__ == '__main__':
    sys.exit(main())
```

- [ ] **Step 4: Dataset loading, parity on every row, split integrity** — `backend/ml-training/payments/pay_dataset.py`:

```python
"""Training export loading, parity on every row and split integrity (plan P4 rulings 4-6)."""
import json
import math
import os

import numpy as np

import pay_features as F

SPLITS = ('train', 'validation', 'test', 'calibration')


class ParityMismatch(Exception):
    code = 'parity_mismatch'


class SplitIntegrityError(Exception):
    code = 'split_integrity'


def load_manifest(data_dir):
    with open(os.path.join(data_dir, 'manifest.json'), encoding='utf-8') as f:
        return json.load(f)


def load_split(data_dir, name):
    with open(os.path.join(data_dir, '%s.jsonl' % name), encoding='utf-8') as f:
        return [json.loads(line) for line in f if line.strip()]


def verify_parity(rows, defs, tol=1e-9):
    ids = F.model_feature_ids(defs)
    for r in rows:
        vec = F.to_model_vector(F.compute_signals(r['event'], r['inputs'], defs), ids)
        for fid, a, b in zip(ids, vec, r['vector']):
            if not math.isclose(a, float(b), rel_tol=tol, abs_tol=tol):
                raise ParityMismatch('%s:%s:%s python=%r node=%r' % (r.get('split'), r.get('checkoutId'), fid, a, b))
    return len(rows)


def assert_split_integrity(splits):
    names = [n for n in SPLITS if n in splits]
    accounts = {n: {r['accountId'] for r in splits[n]} for n in names}
    labels = {n: {r['labelId'] for r in splits[n] if r.get('labelId')} for n in names}
    for i, a in enumerate(names):
        for b in names[i + 1:]:
            if accounts[a] & accounts[b]:
                raise SplitIntegrityError('account overlap between %s and %s' % (a, b))
            if labels[a] & labels[b]:
                raise SplitIntegrityError('label overlap between %s and %s' % (a, b))
    for a, b in zip(names, names[1:]):
        if splits[a] and splits[b] and max(r['ts'] for r in splits[a]) >= min(r['ts'] for r in splits[b]):
            raise SplitIntegrityError('time order violated: %s is not strictly before %s' % (a, b))


def matrix(rows, target='y'):
    X = np.asarray([r['vector'] for r in rows], dtype=np.float32)
    y = np.asarray([int(r[target]) for r in rows], dtype=np.int8)
    return X, y
```

- [ ] **Step 5: The trainer** — `backend/ml-training/payments/pay_train.py`:

```python
"""Trains pay-risk-v1 (spec section 8; plan P4 rulings 2-10). May read labels (label wall: ml-training is outside detection).
Offline unless --mlflow is a URI (controller only, Task 14b). Deterministic: fixed params, no early-stopping split. Bands are
chosen on the calibration split (1101-1106) ONLY (R3); validation and test are reported. Writes the STAGING artifacts; the
controller places them into the Triton model repository (ruling 2)."""
import argparse
import hashlib
import json
import os
import sys
from datetime import datetime, timezone

import numpy as np
from sklearn.ensemble import HistGradientBoostingClassifier
from sklearn.metrics import average_precision_score, roc_auc_score

import pay_dataset as D
import pay_features as F
from pay_export import MODEL_NAME, config_pbtxt
from pay_shared import MlflowRest, describe, export_onnx, onnx_parity, onnx_probabilities

HERE = os.path.dirname(os.path.abspath(__file__))
DEFAULT_DATA = os.path.join(HERE, 'data')
DEFAULT_OUT = os.path.join(HERE, 'artifacts', MODEL_NAME)
DEFAULT_REPORT = os.path.join(HERE, 'reports', '%s-training.json' % MODEL_NAME)
PARAMS = dict(max_iter=300, learning_rate=0.08, max_leaf_nodes=31, min_samples_leaf=40, l2_regularization=1.0, early_stopping=False, class_weight='balanced', random_state=4)
TARGETS = {'benignHighMax': 0.005, 'benignGreyMax': 0.05}
GREY_FLOOR = 10
PATTERNS = ['card_testing', 'bin_attack', 'stolen_card', 'reshipping_ring', 'friendly_fraud', 'ato_linked_spend']
LIMITATIONS = [
    'Trained and tested on simulated checkouts only (seeded simulator worlds); no real card or buyer data.',
    'Held-out test campaigns are new instances of the six simulator attack templates that also appear in training: the test measures recall on known attack shapes, not on new ones (see leaveOnePatternOut).',
    'Friendly fraud is a genuine purchase by the card holder and is indistinguishable at checkout by construction; it is labelled only through a lost dispute.',
    'Dispute labels come from the SIMULATED issuer (a model of evidence strength, not a card network): a benign checkout can carry a dispute label (label noise, counted in labels.benignWithDisputeLabel).',
    'Features are the deterministic scorer signals (features.json pay-features-v1); campaign membership and Redis counters are not model features.',
    'Shadow by default: the score is recorded beside the deterministic score and changes no decision until a human promotes TS-PAY-MODEL; even then it can raise a band at most to high and never lowers one.',
    'Per-pattern numbers rest on ten test worlds (a handful of labels per pattern): coarse estimates.'
]
DISCLOSURES = ['simulated_data_only', 'dispute_labels_simulated_issuer', 'friendly_fraud_undetectable_at_checkout', 'bands_from_calibration_seeds_1101_1106']
FEATURE_BINS = ['missing', 'zero', 'q1', 'q2', 'q3', 'q4']


def score_of(p):
    """Node: Math.floor(Math.fround(p) * 100 + 0.5), clamped 0-100."""
    return int(min(100, max(0, np.floor(float(np.float32(p)) * 100 + 0.5))))


def feature_bin(v):
    if v is None or v == -1 or not np.isfinite(v):
        return 0
    if v <= 0:
        return 1
    if v <= 0.25:
        return 2
    if v <= 0.5:
        return 3
    if v <= 0.75:
        return 4
    return 5


def score_bin(s):
    return int(min(9, max(0, s // 10)))


def shares(counts):
    total = float(sum(counts)) or 1.0
    return [c / total for c in counts]


def pick_threshold(benign_scores, max_rate):
    arr = np.asarray(benign_scores)
    for s in range(0, 102):
        if (arr >= s).mean() <= max_rate:
            return s
    return 101


def band_of(score, bands):
    return 'high' if score >= bands['highFrom'] else 'grey' if score >= bands['greyFrom'] else 'low'


def r4(x):
    return None if x is None or not np.isfinite(x) else round(float(x), 4)


def auc(y, p):
    return r4(roc_auc_score(y, p)) if 0 < int(np.sum(y)) < len(y) else None


def evaluate(rows, scores, bands):
    y = np.asarray([r['y'] for r in rows])
    yt = np.asarray([r['yTruth'] for r in rows])
    p = np.asarray(scores, dtype=float) / 100.0
    benign = [s for r, s in zip(rows, scores) if r['pattern'] is None]
    out = {'rows': len(rows), 'positives': int(y.sum()), 'auc': auc(y, p), 'aucTruth': auc(yt, p),
           'ap': r4(average_precision_score(y, p)) if y.sum() else None,
           'benignGreyRate': r4(np.mean([band_of(s, bands) != 'low' for s in benign])) if benign else None,
           'benignHighRate': r4(np.mean([band_of(s, bands) == 'high' for s in benign])) if benign else None,
           'perPattern': {}, 'benignByPersona': {}}
    for pat in PATTERNS:
        idx = [i for i, r in enumerate(rows) if r['pattern'] == pat]
        if not idx:
            continue
        labels = {}
        for i in idx:
            labels.setdefault(rows[i]['labelId'], []).append(scores[i])
        out['perPattern'][pat] = {
            'checkouts': len(idx), 'labels': len(labels),
            'checkoutRecallGrey': r4(np.mean([band_of(scores[i], bands) != 'low' for i in idx])),
            'checkoutRecallHigh': r4(np.mean([band_of(scores[i], bands) == 'high' for i in idx])),
            'labelDetectedGrey': r4(np.mean([any(band_of(s, bands) != 'low' for s in v) for v in labels.values()])),
            'labelDetectedHigh': r4(np.mean([any(band_of(s, bands) == 'high' for s in v) for v in labels.values()]))}
    for persona in sorted({r['persona'] for r in rows if r['pattern'] is None and r['persona']}):
        ps = [s for r, s in zip(rows, scores) if r['pattern'] is None and r['persona'] == persona]
        out['benignByPersona'][persona] = {'checkouts': len(ps), 'greyRate': r4(np.mean([band_of(s, bands) != 'low' for s in ps])), 'highRate': r4(np.mean([band_of(s, bands) == 'high' for s in ps]))}
    return out


def leave_one_pattern_out(train_rows, test_rows):
    """Train without one pattern's positives; AUC of that pattern's test checkouts against all benign test checkouts."""
    out = {}
    benign_test = [r for r in test_rows if r['pattern'] is None]
    for pat in PATTERNS:
        pos_test = [r for r in test_rows if r['pattern'] == pat]
        if not pos_test or not benign_test:
            continue
        kept = [r for r in train_rows if r['pattern'] != pat]
        X, y = D.matrix(kept)
        if y.sum() == 0:
            continue
        m = HistGradientBoostingClassifier(**PARAMS).fit(X, y)
        Xt, _ = D.matrix(pos_test + benign_test)
        yt = np.asarray([1] * len(pos_test) + [0] * len(benign_test))
        out[pat] = auc(yt, m.predict_proba(Xt)[:, 1])
    return out


def reference(train_rows, val_scores, ids):
    feats = {}
    for j, fid in enumerate(ids):
        counts = [0] * len(FEATURE_BINS)
        for r in train_rows:
            counts[feature_bin(r['vector'][j])] += 1
        feats[fid] = {'expected': shares(counts)}
    sc = [0] * 10
    for s in val_scores:
        sc[score_bin(s)] += 1
    return {'features': feats, 'score': {'expected': shares(sc)}}


class OnnxParityError(Exception):
    code = 'onnx_parity'


def _mlflow_soft(fn, state):
    try:
        return fn()
    except Exception as e:  # noqa: BLE001 — failure-soft by design (ruling R2): training never fails on MLflow
        state['status'] = 'failed:%s' % type(e).__name__.lower()
        return None


def train(data_dir=DEFAULT_DATA, out_dir=DEFAULT_OUT, report_path=DEFAULT_REPORT, mlflow=None, opener=None):
    defs = F.load_defs()
    ids = F.model_feature_ids(defs)
    manifest = D.load_manifest(data_dir)
    if manifest['featureIds'] != ids or manifest['featuresVersion'] != defs['version']:
        raise D.ParityMismatch('export was made for another features file')
    splits = {n: D.load_split(data_dir, n) for n in D.SPLITS}
    for n in D.SPLITS:
        D.verify_parity(splits[n], defs)
    D.assert_split_integrity(splits)
    Xtr, ytr = D.matrix(splits['train'])
    model = HistGradientBoostingClassifier(**PARAMS).fit(Xtr, ytr)
    onnx_bytes = export_onnx(model, len(ids))
    Xval, _ = D.matrix(splits['validation'])
    parity = onnx_parity(model, onnx_bytes, Xval)
    if parity > 1e-5:
        raise OnnxParityError('onnx parity %.3g' % parity)
    sha = hashlib.sha256(onnx_bytes).hexdigest()
    scores = {n: [score_of(p) for p in onnx_probabilities(onnx_bytes, D.matrix(splits[n])[0])] for n in D.SPLITS}
    cal_benign = [s for r, s in zip(splits['calibration'], scores['calibration']) if r['pattern'] is None]
    grey_picked = pick_threshold(cal_benign, TARGETS['benignGreyMax'])
    bands = {'greyFrom': max(GREY_FLOOR, grey_picked), 'highFrom': pick_threshold(cal_benign, TARGETS['benignHighMax'])}
    bands['highFrom'] = max(bands['highFrom'], bands['greyFrom'])
    metrics = {n: evaluate(splits[n], scores[n], bands) for n in ('validation', 'test', 'calibration')}
    lopo = leave_one_pattern_out(splits['train'], splits['test'])
    io = describe(onnx_bytes)
    meta = {
        'modelName': MODEL_NAME, 'version': MODEL_NAME, 'featuresVersion': defs['version'], 'featureIds': ids, 'missing': -1,
        'input': {'name': 'features', 'datatype': 'FP32', 'dims': [-1, len(ids)]}, 'output': {'name': 'probabilities', 'positiveIndex': 1},
        'bands': bands, 'bandRule': 'greyFrom = max(10, smallest score with benign calibration rate <= 5%%); highFrom = smallest with <= 0.5%% (picked grey %d)' % grey_picked,
        'bandSeeds': manifest['splits']['calibration']['seeds'], 'reference': reference(splits['train'], scores['validation'], ids),
        'sha256': sha, 'exportVersion': manifest['version'], 'onnxIo': io
    }
    rng = lambda n: '%d-%d' % (min(manifest['splits'][n]['seeds']), max(manifest['splits'][n]['seeds']))
    mlstate = {'status': 'off', 'runId': None}
    card = {
        'modelId': MODEL_NAME, 'version': MODEL_NAME, 'type': 'HistGradientBoostingClassifier (ONNX, opset 17, zipmap off)', 'served': 'triton (shadow until TS-PAY-MODEL is promoted)', 'mode': 'shadow',
        'featuresVersion': defs['version'], 'trainCount': len(splits['train']), 'valCount': len(splits['validation']), 'testCount': len(splits['test']), 'calibrationCount': len(splits['calibration']),
        'trainSeeds': rng('train'), 'valSeeds': rng('validation'), 'testSeeds': rng('test'), 'bandSeeds': rng('calibration'), 'sha256': sha,
        'trainedAt': datetime.now(timezone.utc).strftime('%Y-%m-%dT%H:%M:%S.000Z'), 'mlflowRunId': None,
        'metrics': {n: {k: v for k, v in m.items() if k not in ('perPattern', 'benignByPersona')} for n, m in metrics.items()},
        'perPattern': metrics['test']['perPattern'], 'leaveOnePatternOut': lopo,
        'labels': {n: {k: manifest['splits'][n].get(k) for k in ('positives', 'positivesBySource', 'benignWithDisputeLabel')} for n in D.SPLITS},
        'limitations': LIMITATIONS, 'disclosures': DISCLOSURES, 'bands': bands
    }
    if mlflow:
        client = MlflowRest(mlflow, opener=opener)
        exp = _mlflow_soft(lambda: client.experiment_id('pay-risk'), mlstate)
        created = _mlflow_soft(lambda: client.create_run(exp, MODEL_NAME, {'sha256': sha, 'featuresVersion': defs['version']}), mlstate) if exp else None
        if created:
            run_id, art = created
            mlstate.update({'status': 'ok', 'runId': run_id})
            card['mlflowRunId'] = run_id
            flat = {'%s_%s' % (n, k): v for n, m in metrics.items() for k, v in m.items() if isinstance(v, (int, float)) and v is not None}
            flat.update({'lopo_%s' % k: v for k, v in lopo.items() if v is not None})
            _mlflow_soft(lambda: client.log_batch(run_id, {**PARAMS, 'greyFrom': bands['greyFrom'], 'highFrom': bands['highFrom']}, flat, {'sha256': sha, 'bandRule': meta['bandRule']}), mlstate)
            uploads = {}
            for rel, data in (('model.onnx', onnx_bytes), ('meta.json', json.dumps(meta).encode()), ('model_card.json', json.dumps(card).encode())):
                uploads[rel] = _mlflow_soft(lambda: client.upload_artifact(run_id, art, rel, data), {'status': ''}) or 'failed'
            mlstate['artifacts'] = uploads
            _mlflow_soft(lambda: client.finish(run_id, 'FINISHED' if mlstate['status'] == 'ok' else 'FAILED'), mlstate)
    os.makedirs(os.path.join(out_dir, '1'), exist_ok=True)
    with open(os.path.join(out_dir, '1', 'model.onnx'), 'wb') as f:
        f.write(onnx_bytes)
    with open(os.path.join(out_dir, 'config.pbtxt'), 'w', encoding='utf-8') as f:
        f.write(config_pbtxt(len(ids)))
    with open(os.path.join(out_dir, 'meta.json'), 'w', encoding='utf-8') as f:
        json.dump(meta, f, indent=2)
        f.write('\n')
    with open(os.path.join(out_dir, 'model_card.json'), 'w', encoding='utf-8') as f:
        json.dump(card, f, indent=2)
        f.write('\n')
    result = {'sha256': sha, 'bands': bands, 'onnxParity': parity, 'metrics': metrics, 'leaveOnePatternOut': lopo, 'mlflow': mlstate, 'sizeBytes': len(onnx_bytes)}
    os.makedirs(os.path.dirname(report_path), exist_ok=True)
    with open(report_path, 'w', encoding='utf-8') as f:
        json.dump(result, f, indent=2, default=float)
        f.write('\n')
    return result


def main(argv=None):
    ap = argparse.ArgumentParser(description='Train pay-risk-v1 (offline unless --mlflow is a URI; controller only).')
    ap.add_argument('--data', default=DEFAULT_DATA)
    ap.add_argument('--out', default=DEFAULT_OUT)
    ap.add_argument('--report', default=DEFAULT_REPORT)
    ap.add_argument('--mlflow', default='none', help="'none' or an http(s) MLflow URI")
    a = ap.parse_args(argv)
    try:
        r = train(a.data, a.out, a.report, mlflow=None if a.mlflow == 'none' else a.mlflow)
    except D.ParityMismatch as e:
        print('parity_mismatch: %s' % str(e)[:200], file=sys.stderr)
        return 2
    except D.SplitIntegrityError as e:
        print('split_integrity: %s' % str(e)[:200], file=sys.stderr)
        return 3
    except OnnxParityError as e:
        print('onnx_parity: %s' % str(e)[:200], file=sys.stderr)
        return 4
    except Exception as e:  # noqa: BLE001
        print('error: %s' % type(e).__name__, file=sys.stderr)
        return 1
    t = r['metrics']['test']
    print('pay-risk-v1 sha256 %s bands %d/%d test AUC %s AP %s benign grey %s high %s mlflow %s' % (r['sha256'][:12], r['bands']['greyFrom'], r['bands']['highFrom'], t['auc'], t['ap'], t['benignGreyRate'], t['benignHighRate'], r['mlflow']['status']))
    return 0


if __name__ == '__main__':
    sys.exit(main())
```

- [ ] **Step 6: Run the tests, then train the real model offline**

Run:
```bash
python3 -m pytest backend/ml-training/payments/tests -q -k "not committed_staging"
python3 backend/ml-training/payments/pay_train.py --mlflow none
python3 -m pytest backend/ml-training/payments/tests -q
python3 -m pytest backend/ml-training/ato/tests -q
```
Expected: tests PASS; the trainer prints `pay-risk-v1 sha256 … bands G/H test AUC … mlflow off` and writes the staging artifacts and the report; the full payments pytest (incl. `test_committed_staging_artifacts_are_consistent`) PASSES; ATO pytest unchanged. Run the trainer twice and confirm the same sha256 (determinism; report both). Record in the task report: sha256, size, bands (picked grey), validation / test / calibration AUC, AP, benign grey / high, per-pattern label detection, leave-one-pattern-out AUC, `positivesBySource`.

- [ ] **Step 7: Commit** (the staging artifacts and the report are committed; `data/` is gitignored)

```bash
git add backend/ml-training/payments/pay_shared.py backend/ml-training/payments/pay_dataset.py backend/ml-training/payments/pay_export.py backend/ml-training/payments/pay_train.py backend/ml-training/payments/pay_score_onnx.py backend/ml-training/payments/tests/helpers.py backend/ml-training/payments/tests/test_dataset.py backend/ml-training/payments/tests/test_train.py backend/ml-training/payments/tests/test_score_onnx.py backend/ml-training/payments/tests/test_shared.py backend/ml-training/payments/artifacts/pay-risk-v1 backend/ml-training/payments/reports/pay-risk-v1-training.json
git commit -m "feat(payments): pay-risk-v1 trainer (parity, split integrity, calibration-split bands, leave-one-pattern-out, ONNX) and staging artifacts

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 5: Model meta, the model scorer (Triton backend, lookup backend, drift window) and the model card

**Implementer:** sonnet.

**Files:**
- Create: `backend/services/payments/model/model-meta.js`, `backend/services/payments/model/model-scorer.js`, `backend/services/payments/model/card.js`
- Test: `backend/services/payments/__tests__/model-meta.test.js`, `backend/services/payments/__tests__/model-scorer.test.js`

**Interfaces:**
- Consumes: core `MODEL_FEATURE_IDS`, `MODEL_MISSING`, `toModelVector`, `MODEL_VECTOR_VERSION` (Task 2); core `account-security/inference-client.js:14` `createInferenceClient`; `account-security/drift.js` `FEATURE_BINS`, `driftReport`; `account-security/stats.js` `percentiles`; `errorCode` (`services/payments/constants.js:6`); the staging artifacts (Task 4).
- Produces:
  - `model-meta.js`: `MODEL_NAME = 'pay-risk-v1'`, `STAGING_DIR`, `SERVED_DIR` (URLs ending in `/`), `validateModelMeta(m) → m` (throws code `model_meta_invalid:<why>`), `loadModelMeta(dir = SERVED_DIR) → frozen meta` (codes `model_meta_missing` on ENOENT, `model_meta_parse`, `model_meta_invalid:<why>`), `verifyModelFile(meta, dir) → sha` (codes `model_onnx_unreadable`, `model_sha_mismatch`).
  - `model-scorer.js`: `MODEL_STATUSES`, `scoreFromProbability(p)`, `modelBandFor(score, bands) → 'low'|'grey'|'high'`, `tritonBackend(client)`, `lookupBackend(probByCheckoutId)`, `class ModelScorer({ meta, backend, timeoutMs = 25, windowSize = 5000, now })` with `score({ signal, checkoutId }) → { version, value, band, status, reason, ms }`, `drift() → { modelVersion, samples, status, features, score }`, `status() → { version, backend, scored, unavailable, lastFailureCode, latencyMs, windowSamples, breaker }`; `createTritonModelScorer({ env, meta, fetchImpl }) → ModelScorer` (timeout from `PAYMENTS_MODEL_TIMEOUT_MS`, clamped 5–200, default 25).
  - `card.js`: `paymentsModelCards({ dir = SERVED_DIR, policyMode, forcedShadow }) → { cards, unavailable }`.

- [ ] **Step 1: Write the failing tests**

`backend/services/payments/__tests__/model-meta.test.js`:

```js
import { describe, it, expect } from 'vitest';
import { readFileSync, mkdtempSync, writeFileSync, mkdirSync, copyFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { createHash } from 'crypto';
import { validateModelMeta, loadModelMeta, verifyModelFile, STAGING_DIR, SERVED_DIR, MODEL_NAME } from '../model/model-meta.js';
import { MODEL_FEATURE_IDS } from '../../../agents/core/payment-risk/model-vector.js';

const staging = fileURLToPath(STAGING_DIR);
const meta = () => JSON.parse(readFileSync(path.join(staging, 'meta.json'), 'utf8'));
const dirUrl = (d) => pathToFileURL(d + path.sep);

describe('pay-risk-v1 meta', () => {
  it('the committed staging meta validates and its ONNX hash matches', () => {
    const m = loadModelMeta(STAGING_DIR);
    expect(m.modelName).toBe(MODEL_NAME);
    expect(m.featureIds).toEqual(MODEL_FEATURE_IDS);
    expect(verifyModelFile(m, STAGING_DIR)).toBe(createHash('sha256').update(readFileSync(path.join(staging, '1', 'model.onnx'))).digest('hex'));
    expect(Object.isFrozen(m.bands)).toBe(true);
  });
  it('refuses a meta for other features, a wrong tensor, inverted bands, bad reference shares, a bad sha', () => {
    const bad = (mut, why) => { const m = meta(); mut(m); expect(() => validateModelMeta(m)).toThrow(new RegExp(`model_meta_invalid:${why}`)); };
    bad(m => { m.featuresVersion = 'pay-features-v0'; }, 'features_version');
    bad(m => { m.featureIds = [...m.featureIds].reverse(); }, 'feature_ids');
    bad(m => { m.missing = 0; }, 'missing');
    bad(m => { m.input.dims = [-1, 3]; }, 'input');
    bad(m => { m.output.positiveIndex = 2; }, 'output');
    bad(m => { m.bands = { greyFrom: 60, highFrom: 40 }; }, 'bands');
    bad(m => { m.reference.score.expected = [1]; }, 'reference');
    bad(m => { m.sha256 = 'x'; }, 'sha256');
  });
  it('missing, unparsable and tampered files fail with codes only', () => {
    const d = mkdtempSync(path.join(tmpdir(), 'paymeta-'));
    expect(() => loadModelMeta(dirUrl(d))).toThrow(/^model_meta_missing$/);
    writeFileSync(path.join(d, 'meta.json'), '{');
    expect(() => loadModelMeta(dirUrl(d))).toThrow(/^model_meta_parse$/);
    copyFileSync(path.join(staging, 'meta.json'), path.join(d, 'meta.json'));
    mkdirSync(path.join(d, '1'));
    writeFileSync(path.join(d, '1', 'model.onnx'), 'not the model');
    expect(() => verifyModelFile(loadModelMeta(dirUrl(d)), dirUrl(d))).toThrow(/^model_sha_mismatch$/);
  });
  it('serves only the placed copy (SERVED_DIR is the Triton model repository)', () => {
    expect(fileURLToPath(SERVED_DIR)).toMatch(/ml-training\/model-repository\/pay-risk-v1\/$/);
  });
});
```

`backend/services/payments/__tests__/model-scorer.test.js`:

```js
import { describe, it, expect, vi } from 'vitest';
import { ModelScorer, lookupBackend, tritonBackend, scoreFromProbability, modelBandFor, createTritonModelScorer } from '../model/model-scorer.js';
import { loadModelMeta, STAGING_DIR } from '../model/model-meta.js';
import { MODEL_FEATURE_IDS } from '../../../agents/core/payment-risk/model-vector.js';

const meta = loadModelMeta(STAGING_DIR);
const signal = Object.fromEntries(MODEL_FEATURE_IDS.map((id, i) => [id, i % 3 === 0 ? null : 0.25]));

describe('ModelScorer', () => {
  it('scores with Node rounding parity and bands from meta', async () => {
    expect(scoreFromProbability(0.12345)).toBe(Math.floor(Math.fround(0.12345) * 100 + 0.5));
    expect(modelBandFor(meta.bands.highFrom, meta.bands)).toBe('high');
    expect(modelBandFor(meta.bands.greyFrom - 1, meta.bands)).toBe('low');
    const s = new ModelScorer({ meta, backend: lookupBackend(new Map([['CHK-1', 0.97]])) });
    const r = await s.score({ signal, checkoutId: 'CHK-1' });
    expect(r).toMatchObject({ version: 'pay-risk-v1', value: 97, status: 'ok', reason: null });
    expect(Object.keys(r).sort()).toEqual(['band', 'ms', 'reason', 'status', 'value', 'version']);
  });
  it('the vector sent is the core model vector (missing = -1)', async () => {
    const predict = vi.fn(async () => ({ ok: true, probs: [0.5] }));
    await new ModelScorer({ meta, backend: { kind: 'x', predict } }).score({ signal, checkoutId: 'CHK-2' });
    expect(predict.mock.calls[0][0][0][0]).toBe(-1);
    expect(predict.mock.calls[0][0][0]).toHaveLength(MODEL_FEATURE_IDS.length);
  });
  it('fails open with a code only: timeout, backend failure, bad output, a throw', async () => {
    const slow = new ModelScorer({ meta, timeoutMs: 5, backend: { kind: 'x', predict: () => new Promise(r => setTimeout(() => r({ ok: true, probs: [0.9] }), 200)) } });
    expect(await slow.score({ signal, checkoutId: 'C' })).toMatchObject({ status: 'unavailable', reason: 'timeout', value: null, band: null });
    const down = new ModelScorer({ meta, backend: { kind: 'x', predict: async () => ({ ok: false, reason: 'breaker_open' }) } });
    expect(await down.score({ signal })).toMatchObject({ reason: 'breaker_open' });
    const weird = new ModelScorer({ meta, backend: { kind: 'x', predict: async () => ({ ok: false, reason: 'secret 10.0.0.1 leaked' }) } });
    expect(await weird.score({ signal })).toMatchObject({ reason: 'backend_error' });
    const nan = new ModelScorer({ meta, backend: { kind: 'x', predict: async () => ({ ok: true, probs: [Number.NaN] }) } });
    expect(await nan.score({ signal })).toMatchObject({ reason: 'bad_output' });
    const boom = new ModelScorer({ meta, backend: { kind: 'x', predict: async () => { throw Object.assign(new Error('BYR-SECRET'), { code: 'ECONNRESET' }); } } });
    const r = await boom.score({ signal });
    expect(r.status).toBe('unavailable');
    expect(JSON.stringify(r)).not.toMatch(/BYR-/);
    expect(boom.status().unavailable).toBe(1);
  });
  it('drift is insufficient below 200 samples, then reports PSI per feature and for the score; window bounded', async () => {
    const s = new ModelScorer({ meta, windowSize: 250, backend: lookupBackend(new Map(Array.from({ length: 300 }, (_, i) => [`C${i}`, (i % 100) / 100]))) });
    expect(s.drift().status).toBe('insufficient');
    for (let i = 0; i < 300; i++) await s.score({ signal, checkoutId: `C${i}` });
    const d = s.drift();
    expect(d.status).toBe('ok');
    expect(d.samples).toBe(250);
    expect(d.features.map(f => f.id)).toEqual(MODEL_FEATURE_IDS);
    expect(['ok', 'warn', 'alert']).toContain(d.score.level);
  });
  it('the Triton scorer posts the meta tensor names to TRITON_URL with the clamped timeout', async () => {
    const fetchImpl = vi.fn(async (url, init) => ({ ok: true, status: 200, json: async () => ({ outputs: [{ name: 'probabilities', data: [0.2, 0.8] }] }), body: null }));
    const s = createTritonModelScorer({ env: { TRITON_URL: 'http://localhost:8010', PAYMENTS_MODEL_TIMEOUT_MS: '9999' }, meta, fetchImpl });
    expect(s.timeoutMs).toBe(200);
    const r = await s.score({ signal, checkoutId: 'CHK-3' });
    expect(r).toMatchObject({ status: 'ok', value: 80 });
    expect(fetchImpl.mock.calls[0][0]).toBe('http://localhost:8010/v2/models/pay-risk-v1/infer');
    expect(JSON.parse(fetchImpl.mock.calls[0][1].body).inputs[0].name).toBe('features');
    expect(() => createTritonModelScorer({ env: {}, meta, fetchImpl })).toThrow(/triton_url_missing/);
    expect(tritonBackend({ infer: async () => ({ ok: true, probs: [0.1] }), status: () => ({ state: 'CLOSED' }) }).kind).toBe('triton');
  });
});
```

- [ ] **Step 2: Run them to verify they fail**

Run: `npx vitest run backend/services/payments/__tests__/model-meta.test.js backend/services/payments/__tests__/model-scorer.test.js`
Expected: FAIL (modules missing).

- [ ] **Step 3: Meta** — `backend/services/payments/model/model-meta.js`:

```js
// backend/services/payments/model/model-meta.js
/** pay-risk-v1 metadata written by the trainer (plan P4 rulings 2, 7, 10): feature order, missing value, tensor names, bands
 *  and the drift reference. Validated against THIS features.json at load: a model trained on another feature version is
 *  refused (the scorer stays off; the deterministic path is unchanged). Node serves only the placed copy (SERVED_DIR, the
 *  Triton model repository); offline evaluation scores the committed staging copy (STAGING_DIR). Errors carry codes only. */
import { readFileSync } from 'fs';
import { createHash } from 'crypto';
import { MODEL_FEATURE_IDS, MODEL_MISSING, MODEL_VECTOR_VERSION } from '../../../agents/core/payment-risk/model-vector.js';
import { FEATURE_BINS } from '../../../agents/core/account-security/drift.js';

export const MODEL_NAME = 'pay-risk-v1';
export const STAGING_DIR = new URL('../../../ml-training/payments/artifacts/pay-risk-v1/', import.meta.url);
export const SERVED_DIR = new URL('../../../ml-training/model-repository/pay-risk-v1/', import.meta.url);
const bad = (why) => Object.assign(new Error(`model_meta_invalid:${why}`), { code: `model_meta_invalid:${why}` });
const coded = (code) => Object.assign(new Error(code), { code });
const isShares = (a, n) => Array.isArray(a) && a.length === n && a.every(x => typeof x === 'number' && x >= 0) && Math.abs(a.reduce((s, x) => s + x, 0) - 1) < 1e-6;
const deepFreeze = (o) => { if (o && typeof o === 'object' && !Object.isFrozen(o)) { Object.freeze(o); for (const v of Object.values(o)) deepFreeze(v); } return o; };

export function validateModelMeta(m) {
  if (!m || m.modelName !== MODEL_NAME || typeof m.version !== 'string') throw bad('name');
  if (m.featuresVersion !== MODEL_VECTOR_VERSION) throw bad('features_version');
  if (JSON.stringify(m.featureIds) !== JSON.stringify(MODEL_FEATURE_IDS)) throw bad('feature_ids');
  if (m.missing !== MODEL_MISSING) throw bad('missing');
  if (m.input?.name !== 'features' || m.input?.datatype !== 'FP32' || m.input?.dims?.[1] !== MODEL_FEATURE_IDS.length) throw bad('input');
  if (m.output?.name !== 'probabilities' || ![0, 1].includes(m.output?.positiveIndex)) throw bad('output');
  const b = m.bands;
  if (!b || !Number.isInteger(b.greyFrom) || !Number.isInteger(b.highFrom) || b.greyFrom < 1 || b.highFrom > 101 || b.greyFrom > b.highFrom) throw bad('bands');
  if (!m.reference?.features || MODEL_FEATURE_IDS.some(id => !isShares(m.reference.features[id]?.expected, FEATURE_BINS.length)) || !isShares(m.reference?.score?.expected, 10)) throw bad('reference');
  if (!/^[0-9a-f]{64}$/.test(String(m.sha256))) throw bad('sha256');
  return m;
}

export function loadModelMeta(dir = SERVED_DIR) {
  let text;
  try { text = readFileSync(new URL('meta.json', dir), 'utf8'); } catch (err) { throw coded(err?.code === 'ENOENT' ? 'model_meta_missing' : 'model_meta_unreadable'); }
  let parsed;
  try { parsed = JSON.parse(text); } catch { throw coded('model_meta_parse'); }
  return deepFreeze(validateModelMeta(parsed));
}

/** The ONNX file next to the meta must be the one the meta describes (Triton serves the file; Node checks it at boot). */
export function verifyModelFile(meta, dir = SERVED_DIR) {
  let sha;
  try { sha = createHash('sha256').update(readFileSync(new URL('1/model.onnx', dir))).digest('hex'); } catch { throw coded('model_onnx_unreadable'); }
  if (sha !== meta.sha256) throw coded('model_sha_mismatch');
  return sha;
}
```

- [ ] **Step 4: Scorer** — `backend/services/payments/model/model-scorer.js`:

```js
// backend/services/payments/model/model-scorer.js
/**
 * pay-risk-v1 scoring for one checkout (plan P4 rulings 9-10). Never throws: any failure is status 'unavailable' with a code,
 * and the deterministic path decides (fail-open). Backends: Triton (live, through the core inference client: strict timeout,
 * circuit breaker, code-only failures) or a lookup of precomputed probabilities by checkout id (offline evaluation: the
 * staging ONNX scored in process). Keeps the last `windowSize` vectors and scores in memory for PSI drift (no ids; a restart
 * resets the window). Triton serves FP32 probabilities, so the score rounds Math.fround(p) for exact parity with the trainer.
 */
import { toModelVector } from '../../../agents/core/payment-risk/model-vector.js';
import { driftReport } from '../../../agents/core/account-security/drift.js';
import { percentiles } from '../../../agents/core/account-security/stats.js';
import { createInferenceClient } from '../../../agents/core/account-security/inference-client.js';

const KNOWN_REASON = /^(bad_input|breaker_open|timeout|network|http_\d{1,3}|bad_output|not_scored|error)$/;
export const MODEL_STATUSES = Object.freeze(['ok', 'unavailable']);
export const MODEL_TIMEOUT = Object.freeze({ default: 25, min: 5, max: 200 });
export const scoreFromProbability = (p) => Math.min(100, Math.max(0, Math.floor(Math.fround(p) * 100 + 0.5)));
export const modelBandFor = (score, bands) => (score >= bands.highFrom ? 'high' : score >= bands.greyFrom ? 'grey' : 'low');
const TIMEOUT = Symbol('timeout');
const code = (err) => String(err?.code || 'error').toLowerCase().replace(/[^a-z0-9_]/g, '_').slice(0, 40);

export function tritonBackend(client) {
  return { kind: 'triton', predict: (vectors) => client.infer(vectors), ready: () => client.ready?.() ?? Promise.resolve(false), status: () => client.status?.() ?? null };
}
export function lookupBackend(probByCheckoutId) {
  return { kind: 'lookup', predict: async (_vectors, { checkoutIds = [] } = {}) => {
    const probs = checkoutIds.map(id => probByCheckoutId.get(id));
    return probs.every(p => typeof p === 'number' && Number.isFinite(p)) ? { ok: true, probs } : { ok: false, reason: 'not_scored' };
  } };
}

export class ModelScorer {
  constructor({ meta, backend, timeoutMs = MODEL_TIMEOUT.default, windowSize = 5000, now = () => performance.now() }) {
    Object.assign(this, { meta, backend, timeoutMs, windowSize, now });
    this.version = meta.version;
    this.window = { vectors: [], scores: [] };
    this.latencies = [];
    this.stats = { scored: 0, unavailable: 0, lastFailureCode: null };
  }

  _unavailable(reason, ms) {
    this.stats.unavailable++;
    this.stats.lastFailureCode = reason;
    return { version: this.version, value: null, band: null, status: 'unavailable', reason, ms };
  }

  async score({ signal, checkoutId = null }) {
    const t0 = this.now();
    const ms = () => Math.round((this.now() - t0) * 100) / 100;
    let timer;
    try {
      const vector = toModelVector(signal, this.meta.featureIds);
      const late = new Promise((resolve) => { timer = setTimeout(() => resolve(TIMEOUT), this.timeoutMs + 5); timer.unref?.(); });
      const r = await Promise.race([Promise.resolve().then(() => this.backend.predict([vector], { checkoutIds: [checkoutId] })), late]);
      if (r === TIMEOUT) return this._unavailable('timeout', ms());
      if (!r?.ok) return this._unavailable(typeof r?.reason !== 'string' ? 'bad_output' : KNOWN_REASON.test(r.reason) ? r.reason : 'backend_error', ms());
      const p = r.probs?.[0];
      if (typeof p !== 'number' || !Number.isFinite(p) || p < 0 || p > 1) return this._unavailable('bad_output', ms());
      const value = scoreFromProbability(p);
      this.window.vectors.push(vector);
      this.window.scores.push(value);
      if (this.window.vectors.length > this.windowSize) { this.window.vectors.shift(); this.window.scores.shift(); }
      this.stats.scored++;
      const took = ms();
      this.latencies.push(took);
      if (this.latencies.length > 1000) this.latencies.shift();
      return { version: this.version, value, band: modelBandFor(value, this.meta.bands), status: 'ok', reason: null, ms: took };
    } catch (err) {
      return this._unavailable(code(err), ms());
    } finally {
      clearTimeout(timer);
    }
  }

  drift() { return { modelVersion: this.version, ...driftReport({ reference: this.meta.reference, featureIds: this.meta.featureIds, vectors: this.window.vectors, scores: this.window.scores }) }; }

  status() {
    return { version: this.version, backend: this.backend.kind ?? 'unknown', scored: this.stats.scored, unavailable: this.stats.unavailable, lastFailureCode: this.stats.lastFailureCode,
      latencyMs: percentiles(this.latencies), windowSamples: this.window.vectors.length, breaker: this.backend.status?.()?.state ?? null };
  }
}

/** The live scorer: Triton at TRITON_URL with the meta's tensor names; timeout PAYMENTS_MODEL_TIMEOUT_MS clamped 5-200. */
export function createTritonModelScorer({ env = process.env, meta, fetchImpl = globalThis.fetch }) {
  const url = String(env.TRITON_URL ?? '').trim();
  if (!url) throw Object.assign(new Error('triton_url_missing'), { code: 'triton_url_missing' });
  const n = Number(env.PAYMENTS_MODEL_TIMEOUT_MS);
  const timeoutMs = Number.isFinite(n) && n > 0 ? Math.min(MODEL_TIMEOUT.max, Math.max(MODEL_TIMEOUT.min, Math.trunc(n))) : MODEL_TIMEOUT.default;
  const client = createInferenceClient({ baseUrl: url, model: meta.modelName, input: meta.input.name, output: meta.output.name, positiveIndex: meta.output.positiveIndex, timeoutMs, fetchImpl });
  return new ModelScorer({ meta, backend: tritonBackend(client), timeoutMs });
}
```

- [ ] **Step 5: Card** — `backend/services/payments/model/card.js`:

```js
// backend/services/payments/model/card.js — the pay-risk-v1 model card for the phase e cards route (plan P4 R6). Reads the
// PLACED model_card.json (size-capped, not a symlink), whitelisted fields only; never throws (missing -> unavailable). The
// status follows the effective TS-PAY-MODEL mode (forced shadow when the kill switch is on or controls are unreadable).
import { readFileSync, lstatSync } from 'fs';
import { SERVED_DIR } from './model-meta.js';

const FIELDS = ['modelId', 'version', 'type', 'served', 'featuresVersion', 'trainCount', 'valCount', 'testCount', 'calibrationCount', 'trainSeeds', 'valSeeds', 'testSeeds', 'bandSeeds', 'sha256', 'trainedAt', 'mlflowRunId'];
const MAX_BYTES = 256 * 1024;
const scalar = (v) => (typeof v === 'string' ? v.slice(0, 200) : typeof v === 'number' || typeof v === 'boolean' || v === null ? v : undefined);
function deep(v, d = 0) {
  if (v === null || typeof v === 'number' || typeof v === 'boolean') return v;
  if (typeof v === 'string') return v.slice(0, 400);
  if (d >= 4 || typeof v !== 'object') throw new Error('unsupported');
  if (Array.isArray(v)) return v.map(x => deep(x, d + 1));
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [String(k).slice(0, 40), deep(x, d + 1)]));
}

export function paymentsModelCards({ dir = SERVED_DIR, policyMode = 'shadow', forcedShadow = false } = {}) {
  try {
    const url = new URL('model_card.json', dir);
    const st = lstatSync(url);
    if (!st.isFile() || st.size > MAX_BYTES) throw new Error('card file');
    const raw = JSON.parse(readFileSync(url, 'utf8'));
    const card = Object.fromEntries(FIELDS.filter(f => raw[f] !== undefined).map(f => [f, scalar(raw[f])]).filter(([, v]) => v !== undefined));
    for (const k of ['metrics', 'perPattern', 'leaveOnePatternOut', 'labels', 'bands']) if (raw[k] !== undefined) card[k] = deep(raw[k]);
    card.limitations = Array.isArray(raw.limitations) ? raw.limitations.map(String) : [];
    card.disclosures = Array.isArray(raw.disclosures) ? raw.disclosures.map(String) : [];
    card.kind = 'payments_model';
    card.policyId = 'TS-PAY-MODEL';
    card.status = forcedShadow ? 'SHADOW (forced: kill switch)' : String(policyMode ?? 'shadow').toUpperCase();
    return { cards: [card], unavailable: [] };
  } catch {
    return { cards: [], unavailable: [{ kind: 'payments_model', reason: 'model card unavailable (model not placed)' }] };
  }
}
```

- [ ] **Step 6: Run the tests**

Run: `npx vitest run backend/services/payments/__tests__/model-meta.test.js backend/services/payments/__tests__/model-scorer.test.js`
Expected: PASS. Then the full Node unit command.

- [ ] **Step 7: Commit**

```bash
git add backend/services/payments/model/model-meta.js backend/services/payments/model/model-scorer.js backend/services/payments/model/card.js backend/services/payments/__tests__/model-meta.test.js backend/services/payments/__tests__/model-scorer.test.js
git commit -m "feat(payments): pay-risk-v1 meta validation, fail-open model scorer (Triton and lookup backends, drift window), model card

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---
### Task 6: Model wiring — `TS-PAY-MODEL` (shadow) in the pack, the raise-only blend in the one executor snapshot, the ingestion model step and the stored model score, boot, `/status.model` and `/model/drift`

**Implementer:** opus.

**Files:**
- Create: `backend/agents/core/payment-risk/band-raise.js`, `backend/agents/core/payment-risk/__tests__/band-raise.test.js`
- Modify: `backend/services/payments/policies/payments-pack.js` (`:14-45`), `backend/services/payments/ingestion.js` (`:54`, `:121-135`, `:244-254`), `backend/services/payments/prevention.js` (`:141-153`), `backend/services/payments/executor.js` (`:28`, `:97`, `:132-151`, `:173-193`), `backend/services/payments/boot.js` (`:37-86`), `backend/services/payments/api.js` (`:93-102`, new route), `backend/services/payments/status-view.js` (append), `.env.example`
- Test: `backend/services/payments/__tests__/model-wiring.test.js` (create); modify `backend/services/payments/__tests__/payments-pack.test.js` (`:22-126`), `backend/services/payments/__tests__/label-wall.test.js:12-14`

**Interfaces:**
- Consumes: `ModelScorer`, `createTritonModelScorer`, `loadModelMeta`, `verifyModelFile`, `SERVED_DIR` (Task 5); `BANDS`, `BAND_RANK`, `maxBand` (`agents/core/payment-risk/bands.js:3-6`); `componentStatus`, `whitelist` (`status-view.js`); `requireSafetyAdminRead` (already imported by `api.js:82`).
- Produces:
  - Core `band-raise.js`: `MODEL_MAX_BAND = 'high'`, `BLENDING_MODES = ['flag','escalate','block']`, `minBand(a, b)`, `applyModel({ band, reasons }, { model, mode }) → { band, reasons, wouldRaise, raised }` (Task 9 adds `applyBoost`).
  - Pack: `PAYMENTS_MODEL_POLICY_ID = 'TS-PAY-MODEL'`, `PAYMENTS_MODEL_POLICY` (frozen def, `mode: 'shadow'`, `packVersion: 1`, `action: 'model_blend'`, `automaticAtBlock: false`), `PAYMENTS_PACK.policies` = the four action policies + the model policy. `PAYMENTS_POLICIES`, `PAYMENTS_POLICY_IDS` and `POLICY_BY_ACTION` stay the four action policies (prevention-eval, the overview table and the actions config are unchanged).
  - `PaymentsIngestion({ …, model = null })`; `createPaymentsIngestion({ …, model = null })`; `pay_scores` row gains `model = { version, value, band, status, reason, ms }` when a scorer is attached.
  - `PaymentsPrevention.admitCheckout({ checkout, score, raw, model = null, campaign = null })`.
  - `PaymentsExecutor.decide({ checkout, score, band, basis, raw, model = null, campaign = null })`: one snapshot for the four action policies + TS-PAY-MODEL; records gain `model` (only when a model result was passed) = `{ version, value, band, status, reason, mode, fallback, wouldRaise, raised }`.
  - Runtime: `runtime.model` (ModelScorer | null), `runtime.modelStatus`; boot option `loadModel`.
  - `MODEL_STATUS_KEYS` (status-view); open `/status.model`; admin `GET /api/payments/risk/model/drift`.

- [ ] **Step 1: Write the failing tests**

`backend/agents/core/payment-risk/__tests__/band-raise.test.js`:

```js
import { describe, it, expect } from 'vitest';
import { applyModel, MODEL_MAX_BAND, BLENDING_MODES, minBand } from '../band-raise.js';

const m = (band, status = 'ok') => ({ version: 'pay-risk-v1', value: 90, band, status, reason: null });
describe('applyModel (plan P4 ruling 8)', () => {
  it('shadow / draft / retired / unknown never change the band; a would-raise is a code', () => {
    for (const mode of ['shadow', 'draft', 'retired', 'mystery', null]) {
      expect(applyModel({ band: 'low', reasons: [] }, { model: m('high'), mode })).toEqual({ band: 'low', reasons: ['model_would_raise'], wouldRaise: true, raised: false });
    }
  });
  it('flag / escalate / block raise, at most to high, never lower, never critical', () => {
    for (const mode of BLENDING_MODES) {
      expect(applyModel({ band: 'low', reasons: [] }, { model: m('high'), mode })).toMatchObject({ band: 'high', raised: true, reasons: ['model_raise'] });
      expect(applyModel({ band: 'high', reasons: [] }, { model: m('grey'), mode })).toMatchObject({ band: 'high', raised: false, wouldRaise: false, reasons: [] });
      expect(applyModel({ band: 'critical', reasons: [] }, { model: m('high'), mode })).toMatchObject({ band: 'critical', raised: false });
      expect(applyModel({ band: 'grey', reasons: [] }, { model: { ...m('critical') }, mode }).band).toBe('high');
    }
    expect(MODEL_MAX_BAND).toBe('high');
    expect(minBand('critical', 'high')).toBe('high');
  });
  it('an unavailable / malformed model result changes nothing', () => {
    expect(applyModel({ band: 'low', reasons: ['x'] }, { model: m(null, 'unavailable'), mode: 'block' })).toEqual({ band: 'low', reasons: ['x'], wouldRaise: false, raised: false });
    expect(applyModel({ band: 'low', reasons: [] }, { model: { band: 'purple', status: 'ok' }, mode: 'block' }).band).toBe('low');
    expect(applyModel({ band: 'low', reasons: [] }, { model: null, mode: 'block' }).band).toBe('low');
  });
});
```

`backend/services/payments/__tests__/model-wiring.test.js`:

```js
// Plan P4 rulings 8-10 (R1, R2): TS-PAY-MODEL in shadow, the blend inside the executor's one snapshot, the stored model score,
// fail-open, boot reasons, the open status whitelist and the admin drift route.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from 'express';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';
import { PaymentsExecutor } from '../executor.js';
import { PAYMENTS_PACK, PAYMENTS_POLICIES, PAYMENTS_MODEL_POLICY_ID, PAYMENTS_MODEL_POLICY } from '../policies/payments-pack.js';
import { ACTIONS_CONFIG } from '../actions-config.js';
import { createPaymentsIngestion } from '../ingestion.js';
import { ScoreStore } from '../stores.js';
import { startPaymentsServices } from '../boot.js';
import { setPaymentsRuntime } from '../runtime.js';
import { createPaymentsRiskRouter } from '../api.js';
import { checkoutEvent, TEST_KEY } from './helpers/events.js';

const ALL = [...PAYMENTS_POLICIES, PAYMENTS_MODEL_POLICY];
const registry = (mode = 'shadow', over = {}) => ({ get: (id) => { const p = ALL.find(x => x.policyId === id); return p ? { ...p, mode: over[id] ?? mode, version: 1 } : null; } });
const checkout = (over = {}) => ({ checkoutId: 'CHK-MODEL-000001', eventId: 'PCE-MODEL-000001', ts: '2026-12-10T12:00:00.000Z', runId: 'PSIM-M', simulated: true, buyerId: 'BYR-SECRETBUYER', amount: 250, issuer: null, cardFingerprint: 'cfp_' + 'c'.repeat(32), deviceKey: 'dvk_' + 'd'.repeat(32), bin: '990001', ...over });
const score = (band, value = 40) => ({ value, band, weightsVersion: 'pay-weights-v0', factors: [] });
const model = (band) => ({ version: 'pay-risk-v1', value: band === 'high' ? 99 : band === 'grey' ? 50 : 1, band, status: 'ok', reason: null, ms: 1.2 });
const exec = (reg, controls = { isKillSwitchOn: () => false }, db = fakeQueryDb()) => new PaymentsExecutor({ getDb: () => db, getRegistry: () => reg, getControls: () => controls, getAudit: () => null, config: ACTIONS_CONFIG, log: () => {} });
const shape = (recs) => recs.map(r => [r.actionId, r.policyId, r.band, r.outcome]).sort();

describe('TS-PAY-MODEL in the pack (R1)', () => {
  it('is a fifth pack row in shadow at packVersion 1; the action lists stay four', () => {
    expect(PAYMENTS_PACK.policies.map(p => p.policyId)).toEqual(['TS-PAY-3DS', 'TS-PAY-DECLINE', 'TS-PAY-VELOCITY-HOLD', 'TS-PAY-REVIEW', 'TS-PAY-MODEL']);
    expect(PAYMENTS_MODEL_POLICY).toMatchObject({ policyId: PAYMENTS_MODEL_POLICY_ID, mode: 'shadow', packVersion: 1, automaticAtBlock: false, action: 'model_blend' });
    expect(PAYMENTS_POLICIES).toHaveLength(4);
  });
});

describe('the blend in the executor (ruling 8)', () => {
  it('shadow: fired rules, bands and action ids equal a run without a model; the would-raise is a code on the record', async () => {
    const a = await exec(registry('shadow')).decide({ checkout: checkout(), score: score('grey'), band: 'grey', raw: null });
    const b = await exec(registry('shadow')).decide({ checkout: checkout(), score: score('grey'), band: 'grey', raw: null, model: model('high') });
    expect(shape(b)).toEqual(shape(a));
    expect(b[0].model).toMatchObject({ version: 'pay-risk-v1', band: 'high', mode: 'shadow', wouldRaise: true, raised: false });
    expect(b[0].reasonCodes).toContain('model_would_raise');
    expect(a[0].model).toBeUndefined();
  });
  it('block: raises grey -> high (review fires), never to critical (no decline), never lowers', async () => {
    const r = await exec(registry('shadow', { [PAYMENTS_MODEL_POLICY_ID]: 'block' })).decide({ checkout: checkout(), score: score('grey'), band: 'grey', model: model('high') });
    expect(r.map(x => x.policyId)).toEqual(['TS-PAY-REVIEW']);
    expect(r[0]).toMatchObject({ band: 'high', deterministicBand: 'grey' });
    expect(r[0].reasonCodes).toContain('model_raise');
    const keep = await exec(registry('shadow', { [PAYMENTS_MODEL_POLICY_ID]: 'block' })).decide({ checkout: checkout({ checkoutId: 'CHK-MODEL-000002' }), score: score('critical', 90), band: 'critical', model: model('low') });
    expect(keep.map(x => x.policyId)).toContain('TS-PAY-DECLINE');
  });
  it('kill switch, null / throwing controls, an unregistered model policy and a missing registry all keep shadow', async () => {
    const at = { [PAYMENTS_MODEL_POLICY_ID]: 'block' };
    for (const controls of [{ isKillSwitchOn: () => true }, null, { isKillSwitchOn: () => { throw new Error('x'); } }]) {
      const r = await exec(registry('shadow', at), controls).decide({ checkout: checkout(), score: score('grey'), band: 'grey', model: model('high') });
      expect(r.every(x => x.band === 'grey')).toBe(true);
      expect(r[0].model).toMatchObject({ mode: 'shadow', fallback: 'kill_switch', raised: false });
    }
    const four = { get: (id) => (id === PAYMENTS_MODEL_POLICY_ID ? null : registry('shadow').get(id)) };
    const r = await exec(four).decide({ checkout: checkout(), score: score('grey'), band: 'grey', model: model('high') });
    expect(r[0].model).toMatchObject({ mode: 'shadow', fallback: 'policy_not_registered' });
  });
  it('pass 2 (agent_raise) ignores the model', async () => {
    const r = await exec(registry('shadow', { [PAYMENTS_MODEL_POLICY_ID]: 'block' })).decide({ checkout: checkout(), score: score('grey'), band: 'high', basis: 'agent_raise', model: model('low') });
    expect(r[0].model).toBeUndefined();
  });
});

describe('ingestion stores the model score beside the unchanged deterministic score (ruling 9)', () => {
  const ingest = async (scorer) => {
    const db = fakeQueryDb();
    const ing = createPaymentsIngestion({ getDb: () => db, secret: TEST_KEY, linkage: null, riskEventsEnabled: false, log: () => {}, ...(scorer ? { model: scorer } : {}) });
    const admit = vi.fn(() => ({ admitted: true, done: Promise.resolve([]) }));
    ing.setPrevention({ admitCheckout: admit, admitIssuer: vi.fn() });
    const ev = checkoutEvent();
    expect((await ing.ingest('payments.checkout', JSON.stringify(ev))).status).toBe('ingested');
    return { row: await new ScoreStore({ getDb: () => db }).get(ev.checkoutId), admit };
  };
  it('ok, unavailable and absent', async () => {
    const ok = { score: vi.fn(async ({ signal }) => ({ version: 'pay-risk-v1', value: 12, band: 'low', status: 'ok', reason: null, ms: 0.5, _seen: Object.keys(signal).length })) };
    const a = await ingest(ok);
    expect(a.row.model).toMatchObject({ version: 'pay-risk-v1', value: 12, status: 'ok' });
    expect(a.row).toHaveProperty('value');
    expect(a.row).toHaveProperty('computedMs');
    expect(ok.score.mock.calls[0][0].checkoutId).toMatch(/^CHK-/);
    expect(a.admit.mock.calls[0][0].model).toMatchObject({ value: 12 });
    const down = { score: vi.fn(async () => ({ version: 'pay-risk-v1', value: null, band: null, status: 'unavailable', reason: 'timeout', ms: 30 })) };
    expect((await ingest(down)).row.model).toMatchObject({ status: 'unavailable', reason: 'timeout' });
    const none = await ingest(null);
    expect(none.row).not.toHaveProperty('model');
    expect(none.admit.mock.calls[0][0].model ?? null).toBeNull();
  });
});

describe('boot (fail-open, codes only)', () => {
  beforeEach(() => setPaymentsRuntime(null));
  const okDb = () => ({ count: vi.fn(async () => 0) });
  const opts = (env, loadModel) => ({ env: { PAYMENTS_HASH_KEY: TEST_KEY, PAYMENTS_PREVENTION: 'false', PAYMENTS_DISPUTES: 'false', PAYMENTS_CAMPAIGNS: 'false', ...env }, getDb: okDb, getStreaming: vi.fn(async () => ({ createConsumerGroup: vi.fn() })), getStreamingBackendType: () => 'kafka', createIngestion: vi.fn(() => ({ start: vi.fn(async () => {}), stop: vi.fn(async () => {}), status: () => ({ keyId: 'abcd1234' }) })), loadModel, log: vi.fn() });
  it.each([
    [{ PAYMENTS_MODEL: 'false', TRITON_URL: 'http://localhost:8010' }, null, 'disabled_by_env'],
    [{}, null, 'triton_url_missing'],
    [{ TRITON_URL: 'http://localhost:8010' }, async () => ({ loadModelMeta: () => { throw Object.assign(new Error('x'), { code: 'model_meta_missing' }); } }), 'model_meta_missing'],
    [{ TRITON_URL: 'http://localhost:8010' }, async () => ({ loadModelMeta: () => ({}), verifyModelFile: () => { throw Object.assign(new Error('x'), { code: 'model_sha_mismatch' }); } }), 'model_sha_mismatch']
  ])('model OFF with a code: %#', async (env, loadModel, reason) => {
    const o = opts(env, loadModel ?? (async () => { throw new Error('should not load'); }));
    const rt = await startPaymentsServices(o);
    expect(rt.modelStatus).toEqual({ enabled: false, reason });
    expect(rt.ingestionStatus.enabled).toBe(true);
    expect(o.createIngestion.mock.calls[0][0]).not.toHaveProperty('model');
    expect(o.log).toHaveBeenCalledWith(`[payments] model OFF: ${reason}`);
  });
  it('model on: the scorer reaches the ingestion factory', async () => {
    const scorer = { status: () => ({}), backend: { ready: async () => true } };
    const o = opts({ TRITON_URL: 'http://localhost:8010' }, async () => ({ loadModelMeta: () => ({ modelName: 'pay-risk-v1' }), verifyModelFile: () => 'sha', createTritonModelScorer: () => scorer }));
    const rt = await startPaymentsServices(o);
    expect(rt.modelStatus).toEqual({ enabled: true, reason: null });
    expect(o.createIngestion.mock.calls[0][0].model).toBe(scorer);
  });
});

describe('routes', () => {
  // no supertest in the repo: listen on an ephemeral port and use fetch (api.test.js:36-41 pattern)
  const serve = async (rt) => {
    const a = express();
    a.use('/api/payments/risk', createPaymentsRiskRouter({ getDb: () => fakeQueryDb(), getRuntime: () => rt, adminRead: (req, res, next) => (req.get('X-Safety-Admin-Token') === 'ok' ? next() : res.status(401).json({ success: false })) }));
    const srv = await new Promise(r => { const s2 = a.listen(0, () => r(s2)); });
    const base = `http://127.0.0.1:${srv.address().port}/api/payments/risk`;
    const get = (path, token) => fetch(`${base}${path}`, { headers: token ? { 'X-Safety-Admin-Token': token } : {} }).then(async r => ({ status: r.status, body: await r.json() }));
    return { get, close: () => new Promise(r => srv.close(r)) };
  };
  it('/status.model is whitelisted; /model/drift is admin-only and 503 when the model is off', async () => {
    const rt = { modelStatus: { enabled: true, reason: null }, model: { status: () => ({ version: 'pay-risk-v1', backend: 'triton', scored: 3, unavailable: 1, lastFailureCode: 'timeout', latencyMs: { p50: 1, p95: 2, samples: 4 }, windowSamples: 3, breaker: 'CLOSED', secret: 'BYR-X' }), drift: () => ({ modelVersion: 'pay-risk-v1', samples: 3, status: 'insufficient', features: [], score: null }) } };
    const on = await serve(rt);
    try {
      const s = await on.get('/status');
      expect(s.body.data.model).toMatchObject({ enabled: true, version: 'pay-risk-v1', scored: 3, breaker: 'CLOSED' });
      expect(JSON.stringify(s.body)).not.toMatch(/BYR-/);
      expect((await on.get('/model/drift')).status).toBe(401);
      expect((await on.get('/model/drift', 'ok')).body.data.status).toBe('insufficient');
    } finally { await on.close(); }
    const offSrv = await serve({ modelStatus: { enabled: false, reason: 'triton_url_missing' }, model: null });
    try {
      const off = await offSrv.get('/model/drift', 'ok');
      expect(off.status).toBe(503);
      expect(off.body).toEqual({ success: false, error: 'model_off', reason: 'triton_url_missing' });
    } finally { await offSrv.close(); }
  });
});
```

(`checkoutEvent(over)` and `TEST_KEY` are exported by `backend/services/payments/__tests__/helpers/events.js:4,8`. The repository has no `supertest`: routes are tested by listening on port 0 and calling `fetch`, as `api.test.js:36-41` does.)

- [ ] **Step 2: Run them to verify they fail**

Run: `npx vitest run backend/agents/core/payment-risk/__tests__/band-raise.test.js backend/services/payments/__tests__/model-wiring.test.js`
Expected: FAIL (`band-raise.js` missing; `PAYMENTS_MODEL_POLICY_ID` undefined).

- [ ] **Step 3: Core blend** — `backend/agents/core/payment-risk/band-raise.js`:

```js
// backend/agents/core/payment-risk/band-raise.js
/** Raise-only band adjustments (plan P4 rulings 8, 15). Pure, domain-neutral. The model blend raises at most to MODEL_MAX_BAND
 *  ('high': the deterministic score alone owns 'critical') and only in an enforcing mode; otherwise it reports a would-raise
 *  code. Nothing here ever lowers a band. (Task 9 adds the campaign boost, capped at grey.) */
import { BANDS, BAND_RANK, maxBand } from './bands.js';

export const MODEL_MAX_BAND = 'high';
export const BLENDING_MODES = Object.freeze(['flag', 'escalate', 'block']);
export const minBand = (a, b) => (BAND_RANK[a] <= BAND_RANK[b] ? a : b);

export function applyModel({ band, reasons = [] }, { model, mode }) {
  const base = { band, reasons: [...reasons], wouldRaise: false, raised: false };
  if (!model || model.status !== 'ok' || !BANDS.includes(model.band) || !BANDS.includes(band)) return base;
  const target = minBand(model.band, MODEL_MAX_BAND);
  if (BAND_RANK[target] <= BAND_RANK[band]) return base;
  if (BLENDING_MODES.includes(mode)) return { band: maxBand(band, target), reasons: [...base.reasons, 'model_raise'], wouldRaise: true, raised: true };
  return { band, reasons: [...base.reasons, 'model_would_raise'], wouldRaise: true, raised: false };
}
```

- [ ] **Step 4: The pack** — in `backend/services/payments/policies/payments-pack.js` keep lines 12-43 as they are, add after `:43` and replace `:45`:

```js
/** Plan P4 (R1, ruling 8): the scoring-layer policy. Its mode decides whether the pay-risk-v1 score blends into the effective
 *  band (raise-only, at most high) above shadow; in shadow the model score is recorded only. It produces no action records,
 *  so it collects no labels; any promotion is by override with a reason (ATO-4 B-S1 precedent). Not in PAYMENTS_POLICIES /
 *  POLICY_BY_ACTION: those are the four checkout-friction ACTION policies the executor and the actions config map. */
export const PAYMENTS_MODEL_POLICY_ID = 'TS-PAY-MODEL';
export const PAYMENTS_MODEL_POLICY = Object.freeze({
  ...base, policyId: PAYMENTS_MODEL_POLICY_ID, name: 'Payments model score blend (pay-risk-v1)', action: 'model_blend', automaticAtBlock: false, scope: scope(),
  description: 'Blend the trained pay-risk-v1 score into the effective checkout band, raise-only and at most to high. In shadow the model score is recorded beside the deterministic score and never changes a decision.',
  constitution: 'Scoring-layer policy (not a content policy and not an action). In shadow, draft or retired the model score is recorded on the score row and on action records only. At flag, escalate or block the effective band becomes the higher of the deterministic effective band and the model band capped at high (the model never produces critical and never lowers a band; at flag this blends, unlike the usual record-and-alert meaning of flag). Triton unavailable or a missing model: the deterministic score decides (fail-open). It collects no labels; any promotion is by override with a reason.'
});

export const PAYMENTS_PACK = Object.freeze({ name: 'payments', policies: Object.freeze([...PAYMENTS_POLICIES, PAYMENTS_MODEL_POLICY]), detectors: {} });
```

Update the module header comment (one sentence: P4 adds TS-PAY-MODEL, total 35).

- [ ] **Step 5: The executor** — `backend/services/payments/executor.js`:
  - imports: `import { POLICY_BY_ACTION, PAYMENTS_POLICY_IDS as P, PAYMENTS_MODEL_POLICY_ID } from './policies/payments-pack.js';` and `import { applyModel } from '../../agents/core/payment-risk/band-raise.js';`
  - add `const SNAPSHOT_IDS = Object.freeze([...Object.values(POLICY_BY_ACTION), PAYMENTS_MODEL_POLICY_ID]);` and make it the `_snapshot` default (`:97`).
  - `_decide` (`:132-151`) becomes:

```js
  async _decide(args, ctx) {
    try {
      const { checkout, score, band: given, basis = 'deterministic', raw = null, model = null, campaign = null } = args || {};
      ctx.checkoutId = checkout?.checkoutId ?? null;
      if (!checkout || typeof checkout.checkoutId !== 'string' || !checkout.checkoutId) throw invalid('checkout_invalid');
      const modes = this._snapshot();   // ONE registry + kill-switch reading for the four actions AND TS-PAY-MODEL (P2 review I1)
      const scope = { runId: checkout.runId ?? null, simulated: checkout.simulated === true };
      let eff = { band: given, reasons: [] };
      let modelInfo = null;
      if (basis === 'deterministic' && model) {
        const m = modes[PAYMENTS_MODEL_POLICY_ID];
        const r = applyModel(eff, { model, mode: m.mode });
        eff = { band: r.band, reasons: r.reasons };
        modelInfo = { version: model.version ?? null, value: Number.isFinite(model.value) ? model.value : null, band: model.band ?? null, status: model.status ?? null, reason: model.reason ?? null, mode: m.mode, fallback: m.fallback ?? null, wouldRaise: r.wouldRaise, raised: r.raised };
      }
      const extra = { model: modelInfo, campaign: basis === 'deterministic' && campaign?.hits?.length ? { version: campaign.version ?? null, hits: [...campaign.hits] } : null };
      const picked = selectActions({ band: eff.band, amount: checkout.amount, raw }, this.config).map(p => ({ ...p, reasonCodes: [...p.reasonCodes, ...eff.reasons], holds: [...p.holds] }));
      if (basis === 'deterministic') await this._matchHolds(checkout, picked, modes, scope);
      const out = [];
      for (const item of picked) {
        const rec = await this._one(checkout, score, eff.band, basis, item, modes, scope, ctx, extra);
        if (rec) out.push(rec);
      }
      return out;
    } catch (err) {
      if (!ctx.aborted) this._fail(ctx.checkoutId, err);
      return [];
    }
  }
```

  - `_one(checkout, score, band, basis, item, modes, scope, ctx, extra = {})`: after building `record` (`:184-193`) add `if (extra.model) record.model = extra.model; if (extra.campaign) record.campaign = extra.campaign;` (keys absent otherwise, so every P2 record shape is unchanged). `record.band` is the effective band, `deterministicBand` stays `score.band`.

- [ ] **Step 6: Prevention passes the model through** — `prevention.js:141-145`:

```js
  admitCheckout({ checkout, score, raw = null, model = null, campaign = null }) {
    this.stats.checkouts++;
    const c = { ...checkout, ts: canonicalInstant(checkout?.ts) };
    const s = this._enqueue((hooks) => this.executor.decide({ checkout: c, score, band: score?.band, basis: 'deterministic', raw, model, campaign }, hooks), []);
```

The reviewer condition (`:167`, deterministic `score.band === 'grey'`) is unchanged: a model raise never routes a checkout to the paid reviewer.

- [ ] **Step 7: Ingestion model step** — `ingestion.js`:
  - constructor (`:54`): add `model = null` to the options and to `Object.assign`.
  - `_checkoutOnce` (`:123-125, :134`):

```js
    const { raw, signal, ...score } = await this.scorer.score(e, this.history, { ip: transient.ip });
    if (score.inputsUnavailable?.includes('ato_linkage')) this.stats.linkageUnavailable++;
    // Plan P4 ruling 9: the model step never throws (fail-open) and is bounded by the scorer's own timeout; the deterministic
    // fields are stored unchanged, the model result is one sibling key.
    const model = this.model ? await this.model.score({ signal, checkoutId: e.checkoutId }) : null;
    await this.stores.scores.put({ checkoutId: e.checkoutId, ts: e.ts, runId: e.runId, simulated: true, merchantId: e.merchantId, ...score, ...(model ? { model } : {}) });
    …
    await this._prevent((p) => p.admitCheckout({ checkout: row, score, raw, model }), e.eventId);
```

  - `createPaymentsIngestion` (`:244-254`): accept `model = null` and pass `...(model ? { model } : {})` to the constructor.

- [ ] **Step 8: Boot** — `boot.js`:
  - `start(...)` options gain `loadModel = async () => ({ ...(await import('./model/model-meta.js')), ...(await import('./model/model-scorer.js')) })`; the initial runtime gains `model: null, modelStatus: { enabled: false, reason: 'not_started' }`.
  - inside the Kafka branch, before `create({...})` (`:57-58`): `const model = await prepareModel(runtime, { env, loadModel, log });` and the factory call becomes `create({ getDb, secret: key.secret, riskEventsEnabled: …, ...(model ? { model } : {}) })`.
  - after the ingestion block, before `finishPrevention` (`:82`): `if (!runtime.ingestion) { runtime.model = null; if (runtime.modelStatus.enabled || runtime.modelStatus.reason === 'not_started') runtime.modelStatus = { enabled: false, reason: 'ingestion_off' }; }`
  - add:

```js
/** Plan P4 rulings 2, 9: the pay-risk-v1 scorer over Triton, or OFF with a code (never stops ingestion or the gateway). Node
 *  serves only the PLACED model (model-repository/pay-risk-v1); its ONNX hash must match the meta. Readiness is probed in the
 *  background (an unready model fails open per call). */
async function prepareModel(runtime, { env, loadModel, log }) {
  const off = (reason) => { runtime.model = null; runtime.modelStatus = { enabled: false, reason }; log(`[payments] model OFF: ${reason}`); return null; };
  if (String(env.PAYMENTS_MODEL ?? 'true').toLowerCase() === 'false') return off('disabled_by_env');
  if (!String(env.TRITON_URL ?? '').trim()) return off('triton_url_missing');
  let mod;
  try { mod = await loadModel(); } catch (err) { return off(`config_invalid:${errorCode(err)}`); }
  let scorer;
  try {
    const meta = mod.loadModelMeta();
    mod.verifyModelFile(meta);
    scorer = mod.createTritonModelScorer({ env, meta });
  } catch (err) { return off(errorCode(err)); }
  runtime.model = scorer;
  runtime.modelStatus = { enabled: true, reason: null };
  Promise.resolve().then(() => scorer.backend?.ready?.()).then((ok) => log(`[payments] model on (pay-risk-v1 via triton; shadow unless TS-PAY-MODEL is promoted; ready: ${ok ? 'yes' : 'no'})`), () => log('[payments] model on (pay-risk-v1 via triton; ready: no)'));
  return scorer;
}
```

- [ ] **Step 9: Status and drift** — `status-view.js` append:

```js
/** Plan P4 ruling 9: the model component (codes, counts, latency; never a vector or an id). */
export const MODEL_STATUS_KEYS = Object.freeze({
  enabled: 'bool', reason: 'code', statusError: 'code', version: 'code', backend: 'code', scored: 'count', unavailable: 'count',
  lastFailureCode: 'code', latencyMs: 'latency', windowSamples: 'count', breaker: 'code'
});
```

`api.js`: import `MODEL_STATUS_KEYS`; in `/status` (`:95-101`) add `model: componentStatus(rt?.modelStatus, rt?.model, MODEL_STATUS_KEYS)`; before `return router;` (`:168`):

```js
  // Plan P4 ruling 10: PSI per feature and for the score over the in-memory window (admin read; no id, no vector).
  router.get('/model/drift', adminRead, (_req, res) => {
    const rt = getRuntime?.() || null;
    if (!rt?.model) return res.status(503).json({ success: false, error: 'model_off', reason: safeCode({ code: rt?.modelStatus?.reason ?? 'not_started' }) });
    try { res.json({ success: true, data: rt.model.drift() }); } catch (err) { res.status(500).json({ success: false, error: `payments_api_error:${safeCode(err)}` }); }
  });
```

(`safeCode(err)` is the existing code sanitiser, `api.js:39`; it reads `err.code`.)

- [ ] **Step 10: Pack tests, label wall, env example**
  - `payments-pack.test.js`: keep every assertion on `PAYMENTS_POLICIES` / `POLICY_BY_ACTION` (four); change the merge assertion to `30 + 5 = 35` over `PAYMENTS_PACK.policies`; registration on an empty registry → `registered: 5, total: 35` and the log `'[payments] PAYMENTS_PACK: 5 policies (5 new, shadow), registry now 35'`; add a case: a registry holding the 30 + the four TS-PAY rows (one promoted to `flag`) → `registered: 1, total: 35`, log `'… 5 policies (1 new, shadow), registry now 35'`, the four existing TS-PAY rows (mode, version, `versions`, `packVersion`, `layers`) deep-equal before/after, `TS-PAY-MODEL` row `shadow` v1, and exactly one `policy.registered` audit call (for TS-PAY-MODEL).
  - `label-wall.test.js:12`: add `'model/model-meta.js', 'model/model-scorer.js', 'model/card.js'` to the services list and `'model-vector.js', 'band-raise.js', 'campaign-ids.js'` to the core list.
  - `.env.example` (payments block): `# Payments P4: pay-risk-v1 model step (default on; false -> OFF). Needs TRITON_URL and the model placed in backend/ml-training/model-repository/pay-risk-v1.` `PAYMENTS_MODEL=true`, `# Per-call model timeout in ms (5-200).` `PAYMENTS_MODEL_TIMEOUT_MS=25`, `# Payments P4 campaign detection (Redis counters, Neo4j graph, boost; default on).` `PAYMENTS_CAMPAIGNS=true`.

- [ ] **Step 11: Run the tests**

Run: `npx vitest run backend/agents/core/payment-risk/__tests__/band-raise.test.js backend/services/payments/__tests__/model-wiring.test.js backend/services/payments/__tests__/payments-pack.test.js backend/services/payments/__tests__/executor.test.js backend/services/payments/__tests__/prevention.test.js backend/services/payments/__tests__/ingestion.test.js backend/services/payments/__tests__/boot.test.js backend/services/payments/__tests__/label-wall.test.js backend/services/payments/__tests__/api.test.js backend/evaluation/payments/__tests__/prevention-eval.test.js`
Expected: PASS (existing P2 executor / prevention / boot / API tests pass unchanged: records gain keys only when a model or campaign is passed; the ingestion factory receives `model` only when on). Then the full Node unit command; `npm run payments:evaluate-prevention -- --posture enforced` (calibration seeds, free) prints exactly the committed P2 numbers (the model is not registered in the private registry: shadow fallback).

- [ ] **Step 12: Commit**

```bash
git add backend/agents/core/payment-risk/band-raise.js backend/agents/core/payment-risk/__tests__/band-raise.test.js backend/services/payments/policies/payments-pack.js backend/services/payments/ingestion.js backend/services/payments/prevention.js backend/services/payments/executor.js backend/services/payments/boot.js backend/services/payments/api.js backend/services/payments/status-view.js backend/services/payments/__tests__/model-wiring.test.js backend/services/payments/__tests__/payments-pack.test.js backend/services/payments/__tests__/label-wall.test.js .env.example
git commit -m "feat(payments): TS-PAY-MODEL (shadow), raise-only model blend in the executor snapshot, stored model score, model boot, status and drift route

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 7: Keyed infrastructure keys, real-time velocity counters (Redis, failure-soft), the campaign config and the ingestion hook

**Implementer:** opus.

**Files:**
- Modify: `backend/agents/core/payment-risk/hashing.js` (`createKeyedHasher` `:25-39`: add `infraKey`)
- Create: `backend/agents/core/payment-risk/velocity-counters.js`, `backend/agents/core/payment-risk/__tests__/velocity-counters.test.js`
- Create: `backend/services/payments/config/pay-campaign-v1.json`, `backend/services/payments/campaigns/config.js`, `backend/services/payments/campaigns/keys.js`, `backend/services/payments/campaigns/counters.js`, `backend/services/payments/campaigns/hook.js`
- Modify: `backend/services/payments/ingestion.js` (constructor, `_checkoutOnce`, factory), `backend/services/payments/boot.js` (`prepareIntelligence`), `backend/services/payments/status-view.js`, `backend/services/payments/api.js` (`/status.campaigns`)
- Test: `backend/services/payments/__tests__/campaign-counters.test.js` (create); modify `label-wall.test.js:12-14`

**Interfaces:**
- Consumes: `INFRA_PREFIXES`, `INFRA_KEY_RE` (Task 1), `PARAMS.smallAmount` (`features.js:13`); ATO `RedisCounterStore({ getRedis, isAvailable, prefix })` (`services/ato/campaigns/redis-counter-store.js:8-31`: `addAndCount(key, member, tsMs, { windowMs, ttlSec, cap }) → count`, `count(key, sinceMs) → count`, codes `redis_unavailable` / `redis_error`); `MemoryCounterStore` (`evaluation/shared/memory-counter-store.js`) in tests; `getRedisClient` / `isRedisAvailable` (`shared/common/redis-client.js:17,75`).
- Produces:
  - `createKeyedHasher(secret).infraKey(kind, value) → 'pi<k>_' + 24 letters | null` (throws `infra_kind_unknown`).
  - Core `VelocityCounters({ store, config })` with `observe({ ts, keys, small }) → { hits: string[], counts: {}, status: 'ok'|'unavailable', reason }` and `status()`; `COUNTER_PREFIX = 'pay:infra:v1'` is in the services wiring, not the core.
  - `campaigns/config.js`: `CAMPAIGN_CONFIG` (validated `pay-campaign-v1.json`), `validateCampaignConfig(cfg)`.
  - `campaigns/keys.js`: `infraKeysOf(hasher, source) → { account, card, device, ip, bin, shipping }`, `eventKeySource(e)`, `storedKeySource(row)`.
  - `campaigns/counters.js`: `COUNTER_PREFIX`, `createRedisCounterStore({ getRedis, isAvailable })`, `createVelocityCounters({ store, config })`.
  - `campaigns/hook.js`: `IntelligenceHook({ hasher, counters = null, campaigns = null, config })` with `observe(event) → { version, hits: string[] (codes `counter:<seed>` / `graph:<kind>`), counterStatus, reason }` (never throws) and `status()`; `setCampaigns(campaigns)` (Task 8).
  - `PaymentsIngestion({ …, intelligence = null })`; `admitCheckout` receives `campaign` (the hook result); records carry `campaign: { version, hits }` (Task 6 executor seam) — no band change until Task 9.
  - Runtime `runtime.intelligence`, `runtime.campaignsStatus`; `CAMPAIGNS_STATUS_KEYS`; open `/status.campaigns`.

- [ ] **Step 1: Write the failing tests**

`backend/agents/core/payment-risk/__tests__/velocity-counters.test.js`:

```js
import { describe, it, expect } from 'vitest';
import { VelocityCounters } from '../velocity-counters.js';
import { MemoryCounterStore } from '../../../../evaluation/shared/memory-counter-store.js';

const cfg = {
  counters: { cap: 500, ttlSlackMinutes: 60, timeoutMs: 50, maxInFlight: 2 },
  seeds: {
    device_cards: { key: 'device', member: 'card', windowMinutes: 1440, minDistinct: 5 },
    bin_small_cards: { key: 'bin', member: 'card', windowMinutes: 15, minDistinct: 3, smallAmountOnly: true }
  }
};
const k = (p, i) => `${p}_${'abcdefghijklmnop'[i % 16].repeat(24)}`;
const at = (min) => new Date(Date.parse('2026-12-10T12:00:00.000Z') + min * 60000).toISOString();

describe('VelocityCounters (plan P4 ruling 12)', () => {
  it('a device is hot at its 5th distinct card inside 24 h, not before; repeats do not count', async () => {
    const c = new VelocityCounters({ store: new MemoryCounterStore(), config: cfg });
    for (let i = 0; i < 4; i++) expect((await c.observe({ ts: at(i), keys: { device: k('pid', 0), card: k('pic', i) }, small: false })).hits).toEqual([]);
    expect((await c.observe({ ts: at(5), keys: { device: k('pid', 0), card: k('pic', 1) }, small: false })).hits).toEqual([]);
    expect((await c.observe({ ts: at(6), keys: { device: k('pid', 0), card: k('pic', 4) }, small: false })).hits).toEqual(['device_cards']);
    expect((await c.observe({ ts: at(6 + 1441), keys: { device: k('pid', 0), card: k('pic', 5) }, small: false })).hits).toEqual([]);
  });
  it('small-amount seeds only add small checkouts (others are counted, never added)', async () => {
    const c = new VelocityCounters({ store: new MemoryCounterStore(), config: cfg });
    await c.observe({ ts: at(0), keys: { bin: k('pib', 0), card: k('pic', 0) }, small: true });
    await c.observe({ ts: at(1), keys: { bin: k('pib', 0), card: k('pic', 1) }, small: false });
    await c.observe({ ts: at(2), keys: { bin: k('pib', 0), card: k('pic', 2) }, small: true });
    expect((await c.observe({ ts: at(3), keys: { bin: k('pib', 0), card: k('pic', 3) }, small: true })).hits).toEqual(['bin_small_cards']);
  });
  it('failure-soft: a slow store times out, an overloaded one answers at once, a throwing one gives a code', async () => {
    const slow = { addAndCount: () => new Promise(r => setTimeout(() => r(9), 500)), count: () => new Promise(r => setTimeout(() => r(9), 500)) };
    const c = new VelocityCounters({ store: slow, config: cfg });
    expect(await c.observe({ ts: at(0), keys: { device: k('pid', 0), card: k('pic', 0) } })).toMatchObject({ status: 'unavailable', reason: 'timeout', hits: [] });
    await c.observe({ ts: at(0), keys: { device: k('pid', 0), card: k('pic', 1) } });
    expect(await c.observe({ ts: at(0), keys: { device: k('pid', 0), card: k('pic', 2) } })).toMatchObject({ reason: 'overloaded' });
    const bad = new VelocityCounters({ store: { addAndCount: async () => { throw Object.assign(new Error('10.0.0.1'), { code: 'redis_error' }); }, count: async () => 0 }, config: cfg });
    const r = await bad.observe({ ts: at(0), keys: { device: k('pid', 0), card: k('pic', 0) } });
    expect(r).toMatchObject({ status: 'unavailable', reason: 'redis_error' });
    expect(JSON.stringify(r)).not.toMatch(/10\.0\.0\.1/);
  });
});
```

`backend/services/payments/__tests__/campaign-counters.test.js`:

```js
import { describe, it, expect, vi } from 'vitest';
import { createKeyedHasher, INFRA_KEY_RE, KEYED_HASH_RE } from '../../../agents/core/payment-risk/hashing.js';
import { CAMPAIGN_CONFIG, validateCampaignConfig } from '../campaigns/config.js';
import { infraKeysOf, eventKeySource, storedKeySource } from '../campaigns/keys.js';
import { createRedisCounterStore, createVelocityCounters, COUNTER_PREFIX } from '../campaigns/counters.js';
import { IntelligenceHook } from '../campaigns/hook.js';
import { MemoryCounterStore } from '../../../evaluation/shared/memory-counter-store.js';
import { TEST_KEY } from './helpers/events.js';

const hasher = createKeyedHasher(TEST_KEY);
const stored = { buyerId: 'BYR-ABCDEFGHIJ', cardFingerprint: 'cfp_' + 'c'.repeat(32), deviceKey: 'dvk_' + 'd'.repeat(32), ipKey: 'ipk_' + 'i'.repeat(32), bin: '990001', shippingHash: 'adr_' + 's'.repeat(32) };

describe('infrastructure keys (ruling 11)', () => {
  it('one prefix per kind, digit-free, keyed, never a stored hash, null for empty', () => {
    const keys = infraKeysOf(hasher, storedKeySource(stored));
    expect(Object.keys(keys)).toEqual(['account', 'card', 'device', 'ip', 'bin', 'shipping']);
    for (const v of Object.values(keys)) { expect(v).toMatch(INFRA_KEY_RE); expect(v).not.toMatch(KEYED_HASH_RE); expect(v).not.toMatch(/\d/); }
    expect(keys.bin).not.toContain('990001');
    expect(infraKeysOf(createKeyedHasher('ab'.repeat(32)), storedKeySource(stored)).device).not.toBe(keys.device);
    expect(hasher.infraKey('device', '')).toBeNull();
    expect(() => hasher.infraKey('email', 'x')).toThrow(/infra_kind_unknown/);
    const e = { accountId: stored.buyerId, card: { fingerprint: stored.cardFingerprint, bin: stored.bin }, deviceKey: stored.deviceKey, ipKey: stored.ipKey, shipping: { hash: stored.shippingHash } };
    expect(infraKeysOf(hasher, eventKeySource(e))).toEqual(keys);     // the live event and the stored row give the same keys
  });
});

describe('config', () => {
  it('validates; boost capped at grey; seeds well-formed', () => {
    expect(CAMPAIGN_CONFIG.version).toBe('pay-campaign-v1');
    expect(CAMPAIGN_CONFIG.boost.capBand).toBe('grey');
    expect(() => validateCampaignConfig({ ...CAMPAIGN_CONFIG, boost: { ...CAMPAIGN_CONFIG.boost, capBand: 'high' } })).toThrow(/campaign_config/);
    expect(() => validateCampaignConfig({ ...CAMPAIGN_CONFIG, seeds: { x: { key: 'email', member: 'card', windowMinutes: 5, minDistinct: 2 } } })).toThrow(/campaign_config/);
  });
});

describe('the Redis store holds keyed values only, under the payments prefix', () => {
  it('pipeline keys and members', async () => {
    const seen = [];
    const pipe = { zadd: (...a) => (seen.push(['zadd', ...a]), pipe), zremrangebyrank: () => pipe, expire: (...a) => (seen.push(['expire', ...a]), pipe), zcount: () => pipe, exec: async () => [[null, 1], [null, 0], [null, 1], [null, 1]] };
    const redis = { pipeline: () => pipe, zcount: async () => 0 };
    const counters = createVelocityCounters({ store: createRedisCounterStore({ getRedis: () => redis, isAvailable: () => true }), config: CAMPAIGN_CONFIG });
    const keys = infraKeysOf(hasher, storedKeySource(stored));
    await counters.observe({ ts: '2026-12-10T12:00:00.000Z', keys, small: true });
    const text = JSON.stringify(seen);
    expect(seen.some(([op, k]) => op === 'zadd' && k.startsWith(`${COUNTER_PREFIX}:device_cards:pid_`))).toBe(true);
    expect(text).not.toMatch(/BYR-|dvk_|cfp_|ipk_|adr_|990001/);
    expect(seen.filter(([op]) => op === 'expire').every(([, , ttl]) => ttl > 0)).toBe(true);
    expect(COUNTER_PREFIX).toBe('pay:infra:v1');
  });
  it('Redis not configured or down: unavailable with a code, never a throw', async () => {
    const counters = createVelocityCounters({ store: createRedisCounterStore({ getRedis: () => null, isAvailable: () => false }), config: CAMPAIGN_CONFIG });
    expect(await counters.observe({ ts: '2026-12-10T12:00:00.000Z', keys: infraKeysOf(hasher, storedKeySource(stored)) })).toMatchObject({ status: 'unavailable', reason: 'redis_unavailable' });
  });
});

describe('IntelligenceHook', () => {
  it('returns counter hits as codes and never throws', async () => {
    const hook = new IntelligenceHook({ hasher, counters: createVelocityCounters({ store: new MemoryCounterStore(), config: CAMPAIGN_CONFIG }), config: CAMPAIGN_CONFIG });
    let r;
    for (let i = 0; i < 6; i++) r = await hook.observe({ ts: `2026-12-10T12:0${i}:00.000Z`, amount: 2, accountId: 'BYR-ABCDEFGHIJ', card: { fingerprint: `cfp_${'abcdefghijklmnop'[i].repeat(32)}`, bin: '990001' }, deviceKey: stored.deviceKey, ipKey: stored.ipKey, shipping: { hash: null } });
    expect(r.hits).toContain('counter:device_cards');
    expect(r.version).toBe('pay-campaign-v1');
    const broken = new IntelligenceHook({ hasher, counters: { observe: async () => { throw new Error('boom'); }, status: () => ({}) }, config: CAMPAIGN_CONFIG });
    expect(await broken.observe({ ts: '2026-12-10T12:00:00.000Z', accountId: 'BYR-ABCDEFGHIJ', card: {}, shipping: {} })).toMatchObject({ hits: [], counterStatus: 'unavailable' });
    expect(await new IntelligenceHook({ hasher, config: CAMPAIGN_CONFIG }).observe({ ts: '2026-12-10T12:00:00.000Z', card: {}, shipping: {} })).toMatchObject({ hits: [], counterStatus: 'off' });
  });
});
```

Add to `model-wiring.test.js` (or a new `describe` in this file) an ingestion case: with `intelligence: { observe: vi.fn(async () => ({ version: 'pay-campaign-v1', hits: ['counter:device_cards'], counterStatus: 'ok', reason: null })) }`, the hook receives the enriched event (with `deviceKey`, `ipKey`; no raw IP), `admitCheckout` receives `campaign.hits`, and the executor (shadow registry) writes `record.campaign = { version: 'pay-campaign-v1', hits: ['counter:device_cards'] }` with an unchanged band.

- [ ] **Step 2: Run them to verify they fail**

Run: `npx vitest run backend/agents/core/payment-risk/__tests__/velocity-counters.test.js backend/services/payments/__tests__/campaign-counters.test.js`
Expected: FAIL (modules missing; `hasher.infraKey` not a function).

- [ ] **Step 3: `infraKey`** — in `hashing.js` `createKeyedHasher` (`:30-38`) add to the frozen object:

```js
    /** Plan P4 ruling 11: keyed infrastructure key from a STORED value (buyerId, cardFingerprint, deviceKey, ipKey, bin,
     *  shippingHash); its own HMAC namespace, so it never equals or reveals the stored hash. */
    infraKey(kind, value) {
      const prefix = INFRA_PREFIXES[kind];
      if (!prefix) throw Object.assign(new Error('infra_kind_unknown'), { code: 'infra_kind_unknown' });
      if (value === null || value === undefined || value === '') return null;
      return prefix + toLetters(createHmac('sha256', key).update(`pay-infra:v1:${kind}:${value}`).digest('hex').slice(0, 24));
    }
```

(Move the `INFRA_PREFIXES` block from Task 1 above `createKeyedHasher` so it is defined before use.)

- [ ] **Step 4: Core counters** — `backend/agents/core/payment-risk/velocity-counters.js`:

```js
// backend/agents/core/payment-risk/velocity-counters.js
/**
 * Real-time distinct-member counters over an injected store (plan P4 ruling 12; Redis in production, an in-memory double in
 * evaluation). Each seed counts the distinct members (keyed infrastructure keys) seen with one keyed value inside its window,
 * scored by event time; a value is hot when the count reaches minDistinct. A seed with smallAmountOnly adds only small
 * checkouts (others are counted, never added). Members and counter keys are keyed hashes only. Never throws: a failing or
 * slow store answers { hits: [], status: 'unavailable', reason } within timeoutMs; while maxInFlight store calls are still
 * pending a new observe answers 'overloaded' at once. Domain-neutral.
 */
const TIMEOUT = Symbol('timeout');

export class VelocityCounters {
  constructor({ store, config }) {
    this.store = store;
    this.config = config;
    this.timeoutMs = config.counters.timeoutMs;
    this.maxInFlight = config.counters.maxInFlight;
    this.inFlight = 0;
    this.stats = { countersObserved: 0, countersUnavailable: 0, countersTimeouts: 0, countersOverloaded: 0, countersLastFailureCode: null, hotHits: {} };
  }

  async _observe({ ts, keys, small }) {
    const tsMs = Date.parse(ts);
    const counts = {};
    await Promise.all(Object.entries(this.config.seeds).map(async ([seed, s]) => {
      const value = keys?.[s.key];
      if (!value) return;
      const windowMs = s.windowMinutes * 60000;
      const counterKey = `${seed}:${value}`;
      const member = keys?.[s.member];
      counts[seed] = member && (!s.smallAmountOnly || small === true)
        ? await this.store.addAndCount(counterKey, member, tsMs, { windowMs, ttlSec: (s.windowMinutes + this.config.counters.ttlSlackMinutes) * 60, cap: this.config.counters.cap })
        : await this.store.count(counterKey, tsMs - windowMs);
    }));
    const hits = Object.entries(this.config.seeds).filter(([seed, s]) => (counts[seed] ?? 0) >= s.minDistinct).map(([seed]) => seed).sort();
    for (const h of hits) this.stats.hotHits[h] = (this.stats.hotHits[h] || 0) + 1;
    return { hits, counts, status: 'ok', reason: null };
  }

  async observe(input) {
    this.stats.countersObserved++;
    if (this.inFlight >= this.maxInFlight) { this.stats.countersOverloaded++; return this._unavailable('overloaded'); }
    let timer;
    try {
      const late = new Promise((resolve) => { timer = setTimeout(() => resolve(TIMEOUT), this.timeoutMs); timer.unref?.(); });
      this.inFlight++;
      const work = Promise.resolve().then(() => this._observe(input)).finally(() => { this.inFlight--; });
      work.catch(() => {});
      const r = await Promise.race([work, late]);
      if (r === TIMEOUT) { this.stats.countersTimeouts++; return this._unavailable('timeout'); }
      return r;
    } catch (err) {
      return this._unavailable(String(err?.code || 'store_error').replace(/[^a-z0-9_]/gi, '_').slice(0, 40));
    } finally {
      clearTimeout(timer);
    }
  }

  _unavailable(reason) {
    this.stats.countersUnavailable++;
    this.stats.countersLastFailureCode = reason;
    return { hits: [], counts: {}, status: 'unavailable', reason };
  }

  status() { return { ...this.stats, countersInFlight: this.inFlight, hotHits: { ...this.stats.hotHits } }; }
}
```

- [ ] **Step 5: Config** — `backend/services/payments/config/pay-campaign-v1.json`:

```json
{
  "version": "pay-campaign-v1",
  "note": "A-priori thresholds (plan P4 rulings 12-13, 15). At most one adjustment round on calibration seeds 1101-1106 (ruling 16); held-out seeds never tune them.",
  "counters": { "cap": 500, "ttlSlackMinutes": 60, "timeoutMs": 50, "maxInFlight": 256 },
  "seeds": {
    "device_cards": { "key": "device", "member": "card", "windowMinutes": 1440, "minDistinct": 5 },
    "ip_cards": { "key": "ip", "member": "card", "windowMinutes": 60, "minDistinct": 6 },
    "bin_small_cards": { "key": "bin", "member": "card", "windowMinutes": 15, "minDistinct": 8, "smallAmountOnly": true },
    "card_accounts": { "key": "card", "member": "account", "windowMinutes": 10080, "minDistinct": 3 }
  },
  "graph": {
    "tickMs": 300000, "firstTickMs": 30000, "readDays": 30, "readLimit": 20000, "batch": 500, "txTimeoutMs": 10000,
    "maxShare": 50, "sharedLimit": 5000, "minMembers": 3, "maxMembers": 200, "activeHours": 24,
    "seeds": { "shipping": { "windowDays": 30, "minAccounts": 3 }, "device": { "windowDays": 7, "minAccounts": 3 }, "card": { "windowDays": 30, "minAccounts": 3 } },
    "reportOnly": ["ip"]
  },
  "boost": { "counterPoints": 15, "capBand": "grey", "graphMinBand": "grey" }
}
```

`backend/services/payments/campaigns/config.js`:

```js
// backend/services/payments/campaigns/config.js — the versioned campaign config (plan P4 rulings 12-15), validated at load; a
// bad file fails the dynamic import in boot (campaigns OFF config_invalid:<code>), never the gateway. Defined once (F5).
import { readFileSync } from 'fs';
import { INFRA_KINDS } from '../../../agents/core/payment-risk/hashing.js';

const bad = (why) => Object.assign(new Error(`campaign_config:${why}`), { code: `campaign_config:${why}` });
const posInt = (v) => Number.isInteger(v) && v > 0;

export function validateCampaignConfig(c) {
  if (c?.version !== 'pay-campaign-v1') throw bad('version');
  const k = c.counters || {};
  if (![k.cap, k.ttlSlackMinutes, k.timeoutMs, k.maxInFlight].every(posInt) || k.timeoutMs > 150) throw bad('counters');
  for (const [id, s] of Object.entries(c.seeds || {})) {
    if (!/^[a-z_]{1,32}$/.test(id) || !INFRA_KINDS.includes(s.key) || !INFRA_KINDS.includes(s.member) || s.key === s.member || !posInt(s.windowMinutes) || !posInt(s.minDistinct) || s.minDistinct < 2) throw bad(`seed_${id}`);
  }
  const g = c.graph || {};
  if (![g.tickMs, g.firstTickMs, g.readDays, g.readLimit, g.batch, g.txTimeoutMs, g.maxShare, g.sharedLimit, g.minMembers, g.maxMembers, g.activeHours].every(posInt) || g.minMembers < 2 || g.batch > 1000) throw bad('graph');
  for (const [kind, s] of Object.entries(g.seeds || {})) if (!INFRA_KINDS.includes(kind) || kind === 'account' || !posInt(s.windowDays) || !posInt(s.minAccounts) || s.minAccounts < 2) throw bad(`graph_seed_${kind}`);
  const b = c.boost || {};
  if (!posInt(b.counterPoints) || b.counterPoints > 30 || b.capBand !== 'grey' || b.graphMinBand !== 'grey') throw bad('boost');
  return c;
}

export const CAMPAIGN_CONFIG = Object.freeze(validateCampaignConfig(JSON.parse(readFileSync(new URL('../config/pay-campaign-v1.json', import.meta.url), 'utf8'))));
```

- [ ] **Step 6: Keys, counters wiring, hook**

`backend/services/payments/campaigns/keys.js`:

```js
// backend/services/payments/campaigns/keys.js — the ONE derivation of keyed infrastructure keys (plan P4 ruling 11; F5): from
// the live (enriched) event at ingestion and from a stored pay_checkouts row in the graph job, so both always agree.
export const eventKeySource = (e) => ({ accountId: e?.accountId, cardFingerprint: e?.card?.fingerprint, deviceKey: e?.deviceKey, ipKey: e?.ipKey, bin: e?.card?.bin, shippingHash: e?.shipping?.hash });
export const storedKeySource = (r) => ({ accountId: r?.buyerId, cardFingerprint: r?.cardFingerprint, deviceKey: r?.deviceKey, ipKey: r?.ipKey, bin: r?.bin, shippingHash: r?.shippingHash });
export function infraKeysOf(hasher, s) {
  return {
    account: hasher.infraKey('account', s.accountId ?? null), card: hasher.infraKey('card', s.cardFingerprint ?? null),
    device: hasher.infraKey('device', s.deviceKey ?? null), ip: hasher.infraKey('ip', s.ipKey ?? null),
    bin: hasher.infraKey('bin', s.bin ?? null), shipping: hasher.infraKey('shipping', s.shippingHash ?? null)
  };
}
```

`backend/services/payments/campaigns/counters.js`:

```js
// backend/services/payments/campaigns/counters.js — the payments wiring of the core VelocityCounters (plan P4 ruling 12): the
// domain-neutral ATO RedisCounterStore (imported, never modified) under the payments prefix. Keys: `pay:infra:v1:<seed>:<infra key>`.
import { RedisCounterStore } from '../../ato/campaigns/redis-counter-store.js';
import { VelocityCounters } from '../../../agents/core/payment-risk/velocity-counters.js';
import { CAMPAIGN_CONFIG } from './config.js';

export const COUNTER_PREFIX = 'pay:infra:v1';
export const createRedisCounterStore = ({ getRedis, isAvailable }) => new RedisCounterStore({ getRedis, isAvailable, prefix: COUNTER_PREFIX });
export const createVelocityCounters = ({ store, config = CAMPAIGN_CONFIG }) => new VelocityCounters({ store, config });
```

`backend/services/payments/campaigns/hook.js`:

```js
// backend/services/payments/campaigns/hook.js — what ingestion asks per checkout (plan P4 rulings 12, 15): the hot counter
// seeds and (Task 8) the ACTIVE campaigns the checkout's keyed values belong to, as codes ('counter:<seed>', 'graph:<kind>').
// Never throws and never waits longer than the counters' own timeout. No raw value or key leaves it.
import { PARAMS } from '../../../agents/core/payment-risk/features.js';
import { infraKeysOf, eventKeySource } from './keys.js';

const isSmall = (a) => Number.isFinite(a) && a <= PARAMS.smallAmount;

export class IntelligenceHook {
  constructor({ hasher, counters = null, campaigns = null, config }) {
    Object.assign(this, { hasher, counters, campaigns, config });
    this.stats = { observed: 0, failed: 0, counterHits: 0, graphHits: 0 };
  }
  setCampaigns(campaigns) { this.campaigns = campaigns ?? null; }

  async observe(event) {
    this.stats.observed++;
    let keys;
    try { keys = infraKeysOf(this.hasher, eventKeySource(event)); } catch { this.stats.failed++; return { version: this.config.version, hits: [], counterStatus: 'unavailable', reason: 'keys_failed' }; }
    let counter = { hits: [], status: 'off', reason: null };
    if (this.counters) {
      try { counter = await this.counters.observe({ ts: event.ts, keys, small: isSmall(event.amount) }); } catch (err) { counter = { hits: [], status: 'unavailable', reason: 'counters_failed' }; this.stats.failed++; }
    }
    let graph = [];
    try { graph = this.campaigns?.hitsFor?.(keys) ?? []; } catch { graph = []; }
    const hits = [...(counter.hits || []).map(h => `counter:${h}`), ...graph.map(k => `graph:${k}`)].sort();
    this.stats.counterHits += (counter.hits || []).length;
    this.stats.graphHits += graph.length;
    return { version: this.config.version, hits, counterStatus: counter.status, reason: counter.reason ?? null };
  }

  status() { return { ...this.stats, ...(this.counters?.status?.() || {}) }; }
}
```

- [ ] **Step 7: Ingestion, boot, status**
  - `ingestion.js`: constructor option `intelligence = null`; in `_checkoutOnce` replace the model line from Task 6 with one bounded, parallel step:

```js
    const [model, campaign] = await Promise.all([
      this.model ? this.model.score({ signal, checkoutId: e.checkoutId }) : null,
      this.intelligence ? this.intelligence.observe(e).catch(() => null) : null
    ]);
```

    and admit with `p.admitCheckout({ checkout: row, score, raw, model, campaign })`. The hook sees the enriched event `e` (keyed `deviceKey` / `ipKey`; the raw IP and fingerprint are never on `e`). `createPaymentsIngestion` accepts and passes `intelligence` like `model`.
  - `boot.js`: `start` options gain `loadIntelligence = async () => ({ ...(await import('./campaigns/config.js')), ...(await import('./campaigns/counters.js')), ...(await import('./campaigns/hook.js')), ...(await import('../../agents/core/payment-risk/hashing.js')) })`, `getRedis = null`, `redisAvailable = null` (defaults resolved lazily from `../../shared/common/redis-client.js` only when campaigns are on); initial runtime `intelligence: null, campaignsStatus: { enabled: false, reason: 'not_started', countersEnabled: false, countersReason: 'not_started' }`; next to `prepareModel` call `const intelligence = await prepareIntelligence(runtime, { env, secret: key.secret, loadIntelligence, getRedis, redisAvailable, log });` and pass `...(intelligence ? { intelligence } : {})` to `create(...)`:

```js
/** Plan P4 rulings 12-13: the ingestion hook (counters now; the graph service joins in Task 8). OFF with a code; never stops
 *  ingestion. Counters need CACHE_BACKEND=redis (getRedisClient returns null otherwise: redis_not_configured); a Redis outage
 *  later is per call (unavailable with a code). */
async function prepareIntelligence(runtime, { env, secret, loadIntelligence, getRedis, redisAvailable, log }) {
  const off = (reason) => { runtime.intelligence = null; runtime.campaignsStatus = { enabled: false, reason, countersEnabled: false, countersReason: reason }; log(`[payments] campaigns OFF: ${reason}`); return null; };
  if (String(env.PAYMENTS_CAMPAIGNS ?? 'true').toLowerCase() === 'false') return off('disabled_by_env');
  let mod;
  try { mod = await loadIntelligence(); } catch (err) { return off(`config_invalid:${errorCode(err)}`); }
  let redis = getRedis;
  let avail = redisAvailable;
  if (!redis) { const rc = await import('../../shared/common/redis-client.js'); redis = rc.getRedisClient; avail = rc.isRedisAvailable; }
  const client = (() => { try { return redis(); } catch { return null; } })();
  const counters = client ? mod.createVelocityCounters({ store: mod.createRedisCounterStore({ getRedis: redis, isAvailable: avail }), config: mod.CAMPAIGN_CONFIG }) : null;
  const hook = new mod.IntelligenceHook({ hasher: mod.createKeyedHasher(secret), counters, config: mod.CAMPAIGN_CONFIG });
  runtime.intelligence = hook;
  runtime.campaignsStatus = { enabled: true, reason: null, countersEnabled: Boolean(counters), countersReason: counters ? null : 'redis_not_configured' };
  log(`[payments] campaigns on (counters ${counters ? `redis ${mod.COUNTER_PREFIX}` : 'off: redis_not_configured'}; graph pending)`);
  return hook;
}
```

    and when ingestion ends up off, reset `runtime.intelligence = null` with reason `ingestion_off` (as for the model).
  - `status-view.js` append:

```js
/** Plan P4 rulings 12-13: campaign detection (counters now, graph from Task 8): counts and codes only (no key, no key id). */
export const CAMPAIGNS_STATUS_KEYS = Object.freeze({
  enabled: 'bool', reason: 'code', statusError: 'code', countersEnabled: 'bool', countersReason: 'code',
  observed: 'count', failed: 'count', counterHits: 'count', graphHits: 'count',
  countersObserved: 'count', countersUnavailable: 'count', countersTimeouts: 'count', countersOverloaded: 'count', countersLastFailureCode: 'code', countersInFlight: 'count', hotHits: 'counts'
});
```

  - `api.js` `/status`: `campaigns: componentStatus(rt?.campaignsStatus, rt?.intelligence, CAMPAIGNS_STATUS_KEYS)`.
  - `label-wall.test.js`: add `'campaigns/config.js', 'campaigns/keys.js', 'campaigns/counters.js', 'campaigns/hook.js', 'campaigns/store.js'` and core `'velocity-counters.js'`.

- [ ] **Step 8: Run the tests**

Run: `npx vitest run backend/agents/core/payment-risk backend/services/payments/__tests__/campaign-counters.test.js backend/services/payments/__tests__/model-wiring.test.js backend/services/payments/__tests__/ingestion.test.js backend/services/payments/__tests__/boot.test.js backend/services/payments/__tests__/label-wall.test.js backend/services/payments/__tests__/api.test.js`
Expected: PASS (the P1 boot test's `createIngestion` call shape is unchanged: its env has no `TRITON_URL` and Redis is not configured in unit tests, so neither key is passed — if the hook is created even without counters, pass `PAYMENTS_CAMPAIGNS: 'false'` in that test's env rather than changing its expectation). Then the full Node unit command.

- [ ] **Step 9: Commit**

```bash
git add backend/agents/core/payment-risk/hashing.js backend/agents/core/payment-risk/velocity-counters.js backend/agents/core/payment-risk/__tests__/velocity-counters.test.js backend/services/payments/config/pay-campaign-v1.json backend/services/payments/campaigns/config.js backend/services/payments/campaigns/keys.js backend/services/payments/campaigns/counters.js backend/services/payments/campaigns/hook.js backend/services/payments/ingestion.js backend/services/payments/boot.js backend/services/payments/status-view.js backend/services/payments/api.js backend/services/payments/__tests__/campaign-counters.test.js backend/services/payments/__tests__/model-wiring.test.js backend/services/payments/__tests__/label-wall.test.js
git commit -m "feat(payments): keyed infrastructure keys, Redis velocity counters (failure-soft) and the ingestion intelligence hook

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---
### Task 8: The graph job — pure detection (core), the Neo4j adapter (keys only, idempotent MERGE, bounded), the memory double, the campaign service (tick, reconcile, ACTIVE index), boot, and Neo4j cleanup by runId

**Implementer:** opus.

**Files:**
- Create: `backend/agents/core/payment-risk/campaign-detect.js`, `backend/agents/core/payment-risk/__tests__/campaign-detect.test.js`
- Create: `backend/services/payments/campaigns/neo4j-graph.js`, `backend/services/payments/campaigns/service.js`
- Create: `backend/evaluation/payments/memory-pay-graph.js`
- Modify: `backend/services/payments/boot.js` (`prepareIntelligence`, `finishPrevention` neighbourhood, `stopPaymentsServices` `:180-209`), `backend/services/payments/status-view.js` (`CAMPAIGNS_STATUS_KEYS`), `backend/services/payments/simulator/cli.js:111` (cleanup passes the graph)
- Test: `backend/services/payments/__tests__/campaign-service.test.js`, `backend/services/payments/__tests__/neo4j-graph.test.js` (create); modify `backend/evaluation/shared/__tests__/memory-query-db-guard.test.js` (forbid the new double in production), `label-wall.test.js:12-14`

**Interfaces:**
- Consumes: `campaignIdFor` (Task 1), `infraKindOf`, `INFRA_KEY_RE` (Task 1), `CampaignStore`, `CAMPAIGN_VERSION`, `CAMPAIGN_LIMITS` (Task 1), `infraKeysOf`, `storedKeySource` (Task 7), `CAMPAIGN_CONFIG.graph` (Task 7), `CheckoutStore.listWindow({ sinceIso, untilIso, limit }) → { checkouts, truncated }` and `listByRun(runId)` (`stores.js:37-38`), `getNeo4jDriver` (`graph/neo4j-client.js:18`), `RUN_ID_RE`, `TS_RE`.
- Produces:
  - Core `campaign-detect.js`: `GRAPH_KINDS = ['card','device','ip','shipping']`, `edgesOf(rows) → edges`, `aggregateEdges(edges) → [{ account, kind, infra, firstTs, lastTs }]`, `sharedInfraRows(aggregated, { sinceIso, maxShare }) → [{ infra, kind, users: [{ account, first, last }] }]`, `detectCampaigns(shared, { graph, nowIso, keyId, version, accountsInWindow, runOfAccount, checkoutsOfAccount }) → campaign rows` (store shape).
  - `Neo4jPaymentsGraph({ getDriver, timeoutMs })`: `ready()`, `ensureSchema()`, `upsertEdges(aggregated, { runOf, batch })`, `sharedInfra({ sinceIso, maxShare, limit })`, `deleteRun(runId) → number`, `kind = 'neo4j'`. `PAY_GRAPH_LABELS = { account: 'PayAccount', infra: 'PayInfra', rel: 'PAY_USED' }`.
  - `MemoryPayGraph` (evaluation only): same contract.
  - `CampaignService({ getDb, hasher, graph, store, config, clock, log, scopeRunId })`: `tick({ nowIso }?) → { status, found, active, truncated }`, `hitsFor(keys) → kinds[]` (sync, from the in-memory ACTIVE index), `refreshIndex()`, `start()`, `stop()`, `status()`.
  - Runtime `runtime.campaigns` (CampaignService | null); `campaignsStatus` gains `graphEnabled`, `graphReason`; boot option `loadGraph`, `getNeo4jDriver` (injectable).
  - `cleanupRun` is called by the CLI with `graph` when `GRAPH_BACKEND=neo4j`.

- [ ] **Step 1: Write the failing tests**

`backend/agents/core/payment-risk/__tests__/campaign-detect.test.js`:

```js
import { describe, it, expect } from 'vitest';
import { edgesOf, aggregateEdges, sharedInfraRows, detectCampaigns, GRAPH_KINDS } from '../campaign-detect.js';
import { CAMPAIGN_ID_RE, campaignIdFor } from '../campaign-ids.js';

const key = (p, c) => `${p}_${c.repeat(24)}`;
const graph = { maxShare: 50, minMembers: 3, maxMembers: 200, activeHours: 24, seeds: { shipping: { windowDays: 30, minAccounts: 3 }, device: { windowDays: 7, minAccounts: 3 }, card: { windowDays: 30, minAccounts: 3 } }, reportOnly: ['ip'] };
const NOW = '2026-12-10T12:00:00.000Z';
const at = (h) => new Date(Date.parse(NOW) - h * 3600e3).toISOString();
// defaults: every account has its own card, device and shipping address; all share one IP (report-only kind)
const row = (acct, { ship, dev, card, ip = 'q', h = 1, run = 'PSIM-R', id } = {}) => ({ ts: at(h), checkoutId: id ?? `CHK-${acct}${h}`, runId: run, simulated: true, keys: { account: key('pia', acct), card: key('pic', card ?? acct), device: key('pid', dev ?? acct), ip: key('pii', ip), shipping: key('pis', ship ?? acct), bin: key('pib', 'b') } });

function run(rows) {
  const agg = aggregateEdges(edgesOf(rows));
  const shared = sharedInfraRows(agg, { sinceIso: at(30 * 24), maxShare: graph.maxShare });
  const runOfAccount = new Map(rows.map(r => [r.keys.account, { runId: r.runId, simulated: r.simulated }]));
  const checkoutsOfAccount = new Map();
  for (const r of rows) { const l = checkoutsOfAccount.get(r.keys.account) ?? []; l.push({ checkoutId: r.checkoutId, runId: r.runId }); checkoutsOfAccount.set(r.keys.account, l); }
  return detectCampaigns(shared, { graph, nowIso: NOW, keyId: 'abcdabcd', version: 'pay-campaign-v1', accountsInWindow: new Set(runOfAccount.keys()), runOfAccount, checkoutsOfAccount });
}

describe('campaign detection (plan P4 ruling 13)', () => {
  it('three accounts shipping to one drop form one ACTIVE campaign named by that seed; bin is never an edge kind', () => {
    expect(GRAPH_KINDS).toEqual(['card', 'device', 'ip', 'shipping']);
    const cs = run([row('a', { ship: 'd', h: 3 }), row('b', { ship: 'd', h: 2 }), row('c', { ship: 'd', h: 1 }), row('e'), row('f')]);
    expect(cs).toHaveLength(1);
    expect(cs[0]).toMatchObject({ status: 'ACTIVE', seedKinds: ['shipping'] });
    expect(cs[0]).not.toHaveProperty('memberCount');   // derived by the store, not by detection
    expect(cs[0].campaignId).toBe(campaignIdFor(key('pis', 'd')));
    expect(cs[0].campaignId).toMatch(CAMPAIGN_ID_RE);
    expect(cs[0].members.map(m => m.key).sort()).toEqual([key('pia', 'a'), key('pia', 'b'), key('pia', 'c')]);
    expect(cs[0].infrastructure).toEqual([{ kind: 'shipping', key: key('pis', 'd') }]);
  });
  it('two accounts sharing a card (a household) is no seed; an IP shared by many is reported only', () => {
    expect(run([row('a', { card: 'h' }), row('b', { card: 'h' })])).toEqual([]);
    expect(run([row('a', { ip: 'n' }), row('b', { ip: 'n' }), row('c', { ip: 'n' }), row('d', { ip: 'n' })])).toEqual([]);
  });
  it('seeds union; the id follows the seed whose rule held first, so a later seed with older edges never renames it', () => {
    // device x: g used it 100 h ago (older than every shipping edge) but the device rule only held at h's use 1 h ago;
    // the shipping rule held at c's use 3 h ago, so shipping keeps naming the campaign
    const base = [row('a', { ship: 'd', h: 5 }), row('b', { ship: 'd', h: 4 }), row('c', { ship: 'd', h: 3 })];
    const id1 = run(base)[0].campaignId;
    const more = [...base, row('a', { dev: 'x', h: 2 }), row('g', { dev: 'x', h: 100 }), row('h', { dev: 'x', h: 1 })];
    const cs = run(more);
    expect(cs).toHaveLength(1);
    expect(cs[0].campaignId).toBe(id1);
    expect(cs[0].seedKinds).toEqual(['device', 'shipping']);
  });
  it('a device seed needs its accounts inside 7 days; a campaign last seen > 24 h ago is CLOSED stale', () => {
    expect(run([row('a', { dev: 'x', h: 9 * 24 }), row('b', { dev: 'x', h: 1 }), row('c', { dev: 'x', h: 2 })])).toEqual([]);
    const old = run([row('a', { ship: 'd', h: 50 }), row('b', { ship: 'd', h: 49 }), row('c', { ship: 'd', h: 48 })]);
    expect(old[0]).toMatchObject({ status: 'CLOSED', closedReason: 'stale' });
  });
  it('rows carry keys only: no buyer id, raw value or pattern vocabulary', () => {
    const cs = run([row('a', { ship: 'd' }), row('b', { ship: 'd' }), row('c', { ship: 'd' })]);
    expect(JSON.stringify(cs)).not.toMatch(/BYR-|dvk_|cfp_|ipk_|adr_|ring|card_testing|reshipping/);
  });
});
```

`backend/services/payments/__tests__/neo4j-graph.test.js`:

```js
import { describe, it, expect, vi } from 'vitest';
import { Neo4jPaymentsGraph, PAY_GRAPH_LABELS } from '../campaigns/neo4j-graph.js';

const key = (p, c) => `${p}_${c.repeat(24)}`;
function fakeDriver(records = []) {
  const queries = [];
  const tx = { run: vi.fn(async (q, p) => { queries.push({ q, p }); return { records }; }) };
  const session = { executeWrite: async (fn) => fn(tx), executeRead: async (fn) => fn(tx), close: vi.fn(async () => {}) };
  return { driver: { session: () => session }, queries, session };
}

describe('Neo4jPaymentsGraph (ruling 13)', () => {
  it('MERGE only, payments labels only, keys only, bounded batches', async () => {
    const f = fakeDriver();
    const g = new Neo4jPaymentsGraph({ getDriver: () => f.driver });
    const agg = Array.from({ length: 1201 }, (_, i) => ({ account: key('pia', 'abcdefghijklmnop'[i % 16]), kind: 'shipping', infra: key('pis', 'a'), firstTs: '2026-12-10T10:00:00.000Z', lastTs: '2026-12-10T11:00:00.000Z' }));
    await g.upsertEdges(agg, { runOf: new Map([[key('pia', 'a'), { runId: 'PSIM-R', simulated: true }]]), batch: 500 });
    expect(f.queries).toHaveLength(3);
    for (const { q, p } of f.queries) {
      expect(q).not.toMatch(/(?<!ON )\bCREATE\b/);
      expect(q).toMatch(/PayAccount/); expect(q).not.toMatch(/AtoAccount|AtoInfra|ATO_USED/);
      expect(p.rows.length).toBeLessThanOrEqual(500);
      expect(JSON.stringify(p)).not.toMatch(/BYR-|dvk_|cfp_|ipk_|adr_/);
    }
    expect(PAY_GRAPH_LABELS).toEqual({ account: 'PayAccount', infra: 'PayInfra', rel: 'PAY_USED' });
  });
  it('refuses a row that is not a keyed infra key, an account kind on the infra side, or a bad run id', async () => {
    const g = new Neo4jPaymentsGraph({ getDriver: () => fakeDriver().driver });
    const ok = { account: key('pia', 'a'), kind: 'device', infra: key('pid', 'a'), firstTs: '2026-12-10T10:00:00.000Z', lastTs: '2026-12-10T11:00:00.000Z' };
    await expect(g.upsertEdges([{ ...ok, account: 'BYR-ABCDEFGHIJ' }])).rejects.toMatchObject({ code: 'graph_row_invalid' });
    await expect(g.upsertEdges([{ ...ok, infra: 'dvk_' + 'a'.repeat(32) }])).rejects.toMatchObject({ code: 'graph_row_invalid' });
    await expect(g.upsertEdges([{ ...ok, kind: 'shipping' }])).rejects.toMatchObject({ code: 'graph_row_invalid' });
    await expect(g.upsertEdges([ok], { runOf: new Map([[ok.account, { runId: 'bad run', simulated: true }]]) })).rejects.toMatchObject({ code: 'graph_row_invalid' });
  });
  it('a driver error becomes a code; a hung transaction is cut at the timeout; deleteRun drains in bounded rounds', async () => {
    const boom = { session: () => ({ executeRead: async () => { throw Object.assign(new Error('auth secret'), { code: 'Neo.ClientError.Security.Unauthorized' }); }, executeWrite: async () => { throw new Error('x'); }, close: async () => {} }) };
    await expect(new Neo4jPaymentsGraph({ getDriver: () => boom }).sharedInfra({ sinceIso: '2026-12-01T00:00:00.000Z', maxShare: 50 })).rejects.toMatchObject({ code: 'Neo.ClientError.Security.Unauthorized' });
    const hung = { session: () => ({ executeRead: () => new Promise(() => {}), close: async () => {} }) };
    await expect(new Neo4jPaymentsGraph({ getDriver: () => hung, timeoutMs: 20 }).ready()).resolves.toBe(false);
    const f = fakeDriver([{ get: () => 3 }]);
    expect(await new Neo4jPaymentsGraph({ getDriver: () => f.driver }).deleteRun('PSIM-R')).toBe(6);   // tagged (3) + listed (3); orphans are not counted
    expect(f.queries.every(({ q }) => /PayAccount|PayInfra/.test(q) && /LIMIT/.test(q))).toBe(true);
    await expect(new Neo4jPaymentsGraph({ getDriver: () => f.driver }).deleteRun('bad run')).rejects.toMatchObject({ code: 'graph_row_invalid' });
  });
});
```

`backend/services/payments/__tests__/campaign-service.test.js`:

```js
import { describe, it, expect, vi } from 'vitest';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';
import { CampaignService } from '../campaigns/service.js';
import { CampaignStore } from '../campaigns/store.js';
import { CAMPAIGN_CONFIG } from '../campaigns/config.js';
import { infraKeysOf, storedKeySource } from '../campaigns/keys.js';
import { MemoryPayGraph } from '../../../evaluation/payments/memory-pay-graph.js';
import { createKeyedHasher } from '../../../agents/core/payment-risk/hashing.js';
import { TEST_KEY } from './helpers/events.js';

const hasher = createKeyedHasher(TEST_KEY);
const NOW = '2026-12-10T12:00:00.000Z';
const at = (min) => new Date(Date.parse(NOW) - min * 60000).toISOString();
const co = (i, { ship = 'adr_' + 'd'.repeat(32), run = 'PSIM-R', min = 10, dev } = {}) => ({ checkoutId: `CHK-S${i}`, eventId: `PCE-S${i}`, ts: at(min + i), runId: run, simulated: true, buyerId: `BYR-SVC${'ABCDEFGHIJ'[i]}AAAAA`, cardFingerprint: 'cfp_' + 'abcdefghij'[i].repeat(32), deviceKey: dev ?? 'dvk_' + 'abcdefghij'[i].repeat(32), ipKey: 'ipk_' + 'a'.repeat(32), bin: '990001', shippingHash: ship, amount: 300 });
async function world(rows) {
  const db = fakeQueryDb();
  for (const r of rows) await db.insert('pay_checkouts', 'checkout_id', r.checkoutId, r);
  const graph = new MemoryPayGraph();
  const svc = new CampaignService({ getDb: () => db, hasher, graph, store: new CampaignStore({ getDb: () => db }), config: CAMPAIGN_CONFIG, clock: () => Date.parse(NOW), log: () => {} });
  return { db, graph, svc };
}

describe('CampaignService', () => {
  it('a tick finds the drop, stores keys only, indexes the ACTIVE infrastructure and member accounts', async () => {
    const rows = [co(0), co(1), co(2), co(3, { ship: 'adr_' + 'e'.repeat(32) })];
    const { db, svc } = await world(rows);
    const r = await svc.tick({ nowIso: NOW });
    expect(r).toMatchObject({ status: 'ok', found: 1, active: 1 });
    const stored = await new CampaignStore({ getDb: () => db }).listActive();
    expect(stored).toHaveLength(1);
    expect(JSON.stringify(stored)).not.toMatch(/BYR-|dvk_|cfp_|ipk_|adr_|990001/);
    expect(svc.hitsFor(infraKeysOf(hasher, storedKeySource(rows[0])))).toEqual(['account', 'shipping']);
    expect(svc.hitsFor(infraKeysOf(hasher, storedKeySource(rows[3])))).toEqual([]);
  });
  it('a vanished ACTIVE campaign closes as stale, or superseded when a survivor holds its infrastructure; a truncated read never supersedes', async () => {
    const { db, svc } = await world([co(0), co(1), co(2)]);
    await svc.tick({ nowIso: NOW });
    const later = '2026-12-12T13:00:00.000Z';
    await svc.tick({ nowIso: later });
    const [c] = await new CampaignStore({ getDb: () => db }).listClosedSince('2026-12-12T00:00:00.000Z');
    expect(c).toMatchObject({ status: 'CLOSED', closedReason: 'stale' });
  });
  it('fails soft: a graph error keeps the previous index and counts a code', async () => {
    const { svc, graph } = await world([co(0), co(1), co(2)]);
    await svc.tick({ nowIso: NOW });
    const before = svc.hitsFor(infraKeysOf(hasher, storedKeySource(co(0))));
    graph.sharedInfra = async () => { throw Object.assign(new Error('bolt 10.0.0.9'), { code: 'ServiceUnavailable' }); };
    expect(await svc.tick({ nowIso: NOW })).toMatchObject({ status: 'failed', code: 'ServiceUnavailable' });
    expect(svc.hitsFor(infraKeysOf(hasher, storedKeySource(co(0))))).toEqual(before);
    expect(JSON.stringify(svc.status())).not.toMatch(/10\.0\.0\.9/);
  });
  it('a run-scoped tick reconciles only that run\'s campaigns (live rows untouched)', async () => {
    const live = [co(0, { run: null }), co(1, { run: null }), co(2, { run: null })].map(r => ({ ...r, runId: undefined, simulated: false }));
    const mine = [co(4, { ship: 'adr_' + 'f'.repeat(32) }), co(5, { ship: 'adr_' + 'f'.repeat(32) }), co(6, { ship: 'adr_' + 'f'.repeat(32) })];
    const { db } = await world([...live, ...mine]);
    const store = new CampaignStore({ getDb: () => db });
    const full = new CampaignService({ getDb: () => db, hasher, graph: new MemoryPayGraph(), store, config: CAMPAIGN_CONFIG, clock: () => Date.parse(NOW), log: () => {} });
    await full.tick({ nowIso: NOW });
    const liveRow = (await store.listActive()).find(c => c.simulated === false);
    const scoped = new CampaignService({ getDb: () => db, hasher, graph: new MemoryPayGraph(), store, config: CAMPAIGN_CONFIG, clock: () => Date.parse(NOW), log: () => {}, scopeRunId: 'PSIM-R' });
    await scoped.tick({ nowIso: '2026-12-13T12:00:00.000Z' });
    expect(await store.get(liveRow.campaignId)).toEqual(liveRow);
  });
  it('start never touches the graph at boot; the first tick is delayed', async () => {
    vi.useFakeTimers();
    const { svc, graph } = await world([]);
    const spy = vi.spyOn(graph, 'ensureSchema');
    svc.start();
    expect(spy).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(CAMPAIGN_CONFIG.graph.firstTickMs + 10);
    expect(spy).toHaveBeenCalledTimes(1);
    await svc.stop();
    vi.useRealTimers();
  });
});
```

- [ ] **Step 2: Run them to verify they fail**

Run: `npx vitest run backend/agents/core/payment-risk/__tests__/campaign-detect.test.js backend/services/payments/__tests__/neo4j-graph.test.js backend/services/payments/__tests__/campaign-service.test.js`
Expected: FAIL (modules missing).

- [ ] **Step 3: Core detection** — `backend/agents/core/payment-risk/campaign-detect.js`:

```js
// backend/agents/core/payment-risk/campaign-detect.js
/**
 * Cross-account campaign detection (plan P4 ruling 13). Pure, domain-neutral. Input rows carry keyed infrastructure keys only
 * (`keys` from the wiring's infraKeysOf). Edges: account -> card | device | ip | shipping (BIN is a counter kind, never a
 * graph edge: one BIN legitimately serves thousands of accounts). A keyed value shared by 2..maxShare accounts is a SEED
 * when, inside its window, at least minAccounts accounts used it (graph.seeds; 'ip' is report-only). Accounts sharing any
 * seed are unioned; a campaign needs minMembers accounts. Its id is named by the seed whose rule held first (the
 * minAccounts-th smallest first use; ties by key), so a later seed with older edges never renames it. ACTIVE while the
 * last member activity is < activeHours old, else CLOSED stale.
 */
import { campaignIdFor } from './campaign-ids.js';
import { infraKindOf } from './hashing.js';

export const GRAPH_KINDS = Object.freeze(['card', 'device', 'ip', 'shipping']);
const HOUR = 3600e3;
const DAY = 24 * HOUR;
const minOf = (xs) => xs.reduce((a, b) => (a <= b ? a : b));
const maxOf = (xs) => xs.reduce((a, b) => (a >= b ? a : b));

export function edgesOf(rows) {
  const out = [];
  for (const r of rows) {
    const account = r?.keys?.account;
    if (!account || typeof r.ts !== 'string') continue;
    for (const kind of GRAPH_KINDS) { const infra = r.keys[kind]; if (infra) out.push({ account, kind, infra, ts: r.ts }); }
  }
  return out;
}

export function aggregateEdges(edges) {
  const m = new Map();
  for (const e of edges) {
    const k = `${e.account}|${e.infra}`;
    const p = m.get(k);
    if (!p) m.set(k, { account: e.account, kind: e.kind, infra: e.infra, firstTs: e.ts, lastTs: e.ts });
    else { if (e.ts < p.firstTs) p.firstTs = e.ts; if (e.ts > p.lastTs) p.lastTs = e.ts; }
  }
  return [...m.values()].sort((a, b) => (a.infra < b.infra ? -1 : a.infra > b.infra ? 1 : a.account < b.account ? -1 : 1));
}

export function sharedInfraRows(aggregated, { sinceIso, maxShare }) {
  const by = new Map();
  for (const a of aggregated) {
    if (a.lastTs < sinceIso) continue;
    if (!by.has(a.infra)) by.set(a.infra, { infra: a.infra, kind: a.kind, users: [] });
    by.get(a.infra).users.push({ account: a.account, first: a.firstTs, last: a.lastTs });
  }
  return [...by.values()].filter(r => { const n = new Set(r.users.map(u => u.account)).size; return n >= 2 && n <= maxShare; }).sort((a, b) => (a.infra < b.infra ? -1 : 1));
}

function seedOf(row, graph, nowMs, accountsInWindow) {
  if (graph.reportOnly?.includes(row.kind)) return null;
  const s = graph.seeds[row.kind];
  if (!s) return null;
  const since = new Date(nowMs - s.windowDays * DAY).toISOString();
  const users = row.users.filter(u => accountsInWindow.has(u.account) && u.last >= since);
  const firstOf = new Map();
  for (const u of users) if (!firstOf.has(u.account) || u.first < firstOf.get(u.account)) firstOf.set(u.account, u.first);
  if (firstOf.size < s.minAccounts) return null;
  const firsts = [...firstOf.values()].sort();
  return { infra: row.infra, kind: row.kind, accounts: [...firstOf.keys()].sort(), heldTs: firsts[s.minAccounts - 1], firstTs: firsts[0], lastTs: maxOf(users.map(u => u.last)) };
}

export function detectCampaigns(shared, { graph, nowIso, keyId, version, accountsInWindow, runOfAccount = new Map(), checkoutsOfAccount = new Map() }) {
  const nowMs = Date.parse(nowIso);
  const seeds = shared.map(r => seedOf(r, graph, nowMs, accountsInWindow)).filter(Boolean);
  const parent = new Map();
  const find = (x) => { while (parent.get(x) !== x) { parent.set(x, parent.get(parent.get(x))); x = parent.get(x); } return x; };
  const union = (a, b) => { const ra = find(a); const rb = find(b); if (ra !== rb) parent.set(ra < rb ? rb : ra, ra < rb ? ra : rb); };
  for (const s of seeds) { for (const a of s.accounts) if (!parent.has(a)) parent.set(a, a); for (const a of s.accounts.slice(1)) union(s.accounts[0], a); }
  const groups = new Map();
  for (const s of seeds) { const r = find(s.accounts[0]); if (!groups.has(r)) groups.set(r, []); groups.get(r).push(s); }
  const out = [];
  for (const group of groups.values()) {
    const accounts = [...new Set(group.flatMap(s => s.accounts))].sort();
    if (accounts.length < graph.minMembers) continue;
    const naming = [...group].sort((a, b) => (a.heldTs < b.heldTs ? -1 : a.heldTs > b.heldTs ? 1 : a.infra < b.infra ? -1 : 1))[0];
    const lastSeenAt = maxOf(group.map(s => s.lastTs));
    const active = Date.parse(lastSeenAt) >= nowMs - graph.activeHours * HOUR;
    const members = accounts.slice(0, graph.maxMembers).map(k => ({ key: k, runId: runOfAccount.get(k)?.runId ?? null }));
    const checkouts = accounts.flatMap(k => checkoutsOfAccount.get(k) ?? []).slice(0, 100);
    out.push({
      campaignId: campaignIdFor(naming.infra), status: active ? 'ACTIVE' : 'CLOSED', ...(active ? {} : { closedReason: 'stale' }),
      version, keyId, members, infrastructure: group.map(s => ({ kind: infraKindOf(s.infra), key: s.infra })).sort((a, b) => (a.key < b.key ? -1 : 1)).slice(0, 200),
      seedKinds: [...new Set(group.map(s => s.kind))].sort(), checkouts,
      firstSeenAt: minOf(group.map(s => s.firstTs)), lastSeenAt, detectedAt: nowIso, updatedAt: nowIso,
      simulated: accounts.every(k => runOfAccount.get(k)?.simulated === true)
    });
  }
  return out.sort((a, b) => (a.campaignId < b.campaignId ? -1 : 1));
}
```


- [ ] **Step 4: Neo4j adapter** — `backend/services/payments/campaigns/neo4j-graph.js`: copy the transaction / drain machinery of ATO's adapter (`services/ato/campaigns/neo4j-graph.js:61-128`: `_tx` raced against `timeoutMs` with `executeRead` / `executeWrite`, code-only errors, a timed-out session closed without waiting; `_drain` repeating a bounded delete until a short batch, `deleteRun_incomplete` after 100 rounds) — the payments file is its own copy because the ATO adapter hard-codes ATO labels and edge kinds (ATO code is not modified) — with these payments statements and checks:

```js
// backend/services/payments/campaigns/neo4j-graph.js
/**
 * The payments ring graph in Neo4j (plan P4 ruling 13). Keyed infrastructure keys only (pia_/pic_/pid_/pii_/pis_ + 24
 * letters): no buyer id, card, device, IP, address, BIN or raw value is ever a property. Labels are payments-namespaced and
 * distinct from ATO's (PayAccount / PayInfra / PAY_USED). Idempotent MERGE (never a bare CREATE), bounded batches, a 10 s
 * transaction bound raced client-side, code-only errors. Cleanup by runId deletes the run's account nodes, then orphaned
 * infrastructure (bounded rounds).
 */
import neo4j from 'neo4j-driver';
import { INFRA_KEY_RE, infraKindOf } from '../../../agents/core/payment-risk/hashing.js';
import { GRAPH_KINDS } from '../../../agents/core/payment-risk/campaign-detect.js';
import { RUN_ID_RE, TS_RE } from '../constants.js';

export const PAY_GRAPH_LABELS = Object.freeze({ account: 'PayAccount', infra: 'PayInfra', rel: 'PAY_USED' });
const UPSERT = `UNWIND $rows AS r
MERGE (a:PayAccount {key: r.account})
  ON CREATE SET a.runId = r.runId, a.simulated = r.simulated, a.runIds = CASE WHEN r.runId IS NULL THEN [] ELSE [r.runId] END
  ON MATCH SET a.runId = r.runId, a.simulated = r.simulated,
               a.runIds = CASE WHEN r.runId IS NULL OR r.runId IN coalesce(a.runIds, []) THEN coalesce(a.runIds, []) ELSE coalesce(a.runIds, []) + r.runId END
MERGE (i:PayInfra {key: r.infra})
  ON CREATE SET i.kind = r.kind
MERGE (a)-[u:PAY_USED {edge: r.kind}]->(i)
  ON CREATE SET u.firstTs = r.firstTs, u.lastTs = r.lastTs
  ON MATCH SET u.firstTs = CASE WHEN r.firstTs < u.firstTs THEN r.firstTs ELSE u.firstTs END,
               u.lastTs = CASE WHEN r.lastTs > u.lastTs THEN r.lastTs ELSE u.lastTs END`;
const SHARED = `MATCH (a:PayAccount)-[u:PAY_USED]->(i:PayInfra)
WHERE u.lastTs >= $since
WITH i, collect(DISTINCT a.key) AS accounts, collect({account: a.key, first: u.firstTs, last: u.lastTs}) AS users
WHERE size(accounts) >= 2 AND size(accounts) <= $maxShare
RETURN i.key AS infra, i.kind AS kind, users
ORDER BY infra
LIMIT $limit`;
const SCHEMA = [
  'CREATE CONSTRAINT pay_account_key IF NOT EXISTS FOR (a:PayAccount) REQUIRE a.key IS UNIQUE',
  'CREATE CONSTRAINT pay_infra_key IF NOT EXISTS FOR (i:PayInfra) REQUIRE i.key IS UNIQUE',
  'CREATE INDEX pay_account_run IF NOT EXISTS FOR (a:PayAccount) ON (a.runId)',
  'CREATE INDEX pay_used_last IF NOT EXISTS FOR ()-[u:PAY_USED]-() ON (u.lastTs)'
];
const DELETE_BATCH = 10000;
export const DELETE_ROUNDS = 100;
const DELETE_TAGGED = `MATCH (a:PayAccount {runId: $runId}) WITH a LIMIT ${DELETE_BATCH} DETACH DELETE a RETURN count(*) AS n`;
const DELETE_LISTED = `MATCH (a:PayAccount) WHERE $runId IN coalesce(a.runIds, []) WITH a LIMIT ${DELETE_BATCH} DETACH DELETE a RETURN count(*) AS n`;
const DELETE_ORPHANS = `MATCH (i:PayInfra) WHERE NOT (i)--() WITH i LIMIT ${DELETE_BATCH} DELETE i RETURN count(*) AS n`;
const invalid = () => Object.assign(new Error('graph row invalid'), { code: 'graph_row_invalid' });
const toNum = (n) => (typeof n === 'number' ? n : Number(n?.toNumber?.() ?? 0));
```

  `upsertEdges(aggregated, { runOf = new Map(), batch = 500 })` validates every row before any write: `infraKindOf(a.account) === 'account'`, `GRAPH_KINDS.includes(a.kind)`, `infraKindOf(a.infra) === a.kind`, `TS_RE` on both instants, run id null or `RUN_ID_RE` — else throws `graph_row_invalid`; then writes slices of `Math.min(1000, batch)` rows. `sharedInfra({ sinceIso, maxShare, limit = 5000 })` maps records to `{ infra, kind, users: [{ account, first, last }] }` (`neo4j.int` for `maxShare` / `limit`). `deleteRun(runId)` refuses a bad run id (`graph_row_invalid`), drains `DELETE_TAGGED`, `DELETE_LISTED`, then `DELETE_ORPHANS`, returns the number of account nodes deleted. `ready()` returns a boolean, never throws.

- [ ] **Step 5: Memory double** — `backend/evaluation/payments/memory-pay-graph.js`:

```js
// backend/evaluation/payments/memory-pay-graph.js — in-memory double of the payments Neo4j graph (same contract) for offline
// evaluation and tests only; the production import guard forbids it. Merges like the Cypher (first / last time per edge; an
// account keeps every run in runIds); deleteRun removes the run's accounts with their edges.
import { sharedInfraRows } from '../../agents/core/payment-risk/campaign-detect.js';

export class MemoryPayGraph {
  constructor() { this.kind = 'memory'; this.edges = new Map(); this.accounts = new Map(); }
  async ready() { return true; }
  async ensureSchema() {}
  async upsertEdges(aggregated, { runOf = new Map() } = {}) {
    for (const a of aggregated) {
      const k = `${a.account}|${a.infra}`;
      const p = this.edges.get(k);
      this.edges.set(k, p ? { ...p, firstTs: a.firstTs < p.firstTs ? a.firstTs : p.firstTs, lastTs: a.lastTs > p.lastTs ? a.lastTs : p.lastTs } : { ...a });
      const run = runOf.get(a.account) ?? { runId: null, simulated: false };
      const prev = this.accounts.get(a.account)?.runIds ?? [];
      this.accounts.set(a.account, { runId: run.runId ?? null, simulated: run.simulated === true, runIds: run.runId && !prev.includes(run.runId) ? [...prev, run.runId] : prev });
    }
  }
  async sharedInfra({ sinceIso, maxShare, limit = Infinity }) { return sharedInfraRows([...this.edges.values()], { sinceIso, maxShare }).slice(0, limit); }
  async deleteRun(runId) {
    const gone = new Set([...this.accounts].filter(([, r]) => r.runId === runId || r.runIds.includes(runId)).map(([k]) => k));
    for (const k of gone) this.accounts.delete(k);
    for (const [k, e] of this.edges) if (gone.has(e.account)) this.edges.delete(k);
    return gone.size;
  }
}
```

Extend `memory-query-db-guard.test.js`: add `evaluation/payments/memory-pay-graph.js` (and `evaluation/shared/memory-counter-store.js` if not yet listed) to the forbidden production targets (production already may not import `evaluation/payments`, `:17` `EVAL_ONLY`; add an explicit assertion that no production file reaches `memory-pay-graph.js`).

- [ ] **Step 6: The service** — `backend/services/payments/campaigns/service.js`:

```js
// backend/services/payments/campaigns/service.js
/**
 * The campaign graph job (plan P4 rulings 13-14). Every tickMs (first tick firstTickMs after start; NEVER at boot) it reads the
 * last readDays of committed pay_checkouts (bounded, readLimit; a truncated read never supersedes), derives keyed edges,
 * MERGEs them into the graph, asks for infrastructure shared by 2..maxShare accounts, detects campaigns, upserts them into
 * pay_campaigns and closes vanished ones (stale, or superseded when a survivor holds their infrastructure), then rebuilds the
 * in-memory ACTIVE index used by the boost (infra keys and member account keys -> kinds). A run-scoped service (scopeRunId:
 * the integration test) reads and reconciles ONLY that run's rows and campaigns. Fails soft: any error keeps the previous
 * index and counts a code. Logs carry codes and counts only.
 */
import { edgesOf, aggregateEdges, detectCampaigns } from '../../../agents/core/payment-risk/campaign-detect.js';
import { infraKindOf } from '../../../agents/core/payment-risk/hashing.js';
import { errorCode } from '../constants.js';
import { CheckoutStore } from '../stores.js';
import { CAMPAIGN_CONFIG } from './config.js';
import { CAMPAIGN_VERSION } from './store.js';
import { infraKeysOf, storedKeySource } from './keys.js';

const DAY = 86400e3;

export class CampaignService {
  constructor({ getDb, hasher, graph, store, config = CAMPAIGN_CONFIG, clock = Date.now, log = (m) => console.warn(m), scopeRunId = null }) {
    Object.assign(this, { getDb, hasher, graph, store, config, clock, log, scopeRunId });
    this.checkouts = new CheckoutStore({ getDb });
    this.index = new Map();
    this.timer = null;
    this.running = null;
    this.schemaReady = false;
    this.stats = { ticks: 0, tickFailed: 0, lastTickAt: null, lastTickCode: null, campaignsFound: 0, campaignsActive: 0, campaignsClosed: 0, edgesMerged: 0, graphTruncated: 0 };
  }

  hitsFor(keys) {
    const kinds = new Set();
    for (const v of Object.values(keys || {})) if (v && this.index.has(v)) kinds.add(infraKindOf(v));
    return [...kinds].filter(Boolean).sort();
  }

  _rebuild(active) {
    const idx = new Map();
    for (const c of active) {
      for (const i of c.infrastructure || []) idx.set(i.key, c.campaignId);
      for (const m of c.members || []) idx.set(m.key, c.campaignId);
    }
    this.index = idx;
  }

  async refreshIndex() { this._rebuild(await this.store.listActive()); }

  async _read(nowIso) {
    const sinceIso = new Date(Date.parse(nowIso) - this.config.graph.readDays * DAY).toISOString();
    if (this.scopeRunId) {
      const rows = (await this.checkouts.listByRun(this.scopeRunId)).filter(r => r.eventId && r.ts >= sinceIso && r.ts < nowIso);
      return { rows, truncated: false, sinceIso };
    }
    const { checkouts, truncated } = await this.checkouts.listWindow({ sinceIso, untilIso: nowIso, limit: this.config.graph.readLimit });
    return { rows: checkouts.filter(r => r.eventId), truncated, sinceIso };
  }

  tick(opts = {}) {
    if (this.running) return this.running;
    this.running = this._tick(opts).finally(() => { this.running = null; });
    return this.running;
  }

  async _tick({ nowIso = new Date(this.clock()).toISOString() } = {}) {
    this.stats.ticks++;
    try {
      const g = this.config.graph;
      const { rows, truncated, sinceIso } = await this._read(nowIso);
      const keyed = rows.map(r => ({ ts: r.ts, checkoutId: r.checkoutId, runId: r.runId ?? null, simulated: r.simulated === true, keys: infraKeysOf(this.hasher, storedKeySource(r)) }));
      const runOfAccount = new Map();
      const checkoutsOfAccount = new Map();
      for (const r of keyed) {
        if (!r.keys.account) continue;
        runOfAccount.set(r.keys.account, { runId: r.runId, simulated: r.simulated });
        const l = checkoutsOfAccount.get(r.keys.account) ?? [];
        if (l.length < 20) l.push({ checkoutId: r.checkoutId, runId: r.runId });
        checkoutsOfAccount.set(r.keys.account, l);
      }
      const aggregated = aggregateEdges(edgesOf(keyed));
      if (!this.schemaReady) { await this.graph.ensureSchema(); this.schemaReady = true; }
      await this.graph.upsertEdges(aggregated, { runOf: runOfAccount, batch: g.batch });
      this.stats.edgesMerged += aggregated.length;
      const shared = await this.graph.sharedInfra({ sinceIso, maxShare: g.maxShare, limit: g.sharedLimit });
      const sharedTruncated = shared.length >= g.sharedLimit;
      if (truncated || sharedTruncated) this.stats.graphTruncated++;
      const found = detectCampaigns(shared, { graph: g, nowIso, keyId: this.hasher.keyId, version: CAMPAIGN_VERSION, accountsInWindow: new Set(runOfAccount.keys()), runOfAccount, checkoutsOfAccount });
      const existing = this.scopeRunId ? (await this.store.listSpanningRun(this.scopeRunId)).filter(c => c.status === 'ACTIVE') : await this.store.listActive();
      const prev = new Map(existing.map(c => [c.campaignId, c]));
      for (const c of found) await this.store.upsert({ ...c, detectedAt: prev.get(c.campaignId)?.detectedAt ?? c.detectedAt });
      const foundIds = new Set(found.map(c => c.campaignId));
      let closed = 0;
      if (!truncated && !sharedTruncated) {
        for (const c of existing) {
          if (foundIds.has(c.campaignId)) continue;
          const keys = new Set((c.infrastructure || []).map(i => i.key));
          const survivor = found.find(f => f.status === 'ACTIVE' && f.infrastructure.some(i => keys.has(i.key)));
          await this.store.upsert({ ...c, status: 'CLOSED', closedReason: survivor ? 'superseded' : 'stale', ...(survivor ? { supersededBy: survivor.campaignId } : {}), updatedAt: nowIso });
          closed++;
        }
      }
      const active = found.filter(c => c.status === 'ACTIVE');
      if (this.scopeRunId) { const keep = [...this.index]; this._rebuild(active); for (const [k, v] of keep) if (!this.index.has(k)) this.index.set(k, v); } else this._rebuild(active);
      Object.assign(this.stats, { lastTickAt: nowIso, lastTickCode: null, campaignsFound: found.length, campaignsActive: active.length });
      this.stats.campaignsClosed += closed;
      return { status: 'ok', found: found.length, active: active.length, truncated: truncated || sharedTruncated };
    } catch (err) {
      const code = errorCode(err);
      this.stats.tickFailed++;
      this.stats.lastTickCode = code;
      this.log(`[payments] campaign tick failed: ${code}`);
      return { status: 'failed', code };
    }
  }

  start() {
    if (this.timer) return;
    const first = setTimeout(() => { this.tick(); this.timer = setInterval(() => this.tick(), this.config.graph.tickMs); this.timer.unref?.(); }, this.config.graph.firstTickMs);
    first.unref?.();
    this.timer = first;
  }

  async stop({ timeoutMs = 2000 } = {}) {
    if (this.timer) { clearTimeout(this.timer); clearInterval(this.timer); this.timer = null; }
    if (this.running) await Promise.race([this.running, new Promise(r => setTimeout(r, timeoutMs).unref?.())]);
  }

  status() { return { ...this.stats, indexSize: this.index.size }; }
}
```

- [ ] **Step 7: Boot and cleanup CLI**
  - `prepareIntelligence` (Task 7) continues after creating the hook: unless `env.GRAPH_BACKEND !== 'neo4j'` (→ `graphReason: 'graph_backend_not_neo4j'`) or `pay_campaigns` is missing (`await getDb().count('pay_campaigns')` → `isMissingIntelligenceTable` → `migration_029_missing`, other error → `db_probe_failed:<code>`), build `new CampaignService({ getDb, hasher, graph: new Neo4jPaymentsGraph({ getDriver: getNeo4jDriver }), store: new CampaignStore({ getDb }), log })` (`getNeo4jDriver` injectable; default lazily imported from `../../graph/neo4j-client.js`), `hook.setCampaigns(service)`, `runtime.campaigns = service`, `campaignsStatus.graphEnabled = true`. The service is started only after `ingestion.start` succeeded (next to `prevention.start()` in `finishPrevention`'s neighbourhood: `runtime.campaigns?.start()`), and an index refresh is fired once in the background (`service.refreshIndex().catch(() => {})`, so a restart restores the boost index without waiting for a tick; a failure is ignored by design and the first tick rebuilds it). Log: `[payments] campaigns on (counters …; graph neo4j, key id <8 hex>, first tick in 30 s)` or `… graph OFF: <code>`.
  - `stopPaymentsServices`: stop `runtime.campaigns` (bounded, like disputes) after prevention and before disputes; `runtime.campaigns = null`.
  - `status-view.js` `CAMPAIGNS_STATUS_KEYS` gains `graphEnabled: 'bool', graphReason: 'code', ticks: 'count', tickFailed: 'count', lastTickAt: 'ts', lastTickCode: 'code', campaignsFound: 'count', campaignsActive: 'count', campaignsClosed: 'count', edgesMerged: 'count', graphTruncated: 'count', indexSize: 'count'`; `api.js` merges `runtime.campaigns.status()` into the `campaigns` component (`componentStatus` with a live object whose `status()` returns `{ ...hook.status(), ...service.status() }`).
  - `simulator/cli.js:111`: build the graph only when `process.env.GRAPH_BACKEND === 'neo4j'` (`new Neo4jPaymentsGraph({ getDriver: getNeo4jDriver })`), pass it to `cleanupRun({ getDb, runId, graph })`, and `await closeNeo4j()` (`graph/neo4j-client.js:91`) in a `finally`. Unit tests of the CLI stub the graph (no driver is created when `GRAPH_BACKEND` is unset).
  - `label-wall.test.js`: add `'campaigns/neo4j-graph.js', 'campaigns/service.js'` and core `'campaign-detect.js'`.

Boot test additions (in `model-wiring.test.js` or `boot.test.js`): `GRAPH_BACKEND` unset → `graphReason: 'graph_backend_not_neo4j'`, counters unaffected; `pay_campaigns` missing → `migration_029_missing`; the service's `start` is not called when ingestion fails to start; `stopPaymentsServices` stops it.

- [ ] **Step 8: Run the tests**

Run: `npx vitest run backend/agents/core/payment-risk backend/services/payments/__tests__/neo4j-graph.test.js backend/services/payments/__tests__/campaign-service.test.js backend/services/payments/__tests__/boot.test.js backend/services/payments/__tests__/model-wiring.test.js backend/services/payments/__tests__/simulator-cli.test.js backend/services/payments/__tests__/label-wall.test.js backend/evaluation/shared/__tests__/memory-query-db-guard.test.js`
Expected: PASS. Then the full Node unit command.

- [ ] **Step 9: Commit**

```bash
git add backend/agents/core/payment-risk/campaign-detect.js backend/agents/core/payment-risk/__tests__/campaign-detect.test.js backend/services/payments/campaigns/neo4j-graph.js backend/services/payments/campaigns/service.js backend/evaluation/payments/memory-pay-graph.js backend/services/payments/boot.js backend/services/payments/status-view.js backend/services/payments/api.js backend/services/payments/simulator/cli.js backend/services/payments/__tests__/campaign-service.test.js backend/services/payments/__tests__/neo4j-graph.test.js backend/services/payments/__tests__/boot.test.js backend/services/payments/__tests__/model-wiring.test.js backend/services/payments/__tests__/label-wall.test.js backend/evaluation/shared/__tests__/memory-query-db-guard.test.js
git commit -m "feat(payments): campaign detection (keyed Neo4j ring graph, pay_campaigns, ACTIVE index) with run-scoped reconcile and Neo4j cleanup

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 9: The campaign boost (capped at grey), the replay hooks, ONNX in process, and the model + boost evaluation (calibration, then held-out 1701–1706 write-once)

**Implementer:** opus. Runs the evaluation on calibration seeds only (free); never `--held-out`.

**Files:**
- Modify: `backend/agents/core/payment-risk/band-raise.js` (add `applyBoost`), `backend/agents/core/payment-risk/__tests__/band-raise.test.js`
- Modify: `backend/services/payments/executor.js` (`_decide`: boost before the blend)
- Modify: `backend/evaluation/payments/replay.js` (`replayPaymentsPlan`: `model`, `intelligence`, `onBeforeIngest`)
- Create: `backend/evaluation/payments/onnx-scoring.js`, `backend/evaluation/payments/intelligence-eval.js`, `backend/evaluation/payments/intelligence-eval-cli.js`
- Test: `backend/services/payments/__tests__/campaign-boost.test.js`, `backend/evaluation/payments/__tests__/intelligence-eval.test.js` (create)
- Modify: `package.json` (`payments:evaluate-intelligence`)

**Interfaces:**
- Consumes: Tasks 5–8; `bandFor(value, bands)` (`agents/core/payment-risk/scorer.js:30`); `privateRegistry`, `outcomeRow`, `PRIVATE_CONTROLS`, `OFFLINE_BREAKER`, `holderOf` (`evaluation/payments/prevention-eval.js:34-89`); `createPaymentsPrevention` (`prevention.js:313`); `MemoryCounterStore`; `MemoryPayGraph`; `CampaignStore`; `STAGING_DIR`, `loadModelMeta`, `verifyModelFile`, `lookupBackend`, `ModelScorer`, `scoreFromProbability`, `modelBandFor`; seeds.
- Produces:
  - Core `applyBoost({ band, reasons }, { hits, score, bands, boost }) → { band, reasons, boosted }`.
  - `replayPaymentsPlan({ …, model = null, intelligence = null, onBeforeIngest = null })`.
  - `onnx-scoring.js`: `STAGING_ONNX`, `scoreWithOnnx(rows, { python, model }) → Map<checkoutId, p>`, `captureVectors(plan, fixture) → [{ id, vector }]`, `onnxLookupScorer({ plan, fixture, meta }) → { scorer, stats }` (pass 1 capture, Python scoring, pass-2 scorer whose lookup checks every vector equals the captured one: `stats.vectorMismatches`).
  - `intelligence-eval.js`: `INTELLIGENCE_EVAL_VERSION`, `INTELLIGENCE_DISCLOSURES`, `INTELLIGENCE_LIMITATIONS`, `createEpisodeIntelligence({ getDb, enabled }) → { hook, service, store } | null`, `runIntelligenceEpisode({ seed, dataset }) → episode`, `intelligenceMetrics(episodes) → report body`, `runIntelligenceEvaluation({ seeds, heldOut, dataset }) → report`, `writeIntelligenceReport(report, { heldOut })`, `HELD_OUT_REPORT`, `CALIBRATION_REPORT`.
  - CLI `npm run payments:evaluate-intelligence -- [--seeds a,b] [--write] | --held-out`.

- [ ] **Step 1: Write the failing tests**

Add to `band-raise.test.js`:

```js
import { applyBoost } from '../band-raise.js';
const bands = { greyFrom: 30, highFrom: 60, criticalFrom: 85 };
const boost = { counterPoints: 15, capBand: 'grey', graphMinBand: 'grey' };
describe('applyBoost (plan P4 ruling 15)', () => {
  it('counter hits add 15 points capped at grey; graph hits lift to at least grey; nothing reaches high or lowers', () => {
    expect(applyBoost({ band: 'low', reasons: [] }, { hits: ['counter:device_cards'], score: 20, bands, boost })).toEqual({ band: 'grey', reasons: ['campaign_boost', 'campaign_counter_device_cards'], boosted: true });
    expect(applyBoost({ band: 'low', reasons: [] }, { hits: ['counter:device_cards'], score: 10, bands, boost })).toMatchObject({ band: 'low', boosted: false });
    expect(applyBoost({ band: 'grey', reasons: [] }, { hits: ['counter:ip_cards'], score: 58, bands, boost })).toMatchObject({ band: 'grey', boosted: false });
    expect(applyBoost({ band: 'low', reasons: [] }, { hits: ['graph:shipping'], score: 0, bands, boost })).toMatchObject({ band: 'grey', reasons: ['campaign_boost', 'campaign_graph_shipping'] });
    expect(applyBoost({ band: 'high', reasons: [] }, { hits: ['graph:card'], score: 70, bands, boost }).band).toBe('high');
    expect(applyBoost({ band: 'low', reasons: [] }, { hits: [], score: 29, bands, boost }).band).toBe('low');
  });
});
```

`backend/services/payments/__tests__/campaign-boost.test.js`:

```js
// Plan P4 ruling 15: the boost runs before the model blend, only on pass 1, capped at grey, and in shadow changes would-have
// records only; the reviewer still keys on the deterministic band.
import { describe, it, expect, vi } from 'vitest';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';
import { PaymentsExecutor } from '../executor.js';
import { PaymentsPrevention } from '../prevention.js';
import { PAYMENTS_POLICIES, PAYMENTS_MODEL_POLICY } from '../policies/payments-pack.js';
import { ACTIONS_CONFIG } from '../actions-config.js';

const ALL = [...PAYMENTS_POLICIES, PAYMENTS_MODEL_POLICY];
const registry = (over = {}) => ({ get: (id) => { const p = ALL.find(x => x.policyId === id); return p ? { ...p, mode: over[id] ?? 'shadow', version: 1 } : null; } });
const bands = { greyFrom: 30, highFrom: 60, criticalFrom: 85 };
const checkout = (id = 'CHK-BOOST-0001') => ({ checkoutId: id, eventId: `PCE-${id}`, ts: '2026-12-10T12:00:00.000Z', runId: 'PSIM-B', simulated: true, amount: 300, issuer: null });
const exec = (reg = registry()) => new PaymentsExecutor({ getDb: () => fakeQueryDb(), getRegistry: () => reg, getControls: () => ({ isKillSwitchOn: () => false }), config: ACTIONS_CONFIG, log: () => {} });

describe('campaign boost in the executor', () => {
  it('low + graph hit -> grey: a would-have 3-D Secure record with the codes; no hit -> nothing', async () => {
    const r = await exec().decide({ checkout: checkout(), score: { value: 10, band: 'low', bands }, band: 'low', campaign: { version: 'pay-campaign-v1', hits: ['graph:shipping'] } });
    expect(r.map(x => [x.policyId, x.band, x.outcome])).toEqual([['TS-PAY-3DS', 'grey', 'would_have']]);
    expect(r[0].reasonCodes).toEqual(expect.arrayContaining(['campaign_boost', 'campaign_graph_shipping']));
    expect(r[0].campaign).toEqual({ version: 'pay-campaign-v1', hits: ['graph:shipping'] });
    expect(await exec().decide({ checkout: checkout('CHK-BOOST-0002'), score: { value: 10, band: 'low', bands }, band: 'low' })).toEqual([]);
  });
  it('boost then model: a boosted grey can be blended to high only by an enforcing TS-PAY-MODEL; never critical', async () => {
    const m = { version: 'pay-risk-v1', value: 99, band: 'high', status: 'ok', reason: null };
    const r = await exec(registry({ 'TS-PAY-MODEL': 'block' })).decide({ checkout: checkout('CHK-BOOST-0003'), score: { value: 10, band: 'low', bands }, band: 'low', model: m, campaign: { version: 'pay-campaign-v1', hits: ['graph:card'] } });
    expect(r.map(x => x.policyId)).toEqual(['TS-PAY-REVIEW']);
    expect(r[0].band).toBe('high');
  });
  it('pass 2 never boosts; the reviewer is enqueued on the deterministic band only', async () => {
    const r = await exec().decide({ checkout: checkout('CHK-BOOST-0004'), score: { value: 10, band: 'low', bands }, band: 'high', basis: 'agent_raise', campaign: { version: 'pay-campaign-v1', hits: ['graph:card'] } });
    expect(r[0].campaign).toBeUndefined();
    const reviewer = { enqueue: vi.fn() };
    const ex = exec();
    const p = new PaymentsPrevention({ executor: ex, checkouts: { get: async () => null }, scores: { get: async () => null }, reviewer, log: () => {} });
    await p.admitCheckout({ checkout: checkout('CHK-BOOST-0005'), score: { value: 10, band: 'low', bands }, campaign: { version: 'pay-campaign-v1', hits: ['graph:shipping'] } }).done;
    expect(reviewer.enqueue).not.toHaveBeenCalled();
  });
});
```

`backend/evaluation/payments/__tests__/intelligence-eval.test.js`:

```js
import { describe, it, expect, vi } from 'vitest';
import { existsSync, mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { runIntelligenceEvaluation, writeIntelligenceReport, INTELLIGENCE_DISCLOSURES } from '../intelligence-eval.js';
import { verifyOnnxFile, STAGING_ONNX } from '../onnx-scoring.js';
import { loadModelMeta, STAGING_DIR } from '../../../services/payments/model/model-meta.js';
import { main } from '../intelligence-eval-cli.js';

vi.mock('../../../shared/common/database-factory.js', async (orig) => ({ ...(await orig()), getDbOps: () => { throw new Error('live db touched'); } }));
vi.mock('../../../shared/common/redis-client.js', () => ({ getRedisClient: () => { throw new Error('live redis touched'); }, isRedisAvailable: () => false }));
vi.mock('../../../graph/neo4j-client.js', () => ({ getNeo4jDriver: () => { throw new Error('live neo4j touched'); } }));

const SMALL = { buyers: 60, merchants: 5, minutes: 30, historyDays: 3 };

describe('model + boost evaluation (ruling 16)', () => {
  it('runs offline on a smoke seed with the staging ONNX; reports model, campaigns and boost friction; never live', async () => {
    expect(verifyOnnxFile(loadModelMeta(STAGING_DIR), STAGING_ONNX)).toMatch(/^[0-9a-f]{64}$/);
    const r = await runIntelligenceEvaluation({ seeds: [9801], heldOut: false, dataset: SMALL });
    expect(r.complete).toBe(true);
    expect(r.model).toHaveProperty('perPattern');
    expect(r.model.vectorMismatches).toBe(0);
    expect(r.campaigns).toHaveProperty('falseCampaigns');
    expect(r.boost.asConfigured).toHaveProperty('benignGreyPer1000');
    expect(r.boost.asConfigured).toHaveProperty('benignBoostedByPersona');
    expect(r.disclosures).toEqual(INTELLIGENCE_DISCLOSURES);
    expect(JSON.stringify(r)).not.toMatch(/BYR-|CHK-|PCX-|pia_|pid_|pis_|cfp_|dvk_/);
  }, 300000);
  it('refuses held-out / spent / benchmark seeds outside --held-out; held-out is write-once and incomplete runs write nothing', async () => {
    await expect(runIntelligenceEvaluation({ seeds: [1701], heldOut: false })).rejects.toMatchObject({ code: 'seed_not_allowed' });
    await expect(runIntelligenceEvaluation({ seeds: [1801], heldOut: false })).rejects.toMatchObject({ code: 'seed_not_allowed' });
    const dir = mkdtempSync(path.join(tmpdir(), 'pay-int-'));
    const file = path.join(dir, 'held.json');
    expect(() => writeIntelligenceReport({ complete: false }, { heldOut: true, file })).toThrow(/intelligence_eval_incomplete/);
    expect(existsSync(file)).toBe(false);
    writeIntelligenceReport({ complete: true, seeds: [1] }, { heldOut: true, file });
    expect(() => writeIntelligenceReport({ complete: true, seeds: [1] }, { heldOut: true, file })).toThrow(/held_out_spent/);
  });
  it('the CLI prints usage without running anything', async () => {
    const out = [];
    expect(await main(['--help'], { log: (m) => out.push(m) })).toBe(0);
    expect(out.join('\n')).toMatch(/--held-out/);
  });
});
```

- [ ] **Step 2: Run them to verify they fail**

Run: `npx vitest run backend/agents/core/payment-risk/__tests__/band-raise.test.js backend/services/payments/__tests__/campaign-boost.test.js backend/evaluation/payments/__tests__/intelligence-eval.test.js`
Expected: FAIL (`applyBoost` / modules missing).

- [ ] **Step 3: Core boost** — append to `band-raise.js`:

```js
import { bandFor } from './scorer.js';

/** Plan P4 ruling 15: hot counter seeds add `counterPoints` to the deterministic score (re-banded); membership of an ACTIVE
 *  campaign lifts to at least `graphMinBand`. Both are capped at `capBand` (grey) and raise only; the result never reaches
 *  high. Codes: campaign_boost, campaign_counter_<seed>, campaign_graph_<kind>. */
export function applyBoost({ band, reasons = [] }, { hits = [], score, bands, boost }) {
  const base = { band, reasons: [...reasons], boosted: false };
  if (!hits.length || !BANDS.includes(band)) return base;
  const counter = hits.filter(h => h.startsWith('counter:')).map(h => h.slice(8));
  const graph = hits.filter(h => h.startsWith('graph:')).map(h => h.slice(6));
  let target = 'low';
  if (counter.length && Number.isFinite(score) && bands) target = maxBand(target, minBand(bandFor(Math.min(100, score + boost.counterPoints), bands), boost.capBand));
  if (graph.length) target = maxBand(target, minBand(boost.graphMinBand, boost.capBand));
  if (BAND_RANK[target] <= BAND_RANK[band]) return base;
  return { band: maxBand(band, target), reasons: [...base.reasons, 'campaign_boost', ...counter.map(s => `campaign_counter_${s}`), ...graph.map(k => `campaign_graph_${k}`)], boosted: true };
}
```

(`scorer.js` is a core sibling; the import stays inside the core.)

- [ ] **Step 4: Executor** — in `_decide` (Task 6), before the model blend and only for `basis === 'deterministic'`:

```js
      if (basis === 'deterministic' && campaign?.hits?.length) {
        const b = applyBoost(eff, { hits: campaign.hits, score: Number.isFinite(score?.value) ? score.value : null, bands: score?.bands ?? null, boost: CAMPAIGN_CONFIG.boost });
        eff = { band: b.band, reasons: b.reasons };
      }
```

(import `applyBoost` with `applyModel`, and `CAMPAIGN_CONFIG` from `./campaigns/config.js`). The stored score row and the ingestion-to-prevention `score` both carry `bands` (`score-event.js:17`), so the counter boost re-bands with the scoring bands.

- [ ] **Step 5: Replay hooks** — `replayPaymentsPlan` (`replay.js:42`) gains `model = null, intelligence = null, onBeforeIngest = null`: pass `...(model ? { model } : {})` and `...(intelligence ? { intelligence } : {})` to `createPaymentsIngestion`; in the ingest loop call `if (onBeforeIngest) await onBeforeIngest({ topic, value });` before `ingestion.ingest(topic, value)`.

- [ ] **Step 6: ONNX in process** — `backend/evaluation/payments/onnx-scoring.js`:

```js
// backend/evaluation/payments/onnx-scoring.js
/** In-process ONNX scoring for offline evaluation (free, no Triton, no network; plan P4 rulings 2, 16-17): pass 1 captures
 *  every scored checkout's model vector, the committed STAGING pay-risk-v1 ONNX scores them in a Python onnxruntime process
 *  (its sha256 checked against meta.json first), pass 2 serves the probabilities to the real ModelScorer through a lookup
 *  backend that also checks each scored vector equals the captured one (counted, never assumed). */
import { spawnSync } from 'child_process';
import { createHash } from 'crypto';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { toModelVector } from '../../agents/core/payment-risk/model-vector.js';
import { PAYMENTS_WEIGHTS } from '../../services/payments/scoring.js';
import { STAGING_DIR } from '../../services/payments/model/model-meta.js';
import { ModelScorer, lookupBackend } from '../../services/payments/model/model-scorer.js';
import { replayPaymentsPlan } from './replay.js';
import { EVAL_SECRET } from './seeds.js';

const err = (code, m) => Object.assign(new Error(m), { code });
export const STAGING_ONNX = fileURLToPath(new URL('1/model.onnx', STAGING_DIR));
const SCORER_PY = fileURLToPath(new URL('../../ml-training/payments/pay_score_onnx.py', import.meta.url));

export function verifyOnnxFile(meta, onnxPath = STAGING_ONNX) {
  let sha;
  try { sha = createHash('sha256').update(readFileSync(onnxPath)).digest('hex'); } catch { throw err('onnx_unreadable', 'the ONNX model file is not readable'); }
  if (sha !== meta?.sha256) throw err('onnx_sha_mismatch', 'the ONNX file differs from meta.json');
  return sha;
}

export function scoreWithOnnx(rows, { python = 'python3', model = STAGING_ONNX } = {}) {
  if (!rows.length) return new Map();
  const dir = mkdtempSync(path.join(tmpdir(), 'pay-onnx-'));
  try {
    const inp = path.join(dir, 'in.jsonl');
    const out = path.join(dir, 'out.jsonl');
    writeFileSync(inp, rows.map(r => JSON.stringify({ id: r.id, vector: r.vector })).join('\n') + '\n');
    const r = spawnSync(python, [SCORER_PY, '--model', model, '--in', inp, '--out', out], { encoding: 'utf8', timeout: 300000 });
    if (r.status !== 0) throw err('onnx_scoring_failed', `ONNX scoring exited with status ${r.status}`);
    const probs = new Map(readFileSync(out, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)).map(o => [o.id, o.p]));
    if (rows.some(x => !Number.isFinite(probs.get(x.id)))) throw err('onnx_scoring_incomplete', 'ONNX scoring did not return a probability for every row');
    return probs;
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

export async function captureVectors(plan, fixture, { featureIds } = {}) {
  const out = [];
  await replayPaymentsPlan({ plan, secret: EVAL_SECRET, weights: PAYMENTS_WEIGHTS, atoRows: fixture.rows, capture: (id, f) => out.push({ id, vector: toModelVector(f.signal, featureIds) }) });
  return out;
}

const same = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, i) => Object.is(x, b[i]));

export async function onnxLookupScorer({ plan, fixture, meta, python }) {
  verifyOnnxFile(meta);
  const rows = await captureVectors(plan, fixture, { featureIds: meta.featureIds });
  const probs = scoreWithOnnx(rows, { python });
  const vectors = new Map(rows.map(r => [r.id, r.vector]));
  const inner = lookupBackend(probs);
  const stats = { checked: 0, vectorMismatches: 0 };
  const backend = { kind: 'lookup', predict: async (vs, opts = {}) => { (opts.checkoutIds || []).forEach((id, i) => { stats.checked++; if (!same(vectors.get(id), vs[i])) stats.vectorMismatches++; }); return inner.predict(vs, opts); } };
  return { scorer: new ModelScorer({ meta, backend, timeoutMs: 60000 }), stats, probs };
}
```

- [ ] **Step 7: The evaluation** — `backend/evaluation/payments/intelligence-eval.js` (structure; implement every function, no metric left empty):

```js
// backend/evaluation/payments/intelligence-eval.js
/**
 * Model + boost evaluation (plan P4 ruling 16; R3). Evaluation-only (may read labels). Per seed, on a private in-memory db:
 *   1. the staging ONNX scores every checkout (onnx-scoring.js): model AUC / AP per pattern vs benign, label detection at the
 *      model's grey / high, benign model grey / high rates by persona;
 *   2. four replays through the REAL ingestion + prevention (private registry, PRIVATE_CONTROLS, OFFLINE_BREAKER): posture
 *      as_configured (shadow) and enforced (actions at block), each with campaign intelligence ON (memory counters + memory
 *      graph + campaign ticks every graph.tickMs of simulated time) and OFF;
 *   3. campaign outcomes: each detected campaign's members (account infra keys under EVAL_SECRET) mapped back to the plan's
 *      accounts and labels: attack / false (majority benign) / mixed, Jaccard against each multi-account attack label, minutes
 *      from the label's first checkout to detection, benign accounts in campaigns by persona.
 * Nothing touches Postgres, Kafka, Redis, Neo4j, Triton or an LLM. A held-out run (1701-1706) is write-once; a run that is
 * incomplete (a skipped or failed prevention step, a failed campaign tick, a vector mismatch) writes nothing.
 */
```

Required exports and behaviour:
  - `INTELLIGENCE_EVAL_VERSION = 'pay-intelligence-eval-v1'`; `INTELLIGENCE_DISCLOSURES` (frozen list: `simulated_data_only`, `onnx_staging_scored_in_process`, `campaign_thresholds_a_priori` (+ the one calibration adjustment, if made), `three_ds_counterfactual_label_derived` (as P2), `benign_lookalikes_are_simulator_personas`); `INTELLIGENCE_LIMITATIONS` (frozen, including "Six seeds: a handful of rings; precision and Jaccard are coarse" and "The boost is measured with the P2 rules (pay-actions-v2): a grey checkout below $100 fires nothing, so the boost changes friction only from $100").
  - `createEpisodeIntelligence({ getDb, enabled })`: `null` when disabled; else `{ hook: new IntelligenceHook({ hasher: createKeyedHasher(EVAL_SECRET), counters: createVelocityCounters({ store: new MemoryCounterStore(), config: CAMPAIGN_CONFIG }), config: CAMPAIGN_CONFIG }), service: new CampaignService({ getDb, hasher, graph: new MemoryPayGraph(), store: new CampaignStore({ getDb }), config: CAMPAIGN_CONFIG, log: () => {} }) }` with `hook.setCampaigns(service)`.
  - `runIntelligenceEpisode({ seed, dataset })`: `planFor(seed, dataset)`; `meta = loadModelMeta(STAGING_DIR)`; `onnxLookupScorer(...)`; for each posture × intelligence on/off: `replayPaymentsPlan({ plan, secret: EVAL_SECRET, weights: PAYMENTS_WEIGHTS, atoRows, model: scorer, intelligence: ctx?.hook ?? null, onBeforeIngest: ctx ? tickEvery(ctx.service, CAMPAIGN_CONFIG.graph.tickMs) : null, prevention: … })` where `tickEvery` calls `await service.tick({ nowIso })` whenever a checkout event's ts passes the next tick boundary and throws `intelligence_eval_incomplete` if a tick returns `status: 'failed'`; the prevention factory is exactly `prevention-eval.js` `runEpisode`'s (`:93-97`). Rows per replay from `outcomeRow` plus `reasonCodes` (to count boosted benign checkouts) and the checkout's persona. Campaigns read from the episode db (`CampaignStore.listActive()` + `listClosedSince(windows.historyFrom)`). Model rows: `{ pattern, labelId, persona, value, band }` per checkout (from `probs` via `scoreFromProbability` / `modelBandFor`).
  - `intelligenceMetrics(episodes)` → `{ model: { auc, ap, perPattern: { <pattern>: { checkouts, labels, auc, labelDetectedGrey, labelDetectedHigh } }, benignGreyRate, benignHighRate, benignByPersona, vectorMismatches }, campaigns: { detected, attack, falseCampaigns, mixed, perLabel: [{ pattern, jaccard, minutesToDetect }] (pattern names only, no ids), benignAccountsInCampaignsByPersona }, boost: { asConfigured: { off, on, benignGreyPer1000, benignThreeDsPer1000, benignBoostedByPersona }, enforced: { off, on, fraudBlockedUsd, falseDeclines, benignChallengesPer1000 } } }` — rates rounded to 4 decimals, USD to 2; counts and rates only.
  - `runIntelligenceEvaluation({ seeds = PAY_MODEL_BAND_SEEDS, heldOut = false, dataset = {} })`: refuses (`seed_not_allowed`) any seed in `PAY_SPENT_HELD_OUT_RANGES` or `PAY_BENCHMARK_SEEDS`, and any `PAY_INTELLIGENCE_HELD_OUT_SEEDS` seed unless `heldOut`; `heldOut` forces exactly `PAY_INTELLIGENCE_HELD_OUT_SEEDS`; returns `{ version, seeds, heldOut, complete: true, modelSha256, campaignConfigVersion, actionsVersion, weightsVersion, model, campaigns, boost, disclosures, limitations }`.
  - `HELD_OUT_REPORT = backend/evaluation/payments/reports/intelligence/pay-intelligence-held-out-1701-1706.json`, `CALIBRATION_REPORT = …/pay-intelligence-calibration.json`; `writeIntelligenceReport(report, { heldOut, file })` refuses `!report.complete` (`intelligence_eval_incomplete`), refuses an existing held-out file (`held_out_spent`), writes JSON with a trailing newline.

`backend/evaluation/payments/intelligence-eval-cli.js` follows `training-export-cli.js` (usage text naming `--seeds`, `--write`, `--held-out`; unknown flags rejected; exit 1 with a code on error; `--held-out` implies `--write` to `HELD_OUT_REPORT`). `package.json`: `"payments:evaluate-intelligence": "node backend/evaluation/payments/intelligence-eval-cli.js",`.

- [ ] **Step 8: Run the tests and the calibration evaluation (free)**

Run:
```bash
npx vitest run backend/agents/core/payment-risk/__tests__/band-raise.test.js backend/services/payments/__tests__/campaign-boost.test.js backend/evaluation/payments/__tests__/intelligence-eval.test.js backend/evaluation/payments/__tests__/prevention-eval.test.js
npm run payments:evaluate-intelligence -- --write
```
Expected: PASS; the calibration report `pay-intelligence-calibration.json` is written. Report its numbers in the task report (model AUC per pattern, campaigns attack / false, benign boosted by persona, benign grey and would-be 3-D Secure per 1,000 off → on). If the a-priori campaign thresholds produce an obviously degenerate result on calibration (e.g. zero campaigns while rings exist, or every household a campaign), stop and report: the controller decides the ONE permitted adjustment (ruling 16). Never run `--held-out`.

- [ ] **Step 9: Commit**

```bash
git add backend/agents/core/payment-risk/band-raise.js backend/agents/core/payment-risk/__tests__/band-raise.test.js backend/services/payments/executor.js backend/evaluation/payments/replay.js backend/evaluation/payments/onnx-scoring.js backend/evaluation/payments/intelligence-eval.js backend/evaluation/payments/intelligence-eval-cli.js backend/evaluation/payments/reports/intelligence/pay-intelligence-calibration.json backend/services/payments/__tests__/campaign-boost.test.js backend/evaluation/payments/__tests__/intelligence-eval.test.js package.json
git commit -m "feat(payments): campaign boost capped at grey, replay hooks, in-process ONNX scoring and the model + boost evaluation (calibration report)

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---
### Task 10: The isolated benchmark — five configurations on fresh seeds 1801–1806, frozen configuration, the six metrics, network thresholds `unverified`, the durable paid ledger and the sandboxed paid agent path

**Implementer:** opus. Runs only the free configurations on the smoke seed (`--seeds 9801`, no `--write`); never a paid configuration, never seeds 1801–1806.

**Files:**
- Create: `backend/evaluation/payments/paid-ledger.js`, `backend/evaluation/payments/config/pay-benchmark-v1.json`, `backend/evaluation/payments/benchmark.js`, `backend/evaluation/payments/benchmark-cli.js`
- Test: `backend/evaluation/payments/__tests__/paid-ledger.test.js`, `backend/evaluation/payments/__tests__/benchmark.test.js`, `backend/evaluation/payments/__tests__/benchmark-paid.test.js` (create)
- Modify: `package.json` (`payments:benchmark`)

**Interfaces:**
- Consumes: `capLlmClient(client, cap, { onStop })` (`evaluation/safety/benchmarks/capped-llm.js:50`), `CapReachedError` (`:28`), `createBenchCostTracker` (`defense-runtime.js:94`), `sandboxAgent`, `sandboxLlmClient` (`marketdojo/sandbox.js:85,119`), `LLMClient` (`agents/core/llm-client.js`), `modelPricing` (`agents/core/cost-tracker.js`), `getAgentSafetyHooks` (`agents/core/safety/index.js`, ATO-4 use at `evaluation/ato/benchmark.js:403-404`), `getLLMClient`, `getAgentJudge` (`agents/core/agent-judge.js`) for the shared-client caps; `PaymentsGreyReviewAgent` (`agent/grey-review-agent.js:70`), `boundedTools` (`agent/bounded-tools.js:13`), `PaymentsGreyReviewer`, `REVIEW_DEFAULTS`, `REVIEW_AGENT_ID` (`review.js:40,86`; `constants.js:36`), `buildReviewContext` (`agent/review-context.js:41`), `SafetyBudget`, `SafetyRateLimiter`; `privateRegistry`, `outcomeRow`, `PRIVATE_CONTROLS`, `OFFLINE_BREAKER` (`prevention-eval.js`); `runDisputeEpisode({ …, disputeFilter })` (Task 3); `onnxLookupScorer`, `createEpisodeIntelligence`, `tickEvery` (Task 9; export `tickEvery` from `intelligence-eval.js` if it is module-private); `PAYMENTS_MODEL_POLICY`; seeds.
- Produces:
  - `paid-ledger.js`: `PAID_LEDGER_PATH`, `RUN_CAP_USD = 1.00`, `P4_TOTAL_CAP_USD = 2.00`, `class FileUsdCap({ file, runId, maxUsd, totalCapUsd, now })` with `fits(usd)`, `record(usd)`, `spentUsd`, `maxUsd`, `totalUsd`, `finish(status)`; `readLedger(file)`.
  - `benchmark.js`: `BENCHMARK_VERSION`, `BENCHMARK_CONFIG` (validated `pay-benchmark-v1.json`), `CONFIGS`, `FREE_CONFIGS`, `PAID_CONFIGS`, `BENCHMARK_REVIEW = { maxPerRun: 8, maxPerHour: 100, callsPerMinute: 30, queueMax: 50 }`, `reportPathFor(config)`, `createBenchmarkReviewer({ getDb, cap, llmClient?, onStop })`, `runBenchmarkEpisode({ seed, config, dataset, meta, cap, onStop })`, `benchmarkMetrics(episodes, { config })`, `runBenchmark({ seeds, configs, maxUsd, write, dataset, ledgerFile, runId, log })`.
  - CLI `npm run payments:benchmark -- [--configs a,b] [--seeds a,b] [--max-usd N] [--write] [--triton-parity]`.

- [ ] **Step 1: Write the failing tests**

`backend/evaluation/payments/__tests__/paid-ledger.test.js`:

```js
import { describe, it, expect } from 'vitest';
import { mkdtempSync, readFileSync, existsSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { FileUsdCap, readLedger, RUN_CAP_USD, P4_TOTAL_CAP_USD } from '../paid-ledger.js';

const file = () => path.join(mkdtempSync(path.join(tmpdir(), 'pay-ledger-')), 'paid-ledger.json');

describe('durable paid ledger (ruling 18)', () => {
  it('caps a run at $1.00 and P4 at $2.00, writes through on every record, and survives a restart', () => {
    expect([RUN_CAP_USD, P4_TOTAL_CAP_USD]).toEqual([1, 2]);
    const f = file();
    const a = new FileUsdCap({ file: f, runId: 'PBR-A' });
    expect(a.fits(0.9)).toBe(true);
    a.record(0.9);
    expect(readLedger(f).totalUsd).toBeCloseTo(0.9, 9);           // on disk before record() returned
    expect(a.fits(0.2)).toBe(false);                              // run cap
    a.finish('complete');
    const b = new FileUsdCap({ file: f, runId: 'PBR-B' });       // a later run (or a restart) sees the total
    expect(b.totalUsd).toBeCloseTo(0.9, 9);
    b.record(0.95);
    const c = new FileUsdCap({ file: f, runId: 'PBR-C' });
    expect(c.fits(0.2)).toBe(false);                              // P4 total: 1.85 + 0.2 > 2.00
    expect(c.fits(0.1)).toBe(true);
    const again = new FileUsdCap({ file: f, runId: 'PBR-B' });    // restarting the same run continues its spend
    expect(again.spentUsd).toBeCloseTo(0.95, 9);
    expect(again.fits(0.1)).toBe(false);
  });
  it('a settle below the reservation lowers the spend but never below zero; the file is never left half-written', () => {
    const f = file();
    const a = new FileUsdCap({ file: f, runId: 'PBR-S' });
    a.record(0.02); a.record(-0.015);
    expect(a.spentUsd).toBeCloseTo(0.005, 9);
    a.record(-1);
    expect(a.spentUsd).toBe(0);
    expect(() => JSON.parse(readFileSync(f, 'utf8'))).not.toThrow();
    expect(existsSync(`${f}.tmp`)).toBe(false);
  });
  it('refuses a run cap above $1.00 and a malformed run id', () => {
    expect(() => new FileUsdCap({ file: file(), runId: 'PBR-X', maxUsd: 1.5 })).toThrow(/run_cap_too_high/);
    expect(() => new FileUsdCap({ file: file(), runId: '../x' })).toThrow(/run_id_invalid/);
  });
});
```

`backend/evaluation/payments/__tests__/benchmark.test.js`:

```js
// Plan P4 rulings 17-19 (R5): isolated (no live db / Redis / Neo4j / LLM), frozen, complete-or-nothing, paid refused without a
// cap, a cap breach writes no report.
import { describe, it, expect, vi } from 'vitest';
import { mkdtempSync, existsSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { runBenchmark, writeBenchmarkReport, CONFIGS, FREE_CONFIGS, PAID_CONFIGS, BENCHMARK_CONFIG } from '../benchmark.js';
import { readLedger } from '../paid-ledger.js';
import { main } from '../benchmark-cli.js';

vi.mock('../../../shared/common/database-factory.js', async (orig) => ({ ...(await orig()), getDbOps: () => { throw new Error('live db touched'); } }));
vi.mock('../../../shared/common/redis-client.js', () => ({ getRedisClient: () => { throw new Error('live redis touched'); }, isRedisAvailable: () => false }));
vi.mock('../../../graph/neo4j-client.js', () => ({ getNeo4jDriver: () => { throw new Error('live neo4j touched'); } }));

const SMALL = { buyers: 60, merchants: 5, minutes: 30, historyDays: 3 };

describe('payments benchmark', () => {
  it('free configurations run offline on a smoke seed with complete, id-free metrics and network thresholds marked unverified', async () => {
    const r = await runBenchmark({ seeds: [9801], configs: FREE_CONFIGS, dataset: SMALL, write: false, log: () => {} });
    expect(Object.keys(r.reports).sort()).toEqual([...FREE_CONFIGS].sort());
    for (const rep of Object.values(r.reports)) {
      expect(rep.complete).toBe(true);
      expect(rep.frozen).toMatchObject({ weightsVersion: 'pay-weights-v0', actionsVersion: 'pay-actions-v2', campaignVersion: 'pay-campaign-v1' });
      expect(rep.metrics).toHaveProperty('detectionByPattern');
      expect(rep.metrics).toHaveProperty('fraudBlockedUsd');
      expect(rep.metrics).toHaveProperty('threeDsPer1000Legit');
      expect(rep.metrics).toHaveProperty('falseDeclines');
      expect(rep.metrics).toHaveProperty('chargebackRate');
      expect(rep.metrics).toHaveProperty('disputeWinRate');
      expect(rep.networkThresholds.every(t => t.verification === 'unverified')).toBe(true);
      expect(JSON.stringify(rep)).not.toMatch(/BYR-|CHK-|PCX-|pia_|pid_|cfp_|dvk_|PSIM-/);
    }
    expect(r.reports.rules_no_campaign.campaigns.detected).toBe(0);
    expect(r.reports.rules.model.vectorMismatches).toBe(0);
  }, 600000);
  it('paid configurations are refused without --max-usd, above $1.00, or with safety hooks installed', async () => {
    expect(CONFIGS).toEqual(['rules', 'rules_no_campaign', 'rules_model', 'rules_agent', 'all']);
    expect(PAID_CONFIGS).toEqual(['rules_agent', 'all']);
    await expect(runBenchmark({ seeds: [9801], configs: ['rules_agent'], dataset: SMALL, log: () => {} })).rejects.toMatchObject({ code: 'paid_requires_max_usd' });
    await expect(runBenchmark({ seeds: [9801], configs: ['all'], maxUsd: 1.5, dataset: SMALL, log: () => {} })).rejects.toMatchObject({ code: 'run_cap_too_high' });
  });
  it('a cap breach stops the run (usd_cap_reached): no result, no report, the run marked cap_reached in the durable ledger', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'pay-bench-'));
    const ledgerFile = path.join(dir, 'paid-ledger.json');
    // a reviewer whose capped client refuses on the first review (what capLlmClient does when cap.fits() is false)
    const createReviewer = async ({ onStop }) => ({ enqueue: (_job, cb) => { onStop('cap'); cb({ status: 'skipped', reason: 'stopped' }); }, status: () => ({ queued: 0, inFlight: 0, done: 0, skipped: 1, capRefused: 1 }), stop: async () => {} });
    const writeReport = vi.fn();
    await expect(runBenchmark({ seeds: [9801], configs: ['rules_agent'], maxUsd: 0.5, dataset: SMALL, ledgerFile, runId: 'PBR-CAPTEST', deps: { createReviewer, writeReport, safetyHooks: () => null, capShared: async () => [] }, log: () => {} })).rejects.toMatchObject({ code: 'usd_cap_reached' });
    expect(writeReport).not.toHaveBeenCalled();
    expect(readLedger(ledgerFile).runs['PBR-CAPTEST-rules_agent'].status).toBe('cap_reached');
  }, 600000);
  it('writeBenchmarkReport refuses an incomplete report and an existing file (write-once)', () => {
    const file = path.join(mkdtempSync(path.join(tmpdir(), 'pay-bench-')), 'r.json');
    expect(() => writeBenchmarkReport({ complete: false }, { file })).toThrow(/benchmark_incomplete/);
    expect(existsSync(file)).toBe(false);
    writeBenchmarkReport({ complete: true }, { file });
    expect(() => writeBenchmarkReport({ complete: true }, { file })).toThrow(/held_out_spent/);
  });
  it('refuses spent / intelligence held-out seeds and a write outside the benchmark seeds; the CLI prints usage only', async () => {
    await expect(runBenchmark({ seeds: [1701], configs: ['rules'], log: () => {} })).rejects.toMatchObject({ code: 'seed_not_allowed' });
    await expect(runBenchmark({ seeds: [9801], configs: ['rules'], write: true, log: () => {} })).rejects.toMatchObject({ code: 'write_requires_benchmark_seeds' });
    const out = [];
    expect(await main(['--help'], { log: (m) => out.push(m) })).toBe(0);
    expect(out.join('\n')).toMatch(/--max-usd/);
    expect(BENCHMARK_CONFIG.version).toBe('pay-benchmark-v1');
  });
});
```

`backend/evaluation/payments/__tests__/benchmark-paid.test.js` (no database mock: it only builds the paid reviewer; the agent is never run):

```js
import { describe, it, expect } from 'vitest';
import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { createBenchmarkReviewer } from '../benchmark.js';
import { FileUsdCap } from '../paid-ledger.js';

describe('the paid reviewer is capped on every provider attempt (ruling 19)', () => {
  it('an attempt whose worst case does not fit is refused, stops the reviewer and never reaches the provider', async () => {
    const calls = [];
    const fake = { enabled: true, model: 'gpt-4o-mini', client: { maxRetries: 3, timeout: 1 }, async _callOpenAI() { calls.push(1); return { content: '{}', inputTokens: 10, outputTokens: 10 }; }, async complete() { return null; } };
    const cap = new FileUsdCap({ file: path.join(mkdtempSync(path.join(tmpdir(), 'pay-bench-')), 'l.json'), runId: 'PBR-UNIT', maxUsd: 0.000001 });
    const stops = [];
    const reviewer = await createBenchmarkReviewer({ getDb: () => null, cap, llmClient: fake, onStop: (r) => stops.push(r) });
    await expect(fake._callOpenAI('gpt-4o-mini', 0, 'system', 'user', { maxTokens: 100 })).rejects.toThrow(/cap/);
    expect(calls).toEqual([]);
    expect(stops).toEqual(['cap']);
    expect(fake.client.maxRetries).toBe(0);                       // SDK retries off while capped
    await reviewer.stop({ timeoutMs: 0 });
  });
  it('refuses without a cap', async () => {
    await expect(createBenchmarkReviewer({ getDb: () => null, cap: null })).rejects.toMatchObject({ code: 'cap_required' });
  });
});
```

- [ ] **Step 2: Run them to verify they fail**

Run: `npx vitest run backend/evaluation/payments/__tests__/paid-ledger.test.js backend/evaluation/payments/__tests__/benchmark.test.js backend/evaluation/payments/__tests__/benchmark-paid.test.js`
Expected: FAIL (modules missing).

- [ ] **Step 3: The ledger** — `backend/evaluation/payments/paid-ledger.js`:

```js
// backend/evaluation/payments/paid-ledger.js
/**
 * Durable paid cap for the P4 benchmark (plan P4 ruling 18; R5). The UsdCap interface capLlmClient uses (fits / record /
 * spentUsd / maxUsd; evaluation/safety/classifier/generate-training.js:41-49) over a synchronous, fsync'd JSON ledger: every
 * record() is on disk before it returns (write to <file>.tmp, fsync, rename), so a crash or a restart continues from the
 * recorded spend. fits() refuses when this run's spend + the attempt's worst case exceeds the run cap ($1.00) or the ledger's
 * P4 total + worst case exceeds $2.00. capLlmClient reserves each attempt's worst case before the call and settles to the
 * reported usage afterwards (capped-llm.js:55-80), so the ledger never under-records an attempt.
 */
import { openSync, writeSync, fsyncSync, closeSync, renameSync, readFileSync, mkdirSync, existsSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

export const PAID_LEDGER_PATH = fileURLToPath(new URL('./reports/benchmark/paid-ledger.json', import.meta.url));
export const RUN_CAP_USD = 1.00;
export const P4_TOTAL_CAP_USD = 2.00;
const RUN_ID_RE = /^PBR-[A-Za-z0-9_-]{1,60}$/;
const err = (code) => Object.assign(new Error(code), { code });
const r9 = (x) => Math.round(x * 1e9) / 1e9;

export function readLedger(file = PAID_LEDGER_PATH) {
  if (!existsSync(file)) return { version: 'pay-paid-ledger-v1', totalUsd: 0, runs: {} };
  const doc = JSON.parse(readFileSync(file, 'utf8'));
  if (doc?.version !== 'pay-paid-ledger-v1' || !Number.isFinite(doc.totalUsd) || typeof doc.runs !== 'object') throw err('ledger_invalid');
  return doc;
}

function writeLedger(file, doc) {
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  const fd = openSync(tmp, 'w');
  try { writeSync(fd, JSON.stringify(doc, null, 2) + '\n'); fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(tmp, file);
}

export class FileUsdCap {
  constructor({ file = PAID_LEDGER_PATH, runId, maxUsd = RUN_CAP_USD, totalCapUsd = P4_TOTAL_CAP_USD, now = () => new Date().toISOString(), config = null }) {
    if (!RUN_ID_RE.test(String(runId))) throw err('run_id_invalid');
    if (!(Number(maxUsd) > 0) || Number(maxUsd) > RUN_CAP_USD) throw err('run_cap_too_high');
    Object.assign(this, { file, runId, maxUsd: Number(maxUsd), totalCapUsd, now });
    this.doc = readLedger(file);
    if (!this.doc.runs[runId]) { this.doc.runs[runId] = { spentUsd: 0, startedAt: now(), status: 'running', config }; writeLedger(file, this.doc); }
  }
  get spentUsd() { return this.doc.runs[this.runId].spentUsd; }
  get totalUsd() { return this.doc.totalUsd; }
  fits(usd) { return r9(this.spentUsd + usd) <= this.maxUsd && r9(this.doc.totalUsd + usd) <= this.totalCapUsd; }
  record(usd) {
    const run = this.doc.runs[this.runId];
    const next = Math.max(0, r9(run.spentUsd + Number(usd || 0)));
    this.doc.totalUsd = Math.max(0, r9(this.doc.totalUsd + (next - run.spentUsd)));
    run.spentUsd = next;
    run.updatedAt = this.now();
    writeLedger(this.file, this.doc);
  }
  finish(status) { this.doc.runs[this.runId].status = String(status).slice(0, 40); this.doc.runs[this.runId].finishedAt = this.now(); writeLedger(this.file, this.doc); }
}
```

- [ ] **Step 4: The frozen configuration** — `backend/evaluation/payments/config/pay-benchmark-v1.json`:

```json
{
  "version": "pay-benchmark-v1",
  "note": "Frozen before any benchmark run (plan P4 ruling 17). Seeds 1801-1806 are evaluated once per configuration (write-once).",
  "seeds": [1801, 1802, 1803, 1804, 1805, 1806],
  "dataset": { "buyers": 150, "merchants": 20, "minutes": 60, "historyDays": 14 },
  "frozen": { "weightsVersion": "pay-weights-v0", "actionsVersion": "pay-actions-v2", "campaignVersion": "pay-campaign-v1", "featuresVersion": "pay-features-v1", "model": "pay-risk-v1 (staging ONNX, sha256 from meta.json)" },
  "posture": "enforced: the four TS-PAY action policies at block in a private registry; TS-PAY-MODEL at block only in rules_model and all",
  "analystPolicy": "submit_manual",
  "networkThresholds": [
    { "program": "Visa Acquirer Monitoring Program (VAMP, 2025)", "metric": "dispute and fraud ratio", "threshold": null, "verification": "unverified", "note": "From general knowledge, not a repository source; the 2025 program replaced VDMP/VFMP. Verify against the current Visa rules before use." },
    { "program": "Visa Dispute Monitoring Program (VDMP, legacy) standard threshold", "metric": "chargeback rate and count per month", "threshold": { "rate": 0.009, "count": 100 }, "verification": "unverified", "note": "From general knowledge, not a repository source. Verify before use." },
    { "program": "Mastercard Excessive Chargeback Program (ECP) excessive threshold", "metric": "chargeback rate and count per month", "threshold": { "rate": 0.015, "count": 100 }, "verification": "unverified", "note": "From general knowledge, not a repository source. Verify before use." }
  ]
}
```

- [ ] **Step 5: The benchmark** — `backend/evaluation/payments/benchmark.js` (implement every function; the skeleton names the decisions):

```js
// backend/evaluation/payments/benchmark.js
/**
 * Isolated payments benchmark (spec §8; plan P4 rulings 17-19; R5). For each configuration and seed: a fresh plan on a private
 * in-memory db, the REAL ingestion + prevention (private registry at the enforced posture, PRIVATE_CONTROLS, OFFLINE_BREAKER,
 * the P2 3-D Secure counterfactual), the staging ONNX scored in process (shadow unless TS-PAY-MODEL is at block), campaign
 * intelligence on a memory counter store and a memory graph (off in rules_no_campaign), and in the paid configurations a
 * sandboxed grey-zone agent behind a hard, durable cap. Chargebacks of authorized checkouts go through the REAL P3 dispute
 * pipeline (submit_manual, simulated issuer). Nothing reads or writes Postgres, Kafka, Redis, Neo4j or Triton; the paid path
 * talks only to the LLM provider through the capped client. Reports carry counts, rates and versions only, are written only
 * by a complete run on the benchmark seeds, and only once per configuration.
 */
import { writeFileSync, existsSync, mkdirSync, readFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { randomBytes } from 'crypto';
import { planFor } from './datasets.js';
import { replayPaymentsPlan, REPLAY_PREVENTION_TIMEOUT_MS } from './replay.js';
import { privateRegistry, outcomeRow, PRIVATE_CONTROLS, OFFLINE_BREAKER, PREVENTION_DISCLOSURES } from './prevention-eval.js';
import { runDisputeEpisode } from './dispute-eval.js';
import { onnxLookupScorer } from './onnx-scoring.js';
import { createEpisodeIntelligence, tickEvery } from './intelligence-eval.js';
import { FileUsdCap, RUN_CAP_USD, PAID_LEDGER_PATH } from './paid-ledger.js';
import { EVAL_SECRET, PAY_BENCHMARK_SEEDS, PAY_SPENT_HELD_OUT_RANGES, PAY_INTELLIGENCE_HELD_OUT_SEEDS, PAY_TRAINING_SPLITS } from './seeds.js';
import { createPaymentsPrevention } from '../../services/payments/prevention.js';
import { PAYMENTS_WEIGHTS } from '../../services/payments/scoring.js';
import { PAYMENTS_MODEL_POLICY } from '../../services/payments/policies/payments-pack.js';
import { ACTIONS_CONFIG } from '../../services/payments/actions-config.js';
import { CAMPAIGN_CONFIG } from '../../services/payments/campaigns/config.js';
import { loadModelMeta, STAGING_DIR } from '../../services/payments/model/model-meta.js';
import { queryAllByRun } from '../../agents/core/account-security/fields.js';

export const BENCHMARK_VERSION = 'pay-benchmark-v1';
export const BENCHMARK_CONFIG = Object.freeze(JSON.parse(readFileSync(new URL('./config/pay-benchmark-v1.json', import.meta.url), 'utf8')));
export const CONFIGS = Object.freeze(['rules', 'rules_no_campaign', 'rules_model', 'rules_agent', 'all']);
export const FREE_CONFIGS = Object.freeze(['rules', 'rules_no_campaign', 'rules_model']);
export const PAID_CONFIGS = Object.freeze(['rules_agent', 'all']);
export const BENCHMARK_REVIEW = Object.freeze({ maxPerRun: 8, maxPerHour: 100, callsPerMinute: 30, queueMax: 50 });
const SETUP = Object.freeze({
  rules: { model: 'shadow', campaigns: true, agent: false }, rules_no_campaign: { model: 'shadow', campaigns: false, agent: false },
  rules_model: { model: 'block', campaigns: true, agent: false }, rules_agent: { model: 'shadow', campaigns: true, agent: true }, all: { model: 'block', campaigns: true, agent: true }
});
const REPORT_DIR = fileURLToPath(new URL('./reports/benchmark/', import.meta.url));
export const reportPathFor = (config) => path.join(REPORT_DIR, `pay-benchmark-${config}-1801-1806.json`);
const err = (code, m = code) => Object.assign(new Error(m), { code });
const NEVER = new Set([...PAY_SPENT_HELD_OUT_RANGES, ...PAY_INTELLIGENCE_HELD_OUT_SEEDS, ...Object.values(PAY_TRAINING_SPLITS).flatMap(s => s.seeds)]);
```

Required behaviour (each covered by the tests above or by an extra case the implementer adds):
  - `createBenchmarkReviewer({ getDb, cap, llmClient = null, onStop })`: refuse without a cap (`cap_required`); dynamic-import `LLMClient`, `capLlmClient`, `createBenchCostTracker`, `sandboxAgent`, `sandboxLlmClient`, `PaymentsGreyReviewAgent`, `boundedTools`, `PaymentsGreyReviewer`, `REVIEW_DEFAULTS`, `buildReviewContext`, `SafetyBudget`, `SafetyRateLimiter`, `CheckoutStore`, `ScoreStore`, `modelPricing`; `llm = llmClient ?? new LLMClient({ agentId: REVIEW_AGENT_ID })` (fresh; the shared singleton is never capped here); refuse `agent_llm_disabled` / `agent_llm_unpriced`; `const capped = capLlmClient(llm, cap, { onStop: (r) => { onStop(r); void reviewer?.stop({ timeoutMs: 0 }); } })`; `const agent = new PaymentsGreyReviewAgent()`; `sandboxAgent(agent, { tools: {}, memory: [], kb: [] }, { llmClient: llm, costTracker })`; then re-attach the seven bounded tools (`for (const [name, description, handler] of boundedTools()) agent.tools.set(name, { ...(agent.tools.get(name) || { name, description }), handler })`) because `sandboxAgent` replaced every handler with a fixture and the bounded tools read only the in-memory review context; `agent.agentJudge` gets `sandboxLlmClient(llm, { costTracker })` if present; the reviewer: `new PaymentsGreyReviewer({ getAgent: () => agent, budget: new SafetyBudget({ dailyCapUsd: cap.maxUsd, redisProvider: () => null, keyPrefix: 'bench:payments_review' }), limiter: new SafetyRateLimiter({ perMinute: BENCHMARK_REVIEW.callsPerMinute }), costProbe: () => costTracker.getAgentCost(REVIEW_AGENT_ID)?.totalCostUsd ?? 0, enabled: true, config: { ...REVIEW_DEFAULTS, ...BENCHMARK_REVIEW, lateReconcileMs: 0, dailyBudgetUsd: cap.maxUsd }, buildContext: (job) => buildReviewContext({ checkouts: new CheckoutStore({ getDb }), scores: new ScoreStore({ getDb }), checkoutId: job.checkoutId, raw: job.raw }), log: () => {} })`; expose `capRefused` via `capped.stats.refused` in `status()`.
  - `capSharedClients(cap, onStop)`: copy ATO-4's (`evaluation/ato/benchmark.js:357-379`): cap `getLLMClient()` and `getAgentJudge()?.llmClient` when enabled, private tracker, `promptTracking = false`, return undo functions (restored in `finally`).
  - `runBenchmarkEpisode({ seed, config, dataset, meta, cap = null, onStop, deps })`: `planFor(seed, dataset)`; `const { scorer, stats: modelStats } = await onnxLookupScorer({ plan, fixture, meta })`; `const registry = await privateRegistry('enforced'); await registry.register({ ...PAYMENTS_MODEL_POLICY, mode: SETUP[config].model });` (the registry is private and in memory: `prevention-eval.js:42-54`); intelligence from `createEpisodeIntelligence({ getDb, enabled: SETUP[config].campaigns })` (created inside the prevention factory, which receives the replay's `getDb`); reviewer only for agent configurations; replay with `prevention: ({ getDb, clock }) => createPaymentsPrevention({ getDb, getRegistry: () => registry, getControls: () => PRIVATE_CONTROLS, getAudit: () => null, reviewer, config: ACTIONS_CONFIG, clock, log: () => {}, breaker: OFFLINE_BREAKER })`, `model: scorer`, `intelligence`, `onBeforeIngest: tickEvery(...)`; for agent configurations wait for the reviewer to go idle (`status().queued === 0 && status().inFlight === 0`, polled every 250 ms, bounded by `REPLAY_PREVENTION_TIMEOUT_MS`; timeout → `benchmark_incomplete`) and then `drainPasses`; if the cap refused anything (`onStop` fired) throw `usd_cap_reached` immediately (no metrics, no report); rows = `outcomeRow(...)` per committed checkout plus `pattern`, `labelId`, `persona`, `reasonCodes` (union of the checkout's action reason codes); chargebacks: `runDisputeEpisode({ seed, policy: BENCHMARK_CONFIG.analystPolicy, dataset, disputeFilter: (d) => authorized.has(d.checkoutId) })` with `authorized` = rows with `authorized === true`; campaigns from the episode db (`CampaignStore`), counted attack / false / mixed as in Task 9; model stats `vectorMismatches` (a non-zero value makes the episode incomplete), `modelRaised` (records with `model_raise`), `modelWouldRaise`; reviewer stats when present.
  - `benchmarkMetrics(episodes, { config })` → `{ detectionByPattern: { <pattern>: { labels, detected, rate } }, fraudBlockedUsd: { total, observed, simulated }, threeDsPer1000Legit: { all, netNew }, falseDeclines: { count, per1000, usd }, chargebackRate: { chargebacks, authorizedApproved, rate, byPattern }, disputeWinRate: { decided, won, rate, decidedBy: 'simulated_issuer' }, reviewLoadPer1000, model: {…}, campaigns: {…}, reviewer: {…} }` — a label is detected when any of its checkouts is `stopped` or routed to `review`; false declines are benign checkouts the issuer approved and a decline / hold stopped (P2 definition, A4); rates rounded to 4 decimals, USD to 2; no id anywhere.
  - `runBenchmark({ seeds = PAY_BENCHMARK_SEEDS, configs = FREE_CONFIGS, maxUsd = 0, write = false, dataset = BENCHMARK_CONFIG.dataset, ledgerFile = PAID_LEDGER_PATH, runId = `PBR-${randomBytes(4).toString('hex')}`, log = console.log, deps = {} })` (`deps` = `{ createReviewer = createBenchmarkReviewer, writeReport = writeBenchmarkReport, safetyHooks = async () => (await import('../../agents/core/safety/index.js')).getAgentSafetyHooks(), capShared = capSharedClients }`, injectable for tests only): validate configs; refuse a seed in `NEVER` (`seed_not_allowed`); refuse `write` unless `seeds` equal `PAY_BENCHMARK_SEEDS` (`write_requires_benchmark_seeds`) and refuse a configuration whose report already exists (`held_out_spent`) BEFORE any work; for paid configurations require `maxUsd > 0` (`paid_requires_max_usd`) and `maxUsd <= RUN_CAP_USD` (`run_cap_too_high`), refuse when `getAgentSafetyHooks()` returns hooks (`safety_hooks_present`), create one `FileUsdCap({ file: ledgerFile, runId, maxUsd, config })` per configuration (its own run id `${runId}-${config}`), cap the shared clients for the duration and restore them in `finally`, `cap.finish('complete' | 'cap_reached' | 'failed')`; free configurations never construct a cap or import the LLM modules (test: the LLM client module is not imported on the free path — `vi.mock('../../../agents/core/llm-client.js', () => { throw new Error('llm imported') })` in a dedicated test file is acceptable). The report: `{ version, config, seeds, complete: true, frozen: { …BENCHMARK_CONFIG.frozen, modelSha256: meta.sha256, bandsModel: meta.bands }, metrics, model, campaigns, reviewer, paid: { maxUsd, spentUsd, capRefused }, networkThresholds: BENCHMARK_CONFIG.networkThresholds, disclosures: [...PREVENTION_DISCLOSURES codes, 'simulated_data_only', 'issuer_decisions_simulated', 'agent_escalated_by_platform_calibrator_pol_004'], limitations: [model card limitations (copied from the staging card, every entry), 'Six seeds; per-pattern detection counts are small.', 'The grey-zone agent reviews at most 8 grey checkouts per seed (cost cap): agent rows measure a sample, not every grey checkout.'] }`; `writeBenchmarkReport(report, { file })` refuses `!complete` and an existing file.
  - `benchmark-cli.js` (`--configs`, `--seeds`, `--max-usd`, `--write`, `--triton-parity`; unknown flags rejected; `--help` prints usage with no side effect). `--triton-parity` (controller only, 14b) scores the episode vectors of the first seed through `createTritonModelScorer` (`TRITON_URL`) as well and fails when the max absolute probability difference exceeds 1e-5 (ATO-4 precedent). `package.json`: `"payments:benchmark": "node backend/evaluation/payments/benchmark-cli.js",`.

- [ ] **Step 6: Run the tests and a free smoke benchmark**

Run:
```bash
npx vitest run backend/evaluation/payments/__tests__/paid-ledger.test.js backend/evaluation/payments/__tests__/benchmark.test.js backend/evaluation/payments/__tests__/benchmark-paid.test.js
npm run payments:benchmark -- --seeds 9801 --configs rules,rules_no_campaign,rules_model
```
Expected: PASS; the CLI prints one summary line per configuration (detection, fraud USD blocked, 3-D Secure per 1,000, false declines, chargeback rate, win rate) and writes nothing. Then the full Node unit command.

- [ ] **Step 7: Commit**

```bash
git add backend/evaluation/payments/paid-ledger.js backend/evaluation/payments/config/pay-benchmark-v1.json backend/evaluation/payments/benchmark.js backend/evaluation/payments/benchmark-cli.js backend/evaluation/payments/intelligence-eval.js backend/evaluation/payments/__tests__/paid-ledger.test.js backend/evaluation/payments/__tests__/benchmark.test.js backend/evaluation/payments/__tests__/benchmark-paid.test.js package.json
git commit -m "feat(payments): isolated benchmark (five configurations, six metrics, unverified network thresholds) with a durable paid ledger and a sandboxed agent path

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 11: Governance — payments fairness (decline and 3-D Secure rates by country, card type, account age), PCI DSS and card-network coverage, the pay-risk-v1 model card and the TS-PAY policy cards

**Implementer:** sonnet.

**Files:**
- Modify: `backend/agents/core/safety/governance/fairness.js` (`:87-129`: `dimensions` option, subject counting), `backend/agents/core/safety/governance/frameworks.js` (`:113-147`: two catalogues)
- Modify: `backend/services/trust-safety/governance/fairness-runner.js` (`:27`, `:34-46`, `:75-81`), `backend/services/trust-safety/governance/extensions.js` (`:33-37`)
- Create: `backend/services/payments/governance/fairness-source.js`, `coverage-payments.js`, `extension.js`, `fairness-cli.js`
- Modify: `backend/gateway/server.js` (`:492`, `:1213-1216`), `package.json` (`payments:fairness`)
- Test: `backend/services/payments/__tests__/payments-governance.test.js` (create); modify `backend/agents/core/safety/__tests__/fairness.test.js`, `backend/agents/core/safety/__tests__/coverage.test.js`, `label-wall.test.js`

**Interfaces:**
- Consumes: `computeFairness`, `ageBand`, `UNKNOWN` (`fairness.js:44-129`); `FRAMEWORKS`, `u()` (`frameworks.js:11,130`); `buildCoverageMatrix({ frameworks, mappings, policies, controls, notes })` (`coverage-matrix.js:9`); `registerGovernanceExtension`, `extensionFairnessScopes`; `runFairnessCli` (`fairness-runner.js:85`); `paymentsModelCards` (Task 5); `PAYMENTS_MODEL_POLICY_ID`, `PAYMENTS_POLICY_IDS`; `killSwitchOn` (`services/ato/constants.js:56`, already imported by the payments executor); `rowData` (`fields.js`).
- Produces:
  - `computeFairness(checks, { rates, dimensions })` (defaults unchanged: `DIMENSIONS`, subjects = `sellerId`); a check may carry `subjectId` (counted instead of `sellerId`).
  - `runFairnessAudit` passes the scope's `dimensions`; scopes may carry `dimensions`; `extensionFairnessScopes()` returns `{ load, rates, dimensions }`.
  - Frameworks `pci_dss` and `card_network_rules` (all items `unverified` unless Task 0 step 5 verified them).
  - `loadPaymentsChecks(getDb, { windowStart, windowEnd, limit })`, `PAYMENTS_FAIRNESS_RATES = ['three_ds', 'decline', 'actioned']`, `PAYMENTS_FAIRNESS_DIMENSIONS = ['country', 'card_type', 'account_age']`; `PAYMENTS_CONTROLS`, `PAYMENTS_COVERAGE`, `PAYMENTS_NOTES`; `paymentsGovernanceExtension`.

- [ ] **Step 1: Write the failing tests**

Add to `backend/agents/core/safety/__tests__/fairness.test.js`:

```js
describe('dimensions and subjects (plan P4 ruling 20; additive, defaults pinned)', () => {
  const mk = (i, over = {}) => ({ sellerId: `S${i % 7}`, at: '2026-12-10T12:00:00.000Z', wouldBe: i % 3 ? [] : ['three_ds'], effective: [], groups: { country: i % 2 ? 'US' : 'DE', card_type: i % 4 ? 'credit' : 'prepaid', account_age: 'y2_plus', language: 'en' }, ...over });
  it('default dimensions and subject field are unchanged', () => {
    const r = computeFairness(Array.from({ length: 60 }, (_, i) => mk(i)));
    expect(Object.keys(r.dimensions)).toEqual(['language', 'country', 'account_age']);
  });
  it('a dimension list and subjectId are honoured; the minimum cell counts distinct subjects', () => {
    const checks = Array.from({ length: 60 }, (_, i) => mk(i, { sellerId: undefined, subjectId: `B${i % 4}` }));
    const r = computeFairness(checks, { rates: ['three_ds', 'actioned'], dimensions: ['country', 'card_type'] });
    expect(Object.keys(r.dimensions)).toEqual(['country', 'card_type']);
    expect(r.dimensions.country.groups.every(g => g.status === 'insufficient_data')).toBe(true);   // 4 subjects < 5
  });
});
```

(`computeFairness` publishes `dimensions[dim] = { reference, referenceSize, insufficientGroups, groups: [...] }`, `fairness.js:134-135`.)

Add to `backend/agents/core/safety/__tests__/coverage.test.js`:

```js
it('P4 catalogues: PCI DSS and card-network rules exist, every item unverified unless a source says otherwise, no invented sub-requirement numbers', () => {
  const pci = FRAMEWORKS.find(f => f.key === 'pci_dss');
  const net = FRAMEWORKS.find(f => f.key === 'card_network_rules');
  expect(pci.items.map(i => i.id)).toEqual(['3', '6', '7', '8', '10', '12']);
  expect(net.items.map(i => i.id)).toEqual(['VISA-VAMP', 'MC-ECP', 'EMV-3DS-LIABILITY']);
  for (const i of [...pci.items, ...net.items]) expect(i.verification).toBe('unverified');
  expect(pci.items.every(i => /^\d{1,2}$/.test(i.id))).toBe(true);
});
```

`backend/services/payments/__tests__/payments-governance.test.js`:

```js
import { describe, it, expect } from 'vitest';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';
import { loadPaymentsChecks, PAYMENTS_FAIRNESS_RATES, PAYMENTS_FAIRNESS_DIMENSIONS } from '../governance/fairness-source.js';
import { PAYMENTS_COVERAGE, PAYMENTS_CONTROLS } from '../governance/coverage-payments.js';
import { paymentsGovernanceExtension } from '../governance/extension.js';
import { buildCoverageMatrix } from '../../../agents/core/safety/governance/coverage-matrix.js';
import { PAYMENTS_PACK } from '../policies/payments-pack.js';
import { computeFairness } from '../../../agents/core/safety/governance/fairness.js';

const W = { windowStart: '2026-12-03T00:00:00.000Z', windowEnd: '2026-12-10T00:00:00.000Z' };
async function seeded() {
  const db = fakeQueryDb();
  for (let i = 0; i < 40; i++) {
    const id = `CHK-FAIR${String(i).padStart(3, '0')}`;
    await db.insert('pay_checkouts', 'checkout_id', id, { checkoutId: id, eventId: `PCE-${id}`, ts: `2026-12-0${4 + (i % 5)}T10:00:00.000Z`, buyerId: `BYR-FAIR${'ABCDEFGHIJ'[i % 10]}AAAA`, accountCountry: i % 2 ? 'US' : 'DE', accountCreatedAt: '2025-01-01T00:00:00.000Z', cardType: i % 3 ? 'credit' : 'prepaid', runId: 'PSIM-F', simulated: true });
    if (i % 4 === 0) await db.insert('pay_actions', 'action_id', `PAC-${i}`, { actionId: `PAC-${i}`, checkoutId: id, policyId: 'TS-PAY-3DS', outcome: 'would_have', ts: `2026-12-0${4 + (i % 5)}T10:00:00.000Z` });
    if (i % 10 === 0) await db.insert('pay_actions', 'action_id', `PAD-${i}`, { actionId: `PAD-${i}`, checkoutId: id, policyId: 'TS-PAY-DECLINE', outcome: 'executed', ts: `2026-12-0${4 + (i % 5)}T10:00:00.000Z` });
  }
  return db;
}

describe('payments fairness source (ruling 20)', () => {
  it('one check per committed checkout; rates from actions; groups country / card type / account age; nothing published but buckets', async () => {
    const db2 = await seeded();
    const r = await loadPaymentsChecks(() => db2, W);
    expect(r.checks).toHaveLength(40);
    const c = r.checks.find(x => x.wouldBe.includes('three_ds'));
    expect(Object.keys(c.groups).sort()).toEqual(['account_age', 'card_type', 'country']);
    expect(r.checks.filter(x => x.effective.includes('decline'))).toHaveLength(4);
    expect(PAYMENTS_FAIRNESS_RATES).toEqual(['three_ds', 'decline', 'actioned']);
    const out = computeFairness(r.checks, { rates: PAYMENTS_FAIRNESS_RATES, dimensions: PAYMENTS_FAIRNESS_DIMENSIONS });
    expect(JSON.stringify(out)).not.toMatch(/BYR-|CHK-/);
    expect(db2.calls.filter(x => x.op === 'query').every(x => /data->>'ts' >= \? AND data->>'ts' < \?/.test(x.where))).toBe(true);
  });
});

describe('coverage and cards (ruling 21)', () => {
  it('every TS-PAY policy (TS-PAY-MODEL included) and every payments control is mapped: no unmapped_subject', () => {
    const policies = PAYMENTS_PACK.policies.map(p => ({ ...p, version: 1 }));
    const m = buildCoverageMatrix({ mappings: PAYMENTS_COVERAGE, policies, controls: PAYMENTS_CONTROLS, notes: [] });
    expect(m.errors).toEqual([]);                       // no unmapped_subject, unknown_subject or unknown_framework_item (coverage-matrix.js:15-28)
    for (const p of PAYMENTS_PACK.policies) expect(PAYMENTS_COVERAGE.some(x => x.subject.id === p.policyId)).toBe(true);
  });
  it('the extension offers the payments fairness scope and a model card whose status follows TS-PAY-MODEL (forced shadow on the kill switch)', () => {
    expect(paymentsGovernanceExtension.fairnessScope).toMatchObject({ scope: 'payments', rates: PAYMENTS_FAIRNESS_RATES, dimensions: PAYMENTS_FAIRNESS_DIMENSIONS });
    const reg = { get: () => ({ mode: 'shadow' }) };
    const r = paymentsGovernanceExtension.modelCards({ registry: reg, controls: { isKillSwitchOn: () => true } });
    expect(r.cards.length + r.unavailable.length).toBe(1);
    if (r.cards.length) expect(r.cards[0].status).toMatch(/forced/);
  });
});
```

- [ ] **Step 2: Run them to verify they fail**

Run: `npx vitest run backend/agents/core/safety/__tests__/fairness.test.js backend/agents/core/safety/__tests__/coverage.test.js backend/services/payments/__tests__/payments-governance.test.js`
Expected: FAIL.

- [ ] **Step 3: Core fairness (additive)** — in `computeFairness` (`fairness.js:87`): `const dims = Array.isArray(config.dimensions) && config.dimensions.length ? config.dimensions : DIMENSIONS;` and iterate `dims` instead of `DIMENSIONS`; add `const subjectOf = (c) => c.subjectId ?? c.sellerId;` and replace `list.map(c => c.sellerId)` (`:99`) with `list.map(subjectOf)`. Exclude `dimensions` from the stored `config` echo if the result embeds the config (keep the echo's existing keys only). Update the header comment ("distinct subjects (sellers by default)").

- [ ] **Step 4: Frameworks** — in `frameworks.js`, after `SP_800_63B` (`:128`):

```js
// Payments P4 (plan ruling 21): no PCI DSS or card-network source is in the repository, so every identifier is 'unverified'
// unless the controller verified it against the primary source (.superpowers/sdd/2026-12-19-payments-4-intelligence/
// coverage-sources.md). Only PCI DSS principal requirement numbers are used (no sub-requirement numbers); network items are
// program names with catalogue ids of our own, never rule numbers.
const PCI_DSS = [
  u('3', 'Protect Stored Account Data'), u('6', 'Develop and Maintain Secure Systems and Software'),
  u('7', 'Restrict Access to System Components and Cardholder Data by Business Need to Know'),
  u('8', 'Identify Users and Authenticate Access to System Components'), u('10', 'Log and Monitor All Access to System Components and Cardholder Data'),
  u('12', 'Support Information Security with Organizational Policies and Programs')
];
const CARD_NETWORK_RULES = [
  u('VISA-VAMP', 'Visa Acquirer Monitoring Program (dispute and fraud monitoring)'),
  u('MC-ECP', 'Mastercard Excessive Chargeback Program'),
  u('EMV-3DS-LIABILITY', 'EMV 3-D Secure authentication and the fraud liability shift')
];
```

and append to `FRAMEWORKS`:

```js
  { key: 'pci_dss', name: 'PCI DSS', version: 'v4.0.1 (unverified)', scope: 'selected principal requirements relevant to stored card data and fraud operations',
    source: { note: 'Not verified offline: requirement numbers and titles are marked unverified until checked against the PCI SSC document library (see coverage-sources.md). No sub-requirement numbers are used.' }, items: PCI_DSS },
  { key: 'card_network_rules', name: 'Card network rules (programs)', version: 'unverified', scope: 'program names only; catalogue ids are internal, not network rule numbers',
    source: { note: 'Not verified offline: program names from general knowledge; verify against current Visa, Mastercard and EMVCo publications (see coverage-sources.md).' }, items: CARD_NETWORK_RULES }
```

If Task 0 step 5 produced `coverage-sources.md`, flip exactly the listed ids to `v(...)` with the published title, and add `url` and `retrieved` to the framework's `source`.

- [ ] **Step 5: Runner and extensions (additive)** — `fairness-runner.js`: `fairnessScopes` keeps the marketplace entry (`dimensions: null`); `runFairnessAudit` reads `const dimensions = def.dimensions ?? null;` and calls `computeFairness(checks, { ...(rates ? { rates } : {}), ...(dimensions ? { dimensions } : {}) })`; `totals.sellers` counts `new Set(checks.map(c => c.subjectId ?? c.sellerId)).size`; `publishScopedSource` is used for every non-marketplace scope (payments sources report `events` / `actions` like ATO); `USAGE` lists `--scope marketplace|ato|payments` and the scope line. `extensions.js` `extensionFairnessScopes`: `out[scope] = { load, rates, dimensions: e.fairnessScope.dimensions ?? null }`.

- [ ] **Step 6: Payments governance modules**

`backend/services/payments/governance/fairness-source.js`:

```js
// backend/services/payments/governance/fairness-source.js
/**
 * Payments checks for fairness audits (plan P4 ruling 20; R6). One check per committed checkout in [windowStart, windowEnd):
 * wouldBe = the three_ds / decline actions recorded for it (any outcome), effective = those executed. Subject = the paying
 * account (in process only: the runner buckets everything before it is stored or served). Groups: the account country stored
 * on the checkout, the stored card type, and the core age band of the stored account createdAt at the checkout ts. Both reads
 * bound ts in the WHERE clause and are capped at `limit` (truncated flagged). Label-blind.
 */
import { ageBand, UNKNOWN } from '../../../agents/core/safety/governance/fairness.js';
import { rowData } from '../../../agents/core/account-security/fields.js';
import { PAYMENTS_POLICY_IDS as P } from '../policies/payments-pack.js';

export const PAYMENTS_FAIRNESS_RATES = Object.freeze(['three_ds', 'decline', 'actioned']);
export const PAYMENTS_FAIRNESS_DIMENSIONS = Object.freeze(['country', 'card_type', 'account_age']);
const RATE_OF = Object.freeze({ [P.THREE_DS]: 'three_ds', [P.DECLINE]: 'decline' });
const POLICY_BY_RATE = Object.freeze({ three_ds: P.THREE_DS, decline: P.DECLINE });
const WHERE = "data->>'ts' >= ? AND data->>'ts' < ?";
const CARD_TYPES = new Set(['credit', 'debit', 'prepaid']);

export async function loadPaymentsChecks(getDb, { windowStart, windowEnd, limit = 20000 }) {
  const db = getDb();
  const inWindow = (r) => r && typeof r.ts === 'string' && r.ts >= windowStart && r.ts < windowEnd;
  const coRows = await db.query('pay_checkouts', WHERE, [windowStart, windowEnd], limit);
  const checkouts = coRows.map(rowData).filter(c => inWindow(c) && c.eventId);
  const actRows = await db.query('pay_actions', WHERE, [windowStart, windowEnd], limit);
  const actions = actRows.map(rowData).filter(a => inWindow(a) && Object.hasOwn(RATE_OF, a.policyId));
  const byCheckout = new Map();
  for (const a of actions) { const l = byCheckout.get(a.checkoutId) ?? []; l.push(a); byCheckout.set(a.checkoutId, l); }
  const sorted = (xs) => [...new Set(xs)].sort();
  const checks = checkouts.sort((a, b) => a.ts.localeCompare(b.ts)).map((c) => {
    const acts = byCheckout.get(c.checkoutId) ?? [];
    return {
      subjectId: c.buyerId, at: c.ts, source: 'payments', policyId: P.THREE_DS, policyByRate: POLICY_BY_RATE,
      wouldBe: sorted(acts.map(a => RATE_OF[a.policyId])), effective: sorted(acts.filter(a => a.outcome === 'executed').map(a => RATE_OF[a.policyId])),
      groups: { country: /^[A-Za-z]{2}$/.test(String(c.accountCountry)) ? c.accountCountry.toUpperCase() : UNKNOWN, card_type: CARD_TYPES.has(c.cardType) ? c.cardType : UNKNOWN, account_age: ageBand(c.accountCreatedAt, c.ts) }
    };
  });
  return { checks, source: { events: checks.length, actions: actions.length, sellersMissing: 0, truncated: coRows.length >= limit || actRows.length >= limit, windowStart, windowEnd } };
}
```

`backend/services/payments/governance/coverage-payments.js`:

```js
// backend/services/payments/governance/coverage-payments.js — payments policies and controls mapped to the framework catalogue
// (plan P4 ruling 21; R6). Tuple: [frameworkKey, itemId, 'covers' | 'partial', note]. PCI DSS and card-network identifiers are
// unverified unless the catalogue says otherwise.
const C = 'pci_dss', N = 'card_network_rules', R = 'nist_ai_rmf';
const map = (kind, id, items) => ({ subject: { kind, id }, items });

export const PAYMENTS_CONTROLS = Object.freeze([
  { controlId: 'CTL-PAY-NO-PAN', name: 'No PAN anywhere: card tokens, keyed fingerprints and digit-free keyed hashes; PAN guard at ingestion', module: 'agents/core/payment-risk/pan-guard.js' },
  { controlId: 'CTL-PAY-SCORER', name: 'Deterministic, versioned checkout scoring (features.json, weights files)', module: 'agents/core/payment-risk/scorer.js' },
  { controlId: 'CTL-PAY-LABEL-WALL', name: 'Ground truth never visible to detection (label wall test)', module: 'services/payments/simulator/ground-truth-store.js' },
  { controlId: 'CTL-PAY-DISPUTES', name: 'Representment packets cite stored facts only; analyst approval with per-reviewer tokens', module: 'agents/core/payment-risk/representment.js' },
  { controlId: 'CTL-PAY-LEDGER', name: 'Balanced, idempotent loss postings through the existing ledger', module: 'services/payments/disputes/ledger-adapter.js' },
  { controlId: 'CTL-PAY-CAMPAIGNS', name: 'Cross-account campaign detection on keyed infrastructure (Redis counters, Neo4j graph)', module: 'services/payments/campaigns/service.js' },
  { controlId: 'CTL-PAY-MODEL-DRIFT', name: 'pay-risk-v1 shadow scoring with PSI drift monitoring', module: 'services/payments/model/model-scorer.js' }
]);

export const PAYMENTS_COVERAGE = Object.freeze([
  map('policy', 'TS-PAY-3DS', [[N, 'EMV-3DS-LIABILITY', 'partial', 'a challenge on grey checkouts; liability carrier recorded on every record']]),
  map('policy', 'TS-PAY-DECLINE', [[N, 'VISA-VAMP', 'partial', 'declining critical checkouts limits fraud that becomes disputes'], [N, 'MC-ECP', 'partial', 'fewer fraud chargebacks']]),
  map('policy', 'TS-PAY-VELOCITY-HOLD', [[N, 'VISA-VAMP', 'partial', 'card-testing and BIN-attack velocity holds']]),
  map('policy', 'TS-PAY-REVIEW', [[N, 'MC-ECP', 'partial', 'manual review before fulfilment on high checkouts']]),
  map('policy', 'TS-PAY-MODEL', [[R, 'MEASURE 2.4', 'partial', 'model drift (PSI) monitored in production'], [R, 'MEASURE 2.5', 'partial', 'held-out evaluation on fresh seeds and whole held-out campaigns'], [R, 'MANAGE 2.4', 'partial', 'shadow until a human promotes it; the kill switch forces shadow']]),
  map('control', 'CTL-PAY-NO-PAN', [[C, '3', 'partial', 'no PAN is generated or stored; tokens and keyed hashes only'], [C, '7', 'partial', 'card views are admin-only and masked']]),
  map('control', 'CTL-PAY-SCORER', [[C, '6', 'partial', 'versioned, tested scoring code']]),
  map('control', 'CTL-PAY-LABEL-WALL', [[R, 'MEASURE 2.5', 'partial', 'evaluation labels never reach detection']]),
  map('control', 'CTL-PAY-DISPUTES', [[N, 'MC-ECP', 'partial', 'representment with cited evidence'], [C, '8', 'partial', 'every money action needs a per-reviewer token']]),
  map('control', 'CTL-PAY-LEDGER', [[C, '10', 'partial', 'every posting audited and balanced'], [C, '12', 'partial', 'analyst-only write-offs and refunds']]),
  map('control', 'CTL-PAY-CAMPAIGNS', [[N, 'VISA-VAMP', 'partial', 'card-testing and ring detection across accounts']]),
  map('control', 'CTL-PAY-MODEL-DRIFT', [[R, 'MEASURE 2.4', 'covers', 'PSI per feature and score shift on an admin route']])
]);

export const PAYMENTS_NOTES = Object.freeze([
  'PCI DSS and card-network identifiers are unverified unless the catalogue marks them verified (no source in the repository); network items are program names, not rule numbers.',
  'Every TS-PAY policy is in shadow unless a human promoted it; coverage describes capability, not enforcement.',
  'Simulated payments data only: no real cardholder data is processed, so PCI DSS mappings describe design intent.'
]);
```

`backend/services/payments/governance/extension.js`:

```js
// backend/services/payments/governance/extension.js — the payments governance extension (plan P4 R6): coverage, controls,
// notes, the payments fairness scope and the pay-risk-v1 card, handed to trust-safety by the gateway (composition root), so
// trust-safety never imports services/payments.
import { PAYMENTS_CONTROLS, PAYMENTS_COVERAGE, PAYMENTS_NOTES } from './coverage-payments.js';
import { loadPaymentsChecks, PAYMENTS_FAIRNESS_RATES, PAYMENTS_FAIRNESS_DIMENSIONS } from './fairness-source.js';
import { paymentsModelCards } from '../model/card.js';
import { PAYMENTS_MODEL_POLICY_ID } from '../policies/payments-pack.js';
import { killSwitchOn } from '../../ato/constants.js';

export const paymentsGovernanceExtension = Object.freeze({
  name: 'payments',
  coverage: PAYMENTS_COVERAGE,
  controls: PAYMENTS_CONTROLS,
  notes: PAYMENTS_NOTES,
  fairnessScope: Object.freeze({ scope: 'payments', load: loadPaymentsChecks, rates: PAYMENTS_FAIRNESS_RATES, dimensions: PAYMENTS_FAIRNESS_DIMENSIONS }),
  modelCards: ({ registry, controls } = {}) => paymentsModelCards({ policyMode: registry?.get?.(PAYMENTS_MODEL_POLICY_ID)?.mode ?? 'unknown', forcedShadow: killSwitchOn(controls) })
});
```

`backend/services/payments/governance/fairness-cli.js` — the composition root of `npm run payments:fairness` (mirror `services/ato/governance/fairness-cli.js`, which is not modified): register `paymentsGovernanceExtension`, call `runFairnessCli({ argv, ...deps })`; the user passes `-- --scope payments`. `package.json`: `"payments:fairness": "node backend/services/payments/governance/fairness-cli.js",`.

- [ ] **Step 7: Gateway** — `server.js`: import `paymentsGovernanceExtension` next to the ATO one (`:379`); after `:492` add `registerGovernanceExtension(paymentsGovernanceExtension);   // Payments P4: coverage, controls, fairness scope and the pay-risk-v1 card`; after `:1215` add `startFairnessAudits({ store: fairnessStore, scope: 'payments', run: () => runFairnessAudit({ getDb: getDbOps, store: fairnessStore, actor: 'fairness-scheduler', scope: 'payments' }) });` and update the log line to `(marketplace, ATO and payments scopes)`.

- [ ] **Step 8: Run the tests**

Run: `npx vitest run backend/agents/core/safety/__tests__/fairness.test.js backend/agents/core/safety/__tests__/coverage.test.js backend/services/payments/__tests__/payments-governance.test.js backend/services/trust-safety/__tests__ backend/services/ato/__tests__/ato-governance.test.js`
Expected: PASS (ATO's governance tests unchanged). Then the full Node unit command.

- [ ] **Step 9: Commit**

```bash
git add backend/agents/core/safety/governance/fairness.js backend/agents/core/safety/governance/frameworks.js backend/services/trust-safety/governance/fairness-runner.js backend/services/trust-safety/governance/extensions.js backend/services/payments/governance backend/gateway/server.js package.json backend/agents/core/safety/__tests__/fairness.test.js backend/agents/core/safety/__tests__/coverage.test.js backend/services/payments/__tests__/payments-governance.test.js
git commit -m "feat(payments): fairness by country, card type and account age; PCI DSS and network-rule coverage (unverified); pay-risk-v1 and TS-PAY cards

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---
### Task 12: The intelligence API — admin campaign routes (list, detail, graph; key prefixes only), open stored-report routes (benchmark, held-out evaluation), and the Overview counts

**Implementer:** opus.

**Files:**
- Create: `backend/services/payments/intelligence/api.js`, `backend/services/payments/intelligence/overview.js`, `backend/services/payments/intelligence/benchmark-reports.js`
- Modify: `backend/services/payments/api.js` (`/overview` `:104-135`), `backend/gateway/server.js` (mount before `:960`)
- Test: `backend/services/payments/__tests__/api-intelligence.test.js` (create); modify `label-wall.test.js:12`

**Interfaces:**
- Consumes: `CampaignStore` (Task 1), `CAMPAIGN_ID_RE`, `INFRA_KEY_RE`, `infraKindOf`; `infraKeysOf`, `storedKeySource` (Task 7); `CheckoutStore`, `ScoreStore`; `requireSafetyAdminRead` (`trust-safety/api/admin-auth.js`), `intParam`, `enumParam`, `sinceOf`, `safeCode`, `BadQuery`, `MAX_HOURS` (exported once by `services/payments/api.js`, P3 amendment A3); `isMissingIntelligenceTable`; `CONFIGS` (Task 10: import the constant list only through `benchmark-reports.js`'s own copy of the allowed file names — production never imports `evaluation/**`).
- Produces:
  - `createPaymentsIntelligenceRouter({ getDb, getRuntime, adminRead, now, reportsDir })` mounted at `/api/payments/risk/intelligence`: admin `GET /campaigns?hours&status&limit&offset`, `GET /campaigns/:campaignId`, `GET /campaigns/:campaignId/graph`; open `GET /benchmark/reports`, `GET /benchmark/reports/:config`, `GET /evaluation/reports`.
  - `campaignView(c)`, `campaignDetailView(c)`, `keyPrefix(key) → '<4-char prefix><12 letters>'` (16 characters, never the full 28).
  - `summarizeIntelligence({ scores, active, closed24h, truncated }) → { model: { scored, unavailable, byBand: { low, grey, high } }, campaigns: { active, closed24h, accountsInActive }, truncated }` (counts only).
  - `/api/payments/risk/overview` gains `intelligence` (null on error, `intelligenceMigrationRequired: true` when 029 is missing).
  - `benchmark-reports.js`: `BENCHMARK_REPORT_FILES` (the five `pay-benchmark-<config>-1801-1806.json` names), `INTELLIGENCE_REPORT_FILES` (`pay-intelligence-held-out-1701-1706.json`, `pay-intelligence-calibration.json`), `readReport(dir, name) → whitelisted view | null`, `REPORT_MAX_BYTES = 512 * 1024`.

- [ ] **Step 1: Write the failing test** — `backend/services/payments/__tests__/api-intelligence.test.js`:

```js
// Plan P4 rulings 14, 28 (R8): admin routes show key prefixes only; open routes carry counts, codes and stored reports only.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import express from 'express';
import { mkdtempSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';
import { createPaymentsIntelligenceRouter, keyPrefix } from '../intelligence/api.js';
import { summarizeIntelligence } from '../intelligence/overview.js';
import { CampaignStore } from '../campaigns/store.js';
import { campaignIdFor } from '../../../agents/core/payment-risk/campaign-ids.js';
import { createKeyedHasher } from '../../../agents/core/payment-risk/hashing.js';
import { infraKeysOf, storedKeySource } from '../campaigns/keys.js';
import { TEST_KEY } from './helpers/events.js';

const hasher = createKeyedHasher(TEST_KEY);
const NOW = Date.parse('2026-12-10T12:00:00.000Z');
const co = (i) => ({ checkoutId: `CHK-API${i}`, eventId: `PCE-API${i}`, ts: '2026-12-10T11:00:00.000Z', runId: 'PSIM-A', simulated: true, buyerId: `BYR-API${'ABCDE'[i]}AAAAAA`, cardFingerprint: 'cfp_' + 'abcde'[i].repeat(32), deviceKey: 'dvk_' + 'abcde'[i].repeat(32), ipKey: 'ipk_' + 'a'.repeat(32), bin: '990001', shippingHash: 'adr_' + 'd'.repeat(32) });
let base, server, db, id;
const get = (p, token) => fetch(`${base}${p}`, { headers: token ? { 'X-Safety-Admin-Token': token } : {} }).then(async r => ({ status: r.status, body: await r.json() }));

beforeAll(async () => {
  db = fakeQueryDb();
  const rows = [0, 1, 2].map(co);
  for (const r of rows) await db.insert('pay_checkouts', 'checkout_id', r.checkoutId, r);
  const keys = rows.map(r => infraKeysOf(hasher, storedKeySource(r)));
  id = campaignIdFor(keys[0].shipping);
  await new CampaignStore({ getDb: () => db }).upsert({ campaignId: id, status: 'ACTIVE', version: 'pay-campaign-v1', keyId: hasher.keyId, members: keys.map(k => ({ key: k.account, runId: 'PSIM-A' })), infrastructure: [{ kind: 'shipping', key: keys[0].shipping }], seedKinds: ['shipping'], checkouts: rows.map(r => ({ checkoutId: r.checkoutId, runId: 'PSIM-A' })), firstSeenAt: '2026-12-10T11:00:00.000Z', lastSeenAt: '2026-12-10T11:00:00.000Z', detectedAt: '2026-12-10T11:05:00.000Z', updatedAt: '2026-12-10T11:05:00.000Z', simulated: true });
  const dir = mkdtempSync(path.join(tmpdir(), 'pay-reports-'));
  writeFileSync(path.join(dir, 'pay-benchmark-rules-1801-1806.json'), JSON.stringify({ version: 'pay-benchmark-v1', config: 'rules', seeds: [1801], complete: true, frozen: { weightsVersion: 'pay-weights-v0' }, metrics: { falseDeclines: { count: 2, per1000: 1.5, usd: 100 } }, networkThresholds: [{ program: 'x', verification: 'unverified' }], disclosures: ['simulated_data_only'], limitations: ['a'], secret: 'BYR-LEAK', extra: { checkoutId: 'CHK-LEAK' } }));
  writeFileSync(path.join(dir, 'pay-benchmark-all-1801-1806.json'), 'x'.repeat(600 * 1024));
  const app = express();
  const rt = { intelligence: { hasher }, campaignsStatus: { enabled: true } };
  app.use('/api/payments/risk/intelligence', createPaymentsIntelligenceRouter({ getDb: () => db, getRuntime: () => rt, adminRead: (req, res, next) => (req.get('X-Safety-Admin-Token') === 'ok' ? next() : res.status(401).json({ success: false, adminRequired: true })), now: () => NOW, reportsDir: { benchmark: dir, intelligence: dir } }));
  server = await new Promise(r => { const s = app.listen(0, () => r(s)); });
  base = `http://127.0.0.1:${server.address().port}/api/payments/risk/intelligence`;
});
afterAll(() => new Promise(r => server.close(r)));

describe('admin campaign routes', () => {
  it('need the admin token', async () => {
    for (const p of ['/campaigns', `/campaigns/${id}`, `/campaigns/${id}/graph`]) expect((await get(p)).status).toBe(401);
  });
  it('list / detail / graph show 16-character key prefixes only, never a full key, a buyer id or a stored hash', async () => {
    const list = await get('/campaigns?hours=720', 'ok');
    expect(list.body.data.campaigns[0]).toMatchObject({ campaignId: id, memberCount: 3, seedKinds: ['shipping'] });
    const detail = await get(`/campaigns/${id}`, 'ok');
    const graph = await get(`/campaigns/${id}/graph`, 'ok');
    expect(graph.body.data.links.length).toBe(3);
    const text = JSON.stringify([list.body, detail.body, graph.body]);
    expect(text).not.toMatch(/pi[acdibs]_[a-p]{24}/);
    expect(text).not.toMatch(/BYR-|cfp_|dvk_|ipk_|adr_|990001/);
    expect(keyPrefix('pis_' + 'a'.repeat(24))).toBe('pis_' + 'a'.repeat(12));
  });
  it('validates ids and query parameters; an unknown id is 404', async () => {
    expect((await get('/campaigns/PCX-1', 'ok')).status).toBe(400);
    expect((await get('/campaigns?hours=99999', 'ok')).status).toBe(400);
    expect((await get(`/campaigns/${'PCX-' + 'A'.repeat(16)}`, 'ok')).status).toBe(404);
  });
});

describe('open stored reports', () => {
  it('list and read whitelisted report fields; oversize and unknown names are refused', async () => {
    const list = await get('/benchmark/reports');
    expect(list.body.data.reports.map(r => r.config)).toEqual(['rules']);
    const r = await get('/benchmark/reports/rules');
    expect(r.body.data).toMatchObject({ config: 'rules', complete: true });
    expect(JSON.stringify(r.body)).not.toMatch(/BYR-|CHK-LEAK|secret/);
    expect((await get('/benchmark/reports/all')).status).toBe(404);
    expect((await get('/benchmark/reports/..%2Fpaid-ledger')).status).toBe(404);
  });
});

describe('overview counts', () => {
  it('counts only', () => {
    const s = summarizeIntelligence({ scores: [{ model: { status: 'ok', band: 'grey' } }, { model: { status: 'unavailable' } }, {}], active: [{ memberCount: 3 }], closed24h: [{}] });
    expect(s).toEqual({ model: { scored: 1, unavailable: 1, byBand: { low: 0, grey: 1, high: 0 } }, campaigns: { active: 1, closed24h: 1, accountsInActive: 3 }, truncated: false });
  });
});
```

- [ ] **Step 2: Run it to verify it fails**

Run: `npx vitest run backend/services/payments/__tests__/api-intelligence.test.js`
Expected: FAIL (module missing).

- [ ] **Step 3: Views and router** — `backend/services/payments/intelligence/api.js`:

```js
// backend/services/payments/intelligence/api.js
/**
 * Payments P4 intelligence routes (plan P4 rulings 14, 28; R8). Admin read token: campaigns (list, detail, graph). Infra keys
 * leave only as 16-character prefixes (`pis_` + 12 letters); members likewise; checkout ids are shown in the admin detail only.
 * The graph is derived on demand from the campaign's stored checkouts (at most 100 getById reads) with the runtime's hasher:
 * links member prefix -> infrastructure prefix for the campaign's own infrastructure only. Open: stored report files
 * (whitelisted fields). Errors are codes; no WebSocket event; read-only.
 */
import express from 'express';
import { CAMPAIGN_ID_RE } from '../../../agents/core/payment-risk/campaign-ids.js';
import { infraKindOf } from '../../../agents/core/payment-risk/hashing.js';
import { requireSafetyAdminRead } from '../../trust-safety/api/admin-auth.js';
import { intParam, enumParam, sinceOf, safeCode, BadQuery, MAX_HOURS } from '../api.js';
import { isMissingIntelligenceTable } from '../tables.js';
import { CheckoutStore } from '../stores.js';
import { CampaignStore, CAMPAIGN_STATUSES } from '../campaigns/store.js';
import { infraKeysOf, storedKeySource } from '../campaigns/keys.js';
import { listReports, readReport, BENCHMARK_REPORT_FILES, INTELLIGENCE_REPORT_FILES, REPORTS_DIR } from './benchmark-reports.js';

export const keyPrefix = (key) => (typeof key === 'string' && infraKindOf(key) ? key.slice(0, 16) : null);
const infraView = (i) => ({ kind: i.kind, prefix: keyPrefix(i.key) });
export const campaignView = (c) => ({
  campaignId: c.campaignId, status: c.status, closedReason: c.closedReason ?? null, supersededBy: c.supersededBy ?? null, version: c.version,
  memberCount: c.memberCount, checkoutCount: c.checkoutCount, seedKinds: [...(c.seedKinds || [])], infrastructure: (c.infrastructure || []).map(infraView),
  firstSeenAt: c.firstSeenAt, lastSeenAt: c.lastSeenAt, detectedAt: c.detectedAt, simulated: c.simulated === true
});
export const campaignDetailView = (c) => ({ ...campaignView(c), members: (c.members || []).map(m => keyPrefix(m.key)), checkoutIds: (c.checkouts || []).map(x => x.checkoutId), runIds: [...(c.runIds || [])] });

export function createPaymentsIntelligenceRouter({ getDb, getRuntime, adminRead = requireSafetyAdminRead(), now = Date.now, reportsDir = REPORTS_DIR }) {
  const router = express.Router();
  const store = () => new CampaignStore({ getDb });
  const fail = (res, err) => {
    if (err instanceof BadQuery) return res.status(400).json({ success: false, error: err.message });
    if (isMissingIntelligenceTable(err)) return res.status(503).json({ success: false, error: 'Payments campaigns table missing: apply migration 029', migrationRequired: true });
    return res.status(500).json({ success: false, error: `payments_api_error:${safeCode(err)}` });
  };
  const idOf = (req) => { if (!CAMPAIGN_ID_RE.test(String(req.params.campaignId))) throw new BadQuery('invalid campaignId'); return req.params.campaignId; };

  router.get('/campaigns', adminRead, async (req, res) => {
    try {
      const hours = intParam(req.query, 'hours', 168, 1, MAX_HOURS);
      const status = enumParam(req.query, 'status', CAMPAIGN_STATUSES);
      const limit = intParam(req.query, 'limit', 50, 1, 200);
      const offset = intParam(req.query, 'offset', 0, 0, 300);
      const { campaigns, truncated } = await store().listSince({ sinceIso: sinceOf(hours, now()), status, limit: Math.min(500, offset + limit) });
      res.json({ success: true, data: { hours, status, limit, offset, truncated, campaigns: campaigns.slice(offset, offset + limit).map(campaignView) } });
    } catch (err) { fail(res, err); }
  });

  router.get('/campaigns/:campaignId', adminRead, async (req, res) => {
    try {
      const c = await store().get(idOf(req));
      if (!c) return res.status(404).json({ success: false, error: 'campaign_not_found' });
      res.json({ success: true, data: campaignDetailView(c) });
    } catch (err) { fail(res, err); }
  });

  router.get('/campaigns/:campaignId/graph', adminRead, async (req, res) => {
    try {
      const c = await store().get(idOf(req));
      if (!c) return res.status(404).json({ success: false, error: 'campaign_not_found' });
      const hasher = getRuntime?.()?.intelligence?.hasher;
      if (!hasher) return res.status(503).json({ success: false, error: 'campaigns_off' });
      const infra = new Set((c.infrastructure || []).map(i => i.key));
      const members = new Set((c.members || []).map(m => m.key));
      const checkouts = new CheckoutStore({ getDb });
      const links = new Map();
      for (const x of (c.checkouts || []).slice(0, 100)) {
        const row = await checkouts.get(x.checkoutId);
        if (!row) continue;
        const k = infraKeysOf(hasher, storedKeySource(row));
        if (!members.has(k.account)) continue;
        for (const v of Object.values(k)) if (v && infra.has(v)) links.set(`${k.account}|${v}`, { member: keyPrefix(k.account), infra: keyPrefix(v) });
      }
      res.json({ success: true, data: {
        nodes: [...[...members].map(m => ({ id: keyPrefix(m), kind: 'account' })), ...(c.infrastructure || []).map(i => ({ id: keyPrefix(i.key), kind: i.kind }))],
        links: [...links.values()].slice(0, 500)
      } });
    } catch (err) { fail(res, err); }
  });

  router.get('/benchmark/reports', (_req, res) => {
    try { res.json({ success: true, data: { reports: listReports(reportsDir.benchmark, BENCHMARK_REPORT_FILES) } }); } catch (err) { fail(res, err); }
  });
  router.get('/benchmark/reports/:config', (req, res) => {
    const name = BENCHMARK_REPORT_FILES[String(req.params.config)];
    const r = name ? readReport(reportsDir.benchmark, name) : null;
    if (!r) return res.status(404).json({ success: false, error: 'report_not_found' });
    res.json({ success: true, data: r });
  });
  router.get('/evaluation/reports', (_req, res) => {
    try { res.json({ success: true, data: { reports: listReports(reportsDir.intelligence, INTELLIGENCE_REPORT_FILES) } }); } catch (err) { fail(res, err); }
  });

  return router;
}
```

`backend/services/payments/intelligence/benchmark-reports.js`:

```js
// backend/services/payments/intelligence/benchmark-reports.js — the stored P4 report files served on open routes (plan P4
// ruling 28): a fixed allow-list of file names (no path from the request), a size cap, not a symlink, JSON only, and a field
// whitelist (versions, counts, rates, codes, the verbatim disclosure / limitation strings up to 20 entries of 400 printable
// characters each; `limitationsTruncated` flags any cut). Never cached when missing; nothing else from the file is served.
import { readFileSync, lstatSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

export const REPORT_MAX_BYTES = 512 * 1024;
export const REPORTS_DIR = Object.freeze({
  benchmark: fileURLToPath(new URL('../../../evaluation/payments/reports/benchmark/', import.meta.url)),
  intelligence: fileURLToPath(new URL('../../../evaluation/payments/reports/intelligence/', import.meta.url))
});
export const BENCHMARK_REPORT_FILES = Object.freeze(Object.fromEntries(['rules', 'rules_no_campaign', 'rules_model', 'rules_agent', 'all'].map(c => [c, `pay-benchmark-${c}-1801-1806.json`])));
export const INTELLIGENCE_REPORT_FILES = Object.freeze({ held_out: 'pay-intelligence-held-out-1701-1706.json', calibration: 'pay-intelligence-calibration.json' });
const PRINTABLE = /^[\x20-\x7E]{0,400}$/;
const ID_LIKE = /\b(BYR|CHK|PCX|PSIM|PCE)-|\bpi[acdibs]_|\b(cfp|dvk|ipk|adr|ctok)_/;

function numbersOnly(v, depth = 0) {
  if (v === null || typeof v === 'number' || typeof v === 'boolean') return v;
  if (typeof v === 'string') return v.length <= 80 && !ID_LIKE.test(v) ? v : undefined;
  if (depth >= 5 || typeof v !== 'object') return undefined;
  if (Array.isArray(v)) return v.slice(0, 50).map(x => numbersOnly(x, depth + 1)).filter(x => x !== undefined);
  const out = {};
  for (const [k, x] of Object.entries(v)) { if (!/^[A-Za-z0-9_]{1,40}$/.test(k)) continue; const y = numbersOnly(x, depth + 1); if (y !== undefined) out[k] = y; }
  return out;
}
const texts = (xs) => { const ok = (Array.isArray(xs) ? xs : []).filter(s => typeof s === 'string' && PRINTABLE.test(s) && !ID_LIKE.test(s)); return { list: ok.slice(0, 20), truncated: ok.length > 20 || (Array.isArray(xs) && ok.length < xs.length) }; };

export function readReport(dir, name) {
  try {
    const file = path.join(dir, name);
    const st = lstatSync(file);
    if (!st.isFile() || st.size > REPORT_MAX_BYTES) return null;
    const r = JSON.parse(readFileSync(file, 'utf8'));
    const lim = texts(r.limitations);
    const dis = texts(r.disclosures);
    return {
      version: typeof r.version === 'string' ? r.version.slice(0, 40) : null, config: typeof r.config === 'string' ? r.config.slice(0, 40) : null,
      seeds: Array.isArray(r.seeds) ? r.seeds.filter(Number.isInteger).slice(0, 20) : [], complete: r.complete === true, heldOut: r.heldOut === true,
      frozen: numbersOnly(r.frozen ?? {}), metrics: numbersOnly(r.metrics ?? {}), model: numbersOnly(r.model ?? {}), campaigns: numbersOnly(r.campaigns ?? {}), boost: numbersOnly(r.boost ?? {}),
      reviewer: numbersOnly(r.reviewer ?? {}), paid: numbersOnly(r.paid ?? {}), networkThresholds: numbersOnly(r.networkThresholds ?? []),
      disclosures: dis.list, limitations: lim.list, limitationsTruncated: lim.truncated || dis.truncated
    };
  } catch { return null; }
}

export function listReports(dir, files) {
  return Object.entries(files).map(([key, name]) => { const r = readReport(dir, name); return r ? { key, config: r.config ?? key, version: r.version, complete: r.complete, seeds: r.seeds } : null; }).filter(Boolean);
}
```

- [ ] **Step 4: Overview counts** — `backend/services/payments/intelligence/overview.js`:

```js
// backend/services/payments/intelligence/overview.js — Overview counts for P4 (R8: counts only; no id, no key, no amount).
export function summarizeIntelligence({ scores = [], active = [], closed24h = [], truncated = false }) {
  const byBand = { low: 0, grey: 0, high: 0 };
  let scored = 0;
  let unavailable = 0;
  for (const s of scores) {
    if (!s?.model) continue;
    if (s.model.status === 'ok' && Object.hasOwn(byBand, s.model.band)) { scored++; byBand[s.model.band]++; } else unavailable++;
  }
  return { model: { scored, unavailable, byBand }, campaigns: { active: active.length, closed24h: closed24h.length, accountsInActive: active.reduce((n, c) => n + (Number.isFinite(c.memberCount) ? c.memberCount : 0), 0) }, truncated: truncated === true };
}
```

In `services/payments/api.js` `/overview` (`:107-131`), inside the cached builder after the disputes block:

```js
        // Plan P4 (R8): model and campaign COUNTS only; any error degrades to null, a missing 029 table is flagged.
        let intelligence = null;
        let intelligenceMigrationRequired = false;
        try {
          const store = new CampaignStore({ getDb });
          const [active, closed] = await Promise.all([store.listActive(), store.listClosedSince(new Date(now() - 24 * 3600e3).toISOString())]);
          intelligence = summarizeIntelligence({ scores: s.scores, active, closed24h: closed, truncated: s.truncated });
        } catch (err) { intelligenceMigrationRequired = isMissingIntelligenceTable(err); }
```

and add `intelligence, ...(intelligenceMigrationRequired ? { intelligenceMigrationRequired: true } : {})` to the returned object. Extend the existing overview privacy test (`api.test.js`, the open-route scan) so the scan covers the new `intelligence` key.

- [ ] **Step 5: Mount** — `server.js`, before the `/api/payments/risk` mount (`:960`): `app.use('/api/payments/risk/intelligence', createPaymentsIntelligenceRouter({ getDb: getDbOps, getRuntime: getPaymentsRuntime }));   // Payments P4: admin campaigns (key prefixes), open stored reports` with its import next to `:382`. CORS already covers the prefix (`isPaymentsRiskPath`). `label-wall.test.js`: add `'intelligence/api.js', 'intelligence/overview.js', 'intelligence/benchmark-reports.js'`.

- [ ] **Step 6: Run the tests**

Run: `npx vitest run backend/services/payments/__tests__/api-intelligence.test.js backend/services/payments/__tests__/api.test.js backend/services/payments/__tests__/overview.test.js backend/services/payments/__tests__/label-wall.test.js backend/gateway/__tests__/safety-cors.test.js`
Expected: PASS. Then the full Node unit command.

- [ ] **Step 7: Commit**

```bash
git add backend/services/payments/intelligence backend/services/payments/api.js backend/gateway/server.js backend/services/payments/__tests__/api-intelligence.test.js backend/services/payments/__tests__/api.test.js backend/services/payments/__tests__/label-wall.test.js
git commit -m "feat(payments): intelligence API (admin campaigns with key prefixes, open stored reports) and Overview counts

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 13: UI — Campaigns (admin, key prefixes), Benchmark (stored reports), the Overview intelligence card, the fairness card label

**Implementer:** sonnet.

**Files:**
- Create: `src/components/payments/intelligence/intelligenceFormat.js`, `src/components/payments/intelligence/CampaignGraph.jsx`, `src/components/payments/intelligence/IntelligenceCard.jsx`, `src/pages/payments/Campaigns.jsx`, `src/pages/payments/PaymentsBenchmark.jsx`
- Modify: `src/App.jsx` (imports after `:20`, routes after `:240`), `src/components/Layout.jsx` (after `:153`), `src/pages/payments/PaymentsOverview.jsx` (render the card), `src/components/trust-safety/governance/FairnessCard.jsx:8` (`card_type: 'Card type'`)
- Test: `backend/services/payments/__tests__/ui-intelligence-format.test.js` (create)

**Interfaces:**
- Consumes: `paymentsRequest(path, { admin })` (`src/components/payments/paymentsApi.js:5`), `hasAdminToken`, `errorText` (`paymentsFormat.js`), the Task 12 routes and `overview.intelligence`.
- Produces: `INFRA_KIND_LABEL`, `CAMPAIGN_STATUS_CLASS`, `campaignClosedText(c)`, `infraText(i)`, `toGraphData(graph)`, `escapeHtml(s)`, `pct(x)`, `usd(x)`, `benchmarkRows(reports) → [{ config, cells }]`, `METRIC_COLUMNS`; routes `/payments/campaigns`, `/payments/benchmark`; sidebar entries "Payment Campaigns", "Payments Benchmark".

- [ ] **Step 1: Write the failing test** — `backend/services/payments/__tests__/ui-intelligence-format.test.js`:

```js
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { escapeHtml, toGraphData, benchmarkRows, METRIC_COLUMNS, campaignClosedText, infraText, pct, usd, INFRA_KIND_LABEL } from '../../../../src/components/payments/intelligence/intelligenceFormat.js';

const read = (rel) => readFileSync(new URL(`../../../../src/${rel}`, import.meta.url), 'utf8');
const FILES = ['components/payments/intelligence/CampaignGraph.jsx', 'components/payments/intelligence/IntelligenceCard.jsx', 'pages/payments/Campaigns.jsx', 'pages/payments/PaymentsBenchmark.jsx'];

describe('payments intelligence UI helpers (R8)', () => {
  it('escapes tooltip labels and builds graph data from prefixes only', () => {
    expect(escapeHtml('<b>&"\'')).toBe('&lt;b&gt;&amp;&quot;&#39;');
    const g = toGraphData({ nodes: [{ id: 'pia_aaaaaaaaaaaa', kind: 'account' }, { id: 'pis_bbbbbbbbbbbb', kind: 'shipping' }], links: [{ member: 'pia_aaaaaaaaaaaa', infra: 'pis_bbbbbbbbbbbb' }] });
    expect(g.nodes).toHaveLength(2);
    expect(g.links).toEqual([{ source: 'pia_aaaaaaaaaaaa', target: 'pis_bbbbbbbbbbbb' }]);
    expect(toGraphData(null)).toEqual({ nodes: [], links: [] });
  });
  it('formats rows for every stored configuration and flags unverified thresholds', () => {
    const rows = benchmarkRows([{ config: 'rules', metrics: { fraudBlockedUsd: { total: 1234.5 }, threeDsPer1000Legit: { all: 50.7 }, falseDeclines: { count: 3, per1000: 1.2 }, chargebackRate: { rate: 0.0123 }, disputeWinRate: { rate: 0.31 } } }]);
    expect(rows[0].config).toBe('rules');
    expect(rows[0].cells).toHaveLength(METRIC_COLUMNS.length);
    expect(pct(0.0123)).toBe('1.23%');
    expect(usd(1234.5)).toBe('$1,234.50');
    expect(pct(null)).toBe('—');
    expect(campaignClosedText({ status: 'CLOSED', closedReason: 'superseded', supersededBy: 'PCX-ABCDEFGHIJKLMNOP' })).toMatch(/superseded/);
    expect(infraText({ kind: 'shipping', prefix: 'pis_aaaaaaaaaaaa' })).toBe(`${INFRA_KIND_LABEL.shipping} pis_aaaaaaaaaaaa…`);
  });
  it('pages: no dangerouslySetInnerHTML, no p-6 wrapper, requests through paymentsRequest, tooltips escaped', () => {
    for (const f of FILES) {
      const t = read(f);
      expect(t, f).not.toMatch(/dangerouslySetInnerHTML/);
      expect(t, f).not.toMatch(/className="p-6/);
      expect(t, f).not.toMatch(/fetch\(/);
    }
    expect(read('components/payments/intelligence/CampaignGraph.jsx')).toMatch(/escapeHtml/);
    expect(read('App.jsx')).toMatch(/\/payments\/campaigns/);
    expect(read('App.jsx')).toMatch(/\/payments\/benchmark/);
  });
});
```

- [ ] **Step 2: Run it to verify it fails**

Run: `npx vitest run backend/services/payments/__tests__/ui-intelligence-format.test.js`
Expected: FAIL (module missing).

- [ ] **Step 3: Helpers** — `src/components/payments/intelligence/intelligenceFormat.js`:

```js
// src/components/payments/intelligence/intelligenceFormat.js — pure helpers for the P4 pages (keys arrive as 16-char prefixes).
export const INFRA_KIND_LABEL = { account: 'Account', card: 'Card', device: 'Device', ip: 'IP', shipping: 'Shipping address', bin: 'BIN' }
export const CAMPAIGN_STATUS_CLASS = { ACTIVE: 'bg-red-500/20 text-red-300', CLOSED: 'bg-gray-700 text-gray-300' }
export const escapeHtml = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
export const pct = (x) => (typeof x === 'number' && Number.isFinite(x) ? `${(x * 100).toFixed(2)}%` : '—')
export const usd = (x) => (typeof x === 'number' && Number.isFinite(x) ? `$${x.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : '—')
const num = (x, d = 2) => (typeof x === 'number' && Number.isFinite(x) ? x.toFixed(d) : '—')
export const infraText = (i) => `${INFRA_KIND_LABEL[i?.kind] ?? i?.kind ?? '?'} ${i?.prefix ?? ''}…`
export function campaignClosedText(c) {
  if (c?.status !== 'CLOSED') return ''
  return c.closedReason === 'superseded' ? `Closed: superseded by ${c.supersededBy ?? 'another campaign'}` : 'Closed: no member activity for 24 h'
}
export function toGraphData(graph) {
  if (!graph || !Array.isArray(graph.nodes)) return { nodes: [], links: [] }
  return { nodes: graph.nodes.map(n => ({ id: n.id, kind: n.kind, label: n.id })), links: (graph.links || []).map(l => ({ source: l.member, target: l.infra })) }
}
export const METRIC_COLUMNS = [
  ['Fraud blocked', (m) => usd(m?.fraudBlockedUsd?.total)], ['3-D Secure / 1,000 legit', (m) => num(m?.threeDsPer1000Legit?.all)],
  ['False declines', (m) => `${m?.falseDeclines?.count ?? '—'} (${num(m?.falseDeclines?.per1000)} / 1,000)`], ['Chargeback rate', (m) => pct(m?.chargebackRate?.rate)],
  ['Dispute win rate (simulated issuer)', (m) => pct(m?.disputeWinRate?.rate)]
]
export const benchmarkRows = (reports) => (Array.isArray(reports) ? reports : []).map(r => ({ config: r.config, cells: METRIC_COLUMNS.map(([, f]) => f(r.metrics)) }))
```

- [ ] **Step 4: Components and pages**

`src/components/payments/intelligence/CampaignGraph.jsx`:

```jsx
// src/components/payments/intelligence/CampaignGraph.jsx — one campaign's shared infrastructure (admin). Labels are key prefixes;
// react-force-graph-2d renders nodeLabel as HTML, so every label is escaped.
import { useMemo } from 'react'
import ForceGraph2D from 'react-force-graph-2d'
import { toGraphData, INFRA_KIND_LABEL, escapeHtml } from './intelligenceFormat'

const COLOR = { account: '#60a5fa', card: '#f472b6', device: '#fbbf24', ip: '#a78bfa', shipping: '#34d399' }
export default function CampaignGraph({ graph }) {
  const data = useMemo(() => toGraphData(graph), [graph])
  if (!data.nodes.length) return <p className="text-sm text-gray-500">No graph for this campaign.</p>
  return (
    <div className="h-[420px] overflow-hidden rounded-lg border border-gray-800">
      <ForceGraph2D graphData={data} backgroundColor="#0b0f19" nodeLabel={n => escapeHtml(`${INFRA_KIND_LABEL[n.kind] ?? n.kind} ${n.label}…`)} nodeColor={n => COLOR[n.kind] ?? '#9ca3af'} nodeVal={n => (n.kind === 'account' ? 4 : 8)} linkColor={() => '#4b5563'} />
    </div>
  )
}
```

`src/components/payments/intelligence/IntelligenceCard.jsx` (open; counts only):

```jsx
// src/components/payments/intelligence/IntelligenceCard.jsx — Overview counts for the P4 model and campaigns (open, counts only).
import { BrainCircuit } from 'lucide-react'

export default function IntelligenceCard({ intelligence, migrationRequired }) {
  return (
    <section className="rounded-xl border border-gray-800 bg-gray-900/60 p-4">
      <h2 className="mb-2 flex items-center gap-2 text-sm font-semibold uppercase tracking-wide text-gray-400"><BrainCircuit className="h-4 w-4" />Intelligence (shadow)</h2>
      {migrationRequired ? <p className="text-sm text-gray-500">Apply migration 029 to see campaigns.</p> : !intelligence ? <p className="text-sm text-gray-500">Not available.</p> : (
        <div className="grid grid-cols-2 gap-3 text-sm text-gray-300 md:grid-cols-4">
          <div><div className="text-xs text-gray-500">Model scored</div><div className="text-lg text-white">{intelligence.model.scored}</div></div>
          <div><div className="text-xs text-gray-500">Model grey / high</div><div className="text-lg text-white">{intelligence.model.byBand.grey} / {intelligence.model.byBand.high}</div></div>
          <div><div className="text-xs text-gray-500">Active campaigns</div><div className="text-lg text-white">{intelligence.campaigns.active}</div></div>
          <div><div className="text-xs text-gray-500">Accounts in active campaigns</div><div className="text-lg text-white">{intelligence.campaigns.accountsInActive}</div></div>
          <p className="col-span-full text-[11px] text-gray-500">TS-PAY-MODEL is in shadow: the model score is recorded beside the deterministic score and changes no decision; the campaign boost is capped at grey and changes would-have records only. Model unavailable: {intelligence.model.unavailable}.</p>
        </div>
      )}
    </section>
  )
}
```

`src/pages/payments/Campaigns.jsx`: mirror `src/pages/ato/Campaigns.jsx` (same state machine: status filter, list, selection clears detail / graph / error, `Promise.all` detail + graph) with `paymentsRequest('/intelligence/campaigns?hours=720&limit=100…', { admin: true })`, `paymentsRequest(`/intelligence/campaigns/${id}`, { admin: true })`, `…/graph`; text: "Accounts clustered by shared shipping address, card or device (reshipping rings, card testing). Infrastructure and accounts are shown as keyed-hash prefixes only. Detection never reads ground truth; the boost is capped at grey and, in shadow, changes would-have records only."; members rendered as prefixes followed by `…`, infrastructure via `infraText`, checkout ids as a plain list; `errorText` maps `migrationRequired` to "Apply migration 029 first." and `adminRequired` to the admin-token hint; icon `Network` (lucide-react), colour `text-rose-400`.

`src/pages/payments/PaymentsBenchmark.jsx` (open): fetch `paymentsRequest('/intelligence/benchmark/reports')`, then each `…/benchmark/reports/${config}` and `paymentsRequest('/intelligence/evaluation/reports')` (+ the held-out report when listed); render a table `Configuration | METRIC_COLUMNS…` via `benchmarkRows`, a "Detection by pattern" table (rows = patterns, columns = configurations, `pct(rate)` with `labels` counts), the network thresholds with an `unverified` badge and their note, the frozen versions and model sha (first 12), the paid line (`spent $x of $y`, `capRefused`), and the disclosures and limitations verbatim (with "More limitations in the report file" when `limitationsTruncated`); a held-out evaluation section (model AUC per pattern, campaigns attack / false, benign boosted by persona). Empty state: "No stored benchmark reports yet (14b writes them)." Icon `Gauge`.

`PaymentsOverview.jsx`: render `<IntelligenceCard intelligence={data?.intelligence} migrationRequired={data?.intelligenceMigrationRequired === true} />` after the disputes card. `App.jsx`: `import PaymentCampaigns from './pages/payments/Campaigns'` and `import PaymentsBenchmark from './pages/payments/PaymentsBenchmark'` (the default export of the payments Campaigns page is imported under a payments name, because `App.jsx` already imports the ATO `Campaigns` page); routes `<Route path="/payments/campaigns" element={<PaymentCampaigns />} />`, `<Route path="/payments/benchmark" element={<PaymentsBenchmark />} />`. `Layout.jsx`: `{ name: 'Payment Campaigns', href: '/payments/campaigns' }`, `{ name: 'Payments Benchmark', href: '/payments/benchmark' }`. `FairnessCard.jsx:8`: add `card_type: 'Card type'` to `DIM_LABEL`, and render the dimension buttons from `Object.keys(latest?.dimensions ?? DIM_LABEL)` so a payments audit's `card_type` appears.

- [ ] **Step 5: Run the tests and the build**

Run: `npx vitest run backend/services/payments/__tests__/ui-intelligence-format.test.js backend/services/payments/__tests__/ui-payments-format.test.js && npx vite build`
Expected: PASS; build exit 0. Then the full Node unit command.

- [ ] **Step 6: Commit**

```bash
git add src/components/payments/intelligence src/pages/payments/Campaigns.jsx src/pages/payments/PaymentsBenchmark.jsx src/pages/payments/PaymentsOverview.jsx src/App.jsx src/components/Layout.jsx src/components/trust-safety/governance/FairnessCard.jsx backend/services/payments/__tests__/ui-intelligence-format.test.js
git commit -m "feat(payments): Campaigns and Benchmark pages, Overview intelligence card, card-type fairness label

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---
### Task 14a: Integration test on the production stack, CLAUDE.md "Payments — intelligence (P4)", full unit verification

**Implementer:** opus. Writes the integration test but never runs it (controller only, 14b). Runs the full unit commands, the Python suites and `npx vite build`.

**Files:**
- Create: `backend/services/payments/__tests__/payments-4.integration.js`
- Modify: `CLAUDE.md` (new section after "Payments — disputes & losses (P3)", `CLAUDE.md:1790-1862`), `.env.example` (verify Task 6 lines)

**Interfaces:**
- Consumes: everything above; the gateway guard `__tests__/helpers/gateway-guard.js` (P3 final fix I1); the read-only registry / controls and bus-probe patterns of `payments-2.integration.js:120-140,365-380`; `writeRun` (`simulator/runner.js`), `planRun`, `simRunIdFor`; `countRunRows`, `cleanupRun({ getDb, runId, graph })`; `createTritonModelScorer`, `loadModelMeta(SERVED_DIR)`, `verifyModelFile`; `createRedisCounterStore`, `createVelocityCounters`, `IntelligenceHook`, `CampaignService`, `Neo4jPaymentsGraph`, `CampaignStore`; `createPaymentsRiskRouter`, `createPaymentsIntelligenceRouter`; `runBenchmark` (free, smoke seed, `write: false`).
- Produces: `payments-4.integration.js` (summary lines prefixed `[payments-4]`), the CLAUDE.md section.

- [ ] **Step 1: Write the integration test** — `payments-4.integration.js`. Preconditions checked in `beforeAll` (each failure throws a clear message, nothing is produced first): the gateway guard; `DB_BACKEND=postgres`, `STREAMING_BACKEND=kafka`, `CACHE_BACKEND=redis`, `GRAPH_BACKEND=neo4j`; `pay_campaigns` exists; `TS-PAY-MODEL` exists in shadow ("boot the gateway once on this branch first, then stop it"); `TRITON_URL` set and `/v2/models/pay-risk-v1/ready` answers 200; Redis `PING`; Neo4j `RETURN 1`. Seed `PAYMENTS_IT_SEED` (default **1646**; never a kept run's seed), 60 buyers, 5 existing sellers as merchants, 30 live minutes, 3 history days, all patterns; a test-only hash key (`'c4'.repeat(32)`) so the run's Redis keys and infra keys can never match live ones; own consumer group `payments-ingestion-it4-<tag>`.

  Snapshots at start: policies (`select policy_id, data::text`), capability manifests, controls; whole-table counts of `pay_checkouts`, `pay_scores`, `pay_cards`, `pay_ground_truth`, `pay_actions`, `pay_holds`, `pay_disputes`, `pay_dispute_evidence`, `pay_losses`, `pay_campaigns`, `financial_ledger`, `risk_events`, `cases`, `safety_verdicts`; the full rows of every `pay_campaigns` row NOT of this run; row counts of the three kept runs (`countRunRows`); Redis `DBSIZE`; Neo4j counts of `PayAccount`, `PayInfra`, `AtoAccount`, `AtoInfra`.

  Wiring (in process, exactly as boot does): `scorer = createTritonModelScorer({ env: process.env, meta: loadModelMeta() })` after `verifyModelFile`; `counters = createVelocityCounters({ store: createRedisCounterStore({ getRedis: getRedisClient, isAvailable: isRedisAvailable }) })`; `graph = new Neo4jPaymentsGraph({ getDriver: getNeo4jDriver })`; `service = new CampaignService({ getDb: getDbOps, hasher, graph, store: new CampaignStore({ getDb: getDbOps }), scopeRunId: RUN_ID, log })`; `hook = new IntelligenceHook({ hasher, counters, campaigns: service, config: CAMPAIGN_CONFIG })`; ingestion `createPaymentsIngestion({ getDb: getDbOps, secret: TEST_KEY, groupId, model: scorer, intelligence: hook, riskEventsEnabled: true })`; prevention on the live registry and controls loaded **read-only** (any write throws, `payments-2.integration.js` pattern), no audit sink, no reviewer.

  Cases (each `it`):
  1. **Model beside the score:** every committed checkout has a `pay_scores` row whose deterministic fields (`value`, `band`, `factors`, `weightsVersion`, `featuresVersion`, `computedMs`) are present and a `model` key `{ version: 'pay-risk-v1', value, band, status, reason, ms }`; `status` is `ok` for ≥ 95 % (else a code from the known set); the deterministic band equals a fresh offline replay's band for every checkout (`replayRunBands`, P1 helper); `/status.model` p95 logged.
  2. **Decisions in shadow:** every `pay_actions` row of the run is `would_have`; no reason code `model_raise`; a record's `band` differs from `deterministicBand` only as `low → grey` with `campaign_boost` in its codes; records carrying `model` have `mode: 'shadow'`.
  3. **Redis keys only:** for every checkout, the run's counter keys (`pay:infra:v1:<seed>:<infra key>`, built with the test hasher from the stored rows) that exist have a TTL in (0, window + 60 min] and members matching `INFRA_KEY_RE`; a `SCAN` of `pay:infra:v1:*` keys and of every member of the run's keys finds no `BYR-`, `ctok_`, `cfp_`, `dvk_`, `ipk_`, `adr_`, dotted IPv4 or BIN value.
  4. **Graph:** after `service.tick({ nowIso: plan.windows.anchor })`: `status: 'ok'`; Neo4j has `PayAccount` nodes with `runId = RUN_ID`, every node's property keys ⊆ `{ key, runId, simulated, runIds }` (accounts) or `{ key, kind }` (infra) and every `key` matches `INFRA_KEY_RE`; `AtoAccount` / `AtoInfra` counts unchanged; the reshipping-ring label's mule accounts (evaluation reads the plan: this test may read labels) appear together in one ACTIVE `PCX-` campaign when the plan has ≥ 3 mules sharing one drop (else the test logs why it is not asserted); every run campaign row passes `validateCampaign` and contains no identifier pattern; every non-run `pay_campaigns` row is byte-identical to its start snapshot (ATO-4 15a I1 lesson).
  5. **Routes:** an in-process `createPaymentsRiskRouter` + `createPaymentsIntelligenceRouter` over the test runtime: open `/status` (`model`, `campaigns` components whitelisted) and `/overview` (`intelligence` counts) carry no `CHK-`, `BYR-`, `PSIM-`, `PCX-`, `pi?_`, stored-hash prefix or BIN; admin `/intelligence/campaigns/:id` and `/graph` without the token → 401, with it → 16-character prefixes only (no full 28-character key).
  6. **WebSocket bus:** a probe event arrives; no other event carries the run id, a `CHK-`, `BYR-`, `PCX-` or infra-key value.
  7. **Policies and controls:** 35 rows; the 34 earlier rows byte-identical with the start snapshot (P3's `stripProductionEvidence` for TS-ATO `metrics.production`); `TS-PAY-MODEL` shadow v1; manifests and controls identical.
  8. **Benchmark isolation:** `runBenchmark({ seeds: [9801], configs: ['rules', 'rules_no_campaign', 'rules_model'], dataset: { buyers: 60, merchants: 5, minutes: 30, historyDays: 3 }, write: false })` completes; afterwards the whole-table counts (all 14 tables), Redis `DBSIZE` and the four Neo4j label counts equal their values just before the call.
  9. **Cleanup:** after the ingestion stopped and drained, `cleanupRun({ getDb: getDbOps, runId: RUN_ID, graph })` → `countRunRows` all zero (keys include `pay_campaigns`), `neo4j.deleted > 0`, no `PayAccount` with the run id; whole-table counts back to the start snapshot; the kept runs' `countRunRows` unchanged; Redis keys of the run remain until TTL (logged, test key only).

  `afterAll` safety net: stop ingestion and the service, run the cleanup if a case failed before step 9, close the Neo4j driver and Redis.

- [ ] **Step 2: CLAUDE.md section** — add "## Payments — intelligence (P4)" after the P3 section, in the same style as P1–P3: Spec / plan / ledger line; Scope (shadow model beside the score; TS-PAY-MODEL raise-only at most high; counters + graph + `pay_campaigns`; boost capped at grey; held-out evaluation; isolated benchmark with durable cap; governance; pages; 34 → 35, no mode / containment / control change; $ spent); Migration 029; Model `pay-risk-v1` (input, parity layers, training export and labels, trainer params, bands rule on calibration seeds, artifacts staging vs served, who trained, MLflow, Triton placement and restart, fail-open codes, stored `model` key, drift route); Campaigns (infra keys, counters and thresholds, Redis prefix and TTL, graph labels and seeds, ids, statuses, ACTIVE index, boot / first tick, cleanup semantics, Neo4j cleanup); Boost (rules, codes, reviewer unaffected); Evaluation (commands, seeds, write-once); Benchmark (configurations, metrics, thresholds unverified, ledger, paid sandbox, POL-004 disclosure); Governance (fairness scope / dimensions / CLI / scheduler, coverage catalogues unverified, cards); API; UI; Env; Known limits (at least: simulated data only and leave-one-pattern-out caveat; friendly fraud only through lost disputes; dispute labels from the simulated issuer; drift window in memory; campaign index and graph job single-gateway; the ingest path grows by ≤ timeout + 5 ms; a Triton restart fails both models open briefly; Redis keys expire by TTL only (≤ 7 d + 1 h) and rotating `PAYMENTS_HASH_KEY` re-keys counters, graph and campaigns; Neo4j nodes outside the read window are pruned only by run cleanup; campaign precision on benign lookalikes (14b numbers); PCI DSS / network identifiers and thresholds unverified; the agent configurations measure a capped sample and POL-004 escalation; TS-PAY-MODEL collects no labels (promotion only by override); fairness thin under shadow); Tests (unit, Python, UI, integration with its preconditions and the post-run cleanup of re-ingested integration runs, as P1–P3); and a "Real results (14b)" heading whose bullets 14b fills (no numbers are invented in 14a: the heading carries the list of measurements 14b must record, one bullet each).

- [ ] **Step 3: Verify (no integration run)**

Run:
```bash
npx vitest run   # full suite: compare with the Task 0 baseline, report only NEW failures
<the Node unit command from Global Constraints>
python3 -m pytest backend/ml-training/payments/tests -q
python3 -m pytest backend/ml-training/ato/tests -q
npx vite build
node --check backend/services/payments/__tests__/payments-4.integration.js   # syntax only (the suite itself is controller-run)
```
Expected: unit and Python suites PASS; full vitest equals the baseline (25 failed files / 6 failed tests at P3 end, plus any count recorded in Task 0); build exit 0.

- [ ] **Step 4: Commit**

```bash
git add backend/services/payments/__tests__/payments-4.integration.js CLAUDE.md .env.example
git commit -m "test(payments): P4 integration suite (model, counters, graph, campaigns, isolation, cleanup) and the CLAUDE.md P4 section

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 14b: Live verification (controller only — MLflow training, Triton placement and restart, migration, gateway, Redis, Neo4j, held-out runs, paid benchmark, integration)

**Implementer:** controller only. Never `/mode`, `/rollback`, `PATCH`/`POST /policies`, `POST /auto-demotion/run`, `npm run eval:safety`. Secrets never printed (`.env` read with `grep -q`, or a single `grep '^VAR=' .env | cut -d= -f2-` substitution that is never echoed). Kept runs `PSIM-1616_20261216T2231`, `PSIM-2626_20261217T0337`, `PSIM-3636_20261218T0139` survive every step; the new kept run `PSIM-4646_<ts>` joins them.

- [ ] **Step 1: Preconditions.** Working tree clean at the 14a commit; Task 0 snapshot files present; gateway stopped. `SCRATCH`, `PSQL`, `NEO` as in Task 0. Record HEAD.

- [ ] **Step 2: Migration 029.** Apply `029-payments-intelligence.pg.sql` twice (second run: only "already exists" notices); `\d pay_campaigns` shows the table and 4 indexes + the primary key.

- [ ] **Step 3: Training of record (MLflow) and the sha check.**
```bash
npm run payments:export-training
MLFLOW_TRACKING_URI="$(grep '^MLFLOW_TRACKING_URI=' .env | cut -d= -f2-)" sh -c 'python3 backend/ml-training/payments/pay_train.py --mlflow "$MLFLOW_TRACKING_URI"'
git diff --stat backend/ml-training/payments/artifacts/pay-risk-v1/1/model.onnx   # must be empty: the ONNX reproduces the Task 4 sha256
```
If the ONNX changed, stop: record both sha256 values and the reason (export or library drift) in the ledger and ask before continuing. Otherwise commit the refreshed `model_card.json` / report (MLflow run id, trainedAt) — `chore(payments): pay-risk-v1 training of record (MLflow run <id>)`.

- [ ] **Step 4: Placement (ruling 2).**
```bash
mkdir -p backend/ml-training/model-repository/pay-risk-v1
cp -R backend/ml-training/payments/artifacts/pay-risk-v1/. backend/ml-training/model-repository/pay-risk-v1/
for f in config.pbtxt meta.json model_card.json 1/model.onnx; do cmp "backend/ml-training/payments/artifacts/pay-risk-v1/$f" "backend/ml-training/model-repository/pay-risk-v1/$f" || echo "DIFF $f"; done
npx vitest run backend/services/payments/__tests__/model-meta.test.js
git add backend/ml-training/model-repository/pay-risk-v1 && git commit -m "chore(payments): place pay-risk-v1 in the Triton model repository

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

- [ ] **Step 5: Triton (the ATO-4 mechanism; not a compose change).** `docker compose restart triton`; poll `curl -s -o /dev/null -w '%{http_code}' http://localhost:8010/v2/health/ready` until 200; then `/v2/models/pay-risk-v1/ready` → 200 and `/v2/models/ato-risk-v1/ready` → 200; `curl -s http://localhost:8010/v2/models/pay-risk-v1/config | head -c 400` shows input `features` FP32 [-1,19]. Parity: `npm run payments:benchmark -- --seeds 9801 --configs rules --triton-parity` → max |Δp| ≤ 1e-5 (record it).

- [ ] **Step 6: Gateway boot (defaults: agent review off, drafter off).** Expect `[safety] Initialized: 30 policies …`, `[payments] PAYMENTS_PACK: 5 policies (1 new, shadow), registry now 35`, `[payments] model on (pay-risk-v1 via triton; … ready: yes)`, `[payments] campaigns on (counters redis pay:infra:v1; graph neo4j, key id …, first tick in 30 s)`. Snapshot policies / modes / manifests / controls: the 34 earlier rows byte-identical with Task 0 (TS-ATO `metrics.production` may differ: scheduled demoter), `TS-PAY-MODEL` shadow v1, containment and controls identical; `safety_audit_log` +1 `policy.registered`.

- [ ] **Step 7: Held-out model + boost evaluation (once).** Calibration: `npm run payments:evaluate-intelligence` (reproduces the committed calibration report numbers). If Task 9 reported a degenerate campaign result, decide the ONE permitted threshold adjustment here (calibration seeds only; new config version `pay-campaign-v1` stays if unchanged), record it in the ledger, re-run calibration. Then, with whole-table counts, Redis `DBSIZE` and Neo4j label counts taken before and after: `npm run payments:evaluate-intelligence -- --held-out` → the report `pay-intelligence-held-out-1701-1706.json`; counts unchanged; commit `eval(payments): P4 model and boost evaluation on held-out 1701-1706 (run once, write-once)`.

- [ ] **Step 8: Live kept run.** `npm run payments:simulate -- --seed 4646 --buyers 150 --merchants 20 --minutes 60 --history-days 14 --wait`. Wait for at least two graph ticks (≥ 10 min). Record: checkouts scored, scoring p50 / p95, `/status.model` (scored, unavailable by code, latency p95, breaker), `pay_scores` rows with `model` = checkouts, model band counts; `/status.campaigns` (counters observed / unavailable / hot hits; ticks, campaigns found / active); `pay_campaigns` rows of the run (attack vs false by the run's labels, read from `pay_ground_truth` by the controller only), `pay_actions`: all `would_have`, 0 `model_raise`, count with `campaign_boost`; Redis `--scan --pattern 'pay:infra:v1:*' | wc -l`, two sampled keys' TTL and member format (prefix only); Neo4j `PayAccount` / `PayInfra` counts and a property-key listing (`keys(n)`); `/model/drift` (status, score PSI, any feature `warn`/`alert`); open `/status` and `/overview` scanned for identifiers (0 matches); admin `/intelligence/campaigns` 401 without the token, 200 with it, prefixes only.

- [ ] **Step 9: WebSocket check and cleanup.** A `*` subscriber during a second run (seed 4647, 60 buyers, 30 min): 0 matches for `CHK-`, `BYR-`, `PCX-`, `PSIM-4647`, `pi?_`, stored-hash prefixes. Then `npm run payments:simulate -- --cleanup PSIM-4647_<ts>` (with `GRAPH_BACKEND=neo4j` the CLI also deletes its Neo4j nodes): `--status` all zero; Neo4j `PayAccount` with that run id 0.

- [ ] **Step 10: Free benchmark (once).** Gateway stopped or running (the benchmark touches no live table), counts before/after as in Step 7: `npm run payments:benchmark -- --configs rules,rules_no_campaign,rules_model --write` → three reports; counts unchanged; commit `eval(payments): P4 benchmark free configurations on 1801-1806 (write-once)`.

- [ ] **Step 11: Paid benchmark (once each, gateway STOPPED).** Counts before/after of the 14 tables plus `agent_costs`, `agent_decisions`, `reasoning_checkpoints`, `knowledge_entries`, `agent_thresholds`, Redis `DBSIZE`, Neo4j label counts. `npm run payments:benchmark -- --configs rules_agent --max-usd 1.00 --write`, then `npm run payments:benchmark -- --configs all --max-usd 1.00 --write`. Record spent per run and the ledger total (must be ≤ $2.00); reviewer done / skipped / escalated; whether any review raised (expected none: POL-004). A cap breach writes no report: record it as such. Commit the reports and `paid-ledger.json`.

- [ ] **Step 12: Governance.** `npm run payments:fairness -- --scope payments` (stores one audit; record groups with data and alerts); `GET /api/trust-safety/governance/coverage`: 0 `unmapped_subject` errors for TS-PAY-*; `pci_dss` and `card_network_rules` present; `GET /governance/cards`: 5 TS-PAY policy cards and the `pay-risk-v1` model card with status SHADOW.

- [ ] **Step 13: Integration.** Gateway stopped (the guard enforces it): `npm run test:integration:payments` (payments-1 … payments-4). Restart the gateway; let `/status` settle; list PSIM run ids in `pay_checkouts` that are not kept and clean each (`--cleanup`, P1 known limit: re-ingested integration runs).

- [ ] **Step 14: End snapshots.** Policies: 34 byte-identical + TS-PAY-MODEL shadow v1; containment, controls identical; whole-table deltas equal exactly the kept run 4646's rows (`pay_campaigns` grows only by its campaigns); `safety_fairness_audits` +the stored audit(s); audit log +`policy.registered` + rollups; Redis and Neo4j hold the kept run's keys / nodes only (plus TTL-bound integration keys under the test key). Full `npx vitest run` equals the baseline; both pytest suites pass.

- [ ] **Step 15: Results.** Fill "Real results (14b)" in CLAUDE.md with every number above (training sha, MLflow run, metrics, bands, leave-one-pattern-out; Triton parity; live run; held-out evaluation; benchmark per configuration; paid spend and ledger total; governance; snapshots; spend total ≤ $2), and commit `docs(payments): record P4 real results (…)`. The gateway is left running in default mode.

---

## Self-review (done while writing; fixed inline)

**1. Spec coverage.** Every row of the coverage table maps to a task with code and tests: §4 `pay_campaigns` (Tasks 1, 8) and the versioned model score on `pay_scores` (Task 6, no DDL: ruling 9); §6 TS-PAY-MODEL raise-only (Task 6); §8 model (Tasks 2–6, 14b), attack patterns (Tasks 7–9), benchmark (Task 10, 14b), governance (Task 11); §9 nothing new emitted (ruling 28); §10 pages (Tasks 12–13); §11 Node↔Python parity (Task 2), failure isolation and boot-without-migration (Tasks 1, 6, 7, 8), label wall (every task adds `DETECTION_ENTRIES`), adversarial identity paths (Tasks 7, 8, 12, 14a), integration (14a), live (14b); §12 Global Constraints. R9 items are explicitly absent (no risk-profile wiring, calibrator untouched, no promotion).

**2. Placeholder scan.** No "TBD" / "implement later". Two places describe code by contract instead of listing every line, each with exact names, inputs, outputs and the tests that pin them: the evaluation's metric assembly (Task 9 Step 7) and the benchmark's episode / metrics functions (Task 10 Step 5), because they compose existing, cited helpers (`outcomeRow`, `runDisputeEpisode`, `privateRegistry`, `replayPaymentsPlan`) whose shapes are fixed; the Neo4j adapter copies ATO's cited transaction / drain machinery (Task 8 Step 4) with the payments statements given in full. The CLAUDE.md "Real results" bullets are filled by 14b from measured numbers (P3 precedent).

**3. Type and name consistency.** `MODEL_FEATURE_IDS` / `toModelVector` (core, Task 2) are the only vector definition, used by the scorer (Task 5), the export (Task 3), the ONNX helper (Task 9); `infraKey` (Task 7) uses `INFRA_PREFIXES` (Task 1); `CampaignStore` fields (Task 1: `members[{ key, runId }]`, `checkouts[{ checkoutId, runId }]`, `infrastructure[{ kind, key }]`) are what `detectCampaigns` (Task 8) produces and what the API views (Task 12) read; `campaign.hits` codes `counter:<seed>` / `graph:<kind>` (Task 7 hook) are what `applyBoost` (Task 9) parses; `executor.decide({ …, model, campaign })` (Task 6) is what `prevention.admitCheckout` passes; `PAYMENTS_POLICIES` stays four (prevention-eval, overview, actions config unchanged) while `PAYMENTS_PACK.policies` is five; report file names are defined once on each side (`benchmark.js` `reportPathFor`, `benchmark-reports.js` `BENCHMARK_REPORT_FILES`) and pinned against each other by the Task 12 test fixture names.

## Open questions for the controller

- Ruling 2 places the served model only by the controller; until 14b, every environment boots with `model OFF: model_meta_missing`. Accept, or allow Task 4 to commit the placed copy too (ATO-4 did, but R2 reserves placement to the controller).
- Ruling 15 applies the boost whatever TS-PAY-MODEL's mode (ATO-4 precedent: shadow action policies make it record-only). Accept, or gate it behind its own shadow policy (would make 36 rows, which R1 forbids).
- Ruling 5 makes friendly fraud positive only through a lost dispute. Accept, or exclude friendly-fraud checkouts from training entirely.
