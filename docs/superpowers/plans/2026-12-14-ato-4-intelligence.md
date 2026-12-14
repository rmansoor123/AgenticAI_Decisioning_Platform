# ATO-4 — Intelligence (Trained `ato-risk-v1` Model on Triton, Shadow-Scored; Campaign Detection with Redis Counters and a Neo4j Graph; Isolated Benchmark; Fairness, ATT&CK / SP 800-63B Coverage and Cards; Campaigns and Benchmark Pages) — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Measure, on held-out campaigns, whether a trained model and cross-account campaign detection add to the deterministic ATO-1..3 pipeline, and report it honestly. Nothing in ATO-4 changes a decision live: the model is registered as `TS-ATO-MODEL` in `shadow`, so live traffic only records the model score beside the deterministic score, and the campaign boost changes would-have records only (every ATO policy is still shadow).

The work has five parts:
- **Model.** One feature definition (`features.json`) with a Node ↔ Python parity test; an offline training export from seeded simulator replays (no live table is read); a scikit-learn `HistGradientBoostingClassifier` trained with whole campaigns held out, logged to MLflow through its REST API, exported with `skl2onnx` to the Triton model repository; a Node inference client with a strict timeout, a circuit breaker and fail-open; PSI drift on an admin route; a model card.
- **Campaign detection.** Real-time Redis counters per IP, ASN, device and payout bank account across accounts (keyed hashes, TTL, bounded, failure-soft); a Neo4j graph job every 5 minutes that clusters accounts sharing infrastructure (notably one payout bank account) into `ato_campaigns` (migration 025); a declarative, versioned, grey-capped score boost for events that touch an active campaign's infrastructure.
- **Benchmark.** A fresh seeded episode per held-out seed in a private in-memory namespace, scored in process with a frozen configuration, for four configurations (rules; rules + model; rules + agent; all). Detection by attack type, kill-chain stage before the first action, dollars held, legitimate friction, false lock recommendations and time to detect. Agent configurations are paid, controller-only and capped by `--max-usd`; the default run is $0.
- **Governance.** Phase e fairness gains ATO step-up and lock rates by country, language and account-age band; coverage gains MITRE ATT&CK and NIST SP 800-63B with every identifier verified or marked `unverified`; ATO policy cards (including `TS-ATO-MODEL`) and the `ato-risk-v1` model card.
- **UI.** `/ato/campaigns` (admin: list and shared-infrastructure graph with hashed infrastructure), `/ato/benchmark` (configuration comparison from stored reports) and an "Active campaigns" count on the ATO Overview.

**Architecture:**
- `backend/agents/core/account-security/` (domain-neutral, never says "seller"):
  - `model-vector.js` — the model's input vector from the scorer's signals (`MODEL_FEATURE_IDS`, `MODEL_MISSING = -1`, `toModelVector`).
  - `inference-client.js` — a KServe v2 HTTP client (Triton) with a strict timeout, a circuit breaker and code-only failure reasons; it never throws.
  - `drift.js` — pure PSI over fixed bins.
  - `infra-hash.js` (keyed HMAC of infrastructure values) and `infra-counters.js` (distinct accounts per infrastructure key over a window, on an injected counter store; never throws).
  - `score-event.js` also returns the signals (never stored) and offers an `onInputs` capture hook; `event-schema.js` hands the raw fingerprint back beside the event (never stored) so a cross-account device key can be derived.
- `backend/services/ato/` (seller wiring):
  - `model/` — `model-meta.js`, `model-scorer.js` (Triton backend or a precomputed lookup), `blend.js` (raise-only, applied only above shadow), `card.js` (the model card for the governance API).
  - `campaigns/` — `config.js` + `config/ato-campaign-v1.json`, `hash-key.js`, `redis-counter-store.js`, `detect.js` (pure clustering), `store.js` (`ato_campaigns`), `neo4j-graph.js`, `service.js` (counters + graph job + active-infrastructure index), `boost.js`.
  - `governance/` — `fairness-source.js` (ATO checks), `coverage-ato.js` (ATT&CK / SP 800-63B mappings and ATO controls).
  - `benchmark-reports.js` — reads stored benchmark report files (whitelisted fields; never imports `evaluation/`).
  - `policies/ato-pack.js` gains `TS-ATO-MODEL` (shadow). `ingestion.js` runs the model step (overlapped with the state writes, bounded) and the campaign observe step (bounded); `prevention.js` applies watch → campaign boost → model blend; `executor.js` records `model`, `campaignVersion`, `campaignHits`.
  - `boot.js` attaches the model and campaign detection (each failure-isolated, lazily loaded, code-only reasons).
- `backend/services/ato/simulator/`: an opt-in `takeover_ring` campaign (one actor, three victims, one mule payout account) plus a benign shared-business-account bait; the five default campaigns are unchanged.
- `backend/evaluation/ato/`: `parity-fixture.js`, `training-export.js` (+ CLI), `campaign-eval` support in `prevention-eval.js`, `benchmark.js` (+ CLI). `backend/evaluation/shared/` gains `memory-counter-store.js` and `memory-campaign-graph.js` (evaluation and tests only; the guard test forbids production imports).
- `backend/ml-training/ato/` (Python, may read labels): `ato_features.py`, `ato_dataset.py`, `ato_train.py`, `ato_export.py`, `mlflow_rest.py`, `ato_score_onnx.py`, `tests/`. Artifacts in `backend/ml-training/model-repository/ato-risk-v1/` (`config.pbtxt`, `1/model.onnx`, `meta.json`, `model_card.json`).
- Core safety (additive): `fairness.js` accepts configured rates and array actions; `fairness-store.js` stores a `scope`; `frameworks.js` gains ATT&CK and SP 800-63B catalogues.
- Migration 025: `ato_campaigns`.

**Tech Stack:** Node.js ES modules, Express, PostgreSQL 16 via `db_ops` (database factory), KafkaJS through the streaming factory, ioredis 5.10 (`backend/node_modules`, `shared/common/redis-client.js`), neo4j-driver 5.28.3 (`backend/node_modules`, `graph/neo4j-client.js`), Triton 24.01 (HTTP :8010), MLflow 2.12.1 server (:5001, REST only), vitest 4; Python 3.13 (Anaconda base): scikit-learn 1.7.2, skl2onnx 1.21.0, onnx 1.17.0 (pinned < 1.18), onnxruntime 1.23.2, numpy 2.2.6, pytest 8.4.2; React 19 + Tailwind + lucide-react + `react-force-graph-2d` (already a dependency). No package is installed by ATO-4.

**Spec:** `docs/superpowers/specs/2026-12-12-ato-design.md`. Scope:
- §1: the success criterion "a trained model and campaign detection are measured on held-out campaigns, with an honest benchmark".
- §2: the ATO-4 row.
- §3: the layout (`backend/ml-training/ato/`, `backend/evaluation/ato/`).
- §5: `features.json` parity (single definition for the Node scorer and the Python trainer).
- §7: `TS-ATO-MODEL`.
- §10 in full.
- §11: the Campaigns and ATO Benchmark pages and the Overview "active campaigns".
- §12 and §13.

Prior plan whose structure, Global Constraints and Task 0 / final-split conventions are mirrored: `docs/superpowers/plans/2026-12-13-ato-3-recovery-notifications.md` (ledger `.superpowers/sdd/2026-12-13-ato-3-recovery-notifications/progress.md`, reviews `final-review.md`, `final-rereview.md`).

**Coverage of the spec:**

| Spec item | Task |
|---|---|
| §5/§6 one `features.json` for Node and Python; parity test | 1, 4 |
| §10 model: HGB on the shared features, labels from ground truth, split by seller and time with whole campaigns held out | 2, 3, 4 |
| §10 MLflow logging | 4 (code, stubbed), 15b (live) |
| §10 `skl2onnx` export to `model-repository/ato-risk-v1`, served by Triton | 4, 15b |
| §10 shadow-scored beside the deterministic score; blend only above shadow; Triton down → fail open | 5, 6 |
| §7 `TS-ATO-MODEL` (scoring layer, starts in shadow) | 6 |
| §10 drift: PSI per feature and score-distribution shift | 5, 6 |
| §10 model card through the phase e cards | 4, 12 |
| §10 campaign detection: Redis counters per IP, ASN, device (real time) | 8 |
| §10 Neo4j graph seller–device–IP–bank every few minutes; clusters; `ato_campaigns`; fails soft | 7, 9 |
| §10 campaign infrastructure membership raises other accounts' scores | 10 |
| §10 benchmark: fresh seeded episode, isolated namespace, frozen config, the six metrics, four configurations, agent paid + capped, default $0 | 11 |
| §10 governance: fairness, coverage (ATT&CK, SP 800-63B), cards | 12 |
| §11 Campaigns page, ATO Benchmark page, Overview active campaigns | 13, 14 |
| §12 unit (parity, label wall) + integration + live verification | every task, 15a, 15b |

## Controller rulings (binding, from the brief)

- **R1 Modes.**
  - `TS-ATO-MODEL` is registered through the existing `ATO_PACK` / `initSafety` bootstrap as a fifth ATO policy, created in `shadow` (+1 row: 30 policies).
  - The other 29 policies, every containment mode and the controls stay byte-identical. The four existing `TS-ATO-*` rows may differ only in `metrics.production`, refreshed by the scheduled demoter (ATO-3 ruling 16).
  - No task, and not the controller, ever calls `/mode`, `/rollback`, `PATCH`/`POST /policies` or `POST /auto-demotion/run`.
- **R2 Model (`ato-risk-v1`).**
  - A Python trainer in `backend/ml-training/ato/` (allowed to read labels).
  - Features come from the single `features.json` with a Node ↔ Python parity test (same feature vector for the same event).
  - Training data never touches live tables: an offline export from seeded simulator replays in evaluation code, to a file the trainer reads.
  - Split by seller and time with whole campaigns held out; held-out metrics per attack type.
  - Params, metrics and artifacts logged to MLflow through its REST API (no `mlflow` Python package; never pip-install).
  - Export with skl2onnx to `model-repository/ato-risk-v1/1/model.onnx` + `config.pbtxt` (platform `onnxruntime_onnx`, explicit input/output names and dims). Whether the file is committed is decided below (plan-writer ruling 7).
  - Node inference client: `TRITON_URL`, strict timeout, circuit breaker, **fail-open** (the deterministic score decides) with a code-only reason.
  - The model score is recorded beside the deterministic score on the score / action record (versioned) and never changes a decision while `TS-ATO-MODEL` is shadow.
  - Drift: PSI per feature and score-distribution shift on an admin route. Model card via the phase e cards.
  - Detection code stays label-blind; the label wall entries are extended.
- **R3 Campaign detection.**
  - Real-time Redis counters per IP, ASN and device fingerprint across accounts: hashed keys, TTL, bounded memory, failure-soft (Redis down never blocks ingestion).
  - A Neo4j graph job of seller–device–IP–bank-account every few minutes: failure-soft, bounded batch, idempotent `MERGE`; clusters takeovers sharing infrastructure (notably one payout bank account).
  - Results in `ato_campaigns`: migration 025, idempotent, `init-postgres.sql` block, boot without the migration isolated, `runId`/`simulated`, cleanup.
  - Campaign ids use their own prefix, never the simulator's `CMP-` vocabulary or attack-type names (label wall).
  - Membership of an active campaign's infrastructure raises other accounts' scores via a declarative, versioned, capped boost (cap decided below; benign impact measured on held-out seeds like ATO-3's watch boost). In shadow it changes would-have records only.
  - No bank values or identity data in Neo4j node properties beyond hashed / tokenised ids (decided below).
- **R4 Benchmark.**
  - A fresh seeded episode in an isolated namespace (the in-memory query db; never live tables), scored in process with a frozen configuration.
  - Metrics: detection rate per attack type, kill-chain stage reached before the first action, payout dollars held, legitimate friction (step-ups per 1,000 benign logins), false lock recommendations, time to detect.
  - Configurations: rules; rules + model; rules + agent; all.
  - Model configurations call Triton, or the ONNX file in process for the offline benchmark (decided below), with a Triton parity check either way.
  - Agent configurations are **paid and controller-only** under a hard `--max-usd` cap; the default run is $0.
  - Held-out seeds are distinct from calibration seeds and stated.
- **R5 Governance.**
  - Phase e fairness adds ATO step-up and lock rates by country, language and account-age band (same bucketing and minimum-cell rules).
  - Coverage adds MITRE ATT&CK and NIST SP 800-63B: every identifier verified against a source in the repo or marked `unverified` (no network lookups by subagents).
  - ATO policy cards (including `TS-ATO-MODEL`) come from the pack.
- **R6 UI.** `/ato/campaigns` (list + shared-infrastructure graph; masked / hashed infrastructure; admin-only), `/ato/benchmark` (configuration comparison from stored benchmark reports), Overview "active campaigns" count (open, counts only). Dark Tailwind, lucide-react, React children only, no new WS event, the existing token helpers.
- **R7 Paid ≤ $3** for ATO-4, controller-only, hard caps. Subagents never run paid, Docker, migration, gateway, Triton-restart, MLflow-writing, real-Kafka or integration commands. Unit tests run offline with stubs (Python included).
- **R8 Workflow (ATO-3 lessons):** implementers run strictly one at a time (shared working tree); every load-bearing claim about existing code carries a file:line in this plan; money / identity / privacy paths get adversarial tests in the task that builds them.
- **R9 Sizing:** ≤ 16 tasks, else split ATO-4a/4b.
- Everything in the ATO-1..3 Global Constraints still holds (below), updated for branch `feature/ato-4`. No Docker change beyond Task 0's commit `5bb1107`.

## Plan-writer rulings (for the controller to accept or reject)

1. **Task layout (R9).** Task 0 (controller) + Tasks 1–14 + Task 15 (15a subagent / 15b controller) = 15 numbered units, so no ATO-4a/4b split.
   - Order: features + parity (1), simulator ring (2), training export (3), trainer (4), inference core (5), model wiring (6), migration 025 (7), counters (8), graph job (9), campaign boost (10), benchmark (11), governance (12), API (13), UI (14), integration + live (15).
   - Task 4 depends on 1–3; 6 on 4–5; 9 on 7–8; 10 on 9; 11 on 6 and 10; 13 on 6, 9, 11; 14 on 13. Task 12 depends on 6 only.
   - If the controller prefers two branches, the natural boundary is after Task 6 (4a: model; 4b: campaigns, benchmark, governance, UI). 4a alone is not benchmarked; that is why one branch is recommended.

2. **Model input = the scorer's signals in `features.json` order, reserved features excluded, missing = −1** (Task 1).
   - `MODEL_FEATURE_IDS` = every `features.json` feature whose `status` is not `reserved`, in file order (14 today; `campaign_infra` is reserved). `toModelVector(signal)` maps a null / non-finite signal to `MODEL_MISSING = -1`. Every signal is in [0, 1], so −1 is out of range and a tree splits on it like a missing indicator.
   - Why not NaN: Triton's HTTP/JSON tensor format cannot carry NaN, and the offline probe (Task 0 notes) showed HGB → ONNX parity both ways, so the sentinel costs nothing.
   - Why signals, not raw values: the raw failure velocities are objects and the raw network type and MFA method are strings; the signals are the one numeric, already-defined view both runtimes compute. The trainer recomputes them from the exported inputs with the Python port (parity at training time, on every row).

3. **Parity has three layers** (Task 1, Task 4).
   - A committed fixture `backend/ml-training/ato/fixtures/feature-parity.json`: 120 cases `(event, inputs, signal, vector)` captured from the production scoring path (`scoreAuthEvent` with the new `onInputs` hook) on seed 777, plus 12 hand-made edge cases (anonymising egress, distance below 100 km, missing geo, `LOGIN_FAILED` self-count, unknown device, session mismatch kinds). Ids and IPs are replaced by stable placeholders (equality preserved; no simulator id survives).
   - A Node test recomputes every fixture case with `computeFeatures` and must match exactly (a features.js change makes the fixture stale and the test fails until it is regenerated); a pytest computes every case with `ato_features.py` and must match within 1e-12.
   - The trainer recomputes the vector of **every** training row from its exported inputs and aborts on the first mismatch (`parity_mismatch`), so a training file can never disagree with live scoring.

4. **Training data** (Task 3). `npm run ato:export-training` replays seeded plans through the real ingestion on the in-memory query db (`evaluation/ato/replay.js:28`) and writes JSON Lines under `backend/ml-training/ato/data/` (gitignored). No live table is read or written.
   - Splits (all seeds fresh; none used before): train 501–540 at anchor `2026-10-11T12:00:00.000Z` (events 09-27 → 10-11), validation 541–550 at `2026-10-26T12:00:00.000Z` (10-12 → 10-26), test 551–560 at `2026-11-10T12:00:00.000Z` (10-27 → 11-10). A plan's events start `historyDays` + `minutes` before its anchor, so anchors are more than 14 days apart. Every feature depends on time differences and the UTC hour only, so the dates change no feature's meaning. 30 sellers, 60 live minutes, 14 days of history, all five campaigns **plus** `takeover_ring`.
   - Every seed is its own world: seller ids are `SLR-CAL-<seed>-NNN` (`datasets.js:18-20`) and campaign ids `CMP-CAL-<seed>-<type>` (`plan.js:89`), so the splits are disjoint by seller and by whole campaign by construction, and each split is strictly later in time than the previous one. The trainer asserts all three (`split_integrity`).
   - Label: 1 when the event id is in a ground-truth label's `eventIds`, else 0. A hijacked victim's own login is unlabelled (`campaigns.js:107-110`), as the simulator defines.
   - Measured while writing (offline, seed 777, 30 sellers): 3,311 events, 1,123 scored rows, 54 positive, about 1 s per seed. 40 training seeds give about 45,000 rows and 2,200 positives.

5. **Classifier and thresholds** (Task 4). `HistGradientBoostingClassifier(max_iter=300, learning_rate=0.08, max_leaf_nodes=31, min_samples_leaf=40, l2_regularization=1.0, early_stopping=False, class_weight='balanced', random_state=4)`. Fixed, not tuned on the test set; deterministic on one machine (no early-stopping split).
   - Model score = `round(100 · p)`. Bands from the **validation** split only: `highFrom` = the smallest integer score whose benign validation rate at or above it is ≤ 0.5%; `greyFrom` = the same at ≤ 5%. Stored in `meta.json`. The test split is read once, for the report.
   - Test report: AUC-ROC and average precision overall; per attack type the event recall at grey and at high and the **label** detection rate (a label is detected when any of its events reaches grey / high); benign event rates at grey and high. Credential stuffing is reported apart (as in ATO-2).

6. **MLflow over REST** (Task 4, 15b). `mlflow_rest.py` uses `urllib` only: get-or-create experiment `ato-risk` (created with `artifact_location = mlflow-artifacts:/ato-risk` so the server proxies artifacts), create run, `log-batch` params / metrics / tags, upload `model.onnx`, `meta.json`, `model_card.json` and the training report through `PUT /api/2.0/mlflow-artifacts/artifacts/...`, mark the run finished. An artifact upload failure is recorded as tag `artifact_upload=failed:<code>` and does not fail training (the files are in the repository with their sha256 in the tags).
   - Subagents run the trainer with `--mlflow none`. Only the controller runs it against `MLFLOW_TRACKING_URI` (15b) and records the run id. Whether the 2.12.1 server proxies artifacts with its `--default-artifact-root /mlflow/artifacts` setting is **not verifiable offline**; Task 0 checks it read-only and 15b records the outcome.

7. **The ONNX file is committed** (Task 4). Measured while writing: an HGB with 300 iterations and 31 leaves on 14 features exports to about 340 KB (50 iterations: 110 KB). Committing it keeps the Triton bind mount (`docker-compose.yml:258`) working from a clean checkout and makes the deployed model the one reviewed. Its sha256 is in `meta.json`, the card and the MLflow tags. Re-training is reproducible: 15b re-runs the trainer (with MLflow) and must get the same sha256; a different hash is reported, not silently committed.

8. **Triton loading** (15b). Keep the default model-control mode (`none`): a new model needs a Triton restart. Reasons: no compose change (R1 / Global Constraints), the loaded set stays exactly what is on disk at start, and `poll` mode would also hot-load a half-written folder. The controller restarts Triton once in 15b (`docker compose restart triton`), then checks `/v2/models/ato-risk-v1/ready`. The empty `onboarding-risk-v1` folder stays not-ready (out of scope).

9. **`config.pbtxt`** (Task 4): `max_batch_size: 0`, input `features` `TYPE_FP32` dims `[ -1, 14 ]`, outputs `label` `TYPE_INT64` dims `[ -1 ]` and `probabilities` `TYPE_FP32` dims `[ -1, 2 ]`, one CPU instance. These names and types are the skl2onnx output measured while writing (`zipmap: false`, `target_opset 17`; probability parity 9.2e-8).

10. **Where the model runs** (Task 6). In ingestion, started right after the deterministic score and **overlapped with the state writes**, awaited before the commit marker, bounded by `ATO_MODEL_TIMEOUT_MS` (default 25 ms, max 200). The result is stored as a sibling `model` field of the `auth_events` row (`{ version, value, band, status, reason, ms }`), never inside `score`, so the stored deterministic score keeps its ATO-1 shape (`ingestion.js:124-125`). Prevention copies it onto decisions and action records.
    - Fail-open: Triton down, slow, open breaker, bad output or a missing meta file → `status: 'unavailable'` with a code (`timeout`, `breaker_open`, `http_<status>`, `bad_output`, `not_ready`, `network`); the deterministic path is unchanged.
    - The p95 < 50 ms target is for the deterministic scorer (`computedMs`), which the model step does not touch; the model's own latency is reported separately (`/status.model.latencyMs`).

11. **Blend semantics for a future promotion** (Task 6). Mode of `TS-ATO-MODEL` is read through the executor's existing resolution (`executor.js:73-83`: no registry / kill switch / unknown mode → shadow), exposed as `modeOf(policyId)`.
    - `shadow` (and draft / retired): the effective band is unchanged; the decision and action record carry `model` with `wouldRaise` and reason `model_would_raise` when the model band is above the effective band.
    - `flag` / `escalate` / `block`: raise-only, `band = max(effective band, model band)` (the model can never lower a band, like the agent: `decide.js:39-57`), reason `model_raise`.
    - A test proves that with the model in shadow the fired rules, effective bands and action ids are identical to a run without a model.

12. **Drift** (Task 5, 6). Reference distributions are written by the trainer into `meta.json`: per feature, the share of training rows in fixed bins `[missing] [0] (0, 0.25] (0.25, 0.5] (0.5, 0.75] (0.75, 1]`; for the score, ten bins of width 10 over the validation rows. The scorer keeps the last 5,000 live vectors and scores in memory (a restart resets the window: documented). `GET /api/ato/security/model/drift` (admin read) returns PSI per feature and for the score, with `warn` ≥ 0.1 and `alert` ≥ 0.25, and `insufficient` below 200 samples.

13. **Campaign infrastructure is keyed by HMAC, never stored raw** (Tasks 7–9). The graph interval (5 min) lives in `ato-campaign-v1.json`, not in the environment. `infra-hash.js` computes `<kind>:<first 24 hex of HMAC-SHA256(secret, "<kind>:<value>")>` for `ip`, `asn`, `device`, `bank` and `account`.
    - The secret is `ATO_INFRA_HASH_KEY` when set (≥ 32 characters), else derived with HKDF-SHA256 from `SAFETY_ADMIN_TOKEN` (salt `ato-infra`, info `v1`). Neither → campaign detection OFF (`hash_key_missing`); nothing else changes. `.env` is not edited; `.env.example` documents the variable.
    - Why keyed: a plain sha256 of an IPv4 address or a 4-digit-suffixed bank token is reversible by enumeration. Neo4j, Redis and `ato_campaigns` hold only these keys (plus the network type of an IP key and the seller ids of members in `ato_campaigns`, which is admin-only). Rotating the secret re-keys the graph: Redis keys expire within their TTL, and the graph job rebuilds from Postgres; old Neo4j nodes age out of every query window (documented).
    - The device key needs the raw fingerprint, which ingestion hashes per seller and drops (`event-schema.js:44,67`). `normalizeAuthEvent` now also returns `fingerprint` beside the event (never stored); ingestion stores only `deviceKey` and `bankKey` (HMACs) on the `auth_events` row, and only while campaign detection is on. Admin event views never serve them (`api.js:64-71` whitelists fields).

14. **Detection rules (one config, `ato-campaign-v1.json`)** (Tasks 8–10). An infrastructure key is a **seed** when, inside its window:
    - `bank`: ≥ 2 distinct accounts changed their payout account to it or requested a payout to it (7 days). Ingestion stores the keyed `bankKey` on `BANK_CHANGED` (the new account) and `PAYOUT_REQUESTED` (the account on file) rows while campaign detection is on, so the graph job sees the same edges as the counters;
    - `device`: ≥ 2 distinct accounts logged in or failed a login from it (24 h);
    - `ip`: ≥ 3 distinct accounts failed a login from it (1 h), and the IP's network type is `hosting`, `vpn` or `tor`;
    - `asn`: counted (≥ 8 accounts failing from hosting/vpn/tor networks of one ASN in 1 h) and reported only; never a seed or a boost (an ASN is far too broad for proactive friction).
    - Real time: the Redis counters mark a key **hot** as soon as it meets its seed rule. Graph: every 5 minutes the job merges the last 7 days of edges into Neo4j, asks Neo4j for infrastructure shared by 2–50 accounts, applies the same seed rules and unions accounts that share any seed into campaigns of ≥ 2 accounts.
    - Campaign id `ACX-<first 12 hex of sha256("campaign:" + smallest seed key)>`: stable while the cluster keeps its oldest seed, unrelated to `CMP-`, attack types or labels. Status `ACTIVE` while the last member activity is < 24 h old, then `CLOSED`.
15. **Boost: +15 points, capped at grey** (Task 10). `config/ato-campaign-v1.json` `boost: { points: 15, capBand: 'grey', kinds: ['ip','device','bank'] }`. An event touches campaign infrastructure when its IP or device key is hot or belongs to an ACTIVE campaign, or its `bankKey` (the new account on `BANK_CHANGED`, the account on file on `PAYOUT_REQUESTED`) is.
    - Effective band = `max(band, min(bandFor(score + 15), grey))`; a touched `BANK_CHANGED` or `PAYOUT_REQUESTED` with a session is raised to at least grey (step-up and payout hold rules fire at grey: `config/ato-actions-v1.json`). Reason codes `campaign_infra_<kind>`; action records gain `campaignVersion` and `campaignHits` (kinds only).
    - Why grey: the boost cannot create a benign **high** (benign high stays what calibration v4 accepted), mirroring the watch boost (ATO-3 ruling 11). Task 10 measures benign grey, would-be step-ups and holds with the boost off and on, on held-out seeds **611–616** with the ring campaign, and the controller copies the numbers into CLAUDE.md.
    - The boost is applied in `_decide` only, never routes an event to the paid reviewer, and in shadow changes would-have records only.
16. **The simulator needs a multi-account takeover to test the core claim** (Task 2). Today every takeover campaign has exactly one target and a per-seller attacker bank (`campaigns.js:30`, `plan-builder.js:112-114`), so no takeovers share a payout account.
    - New opt-in campaign `takeover_ring`: one actor takes over 3 accounts (2 when only 2 are free), 12 minutes apart, from one attacker device through residential proxy IPs, changes each account's payout account to **one** mule account and requests a payout.
    - Bait: two benign accounts of one business where the second adopts the first one's payout account from its own device and home IP during history (an honest false-positive source for the bank seed).
    - Opt-in only: `CAMPAIGN_TYPES` (the five, `plan.js:20`) stays the default everywhere, so every existing seeded plan, calibration report and test is unchanged. `ALL_CAMPAIGN_TYPES` adds the ring; `ALL_ATTACK_TYPES` in the ground-truth store accepts it. The step-up responder answers a ring attacker like a phisher (fails ~90%).
17. **Benchmark design** (Task 11).
    - Seeds **601–606** (fresh; never used for calibration 101–106, 201–206, 301–306, 401–406, for model training / validation / test 501–560 or for the boost measurement 611–616), anchor `2026-12-08T12:00:00.000Z`, 30 sellers, 60 minutes, 14 days, all five campaigns + `takeover_ring`.
    - Every configuration runs the real ingestion + prevention on a private in-memory db with a private registry at **enforced** posture (the four action policies at `block`, exactly as `prevention-eval.js:39-51`), private kill-switch-off controls, the simulator step-up responder and in-process campaign detection (memory counter store + memory graph; graph tick every 5 simulated minutes). Frozen: weights v4, `kill-chain-v2`, `ato-actions-v1`, `ato-campaign-v1`, `ato-risk-v1` sha256, bands 31/80; all versions go in the report.
    - `rules`: `TS-ATO-MODEL` shadow, no reviewer. `rules_model`: `TS-ATO-MODEL` at `block` (raise-only blend). `rules_agent`: reviewer on. `all`: both. An extra `rules_no_campaign` row (boost off) shows what campaign detection adds.
    - Model scores in the offline benchmark come from the **ONNX file in process** through Python onnxruntime (`ato_score_onnx.py`): pass 1 replays the episode and captures every scored event's vector (features do not depend on the model), Python scores them, pass 2 replays with a lookup backend keyed by event id. `--model triton` (controller) uses the Node client instead, and `--triton-parity` scores the same vectors through both and fails if the max absolute probability difference exceeds 1e-5.
    - Agent configurations: paid, refused unless `--max-usd` > 0 (hard cap ≤ 1.5 per run); a private in-memory reviewer budget equal to `--max-usd` (never the shared `safety:spend:account_review` partition), `maxPerHour` = 40; a fresh `ATODetectionAgent` whose `get_session_timeline` tool is re-registered on the episode's db (`ato-detection-agent.js:396`, `base-agent.js:206`), so the agent sees the episode, not live tables. The agent's legacy tools read live `ato_events` (`ato-detection-agent.js:13,153`) and find nothing for synthetic sellers (documented limit).
    - Metrics per configuration: label detection rate per attack type (a label is detected when any of its events gets an action of any policy, any outcome); kill-chain stage of the first action per label; payout dollars held (attack payouts with an applied hold or a stopped session at or before them, as `prevention-eval.js:100-125`); step-ups per 1,000 benign logins; false lock recommendations (LOCK cases on never-attacked sellers); time to detect (median and p90 seconds from a label's first event to its first action). Campaign detection: per ground-truth campaign with ≥ 2 targets, the best detected campaign's Jaccard over members and the minutes from its first event to detection; detected campaigns whose members are mostly benign (false campaigns) and benign members in campaigns.
    - Reports: `backend/evaluation/ato/reports/benchmark/ato-benchmark-<yyyymmdd>-<sha8>.json` (counts and rates only; no ids), written only with `--write`. The UI reads stored reports.
18. **Fairness for ATO** (Task 12). One check per scored auth event of a step-up-eligible type in the window: `wouldBe` = the set of actions recorded for that event (`step_up` for TS-ATO-STEP-UP, `lock` for TS-ATO-LOCK, any outcome), `effective` = the set that was applied (step-up `applied`, lock `case_opened`). Groups from the `sellers` row exactly as `fairness-source.js:54` (country, language proxy, account age).
    - Core change (additive, default behaviour unchanged and pinned): `computeFairness(checks, { rates })` accepts a rate list, and a check's action may be an array (a rate matches when the array contains it; `actioned` = non-empty). `topPolicies` uses `check.policyByRate[rate]` when present.
    - Stored as a separate audit with `scope: 'ato'` (`FairnessStore.record({ ..., scope })`; `list` / `latest` take `{ scope }`; rows without scope are `marketplace`). The weekly scheduler runs both scopes; `npm run safety:fairness -- --scope ato`. Policy cards read alerts from both latest audits.
19. **Coverage identifiers are unverified unless the controller verified them** (Task 12). The repository holds no ATT&CK or SP 800-63B source (checked: only the ATO plans mention them). The catalogue entries in Task 12 are therefore written with `verification: 'unverified'`. Task 0 asks the controller to check each identifier and title against the primary sources and write `.superpowers/sdd/2026-12-14-ato-4-intelligence/coverage-sources.md`; Task 12's implementer flips exactly the listed ones to `verified` with the URL and retrieval date in the framework's `source`. SP 800-63B is catalogued as **Revision 3** (June 2017, with errata), because the section numbers below are Rev 3's; the controller notes whether Rev 4 (2025) supersedes the cited sections.
20. **Campaigns and model routes** (Task 13). Admin read: `GET /api/ato/security/campaigns`, `/campaigns/:campaignId` (members as seller ids, infrastructure as `kind` + 12-character key prefix + network type for IPs, counts, timestamps), `/campaigns/:campaignId/graph` (nodes and links with key prefixes only), `/model/drift`. Open: `/status.model`, `/status.campaigns` (whitelisted counts and codes), `/overview.campaigns` (`{ active, closed24h, accountsInActive }`, counts only, cached, null on error), `/benchmark/reports` and `/benchmark/reports/:reportId` (stored report files, whitelisted fields: configuration names, counts and rates).
21. **Cleanup** (Tasks 7, 9). `ato_campaigns` joins `RUN_TABLES` (a campaign carries `runId` when all members are from one run, and `simulated` when all are simulated; mixed or real campaigns are never deleted by a run's cleanup). `cleanupRun({ ..., graph })` deletes the run's Neo4j account nodes and then infrastructure nodes left without relationships; failure-isolated and reported as `neo4j: { deleted } | { error }`. Redis counter keys expire by TTL (≤ 7 days + 1 h) and hold only keyed hashes; they are not deleted (documented).
22. **Label wall and leakage.** Every new detection module joins `DETECTION_ENTRIES` (`label-wall.test.js:14-23`). Campaign ids, reason codes and records never contain `CMP-`, `GT-`, an attack-type name, `ring` or `takeover`; the leakage test greps every campaign row and action record of a ring run for them. The model never sees a label at inference; the trainer and evaluation code may.
23. **Env.** `.env` is untouched. `.env.example` documents `ATO_MODEL=true`, `ATO_MODEL_TIMEOUT_MS=25`, `ATO_CAMPAIGNS=true`, `ATO_INFRA_HASH_KEY=` (optional; derived from `SAFETY_ADMIN_TOKEN` when empty). Existing: `TRITON_URL`, `MLFLOW_TRACKING_URI`, `REDIS_URL` + `CACHE_BACKEND=redis` (required by `redis-client.js:20-25`), `NEO4J_URL`/`NEO4J_USER`/`NEO4J_PASSWORD` (`neo4j-client.js:22-24`); all present in `.env` (grep -q while writing).
24. **Paid estimate.** Code paths: $0 except the benchmark's agent configurations. 15b runs `rules_agent` and `all` once each on seeds 601–606 under `--max-usd 1.25` each (hard cap $2.50). The live shadow run triggers ATO-2 grey reviews under ATO-2's own $0.50/day cap; the controller reports them as ATO-2 spend (ATO-3 precedent F-S6). ATO-4 total ≤ $2.50 < $3.
25. **Snapshot rule (15b):**
    - Policies: the 25 non-ATO rows byte-identical; the 4 existing `TS-ATO-*` rows identical without `metrics.production`; exactly one new row `TS-ATO-MODEL` in `shadow` at version 1.
    - Containment and controls identical.
    - Row counts after cleanup equal the baseline for `sellers`, `ato_events`, `profile_updates`, `payouts`, `seller_risk_profiles`, `cases`, `risk_events` and `safety_labels` (ATO-4 writes none of them; ATO-2 grey-review residue is reported apart). `ato_campaigns` grows only by the kept live run's campaigns. `safety_audit_log` grows by one `policy.registered` (TS-ATO-MODEL) plus ATO-2 rollups. `safety_fairness_audits` grows by the ATO-scope audit the controller stores.

## Global Constraints

- **Code and database:**
  - ES modules only (Node). Python only under `backend/ml-training/ato/` (stdlib + numpy + scikit-learn + skl2onnx + onnx + onnxruntime + pytest, all already installed; no new dependency).
  - Database access only through the database factory (`getDbOps`, passed as `getDb`), every `db_ops` call awaited. New code never imports `database.js` for db_ops. The only edits to `database.js` are the id-field map entries (`database.js:238-249`).
  - No new raw SQL in application code: migration files are DDL; `db_ops.query` where-clauses follow the existing pattern (`events.js:30-58`) and results are re-filtered in JS.
  - Every limited query bounds ts (or `lastSeenAt`/`createdAt`) in its WHERE clause, or reads exhaustively with `queryAllWhere` (`fields.js:38-48`), because `db_ops.query` orders by insertion time.
  - F5: shared values defined once and imported: `MODEL_FEATURE_IDS`, `MODEL_MISSING`, `toModelVector` (core `model-vector.js`); `INFRA_KINDS` and the key format (core `infra-hash.js`); the campaign config (`campaigns/config.js`); `ATO_POLICY_IDS.MODEL` (`ato-pack.js`); `CAMPAIGN_ID_RE` and `CAMPAIGN_ID_PREFIX` (`services/ato/constants.js`); seeds and anchors of the training splits and the benchmark (`evaluation/ato/seeds.js`).
- **Boundaries:**
  - `backend/agents/core/account-security/` never imports `services/`, `evaluation/`, `gateway/`, `agents/specialized/` or `shared/synthetic-data/`, and no file there (`.js` or `.json`) contains the word "seller" (`import-boundary.test.js:41-44`).
  - `backend/agents/core/safety/` never imports `services/` or `evaluation/`.
  - Production code (`agents/`, `services/`, `gateway/`) never imports `evaluation/ato`, `evaluation/shared` or test code, even transitively (`memory-query-db-guard.test.js`); the guard is extended to the two new memory doubles.
  - Label wall: only `backend/services/ato/simulator/**`, `backend/evaluation/ato/**` and `backend/ml-training/ato/**` may read ground truth. Every new detection module joins `DETECTION_ENTRIES`.
  - No id, reason code or vocabulary in detection output names an attack type, a campaign of the simulator, a role, `ring` or `takeover`.
- **Policies and controls (R1):**
  - One policy row added (`TS-ATO-MODEL`, shadow) by the pack bootstrap; no other.
  - Never call `/mode`, `/rollback`, `PATCH /policies`, `POST /policies` or `POST /auto-demotion/run`. Never change a containment mode, quarantine, release or the kill switch.
- **Simulated data:**
  - Every new row (`ato_campaigns`) carries `runId` + `simulated` as ruling 21 defines. Integration tests clean up their run and assert zero rows remain, in Postgres and in Neo4j.
- **Docker / services:**
  - No compose change (Task 0's `5bb1107` is the last). No task runs a Docker command. Only the controller restarts Triton (15b).
  - Only the controller writes to MLflow, Neo4j, Redis or Triton outside unit tests' stubs. Subagents' code paths that would touch them are exercised only with stubs or the memory doubles.
- **Secrets and PII:**
  - Never print `.env` values, `OPENAI_API_KEY`, `SAFETY_ADMIN_TOKEN`, `NEO4J_PASSWORD`, `ATO_INFRA_HASH_KEY` or reviewer tokens (`grep -q` only).
  - No raw IP, ASN, fingerprint, bank token, email or phone in Neo4j, Redis, `ato_campaigns`, logs, audit summaries, reason codes, open routes or reports. Logs carry codes and counts only.
- **UI:**
  - Dark Tailwind, `lucide-react`, `requestJson` through `atoApi.js`, the admin token only via the existing helpers, React children only (no `dangerouslySetInnerHTML`), page wrappers add no `p-6`, no new WS event.
- **Paid:**
  - ≤ $3 for ATO-4; only the controller runs paid commands (benchmark agent configurations under `--max-usd`). Unit tests stub every LLM, HTTP, Redis and Neo4j call.
  - Subagents never run paid, Docker, migration, gateway, Triton-restart, MLflow-writing, real-Kafka, `ato:simulate` (other than `--help`/`--dry-run`) or integration commands. Free and offline commands subagents may run: `npm run ato:export-training`, `python3 backend/ml-training/ato/ato_train.py --mlflow none`, `npm run ato:evaluate-prevention`, `npm run ato:benchmark -- --configs rules,rules_model,rules_no_campaign` (ONNX in process).
- **Tests:**
  - Node unit tests offline (stubs through constructors, `vi.fn`, `vi.mock`; `fakeQueryDb` / `createMemoryQueryDb` for stores). Python: `python3 -m pytest backend/ml-training/ato/tests -q`, offline (a fake opener for MLflow; tiny synthetic data).
  - Integration tests (`*.integration.js`) run on the production stack: all Docker services up, `DB_BACKEND=postgres`, `STREAMING_BACKEND=kafka`, `CACHE_BACKEND=redis`, `GRAPH_BACKEND=neo4j`, migrations 022–025 applied, Triton serving `ato-risk-v1`, gateway **stopped**. No SQLite, no in-memory platform fallbacks, no `USE_LLM=false`.
- **Workflow:**
  - Node, vitest, Python and the gateway run from the repo root.
  - Conventional commits ending `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
  - Branch `feature/ato-4` (from main @ `667ad21`, plus the controller's `5bb1107`). Implementers commit their own task and never push. Implementers run strictly one at a time (R8).
- **Test commands:**
  - Unit (Node): `npx vitest run backend/agents/core/account-security backend/services/ato backend/evaluation/ato backend/evaluation/shared backend/streaming/__tests__ backend/services/business/__tests__/seller-ato-router.test.js backend/agents/specialized/__tests__ backend/agents/core/safety/__tests__/audit-log.test.js backend/agents/core/safety/__tests__/coverage.test.js backend/agents/core/safety/__tests__/fairness.test.js backend/agents/core/safety/__tests__/label-store.test.js backend/agents/core/safety/__tests__/label-metrics.test.js backend/services/case-queue backend/services/trust-safety/__tests__ backend/gateway/__tests__/safety-cors.test.js`
  - Unit (Python): `python3 -m pytest backend/ml-training/ato/tests -q`
  - UI: `npx vite build`
  - Integration: `npm run test:integration:ato`

## File Structure

```
backend/agents/core/account-security/model-vector.js, score-event.js, event-schema.js            # CREATE/MODIFY (Task 1)
backend/agents/core/account-security/__tests__/model-vector.test.js                               # CREATE (Task 1)
backend/evaluation/ato/__tests__/feature-parity.test.js, backend/services/ato/__tests__/ingestion.test.js   # CREATE/MODIFY (Task 1)
backend/evaluation/ato/seeds.js, parity-fixture.js                                                 # CREATE (Task 1, 3)
backend/ml-training/ato/ato_features.py, fixtures/feature-parity.json, tests/conftest.py, tests/test_features_parity.py   # CREATE (Task 1)
backend/services/ato/simulator/campaigns.js, plan.js, ground-truth-store.js, benign.js, step-up-responder.js, cli.js   # MODIFY (Task 2)
backend/services/ato/__tests__/simulator-ring.test.js                                              # CREATE (Task 2)
backend/evaluation/ato/training-export.js, training-export-cli.js, package.json (script)           # CREATE/MODIFY (Task 3)
backend/evaluation/ato/__tests__/training-export.test.js, .gitignore                               # CREATE/MODIFY (Task 3)
backend/ml-training/ato/ato_dataset.py, ato_train.py, ato_export.py, mlflow_rest.py, ato_score_onnx.py   # CREATE (Task 4)
backend/ml-training/ato/tests/test_dataset.py, test_train.py, test_mlflow_rest.py, test_score_onnx.py   # CREATE (Task 4)
backend/ml-training/model-repository/ato-risk-v1/config.pbtxt, 1/model.onnx, meta.json, model_card.json   # CREATE (Task 4, generated)
backend/ml-training/ato/reports/ato-risk-v1-training.json                                          # CREATE (Task 4, generated)
backend/agents/core/account-security/inference-client.js, drift.js                                 # CREATE (Task 5)
backend/services/ato/model/model-meta.js, model-scorer.js                                          # CREATE (Task 5)
backend/agents/core/account-security/__tests__/inference-client.test.js, drift.test.js            # CREATE (Task 5)
backend/services/ato/__tests__/model-scorer.test.js                                                # CREATE (Task 5)
backend/services/ato/model/blend.js, policies/ato-pack.js, ingestion.js, prevention.js, executor.js, boot.js, api.js   # CREATE/MODIFY (Task 6)
src/components/ato/atoFormat.js                                                                    # MODIFY (Task 6): POLICY_LABELS
backend/services/ato/__tests__/model-wiring.test.js, ato-pack.test.js, boot.test.js, label-wall.test.js   # CREATE/MODIFY (Task 6)
backend/shared/common/migrations/025-ato-campaigns.js, 025-ato-campaigns.pg.sql, migrations/index.js, init-postgres.sql, database.js   # CREATE/MODIFY (Task 7)
backend/services/ato/tables.js, constants.js, campaigns/store.js, simulator/cleanup.js             # MODIFY/CREATE (Task 7)
backend/services/ato/__tests__/migration-025.test.js, simulator-runner.test.js                     # CREATE/MODIFY (Task 7)
backend/agents/core/account-security/infra-hash.js, infra-counters.js                              # CREATE (Task 8)
backend/services/ato/campaigns/config.js, hash-key.js, redis-counter-store.js, config/ato-campaign-v1.json   # CREATE (Task 8)
backend/evaluation/shared/memory-counter-store.js                                                  # CREATE (Task 8)
backend/agents/core/account-security/__tests__/infra-counters.test.js                              # CREATE (Task 8)
backend/services/ato/__tests__/campaign-counters.test.js, evaluation/shared/__tests__/memory-query-db-guard.test.js   # CREATE/MODIFY (Task 8)
backend/services/ato/campaigns/detect.js, neo4j-graph.js, service.js                               # CREATE (Task 9)
backend/evaluation/shared/memory-campaign-graph.js                                                 # CREATE (Task 9)
backend/services/ato/__tests__/campaign-detect.test.js, campaign-service.test.js, neo4j-graph.test.js   # CREATE (Task 9)
backend/services/ato/campaigns/boost.js, prevention.js, executor.js                                # CREATE/MODIFY (Task 10)
backend/evaluation/ato/prevention-eval.js, prevention-eval-cli.js                                  # MODIFY (Task 10): --campaign-boost
backend/services/ato/__tests__/campaign-boost.test.js, evaluation/ato/__tests__/prevention-eval.test.js   # CREATE/MODIFY (Task 10)
backend/evaluation/ato/benchmark.js, benchmark-cli.js, reports/benchmark/                          # CREATE (Task 11)
backend/evaluation/ato/__tests__/benchmark.test.js                                                 # CREATE (Task 11)
backend/agents/core/safety/governance/fairness.js, fairness-store.js, frameworks.js                # MODIFY (Task 12)
backend/services/ato/governance/fairness-source.js, coverage-ato.js, model/card.js                 # CREATE (Task 12)
backend/services/trust-safety/governance/fairness-runner.js, cards.js, api/index.js, gateway/server.js   # MODIFY (Task 12)
backend/agents/core/safety/__tests__/fairness.test.js, coverage.test.js; services/ato/__tests__/ato-governance.test.js   # MODIFY/CREATE (Task 12)
backend/services/ato/api.js, overview.js, benchmark-reports.js                                     # MODIFY/CREATE (Task 13)
backend/services/ato/__tests__/api-intelligence.test.js                                            # CREATE (Task 13)
src/pages/ato/Campaigns.jsx, src/pages/ato/AtoBenchmark.jsx, src/components/ato/ActiveCampaignsTile.jsx, src/components/ato/CampaignGraph.jsx, atoFormat.js, App.jsx, Layout.jsx, pages/ato/AtoOverview.jsx   # CREATE/MODIFY (Task 14)
backend/services/ato/__tests__/ui-ato-format.test.js                                               # MODIFY (Task 14)
backend/services/ato/__tests__/ato-4.integration.js, helpers/stack.js                              # CREATE/MODIFY (Task 15a)
CLAUDE.md, .env.example                                                                            # MODIFY (Tasks 6, 9, 15a, 15b)
```

## One-time setup (Task 0, controller)

Verified while writing, read-only on `feature/ato-4` @ `5bb1107` (main @ `667ad21` + Triton ports / skl2onnx). No DB, Redis, Neo4j, MLflow or Triton call was made.

- **Repository:**
  - Migrations end at 024 (`migrations/index.js:29,55`). No `ato_campaigns`, `model/`, `campaigns/`, `model-vector.js`, `inference-client.js`, `drift.js`, `infra-*.js` or `backend/ml-training/ato/` exists.
  - `backend/ml-training/model-repository/` holds only `onboarding-risk-v1/config.pbtxt` (no weights). `docker-compose.yml:248-265`: Triton 24.01, host ports 8010-8012, bind mount `./backend/ml-training/model-repository:/models`, `--strict-model-config=false --exit-on-error=false --strict-readiness=false`, default model-control mode. MLflow 2.12.1 (`:232-246`) with `--default-artifact-root /mlflow/artifacts`.
  - `backend/ml-training/requirements.txt` already pins `skl2onnx>=1.21.0`, `onnx<1.18`, `protobuf<6`.
  - `ioredis` 5.10.0 and `neo4j-driver` 5.28.3 are in `backend/node_modules` (ES imports from `backend/**` resolve there). `react-force-graph-2d` is a root dependency (used by `src/pages/SellerNetworkAnalysis.jsx`).
  - `.env` contains `CACHE_BACKEND=redis`, `GRAPH_BACKEND=neo4j`, `TRITON_URL=`, `MLFLOW_TRACKING_URI=`, `NEO4J_URL=`, `NEO4J_USER=`, `NEO4J_PASSWORD=`, `REDIS_URL=` (grep -q only). No `ATO_*` variable is set (all ATO switches use their defaults).
  - Python (Anaconda 3.13): scikit-learn 1.7.2, skl2onnx 1.21.0, onnx 1.17.0, onnxruntime 1.23.2, numpy 2.2.6, pandas 2.3.3, pytest 8.4.2. No `mlflow` package. No root `pytest.ini`/`conftest.py` (only `backend/safety-lab/tests`, `backend/evaluation/tests`, `.../agentdojo/tests` have conftests).
  - Offline probe (scratch, not committed): HGB on 14 features with −1 sentinels → skl2onnx (`zipmap: false`, opset 17) gives input `features` `[None, 14]`, outputs `label` (INT64 `[None]`) and `probabilities` (FP32 `[None, 2]`), opsets `ai.onnx.ml` 1 + `''` 17, IR 8; max |p_onnx − p_sklearn| = 9.2e-8; size 111 KB (50 iterations) / 340 KB (300 iterations). With NaN instead of −1 the parity is also 8.5e-8.
  - Offline probe: `buildDataset(777)` (30 sellers) → 3,311 events, 1,123 scored rows, 54 positive, 5 campaigns, 0.96 s.
- **Core account-security:**
  - `features.json` `ato-features-v2`, 15 features, `campaign_infra` `status: reserved` (always null; weight 0 in `ato-weights-v4.json`). `listSourceFiles` includes `.json` (`import-scan.js:15`), so `features.json` is under the "never says seller" check.
  - `computeFeatures(event, inputs)` → `{ raw, signal }` (`features.js:87-101`); `gatherInputs` (`context.js:5-30`) returns `{ device, session, previousSession, previousIpRep, ipRep, identity, loginHours, changes72h, external7d, failCounts: { account, ip, device } }`.
  - `scoreAuthEvent` returns the score plus `raw` and offers `onFeatures` (`score-event.js:9-16`). Ingestion strips `raw` before storing (`ingestion.js:124-125`).
  - `normalizeAuthEvent` hashes the fingerprint into `deviceId = sha256(account:fp)` and drops it (`event-schema.js:44,67`; `devices.js:10`).
  - `EventStore.listWindow({ sinceIso, untilIso, limit })` returns `{ events, truncated }` ascending (`events.js:61-68`).
- **Seller wiring:**
  - `ATO_PACK`: 4 policies, `PACK_VERSION = 1`, ids frozen in `ATO_POLICY_IDS` (`ato-pack.js:14-42`); registered by `initSafety({ getDb: getDbOps, packs: [MARKETPLACE_PACK, ATO_PACK] })` (`gateway/server.js:484`); an existing row is never overwritten (`policy-registry.js:197-225`). `decide.js:13` maps policy → action; `executor.js:42` keys the rollup by the four ids; `api.js:138` lists ATO modes from `ATO_POLICY_IDS`; `src/components/ato/atoFormat.js:26-33` labels the four.
  - `ActionExecutor._mode(policyId)` (`executor.js:73-83`) resolves registry mode with the forced-shadow fallbacks; the record is built at `executor.js:121-129`.
  - `AtoPrevention.handle(event, { raw, watchUntil })` → `_handle` → `_decide(event, chain, base, review, watched)`; the watch is applied at `prevention.js:158`; the decision object at `:168-172`.
  - `AtoIngestion`: setters `setPrevention` / `setNotifier` (`ingestion.js:66-69`); `_ingestOnce` order validate → duplicate → identity → reputation → score → `_applyState` → insert → notify → prevent (`:109-141`); `createAtoIngestion({ getDb, ... })` (`:318-332`).
  - `boot.js` attach order ingestion → notifications → prevention → recovery → backstop → scheduler (`boot.js:65-97`); each attach is failure-isolated with code-only reasons.
  - `/status` whitelist kinds and `componentStatus` (`api.js:104-172`); `/overview` single-flight cache (`api.js:280-291`).
  - `cleanup.js` `RUN_TABLES` (14 tables, `:23-38`) and `COUNT_ORDER` (`:39`), pinned exactly by `simulator-runner.test.js:72-75,102`.
  - `label-wall.test.js:14-23` `DETECTION_ENTRIES`; `constants-once.test.js` forbids restated shared values in `services/ato` and `evaluation/ato`.
- **Simulator:** `CAMPAIGN_TYPES = ATTACK_TYPES` (five, `plan.js:20`, `ground-truth-store.js:14`), `PROCESS_ORDER` (`plan.js:23`), campaign id `CMP-${idPrefix}-${type}` (`plan.js:89`), attacker bank per seller (`campaigns.js:30`), `GroundTruthStore.record` validates `attackType ∈ ATTACK_TYPES` (`ground-truth-store.js:19-21`), step-up responder by attack type (`step-up-responder.js:22-35`), CLI campaigns validated against `CAMPAIGN_TYPES` (`cli.js:62-65`).
- **Evaluation:** `replayPlan` (`replay.js:28-50`), `createCapturingScorer` (`replay.js:20-26`), `planFor` / `syntheticSellers` / `DEFAULT_ANCHOR` (`datasets.js:13-24`), `privateRegistry` / `summarizePrevention` / `evaluatePrevention` (`prevention-eval.js:39-201`), `createMemoryQueryDb` (`evaluation/shared/memory-query-db.js:32-94`), production import guard (`evaluation/shared/__tests__/memory-query-db-guard.test.js`).
- **Agent:** `ATODetectionAgent` registers `get_session_timeline` with `createSessionTimelineTool()` (factory db) at `ato-detection-agent.js:396`; `registerTool(name, description, handler)` overwrites (`base-agent.js:206-208`); legacy tools read live `ato_events` through `database.js` (`ato-detection-agent.js:13,153`). `GreyZoneReviewer({ getAgent, budget, limiter, costProbe, config })` (`review.js:62-63`), private budget pattern in `ato-2.integration.js:116-126`.
- **Phase e:** `computeFairness(checks, config)` with `ACTION_RATES` and scalar actions (`fairness.js:11-129`); `FairnessStore.record/list/latest` without scope (`fairness-store.js:15-44`); `runFairnessAudit({ load })` (`fairness-runner.js:31-39`), scheduler `startFairnessAudits` (`:41-66`), started in the gateway (`server.js:1195-1199`). `FRAMEWORKS` (6 catalogues, `frameworks.js:113-126`); `buildCoverageMatrix` flags `unmapped_subject` (`coverage-matrix.js:31`); `/governance/coverage` and `/governance/cards` (`trust-safety/api/index.js:877-892`); `policyCardsFor` (`cards.js:16-35`); `buildModelCards` reads ml_models registries only (`evaluation/safety/governance/model-cards.js:66-97`).
- **Graph / Redis clients:** `getNeo4jDriver()` singleton from `NEO4J_URL`/`NEO4J_USER`/`NEO4J_PASSWORD` (`graph/neo4j-client.js:18-36`); `getRedisClient()` returns null unless `CACHE_BACKEND=redis` (`shared/common/redis-client.js:17-25`), `isRedisAvailable()` (`:76-78`). The existing ML Triton client (`services/ml-platform/models/triton-client.js`) has no timeout below 5 s and no breaker, and core cannot import `services/`, so ATO-4 adds its own core client.

```bash
cd /Users/ranakhan/ClaudeCodeTest/fraud-detection-dashboard
git status --short && git branch --show-current && git log --oneline -2    # clean, feature/ato-4, 5bb1107 on 667ad21
SCRATCH=<controller scratchpad dir>
PSQL="docker exec fraud-detection-dashboard-postgres-1 psql -U fraud_user -d fraud_detection -At"
# 1) Snapshots (compared in 15a/15b)
$PSQL -c "select policy_id, data::text from safety_policies order by 1" > "$SCRATCH/ato4-policies-before.txt"
$PSQL -c "select policy_id, data->>'mode' from safety_policies order by 1" > "$SCRATCH/ato4-modes-before.txt"
$PSQL -c "select agent_id, data::text from capability_manifests order by 1" > "$SCRATCH/ato4-containment-before.txt"
$PSQL -c "select data from safety_controls where control_id='global'" > "$SCRATCH/ato4-controls-before.txt"
for t in sellers ato_events profile_updates risk_events seller_risk_profiles cases payouts safety_labels safety_reviewers safety_fairness_audits; do
  $PSQL -c "select '$t', count(*) from $t"
done > "$SCRATCH/ato4-rowcounts-before.txt"
$PSQL -c "select coalesce(max((data->>'seq')::bigint),0) from safety_audit_log" > "$SCRATCH/ato4-audit-before.txt"
# 2) Baselines (15a reports only NEW failures)
npx vitest run 2>&1 | tail -6 > "$SCRATCH/ato4-vitest-baseline.txt"
python3 -m pytest backend/evaluation/tests -q 2>&1 | tail -3 > "$SCRATCH/ato4-pytest-baseline.txt"   # existing Python suite, for comparison only
# 3) Services the plan relies on (read-only; no values printed)
curl -s -o /dev/null -w 'triton %{http_code}\n' http://localhost:8010/v2/health/ready
curl -s http://localhost:8010/v2/repository/index -X POST | head -c 300; echo          # onboarding-risk-v1 UNAVAILABLE is expected
curl -s -o /dev/null -w 'mlflow %{http_code}\n' http://localhost:5001/health
curl -s "http://localhost:5001/api/2.0/mlflow/experiments/get-by-name?experiment_name=ato-risk" | head -c 200; echo   # RESOURCE_DOES_NOT_EXIST expected
curl -s -o /dev/null -w 'mlflow-artifacts proxy %{http_code}\n' "http://localhost:5001/api/2.0/mlflow-artifacts/artifacts?path="   # 200 = proxy on (ruling 6); 404/503 = off -> artifacts stay repo-only
docker exec fraud-detection-dashboard-redis-1 redis-cli ping                                  # PONG (container name: check `docker compose ps`)
docker exec fraud-detection-dashboard-neo4j-1 cypher-shell -u neo4j -p "$(grep '^NEO4J_PASSWORD=' .env | cut -d= -f2-)" 'RETURN 1' >/dev/null && echo 'neo4j ok'   # password never echoed
docker exec fraud-detection-dashboard-neo4j-1 cypher-shell -u neo4j -p "$(grep '^NEO4J_PASSWORD=' .env | cut -d= -f2-)" 'MATCH (n) WHERE n:AtoAccount OR n:AtoInfra RETURN count(n)'   # 0 (labels unused)
grep -q '^SAFETY_ADMIN_TOKEN=' .env && echo 'admin token set (infra key derivable)' || echo 'SAFETY_ADMIN_TOKEN missing -> campaigns OFF unless ATO_INFRA_HASH_KEY'
grep -q '^ATO_INFRA_HASH_KEY=' .env && echo 'explicit infra key set' || echo 'infra key derived from SAFETY_ADMIN_TOKEN'
```

4) **Coverage sources (ruling 19).** Check each identifier and title of Task 12's ATT&CK and SP 800-63B lists against the primary sources (attack.mitre.org technique pages; NIST SP 800-63B Rev 3 HTML at pages.nist.gov/800-63-3/sp800-63b.html, and whether Rev 4 renumbers the section). Write `.superpowers/sdd/2026-12-14-ato-4-intelligence/coverage-sources.md` with one line per identifier: `id | title as published | verified | URL | retrieved date` or `id | — | not found`. Task 12's implementer copies exactly that into `frameworks.js`.

Expected:
- 29 policy rows (25 + 4 `TS-ATO-*` shadow); 3 containment rows; the kill switch off.
- The vitest baseline is about 25 failed files / 6 failed tests / 2413 passed (ATO-3 end). Record the actual numbers.

No `.env` change in Task 0.

---
### Task 1: One feature vector for Node and Python — signals from the scorer, the model vector, the inputs capture hook, the Python port and the parity fixture

**Files:**
- Create: `backend/agents/core/account-security/model-vector.js`, `backend/agents/core/account-security/__tests__/model-vector.test.js`, `backend/evaluation/ato/seeds.js`, `backend/evaluation/ato/parity-fixture.js`, `backend/evaluation/ato/__tests__/feature-parity.test.js`, `backend/ml-training/ato/ato_features.py`, `backend/ml-training/ato/fixtures/feature-parity.json` (generated), `backend/ml-training/ato/tests/conftest.py`, `backend/ml-training/ato/tests/test_features_parity.py`
- Modify: `backend/agents/core/account-security/score-event.js` (return `signal`, `onInputs`), `backend/agents/core/account-security/event-schema.js` (return `fingerprint` beside the event), `backend/services/ato/ingestion.js:124-126` (strip `signal` too), `backend/evaluation/ato/replay.js:20-26` (`captureInputs`), `backend/services/ato/__tests__/ingestion.test.js`

**Interfaces:**
- Consumes: `FEATURE_DEFS`, `FEATURES_VERSION`, `computeFeatures`, `SCORED_TYPES` (`features.js`); `gatherInputs` (`context.js`); `replayPlan`, `createCapturingScorer` (`replay.js`); `planFor` (`datasets.js`); `ATO_WEIGHTS` (`scoring.js`).
- Produces:
  - core `model-vector.js`: `MODEL_FEATURE_IDS` (frozen string[]), `MODEL_MISSING` (−1), `MODEL_VECTOR_VERSION` (= `FEATURES_VERSION`), `toModelVector(signal, ids = MODEL_FEATURE_IDS) -> number[]`.
  - `scoreAuthEvent({ ..., onInputs })` returns `{ ...score, raw, signal }`; `onInputs(inputs)` receives the exact `gatherInputs` result.
  - `normalizeAuthEvent(raw)` → `{ ok: true, accountId, event, fingerprint }` (`fingerprint`: string | null; never inside `event`).
  - `createCapturingScorer({ weights, bands, capture = null, captureInputs = null })` where `captureInputs(eventId, inputs, normalizedEvent)`; `replayPlan({ ..., capture, captureInputs })`.
  - `evaluation/ato/seeds.js`: `PARITY_SEED = 777`, `TRAINING_SPLITS`, `BENCHMARK_SEEDS`, `BENCHMARK_ANCHOR`, `BOOST_SEEDS`, `CALIBRATION_SEEDS_USED` (frozen).
  - `evaluation/ato/parity-fixture.js`: `exportEvent(event)`, `exportInputs(inputs)`, `tokenizeCase({ event, inputs })`, `EDGE_CASES`, `buildParityFixture({ seed = PARITY_SEED, perType = 14 }) -> Promise<{ featuresVersion, modelFeatureIds, missing, cases }>`, `PARITY_FIXTURE_URL`; run as a script with `--write` to regenerate the fixture.
  - Python `ato_features.py`: `FEATURES_JSON`, `MISSING`, `load_defs(path)`, `applies_to(defn, type)`, `apply_transform(t, raw)`, `compute_raw(defn, event, inputs)`, `compute_signals(event, inputs, defs)`, `model_feature_ids(defs)`, `to_model_vector(signals, ids)`.

- [ ] **Step 1: Write the failing tests**

`backend/agents/core/account-security/__tests__/model-vector.test.js`:

```js
// Plan ATO-4 ruling 2: the model's input is the scorer's signal vector in features.json order (reserved features excluded),
// missing = -1. The scorer hands back the signals (never stored) and an onInputs capture hook (offline parity only).
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { FEATURE_DEFS, FEATURES_VERSION } from '../features.js';
import { MODEL_FEATURE_IDS, MODEL_MISSING, MODEL_VECTOR_VERSION, toModelVector } from '../model-vector.js';
import { scoreAuthEvent } from '../score-event.js';
import { normalizeAuthEvent } from '../event-schema.js';

const W = JSON.parse(readFileSync(new URL('../../../../services/ato/config/ato-weights-v4.json', import.meta.url), 'utf8'));

describe('model vector', () => {
  it('lists every non-reserved feature in file order (14 today; campaign_infra is reserved)', () => {
    expect(MODEL_FEATURE_IDS).toEqual(FEATURE_DEFS.filter(d => d.status !== 'reserved').map(d => d.id));
    expect(MODEL_FEATURE_IDS).toHaveLength(14);
    expect(MODEL_FEATURE_IDS).not.toContain('campaign_infra');
    expect(Object.isFrozen(MODEL_FEATURE_IDS)).toBe(true);
    expect(MODEL_VECTOR_VERSION).toBe(FEATURES_VERSION);
    expect(MODEL_MISSING).toBe(-1);
  });
  it('maps null, undefined and non-finite signals to -1 and keeps zeros', () => {
    const signal = Object.fromEntries(MODEL_FEATURE_IDS.map((id, i) => [id, i === 0 ? 0 : i === 1 ? null : i === 2 ? Number.NaN : i === 3 ? undefined : 0.5]));
    const v = toModelVector(signal);
    expect(v.slice(0, 5)).toEqual([0, -1, -1, -1, 0.5]);
    expect(v).toHaveLength(14);
    expect(toModelVector(null)).toEqual(Array(14).fill(-1));
  });
});

describe('scoreAuthEvent hands back signals and inputs (never stored)', () => {
  const history = {
    device: async () => null, session: async () => null, previousSession: async () => null, ipReputation: async () => ({ networkType: 'vpn', abuseScore: 70 }),
    identity: async () => ({ mfa: { enabled: true, method: 'sms' } }), loginHours: async () => [], countChanges: async () => 0, externalSignals: async () => 0, countEvents: async () => 0
  };
  const event = { eventId: 'E1', type: 'LOGIN_SUCCESS', deviceId: 'D1', sessionId: 'S1', ip: '198.51.100.7', geo: null, ts: '2026-12-01T10:00:00.000Z' };
  it('returns signal equal to the features the score was computed from; onInputs gets the gathered inputs once', async () => {
    const seen = [];
    const inputs = [];
    const s = await scoreAuthEvent({ event, accountId: 'A1', history, weights: W, onFeatures: (f) => seen.push(f), onInputs: (i) => inputs.push(i) });
    expect(s.signal).toBe(seen[0].signal);
    expect(s.signal.network_risk).toBe(0.5);
    expect(inputs).toHaveLength(1);
    expect(inputs[0].ipRep).toEqual({ networkType: 'vpn', abuseScore: 70 });
    expect(inputs[0].identity).toEqual({ mfa: { enabled: true, method: 'sms' } });
  });
});

describe('normalizeAuthEvent returns the fingerprint beside the event (ruling 13)', () => {
  it('fingerprint is returned but never part of the stored event', () => {
    const n = normalizeAuthEvent({ schemaVersion: 1, eventId: 'E1', type: 'LOGIN_SUCCESS', accountId: 'A1', simulated: true, runId: 'R1', ts: '2026-12-01T10:00:00.000Z', deviceFingerprint: 'fp:abc' });
    expect(n.ok).toBe(true);
    expect(n.fingerprint).toBe('fp:abc');
    expect(JSON.stringify(n.event)).not.toContain('fp:abc');
    expect(normalizeAuthEvent({ schemaVersion: 1, eventId: 'E2', type: 'LOGIN_SUCCESS', accountId: 'A1', simulated: true, runId: 'R1', ts: '2026-12-01T10:00:00.000Z' }).fingerprint).toBeNull();
  });
});
```

`backend/evaluation/ato/__tests__/feature-parity.test.js`:

```js
// Plan ATO-4 ruling 3: the committed parity fixture (also read by the Python pytest) is faithful to the production scoring
// path, deterministic, and not vacuous. A features.js change makes this fail until the fixture is regenerated
// (node backend/evaluation/ato/parity-fixture.js --write), after which the Python test must match it too.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { computeFeatures, FEATURES_VERSION, SCORED_TYPES } from '../../../agents/core/account-security/features.js';
import { MODEL_FEATURE_IDS, toModelVector } from '../../../agents/core/account-security/model-vector.js';
import { buildParityFixture, PARITY_FIXTURE_URL, EDGE_CASES, tokenizeCase } from '../parity-fixture.js';

const fixture = JSON.parse(readFileSync(PARITY_FIXTURE_URL, 'utf8'));

describe('feature parity fixture', () => {
  it('matches this features.json version and the model feature order', () => {
    expect(fixture.featuresVersion).toBe(FEATURES_VERSION);
    expect(fixture.modelFeatureIds).toEqual([...MODEL_FEATURE_IDS]);
    expect(fixture.missing).toBe(-1);
  });
  it('every case recomputes exactly (signals and vector) from its tokenised event and inputs', () => {
    for (const c of fixture.cases) {
      const { signal } = computeFeatures(c.event, c.inputs);
      expect(signal, c.name).toEqual(c.signal);
      expect(toModelVector(signal), c.name).toEqual(c.vector);
    }
  });
  it('is not vacuous: >= 120 replay cases + the edge cases, every scored type, every feature non-null and null somewhere', () => {
    const replay = fixture.cases.filter(c => c.name.startsWith('replay:'));
    expect(replay.length).toBeGreaterThanOrEqual(120);
    expect(fixture.cases.filter(c => c.name.startsWith('edge:'))).toHaveLength(EDGE_CASES.length);
    expect(new Set(replay.map(c => c.event.type))).toEqual(SCORED_TYPES);
    for (const id of MODEL_FEATURE_IDS) {
      expect(fixture.cases.some(c => typeof c.signal[id] === 'number' && c.signal[id] > 0), id).toBe(true);
      expect(fixture.cases.some(c => c.signal[id] === null), id).toBe(true);
    }
  });
  it('carries no simulator id, IP or fingerprint (tokenised placeholders only)', () => {
    const s = JSON.stringify(fixture);
    expect(s).not.toMatch(/SLR-|SES-|AEV-|fp:|\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b|btok_|@example\.test/);
    const t = tokenizeCase({ event: { type: 'X', ip: '10.0.0.1', deviceId: 'abc', sessionId: 'SES-1' }, inputs: { session: { ip: '10.0.0.1', deviceId: 'zzz' } } });
    expect(t.event.ip).toBe(t.inputs.session.ip);          // equality kept
    expect(t.event.deviceId).not.toBe(t.inputs.session.deviceId);
  });
  it('is deterministic: rebuilding gives the committed file', async () => {
    expect(JSON.parse(JSON.stringify(await buildParityFixture()))).toEqual(fixture);
  }, 60000);
});
```

Append to `backend/services/ato/__tests__/ingestion.test.js`, inside `describe('AtoIngestion.ingest', ...)` (it uses the file's `ing`, `db`, `raw(n)` and `rows(db, t)` set up at `ingestion.test.js:10-22`):

```js
  it('ATO-4: the stored score never carries the signals (ruling 10: sibling fields only, score shape unchanged)', async () => {
    const r = await ing.ingest(raw(1));
    expect(r.status).toBe('ingested');
    const [ev] = rows(db, 'auth_events');
    expect(ev.score).toBeTruthy();
    expect(Object.keys(ev.score)).not.toContain('signal');
    expect(Object.keys(ev.score)).not.toContain('raw');
    expect(r.score.signal).toBeUndefined();
  });
```

`backend/ml-training/ato/tests/conftest.py`:

```python
"""Puts backend/ml-training/ato on sys.path (the directory name has a hyphen, so it is not a package)."""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
```

`backend/ml-training/ato/tests/test_features_parity.py`:

```python
"""Plan ATO-4 ruling 3: the Python port computes the same signals and model vector as the Node scorer on every case of
the committed fixture (generated from the production scoring path)."""
import json
import math
import os

import ato_features as F

FIXTURE = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), 'fixtures', 'feature-parity.json')


def load():
    with open(FIXTURE, encoding='utf-8') as f:
        return json.load(f)


def close(a, b):
    if a is None or b is None:
        return a is None and b is None
    return math.isclose(float(a), float(b), rel_tol=1e-12, abs_tol=1e-12)


def test_defs_match_fixture():
    fx = load()
    defs = F.load_defs()
    assert defs['version'] == fx['featuresVersion']
    assert F.model_feature_ids(defs) == fx['modelFeatureIds']
    assert F.MISSING == fx['missing']


def test_every_case_matches():
    fx = load()
    defs = F.load_defs()
    ids = F.model_feature_ids(defs)
    assert len(fx['cases']) >= 120
    for c in fx['cases']:
        sig = F.compute_signals(c['event'], c['inputs'], defs)
        for fid, want in c['signal'].items():
            assert close(sig[fid], want), (c['name'], fid, sig[fid], want)
        vec = F.to_model_vector(sig, ids)
        assert all(close(a, b) for a, b in zip(vec, c['vector'])), c['name']


def test_transforms_edge_semantics():
    assert F.apply_transform({'kind': 'ramp', 'from': 2, 'to': 6}, None) is None
    assert F.apply_transform({'kind': 'ramp', 'from': 2, 'to': 6}, 4) == 0.5
    assert F.apply_transform({'kind': 'lookup', 'map': {'a': 0.2}, 'default': None}, 'zzz') is None
    assert F.apply_transform({'kind': 'max_ramp', 'windows': {'m15': [3, 10], 'h1': [5, 20]}}, {'m15': 10}) == 1.0
    assert F.apply_transform({'kind': 'max_ramp', 'windows': {'m15': [3, 10]}}, {}) == 0.0
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npx vitest run backend/agents/core/account-security/__tests__/model-vector.test.js backend/evaluation/ato/__tests__/feature-parity.test.js backend/services/ato/__tests__/ingestion.test.js`
Expected: FAIL (`model-vector.js` and `parity-fixture.js` not found; `signal` undefined; `fingerprint` undefined; the ingestion assertion fails because `signal` is stored once Step 3's score change lands without the ingestion change — run it after Step 3 to see it pass).

Run: `python3 -m pytest backend/ml-training/ato/tests/test_features_parity.py -q`
Expected: FAIL (`ModuleNotFoundError: ato_features`).

- [ ] **Step 3: Implement**

`backend/agents/core/account-security/model-vector.js`:

```js
// backend/agents/core/account-security/model-vector.js
/** The trained model's input (plan ATO-4 ruling 2): the scorer's signals for every non-reserved feature of features.json,
 *  in file order, with a missing (null / non-finite) signal as -1 (every signal is in [0, 1], so -1 is out of range; a
 *  JSON tensor cannot carry NaN). Defined once here (F5); the Python trainer derives the same list from the same file. */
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

`backend/agents/core/account-security/score-event.js` — replace the function with:

```js
export async function scoreAuthEvent({ event, accountId, history, weights, bands = DEFAULT_BANDS, defs = FEATURE_DEFS, now = () => performance.now(), onFeatures = null, onInputs = null }) {
  const t0 = now();
  const inputs = await gatherInputs(event, history, { accountId, defs });
  if (onInputs) onInputs(inputs);
  const features = computeFeatures(event, inputs, defs);
  if (onFeatures) onFeatures(features);
  const s = scoreFeatures(features, weights, bands);
  return { ...s, weightsVersion: weights.version, featuresVersion: FEATURES_VERSION, bands: { ...bands }, computedMs: Math.round((now() - t0) * 100) / 100, raw: features.raw, signal: features.signal };
}
```

and extend the header comment: "`signal` (ATO-4) is returned like `raw` and never stored: it feeds the model step. `onInputs` (offline only) receives the gathered inputs (feature parity fixture, training export)."

`backend/agents/core/account-security/event-schema.js` — in the success return add `fingerprint: fp,` after `accountId: id,` and extend the header: "The raw fingerprint is also returned beside the event (never inside it) so the domain wiring can derive a keyed cross-account device key (ATO-4); it is never stored."

`backend/services/ato/ingestion.js:124-126`:

```js
      const { raw: featureRaw = null, signal: featureSignal = null, ...score } = await this.scorer.score(e, sellerId, this.history);
      e.score = score;   // stored without raw / signal: byte-identical to ATO-1 (plan ATO-2 ruling 4; ATO-4 ruling 10)
      raw = featureRaw;  // never stored: handed to the post-commit prevention hook only (the kill chain reads it)
      signal = featureSignal;   // never stored: the model step's input (Task 6)
```

with `let signal = null;` declared next to `let raw = null;` (Task 6 uses it).

`backend/evaluation/ato/seeds.js`:

```js
// backend/evaluation/ato/seeds.js
/** Every seed set ATO-4 uses, defined once (F5) and disjoint (plan ATO-4 rulings 4, 15, 17). Seeds already used before
 *  ATO-4: calibration train 101-106, reference 201-206 and 301-306, held-out 401-406 (CLAUDE.md, ATO-2). */
const range = (a, b) => Object.freeze(Array.from({ length: b - a + 1 }, (_, i) => a + i));
export const CALIBRATION_SEEDS_USED = Object.freeze([...range(101, 106), ...range(201, 206), ...range(301, 306), ...range(401, 406)]);
export const PARITY_SEED = 777;
export const TRAINING_SPLITS = Object.freeze({
  // anchors > 14 days + 60 min apart: each split's events (history included) are strictly later than the previous split's
  train: Object.freeze({ seeds: range(501, 540), anchor: '2026-10-11T12:00:00.000Z' }),
  validation: Object.freeze({ seeds: range(541, 550), anchor: '2026-10-26T12:00:00.000Z' }),
  test: Object.freeze({ seeds: range(551, 560), anchor: '2026-11-10T12:00:00.000Z' })
});
export const BOOST_SEEDS = range(611, 616);
export const BENCHMARK_SEEDS = range(601, 606);
export const BENCHMARK_ANCHOR = '2026-12-08T12:00:00.000Z';
```

Add to `feature-parity.test.js` one more case: the five sets are pairwise disjoint and none intersects `CALIBRATION_SEEDS_USED` (import them from `../seeds.js`; build a `Set` per set and assert the summed sizes equal the union size).

`backend/evaluation/ato/parity-fixture.js`:

```js
// backend/evaluation/ato/parity-fixture.js
/**
 * The Node <-> Python feature parity fixture (plan ATO-4 ruling 3). Cases are captured from the PRODUCTION scoring path
 * (scoreAuthEvent through the replay's capturing scorer, onInputs + onFeatures) on one seeded plan, plus hand-made edge
 * cases. Each case is tokenised (ids and IPs -> stable placeholders, equality inside the case kept) and checked to recompute
 * to the captured signals before it is accepted (fixture_not_faithful otherwise). Evaluation-only.
 * Regenerate: node backend/evaluation/ato/parity-fixture.js --write
 */
import { writeFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { computeFeatures, FEATURES_VERSION, SCORED_TYPES } from '../../agents/core/account-security/features.js';
import { MODEL_FEATURE_IDS, MODEL_MISSING, toModelVector } from '../../agents/core/account-security/model-vector.js';
import { ATO_WEIGHTS } from '../../services/ato/scoring.js';
import { replayPlan } from './replay.js';
import { planFor } from './datasets.js';
import { PARITY_SEED } from './seeds.js';

export const PARITY_FIXTURE_URL = new URL('../../ml-training/ato/fixtures/feature-parity.json', import.meta.url);
const pick = (o, keys) => (o ? Object.fromEntries(keys.map(k => [k, o[k] ?? null])) : null);
const geo = (g) => (g ? { lat: g.lat ?? null, lon: g.lon ?? null } : null);

/** Only the fields the features read (features.js computeRaw), null for absent ones. */
export const exportEvent = (e) => ({ type: e.type, ts: e.ts, deviceId: e.deviceId ?? null, sessionId: e.sessionId ?? null, ip: e.ip ?? null, geo: geo(e.geo) });
export function exportInputs(i) {
  return {
    device: pick(i.device, ['firstSeen', 'loginCount']),
    session: pick(i.session, ['deviceId', 'ip']),
    previousSession: i.previousSession ? { createdAt: i.previousSession.createdAt ?? null, geo: geo(i.previousSession.geo) } : null,
    ipRep: pick(i.ipRep, ['networkType', 'abuseScore']),
    previousIpRep: pick(i.previousIpRep, ['networkType']),
    identity: i.identity ? { mfa: { enabled: i.identity.mfa?.enabled === true, method: i.identity.mfa?.method ?? null } } : null,
    loginHours: Array.isArray(i.loginHours) ? [...i.loginHours] : null,
    changes72h: i.changes72h ?? null,
    external7d: i.external7d ?? null,
    failCounts: { account: i.failCounts?.account ?? null, ip: i.failCounts?.ip ?? null, device: i.failCounts?.device ?? null }
  };
}

/** Ids and IPs -> placeholders (`dev-1`, `ses-1`, `ip-1`), one table per case, so only equality survives. */
export function tokenizeCase({ event, inputs }) {
  const maps = { dev: new Map(), ses: new Map(), ip: new Map() };
  const tok = (kind, v) => { if (v === null || v === undefined) return null; const m = maps[kind]; if (!m.has(v)) m.set(v, `${kind}-${m.size + 1}`); return m.get(v); };
  const e = { ...event, deviceId: tok('dev', event.deviceId), sessionId: tok('ses', event.sessionId), ip: tok('ip', event.ip) };
  const i = structuredClone(inputs);
  if (i.session) i.session = { deviceId: tok('dev', i.session.deviceId), ip: tok('ip', i.session.ip) };
  return { event: e, inputs: i };
}

const T = '2026-12-01T10:00:00.000Z';
const base = { device: null, session: null, previousSession: null, ipRep: null, previousIpRep: null, identity: null, loginHours: null, changes72h: 0, external7d: 0, failCounts: { account: null, ip: null, device: null } };
const ev = (over) => ({ type: 'LOGIN_SUCCESS', ts: T, deviceId: 'dev-1', sessionId: 'ses-1', ip: 'ip-1', geo: { lat: 35.68, lon: 139.69 }, ...over });
/** Hand-made edge cases (names are stable; each recomputes through computeFeatures at build time). */
export const EDGE_CASES = Object.freeze([
  ['travel_vpn_egress_is_null', ev({}), { ...base, previousSession: { createdAt: '2026-12-01T09:00:00.000Z', geo: { lat: 51.51, lon: -0.13 } }, ipRep: { networkType: 'vpn', abuseScore: 10 } }],
  ['travel_previous_tor_is_null', ev({}), { ...base, previousSession: { createdAt: '2026-12-01T09:00:00.000Z', geo: { lat: 51.51, lon: -0.13 } }, ipRep: { networkType: 'residential', abuseScore: 0 }, previousIpRep: { networkType: 'tor' } }],
  ['travel_below_100km_is_null', ev({ geo: { lat: 51.6, lon: -0.1 } }), { ...base, previousSession: { createdAt: '2026-12-01T09:59:00.000Z', geo: { lat: 51.51, lon: -0.13 } } }],
  ['travel_impossible_floor_one_minute', ev({}), { ...base, previousSession: { createdAt: '2026-12-01T09:59:59.000Z', geo: { lat: 51.51, lon: -0.13 } } }],
  ['travel_missing_geo_is_null', ev({ geo: null }), { ...base, previousSession: { createdAt: '2026-12-01T09:00:00.000Z', geo: { lat: 51.51, lon: -0.13 } } }],
  ['failed_login_counts_itself', ev({ type: 'LOGIN_FAILED', sessionId: null }), { ...base, failCounts: { account: { m15: 4, h1: 6, h24: 12 }, ip: { m15: 21, h1: 21, h24: 21 }, device: null } }],
  ['unknown_device_is_new_and_not_untrusted', ev({}), { ...base }],
  ['known_device_with_two_logins_is_untrusted', ev({}), { ...base, device: { firstSeen: '2026-11-20T00:00:00.000Z', loginCount: 2 } }],
  ['session_mismatch_device', ev({ type: 'BANK_CHANGED', deviceId: 'dev-2' }), { ...base, session: { deviceId: 'dev-1', ip: 'ip-1' } }],
  ['session_mismatch_ip_only', ev({ type: 'PAYOUT_REQUESTED', ip: 'ip-2' }), { ...base, session: { deviceId: 'dev-1', ip: 'ip-1' } }],
  ['login_hours_circular_distance', ev({ ts: '2026-12-01T23:30:00.000Z' }), { ...base, loginHours: [1, 1, 2, 2, 3] }],
  ['mfa_disabled_is_none_and_unknown_network', ev({}), { ...base, identity: { mfa: { enabled: false, method: null } }, ipRep: { networkType: 'satellite', abuseScore: null } }]
].map(([name, event, inputs]) => Object.freeze({ name, event, inputs })));

function asCase(name, event, inputs, captured = null) {
  const { signal } = computeFeatures(event, inputs);
  if (captured && JSON.stringify(signal) !== JSON.stringify(captured)) throw Object.assign(new Error(`fixture case ${name} does not recompute to the captured signals`), { code: 'fixture_not_faithful' });
  return { name, event, inputs, signal, vector: toModelVector(signal) };
}

export async function buildParityFixture({ seed = PARITY_SEED, perType = 14 } = {}) {
  const plan = planFor(seed);
  const features = new Map();
  const captured = new Map();   // eventId -> { event: the NORMALIZED event the scorer saw, inputs }
  // Plan events carry deviceFingerprint and no coordinates; the scorer saw the normalized event (event-schema.js:65-72:
  // deviceId = sha256(account:fp), geo lat/lon from the city table), so the event is captured at score time, never rebuilt.
  await replayPlan({ plan, weights: ATO_WEIGHTS, capture: (id, f) => features.set(id, f), captureInputs: (id, i, normalized) => captured.set(id, { event: normalized, inputs: i }) });
  const byType = new Map([...SCORED_TYPES].map(t => [t, []]));
  for (const e of plan.events) if (SCORED_TYPES.has(e.type) && features.has(e.eventId)) byType.get(e.type).push(e.eventId);
  const cases = [];
  for (const [type, ids] of byType) {
    const step = Math.max(1, Math.floor(ids.length / perType));   // evenly spaced, deterministic picks
    let taken = 0;
    for (let k = 0; k < ids.length && taken < perType; k += step, taken++) {
      const { event: normalized, inputs } = captured.get(ids[k]);
      const t = tokenizeCase({ event: exportEvent(normalized), inputs: exportInputs(inputs) });
      cases.push(asCase(`replay:${type}:${String(cases.length + 1).padStart(3, '0')}`, t.event, t.inputs, features.get(ids[k]).signal));
    }
  }
  for (const c of EDGE_CASES) cases.push(asCase(`edge:${c.name}`, c.event, c.inputs));
  return { featuresVersion: FEATURES_VERSION, modelFeatureIds: [...MODEL_FEATURE_IDS], missing: MODEL_MISSING, cases };
}
```

`backend/evaluation/ato/replay.js` changes (exact): `createCapturingScorer({ weights, bands = REPLAY_BANDS, capture = null, captureInputs = null })` passes to `scoreAuthEvent` `onFeatures: capture ? (features) => capture(event.eventId, features) : null` and `onInputs: captureInputs ? (inputs) => captureInputs(event.eventId, inputs, event) : null` (the `event` argument is the normalized event: `ingestion.js:124` passes `e`). `replayPlan({ ..., capture = null, captureInputs = null })` uses the capturing scorer when either is given.

Script tail of `parity-fixture.js`:

```js
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (!process.argv.includes('--write')) { console.log('Usage: node backend/evaluation/ato/parity-fixture.js --write   (regenerates backend/ml-training/ato/fixtures/feature-parity.json; free, offline)'); process.exit(0); }
  buildParityFixture().then((fx) => { writeFileSync(PARITY_FIXTURE_URL, `${JSON.stringify(fx, null, 1)}\n`); console.log(`wrote ${fx.cases.length} cases (${fx.featuresVersion})`); })
    .catch((err) => { console.error(`parity-fixture: ${err.code || err.message}`); process.exit(1); });
}
```

`backend/ml-training/ato/ato_features.py`:

```python
"""ATO account-security feature maths, ported line for line from backend/agents/core/account-security/features.js.
The single definition is features.json (spec section 6; plan ATO-4 rulings 2-3). Pure: the same event and inputs give the
same signals as the Node scorer (parity fixture: tests/test_features_parity.py; every training row is re-checked by
ato_dataset.verify_parity)."""
import json
import math
import os
from datetime import datetime

HERE = os.path.dirname(os.path.abspath(__file__))
FEATURES_JSON = os.path.normpath(os.path.join(HERE, '..', '..', 'agents', 'core', 'account-security', 'features.json'))
EARTH_RADIUS_KM = 6371.0088
MISSING = -1.0


def load_defs(path=FEATURES_JSON):
    with open(path, encoding='utf-8') as f:
        return json.load(f)


def model_feature_ids(defs):
    return [d['id'] for d in defs['features'] if d.get('status') != 'reserved']


def ts_ms(iso):
    """Date.parse for the ISO-8601 UTC strings the platform writes (integer milliseconds)."""
    return int(round(datetime.fromisoformat(iso.replace('Z', '+00:00')).timestamp() * 1000))


def utc_hour(iso):
    return datetime.fromisoformat(iso.replace('Z', '+00:00')).hour


def haversine_km(a, b):
    rad = lambda d: d * math.pi / 180
    d_lat = rad(b['lat'] - a['lat'])
    d_lon = rad(b['lon'] - a['lon'])
    x = math.sin(d_lat / 2) ** 2 + math.cos(rad(a['lat'])) * math.cos(rad(b['lat'])) * math.sin(d_lon / 2) ** 2
    return 2 * EARTH_RADIUS_KM * math.asin(min(1.0, math.sqrt(x)))


def ramp(x, lo, hi):
    if x <= lo:
        return 0.0
    if x >= hi:
        return 1.0
    return (x - lo) / (hi - lo)


def _num(v):
    return v if isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v) else None


def apply_transform(t, raw):
    if raw is None:
        return None
    kind = t['kind']
    if kind == 'identity':
        return float(raw)
    if kind == 'ramp':
        return ramp(float(raw), t['from'], t['to'])
    if kind == 'lookup':
        m = t['map']
        if isinstance(raw, str) and raw in m:
            return float(m[raw])
        d = t.get('default')
        return None if d is None else float(d)
    if kind == 'max_ramp':
        return max(ramp(float(raw.get(w) or 0), a, b) for w, (a, b) in t['windows'].items())
    raise ValueError('unknown transform kind: %s' % kind)


def applies_to(defn, etype):
    return defn.get('status') != 'reserved' and (not defn.get('appliesTo') or etype in defn['appliesTo'])


def _geo_ok(g):
    return bool(g) and _num(g.get('lat')) is not None and _num(g.get('lon')) is not None


def _circular(a, b):
    d = abs(a - b) % 24
    return min(d, 24 - d)


def compute_raw(defn, event, inputs):
    fid = defn['id']
    p = defn.get('params', {})
    if fid == 'device_new':
        if not event.get('deviceId'):
            return None
        d = inputs.get('device')
        return 0 if d and d.get('firstSeen') is not None and d['firstSeen'] < event['ts'] else 1
    if fid == 'device_untrusted':
        if not event.get('deviceId'):
            return None
        d = inputs.get('device')
        if not d or not (d.get('firstSeen') is not None and d['firstSeen'] < event['ts']):
            return 0
        return 1 if (_num(d.get('loginCount')) or 0) < p['minLogins'] else 0
    if fid == 'travel_kmh':
        prev = inputs.get('previousSession')
        if not prev or not _geo_ok(prev.get('geo')) or not _geo_ok(event.get('geo')):
            return None
        anon = p.get('anonymisingNetworkTypes', [])
        cur = (inputs.get('ipRep') or {}).get('networkType')
        before = (inputs.get('previousIpRep') or {}).get('networkType')
        if cur in anon or before in anon:
            return None
        km = haversine_km(prev['geo'], event['geo'])
        if not (km >= p['minDistanceKm']):
            return None
        hours = max((ts_ms(event['ts']) - ts_ms(prev['createdAt'])) / 3600e3, 1 / 60)
        return km / hours
    if fid == 'network_risk':
        return (inputs.get('ipRep') or {}).get('networkType')
    if fid == 'ip_abuse':
        return _num((inputs.get('ipRep') or {}).get('abuseScore'))
    if fid == 'login_hour_deviation':
        hours = inputs.get('loginHours') or []
        if len(hours) < p['minLogins']:
            return None
        h = utc_hour(event['ts'])
        return min(_circular(h, x) for x in hours)
    if fid in ('fail_velocity_account', 'fail_velocity_ip', 'fail_velocity_device'):
        return (inputs.get('failCounts') or {}).get(fid.split('_')[-1])
    if fid == 'mfa_method':
        ident = inputs.get('identity')
        if not ident:
            return None
        mfa = ident.get('mfa') or {}
        return (mfa.get('method') or 'none') if mfa.get('enabled') else 'none'
    if fid == 'recent_sensitive_changes':
        return inputs.get('changes72h')
    if fid == 'action_sensitivity':
        return event['type']
    if fid == 'session_mismatch':
        s = inputs.get('session')
        if not event.get('sessionId') or not s or not event.get('deviceId') or not s.get('deviceId'):
            return None
        if s['deviceId'] != event['deviceId']:
            return 'device'
        if s.get('ip') != event.get('ip'):
            return 'ip'
        return 'none'
    if fid == 'external_restriction_7d':
        return inputs.get('external7d')
    return None


def compute_signals(event, inputs, defs):
    out = {}
    for d in defs['features']:
        if not applies_to(d, event['type']):
            out[d['id']] = None
            continue
        r = compute_raw(d, event, inputs or {})
        if isinstance(r, float) and not math.isfinite(r):
            r = None
        out[d['id']] = apply_transform(d['transform'], r)
    return out


def to_model_vector(signals, ids):
    return [float(signals[i]) if _num(signals.get(i)) is not None else MISSING for i in ids]
```

Then generate the fixture: `node backend/evaluation/ato/parity-fixture.js --write` (free, offline, about 2 s).

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npx vitest run backend/agents/core/account-security backend/evaluation/ato backend/services/ato/__tests__/ingestion.test.js`
Expected: PASS (the existing `history.test.js` and `replay.test.js` stay green: `signal` is an extra key on the score result; if one of them pins the exact key set of `scoreAuthEvent`'s result, add `'signal'` to it and say so in the report).

Run: `python3 -m pytest backend/ml-training/ato/tests/test_features_parity.py -q`
Expected: PASS (3 tests).

Non-vacuity: temporarily change `ramp`'s `>=` to `>` in `ato_features.py`, rerun pytest, confirm a failure naming a case, then revert. Mention it in the report.

- [ ] **Step 5: Commit**

```bash
git add backend/agents/core/account-security/model-vector.js backend/agents/core/account-security/score-event.js backend/agents/core/account-security/event-schema.js backend/agents/core/account-security/__tests__/model-vector.test.js backend/services/ato/ingestion.js backend/services/ato/__tests__/ingestion.test.js backend/evaluation/ato/replay.js backend/evaluation/ato/seeds.js backend/evaluation/ato/parity-fixture.js backend/evaluation/ato/__tests__/feature-parity.test.js backend/ml-training/ato/ato_features.py backend/ml-training/ato/fixtures/feature-parity.json backend/ml-training/ato/tests/conftest.py backend/ml-training/ato/tests/test_features_parity.py
git commit -m "feat(ato): one feature vector for Node and Python (model vector, signals from the scorer, Python port, committed parity fixture)

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---
### Task 2: Simulator — the opt-in `takeover_ring` campaign (one actor, several accounts, one mule payout account) and its benign shared-account bait

**Files:**
- Modify: `backend/services/ato/simulator/campaigns.js` (new `takeoverRing`), `backend/services/ato/simulator/plan.js:18-23,56-65,87-93` (`RING_CAMPAIGN`, `OPT_IN_CAMPAIGN_TYPES`, `ALL_CAMPAIGN_TYPES`, `PROCESS_ORDER`), `backend/services/ato/simulator/ground-truth-store.js:14,20` (`ALL_ATTACK_TYPES`), `backend/services/ato/simulator/step-up-responder.js:27-33`, `backend/services/ato/simulator/cli.js:33,62-65`, `backend/evaluation/ato/datasets.js:22-24` (`campaigns` option)
- Create: `backend/services/ato/__tests__/simulator-ring.test.js`

**Interfaces:**
- Consumes: `PlanBuilder`, `emitLogin`, `bankFor`, `fingerprintFor`, `payoutAmount`, `MIN`, `DAY` (`plan-builder.js`); `startAt`, `pickTargets`, `record`, `attackerGeo`, `atkDevice` (module-private helpers in `campaigns.js:13-31`); `USER_AGENTS` (`personas.js:8`).
- Produces:
  - `plan.js`: `RING_CAMPAIGN = 'takeover_ring'`, `OPT_IN_CAMPAIGN_TYPES = ['takeover_ring']`, `ALL_CAMPAIGN_TYPES` (the five + ring). `CAMPAIGN_TYPES` is unchanged (the five) and stays every default.
  - `ground-truth-store.js`: `ALL_ATTACK_TYPES` (record accepts it); `ATTACK_TYPES` unchanged.
  - Ring labels: `attackType: 'takeover_ring'`, one label per victim, one shared `campaignId` (`CMP-<prefix>-takeover_ring`, simulator vocabulary, labels only).
  - `planFor(seed, { ..., campaigns = CAMPAIGN_TYPES })` (datasets).
  - CLI `--campaigns` accepts `takeover_ring` (default unchanged: the five).

- [ ] **Step 1: Record the default-plan fingerprint BEFORE changing any code** (the regression guard must be non-vacuous)

Run:

```bash
node --input-type=module -e "
import { createHash } from 'crypto';
import { planRun } from './backend/services/ato/simulator/plan.js';
const sellers = Array.from({ length: 30 }, (_, i) => ({ sellerId: 'SLR-OPT' + String(i).padStart(3, '0'), country: ['US','UK','DE','FR','JP'][i % 5] }));
const p = planRun({ runId: 'SIM-7-OPTIN', seed: 7, sellers, anchorMs: Date.parse('2026-12-12T10:00:00.000Z'), minutes: 60, historyDays: 14 });
console.log(createHash('sha256').update(JSON.stringify(p)).digest('hex'));"
```

Paste the printed hash into `DEFAULT_PLAN_SHA256` in the test below.

- [ ] **Step 2: Write the failing tests** — `backend/services/ato/__tests__/simulator-ring.test.js`:

```js
// Plan ATO-4 rulings 16, 22: an opt-in multi-account takeover (one actor, one mule payout account) and a benign
// shared-business-account bait. Defaults are unchanged (every seeded plan, calibration report and test stays valid);
// nothing emitted names the campaign, the attack type or the role.
import { describe, it, expect } from 'vitest';
import { createHash } from 'crypto';
import { planRun, CAMPAIGN_TYPES, ALL_CAMPAIGN_TYPES, RING_CAMPAIGN, OPT_IN_CAMPAIGN_TYPES } from '../simulator/plan.js';
import { GroundTruthStore, ATTACK_TYPES, ALL_ATTACK_TYPES } from '../simulator/ground-truth-store.js';
import { createStepUpResponder } from '../simulator/step-up-responder.js';
import { parseOptions } from '../simulator/cli.js';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';

const DEFAULT_PLAN_SHA256 = '<paste the Step 1 hash>';
const sellers = Array.from({ length: 30 }, (_, i) => ({ sellerId: `SLR-OPT${String(i).padStart(3, '0')}`, country: ['US', 'UK', 'DE', 'FR', 'JP'][i % 5] }));
const args = (over = {}) => ({ runId: 'SIM-7-OPTIN', seed: 7, sellers, anchorMs: Date.parse('2026-12-12T10:00:00.000Z'), minutes: 60, historyDays: 14, ...over });
const ring = planRun(args({ campaigns: ALL_CAMPAIGN_TYPES }));
const ringLabels = ring.labels.filter(l => l.attackType === RING_CAMPAIGN);
const byId = new Map(ring.events.map(e => [e.eventId, e]));

describe('defaults are unchanged', () => {
  it('the five default campaigns and the default plan are byte-identical to before ATO-4', () => {
    expect(CAMPAIGN_TYPES).toEqual(['credential_stuffing', 'phishing', 'sim_swap', 'session_hijack', 'mfa_fatigue']);
    expect(ATTACK_TYPES).toEqual(CAMPAIGN_TYPES);
    expect(OPT_IN_CAMPAIGN_TYPES).toEqual(['takeover_ring']);
    expect(ALL_CAMPAIGN_TYPES).toEqual([...CAMPAIGN_TYPES, 'takeover_ring']);
    expect(ALL_ATTACK_TYPES).toEqual(ALL_CAMPAIGN_TYPES);
    expect(createHash('sha256').update(JSON.stringify(planRun(args()))).digest('hex')).toBe(DEFAULT_PLAN_SHA256);
    expect(planRun(args()).labels.some(l => l.attackType === RING_CAMPAIGN)).toBe(false);
  });
  it('the CLI default stays the five; takeover_ring is accepted when named', () => {
    const now = Date.parse('2026-12-12T10:00:00.000Z');
    expect(parseOptions({ seed: '7' }, now).campaigns).toEqual([...CAMPAIGN_TYPES]);
    expect(parseOptions({ seed: '7', campaigns: 'takeover_ring' }, now).campaigns).toEqual(['takeover_ring']);
    expect(() => parseOptions({ seed: '7', campaigns: 'nope' }, now)).toThrow(/unknown campaign/);
  });
});

describe('takeover_ring', () => {
  it('three victims, one shared campaign id, staggered 12 minutes apart, inside the live window', () => {
    expect(ringLabels).toHaveLength(3);
    expect(new Set(ringLabels.map(l => l.campaignId)).size).toBe(1);
    const starts = ringLabels.map(l => byId.get(l.eventIds.find(id => byId.get(id).type === 'LOGIN_SUCCESS')).ts).sort();
    for (let i = 1; i < starts.length; i++) expect(Date.parse(starts[i]) - Date.parse(starts[i - 1])).toBe(12 * 60000);
    for (const l of ringLabels) for (const id of l.eventIds) expect(byId.get(id).ts >= ring.windows.liveFrom).toBe(true);
    for (const l of ringLabels) expect(l.stagesReached).toEqual(['ACCESS', 'CASHOUT_SETUP', 'CASHOUT']);
  });
  it('every victim moves its payout account to ONE mule account; the attacker device is shared; IPs differ', () => {
    const banks = ringLabels.map(l => byId.get(l.eventIds.find(id => byId.get(id).type === 'BANK_CHANGED')).change.after.token);
    expect(new Set(banks).size).toBe(1);
    expect(ring.identities.some(i => i.bank.token === banks[0])).toBe(false);   // nobody owned it before
    const logins = ringLabels.map(l => byId.get(l.eventIds.find(id => byId.get(id).type === 'LOGIN_SUCCESS')));
    expect(new Set(logins.map(e => e.deviceFingerprint)).size).toBe(1);
    expect(new Set(logins.map(e => e.ip)).size).toBe(3);
    expect(logins.every(e => e.deviceFingerprint.match(/^fp:[0-9a-f]{24}$/))).toBe(true);
  });
  it('bait: two benign accounts share one payout account (the second adopts the first one\'s during history)', () => {
    const labelled = new Set(ring.labels.flatMap(l => l.eventIds));
    const initial = new Map(ring.identities.map(i => [i.bank.token, i.sellerId]));
    const adopt = ring.events.filter(e => e.type === 'BANK_CHANGED' && !labelled.has(e.eventId) && initial.has(e.change.after.token) && initial.get(e.change.after.token) !== e.sellerId);
    expect(adopt).toHaveLength(1);
    expect(adopt[0].ts < ring.windows.liveFrom).toBe(true);
    expect(adopt[0].sessionId).toBeTruthy();
    const ringSellers = new Set(ringLabels.map(l => l.sellerId));
    expect(ringSellers.has(adopt[0].sellerId)).toBe(false);
    expect(ringSellers.has(initial.get(adopt[0].change.after.token))).toBe(false);
  });
  it('with only one free account the ring is skipped (never a one-victim "ring")', () => {
    const p = planRun(args({ sellers: sellers.slice(0, 8), campaigns: ALL_CAMPAIGN_TYPES }));
    const n = p.labels.filter(l => l.attackType === RING_CAMPAIGN).length;
    expect(n === 0 || n >= 2).toBe(true);
    if (n === 0) expect(p.skipped.map(s => s.type)).toContain(RING_CAMPAIGN);
  });
  it('label wall: no emitted field names the ring, the attack type, the campaign or the label', () => {
    const tokens = ['takeover', 'ring', 'mule', 'CMP-', 'GT-', ...ring.campaigns.map(c => c.campaignId), ...ring.labels.map(l => l.labelId)];
    for (const e of ring.events) {
      const s = JSON.stringify(e).toLowerCase();
      for (const t of tokens) expect(s.includes(t.toLowerCase()), `${e.eventId} contains ${t}`).toBe(false);
    }
  });
  it('the ground-truth store accepts the ring type and still rejects unknown types', async () => {
    const gt = new GroundTruthStore({ getDb: () => fakeQueryDb() });
    await expect(gt.record({ ...ringLabels[0] })).resolves.toMatchObject({ attackType: RING_CAMPAIGN });
    await expect(gt.record({ ...ringLabels[0], labelId: 'GT-X', attackType: 'nope' })).rejects.toMatchObject({ code: 'invalid_label' });
  });
  it('the step-up responder answers a ring attacker like a phisher (fails about 90%)', () => {
    const r = createStepUpResponder({ labels: ringLabels, seed: 3 });
    const id = ringLabels[0].eventIds[0];
    const outcomes = Array.from({ length: 400 }, (_, i) => r.respond({ challengeId: `CH-${i}`, eventId: id, method: 'totp' }).outcome);
    const passRate = outcomes.filter(o => o === 'PASSED').length / outcomes.length;
    expect(passRate).toBeGreaterThan(0.04);
    expect(passRate).toBeLessThan(0.16);
  });
});
```

Also extend `simulator-leakage.test.js` describe `I2` with one case: the value-coverage check (`every value attackers emit is also emitted by benign traffic`) runs on `planRun(args({ campaigns: ALL_CAMPAIGN_TYPES }))` for seed 7 too (append the plan to the seed loop; the ring uses residential proxies, browser user agents from `USER_AGENTS` and attacker cities, all already covered by benign traffic).

- [ ] **Step 3: Run the tests to verify they fail**

Run: `npx vitest run backend/services/ato/__tests__/simulator-ring.test.js`
Expected: FAIL (`ALL_CAMPAIGN_TYPES` / `RING_CAMPAIGN` not exported; the default-plan hash test passes already, which is the point of Step 1).

- [ ] **Step 4: Implement**

`ground-truth-store.js`:

```js
export const ATTACK_TYPES = Object.freeze(['credential_stuffing', 'phishing', 'sim_swap', 'session_hijack', 'mfa_fatigue']);
/** ATO-4 (plan ruling 16): the opt-in multi-account takeover. Defaults keep ATTACK_TYPES; the store accepts both. */
export const ALL_ATTACK_TYPES = Object.freeze([...ATTACK_TYPES, 'takeover_ring']);
```

and `ALL_ATTACK_TYPES.includes(label.attackType)` in `record`.

`plan.js`:

```js
import { ATTACK_TYPES, ALL_ATTACK_TYPES } from './ground-truth-store.js';

export const CAMPAIGN_TYPES = ATTACK_TYPES;   // the default set (unchanged since ATO-1)
export const RING_CAMPAIGN = 'takeover_ring';
export const OPT_IN_CAMPAIGN_TYPES = Object.freeze([RING_CAMPAIGN]);
export const ALL_CAMPAIGN_TYPES = ALL_ATTACK_TYPES;
// Campaigns with target constraints go first so their eligible accounts are still free; the ring goes last, so adding it
// never changes which accounts the five default campaigns pick (their RNG streams and the IP allocation before it are untouched).
const PROCESS_ORDER = Object.freeze(['mfa_fatigue', 'sim_swap', 'credential_stuffing', 'phishing', 'session_hijack', RING_CAMPAIGN]);
```

and validate with `const unknown = campaigns.filter(c => !ALL_CAMPAIGN_TYPES.includes(c));` (`plan.js:64`). The default parameter stays `campaigns = CAMPAIGN_TYPES`.

`campaigns.js` — add after `mfaFatigue` and register it in `CAMPAIGNS`:

```js
// ATO-4 (plan ruling 16): one actor takes over several accounts from ONE attacker device through residential proxies,
// moves each account's payout to ONE mule account and requests a payout, 12 minutes apart. The mule token is derived
// from the campaign only (never from a seller), so it is shared. Bait: two benign accounts of one business, where the
// second adopts the first one's payout account during history from its own device and home IP (unlabelled: a real
// false-positive source for a shared-payout-account rule). Opt-in only (not in CAMPAIGN_TYPES).
const muleBank = (runId, campaignId) => bankFor(runId, `mule:${campaignId}`, campaignId, hashInt(`${campaignId}:mule`));

function takeoverRing(b, { members, rng, campaignId, liveFrom, liveTo, taken, runId, alloc, methodAt }) {
  const t0 = startAt(rng, liveFrom + MIN, liveTo, 32 * MIN);
  const victims = pickTargets(members, rng, taken, 3, () => true);
  if (victims.length < 2) return { skipped: 'not_enough_targets' };
  const device = atkDevice(runId, campaignId, 0);
  const userAgent = rng.pick(USER_AGENTS);
  const mule = muleBank(runId, campaignId);
  const ids = victims.map((m, i) => {
    const sellerId = m.seller.sellerId;
    const ts = t0 + i * 12 * MIN;
    const login = emitLogin(b, { sellerId, deviceFingerprint: device, ip: alloc.ip('residential', `${campaignId}:proxy:${i}`), geo: attackerGeo(campaignId, i), userAgent, mfa: methodAt(sellerId, ts - 20_000), ts });
    const keys = [...login.keys];
    keys.push(b.emit({ ...login.base, type: 'BANK_CHANGED', outcome: 'success', change: { field: 'bank', after: mule }, ts: ts + 3 * MIN }));
    keys.push(b.emit({ ...login.base, type: 'PAYOUT_REQUESTED', outcome: 'success', amount: payoutAmount(rng), ts: ts + 6 * MIN }));
    return record(b, { campaignId, attackType: 'takeover_ring', member: m, sessionIds: [login.sessionId], keys });
  });
  const [owner, partner] = pickTargets(members, rng, taken, 2, () => true);   // bait accounts are never attack targets later
  if (owner && partner) {
    const ts = Math.floor(liveFrom / DAY) * DAY - 3 * DAY + rng.pick(partner.persona.loginHours) * 3600e3 + rng.int(0, 59) * MIN;
    const login = emitLogin(b, { sellerId: partner.seller.sellerId, deviceFingerprint: partner.fingerprints[0], ip: partner.homeIp, geo: { ...partner.persona.home }, userAgent: partner.persona.userAgents[0], mfa: methodAt(partner.seller.sellerId, ts - 20_000), ts });
    b.emit({ ...login.base, type: 'BANK_CHANGED', outcome: 'success', change: { field: 'bank', after: bankFor(runId, owner.seller.sellerId, 'initial', hashInt(`last4:${owner.seller.sellerId}`)) }, ts: ts + 5 * MIN });
  }
  return { targets: ids };
}
```

Import `DAY` from `plan-builder.js` (it is exported at `plan-builder.js:7`). The owner's initial bank is exactly `identityFor`'s (`plan.js:50`), which the test checks.

`step-up-responder.js`: `else if (actor === 'phishing' || actor === 'takeover_ring') pass = roll >= RESPONDER_RULES.phishingFailRate;` and the header line "ring attacker (ATO-4): like a phisher, fails ~90 %".

`cli.js`: import `ALL_CAMPAIGN_TYPES`; validate against it; the usage line becomes `comma list of ${ALL_CAMPAIGN_TYPES.join(', ')}; 'none' = benign only (default: the five; takeover_ring is opt-in)`.

`datasets.js` `planFor(seed, { sellers, minutes, historyDays, anchor, campaigns = CAMPAIGN_TYPES } = {})` passes `campaigns: [...campaigns]`.

- [ ] **Step 5: Run the tests to verify they pass**

Run: `npx vitest run backend/services/ato/__tests__/simulator-ring.test.js backend/services/ato/__tests__/simulator-plan.test.js backend/services/ato/__tests__/simulator-leakage.test.js backend/services/ato/__tests__/simulator-cli.test.js backend/services/ato/__tests__/step-up-responder.test.js backend/evaluation/ato`
Expected: PASS, with the default-plan hash unchanged.

- [ ] **Step 6: Commit**

```bash
git add backend/services/ato/simulator/campaigns.js backend/services/ato/simulator/plan.js backend/services/ato/simulator/ground-truth-store.js backend/services/ato/simulator/step-up-responder.js backend/services/ato/simulator/cli.js backend/evaluation/ato/datasets.js backend/services/ato/__tests__/simulator-ring.test.js backend/services/ato/__tests__/simulator-leakage.test.js
git commit -m "feat(ato): opt-in takeover_ring campaign (shared attacker device, one mule payout account) and a benign shared-account bait

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---
### Task 3: Offline training export (seeded replays → JSON Lines; no live table)

**Files:**
- Create: `backend/evaluation/ato/training-export.js`, `backend/evaluation/ato/training-export-cli.js`, `backend/evaluation/ato/__tests__/training-export.test.js`
- Modify: `package.json` (script `ato:export-training`), `.gitignore` (`/backend/ml-training/ato/data/`)

**Interfaces:**
- Consumes: `planFor` (with `campaigns`), `replayPlan` (`capture`, `captureInputs`), `exportEvent`, `exportInputs`, `tokenizeCase` (Task 1), `TRAINING_SPLITS` (`seeds.js`), `ALL_CAMPAIGN_TYPES` (Task 2), `computeFeatures`, `SCORED_TYPES`, `MODEL_FEATURE_IDS`, `toModelVector`, `FEATURES_VERSION`.
- Produces:
  - `TRAINING_EXPORT_VERSION = 'ato-training-export-v1'`, `TRAINING_DEFAULTS = { sellers: 30, minutes: 60, historyDays: 14 }`.
  - `exportSeed(seed, { split, anchor, sellers, minutes, historyDays }) -> Promise<{ rows, labels, events }>`; each row: `{ split, seed, eventId, sellerId, labelId, campaignId, attackType, label, type, ts, event, inputs, signal, vector }` (event and inputs tokenised).
  - `writeTrainingExport({ outDir, splits = TRAINING_SPLITS, ...opts, log }) -> Promise<manifest>`; files `<outDir>/<split>.jsonl` and `<outDir>/manifest.json` (`{ version, featuresVersion, modelFeatureIds, missing, splits: { <name>: { seeds, anchor, rows, positives, labels: { <attackType>: n } } } }`).
  - CLI `npm run ato:export-training -- [--out DIR] [--splits train,validation,test] [--max-seeds N]`.

**Seeds and anchors:** `TRAINING_SPLITS` from `seeds.js` (Task 1; ruling 4).

- [ ] **Step 1: Write the failing tests** — `backend/evaluation/ato/__tests__/training-export.test.js`:

```js
// Plan ATO-4 ruling 4: training data comes from seeded replays on the in-memory db (never a live table); every row's
// vector recomputes from its exported inputs (export_not_faithful otherwise); splits are disjoint by seller and whole
// campaign and strictly ordered in time; the files carry no identity values.
import { describe, it, expect } from 'vitest';
import { mkdtempSync, readFileSync, existsSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { computeFeatures } from '../../../agents/core/account-security/features.js';
import { toModelVector } from '../../../agents/core/account-security/model-vector.js';
import { exportSeed, writeTrainingExport, TRAINING_EXPORT_VERSION } from '../training-export.js';
import { TRAINING_SPLITS } from '../seeds.js';

const small = { sellers: 14, minutes: 30, historyDays: 6 };

describe('exportSeed', () => {
  it('labels exactly the ground-truth events, includes the ring, and every row recomputes', async () => {
    const { rows, labels } = await exportSeed(9001, { split: 'train', anchor: '2026-10-11T12:00:00.000Z', ...small });
    expect(rows.length).toBeGreaterThan(100);
    const labelled = new Set(labels.flatMap(l => l.eventIds));
    for (const r of rows) {
      expect(r.label).toBe(labelled.has(r.eventId) ? 1 : 0);
      expect(r.attackType === null).toBe(r.label === 0);
      const { signal } = computeFeatures(r.event, r.inputs);
      expect(signal).toEqual(r.signal);
      expect(toModelVector(signal)).toEqual(r.vector);
    }
    expect(new Set(rows.filter(r => r.label).map(r => r.attackType))).toContain('takeover_ring');
    expect(rows.every(r => r.sellerId.startsWith('SLR-CAL-9001-'))).toBe(true);
  }, 60000);
});

describe('writeTrainingExport', () => {
  it('writes one JSONL per split and a manifest whose counts match; splits are disjoint and time-ordered; no identity values', async () => {
    const outDir = mkdtempSync(path.join(tmpdir(), 'ato-export-'));
    const splits = { train: { seeds: [9011], anchor: TRAINING_SPLITS.train.anchor }, validation: { seeds: [9012], anchor: TRAINING_SPLITS.validation.anchor }, test: { seeds: [9013], anchor: TRAINING_SPLITS.test.anchor } };
    const manifest = await writeTrainingExport({ outDir, splits, ...small, log: () => {} });
    expect(manifest.version).toBe(TRAINING_EXPORT_VERSION);
    const read = (s) => readFileSync(path.join(outDir, `${s}.jsonl`), 'utf8').trim().split('\n').map(l => JSON.parse(l));
    const data = Object.fromEntries(['train', 'validation', 'test'].map(s => [s, read(s)]));
    for (const s of Object.keys(data)) {
      expect(data[s].length).toBe(manifest.splits[s].rows);
      expect(data[s].filter(r => r.label === 1).length).toBe(manifest.splits[s].positives);
    }
    const sellers = (s) => new Set(data[s].map(r => r.sellerId));
    const campaigns = (s) => new Set(data[s].map(r => r.campaignId).filter(Boolean));
    for (const [a, b] of [['train', 'validation'], ['train', 'test'], ['validation', 'test']]) {
      expect([...sellers(a)].filter(x => sellers(b).has(x))).toEqual([]);
      expect([...campaigns(a)].filter(x => campaigns(b).has(x))).toEqual([]);
    }
    const max = (s) => data[s].map(r => r.ts).sort().at(-1);
    const min = (s) => data[s].map(r => r.ts).sort()[0];
    expect(max('train') < min('validation')).toBe(true);
    expect(max('validation') < min('test')).toBe(true);
    const text = ['train', 'validation', 'test'].map(s => readFileSync(path.join(outDir, `${s}.jsonl`), 'utf8')).join('');
    expect(text).not.toMatch(/@example\.test|btok_|fp:[0-9a-f]|\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b|\+1-555/);
    expect(existsSync(path.join(outDir, 'manifest.json'))).toBe(true);
  }, 120000);
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npx vitest run backend/evaluation/ato/__tests__/training-export.test.js`
Expected: FAIL (`training-export.js` not found).

- [ ] **Step 3: Implement** — `backend/evaluation/ato/training-export.js`:

```js
// backend/evaluation/ato/training-export.js
/**
 * Offline training export for ato-risk-v1 (plan ATO-4 ruling 4). Each seed is replayed through the REAL ingestion on a
 * private in-memory db (replay.js); every scored event's normalized event and gathered inputs are captured at score time,
 * tokenised (ids and IPs -> placeholders) and checked to recompute to the captured signals (export_not_faithful otherwise).
 * Labels come from the plan's ground truth (this tree may read it). Nothing touches Postgres, Kafka, Redis or an LLM.
 * Files are written under backend/ml-training/ato/data/ (gitignored) for the Python trainer.
 */
import { mkdirSync, writeFileSync, createWriteStream } from 'fs';
import path from 'path';
import { computeFeatures, FEATURES_VERSION, SCORED_TYPES } from '../../agents/core/account-security/features.js';
import { MODEL_FEATURE_IDS, MODEL_MISSING, toModelVector } from '../../agents/core/account-security/model-vector.js';
import { ALL_CAMPAIGN_TYPES } from '../../services/ato/simulator/plan.js';
import { ATO_WEIGHTS } from '../../services/ato/scoring.js';
import { replayPlan } from './replay.js';
import { planFor } from './datasets.js';
import { exportEvent, exportInputs, tokenizeCase } from './parity-fixture.js';
import { TRAINING_SPLITS } from './seeds.js';

export const TRAINING_EXPORT_VERSION = 'ato-training-export-v1';
export const TRAINING_DEFAULTS = Object.freeze({ sellers: 30, minutes: 60, historyDays: 14 });

export async function exportSeed(seed, { split, anchor, sellers = TRAINING_DEFAULTS.sellers, minutes = TRAINING_DEFAULTS.minutes, historyDays = TRAINING_DEFAULTS.historyDays }) {
  const plan = planFor(seed, { sellers, minutes, historyDays, anchor, campaigns: ALL_CAMPAIGN_TYPES });
  const features = new Map();
  const captured = new Map();
  await replayPlan({ plan, weights: ATO_WEIGHTS, capture: (id, f) => features.set(id, f), captureInputs: (id, inputs, normalized) => captured.set(id, { event: normalized, inputs }) });
  const labelOf = new Map();
  for (const l of plan.labels) for (const id of l.eventIds) labelOf.set(id, l);
  const rows = [];
  for (const e of plan.events) {
    if (!SCORED_TYPES.has(e.type) || !features.has(e.eventId)) continue;
    const { event, inputs } = captured.get(e.eventId);
    const t = tokenizeCase({ event: exportEvent(event), inputs: exportInputs(inputs) });
    const { signal } = computeFeatures(t.event, t.inputs);
    if (JSON.stringify(signal) !== JSON.stringify(features.get(e.eventId).signal)) {
      throw Object.assign(new Error(`row ${e.eventId} does not recompute to the scored signals`), { code: 'export_not_faithful' });
    }
    const l = labelOf.get(e.eventId) ?? null;
    rows.push({
      split, seed, eventId: e.eventId, sellerId: e.sellerId, labelId: l?.labelId ?? null, campaignId: l?.campaignId ?? null, attackType: l?.attackType ?? null,
      label: l ? 1 : 0, type: e.type, ts: e.ts, event: t.event, inputs: t.inputs, signal, vector: toModelVector(signal)
    });
  }
  return { rows, labels: plan.labels, events: plan.events.length };
}

export async function writeTrainingExport({ outDir, splits = TRAINING_SPLITS, maxSeeds = Infinity, log = console.log, ...opts }) {
  mkdirSync(outDir, { recursive: true });
  const manifest = { version: TRAINING_EXPORT_VERSION, featuresVersion: FEATURES_VERSION, modelFeatureIds: [...MODEL_FEATURE_IDS], missing: MODEL_MISSING, splits: {} };
  for (const [name, { seeds, anchor }] of Object.entries(splits)) {
    const file = path.join(outDir, `${name}.jsonl`);
    const out = createWriteStream(file, { encoding: 'utf8' });
    const s = { seeds: [], anchor, rows: 0, positives: 0, labels: {} };
    for (const seed of seeds.slice(0, maxSeeds)) {
      const { rows, labels } = await exportSeed(seed, { split: name, anchor, ...opts });
      for (const r of rows) out.write(`${JSON.stringify(r)}\n`);
      s.seeds.push(seed);
      s.rows += rows.length;
      s.positives += rows.filter(r => r.label === 1).length;
      for (const l of labels) s.labels[l.attackType] = (s.labels[l.attackType] || 0) + 1;
      log(`[export] ${name} seed ${seed}: ${rows.length} rows`);
    }
    await new Promise((resolve, reject) => out.end((err) => (err ? reject(err) : resolve())));
    manifest.splits[name] = s;
  }
  writeFileSync(path.join(outDir, 'manifest.json'), `${JSON.stringify(manifest, null, 1)}\n`);
  return manifest;
}
```

`backend/evaluation/ato/training-export-cli.js`:

```js
// backend/evaluation/ato/training-export-cli.js — npm run ato:export-training (free, offline; plan ATO-4 ruling 4).
import path from 'path';
import { fileURLToPath } from 'url';
import { parseFlags } from '../safety/classifier/cli-args.js';
import { writeTrainingExport } from './training-export.js';
import { TRAINING_SPLITS } from './seeds.js';

export const USAGE = `Usage: npm run ato:export-training -- [--out DIR] [--splits train,validation,test] [--max-seeds N]
  --out DIR       output directory (default backend/ml-training/ato/data, gitignored)
  --splits LIST   which splits to write (default all three)
  --max-seeds N   at most N seeds per split (quick runs; the trainer refuses a manifest with fewer seeds than seeds.js unless --allow-partial)
Free and offline: seeded simulator replays on an in-memory db (no Postgres, Kafka, Redis or LLM).`;
const FLAGS = Object.freeze({ out: 'value', splits: 'value', 'max-seeds': 'value' });
const DEFAULT_OUT = fileURLToPath(new URL('../../ml-training/ato/data', import.meta.url));

export async function runExportCli({ argv = process.argv, log = console.log } = {}) {
  const parsed = parseFlags(argv.slice(2), FLAGS);
  if (parsed.help) { log(USAGE); return 0; }
  const v = parsed.values;
  const names = v.splits === undefined ? Object.keys(TRAINING_SPLITS) : v.splits.split(',').map(s => s.trim()).filter(Boolean);
  const bad = names.filter(n => !Object.hasOwn(TRAINING_SPLITS, n));
  if (bad.length) throw new Error(`unknown split(s): ${bad.join(',')}`);
  const maxSeeds = v['max-seeds'] === undefined ? Infinity : Number(v['max-seeds']);
  if (!(maxSeeds === Infinity || (Number.isInteger(maxSeeds) && maxSeeds >= 1))) throw new Error('--max-seeds must be a positive integer');
  const manifest = await writeTrainingExport({ outDir: v.out ? path.resolve(v.out) : DEFAULT_OUT, splits: Object.fromEntries(names.map(n => [n, TRAINING_SPLITS[n]])), maxSeeds, log });
  for (const [n, s] of Object.entries(manifest.splits)) log(`${n}: ${s.seeds.length} seeds, ${s.rows} rows, ${s.positives} positive, labels ${JSON.stringify(s.labels)}`);
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runExportCli().then((c) => process.exit(c)).catch((err) => { console.error(`ato:export-training: ${err.code || err.message}`); process.exit(1); });
}
```

(`parseFlags` is the existing helper used by `fairness-runner.js:14`; `--help` sets `parsed.help`.)

`package.json` scripts: `"ato:export-training": "node backend/evaluation/ato/training-export-cli.js",`. `.gitignore`: add `/backend/ml-training/ato/data/` under "Runtime data caches".

- [ ] **Step 4: Run the tests and the export**

Run: `npx vitest run backend/evaluation/ato/__tests__/training-export.test.js backend/evaluation/ato/__tests__/feature-parity.test.js`
Expected: PASS.

Then the real export (free, offline, about 1–2 minutes): `npm run ato:export-training`
Expected: three lines like `train: 40 seeds, ~45000 rows, ~2200 positive, labels {...}` with every attack type including `takeover_ring` present in each split. Paste the three lines into the task report.

- [ ] **Step 5: Commit**

```bash
git add backend/evaluation/ato/training-export.js backend/evaluation/ato/training-export-cli.js backend/evaluation/ato/__tests__/training-export.test.js package.json .gitignore
git commit -m "feat(ato): offline training export from seeded replays (faithful rows, disjoint time-ordered splits, ring included)

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---
### Task 4: The Python trainer — parity on every row, split integrity, HGB with whole campaigns held out, per-attack-type report, ONNX export with parity, `config.pbtxt`, `meta.json`, model card, MLflow over REST

**Files:**
- Create: `backend/ml-training/ato/ato_dataset.py`, `backend/ml-training/ato/ato_export.py`, `backend/ml-training/ato/mlflow_rest.py`, `backend/ml-training/ato/ato_train.py`, `backend/ml-training/ato/ato_score_onnx.py`, `backend/ml-training/ato/tests/test_dataset.py`, `backend/ml-training/ato/tests/test_train.py`, `backend/ml-training/ato/tests/test_mlflow_rest.py`, `backend/ml-training/ato/tests/test_score_onnx.py`, `backend/ml-training/ato/tests/helpers.py`
- Generated and committed (Step 5): `backend/ml-training/model-repository/ato-risk-v1/config.pbtxt`, `.../ato-risk-v1/1/model.onnx`, `.../ato-risk-v1/meta.json`, `.../ato-risk-v1/model_card.json`, `backend/ml-training/ato/reports/ato-risk-v1-training.json`

**Interfaces:**
- Consumes: `ato_features` (Task 1); the export files and manifest (Task 3); `TRAINING_SPLITS` seeds as listed in the manifest.
- Produces:
  - `ato_dataset.py`: `SPLITS`, `ParityMismatch` (`code = 'parity_mismatch'`), `SplitIntegrityError` (`code = 'split_integrity'`), `load_manifest(dir)`, `load_split(dir, name)`, `verify_parity(rows, defs, tol=1e-9)`, `assert_split_integrity(splits)`, `matrix(rows) -> (X float32 [n, 14], y int8 [n])`.
  - `ato_export.py`: `export_onnx(model, n_features) -> bytes`, `onnx_probabilities(onnx_bytes, X) -> np.ndarray`, `onnx_parity(model, onnx_bytes, X) -> float`, `describe(onnx_bytes) -> dict`, `config_pbtxt(n_features) -> str`, `MODEL_NAME = 'ato-risk-v1'`.
  - `mlflow_rest.py`: `MlflowRest(base_uri, opener=None, timeout=10)` with `experiment_id(name)`, `create_run(experiment_id, run_name, tags)`, `log_batch(run_id, params, metrics, tags)`, `upload_artifact(run_id, artifact_uri, rel_path, data) -> 'ok' | 'skipped:not_proxied' | 'failed:<code>'`, `finish(run_id, status='FINISHED')`.
  - `ato_train.py`: `PARAMS`, `TARGETS`, `score_of(p)`, `pick_threshold(benign_scores, max_rate)`, `band_of(score, bands)`, `feature_bin(v)`, `score_bin(s)`, `reference(X, val_scores)`, `evaluate(rows, probs, bands)`, `train(data_dir, repo_dir, report_path, mlflow_uri='none', params=None, allow_partial=False, mlflow_factory=None) -> dict`; CLI `python3 backend/ml-training/ato/ato_train.py [--data DIR] [--repo DIR] [--report FILE] [--mlflow none|URI] [--allow-partial]`.
  - `meta.json` (read by Task 5's `loadModelMeta`): `{ modelName, version, featuresVersion, featureIds, missing, input: { name: 'features', datatype: 'FP32', dims: [-1, 14] }, output: { name: 'probabilities', positiveIndex: 1 }, bands: { greyFrom, highFrom }, scoreRule: 'floor(100*p + 0.5)', sha256, trainedAt, mlflowRunId, splits: { train, validation, test }: { seeds: [first, last], anchor, rows, positives }, reference: { features: { <id>: { bins: ['missing','zero','q1','q2','q3','q4'], expected: [6 shares] } }, score: { edges: [0,10,...,100], expected: [10 shares] } } }`.
  - `ato_score_onnx.py`: `score_rows(onnx_bytes, rows) -> list[{id, p}]`; CLI `--model FILE --in JSONL --out JSONL` (rows `{ id, vector }`).

- [ ] **Step 1: Write the failing tests**

`backend/ml-training/ato/tests/helpers.py`:

```python
"""Tiny, valid training exports built from the committed parity fixture (every vector recomputes; offline)."""
import copy
import json
import os
from datetime import datetime, timedelta

FIXTURE = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), 'fixtures', 'feature-parity.json')
TS_KEYS = (('event', 'ts'), ('inputs', 'device', 'firstSeen'), ('inputs', 'previousSession', 'createdAt'))


def _shift(iso, days):
    return (datetime.fromisoformat(iso.replace('Z', '+00:00')) + timedelta(days=days)).strftime('%Y-%m-%dT%H:%M:%S.') + iso[-4:]


def shifted(case, days):
    """Whole-day shifts keep every signal (differences and UTC hours unchanged)."""
    c = copy.deepcopy(case)
    for path in TS_KEYS:
        node = c
        for k in path[:-1]:
            node = node.get(k) if isinstance(node, dict) else None
            if node is None:
                break
        if isinstance(node, dict) and isinstance(node.get(path[-1]), str):
            node[path[-1]] = _shift(node[path[-1]], days)
    return c


def fixture_cases():
    with open(FIXTURE, encoding='utf-8') as f:
        fx = json.load(f)
    return fx, [c for c in fx['cases'] if c['name'].startswith('replay:')]


def write_export(tmp, copies=6):
    """A 3-split export: label = 1 for session-mismatch / new-device-on-risky-network events (a learnable rule)."""
    fx, cases = fixture_cases()
    split_days = {'train': 0, 'validation': 40, 'test': 80}
    manifest = {'version': 'ato-training-export-v1', 'featuresVersion': fx['featuresVersion'], 'modelFeatureIds': fx['modelFeatureIds'], 'missing': -1, 'splits': {}}
    for si, (name, base) in enumerate(split_days.items()):
        rows = []
        for k in range(copies):
            for j, c in enumerate(cases):
                s = c['signal']
                risky = (s.get('session_mismatch') or 0) >= 0.6 or ((s.get('device_new') or 0) == 1 and (s.get('network_risk') or 0) >= 0.5)
                cc = shifted(c, base + k)
                rows.append({'split': name, 'seed': 9000 + si, 'eventId': 'E-%s-%d-%d' % (name, k, j), 'sellerId': 'S-%s-%d' % (name, j % 7),
                             'labelId': ('L-%s-%d' % (name, j)) if risky else None, 'campaignId': ('C-%s-%d' % (name, j % 3)) if risky else None,
                             'attackType': (['phishing', 'takeover_ring', 'credential_stuffing'][j % 3]) if risky else None, 'label': 1 if risky else 0,
                             'type': cc['event']['type'], 'ts': cc['event']['ts'], 'event': cc['event'], 'inputs': cc['inputs'], 'signal': c['signal'], 'vector': c['vector']})
        with open(os.path.join(tmp, '%s.jsonl' % name), 'w', encoding='utf-8') as f:
            for r in rows:
                f.write(json.dumps(r) + '\n')
        manifest['splits'][name] = {'seeds': [9000 + si], 'anchor': rows[-1]['ts'], 'rows': len(rows), 'positives': sum(r['label'] for r in rows), 'labels': {}}
    with open(os.path.join(tmp, 'manifest.json'), 'w', encoding='utf-8') as f:
        json.dump(manifest, f)
    return manifest
```

`backend/ml-training/ato/tests/test_dataset.py`:

```python
"""Plan ATO-4 rulings 3-4: every training row recomputes (parity_mismatch otherwise); splits are disjoint by seller and
whole campaign and strictly ordered in time (split_integrity otherwise)."""
import json
import os

import pytest

import ato_dataset as D
import ato_features as F
from helpers import write_export


def test_loads_and_verifies(tmp_path):
    write_export(str(tmp_path), copies=1)
    rows = D.load_split(str(tmp_path), 'train')
    assert rows and D.verify_parity(rows, F.load_defs()) == len(rows)
    X, y = D.matrix(rows)
    assert X.shape == (len(rows), 14) and X.dtype.name == 'float32' and set(y.tolist()) <= {0, 1}


def test_tampered_vector_is_rejected(tmp_path):
    write_export(str(tmp_path), copies=1)
    rows = D.load_split(str(tmp_path), 'train')
    rows[3]['vector'][0] = 0.123456
    with pytest.raises(D.ParityMismatch) as e:
        D.verify_parity(rows, F.load_defs())
    assert e.value.code == 'parity_mismatch'


def test_split_integrity(tmp_path):
    write_export(str(tmp_path), copies=1)
    splits = {n: D.load_split(str(tmp_path), n) for n in D.SPLITS}
    D.assert_split_integrity(splits)   # the helper export is valid
    bad = {n: [dict(r) for r in rows] for n, rows in splits.items()}
    bad['test'][0]['sellerId'] = bad['train'][0]['sellerId']
    with pytest.raises(D.SplitIntegrityError, match='seller'):
        D.assert_split_integrity(bad)
    bad = {n: [dict(r) for r in rows] for n, rows in splits.items()}
    pos = next(r for r in bad['validation'] if r['campaignId'])
    pos['campaignId'] = next(r['campaignId'] for r in bad['train'] if r['campaignId'])
    with pytest.raises(D.SplitIntegrityError, match='campaign'):
        D.assert_split_integrity(bad)
    bad = {n: [dict(r) for r in rows] for n, rows in splits.items()}
    bad['validation'][0]['ts'] = '2000-01-01T00:00:00.000Z'
    with pytest.raises(D.SplitIntegrityError, match='time'):
        D.assert_split_integrity(bad)
```

`backend/ml-training/ato/tests/test_mlflow_rest.py`:

```python
"""Plan ATO-4 ruling 6: MLflow over REST with urllib only; an artifact failure never fails training; nothing is sent
without an explicit URI."""
import io
import json
import urllib.error

import mlflow_rest as M


class FakeOpener:
    def __init__(self, replies):
        self.replies = list(replies)
        self.calls = []

    def __call__(self, req, timeout=None):
        body = req.data.decode() if req.data else None
        self.calls.append((req.get_method(), req.full_url, body))
        status, payload = self.replies.pop(0)
        if status >= 400:
            raise urllib.error.HTTPError(req.full_url, status, 'x', {}, io.BytesIO(json.dumps(payload).encode()))
        return io.BytesIO(json.dumps(payload).encode())


def test_full_run_flow():
    op = FakeOpener([
        (404, {'error_code': 'RESOURCE_DOES_NOT_EXIST'}),
        (200, {'experiment_id': '7'}),
        (200, {'run': {'info': {'run_id': 'r1', 'artifact_uri': 'mlflow-artifacts:/ato-risk/r1/artifacts'}}}),
        (200, {}), (200, {}), (200, {})
    ])
    m = M.MlflowRest('http://localhost:5001', opener=op)
    exp = m.experiment_id('ato-risk')
    run_id, artifact_uri = m.create_run(exp, 'ato-risk-v1', {'sha256': 'abc'})
    m.log_batch(run_id, {'max_iter': 300, 'long': 'x' * 900}, {'test_auc': 0.91}, {'k': 'v'})
    assert m.upload_artifact(run_id, artifact_uri, 'model.onnx', b'\x00\x01') == 'ok'
    m.finish(run_id)
    methods = [c[0] for c in op.calls]
    assert methods == ['GET', 'POST', 'POST', 'POST', 'PUT', 'POST']
    assert op.calls[1][1].endswith('/api/2.0/mlflow/experiments/create') and json.loads(op.calls[1][2])['artifact_location'] == 'mlflow-artifacts:/ato-risk'
    batch = json.loads(op.calls[3][2])
    assert all(len(p['value']) <= 500 for p in batch['params'])
    assert op.calls[4][1].endswith('/api/2.0/mlflow-artifacts/artifacts/ato-risk/r1/artifacts/model.onnx')
    assert json.loads(op.calls[5][2])['status'] == 'FINISHED'


def test_artifact_failure_and_non_proxied_location_do_not_raise():
    op = FakeOpener([(503, {'error_code': 'X'})])
    m = M.MlflowRest('http://localhost:5001', opener=op)
    assert m.upload_artifact('r1', 'mlflow-artifacts:/ato-risk/r1/artifacts', 'meta.json', b'{}') == 'failed:http_503'
    assert m.upload_artifact('r1', '/mlflow/artifacts/1/r1/artifacts', 'meta.json', b'{}') == 'skipped:not_proxied'


def test_rejects_non_http_uri():
    import pytest
    with pytest.raises(ValueError):
        M.MlflowRest('file:///tmp/x')
```

`backend/ml-training/ato/tests/test_train.py`:

```python
"""Plan ATO-4 rulings 5, 7, 9, 12: end-to-end training on a tiny valid export (offline, no MLflow): artifacts, ONNX
parity, config.pbtxt names and dims, thresholds from validation only, reference bins, per-attack-type report."""
import hashlib
import json
import os
import urllib.request

import pytest

import ato_train as T
import ato_export as X
from helpers import write_export

SMALL = dict(max_iter=20, learning_rate=0.2, max_leaf_nodes=8, min_samples_leaf=5, l2_regularization=1.0, early_stopping=False, class_weight='balanced', random_state=4)


@pytest.fixture()
def trained(tmp_path, monkeypatch):
    def no_network(*a, **k):
        raise AssertionError('network used with --mlflow none')
    monkeypatch.setattr(urllib.request, 'urlopen', no_network)
    data = tmp_path / 'data'
    data.mkdir()
    write_export(str(data))
    repo = tmp_path / 'repo'
    report = tmp_path / 'report.json'
    summary = T.train(str(data), str(repo), str(report), mlflow_uri='none', params=SMALL, allow_partial=True)
    return summary, repo, report


def test_artifacts_and_parity(trained):
    summary, repo, report = trained
    mdir = repo / 'ato-risk-v1'
    onnx_bytes = (mdir / '1' / 'model.onnx').read_bytes()
    meta = json.loads((mdir / 'meta.json').read_text())
    assert meta['sha256'] == hashlib.sha256(onnx_bytes).hexdigest()
    assert meta['featureIds'] == summary['featureIds'] and len(meta['featureIds']) == 14
    assert meta['input'] == {'name': 'features', 'datatype': 'FP32', 'dims': [-1, 14]}
    assert meta['output'] == {'name': 'probabilities', 'positiveIndex': 1}
    assert 1 <= meta['bands']['greyFrom'] <= meta['bands']['highFrom'] <= 101
    assert summary['onnxParity'] <= 1e-5
    d = X.describe(onnx_bytes)
    assert d['inputs'] == [('features', 'FLOAT', [None, 14])]
    assert ('probabilities', 'FLOAT', [None, 2]) in d['outputs'] and d['outputs'][0][0] == 'label'
    cfg = (mdir / 'config.pbtxt').read_text()
    for needle in ('name: "ato-risk-v1"', 'platform: "onnxruntime_onnx"', 'max_batch_size: 0', 'name: "features"', 'dims: [ -1, 14 ]', 'name: "probabilities"', 'dims: [ -1, 2 ]', 'TYPE_INT64'):
        assert needle in cfg
    for fid, ref in meta['reference']['features'].items():
        assert len(ref['expected']) == 6 and abs(sum(ref['expected']) - 1) < 1e-9
    assert len(meta['reference']['score']['expected']) == 10
    card = json.loads((mdir / 'model_card.json').read_text())
    assert card['modelId'] == 'ato-risk-v1' and card['served'] == 'triton' and card['sha256'] == meta['sha256']
    rep = json.loads(report.read_text())
    assert set(rep['test']['perAttackType']) == {'phishing', 'takeover_ring', 'credential_stuffing'}
    assert 0 <= rep['test']['overall']['auc'] <= 1


def test_bins_and_scores_match_the_node_rules():
    assert [T.feature_bin(v) for v in (-1, 0, 0.1, 0.25, 0.26, 0.5, 0.75, 0.76, 1)] == [0, 1, 2, 2, 3, 3, 4, 5, 5]
    assert [T.score_bin(s) for s in (0, 9, 10, 99, 100)] == [0, 0, 1, 9, 9]
    assert [T.score_of(p) for p in (0.0, 0.004, 0.005, 0.125, 0.995, 1.0)] == [0, 0, 1, 13, 100, 100]
    assert T.pick_threshold([0, 0, 0, 10, 50, 90], 0.2) == 51
    assert T.band_of(70, {'greyFrom': 40, 'highFrom': 70}) == 'high'


def test_refuses_partial_manifest_without_flag(tmp_path):
    data = tmp_path / 'data'
    data.mkdir()
    write_export(str(data), copies=1)
    with pytest.raises(SystemExit):
        T.train(str(data), str(tmp_path / 'repo'), str(tmp_path / 'r.json'), mlflow_uri='none', params=SMALL)


def test_mlflow_is_called_through_the_factory(tmp_path):
    data = tmp_path / 'data'
    data.mkdir()
    write_export(str(data))
    calls = []

    class Fake:
        def experiment_id(self, name): calls.append(('exp', name)); return '1'
        def create_run(self, e, n, tags): calls.append(('run', n)); return 'r1', 'mlflow-artifacts:/ato-risk/r1/artifacts'
        def log_batch(self, r, params, metrics, tags): calls.append(('batch', sorted(metrics)[:2]))
        def upload_artifact(self, r, uri, rel, data): calls.append(('art', rel)); return 'ok'
        def finish(self, r, status='FINISHED'): calls.append(('finish', status))

    s = T.train(str(data), str(tmp_path / 'repo'), str(tmp_path / 'r.json'), mlflow_uri='http://localhost:5001', params=SMALL, allow_partial=True, mlflow_factory=lambda uri: Fake())
    assert s['mlflowRunId'] == 'r1'
    kinds = [c[0] for c in calls]
    assert kinds[:2] == ['exp', 'run'] and 'batch' in kinds and calls[-1] == ('finish', 'FINISHED')
    assert {c[1] for c in calls if c[0] == 'art'} == {'model.onnx', 'meta.json', 'model_card.json', 'ato-risk-v1-training.json'}
```

`backend/ml-training/ato/tests/test_score_onnx.py`:

```python
"""Plan ATO-4 ruling 17: the benchmark's in-process ONNX scorer gives sklearn's probabilities."""
import numpy as np
from sklearn.ensemble import HistGradientBoostingClassifier

import ato_export as X
import ato_score_onnx as S


def test_scores_match_sklearn():
    rng = np.random.default_rng(1)
    Xs = rng.random((400, 14)).astype(np.float32)
    Xs[rng.random((400, 14)) < 0.3] = -1
    y = (Xs[:, 0] + Xs[:, 3] > 1.1).astype(int)
    m = HistGradientBoostingClassifier(max_iter=20, random_state=4).fit(Xs, y)
    b = X.export_onnx(m, 14)
    out = S.score_rows(b, [{'id': 'E%d' % i, 'vector': Xs[i].tolist()} for i in range(50)])
    want = m.predict_proba(Xs[:50])[:, 1]
    assert [o['id'] for o in out] == ['E%d' % i for i in range(50)]
    assert max(abs(o['p'] - w) for o, w in zip(out, want)) < 1e-5
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `python3 -m pytest backend/ml-training/ato/tests -q`
Expected: FAIL (`ModuleNotFoundError: ato_dataset`, `ato_train`, `ato_export`, `mlflow_rest`, `ato_score_onnx`); `test_features_parity.py` still passes.

- [ ] **Step 3: Implement**

`backend/ml-training/ato/ato_dataset.py`:

```python
"""Training export loading, parity on every row and split integrity (plan ATO-4 rulings 3-4)."""
import json
import math
import os

import numpy as np

import ato_features as F

SPLITS = ('train', 'validation', 'test')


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
                raise ParityMismatch('%s:%s:%s python=%r node=%r' % (r.get('split'), r.get('eventId'), fid, a, b))
    return len(rows)


def assert_split_integrity(splits):
    names = [n for n in SPLITS if n in splits]
    sellers = {n: {r['sellerId'] for r in splits[n]} for n in names}
    campaigns = {n: {r['campaignId'] for r in splits[n] if r.get('campaignId')} for n in names}
    for i, a in enumerate(names):
        for b in names[i + 1:]:
            if sellers[a] & sellers[b]:
                raise SplitIntegrityError('seller overlap between %s and %s' % (a, b))
            if campaigns[a] & campaigns[b]:
                raise SplitIntegrityError('campaign overlap between %s and %s' % (a, b))
    for a, b in zip(names, names[1:]):
        if max(r['ts'] for r in splits[a]) >= min(r['ts'] for r in splits[b]):
            raise SplitIntegrityError('time order violated: %s is not strictly before %s' % (a, b))


def matrix(rows):
    X = np.asarray([r['vector'] for r in rows], dtype=np.float32)
    y = np.asarray([int(r['label']) for r in rows], dtype=np.int8)
    return X, y
```

`backend/ml-training/ato/ato_export.py`:

```python
"""ONNX export of ato-risk-v1 for Triton (plan ATO-4 rulings 7, 9). Names and types are the skl2onnx output measured in
Task 0: input 'features' FP32 [None, n]; outputs 'label' INT64 [None] and 'probabilities' FP32 [None, 2]."""
import numpy as np
import onnx
import onnxruntime as ort
from skl2onnx import to_onnx
from skl2onnx.common.data_types import FloatTensorType

MODEL_NAME = 'ato-risk-v1'
_TYPES = {1: 'FLOAT', 7: 'INT64'}


def export_onnx(model, n_features):
    onx = to_onnx(model, initial_types=[('features', FloatTensorType([None, n_features]))], target_opset=17, options={id(model): {'zipmap': False}})
    return onx.SerializeToString()


def onnx_probabilities(onnx_bytes, X):
    sess = ort.InferenceSession(onnx_bytes, providers=['CPUExecutionProvider'])
    return sess.run(['probabilities'], {'features': np.asarray(X, dtype=np.float32)})[0][:, 1]


def onnx_parity(model, onnx_bytes, X):
    return float(np.max(np.abs(onnx_probabilities(onnx_bytes, X) - model.predict_proba(X)[:, 1])))


def describe(onnx_bytes):
    m = onnx.load_from_string(onnx_bytes)
    def io(v):
        t = v.type.tensor_type
        return (v.name, _TYPES.get(t.elem_type, str(t.elem_type)), [d.dim_value or None for d in t.shape.dim])
    return {'inputs': [io(i) for i in m.graph.input], 'outputs': [io(o) for o in m.graph.output]}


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

`backend/ml-training/ato/mlflow_rest.py`:

```python
"""Minimal MLflow tracking client over the REST API (urllib only; no mlflow package; plan ATO-4 ruling 6). Never logs a
secret: params are the training hyper-parameters and split descriptions; tags carry hashes and codes."""
import json
import time
import urllib.error
import urllib.parse
import urllib.request

PROXY_PREFIX = 'mlflow-artifacts:/'


class MlflowRest:
    def __init__(self, base_uri, opener=None, timeout=10):
        u = urllib.parse.urlparse(base_uri or '')
        if u.scheme not in ('http', 'https') or not u.netloc:
            raise ValueError('MLflow URI must be http(s)')
        self.base = base_uri.rstrip('/')
        self.opener = opener or urllib.request.urlopen
        self.timeout = timeout

    def _call(self, method, path, body=None, raw=None, content_type='application/json'):
        data = raw if raw is not None else (json.dumps(body).encode() if body is not None else None)
        req = urllib.request.Request(self.base + path, data=data, method=method, headers={'Content-Type': content_type})
        with self.opener(req, timeout=self.timeout) as resp:
            text = resp.read().decode() or '{}'
        return json.loads(text)

    def experiment_id(self, name):
        try:
            got = self._call('GET', '/api/2.0/mlflow/experiments/get-by-name?' + urllib.parse.urlencode({'experiment_name': name}))
            return got['experiment']['experiment_id']
        except urllib.error.HTTPError as e:
            if e.code != 404:
                raise
        return self._call('POST', '/api/2.0/mlflow/experiments/create', {'name': name, 'artifact_location': PROXY_PREFIX + name})['experiment_id']

    def create_run(self, experiment_id, run_name, tags):
        got = self._call('POST', '/api/2.0/mlflow/runs/create', {'experiment_id': experiment_id, 'run_name': run_name, 'start_time': int(time.time() * 1000), 'tags': [{'key': k, 'value': str(v)[:5000]} for k, v in tags.items()]})
        info = got['run']['info']
        return info['run_id'], info.get('artifact_uri', '')

    def log_batch(self, run_id, params, metrics, tags):
        now = int(time.time() * 1000)
        self._call('POST', '/api/2.0/mlflow/runs/log-batch', {
            'run_id': run_id,
            'params': [{'key': k, 'value': str(v)[:500]} for k, v in params.items()],
            'metrics': [{'key': k, 'value': float(v), 'timestamp': now, 'step': 0} for k, v in metrics.items()],
            'tags': [{'key': k, 'value': str(v)[:5000]} for k, v in tags.items()]
        })

    def upload_artifact(self, run_id, artifact_uri, rel_path, data):
        if not artifact_uri.startswith(PROXY_PREFIX):
            return 'skipped:not_proxied'
        path = artifact_uri[len(PROXY_PREFIX):].lstrip('/') + '/' + rel_path
        try:
            self._call('PUT', '/api/2.0/mlflow-artifacts/artifacts/' + urllib.parse.quote(path), raw=data, content_type='application/octet-stream')
            return 'ok'
        except urllib.error.HTTPError as e:
            return 'failed:http_%d' % e.code
        except (urllib.error.URLError, OSError) as e:
            return 'failed:%s' % type(e).__name__.lower()

    def finish(self, run_id, status='FINISHED'):
        self._call('POST', '/api/2.0/mlflow/runs/update', {'run_id': run_id, 'status': status, 'end_time': int(time.time() * 1000)})
```

`backend/ml-training/ato/ato_train.py`:

```python
"""Trains ato-risk-v1 (spec section 10; plan ATO-4 rulings 4-9, 12). May read labels (label wall: ml-training is outside
detection). Offline unless --mlflow is a URI (controller only). Deterministic: fixed params, no early-stopping split."""
import argparse
import hashlib
import json
import os
import sys
from datetime import datetime, timezone

import numpy as np
from sklearn.ensemble import HistGradientBoostingClassifier
from sklearn.metrics import average_precision_score, roc_auc_score

import ato_dataset as D
import ato_export as X
import ato_features as F
from mlflow_rest import MlflowRest

HERE = os.path.dirname(os.path.abspath(__file__))
DEFAULT_DATA = os.path.join(HERE, 'data')
DEFAULT_REPO = os.path.normpath(os.path.join(HERE, '..', 'model-repository'))
DEFAULT_REPORT = os.path.join(HERE, 'reports', 'ato-risk-v1-training.json')
PARAMS = dict(max_iter=300, learning_rate=0.08, max_leaf_nodes=31, min_samples_leaf=40, l2_regularization=1.0, early_stopping=False, class_weight='balanced', random_state=4)
TARGETS = {'benignHighMax': 0.005, 'benignGreyMax': 0.05}
EXPECTED_SEEDS = {'train': 40, 'validation': 10, 'test': 10}
FEATURE_BINS = ['missing', 'zero', 'q1', 'q2', 'q3', 'q4']
LIMITATIONS = [
    'Trained and tested on simulated traffic only (seeded simulator worlds); no real seller data.',
    'Features are the deterministic scorer signals (features.json); campaign membership is not a model feature.',
    'Shadow by default: the score is recorded beside the deterministic score and changes no decision until TS-ATO-MODEL is promoted by a human.',
    'Per-attack-type numbers rest on 10 test worlds (about 10 labels per takeover type): coarse estimates.'
]


def score_of(p):
    """Node: Math.floor(100 * p + 0.5) (half up), clamped 0-100."""
    return int(min(100, max(0, np.floor(float(p) * 100 + 0.5))))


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


def pick_threshold(benign_scores, max_rate):
    arr = np.asarray(benign_scores)
    for s in range(0, 102):
        if (arr >= s).mean() <= max_rate:
            return s
    return 101


def band_of(score, bands):
    return 'high' if score >= bands['highFrom'] else 'grey' if score >= bands['greyFrom'] else 'low'


def shares(counts):
    total = float(sum(counts)) or 1.0
    return [c / total for c in counts]


def reference(Xtr, val_scores, ids):
    feats = {}
    for j, fid in enumerate(ids):
        counts = [0] * 6
        for v in Xtr[:, j]:
            counts[feature_bin(float(v))] += 1
        feats[fid] = {'bins': FEATURE_BINS, 'expected': shares(counts)}
    sc = [0] * 10
    for s in val_scores:
        sc[score_bin(s)] += 1
    return {'features': feats, 'score': {'edges': list(range(0, 101, 10)), 'expected': shares(sc)}}


def evaluate(rows, probs, bands):
    y = np.asarray([r['label'] for r in rows])
    scores = np.asarray([score_of(p) for p in probs])
    out = {'rows': int(len(rows)), 'positives': int(y.sum())}
    out['overall'] = {'auc': float(roc_auc_score(y, probs)) if 0 < y.sum() < len(y) else None,
                      'averagePrecision': float(average_precision_score(y, probs)) if y.sum() else None,
                      'benignGreyRate': float((scores[y == 0] >= bands['greyFrom']).mean()),
                      'benignHighRate': float((scores[y == 0] >= bands['highFrom']).mean())}
    per = {}
    for t in sorted({r['attackType'] for r in rows if r['attackType']}):
        idx = [i for i, r in enumerate(rows) if r['attackType'] == t]
        labels = {}
        for i in idx:
            labels.setdefault(rows[i]['labelId'], []).append(scores[i])
        per[t] = {'events': len(idx),
                  'eventRecallGrey': float(np.mean([scores[i] >= bands['greyFrom'] for i in idx])),
                  'eventRecallHigh': float(np.mean([scores[i] >= bands['highFrom'] for i in idx])),
                  'labels': len(labels),
                  'labelDetectedGrey': float(np.mean([max(v) >= bands['greyFrom'] for v in labels.values()])),
                  'labelDetectedHigh': float(np.mean([max(v) >= bands['highFrom'] for v in labels.values()]))}
    out['perAttackType'] = per
    return out


def _write(path, data, binary=False):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, 'wb' if binary else 'w', **({} if binary else {'encoding': 'utf-8'})) as f:
        f.write(data)


def train(data_dir, repo_dir, report_path, mlflow_uri='none', params=None, allow_partial=False, mlflow_factory=None):
    params = dict(PARAMS if params is None else params)
    defs = F.load_defs()
    ids = F.model_feature_ids(defs)
    manifest = D.load_manifest(data_dir)
    if manifest['featuresVersion'] != defs['version'] or manifest['modelFeatureIds'] != ids:
        raise SystemExit('training export was made for %s; features.json is %s: re-run npm run ato:export-training' % (manifest['featuresVersion'], defs['version']))
    if not allow_partial and any(len(manifest['splits'].get(n, {}).get('seeds', [])) < k for n, k in EXPECTED_SEEDS.items()):
        raise SystemExit('partial export (fewer seeds than seeds.js): re-run the full export or pass --allow-partial')
    splits = {n: D.load_split(data_dir, n) for n in D.SPLITS}
    for rows in splits.values():
        D.verify_parity(rows, defs)
    D.assert_split_integrity(splits)
    Xtr, ytr = D.matrix(splits['train'])
    Xva, _ = D.matrix(splits['validation'])
    Xte, _ = D.matrix(splits['test'])
    model = HistGradientBoostingClassifier(**params).fit(Xtr, ytr)
    pva = model.predict_proba(Xva)[:, 1]
    va_scores = [score_of(p) for p in pva]
    benign_va = [s for s, r in zip(va_scores, splits['validation']) if r['label'] == 0]
    bands = {'greyFrom': pick_threshold(benign_va, TARGETS['benignGreyMax']), 'highFrom': pick_threshold(benign_va, TARGETS['benignHighMax'])}
    if bands['greyFrom'] > bands['highFrom']:
        bands['greyFrom'] = bands['highFrom']
    onnx_bytes = X.export_onnx(model, len(ids))
    parity = X.onnx_parity(model, onnx_bytes, Xte)
    if parity > 1e-5:
        raise SystemExit('ONNX probabilities differ from sklearn by %g (> 1e-5)' % parity)
    pte = X.onnx_probabilities(onnx_bytes, Xte)   # the report uses what Triton will serve
    sha = hashlib.sha256(onnx_bytes).hexdigest()
    now = datetime.now(timezone.utc).strftime('%Y-%m-%dT%H:%M:%S.000Z')
    split_info = {n: {'seeds': [min(manifest['splits'][n]['seeds']), max(manifest['splits'][n]['seeds'])], 'anchor': manifest['splits'][n]['anchor'], 'rows': len(splits[n]), 'positives': int(sum(r['label'] for r in splits[n]))} for n in D.SPLITS}
    report = {'model': X.MODEL_NAME, 'trainedAt': now, 'params': params, 'targets': TARGETS, 'bands': bands, 'splits': split_info, 'onnxParity': parity,
              'validation': evaluate(splits['validation'], pva, bands), 'test': evaluate(splits['test'], pte, bands), 'sha256': sha}
    run_id = None
    client = None
    if mlflow_uri and mlflow_uri != 'none':
        client = (mlflow_factory or MlflowRest)(mlflow_uri)
        exp = client.experiment_id('ato-risk')
        run_id, artifact_uri = client.create_run(exp, X.MODEL_NAME, {'sha256': sha, 'featuresVersion': defs['version'], 'generator': 'ato_train.py'})
    meta = {'modelName': X.MODEL_NAME, 'version': X.MODEL_NAME, 'featuresVersion': defs['version'], 'featureIds': ids, 'missing': F.MISSING,
            'input': {'name': 'features', 'datatype': 'FP32', 'dims': [-1, len(ids)]}, 'output': {'name': 'probabilities', 'positiveIndex': 1},
            'bands': bands, 'scoreRule': 'floor(100*p + 0.5)', 'sha256': sha, 'trainedAt': now, 'mlflowRunId': run_id, 'splits': split_info,
            'reference': reference(Xtr, va_scores, ids)}
    card = {'modelId': X.MODEL_NAME, 'version': X.MODEL_NAME, 'type': 'HistGradientBoostingClassifier (scikit-learn) -> ONNX', 'served': 'triton', 'mode': 'shadow (TS-ATO-MODEL)',
            'purpose': 'Per-event account-takeover risk from the deterministic scorer signals, recorded beside the deterministic score.',
            'featuresVersion': defs['version'], 'featureIds': ids, 'labels': ['benign', 'attack'], 'trainCount': split_info['train']['rows'], 'valCount': split_info['validation']['rows'],
            'testCount': split_info['test']['rows'], 'trainSeeds': '%d-%d' % tuple(split_info['train']['seeds']), 'valSeeds': '%d-%d' % tuple(split_info['validation']['seeds']),
            'testSeeds': '%d-%d' % tuple(split_info['test']['seeds']), 'bands': bands, 'testMetrics': report['test']['overall'], 'testPerAttackType': report['test']['perAttackType'],
            'params': params, 'sha256': sha, 'trainedAt': now, 'mlflowRunId': run_id, 'limitations': LIMITATIONS}
    mdir = os.path.join(repo_dir, X.MODEL_NAME)
    _write(os.path.join(mdir, '1', 'model.onnx'), onnx_bytes, binary=True)
    _write(os.path.join(mdir, 'config.pbtxt'), X.config_pbtxt(len(ids)))
    _write(os.path.join(mdir, 'meta.json'), json.dumps(meta, indent=1) + '\n')
    _write(os.path.join(mdir, 'model_card.json'), json.dumps(card, indent=1) + '\n')
    _write(report_path, json.dumps(report, indent=1) + '\n')
    if client:
        metrics = {'onnx_parity': parity, 'grey_from': bands['greyFrom'], 'high_from': bands['highFrom']}
        for k, v in report['test']['overall'].items():
            if v is not None:
                metrics['test_' + k] = v
        for t, m in report['test']['perAttackType'].items():
            metrics['test_%s_label_detected_grey' % t] = m['labelDetectedGrey']
            metrics['test_%s_label_detected_high' % t] = m['labelDetectedHigh']
        p = {**params, **{'split_%s' % n: '%s seeds %s, anchor %s' % (n, s['seeds'], s['anchor']) for n, s in split_info.items()}}
        upload = {}
        for rel, path in (('model.onnx', os.path.join(mdir, '1', 'model.onnx')), ('meta.json', os.path.join(mdir, 'meta.json')), ('model_card.json', os.path.join(mdir, 'model_card.json')), ('ato-risk-v1-training.json', report_path)):
            with open(path, 'rb') as f:
                upload[rel] = client.upload_artifact(run_id, artifact_uri, rel, f.read())
        client.log_batch(run_id, p, metrics, {'artifact_upload': ','.join('%s=%s' % kv for kv in sorted(upload.items()))})
        client.finish(run_id)
    return {'featureIds': ids, 'bands': bands, 'onnxParity': parity, 'sha256': sha, 'mlflowRunId': run_id, 'test': report['test']}


def main(argv=None):
    ap = argparse.ArgumentParser(description='Train ato-risk-v1 (offline unless --mlflow is a URI).')
    ap.add_argument('--data', default=DEFAULT_DATA)
    ap.add_argument('--repo', default=DEFAULT_REPO)
    ap.add_argument('--report', default=DEFAULT_REPORT)
    ap.add_argument('--mlflow', default='none', help="'none' (default) or the tracking URI (controller only)")
    ap.add_argument('--allow-partial', action='store_true')
    a = ap.parse_args(argv)
    s = train(a.data, a.repo, a.report, mlflow_uri=a.mlflow, allow_partial=a.allow_partial)
    o = s['test']['overall']
    print('ato-risk-v1 sha256 %s bands %s onnx parity %.2e' % (s['sha256'], s['bands'], s['onnxParity']))
    print('test: auc %s ap %s benign grey %.4f high %.4f' % (o['auc'], o['averagePrecision'], o['benignGreyRate'], o['benignHighRate']))
    for t, m in s['test']['perAttackType'].items():
        print('  %s: labels %d, detected grey %.3f high %.3f; events %d recall grey %.3f high %.3f' % (t, m['labels'], m['labelDetectedGrey'], m['labelDetectedHigh'], m['events'], m['eventRecallGrey'], m['eventRecallHigh']))
    print('mlflow run %s' % s['mlflowRunId'])
    return 0


if __name__ == '__main__':
    sys.exit(main())
```

`train()` refuses a degenerate model only by reporting; **if the real test AUC is below 0.6, stop after Step 5 and report BLOCKED** (the controller decides).

`backend/ml-training/ato/ato_score_onnx.py`:

```python
"""Scores model vectors with the committed ONNX file in process (plan ATO-4 ruling 17: the offline benchmark)."""
import argparse
import json
import sys

import numpy as np

import ato_export as X


def score_rows(onnx_bytes, rows):
    if not rows:
        return []
    probs = X.onnx_probabilities(onnx_bytes, np.asarray([r['vector'] for r in rows], dtype=np.float32))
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
        rows = [json.loads(l) for l in f if l.strip()]
    with open(a.out, 'w', encoding='utf-8') as f:
        for o in score_rows(b, rows):
            f.write(json.dumps(o) + '\n')
    return 0


if __name__ == '__main__':
    sys.exit(main())   # run as a script, Python puts this directory on sys.path, so `import ato_export` resolves
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `python3 -m pytest backend/ml-training/ato/tests -q`
Expected: PASS (all files).

- [ ] **Step 5: Train the real model offline and commit the artifacts** (free; no MLflow; rulings 5, 7)

```bash
npm run ato:export-training                                     # if Task 3's data directory is gone
python3 backend/ml-training/ato/ato_train.py --mlflow none
python3 backend/ml-training/ato/ato_train.py --mlflow none | head -1   # a second run must print the SAME sha256 (determinism)
ls -la backend/ml-training/model-repository/ato-risk-v1 backend/ml-training/model-repository/ato-risk-v1/1
```

Expected: the sha256 is identical across both runs; `model.onnx` < 1 MB; the test report lines printed. Paste the printed summary into the task report.

- [ ] **Step 6: Commit**

```bash
git add backend/ml-training/ato/ato_dataset.py backend/ml-training/ato/ato_export.py backend/ml-training/ato/mlflow_rest.py backend/ml-training/ato/ato_train.py backend/ml-training/ato/ato_score_onnx.py backend/ml-training/ato/tests backend/ml-training/model-repository/ato-risk-v1 backend/ml-training/ato/reports/ato-risk-v1-training.json
git commit -m "feat(ato): ato-risk-v1 trainer (parity on every row, whole campaigns held out, per-type report, ONNX + Triton config, MLflow REST client)

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---
### Task 5: Inference core — Triton client (strict timeout, circuit breaker, code-only failures), PSI drift, model meta and the model scorer

**Files:**
- Create: `backend/agents/core/account-security/inference-client.js`, `backend/agents/core/account-security/drift.js`, `backend/agents/core/account-security/__tests__/inference-client.test.js`, `backend/agents/core/account-security/__tests__/drift.test.js`, `backend/services/ato/model/model-meta.js`, `backend/services/ato/model/model-scorer.js`, `backend/services/ato/__tests__/model-scorer.test.js`

**Interfaces:**
- Consumes: `MODEL_FEATURE_IDS`, `MODEL_MISSING`, `toModelVector` (Task 1); `percentiles` (`stats.js`); `FEATURES_VERSION`; `deepFreeze`, `errorCode` (`services/ato/constants.js`); `meta.json` (Task 4).
- Produces:
  - core `createInferenceClient({ baseUrl, model, input = 'features', output = 'probabilities', positiveIndex = 1, timeoutMs = 25, failures = 5, windowMs = 60000, cooldownMs = 30000, fetchImpl = globalThis.fetch, now = Date.now })` → `{ infer(vectors) -> Promise<{ ok: true, probs: number[] } | { ok: false, reason: string }>, ready() -> Promise<boolean>, status() -> { state, calls, ok, failed, timeouts, breakerOpens, lastFailureCode, latencyMs } }`. Never throws. Reasons: `bad_input`, `breaker_open`, `timeout`, `network`, `http_<status>`, `bad_output`.
  - core `drift.js`: `FEATURE_BINS`, `featureBin(v)`, `scoreBin(s)`, `shares(values, binOf, n)`, `psi(expected, actual, eps = 1e-4)`, `DRIFT_LEVELS = { warn: 0.1, alert: 0.25 }`, `DRIFT_MIN_SAMPLES = 200`, `levelOf(psi)`, `driftReport({ reference, featureIds, vectors, scores }) -> { samples, status: 'ok' | 'insufficient', features: [{ id, psi, level }], score: { psi, level } }`.
  - `services/ato/model/model-meta.js`: `MODEL_META_URL`, `MODEL_CARD_URL`, `validateModelMeta(meta)`, `loadModelMeta(url = MODEL_META_URL)` (frozen; codes `model_meta_parse`, `model_meta_invalid:<why>`).
  - `services/ato/model/model-scorer.js`: `MODEL_STATUSES`, `scoreFromProbability(p)`, `modelBandFor(score, bands)`, `tritonBackend(client)`, `lookupBackend(probByEventId)`, `ModelScorer({ meta, backend, timeoutMs = 25, windowSize = 5000, now })` with `score({ signal, eventId }) -> Promise<{ version, value, band, status, reason, ms }>` (never throws), `drift()`, `status()`, `version`.

- [ ] **Step 1: Write the failing tests**

`backend/agents/core/account-security/__tests__/inference-client.test.js`:

```js
// Plan ATO-4 rulings 9-10: the Triton client fails OPEN with a code (never a message or a body), within a strict timeout,
// and its breaker stops calling a failing server; it never throws.
import { describe, it, expect, vi } from 'vitest';
import { createInferenceClient } from '../inference-client.js';

const okBody = (probs) => ({ outputs: [{ name: 'probabilities', datatype: 'FP32', shape: [probs.length, 2], data: probs.flatMap(p => [1 - p, p]) }] });
const res = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
const make = (fetchImpl, over = {}) => createInferenceClient({ baseUrl: 'http://localhost:8010', model: 'ato-risk-v1', fetchImpl, ...over });
const v = (n = 1) => Array.from({ length: n }, () => Array(14).fill(0.5));

describe('createInferenceClient', () => {
  it('posts a KServe v2 FP32 tensor and returns the positive-class probabilities', async () => {
    const fetchImpl = vi.fn(async () => res(200, okBody([0.2, 0.9])));
    const r = await make(fetchImpl).infer(v(2));
    expect(r).toEqual({ ok: true, probs: [0.2, 0.9] });
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe('http://localhost:8010/v2/models/ato-risk-v1/infer');
    const body = JSON.parse(init.body);
    expect(body.inputs).toEqual([{ name: 'features', shape: [2, 14], datatype: 'FP32', data: Array(28).fill(0.5) }]);
    expect(body.outputs).toEqual([{ name: 'probabilities' }]);
    expect(init.redirect).toBe('error');
  });
  it('fails open with codes: http status, bad output, network, timeout, bad input', async () => {
    expect(await make(async () => res(503, { error: 'model x is not ready: secret path /models' })).infer(v())).toEqual({ ok: false, reason: 'http_503' });
    expect(await make(async () => res(200, { outputs: [] })).infer(v())).toEqual({ ok: false, reason: 'bad_output' });
    expect(await make(async () => res(200, okBody([1.7]))).infer(v())).toEqual({ ok: false, reason: 'bad_output' });
    expect(await make(async () => { throw new Error('ECONNREFUSED 127.0.0.1:8010'); }).infer(v())).toEqual({ ok: false, reason: 'network' });
    const hang = (_u, init) => new Promise((_r, rej) => init.signal.addEventListener('abort', () => rej(Object.assign(new Error('aborted'), { name: 'AbortError' }))));
    const t0 = Date.now();
    expect(await make(hang, { timeoutMs: 30 }).infer(v())).toEqual({ ok: false, reason: 'timeout' });
    expect(Date.now() - t0).toBeLessThan(500);
    expect(await make(vi.fn()).infer([[0.1, Number.NaN]])).toEqual({ ok: false, reason: 'bad_input' });
    expect(await make(vi.fn()).infer([])).toEqual({ ok: false, reason: 'bad_input' });
  });
  it('opens the breaker after 5 failures in the window, refuses without calling, half-opens after the cooldown', async () => {
    let t = 1000;
    const fetchImpl = vi.fn(async () => res(500, {}));
    const c = make(fetchImpl, { now: () => t });
    for (let i = 0; i < 5; i++) await c.infer(v());
    expect(c.status()).toMatchObject({ state: 'OPEN', breakerOpens: 1, failed: 5, lastFailureCode: 'http_500' });
    expect(await c.infer(v())).toEqual({ ok: false, reason: 'breaker_open' });
    expect(fetchImpl).toHaveBeenCalledTimes(5);
    t += 30001;
    fetchImpl.mockImplementationOnce(async () => res(200, okBody([0.4])));
    expect(await c.infer(v())).toEqual({ ok: true, probs: [0.4] });
    expect(c.status().state).toBe('CLOSED');
  });
  it('a failed half-open probe re-opens at once', async () => {
    let t = 0;
    const c = make(async () => res(500, {}), { now: () => t });
    for (let i = 0; i < 5; i++) await c.infer(v());
    t += 30001;
    await c.infer(v());
    expect(c.status()).toMatchObject({ state: 'OPEN', breakerOpens: 2 });
  });
  it('rejects a non-http base URL or a bad model name at construction', () => {
    expect(() => createInferenceClient({ baseUrl: 'file:///etc', model: 'm', fetchImpl: vi.fn() })).toThrow(/baseUrl/);
    expect(() => createInferenceClient({ baseUrl: 'http://x', model: '../m', fetchImpl: vi.fn() })).toThrow(/model/);
  });
  it('ready() is a bounded boolean', async () => {
    expect(await make(async () => res(200, {})).ready()).toBe(true);
    expect(await make(async () => res(400, {})).ready()).toBe(false);
    expect(await make(async () => { throw new Error('x'); }).ready()).toBe(false);
  });
});
```

`backend/agents/core/account-security/__tests__/drift.test.js`:

```js
// Plan ATO-4 ruling 12: PSI over fixed bins (the Python trainer uses the same bin rules for the reference shares).
import { describe, it, expect } from 'vitest';
import { featureBin, scoreBin, shares, psi, driftReport, DRIFT_MIN_SAMPLES } from '../drift.js';

describe('drift', () => {
  it('bins exactly like ato_train.py (shared vectors)', () => {
    expect([-1, 0, 0.1, 0.25, 0.26, 0.5, 0.75, 0.76, 1].map(featureBin)).toEqual([0, 1, 2, 2, 3, 3, 4, 5, 5]);
    expect([0, 9, 10, 99, 100].map(scoreBin)).toEqual([0, 0, 1, 9, 9]);
  });
  it('psi is 0 for identical shares and grows with the shift', () => {
    const e = [0.5, 0.5];
    expect(psi(e, e)).toBe(0);
    expect(psi(e, [0.6, 0.4])).toBeGreaterThan(0.01);
    expect(psi(e, [0.99, 0.01])).toBeGreaterThan(psi(e, [0.6, 0.4]));
    expect(Number.isFinite(psi([1, 0], [0, 1]))).toBe(true);   // epsilon floor
  });
  it('driftReport: insufficient below the minimum; otherwise per-feature and score PSI with levels', () => {
    const reference = { features: { a: { expected: shares([0.1, 0.1, 0.9, 0.9], featureBin, 6) } }, score: { expected: shares([5, 5, 95, 95], scoreBin, 10) } };
    expect(driftReport({ reference, featureIds: ['a'], vectors: [[0.1]], scores: [5] }).status).toBe('insufficient');
    const n = DRIFT_MIN_SAMPLES;
    const same = driftReport({ reference, featureIds: ['a'], vectors: Array.from({ length: n }, (_, i) => [i % 2 ? 0.1 : 0.9]), scores: Array.from({ length: n }, (_, i) => (i % 2 ? 5 : 95)) });
    expect(same).toMatchObject({ status: 'ok', samples: n, features: [{ id: 'a', level: 'ok' }], score: { level: 'ok' } });
    const shifted = driftReport({ reference, featureIds: ['a'], vectors: Array.from({ length: n }, () => [-1]), scores: Array.from({ length: n }, () => 55) });
    expect(shifted.features[0].level).toBe('alert');
    expect(shifted.score.level).toBe('alert');
  });
});
```

`backend/services/ato/__tests__/model-scorer.test.js`:

```js
// Plan ATO-4 rulings 10, 12: the scorer fails open with a code, bands with meta.bands, keeps a bounded window for drift
// (vectors and scores only: no ids), and the committed meta.json is valid for this features.json.
import { describe, it, expect, vi } from 'vitest';
import { MODEL_FEATURE_IDS } from '../../../agents/core/account-security/model-vector.js';
import { FEATURES_VERSION } from '../../../agents/core/account-security/features.js';
import { loadModelMeta, validateModelMeta } from '../model/model-meta.js';
import { ModelScorer, scoreFromProbability, modelBandFor, lookupBackend, tritonBackend } from '../model/model-scorer.js';

const meta = loadModelMeta();
const signal = Object.fromEntries(MODEL_FEATURE_IDS.map(id => [id, 0.5]));

describe('meta.json (committed by Task 4)', () => {
  it('is valid for this features.json and frozen', () => {
    expect(meta.featuresVersion).toBe(FEATURES_VERSION);
    expect(meta.featureIds).toEqual([...MODEL_FEATURE_IDS]);
    expect(meta.input).toEqual({ name: 'features', datatype: 'FP32', dims: [-1, 14] });
    expect(Object.isFrozen(meta.bands)).toBe(true);
    expect(meta.sha256).toMatch(/^[0-9a-f]{64}$/);
  });
  it('validateModelMeta rejects drifted features and broken bands', () => {
    expect(() => validateModelMeta({ ...meta, featuresVersion: 'ato-features-v0' })).toThrow(/features_version/);
    expect(() => validateModelMeta({ ...meta, featureIds: [...meta.featureIds].reverse() })).toThrow(/feature_ids/);
    expect(() => validateModelMeta({ ...meta, bands: { greyFrom: 80, highFrom: 40 } })).toThrow(/bands/);
    expect(() => validateModelMeta({ ...meta, reference: { ...meta.reference, score: { expected: [1] } } })).toThrow(/reference/);
  });
});

describe('ModelScorer', () => {
  it('scores half up and bands with meta.bands', async () => {
    expect([0.004, 0.005, 0.994, 0.995].map(scoreFromProbability)).toEqual([0, 1, 99, 100]);
    expect(modelBandFor(meta.bands.highFrom, meta.bands)).toBe('high');
    const s = new ModelScorer({ meta, backend: lookupBackend(new Map([['E1', 0.995]])) });
    expect(await s.score({ signal, eventId: 'E1' })).toMatchObject({ version: 'ato-risk-v1', value: 100, band: 'high', status: 'ok', reason: null });
  });
  it('fails open: backend failure, timeout, missing probability, a throwing backend -> unavailable with a code', async () => {
    const failing = new ModelScorer({ meta, backend: { kind: 'triton', predict: async () => ({ ok: false, reason: 'http_503' }) } });
    expect(await failing.score({ signal })).toMatchObject({ status: 'unavailable', reason: 'http_503', value: null, band: null });
    const hung = new ModelScorer({ meta, timeoutMs: 20, backend: { kind: 'triton', predict: () => new Promise(() => {}) } });
    expect(await hung.score({ signal })).toMatchObject({ status: 'unavailable', reason: 'timeout' });
    const missing = new ModelScorer({ meta, backend: lookupBackend(new Map()) });
    expect(await missing.score({ signal, eventId: 'NOPE' })).toMatchObject({ status: 'unavailable', reason: 'not_scored' });
    const throwing = new ModelScorer({ meta, backend: { kind: 'triton', predict: async () => { throw new Error('boom with secret text'); } } });
    const r = await throwing.score({ signal });
    expect(r).toMatchObject({ status: 'unavailable', reason: 'error' });
    expect(JSON.stringify(r)).not.toContain('secret');
  });
  it('tritonBackend passes the vector through the client; the window keeps vectors and scores only, bounded', async () => {
    const client = { infer: vi.fn(async (vs) => ({ ok: true, probs: vs.map(() => 0.3) })), ready: async () => true, status: () => ({ state: 'CLOSED' }) };
    const s = new ModelScorer({ meta, backend: tritonBackend(client), windowSize: 3 });
    for (let i = 0; i < 5; i++) await s.score({ signal, eventId: `E${i}` });
    expect(client.infer.mock.calls[0][0]).toEqual([MODEL_FEATURE_IDS.map(() => 0.5)]);
    expect(s.status()).toMatchObject({ version: 'ato-risk-v1', backend: 'triton', scored: 5, unavailable: 0, windowSamples: 3, breaker: 'CLOSED' });
    expect(JSON.stringify(s.drift())).not.toMatch(/E\d/);
    expect(s.drift().status).toBe('insufficient');
  });
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npx vitest run backend/agents/core/account-security/__tests__/inference-client.test.js backend/agents/core/account-security/__tests__/drift.test.js backend/services/ato/__tests__/model-scorer.test.js`
Expected: FAIL (modules not found).

- [ ] **Step 3: Implement**

`backend/agents/core/account-security/inference-client.js`:

```js
// backend/agents/core/account-security/inference-client.js
/**
 * KServe v2 HTTP inference client for a Triton-served classifier (plan ATO-4 rulings 9-10). Domain-neutral. Never throws:
 * every failure is { ok: false, reason } with a code (bad_input | breaker_open | timeout | network | http_<status> |
 * bad_output), never a server message or body. Strict per-call timeout (AbortController). Circuit breaker: `failures`
 * failures within `windowMs` open it; while open, calls are refused without a request; after `cooldownMs` one probe is let
 * through (half-open): success closes it, failure re-opens it.
 */
import { percentiles } from './stats.js';

const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const LATENCY_WINDOW = 1000;

export function createInferenceClient({ baseUrl, model, input = 'features', output = 'probabilities', positiveIndex = 1, timeoutMs = 25, failures = 5, windowMs = 60000, cooldownMs = 30000, fetchImpl = globalThis.fetch, now = Date.now }) {
  let url;
  try { url = new URL(String(baseUrl)); } catch { url = null; }
  if (!url || !['http:', 'https:'].includes(url.protocol)) throw new Error('inference client: baseUrl must be http(s)');
  if (!MODEL_RE.test(String(model))) throw new Error('inference client: invalid model name');
  const base = url.origin + url.pathname.replace(/\/+$/, '');
  const stats = { calls: 0, ok: 0, failed: 0, timeouts: 0, breakerOpens: 0, lastFailureCode: null };
  const latencies = [];
  let state = 'CLOSED';
  let openedAt = 0;
  let probing = false;
  let recent = [];

  const open = () => { state = 'OPEN'; openedAt = now(); stats.breakerOpens++; };
  const fail = (reason) => {
    stats.failed++;
    stats.lastFailureCode = reason;
    if (reason === 'timeout') stats.timeouts++;
    if (state === 'HALF_OPEN') { open(); return { ok: false, reason }; }
    const t = now();
    recent = [...recent.filter(x => t - x < windowMs), t];
    if (state === 'CLOSED' && recent.length >= failures) open();
    return { ok: false, reason };
  };
  const succeed = (probs) => { stats.ok++; if (state === 'HALF_OPEN') { state = 'CLOSED'; recent = []; } return { ok: true, probs }; };
  const timed = async (path, init, ms) => {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), ms);
    timer.unref?.();
    try { return await fetchImpl(`${base}${path}`, { ...init, signal: ctrl.signal, redirect: 'error' }); } finally { clearTimeout(timer); }
  };

  async function infer(vectors) {
    const d = Array.isArray(vectors) && vectors.length && Array.isArray(vectors[0]) ? vectors[0].length : 0;
    if (!d || vectors.some(v => !Array.isArray(v) || v.length !== d || v.some(x => typeof x !== 'number' || !Number.isFinite(x)))) return { ok: false, reason: 'bad_input' };
    if (state === 'OPEN') {
      if (now() - openedAt < cooldownMs || probing) return { ok: false, reason: 'breaker_open' };
      state = 'HALF_OPEN';
    }
    if (state === 'HALF_OPEN') { if (probing) return { ok: false, reason: 'breaker_open' }; probing = true; }
    stats.calls++;
    const t0 = now();
    try {
      let res;
      try {
        res = await timed(`/v2/models/${model}/infer`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ inputs: [{ name: input, shape: [vectors.length, d], datatype: 'FP32', data: vectors.flat() }], outputs: [{ name: output }] }) }, timeoutMs);
      } catch (err) {
        return fail(err?.name === 'AbortError' ? 'timeout' : 'network');
      }
      if (!res.ok) return fail(`http_${Number(res.status) || 0}`);
      let body;
      try { body = await res.json(); } catch { return fail('bad_output'); }
      const out = Array.isArray(body?.outputs) ? body.outputs.find(o => o?.name === output) : null;
      const data = out?.data;
      if (!Array.isArray(data) || data.length !== vectors.length * 2) return fail('bad_output');
      const probs = vectors.map((_, i) => data[i * 2 + positiveIndex]);
      if (probs.some(p => typeof p !== 'number' || !Number.isFinite(p) || p < 0 || p > 1)) return fail('bad_output');
      latencies.push(now() - t0);
      if (latencies.length > LATENCY_WINDOW) latencies.shift();
      return succeed(probs);
    } finally {
      probing = false;
    }
  }

  async function ready() {
    try { return (await timed(`/v2/models/${model}/ready`, { method: 'GET' }, Math.max(timeoutMs, 1000))).ok === true; } catch { return false; }
  }

  return { infer, ready, status: () => ({ state, ...stats, latencyMs: percentiles(latencies) }) };
}
```

(`percentiles` returns `{ p50, p95, samples }`: `stats.js:3`.)

`backend/agents/core/account-security/drift.js`:

```js
// backend/agents/core/account-security/drift.js
/** Population stability (PSI) over fixed bins (plan ATO-4 ruling 12). Pure. Feature bins: missing (-1 / non-finite), 0,
 *  (0, .25], (.25, .5], (.5, .75], (.75, 1]; score bins: ten of width 10 (100 -> the last). The Python trainer writes the
 *  reference shares with the same rules (ato_train.feature_bin / score_bin; both pinned by the same test vectors). */
export const FEATURE_BINS = Object.freeze(['missing', 'zero', 'q1', 'q2', 'q3', 'q4']);
export const DRIFT_LEVELS = Object.freeze({ warn: 0.1, alert: 0.25 });
export const DRIFT_MIN_SAMPLES = 200;

export function featureBin(v) {
  if (typeof v !== 'number' || !Number.isFinite(v) || v === -1) return 0;
  if (v <= 0) return 1;
  if (v <= 0.25) return 2;
  if (v <= 0.5) return 3;
  if (v <= 0.75) return 4;
  return 5;
}
export const scoreBin = (s) => Math.min(9, Math.max(0, Math.floor(Number(s) / 10)));

export function shares(values, binOf, n) {
  const c = Array(n).fill(0);
  for (const v of values) c[binOf(v)]++;
  const total = values.length || 1;
  return c.map(x => x / total);
}

export function psi(expected, actual, eps = 1e-4) {
  let sum = 0;
  for (let i = 0; i < expected.length; i++) {
    const e = Math.max(eps, Number(expected[i]) || 0);
    const a = Math.max(eps, Number(actual[i]) || 0);
    if (e === a) continue;
    sum += (a - e) * Math.log(a / e);
  }
  return Math.round(sum * 1e4) / 1e4;
}

export const levelOf = (p) => (p >= DRIFT_LEVELS.alert ? 'alert' : p >= DRIFT_LEVELS.warn ? 'warn' : 'ok');

export function driftReport({ reference, featureIds, vectors, scores }) {
  const samples = Math.min(vectors.length, scores.length);
  if (samples < DRIFT_MIN_SAMPLES) return { samples, status: 'insufficient', features: [], score: null };
  const features = featureIds.map((id, j) => {
    const p = psi(reference.features[id].expected, shares(vectors.map(v => v[j]), featureBin, FEATURE_BINS.length));
    return { id, psi: p, level: levelOf(p) };
  });
  const sp = psi(reference.score.expected, shares(scores, scoreBin, 10));
  return { samples, status: 'ok', features, score: { psi: sp, level: levelOf(sp) } };
}
```

`backend/services/ato/model/model-meta.js`:

```js
// backend/services/ato/model/model-meta.js
/** ato-risk-v1 metadata written by the trainer (plan ATO-4 rulings 2, 5, 12): feature order, missing value, tensor names,
 *  bands and drift reference. Validated against THIS features.json at load: a model trained on another feature version
 *  is refused (the scorer then stays off; the deterministic path is unchanged). */
import { readFileSync } from 'fs';
import { FEATURES_VERSION } from '../../../agents/core/account-security/features.js';
import { MODEL_FEATURE_IDS, MODEL_MISSING } from '../../../agents/core/account-security/model-vector.js';
import { FEATURE_BINS } from '../../../agents/core/account-security/drift.js';
import { deepFreeze } from '../constants.js';

export const MODEL_META_URL = new URL('../../../ml-training/model-repository/ato-risk-v1/meta.json', import.meta.url);
export const MODEL_CARD_URL = new URL('../../../ml-training/model-repository/ato-risk-v1/model_card.json', import.meta.url);
const bad = (why) => Object.assign(new Error(`invalid model meta: ${why}`), { code: `model_meta_invalid:${why}` });
const isShares = (a, n) => Array.isArray(a) && a.length === n && a.every(x => typeof x === 'number' && x >= 0) && Math.abs(a.reduce((s, x) => s + x, 0) - 1) < 1e-6;

export function validateModelMeta(m) {
  if (!m || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(String(m.modelName)) || typeof m.version !== 'string') throw bad('name');
  if (m.featuresVersion !== FEATURES_VERSION) throw bad('features_version');
  if (JSON.stringify(m.featureIds) !== JSON.stringify(MODEL_FEATURE_IDS)) throw bad('feature_ids');
  if (m.missing !== MODEL_MISSING) throw bad('missing');
  if (m.input?.name !== 'features' || m.input?.datatype !== 'FP32' || m.input?.dims?.[1] !== MODEL_FEATURE_IDS.length) throw bad('input');
  if (typeof m.output?.name !== 'string' || ![0, 1].includes(m.output?.positiveIndex)) throw bad('output');
  const b = m.bands;
  if (!b || !Number.isInteger(b.greyFrom) || !Number.isInteger(b.highFrom) || b.greyFrom < 1 || b.highFrom > 101 || b.greyFrom > b.highFrom) throw bad('bands');
  if (!m.reference?.features || MODEL_FEATURE_IDS.some(id => !isShares(m.reference.features[id]?.expected, FEATURE_BINS.length)) || !isShares(m.reference?.score?.expected, 10)) throw bad('reference');
  if (!/^[0-9a-f]{64}$/.test(String(m.sha256))) throw bad('sha256');
  return m;
}

export function loadModelMeta(url = MODEL_META_URL) {
  let parsed;
  try { parsed = JSON.parse(readFileSync(url, 'utf8')); } catch (err) { throw Object.assign(new Error('model meta is not readable JSON', { cause: err }), { code: 'model_meta_parse' }); }
  return deepFreeze(validateModelMeta(parsed));
}
```

`backend/services/ato/model/model-scorer.js`:

```js
// backend/services/ato/model/model-scorer.js
/**
 * ato-risk-v1 scoring for one event (plan ATO-4 rulings 10, 12, 17). Never throws: any failure is status 'unavailable'
 * with a code, and the deterministic path decides (fail-open). Backends: Triton (live, through the core inference client)
 * or a lookup of precomputed probabilities by event id (the offline benchmark: ONNX scored in process). Keeps the last
 * `windowSize` vectors and scores in memory for PSI drift (no ids; a restart resets the window).
 */
import { toModelVector } from '../../../agents/core/account-security/model-vector.js';
import { driftReport } from '../../../agents/core/account-security/drift.js';
import { percentiles } from '../../../agents/core/account-security/stats.js';
import { errorCode } from '../constants.js';

export const MODEL_STATUSES = Object.freeze(['ok', 'unavailable', 'skipped']);
export const scoreFromProbability = (p) => Math.min(100, Math.max(0, Math.floor(p * 100 + 0.5)));
export const modelBandFor = (score, bands) => (score >= bands.highFrom ? 'high' : score >= bands.greyFrom ? 'grey' : 'low');

export function tritonBackend(client) {
  return { kind: 'triton', predict: (vectors) => client.infer(vectors), ready: () => client.ready(), status: () => client.status() };
}
export function lookupBackend(probByEventId) {
  return { kind: 'lookup', predict: async (_vectors, { eventIds = [] } = {}) => {
    const probs = eventIds.map(id => probByEventId.get(id));
    return probs.every(p => typeof p === 'number' && Number.isFinite(p)) ? { ok: true, probs } : { ok: false, reason: 'not_scored' };
  } };
}

const TIMEOUT = Symbol('timeout');

export class ModelScorer {
  constructor({ meta, backend, timeoutMs = 25, windowSize = 5000, now = () => performance.now() }) {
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

  async score({ signal, eventId = null }) {
    const t0 = this.now();
    const ms = () => Math.round((this.now() - t0) * 100) / 100;
    const vector = toModelVector(signal, this.meta.featureIds);
    let timer;
    try {
      const late = new Promise((resolve) => { timer = setTimeout(() => resolve(TIMEOUT), this.timeoutMs + 5); timer.unref?.(); });
      const r = await Promise.race([Promise.resolve().then(() => this.backend.predict([vector], { eventIds: [eventId] })), late]);
      if (r === TIMEOUT) return this._unavailable('timeout', ms());
      if (!r?.ok) return this._unavailable(typeof r?.reason === 'string' ? r.reason : 'bad_output', ms());
      const p = r.probs?.[0];
      if (typeof p !== 'number' || !Number.isFinite(p)) return this._unavailable('bad_output', ms());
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
      return this._unavailable(errorCode(err) === 'Error' ? 'error' : errorCode(err).toLowerCase().replace(/[^a-z0-9_]/g, '_').slice(0, 40), ms());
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
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npx vitest run backend/agents/core/account-security backend/services/ato/__tests__/model-scorer.test.js`
Expected: PASS (the import-boundary test stays green: no "seller", no `services/` import from core).

- [ ] **Step 5: Commit**

```bash
git add backend/agents/core/account-security/inference-client.js backend/agents/core/account-security/drift.js backend/agents/core/account-security/__tests__/inference-client.test.js backend/agents/core/account-security/__tests__/drift.test.js backend/services/ato/model/model-meta.js backend/services/ato/model/model-scorer.js backend/services/ato/__tests__/model-scorer.test.js
git commit -m "feat(ato): Triton inference client (strict timeout, breaker, fail-open codes), PSI drift, model meta and scorer

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---
### Task 6: Model wiring — `TS-ATO-MODEL` (shadow), the ingestion model step, raise-only blend above shadow, records, boot, `/status.model` and `/model/drift`

**Files:**
- Create: `backend/services/ato/model/blend.js`, `backend/services/ato/__tests__/model-wiring.test.js`
- Modify: `backend/services/ato/policies/ato-pack.js:14,19-40`, `backend/services/ato/executor.js:73-86,121-129` (`modeOf`, record `model`), `backend/services/ato/prevention.js:154-172`, `backend/services/ato/ingestion.js:48-69,109-141,308-316` (`setModel`, model step, stats), `backend/services/ato/boot.js:65-97,232-302` (`attachModel`), `backend/services/ato/api.js:116-137,264-278` (`MODEL_STATUS_KEYS`, `/status.model`, `GET /model/drift`), `src/components/ato/atoFormat.js:26-33` (`POLICY_LABELS`), `backend/services/ato/__tests__/ato-pack.test.js`, `backend/services/ato/__tests__/ui-ato-format.test.js:35`, `backend/services/ato/__tests__/label-wall.test.js:14-23`, `.env.example` (ATO block)

**Interfaces:**
- Consumes: `ModelScorer`, `tritonBackend`, `loadModelMeta` (Task 5); `createInferenceClient` (Task 5); `ActionExecutor._mode` (`executor.js:73-83`); `BAND_RANK`.
- Produces:
  - `ATO_POLICY_IDS.MODEL = 'TS-ATO-MODEL'`; `ATO_POLICIES` has 5 entries (MODEL last, `action: 'MODEL_BLEND'`, `automaticAtBlock: false`, shadow, packVersion 1).
  - `applyModel({ band, reasons }, model, { mode }) -> { band, reasons, model: { version, value, band, status, mode, wouldRaise } | null }`; `BLENDING_MODES = Set(['flag','escalate','block'])`.
  - `ActionExecutor.modeOf(policyId) -> { mode, version, fallback }`; action records gain `model` (the object above or null).
  - `AtoIngestion.setModel(scorer)`; stored `auth_events` rows gain `model: { version, value, band, status, reason, ms }` for scored events while a model is attached; `status()` gains `modelScored`, `modelUnavailable`.
  - Decisions gain `model`; `onDecision(event, { band, watched })` receives the final band.
  - Boot runtime gains `model` and `modelStatus: { enabled, reason }`; `attachModel` options `{ env, loadModel = () => import('./model/model-scorer.js'), loadMeta = () => import('./model/model-meta.js'), createModelBackend = null }`.
  - `MODEL_STATUS_KEYS`; `GET /api/ato/security/model/drift` (admin read) → `{ success, data: drift() }`, 503 `model_off` when no scorer.

- [ ] **Step 1: Write the failing tests** — `backend/services/ato/__tests__/model-wiring.test.js`:

```js
// Plan ATO-4 rulings 1, 10, 11, 12: TS-ATO-MODEL starts in shadow; the model score is recorded beside the deterministic score
// and changes no decision while shadow (identical rules, bands and action ids); above shadow it raises only; kill switch ->
// shadow; Triton failures fail open; the ingestion stores the model as a sibling of score; boot and the routes are isolated.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from 'express';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';
import { PolicyRegistry } from '../../../agents/core/safety/policy-registry.js';
import { IdentityStore } from '../identity-store.js';
import { IpReputationStore } from '../../../agents/core/account-security/ip-reputation.js';
import { ATO_PACK, ATO_POLICY_IDS } from '../policies/ato-pack.js';
import { createAtoPrevention } from '../prevention.js';
import { createAtoIngestion } from '../ingestion.js';
import { applyModel } from '../model/blend.js';
import { loadModelMeta } from '../model/model-meta.js';
import { ModelScorer } from '../model/model-scorer.js';
import { startAtoServices } from '../boot.js';
import { setAtoRuntime } from '../runtime.js';
import { createAtoSecurityRouter } from '../api.js';
import { requireSafetyAdminRead } from '../../trust-safety/api/admin-auth.js';

const meta = loadModelMeta();
const bands = { greyFrom: 31, highFrom: 80 };
const at = '2026-12-12T10:00:00.000Z';
const controlsOff = { isKillSwitchOn: () => false };
const controlsOn = { isKillSwitchOn: () => true };

async function registry(modelMode) {
  const saved = new Map();
  const reg = new PolicyRegistry({ store: { loadAll: async () => [...saved.values()], load: async (id) => saved.get(id) ?? null, save: async (p) => { saved.set(p.policyId, structuredClone(p)); } }, audit: null });
  await reg.init();
  for (const def of ATO_PACK.policies) await reg.register({ ...def, mode: def.policyId === ATO_POLICY_IDS.MODEL ? modelMode : 'shadow' });
  return reg;
}
const event = (model, over = {}) => ({ eventId: 'AEV-M1', type: 'PAYOUT_REQUESTED', sellerId: 'SLR-M1', sessionId: 'SES-M1', ts: at, amount: 500, runId: 'R1', simulated: true,
  score: { value: 35, band: 'grey', bands, factors: [], critical: [], weightsVersion: 'w' }, ...(model === undefined ? {} : { model }), ...over });
const highModel = { version: 'ato-risk-v1', value: 97, band: 'high', status: 'ok', reason: null, ms: 1 };

async function decide(ev, { modelMode = 'shadow', controls = controlsOff } = {}) {
  const db = fakeQueryDb();
  const reg = await registry(modelMode);
  const p = createAtoPrevention({ getDb: () => db, getRegistry: () => reg, getControls: () => controls, log: () => {} });
  await p.handle(ev, { raw: null, watchUntil: null });
  await p.stop({ timeoutMs: 1000 });
  return [...(db.tables.get('ato_actions')?.values() || [])].map(r => r.data).sort((a, b) => a.actionId.localeCompare(b.actionId));
}

describe('TS-ATO-MODEL in the pack', () => {
  it('is the fifth ATO policy, shadow, not automatic, scoring layer', () => {
    expect(ATO_POLICY_IDS.MODEL).toBe('TS-ATO-MODEL');
    const p = ATO_PACK.policies.at(-1);
    expect(p).toMatchObject({ policyId: 'TS-ATO-MODEL', mode: 'shadow', action: 'MODEL_BLEND', automaticAtBlock: false, packVersion: 1 });
  });
});

describe('applyModel', () => {
  it('shadow / draft / retired never change the band; flag, escalate and block raise only', () => {
    for (const mode of ['shadow', 'draft', 'retired']) expect(applyModel({ band: 'grey', reasons: [] }, highModel, { mode })).toMatchObject({ band: 'grey', reasons: ['model_would_raise'], model: { wouldRaise: true, mode } });
    for (const mode of ['flag', 'escalate', 'block']) expect(applyModel({ band: 'grey', reasons: [] }, highModel, { mode })).toMatchObject({ band: 'high', reasons: ['model_raise'] });
    expect(applyModel({ band: 'high', reasons: [] }, { ...highModel, band: 'low', value: 2 }, { mode: 'block' })).toMatchObject({ band: 'high', reasons: [], model: { wouldRaise: false } });
    expect(applyModel({ band: 'grey', reasons: [] }, { ...highModel, status: 'unavailable', band: null, value: null }, { mode: 'block' })).toMatchObject({ band: 'grey', reasons: [] });
    expect(applyModel({ band: 'low', reasons: [] }, null, { mode: 'block' })).toEqual({ band: 'low', reasons: [], model: null });
  });
});

describe('prevention with a model score', () => {
  it('shadow: the same rules fire with the same ids and bands as without a model; records carry the model', async () => {
    const without = await decide(event(undefined));
    const withModel = await decide(event(highModel));
    expect(withModel.map(a => [a.actionId, a.policyId, a.effectiveBand])).toEqual(without.map(a => [a.actionId, a.policyId, a.effectiveBand]));
    expect(without.length).toBeGreaterThan(0);
    for (const a of withModel) {
      expect(a.model).toMatchObject({ version: 'ato-risk-v1', value: 97, band: 'high', status: 'ok', mode: 'shadow', wouldRaise: true });
      expect(a.reasonCodes).toContain('model_would_raise');
      expect(a.outcome).toBe('would_have');
    }
    for (const a of without) expect(a.model).toBeNull();
  });
  it('block (a user promotion): the payout event is raised to high; the kill switch forces shadow again', async () => {
    const raised = await decide(event(highModel), { modelMode: 'block' });
    expect(raised.every(a => a.effectiveBand === 'high')).toBe(true);
    expect(raised.map(a => a.policyId)).toContain(ATO_POLICY_IDS.REVOKE_SESSION);   // REVOKE needs high (ato-actions-v1)
    expect(raised[0].reasonCodes).toContain('model_raise');
    const killed = await decide(event(highModel), { modelMode: 'block', controls: controlsOn });
    expect(killed.every(a => a.effectiveBand === 'grey')).toBe(true);
    expect(killed[0].model.mode).toBe('shadow');
  });
});

describe('ingestion model step', () => {
  let db;
  const identity = { sellerId: 'SLR-T1', country: 'NL', email: 'slr-t1@example.test', phone: '+1-555-0101', mfa: { enabled: false, method: null, enrolledAt: null }, bank: { token: 'btok_initial_0001', last4: '1111' }, passwordChangedAt: '2026-10-01T00:00:00.000Z', state: 'ACTIVE', lockReason: null, watchUntil: null, runId: 'R1', simulated: true, createdAt: '2026-11-26T00:00:00.000Z' };
  const raw = (n) => ({ schemaVersion: 1, eventId: `AEV-T-${n}`, type: 'LOGIN_SUCCESS', sellerId: 'SLR-T1', sessionId: 'SES-T-1', deviceFingerprint: 'fp:x', ip: '198.19.0.7', geo: { city: 'Amsterdam', country: 'NL' }, outcome: 'success', ts: '2026-12-10T10:00:00.000Z', simulated: true, runId: 'R1' });
  beforeEach(async () => {
    db = fakeQueryDb({ appendOnly: [{ table: 'account_change_journal', allowDelete: (d) => d.simulated === true }] });
    await new IdentityStore({ getDb: () => db }).provision({ ...identity });
    await new IpReputationStore({ getDb: () => db }).save({ ip: '198.19.0.7', asn: 'AS64503', networkType: 'hosting', abuseScore: 70, source: 'simulated', runIds: ['R1'], runId: 'R1', simulated: true });
  });
  const ingest = async (backend, timeoutMs = 25, n = 1) => {
    const ing = createAtoIngestion({ getDb: () => db, log: () => {}, getThresholds: () => ({ AUTO_APPROVE_MAX_RISK: 30, AUTO_REJECT_MIN_RISK: 80 }) });
    ing.setModel(new ModelScorer({ meta, backend, timeoutMs }));
    const r = await ing.ingest(raw(n));
    return { r, ev: db.tables.get('auth_events').get(`AEV-T-${n}`).data, ing };
  };
  it('stores the model beside the deterministic score; the score keeps its keys', async () => {
    const { r, ev, ing } = await ingest({ kind: 'lookup', predict: async () => ({ ok: true, probs: [0.42] }) });
    expect(r.status).toBe('ingested');
    expect(ev.model).toMatchObject({ version: 'ato-risk-v1', value: 42, status: 'ok', reason: null });
    expect(Object.keys(ev.score).sort()).toEqual(['band', 'bands', 'computedMs', 'critical', 'factors', 'featuresVersion', 'value', 'weightsVersion']);
    expect(ing.status()).toMatchObject({ modelScored: 1, modelUnavailable: 0 });
  });
  it('fails open: a hung or failing backend never fails or stalls the ingest', async () => {
    const t0 = Date.now();
    const { r, ev } = await ingest({ kind: 'triton', predict: () => new Promise(() => {}) }, 20);
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(r.status).toBe('ingested');
    expect(ev.model).toMatchObject({ status: 'unavailable', reason: 'timeout', value: null });
    const failing = await ingest({ kind: 'triton', predict: async () => ({ ok: false, reason: 'breaker_open' }) }, 25, 3);
    expect(failing.ev.model).toMatchObject({ status: 'unavailable', reason: 'breaker_open' });
  });
  it('without a model nothing changes (no model field)', async () => {
    const ing = createAtoIngestion({ getDb: () => db, log: () => {} });
    await ing.ingest(raw(2));
    expect(db.tables.get('auth_events').get('AEV-T-2').data.model).toBeUndefined();
  });
});

describe('boot attachModel (failure-isolated, code-only reasons)', () => {
  beforeEach(() => setAtoRuntime(null));
  const okDb = () => ({ count: vi.fn(async () => 0) });
  const fakeIngestion = () => ({ start: vi.fn(async () => {}), stop: vi.fn(), status: () => ({}), setModel: vi.fn() });
  const base = (over = {}) => ({ env: { ATO_NOTIFICATIONS: 'false', ATO_RECOVERY: 'false', ATO_PREVENTION: 'false' }, getDb: okDb, getStreaming: vi.fn(async () => ({})), getStreamingBackendType: () => 'kafka', createIngestion: vi.fn(() => fakeIngestion()), log: vi.fn(), ...over });
  it('on with an injected backend: the scorer is handed to ingestion', async () => {
    const backend = { kind: 'triton', predict: async () => ({ ok: true, probs: [0.1] }), ready: async () => true, status: () => ({ state: 'CLOSED' }) };
    const rt = await startAtoServices(base({ createModelBackend: () => backend }));
    expect(rt.modelStatus).toEqual({ enabled: true, reason: null });
    expect(rt.ingestion.setModel).toHaveBeenCalledWith(rt.model);
  });
  it('off: disabled by env, no TRITON_URL, invalid meta, no ingestion; ingestion stays on', async () => {
    expect((await startAtoServices(base({ env: { ...base().env, ATO_MODEL: 'false' } }))).modelStatus).toEqual({ enabled: false, reason: 'disabled_by_env' });
    setAtoRuntime(null);
    expect((await startAtoServices(base())).modelStatus).toEqual({ enabled: false, reason: 'triton_url_missing' });
    setAtoRuntime(null);
    const rt = await startAtoServices(base({ env: { ...base().env, TRITON_URL: 'http://localhost:8010' }, loadMeta: async () => ({ loadModelMeta: () => { throw Object.assign(new Error('x'), { code: 'model_meta_invalid:feature_ids' }); } }) }));
    expect(rt.modelStatus).toEqual({ enabled: false, reason: 'meta_invalid:model_meta_invalid:feature_ids' });
    expect(rt.ingestionStatus.enabled).toBe(true);
    setAtoRuntime(null);
    expect((await startAtoServices(base({ env: { ...base().env, ATO_INGESTION: 'false' } }))).modelStatus).toEqual({ enabled: false, reason: 'ingestion_off' });
  });
});

describe('routes', () => {
  const TOKEN = 'test-admin-token-0123456789';
  const scorer = new ModelScorer({ meta, backend: { kind: 'lookup', predict: async () => ({ ok: true, probs: [0.5] }) } });
  const app = () => {
    const a = express();
    a.use(createAtoSecurityRouter({ getDb: () => fakeQueryDb(), getRuntime: () => ({ ingestionStatus: { enabled: true, reason: null }, modelStatus: { enabled: true, reason: null }, model: scorer }), adminRead: requireSafetyAdminRead({ getToken: () => TOKEN }) }));
    return a;
  };
  const get = async (path, headers = {}) => {
    const server = app().listen(0);
    try { const res = await fetch(`http://127.0.0.1:${server.address().port}${path}`, { headers }); return { status: res.status, body: await res.json() }; } finally { server.close(); }
  };
  it('/status.model is whitelisted (an extra field is dropped)', async () => {
    scorer.status = ((orig) => () => ({ ...orig.call(scorer), secretPath: '/models/x' }))(ModelScorer.prototype.status);
    const r = await get('/status');
    expect(r.body.data.model).toMatchObject({ enabled: true, version: 'ato-risk-v1', backend: 'lookup' });
    expect(r.body.data.model.secretPath).toBeUndefined();
  });
  it('/model/drift needs the admin read token', async () => {
    expect((await get('/model/drift')).status).toBe(401);
    const ok = await get('/model/drift', { 'x-safety-admin-token': TOKEN });
    expect(ok.status).toBe(200);
    expect(ok.body.data).toMatchObject({ modelVersion: 'ato-risk-v1', status: 'insufficient' });
  });
});
```

Update `ato-pack.test.js`:
- ids `['TS-ATO-STEP-UP', 'TS-ATO-REVOKE-SESSION', 'TS-ATO-PAYOUT-HOLD', 'TS-ATO-LOCK', 'TS-ATO-MODEL']`; actions `[…, ['MODEL_BLEND', false]]`;
- merge: `MARKETPLACE_PACK.policies.length + 5`; title "25 + 5";
- register: 5 rows, 5 `policy.registered` audits, `toHaveBeenCalledTimes(5)`;
- add: an existing registry with the four ATO rows already present (one promoted) gains exactly one new row `TS-ATO-MODEL` in shadow, and the four stay byte-identical.

Update `ui-ato-format.test.js:35` to the five ids. Add to `label-wall.test.js` `DETECTION_ENTRIES`: `'services/ato/model/model-meta.js', 'services/ato/model/model-scorer.js', 'services/ato/model/blend.js', 'agents/core/account-security/model-vector.js', 'agents/core/account-security/inference-client.js', 'agents/core/account-security/drift.js'`.

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npx vitest run backend/services/ato/__tests__/model-wiring.test.js backend/services/ato/__tests__/ato-pack.test.js`
Expected: FAIL (`blend.js` not found; `ATO_POLICY_IDS.MODEL` undefined; `setModel` not a function).

- [ ] **Step 3: Implement**

`ato-pack.js`: `ATO_POLICY_IDS` gains `MODEL: 'TS-ATO-MODEL'`; append to `ATO_POLICIES` (header comment: "ATO-4: TS-ATO-MODEL, a scoring-layer policy: its mode decides whether the ato-risk-v1 score blends into the effective band (raise-only above shadow); shadow records the score only"):

```js
  {
    ...base, policyId: ATO_POLICY_IDS.MODEL, name: 'ATO model score blend (ato-risk-v1)', action: 'MODEL_BLEND', automaticAtBlock: false, scope: scope(),
    description: 'Blend the trained ato-risk-v1 score into the effective ATO band, raise-only. In shadow the model score is recorded beside the deterministic score and never changes a decision.',
    constitution: 'Scoring-layer policy (not a content policy and not an action). In shadow, draft or retired the model score is recorded on the event and on action records only. At flag, escalate or block the effective band becomes the higher of the deterministic effective band and the model band; the model can never lower a band. Triton unavailable or a missing model: the deterministic score decides (fail-open).'
  }
```

`backend/services/ato/model/blend.js`:

```js
// backend/services/ato/model/blend.js
/** TS-ATO-MODEL blend (spec §6-§7; plan ATO-4 ruling 11). Raise-only like the agent verdict (decide.js): the model can never
 *  lower a band. Shadow (and draft / retired, and every forced-shadow fallback of the executor) records only. */
import { BAND_RANK } from '../../../agents/core/account-security/bands.js';

export const BLENDING_MODES = new Set(['flag', 'escalate', 'block']);

export function applyModel({ band, reasons }, model, { mode = 'shadow' } = {}) {
  if (!model) return { band, reasons, model: null };
  const rec = { version: model.version ?? null, value: model.value ?? null, band: model.band ?? null, status: model.status ?? null, mode };
  const usable = model.status === 'ok' && Object.hasOwn(BAND_RANK, model.band);
  if (!usable || BAND_RANK[model.band] <= BAND_RANK[band]) return { band, reasons, model: { ...rec, wouldRaise: false } };
  if (BLENDING_MODES.has(mode)) return { band: model.band, reasons: [...reasons, 'model_raise'], model: { ...rec, wouldRaise: true } };
  return { band, reasons: [...reasons, 'model_would_raise'], model: { ...rec, wouldRaise: true } };
}
```

`executor.js`: add after `killSwitchOn()`:

```js
  /** ATO-4: the resolved mode of any ATO policy (the same forced-shadow fallbacks as an action), for the model blend. */
  modeOf(policyId) { return this._mode(policyId); }
```

and in the record, after `watchVersion`: `model: d.model ?? null,`.

`prevention.js` `_decide` — replace the first line of the try and the decision object:

```js
      const watchedEff = applyWatch(effectiveBandOf({ ...base, review }), { watched, type: event.type, score: event.score.value, bands: event.score.bands, config: this.watchConfig });
      // ATO-4 ruling 11: TS-ATO-MODEL raises only above shadow; its mode comes through the executor (kill switch -> shadow)
      const modelMode = this.executor.modeOf?.(ATO_POLICY_IDS.MODEL)?.mode ?? 'shadow';
      const eff = { ...applyModel(watchedEff, event.model ?? null, { mode: modelMode }), watchVersion: watchedEff.watchVersion };
```

and add `model: eff.model` to the `decision` object. Import `applyModel` from `./model/blend.js` and `ATO_POLICY_IDS` from `./policies/ato-pack.js`. (`eff.band` and `eff.reasons` are used unchanged below; `onDecision` already receives `eff.band`.)

`ingestion.js`:
- constructor: `this.model = null;`; stats gain `modelScored: 0, modelUnavailable: 0`.
- `setModel(scorer) { this.model = scorer; }` (comment: "Plan ATO-4 ruling 10: the model step (shadow-scored beside the deterministic score; fail-open).").
- in `_ingestOnce`, right after the scoring block: `const modelRun = this.model && e.score ? this._scoreModel(e.eventId, signal) : null;` and after `_applyState`: `if (modelRun) e.model = await modelRun;` (before `stored` is built).
- add:

```js
  /** Never rejects: the scorer itself fails open; anything else is recorded as unavailable with a code. */
  async _scoreModel(eventId, signal) {
    let m;
    try { m = await this.model.score({ signal, eventId }); } catch (err) { m = { version: this.model.version ?? null, value: null, band: null, status: 'unavailable', reason: errorCode(err), ms: null }; }
    if (m.status === 'ok') this.stats.modelScored++; else this.stats.modelUnavailable++;
    return m;
  }
```

`boot.js`:
- runtime gains `model: null, modelStatus: { enabled: false, reason: 'not_started' }`; `start` destructures `loadModel = () => import('./model/model-scorer.js'), loadMeta = () => import('./model/model-meta.js'), createModelBackend = null` and calls `await attachModel(runtime, { env, loadModel, loadMeta, createModelBackend, log });` right after the ingestion log line (before notifications).
- add (header comment block gains an "ATO-4" paragraph describing the model attach):

```js
/** Plan ATO-4 ruling 10: the ato-risk-v1 model step needs ingestion, a valid meta.json for this features.json and
 *  TRITON_URL (or an injected backend). Any failure leaves it OFF with a code-only reason; ingestion and scoring continue.
 *  Triton not ready at boot is not a failure: each call fails open and the breaker protects ingestion. */
async function attachModel(runtime, { env, loadModel, loadMeta, createModelBackend, log }) {
  const off = (reason) => { runtime.model = null; runtime.modelStatus = { enabled: false, reason }; log(`[ato] model OFF: ${reason}`); };
  if (String(env.ATO_MODEL ?? 'true').toLowerCase() === 'false') return off('disabled_by_env');
  if (!runtime.ingestion || typeof runtime.ingestion.setModel !== 'function') return off('ingestion_off');
  if (!createModelBackend && !env.TRITON_URL) return off('triton_url_missing');
  let meta;
  try { meta = (await loadMeta()).loadModelMeta(); } catch (err) { return off(`meta_invalid:${errorCode(err)}`); }
  try {
    const mod = await loadModel();
    const timeoutMs = Math.min(200, Math.max(5, Number(env.ATO_MODEL_TIMEOUT_MS) || 25));
    let backend;
    if (createModelBackend) backend = createModelBackend({ meta, timeoutMs });
    else {
      const { createInferenceClient } = await import('../../agents/core/account-security/inference-client.js');
      backend = mod.tritonBackend(createInferenceClient({ baseUrl: env.TRITON_URL, model: meta.modelName, output: meta.output.name, positiveIndex: meta.output.positiveIndex, timeoutMs }));
    }
    const scorer = new mod.ModelScorer({ meta, backend, timeoutMs });
    runtime.ingestion.setModel(scorer);
    runtime.model = scorer;
    runtime.modelStatus = { enabled: true, reason: null };
    let ready = false;
    try { ready = await Promise.race([Promise.resolve(backend.ready?.()).then(Boolean), new Promise(r => { const t = setTimeout(() => r(false), 1500); t.unref?.(); })]); } catch { ready = false; }
    log(`[ato] model on (${meta.version} via ${backend.kind}; shadow unless TS-ATO-MODEL is promoted; ready: ${ready ? 'yes' : 'no, calls fail open'})`);
  } catch (err) {
    runtime.ingestion?.setModel?.(null);
    off(`start_failed:${errorCode(err)}`);
  }
}
```

`api.js`: `export const MODEL_STATUS_KEYS = Object.freeze({ ...COMMON_KEYS, version: 'code', backend: 'code', scored: 'count', unavailable: 'count', lastFailureCode: 'code', latencyMs: 'latency', windowSamples: 'count', breaker: 'code' });`; `INGESTION_STATUS_KEYS` gains `modelScored: 'count', modelUnavailable: 'count'`; `/status` adds `...(rt && 'modelStatus' in rt ? { model: componentStatus(rt.modelStatus, rt.model, MODEL_STATUS_KEYS) } : {})`; new route:

```js
  router.get('/model/drift', adminRead, (_req, res) => {
    const scorer = getRuntime?.()?.model ?? null;
    if (!scorer) return res.status(503).json({ success: false, error: 'model_off' });
    try { res.json({ success: true, data: scorer.drift() }); } catch (err) { res.status(500).json({ success: false, error: `ato_api_error:${safeCode(err)}` }); }
  });
```

`atoFormat.js` `POLICY_LABELS` gains `'TS-ATO-MODEL': 'Model blend (ato-risk-v1, scoring layer)'` and the comment says "the five ATO_PACK policies".

`.env.example` ATO block:

```
ATO_MODEL=true                  # ATO-4: ato-risk-v1 shadow scoring via Triton (TRITON_URL); false disables. Fail-open.
ATO_MODEL_TIMEOUT_MS=25         # strict per-call timeout (5-200)
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npx vitest run backend/services/ato backend/evaluation/ato backend/agents/core/account-security`
Expected: PASS. Existing prevention, executor, ingestion, boot and api suites stay green (records gain `model: null`; decisions gain `model: null`; any test pinning an exact record key set gets `model` added — list each in the report).

- [ ] **Step 5: Commit**

```bash
git add backend/services/ato/model/blend.js backend/services/ato/policies/ato-pack.js backend/services/ato/executor.js backend/services/ato/prevention.js backend/services/ato/ingestion.js backend/services/ato/boot.js backend/services/ato/api.js src/components/ato/atoFormat.js backend/services/ato/__tests__ .env.example
git commit -m "feat(ato): TS-ATO-MODEL (shadow) and the model step: shadow-scored beside the deterministic score, raise-only above shadow, fail-open, drift route

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---
### Task 7: Migration 025 (`ato_campaigns`), keyed infrastructure hashing (core), the campaign store and run cleanup

**Files:**
- Create: `backend/shared/common/migrations/025-ato-campaigns.js`, `backend/shared/common/migrations/025-ato-campaigns.pg.sql`, `backend/agents/core/account-security/infra-hash.js`, `backend/services/ato/campaigns/store.js`, `backend/services/ato/__tests__/migration-025.test.js`, `backend/agents/core/account-security/__tests__/infra-hash.test.js`
- Modify: `backend/shared/common/migrations/index.js:29,55`, `backend/shared/common/init-postgres.sql` (025 block after the 024 block), `backend/shared/common/database.js:249` (`ato_campaigns: 'campaign_id'`), `backend/services/ato/tables.js` (`CAMPAIGN_TABLES`, `NAMES`), `backend/services/ato/constants.js` (campaign constants), `backend/services/ato/simulator/cleanup.js:16-39` (`ato_campaigns`), `backend/services/ato/__tests__/simulator-runner.test.js:72-75,102` (exact key sets)

**Interfaces:**
- Produces:
  - core `infra-hash.js`: `INFRA_KINDS = ['ip','asn','device','bank','account']`, `INFRA_KEY_RE = /^(ip|asn|device|bank|account):[0-9a-f]{24}$/`, `createInfraHasher(secret) -> { key(kind, value) -> string | null }` (throws `infra_secret_short` below 32 bytes; null for empty values; throws `infra_kind_unknown`).
  - `constants.js`: `CAMPAIGN_ID_PREFIX = 'ACX-'`, `CAMPAIGN_ID_RE = /^ACX-[0-9A-F]{12}$/`, `CAMPAIGN_STATUSES = ['ACTIVE','CLOSED']`.
  - `tables.js`: `CAMPAIGN_TABLES = { ato_campaigns: 'campaign_id' }` (included in `isMissingAtoTable`).
  - `CampaignStore({ getDb })`: `upsert(c)`, `get(id)`, `listSince({ sinceIso, status = null, limit = 500 }) -> { campaigns, truncated }`, `listActiveSince(sinceIso)` (exhaustive), `listByRun(runId)`. Row: `{ campaignId, status, version, members: string[] (seller ids, <= 200), memberCount, infrastructure: [{ kind, key, net }] (<= 200), links: [{ member, key }] (<= 500), seedKinds, firstSeenAt, lastSeenAt, detectedAt, updatedAt, unresolvedMembers, runId, simulated }`.
  - `RUN_TABLES` includes `['ato_campaigns', 'campaign_id', 'campaignId']` (optional table: missing 025 counts 0).

- [ ] **Step 1: Write the failing tests**

`backend/agents/core/account-security/__tests__/infra-hash.test.js`:

```js
// Plan ATO-4 ruling 13: infrastructure values are keyed HMACs (never plain hashes: IPs and short tokens are enumerable).
import { describe, it, expect } from 'vitest';
import { createHash } from 'crypto';
import { createInfraHasher, INFRA_KINDS, INFRA_KEY_RE } from '../infra-hash.js';

const SECRET = 'k'.repeat(32);
describe('createInfraHasher', () => {
  it('kind-prefixed 24-hex keys; deterministic per secret; differs across kinds and secrets', () => {
    const h = createInfraHasher(SECRET);
    const k = h.key('ip', '203.0.113.9');
    expect(k).toMatch(INFRA_KEY_RE);
    expect(k.startsWith('ip:')).toBe(true);
    expect(h.key('ip', '203.0.113.9')).toBe(k);
    expect(h.key('device', '203.0.113.9')).not.toBe(k.replace('ip:', 'device:'));
    expect(createInfraHasher('z'.repeat(32)).key('ip', '203.0.113.9')).not.toBe(k);
    expect(k.slice(3)).not.toBe(createHash('sha256').update('ip:203.0.113.9').digest('hex').slice(0, 24));   // not a plain hash
    expect(INFRA_KINDS).toEqual(['ip', 'asn', 'device', 'bank', 'account']);
  });
  it('refuses short secrets and unknown kinds; empty values give null', () => {
    expect(() => createInfraHasher('short')).toThrow(/infra_secret_short/);
    expect(() => createInfraHasher(SECRET).key('email', 'x')).toThrow(/infra_kind_unknown/);
    expect(createInfraHasher(SECRET).key('bank', null)).toBeNull();
    expect(createInfraHasher(SECRET).key('bank', '')).toBeNull();
  });
});
```

`backend/services/ato/__tests__/migration-025.test.js`:

```js
// Migration 025 (plan ATO-4 rulings 14, 21): ato_campaigns, idempotent, mirrored in init-postgres.sql; the store validates
// every row (ids, kinds, keyed hashes only); cleanup removes a run's simulated campaigns and never real ones.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import migration, { TABLES } from '../../../shared/common/migrations/025-ato-campaigns.js';
import { CAMPAIGN_TABLES, isMissingAtoTable } from '../tables.js';
import { CampaignStore } from '../campaigns/store.js';
import { createInfraHasher } from '../../../agents/core/account-security/infra-hash.js';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';
import { cleanupRun, countRunRows, RUN_TABLES } from '../simulator/cleanup.js';

const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const PG = [
  "CREATE TABLE IF NOT EXISTS ato_campaigns (\n    campaign_id TEXT PRIMARY KEY,\n    data JSONB NOT NULL DEFAULT '{}',",
  "CREATE INDEX IF NOT EXISTS idx_ato_campaigns_status_last ON ato_campaigns ((data->>'status'), (data->>'lastSeenAt'));",
  "CREATE INDEX IF NOT EXISTS idx_ato_campaigns_last ON ato_campaigns ((data->>'lastSeenAt'));",
  "CREATE INDEX IF NOT EXISTS idx_ato_campaigns_run ON ato_campaigns ((data->>'runId'));"
];
const h = createInfraHasher('k'.repeat(32));
const row = (over = {}) => ({ campaignId: 'ACX-0123456789AB', status: 'ACTIVE', version: 'ato-campaign-v1', members: ['SLR-1', 'SLR-2'], memberCount: 2,
  infrastructure: [{ kind: 'bank', key: h.key('bank', 'btok_x'), net: null }], links: [{ member: 'SLR-1', key: h.key('bank', 'btok_x') }], seedKinds: ['bank'],
  firstSeenAt: '2026-12-12T10:00:00.000Z', lastSeenAt: '2026-12-12T10:30:00.000Z', detectedAt: '2026-12-12T10:35:00.000Z', updatedAt: '2026-12-12T10:35:00.000Z', unresolvedMembers: 0, runId: 'SIM-4-A', simulated: true, ...over });

describe('025-ato-campaigns migration', () => {
  it('SQLite twin creates and drops only ato_campaigns', () => {
    const sql = [];
    migration.up({ exec: (s) => sql.push(s) });
    expect(TABLES).toEqual({ ato_campaigns: 'campaign_id' });
    expect(CAMPAIGN_TABLES).toEqual(TABLES);
    const down = [];
    migration.down({ exec: (s) => down.push(s) });
    expect(down.join('\n')).toContain('DROP TABLE IF EXISTS ato_campaigns');
    expect(down.join('\n')).not.toMatch(/DROP TABLE IF EXISTS (auth_events|cases)/);
  });
  it('Postgres twin and init-postgres.sql carry the same DDL; idempotent; registered; id map', () => {
    for (const text of [read('../../../shared/common/migrations/025-ato-campaigns.pg.sql'), read('../../../shared/common/init-postgres.sql')]) for (const s of PG) expect(text).toContain(s);
    expect(read('../../../shared/common/migrations/025-ato-campaigns.pg.sql')).not.toMatch(/\bDROP\b|\bTRUNCATE\b|\bDELETE\b/);
    expect(read('../../../shared/common/migrations/index.js')).toMatch(/version: '025', name: 'ato-campaigns'/);
    expect(read('../../../shared/common/database.js')).toContain("ato_campaigns: 'campaign_id'");
    expect(isMissingAtoTable(new Error('relation "ato_campaigns" does not exist'))).toBe(true);
  });
});

describe('CampaignStore', () => {
  it('upserts and reads back; refuses raw values, bad ids, bad kinds and oversize lists', async () => {
    const db = fakeQueryDb();
    const s = new CampaignStore({ getDb: () => db });
    await s.upsert(row());
    await s.upsert(row({ status: 'CLOSED' }));   // upsert, one row
    expect((await s.get('ACX-0123456789AB')).status).toBe('CLOSED');
    await expect(s.upsert(row({ campaignId: 'CMP-1' }))).rejects.toMatchObject({ code: 'campaign_invalid' });
    await expect(s.upsert(row({ infrastructure: [{ kind: 'ip', key: '203.0.113.9', net: 'vpn' }] }))).rejects.toMatchObject({ code: 'campaign_invalid' });
    await expect(s.upsert(row({ infrastructure: [{ kind: 'email', key: h.key('ip', '1.1.1.1'), net: null }] }))).rejects.toMatchObject({ code: 'campaign_invalid' });
    await expect(s.upsert(row({ members: Array.from({ length: 201 }, (_, i) => `SLR-${i}`) }))).rejects.toMatchObject({ code: 'campaign_invalid' });
    await expect(s.upsert(row({ links: [{ member: 'SLR-1', key: 'btok_raw' }] }))).rejects.toMatchObject({ code: 'campaign_invalid' });
  });
  it('listSince bounds lastSeenAt in the WHERE clause; listActiveSince is exhaustive', async () => {
    const db = fakeQueryDb();
    const s = new CampaignStore({ getDb: () => db });
    await s.upsert(row({ campaignId: 'ACX-00000000000A', lastSeenAt: '2026-12-01T00:00:00.000Z' }));
    await s.upsert(row({ campaignId: 'ACX-00000000000B' }));
    const { campaigns } = await s.listSince({ sinceIso: '2026-12-10T00:00:00.000Z' });
    expect(campaigns.map(c => c.campaignId)).toEqual(['ACX-00000000000B']);
    expect(db.calls.find(c => c.op === 'query' && c.table === 'ato_campaigns').where).toContain("data->>'lastSeenAt' >= ?");
    expect((await s.listActiveSince('2026-11-01T00:00:00.000Z')).map(c => c.campaignId).sort()).toEqual(['ACX-00000000000A', 'ACX-00000000000B']);
  });
});

describe('cleanup', () => {
  it('RUN_TABLES lists ato_campaigns; a run\'s simulated campaigns are counted and deleted; untagged ones stay', async () => {
    expect(RUN_TABLES).toContainEqual(['ato_campaigns', 'campaign_id', 'campaignId']);
    const db = fakeQueryDb();
    const s = new CampaignStore({ getDb: () => db });
    await s.upsert(row());
    await s.upsert(row({ campaignId: 'ACX-FFFFFFFFFFFF', runId: null, simulated: false }));
    expect(await countRunRows({ getDb: () => db, runId: 'SIM-4-A' })).toMatchObject({ ato_campaigns: 1 });
    await cleanupRun({ getDb: () => db, runId: 'SIM-4-A' });
    expect(await s.get('ACX-0123456789AB')).toBeNull();
    expect(await s.get('ACX-FFFFFFFFFFFF')).not.toBeNull();
  });
  it('a missing ato_campaigns table (025 not applied) counts as 0', async () => {
    const inner = fakeQueryDb();
    const db = { ...inner, query: async (t, ...r) => { if (t === 'ato_campaigns') throw Object.assign(new Error('relation "ato_campaigns" does not exist'), { code: '42P01' }); return inner.query(t, ...r); } };
    expect(await countRunRows({ getDb: () => db, runId: 'SIM-4-B' })).toMatchObject({ ato_campaigns: 0 });
  });
});
```

Update `simulator-runner.test.js`: the sorted `RUN_TABLES` list (`:102`) gains `'ato_campaigns'`; the two exact objects (`:72-75`) gain `ato_campaigns: 0`.

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npx vitest run backend/agents/core/account-security/__tests__/infra-hash.test.js backend/services/ato/__tests__/migration-025.test.js`
Expected: FAIL (modules not found).

- [ ] **Step 3: Implement**

`backend/shared/common/migrations/025-ato-campaigns.pg.sql`:

```sql
-- 025 (Postgres): ATO campaigns (plan ATO-4 rulings 14, 21) — clusters of accounts sharing infrastructure, keyed hashes only. Idempotent (PG >= 14).
CREATE TABLE IF NOT EXISTS ato_campaigns (
    campaign_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_ato_campaigns_status_last ON ato_campaigns ((data->>'status'), (data->>'lastSeenAt'));
CREATE INDEX IF NOT EXISTS idx_ato_campaigns_last ON ato_campaigns ((data->>'lastSeenAt'));
CREATE INDEX IF NOT EXISTS idx_ato_campaigns_run ON ato_campaigns ((data->>'runId'));
```

Append the same block to `init-postgres.sql` after the 024 block, under the comment `-- ATO campaigns (migration 025): accounts sharing infrastructure (keyed hashes only)`.

`backend/shared/common/migrations/025-ato-campaigns.js` — same shape as `024-ato-recovery.js` (header comment with the docker exec apply line), `TABLES = { ato_campaigns: 'campaign_id' }`, SQLite indexes `idx_ato_campaigns_status_last (json_extract status, lastSeenAt)`, `idx_ato_campaigns_last`, `idx_ato_campaigns_run`, `up` / `down` as in 024. Register in `migrations/index.js`: `import atoCampaigns from './025-ato-campaigns.js';` and `{ version: '025', name: 'ato-campaigns', migration: atoCampaigns }`.

`backend/agents/core/account-security/infra-hash.js`:

```js
// backend/agents/core/account-security/infra-hash.js
/** Keyed infrastructure hashes (plan ATO-4 ruling 13): `<kind>:<first 24 hex of HMAC-SHA256(secret, "<kind>:<value>")>`.
 *  Plain hashes of IPv4 addresses or short tokens are reversible by enumeration; an HMAC under a secret kept outside the
 *  stores is not. Counters, the graph and stored campaigns hold only these keys. Domain-neutral; defined once (F5). */
import { createHmac } from 'crypto';

export const INFRA_KINDS = Object.freeze(['ip', 'asn', 'device', 'bank', 'account']);
export const INFRA_KEY_RE = /^(ip|asn|device|bank|account):[0-9a-f]{24}$/;

export function createInfraHasher(secret) {
  const s = Buffer.isBuffer(secret) ? secret : Buffer.from(String(secret ?? ''), 'utf8');
  if (s.length < 32) throw Object.assign(new Error('infra_secret_short: the infrastructure hash secret needs at least 32 bytes'), { code: 'infra_secret_short' });
  return {
    key(kind, value) {
      if (!INFRA_KINDS.includes(kind)) throw Object.assign(new Error(`infra_kind_unknown: ${String(kind).slice(0, 16)}`), { code: 'infra_kind_unknown' });
      if (value === null || value === undefined || value === '') return null;
      return `${kind}:${createHmac('sha256', s).update(`${kind}:${value}`).digest('hex').slice(0, 24)}`;
    }
  };
}
```

`constants.js` (append):

```js
// ATO-4 (plan rulings 14, 22; F5): campaign ids have their own prefix, never the simulator's CMP- vocabulary.
export const CAMPAIGN_ID_PREFIX = 'ACX-';
export const CAMPAIGN_ID_RE = /^ACX-[0-9A-F]{12}$/;
export const CAMPAIGN_STATUSES = Object.freeze(['ACTIVE', 'CLOSED']);
```

`tables.js`: `export const CAMPAIGN_TABLES = Object.freeze({ ato_campaigns: 'campaign_id' });` and include its keys in `NAMES`.

`backend/services/ato/campaigns/store.js`:

```js
// backend/services/ato/campaigns/store.js
/** ato_campaigns (migration 025; plan ATO-4 rulings 14, 21). Every row is validated: ACX- ids, known kinds, keyed hashes
 *  only (never a raw IP, token or fingerprint), bounded lists. Listings bound lastSeenAt in the WHERE clause; the active
 *  read is exhaustive. Members are seller ids (admin-only routes serve them). */
import { queryAllByRun, queryAllWhere, rowData, isIsoTs } from '../../../agents/core/account-security/fields.js';
import { INFRA_KINDS, INFRA_KEY_RE } from '../../../agents/core/account-security/infra-hash.js';
import { CAMPAIGN_ID_RE, CAMPAIGN_STATUSES, SELLER_ID_RE, RUN_ID_RE } from '../constants.js';

export const CAMPAIGN_TABLE = 'ato_campaigns';
const PK = 'campaign_id';
const bad = (why) => Object.assign(new Error(`invalid campaign: ${why}`), { code: 'campaign_invalid' });
const NETS = new Set([null, 'residential', 'mobile', 'hosting', 'vpn', 'tor']);
const byLastDesc = (a, b) => String(b.lastSeenAt).localeCompare(String(a.lastSeenAt)) || a.campaignId.localeCompare(b.campaignId);

export function validateCampaign(c) {
  if (!c || !CAMPAIGN_ID_RE.test(String(c.campaignId))) throw bad('id');
  if (!CAMPAIGN_STATUSES.includes(c.status)) throw bad('status');
  if (!Array.isArray(c.members) || c.members.length > 200 || c.members.some(m => !SELLER_ID_RE.test(String(m)))) throw bad('members');
  if (!Array.isArray(c.infrastructure) || c.infrastructure.length > 200 || c.infrastructure.some(i => !INFRA_KINDS.includes(i?.kind) || !INFRA_KEY_RE.test(String(i?.key)) || !String(i.key).startsWith(`${i.kind}:`) || !NETS.has(i.net ?? null))) throw bad('infrastructure');
  if (!Array.isArray(c.links) || c.links.length > 500 || c.links.some(l => !SELLER_ID_RE.test(String(l?.member)) || !INFRA_KEY_RE.test(String(l?.key)))) throw bad('links');
  for (const f of ['firstSeenAt', 'lastSeenAt', 'detectedAt', 'updatedAt']) if (!isIsoTs(c[f])) throw bad(f);
  if (c.runId !== null && c.runId !== undefined && !RUN_ID_RE.test(String(c.runId))) throw bad('runId');
  return c;
}

export class CampaignStore {
  constructor({ getDb }) { this.getDb = getDb; }

  async upsert(c) {
    const row = validateCampaign({ ...c, memberCount: c.members?.length ?? 0, simulated: c.simulated === true, runId: c.runId ?? null });
    await this.getDb().insert(CAMPAIGN_TABLE, PK, row.campaignId, row);   // insert upserts on an existing id (db_ops)
    return row;
  }

  async get(id) { return CAMPAIGN_ID_RE.test(String(id)) ? rowData(await this.getDb().getById(CAMPAIGN_TABLE, PK, id)) : null; }

  async listSince({ sinceIso, status = null, limit = 500 }) {
    const where = ["data->>'lastSeenAt' >= ?"];
    const params = [sinceIso];
    if (status) { where.unshift("data->>'status' = ?"); params.unshift(status); }
    const rows = (await this.getDb().query(CAMPAIGN_TABLE, where.join(' AND '), params, limit + 1)).map(rowData)
      .filter(c => c && c.lastSeenAt >= sinceIso && (!status || c.status === status));
    return { campaigns: rows.sort(byLastDesc).slice(0, limit), truncated: rows.length > limit };
  }

  async listActiveSince(sinceIso) {
    const rows = await queryAllWhere(this.getDb(), CAMPAIGN_TABLE, "data->>'status' = ? AND data->>'lastSeenAt' >= ?", ['ACTIVE', sinceIso], (c) => c.status === 'ACTIVE' && c.lastSeenAt >= sinceIso);
    return rows.sort(byLastDesc);
  }

  listByRun(runId) { return queryAllByRun(this.getDb(), CAMPAIGN_TABLE, runId); }
}
```

`cleanup.js`: import `CAMPAIGN_TABLES`; `PK` spreads it; `OPTIONAL` adds its keys; `RUN_TABLES` gains `['ato_campaigns', 'campaignId']` after `ato_payout_holds`; `COUNT_ORDER` gains `'ato_campaigns'` after `'ato_payout_holds'`. A campaign row tagged with the run but `simulated !== true` stops the cleanup like the shared tables (`shared_row_not_simulated`): add `'ato_campaigns'` to the guarded list (`SHARED` loop) by iterating `[...SHARED, 'ato_campaigns']`.

`database.js:249`: add `ato_campaigns: 'campaign_id'` after `seller_notifications`.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npx vitest run backend/agents/core/account-security backend/services/ato/__tests__/migration-025.test.js backend/services/ato/__tests__/migration-024.test.js backend/services/ato/__tests__/simulator-runner.test.js backend/services/ato/__tests__/constants-once.test.js`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add backend/shared/common/migrations/025-ato-campaigns.js backend/shared/common/migrations/025-ato-campaigns.pg.sql backend/shared/common/migrations/index.js backend/shared/common/init-postgres.sql backend/shared/common/database.js backend/agents/core/account-security/infra-hash.js backend/agents/core/account-security/__tests__/infra-hash.test.js backend/services/ato/campaigns/store.js backend/services/ato/tables.js backend/services/ato/constants.js backend/services/ato/simulator/cleanup.js backend/services/ato/__tests__/migration-025.test.js backend/services/ato/__tests__/simulator-runner.test.js
git commit -m "feat(ato): migration 025 ato_campaigns, keyed infrastructure hashes, validated campaign store, run cleanup

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---
### Task 8: Real-time infrastructure counters (core, on an injected store), the Redis and memory stores, the campaign config and secret, and the ingestion hook

**Files:**
- Create: `backend/agents/core/account-security/infra-counters.js`, `backend/agents/core/account-security/__tests__/infra-counters.test.js`, `backend/services/ato/config/ato-campaign-v1.json`, `backend/services/ato/campaigns/config.js`, `backend/services/ato/campaigns/hash-key.js`, `backend/services/ato/campaigns/redis-counter-store.js`, `backend/evaluation/shared/memory-counter-store.js`, `backend/services/ato/__tests__/campaign-counters.test.js`
- Modify: `backend/services/ato/ingestion.js` (`setCampaigns`, `deviceKey` / `bankKey`, the observe step, stats), `backend/evaluation/shared/__tests__/memory-query-db-guard.test.js` (self-test for the new double), `backend/services/ato/__tests__/label-wall.test.js` (entries)

**Interfaces:**
- Consumes: `createInfraHasher`, `INFRA_KEY_RE` (Task 7); `getRedisClient`, `isRedisAvailable` (`shared/common/redis-client.js:17,76`); `BAND_RANK`, `AUTH_EVENT_TYPES`; `deepFreeze`, `errorCode`.
- Produces:
  - `ato-campaign-v1.json` and `campaigns/config.js`: `CAMPAIGN_CONFIG` (frozen), `loadCampaignConfig(url)`, `validateCampaignConfig(cfg)`, `SEED_KINDS = ['ip','asn','device','bank']`.
  - `campaigns/hash-key.js`: `resolveInfraSecret(env) -> { secret: Buffer, source: 'explicit' | 'derived' } | { secret: null, source: 'missing' | 'invalid' }`.
  - core `InfraCounters({ store, hasher, config, accountField = 'accountId', timeoutMs = 50 })` → `observe(event) -> Promise<{ hits: string[], counts: { ip?, asn?, device?, bank? }, status: 'ok' | 'unavailable', reason }>` (never throws), `status() -> { countersObserved, countersUnavailable, countersTimeouts, countersLastFailureCode, hotHits: { ip, device, bank } }`.
  - Store contract (both stores): `addAndCount(key, member, tsMs, { windowMs, ttlSec, cap }) -> Promise<number>`, `count(key, sinceMs) -> Promise<number>`.
  - `RedisCounterStore({ getRedis, isAvailable, prefix = 'ato:infra:v1' })` (throws `redis_unavailable` / `redis_error` codes); `MemoryCounterStore()` (evaluation and tests only).
  - `AtoIngestion.setCampaigns(service)` where `service = { hasher, observe(storedEvent) -> Promise<{ hits, status, reason }> }`; stored rows gain `deviceKey` (from the fingerprint) and `bankKey` (`BANK_CHANGED`: new account; `PAYOUT_REQUESTED`: the identity's account on file) while a service is attached; `prevention.handle(stored, { raw, watchUntil, campaign })` receives the observe result (the key is omitted without a service, so existing call pins stay valid); `status()` gains `campaignObserved`, `campaignHits`, `campaignUnavailable`.

- [ ] **Step 1: Write the failing tests**

`backend/agents/core/account-security/__tests__/infra-counters.test.js`:

```js
// Plan ATO-4 rulings 13-14: distinct accounts per keyed infrastructure value over a window; hot when the seed rule is met;
// hashed members only; failure-soft (a broken or slow store never throws and never blocks); ASN is reported, never a hit.
import { describe, it, expect, vi } from 'vitest';
import { InfraCounters } from '../infra-counters.js';
import { createInfraHasher, INFRA_KEY_RE } from '../infra-hash.js';
import { MemoryCounterStore } from '../../../../evaluation/shared/memory-counter-store.js';
import { CAMPAIGN_CONFIG } from '../../../../services/ato/campaigns/config.js';

const h = createInfraHasher('k'.repeat(32));
const T0 = Date.parse('2026-12-12T10:00:00.000Z');
const at = (min) => new Date(T0 + min * 60000).toISOString();
const ev = (over) => ({ eventId: `E${Math.random()}`, accountId: 'A1', type: 'LOGIN_FAILED', ip: '203.0.113.9', asn: 'AS1', networkType: 'vpn', deviceKey: null, bankKey: null, ts: at(0), ...over });
const make = (store = new MemoryCounterStore(), over = {}) => new InfraCounters({ store, hasher: h, config: CAMPAIGN_CONFIG, ...over });

describe('InfraCounters', () => {
  it('ip: 3 accounts failing from one vpn/hosting/tor IP within 1 h make it hot; a later success from it is a hit', async () => {
    const c = make();
    expect((await c.observe(ev({ accountId: 'A1', ts: at(0) }))).hits).toEqual([]);
    expect((await c.observe(ev({ accountId: 'A2', ts: at(5) }))).hits).toEqual([]);
    expect(await c.observe(ev({ accountId: 'A3', ts: at(10) }))).toMatchObject({ hits: ['ip'], counts: { ip: 3 }, status: 'ok' });
    expect((await c.observe(ev({ accountId: 'A4', type: 'LOGIN_SUCCESS', ts: at(12) }))).hits).toEqual(['ip']);
  });
  it('ip: residential failures never count; failures 2 h apart do not accumulate', async () => {
    const c = make();
    for (const [i, m] of [[1, 0], [2, 1], [3, 2]]) expect((await c.observe(ev({ accountId: `A${i}`, networkType: 'residential', ts: at(m) }))).hits).toEqual([]);
    const d = make();
    for (const [i, m] of [[1, 0], [2, 120], [3, 240]]) expect((await d.observe(ev({ accountId: `A${i}`, ts: at(m) }))).hits).toEqual([]);
  });
  it('device: a second account on one device key is a hit; bank: a second account changing to or paying out to one account', async () => {
    const c = make();
    const dk = h.key('device', 'fp:shared');
    expect((await c.observe(ev({ accountId: 'A1', type: 'LOGIN_SUCCESS', networkType: 'residential', deviceKey: dk }))).hits).toEqual([]);
    expect((await c.observe(ev({ accountId: 'A2', type: 'LOGIN_SUCCESS', networkType: 'residential', deviceKey: dk, ts: at(12) }))).hits).toEqual(['device']);
    const bk = h.key('bank', 'btok_mule');
    expect((await c.observe(ev({ accountId: 'B1', type: 'BANK_CHANGED', networkType: 'residential', bankKey: bk }))).hits).toEqual([]);
    expect((await c.observe(ev({ accountId: 'B2', type: 'PAYOUT_REQUESTED', networkType: 'residential', bankKey: bk, ts: at(30) }))).hits).toEqual(['bank']);
  });
  it('a blocked bank change (account recovering) does not contribute', async () => {
    const c = make();
    const bk = h.key('bank', 'btok_x');
    await c.observe(ev({ accountId: 'B1', type: 'BANK_CHANGED', bankKey: bk, blocked: 'account_recovering' }));
    expect((await c.observe(ev({ accountId: 'B2', type: 'BANK_CHANGED', bankKey: bk }))).hits).toEqual([]);
  });
  it('asn is counted and reported, never a hit', async () => {
    const c = make();
    let r;
    for (let i = 0; i < 9; i++) r = await c.observe(ev({ accountId: `A${i}`, ip: `203.0.113.${i + 1}`, ts: at(i) }));
    expect(r.counts.asn).toBe(9);
    expect(r.hits).not.toContain('asn');
  });
  it('the store only ever sees keyed hashes (no raw IP, account id or token)', async () => {
    const seen = [];
    const spy = { addAndCount: vi.fn(async (k, m) => { seen.push(k, m); return 1; }), count: vi.fn(async (k) => { seen.push(k); return 0; }) };
    await make(spy).observe(ev({ accountId: 'SELLER-RAW-1', type: 'PAYOUT_REQUESTED', bankKey: h.key('bank', 'btok_secret') }));
    expect(seen.length).toBeGreaterThan(0);
    for (const s of seen) {
      expect(String(s)).not.toMatch(/203\.0\.113|SELLER-RAW|btok_/);
      expect(String(s).split(':').slice(-2).join(':')).toMatch(INFRA_KEY_RE);
    }
  });
  it('failure-soft: a throwing store -> unavailable with a code; a hung store -> timeout within the bound', async () => {
    const broken = { addAndCount: async () => { throw Object.assign(new Error('READONLY secret'), { code: 'redis_error' }); }, count: async () => 0 };
    expect(await make(broken).observe(ev({}))).toEqual({ hits: [], counts: {}, status: 'unavailable', reason: 'redis_error' });
    const hung = { addAndCount: () => new Promise(() => {}), count: () => new Promise(() => {}) };
    const t0 = Date.now();
    const c = make(hung, { timeoutMs: 30 });
    expect(await c.observe(ev({}))).toMatchObject({ status: 'unavailable', reason: 'timeout' });
    expect(Date.now() - t0).toBeLessThan(500);
    expect(c.status()).toMatchObject({ countersUnavailable: 1, countersTimeouts: 1 });
  });
});
```

`backend/services/ato/__tests__/campaign-counters.test.js`:

```js
// Plan ATO-4 rulings 13-14, 23: the Redis store's commands (prefix, TTL, cap) and failure codes; the config's guards; the
// secret resolution (explicit, derived, missing; never the raw admin token); the ingestion hook (keys, observe, fail-soft).
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { RedisCounterStore } from '../campaigns/redis-counter-store.js';
import { CAMPAIGN_CONFIG, validateCampaignConfig } from '../campaigns/config.js';
import { resolveInfraSecret } from '../campaigns/hash-key.js';
import { createInfraHasher, INFRA_KEY_RE } from '../../../agents/core/account-security/infra-hash.js';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';
import { IdentityStore } from '../identity-store.js';
import { IpReputationStore } from '../../../agents/core/account-security/ip-reputation.js';
import { createAtoIngestion } from '../ingestion.js';

describe('RedisCounterStore', () => {
  const fakeRedis = () => {
    const cmds = [];
    const chain = { zadd: (...a) => { cmds.push(['zadd', ...a]); return chain; }, zremrangebyrank: (...a) => { cmds.push(['zremrangebyrank', ...a]); return chain; }, expire: (...a) => { cmds.push(['expire', ...a]); return chain; }, zcount: (...a) => { cmds.push(['zcount', ...a]); return chain; }, exec: async () => [[null, 1], [null, 0], [null, 1], [null, 2]] };
    return { cmds, client: { pipeline: () => chain, zcount: vi.fn(async () => 4) } };
  };
  it('adds the member with the event time, caps, sets the TTL and counts inside the window', async () => {
    const r = fakeRedis();
    const s = new RedisCounterStore({ getRedis: () => r.client, isAvailable: () => true });
    expect(await s.addAndCount('ip:ip:0123456789abcdef01234567', 'account:aaaaaaaaaaaaaaaaaaaaaaaa', 5000, { windowMs: 3600000, ttlSec: 7200, cap: 500 })).toBe(2);
    expect(r.cmds).toEqual([
      ['zadd', 'ato:infra:v1:ip:ip:0123456789abcdef01234567', 5000, 'account:aaaaaaaaaaaaaaaaaaaaaaaa'],
      ['zremrangebyrank', 'ato:infra:v1:ip:ip:0123456789abcdef01234567', 0, -501],
      ['expire', 'ato:infra:v1:ip:ip:0123456789abcdef01234567', 7200],
      ['zcount', 'ato:infra:v1:ip:ip:0123456789abcdef01234567', 5000 - 3600000, '+inf']
    ]);
    expect(await s.count('bank:bank:0123456789abcdef01234567', 1)).toBe(4);
  });
  it('fails fast with codes: no client / not ready -> redis_unavailable; a command error -> redis_error', async () => {
    await expect(new RedisCounterStore({ getRedis: () => null, isAvailable: () => false }).count('k', 0)).rejects.toMatchObject({ code: 'redis_unavailable' });
    const bad = { pipeline: () => ({ zadd() { return this; }, zremrangebyrank() { return this; }, expire() { return this; }, zcount() { return this; }, exec: async () => [[new Error('OOM secret'), null], [null, 0], [null, 1], [null, 0]] }) };
    await expect(new RedisCounterStore({ getRedis: () => bad, isAvailable: () => true }).addAndCount('k', 'm', 1, { windowMs: 1, ttlSec: 1, cap: 1 })).rejects.toMatchObject({ code: 'redis_error' });
  });
});

describe('campaign config', () => {
  it('is versioned, frozen and refuses a boost that could create high or use a report-only kind', () => {
    expect(CAMPAIGN_CONFIG.version).toBe('ato-campaign-v1');
    expect(Object.isFrozen(CAMPAIGN_CONFIG.boost)).toBe(true);
    expect(() => validateCampaignConfig({ ...CAMPAIGN_CONFIG, boost: { ...CAMPAIGN_CONFIG.boost, capBand: 'high' } })).toThrow(/capBand/);
    expect(() => validateCampaignConfig({ ...CAMPAIGN_CONFIG, boost: { ...CAMPAIGN_CONFIG.boost, kinds: ['asn'] } })).toThrow(/kinds/);
    expect(() => validateCampaignConfig({ ...CAMPAIGN_CONFIG, seeds: { ...CAMPAIGN_CONFIG.seeds, device: { ...CAMPAIGN_CONFIG.seeds.device, minAccounts: 1 } } })).toThrow(/minAccounts/);
  });
});

describe('resolveInfraSecret', () => {
  it('explicit (>= 32 chars) wins; otherwise derived from the admin token (never equal to it); else missing / invalid', () => {
    expect(resolveInfraSecret({ ATO_INFRA_HASH_KEY: 'x'.repeat(40), SAFETY_ADMIN_TOKEN: 'tok' })).toMatchObject({ source: 'explicit' });
    const d = resolveInfraSecret({ SAFETY_ADMIN_TOKEN: 'admin-token-value-123' });
    expect(d.source).toBe('derived');
    expect(d.secret.length).toBe(32);
    expect(d.secret.toString('utf8')).not.toContain('admin-token-value-123');
    expect(resolveInfraSecret({ SAFETY_ADMIN_TOKEN: 'admin-token-value-123' }).secret.equals(d.secret)).toBe(true);   // stable
    expect(resolveInfraSecret({})).toEqual({ secret: null, source: 'missing' });
    expect(resolveInfraSecret({ ATO_INFRA_HASH_KEY: 'short' })).toEqual({ secret: null, source: 'invalid' });
  });
});

describe('ingestion campaign hook', () => {
  const h = createInfraHasher('k'.repeat(32));
  let db, prevention;
  const identity = { sellerId: 'SLR-T1', country: 'NL', email: 'slr-t1@example.test', phone: '+1-555-0101', mfa: { enabled: false, method: null, enrolledAt: null }, bank: { token: 'btok_initial_0001', last4: '1111' }, passwordChangedAt: '2026-10-01T00:00:00.000Z', state: 'ACTIVE', lockReason: null, watchUntil: null, runId: 'R1', simulated: true, createdAt: '2026-11-26T00:00:00.000Z' };
  const raw = (n, over = {}) => ({ schemaVersion: 1, eventId: `AEV-C-${n}`, type: 'LOGIN_SUCCESS', sellerId: 'SLR-T1', sessionId: 'SES-C-1', deviceFingerprint: 'fp:dev-raw', ip: '198.19.0.7', geo: { city: 'Amsterdam', country: 'NL' }, outcome: 'success', ts: '2026-12-10T10:00:00.000Z', simulated: true, runId: 'R1', ...over });
  beforeEach(async () => {
    db = fakeQueryDb({ appendOnly: [{ table: 'account_change_journal', allowDelete: (d) => d.simulated === true }] });
    await new IdentityStore({ getDb: () => db }).provision({ ...identity });
    await new IpReputationStore({ getDb: () => db }).save({ ip: '198.19.0.7', asn: 'AS64503', networkType: 'hosting', abuseScore: 70, source: 'simulated', runIds: ['R1'], runId: 'R1', simulated: true });
    prevention = { handle: vi.fn(async () => null) };
  });
  const ingestion = (observe) => {
    const ing = createAtoIngestion({ getDb: () => db, log: () => {} });
    ing.setPrevention(prevention);
    ing.setCampaigns({ hasher: h, observe });
    return ing;
  };
  it('stores keyed deviceKey / bankKey (never the fingerprint or token) and hands the hits to prevention', async () => {
    const observe = vi.fn(async () => ({ hits: ['device'], status: 'ok', reason: null }));
    const ing = ingestion(observe);
    await ing.ingest(raw(1));
    await ing.ingest(raw(2, { type: 'PAYOUT_REQUESTED', amount: 300, ts: '2026-12-10T10:05:00.000Z' }));
    const rows = [...db.tables.get('auth_events').values()].map(r => r.data);
    expect(rows[0].deviceKey).toBe(h.key('device', 'fp:dev-raw'));
    expect(rows[1].bankKey).toBe(h.key('bank', 'btok_initial_0001'));
    for (const r of rows) expect(JSON.stringify(r)).not.toMatch(/fp:dev-raw|btok_initial/);
    expect(prevention.handle.mock.calls[0][1]).toMatchObject({ campaign: { hits: ['device'], status: 'ok' } });
    expect(observe.mock.calls[0][0].deviceKey).toMatch(INFRA_KEY_RE);
    expect(ing.status()).toMatchObject({ campaignObserved: 2, campaignHits: 2, campaignUnavailable: 0 });
  });
  it('a throwing or hung observe never fails or stalls the ingest; prevention still runs with no hits', async () => {
    const ing = ingestion(async () => { throw new Error('boom'); });
    expect((await ing.ingest(raw(3))).status).toBe('ingested');
    expect(prevention.handle.mock.calls.at(-1)[1].campaign).toMatchObject({ hits: [], status: 'unavailable' });
    const t0 = Date.now();
    const slow = ingestion(() => new Promise(() => {}));
    expect((await slow.ingest(raw(4))).status).toBe('ingested');
    expect(Date.now() - t0).toBeLessThan(1000);
  });
  it('without a service: no keys stored and the prevention call keeps its ATO-3 shape', async () => {
    const ing = createAtoIngestion({ getDb: () => db, log: () => {} });
    ing.setPrevention(prevention);
    await ing.ingest(raw(5));
    const row = db.tables.get('auth_events').get('AEV-C-5').data;
    expect(row.deviceKey).toBeUndefined();
    expect(Object.keys(prevention.handle.mock.calls[0][1]).sort()).toEqual(['raw', 'watchUntil']);
  });
});
```

Append to `memory-query-db-guard.test.js` (inside the last `it`): `expect(resolved("import { MemoryCounterStore } from '../../evaluation/shared/memory-counter-store.js';").some(isTestOrEvalOnly)).toBe(true);`.

Add to `label-wall.test.js` `DETECTION_ENTRIES`: `'agents/core/account-security/infra-hash.js', 'agents/core/account-security/infra-counters.js', 'services/ato/campaigns/config.js', 'services/ato/campaigns/hash-key.js', 'services/ato/campaigns/redis-counter-store.js', 'services/ato/campaigns/store.js'`.

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npx vitest run backend/agents/core/account-security/__tests__/infra-counters.test.js backend/services/ato/__tests__/campaign-counters.test.js`
Expected: FAIL (modules not found; `setCampaigns` not a function).

- [ ] **Step 3: Implement**

`backend/services/ato/config/ato-campaign-v1.json`:

```json
{
  "version": "ato-campaign-v1",
  "description": "Campaign detection (plan ATO-4 rulings 13-15). An infrastructure key (keyed HMAC) is a seed when, inside its window, at least minAccounts distinct accounts touched it the qualifying way: ip = failed logins from a hosting/vpn/tor IP; device = logins or failed logins; bank = payout account changed to it or a payout requested to it; asn = failed logins from hosting/vpn/tor networks of one ASN (reported only, never a seed or a boost). Real time: Redis counters mark seeds hot. Graph: every intervalMs the job merges horizonMinutes of edges into Neo4j, fetches infrastructure shared by 2..maxShare accounts, applies the same seed rules and unions accounts sharing a seed into campaigns of >= minMembers. Boost: an event touching a hot key or an ACTIVE campaign's key gets +points, capped at capBand (never high); raiseTypes with a hit are at least grey.",
  "seeds": {
    "ip": { "minAccounts": 3, "windowMinutes": 60, "edges": ["fail"], "networkTypes": ["hosting", "vpn", "tor"] },
    "asn": { "minAccounts": 8, "windowMinutes": 60, "edges": ["fail"], "networkTypes": ["hosting", "vpn", "tor"], "reportOnly": true },
    "device": { "minAccounts": 2, "windowMinutes": 1440, "edges": ["login", "fail"] },
    "bank": { "minAccounts": 2, "windowMinutes": 10080, "edges": ["bank", "payout"] }
  },
  "counters": { "cap": 500, "ttlSlackMinutes": 60, "timeoutMs": 50 },
  "graph": { "intervalMs": 300000, "horizonMinutes": 10080, "maxEvents": 20000, "maxShare": 50, "minMembers": 2, "activeMinutes": 1440, "batch": 500, "timeoutMs": 10000, "maxMembers": 200 },
  "boost": { "points": 15, "capBand": "grey", "kinds": ["ip", "device", "bank"], "raiseTypes": ["BANK_CHANGED", "PAYOUT_REQUESTED"] }
}
```

`backend/services/ato/campaigns/config.js`:

```js
// backend/services/ato/campaigns/config.js — the one campaign-detection config (plan ATO-4 rulings 14-15; F5).
import { readFileSync } from 'fs';
import { BAND_RANK } from '../../../agents/core/account-security/bands.js';
import { AUTH_EVENT_TYPES } from '../../../agents/core/account-security/event-types.js';
import { deepFreeze } from '../constants.js';

export const SEED_KINDS = Object.freeze(['ip', 'asn', 'device', 'bank']);
const EDGES = new Set(['login', 'fail', 'bank', 'payout']);
const CONFIG_URL = new URL('../config/ato-campaign-v1.json', import.meta.url);
const bad = (why) => Object.assign(new Error(`invalid campaign config: ${why}`), { code: 'campaign_config_invalid' });
const intIn = (v, lo, hi) => Number.isInteger(v) && v >= lo && v <= hi;

export function validateCampaignConfig(c) {
  if (!c || typeof c.version !== 'string' || !c.version) throw bad('version');
  for (const k of SEED_KINDS) {
    const s = c.seeds?.[k];
    if (!s) throw bad(`seeds.${k}`);
    if (!intIn(s.minAccounts, 2, 1000)) throw bad(`seeds.${k}.minAccounts`);
    if (!intIn(s.windowMinutes, 1, 43200)) throw bad(`seeds.${k}.windowMinutes`);
    if (!Array.isArray(s.edges) || !s.edges.length || s.edges.some(e => !EDGES.has(e))) throw bad(`seeds.${k}.edges`);
  }
  if (!intIn(c.counters?.cap, 10, 10000) || !intIn(c.counters?.ttlSlackMinutes, 1, 1440) || !intIn(c.counters?.timeoutMs, 5, 1000)) throw bad('counters');
  const g = c.graph;
  if (!g || !intIn(g.intervalMs, 60000, 3600000) || !intIn(g.horizonMinutes, 60, 43200) || !intIn(g.maxEvents, 100, 100000) || !intIn(g.maxShare, 2, 1000) || !intIn(g.minMembers, 2, 100) || !intIn(g.activeMinutes, 10, 43200) || !intIn(g.batch, 10, 5000) || !intIn(g.timeoutMs, 100, 60000) || !intIn(g.maxMembers, 2, 200)) throw bad('graph');
  const b = c.boost;
  if (!b || !intIn(b.points, 0, 30)) throw bad('boost.points');
  if (!Object.hasOwn(BAND_RANK, b.capBand) || BAND_RANK[b.capBand] >= BAND_RANK.high) throw bad('boost.capBand must be below high');
  if (!Array.isArray(b.kinds) || b.kinds.some(k => !SEED_KINDS.includes(k) || c.seeds[k].reportOnly)) throw bad('boost.kinds');
  if (!Array.isArray(b.raiseTypes) || b.raiseTypes.some(t => !AUTH_EVENT_TYPES.includes(t))) throw bad('boost.raiseTypes');
  return c;
}

export function loadCampaignConfig(url = CONFIG_URL) {
  let parsed;
  try { parsed = JSON.parse(readFileSync(url, 'utf8')); } catch (err) { throw Object.assign(new Error('campaign config is not readable JSON', { cause: err }), { code: 'campaign_config_parse' }); }
  return deepFreeze(validateCampaignConfig(parsed));
}
export const CAMPAIGN_CONFIG = loadCampaignConfig();
```

`backend/services/ato/campaigns/hash-key.js`:

```js
// backend/services/ato/campaigns/hash-key.js
/** The infrastructure hash secret (plan ATO-4 ruling 13): ATO_INFRA_HASH_KEY (>= 32 chars) when set, else HKDF-SHA256 of
 *  SAFETY_ADMIN_TOKEN (salt 'ato-infra', info 'v1'): never the token itself. Neither -> campaign detection stays OFF. */
import { hkdfSync } from 'crypto';

export function resolveInfraSecret(env = process.env) {
  const explicit = env.ATO_INFRA_HASH_KEY;
  if (explicit !== undefined && explicit !== '') {
    return String(explicit).length >= 32 ? { secret: Buffer.from(String(explicit), 'utf8'), source: 'explicit' } : { secret: null, source: 'invalid' };
  }
  if (env.SAFETY_ADMIN_TOKEN) return { secret: Buffer.from(hkdfSync('sha256', String(env.SAFETY_ADMIN_TOKEN), 'ato-infra', 'v1', 32)), source: 'derived' };
  return { secret: null, source: 'missing' };
}
```

`backend/agents/core/account-security/infra-counters.js`:

```js
// backend/agents/core/account-security/infra-counters.js
/**
 * Real-time cross-account infrastructure counters (plan ATO-4 rulings 13-14). Domain-neutral; the store is injected
 * (Redis in production, an in-memory double in evaluation). Each counter is the set of DISTINCT accounts (keyed hashes)
 * that touched one keyed infrastructure value the qualifying way, scored by event time; a value is hot when its seed rule
 * is met inside its window. Members and keys are keyed hashes only. Never throws: a store failure or a slow store
 * (timeoutMs) answers { hits: [], status: 'unavailable', reason }.
 */
const TIMEOUT = Symbol('timeout');
const CONTRIBUTES = Object.freeze({ LOGIN_FAILED: { ip: 'fail', asn: 'fail', device: 'fail' }, LOGIN_SUCCESS: { device: 'login' }, BANK_CHANGED: { bank: 'bank' }, PAYOUT_REQUESTED: { bank: 'payout' } });

export class InfraCounters {
  constructor({ store, hasher, config, accountField = 'accountId', timeoutMs = config?.counters?.timeoutMs ?? 50 }) {
    Object.assign(this, { store, hasher, config, accountField, timeoutMs });
    this.stats = { countersObserved: 0, countersUnavailable: 0, countersTimeouts: 0, countersLastFailureCode: null, hotHits: { ip: 0, device: 0, bank: 0 } };
  }

  _keys(e) {
    const seeds = this.config.seeds;
    const net = e.networkType ?? null;
    return {
      ip: e.ip && seeds.ip.networkTypes.includes(net) ? this.hasher.key('ip', e.ip) : null,
      asn: e.asn && seeds.asn.networkTypes.includes(net) ? this.hasher.key('asn', e.asn) : null,
      device: e.deviceKey ?? null,
      bank: e.bankKey ?? null
    };
  }

  async _observe(e) {
    const seeds = this.config.seeds;
    const member = this.hasher.key('account', e[this.accountField]);
    const ts = Date.parse(e.ts);
    const keys = this._keys(e);
    const contributes = e.blocked ? {} : (CONTRIBUTES[e.type] || {});
    const counts = {};
    await Promise.all(Object.entries(keys).filter(([, k]) => k).map(async ([kind, k]) => {
      const s = seeds[kind];
      const windowMs = s.windowMinutes * 60000;
      const counterKey = `${kind}:${k}`;
      counts[kind] = contributes[kind] && s.edges.includes(contributes[kind])
        ? await this.store.addAndCount(counterKey, member, ts, { windowMs, ttlSec: (s.windowMinutes + this.config.counters.ttlSlackMinutes) * 60, cap: this.config.counters.cap })
        : await this.store.count(counterKey, ts - windowMs);
    }));
    const hits = this.config.boost.kinds.filter(k => !seeds[k].reportOnly && (counts[k] ?? 0) >= seeds[k].minAccounts).sort();
    for (const k of hits) this.stats.hotHits[k] = (this.stats.hotHits[k] || 0) + 1;
    return { hits, counts, status: 'ok', reason: null };
  }

  async observe(event) {
    this.stats.countersObserved++;
    let timer;
    try {
      const late = new Promise((resolve) => { timer = setTimeout(() => resolve(TIMEOUT), this.timeoutMs); timer.unref?.(); });
      const r = await Promise.race([Promise.resolve().then(() => this._observe(event)), late]);
      if (r === TIMEOUT) { this.stats.countersTimeouts++; return this._unavailable('timeout'); }
      return r;
    } catch (err) {
      return this._unavailable(String(err?.code || 'store_error').slice(0, 40));
    } finally {
      clearTimeout(timer);
    }
  }

  _unavailable(reason) {
    this.stats.countersUnavailable++;
    this.stats.countersLastFailureCode = reason;
    return { hits: [], counts: {}, status: 'unavailable', reason };
  }

  status() { return { ...this.stats, hotHits: { ...this.stats.hotHits } }; }
}
```

(Every store key is `<kind>:<kind>:<24 hex>`; members are `account:<24 hex>`.)

`backend/services/ato/campaigns/redis-counter-store.js`:

```js
// backend/services/ato/campaigns/redis-counter-store.js
/** Redis store for the infrastructure counters (plan ATO-4 ruling 13): one sorted set per counter key, member = keyed
 *  account hash, score = event time (ms). ZADD -> ZREMRANGEBYRANK (keep the newest `cap`) -> EXPIRE (window + slack) ->
 *  ZCOUNT [since, +inf], in one pipeline. Fails fast with a code (redis_unavailable | redis_error); never logs values. */
export class RedisCounterStore {
  constructor({ getRedis, isAvailable, prefix = 'ato:infra:v1' }) { Object.assign(this, { getRedis, isAvailable, prefix }); }

  _client() {
    const c = this.isAvailable() ? this.getRedis() : null;
    if (!c) throw Object.assign(new Error('redis unavailable'), { code: 'redis_unavailable' });
    return c;
  }

  async addAndCount(key, member, tsMs, { windowMs, ttlSec, cap }) {
    const k = `${this.prefix}:${key}`;
    const res = await this._client().pipeline().zadd(k, tsMs, member).zremrangebyrank(k, 0, -(cap + 1)).expire(k, ttlSec).zcount(k, tsMs - windowMs, '+inf').exec();
    if (!Array.isArray(res) || res.some(([err]) => err)) throw Object.assign(new Error('redis command failed'), { code: 'redis_error' });
    return Number(res[3][1]) || 0;
  }

  async count(key, sinceMs) {
    try { return Number(await this._client().zcount(`${this.prefix}:${key}`, sinceMs, '+inf')) || 0; } catch (err) {
      if (err?.code === 'redis_unavailable') throw err;
      throw Object.assign(new Error('redis command failed'), { code: 'redis_error' });
    }
  }
}
```

`backend/evaluation/shared/memory-counter-store.js`:

```js
// backend/evaluation/shared/memory-counter-store.js
/** In-memory double of the Redis counter store (same contract) for offline evaluation and tests only (plan ATO-4 ruling
 *  17; the production import guard forbids it outside evaluation and tests). TTL is not modelled (an episode is short). */
export class MemoryCounterStore {
  constructor() { this.sets = new Map(); }
  async addAndCount(key, member, tsMs, { windowMs, cap }) {
    const s = this.sets.get(key) ?? new Map();
    s.set(member, tsMs);
    if (s.size > cap) [...s.entries()].sort((a, b) => a[1] - b[1]).slice(0, s.size - cap).forEach(([m]) => s.delete(m));
    this.sets.set(key, s);
    return this.count(key, tsMs - windowMs);
  }
  async count(key, sinceMs) { let n = 0; for (const ts of (this.sets.get(key)?.values() ?? [])) if (ts >= sinceMs) n++; return n; }
}
```

`ingestion.js`:
- constructor: `this.campaigns = null;`; stats gain `campaignObserved: 0, campaignHits: 0, campaignUnavailable: 0`.
- `setCampaigns(service) { this.campaigns = service; }` (comment: "Plan ATO-4: campaign detection (keyed device / payout-account keys stored on the event; bounded observe step).").
- in `_ingestOnce`, after `e.networkType = …` (line 118):

```js
    // ATO-4 ruling 13: keyed cross-account keys (HMAC), only while campaign detection runs; the fingerprint is never stored
    if (this.campaigns?.hasher) {
      if (n.fingerprint) e.deviceKey = this.campaigns.hasher.key('device', n.fingerprint);
      const token = e.type === 'BANK_CHANGED' ? e.change?.after?.token : e.type === 'PAYOUT_REQUESTED' ? identity.bank?.token : null;
      if (token) e.bankKey = this.campaigns.hasher.key('bank', token);
    }
```

- after `this._notify(...)`: `const campaign = this.campaigns && e.score ? await this._observeCampaign(stored) : null;` and pass it: `await this._prevent(stored, raw, eventId, identity.watchUntil ?? null, campaign)`; `_prevent(stored, raw, eventId, watchUntil = null, campaign = null)` calls `this.prevention.handle(stored, { raw, watchUntil, ...(campaign ? { campaign } : {}) })`.
- add:

```js
  /** Never rejects and never waits longer than CAMPAIGN_OBSERVE_MAX_MS (the service has its own tighter bound). */
  async _observeCampaign(stored) {
    let timer;
    try {
      const late = new Promise((resolve) => { timer = setTimeout(() => resolve({ hits: [], status: 'unavailable', reason: 'timeout' }), CAMPAIGN_OBSERVE_MAX_MS); timer.unref?.(); });
      const r = await Promise.race([Promise.resolve().then(() => this.campaigns.observe(stored)), late]);
      this.stats.campaignObserved++;
      if (r?.status !== 'ok') this.stats.campaignUnavailable++;
      if (r?.hits?.length) this.stats.campaignHits++;
      return { hits: Array.isArray(r?.hits) ? r.hits : [], status: r?.status ?? 'unavailable', reason: r?.reason ?? null };
    } catch (err) {
      this.stats.campaignObserved++;
      this.stats.campaignUnavailable++;
      return { hits: [], status: 'unavailable', reason: errorCode(err) };
    } finally {
      clearTimeout(timer);
    }
  }
```

with `export const CAMPAIGN_OBSERVE_MAX_MS = 150;` near `PREVENTION_TIMEOUT_MS`.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npx vitest run backend/agents/core/account-security backend/services/ato backend/evaluation/shared`
Expected: PASS (existing ingestion / prevention call pins unchanged: the `campaign` key is absent without a service).

- [ ] **Step 5: Commit**

```bash
git add backend/agents/core/account-security/infra-counters.js backend/agents/core/account-security/__tests__/infra-counters.test.js backend/services/ato/config/ato-campaign-v1.json backend/services/ato/campaigns/config.js backend/services/ato/campaigns/hash-key.js backend/services/ato/campaigns/redis-counter-store.js backend/evaluation/shared/memory-counter-store.js backend/evaluation/shared/__tests__/memory-query-db-guard.test.js backend/services/ato/ingestion.js backend/services/ato/__tests__/campaign-counters.test.js backend/services/ato/__tests__/label-wall.test.js
git commit -m "feat(ato): real-time cross-account infrastructure counters (keyed hashes, TTL, capped, fail-soft) and the ingestion hook

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---
### Task 9: The graph job — pure clustering, the Neo4j adapter (idempotent MERGE, keyed ids only), the memory graph, the campaign service, boot and graph cleanup

**Files:**
- Create: `backend/services/ato/campaigns/detect.js`, `backend/services/ato/campaigns/neo4j-graph.js`, `backend/services/ato/campaigns/service.js`, `backend/evaluation/shared/memory-campaign-graph.js`, `backend/services/ato/__tests__/campaign-detect.test.js`, `backend/services/ato/__tests__/neo4j-graph.test.js`, `backend/services/ato/__tests__/campaign-service.test.js`
- Modify: `backend/services/ato/boot.js` (`attachCampaigns`, stop), `backend/services/ato/simulator/cleanup.js:65,99-105` (`graph`), `backend/services/ato/simulator/cli.js:96,109` (`createGraph`), `backend/services/ato/__tests__/boot.test.js`, `backend/services/ato/__tests__/label-wall.test.js`, `.env.example`

**Interfaces:**
- Consumes: `CAMPAIGN_CONFIG` (Task 8), `InfraCounters`, `RedisCounterStore`, `resolveInfraSecret` (Task 8), `CampaignStore` (Task 7), `createInfraHasher`, `EventStore.listWindow` (`events.js:61-68`), `getNeo4jDriver` (`graph/neo4j-client.js:18`), `getRedisClient`/`isRedisAvailable`, `CAMPAIGN_ID_PREFIX`, `ACCOUNT_FIELD`, `errorCode`.
- Produces:
  - `detect.js` (pure): `edgesFromEvents(events, { hasher, accountField }) -> { edges, accountIdOf, runOf }`; `aggregateEdges(edges)`; `sharedInfraRows(aggregated, { sinceIso, maxShare })`; `seedAccounts(row, config, nowMs) -> Set | null`; `detectCampaigns(rows, { config, nowIso, accountIdOf, runOf }) -> campaign[]` (the store row shape minus status / timestamps of persistence); `campaignIdFor(seedKey)`.
  - Graph contract (both adapters): `kind`, `ready()`, `ensureSchema()`, `upsertEdges(aggregated, { runOf, batch })`, `sharedInfra({ sinceIso, maxShare, limit })` (rows `{ infra, kind, net, users: [{ account, edge, ts }] }`), `deleteRun(runId) -> number`.
  - `Neo4jCampaignGraph({ getDriver, timeoutMs })`; `MemoryCampaignGraph()` (evaluation and tests only).
  - `CampaignService({ getDb, counters, hasher, graph, store, config, clock, log, accountField, scopeRunId = null })` with `hasher`, `observe(event)`, `tick()`, `refreshIndex(nowMs)`, `start()`, `stop()`, `status()`; `createCampaignService({ getDb, secret, counterStore, graph, withStore, config, clock, log, scopeRunId })`. `scopeRunId` (integration tests only) makes the tick read one run's events exhaustively.
  - Boot runtime gains `campaigns` and `campaignsStatus: { enabled, reason }`; `attachCampaigns` options `{ loadCampaigns, createCounterStore, createGraph }`.
  - `cleanupRun({ getDb, runId, mailbox, graph })` reports `neo4j: { deleted, error }` when a graph is given.

- [ ] **Step 1: Write the failing tests**

`backend/services/ato/__tests__/campaign-detect.test.js`:

```js
// Plan ATO-4 rulings 13-14, 22: pure clustering on keyed edges. Takeovers sharing a payout account or a device cluster;
// a stuffing burst from anonymising IPs clusters; benign sharing without a seed rule does not; ids are ACX- and stable;
// nothing names the simulator's vocabulary; runId only for single-run, all-simulated campaigns.
import { describe, it, expect } from 'vitest';
import { createInfraHasher } from '../../../agents/core/account-security/infra-hash.js';
import { edgesFromEvents, aggregateEdges, sharedInfraRows, detectCampaigns, campaignIdFor } from '../campaigns/detect.js';
import { CAMPAIGN_CONFIG } from '../campaigns/config.js';
import { CAMPAIGN_ID_RE } from '../constants.js';

const h = createInfraHasher('k'.repeat(32));
const T0 = Date.parse('2026-12-12T10:00:00.000Z');
const at = (min) => new Date(T0 + min * 60000).toISOString();
const NOW = at(120);
const e = (sellerId, type, min, over = {}) => ({ eventId: `E-${sellerId}-${type}-${min}`, sellerId, type, ts: at(min), ip: '198.51.100.1', asn: 'AS9', networkType: 'residential', deviceKey: null, bankKey: null, runId: 'SIM-9', simulated: true, ...over });
const run = (events, now = NOW) => {
  const { edges, accountIdOf, runOf } = edgesFromEvents(events, { hasher: h, accountField: 'sellerId' });
  const rows = sharedInfraRows(aggregateEdges(edges), { sinceIso: new Date(Date.parse(now) - 7 * 86400000).toISOString(), maxShare: CAMPAIGN_CONFIG.graph.maxShare });
  return detectCampaigns(rows, { config: CAMPAIGN_CONFIG, nowIso: now, accountIdOf, runOf });
};
const mule = h.key('bank', 'btok_mule');
const dev = h.key('device', 'fp:atk');

describe('detectCampaigns', () => {
  it('a ring (one device, one mule account, three accounts) is one campaign with every member and both seeds', () => {
    const ev = ['V1', 'V2', 'V3'].flatMap((s, i) => [
      e(s, 'LOGIN_SUCCESS', i * 12, { ip: `198.51.100.${i + 10}`, deviceKey: dev }),
      e(s, 'BANK_CHANGED', i * 12 + 3, { bankKey: mule }), e(s, 'PAYOUT_REQUESTED', i * 12 + 6, { bankKey: mule })
    ]);
    const [c, ...rest] = run(ev);
    expect(rest).toEqual([]);
    expect(c.campaignId).toMatch(CAMPAIGN_ID_RE);
    expect(c.members).toEqual(['V1', 'V2', 'V3']);
    expect(c.seedKinds).toEqual(['bank', 'device']);
    expect(c.infrastructure.map(i => i.key).sort()).toEqual([mule, dev].sort());
    expect(c.links).toEqual(expect.arrayContaining([{ member: 'V1', key: mule }, { member: 'V3', key: dev }]));
    expect(c).toMatchObject({ runId: 'SIM-9', simulated: true, firstSeenAt: at(0), lastSeenAt: at(30), unresolvedMembers: 0 });
    expect(run([...ev].reverse())[0].campaignId).toBe(c.campaignId);   // order-independent, stable
    expect(c.campaignId).toBe(campaignIdFor([mule, dev].sort()[0]));
  });
  it('stuffing: 4 accounts failing from one vpn IP within the hour cluster; residential failures and successes-only do not', () => {
    const vpn = (s, m) => e(s, 'LOGIN_FAILED', 60 + m, { ip: '203.0.113.50', networkType: 'vpn' });
    expect(run(['S1', 'S2', 'S3', 'S4'].map((s, i) => vpn(s, i)))[0].members).toEqual(['S1', 'S2', 'S3', 'S4']);
    expect(run(['S1', 'S2', 'S3', 'S4'].map((s, i) => e(s, 'LOGIN_FAILED', 60 + i, { ip: '198.51.100.99' })))).toEqual([]);
    expect(run(['B1', 'B2', 'B3'].map((s, i) => e(s, 'LOGIN_SUCCESS', 60 + i, { ip: '203.0.113.60', networkType: 'vpn' })))).toEqual([]);
  });
  it('windows: an ip burst older than an hour no longer seeds; a bank seed holds for 7 days', () => {
    expect(run(['S1', 'S2', 'S3'].map((s, i) => e(s, 'LOGIN_FAILED', i, { ip: '203.0.113.50', networkType: 'tor' })), at(200))).toEqual([]);
    expect(run([e('B1', 'BANK_CHANGED', 0, { bankKey: mule }), e('B2', 'PAYOUT_REQUESTED', 5000, { bankKey: mule })], at(6000))).toHaveLength(1);
  });
  it('blocked events, asn sharing and over-shared infrastructure never seed', () => {
    expect(run([e('B1', 'BANK_CHANGED', 0, { bankKey: mule, blocked: 'account_recovering' }), e('B2', 'BANK_CHANGED', 1, { bankKey: mule })])).toEqual([]);
    expect(run(Array.from({ length: 9 }, (_, i) => e(`A${i}`, 'LOGIN_FAILED', 60 + i, { ip: `203.0.113.${i + 1}`, networkType: 'hosting' })))).toEqual([]);   // one asn, no shared ip
    const crowd = Array.from({ length: 51 }, (_, i) => e(`C${i}`, 'LOGIN_SUCCESS', 60, { deviceKey: dev }));
    expect(run(crowd)).toEqual([]);   // shared by more than maxShare accounts: not a campaign signal
  });
  it('mixed runs or a real account: no runId, not simulated', () => {
    const [c] = run([e('V1', 'BANK_CHANGED', 0, { bankKey: mule }), e('V2', 'BANK_CHANGED', 1, { bankKey: mule, runId: 'SIM-OTHER' })]);
    expect(c).toMatchObject({ runId: null, simulated: true });
    const [d] = run([e('V1', 'BANK_CHANGED', 0, { bankKey: mule }), e('V2', 'BANK_CHANGED', 1, { bankKey: mule, simulated: false, runId: null })]);
    expect(d).toMatchObject({ runId: null, simulated: false });
  });
  it('label wall: campaign rows carry no simulator vocabulary and no raw values', () => {
    const [c] = run([e('V1', 'BANK_CHANGED', 0, { bankKey: mule }), e('V2', 'BANK_CHANGED', 1, { bankKey: mule })]);
    expect(JSON.stringify(c)).not.toMatch(/CMP-|GT-|phishing|sim_swap|session_hijack|mfa_fatigue|credential_stuffing|takeover|ring|btok_|198\.51|fp:/i);
  });
});
```

`backend/services/ato/__tests__/neo4j-graph.test.js`:

```js
// Plan ATO-4 rulings 3 (R3), 13, 21: the Neo4j adapter MERGEs (idempotent, never CREATE), in bounded batches, with keyed
// ids only, under a transaction timeout; reads shared infrastructure; deletes a run's nodes; failures propagate as errors
// with codes (the service makes them fail-soft).
import { describe, it, expect } from 'vitest';
import { Neo4jCampaignGraph } from '../campaigns/neo4j-graph.js';
import { INFRA_KEY_RE } from '../../../agents/core/account-security/infra-hash.js';

const fakeDriver = (records = []) => {
  const calls = [];
  const tx = { run: async (query, params) => { calls.push({ query, params }); return { records: records.map(r => ({ get: (k) => r[k] })) }; } };
  const session = { executeWrite: async (fn, cfg) => { calls.push({ cfg }); return fn(tx); }, executeRead: async (fn, cfg) => { calls.push({ cfg }); return fn(tx); }, close: async () => { calls.push({ closed: true }); } };
  return { calls, driver: { session: () => session } };
};
const key = (k, n) => `${k}:${String(n).padStart(24, '0')}`;
const edge = (i) => ({ account: key('account', i), infra: key('bank', 1), kind: 'bank', edge: 'bank', net: null, firstTs: '2026-12-12T10:00:00.000Z', lastTs: '2026-12-12T10:05:00.000Z' });

describe('Neo4jCampaignGraph', () => {
  it('upserts with MERGE in batches of at most `batch`, keyed values only, with a timeout, and closes the session', async () => {
    const { calls, driver } = fakeDriver();
    const g = new Neo4jCampaignGraph({ getDriver: () => driver, timeoutMs: 1234 });
    await g.upsertEdges(Array.from({ length: 1201 }, (_, i) => edge(i)), { runOf: new Map([[key('account', 0), { runId: 'SIM-1', simulated: true }]]), batch: 500 });
    const runs = calls.filter(c => c.query);
    expect(runs).toHaveLength(3);
    expect(runs.map(r => r.params.rows.length)).toEqual([500, 500, 201]);
    for (const r of runs) {
      expect(r.query).toMatch(/MERGE \(a:AtoAccount \{key: r\.account\}\)/);
      expect(r.query).not.toMatch(/\bCREATE\b/);
      for (const row of r.params.rows) { expect(row.account).toMatch(INFRA_KEY_RE); expect(row.infra).toMatch(INFRA_KEY_RE); }
    }
    expect(runs[0].params.rows[0]).toMatchObject({ runId: 'SIM-1', simulated: true });
    expect(calls.filter(c => c.cfg).every(c => c.cfg.timeout === 1234)).toBe(true);
    expect(calls.filter(c => c.closed)).toHaveLength(3);
  });
  it('refuses a row with a raw value (defence in depth)', async () => {
    const { driver } = fakeDriver();
    await expect(new Neo4jCampaignGraph({ getDriver: () => driver }).upsertEdges([{ ...edge(1), infra: '203.0.113.9' }], { runOf: new Map(), batch: 10 })).rejects.toMatchObject({ code: 'graph_row_invalid' });
  });
  it('sharedInfra maps records; deleteRun removes the run\'s accounts then orphaned infrastructure', async () => {
    const { calls, driver } = fakeDriver([{ infra: key('bank', 1), kind: 'bank', net: null, users: [{ account: key('account', 1), edge: 'bank', ts: '2026-12-12T10:05:00.000Z' }, { account: key('account', 2), edge: 'payout', ts: '2026-12-12T10:06:00.000Z' }], n: 2 }]);
    const g = new Neo4jCampaignGraph({ getDriver: () => driver });
    expect(await g.sharedInfra({ sinceIso: '2026-12-05T00:00:00.000Z', maxShare: 50, limit: 5000 })).toEqual([{ infra: key('bank', 1), kind: 'bank', net: null, users: [{ account: key('account', 1), edge: 'bank', ts: '2026-12-12T10:05:00.000Z' }, { account: key('account', 2), edge: 'payout', ts: '2026-12-12T10:06:00.000Z' }] }]);
    expect(calls.find(c => c.query?.includes('collect(DISTINCT a.key)')).params.since).toBe('2026-12-05T00:00:00.000Z');
    await g.deleteRun('SIM-1');
    const q = calls.filter(c => c.query).map(c => c.query);
    expect(q.some(s => /MATCH \(a:AtoAccount \{runId: \$runId\}\)/.test(s) && /DETACH DELETE a/.test(s))).toBe(true);
    expect(q.some(s => /WHERE NOT \(i\)--\(\)/.test(s))).toBe(true);
  });
  it('a driver error propagates with a code', async () => {
    const g = new Neo4jCampaignGraph({ getDriver: () => ({ session: () => ({ executeRead: async () => { throw Object.assign(new Error('ServiceUnavailable: neo4j:secret@host'), { code: 'ServiceUnavailable' }); }, close: async () => {} }) }) });
    await expect(g.sharedInfra({ sinceIso: '2026-12-05T00:00:00.000Z', maxShare: 50 })).rejects.toMatchObject({ code: 'ServiceUnavailable' });
  });
});
```

`backend/services/ato/__tests__/campaign-service.test.js`:

```js
// Plan ATO-4 rulings 14-15, 21: the campaign service on a real seeded ring run (in-memory db, memory graph and counter
// store): the tick writes an ACX- campaign holding every ring account; observe() reports index hits; a graph failure is
// fail-soft (index kept, counted); stale campaigns close; without migration 025 the tick is skipped.
import { describe, it, expect } from 'vitest';
import { createInfraHasher } from '../../../agents/core/account-security/infra-hash.js';
import { InfraCounters } from '../../../agents/core/account-security/infra-counters.js';
import { MemoryCounterStore } from '../../../evaluation/shared/memory-counter-store.js';
import { MemoryCampaignGraph } from '../../../evaluation/shared/memory-campaign-graph.js';
import { replayPlan } from '../../../evaluation/ato/replay.js';
import { planFor } from '../../../evaluation/ato/datasets.js';
import { ATO_WEIGHTS } from '../scoring.js';
import { ALL_CAMPAIGN_TYPES, RING_CAMPAIGN } from '../simulator/plan.js';
import { CampaignService } from '../campaigns/service.js';
import { CampaignStore } from '../campaigns/store.js';
import { CAMPAIGN_CONFIG } from '../campaigns/config.js';
import { CAMPAIGN_ID_RE } from '../constants.js';

const hasher = createInfraHasher('t'.repeat(32));
async function ringRun({ graph = new MemoryCampaignGraph() } = {}) {
  const plan = planFor(9101, { sellers: 14, minutes: 60, historyDays: 6, campaigns: ALL_CAMPAIGN_TYPES });
  let nowMs = Date.parse(plan.windows.anchor);
  let svc;
  const { db, getDb } = await replayPlan({ plan, weights: ATO_WEIGHTS, beforeIngest: async ({ getDb: g, ingestion }) => {
    const counters = new InfraCounters({ store: new MemoryCounterStore(), hasher, config: CAMPAIGN_CONFIG, accountField: 'sellerId' });
    svc = new CampaignService({ getDb: g, counters, hasher, graph, store: new CampaignStore({ getDb: g }), clock: () => nowMs, log: () => {} });
    ingestion.setCampaigns(svc);
  } });
  return { plan, db, getDb, svc, setNow: (ms) => { nowMs = ms; } };
}

describe('CampaignService', () => {
  it('tick: one ACTIVE campaign holds every ring account; observe() then hits through the index', async () => {
    const { plan, svc, getDb } = await ringRun();
    const ring = plan.labels.filter(l => l.attackType === RING_CAMPAIGN).map(l => l.sellerId).sort();
    expect(ring.length).toBeGreaterThanOrEqual(2);
    await svc.tick();
    const { campaigns } = await new CampaignStore({ getDb }).listSince({ sinceIso: '2026-01-01T00:00:00.000Z' });
    const hit = campaigns.find(c => ring.every(s => c.members.includes(s)));
    expect(hit).toBeTruthy();
    expect(hit).toMatchObject({ status: 'ACTIVE', version: 'ato-campaign-v1' });
    expect(hit.campaignId).toMatch(CAMPAIGN_ID_RE);
    expect(hit.seedKinds).toContain('bank');
    expect(svc.status()).toMatchObject({ graph: 'ok', ticks: 1, tickFailed: 0 });
    const muleKey = hit.infrastructure.find(i => i.kind === 'bank').key;
    const r = await svc.observe({ sellerId: 'SLR-ELSEWHERE', type: 'PAYOUT_REQUESTED', ts: plan.windows.anchor, bankKey: muleKey, ip: null, deviceKey: null, networkType: null });
    expect(r.hits).toContain('bank');
    expect(svc.status().indexHits).toBe(1);
  }, 60000);
  it('a failing graph is fail-soft: no throw, campaigns and index unchanged, counted', async () => {
    const { svc } = await ringRun();
    await svc.tick();
    const before = svc.status().active;
    svc.graph = { kind: 'neo4j', upsertEdges: async () => { throw Object.assign(new Error('down'), { code: 'ServiceUnavailable' }); }, sharedInfra: async () => [] };
    await expect(svc.tick()).resolves.toBeDefined();
    expect(svc.status()).toMatchObject({ graph: 'unavailable', graphFailed: 1, active: before, lastFailureCode: 'ServiceUnavailable' });
  }, 60000);
  it('stale campaigns close after activeMinutes; without a store the tick is skipped', async () => {
    const { svc, setNow, plan, getDb } = await ringRun();
    await svc.tick();
    setNow(Date.parse(plan.windows.anchor) + (CAMPAIGN_CONFIG.graph.activeMinutes + 10) * 60000);
    await svc.tick();
    expect((await new CampaignStore({ getDb }).listActiveSince('1970-01-01T00:00:00.000Z'))).toEqual([]);
    expect(svc.status().active).toBe(0);
    const bare = new CampaignService({ getDb, counters: svc.counters, hasher, graph: new MemoryCampaignGraph(), store: null, log: () => {} });
    expect(await bare.tick()).toEqual({ skipped: 'no_store' });
  }, 60000);
});
```

Extend `boot.test.js` with a `describe('ATO-4 campaigns')`: (a) `ATO_CAMPAIGNS=false` → `{ enabled: false, reason: 'disabled_by_env' }`; (b) no secret (env without `SAFETY_ADMIN_TOKEN`/`ATO_INFRA_HASH_KEY`) → `hash_key_missing`; (c) with `env.ATO_INFRA_HASH_KEY = 'x'.repeat(40)`, injected `createCounterStore` / `createGraph` (memory doubles) and a fake ingestion exposing `setCampaigns: vi.fn()` → `{ enabled: true, reason: null }`, `setCampaigns` called with `rt.campaigns`, `rt.campaigns.status().graph` is `'memory'`; (d) `getDb().count('ato_campaigns')` throwing 42P01 → `{ enabled: true, reason: 'migration_025_missing' }` and `status().graph === 'off'`; (e) `stopAtoServices()` stops the service (its `stop` spy called).

Extend `migration-025.test.js` cleanup: `cleanupRun({ getDb, runId, graph })` with a graph double whose `deleteRun` resolves 3 → result has `neo4j: { deleted: 3, error: null }`; a throwing `deleteRun` → `neo4j: { deleted: 0, error: 'ServiceUnavailable' }`; without `graph` the result has no `neo4j` key.

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npx vitest run backend/services/ato/__tests__/campaign-detect.test.js backend/services/ato/__tests__/neo4j-graph.test.js backend/services/ato/__tests__/campaign-service.test.js`
Expected: FAIL (modules not found).

- [ ] **Step 3: Implement**

`backend/services/ato/campaigns/detect.js`:

```js
// backend/services/ato/campaigns/detect.js
/**
 * Campaign clustering (plan ATO-4 ruling 14). Pure: the same rows give the same campaigns, in any order. Edges are
 * account -> infrastructure (keyed hashes) per qualifying event; a shared-infrastructure row is one infrastructure key with
 * the latest edge per (account, edge kind); a row is a SEED when its kind's rule from ato-campaign-v1 holds; accounts that
 * share any seed are unioned; a component of >= minMembers accounts is a campaign, id ACX-<sha256("campaign:"+min seed key)>.
 * Label-blind: no ground truth, no simulator vocabulary. Members are resolved back to account ids in process only.
 */
import { createHash } from 'crypto';
import { CAMPAIGN_ID_PREFIX } from '../constants.js';

const EDGE_OF = Object.freeze({
  LOGIN_FAILED: [['ip', 'fail'], ['asn', 'fail'], ['device', 'fail']],
  LOGIN_SUCCESS: [['ip', 'login'], ['device', 'login']],
  BANK_CHANGED: [['bank', 'bank']],
  PAYOUT_REQUESTED: [['bank', 'payout']]
});

export const campaignIdFor = (seedKey) => `${CAMPAIGN_ID_PREFIX}${createHash('sha256').update(`campaign:${seedKey}`).digest('hex').slice(0, 12).toUpperCase()}`;

export function edgesFromEvents(events, { hasher, accountField = 'sellerId' }) {
  const edges = [];
  const accountIdOf = new Map();
  const runOf = new Map();
  for (const e of events) {
    const specs = EDGE_OF[e.type];
    if (!specs || e.blocked) continue;
    const account = hasher.key('account', e[accountField]);
    if (!account) continue;
    accountIdOf.set(account, e[accountField]);
    runOf.set(account, { runId: e.runId ?? null, simulated: e.simulated === true });
    for (const [kind, edge] of specs) {
      const infra = kind === 'ip' ? hasher.key('ip', e.ip) : kind === 'asn' ? hasher.key('asn', e.asn) : kind === 'device' ? (e.deviceKey ?? null) : (e.bankKey ?? null);
      if (infra) edges.push({ account, infra, kind, edge, net: kind === 'ip' || kind === 'asn' ? (e.networkType ?? null) : null, ts: e.ts });
    }
  }
  return { edges, accountIdOf, runOf };
}

/** One row per (account, edge kind, infrastructure) with the first and last time seen (what the graph MERGE keeps). */
export function aggregateEdges(edges) {
  const m = new Map();
  for (const x of edges) {
    const k = `${x.account}|${x.edge}|${x.infra}`;
    const p = m.get(k);
    if (!p) m.set(k, { account: x.account, infra: x.infra, kind: x.kind, edge: x.edge, net: x.net, firstTs: x.ts, lastTs: x.ts });
    else { if (x.ts < p.firstTs) p.firstTs = x.ts; if (x.ts > p.lastTs) p.lastTs = x.ts; if (x.net) p.net = x.net; }
  }
  return [...m.values()];
}

/** The shared-infrastructure rows the Neo4j query returns, computed in process (memory graph, tests). */
export function sharedInfraRows(aggregated, { sinceIso, maxShare }) {
  const byInfra = new Map();
  for (const a of aggregated) {
    if (a.lastTs < sinceIso) continue;
    const r = byInfra.get(a.infra) ?? { infra: a.infra, kind: a.kind, net: a.net ?? null, users: [] };
    if (a.net) r.net = a.net;
    r.users.push({ account: a.account, edge: a.edge, ts: a.lastTs });
    byInfra.set(a.infra, r);
  }
  return [...byInfra.values()].filter(r => { const n = new Set(r.users.map(u => u.account)).size; return n >= 2 && n <= maxShare; })
    .sort((a, b) => (a.infra < b.infra ? -1 : 1));
}

export function seedAccounts(row, config, nowMs) {
  const s = config.seeds[row.kind];
  if (!s || s.reportOnly) return null;
  if (s.networkTypes && !s.networkTypes.includes(row.net)) return null;
  const since = nowMs - s.windowMinutes * 60000;
  const accounts = new Set(row.users.filter(u => s.edges.includes(u.edge) && Date.parse(u.ts) >= since && Date.parse(u.ts) <= nowMs).map(u => u.account));
  return accounts.size >= s.minAccounts ? accounts : null;
}

export function detectCampaigns(rows, { config, nowIso, accountIdOf = new Map(), runOf = new Map() }) {
  const nowMs = Date.parse(nowIso);
  const parent = new Map();
  const find = (x) => { while (parent.get(x) !== x) { parent.set(x, parent.get(parent.get(x))); x = parent.get(x); } return x; };
  const union = (a, b) => { const ra = find(a); const rb = find(b); if (ra !== rb) parent.set(ra < rb ? rb : ra, ra < rb ? ra : rb); };
  const seeds = [];
  // Only accounts present in the read window seed or join a campaign (the graph may hold older or foreign-keyed nodes);
  // accounts sharing the seed outside the window are counted as unresolvedMembers, never listed.
  for (const full of rows) {
    const row = { ...full, users: full.users.filter(u => accountIdOf.has(u.account)) };
    const outside = new Set(full.users.filter(u => !accountIdOf.has(u.account)).map(u => u.account));
    const acc = seedAccounts(row, config, nowMs);
    if (!acc) continue;
    const list = [...acc].sort();
    for (const a of list) if (!parent.has(a)) parent.set(a, a);
    for (const a of list.slice(1)) union(list[0], a);
    const s = config.seeds[row.kind];
    const users = row.users.filter(u => acc.has(u.account) && s.edges.includes(u.edge));
    seeds.push({ row, accounts: list, outside, firstTs: users.map(u => u.ts).sort()[0], lastTs: users.map(u => u.ts).sort().at(-1) });
  }
  const groups = new Map();
  for (const s of seeds) { const r = find(s.accounts[0]); if (!groups.has(r)) groups.set(r, []); groups.get(r).push(s); }
  const out = [];
  for (const group of groups.values()) {
    const keys = [...new Set(group.flatMap(s => s.accounts))].sort();
    if (keys.length < config.graph.minMembers) continue;
    const resolved = keys.map(k => accountIdOf.get(k));
    const outside = new Set(group.flatMap(s => [...s.outside]));
    const runs = keys.map(k => runOf.get(k) ?? { runId: null, simulated: false });
    const runIds = new Set(runs.map(r => r.runId));
    const seedKey = group.map(s => s.row.infra).sort()[0];
    out.push({
      campaignId: campaignIdFor(seedKey),
      members: [...resolved].sort().slice(0, config.graph.maxMembers),
      unresolvedMembers: outside.size,
      infrastructure: group.map(s => ({ kind: s.row.kind, key: s.row.infra, net: s.row.kind === 'ip' ? (s.row.net ?? null) : null })).sort((a, b) => (a.key < b.key ? -1 : 1)).slice(0, 200),
      links: group.flatMap(s => s.accounts.map(a => accountIdOf.get(a)).filter(Boolean).map(member => ({ member, key: s.row.infra }))).slice(0, 500),
      seedKinds: [...new Set(group.map(s => s.row.kind))].sort(),
      firstSeenAt: group.map(s => s.firstTs).sort()[0],
      lastSeenAt: group.map(s => s.lastTs).sort().at(-1),
      runId: runIds.size === 1 && runs.every(r => r.simulated) ? [...runIds][0] : null,
      simulated: runs.every(r => r.simulated)
    });
  }
  return out.sort((a, b) => (a.campaignId < b.campaignId ? -1 : 1));
}
```

`backend/evaluation/shared/memory-campaign-graph.js`:

```js
// backend/evaluation/shared/memory-campaign-graph.js
/** In-memory double of the Neo4j campaign graph (same contract) for offline evaluation and tests only (plan ATO-4 ruling
 *  17); the production import guard forbids it. Merges like the Cypher (first / last time seen per edge). */
import { sharedInfraRows } from '../../services/ato/campaigns/detect.js';

export class MemoryCampaignGraph {
  constructor() { this.kind = 'memory'; this.edges = new Map(); this.accounts = new Map(); }
  async ready() { return true; }
  async ensureSchema() {}
  async upsertEdges(aggregated, { runOf = new Map() } = {}) {
    for (const a of aggregated) {
      const k = `${a.account}|${a.edge}|${a.infra}`;
      const p = this.edges.get(k);
      this.edges.set(k, p ? { ...p, firstTs: a.firstTs < p.firstTs ? a.firstTs : p.firstTs, lastTs: a.lastTs > p.lastTs ? a.lastTs : p.lastTs, net: a.net ?? p.net } : { ...a });
      if (!this.accounts.has(a.account)) this.accounts.set(a.account, runOf.get(a.account) ?? { runId: null, simulated: false });
    }
  }
  async sharedInfra({ sinceIso, maxShare }) { return sharedInfraRows([...this.edges.values()], { sinceIso, maxShare }); }
  async deleteRun(runId) {
    const gone = new Set([...this.accounts].filter(([, r]) => r.runId === runId).map(([k]) => k));
    for (const k of gone) this.accounts.delete(k);
    for (const [k, e] of this.edges) if (gone.has(e.account)) this.edges.delete(k);
    return gone.size;
  }
}
```

`backend/services/ato/campaigns/neo4j-graph.js`:

```js
// backend/services/ato/campaigns/neo4j-graph.js
/**
 * Neo4j store of the campaign graph (plan ATO-4 rulings 13-14, 21): (:AtoAccount {key, runId, simulated})
 * -[:ATO_USED {edge, firstTs, lastTs}]-> (:AtoInfra {key, kind, net}). Keys are keyed HMACs only (rows are validated);
 * no bank value, IP, fingerprint, email or phone is ever a property. Idempotent MERGE (re-running a window changes
 * nothing but lastTs / firstTs), bounded batches, a transaction timeout, the session always closed. Errors propagate with
 * the driver's code; the campaign service makes them fail-soft.
 */
import neo4j from 'neo4j-driver';
import { INFRA_KEY_RE } from '../../../agents/core/account-security/infra-hash.js';
import { RUN_ID_RE } from '../constants.js';

const UPSERT = `UNWIND $rows AS r
MERGE (a:AtoAccount {key: r.account})
  ON CREATE SET a.runId = r.runId, a.simulated = r.simulated
MERGE (i:AtoInfra {key: r.infra})
  ON CREATE SET i.kind = r.kind
SET i.net = coalesce(r.net, i.net)
MERGE (a)-[u:ATO_USED {edge: r.edge}]->(i)
  ON CREATE SET u.firstTs = r.firstTs, u.lastTs = r.lastTs
  ON MATCH SET u.firstTs = CASE WHEN r.firstTs < u.firstTs THEN r.firstTs ELSE u.firstTs END,
               u.lastTs = CASE WHEN r.lastTs > u.lastTs THEN r.lastTs ELSE u.lastTs END`;
const SHARED = `MATCH (a:AtoAccount)-[u:ATO_USED]->(i:AtoInfra)
WHERE u.lastTs >= $since
WITH i, collect(DISTINCT a.key) AS accounts, collect({account: a.key, edge: u.edge, ts: u.lastTs}) AS users
WHERE size(accounts) >= 2 AND size(accounts) <= $maxShare
RETURN i.key AS infra, i.kind AS kind, i.net AS net, users
ORDER BY infra
LIMIT $limit`;
const SCHEMA = [
  'CREATE CONSTRAINT ato_account_key IF NOT EXISTS FOR (a:AtoAccount) REQUIRE a.key IS UNIQUE',
  'CREATE CONSTRAINT ato_infra_key IF NOT EXISTS FOR (i:AtoInfra) REQUIRE i.key IS UNIQUE',
  'CREATE INDEX ato_account_run IF NOT EXISTS FOR (a:AtoAccount) ON (a.runId)',
  'CREATE INDEX ato_used_last IF NOT EXISTS FOR ()-[u:ATO_USED]-() ON (u.lastTs)'
];
const EDGES = new Set(['login', 'fail', 'bank', 'payout']);
const NETS = new Set([null, 'residential', 'mobile', 'hosting', 'vpn', 'tor']);
const invalid = () => Object.assign(new Error('graph row invalid'), { code: 'graph_row_invalid' });

export class Neo4jCampaignGraph {
  constructor({ getDriver, timeoutMs = 10000 }) { this.kind = 'neo4j'; this.getDriver = getDriver; this.timeoutMs = timeoutMs; }

  async _tx(mode, query, params) {
    const session = this.getDriver().session({ defaultAccessMode: mode === 'write' ? neo4j.session.WRITE : neo4j.session.READ });
    try {
      const work = (tx) => tx.run(query, params);
      return await (mode === 'write' ? session.executeWrite(work, { timeout: this.timeoutMs }) : session.executeRead(work, { timeout: this.timeoutMs }));
    } catch (err) {
      throw Object.assign(new Error('neo4j query failed'), { code: String(err?.code || 'neo4j_error').slice(0, 64) });
    } finally {
      await session.close().catch(() => {});
    }
  }

  async ready() { try { await this._tx('read', 'RETURN 1 AS ok', {}); return true; } catch { return false; } }
  async ensureSchema() { for (const q of SCHEMA) await this._tx('write', q, {}); }

  async upsertEdges(aggregated, { runOf = new Map(), batch = 500 } = {}) {
    const rows = aggregated.map((a) => {
      const run = runOf.get(a.account) ?? { runId: null, simulated: false };
      if (!INFRA_KEY_RE.test(String(a.account)) || !INFRA_KEY_RE.test(String(a.infra)) || !EDGES.has(a.edge) || !NETS.has(a.net ?? null) || (run.runId !== null && !RUN_ID_RE.test(String(run.runId)))) throw invalid();
      return { account: a.account, infra: a.infra, kind: a.kind, edge: a.edge, net: a.net ?? null, firstTs: a.firstTs, lastTs: a.lastTs, runId: run.runId, simulated: run.simulated === true };
    });
    for (let i = 0; i < rows.length; i += batch) await this._tx('write', UPSERT, { rows: rows.slice(i, i + batch) });
  }

  async sharedInfra({ sinceIso, maxShare, limit = 5000 }) {
    const res = await this._tx('read', SHARED, { since: sinceIso, maxShare: neo4j.int(maxShare), limit: neo4j.int(limit) });
    return res.records.map(r => ({ infra: r.get('infra'), kind: r.get('kind'), net: r.get('net') ?? null, users: (r.get('users') || []).map(u => ({ account: u.account, edge: u.edge, ts: u.ts })) }));
  }

  async deleteRun(runId) {
    if (!RUN_ID_RE.test(String(runId))) throw invalid();
    const a = await this._tx('write', 'MATCH (a:AtoAccount {runId: $runId}) WITH a LIMIT 100000 DETACH DELETE a RETURN count(*) AS n', { runId });
    await this._tx('write', 'MATCH (i:AtoInfra) WHERE NOT (i)--() WITH i LIMIT 100000 DELETE i RETURN count(*) AS n', {});
    const n = a.records?.[0]?.get('n');
    return typeof n === 'number' ? n : Number(n?.toNumber?.() ?? 0);
  }
}
```

`backend/services/ato/campaigns/service.js`:

```js
// backend/services/ato/campaigns/service.js
/**
 * Campaign detection service (spec §10; plan ATO-4 rulings 13-15, 21). observe(): the real-time counters plus the
 * ACTIVE-campaign index (in memory, refreshed after every tick and at start); hits are infrastructure kinds only.
 * tick() (every graph.intervalMs, no overlap): read the horizon of auth events from Postgres (bounded, truncation
 * flagged), MERGE their keyed edges into the graph, ask the graph for shared infrastructure, cluster (detect.js), upsert
 * ato_campaigns, close stale ACTIVE campaigns, refresh the index. Fail-soft everywhere: a graph or store failure is
 * counted with a code and leaves the previous index in place; nothing here throws into ingestion or boot.
 */
import { EventStore } from '../../../agents/core/account-security/events.js';
import { createInfraHasher } from '../../../agents/core/account-security/infra-hash.js';
import { InfraCounters } from '../../../agents/core/account-security/infra-counters.js';
import { ACCOUNT_FIELD, errorCode } from '../constants.js';
import { CAMPAIGN_CONFIG } from './config.js';
import { CampaignStore } from './store.js';
import { edgesFromEvents, aggregateEdges, detectCampaigns } from './detect.js';

const EPOCH = '1970-01-01T00:00:00.000Z';

export class CampaignService {
  constructor({ getDb, counters, hasher, graph = null, store = null, config = CAMPAIGN_CONFIG, clock = Date.now, log = (m) => console.warn(m), accountField = ACCOUNT_FIELD, scopeRunId = null }) {
    Object.assign(this, { getDb, counters, hasher, graph, store, config, clock, log, accountField, scopeRunId });
    this.index = new Map();
    this.ticking = null;
    this.timer = null;
    this.first = null;
    this.graphStatus = graph ? 'not_run' : 'off';
    this.stats = { ticks: 0, tickFailed: 0, graphFailed: 0, lastTickAt: null, lastTickMs: null, lastFailureCode: null, active: 0, edgesLastTick: 0, campaignsFound: 0, truncated: false, indexHits: 0 };
  }

  async observe(event) {
    const c = await this.counters.observe(event);
    const keys = { ip: event.ip ? this.hasher.key('ip', event.ip) : null, device: event.deviceKey ?? null, bank: event.bankKey ?? null };
    const fromIndex = this.config.boost.kinds.filter(k => keys[k] && this.index.has(keys[k]));
    if (fromIndex.length) this.stats.indexHits++;
    return { hits: [...new Set([...c.hits, ...fromIndex])].sort(), status: c.status, reason: c.reason };
  }

  async refreshIndex(nowMs = this.clock()) {
    if (!this.store) return;
    const g = this.config.graph;
    const active = await this.store.listActiveSince(new Date(nowMs - g.activeMinutes * 60000).toISOString());
    const next = new Map();
    for (const c of active) for (const i of c.infrastructure) if (this.config.boost.kinds.includes(i.kind)) next.set(i.key, c.campaignId);
    this.index = next;
    this.stats.active = active.length;
  }

  tick() {
    if (this.ticking) return this.ticking;
    this.ticking = this._tick().finally(() => { this.ticking = null; });
    return this.ticking;
  }

  async _tick() {
    if (!this.store) return { skipped: 'no_store' };
    const t0 = Date.now();
    const g = this.config.graph;
    const nowMs = this.clock();
    const nowIso = new Date(nowMs).toISOString();
    try {
      const sinceIso = new Date(nowMs - g.horizonMinutes * 60000).toISOString();
      const evStore = new EventStore({ getDb: this.getDb, accountField: this.accountField });
      // scopeRunId (integration tests only): read one run's events exhaustively, so no other run's accounts reach the graph
      const { events, truncated } = this.scopeRunId
        ? { events: (await evStore.listByRun(this.scopeRunId)).filter(e => e.ts >= sinceIso && e.ts <= nowIso), truncated: false }
        : await evStore.listWindow({ sinceIso, untilIso: new Date(nowMs + 1).toISOString(), limit: g.maxEvents });
      const { edges, accountIdOf, runOf } = edgesFromEvents(events, { hasher: this.hasher, accountField: this.accountField });
      let rows = null;
      if (this.graph) {
        try {
          await this.graph.upsertEdges(aggregateEdges(edges), { runOf, batch: g.batch });
          rows = await this.graph.sharedInfra({ sinceIso, maxShare: g.maxShare });
          this.graphStatus = 'ok';
        } catch (err) {
          this.graphStatus = 'unavailable';
          this.stats.graphFailed++;
          this.stats.lastFailureCode = errorCode(err);
          this.log(`[ato] campaign graph tick: ${errorCode(err)}`);
        }
      }
      this.stats.ticks++;
      Object.assign(this.stats, { lastTickAt: nowIso, lastTickMs: Date.now() - t0, edgesLastTick: edges.length, truncated });
      if (!rows) return { skipped: 'graph_unavailable' };
      const found = detectCampaigns(rows, { config: this.config, nowIso, accountIdOf, runOf });
      const activeFrom = nowMs - g.activeMinutes * 60000;
      for (const c of found) {
        const prev = await this.store.get(c.campaignId);
        await this.store.upsert({ ...c, status: Date.parse(c.lastSeenAt) >= activeFrom ? 'ACTIVE' : 'CLOSED', version: this.config.version, detectedAt: prev?.detectedAt ?? nowIso, updatedAt: nowIso });
      }
      for (const c of await this.store.listActiveSince(EPOCH)) {
        if (Date.parse(c.lastSeenAt) < activeFrom) await this.store.upsert({ ...c, status: 'CLOSED', updatedAt: nowIso });
      }
      this.stats.campaignsFound = found.length;
      await this.refreshIndex(nowMs);
      return { campaigns: found.length };
    } catch (err) {
      this.stats.tickFailed++;
      this.stats.lastFailureCode = errorCode(err);
      this.log(`[ato] campaign tick failed: ${errorCode(err)}`);
      return { failed: errorCode(err) };
    }
  }

  async start() {
    try { await this.graph?.ensureSchema?.(); } catch (err) { this.log(`[ato] campaign graph schema: ${errorCode(err)}`); }
    try { await this.refreshIndex(); } catch (err) { this.log(`[ato] campaign index: ${errorCode(err)}`); }
    if (!this.store || this.timer) return;
    this.timer = setInterval(() => { void this.tick(); }, this.config.graph.intervalMs);
    this.timer.unref?.();
    this.first = setTimeout(() => { void this.tick(); }, 30000);
    this.first.unref?.();
  }

  async stop({ timeoutMs = 2000 } = {}) {
    if (this.timer) clearInterval(this.timer);
    if (this.first) clearTimeout(this.first);
    this.timer = null;
    this.first = null;
    if (this.ticking) await Promise.race([this.ticking, new Promise(r => { const t = setTimeout(r, timeoutMs); t.unref?.(); })]);
  }

  /** graph: 'off' (no graph) | the adapter kind before the first tick ('neo4j' | 'memory') | 'ok' | 'unavailable'. */
  status() {
    const graph = !this.graph ? 'off' : this.graphStatus === 'not_run' ? this.graph.kind : this.graphStatus;
    return { graph, ...this.stats, ...(this.counters?.status?.() ?? {}) };
  }
}

export function createCampaignService({ getDb, secret, counterStore, graph = null, withStore = true, config = CAMPAIGN_CONFIG, clock = Date.now, log, scopeRunId = null }) {
  const hasher = createInfraHasher(secret);
  const counters = new InfraCounters({ store: counterStore, hasher, config, accountField: ACCOUNT_FIELD });
  return new CampaignService({ getDb, counters, hasher, graph, store: withStore ? new CampaignStore({ getDb }) : null, config, clock, log, scopeRunId });
}
```

`boot.js`:
- runtime gains `campaigns: null, campaignsStatus: { enabled: false, reason: 'not_started' }`; `start` destructures `loadCampaigns = () => import('./campaigns/service.js'), createCounterStore = null, createGraph = null` and calls `await attachCampaigns(runtime, { env, getDb, loadCampaigns, createCounterStore, createGraph, log });` after `attachModel`.
- add:

```js
/** Plan ATO-4 rulings 13-14: campaign detection needs ingestion and an infrastructure hash secret. Counters run on Redis
 *  (failure-soft: Redis down -> observe answers unavailable fast); the graph job needs migration 025 and GRAPH_BACKEND=neo4j
 *  (else it is off with a reason while the counters keep running). Never in-memory in production. */
async function attachCampaigns(runtime, { env, getDb, loadCampaigns, createCounterStore, createGraph, log }) {
  const off = (reason) => { runtime.campaigns = null; runtime.campaignsStatus = { enabled: false, reason }; log(`[ato] campaign detection OFF: ${reason}`); };
  if (String(env.ATO_CAMPAIGNS ?? 'true').toLowerCase() === 'false') return off('disabled_by_env');
  if (!runtime.ingestion || typeof runtime.ingestion.setCampaigns !== 'function') return off('ingestion_off');
  const { resolveInfraSecret } = await import('./campaigns/hash-key.js');
  const { secret, source } = resolveInfraSecret(env);
  if (!secret) return off(source === 'invalid' ? 'hash_key_invalid' : 'hash_key_missing');
  try {
    const mod = await loadCampaigns();
    let storeReason = null;
    try { await getDb().count('ato_campaigns'); } catch (err) { storeReason = isMissingAtoTable(err) ? 'migration_025_missing' : `db_probe_failed:${errorCode(err)}`; }
    let counterStore = createCounterStore?.();
    if (!counterStore) {
      const [{ RedisCounterStore }, redis] = await Promise.all([import('./campaigns/redis-counter-store.js'), import('../../shared/common/redis-client.js')]);
      counterStore = new RedisCounterStore({ getRedis: redis.getRedisClient, isAvailable: redis.isRedisAvailable });
    }
    let graph = null;
    if (!storeReason) {
      if (createGraph) graph = createGraph();
      else if (String(env.GRAPH_BACKEND ?? '').toLowerCase() === 'neo4j') {
        const [{ Neo4jCampaignGraph }, client] = await Promise.all([import('./campaigns/neo4j-graph.js'), import('../../graph/neo4j-client.js')]);
        graph = new Neo4jCampaignGraph({ getDriver: client.getNeo4jDriver });
      } else storeReason = 'graph_backend_not_neo4j';
    }
    const service = mod.createCampaignService({ getDb, secret, counterStore, graph, withStore: !storeReason, log });
    await service.start();
    runtime.ingestion.setCampaigns(service);
    runtime.campaigns = service;
    runtime.campaignsStatus = { enabled: true, reason: storeReason };
    log(`[ato] campaign detection on (counters ${createCounterStore ? 'injected' : 'redis'}, graph ${graph ? graph.kind : `off: ${storeReason}`}, key ${source}; boost changes would-have records only while ATO policies are shadow)`);
  } catch (err) {
    off(`start_failed:${errorCode(err)}`);
  }
}
```

- `stopAtoServices`: before the ingestion stop, `const campaigns = runtime?.campaigns; if (campaigns) { runtime.campaigns = null; runtime.campaignsStatus = { enabled: false, reason: 'stopped' }; await Promise.race([Promise.resolve(campaigns.stop({ timeoutMs: Math.max(0, deadline - Date.now()) })), timeout]); }`.

`cleanup.js` `cleanupRun({ getDb, runId, mailbox = null, graph = null })`: after the Mailpit block:

```js
  if (graph) {
    try { out.neo4j = { deleted: Number(await graph.deleteRun(runId)) || 0, error: null }; } catch (err) { out.neo4j = { deleted: 0, error: errorCode(err) }; }
  }
```

and the header comment gains "With a graph (Neo4j campaign graph) the run's account nodes and orphaned infrastructure nodes are deleted (`neo4j: { deleted, error }`)".

`cli.js` `runSimulatorCli({ ..., createGraph = null })`: a `defaultGraph()` returns `new Neo4jCampaignGraph({ getDriver: getNeo4jDriver })` when `process.env.GRAPH_BACKEND === 'neo4j'`, else null (both imported lazily inside the function); the cleanup line passes `graph: (createGraph ?? defaultGraph)()`; after cleanup, `await closeNeo4j?.()` when the default graph was used (so the CLI exits). Update `USAGE`: "--cleanup RUN … also deletes the run's campaign graph nodes (Neo4j) when GRAPH_BACKEND=neo4j".

Add to `label-wall.test.js` `DETECTION_ENTRIES`: `'services/ato/campaigns/detect.js', 'services/ato/campaigns/neo4j-graph.js', 'services/ato/campaigns/service.js'`.

`.env.example` (ATO block):

```
ATO_CAMPAIGNS=true                       # ATO-4: campaign detection (Redis counters; Neo4j graph job with GRAPH_BACKEND=neo4j and migration 025)
ATO_INFRA_HASH_KEY=                      # optional (>= 32 chars); empty = derived from SAFETY_ADMIN_TOKEN (HKDF). Keys in Redis / Neo4j / ato_campaigns are HMACs.
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npx vitest run backend/services/ato backend/evaluation/shared backend/agents/core/account-security`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add backend/services/ato/campaigns/detect.js backend/services/ato/campaigns/neo4j-graph.js backend/services/ato/campaigns/service.js backend/evaluation/shared/memory-campaign-graph.js backend/services/ato/boot.js backend/services/ato/simulator/cleanup.js backend/services/ato/simulator/cli.js backend/services/ato/__tests__ .env.example
git commit -m "feat(ato): campaign graph job (pure clustering, Neo4j MERGE with keyed ids, memory graph), campaign service, boot and graph cleanup

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---
### Task 10: The campaign boost in prevention (+15, capped at grey) and its measurement on held-out seeds 611–616

**Files:**
- Create: `backend/services/ato/campaigns/boost.js`, `backend/services/ato/__tests__/campaign-boost.test.js`
- Modify: `backend/services/ato/prevention.js:109-172` (`campaign` through `handle` → `_handle` → `_decide`, both decide calls including the deferred one; `onDecision` payload), `backend/services/ato/executor.js:121-129` (record `campaignVersion`, `campaignHits`), `backend/evaluation/ato/replay.js:28-50` (`onBeforeEvent`), `backend/evaluation/ato/prevention-eval.js` (`campaignBoost`, `ring`), `backend/evaluation/ato/prevention-eval-cli.js` (`--campaign-boost`, `--ring`), `backend/evaluation/ato/__tests__/prevention-eval.test.js`, `backend/services/ato/__tests__/label-wall.test.js`

**Interfaces:**
- Consumes: `CAMPAIGN_CONFIG` (Task 8), `CampaignService`, `MemoryCampaignGraph`, `MemoryCounterStore`, `CampaignStore`, `InfraCounters`, `createInfraHasher` (Tasks 7–9), `applyModel` (Task 6), `bandFor`, `BAND_RANK`, `BOOST_SEEDS` (`seeds.js`), `ALL_CAMPAIGN_TYPES`, `RING_CAMPAIGN` (Task 2).
- Produces:
  - `applyCampaign({ band, reasons }, { hits, type, score, bands, config = CAMPAIGN_CONFIG }) -> { band, reasons, campaignVersion, campaignHits }`.
  - `AtoPrevention({ ..., campaignConfig = CAMPAIGN_CONFIG })`; `handle(event, { raw, watchUntil, campaign })`; decisions gain `campaignVersion` and `campaignHits`; `onDecision(event, { band, watched, campaignHits })`.
  - Action records gain `campaignVersion` (null without a hit) and `campaignHits` (kinds, `[]` without a hit).
  - `replayPlan({ ..., onBeforeEvent })` (awaited before each event's ingest).
  - `evaluatePrevention({ ..., campaignBoost = 'off' | 'on', ring = false })`; the report gains `campaigns: { boost, hitEvents, benignHitEvents, attackHitEvents, detected, benignMembers }`; `EVAL_INFRA_SECRET` (a fixed 32+ byte evaluation-only secret).
  - CLI `--campaign-boost off|on|both`, `--ring`.

- [ ] **Step 1: Write the failing tests** — `backend/services/ato/__tests__/campaign-boost.test.js`:

```js
// Plan ATO-4 ruling 15: a declarative, versioned boost for events touching campaign infrastructure: +15, capped at grey
// (never creates high), payout-account changes and payouts with a hit are at least grey; decision-time only (never the paid
// reviewer); in shadow only would-have records change; records carry kinds, never keys.
import { describe, it, expect, vi } from 'vitest';
import { applyCampaign } from '../campaigns/boost.js';
import { CAMPAIGN_CONFIG } from '../campaigns/config.js';
import { AtoPrevention } from '../prevention.js';
import { ACTION_RULES } from '../decide.js';

const bands = { greyFrom: 31, highFrom: 80 };
describe('applyCampaign', () => {
  it('no hit: unchanged and unversioned', () => {
    expect(applyCampaign({ band: 'low', reasons: ['event_low'] }, { hits: [], type: 'LOGIN_SUCCESS', score: 25, bands })).toEqual({ band: 'low', reasons: ['event_low'], campaignVersion: null, campaignHits: [] });
  });
  it('boosts low to grey when score + 15 reaches grey; capped at grey; never high', () => {
    expect(applyCampaign({ band: 'low', reasons: [] }, { hits: ['device'], type: 'LOGIN_SUCCESS', score: 20, bands })).toMatchObject({ band: 'grey', reasons: ['campaign_infra_device', 'campaign_boost'], campaignVersion: 'ato-campaign-v1', campaignHits: ['device'] });
    expect(applyCampaign({ band: 'low', reasons: [] }, { hits: ['ip'], type: 'LOGIN_SUCCESS', score: 10, bands }).band).toBe('low');
    expect(applyCampaign({ band: 'grey', reasons: [] }, { hits: ['ip'], type: 'LOGIN_SUCCESS', score: 79, bands }).band).toBe('grey');
    expect(applyCampaign({ band: 'high', reasons: [] }, { hits: ['ip'], type: 'LOGIN_SUCCESS', score: 90, bands })).toMatchObject({ band: 'high', reasons: ['campaign_infra_ip'] });
  });
  it('a payout-account change or payout with a hit is at least grey; report-only and unknown kinds are ignored', () => {
    for (const type of CAMPAIGN_CONFIG.boost.raiseTypes) expect(applyCampaign({ band: 'low', reasons: [] }, { hits: ['bank'], type, score: 0, bands }).band).toBe('grey');
    expect(applyCampaign({ band: 'low', reasons: [] }, { hits: ['asn', 'email'], type: 'PAYOUT_REQUESTED', score: 0, bands })).toMatchObject({ band: 'low', campaignHits: [] });
  });
});

describe('prevention with campaign hits', () => {
  const event = (over = {}) => ({ eventId: 'AEV-B1', type: 'PAYOUT_REQUESTED', sellerId: 'SLR-B1', sessionId: 'SES-B1', amount: 400, ts: '2026-12-12T10:00:00.000Z', score: { value: 5, band: 'low', bands, factors: [], critical: [], weightsVersion: 'w' }, ...over });
  const make = (reviewer = null) => {
    const executed = [];
    const decided = [];
    const p = new AtoPrevention({ tracker: { advance: async () => ({ stage: 'NONE', score: 0, band: 'low', reasons: [], startedAt: null }) }, executor: { execute: async (x) => { executed.push(x); return { ok: true }; }, status: () => ({}), modeOf: () => ({ mode: 'shadow' }) }, rules: ACTION_RULES, reviewer, log: () => {}, onDecision: (_e, d) => decided.push(d) });
    return { p, executed, decided };
  };
  it('a hit on a payout fires the grey rules with campaign reasons and version; no hit fires nothing', async () => {
    const { p, executed, decided } = make();
    await p.handle(event(), { raw: null, watchUntil: null, campaign: { hits: ['bank'], status: 'ok' } });
    expect(executed.map(x => x.rule.policyId).sort()).toEqual(['TS-ATO-PAYOUT-HOLD', 'TS-ATO-STEP-UP']);
    expect(executed[0].decision).toMatchObject({ effectiveBand: 'grey', campaignVersion: 'ato-campaign-v1', campaignHits: ['bank'], reasonCodes: expect.arrayContaining(['campaign_infra_bank', 'campaign_boost']) });
    expect(JSON.stringify(executed[0].decision)).not.toMatch(/bank:[0-9a-f]{24}/);
    expect(decided[0]).toMatchObject({ band: 'grey', campaignHits: ['bank'] });
    const quiet = make();
    await quiet.p.handle(event({ eventId: 'AEV-B2' }), { raw: null, watchUntil: null });
    expect(quiet.executed).toEqual([]);
  });
  it('the boost never routes an event to the paid reviewer', async () => {
    const reviewer = { enqueue: vi.fn() };
    const { p } = make(reviewer);
    await p.handle(event({ eventId: 'AEV-B3', type: 'LOGIN_SUCCESS', score: { value: 20, band: 'low', bands, factors: [], critical: [], weightsVersion: 'w' } }), { raw: null, watchUntil: null, campaign: { hits: ['device'], status: 'ok' } });
    expect(reviewer.enqueue).not.toHaveBeenCalled();
  });
});
```

Append to `backend/evaluation/ato/__tests__/prevention-eval.test.js`:

```js
describe('campaign boost measurement (plan ATO-4 ruling 15)', () => {
  it('with the ring: the boost leaves benign high unchanged, hits real events, and never stops fewer ring labels', async () => {
    const opts = { seed: 611, posture: 'enforced', sellers: 14, minutes: 60, historyDays: 6, ring: true };
    const off = await evaluatePrevention({ ...opts, campaignBoost: 'off' });
    const on = await evaluatePrevention({ ...opts, campaignBoost: 'on' });
    expect(on.effectiveBands.benignDecided).toBe(off.effectiveBands.benignDecided);
    expect(on.effectiveBands.benignDecided).toBeGreaterThan(0);
    expect(on.effectiveBands.benignHigh).toBe(off.effectiveBands.benignHigh);
    expect(on.campaigns.hitEvents).toBeGreaterThan(0);
    expect(off.campaigns).toMatchObject({ boost: 'off', hitEvents: 0 });
    expect(on.attacks.byType.takeover_ring.labels).toBeGreaterThanOrEqual(2);
    expect(on.attacks.byType.takeover_ring.stoppedBeforeCashout).toBeGreaterThanOrEqual(off.attacks.byType.takeover_ring.stoppedBeforeCashout);
  }, 120000);
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npx vitest run backend/services/ato/__tests__/campaign-boost.test.js backend/evaluation/ato/__tests__/prevention-eval.test.js -t "campaign"`
Expected: FAIL (`boost.js` not found; `campaigns` missing on the report).

- [ ] **Step 3: Implement**

`backend/services/ato/campaigns/boost.js`:

```js
// backend/services/ato/campaigns/boost.js
/** Campaign-infrastructure boost (spec §10; plan ATO-4 ruling 15). Declarative (config/ato-campaign-v1.json, versioned),
 *  label-blind, applied by prevention at decision time only. capBand is validated below high, so the boost can never make
 *  an event high; raiseTypes with a hit are at least grey (the step-up and payout-hold rules fire at grey). */
import { BAND_RANK } from '../../../agents/core/account-security/bands.js';
import { bandFor } from '../../../agents/core/account-security/scorer.js';
import { CAMPAIGN_CONFIG } from './config.js';

export function applyCampaign({ band, reasons }, { hits = [], type, score, bands, config = CAMPAIGN_CONFIG }) {
  const kinds = [...new Set((hits || []).filter(k => config.boost.kinds.includes(k)))].sort();
  if (!kinds.length) return { band, reasons, campaignVersion: null, campaignHits: [] };
  const boosted = bandFor(Math.min(100, (Number(score) || 0) + config.boost.points), false, bands);
  const capped = BAND_RANK[boosted] > BAND_RANK[config.boost.capBand] ? config.boost.capBand : boosted;
  let next = BAND_RANK[capped] > BAND_RANK[band] ? capped : band;
  if (config.boost.raiseTypes.includes(type) && BAND_RANK[next] < BAND_RANK.grey) next = 'grey';
  return { band: next, reasons: [...reasons, ...kinds.map(k => `campaign_infra_${k}`), ...(next !== band ? ['campaign_boost'] : [])], campaignVersion: config.version, campaignHits: kinds };
}
```

`prevention.js`:
- constructor accepts `campaignConfig = CAMPAIGN_CONFIG` (import from `./campaigns/config.js`) and assigns it.
- `handle(event, { raw = null, watchUntil = null, campaign = null } = {})` → `this._handle(event, raw, watchUntil, campaign)`; `_handle(event, raw, watchUntil = null, campaign = null)` passes `campaign` as the 6th argument to both `_decide` calls (the deferred one inside `settledOnce` too).
- `_decide(event, chain, base, review, watched = false, campaign = null)`: the order is watch → campaign → model:

```js
      const watchedEff = applyWatch(effectiveBandOf({ ...base, review }), { watched, type: event.type, score: event.score.value, bands: event.score.bands, config: this.watchConfig });
      const camp = applyCampaign(watchedEff, { hits: campaign?.hits ?? [], type: event.type, score: event.score.value, bands: event.score.bands, config: this.campaignConfig });
      const modelMode = this.executor.modeOf?.(ATO_POLICY_IDS.MODEL)?.mode ?? 'shadow';
      const eff = { ...applyModel(camp, event.model ?? null, { mode: modelMode }), watchVersion: watchedEff.watchVersion, campaignVersion: camp.campaignVersion, campaignHits: camp.campaignHits };
      if (this.onDecision) { try { this.onDecision(event, { band: eff.band, watched, campaignHits: eff.campaignHits }); } catch { /* evaluation hook: never affects a decision */ } }
```

  and the decision gains `campaignVersion: eff.campaignVersion, campaignHits: eff.campaignHits`. The reviewer condition (`effectiveBandOf(base).band === 'grey'`, `prevention.js:134`) is unchanged, so the boost never routes to review.

`executor.js` record, after `model`: `campaignVersion: d.campaignVersion ?? null, campaignHits: Array.isArray(d.campaignHits) ? [...d.campaignHits] : [],`.

`replay.js` `replayPlan({ ..., onBeforeEvent = null })`: in the loop, `if (onBeforeEvent) await onBeforeEvent(value);` before `ingestion.ingest(value)`.

`prevention-eval.js`:

```js
import { createInfraHasher } from '../../agents/core/account-security/infra-hash.js';
import { InfraCounters } from '../../agents/core/account-security/infra-counters.js';
import { CampaignService } from '../../services/ato/campaigns/service.js';
import { CampaignStore } from '../../services/ato/campaigns/store.js';
import { CAMPAIGN_CONFIG } from '../../services/ato/campaigns/config.js';
import { ALL_CAMPAIGN_TYPES } from '../../services/ato/simulator/plan.js';
import { MemoryCounterStore } from '../shared/memory-counter-store.js';
import { MemoryCampaignGraph } from '../shared/memory-campaign-graph.js';

export const CAMPAIGN_BOOST_MODES = Object.freeze(['off', 'on']);
/** Evaluation-only infrastructure secret (never used live; the live secret comes from the environment). */
export const EVAL_INFRA_SECRET = 'ato-evaluation-only-infrastructure-secret-v1';

/** In-process campaign detection for an offline episode: memory counters and graph, the episode's own db, ticks on
 *  simulated time (every graph.intervalMs from activeMinutes before the live window; earlier ticks cannot affect an
 *  ACTIVE campaign). */
export function episodeCampaigns({ plan, config = CAMPAIGN_CONFIG }) {
  let nowMs = Date.parse(plan.windows.liveFrom);
  let service = null;
  const g = config.graph;
  let nextTick = Date.parse(plan.windows.liveFrom) - g.activeMinutes * 60000;
  return {
    attach: ({ getDb, ingestion }) => {
      const hasher = createInfraHasher(EVAL_INFRA_SECRET);
      const counters = new InfraCounters({ store: new MemoryCounterStore(), hasher, config, accountField: 'sellerId' });
      service = new CampaignService({ getDb, counters, hasher, graph: new MemoryCampaignGraph(), store: new CampaignStore({ getDb }), config, clock: () => nowMs, log: () => {} });
      ingestion.setCampaigns(service);
      return service;
    },
    onBeforeEvent: async (value) => {
      const t = Date.parse(value.ts);
      while (service && t >= nextTick) { nowMs = nextTick; await service.tick(); nextTick += g.intervalMs; }
      nowMs = t;
    },
    service: () => service
  };
}
```

`evaluatePrevention({ ..., campaignBoost = 'off', ring = false })`: validate `CAMPAIGN_BOOST_MODES.includes(campaignBoost)`; `const plan = planFor(seed, { sellers, minutes, historyDays, campaigns: ring ? ALL_CAMPAIGN_TYPES : undefined });` (undefined keeps the default); `const campaigns = campaignBoost === 'on' ? episodeCampaigns({ plan }) : null;`; in `beforeIngest`, `if (campaigns) campaigns.attach({ getDb, ingestion });`; pass `onBeforeEvent: campaigns?.onBeforeEvent ?? null` to `replayPlan`; `decisions.push({ eventId: event.eventId, band, campaignHits })` in `onDecision`. Then `summarizePrevention({ plan, db, posture, decisions, watch, campaignBoost })` adds:

```js
  const hitDecisions = (decisions || []).filter(d => d.campaignHits?.length);
  const allCampaigns = rows(db, 'ato_campaigns');
  const campaigns = {
    boost: campaignBoost, hitEvents: hitDecisions.length,
    benignHitEvents: hitDecisions.filter(d => benign(d.eventId)).length, attackHitEvents: hitDecisions.filter(d => !benign(d.eventId)).length,
    detected: allCampaigns.length, benignMembers: allCampaigns.reduce((n, c) => n + c.members.filter(s => !attackedSellers.has(s)).length, 0)
  };
```

and returns it as `campaigns`.

`prevention-eval-cli.js`: `FLAGS` gains `'campaign-boost': 'value', ring: 'boolean'`; parse `const boosts = v['campaign-boost'] === undefined ? ['off'] : v['campaign-boost'] === 'both' ? ['off', 'on'] : [v['campaign-boost']]` (validated against `CAMPAIGN_BOOST_MODES`); loop them inside the posture loop (and the watch loop), passing `campaignBoost` and `ring: v.ring === true`; `mergeReports` sums `campaigns` counts; print `  campaigns (boost=${b}): hit events ${hitEvents} (benign ${benignHitEvents}, attack ${attackHitEvents}), detected ${detected}, benign members ${benignMembers}` and, when present, `takeover_ring` stopped-before-cash-out. `USAGE` gains `[--campaign-boost off|on|both] [--ring]`.

Add `'services/ato/campaigns/boost.js'` to `DETECTION_ENTRIES`.

- [ ] **Step 4: Run the tests and the measurement**

Run: `npx vitest run backend/services/ato backend/evaluation/ato`
Expected: PASS.

Then the measurement (free, offline; held-out seeds 611–616 never used before; ruling 15):

Run: `npm run ato:evaluate-prevention -- --seeds 611,612,613,614,615,616 --posture both --ring --campaign-boost both`
Expected:
- benign high identical for boost off and on (both postures);
- benign grey, would-be / applied step-ups per 1,000 benign logins and holds no lower with the boost on;
- `takeover_ring` stopped before cash-out (enforced) no lower with the boost on;
- campaign hit events > 0, with benign hit events reported (the bait and any shared office or VPN infrastructure).

Paste the printed blocks into the task report (15b copies them into CLAUDE.md).

- [ ] **Step 5: Commit**

```bash
git add backend/services/ato/campaigns/boost.js backend/services/ato/prevention.js backend/services/ato/executor.js backend/evaluation/ato/replay.js backend/evaluation/ato/prevention-eval.js backend/evaluation/ato/prevention-eval-cli.js backend/evaluation/ato/__tests__/prevention-eval.test.js backend/services/ato/__tests__/campaign-boost.test.js backend/services/ato/__tests__/label-wall.test.js
git commit -m "feat(ato): campaign-infrastructure boost (ato-campaign-v1, +15 capped at grey) and its measurement on held-out seeds 611-616

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---
### Task 11: The isolated benchmark — four configurations (plus a no-campaign row) on fresh seeds 601–606, ONNX in process, Triton parity, paid agent configurations capped

**Files:**
- Create: `backend/evaluation/ato/benchmark.js`, `backend/evaluation/ato/benchmark-cli.js`, `backend/evaluation/ato/__tests__/benchmark.test.js`, `backend/evaluation/ato/reports/benchmark/.gitkeep`
- Modify: `backend/evaluation/ato/prevention-eval.js:30-51` (export `EVAL_CONTROLS`; `privateRegistry({ posture, overrides })`), `package.json` (script `ato:benchmark`)

**Interfaces:**
- Consumes: `replayPlan` (`capture`, `onBeforeEvent`), `planFor`, `privateRegistry`, `summarizePrevention`, `episodeCampaigns`, `EVAL_CONTROLS` (Task 10), `createAtoPrevention`, `createStepUpResponder`, `ModelScorer`, `lookupBackend`, `loadModelMeta` (Task 5), `createInferenceClient` (Task 5), `toModelVector`, `ATO_WEIGHTS`, `KILL_CHAIN_CONFIG`, `ACTION_RULES`, `CAMPAIGN_CONFIG`, `FEATURES_VERSION`, `BENCHMARK_SEEDS`, `BENCHMARK_ANCHOR`, `ALL_CAMPAIGN_TYPES`, `ATO_POLICY_IDS`; paid path only: `ATODetectionAgent` (`ato-detection-agent.js:80`), `createSessionTimelineTool` (`session-timeline.js:38`), `GreyZoneReviewer`, `REVIEW_DEFAULTS`, `trackerCostProbe` (`review.js:44,62,208`), `SafetyBudget`, `SafetyRateLimiter`.
- Produces:
  - `CONFIGS` (`rules`, `rules_no_campaign`, `rules_model`, `rules_agent`, `all`), `DEFAULT_CONFIGS = ['rules','rules_no_campaign','rules_model']`, `PAID_CONFIGS`, `MAX_USD_PER_RUN = 1.5`, `BENCHMARK_DEFAULTS`, `REPORTS_DIR`, `BENCHMARK_GENERATOR = 'ato-benchmark-v1'`.
  - `scoreWithOnnx(rows) -> Map<eventId, p>`, `scoreWithTriton(rows, { client }) -> Promise<Map>`, `captureVectors(plan) -> Promise<rows>`, `summarizeEpisode({ plan, db, spendUsd })`, `aggregate(summaries)`, `runBenchmark({ seeds, configs, model, tritonParity, maxUsd, write, reportsDir, scoreVectors, tritonClient, agentFactory, episode, log }) -> Promise<report>`.
  - Report shape (stored and served): `{ reportId, generator, createdAt, seeds, anchor, episode, frozen: { weightsVersion, featuresVersion, killChainVersion, actionRulesVersion, campaignVersion, modelVersion, modelSha256, modelBands, bands }, modelSource, tritonParity: { maxAbsDiff, n } | null, configs: { <name>: { detection: { byType: { <attackType>: { labels, detected, rate, firstActionStages: { <stage>: n }, ttdSeconds: { median, p90 } } }, accountTakeover: { labels, detected, rate } }, cashout: { labels, withCashout, stoppedBeforeCashout }, payoutHeldUsd, attackPayoutUsd, friction: { stepUpsPer1000BenignLogins, benignStepUps, benignHolds, benignHeldUsd }, falseLockRecommendations, campaigns: { groundTruth, detected, meanJaccard, falseCampaigns, benignMembers, ttdMinutesMedian } | null, model: { scoredEvents, unscoredEvents } | null, spendUsd } }, limitations: string[] }`.

- [ ] **Step 1: Write the failing tests** — `backend/evaluation/ato/__tests__/benchmark.test.js`:

```js
// Plan ATO-4 ruling 17 / R4: the benchmark runs fresh seeded episodes on private in-memory state with a frozen
// configuration; model configs read precomputed ONNX probabilities by event id (every scored event covered); paid agent
// configs are refused without --max-usd and above the cap; reports carry counts and rates only; writing is opt-in.
import { describe, it, expect, vi } from 'vitest';
import { mkdtempSync, readFileSync, readdirSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { runBenchmark, CONFIGS, DEFAULT_CONFIGS, MAX_USD_PER_RUN } from '../benchmark.js';
import { BENCHMARK_SEEDS, TRAINING_SPLITS, BOOST_SEEDS, CALIBRATION_SEEDS_USED } from '../seeds.js';

const episode = { sellers: 14, minutes: 60, historyDays: 6 };
const allHigh = (rows) => new Map(rows.map(r => [r.id, 0.99]));

describe('runBenchmark (offline, free)', () => {
  it('benchmark seeds are disjoint from calibration, training and boost seeds', () => {
    const others = new Set([...CALIBRATION_SEEDS_USED, ...Object.values(TRAINING_SPLITS).flatMap(s => s.seeds), ...BOOST_SEEDS]);
    expect(BENCHMARK_SEEDS.filter(s => others.has(s))).toEqual([]);
  });
  it('runs the default configurations with a frozen config and a raise-only model', async () => {
    const r = await runBenchmark({ seeds: [9201], configs: DEFAULT_CONFIGS, scoreVectors: allHigh, episode, write: false, log: () => {} });
    expect(Object.keys(r.configs)).toEqual(DEFAULT_CONFIGS);
    expect(r.frozen).toMatchObject({ weightsVersion: 'ato-weights-v4', featuresVersion: 'ato-features-v2', killChainVersion: 'kill-chain-v2', campaignVersion: 'ato-campaign-v1', modelVersion: 'ato-risk-v1' });
    expect(r.frozen.modelSha256).toMatch(/^[0-9a-f]{64}$/);
    const rules = r.configs.rules;
    const model = r.configs.rules_model;
    expect(model.model).toMatchObject({ unscoredEvents: 0 });
    expect(model.model.scoredEvents).toBeGreaterThan(0);
    for (const [t, v] of Object.entries(rules.detection.byType)) expect(model.detection.byType[t].detected).toBeGreaterThanOrEqual(v.detected);   // raise-only
    expect(model.friction.benignStepUps).toBeGreaterThanOrEqual(rules.friction.benignStepUps);
    expect(r.configs.rules_no_campaign.campaigns).toBeNull();
    expect(rules.campaigns.groundTruth).toBeGreaterThanOrEqual(1);
    expect(rules.detection.byType.takeover_ring.labels).toBeGreaterThanOrEqual(2);
    expect(rules.spendUsd).toBe(0);
    expect(r.reportId).toMatch(/^ato-benchmark-\d{8}-[0-9a-f]{8}$/);
    expect(JSON.stringify(r)).not.toMatch(/SLR-|AEV-|SES-|ACX-|CMP-|GT-|btok_|@example\.test/);
  }, 180000);
  it('refuses paid configurations without --max-usd and above the cap; never calls the agent factory then', async () => {
    const agentFactory = vi.fn();
    await expect(runBenchmark({ seeds: [9202], configs: ['rules_agent'], episode, agentFactory, log: () => {} })).rejects.toMatchObject({ code: 'paid_config_requires_max_usd' });
    await expect(runBenchmark({ seeds: [9202], configs: ['all'], maxUsd: MAX_USD_PER_RUN + 0.01, episode, agentFactory, scoreVectors: allHigh, log: () => {} })).rejects.toMatchObject({ code: 'max_usd_above_cap' });
    await expect(runBenchmark({ seeds: [9202], configs: ['nope'], episode, log: () => {} })).rejects.toMatchObject({ code: 'unknown_config' });
    expect(agentFactory).not.toHaveBeenCalled();
    expect(Object.keys(CONFIGS)).toEqual(['rules', 'rules_no_campaign', 'rules_model', 'rules_agent', 'all']);
  });
  it('the agent path is wired through the injected factory (a free stub here) and its spend is reported', async () => {
    const reviewer = { enqueue: (job, onSettled) => { void onSettled({ status: 'done', verdict: 'ALLOW', reason: null }); }, status: () => ({ chargedUsd: 0.04, queued: 0, inFlight: 0 }), stop: async () => {} };
    const agentFactory = vi.fn(async () => reviewer);
    const r = await runBenchmark({ seeds: [9203], configs: ['rules_agent'], maxUsd: 0.05, episode, agentFactory, log: () => {} });
    expect(agentFactory).toHaveBeenCalledWith(expect.objectContaining({ getDb: expect.any(Function), budget: expect.anything() }));
    expect(r.configs.rules_agent.spendUsd).toBeCloseTo(0.04, 6);
  }, 120000);
  it('write: one file per run in the reports directory, identical to the returned report', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'ato-bench-'));
    const r = await runBenchmark({ seeds: [9204], configs: ['rules'], episode, write: true, reportsDir: dir, log: () => {} });
    expect(readdirSync(dir)).toEqual([`${r.reportId}.json`]);
    expect(JSON.parse(readFileSync(path.join(dir, `${r.reportId}.json`), 'utf8'))).toEqual(r);
  }, 120000);
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npx vitest run backend/evaluation/ato/__tests__/benchmark.test.js`
Expected: FAIL (`benchmark.js` not found).

- [ ] **Step 3: Implement**

`prevention-eval.js`: `export const EVAL_CONTROLS = …` (it is module-private today, `prevention-eval.js:31`); `privateRegistry({ posture, overrides = {} })` registers each policy with `overrides[def.policyId] ?? (posture === 'enforced' ? 'block' : 'shadow')`. (With `TS-ATO-MODEL` in the pack since Task 6, the enforced posture of `evaluatePrevention` would put the model at block, but `evaluatePrevention` attaches no model scorer, so nothing changes there; the benchmark sets it explicitly.)

`backend/evaluation/ato/benchmark.js`:

```js
// backend/evaluation/ato/benchmark.js
/**
 * ATO benchmark (spec §10; plan ATO-4 ruling 17; R4). For each held-out seed (601-606, fresh) a seeded plan with all five
 * campaigns and takeover_ring is replayed through the REAL ingestion + prevention on a private in-memory db, with a private
 * registry at the enforced posture (the four action policies at block), private kill-switch-off controls, the simulator
 * step-up responder and in-process campaign detection. Frozen configuration (versions recorded). Configurations:
 *   rules (TS-ATO-MODEL shadow) | rules_no_campaign (no campaign detection) | rules_model (TS-ATO-MODEL block, raise-only)
 *   | rules_agent (grey-zone agent, PAID) | all (model + agent, PAID).
 * Model probabilities come from the committed ONNX file scored in process (Python onnxruntime) or, for the controller,
 * from Triton; --triton-parity compares both. Paid configurations need --max-usd (<= 1.5) and use one private in-memory
 * budget for the whole run (never the shared review partition) and a fresh agent whose session-timeline tool reads the
 * episode db. Reports hold counts and rates only. Only the metric layer reads ground truth.
 */
import { spawnSync } from 'child_process';
import { createHash, randomBytes } from 'crypto';
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { FEATURES_VERSION } from '../../agents/core/account-security/features.js';
import { toModelVector } from '../../agents/core/account-security/model-vector.js';
import { createAtoPrevention } from '../../services/ato/prevention.js';
import { createStepUpResponder } from '../../services/ato/simulator/step-up-responder.js';
import { ALL_CAMPAIGN_TYPES } from '../../services/ato/simulator/plan.js';
import { ATO_POLICY_IDS } from '../../services/ato/policies/ato-pack.js';
import { ATO_WEIGHTS } from '../../services/ato/scoring.js';
import { KILL_CHAIN_CONFIG } from '../../services/ato/kill-chain.js';
import { ACTION_RULES } from '../../services/ato/decide.js';
import { CAMPAIGN_CONFIG } from '../../services/ato/campaigns/config.js';
import { loadModelMeta } from '../../services/ato/model/model-meta.js';
import { ModelScorer, lookupBackend } from '../../services/ato/model/model-scorer.js';
import { replayPlan, REPLAY_BANDS } from './replay.js';
import { planFor, ACCOUNT_TAKEOVER_TYPES } from './datasets.js';
import { privateRegistry, summarizePrevention, episodeCampaigns, EVAL_CONTROLS } from './prevention-eval.js';
import { BENCHMARK_SEEDS, BENCHMARK_ANCHOR } from './seeds.js';

export const BENCHMARK_GENERATOR = 'ato-benchmark-v1';
export const CONFIGS = Object.freeze({
  rules: Object.freeze({ model: false, agent: false, campaigns: true }),
  rules_no_campaign: Object.freeze({ model: false, agent: false, campaigns: false }),
  rules_model: Object.freeze({ model: true, agent: false, campaigns: true }),
  rules_agent: Object.freeze({ model: false, agent: true, campaigns: true }),
  all: Object.freeze({ model: true, agent: true, campaigns: true })
});
export const DEFAULT_CONFIGS = Object.freeze(['rules', 'rules_no_campaign', 'rules_model']);
export const PAID_CONFIGS = new Set(['rules_agent', 'all']);
export const MAX_USD_PER_RUN = 1.5;
export const BENCHMARK_DEFAULTS = Object.freeze({ sellers: 30, minutes: 60, historyDays: 14 });
export const REPORTS_DIR = fileURLToPath(new URL('./reports/benchmark', import.meta.url));
const ONNX_PATH = fileURLToPath(new URL('../../ml-training/model-repository/ato-risk-v1/1/model.onnx', import.meta.url));
const SCORER_PY = fileURLToPath(new URL('../../ml-training/ato/ato_score_onnx.py', import.meta.url));
const LIMITATIONS = Object.freeze([
  'Simulated traffic only; per-type numbers rest on a few labels per seed (6 seeds: about 6 labels per takeover type).',
  'Enforced posture in a private copy: every ATO action policy at block. Live policies stay in shadow.',
  'The plan has no defences: attacker events after a stop still arrive and count as prevented.',
  "Agent configurations: the agent's legacy tools read live ato_events and see nothing for synthetic sellers; only get_session_timeline reads the episode.",
  'Push step-up does not stop MFA fatigue (the victim already approves pushes).'
]);
const err = (code, message) => Object.assign(new Error(message), { code });
const rows = (db, t) => [...(db.tables.get(t)?.values() || [])].map(r => r.data);
const round = (x, d = 4) => (x === null || x === undefined ? null : Math.round(x * 10 ** d) / 10 ** d);

export function scoreWithOnnx(rowsIn, { python = 'python3', model = ONNX_PATH } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'ato-onnx-'));
  try {
    const inp = path.join(dir, 'in.jsonl');
    const out = path.join(dir, 'out.jsonl');
    writeFileSync(inp, rowsIn.map(r => JSON.stringify({ id: r.id, vector: r.vector })).join('\n') + '\n');
    const r = spawnSync(python, [SCORER_PY, '--model', model, '--in', inp, '--out', out], { encoding: 'utf8', timeout: 300000 });
    if (r.status !== 0) throw err('onnx_scoring_failed', `ONNX scoring exited with status ${r.status}`);
    return new Map(readFileSync(out, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)).map(o => [o.id, o.p]));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function scoreWithTriton(rowsIn, { client, batch = 256 }) {
  const out = new Map();
  for (let i = 0; i < rowsIn.length; i += batch) {
    const chunk = rowsIn.slice(i, i + batch);
    const r = await client.infer(chunk.map(x => x.vector));
    if (!r.ok) throw err(`triton_${r.reason}`, `Triton scoring failed: ${r.reason}`);
    chunk.forEach((x, j) => out.set(x.id, r.probs[j]));
  }
  return out;
}

/** Pass 1: every scored event's model vector (features never depend on the model, so pass 2 sees the same events). */
export async function captureVectors(plan) {
  const out = [];
  await replayPlan({ plan, weights: ATO_WEIGHTS, bands: REPLAY_BANDS, capture: (id, f) => out.push({ id, vector: toModelVector(f.signal) }) });
  return out;
}

const planOf = (seed, episode) => planFor(seed, { ...BENCHMARK_DEFAULTS, ...episode, anchor: BENCHMARK_ANCHOR, campaigns: ALL_CAMPAIGN_TYPES });

async function runEpisode({ plan, seed, config, probs, meta, agentFactory, budget, maxUsd }) {
  const cfg = CONFIGS[config];
  const registry = await privateRegistry({ posture: 'enforced', overrides: { [ATO_POLICY_IDS.MODEL]: cfg.model ? 'block' : 'shadow' } });
  const responder = createStepUpResponder({ labels: plan.labels, seed });
  const clock = () => Date.parse(plan.windows.anchor);
  const campaigns = cfg.campaigns ? episodeCampaigns({ plan }) : null;
  let prevention = null;
  let reviewer = null;
  const { db } = await replayPlan({
    plan, weights: ATO_WEIGHTS, bands: REPLAY_BANDS, clock, onBeforeEvent: campaigns?.onBeforeEvent ?? null,
    beforeIngest: async ({ getDb, ingestion }) => {
      if (cfg.model) ingestion.setModel(new ModelScorer({ meta, backend: lookupBackend(probs), timeoutMs: 1000 }));
      if (campaigns) campaigns.attach({ getDb, ingestion });
      if (cfg.agent) reviewer = await agentFactory({ getDb, budget, maxUsd });
      prevention = createAtoPrevention({
        getDb, getRegistry: () => registry, getAudit: () => null, getControls: () => EVAL_CONTROLS, reviewer, clock, log: () => {},
        onChallengeIssued: async (challenge) => {
          const { outcome, delayMs } = responder.respond(challenge);
          await prevention.stepUp.resolve(challenge.challengeId, outcome, new Date(Date.parse(challenge.issuedAt) + delayMs).toISOString());
        }
      });
      ingestion.setPrevention(prevention);
    }
  });
  await prevention.stop({ timeoutMs: cfg.agent ? 900000 : 5000 });   // deferred reviews settle before the metrics
  return { db, spendUsd: reviewer?.status?.()?.chargedUsd ?? 0, withCampaigns: Boolean(campaigns), withModel: cfg.model };
}

/** The metric layer (the only place ground truth is read). */
export function summarizeEpisode({ plan, db, spendUsd = 0, withCampaigns = true, withModel = false }) {
  const base = summarizePrevention({ plan, db, posture: 'enforced' });
  const actions = rows(db, 'ato_actions');
  const events = new Map(plan.events.map(e => [e.eventId, e]));
  const byType = {};
  for (const l of plan.labels) {
    const t = (byType[l.attackType] ||= { labels: 0, detected: 0, firstActionStages: {}, ttd: [] });
    t.labels++;
    const mine = new Set(l.eventIds);
    const acts = actions.filter(a => mine.has(a.eventId)).sort((a, b) => a.ts.localeCompare(b.ts));
    if (!acts.length) continue;
    t.detected++;
    t.firstActionStages[acts[0].killChainStage] = (t.firstActionStages[acts[0].killChainStage] || 0) + 1;
    const first = l.eventIds.map(id => events.get(id)?.ts).filter(Boolean).sort()[0];
    t.ttd.push((Date.parse(acts[0].ts) - Date.parse(first)) / 1000);
  }
  let campaigns = null;
  if (withCampaigns) {
    const detected = rows(db, 'ato_campaigns');
    const attacked = new Set(plan.labels.map(l => l.sellerId));
    const gt = new Map();
    for (const l of plan.labels) { if (!gt.has(l.campaignId)) gt.set(l.campaignId, { members: new Set(), first: null }); const g = gt.get(l.campaignId); g.members.add(l.sellerId); const f = l.eventIds.map(id => events.get(id)?.ts).filter(Boolean).sort()[0]; if (!g.first || f < g.first) g.first = f; }
    const multi = [...gt.values()].filter(g => g.members.size >= 2);
    const jac = (a, b) => { const inter = [...a].filter(x => b.has(x)).length; return inter / new Set([...a, ...b]).size; };
    const best = multi.map(g => detected.map(c => ({ c, j: jac(g.members, new Set(c.members)) })).sort((x, y) => y.j - x.j)[0] ?? null);
    campaigns = {
      groundTruth: multi.length, detected: detected.length,
      meanJaccard: multi.length ? round(best.reduce((s, b) => s + (b?.j ?? 0), 0) / multi.length) : null,
      falseCampaigns: detected.filter(c => c.members.filter(s => attacked.has(s)).length * 2 < c.members.length).length,
      benignMembers: detected.reduce((n, c) => n + c.members.filter(s => !attacked.has(s)).length, 0),
      ttdMinutes: best.map((b, i) => (b && b.j > 0 ? (Date.parse(b.c.detectedAt) - Date.parse(multi[i].first)) / 60000 : null)).filter(x => x !== null)
    };
  }
  const scored = rows(db, 'auth_events').filter(e => e.score);
  return {
    byType, cashout: base.attacks.accountTakeover, payoutHeldUsd: base.attacks.heldUsd, attackPayoutUsd: base.attacks.attackPayoutUsd,
    benignLogins: base.benignLogins, friction: base.friction, falseLockRecommendations: base.friction.falseLockCases, campaigns,
    model: withModel ? { scoredEvents: scored.filter(e => e.model?.status === 'ok').length, unscoredEvents: scored.filter(e => e.model?.status !== 'ok').length } : null,
    spendUsd, ringCashout: base.attacks.byType.takeover_ring ?? null
  };
}

export function aggregate(summaries) {
  const out = { detection: { byType: {}, accountTakeover: { labels: 0, detected: 0, rate: null } }, cashout: { labels: 0, withCashout: 0, stoppedBeforeCashout: 0 }, payoutHeldUsd: 0, attackPayoutUsd: 0,
    friction: { stepUpsPer1000BenignLogins: null, benignStepUps: 0, benignHolds: 0, benignHeldUsd: 0 }, falseLockRecommendations: 0, campaigns: null, model: null, spendUsd: 0 };
  let benignLogins = 0;
  const ttd = {};
  const camp = [];
  for (const s of summaries) {
    for (const [t, v] of Object.entries(s.byType)) {
      const m = (out.detection.byType[t] ||= { labels: 0, detected: 0, rate: null, firstActionStages: {}, ttdSeconds: null });
      m.labels += v.labels; m.detected += v.detected;
      for (const [st, n] of Object.entries(v.firstActionStages)) m.firstActionStages[st] = (m.firstActionStages[st] || 0) + n;
      (ttd[t] ||= []).push(...v.ttd);
    }
    for (const k of Object.keys(out.cashout)) out.cashout[k] += s.cashout[k] ?? 0;
    out.payoutHeldUsd += s.payoutHeldUsd; out.attackPayoutUsd += s.attackPayoutUsd;
    benignLogins += s.benignLogins;
    out.friction.benignStepUps += s.friction.benignStepUps; out.friction.benignHolds += s.friction.benignHolds; out.friction.benignHeldUsd += s.friction.benignHeldUsd;
    out.falseLockRecommendations += s.falseLockRecommendations;
    out.spendUsd += s.spendUsd;
    if (s.campaigns) camp.push(s.campaigns);
    if (s.model) out.model = { scoredEvents: (out.model?.scoredEvents ?? 0) + s.model.scoredEvents, unscoredEvents: (out.model?.unscoredEvents ?? 0) + s.model.unscoredEvents };
  }
  for (const [t, m] of Object.entries(out.detection.byType)) {
    m.rate = m.labels ? round(m.detected / m.labels) : null;
    const sorted = [...(ttd[t] || [])].sort((a, b) => a - b);
    const n = sorted.length;
    m.ttdSeconds = n ? { median: sorted[Math.floor((n - 1) / 2)], p90: sorted[Math.min(n - 1, Math.ceil(0.9 * n) - 1)] } : null;
    if (ACCOUNT_TAKEOVER_TYPES.includes(t)) { out.detection.accountTakeover.labels += m.labels; out.detection.accountTakeover.detected += m.detected; }
  }
  const at = out.detection.accountTakeover;
  at.rate = at.labels ? round(at.detected / at.labels) : null;
  out.friction.stepUpsPer1000BenignLogins = benignLogins ? round((out.friction.benignStepUps / benignLogins) * 1000, 2) : null;
  if (camp.length) {
    const minutes = camp.flatMap(c => c.ttdMinutes).sort((a, b) => a - b);
    const gt = camp.reduce((n, c) => n + c.groundTruth, 0);
    out.campaigns = { groundTruth: gt, detected: camp.reduce((n, c) => n + c.detected, 0), meanJaccard: gt ? round(camp.reduce((s, c) => s + (c.meanJaccard ?? 0) * c.groundTruth, 0) / gt) : null,
      falseCampaigns: camp.reduce((n, c) => n + c.falseCampaigns, 0), benignMembers: camp.reduce((n, c) => n + c.benignMembers, 0), ttdMinutesMedian: minutes.length ? minutes[Math.floor((minutes.length - 1) / 2)] : null };
  }
  out.spendUsd = round(out.spendUsd, 6);
  out.payoutHeldUsd = round(out.payoutHeldUsd, 2);
  out.attackPayoutUsd = round(out.attackPayoutUsd, 2);
  return out;
}

/** Paid path (controller only): a fresh ATO agent whose session-timeline tool reads the episode db, behind a reviewer that
 *  draws on the run's one private in-memory budget. */
export async function createBenchmarkReviewer({ getDb, budget, maxUsd }) {
  const [{ ATODetectionAgent }, { createSessionTimelineTool }, review, { SafetyRateLimiter }] = await Promise.all([
    import('../../agents/specialized/ato-detection-agent.js'), import('../../agents/specialized/session-timeline.js'),
    import('../../services/ato/review.js'), import('../../agents/core/safety/llm-rate-limiter.js')
  ]);
  const agent = new ATODetectionAgent();
  await new Promise(r => setImmediate(r));   // the constructor's registerTools() is async (ato-detection-agent.js:101)
  agent.registerTool('get_session_timeline', 'Session timeline from the identity layer (benchmark episode)', createSessionTimelineTool({ getDb }));
  return new review.GreyZoneReviewer({ getAgent: () => agent, budget, limiter: new SafetyRateLimiter({ perMinute: review.REVIEW_DEFAULTS.callsPerMinute }), costProbe: review.trackerCostProbe(), config: { ...review.REVIEW_DEFAULTS, maxPerHour: 40, dailyBudgetUsd: maxUsd }, log: () => {} });
}

export async function runBenchmark({ seeds = BENCHMARK_SEEDS, configs = DEFAULT_CONFIGS, model = 'onnx', tritonParity = false, maxUsd = 0, write = false, reportsDir = REPORTS_DIR, scoreVectors = null, tritonClient = null, agentFactory = createBenchmarkReviewer, episode = BENCHMARK_DEFAULTS, log = console.log, now = () => new Date() } = {}) {
  const bad = configs.filter(c => !Object.hasOwn(CONFIGS, c));
  if (bad.length) throw err('unknown_config', `unknown configuration(s): ${bad.join(',')}`);
  const paid = configs.some(c => PAID_CONFIGS.has(c));
  if (paid && !(Number(maxUsd) > 0)) throw err('paid_config_requires_max_usd', 'rules_agent / all are paid: pass --max-usd (controller only)');
  if (Number(maxUsd) > MAX_USD_PER_RUN) throw err('max_usd_above_cap', `--max-usd must be <= ${MAX_USD_PER_RUN}`);
  if (!['onnx', 'triton'].includes(model)) throw err('unknown_model_source', '--model must be onnx or triton');
  if ((model === 'triton' || tritonParity) && !tritonClient) throw err('triton_client_required', 'Triton scoring needs a client (TRITON_URL)');
  const meta = loadModelMeta();
  let budget = null;
  if (paid) {
    const { SafetyBudget } = await import('../../agents/core/safety/budget.js');
    budget = new SafetyBudget({ dailyCapUsd: Number(maxUsd), redisProvider: () => null, keyPrefix: `safety:spend:ato-bench-${randomBytes(3).toString('hex')}`, defaultCapUsd: Number(maxUsd) });
  }
  const perConfig = Object.fromEntries(configs.map(c => [c, []]));
  let parity = null;
  for (const seed of seeds) {
    const plan = planOf(seed, episode);
    let probs = null;
    if (configs.some(c => CONFIGS[c].model)) {
      const vecs = await captureVectors(plan);
      const viaOnnx = () => (scoreVectors ?? scoreWithOnnx)(vecs);
      probs = model === 'onnx' ? await viaOnnx() : await scoreWithTriton(vecs, { client: tritonClient });
      if (tritonParity) {
        const [a, b] = model === 'onnx' ? [probs, await scoreWithTriton(vecs, { client: tritonClient })] : [await viaOnnx(), probs];
        const diff = Math.max(0, ...vecs.map(v => Math.abs(a.get(v.id) - b.get(v.id))));
        parity = { maxAbsDiff: Math.max(parity?.maxAbsDiff ?? 0, diff), n: (parity?.n ?? 0) + vecs.length };
        if (diff > 1e-5) throw err('triton_parity_failed', `Triton and ONNX differ by ${diff}`);
      }
    }
    for (const c of configs) {
      const ep = await runEpisode({ plan, seed, config: c, probs, meta, agentFactory, budget, maxUsd: Number(maxUsd) });
      perConfig[c].push(summarizeEpisode({ plan, db: ep.db, spendUsd: ep.spendUsd, withCampaigns: ep.withCampaigns, withModel: ep.withModel }));
      log(`[benchmark] seed ${seed} ${c} done`);
    }
  }
  const agg = Object.fromEntries(configs.map(c => [c, aggregate(perConfig[c])]));
  const frozen = { weightsVersion: ATO_WEIGHTS.version, featuresVersion: FEATURES_VERSION, killChainVersion: KILL_CHAIN_CONFIG.version, actionRulesVersion: ACTION_RULES.version, campaignVersion: CAMPAIGN_CONFIG.version, modelVersion: meta.version, modelSha256: meta.sha256, modelBands: { ...meta.bands }, bands: { ...REPLAY_BANDS } };
  const createdAt = now().toISOString();
  const digest = createHash('sha256').update(JSON.stringify({ seeds, episode, frozen, configs: agg })).digest('hex').slice(0, 8);
  const report = { reportId: `ato-benchmark-${createdAt.slice(0, 10).replace(/-/g, '')}-${digest}`, generator: BENCHMARK_GENERATOR, createdAt, seeds: [...seeds], anchor: BENCHMARK_ANCHOR, episode: { ...BENCHMARK_DEFAULTS, ...episode }, frozen, modelSource: configs.some(c => CONFIGS[c].model) ? model : null, tritonParity: parity, configs: agg, limitations: [...LIMITATIONS] };
  if (write) { mkdirSync(reportsDir, { recursive: true }); writeFileSync(path.join(reportsDir, `${report.reportId}.json`), `${JSON.stringify(report, null, 1)}\n`); }
  return report;
}
```

(`summarizeEpisode` returns `ringCashout` for the CLI printout only; `aggregate` does not copy it, so the stored report has the `configs.<name>` shape listed under Interfaces.)

`backend/evaluation/ato/benchmark-cli.js`:

```js
// backend/evaluation/ato/benchmark-cli.js — npm run ato:benchmark (plan ATO-4 ruling 17). Free by default (ONNX in process);
// --model triton / --triton-parity need TRITON_URL (controller); rules_agent / all are PAID and need --max-usd (<= 1.5).
import 'dotenv/config';
import path from 'path';
import { fileURLToPath } from 'url';
import { parseFlags } from '../safety/classifier/cli-args.js';
import { createInferenceClient } from '../../agents/core/account-security/inference-client.js';
import { loadModelMeta } from '../../services/ato/model/model-meta.js';
import { runBenchmark, DEFAULT_CONFIGS } from './benchmark.js';
import { BENCHMARK_SEEDS } from './seeds.js';

export const USAGE = `Usage: npm run ato:benchmark -- [--seeds 601,...,606] [--configs rules,rules_no_campaign,rules_model] [--model onnx|triton] [--triton-parity] [--max-usd 0] [--write]
  configs: rules, rules_no_campaign, rules_model, rules_agent (PAID), all (PAID)
  Free unless a PAID configuration is named; paid runs need --max-usd (<= 1.5; one private budget for the run; controller only).
  --write stores the report under backend/evaluation/ato/reports/benchmark/ (the ATO Benchmark page reads it).`;
const FLAGS = Object.freeze({ seeds: 'value', configs: 'value', model: 'value', 'triton-parity': 'boolean', 'max-usd': 'value', write: 'boolean' });

export async function runBenchmarkCli({ argv = process.argv, env = process.env, log = console.log } = {}) {
  const parsed = parseFlags(argv.slice(2), FLAGS);
  if (parsed.help) { log(USAGE); return 0; }
  const v = parsed.values;
  const seeds = v.seeds === undefined ? [...BENCHMARK_SEEDS] : v.seeds.split(',').map(s => Number(s.trim()));
  if (seeds.some(s => !Number.isInteger(s))) throw new Error('--seeds must be integers');
  const configs = v.configs === undefined ? [...DEFAULT_CONFIGS] : v.configs.split(',').map(s => s.trim()).filter(Boolean);
  const model = v.model ?? 'onnx';
  const maxUsd = v['max-usd'] === undefined ? 0 : Number(v['max-usd']);
  let tritonClient = null;
  if (model === 'triton' || v['triton-parity']) {
    if (!env.TRITON_URL) throw new Error('TRITON_URL is not set');
    const meta = loadModelMeta();
    tritonClient = createInferenceClient({ baseUrl: env.TRITON_URL, model: meta.modelName, output: meta.output.name, positiveIndex: meta.output.positiveIndex, timeoutMs: 5000 });
  }
  const r = await runBenchmark({ seeds, configs, model, tritonParity: v['triton-parity'] === true, maxUsd, write: v.write === true, tritonClient, log });
  log(`${r.reportId} (${r.seeds.join(',')}; frozen ${r.frozen.weightsVersion}, ${r.frozen.modelVersion} ${r.frozen.modelSha256.slice(0, 12)})${r.tritonParity ? `; Triton parity max |dp| ${r.tritonParity.maxAbsDiff} over ${r.tritonParity.n}` : ''}`);
  for (const [name, c] of Object.entries(r.configs)) {
    log(`${name}: takeovers detected ${c.detection.accountTakeover.detected}/${c.detection.accountTakeover.labels}; stopped before cash-out ${c.cashout.stoppedBeforeCashout}/${c.cashout.withCashout}; held $${c.payoutHeldUsd} of $${c.attackPayoutUsd}; step-ups/1k benign logins ${c.friction.stepUpsPer1000BenignLogins}; false lock recommendations ${c.falseLockRecommendations}; spend $${c.spendUsd}`);
    for (const [t, m] of Object.entries(c.detection.byType)) log(`  ${t}: ${m.detected}/${m.labels} (${m.rate}); first action stages ${JSON.stringify(m.firstActionStages)}; ttd median ${m.ttdSeconds?.median ?? '—'} s`);
    if (c.campaigns) log(`  campaigns: ground truth ${c.campaigns.groundTruth}, detected ${c.campaigns.detected}, mean Jaccard ${c.campaigns.meanJaccard}, false ${c.campaigns.falseCampaigns}, benign members ${c.campaigns.benignMembers}, ttd median ${c.campaigns.ttdMinutesMedian} min`);
  }
  log(v.write ? `stored ${r.reportId}.json` : 'not stored (pass --write)');
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runBenchmarkCli().then((c) => process.exit(c)).catch((e) => { console.error(`ato:benchmark: ${e.code || e.message}`); process.exit(1); });
}
```

`package.json`: `"ato:benchmark": "node backend/evaluation/ato/benchmark-cli.js",`. Create `backend/evaluation/ato/reports/benchmark/.gitkeep`.

- [ ] **Step 4: Run the tests and the free benchmark**

Run: `npx vitest run backend/evaluation/ato`
Expected: PASS.

Then (free, offline, ONNX in process; about 2–4 minutes): `npm run ato:benchmark -- --write`
Expected: the three default configurations print; `rules_model` detection ≥ `rules` for every type (raise-only); `rules_no_campaign` shows what campaign detection adds for `takeover_ring`; a report file appears under `reports/benchmark/`. Commit that report (it is the first stored benchmark; 15b adds the Triton-parity and paid rows).

- [ ] **Step 5: Commit**

```bash
git add backend/evaluation/ato/benchmark.js backend/evaluation/ato/benchmark-cli.js backend/evaluation/ato/__tests__/benchmark.test.js backend/evaluation/ato/prevention-eval.js backend/evaluation/ato/reports/benchmark package.json
git commit -m "feat(ato): isolated ATO benchmark (fresh seeds 601-606, frozen config, ONNX in process, Triton parity, paid agent configs capped) and the first stored report

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---
### Task 12: Governance — ATO fairness (step-up and lock rates by country, language, account age), ATT&CK and SP 800-63B coverage, ATO policy cards and the `ato-risk-v1` model card

**Files:**
- Create: `backend/services/ato/governance/fairness-source.js`, `backend/services/ato/governance/coverage-ato.js`, `backend/services/ato/model/card.js`, `backend/services/ato/__tests__/ato-governance.test.js`
- Modify: `backend/agents/core/safety/governance/fairness.js:54-79` (configured rates, array actions, `policyByRate`), `backend/agents/core/safety/governance/fairness-store.js:15-44` (`scope`), `backend/agents/core/safety/governance/frameworks.js:113-126` (two catalogues), `backend/services/trust-safety/governance/fairness-runner.js:31-101` (`scope`, `--scope`), `backend/services/trust-safety/governance/cards.js:16-35` (ATO coverage, both fairness scopes), `backend/services/trust-safety/api/index.js:877-892` (ATO coverage; ATO model card), `backend/gateway/server.js:1195-1199` (ATO-scope scheduler), `backend/agents/core/safety/__tests__/fairness.test.js`, `backend/agents/core/safety/__tests__/coverage.test.js:9-26`, `backend/services/trust-safety/__tests__/fairness-runner.test.js`, `backend/services/trust-safety/__tests__/api-governance.test.js`, `backend/services/ato/__tests__/label-wall.test.js`

**Interfaces:**
- Consumes: `groupKeysFor`, `languageSourceOf`, `computeFairness`, `FAIRNESS_CONFIG` (`fairness.js`); `FairnessStore`; `buildCoverageMatrix`, `CORE_*`, `MARKETPLACE_*`; `ACTION_RULES` (`decide.js:37`); `ATO_POLICY_IDS`; `MODEL_CARD_URL` (Task 5).
- Produces:
  - `computeFairness(checks, { rates })` (default rates unchanged; a check's `wouldBe` / `effective` may be an array of action codes; `policyByRate[rate]` names the contributing policy).
  - `FairnessStore.record({ ..., scope = 'marketplace' })` stores `scope` only when not `marketplace`; `list({ limit, scope = null })`, `latest({ scope = null } = {})`; `summarizeAudit` includes `scope`.
  - `ATO_FAIRNESS_RATES = ['step_up','lock','actioned']`, `loadAtoChecks(getDb, { windowStart, windowEnd, limit = 20000 }) -> { checks, source: { events, actions, sellersMissing, truncated, windowStart, windowEnd } }`.
  - `runFairnessAudit({ ..., scope = 'marketplace' })`; `startFairnessAudits({ ..., scope = 'marketplace' })`; CLI `--scope marketplace|ato`.
  - `FRAMEWORKS` gains `mitre_attack` and `nist_sp_800_63b`.
  - `ATO_CONTROLS`, `ATO_COVERAGE`, `ATO_NOTES` (`coverage-ato.js`).
  - `atoModelCards({ url = MODEL_CARD_URL }) -> { cards: [card], unavailable: [] }` (card `kind: 'ato_model'`).

- [ ] **Step 1: Write the failing tests** — `backend/services/ato/__tests__/ato-governance.test.js`:

```js
// Plan ATO-4 rulings 18-19 / R5: ATO fairness uses the phase e bucketing and minimum cells with step-up / lock rates;
// the ATO audit is a separate scope; coverage maps every ATO policy (no unmapped subject) with identifiers verified or
// marked unverified; the ato-risk-v1 model card comes from the committed model_card.json (whitelisted fields).
import { describe, it, expect } from 'vitest';
import { writeFileSync, mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { computeFairness, FAIRNESS_CONFIG } from '../../../agents/core/safety/governance/fairness.js';
import { FairnessStore } from '../../../agents/core/safety/governance/fairness-store.js';
import { FRAMEWORKS, VERIFICATION } from '../../../agents/core/safety/governance/frameworks.js';
import { buildCoverageMatrix } from '../../../agents/core/safety/governance/coverage-matrix.js';
import { CORE_CONTROLS, CORE_COVERAGE } from '../../../agents/core/safety/governance/coverage-core.js';
import { MARKETPLACE_CONTROLS, MARKETPLACE_COVERAGE } from '../../trust-safety/governance/coverage-marketplace.js';
import { MARKETPLACE_PACK } from '../../trust-safety/policies/marketplace-pack.js';
import { AGENT_SAFETY_POLICIES } from '../../../agents/core/safety/policies/agent-safety-pack.js';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';
import { ATO_POLICIES, ATO_POLICY_IDS } from '../policies/ato-pack.js';
import { ATO_CONTROLS, ATO_COVERAGE, ATO_NOTES } from '../governance/coverage-ato.js';
import { loadAtoChecks, ATO_FAIRNESS_RATES } from '../governance/fairness-source.js';
import { atoModelCards } from '../model/card.js';

const W = { windowStart: '2026-12-05T00:00:00.000Z', windowEnd: '2026-12-12T00:00:00.000Z' };

describe('fairness with configured rates and array actions', () => {
  const check = (sellerId, country, wouldBe, effective = []) => ({ sellerId, at: '2026-12-10T00:00:00.000Z', wouldBe, effective, policyByRate: { step_up: ATO_POLICY_IDS.STEP_UP, lock: ATO_POLICY_IDS.LOCK }, policyId: ATO_POLICY_IDS.STEP_UP, groups: { language: 'en', country, account_age: 'y2_plus' } });
  it('step-up and lock rates per group, minimum cells honoured, alerts name the ATO policy', () => {
    const checks = [];
    for (let i = 0; i < 50; i++) checks.push(check(`US-${i % 8}`, 'US', i < 5 ? ['step_up'] : []));   // the largest group: the reference
    for (let i = 0; i < 40; i++) checks.push(check(`DE-${i % 8}`, 'DE', i < 16 ? ['step_up', 'lock'] : []));
    for (let i = 0; i < 10; i++) checks.push(check(`FR-${i}`, 'FR', ['step_up']));   // < 20 checks: insufficient
    const r = computeFairness(checks, { rates: ATO_FAIRNESS_RATES });
    const de = r.dimensions.country.groups.find(g => g.key === 'DE');
    expect(de.rates.wouldBe).toEqual({ step_up: 0.4, lock: 0.4, actioned: 0.4 });
    expect(r.dimensions.country.groups.find(g => g.key === 'FR')).toEqual({ key: 'FR', status: 'insufficient_data' });
    const alert = r.alerts.find(a => a.dimension === 'country' && a.group === 'DE' && a.rate === 'lock');
    expect(alert).toMatchObject({ kind: 'reference_zero', contributingPolicies: [{ policyId: 'TS-ATO-LOCK' }] });
    expect(r.alerts.find(a => a.group === 'DE' && a.rate === 'step_up').contributingPolicies).toEqual([{ policyId: 'TS-ATO-STEP-UP' }]);
  });
  it('the default (no rates) output is unchanged for scalar checks', () => {
    const scalar = Array.from({ length: 30 }, (_, i) => ({ sellerId: `S${i % 6}`, wouldBe: i % 3 ? 'allow' : 'block', effective: 'allow', policyId: 'TS-X', groups: { language: 'en', country: 'US', account_age: 'y1_2' } }));
    const r = computeFairness(scalar);
    expect(r.config).toEqual(FAIRNESS_CONFIG);
    expect(Object.keys(r.dimensions.country.groups[0].rates.wouldBe)).toEqual(['flag', 'escalate', 'block', 'actioned']);
  });
});

describe('fairness store scope', () => {
  it('stores and lists by scope; rows without a scope are marketplace', async () => {
    const db = fakeQueryDb();
    const s = new FairnessStore({ getDb: () => db });
    const result = { config: {}, totals: {}, dimensions: {}, alerts: [] };
    await s.record({ ...W, windowDays: 7, result, source: {}, actor: 'a' });
    const ato = await s.record({ ...W, windowDays: 7, result, source: {}, actor: 'a', scope: 'ato' });
    expect((await s.latest({ scope: 'ato' })).auditId).toBe(ato.auditId);
    expect((await s.latest({ scope: 'marketplace' })).scope).toBeUndefined();
    expect((await s.list({ scope: 'marketplace' })).every(a => (a.scope ?? 'marketplace') === 'marketplace')).toBe(true);
  });
});

describe('loadAtoChecks', () => {
  it('one check per scored step-up-eligible event in the window, action sets from ato_actions, groups from sellers, ts-bounded reads', async () => {
    const db = fakeQueryDb();
    await db.insert('sellers', 'seller_id', 'SLR-1', { sellerId: 'SLR-1', country: 'DE', createdAt: '2024-01-01T00:00:00.000Z' });
    const ev = (id, type, ts, scored = true) => db.insert('auth_events', 'event_id', id, { eventId: id, sellerId: 'SLR-1', type, ts, score: scored ? { value: 40, band: 'grey' } : null });
    await ev('AEV-1', 'LOGIN_SUCCESS', '2026-12-06T00:00:00.000Z');
    await ev('AEV-2', 'BANK_CHANGED', '2026-12-07T00:00:00.000Z');
    await ev('AEV-3', 'MFA_CHALLENGE_ISSUED', '2026-12-07T00:00:00.000Z', false);
    await ev('AEV-4', 'LOGIN_SUCCESS', '2026-11-01T00:00:00.000Z');   // outside the window
    await db.insert('ato_actions', 'action_id', 'ACT-1', { actionId: 'ACT-1', eventId: 'AEV-2', policyId: ATO_POLICY_IDS.STEP_UP, action: 'STEP_UP', outcome: 'would_have', ts: '2026-12-07T00:00:00.000Z' });
    await db.insert('ato_actions', 'action_id', 'ACT-2', { actionId: 'ACT-2', eventId: 'AEV-2', policyId: ATO_POLICY_IDS.LOCK, action: 'LOCK', outcome: 'would_have', ts: '2026-12-07T00:00:00.000Z' });
    const { checks, source } = await loadAtoChecks(() => db, W);
    expect(checks.map(c => [c.at, c.wouldBe, c.effective])).toEqual([['2026-12-06T00:00:00.000Z', [], []], ['2026-12-07T00:00:00.000Z', ['lock', 'step_up'], []]]);
    expect(checks[0].groups).toEqual({ language: 'de', country: 'DE', account_age: 'y2_plus' });
    expect(source).toMatchObject({ events: 2, actions: 2, sellersMissing: 0, truncated: false });
    for (const c of db.calls.filter(x => x.op === 'query')) expect(c.where).toMatch(/data->>'ts' >= \? AND data->>'ts' < \?/);
  });
});

describe('coverage', () => {
  const policies = [...AGENT_SAFETY_POLICIES, ...MARKETPLACE_PACK.policies, ...ATO_POLICIES];
  const m = buildCoverageMatrix({ mappings: [...CORE_COVERAGE, ...MARKETPLACE_COVERAGE, ...ATO_COVERAGE], policies, controls: [...CORE_CONTROLS, ...MARKETPLACE_CONTROLS, ...ATO_CONTROLS], notes: ATO_NOTES });
  it('every ATO policy and control is mapped; no unknown item; the two catalogues exist with valid verification', () => {
    expect(m.errors).toEqual([]);
    for (const p of ATO_POLICIES) expect(m.subjects.find(s => s.id === p.policyId).items.length, p.policyId).toBeGreaterThan(0);
    for (const k of ['mitre_attack', 'nist_sp_800_63b']) {
      const f = FRAMEWORKS.find(x => x.key === k);
      expect(f, k).toBeTruthy();
      for (const i of f.items) expect(VERIFICATION).toContain(i.verification);
      expect(f.source.note || f.source.url).toBeTruthy();
    }
  });
  it('identifiers default to unverified (no source in the repository; ruling 19)', () => {
    const attack = FRAMEWORKS.find(x => x.key === 'mitre_attack');
    const verified = attack.items.filter(i => i.verification === 'verified');
    if (verified.length) expect(attack.source.url).toMatch(/^https:\/\/attack\.mitre\.org/);
    expect(attack.items.map(i => i.id)).toEqual(expect.arrayContaining(['T1078', 'T1110.004', 'T1566', 'T1621', 'T1539', 'T1657']));
  });
});

describe('ato-risk-v1 model card', () => {
  it('reads whitelisted fields of the committed card', () => {
    const { cards, unavailable } = atoModelCards();
    expect(unavailable).toEqual([]);
    expect(cards[0]).toMatchObject({ kind: 'ato_model', modelId: 'ato-risk-v1', status: 'SHADOW (TS-ATO-MODEL)', artifacts: { modelCard: true } });
    expect(cards[0].details.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(cards[0].limitations.length).toBeGreaterThan(0);
  });
  it('a missing or malformed card is reported, never thrown', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'card-'));
    const bad = path.join(dir, 'model_card.json');
    writeFileSync(bad, '[1,2]');
    expect(atoModelCards({ url: bad })).toEqual({ cards: [], unavailable: [{ kind: 'ato_model', reason: 'model card unreadable' }] });
    expect(atoModelCards({ url: path.join(dir, 'nope.json') }).unavailable).toHaveLength(1);
  });
});
```

Update the existing suites:
- `coverage.test.js:9` key list gains `'mitre_attack', 'nist_sp_800_63b'`.
- `fairness-runner.test.js`: `startFairnessAudits` with `scope: 'ato'` calls `store.latest({ scope: 'ato' })`; `runFairnessAudit({ scope: 'ato', load })` stores `scope: 'ato'` and computes with `ATO_FAIRNESS_RATES`; `runFairnessCli` accepts `--scope ato` and rejects `--scope nope`.
- `api-governance.test.js`: `/governance/coverage` has no `unmapped_subject` for `TS-ATO-*` when the runtime registry holds the ATO pack; `/governance/cards` `models.cards` contains one `kind: 'ato_model'` card.

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npx vitest run backend/services/ato/__tests__/ato-governance.test.js`
Expected: FAIL (modules not found; `rates` ignored).

- [ ] **Step 3: Implement**

`fairness.js` (additive; the header gains "ATO-4: callers may pass `rates` and array actions (a set of action codes per check); `policyByRate` names the policy behind each rate"):

```js
const actionOf = (check, basis) => (basis === 'wouldBe' ? check.wouldBe : check.effective);
const matches = (action, rate) => (Array.isArray(action)
  ? (rate === 'actioned' ? action.length > 0 : action.includes(rate))
  : (rate === 'actioned' ? Boolean(action) && action !== 'allow' : action === rate));

function countActions(list, basis, rates) {
  const c = Object.fromEntries(rates.map(r => [r, 0]));
  for (const check of list) for (const r of rates) if (matches(actionOf(check, basis), r)) c[r]++;
  return c;
}

function topPolicies(list, basis, rate) {
  const counts = new Map();
  for (const check of list) {
    const pid = check.policyByRate?.[rate] ?? check.policyId;
    if (matches(actionOf(check, basis), rate) && pid) counts.set(pid, (counts.get(pid) || 0) + 1);
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)).slice(0, 3).map(([policyId]) => ({ policyId }));
}
```

In `computeFairness`: `const rates = Array.isArray(config.rates) && config.rates.length ? config.rates : ACTION_RATES;` then use `rates` wherever `ACTION_RATES` is used (`countActions(list, b, rates)`, the `rates` object, the ratios loop). `cfg` stays `{ ...FAIRNESS_CONFIG, ...config }` (so the default config is byte-identical; an ATO audit's stored config records its rates).

`fairness-store.js`:

```js
  async record({ windowStart, windowEnd, windowDays, result, source, actor, scope = 'marketplace' }) {
    // …unchanged fields…, plus: ...(scope !== 'marketplace' ? { scope } : {})
  }
  async list({ limit = 20, scope = null } = {}) {
    const rows = await this.getDb().getAll(FAIRNESS_TABLE, 200, 0);
    return rows.map(data).filter(Boolean).filter(a => !scope || (a.scope ?? 'marketplace') === scope).sort(newestFirst).slice(0, Math.max(1, Math.min(limit, 200)));
  }
  async latest({ scope = null } = {}) { return (await this.list({ limit: 1, scope }))[0] ?? null; }
```

and `summarizeAudit` adds `scope: a.scope ?? 'marketplace'`.

`backend/services/ato/governance/fairness-source.js`:

```js
// backend/services/ato/governance/fairness-source.js
/**
 * ATO checks for fairness audits (spec §10; plan ATO-4 ruling 18). One check per scored auth event of a step-up-eligible
 * type in [windowStart, windowEnd): wouldBe = the actions recorded for it (step_up: TS-ATO-STEP-UP, lock: TS-ATO-LOCK, any
 * outcome); effective = those applied (step-up `applied`, lock `case_opened`). Groups from the sellers row exactly as the
 * marketplace source does. Both reads bound ts in the WHERE clause and are capped at `limit` (truncated flagged). Checks
 * and exact counts stay in process: the runner buckets them before anything is stored or served. Label-blind.
 */
import { groupKeysFor, languageSourceOf } from '../../../agents/core/safety/governance/fairness.js';
import { rowData } from '../../../agents/core/account-security/fields.js';
import { ACTION_RULES } from '../decide.js';
import { ATO_POLICY_IDS } from '../policies/ato-pack.js';

export const ATO_FAIRNESS_RATES = Object.freeze(['step_up', 'lock', 'actioned']);
const RATE_OF = Object.freeze({ [ATO_POLICY_IDS.STEP_UP]: 'step_up', [ATO_POLICY_IDS.LOCK]: 'lock' });
const APPLIED = Object.freeze({ step_up: 'applied', lock: 'case_opened' });
const POLICY_BY_RATE = Object.freeze({ step_up: ATO_POLICY_IDS.STEP_UP, lock: ATO_POLICY_IDS.LOCK });
const ELIGIBLE = new Set(ACTION_RULES.rules.filter(r => r.policyId === ATO_POLICY_IDS.STEP_UP).flatMap(r => r.types));
const WHERE = "data->>'ts' >= ? AND data->>'ts' < ?";

export async function loadAtoChecks(getDb, { windowStart, windowEnd, limit = 20000 }) {
  const db = getDb();
  const inWindow = (r) => r && r.ts >= windowStart && r.ts < windowEnd;
  const evRows = await db.query('auth_events', WHERE, [windowStart, windowEnd], limit);
  const events = evRows.map(rowData).filter(e => inWindow(e) && e.score && ELIGIBLE.has(e.type));
  const actRows = await db.query('ato_actions', WHERE, [windowStart, windowEnd], limit);
  const actions = actRows.map(rowData).filter(a => inWindow(a) && Object.hasOwn(RATE_OF, a.policyId));
  const byEvent = new Map();
  for (const a of actions) { const s = byEvent.get(a.eventId) ?? []; s.push(a); byEvent.set(a.eventId, s); }
  const sellers = new Map();
  for (const id of new Set(events.map(e => e.sellerId))) sellers.set(id, rowData(await db.getById('sellers', 'seller_id', id)));
  const sorted = (xs) => [...new Set(xs)].sort();
  const checks = events.sort((a, b) => a.ts.localeCompare(b.ts)).map((e) => {
    const acts = byEvent.get(e.eventId) ?? [];
    const seller = sellers.get(e.sellerId);
    return {
      sellerId: e.sellerId, at: e.ts, source: 'ato', policyId: ATO_POLICY_IDS.STEP_UP, policyByRate: POLICY_BY_RATE,
      wouldBe: sorted(acts.map(a => RATE_OF[a.policyId])), effective: sorted(acts.filter(a => a.outcome === APPLIED[RATE_OF[a.policyId]]).map(a => RATE_OF[a.policyId])),
      groups: groupKeysFor(seller, e.ts), languageSource: languageSourceOf(seller)
    };
  });
  return { checks, source: { events: checks.length, actions: actions.length, sellersMissing: [...sellers.values()].filter(s => !s).length, truncated: evRows.length >= limit || actRows.length >= limit, windowStart, windowEnd } };
}
```

`fairness-runner.js`: import `loadAtoChecks`, `ATO_FAIRNESS_RATES`; `runFairnessAudit({ ..., scope = 'marketplace', load = scope === 'ato' ? loadAtoChecks : loadSellerChecks })` computes `computeFairness(checks, scope === 'ato' ? { rates: ATO_FAIRNESS_RATES } : {})`, publishes `source` with `scans`/`messages` for marketplace and `events`/`actions` (bucketed with `countBucket`) for ato, and passes `scope` to `store.record`; `startFairnessAudits({ ..., scope = 'marketplace' })` calls `store.latest({ scope })` and logs `[safety] fairness audit (${scope}) …`; CLI flag `scope: 'value'` (values `marketplace` | `ato`, default marketplace) passed through; `USAGE` gains `--scope marketplace|ato`.

`gateway/server.js` (inside the existing `SAFETY_FAIRNESS_AUDITS` block): a second `startFairnessAudits({ store: fairnessStore, scope: 'ato', run: () => runFairnessAudit({ getDb: getDbOps, store: fairnessStore, actor: 'fairness-scheduler', scope: 'ato' }) })` and the existing call gains `scope: 'marketplace'`; the log line says "weekly windows (marketplace and ATO scopes)".

`frameworks.js` — before `FRAMEWORKS`:

```js
// ATO-4 (plan ruling 19): MITRE ATT&CK (Enterprise; T1451 is from ATT&CK for Mobile) and NIST SP 800-63B Revision 3. No source
// for either is in the repository, so every identifier is 'unverified' until the controller checks it against the primary
// source (.superpowers/sdd/2026-12-14-ato-4-intelligence/coverage-sources.md) and Task 12 sets exactly those to 'verified'.
const ATTACK = [
  u('T1078', 'Valid Accounts'), u('T1078.004', 'Valid Accounts: Cloud Accounts'), u('T1110', 'Brute Force'), u('T1110.003', 'Brute Force: Password Spraying'),
  u('T1110.004', 'Brute Force: Credential Stuffing'), u('T1566', 'Phishing'), u('T1566.002', 'Phishing: Spearphishing Link'),
  u('T1621', 'Multi-Factor Authentication Request Generation'), u('T1111', 'Multi-Factor Authentication Interception'), u('T1539', 'Steal Web Session Cookie'),
  u('T1550.004', 'Use Alternate Authentication Material: Web Session Cookie'), u('T1098', 'Account Manipulation'),
  u('T1556.006', 'Modify Authentication Process: Multi-Factor Authentication'), u('T1531', 'Account Access Removal'), u('T1657', 'Financial Theft'),
  u('T1451', 'SIM Card Swap'), u('M1032', 'Multi-factor Authentication'), u('M1036', 'Account Use Policies')
];
const SP_800_63B = [
  u('4.2', 'Authenticator Assurance Level 2'), u('5.1.1.2', 'Memorized Secret Verifiers'), u('5.1.3.3', 'Authentication using the Public Switched Telephone Network'),
  u('5.2.2', 'Rate Limiting (Throttling)'), u('5.2.5', 'Verifier Impersonation Resistance'), u('6.1.2.3', 'Replacement'), u('6.1.4', 'Invalidation'),
  u('7.1', 'Session Bindings'), u('7.2', 'Reauthentication'), u('8.1', 'Authenticator Threats'), u('8.2', 'Threat Mitigation Strategies')
];
```

and append to `FRAMEWORKS`:

```js
  { key: 'mitre_attack', name: 'MITRE ATT&CK', version: 'unverified (Enterprise; T1451 Mobile)', scope: 'selected: techniques and mitigations relevant to account takeover',
    source: { note: 'Not verified offline: identifiers and titles are marked unverified until checked against attack.mitre.org (see coverage-sources.md)' }, items: ATTACK },
  { key: 'nist_sp_800_63b', name: 'NIST SP 800-63B — Digital Identity Guidelines: Authentication and Lifecycle Management', version: 'Revision 3 (June 2017, with updates)', scope: 'selected sections relevant to account takeover',
    source: { note: 'Not verified offline: section numbers and titles are marked unverified until checked against pages.nist.gov/800-63-3/sp800-63b.html (Rev 4 renumbers sections; see coverage-sources.md)' }, items: SP_800_63B }
```

After Task 0's `coverage-sources.md` exists: for each line marked `verified`, change that item's `u(` to `v(` with the title exactly as published, and set the framework's `source` to `{ url, retrieved }` from the file (keep `note` describing what stays unverified). If the file is absent, leave everything `unverified` and say so in the report.

`backend/services/ato/governance/coverage-ato.js`:

```js
// backend/services/ato/governance/coverage-ato.js
/** ATO policies and controls mapped to the framework catalogue (plan ATO-4 ruling 19; spec §10). Tuple:
 *  [frameworkKey, itemId, 'covers' | 'partial', one-line note]. ATT&CK and SP 800-63B identifiers are unverified unless the
 *  catalogue says otherwise. */
const K = 'mitre_attack', B = 'nist_sp_800_63b', N = 'nist_ai_rmf';
const map = (kind, id, items) => ({ subject: { kind, id }, items });

export const ATO_CONTROLS = Object.freeze([
  { controlId: 'CTL-ATO-SCORER', name: 'Deterministic per-event account-security scoring (features.json, versioned weights)', module: 'agents/core/account-security/scorer.js' },
  { controlId: 'CTL-ATO-KILL-CHAIN', name: 'Per-account kill chain (access -> persistence -> cash-out setup -> cash-out)', module: 'agents/core/account-security/kill-chain.js' },
  { controlId: 'CTL-ATO-STEP-UP', name: 'Step-up challenge service (TOTP, SMS, push)', module: 'agents/core/account-security/step-up.js' },
  { controlId: 'CTL-ATO-RECOVERY', name: 'Analyst recovery with second reviewer and journal rollback', module: 'services/ato/recovery/service.js' },
  { controlId: 'CTL-ATO-NOTIFICATIONS', name: 'Security notifications to the account owner (including the previous contact)', module: 'services/ato/notifications/notifier.js' },
  { controlId: 'CTL-ATO-CAMPAIGNS', name: 'Cross-account campaign detection (keyed infrastructure counters, Neo4j graph)', module: 'services/ato/campaigns/service.js' },
  { controlId: 'CTL-ATO-MODEL-DRIFT', name: 'ato-risk-v1 shadow scoring with PSI drift monitoring', module: 'services/ato/model/model-scorer.js' }
]);

export const ATO_COVERAGE = Object.freeze([
  map('policy', 'TS-ATO-STEP-UP', [[K, 'T1078', 'partial', 'step-up when valid credentials are used from a risky context'], [K, 'T1566', 'partial', 'a phished password alone does not pass a second factor'], [B, '7.2', 'covers', 'reauthentication of risky sessions and sensitive changes'], [B, '4.2', 'partial', 'a second factor at the risky moment']]),
  map('policy', 'TS-ATO-REVOKE-SESSION', [[K, 'T1539', 'partial', 'a stolen session is revoked on high risk'], [K, 'T1550.004', 'covers', 'cookie replay from a new device is revoked'], [B, '7.1', 'partial', 'session bound to device and network signals']]),
  map('policy', 'TS-ATO-PAYOUT-HOLD', [[K, 'T1657', 'covers', 'payouts held before money leaves'], [K, 'T1098', 'partial', 'payout account change followed by a payout']]),
  map('policy', 'TS-ATO-LOCK', [[K, 'T1098', 'partial', 'lock recommended when the chain reaches cash-out setup'], [K, 'T1531', 'partial', 'an analyst case opens before the owner is locked out']]),
  map('policy', 'TS-ATO-MODEL', [[K, 'T1078', 'partial', 'learned risk over the same signals (shadow)'], [N, 'MEASURE 2.4', 'partial', 'model drift (PSI) monitored in production'], [N, 'MEASURE 2.5', 'partial', 'held-out campaign evaluation'], [N, 'MANAGE 2.4', 'partial', 'shadow until a human promotes it; the kill switch forces shadow']]),
  map('control', 'CTL-ATO-SCORER', [[K, 'T1110', 'partial', 'failure velocity per account, IP and device'], [B, '5.2.2', 'partial', 'failed-attempt velocity is a scored signal (not throttling itself)']]),
  map('control', 'CTL-ATO-KILL-CHAIN', [[K, 'T1098', 'partial', 'persistence changes advance the chain'], [K, 'T1657', 'partial', 'bank change then payout within 72 h']]),
  map('control', 'CTL-ATO-STEP-UP', [[K, 'T1621', 'partial', 'push step-up does not stop MFA fatigue (TOTP / number matching would)'], [B, '5.1.3.3', 'partial', 'SMS is a restricted authenticator']]),
  map('control', 'CTL-ATO-RECOVERY', [[B, '6.1.2.3', 'partial', 'factors re-bound after identity re-verification'], [K, 'T1531', 'partial', 'owner access restored by analysts'], [K, 'T1451', 'partial', 'SIM-swap takeovers recovered (phone rolled back)']]),
  map('control', 'CTL-ATO-NOTIFICATIONS', [[B, '8.2', 'partial', 'owner notified of security events, including the previous address']]),
  map('control', 'CTL-ATO-CAMPAIGNS', [[K, 'T1110.004', 'covers', 'stuffing infrastructure shared across accounts'], [K, 'T1110.003', 'partial', 'spraying from shared anonymising infrastructure'], [K, 'T1657', 'partial', 'one payout account receiving from several accounts']]),
  map('control', 'CTL-ATO-MODEL-DRIFT', [[N, 'MEASURE 2.4', 'covers', 'PSI per feature and score shift on an admin route']])
]);

export const ATO_NOTES = Object.freeze([
  'ATT&CK and SP 800-63B identifiers are unverified unless the catalogue marks them verified (no offline source in the repository).',
  'Push step-up does not stop MFA fatigue (T1621): the victim already approves pushes.',
  'Every ATO policy is in shadow unless a human promoted it; coverage describes capability, not enforcement.'
]);
```

`cards.js` and `trust-safety/api/index.js` `/governance/coverage`: append `...ATO_COVERAGE`, `...ATO_CONTROLS` and (coverage route) `...ATO_NOTES`. `cards.js` reads both fairness scopes: `const [fm, fa] = await Promise.all([soft(() => g.fairnessStore.latest({ scope: 'marketplace' }), null), soft(() => g.fairnessStore.latest({ scope: 'ato' }), null)]);` and passes `fairnessAlerts: [...(fm?.alerts ?? []), ...(fa?.alerts ?? [])]`.

`backend/services/ato/model/card.js`:

```js
// backend/services/ato/model/card.js
/** The ato-risk-v1 model card for the phase e cards route (plan ATO-4 ruling 12; spec §10). Reads the committed
 *  model_card.json (size-capped, not a symlink), whitelisted scalar fields only; never throws (missing -> unavailable). */
import { readFileSync, lstatSync } from 'fs';
import { fileURLToPath } from 'url';
import { MODEL_CARD_URL } from './model-meta.js';

const FIELDS = ['modelId', 'version', 'type', 'served', 'mode', 'featuresVersion', 'trainCount', 'valCount', 'testCount', 'trainSeeds', 'valSeeds', 'testSeeds', 'sha256', 'trainedAt', 'mlflowRunId'];
const scalar = (v) => (typeof v === 'string' ? v.slice(0, 200) : typeof v === 'number' || typeof v === 'boolean' ? v : undefined);
const numbers = (o) => (o && typeof o === 'object' ? Object.fromEntries(Object.entries(o).filter(([, v]) => typeof v === 'number' || v === null)) : null);

export function atoModelCards({ url = MODEL_CARD_URL } = {}) {
  const file = typeof url === 'string' ? url : fileURLToPath(url);
  let c;
  try {
    const st = lstatSync(file);
    if (st.isSymbolicLink() || st.size > 1024 * 1024) throw new Error('unsafe');
    c = JSON.parse(readFileSync(file, 'utf8'));
    if (!c || typeof c !== 'object' || Array.isArray(c)) throw new Error('shape');
  } catch {
    return { cards: [], unavailable: [{ kind: 'ato_model', reason: 'model card unreadable' }] };
  }
  const details = Object.fromEntries(FIELDS.map(f => [f, scalar(c[f])]).filter(([, v]) => v !== undefined));
  const perType = c.testPerAttackType && typeof c.testPerAttackType === 'object' ? Object.fromEntries(Object.entries(c.testPerAttackType).map(([t, m]) => [String(t).slice(0, 40), numbers(m)])) : null;
  return {
    cards: [{
      kind: 'ato_model', modelId: details.modelId ?? 'ato-risk-v1', name: 'ato-risk-v1 (account-takeover risk)', type: details.type ?? null, version: details.version ?? null, status: 'SHADOW (TS-ATO-MODEL)',
      purpose: scalar(c.purpose) ?? null, data: { trainingData: 'seeded simulator replays', trainCount: details.trainCount ?? null, valCount: details.valCount ?? null, testCount: details.testCount ?? null },
      metrics: { test: numbers(c.testMetrics), perAttackType: perType, bands: numbers(c.bands) }, promotion: null, artifacts: { modelCard: true },
      details, limitations: Array.isArray(c.limitations) ? c.limitations.slice(0, 20).map(x => String(x).slice(0, 300)) : [], missing: details.mlflowRunId ? [] : ['mlflow run']
    }],
    unavailable: []
  };
}
```

`/governance/cards` in `trust-safety/api/index.js`: after `buildModelCards`, merge `const ato = atoModelCards(); models.cards.push(...ato.cards); models.unavailable.push(...ato.unavailable);` (import from `../../ato/model/card.js`).

Add to `label-wall.test.js` `DETECTION_ENTRIES`: `'services/ato/governance/fairness-source.js', 'services/ato/governance/coverage-ato.js', 'services/ato/model/card.js'`.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npx vitest run backend/services/ato/__tests__/ato-governance.test.js backend/agents/core/safety/__tests__/fairness.test.js backend/agents/core/safety/__tests__/coverage.test.js backend/agents/core/safety/__tests__/policy-cards.test.js backend/services/trust-safety/__tests__ backend/services/ato/__tests__/label-wall.test.js`
Expected: PASS (the core safety import boundary stays clean: `fairness.js`, `fairness-store.js` and `frameworks.js` import nothing new).

- [ ] **Step 5: Commit**

```bash
git add backend/agents/core/safety/governance/fairness.js backend/agents/core/safety/governance/fairness-store.js backend/agents/core/safety/governance/frameworks.js backend/services/ato/governance backend/services/ato/model/card.js backend/services/trust-safety/governance/fairness-runner.js backend/services/trust-safety/governance/cards.js backend/services/trust-safety/api/index.js backend/gateway/server.js backend/agents/core/safety/__tests__ backend/services/trust-safety/__tests__ backend/services/ato/__tests__/ato-governance.test.js backend/services/ato/__tests__/label-wall.test.js
git commit -m "feat(ato): ATO fairness scope (step-up and lock rates), ATT&CK and SP 800-63B coverage (unverified unless checked), ATO policy and model cards

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---
### Task 13: API — admin campaign routes (list, detail, graph), open benchmark reports, the Overview campaign counts and `/status.campaigns`

**Files:**
- Create: `backend/services/ato/benchmark-reports.js`, `backend/services/ato/__tests__/api-intelligence.test.js`
- Modify: `backend/services/ato/api.js` (routes, `CAMPAIGN_STATUS_KEYS`, overview), `backend/services/ato/overview.js` (`summarizeCampaigns`), `backend/services/ato/__tests__/label-wall.test.js`

**Interfaces:**
- Consumes: `CampaignStore` (Task 7), `CAMPAIGN_ID_RE`, `CAMPAIGN_STATUSES`, `requireSafetyAdminRead`, `createSingleFlightCache` (`api.js:180`), the report shape (Task 11).
- Produces:
  - `benchmark-reports.js`: `BENCHMARK_REPORTS_DIR`, `REPORT_ID_RE`, `benchmarkReportView(report)`, `listBenchmarkReports({ dir, limit }) -> summaries[]`, `readBenchmarkReport(id, { dir }) -> view | null` (no import from `evaluation/`; files read with fs, size-capped, symlinks refused, whitelisted output).
  - `api.js`: `campaignView(c, { full })`, `campaignGraphView(c)`, `CAMPAIGN_STATUS_KEYS`; routes `GET /campaigns?hours&status&limit` (admin read), `GET /campaigns/:campaignId` (admin read), `GET /campaigns/:campaignId/graph` (admin read), `GET /benchmark/reports` (open), `GET /benchmark/reports/:reportId` (open); `/overview` gains `campaigns: { active, closed24h, accountsInActive } | null` and `campaignsMigrationRequired`; `/status` gains `campaigns`. Router option `benchmarkReportsDir`.
  - `overview.js`: `summarizeCampaigns(campaigns, { nowMs, activeMinutes })`.

- [ ] **Step 1: Write the failing tests** — `backend/services/ato/__tests__/api-intelligence.test.js`:

```js
// Plan ATO-4 rulings 20, 22 / R6: campaign data is admin-only, with infrastructure as kind + key prefix (keys are already
// keyed hashes); the open overview carries counts only; /status.campaigns is whitelisted; benchmark reports are served from
// stored files through a whitelist (unknown fields, bad ids, symlinks and oversize files never reach a response).
import { describe, it, expect } from 'vitest';
import express from 'express';
import { mkdtempSync, writeFileSync, symlinkSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';
import { createInfraHasher } from '../../../agents/core/account-security/infra-hash.js';
import { requireSafetyAdminRead } from '../../trust-safety/api/admin-auth.js';
import { CampaignStore } from '../campaigns/store.js';
import { createAtoSecurityRouter } from '../api.js';

const TOKEN = 'test-admin-token-0123456789';
const h = createInfraHasher('k'.repeat(32));
const NOW = Date.parse('2026-12-12T12:00:00.000Z');
const bank = h.key('bank', 'btok_mule');
const camp = (over = {}) => ({ campaignId: 'ACX-0123456789AB', status: 'ACTIVE', version: 'ato-campaign-v1', members: ['SLR-A', 'SLR-B', 'SLR-C'], memberCount: 3,
  infrastructure: [{ kind: 'bank', key: bank, net: null }], links: [{ member: 'SLR-A', key: bank }, { member: 'SLR-B', key: bank }], seedKinds: ['bank'],
  firstSeenAt: '2026-12-12T10:00:00.000Z', lastSeenAt: '2026-12-12T11:00:00.000Z', detectedAt: '2026-12-12T11:05:00.000Z', updatedAt: '2026-12-12T11:05:00.000Z', unresolvedMembers: 0, runId: 'SIM-1', simulated: true, ...over });
const report = (over = {}) => ({ reportId: 'ato-benchmark-20261214-0123abcd', generator: 'ato-benchmark-v1', createdAt: '2026-12-14T12:00:00.000Z', seeds: [601], anchor: '2026-12-08T12:00:00.000Z', episode: { sellers: 30, minutes: 60, historyDays: 14 },
  frozen: { weightsVersion: 'ato-weights-v4', featuresVersion: 'ato-features-v2', killChainVersion: 'kill-chain-v2', actionRulesVersion: 'ato-actions-v1', campaignVersion: 'ato-campaign-v1', modelVersion: 'ato-risk-v1', modelSha256: 'a'.repeat(64), modelBands: { greyFrom: 40, highFrom: 70 }, bands: { greyFrom: 31, highFrom: 80 } },
  modelSource: 'onnx', tritonParity: null, configs: { rules: { detection: { byType: { phishing: { labels: 6, detected: 6, rate: 1, firstActionStages: { ACCESS: 6 }, ttdSeconds: { median: 0, p90: 30 } } }, accountTakeover: { labels: 24, detected: 23, rate: 0.9583 } },
    cashout: { labels: 24, withCashout: 24, stoppedBeforeCashout: 24 }, payoutHeldUsd: 1000, attackPayoutUsd: 1200, friction: { stepUpsPer1000BenignLogins: 197, benignStepUps: 900, benignHolds: 80, benignHeldUsd: 30000 }, falseLockRecommendations: 5,
    campaigns: { groundTruth: 12, detected: 14, meanJaccard: 0.9, falseCampaigns: 2, benignMembers: 4, ttdMinutesMedian: 10 }, model: null, spendUsd: 0, sellerIds: ['SLR-LEAK'] } },
  limitations: ['simulated only'], ...over });

async function server({ db = fakeQueryDb(), runtime = null, dir = mkdtempSync(path.join(tmpdir(), 'bench-')) } = {}) {
  const app = express();
  app.use(createAtoSecurityRouter({ getDb: () => db, getRuntime: () => runtime, adminRead: requireSafetyAdminRead({ getToken: () => TOKEN }), now: () => NOW, benchmarkReportsDir: dir }));
  const s = app.listen(0);
  const get = async (p, admin = false) => { const r = await fetch(`http://127.0.0.1:${s.address().port}${p}`, { headers: admin ? { 'x-safety-admin-token': TOKEN } : {} }); return { status: r.status, body: await r.json() }; };
  return { get, close: () => s.close(), db, dir };
}

describe('campaign routes (admin only)', () => {
  it('401 without the token; list, detail and graph with it; infrastructure as kind + 12-hex prefix', async () => {
    const db = fakeQueryDb();
    await new CampaignStore({ getDb: () => db }).upsert(camp());
    const { get, close } = await server({ db });
    try {
      for (const p of ['/campaigns', '/campaigns/ACX-0123456789AB', '/campaigns/ACX-0123456789AB/graph']) expect((await get(p)).status).toBe(401);
      const list = await get('/campaigns?hours=48', true);
      expect(list.body.data.campaigns).toHaveLength(1);
      expect(list.body.data.campaigns[0]).toMatchObject({ campaignId: 'ACX-0123456789AB', status: 'ACTIVE', memberCount: 3, infrastructure: [{ kind: 'bank', key: bank.slice(0, 'bank:'.length + 12), net: null }] });
      expect(JSON.stringify(list.body)).not.toContain(bank);   // never the full key
      expect(list.body.data.campaigns[0].runId).toBeUndefined();
      const detail = await get('/campaigns/ACX-0123456789AB', true);
      expect(detail.body.data.members).toEqual(['SLR-A', 'SLR-B', 'SLR-C']);
      const graph = await get('/campaigns/ACX-0123456789AB/graph', true);
      expect(graph.body.data.nodes.map(n => n.kind).sort()).toEqual(['account', 'account', 'account', 'bank']);
      expect(graph.body.data.links).toHaveLength(2);
      expect((await get('/campaigns/CMP-1', true)).status).toBe(400);
      expect((await get('/campaigns/ACX-FFFFFFFFFFFF', true)).status).toBe(404);
      expect((await get('/campaigns?status=NOPE', true)).status).toBe(400);
    } finally { close(); }
  });
  it('without migration 025 the admin list answers 503 with migrationRequired', async () => {
    const inner = fakeQueryDb();
    const db = { ...inner, query: async (t, ...r) => { if (t === 'ato_campaigns') throw Object.assign(new Error('relation "ato_campaigns" does not exist'), { code: '42P01' }); return inner.query(t, ...r); } };
    const { get, close } = await server({ db });
    try { expect(await get('/campaigns', true)).toMatchObject({ status: 503, body: { migrationRequired: true } }); } finally { close(); }
  });
});

describe('open overview and status', () => {
  it('/overview carries campaign counts only; /status.campaigns is whitelisted', async () => {
    const db = fakeQueryDb();
    const s = new CampaignStore({ getDb: () => db });
    await s.upsert(camp());
    await s.upsert(camp({ campaignId: 'ACX-00000000000B', status: 'CLOSED', updatedAt: '2026-12-12T09:00:00.000Z' }));
    const runtime = { campaignsStatus: { enabled: true, reason: null }, campaigns: { status: () => ({ graph: 'ok', ticks: 3, active: 1, hotHits: { bank: 2 }, secretKey: 'x' }) } };
    const { get, close } = await server({ db, runtime });
    try {
      const o = await get('/overview?hours=24');
      expect(o.body.data.campaigns).toEqual({ active: 1, closed24h: 1, accountsInActive: 3 });
      expect(JSON.stringify(o.body)).not.toMatch(/ACX-|SLR-A|bank:/);
      const st = await get('/status');
      expect(st.body.data.campaigns).toMatchObject({ enabled: true, graph: 'ok', ticks: 3, active: 1, hotHits: { bank: 2 } });
      expect(st.body.data.campaigns.secretKey).toBeUndefined();
    } finally { close(); }
  });
});

describe('benchmark reports (open, whitelisted)', () => {
  it('lists valid files newest first and serves a whitelisted report; unknown fields, bad ids and symlinks never pass', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'bench-'));
    writeFileSync(path.join(dir, 'ato-benchmark-20261214-0123abcd.json'), JSON.stringify(report()));
    writeFileSync(path.join(dir, 'ato-benchmark-20261215-ffffffff.json'), '{ not json');
    writeFileSync(path.join(dir, 'notes.json'), JSON.stringify(report()));
    symlinkSync(path.join(dir, 'ato-benchmark-20261214-0123abcd.json'), path.join(dir, 'ato-benchmark-20261216-00000000.json'));
    const { get, close } = await server({ dir });
    try {
      const list = await get('/benchmark/reports');
      expect(list.body.data.reports.map(r => r.reportId)).toEqual(['ato-benchmark-20261214-0123abcd']);
      const one = await get('/benchmark/reports/ato-benchmark-20261214-0123abcd');
      expect(one.body.data.configs.rules.detection.accountTakeover).toEqual({ labels: 24, detected: 23, rate: 0.9583 });
      expect(JSON.stringify(one.body)).not.toContain('SLR-LEAK');
      expect((await get('/benchmark/reports/..%2Fsecret')).status).toBe(400);
      expect((await get('/benchmark/reports/ato-benchmark-20991231-00000000')).status).toBe(404);
    } finally { close(); }
  });
});
```

Add `'services/ato/benchmark-reports.js'` to `DETECTION_ENTRIES`.

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npx vitest run backend/services/ato/__tests__/api-intelligence.test.js`
Expected: FAIL (routes and module missing).

- [ ] **Step 3: Implement**

`backend/services/ato/benchmark-reports.js`:

```js
// backend/services/ato/benchmark-reports.js
/** Stored ATO benchmark reports for the open Benchmark page (plan ATO-4 rulings 17, 20). Read with fs from the reports
 *  directory (never an import of evaluation/: the production import guard), size-capped, symlinks refused, and served
 *  through an explicit whitelist: names, versions, counts and rates only. */
import { readdirSync, readFileSync, lstatSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

export const BENCHMARK_REPORTS_DIR = fileURLToPath(new URL('../../evaluation/ato/reports/benchmark', import.meta.url));
export const REPORT_ID_RE = /^ato-benchmark-\d{8}-[0-9a-f]{8}$/;
const CODE_RE = /^[A-Za-z0-9_:.-]{1,80}$/;
const TS_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;
const MAX_BYTES = 2 * 1024 * 1024;
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const code = (v) => (typeof v === 'string' && CODE_RE.test(v) ? v : null);
const pick = (o, keys) => (o && typeof o === 'object' ? Object.fromEntries(keys.map(k => [k, num(o[k])])) : null);
const counts = (o) => (o && typeof o === 'object' ? Object.fromEntries(Object.entries(o).filter(([k, v]) => CODE_RE.test(k) && Number.isFinite(v))) : {});

function configView(c) {
  if (!c || typeof c !== 'object') return null;
  const byType = {};
  for (const [t, m] of Object.entries(c.detection?.byType ?? {})) {
    if (!CODE_RE.test(t) || !m || typeof m !== 'object') continue;
    byType[t] = { ...pick(m, ['labels', 'detected', 'rate']), firstActionStages: counts(m.firstActionStages), ttdSeconds: m.ttdSeconds ? pick(m.ttdSeconds, ['median', 'p90']) : null };
  }
  return {
    detection: { byType, accountTakeover: pick(c.detection?.accountTakeover, ['labels', 'detected', 'rate']) },
    cashout: pick(c.cashout, ['labels', 'withCashout', 'stoppedBeforeCashout']), payoutHeldUsd: num(c.payoutHeldUsd), attackPayoutUsd: num(c.attackPayoutUsd),
    friction: pick(c.friction, ['stepUpsPer1000BenignLogins', 'benignStepUps', 'benignHolds', 'benignHeldUsd']), falseLockRecommendations: num(c.falseLockRecommendations),
    campaigns: c.campaigns ? pick(c.campaigns, ['groundTruth', 'detected', 'meanJaccard', 'falseCampaigns', 'benignMembers', 'ttdMinutesMedian']) : null,
    model: c.model ? pick(c.model, ['scoredEvents', 'unscoredEvents']) : null, spendUsd: num(c.spendUsd)
  };
}

export function benchmarkReportView(r) {
  const f = r.frozen ?? {};
  return {
    reportId: r.reportId, generator: code(r.generator), createdAt: TS_RE.test(String(r.createdAt)) ? r.createdAt : null,
    seeds: Array.isArray(r.seeds) ? r.seeds.filter(Number.isInteger).slice(0, 50) : [], anchor: TS_RE.test(String(r.anchor)) ? r.anchor : null,
    episode: pick(r.episode, ['sellers', 'minutes', 'historyDays']),
    frozen: { weightsVersion: code(f.weightsVersion), featuresVersion: code(f.featuresVersion), killChainVersion: code(f.killChainVersion), actionRulesVersion: code(f.actionRulesVersion), campaignVersion: code(f.campaignVersion), modelVersion: code(f.modelVersion),
      modelSha256: /^[0-9a-f]{64}$/.test(String(f.modelSha256)) ? f.modelSha256 : null, modelBands: pick(f.modelBands, ['greyFrom', 'highFrom']), bands: pick(f.bands, ['greyFrom', 'highFrom']) },
    modelSource: code(r.modelSource), tritonParity: r.tritonParity ? pick(r.tritonParity, ['maxAbsDiff', 'n']) : null,
    configs: Object.fromEntries(Object.entries(r.configs ?? {}).filter(([k]) => CODE_RE.test(k)).map(([k, c]) => [k, configView(c)])),
    limitations: Array.isArray(r.limitations) ? r.limitations.filter(x => typeof x === 'string').slice(0, 10).map(x => x.slice(0, 300)) : []
  };
}

function readFile(dir, id) {
  if (!REPORT_ID_RE.test(String(id))) return null;
  const file = path.join(dir, `${id}.json`);
  try {
    const st = lstatSync(file);
    if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_BYTES) return null;
    const r = JSON.parse(readFileSync(file, 'utf8'));
    return r && typeof r === 'object' && r.reportId === id ? r : null;
  } catch { return null; }
}

export function listBenchmarkReports({ dir = BENCHMARK_REPORTS_DIR, limit = 50 } = {}) {
  let names = [];
  try { names = readdirSync(dir); } catch { return []; }
  return names.map(n => n.replace(/\.json$/, '')).filter(id => REPORT_ID_RE.test(id)).map(id => readFile(dir, id)).filter(Boolean)
    .map(r => { const v = benchmarkReportView(r); return { reportId: v.reportId, createdAt: v.createdAt, seeds: v.seeds, configs: Object.keys(v.configs), modelSource: v.modelSource }; })
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))).slice(0, limit);
}

export function readBenchmarkReport(id, { dir = BENCHMARK_REPORTS_DIR } = {}) {
  const r = readFile(dir, id);
  return r ? benchmarkReportView(r) : null;
}
```

`overview.js`:

```js
/** Open /overview campaign counts (plan ATO-4 ruling 20): counts only, never ids, members or keys. */
export function summarizeCampaigns(campaigns, { nowMs, activeMinutes }) {
  const activeFrom = new Date(nowMs - activeMinutes * 60000).toISOString();
  const dayAgo = new Date(nowMs - 86400000).toISOString();
  const active = campaigns.filter(c => c.status === 'ACTIVE' && c.lastSeenAt >= activeFrom);
  return { active: active.length, closed24h: campaigns.filter(c => c.status === 'CLOSED' && String(c.updatedAt) >= dayAgo).length, accountsInActive: new Set(active.flatMap(c => c.members || [])).size };
}
```

`api.js`:
- imports: `CampaignStore` (`./campaigns/store.js`), `CAMPAIGN_ID_RE`, `CAMPAIGN_STATUSES` (`./constants.js`), `CAMPAIGN_CONFIG` (`./campaigns/config.js`), `summarizeCampaigns` (`./overview.js`), `BENCHMARK_REPORTS_DIR`, `REPORT_ID_RE`, `listBenchmarkReports`, `readBenchmarkReport` (`./benchmark-reports.js`).
- `export const CAMPAIGN_STATUS_KEYS = Object.freeze({ ...COMMON_KEYS, graph: 'code', ticks: 'count', tickFailed: 'count', graphFailed: 'count', lastTickAt: 'ts', lastTickMs: 'count', lastFailureCode: 'code', active: 'count', edgesLastTick: 'count', campaignsFound: 'count', truncated: 'bool', indexHits: 'count', countersObserved: 'count', countersUnavailable: 'count', countersTimeouts: 'count', countersLastFailureCode: 'code', hotHits: 'counts' });`; `/status` adds `...(rt && 'campaignsStatus' in rt ? { campaigns: componentStatus(rt.campaignsStatus, rt.campaigns, CAMPAIGN_STATUS_KEYS) } : {})`.
- views:

```js
const keyPrefix = (k) => { const [kind, hex] = String(k).split(':'); return `${kind}:${String(hex ?? '').slice(0, 12)}`; };
export const campaignView = (c, { full = false } = {}) => ({
  campaignId: c.campaignId, status: c.status, version: c.version ?? null, memberCount: c.memberCount ?? (c.members || []).length,
  members: full ? [...(c.members || [])] : (c.members || []).slice(0, 50), membersTruncated: !full && (c.members || []).length > 50,
  infrastructure: (c.infrastructure || []).map(i => ({ kind: i.kind, key: keyPrefix(i.key), net: i.net ?? null })), seedKinds: [...(c.seedKinds || [])],
  firstSeenAt: c.firstSeenAt, lastSeenAt: c.lastSeenAt, detectedAt: c.detectedAt, unresolvedMembers: c.unresolvedMembers ?? 0, simulated: c.simulated === true
});
export const campaignGraphView = (c) => ({
  campaignId: c.campaignId,
  nodes: [...(c.members || []).map(m => ({ id: `acct:${m}`, kind: 'account', label: m })), ...(c.infrastructure || []).map(i => ({ id: `infra:${keyPrefix(i.key)}`, kind: i.kind, label: keyPrefix(i.key), net: i.net ?? null }))],
  links: (c.links || []).map(l => ({ source: `acct:${l.member}`, target: `infra:${keyPrefix(l.key)}` }))
});
```

- `createAtoSecurityRouter({ ..., benchmarkReportsDir = BENCHMARK_REPORTS_DIR })`; `const campaignStore = () => new CampaignStore({ getDb });`; `const migration025 = (res) => res.status(503).json({ success: false, error: 'ATO campaign table missing: apply migration 025', migrationRequired: true });`.
- overview: `overviewCampaigns(since)` (never rejects): `try { const { campaigns } = await campaignStore().listSince({ sinceIso: new Date(now() - 2 * 86400000).toISOString(), limit: 5000 }); return { campaigns: summarizeCampaigns(campaigns, { nowMs: now(), activeMinutes: CAMPAIGN_CONFIG.graph.activeMinutes }), campaignsMigrationRequired: false }; } catch (err) { return { campaigns: null, campaignsMigrationRequired: isMissingAtoTable(err) }; }` — added to the overview `Promise.all` and spread into the cached result.
- routes:

```js
  router.get('/campaigns', adminRead, async (req, res) => {
    try {
      const hours = intParam(req.query, 'hours', 168, 1, MAX_HOURS);
      const limit = intParam(req.query, 'limit', 50, 1, 200);
      const status = enumParam(req.query, 'status', CAMPAIGN_STATUSES);
      const { campaigns, truncated } = await campaignStore().listSince({ sinceIso: sinceOf(hours, now()), status, limit });
      res.json({ success: true, data: { hours, truncated, campaigns: campaigns.map(c => campaignView(c)) } });
    } catch (err) { if (isMissingAtoTable(err)) return migration025(res); fail(res, err); }
  });
  router.get('/campaigns/:campaignId', adminRead, async (req, res) => {
    if (!CAMPAIGN_ID_RE.test(req.params.campaignId)) return res.status(400).json({ success: false, error: 'invalid campaignId' });
    try {
      const c = await campaignStore().get(req.params.campaignId);
      if (!c) return res.status(404).json({ success: false, error: 'campaign not found' });
      res.json({ success: true, data: campaignView(c, { full: true }) });
    } catch (err) { if (isMissingAtoTable(err)) return migration025(res); fail(res, err); }
  });
  router.get('/campaigns/:campaignId/graph', adminRead, async (req, res) => {
    if (!CAMPAIGN_ID_RE.test(req.params.campaignId)) return res.status(400).json({ success: false, error: 'invalid campaignId' });
    try {
      const c = await campaignStore().get(req.params.campaignId);
      if (!c) return res.status(404).json({ success: false, error: 'campaign not found' });
      res.json({ success: true, data: campaignGraphView(c) });
    } catch (err) { if (isMissingAtoTable(err)) return migration025(res); fail(res, err); }
  });
  router.get('/benchmark/reports', (_req, res) => res.json({ success: true, data: { reports: listBenchmarkReports({ dir: benchmarkReportsDir }) } }));
  router.get('/benchmark/reports/:reportId', (req, res) => {
    if (!REPORT_ID_RE.test(req.params.reportId)) return res.status(400).json({ success: false, error: 'invalid reportId' });
    const r = readBenchmarkReport(req.params.reportId, { dir: benchmarkReportsDir });
    return r ? res.json({ success: true, data: r }) : res.status(404).json({ success: false, error: 'report not found' });
  });
```

Extend the file header: "ATO-4: admin campaign routes (members are seller ids; infrastructure as kind + 12-hex prefix of the keyed hash; never raw values), open benchmark reports from stored files (whitelisted), open `/overview.campaigns` counts and `/status.campaigns` / `/status.model` whitelists."

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npx vitest run backend/services/ato backend/gateway/__tests__/safety-cors.test.js`
Expected: PASS (CORS already covers `/api/ato/security/**`).

- [ ] **Step 5: Commit**

```bash
git add backend/services/ato/benchmark-reports.js backend/services/ato/api.js backend/services/ato/overview.js backend/services/ato/__tests__/api-intelligence.test.js backend/services/ato/__tests__/label-wall.test.js
git commit -m "feat(ato): admin campaign routes (hashed infrastructure prefixes), open benchmark reports (whitelisted), overview campaign counts, status whitelists

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---
### Task 14: UI — Campaigns page (`/ato/campaigns`, admin), ATO Benchmark page (`/ato/benchmark`) and the Overview "Active campaigns" tile

**Files:**
- Create: `src/pages/ato/Campaigns.jsx`, `src/pages/ato/AtoBenchmark.jsx`, `src/components/ato/CampaignGraph.jsx`, `src/components/ato/ActiveCampaignsTile.jsx`
- Modify: `src/components/ato/atoFormat.js` (helpers), `src/App.jsx:12-14,225-228` (routes), `src/components/Layout.jsx:67-71` (sidebar), `src/pages/ato/AtoOverview.jsx` (tile), `backend/services/ato/__tests__/ui-ato-format.test.js`

**Interfaces:**
- Consumes: `atoRequest`, `hasAdminToken` (`atoApi.js`); routes from Task 13 (`/campaigns`, `/campaigns/:id`, `/campaigns/:id/graph`, `/benchmark/reports`, `/benchmark/reports/:id`, `/overview.campaigns`); `react-force-graph-2d` (already a dependency, used by `src/pages/SellerNetworkAnalysis.jsx:7`).
- Produces (`atoFormat.js`, pure, tested): `CAMPAIGN_STATUS_CLASS`, `INFRA_KIND_LABEL`, `infraLabel(i)`, `toGraphData(graph)`, `BENCHMARK_CONFIG_LABELS`, `benchmarkRows(report) -> [{ key, label, values: { <config>: string } }]`, `fmtPct(x)`, `fmtUsd(x)`.

- [ ] **Step 1: Write the failing tests** — append to `backend/services/ato/__tests__/ui-ato-format.test.js` (and extend its import list):

```js
describe('ATO-4 UI helpers', () => {
  it('infrastructure labels show the kind and the key prefix only', () => {
    expect(infraLabel({ kind: 'bank', key: 'bank:0123456789ab', net: null })).toBe('Payout account · 0123456789ab');
    expect(infraLabel({ kind: 'ip', key: 'ip:abcdefabcdef', net: 'vpn' })).toBe('IP (vpn) · abcdefabcdef');
    expect(infraLabel({ kind: 'nope', key: 'x', net: null })).toBe('—');
  });
  it('toGraphData keeps nodes and links the API returned and drops links to unknown nodes', () => {
    const g = toGraphData({ nodes: [{ id: 'acct:SLR-1', kind: 'account', label: 'SLR-1' }, { id: 'infra:bank:0123456789ab', kind: 'bank', label: 'bank:0123456789ab' }], links: [{ source: 'acct:SLR-1', target: 'infra:bank:0123456789ab' }, { source: 'acct:SLR-9', target: 'infra:bank:0123456789ab' }] });
    expect(g.nodes).toHaveLength(2);
    expect(g.links).toEqual([{ source: 'acct:SLR-1', target: 'infra:bank:0123456789ab' }]);
    expect(toGraphData(null)).toEqual({ nodes: [], links: [] });
  });
  it('benchmarkRows: one row per metric with a value per configuration', () => {
    const cfg = (detected) => ({ detection: { byType: { phishing: { labels: 6, detected, rate: detected / 6, ttdSeconds: { median: 30, p90: 60 } } }, accountTakeover: { labels: 24, detected: detected + 18, rate: (detected + 18) / 24 } }, cashout: { withCashout: 24, stoppedBeforeCashout: 24 }, payoutHeldUsd: 1000, attackPayoutUsd: 1200, friction: { stepUpsPer1000BenignLogins: 197.5 }, falseLockRecommendations: 5, campaigns: { meanJaccard: 0.9, falseCampaigns: 1 }, spendUsd: 0 });
    const rows = benchmarkRows({ configs: { rules: cfg(5), rules_model: cfg(6) } });
    const at = rows.find(r => r.key === 'takeovers');
    expect(at.values).toEqual({ rules: '23/24 (95.8%)', rules_model: '24/24 (100.0%)' });
    expect(rows.find(r => r.key === 'type:phishing').values.rules).toBe('5/6 (83.3%)');
    expect(rows.find(r => r.key === 'friction').values.rules).toBe('197.5');
    expect(rows.find(r => r.key === 'held').values.rules).toBe('$1,000 of $1,200');
    expect(benchmarkRows(null)).toEqual([]);
    expect(Object.keys(BENCHMARK_CONFIG_LABELS)).toEqual(['rules', 'rules_no_campaign', 'rules_model', 'rules_agent', 'all']);
  });
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npx vitest run backend/services/ato/__tests__/ui-ato-format.test.js`
Expected: FAIL (helpers not exported).

- [ ] **Step 3: Implement**

`atoFormat.js` (append):

```js
// ATO-4: campaigns and benchmark (pure; React children only)
export const CAMPAIGN_STATUS_CLASS = { ACTIVE: 'bg-red-500/15 text-red-300', CLOSED: 'bg-gray-700/60 text-gray-300' }
export const INFRA_KIND_LABEL = { bank: 'Payout account', device: 'Device', ip: 'IP', asn: 'Network (ASN)' }
export function infraLabel(i) {
  const name = INFRA_KIND_LABEL[i?.kind]
  if (!name) return '—'
  const prefix = String(i.key || '').split(':')[1] || ''
  return `${name}${i.kind === 'ip' && i.net ? ` (${i.net})` : ''} · ${prefix}`
}
export function toGraphData(graph) {
  const nodes = Array.isArray(graph?.nodes) ? graph.nodes.map(n => ({ id: String(n.id), kind: String(n.kind), label: String(n.label ?? '') })) : []
  const ids = new Set(nodes.map(n => n.id))
  const links = Array.isArray(graph?.links) ? graph.links.filter(l => ids.has(l.source) && ids.has(l.target)).map(l => ({ source: l.source, target: l.target })) : []
  return { nodes, links }
}
export const fmtPct = (x) => (typeof x === 'number' && Number.isFinite(x) ? `${(x * 100).toFixed(1)}%` : '—')
export const fmtUsd = (x) => (typeof x === 'number' && Number.isFinite(x) ? `$${Math.round(x).toLocaleString('en-US')}` : '—')
export const BENCHMARK_CONFIG_LABELS = Object.freeze({ rules: 'Rules', rules_no_campaign: 'Rules without campaigns', rules_model: 'Rules + model', rules_agent: 'Rules + agent', all: 'All' })
const frac = (d, n, rate) => (Number.isFinite(n) && n > 0 ? `${d}/${n} (${fmtPct(rate ?? d / n)})` : '—')
export function benchmarkRows(report) {
  const configs = report?.configs
  if (!configs || typeof configs !== 'object') return []
  const names = Object.keys(configs)
  const row = (key, label, fn) => ({ key, label, values: Object.fromEntries(names.map(n => { try { return [n, fn(configs[n]) ?? '—'] } catch { return [n, '—'] } })) })
  const types = [...new Set(names.flatMap(n => Object.keys(configs[n]?.detection?.byType || {})))].sort()
  return [
    row('takeovers', 'Account takeovers detected', c => frac(c.detection.accountTakeover.detected, c.detection.accountTakeover.labels, c.detection.accountTakeover.rate)),
    ...types.map(t => row(`type:${t}`, `Detected: ${t.replace(/_/g, ' ')}`, c => { const m = c.detection.byType[t]; return m ? frac(m.detected, m.labels, m.rate) : '—' })),
    row('stopped', 'Stopped before cash-out', c => frac(c.cashout.stoppedBeforeCashout, c.cashout.withCashout)),
    row('held', 'Payout dollars held', c => `${fmtUsd(c.payoutHeldUsd)} of ${fmtUsd(c.attackPayoutUsd)}`),
    row('friction', 'Step-ups per 1,000 benign logins', c => (c.friction.stepUpsPer1000BenignLogins ?? '—').toString()),
    row('falseLocks', 'False lock recommendations', c => String(c.falseLockRecommendations ?? '—')),
    ...types.map(t => row(`ttd:${t}`, `Time to detect, median s: ${t.replace(/_/g, ' ')}`, c => String(c.detection.byType[t]?.ttdSeconds?.median ?? '—'))),
    row('campaignJaccard', 'Campaign match (mean Jaccard)', c => (c.campaigns ? String(c.campaigns.meanJaccard ?? '—') : 'n/a')),
    row('falseCampaigns', 'False campaigns', c => (c.campaigns ? String(c.campaigns.falseCampaigns ?? '—') : 'n/a')),
    row('spend', 'Spend', c => `$${Number(c.spendUsd || 0).toFixed(2)}`)
  ]
}
```

`src/components/ato/ActiveCampaignsTile.jsx`:

```jsx
// src/components/ato/ActiveCampaignsTile.jsx — open counts only (spec §11 Overview "active campaigns"; plan ATO-4 ruling 20).
import { useEffect, useState } from 'react'
import { Network } from 'lucide-react'
import { atoRequest } from './atoApi'

export default function ActiveCampaignsTile() {
  const [c, setC] = useState(undefined)
  const [error, setError] = useState(null)
  useEffect(() => {
    let live = true
    atoRequest('/overview?hours=24').then(d => { if (live) setC(d.campaigns ?? null) }).catch(e => { if (live) setError(e.message) })
    return () => { live = false }
  }, [])
  return (
    <section className="rounded-xl border border-gray-800 bg-gray-900/60 p-4">
      <h2 className="mb-2 flex items-center gap-2 text-sm font-semibold uppercase tracking-wide text-gray-400"><Network className="h-4 w-4" />Active campaigns</h2>
      {error && <p className="text-xs text-red-300">{error}</p>}
      {c === null && <p className="text-sm text-gray-500">No campaign data (campaign detection off or migration 025 not applied).</p>}
      {c && (
        <div className="flex flex-wrap gap-6">
          <div><div className="text-3xl font-bold text-white tabular-nums">{c.active}</div><div className="text-xs text-gray-500">active</div></div>
          <div><div className="text-3xl font-bold text-gray-300 tabular-nums">{c.accountsInActive}</div><div className="text-xs text-gray-500">accounts in active campaigns</div></div>
          <div><div className="text-3xl font-bold text-gray-400 tabular-nums">{c.closed24h}</div><div className="text-xs text-gray-500">closed in 24 h</div></div>
        </div>
      )}
      <p className="mt-3 text-xs text-gray-500">Accounts sharing infrastructure (payout account, device, anonymising IP). In shadow the boost only changes would-have records. Details on the Campaigns page (admin).</p>
    </section>
  )
}
```

Add `<ActiveCampaignsTile />` to `AtoOverview.jsx` in the `xl:grid-cols-2` grid after `KillChainFunnelCard` (import it).

`src/components/ato/CampaignGraph.jsx`:

```jsx
// src/components/ato/CampaignGraph.jsx — shared-infrastructure graph of one campaign (admin). Labels are seller ids and
// hashed-key prefixes from the API; nothing is rendered as HTML.
import ForceGraph2D from 'react-force-graph-2d'
import { toGraphData, INFRA_KIND_LABEL } from './atoFormat'

const COLOR = { account: '#60a5fa', bank: '#f87171', device: '#fbbf24', ip: '#a78bfa', asn: '#9ca3af' }
export default function CampaignGraph({ graph }) {
  const data = toGraphData(graph)
  if (!data.nodes.length) return <p className="text-sm text-gray-500">No graph for this campaign.</p>
  return (
    <div className="h-[420px] overflow-hidden rounded-lg border border-gray-800">
      <ForceGraph2D
        graphData={data}
        backgroundColor="#0b0f19"
        nodeLabel={n => (n.kind === 'account' ? n.label : `${INFRA_KIND_LABEL[n.kind] ?? n.kind} ${n.label}`)}
        nodeColor={n => COLOR[n.kind] ?? '#9ca3af'}
        nodeVal={n => (n.kind === 'account' ? 4 : 8)}
        linkColor={() => '#4b5563'}
      />
    </div>
  )
}
```

(`nodeLabel` strings are shown as canvas tooltips by the library; they are plain text from the API: seller ids and key prefixes.)

`src/pages/ato/Campaigns.jsx`:

```jsx
// src/pages/ato/Campaigns.jsx — Campaigns (spec §11, ATO-4): accounts sharing infrastructure, admin-only.
import { useEffect, useState } from 'react'
import { Network } from 'lucide-react'
import { atoRequest, hasAdminToken } from '../../components/ato/atoApi'
import { CAMPAIGN_STATUS_CLASS, infraLabel, fmtTime } from '../../components/ato/atoFormat'
import CampaignGraph from '../../components/ato/CampaignGraph'

export default function Campaigns() {
  const admin = hasAdminToken()
  const [status, setStatus] = useState('ACTIVE')
  const [list, setList] = useState(null)
  const [selected, setSelected] = useState(null)
  const [detail, setDetail] = useState(null)
  const [graph, setGraph] = useState(null)
  const [error, setError] = useState(null)
  useEffect(() => {
    if (!admin) return
    let live = true
    atoRequest(`/campaigns?hours=720&limit=100${status ? `&status=${status}` : ''}`, { admin: true })
      .then(d => { if (live) { setList(d.campaigns); setError(null) } })
      .catch(e => { if (live) setError(e.migrationRequired ? 'Apply migration 025 first.' : e.adminRequired ? 'The admin token was rejected (set it on the Review Queue page).' : e.message) })
    return () => { live = false }
  }, [admin, status])
  useEffect(() => {
    if (!selected) return
    let live = true
    Promise.all([atoRequest(`/campaigns/${selected}`, { admin: true }), atoRequest(`/campaigns/${selected}/graph`, { admin: true })])
      .then(([d, g]) => { if (live) { setDetail(d); setGraph(g) } })
      .catch(e => { if (live) setError(e.message) })
    return () => { live = false }
  }, [selected])
  return (
    <div className="space-y-6">
      <div className="flex items-center gap-3">
        <Network className="h-7 w-7 text-red-400" />
        <div>
          <h1 className="text-2xl font-bold text-white">Campaigns</h1>
          <p className="text-sm text-gray-400">Accounts clustered by shared infrastructure: one payout account, one device, or an anonymising IP failing logins across accounts. Infrastructure is shown only as keyed-hash prefixes. Detection never reads ground truth; in shadow the score boost changes would-have records only.</p>
        </div>
      </div>
      {!admin ? <p className="text-sm text-gray-500">Campaigns need the admin token. Save it on the Review Queue page first.</p> : (
        <div className="grid gap-6 xl:grid-cols-[minmax(0,1fr)_minmax(0,2fr)]">
          <section className="rounded-xl border border-gray-800 bg-gray-900/60 p-4">
            <div className="mb-3 flex items-center gap-2 text-xs">
              {['ACTIVE', 'CLOSED', ''].map(s => <button key={s || 'all'} onClick={() => setStatus(s)} className={`rounded px-2 py-1 ${status === s ? 'bg-gray-700 text-white' : 'text-gray-400 hover:text-white'}`}>{s || 'All'}</button>)}
            </div>
            {error && <p className="text-xs text-red-300">{error}</p>}
            {list && !list.length && <p className="text-sm text-gray-500">No campaigns in the last 30 days.</p>}
            <ul className="space-y-2">
              {(list || []).map(c => (
                <li key={c.campaignId}>
                  <button onClick={() => setSelected(c.campaignId)} className={`w-full rounded-lg border p-2 text-left text-sm ${selected === c.campaignId ? 'border-red-500/60 bg-gray-800' : 'border-gray-800 hover:bg-gray-800/60'}`}>
                    <div className="flex items-center justify-between"><span className="font-mono text-gray-200">{c.campaignId}</span><span className={`rounded px-1.5 py-0.5 text-xs ${CAMPAIGN_STATUS_CLASS[c.status] ?? ''}`}>{c.status}</span></div>
                    <div className="mt-1 text-xs text-gray-400">{c.memberCount} accounts · {c.seedKinds.join(', ')} · last seen {fmtTime(c.lastSeenAt)}</div>
                  </button>
                </li>
              ))}
            </ul>
          </section>
          <section className="rounded-xl border border-gray-800 bg-gray-900/60 p-4">
            {!detail ? <p className="text-sm text-gray-500">Select a campaign.</p> : (
              <div className="space-y-4">
                <div className="grid gap-2 text-sm text-gray-300 md:grid-cols-2">
                  <div>Detected {fmtTime(detail.detectedAt)}</div><div>First seen {fmtTime(detail.firstSeenAt)}</div>
                  <div>{detail.memberCount} accounts{detail.unresolvedMembers ? ` (+${detail.unresolvedMembers} outside the read window)` : ''}</div><div>Version {detail.version}</div>
                </div>
                <div>
                  <h3 className="mb-1 text-xs font-semibold uppercase text-gray-500">Shared infrastructure</h3>
                  <ul className="text-sm text-gray-300">{detail.infrastructure.map(i => <li key={i.key}>{infraLabel(i)}</li>)}</ul>
                </div>
                <div>
                  <h3 className="mb-1 text-xs font-semibold uppercase text-gray-500">Accounts</h3>
                  <p className="text-xs text-gray-400">{detail.members.join(', ')}</p>
                </div>
                <CampaignGraph graph={graph} />
              </div>
            )}
          </section>
        </div>
      )}
    </div>
  )
}
```

`src/pages/ato/AtoBenchmark.jsx`:

```jsx
// src/pages/ato/AtoBenchmark.jsx — ATO Benchmark (spec §11, ATO-4): configuration comparison from stored reports (open; counts and rates only).
import { useEffect, useState } from 'react'
import { Gauge } from 'lucide-react'
import { atoRequest } from '../../components/ato/atoApi'
import { benchmarkRows, BENCHMARK_CONFIG_LABELS, fmtTime } from '../../components/ato/atoFormat'

export default function AtoBenchmark() {
  const [reports, setReports] = useState(null)
  const [id, setId] = useState(null)
  const [report, setReport] = useState(null)
  const [error, setError] = useState(null)
  useEffect(() => {
    let live = true
    atoRequest('/benchmark/reports').then(d => { if (live) { setReports(d.reports); setId(d.reports[0]?.reportId ?? null) } }).catch(e => { if (live) setError(e.message) })
    return () => { live = false }
  }, [])
  useEffect(() => {
    if (!id) return
    let live = true
    atoRequest(`/benchmark/reports/${id}`).then(d => { if (live) setReport(d) }).catch(e => { if (live) setError(e.message) })
    return () => { live = false }
  }, [id])
  const rows = benchmarkRows(report)
  const names = report ? Object.keys(report.configs) : []
  return (
    <div className="space-y-6">
      <div className="flex items-center gap-3">
        <Gauge className="h-7 w-7 text-sky-400" />
        <div>
          <h1 className="text-2xl font-bold text-white">ATO Benchmark</h1>
          <p className="text-sm text-gray-400">Fresh seeded episodes on held-out seeds, scored in an isolated namespace with a frozen configuration, every ATO action policy at block in a private copy. Simulated traffic only; per-type numbers rest on few labels.</p>
        </div>
      </div>
      {error && <p className="text-xs text-red-300">{error}</p>}
      {reports && !reports.length && <p className="text-sm text-gray-500">No stored benchmark yet (npm run ato:benchmark -- --write).</p>}
      {reports?.length > 0 && (
        <select value={id ?? ''} onChange={e => setId(e.target.value)} className="rounded border border-gray-700 bg-gray-900 px-2 py-1 text-sm text-gray-200">
          {reports.map(r => <option key={r.reportId} value={r.reportId}>{r.reportId} · seeds {r.seeds.join(',')} · {fmtTime(r.createdAt)}</option>)}
        </select>
      )}
      {report && (
        <section className="overflow-x-auto rounded-xl border border-gray-800 bg-gray-900/60 p-4">
          <p className="mb-3 text-xs text-gray-500">Frozen: {report.frozen.weightsVersion}, {report.frozen.featuresVersion}, {report.frozen.killChainVersion}, {report.frozen.campaignVersion}, {report.frozen.modelVersion} ({String(report.frozen.modelSha256 || '').slice(0, 12)}); model source {report.modelSource ?? 'n/a'}{report.tritonParity ? `; Triton parity |Δp| ≤ ${report.tritonParity.maxAbsDiff}` : ''}.</p>
          <table className="w-full text-sm">
            <thead><tr className="text-left text-xs uppercase text-gray-500"><th className="py-1 pr-4">Metric</th>{names.map(n => <th key={n} className="py-1 pr-4">{BENCHMARK_CONFIG_LABELS[n] ?? n}</th>)}</tr></thead>
            <tbody>{rows.map(r => <tr key={r.key} className="border-t border-gray-800"><td className="py-1 pr-4 text-gray-400">{r.label}</td>{names.map(n => <td key={n} className="py-1 pr-4 tabular-nums text-gray-200">{r.values[n]}</td>)}</tr>)}</tbody>
          </table>
          <ul className="mt-3 list-disc pl-5 text-xs text-gray-500">{report.limitations.map((l, i) => <li key={i}>{l}</li>)}</ul>
        </section>
      )}
    </div>
  )
}
```

`App.jsx`: import both pages; add `<Route path="/ato/campaigns" element={<Campaigns />} />` and `<Route path="/ato/benchmark" element={<AtoBenchmark />} />` next to `/ato/recovery`. `Layout.jsx` children: after `Recovery Cases`, `{ name: 'Campaigns', href: '/ato/campaigns' }, { name: 'ATO Benchmark', href: '/ato/benchmark' }`.

- [ ] **Step 4: Run the tests and the build**

Run: `npx vitest run backend/services/ato/__tests__/ui-ato-format.test.js`
Expected: PASS.

Run: `npx vite build`
Expected: success (no new dependency).

- [ ] **Step 5: Commit**

```bash
git add src/pages/ato/Campaigns.jsx src/pages/ato/AtoBenchmark.jsx src/components/ato/CampaignGraph.jsx src/components/ato/ActiveCampaignsTile.jsx src/components/ato/atoFormat.js src/App.jsx src/components/Layout.jsx src/pages/ato/AtoOverview.jsx backend/services/ato/__tests__/ui-ato-format.test.js
git commit -m "feat(ato): Campaigns page (admin, hashed infrastructure graph), ATO Benchmark page (stored reports), Overview active-campaigns tile

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---
### Task 15a (subagent): Live integration test, docs, unit verification

**Files:**
- Create: `backend/services/ato/__tests__/ato-4.integration.js`
- Modify: `CLAUDE.md` (new section "ATO — intelligence (ATO-4)", without real numbers; 15b adds them)

**Interfaces:**
- Consumes: everything above; `snapshotSafety`, `countTables`, `waitForConsumerReady`, `stripProductionEvidence`, `stable` (`helpers/stack.js:6-60`, F5); `GroundTruthStore` (tests are outside the label wall); `selectSellers`, `writeRun` (`runner.js:25,54`); real `getRedisClient` / `isRedisAvailable` / `closeRedis`, `getNeo4jDriver` / `closeNeo4j`.
- Produces: the ATO-4 integration file (run by the controller in 15b) and the ATO-4 docs section.

- [ ] **Step 1: The integration test** — `backend/services/ato/__tests__/ato-4.integration.js`:

```js
// backend/services/ato/__tests__/ato-4.integration.js
/**
 * ATO-4 on the production stack: Postgres with migrations 022-025, real Kafka, Redis (CACHE_BACKEND=redis), Neo4j
 * (GRAPH_BACKEND=neo4j), Triton serving ato-risk-v1, the gateway STOPPED (own consumer group). One simulator run (16 free
 * sellers, 6 days of history, 60 live minutes, all five campaigns + takeover_ring) is ingested with the real model step
 * (Triton client), real campaign detection (Redis counters, Neo4j graph job) under a TEST-ONLY infrastructure secret (keys
 * never collide with live ones), and prevention with the live read-only policy registry (TS-ATO-MODEL and every action
 * policy shadow) and read-only controls. Free: no LLM path is called (no reviewer). Asserts: model scores recorded beside an
 * unchanged score; nothing decided differently because of the model (no model_raise); the ring clustered into one ACX-
 * campaign through Neo4j and the same campaigns from the memory graph; Redis and Neo4j hold keyed hashes only; no WS leak;
 * policies / containment / controls unchanged (TS-ATO rows without metrics.production); cleanup to zero rows in Postgres and
 * Neo4j. This file reads ground truth to pick the ring accounts for its assertions (tests are outside the label wall).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomBytes } from 'crypto';
import { initializeDb, getDbOps, getDbBackendType } from '../../../shared/common/database-factory.js';
import { getStreamingBackend, getStreamingBackendType } from '../../../streaming/streaming-factory.js';
import { getEventBus } from '../../../gateway/websocket/event-bus.js';
import { PolicyRegistry, createDbPolicyStore } from '../../../agents/core/safety/policy-registry.js';
import { SafetyControls, createDbControlsStore } from '../../../agents/core/safety/controls.js';
import { createInferenceClient } from '../../../agents/core/account-security/inference-client.js';
import { INFRA_KEY_RE } from '../../../agents/core/account-security/infra-hash.js';
import { getRedisClient, isRedisAvailable } from '../../../shared/common/redis-client.js';
import { getNeo4jDriver, closeNeo4j } from '../../../graph/neo4j-client.js';
import { MemoryCampaignGraph } from '../../../evaluation/shared/memory-campaign-graph.js';
import { ATO_TABLES, PREVENTION_TABLES, CAMPAIGN_TABLES } from '../tables.js';
import { createAtoIngestion } from '../ingestion.js';
import { createAtoPrevention } from '../prevention.js';
import { loadModelMeta } from '../model/model-meta.js';
import { ModelScorer, tritonBackend } from '../model/model-scorer.js';
import { createCampaignService } from '../campaigns/service.js';
import { RedisCounterStore } from '../campaigns/redis-counter-store.js';
import { Neo4jCampaignGraph } from '../campaigns/neo4j-graph.js';
import { CampaignStore } from '../campaigns/store.js';
import { edgesFromEvents, aggregateEdges, detectCampaigns } from '../campaigns/detect.js';
import { CAMPAIGN_CONFIG } from '../campaigns/config.js';
import { ATO_POLICY_IDS } from '../policies/ato-pack.js';
import { ACCOUNT_FIELD, AUTH_TOPIC, CAMPAIGN_ID_RE } from '../constants.js';
import { EventStore } from '../../../agents/core/account-security/events.js';
import { planRun, ALL_CAMPAIGN_TYPES, RING_CAMPAIGN } from '../simulator/plan.js';
import { selectSellers, writeRun } from '../simulator/runner.js';
import { cleanupRun, countRunRows } from '../simulator/cleanup.js';
import { GroundTruthStore } from '../simulator/ground-truth-store.js';
import { snapshotSafety, countTables, waitForConsumerReady, stripProductionEvidence } from './helpers/stack.js';

const tag = randomBytes(3).toString('hex');
const SEED = parseInt(tag, 16);
const RUN_ID = `SIM-IT4-${tag}`;
const GROUP = `ato-ingestion-it4-${tag}`;
const TEST_SECRET = `ato-it4-secret-${randomBytes(16).toString('hex')}`;   // test-only: keys never collide with live ones
const OTHER_TABLES = ['sellers', 'ato_events', 'profile_updates', 'risk_events', 'seller_risk_profiles', 'cases', 'payouts', 'safety_labels', 'safety_reviewers'];
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const db = () => getDbOps();
let streaming, ing, prevention, campaigns, graph, scorer, plan, before, countsBefore, unsubscribe, labels;
const bus = [];

const readOnlyPolicies = () => { const live = createDbPolicyStore(getDbOps); return { loadAll: live.loadAll, load: live.load, save: async () => { throw new Error('read-only policy store (ATO-4 integration never writes policies)'); } }; };
const readOnlyControls = () => { const live = createDbControlsStore(getDbOps); return { load: live.load, save: async () => { throw new Error('read-only controls store'); } }; };
const runEvents = async () => new EventStore({ getDb: getDbOps, accountField: ACCOUNT_FIELD }).listByRun(RUN_ID);

beforeAll(async () => {
  await initializeDb();
  if (getDbBackendType() !== 'postgres') throw new Error('ato-4.integration requires DB_BACKEND=postgres');
  for (const t of [...Object.keys(ATO_TABLES), ...Object.keys(PREVENTION_TABLES), ...Object.keys(CAMPAIGN_TABLES)]) await db().count(t);   // throws if 022-025 missing
  before = await snapshotSafety(db());
  countsBefore = await countTables(db(), OTHER_TABLES);
  const registry = new PolicyRegistry({ store: readOnlyPolicies() });
  await registry.init();
  for (const id of Object.values(ATO_POLICY_IDS)) if (registry.get(id)?.mode !== 'shadow') throw new Error(`${id} must exist in shadow: boot the gateway once on this branch, then stop it`);
  const controls = new SafetyControls({ store: readOnlyControls() });
  await controls.init();

  getRedisClient();
  for (let i = 0; i < 50 && !isRedisAvailable(); i++) await sleep(100);
  if (!isRedisAvailable()) throw new Error('ato-4.integration requires Redis (CACHE_BACKEND=redis, REDIS_URL)');
  graph = new Neo4jCampaignGraph({ getDriver: getNeo4jDriver });
  if (!(await graph.ready())) throw new Error('ato-4.integration requires Neo4j (NEO4J_URL / NEO4J_USER / NEO4J_PASSWORD)');
  await graph.ensureSchema();
  const meta = loadModelMeta();
  const client = createInferenceClient({ baseUrl: process.env.TRITON_URL, model: meta.modelName, output: meta.output.name, positiveIndex: meta.output.positiveIndex, timeoutMs: 200 });
  if (!(await client.ready())) throw new Error('ato-4.integration requires Triton serving ato-risk-v1 (restart Triton after Task 4; TRITON_URL)');
  scorer = new ModelScorer({ meta, backend: tritonBackend(client), timeoutMs: 200 });

  streaming = await getStreamingBackend();
  if (getStreamingBackendType() !== 'kafka') throw new Error('ato-4.integration requires STREAMING_BACKEND=kafka with Kafka reachable');
  unsubscribe = getEventBus().subscribe('*', (event) => { bus.push(event); });
  // scopeRunId: the job reads only this run's events, so no other run's accounts are written to Neo4j or ato_campaigns
  campaigns = createCampaignService({ getDb: getDbOps, secret: TEST_SECRET, counterStore: new RedisCounterStore({ getRedis: getRedisClient, isAvailable: isRedisAvailable }), graph, withStore: true, scopeRunId: RUN_ID, log: (m) => console.warn(m) });
  ing = createAtoIngestion({ getDb: getDbOps, groupId: GROUP, log: (m) => console.warn(m) });
  prevention = createAtoPrevention({ getDb: getDbOps, getRegistry: () => registry, getAudit: () => null, getControls: () => controls, log: (m) => console.warn(m) });
  ing.setModel(scorer);
  ing.setCampaigns(campaigns);
  ing.setPrevention(prevention);
  await ing.start({ streaming });
  await waitForConsumerReady(ing, `${GROUP}-${AUTH_TOPIC.replace(/\./g, '-')}`);

  const sellers = await selectSellers({ getDb: getDbOps, count: 16, seed: SEED });
  plan = planRun({ runId: RUN_ID, seed: SEED, sellers, anchorMs: Math.floor(Date.now() / 60000) * 60000, minutes: 60, historyDays: 6, campaigns: ALL_CAMPAIGN_TYPES });
  await writeRun({ plan, getDb: getDbOps, produce: (t, k, v) => streaming.produce(t, k, v) });
  const deadline = Date.now() + 300000;
  while (Date.now() < deadline && (await runEvents()).length < plan.events.length) await sleep(2000);
  while (prevention.queues.size) await sleep(500);
  await campaigns.tick();
  labels = await new GroundTruthStore({ getDb: getDbOps }).listByRun(RUN_ID);
}, 600000);

afterAll(async () => {
  const warn = (what) => (err) => console.warn(`[ato-4 cleanup] ${what} failed:`, String(err?.code || err?.message || err).slice(0, 120));
  try { unsubscribe?.(); } catch (e) { warn('unsubscribe')(e); }
  try { await ing?.stop(); } catch (e) { warn('ingestion stop')(e); }
  try { await prevention?.stop({ timeoutMs: 5000 }); } catch (e) { warn('prevention stop')(e); }
  try { await campaigns?.stop(); } catch (e) { warn('campaigns stop')(e); }
  try {
    const r = await cleanupRun({ getDb: getDbOps, runId: RUN_ID, graph });
    console.log(`[ato-4] cleanup ${JSON.stringify({ ato_campaigns: r.ato_campaigns, neo4j: r.neo4j })}`);
  } catch (e) { warn('cleanup')(e); }
  try { await closeNeo4j(); } catch (e) { warn('neo4j close')(e); }
}, 120000);

describe('ATO-4 on the production stack', () => {
  it('every event of the run was ingested; scored events carry a model score beside an unchanged score', async () => {
    const events = await runEvents();
    expect(events.length).toBe(plan.events.length);
    const scored = events.filter(e => e.score);
    expect(scored.length).toBeGreaterThan(100);
    const ok = scored.filter(e => e.model?.status === 'ok');
    console.log(`[ato-4] model ok ${ok.length}/${scored.length}; status ${JSON.stringify(scorer.status())}`);
    expect(ok.length / scored.length).toBeGreaterThanOrEqual(0.95);
    for (const e of ok) { expect(e.model.version).toBe('ato-risk-v1'); expect(e.model.value).toBeGreaterThanOrEqual(0); expect(e.model.value).toBeLessThanOrEqual(100); }
    for (const e of scored) { expect(e.score.signal).toBeUndefined(); expect(e.score.raw).toBeUndefined(); }
    expect(events.filter(e => e.deviceKey).every(e => INFRA_KEY_RE.test(e.deviceKey))).toBe(true);
    expect(JSON.stringify(events)).not.toMatch(/"deviceFingerprint"|fp:[0-9a-f]{24}/);
  });

  it('shadow: action records carry the model but no decision used it', async () => {
    const actions = (await db().query('ato_actions', "data->>'runId' = ?", [RUN_ID], 10000)).map(r => r.data);
    expect(actions.length).toBeGreaterThan(0);
    for (const a of actions) {
      expect(a.outcome).toBe('would_have');
      expect(a.reasonCodes).not.toContain('model_raise');
      if (a.model) expect(a.model.mode).toBe('shadow');
    }
    expect(actions.some(a => a.model?.status === 'ok')).toBe(true);
  });

  it('the ring is one ACTIVE ACX- campaign found through Neo4j; the memory graph finds the same campaigns', async () => {
    const ring = labels.filter(l => l.attackType === RING_CAMPAIGN).map(l => l.sellerId).sort();
    expect(ring.length).toBeGreaterThanOrEqual(2);
    const { campaigns: rows } = await new CampaignStore({ getDb: getDbOps }).listSince({ sinceIso: plan.windows.historyFrom });
    const mine = rows.filter(c => c.runId === RUN_ID);
    const hit = mine.find(c => ring.every(s => c.members.includes(s)));
    expect(hit).toBeTruthy();
    expect(hit.campaignId).toMatch(CAMPAIGN_ID_RE);
    expect(hit.status).toBe('ACTIVE');
    expect(JSON.stringify(mine)).not.toMatch(/CMP-|GT-|takeover|ring|phishing|btok_|fp:|\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/i);
    // parity: the same window through the memory graph gives the same campaign ids and members
    const events = await runEvents();
    const { edges, accountIdOf, runOf } = edgesFromEvents(events, { hasher: campaigns.hasher, accountField: ACCOUNT_FIELD });
    const mem = new MemoryCampaignGraph();
    await mem.upsertEdges(aggregateEdges(edges), { runOf });
    const nowIso = new Date(campaigns.stats.lastTickAt ? Date.parse(campaigns.stats.lastTickAt) : Date.now()).toISOString();
    const memFound = detectCampaigns(await mem.sharedInfra({ sinceIso: plan.windows.historyFrom, maxShare: CAMPAIGN_CONFIG.graph.maxShare }), { config: CAMPAIGN_CONFIG, nowIso, accountIdOf, runOf });
    expect(memFound.map(c => [c.campaignId, c.members])).toEqual(mine.map(c => [c.campaignId, c.members]).sort((a, b) => (a[0] < b[0] ? -1 : 1)));
  });

  it('Redis and Neo4j hold keyed hashes only', async () => {
    const keys = await getRedisClient().keys('ato:infra:v1:*');
    expect(keys.length).toBeGreaterThan(0);
    for (const k of keys) expect(k.split(':').slice(-2).join(':')).toMatch(INFRA_KEY_RE);
    const members = await getRedisClient().zrange(keys[0], 0, -1);
    for (const m of members) expect(m).toMatch(INFRA_KEY_RE);
    const session = getNeo4jDriver().session();
    try {
      const res = await session.run('MATCH (a:AtoAccount {runId: $runId})-[u:ATO_USED]->(i:AtoInfra) RETURN a.key AS a, i.key AS i, keys(a) AS ak, keys(i) AS ik LIMIT 500', { runId: RUN_ID });
      expect(res.records.length).toBeGreaterThan(0);
      for (const r of res.records) {
        expect(r.get('a')).toMatch(INFRA_KEY_RE);
        expect(r.get('i')).toMatch(INFRA_KEY_RE);
        expect([...r.get('ak')].sort()).toEqual(['key', 'runId', 'simulated']);
        expect([...r.get('ik')].every(k => ['key', 'kind', 'net'].includes(k))).toBe(true);
      }
    } finally { await session.close(); }
  });

  it('nothing reached the WebSocket bus: no event ids, campaign ids, keys or identity values', () => {
    const json = JSON.stringify(bus);
    expect(json).not.toMatch(/\bAEV-|\bSES-|ACX-|account:[0-9a-f]{24}|bank:[0-9a-f]{24}|btok_|@example\.test/);
    for (const s of plan.sellers) expect(json.includes(s)).toBe(false);
  });

  it('safety state and production tables unchanged; cleanup counts are exact', async () => {
    const now = await snapshotSafety(db());
    const strip = (p) => stripProductionEvidence(p);
    expect(strip(now.policies)).toEqual(strip(before.policies));
    expect(now.manifests).toBe(before.manifests);
    expect(now.controls).toBe(before.controls);
    expect(await countTables(db(), OTHER_TABLES)).toEqual(countsBefore);
    const c = await countRunRows({ getDb: getDbOps, runId: RUN_ID });
    expect(c.ato_campaigns).toBeGreaterThanOrEqual(1);
  });
});
```

(The cleanup assertion "zero rows remain" runs in 15b after `afterAll` with `npm run ato:simulate -- --status <runId>`; the suite logs the cleanup result. If the controller prefers it in the suite, move the cleanup into a final `it` and assert `Object.values(await countRunRows(...)).every(n => n === 0)` plus a Neo4j `count` of 0 for the run.)

- [ ] **Step 2: Docs** — add to `CLAUDE.md` after the ATO-3 section a section `## ATO — intelligence (ATO-4)` following the ATO-3 section's structure:
  - Spec / plan / briefs path; scope (model shadow-scored, campaigns, benchmark, governance, UI; no mode, containment or control change; one new policy row `TS-ATO-MODEL` in shadow).
  - Model: features v2 signals → 14-column vector (−1 = missing), parity (fixture + every training row), training export (`npm run ato:export-training`, seeds 501–560, anchors, ring included), trainer (`python3 backend/ml-training/ato/ato_train.py --mlflow none|<uri>`), params, thresholds from validation, artifacts (committed ONNX, sha256), Triton config, MLflow over REST, model step in ingestion (overlapped, 25 ms timeout, breaker, fail-open codes), stored `auth_events.model`, records `model`, blend raise-only above shadow, `/status.model`, `/model/drift` (PSI; in-memory window resets on restart).
  - Campaigns: keyed HMAC (secret source), `deviceKey`/`bankKey` on events, counters (seed rules, windows, cap, TTL, prefix `ato:infra:v1:`), graph job (5 min, horizon 7 d, MERGE, labels `AtoAccount`/`AtoInfra`/`ATO_USED`), `ato_campaigns` (migration 025, ACX- ids, ACTIVE 24 h), boost (+15, grey cap, raise types), cleanup (Postgres, Neo4j; Redis by TTL).
  - Benchmark: seeds 601–606, configurations, ONNX in process, Triton parity, paid agent configurations (`--max-usd` ≤ 1.5, one private budget, episode-bound session timeline), reports dir and the page.
  - Governance: ATO fairness scope (`--scope ato`, rates, scheduler), ATT&CK / SP 800-63B catalogues (unverified unless listed), ATO coverage and controls, cards.
  - API and UI routes.
  - Known limits (at least): simulated data only; the model's per-type numbers are coarse; the drift window is in memory; the counters use event time with plain ZADD (an out-of-order older event lowers a member's score); Neo4j nodes outside every query window are not pruned (only run cleanup deletes); the campaign boost hits benign shared infrastructure (bait, offices, VPN exits) and its friction is the Task 10 measurement; ASN is reported only; agent benchmark configurations see no legacy `ato_events` data; Redis keys of a cleaned run expire by TTL (≤ 7 d + 1 h); rotating the infrastructure secret re-keys counters and graph; campaign members beyond 200 are truncated; `unresolvedMembers` counts accounts outside the read window; the ONNX re-train must reproduce the committed sha256.
  - Tests: unit command (Node + Python), integration (`npm run test:integration:ato` now includes ATO-4; prerequisites: Redis, Neo4j, Triton with `ato-risk-v1`, migration 025, gateway booted once on the branch).
  - Leave a `**Real results (15b):**` heading with `(to be recorded by the controller)`.

- [ ] **Step 3: Unit verification**

Run:
- the Node unit command from Global Constraints;
- `python3 -m pytest backend/ml-training/ato/tests -q`;
- `npx vite build`;
- the full `npx vitest run` and compare with Task 0's baseline (report only NEW failures);
- `npm run ato:benchmark -- --seeds 601 --configs rules,rules_model` (free sanity run; not written).

Expected: all targeted suites green; the full run equals the baseline failures; the benchmark prints both configurations.

- [ ] **Step 4: Commit**

```bash
git add backend/services/ato/__tests__/ato-4.integration.js CLAUDE.md
git commit -m "test(ato): ATO-4 production-stack integration (Triton model step, Redis counters, Neo4j graph, cleanup) and docs

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 15b (controller only): migration 025, Triton restart, MLflow training run, gateway restart, live run with the ring, benchmark (incl. paid configs under caps), fairness audit, verification, results commit

Paid ceiling: **$3** for ATO-4 (estimate ≤ $2.50: two paid benchmark configurations under `--max-usd 1.25` each). ATO-2 grey reviews during the live run are ATO-2 spend under its own $0.50/day cap (ATO-3 ruling F-S6).

- [ ] **Step 1: Migration 025** (needs 024)

```bash
cd /Users/ranakhan/ClaudeCodeTest/fraud-detection-dashboard
docker exec -i fraud-detection-dashboard-postgres-1 psql -U fraud_user -d fraud_detection < backend/shared/common/migrations/025-ato-campaigns.pg.sql
docker exec -i fraud-detection-dashboard-postgres-1 psql -U fraud_user -d fraud_detection < backend/shared/common/migrations/025-ato-campaigns.pg.sql   # idempotent
PSQL="docker exec fraud-detection-dashboard-postgres-1 psql -U fraud_user -d fraud_detection -At"
$PSQL -c "select count(*) from ato_campaigns"   # 0
$PSQL -c "select indexname from pg_indexes where tablename='ato_campaigns' order by 1"   # pkey + 3
```

- [ ] **Step 2: Re-train with MLflow and load the model in Triton** (rulings 6–8)

```bash
npm run ato:export-training
python3 backend/ml-training/ato/ato_train.py --mlflow "$(grep '^MLFLOW_TRACKING_URI=' .env | cut -d= -f2-)"
git diff --stat backend/ml-training/model-repository/ato-risk-v1/1/model.onnx   # must be empty: same sha256 as Task 4 (determinism)
docker compose restart triton
for i in $(seq 1 30); do curl -sf http://localhost:8010/v2/models/ato-risk-v1/ready && break; sleep 2; done; echo
curl -s http://localhost:8010/v2/models/ato-risk-v1 | head -c 400; echo          # inputs features FP32 [-1,14]; outputs label / probabilities
```

Record: the MLflow run id (it is now in `meta.json` / `model_card.json`; commit both), the artifact upload tag (`artifact_upload=…`: `ok` or `failed:…` / `skipped:not_proxied`, ruling 6), the test metrics printed. If the sha256 differs, stop and investigate (do not commit a different model silently).

- [ ] **Step 3: Restart the gateway from the repo root**

Expect in the log:
- `[safety] Initialized: 30 policies … packs=[marketplace, ato]` (one new row);
- `[ato] model on (ato-risk-v1 via triton; shadow unless TS-ATO-MODEL is promoted; ready: yes)`;
- `[ato] campaign detection on (counters redis, graph neo4j, key derived|explicit; …)`.

`curl -s localhost:3001/api/ato/security/status | jq '.data | {model, campaigns}'` shows both enabled.

Snapshot rule (ruling 25):

```bash
$PSQL -c "select policy_id, data::text from safety_policies order by 1" > "$SCRATCH/ato4-policies-after-boot.txt"
diff <(grep -v '^TS-ATO-' "$SCRATCH/ato4-policies-after-boot.txt") <(grep -v '^TS-ATO-' "$SCRATCH/ato4-policies-before.txt") && echo "25 non-ATO policies byte-identical"
$PSQL -c "select policy_id, data->>'mode', data->>'version' from safety_policies where policy_id like 'TS-ATO-%' order by 1"   # 5 rows, all shadow; TS-ATO-MODEL version 1
$PSQL -c "select agent_id, data::text from capability_manifests order by 1" | diff - "$SCRATCH/ato4-containment-before.txt" && echo "containment identical"
$PSQL -c "select data from safety_controls where control_id='global'" | diff - "$SCRATCH/ato4-controls-before.txt" && echo "controls identical"
```

- [ ] **Step 4: Boost measurement (free)** — `npm run ato:evaluate-prevention -- --seeds 611,612,613,614,615,616 --posture both --ring --campaign-boost both`. Record benign high (identical off / on), benign grey, step-ups per 1,000 benign logins, holds, ring stopped before cash-out, campaign hit events (benign / attack).

- [ ] **Step 5: Live shadow run with the ring**
  - `npm run ato:simulate -- --seed 1414 --minutes 60 --sellers 30 --campaigns credential_stuffing,phishing,sim_swap,session_hijack,mfa_fatigue,takeover_ring --wait`, then wait 6 minutes (one graph tick after the run).
  - `$PSQL -c "select data->'model'->>'status', count(*) from auth_events where data->>'runId'='<runId>' and data->'score' is not null group by 1"`: `ok` for (nearly) all scored events.
  - `curl -s localhost:3001/api/ato/security/status | jq '.data.model, .data.campaigns'`: latency p95, breaker CLOSED; ticks ≥ 1, graph ok, active ≥ 1.
  - Admin (token in a shell variable, never echoed): `GET /api/ato/security/campaigns` lists an ACTIVE campaign whose members include the ring's accounts (check against `ato_ground_truth`, controller-only read); infrastructure keys are 12-hex prefixes; `GET /campaigns/<id>/graph` returns nodes and links.
  - `GET /api/ato/security/model/drift` (admin): samples and PSI per feature (record any `alert`).
  - Action records of the run: `model.mode` shadow everywhere, no `model_raise`; records with `campaignHits` present (would-have only).
  - Open `/overview?hours=24` shows `campaigns` counts and no ids. A WebSocket `*` subscriber during a second small run: 0 matches for `ACX-`, `account:`/`bank:` keys, seller ids, `btok_`.
  - Redis: `redis-cli --scan --pattern 'ato:infra:v1:*' | head` shows only keyed hashes. Neo4j: `MATCH (a:AtoAccount) RETURN count(a)`, and one sample node's property keys are `key`, `runId`, `simulated`.
  - Keep this run (UI fixture).

- [ ] **Step 6: Benchmark** (free rows first, then paid)

```bash
npm run ato:benchmark -- --triton-parity --write                                   # free: rules, rules_no_campaign, rules_model (ONNX) + Triton parity
npm run ato:benchmark -- --configs rules_agent --max-usd 1.25 --write              # PAID, capped
npm run ato:benchmark -- --configs all --max-usd 1.25 --write                      # PAID, capped
```

Record each configuration's numbers (detection by type, first-action stages, dollars held, friction, false locks, time to detect, campaign match) and the spend. If the first paid run already shows the agent adds nothing measurable at its cap, the controller may skip `all` (report why).

- [ ] **Step 7: Governance**
  - `npm run safety:fairness -- --scope ato --dry-run`, then without `--dry-run` (stores one ATO-scope audit). Record groups with enough data and alerts.
  - `curl -s localhost:3001/api/trust-safety/governance/coverage | jq '[.data.errors[] | select(.subject.id|startswith("TS-ATO"))] | length'` → 0; the two new catalogues present with their verification states.
  - `GET /api/trust-safety/governance/cards`: five `TS-ATO-*` policy cards with coverage items; one `ato_model` card with sha256 and the MLflow run id.

- [ ] **Step 8: UI** (headless browser; admin token only in the browser's localStorage as the existing pages use it): `/ato` shows the Active campaigns tile; `/ato/campaigns` lists the campaign and draws its graph; `/ato/benchmark` shows the stored reports; the sidebar shows both entries. If the Playwright profile is locked (ATO-3 16b), record it and rely on the build plus the API checks.

- [ ] **Step 9: Integration** — stop the gateway; `npm run test:integration:ato` (ATO-1..4; Mailpit, Redis, Neo4j, Triton up). Report the `[ato-4]` lines. Then `npm run ato:simulate -- --status SIM-IT4-<tag>` → all zero (and the Neo4j count for that run 0). Restart the gateway.

- [ ] **Step 10: Snapshots at the end** (ruling 25): the 25 non-ATO rows byte-identical; the 4 earlier `TS-ATO-*` rows identical without `metrics.production`; `TS-ATO-MODEL` shadow v1; containment and controls identical; row counts vs `ato4-rowcounts-before.txt` (ATO-4 adds none to the listed tables; report ATO-2 residue separately); `safety_fairness_audits` +1 (the ATO audit); `safety_audit_log` +1 `policy.registered` plus rollups.

- [ ] **Step 11: Record results and commit** — fill the "Real results (15b)" block of the ATO-4 section in `CLAUDE.md` (migration, training run and MLflow id, Triton load, boot lines, snapshot verdicts, boost measurement, live run, campaigns, drift, benchmark tables, fairness, coverage, cards, UI, integration, spend), and commit with `meta.json`, `model_card.json`, the benchmark reports and the training report:

```bash
git add CLAUDE.md backend/ml-training/model-repository/ato-risk-v1/meta.json backend/ml-training/model-repository/ato-risk-v1/model_card.json backend/ml-training/ato/reports/ato-risk-v1-training.json backend/evaluation/ato/reports/benchmark
git commit -m "docs(ato): record ATO-4 real results (model on Triton, campaign detection, benchmark, fairness and coverage)

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

## Open questions and spec conflicts (recommended rulings)

1. **Campaign membership as a feature vs a boost.** Spec §6 lists "active-campaign infrastructure membership (ATO-4)" among the features.
   - *Ruling 15:* apply it as a declarative decision-time boost; `campaign_infra` stays `reserved` in `features.json` (weight 0 in v4), so calibration v4 and the model's input are unchanged and the boost's benign cost is measured on its own.
   - *Alternative:* activate the feature (features v3) and recalibrate. That re-opens calibration and makes the model depend on campaign state at training time (leakage risk from the simulator's campaign structure).
2. **The simulator needs a multi-account takeover** (ruling 16). Without `takeover_ring`, "clustering takeovers that share a payout account" cannot be measured (each takeover has one target and its own attacker bank). The ring is opt-in, so no earlier number changes.
3. **Model input = signals, not raw values** (ruling 2). Signals saturate (ramps), which may cost the model some lift; raw values would need a second, Python-side encoding of objects and strings, and a second parity surface.
4. **MLflow artifacts** (ruling 6). Whether the 2.12.1 server proxies artifacts with `--default-artifact-root /mlflow/artifacts` is unverified offline; params, metrics and tags are logged either way, and the artifacts are in the repository with their hash.
5. **SP 800-63B revision** (ruling 19). Rev 3 section numbers are catalogued; Rev 4 (2025) renumbered sections. The controller decides whether to keep Rev 3 or replace the list with Rev 4 identifiers after checking the source.
6. **Fairness denominator for ATO** (ruling 18): every scored step-up-eligible event. Alternative: logins only (closer to "step-ups per login"), which would hide payout-hold and lock disparities on changes and payouts.
7. **Open benchmark reports.** The Benchmark page reads stored reports on an open route (counts and rates only, whitelisted). The controller may gate it behind the admin read token (one middleware argument).

## Self-review (writing-plans checklist)

**Spec coverage:**

| Spec / brief item | Task |
|---|---|
| §1 trained model and campaign detection measured on held-out campaigns; honest benchmark | 4 (held-out test report), 10 (boost on 611–616), 11 (benchmark 601–606), 15b |
| §2 ATO-4 row: model (sklearn → ONNX → Triton, shadow-scored), campaigns (Redis + Neo4j), isolated benchmark, fairness / coverage / cards, two pages, ≤ $3 | 1–14, rulings 24 |
| §3 layout: `backend/ml-training/ato/`, `backend/evaluation/ato/` | 1, 3, 4, 11 |
| §5/§6 one `features.json`, parity Node ↔ Python | 1, 4 (every row) |
| §7 `TS-ATO-MODEL` | 6 |
| §10 model: HGB, labels from ground truth, split by seller and time with whole campaigns held out, MLflow, skl2onnx to the repository, Triton, shadow beside the deterministic score, blend only when promoted, card, PSI + score shift, fail-open | 3, 4, 5, 6, 12, 15b |
| §10 campaigns: Redis counters per IP, ASN, device; Neo4j graph every few minutes; `ato_campaigns`; boost; fails soft | 7, 8, 9, 10 |
| §10 benchmark: isolated namespace, frozen config, six metrics, four configurations, agent paid + capped, default $0 | 11, 15b |
| §10 governance: fairness by country / language / account age; ATT&CK + SP 800-63B verified or `unverified`; cards from the pack | 12, Task 0 step 4 |
| §11 Campaigns page, ATO Benchmark page, Overview active campaigns; admin data behind the token | 13, 14 |
| §12 unit (parity, label wall) + integration + live | every task, 15a, 15b |
| §13 constraints | Global Constraints |
| R1 one new shadow row; nothing else changes | 6, 15a, 15b snapshot rule |
| R2 all model sub-requirements (incl. committed artifact decision, Triton loading decision) | rulings 2–12; 1, 3–6 |
| R3 counters (hashed, TTL, bounded, failure-soft), graph (failure-soft, bounded, idempotent MERGE), 025 (idempotent, init block, boot isolation, runId, cleanup), own id prefix, capped boost measured, no identity in Neo4j | rulings 13–16, 21; 7–10 |
| R4 benchmark specifics incl. ONNX-vs-Triton decision, parity, paid caps, seeds stated | ruling 17; 11 |
| R5 fairness, coverage, cards | rulings 18–19; 12 |
| R6 UI | 14 |
| R7 paid only by the controller, hard caps; subagents offline | Global Constraints; ruling 24; 15b |
| R8 serial implementers; file:line claims; adversarial tests in the building task | Global Constraints; Task 0 list; tests in 5, 7, 8, 9, 13 (raw-value refusal, keyed-only stores, whitelists, symlinks, timeouts) |
| R9 ≤ 16 tasks | ruling 1 (15 numbered) |
| Lessons: open-route / WS / Kafka / log leaks | 6, 13 whitelists; 9 graph keys; 15a/15b WS checks; no new WS event; logs code-only |
| Lessons: failure isolation and boot without migration | 6 (`attachModel`), 9 (`attachCampaigns`, `migration_025_missing` → counters only), 5/8 never-throw clients |
| Lessons: vacuous tests | non-vacuity steps in 1 (fixture), 2 (pre-change hash), 10 (hit events > 0), 11 (scored events > 0), 15a (counts > 0) |
| Lessons: F5 duplicates | constants and keys defined once (Global Constraints list); `sharedInfraRows` reused by the memory graph |
| Lessons: interfaces verified on the branch | Task 0 list with file:line |
| Lessons: label leakage through ids / vocabulary | ACX- ids, kind-only reason codes, leakage greps in 2, 9, 15a |
| Lessons: insertion order | `listSince` bounds `lastSeenAt`; `listActiveSince` exhaustive; fairness reads bound ts; window reads via `listWindow` |
| Lessons: fail-closed vs fail-open chosen explicitly | model fail-open (ruling 10); campaigns fail-soft (counters `unavailable`, graph keeps index); missing secret → OFF |

**Placeholder scan:**
- Task 2's `DEFAULT_PLAN_SHA256` is filled in Step 1 by running the given command before any change (intentional: it pins the pre-change plan).
- Numbers that come from runs (training metrics, boost measurement, benchmark, live run) are recorded by the implementer (Tasks 3, 4, 10, 11) or the controller (15b).
- Coverage verification states depend on Task 0's `coverage-sources.md`; without it every ATT&CK / SP 800-63B identifier stays `unverified`.

**Type and name consistency:**
- `MODEL_FEATURE_IDS` / `MODEL_MISSING` / `toModelVector` (Task 1) are used by the export (3), the trainer's mirror (`model_feature_ids`, `MISSING`, 4), the meta validation and scorer (5) and the benchmark (11).
- `scoreAuthEvent` returns `signal` (1); ingestion strips it from the stored score (1) and passes it to `_scoreModel` (6).
- `createCapturingScorer({ capture, captureInputs(eventId, inputs, normalizedEvent) })` and `replayPlan({ capture, captureInputs, onBeforeEvent })` (1, 10) are used by the fixture (1), the export (3), the episode campaigns (10) and the benchmark (11).
- `meta.json` fields (4) = `validateModelMeta` (5) = `ModelScorer` / `attachModel` (5, 6) = `atoModelCards` reads `model_card.json` (12).
- `ModelScorer.score({ signal, eventId })` → `{ version, value, band, status, reason, ms }` (5) is stored as `auth_events.model` (6) and read by `applyModel` (6) and the benchmark summary (11).
- `ActionExecutor.modeOf` (6) is used by `_decide` (6, 10).
- `createInfraHasher` / `INFRA_KEY_RE` (7) are used by counters (8), detect / graph / service (9), the store (7) and the integration (15a).
- `InfraCounters.observe(event)` (8) is wrapped by `CampaignService.observe(event)` (9) and called by `AtoIngestion._observeCampaign` (8); its result `{ hits, status, reason }` goes to `prevention.handle(..., { campaign })` (8, 10) and `applyCampaign` (10).
- `CampaignStore` rows (7) = `detectCampaigns` output + persistence fields (9) = `campaignView` / `campaignGraphView` (13) = UI fields `memberCount`, `seedKinds`, `infrastructure[].{kind,key,net}`, `links` (14).
- `episodeCampaigns` (10) is reused by the benchmark (11); `privateRegistry({ overrides })` and `EVAL_CONTROLS` (11) by `runEpisode` (11).
- Benchmark report shape (11) = `benchmarkReportView` whitelist (13) = `benchmarkRows` (14).
- `ATO_FAIRNESS_RATES` and `loadAtoChecks` (12) are used by `runFairnessAudit({ scope: 'ato' })` (12) and the gateway scheduler (12).
