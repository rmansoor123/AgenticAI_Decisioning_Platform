# AI Trust & Safety — Phase (e): Governance (Coverage Matrix, Fairness Audits, Seller Appeals, Hash-Chained Audit Log, Policy and Model Cards) — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Enforcement becomes auditable, fair, appealable and mapped to recognised frameworks. Every policy and control is mapped to OWASP LLM Top 10 (2025), OWASP Agentic AI threats (T1–T17), MITRE ATLAS, NIST AI RMF 1.0, the EU AI Act and ISO/IEC 42001, and the gaps are shown. Weekly fairness audits report flag, escalate and block rates by seller language, country and account-age band, and raise disparity alerts for human policy review. Sellers can appeal blocks and holds; a second reviewer, enforced server-side to differ from every earlier reviewer, decides, and the outcome is saved as a label that counts against appeal-adjusted precision. An append-only, hash-chained audit log records policy changes, promotions, kill-switch use, quarantines, gatekeeper overrides and appeal outcomes, and an endpoint verifies the chain. Policy and model cards are generated from the existing registries. A new Governance page shows all of this. **No live policy mode, containment mode or control changes because of phase (e) code.**

**Architecture:**
- `backend/agents/core/safety/governance/` (domain-agnostic; never imports `services/` or `evaluation/`):
  - `tables.js`: `isMissingPhaseETable`.
  - `canonical-json.js`: canonical JSON (JCS-equivalent for the stored value domain) and `sha256Hex`.
  - `audit-log.js`: `AuditLog` (append with chain serialisation, list, verify), `verifyChain`, `sanitizeAuditEvent`, `createAuditLog`.
  - `notify.js`: `notifyAudit`, the never-throwing hook used by the mutation paths.
  - `reviewer-store.js`: per-reviewer identities (`safety_reviewers`).
  - `appeal-metrics.js`: per-policy appeal counts and appeal-adjusted precision.
  - `fairness.js`: pure fairness computation. `fairness-store.js`: `safety_fairness_audits`.
  - `frameworks.js`: the verified framework catalogue (data). `coverage-core.js`: core policies and controls mapped to it. `coverage-matrix.js`: the matrix builder.
  - `policy-cards.js`: policy cards from the registry.
- Hooks: `PolicyRegistry`, `SafetyControls` and `ManifestRegistry` take an optional `audit` and call `notifyAudit` after a successful store write. `bootstrap.js` builds the audit log (missing migration → disabled with one warning). `AutoDemoter` ignores appeal labels.
- `backend/services/trust-safety/` (marketplace domain):
  - `appeals/appeal-targets.js`, `appeals/appeal-service.js`, `appeals/seller-api.js`.
  - `governance/fairness-source.js` (seller-attributed checks), `governance/fairness-runner.js` (run, scheduler, CLI), `governance/coverage-marketplace.js`, `governance/reviewers-cli.js`, `governance/services.js` (per-runtime service accessor).
  - `api/reviewer-auth.js`, plus `/governance/*` routes in `api/index.js`.
- `backend/evaluation/safety/governance/model-cards.js`: model cards from the `ml_models` registries, `model_card.json` and `circuit_breaker` lab reports.
- Migration 021: `safety_audit_log`, `safety_appeals`, `safety_fairness_audits`, `safety_reviewers`.
- UI: new page `/trust-safety/governance` (coverage matrix and gaps, fairness, appeals queue, audit log and verification, cards); Review Queue links to the appeals queue.

**Tech Stack:** Node.js ES modules, Express, PostgreSQL 16 via `db_ops` (database factory), vitest 4; React 19 + Tailwind + lucide-react. No LLM call, no new dependency, no Python.

**Spec:** `docs/superpowers/specs/2026-12-05-ai-trust-safety-design.md` — §8 (phase e), §2 (phase row e), §3.1 (`governance/`, `appeals/`), §3.3 (`safety_appeals`, `safety_audit_log`), §5.1 (lifecycle, kill switch, quarantine), §9.3 (review queue, labels), §10 (Governance page; Review Queue "appeals (e)"), §11–§13; Amendment 2026-12-08. Prior plans whose structure, Global Constraints and Task 0 / final-split conventions are mirrored: `docs/superpowers/plans/2026-12-11-ai-trust-safety-phase-d1.md`, `…-phase-d2.md`.

**Coverage of spec §8:**
- Coverage matrix: Tasks 9, 11.
- Fairness audits: Tasks 7, 8, 12.
- Appeals: Tasks 4, 5, 6, 12.
- Audit log: Tasks 1, 2, 3, 11.
- Cards: Tasks 10, 11.
- Governance page: Tasks 11, 12.
- Integration, docs and live verification: Tasks 13a, 13b.

## Controller rulings (binding, from the brief)

- **E1** Phase (e) code never changes policy or containment modes. No task calls `/mode`, `/rollback`, `PATCH`/`POST /policies` or `POST /auto-demotion/run`, and no task changes a containment mode. Appeal outcomes and fairness alerts are inputs to *human* policy review only (labels, alerts, metrics). Nothing auto-demotes, auto-promotes or auto-releases. An appeal outcome is applied to a live hold only through an existing human admin path where one exists. Otherwise the outcome is recorded and surfaced, not applied.
- **E2** Audit log integrity:
  - Append-only at the application layer: no update or delete code path, and db_ops goes through the factory.
  - Every entry carries a prev-hash and an entry-hash over an exactly defined canonical serialisation.
  - Concurrent appends are serialised so the chain cannot fork. The mechanism is defined and tested.
  - Verification recomputes the chain and reports the first broken link.
  - An audit write never breaks the action it audits: failures are isolated and shown on a visible counter and alert.
  - No secrets, tokens or PII enter the log.
  - The hooked mutation paths behave byte-identically apart from the audit side effect.
- **E3** Every framework identifier and title is verifiable. Sources and versions are cited in the data file. Anything unverifiable is marked `unverified`, and no ID is invented. ISO/IEC 42001 appears as control numbers with short paraphrased titles only.
- **E4** Fairness audits are read-only analytics over existing verdict and decision data:
  - Aggregates only, with a defined minimum cell size; a smaller group shows "insufficient data", never a ratio.
  - The reference group and the rate formulas are defined exactly.
  - Scheduling uses an existing scheduler pattern or a controller CLI.
  - No LLM.
- **E5** Appeals:
  - The second reviewer must differ from the original reviewer, enforced server-side.
  - Reviewer identity comes from the existing auth mechanism. Where none exists, a minimal one is defined and stated.
  - Appeal text is untrusted: React children only, size limits, PII handled like other private views.
  - Appeals feed precision as labels without changing live modes.
- **E6** Cards are generated from existing registries, `model_card.json` and lab reports, with no duplicated metrics. They fail soft and are served read-only.
- **E7** At most 16 tasks per plan.
- All d-phase Global Constraints still hold, updated for branch `feature/ai-trust-safety-e`. No Docker stop or pause. New tables come from migration 021 (`.js` + `.pg.sql`, idempotent, plus an `init-postgres.sql` block).

## Plan-writer rulings (for the controller to accept or reject)

1. **One plan, no split:** Task 0 + Tasks 1–12 + Task 13 (13a subagent / 13b controller) = 15 units. This is within E7.
2. **Migration 021 tables:**
   - Four tables: `safety_audit_log (entry_id)`, `safety_appeals (appeal_id)`, `safety_fairness_audits (audit_id)` and `safety_reviewers (reviewer_id)`.
   - Unique expression indexes on the audit `seq` and `prevHash`, and on the reviewer `tokenSha256`.
   - An **append-only trigger** on `safety_audit_log` (Postgres function + trigger; SQLite trigger) rejects every `UPDATE` and `DELETE`. This is defence in depth below the application rule (E2): a pk collision can then never take `db_ops.insert`'s `ON CONFLICT … DO UPDATE` path silently.
   - Boot never fails without 021. Each feature disables itself with one warning (audit), or its routes answer 503 "apply migration 021".
3. **Canonical serialisation (E2):**
   - **Body:** an entry's hashed body is exactly `{ v, seq, entryId, at, type, actor, subject, summary, refs, prevHash }`, with `v = 1`.
   - **Serialisation (`canonicalJson`):** object keys sorted by UTF-16 code units (JS default sort); `undefined` members dropped; no whitespace; strings and numbers as `JSON.stringify` (ECMAScript); non-finite numbers rejected; booleans and `null` literal; array order kept. For our value domain (strings, integers, booleans, null, arrays, objects) this equals RFC 8785 (JCS).
   - **Hashes:** `entryHash = lowercase hex SHA-256 of the UTF-8 bytes of canonicalJson(body)`. The genesis `prevHash` is 64 zeros.
   - **Timestamp:** `at = Date.prototype.toISOString()`, i.e. UTC with milliseconds and a `Z` suffix (`2026-12-12T10:00:00.000Z`).
   - **Sequence:** `seq` starts at 1 and is contiguous.
   - **Stored row:** `data = { ...body, entryHash }`, pk `entry_id = entryId` (`AUD-<seq zero-padded to 12>-<4 hex>`).
4. **Chain serialisation (E2):**
   - **In-process:** a promise queue, so one gateway never races itself.
   - **Across processes:** Postgres unique indexes on `(data->>'seq')::bigint` and `data->>'prevHash'`. Two writers that read the same head both compute `seq = head + 1` and the same `prevHash`. The second insert fails with `23505` and retries: up to 5 attempts, each re-reading the head, with 5–25 ms jitter.
   - **Head read:** `count()` = n, then the row with the largest `seq ≥ n` (contiguous chains have exactly one). A damaged chain (no such row) makes appends fail visibly instead of guessing.
   - **Tests:** unit tests with a fake db that enforces both unique indexes and interleaves two `AuditLog` instances, and a live integration test with two instances on Postgres.
5. **Audit hooks (E2):**
   - `PolicyRegistry`, `SafetyControls` and `ManifestRegistry` take an optional `audit` (default `null`). They call `notifyAudit(audit, event)` **after** the store write resolves and the in-memory state is set.
   - `notifyAudit` is synchronous, never awaits, never throws and never changes a return value. `AuditLog.record` never rejects; it counts failures.
   - `recordProductionEvidence` (hourly, no new version) is not audited.
   - Benchmark runtimes (d1) pass no `audit` and are unchanged.
   - Tests pin the byte-identical guarantee: identical return objects (`toBe`), identical errors and identical store-write arguments, with a throwing, a rejecting and a missing audit.
6. **Audited event types:**
   - Policy: `policy.created`, `policy.registered`, `policy.updated`, `policy.rolled_back`, `policy.metrics_recorded`, `policy.promoted`, `policy.demoted` (auto-demotion included, actor `auto-demotion`), `policy.mode_changed` (same-rank moves such as shadow → retired).
   - Controls: `control.kill_switch`, `control.quarantine`, `control.release`.
   - Gatekeeper overrides (decided here): `containment.mode_changed` and `containment.tool_approved` (a discovered tool approved past the gatekeeper's quarantine).
   - Appeals and reviewers: `appeal.decided`, `reviewer.added`, `reviewer.deactivated`.
   - Integration self-test: `audit.selftest`.
   - **Not audited (documented gap, shown on the matrix as a note):** generic case-queue status changes of `trust_safety` cases (`PATCH /api/cases/:id/status`), because that route records no actor.
7. **Audit content (E2):**
   - `sanitizeAuditEvent` keeps only `type`, `actor` (≤ 64 chars), `subject { kind, id }` and `refs` (ids, ≤ 20). `summary` keeps only scalar fields and arrays of scalars. It drops any key matching `/token|secret|password|api[-_]?key|authorization|cookie/i`, PII-redacts strings (`redactPII(…, { contact: true })`) and caps them at 200 characters.
   - Reads: `GET /governance/audit/status` and `GET /governance/audit/verify` are open (counts, seqs, hashes). `GET /governance/audit` needs the admin read token, because entries carry actor names and reasons.
   - No WS event carries entry content. A failed write publishes `safety:audit:write_failed { type, at }` and increments `failed`; `/governance/audit/status` and the Governance page show the counter.
8. **Reviewer identity (E5):**
   - The platform has **no per-reviewer identity**: one shared `SAFETY_ADMIN_TOKEN`, and a free-text `actor` in the request body (`admin-auth.js`, `requireActor`).
   - **Minimal identity, defined here:** `safety_reviewers` rows `{ reviewerId, tokenSha256, active }`.
     - Tokens are 32 random bytes in base64url, issued by the controller CLI `npm run safety:reviewers -- add --id <id> --out <file>`. The token is written to a new `0600` file and never printed.
     - An appeal decision needs the admin token **and** `X-Safety-Reviewer-Token`. The reviewer id comes from the token, and any body `actor` is ignored.
   - Review-queue labels keep their free-text `actor` (unchanged path). The prior-reviewer check compares normalised (trimmed, lower-case) strings, so reviewers should use their reviewer id as their review-queue actor. This is stated in the docs and on the page.
9. **Appealable targets:**
   - Seller-sent messages in `held` or `blocked`.
   - Listings and seller images (photos and documents) carrying a scanner block marker (`safety.blocked === true`, written by `scan-outcomes.js`).
   - Excluded: reviews (the author is a buyer, not the seller) and agent decisions (verdicts carry no seller id).
   - Under today's shadow modes almost nothing is blocked, so live appeals will be rare. The integration test uses fixtures (`SLR-GOV-TEST-*`) and deletes them.
10. **Seller filing (E5):**
    - Same trust model as messaging (no seller auth exists): `sellerId` must own the target.
    - Limits: a per-IP limiter (default 10/min), at most 5 appeals per seller per 24 h, and one open appeal per target.
    - Text: 10–2000 characters, control characters stripped, stored PII-redacted (`redactPII(…, { contact: true })`, as `safety-cases.js` does).
    - Appeal text, notes and reviewer ids are served only behind the admin read token. `GET /api/trust-safety/seller-appeals?sellerId=` returns status fields only (no text, no reviewer).
11. **Second reviewer (E5):**
    - At decision time the server recomputes `priorReviewers`: reviewers of every label on the appeal's verdict (and case) whose source is not `appeal`, plus the case's `resolution.reviewer` and `lastReview.reviewer`, all normalised.
    - The deciding reviewer must be active and not in that set. Otherwise the answer is **403 `second_reviewer_required`**.
    - An automated block with no human review has an empty set: any active reviewer may decide.
12. **Outcome → label (E5):**
    - `overturned` → `benign`, `upheld` → `violation`. The label has `source: 'appeal'`, `reviewer: reviewerId`, and `predicted` from the verdict's policy result (`wouldBe !== 'allow'`) for the appeal's policy.
    - The original label is **not** deleted. `label-metrics.js` "latest wins" makes the appeal label current in `/labels/metrics` (appeal-adjusted precision).
    - No policy (e.g. a `check_failed` hold) → the decision is recorded with `labelId: null`, `labelSkipped: 'no_policy'`.
13. **E1 isolation of appeal labels:** `AutoDemoter` drops `source === 'appeal'` labels before computing (one filter line). Appeal outcomes therefore never reach auto-demotion or the production evidence that feeds promotion gates. Humans see appeal-adjusted precision on `/labels/metrics`, `/governance/appeals/metrics` and the policy cards.
14. **Applying outcomes to live holds (E1):**
    - Only for a held **message**, and only when the deciding reviewer ticks "apply to the held message".
    - The decision route then publishes the existing `safety:label:recorded` event (same payload shape as `POST /review/cases/:id/label`), which `MessagingService.onLabel` already handles (benign → delivered, violation → blocked).
    - Listings: the page shows the existing human route `PATCH /api/listing/listings/:id/status`; our code never calls it.
    - Seller images: no existing path, so the outcome is recorded only.
15. **Fairness data (E4):**
    - "Seller-attributed checks" are completed scans (`safety_scans` with status `done`; listing, image and document scans are attributed to the content's seller, review scans to the reviewed seller) plus seller-sent messages that carry a verdict.
    - Agent checkpoints are excluded because their verdicts carry no seller id. This is shown as a known gap.
    - Reads are bounded (20,000 rows per source per window); a truncated window is flagged.
16. **Dimensions:**
    - `language` = `seller.language` or `seller.locale`'s primary subtag, else the country's default language (US/UK/GB/CA/AU/IN → en, DE → de, FR → fr, JP → ja, BR → pt, MX → es). Seed sellers carry no locale field, so this is a **country-derived proxy**, labelled as such.
    - `country` = `seller.country`.
    - `account_age` band at check time: `lt_30d`, `d30_89`, `d90_364`, `y1_2`, `y2_plus`.
    - A missing value goes to `unknown`, which is never the reference group.
17. **Formulas (E4):**
    - For group g: n_g = seller-attributed checks in the window. For action a ∈ {flag, escalate, block}, rate_a(g) = |checks with action = a| / n_g, and actioned(g) = |action ≠ allow| / n_g.
    - Both bases are computed: **would-be** (the cascade's `wouldBeAction`, i.e. what enforcement would do; under shadow modes the only informative basis) and **effective** (`action`).
    - **Reference group** per dimension: the eligible group with the largest n_g, ties broken by the lexicographically smallest key.
    - **Minimum cell:** n_g ≥ 20 **and** ≥ 5 distinct sellers. Below that a group reports `insufficient_data`: no n, no rates, no ratio.
    - **Ratio:** DR = rate(g) / rate(ref).
      - It alerts when DR < 0.8 or DR > 1.25 (strict), and only when the group or the reference has ≥ 3 events of that action (a screening floor against 0-vs-1 noise).
      - When rate(ref) = 0, the ratio is `null`, and a `reference_zero` alert fires if the group has ≥ 3 events.
    - Alerts list the top 3 contributing policy ids and feed human policy review only (Governance page and policy cards).
18. **Schedule (E4):**
    - A free in-gateway tick every 6 h (`setInterval(...).unref()`, the existing `startAutoDemotion` pattern) runs an audit when the newest stored audit's `windowEnd` is ≥ 7 days old. The window is the previous 7 full UTC days.
    - `SAFETY_FAIRNESS_AUDITS=false` disables the tick.
    - Controller CLI: `npm run safety:fairness -- [--window-days 7] [--end YYYY-MM-DD] [--actor name] [--dry-run]`.
    - No LLM and no paid call.
19. **Framework catalogue (E3):** one data file with a `source` block per framework.
    - OWASP LLM 2025: all 10.
    - OWASP ASI *Agentic AI – Threats and Mitigations* **v1.1 (Dec 2025)**: T1–T17. v1.1 added T16 and T17 to the original 15.
    - MITRE ATLAS **2026.11** (atlas-data commit `1d789c03`): a curated subset of 29 techniques/sub-techniques and 20 mitigations (49 items) relevant to LLM agents and marketplace content, with `scope` stating "N of 235 techniques".
    - NIST AI RMF 1.0 (NIST AI 100-1): a curated subset of 36 subcategories, each with its verbatim first sentence.
    - EU AI Act (Regulation (EU) 2024/1689, OJ 12 July 2024): Arts. 9–15, 72 and 86, with the note that high-risk classification is not assessed.
    - ISO/IEC 42001:2023 Annex A: all 38 controls, numbers plus short paraphrased titles, `verification: 'secondary'` (two independent public summaries agree; the paywalled standard was not read).
    - Every item has `verification: 'verified' | 'secondary' | 'unverified'`, and the page shows it.
20. **Coverage semantics:**
    - `covers` | `partial` per mapping, each with a one-line note.
    - A framework item with no `covers` is a gap; with only `partial`, it is partially covered.
    - A unit test fails if any registered policy or defined control has no mapping, or if any mapping names an id that is not in the catalogue.
21. **Cards (E6):**
    - **Policy cards:** registry fields, appeal-adjusted metrics (`appeal-metrics.js`, shared with the appeals route), fairness alerts naming the policy, the latest golden eval run id (reference only), and coverage items.
    - **Model cards:** for the classifier, sentinel probes, 7B probes, steering and SAE registries (`ml_models` rows) merged with whitelisted `model_card.json` fields; the circuit breaker comes from `circuit_breaker` lab reports.
    - Missing pieces go to `missing[]`, never an exception.
    - Served read-only and open (no file paths beyond repo-relative artifact names, no dataset content).
22. **UI:** one new page `/trust-safety/governance` with five sections. The reviewer token is stored like the admin token (localStorage key `ts-reviewer-token`). The Review Queue gets an "Appeals" link. All seller text is rendered as React children.
23. **No `.env` change.** `.env.example` documents `SAFETY_FAIRNESS_AUDITS`, `SAFETY_APPEALS_IP_PER_MINUTE` and `SAFETY_APPEALS_PER_SELLER_PER_DAY`.
24. **Paid calls: none.** Phase (e) total is $0. No task calls an LLM, the gateway `/check` or any paid CLI.

## Global Constraints

- **Code and database:**
  - ES modules only.
  - Database access only through the database factory (`getDbOps`, passed as `getDb`); every `db_ops` call is awaited. Never import `database.js` for db_ops; its only edit is the id-field map.
  - No new raw SQL in application code: migration files are DDL, and `db_ops.query` where-clauses follow the `lab-reports.js` / `scan-store.js` pattern.
  - Phase (e) CLIs refuse to run off Postgres.
- `backend/agents/core/safety/` never imports from `backend/services/` or `backend/evaluation/`.
- **Policies and controls stay untouched:**
  - Every policy keeps its current mode (25 policies; all `shadow` except `TS-AGENT-PROMPT-INJECTION`, which is `block`, layers `['rules']`). No pack change.
  - Never call `/mode`, `/rollback`, `PATCH /policies`, `POST /policies` or `POST /auto-demotion/run`. Never call `setMode`, `update`, `rollback` or `recordMetrics` on a real policy.
  - Never change a containment mode. Never call `controls.quarantine`, `release` or the kill switch from code or tests against the live store.
  - Unit tests exercise the hooks only on in-memory stores.
- **Audit log:** no update or delete path in application code. Integration tests append only `audit.selftest` entries, which are permanent by design.
- **No production data rewritten:** fairness is read-only. Appeal fixtures in integration use ids `SLR-GOV-TEST-*` / `MSG-GOV-TEST-*` / `LST-GOV-TEST-*` and are deleted, except labels and audit entries (append-only), which the test reports.
- **Docker:** no task stops, pauses or restarts a Docker service.
- **Secrets:** never print `.env` values, `OPENAI_API_KEY`, `SAFETY_ADMIN_TOKEN` or reviewer tokens (`grep -q` only). Audit entries and appeal records hold ids, summaries and redacted text only.
- **UI:**
  - Dark Tailwind and `lucide-react`; `safeJson` from `src/utils/api`; `adminHeaders` for the admin token.
  - All seller, model and policy text is rendered as React children (no `dangerouslySetInnerHTML`).
  - Page wrappers add no `p-6`. Confirmations are in-page (no `window.confirm`).
  - Admin-only data stays behind the admin token, including WS events: no new WS event carries appeal text, reviewer ids or audit entries.
- **Tests:**
  - Unit tests run offline (stubs through constructors, `vi.fn`).
  - Integration tests (`*.integration.js`) run on the production stack: all Docker services up, `DB_BACKEND=postgres`, real `OPENAI_API_KEY` present (not used by e), eval service :8000, Ollama, and safety-lab :8300 when `initSafety` needs it. No SQLite, no in-memory platform fallbacks, no `USE_LLM=false`.
- **Workflow:**
  - Run node, vitest and the gateway from the repo root.
  - Conventional commits ending `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
  - Branch `feature/ai-trust-safety-e` (from main @ `b6e3625`: a, b1–b3, c1, c2a/c2b, d1/d2 merged).
  - Implementers commit their own task and never push.
- **Test commands:**
  - Unit (Node): `npx vitest run backend/agents/core/safety backend/services/trust-safety backend/evaluation/safety backend/gateway/__tests__/safety-cors.test.js`
  - UI: `npx vite build`
  - Integration: `npm run test:integration:safety`

## File Structure

```
backend/shared/common/
  migrations/021-ai-trust-safety-e.js, 021-ai-trust-safety-e.pg.sql, migrations/index.js     # CREATE/MODIFY (Task 1)
  init-postgres.sql, database.js                                                           # MODIFY (Task 1)
backend/agents/core/safety/
  governance/tables.js                     # CREATE (Task 1): isMissingPhaseETable, PHASE_E_TABLES
  governance/canonical-json.js             # CREATE (Task 2)
  governance/audit-log.js                  # CREATE (Task 2): AuditLog, verifyChain, sanitizeAuditEvent, createAuditLog
  governance/notify.js                     # CREATE (Task 2): notifyAudit
  policy-registry.js, controls.js, containment/capability-manifest.js, bootstrap.js        # MODIFY (Task 3)
  governance/reviewer-store.js             # CREATE (Task 4)
  label-store.js                           # MODIFY (Task 5): APPEAL_LABEL_SOURCE
  auto-demotion.js                         # MODIFY (Task 5): ignore appeal labels
  governance/appeal-metrics.js             # CREATE (Task 5)
  governance/fairness.js                   # CREATE (Task 7)
  governance/fairness-store.js             # CREATE (Task 8)
  governance/frameworks.js, governance/coverage-core.js, governance/coverage-matrix.js     # CREATE (Task 9)
  governance/policy-cards.js               # CREATE (Task 10)
  __tests__/helpers/fake-query-db.js       # MODIFY (Task 2): count, numeric seq clauses, unique indexes, append-only tables (reused by Tasks 3–10)
  __tests__/migration-e.test.js, audit-log.test.js, audit-hooks.test.js, reviewer-store.test.js,
  __tests__/appeal-metrics.test.js, fairness.test.js, coverage.test.js, policy-cards.test.js   # CREATE
  __tests__/auto-demotion.test.js          # MODIFY (Task 5)
backend/services/trust-safety/
  appeals/appeal-targets.js, appeals/appeal-service.js            # CREATE (Task 5)
  appeals/seller-api.js                                           # CREATE (Task 6)
  governance/services.js                                          # CREATE (Task 6)
  governance/reviewers-cli.js                                     # CREATE (Task 4)
  governance/fairness-source.js, governance/fairness-runner.js    # CREATE (Task 8)
  governance/coverage-marketplace.js                              # CREATE (Task 9)
  governance/cards.js                                             # CREATE (Task 10): policyCardsFor
  api/reviewer-auth.js                                            # CREATE (Task 4)
  api/index.js                                                    # MODIFY (Tasks 3, 6, 8, 9, 10)
  __tests__/reviewer-auth.test.js, appeal-service.test.js, api-appeals.test.js, fairness-runner.test.js,
  __tests__/api-governance.test.js, coverage-marketplace.test.js  # CREATE
  __tests__/phase-e.integration.js                                # CREATE (Task 13a)
backend/evaluation/safety/governance/model-cards.js               # CREATE (Task 10)
backend/evaluation/safety/governance/__tests__/model-cards.test.js  # CREATE (Task 10)
backend/gateway/server.js, backend/gateway/safety-cors.js, backend/gateway/__tests__/safety-cors.test.js   # MODIFY (Tasks 4, 6, 8)
src/pages/Governance.jsx                                          # CREATE (Task 11)
src/components/trust-safety/governance/CoverageCard.jsx, CardsCard.jsx, AuditLogCard.jsx       # CREATE (Task 11)
src/components/trust-safety/governance/FairnessCard.jsx, AppealsCard.jsx                       # CREATE (Task 12)
src/components/trust-safety/adminToken.js                         # MODIFY (Task 12): reviewer token
src/pages/SafetyReviewQueue.jsx, src/App.jsx, src/components/Layout.jsx   # MODIFY (Tasks 11, 12)
package.json, .env.example, CLAUDE.md                             # MODIFY
```

## One-time setup (Task 0, controller)

Verified while writing (read-only; no DB reads, no network writes):
- **Repository:**
  - Branch `feature/ai-trust-safety-e` @ `b6e3625`; migrations end at 020; no `safety_appeals`, `safety_audit_log`, appeal or governance code exists.
  - `admin-auth.js` has one shared token and no per-reviewer identity.
  - `db_ops_pg.insert` is `INSERT … ON CONFLICT (pk) DO UPDATE` (an upsert), so pk-only append-only is not enough (ruling 2).
  - `db_ops` has no transaction API; `pool.query` uses any pooled connection, so a session advisory lock cannot be held across calls (ruling 4).
  - The gateway forwards **every** event-bus event to all WS clients (`server.js:1376`, `eventBus.subscribe('*', …)`).
  - Sellers carry `country` and `createdAt`, no locale.
  - `safety_scans` rows carry `sellerId`, `action`, `wouldBeAction`, `triggeredPolicyId`, `completedAt`.
  - Message verdicts are always persisted (`persist: true`).
  - Postgres is `pgvector/pgvector:pg16`.
- **Frameworks (read-only network lookups; sources in Task 9's data file):**
  - OWASP LLM Top 10 2025 (genai.owasp.org/llm-top-10).
  - OWASP ASI *Agentic AI – Threats and Mitigations* v1.1, December 2025 (PDF text extracted locally, T1–T17).
  - MITRE ATLAS `ATLAS-2026.11.yaml` at atlas-data commit `1d789c03d4a76db50bad63c0cd7a1a7e79e23e0e` (sha256 `e35c866d…`; every ATLAS id in the catalogue was checked against it).
  - NIST AI 100-1 PDF (sha256 `7576edb5…`; subcategory sentences extracted verbatim).
  - EUR-Lex OJ L 2024/1689 HTML (article titles parsed from the `art_N` anchors).
  - ISO/IEC 42001 Annex A numbering from gaicc.org and iso42001toolkit.com, which agree with each other.

```bash
cd /Users/ranakhan/ClaudeCodeTest/fraud-detection-dashboard
git status --short && git branch --show-current              # clean, feature/ai-trust-safety-e
SCRATCH=<controller scratchpad dir>
# 1) Snapshots (compared in Task 13b)
docker exec fraud-detection-dashboard-postgres-1 psql -U fraud_user -d fraud_detection -At \
  -c "select policy_id, data->>'mode' from safety_policies order by 1" > "$SCRATCH/e-modes-before.txt"
docker exec fraud-detection-dashboard-postgres-1 psql -U fraud_user -d fraud_detection -At \
  -c "select agent_id, data->>'mode' from capability_manifests order by 1" > "$SCRATCH/e-containment-before.txt"
docker exec fraud-detection-dashboard-postgres-1 psql -U fraud_user -d fraud_detection -At \
  -c "select data from safety_controls where control_id='global'" > "$SCRATCH/e-controls-before.txt"
for t in listings messages conversations sellers seller_images safety_labels cases; do
  docker exec fraud-detection-dashboard-postgres-1 psql -U fraud_user -d fraud_detection -At -c "select '$t', count(*) from $t"
done > "$SCRATCH/e-rowcounts-before.txt"
# 2) Baselines (Task 13 reports only NEW failures)
npx vitest run 2>&1 | tail -6 > "$SCRATCH/e-vitest-baseline.txt"
# 3) Stack prerequisites for 13b (no values printed)
grep -q '^SAFETY_ADMIN_TOKEN=' .env && echo 'admin token set' || echo 'SAFETY_ADMIN_TOKEN missing'
grep -q '^DB_BACKEND=postgres' .env && echo 'postgres ok' || echo 'DB_BACKEND is not postgres'
```

Expected:
- 25 mode lines, with only `TS-AGENT-PROMPT-INJECTION|block`.
- 3 containment lines, all `shadow`.
- The controls row shows the kill switch off and no quarantine (record it either way).
- The vitest baseline matches d2's: 25 failed files / 6 failed tests, all outside the safety scope.

No `.env` change in Task 0.

---
### Task 1: Migration 021 (`safety_audit_log`, `safety_appeals`, `safety_fairness_audits`, `safety_reviewers`) and the missing-table helper

**Files:**
- Create: `backend/shared/common/migrations/021-ai-trust-safety-e.js`, `backend/shared/common/migrations/021-ai-trust-safety-e.pg.sql`, `backend/agents/core/safety/governance/tables.js`
- Modify: `backend/shared/common/migrations/index.js`, `backend/shared/common/init-postgres.sql`, `backend/shared/common/database.js` (id-field map only)
- Test: `backend/agents/core/safety/__tests__/migration-e.test.js` (create)

**Interfaces:**
- Consumes: nothing new.
- Produces:
  - Tables `safety_audit_log (entry_id)`, `safety_appeals (appeal_id)`, `safety_fairness_audits (audit_id)`, `safety_reviewers (reviewer_id)`. Unique indexes `uq_safety_audit_log_seq`, `uq_safety_audit_log_prev`, `uq_safety_reviewers_token`. Append-only triggers on `safety_audit_log`.
  - Migration exports `TABLES`, `PG_SQL_STATEMENTS` (array, used by the test), `default { up, down }`.
  - `tables.js`: `PHASE_E_TABLES`, `isMissingPhaseETable(err) -> boolean`.

- [ ] **Step 1: Write the failing test** — `backend/agents/core/safety/__tests__/migration-e.test.js`:

```js
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import migration, { TABLES } from '../../../../shared/common/migrations/021-ai-trust-safety-e.js';
import { PHASE_E_TABLES, isMissingPhaseETable } from '../governance/tables.js';

const EXPECTED = { safety_audit_log: 'entry_id', safety_appeals: 'appeal_id', safety_fairness_audits: 'audit_id', safety_reviewers: 'reviewer_id' };
const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');

describe('021-ai-trust-safety-e migration', () => {
  it('creates the four phase e tables, unique chain indexes and append-only triggers (SQLite twin)', () => {
    const sql = [];
    migration.up({ exec: (s) => sql.push(s) });
    const all = sql.join('\n');
    expect(TABLES).toEqual(EXPECTED);
    for (const [t, pk] of Object.entries(EXPECTED)) expect(all).toMatch(new RegExp(`CREATE TABLE IF NOT EXISTS ${t}\\s*\\(\\s*${pk} TEXT PRIMARY KEY`));
    expect(all).toContain("CREATE UNIQUE INDEX IF NOT EXISTS uq_safety_audit_log_seq ON safety_audit_log (json_extract(data, '$.seq'))");
    expect(all).toContain("CREATE UNIQUE INDEX IF NOT EXISTS uq_safety_audit_log_prev ON safety_audit_log (json_extract(data, '$.prevHash'))");
    expect(all).toContain("CREATE UNIQUE INDEX IF NOT EXISTS uq_safety_reviewers_token ON safety_reviewers (json_extract(data, '$.tokenSha256'))");
    expect(all).toMatch(/CREATE TRIGGER IF NOT EXISTS safety_audit_log_no_update BEFORE UPDATE ON safety_audit_log/);
    expect(all).toMatch(/CREATE TRIGGER IF NOT EXISTS safety_audit_log_no_delete BEFORE DELETE ON safety_audit_log/);
    const down = [];
    migration.down({ exec: (s) => down.push(s) });
    for (const t of Object.keys(EXPECTED)) expect(down.join('\n')).toContain(`DROP TABLE IF EXISTS ${t}`);
  });

  it('the Postgres twin and init-postgres.sql carry the same tables, indexes, function and triggers', () => {
    const pg = read('../../../../shared/common/migrations/021-ai-trust-safety-e.pg.sql');
    const init = read('../../../../shared/common/init-postgres.sql');
    for (const text of [pg, init]) {
      for (const t of Object.keys(EXPECTED)) expect(text).toContain(`CREATE TABLE IF NOT EXISTS ${t} (`);
      expect(text).toContain("CREATE UNIQUE INDEX IF NOT EXISTS uq_safety_audit_log_seq ON safety_audit_log (((data->>'seq')::bigint));");
      expect(text).toContain("CREATE UNIQUE INDEX IF NOT EXISTS uq_safety_audit_log_prev ON safety_audit_log ((data->>'prevHash'));");
      expect(text).toContain("CREATE UNIQUE INDEX IF NOT EXISTS uq_safety_reviewers_token ON safety_reviewers ((data->>'tokenSha256'));");
      expect(text).toContain('CREATE OR REPLACE FUNCTION safety_audit_log_append_only() RETURNS trigger');
      expect(text).toContain('CREATE OR REPLACE TRIGGER safety_audit_log_append_only BEFORE UPDATE OR DELETE ON safety_audit_log FOR EACH ROW EXECUTE FUNCTION safety_audit_log_append_only();');
      expect(text).toContain('CREATE OR REPLACE TRIGGER safety_audit_log_no_truncate BEFORE TRUNCATE ON safety_audit_log FOR EACH STATEMENT EXECUTE FUNCTION safety_audit_log_append_only();');
    }
    expect(init.indexOf('-- AI Trust & Safety phase e (migration 021)')).toBeLessThan(init.indexOf('CREATE TABLE IF NOT EXISTS schema_migrations'));
  });

  it('is registered as 021 and the id-field map knows every table', () => {
    expect(read('../../../../shared/common/migrations/index.js')).toContain("{ version: '021', name: 'ai-trust-safety-e', migration: aiTrustSafetyE }");
    const db = read('../../../../shared/common/database.js');
    for (const [t, pk] of Object.entries(EXPECTED)) expect(db).toContain(`${t}: '${pk}'`);
  });

  it('isMissingPhaseETable recognises a missing phase e table and nothing else', () => {
    expect(PHASE_E_TABLES).toEqual(Object.keys(EXPECTED));
    expect(isMissingPhaseETable({ code: '42P01' })).toBe(true);
    expect(isMissingPhaseETable(new Error('relation "safety_appeals" does not exist'))).toBe(true);
    expect(isMissingPhaseETable(new Error('no such table: safety_audit_log'))).toBe(true);
    expect(isMissingPhaseETable(new Error('relation "listings" does not exist'))).toBe(false);
    expect(isMissingPhaseETable(new Error('connection refused'))).toBe(false);
  });
});
```

- [ ] **Step 2: Run it to verify it fails**

Run: `npx vitest run backend/agents/core/safety/__tests__/migration-e.test.js`
Expected: FAIL (`Cannot find module …021-ai-trust-safety-e.js`).

- [ ] **Step 3: The migration (SQLite twin)** — `backend/shared/common/migrations/021-ai-trust-safety-e.js`:

```js
/**
 * 021 — AI Trust & Safety phase e (governance): safety_audit_log (append-only, hash-chained; spec §8), safety_appeals,
 * safety_fairness_audits, safety_reviewers. Idempotent. Unique indexes on the audit seq and prevHash serialise the chain
 * across processes (plan e ruling 4); triggers reject UPDATE/DELETE on the audit log (ruling 2). The Postgres twin is
 * 021-ai-trust-safety-e.pg.sql (also folded into init-postgres.sql); apply it to an existing volume with:
 *   docker exec -i fraud-detection-dashboard-postgres-1 psql -U fraud_user -d fraud_detection < backend/shared/common/migrations/021-ai-trust-safety-e.pg.sql
 */
export const TABLES = {
  safety_audit_log: 'entry_id',
  safety_appeals: 'appeal_id',
  safety_fairness_audits: 'audit_id',
  safety_reviewers: 'reviewer_id'
};

const SQLITE_INDEXES = [
  "CREATE UNIQUE INDEX IF NOT EXISTS uq_safety_audit_log_seq ON safety_audit_log (json_extract(data, '$.seq'))",
  "CREATE UNIQUE INDEX IF NOT EXISTS uq_safety_audit_log_prev ON safety_audit_log (json_extract(data, '$.prevHash'))",
  "CREATE INDEX IF NOT EXISTS idx_safety_audit_log_type ON safety_audit_log (json_extract(data, '$.type'))",
  "CREATE INDEX IF NOT EXISTS idx_safety_appeals_status ON safety_appeals (json_extract(data, '$.status'))",
  "CREATE INDEX IF NOT EXISTS idx_safety_appeals_target ON safety_appeals (json_extract(data, '$.targetKey'))",
  "CREATE INDEX IF NOT EXISTS idx_safety_appeals_seller ON safety_appeals (json_extract(data, '$.sellerId'))",
  "CREATE INDEX IF NOT EXISTS idx_safety_fairness_audits_window ON safety_fairness_audits (json_extract(data, '$.windowEnd'))",
  "CREATE UNIQUE INDEX IF NOT EXISTS uq_safety_reviewers_token ON safety_reviewers (json_extract(data, '$.tokenSha256'))"
];
const SQLITE_TRIGGERS = [
  "CREATE TRIGGER IF NOT EXISTS safety_audit_log_no_update BEFORE UPDATE ON safety_audit_log BEGIN SELECT RAISE(ABORT, 'safety_audit_log is append-only'); END",
  "CREATE TRIGGER IF NOT EXISTS safety_audit_log_no_delete BEFORE DELETE ON safety_audit_log BEGIN SELECT RAISE(ABORT, 'safety_audit_log is append-only'); END"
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
  db.exec('DROP TRIGGER IF EXISTS safety_audit_log_no_update');
  db.exec('DROP TRIGGER IF EXISTS safety_audit_log_no_delete');
  for (const sql of SQLITE_INDEXES) db.exec(`DROP INDEX IF EXISTS ${sql.match(/EXISTS (\w+) ON/)[1]}`);
  for (const table of Object.keys(TABLES)) db.exec(`DROP TABLE IF EXISTS ${table}`);
};

export default { up, down };
```

- [ ] **Step 4: The Postgres twin** — `backend/shared/common/migrations/021-ai-trust-safety-e.pg.sql`. Append the same block to `init-postgres.sql` right after the 020 block and before `CREATE TABLE IF NOT EXISTS schema_migrations`, under the comment `-- AI Trust & Safety phase e (migration 021): audit log (append-only, hash-chained), appeals, fairness audits, reviewers`:

```sql
-- 021 (Postgres): AI Trust & Safety phase e — safety_audit_log, safety_appeals, safety_fairness_audits, safety_reviewers.
-- Mirrors backend/shared/common/migrations/021-ai-trust-safety-e.js and init-postgres.sql. Idempotent (PG >= 14).
CREATE TABLE IF NOT EXISTS safety_audit_log (
    entry_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS safety_appeals (
    appeal_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS safety_fairness_audits (
    audit_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS safety_reviewers (
    reviewer_id TEXT PRIMARY KEY,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_safety_audit_log_seq ON safety_audit_log (((data->>'seq')::bigint));
CREATE UNIQUE INDEX IF NOT EXISTS uq_safety_audit_log_prev ON safety_audit_log ((data->>'prevHash'));
CREATE INDEX IF NOT EXISTS idx_safety_audit_log_type ON safety_audit_log ((data->>'type'));
CREATE INDEX IF NOT EXISTS idx_safety_appeals_status ON safety_appeals ((data->>'status'));
CREATE INDEX IF NOT EXISTS idx_safety_appeals_target ON safety_appeals ((data->>'targetKey'));
CREATE INDEX IF NOT EXISTS idx_safety_appeals_seller ON safety_appeals ((data->>'sellerId'));
CREATE INDEX IF NOT EXISTS idx_safety_fairness_audits_window ON safety_fairness_audits ((data->>'windowEnd'));
CREATE UNIQUE INDEX IF NOT EXISTS uq_safety_reviewers_token ON safety_reviewers ((data->>'tokenSha256'));
CREATE OR REPLACE FUNCTION safety_audit_log_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'safety_audit_log is append-only (% rejected)', TG_OP;
END;
$$;
CREATE OR REPLACE TRIGGER safety_audit_log_append_only BEFORE UPDATE OR DELETE ON safety_audit_log FOR EACH ROW EXECUTE FUNCTION safety_audit_log_append_only();
CREATE OR REPLACE TRIGGER safety_audit_log_no_truncate BEFORE TRUNCATE ON safety_audit_log FOR EACH STATEMENT EXECUTE FUNCTION safety_audit_log_append_only();
```

`backend/shared/common/migrations/index.js`: add `import aiTrustSafetyE from './021-ai-trust-safety-e.js';` after the 020 import, and `{ version: '021', name: 'ai-trust-safety-e', migration: aiTrustSafetyE }` after the 020 entry (add the comma after the 020 entry).

`backend/shared/common/database.js` id-field map: after `trajectory_alerts: 'alert_id'` add
```js
    trajectory_alerts: 'alert_id',
    safety_audit_log: 'entry_id',
    safety_appeals: 'appeal_id',
    safety_fairness_audits: 'audit_id',
    safety_reviewers: 'reviewer_id'
```

- [ ] **Step 5: The missing-table helper** — `backend/agents/core/safety/governance/tables.js`:

```js
// backend/agents/core/safety/governance/tables.js
/** Phase e tables (migration 021). Boot never fails without them (plan e ruling 2): callers disable the feature or answer 503. */
export const PHASE_E_TABLES = Object.freeze(['safety_audit_log', 'safety_appeals', 'safety_fairness_audits', 'safety_reviewers']);
const NAMES = new RegExp(`(${PHASE_E_TABLES.join('|')})`);

export function isMissingPhaseETable(err) {
  if (err?.code === '42P01') return true;
  const msg = String(err?.message || '');
  return NAMES.test(msg) && /(does not exist|no such table)/i.test(msg);
}
```

- [ ] **Step 6: Run the tests to verify they pass**

Run: `npx vitest run backend/agents/core/safety/__tests__/migration-e.test.js backend/agents/core/safety/__tests__/migration-d.test.js`
Expected: PASS (2 files).

- [ ] **Step 7: Commit**

```bash
git add backend/shared/common/migrations/021-ai-trust-safety-e.js backend/shared/common/migrations/021-ai-trust-safety-e.pg.sql \
  backend/shared/common/migrations/index.js backend/shared/common/init-postgres.sql backend/shared/common/database.js \
  backend/agents/core/safety/governance/tables.js backend/agents/core/safety/__tests__/migration-e.test.js
git commit -m "feat(trust-safety): migration 021 (audit log, appeals, fairness audits, reviewers)

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 2: The hash-chained audit log — canonical JSON, entries, chain serialisation, verification, the never-throwing notifier

**Files:**
- Create: `backend/agents/core/safety/governance/canonical-json.js`, `backend/agents/core/safety/governance/audit-log.js`, `backend/agents/core/safety/governance/notify.js`
- Modify: `backend/agents/core/safety/__tests__/helpers/fake-query-db.js` (additive: `count`, numeric seq clauses, unique indexes, append-only tables)
- Test: `backend/agents/core/safety/__tests__/audit-log.test.js` (create)

**Interfaces:**
- Consumes: `redactPII(text, { contact })` (`layers/rules-layer.js`); `isMissingPhaseETable` (Task 1).
- Produces:
  - `canonical-json.js`: `canonicalJson(value) -> string`, `sha256Hex(string) -> string`.
  - `audit-log.js`:
    - Constants: `AUDIT_TABLE = 'safety_audit_log'`, `AUDIT_PK = 'entry_id'`, `GENESIS_HASH`, `AUDIT_EVENT_TYPES`.
    - Pure functions: `sanitizeAuditEvent(event) -> { type, actor, subject, summary, refs }` (throws on an unknown type), `buildEntry({ seq, prevHash, at, entryId, event }) -> entry`, `entryBodyOf(entry)`, `hashBody(body)`, `verifyChain(entries, { expectedCount }) -> { ok, count, headSeq, headHash, firstBreak: null | { seq, reason } }`, `isUniqueViolation(err)`, `newEntryId(seq)`.
    - `class AuditLog({ getDb, eventBus, clock, maxAttempts, sleep, log, idFn })`:
      - `append(event) -> Promise<entry>` (throws).
      - `record(event) -> Promise<entry | null>` (never rejects; counts failures).
      - `list({ limit, beforeSeq, type }) -> entry[]` (newest first).
      - `readRange(from, to) -> entry[]` (ascending).
      - `verify({ pageSize }) -> { ok, count, headSeq, headHash, firstBreak, checkedAt }`.
      - `status() -> { enabled: true, appended, failed, retries, lastFailureAt, lastFailureCode }`.
      - `flush() -> Promise` (settles when every queued append has settled; used by CLIs before exit).
    - `createAuditLog({ getDb, log, ...opts }) -> AuditLog | null` (null when the table is missing).
  - Entry shape: `{ v: 1, seq, entryId, at, type, actor, subject: { kind, id } | null, summary: {…}, refs: string[], prevHash, entryHash }`.
  - `notify.js`: `notifyAudit(audit, event) -> void` (never throws, never awaits).

- [ ] **Step 1: Extend the fake db (additive)** — in `backend/agents/core/safety/__tests__/helpers/fake-query-db.js`:

Add two clause patterns to `CLAUSES` (after the existing ones):
```js
  [new RegExp(`^\\(${FIELD}\\)::bigint >= \\?$`), (m) => ({ fields: [m[1]], op: 'numgte', arity: 1 })],
  [new RegExp(`^\\(${FIELD}\\)::bigint <= \\?$`), (m) => ({ fields: [m[1]], op: 'numlte', arity: 1 })],
  [new RegExp(`^\\(${FIELD}\\)::bigint < \\?$`), (m) => ({ fields: [m[1]], op: 'numlt', arity: 1 })]
```
Note that `compile` strips one pair of outer parentheses with `/^\((.*)\)$/`. A clause such as `(data->>'seq')::bigint >= ?` does not start and end with a parenthesis, so it is unaffected.

Change the `fakeQueryDb` signature and `insert`, and add `count`. The existing behaviour is unchanged when the new options are absent:
```js
export function fakeQueryDb({ slow = false, unique = {}, appendOnly = [] } = {}) {
```
```js
    insert: async (n, _pk, id, data) => {
      calls.push({ op: 'insert', table: n });
      await tick();
      if (appendOnly.includes(n) && t(n).has(id)) throw Object.assign(new Error(`${n} is append-only (UPDATE rejected)`), { code: 'P0001' });
      for (const field of unique[n] || []) {
        for (const [otherId, row] of t(n)) {
          if (otherId !== id && row.data[field] !== undefined && String(row.data[field]) === String(data[field])) {
            throw Object.assign(new Error(`duplicate key value violates unique constraint on ${field}`), { code: '23505' });
          }
        }
      }
      t(n).set(id, { data: structuredClone(data) });
    },
    count: async (n) => { calls.push({ op: 'count', table: n }); return t(n).size; },
```
and in the `query` filter add the numeric ops next to `gte` / `lte`:
```js
          if (c.op === 'numgte') return v !== null && v !== undefined && Number(v) >= Number(args[0]);
          if (c.op === 'numlte') return v !== null && v !== undefined && Number(v) <= Number(args[0]);
          if (c.op === 'numlt') return v !== null && v !== undefined && Number(v) < Number(args[0]);
```
`delete` on an `appendOnly` table must also throw:
```js
    delete: async (n, _pk, id) => { calls.push({ op: 'delete', table: n }); if (appendOnly.includes(n)) throw Object.assign(new Error(`${n} is append-only (DELETE rejected)`), { code: 'P0001' }); t(n).delete(id); },
```

- [ ] **Step 2: Write the failing test** — `backend/agents/core/safety/__tests__/audit-log.test.js`:

```js
import { describe, it, expect, vi } from 'vitest';
import { createHash } from 'crypto';
import { canonicalJson, sha256Hex } from '../governance/canonical-json.js';
import {
  AuditLog, AUDIT_TABLE, GENESIS_HASH, AUDIT_EVENT_TYPES, sanitizeAuditEvent, buildEntry, entryBodyOf, hashBody,
  verifyChain, isUniqueViolation, createAuditLog
} from '../governance/audit-log.js';
import { notifyAudit } from '../governance/notify.js';
import { fakeQueryDb } from './helpers/fake-query-db.js';

const auditDb = (opts = {}) => fakeQueryDb({ unique: { [AUDIT_TABLE]: ['seq', 'prevHash'] }, appendOnly: [AUDIT_TABLE], ...opts });
const at = (ms) => () => Date.parse('2026-12-12T10:00:00.000Z') + ms;
const EVENT = { type: 'control.kill_switch', actor: 'alice', subject: { kind: 'control', id: 'kill_switch' }, summary: { on: true, reason: 'storm' } };

describe('canonical JSON (plan e ruling 3)', () => {
  it('sorts keys by UTF-16 code units, drops undefined members, keeps array order, no whitespace', () => {
    expect(canonicalJson({ b: 1, a: [3, 1, { d: null, c: 'x' }], z: undefined, B: true })).toBe('{"B":true,"a":[3,1,{"c":"x","d":null}],"b":1}');
    expect(canonicalJson('é"\n')).toBe('"é\\"\\n"');
    expect(canonicalJson([undefined])).toBe('[null]');
    expect(() => canonicalJson({ x: NaN })).toThrow(/non-finite/);
    expect(() => canonicalJson({ x: () => 1 })).toThrow(/unsupported/);
  });

  it('sha256Hex hashes the UTF-8 bytes', () => {
    expect(sha256Hex('é')).toBe(createHash('sha256').update(Buffer.from('é', 'utf8')).digest('hex'));
  });
});

describe('sanitizeAuditEvent (ruling 7)', () => {
  it('keeps ids and scalar summaries, drops secret-like keys, redacts PII and caps strings', () => {
    const e = sanitizeAuditEvent({
      type: 'policy.updated', actor: 'bob', subject: { kind: 'policy', id: 'TS-X' },
      summary: { reason: `call me at alice@example.com ${'x'.repeat(400)}`, adminToken: 'secret-value', apiKey: 'k', nested: { a: 1 }, changedFields: ['layers', 'thresholds'], fromVersion: 2 },
      refs: ['LBL-1', 'not an id!', 'APL-2']
    });
    expect(e.summary).not.toHaveProperty('adminToken');
    expect(e.summary).not.toHaveProperty('apiKey');
    expect(e.summary).not.toHaveProperty('nested');
    expect(e.summary.reason).not.toContain('alice@example.com');
    expect(e.summary.reason.length).toBeLessThanOrEqual(200);
    expect(e.summary.changedFields).toEqual(['layers', 'thresholds']);
    expect(e.refs).toEqual(['LBL-1', 'APL-2']);
    expect(() => sanitizeAuditEvent({ type: 'made.up' })).toThrow(/unknown audit event type/);
    expect(AUDIT_EVENT_TYPES).toEqual(expect.arrayContaining(['policy.promoted', 'control.kill_switch', 'control.quarantine', 'containment.mode_changed', 'containment.tool_approved', 'appeal.decided']));
  });
});

describe('entries and chain verification (ruling 3)', () => {
  it('hashes exactly the documented body; the first entry links to the genesis hash', () => {
    const e = buildEntry({ seq: 1, prevHash: GENESIS_HASH, at: '2026-12-12T10:00:00.000Z', entryId: 'AUD-000000000001-abcd', event: sanitizeAuditEvent(EVENT) });
    expect(Object.keys(entryBodyOf(e)).sort()).toEqual(['actor', 'at', 'entryId', 'prevHash', 'refs', 'seq', 'subject', 'summary', 'type', 'v']);
    expect(e.entryHash).toBe(sha256Hex(canonicalJson(entryBodyOf(e))));
    expect(e.entryHash).toBe(hashBody(entryBodyOf(e)));
    expect(e.prevHash).toBe('0'.repeat(64));
  });

  it('reports the first broken link: tampered summary, broken prev link, missing seq, malformed timestamp', () => {
    const chain = [];
    let prev = GENESIS_HASH;
    for (let seq = 1; seq <= 4; seq++) {
      const e = buildEntry({ seq, prevHash: prev, at: `2026-12-12T10:00:0${seq}.000Z`, entryId: `AUD-${String(seq).padStart(12, '0')}-0000`, event: sanitizeAuditEvent(EVENT) });
      chain.push(e); prev = e.entryHash;
    }
    expect(verifyChain(chain)).toMatchObject({ ok: true, count: 4, headSeq: 4, headHash: chain[3].entryHash, firstBreak: null });
    expect(verifyChain([])).toMatchObject({ ok: true, count: 0, headHash: GENESIS_HASH });
    const tampered = structuredClone(chain); tampered[2].summary.on = false;
    expect(verifyChain(tampered).firstBreak).toEqual({ seq: 3, reason: 'hash_mismatch' });
    const relinked = structuredClone(chain); relinked[1].prevHash = 'f'.repeat(64);
    expect(verifyChain(relinked).firstBreak).toEqual({ seq: 2, reason: 'prev_hash_mismatch' });
    expect(verifyChain([chain[0], chain[2], chain[3]]).firstBreak).toEqual({ seq: 2, reason: 'missing' });
    const bad = structuredClone(chain); bad[0].at = '2026-12-12 10:00';
    expect(verifyChain(bad).firstBreak).toEqual({ seq: 1, reason: 'malformed' });
    expect(verifyChain(chain, { expectedCount: 5 }).firstBreak).toEqual({ seq: 5, reason: 'row_count_mismatch' });
  });
});

describe('AuditLog', () => {
  it('appends a contiguous chain, newest-first listing, and verifies it from the store', async () => {
    const db = auditDb();
    let ms = 0;
    const log = new AuditLog({ getDb: () => db, clock: () => Date.parse('2026-12-12T10:00:00.000Z') + (ms += 1000) });
    for (let i = 0; i < 3; i++) await log.append({ ...EVENT, summary: { on: i % 2 === 0, reason: `r${i}` } });
    const listed = await log.list({ limit: 10 });
    expect(listed.map(e => e.seq)).toEqual([3, 2, 1]);
    expect(listed[2].prevHash).toBe(GENESIS_HASH);
    expect(listed[1].prevHash).toBe(listed[2].entryHash);
    expect(await log.verify()).toMatchObject({ ok: true, count: 3, headSeq: 3, firstBreak: null });
    expect((await log.list({ limit: 1, beforeSeq: 3 })).map(e => e.seq)).toEqual([2]);
    expect(log.status()).toMatchObject({ enabled: true, appended: 3, failed: 0 });
  });

  it('serialises concurrent appends from TWO instances (two processes) on the unique indexes: no fork, no gap', async () => {
    const db = auditDb({ slow: true });
    const sleep = vi.fn(async () => {});
    const a = new AuditLog({ getDb: () => db, sleep, maxAttempts: 50 });
    const b = new AuditLog({ getDb: () => db, sleep, maxAttempts: 50 });
    await Promise.all(Array.from({ length: 20 }, (_, i) => (i % 2 ? a : b).append({ ...EVENT, summary: { on: true, reason: `c${i}` } })));
    const res = await a.verify();
    expect(res).toMatchObject({ ok: true, count: 20, headSeq: 20 });
    expect(a.status().retries + b.status().retries).toBeGreaterThan(0);   // the race really happened and was resolved by retry
  });

  it('never overwrites: the append-only store rejects a pk collision instead of upserting', async () => {
    const db = auditDb();
    const log = new AuditLog({ getDb: () => db, idFn: () => 'AUD-FIXED' });
    await log.append(EVENT);
    await expect(log.append(EVENT)).rejects.toThrow(/append-only/);
    expect(db.tables.get(AUDIT_TABLE).size).toBe(1);
  });

  it('record() never rejects: a failing store is counted, published (no content) and warned once', async () => {
    const publish = vi.fn();
    const warn = vi.fn();
    const db = { count: async () => 0, query: async () => [], insert: async () => { throw Object.assign(new Error('boom'), { code: 'ECONNREFUSED' }); } };
    const log = new AuditLog({ getDb: () => db, eventBus: { publish }, log: warn });
    await expect(log.record(EVENT)).resolves.toBe(null);
    expect(log.status()).toMatchObject({ failed: 1, lastFailureCode: 'ECONNREFUSED' });
    await expect(log.record({ type: 'nope' })).resolves.toBe(null);   // unknown type: counted too
    expect(log.status().failed).toBe(2);
    expect(publish).toHaveBeenCalledWith('safety:audit:write_failed', { type: 'control.kill_switch', at: expect.any(String) });
    expect(JSON.stringify(publish.mock.calls)).not.toContain('boom');
    expect(warn).toHaveBeenCalledTimes(1);   // throttled to one line per minute
  });

  it('a damaged chain (no row at or after count) makes appends fail visibly instead of guessing a head', async () => {
    const db = auditDb();
    db.tables.set(AUDIT_TABLE, new Map([['AUD-X', { data: { seq: 1 } }], ['AUD-Y', { data: { seq: 1, prevHash: 'x' } }]]));
    const log = new AuditLog({ getDb: () => db });
    await expect(log.append(EVENT)).rejects.toThrow(/audit chain damaged/);
  });

  it('isUniqueViolation and createAuditLog (missing table -> null with one warning)', async () => {
    expect(isUniqueViolation({ code: '23505' })).toBe(true);
    expect(isUniqueViolation(new Error('UNIQUE constraint failed: index uq_safety_audit_log_seq'))).toBe(true);
    expect(isUniqueViolation(new Error('timeout'))).toBe(false);
    const warn = vi.fn();
    expect(await createAuditLog({ getDb: () => ({ count: async () => { throw Object.assign(new Error('relation "safety_audit_log" does not exist'), { code: '42P01' }); } }), log: warn })).toBe(null);
    expect(warn.mock.calls[0][0]).toMatch(/apply migration 021/);
    expect(await createAuditLog({ getDb: () => auditDb() })).toBeInstanceOf(AuditLog);
  });
});

describe('notifyAudit (ruling 5)', () => {
  it('never throws and never awaits, whatever the audit object does', () => {
    expect(() => notifyAudit(null, EVENT)).not.toThrow();
    expect(() => notifyAudit({ record: () => { throw new Error('sync'); } }, EVENT)).not.toThrow();
    expect(notifyAudit({ record: () => Promise.reject(new Error('async')) }, EVENT)).toBeUndefined();
    const record = vi.fn(() => new Promise(() => {}));   // never settles: the caller must not wait
    expect(notifyAudit({ record }, EVENT)).toBeUndefined();
    expect(record).toHaveBeenCalledWith(EVENT);
  });
});
```

- [ ] **Step 3: Run it to verify it fails**

Run: `npx vitest run backend/agents/core/safety/__tests__/audit-log.test.js`
Expected: FAIL (`Cannot find module …governance/canonical-json.js`).

- [ ] **Step 4: Canonical JSON** — `backend/agents/core/safety/governance/canonical-json.js`:

```js
// backend/agents/core/safety/governance/canonical-json.js
/**
 * Canonical JSON for hash chains (plan e ruling 3). Object keys sorted by UTF-16 code units (Array.prototype.sort
 * default), undefined object members dropped (undefined array items become null, like JSON.stringify), no whitespace,
 * strings and numbers serialised by JSON.stringify (ECMAScript), non-finite numbers rejected. For the value domain the
 * audit log stores (strings, integers, booleans, null, arrays, plain objects) this equals RFC 8785 (JCS).
 */
import { createHash } from 'crypto';

export function canonicalJson(value) {
  if (value === null) return 'null';
  switch (typeof value) {
    case 'boolean': return value ? 'true' : 'false';
    case 'number':
      if (!Number.isFinite(value)) throw new TypeError('canonicalJson: non-finite number');
      return JSON.stringify(value);
    case 'string': return JSON.stringify(value);
    case 'object': {
      if (Array.isArray(value)) return `[${value.map(v => canonicalJson(v === undefined ? null : v)).join(',')}]`;
      const keys = Object.keys(value).filter(k => value[k] !== undefined).sort();
      return `{${keys.map(k => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
    }
    default: throw new TypeError(`canonicalJson: unsupported ${typeof value}`);
  }
}

export const sha256Hex = (text) => createHash('sha256').update(String(text), 'utf8').digest('hex');
```

- [ ] **Step 5: The audit log** — `backend/agents/core/safety/governance/audit-log.js`:

```js
// backend/agents/core/safety/governance/audit-log.js
/**
 * Append-only, hash-chained audit log (spec §8; plan e rulings 2-7). Entry body
 * { v, seq, entryId, at, type, actor, subject, summary, refs, prevHash }; entryHash = sha256(canonicalJson(body)).
 * No update or delete code path exists here; the table also rejects UPDATE/DELETE (migration 021 triggers).
 * Serialisation: one promise queue per instance; across processes the unique indexes on seq and prevHash make a
 * racing writer fail with 23505, and it retries on a re-read head (ruling 4). record() never rejects: failures are
 * counted, published as safety:audit:write_failed { type, at } (no content) and warned at most once a minute.
 */
import { randomBytes } from 'crypto';
import { canonicalJson, sha256Hex } from './canonical-json.js';
import { redactPII } from '../layers/rules-layer.js';
import { isMissingPhaseETable } from './tables.js';

export const AUDIT_TABLE = 'safety_audit_log';
export const AUDIT_PK = 'entry_id';
export const AUDIT_FORMAT_VERSION = 1;
export const GENESIS_HASH = '0'.repeat(64);
export const AUDIT_EVENT_TYPES = Object.freeze([
  'policy.created', 'policy.registered', 'policy.updated', 'policy.rolled_back', 'policy.metrics_recorded',
  'policy.promoted', 'policy.demoted', 'policy.mode_changed',
  'control.kill_switch', 'control.quarantine', 'control.release',
  'containment.mode_changed', 'containment.tool_approved',
  'appeal.decided', 'reviewer.added', 'reviewer.deactivated',
  'audit.selftest'
]);

const SECRET_KEY = /token|secret|password|api[-_]?key|authorization|cookie/i;
const SUMMARY_KEY = /^[A-Za-z][A-Za-z0-9_]{0,40}$/;
const REF_ID = /^[A-Za-z0-9_.:@-]{1,128}$/;
const ISO_MS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const HEX64 = /^[0-9a-f]{64}$/;
const MAX_ROWS = 500;
const WARN_EVERY_MS = 60_000;

const cleanString = (s, max = 200) => redactPII(String(s), { contact: true }).replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, max);
function cleanScalar(v) {
  if (v === null || typeof v === 'boolean') return v;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string') return cleanString(v);
  return undefined;
}
const dataOf = (row) => (row ? (typeof row.data === 'string' ? JSON.parse(row.data) : row.data) : null);
const bySeqAsc = (a, b) => a.seq - b.seq;

export function sanitizeAuditEvent(event = {}) {
  if (!AUDIT_EVENT_TYPES.includes(event.type)) throw new Error(`unknown audit event type ${event.type}`);
  const subject = event.subject && typeof event.subject === 'object'
    ? { kind: cleanString(event.subject.kind ?? '', 32), id: event.subject.id == null ? null : cleanString(event.subject.id, 128) }
    : null;
  const summary = {};
  for (const [k, v] of Object.entries(event.summary || {})) {
    if (!SUMMARY_KEY.test(k) || SECRET_KEY.test(k)) continue;
    if (Array.isArray(v)) { summary[k] = v.slice(0, 50).map(cleanScalar).filter(x => x !== undefined); continue; }
    const c = cleanScalar(v);
    if (c !== undefined) summary[k] = c;
  }
  const refs = (Array.isArray(event.refs) ? event.refs : []).filter(r => typeof r === 'string' && REF_ID.test(r)).slice(0, 20);
  return { type: event.type, actor: cleanString(event.actor ?? 'unknown', 64) || 'unknown', subject, summary, refs };
}

export const newEntryId = (seq) => `AUD-${String(seq).padStart(12, '0')}-${randomBytes(2).toString('hex')}`;
export function entryBodyOf(e) {
  const { v, seq, entryId, at, type, actor, subject, summary, refs, prevHash } = e;
  return { v, seq, entryId, at, type, actor, subject, summary, refs, prevHash };
}
export const hashBody = (body) => sha256Hex(canonicalJson(body));
export function buildEntry({ seq, prevHash, at, entryId, event }) {
  const body = { v: AUDIT_FORMAT_VERSION, seq, entryId, at, type: event.type, actor: event.actor, subject: event.subject, summary: event.summary, refs: event.refs, prevHash };
  return { ...body, entryHash: hashBody(body) };
}

/** entries ascending by seq. Reports the FIRST broken link. expectedCount: the table's row count (extra rows => mismatch). */
export function verifyChain(entries, { expectedCount = null } = {}) {
  let prev = GENESIS_HASH;
  let expectSeq = 1;
  const fail = (seq, reason) => ({ ok: false, count: expectSeq - 1, headSeq: expectSeq - 1, headHash: prev, firstBreak: { seq, reason } });
  for (const e of entries) {
    if (!e || typeof e !== 'object' || e.v !== AUDIT_FORMAT_VERSION || !Number.isInteger(e.seq) || !ISO_MS.test(String(e.at))
      || !HEX64.test(String(e.entryHash)) || !HEX64.test(String(e.prevHash))) return fail(Number.isInteger(e?.seq) ? e.seq : expectSeq, 'malformed');
    if (e.seq !== expectSeq) return fail(expectSeq, e.seq > expectSeq ? 'missing' : 'duplicate');
    if (e.prevHash !== prev) return fail(e.seq, 'prev_hash_mismatch');
    if (hashBody(entryBodyOf(e)) !== e.entryHash) return fail(e.seq, 'hash_mismatch');
    prev = e.entryHash;
    expectSeq++;
  }
  const count = expectSeq - 1;
  if (expectedCount !== null && expectedCount !== count) return { ok: false, count, headSeq: count, headHash: prev, firstBreak: { seq: count + 1, reason: 'row_count_mismatch' } };
  return { ok: true, count, headSeq: count, headHash: prev, firstBreak: null };
}

export const isUniqueViolation = (err) => err?.code === '23505' || /UNIQUE constraint failed|duplicate key value/i.test(String(err?.message || ''));
export class AuditChainError extends Error { constructor(message) { super(message); this.name = 'AuditChainError'; } }

export class AuditLog {
  constructor({ getDb, eventBus = null, clock = () => Date.now(), maxAttempts = 5, sleep = (ms) => new Promise(r => setTimeout(r, ms)), log = (m) => console.warn(m), idFn = newEntryId }) {
    this.getDb = getDb;
    this.eventBus = eventBus;
    this.clock = clock;
    this.maxAttempts = maxAttempts;
    this.sleep = sleep;
    this.log = log;
    this.idFn = idFn;
    this._tail = Promise.resolve();
    this._lastWarnAt = -Infinity;
    this.stats = { appended: 0, failed: 0, retries: 0, lastFailureAt: null, lastFailureCode: null };
  }

  append(event) {
    let clean;
    try { clean = sanitizeAuditEvent(event); } catch (err) { return Promise.reject(err); }
    const run = this._tail.then(() => this._appendWithRetry(clean));
    this._tail = run.catch(() => {});
    return run;
  }

  async record(event) {
    try { return await this.append(event); } catch (err) { this._fail(event?.type, err); return null; }
  }

  async _appendWithRetry(clean) {
    for (let attempt = 1; ; attempt++) {
      const head = await this._head();
      const seq = head.seq + 1;
      const entry = buildEntry({ seq, prevHash: head.entryHash, at: new Date(this.clock()).toISOString(), entryId: this.idFn(seq), event: clean });
      try {
        await this.getDb().insert(AUDIT_TABLE, AUDIT_PK, entry.entryId, entry);
        this.stats.appended++;
        return entry;
      } catch (err) {
        if (!isUniqueViolation(err) || attempt >= this.maxAttempts) throw err;
        this.stats.retries++;
        await this.sleep(5 + Math.floor(Math.random() * 21));
      }
    }
  }

  /** count() = n; contiguous chains have exactly one row with seq >= n (seq n). None => damaged chain. */
  async _head() {
    const n = await this.getDb().count(AUDIT_TABLE);
    if (!n) return { seq: 0, entryHash: GENESIS_HASH };
    const rows = await this.getDb().query(AUDIT_TABLE, "(data->>'seq')::bigint >= ?", [n], 1000);
    const top = rows.map(dataOf).filter(e => e && Number.isInteger(e.seq) && typeof e.entryHash === 'string').sort((a, b) => b.seq - a.seq)[0];
    if (!top) throw new AuditChainError(`audit chain damaged: no entry at or after seq ${n}; run the verification`);
    return top;
  }

  _fail(type, err) {
    this.stats.failed++;
    this.stats.lastFailureAt = new Date(this.clock()).toISOString();
    this.stats.lastFailureCode = String(err?.code || err?.name || 'error').slice(0, 40);
    try { this.eventBus?.publish('safety:audit:write_failed', { type: AUDIT_EVENT_TYPES.includes(type) ? type : 'unknown', at: this.stats.lastFailureAt }); } catch { /* never breaks the caller */ }
    const nowMs = this.clock();
    if (nowMs - this._lastWarnAt >= WARN_EVERY_MS) {
      this._lastWarnAt = nowMs;
      this.log(`[safety] audit write failed (${this.stats.lastFailureCode}); ${this.stats.failed} failure(s) so far — the audited action itself succeeded`);
    }
  }

  async readRange(from, to) {
    if (to < from) return [];
    const rows = await this.getDb().query(AUDIT_TABLE, "(data->>'seq')::bigint >= ? AND (data->>'seq')::bigint <= ?", [from, to], Math.min(to - from + 1, 5000));
    return rows.map(dataOf).filter(Boolean).sort(bySeqAsc);
  }

  async list({ limit = 50, beforeSeq = null, type = null } = {}) {
    const lim = Math.max(1, Math.min(Number(limit) || 50, MAX_ROWS));
    const n = await this.getDb().count(AUDIT_TABLE);
    const upper = Number.isInteger(beforeSeq) ? Math.min(beforeSeq - 1, n) : n;
    if (upper < 1) return [];
    if (type) {
      const rows = await this.getDb().query(AUDIT_TABLE, "data->>'type' = ? AND (data->>'seq')::bigint <= ?", [type, upper], 2000);
      return rows.map(dataOf).filter(e => e && e.type === type && e.seq <= upper).sort((a, b) => b.seq - a.seq).slice(0, lim);
    }
    return (await this.readRange(Math.max(1, upper - lim + 1), upper)).reverse();
  }

  async verify({ pageSize = 500 } = {}) {
    const n = await this.getDb().count(AUDIT_TABLE);
    let maxSeq = n;
    if (n) {
      const above = await this.getDb().query(AUDIT_TABLE, "(data->>'seq')::bigint >= ?", [n], 1000);
      for (const e of above.map(dataOf)) if (e && Number.isInteger(e.seq) && e.seq > maxSeq) maxSeq = e.seq;
    }
    const entries = [];
    for (let from = 1; from <= maxSeq; from += pageSize) entries.push(...await this.readRange(from, Math.min(maxSeq, from + pageSize - 1)));
    return { ...verifyChain(entries, { expectedCount: n }), checkedAt: new Date(this.clock()).toISOString() };
  }

  status() {
    return { enabled: true, ...this.stats };
  }

  /** Resolves when every queued append has settled (CLIs call it before exiting; record() is fire-and-forget). */
  flush() {
    return this._tail;
  }
}

/** The runtime's audit log, or null (one warning) when migration 021 is missing: boot never fails on it (ruling 2). */
export async function createAuditLog({ getDb, log = (m) => console.warn(m), ...opts }) {
  try {
    await getDb().count(AUDIT_TABLE);
  } catch (err) {
    log(`[safety] audit log disabled: ${isMissingPhaseETable(err) ? 'apply migration 021 (backend/shared/common/migrations/021-ai-trust-safety-e.pg.sql)' : `probe failed (${String(err?.code || err?.name || 'error')})`}; changes are not audited`);
    return null;
  }
  return new AuditLog({ getDb, log, ...opts });
}
```

- [ ] **Step 6: The notifier** — `backend/agents/core/safety/governance/notify.js`:

```js
// backend/agents/core/safety/governance/notify.js
/**
 * notifyAudit(audit, event): the only call the mutation paths make (plan e ruling 5). Synchronous, never awaits,
 * never throws, returns undefined: the audited action's result, timing and errors stay exactly as before.
 */
export function notifyAudit(audit, event) {
  if (!audit || typeof audit.record !== 'function') return;
  try {
    const pending = audit.record(event);
    if (pending && typeof pending.then === 'function') pending.then(undefined, () => {});
  } catch { /* AuditLog.record never throws; a foreign audit object must not break the caller */ }
}
```

- [ ] **Step 7: Run the tests to verify they pass**

Run: `npx vitest run backend/agents/core/safety/__tests__/audit-log.test.js backend/agents/core/safety/__tests__/label-store.test.js backend/services/trust-safety/__tests__/scan-store.test.js backend/services/trust-safety/__tests__/messaging-store.test.js`
Expected: PASS. The last three files are existing users of `fake-query-db.js` and show the helper change is additive.

- [ ] **Step 8: Commit**

```bash
git add backend/agents/core/safety/governance/canonical-json.js backend/agents/core/safety/governance/audit-log.js \
  backend/agents/core/safety/governance/notify.js backend/agents/core/safety/__tests__/helpers/fake-query-db.js \
  backend/agents/core/safety/__tests__/audit-log.test.js
git commit -m "feat(safety): hash-chained append-only audit log with cross-process chain serialisation and verification

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 3: Audit hooks in the mutation paths (policies, controls, containment), boot wiring, audit API

**Files:**
- Modify: `backend/agents/core/safety/policy-registry.js`, `backend/agents/core/safety/controls.js`, `backend/agents/core/safety/containment/capability-manifest.js`, `backend/agents/core/safety/bootstrap.js`, `backend/services/trust-safety/api/index.js`
- Test: `backend/agents/core/safety/__tests__/audit-hooks.test.js` (create), `backend/services/trust-safety/__tests__/api-governance.test.js` (create; extended by Tasks 6, 8, 9, 10)

**Interfaces:**
- Consumes: `notifyAudit` and `createAuditLog` (Task 2); `isMissingPhaseETable` (Task 1); `requireSafetyAdminRead` (existing).
- Produces:
  - `new PolicyRegistry({ …, audit = null })`, `new SafetyControls({ …, audit = null })`, `new ManifestRegistry({ …, audit = null })`. Each has a settable `audit` property.
  - The runtime gains `audit` (`AuditLog | null`).
  - Routes: `GET /api/trust-safety/governance/audit/status` (open), `GET /governance/audit/verify` (open), `GET /governance/audit` (admin read; `?limit`, `?beforeSeq`, `?type`).
  - Audit event shapes per ruling 6, for example `{ type: 'policy.promoted', actor, subject: { kind: 'policy', id }, summary: { fromVersion, toVersion, fromMode, toMode, reason, overrideGates, gatesPassed } }`.

- [ ] **Step 1: Write the failing hook test** — `backend/agents/core/safety/__tests__/audit-hooks.test.js`:

```js
import { describe, it, expect, vi } from 'vitest';
import { PolicyRegistry } from '../policy-registry.js';
import { SafetyControls } from '../controls.js';
import { ManifestRegistry } from '../containment/capability-manifest.js';

const DEF = { policyId: 'TS-HOOK-1', name: 'Hook policy', category: 'injection', scope: { checkpoints: ['agent_input'], contentTypes: ['text'] }, layers: ['rules'], severity: 'high' };
const NOW = () => '2026-12-12T00:00:00.000Z';
function policyStore() {
  const rows = new Map(); const saves = [];
  return { rows, saves, async loadAll() { return [...rows.values()]; }, async load(id) { return rows.get(id) ? structuredClone(rows.get(id)) : null; }, async save(p) { saves.push(structuredClone(p)); rows.set(p.policyId, structuredClone(p)); } };
}
const controlsStore = () => { let s = null; const saves = []; return { saves, async load() { return s ? structuredClone(s) : null; }, async save(x) { saves.push(structuredClone(x)); s = structuredClone(x); } }; };
const manifestStore = () => { const rows = new Map(); const saves = []; return { saves, async loadAll() { return [...rows.entries()].map(([agentId, d]) => ({ agentId, ...d })); }, async save(id, d) { saves.push([id, structuredClone(d)]); rows.set(id, structuredClone(d)); } }; };

const AUDITS = {
  recording: () => { const events = []; return { events, record: vi.fn(async (e) => { events.push(e); return e; }) }; },
  throwing: () => ({ record: vi.fn(() => { throw new Error('sync audit failure'); }) }),
  rejecting: () => ({ record: vi.fn(async () => { throw new Error('async audit failure'); }) }),
  hanging: () => ({ record: vi.fn(() => new Promise(() => {})) })
};

async function policyScript(audit) {
  const store = policyStore();
  const reg = new PolicyRegistry({ store, now: NOW, audit });
  await reg.init();
  const out = [];
  out.push(await reg.create(DEF, { actor: 'alice' }));
  out.push(await reg.update('TS-HOOK-1', { thresholds: { flag: 0.4 } }, { actor: 'alice', reason: 'tune' }));
  out.push(await reg.setMode('TS-HOOK-1', 'shadow', { actor: 'alice' }));
  out.push(await reg.setMode('TS-HOOK-1', 'flag', { actor: 'alice', reason: 'override for test', overrideGates: true }));
  out.push(await reg.setMode('TS-HOOK-1', 'shadow', { actor: 'auto-demotion', reason: 'auto', expectedFrom: 'flag', markAutoDemoted: true }));
  out.push(await reg.rollback('TS-HOOK-1', 2, { actor: 'bob' }));
  out.push(await reg.recordMetrics('TS-HOOK-1', { precision: 0.9, recall: 0.8, sampleSize: 60 }, { source: 'golden' }));
  out.push(await reg.recordProductionEvidence('TS-HOOK-1', { samples: 5, precision: 1, recall: 1, positives: 5 }));
  let err = null;
  try { await reg.setMode('TS-HOOK-1', 'nonsense', { actor: 'alice' }); } catch (e) { err = { name: e.name, message: e.message }; }
  return { out, saves: store.saves, err };
}

describe('policy registry audit hook (plan e rulings 5, 6)', () => {
  it('emits one event per new version with the documented type and summary; production evidence is not audited', async () => {
    const audit = AUDITS.recording();
    await policyScript(audit);
    expect(audit.events.map(e => e.type)).toEqual(['policy.created', 'policy.updated', 'policy.mode_changed', 'policy.promoted', 'policy.demoted', 'policy.rolled_back', 'policy.metrics_recorded']);
    expect(audit.events[0]).toMatchObject({ actor: 'alice', subject: { kind: 'policy', id: 'TS-HOOK-1' }, summary: { version: 1, mode: 'draft' } });
    expect(audit.events[1].summary).toMatchObject({ fromVersion: 1, toVersion: 2, changedFields: ['thresholds'], reason: 'tune' });
    expect(audit.events[3].summary).toMatchObject({ fromMode: 'shadow', toMode: 'flag', overrideGates: true, gatesPassed: false });
    expect(audit.events[4]).toMatchObject({ actor: 'auto-demotion', summary: { fromMode: 'flag', toMode: 'shadow' } });
    expect(audit.events[5].summary).toMatchObject({ rolledBackTo: 2 });
  });

  it('is byte-identical with no, a throwing, a rejecting or a hanging audit: same results, same store writes, same errors', async () => {
    const baseline = await policyScript(null);
    for (const make of [AUDITS.throwing, AUDITS.rejecting, AUDITS.hanging]) {
      const run = await policyScript(make());
      expect(run.out).toEqual(baseline.out);
      expect(run.saves).toEqual(baseline.saves);
      expect(run.err).toEqual(baseline.err);
    }
    expect(baseline.err?.message).toMatch(/mode must be one of/);
  });

  it('a pack registration of a NEW policy is audited as policy.registered; an existing one is not', async () => {
    const audit = AUDITS.recording();
    const reg = new PolicyRegistry({ store: policyStore(), now: NOW, audit });
    await reg.init();
    await reg.register(DEF);
    await reg.register(DEF);
    expect(audit.events.map(e => [e.type, e.actor])).toEqual([['policy.registered', 'policy-pack']]);
  });
});

async function controlsScript(audit) {
  const store = controlsStore();
  const c = new SafetyControls({ store, audit, clock: () => Date.parse('2026-12-12T00:00:00Z') });
  await c.init();
  const out = [await c.setKillSwitch(true, { actor: 'alice', reason: 'storm' }), await c.quarantine('PAYOUT_RISK', { actor: 'alice', reason: 'erratic' }), await c.release('PAYOUT_RISK', { actor: 'bob' }), await c.setKillSwitch(false, { actor: 'bob' })];
  return { out, saves: store.saves };
}

describe('controls audit hook', () => {
  it('audits kill switch on/off, quarantine and release; identical behaviour with failing audits', async () => {
    const audit = AUDITS.recording();
    await controlsScript(audit);
    expect(audit.events.map(e => [e.type, e.actor, e.subject.id, e.summary.on ?? null])).toEqual([
      ['control.kill_switch', 'alice', 'kill_switch', true], ['control.quarantine', 'alice', 'PAYOUT_RISK', null],
      ['control.release', 'bob', 'PAYOUT_RISK', null], ['control.kill_switch', 'bob', 'kill_switch', false]]);
    const baseline = await controlsScript(null);
    for (const make of [AUDITS.throwing, AUDITS.rejecting, AUDITS.hanging]) expect(await controlsScript(make())).toEqual(baseline);
  });
});

async function manifestScript(audit) {
  const store = manifestStore();
  const m = new ManifestRegistry({ store, audit });
  await m.init();
  const out = [await m.setMode('PAYOUT_RISK', 'enforce', { actor: 'alice' }), await m.approveDiscoveredTool('PAYOUT_RISK', 'new_tool', { actor: 'alice' }), await m.approveDiscoveredTool('PAYOUT_RISK', 'new_tool', { actor: 'alice' })];
  for (const o of out) { delete o.modeChangedAt; delete o.approvedAt; }   // wall-clock fields
  return { out, saves: store.saves.map(([id, d]) => [id, { ...d, modeChangedAt: undefined, approvedAt: undefined }]) };
}

describe('containment (gatekeeper override) audit hook', () => {
  it('audits containment mode changes and newly approved discovered tools only; identical behaviour with failing audits', async () => {
    const audit = AUDITS.recording();
    await manifestScript(audit);
    expect(audit.events.map(e => [e.type, e.summary])).toEqual([
      ['containment.mode_changed', { agentId: 'PAYOUT_RISK', fromMode: 'shadow', toMode: 'enforce' }],
      ['containment.tool_approved', { agentId: 'PAYOUT_RISK', toolName: 'new_tool' }]]);
    const baseline = await manifestScript(null);
    for (const make of [AUDITS.throwing, AUDITS.rejecting, AUDITS.hanging]) expect(await manifestScript(make())).toEqual(baseline);
  });
});
```

- [ ] **Step 2: Run it to verify it fails**

Run: `npx vitest run backend/agents/core/safety/__tests__/audit-hooks.test.js`
Expected: FAIL (no events recorded; the `audit` option is ignored).

- [ ] **Step 3: `policy-registry.js`**

1. Add the import: `import { notifyAudit } from './governance/notify.js';`
2. Constructor: `constructor({ store, now = () => new Date().toISOString(), refreshMs = 5000, clock = () => Date.now(), audit = null })` and `this.audit = audit;`.
3. `register` (new-policy branch), after `this.policies.set(policy.policyId, policy);`:
```js
    notifyAudit(this.audit, { type: 'policy.registered', actor: 'policy-pack', subject: { kind: 'policy', id: policy.policyId }, summary: { version: policy.version, mode: policy.mode } });
```
4. `create`, after `this.policies.set(policy.policyId, policy);`:
```js
    notifyAudit(this.audit, { type: 'policy.created', actor, subject: { kind: 'policy', id: policy.policyId }, summary: { version: policy.version, mode: policy.mode } });
```
5. `_update`:
   - Destructuring becomes `{ actor, reason = '', _viaSetMode = false, _viaMetrics = false, _auditType = null, _auditMeta = null } = {}`.
   - After `this.policies.set(policyId, next);` and before `return next;`:
```js
    let type = _auditType || 'policy.updated';
    if (_viaSetMode) type = MODE_RANK[next.mode] > MODE_RANK[current.mode] ? 'policy.promoted' : MODE_RANK[next.mode] < MODE_RANK[current.mode] ? 'policy.demoted' : 'policy.mode_changed';
    else if (_viaMetrics) type = 'policy.metrics_recorded';
    const changedFields = Object.keys(allowed).filter(k => k !== 'metrics' && k !== 'mode').sort();
    notifyAudit(this.audit, {
      type, actor, subject: { kind: 'policy', id: policyId },
      summary: { fromVersion: current.version, toVersion: next.version, fromMode: current.mode, toMode: next.mode, reason, ...(type === 'policy.updated' || type === 'policy.rolled_back' ? { changedFields } : {}), ...(_auditMeta || {}) }
    });
```
6. `_setMode`: compute `gatesPassed` once and pass audit metadata. Replace the promotion block and the final return with:
```js
    const promoting = MODE_RANK[mode] > MODE_RANK[current.mode];
    let gatesPassed = null;
    if (promoting) {
      const gate = evaluateGates(current);
      gatesPassed = gate.passed;
      if (!gate.passed) {
        if (!overrideGates) throw new PolicyGateError(`Promotion gates not met for ${policyId}`, gate);
        if (!reason) throw new Error('reason is required when overriding promotion gates');
      }
    }
    const changes = markAutoDemoted ? { mode, lastAutoDemotedAt: this.now() } : { mode };
    return this._update(policyId, changes, { actor, reason: reason || `mode ${current.mode} -> ${mode}`, _viaSetMode: true,
      _auditMeta: promoting ? { overrideGates: overrideGates === true && gatesPassed === false, gatesPassed } : null });
```
7. `rollback`: `return this.update(policyId, fields, { actor, reason: \`rollback to v${toVersion}\`, _auditType: 'policy.rolled_back', _auditMeta: { rolledBackTo: toVersion } });`

`MODE_RANK` is already defined in this file. `allowed` and `current` are already in `_update`'s scope.

- [ ] **Step 4: `controls.js`**
   - Add the import: `import { notifyAudit } from './governance/notify.js';`
   - Constructor: `constructor({ store, refreshMs = 5000, clock = () => Date.now(), audit = null })` and `this.audit = audit;`.
   - In each mutation, after `await this.store.save(this.state);` and before `return this.snapshot();`:
     - `setKillSwitch`: `notifyAudit(this.audit, { type: 'control.kill_switch', actor, subject: { kind: 'control', id: 'kill_switch' }, summary: { on: Boolean(on), reason } });`
     - `quarantine`: `notifyAudit(this.audit, { type: 'control.quarantine', actor, subject: { kind: 'agent', id: agentId }, summary: { reason } });`
     - `release`: `notifyAudit(this.audit, { type: 'control.release', actor, subject: { kind: 'agent', id: agentId }, summary: {} });`

- [ ] **Step 5: `containment/capability-manifest.js`**
   - Add the import: `import { notifyAudit } from '../governance/notify.js';`
   - Constructor: `constructor({ store, defaults = AGENT_MANIFESTS, audit = null })` and `this.audit = audit;`.
   - `setMode`:
```js
  async setMode(agentId, mode, { actor } = {}) {
    if (!actor) throw new Error('actor is required to change containment mode');
    if (!CONTAINMENT_MODES.includes(mode)) throw new Error(`mode must be one of ${CONTAINMENT_MODES.join(', ')}`);
    const fromMode = this.getAgent(agentId).mode;
    const result = await this._saveOverride(agentId, { mode, modeChangedBy: actor, modeChangedAt: new Date().toISOString() });
    notifyAudit(this.audit, { type: 'containment.mode_changed', actor, subject: { kind: 'agent', id: agentId }, summary: { agentId, fromMode, toMode: mode } });
    return result;
  }
```
   - `approveDiscoveredTool`, on the saving branch only:
```js
    const result = await this._saveOverride(agentId, { approvedDiscoveredTools: [...current, toolName], approvedBy: actor, approvedAt: new Date().toISOString() });
    notifyAudit(this.audit, { type: 'containment.tool_approved', actor, subject: { kind: 'agent', id: agentId }, summary: { agentId, toolName } });
    return result;
```

- [ ] **Step 6: Boot wiring (`bootstrap.js`)**
   1. Add the import: `import { createAuditLog } from './governance/audit-log.js';`
   2. In `initSafety`, right after `await verifyTables(getDb);`:
```js
  // Phase e: the hash-chained audit log; null (one warning) without migration 021 — boot never fails on it (plan e ruling 2).
  const audit = await createAuditLog({ getDb });
```
   3. `new PolicyRegistry({ store: createDbPolicyStore(getDb), audit })`, `new SafetyControls({ store: createDbControlsStore(getDb), audit })`, `new ManifestRegistry({ store: createDbManifestStore(getDb), audit })`.
   4. After the event-bus block: `if (audit) audit.eventBus = eventBus;`
   5. Add `audit` to the `setSafetyRuntime({ … })` object.
   6. Add one boot line before the final `[safety] Initialized` log: `console.log(audit ? '[safety] audit log on (hash-chained, append-only)' : '[safety] audit log OFF: apply migration 021');`

- [ ] **Step 7: Write the failing API test** — `backend/services/trust-safety/__tests__/api-governance.test.js`:

```js
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import express from 'express';
import router from '../api/index.js';
import { setSafetyRuntime } from '../../../agents/core/safety/index.js';

let server;
let base;
const TOKEN = 'unit-admin-token';
beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/trust-safety', router);
  await new Promise(resolve => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}/api/trust-safety`;
  process.env.SAFETY_ADMIN_TOKEN = TOKEN;
});
afterAll(() => { server.close(); setSafetyRuntime(null); delete process.env.SAFETY_ADMIN_TOKEN; });

export const baseRuntime = (extra = {}) => ({ registry: { list: () => [], get: () => null }, controls: { snapshot: () => ({}) }, cascade: { installedLayerNames: () => [] }, layerStatus: [], getDb: () => ({}), ...extra });
const get = async (p, admin = false) => { const r = await fetch(`${base}${p}`, { headers: admin ? { 'X-Safety-Admin-Token': TOKEN } : {} }); return { status: r.status, body: await r.json() }; };

describe('audit API (plan e Task 3)', () => {
  const entries = [{ seq: 2, type: 'control.kill_switch', actor: 'alice', summary: { on: true, reason: 'storm' } }, { seq: 1, type: 'policy.created', actor: 'bob', summary: {} }];
  const audit = {
    status: () => ({ enabled: true, appended: 2, failed: 0, retries: 0 }),
    verify: vi.fn(async () => ({ ok: true, count: 2, headSeq: 2, headHash: 'a'.repeat(64), firstBreak: null, checkedAt: 'x' })),
    list: vi.fn(async () => entries)
  };

  it('status and verify are open (counts, seqs, hashes); without an audit log they say disabled', async () => {
    setSafetyRuntime(baseRuntime({ audit }));
    expect((await get('/governance/audit/status')).body.data).toMatchObject({ enabled: true, appended: 2, failed: 0 });
    expect((await get('/governance/audit/verify')).body.data).toMatchObject({ ok: true, headSeq: 2, firstBreak: null });
    setSafetyRuntime(baseRuntime({ audit: null }));
    expect((await get('/governance/audit/status')).body.data).toEqual({ enabled: false, reason: 'apply migration 021' });
    expect((await get('/governance/audit/verify')).status).toBe(503);
  });

  it('entries need the admin read token (actor names and reasons) and pass validated filters', async () => {
    setSafetyRuntime(baseRuntime({ audit }));
    expect((await get('/governance/audit')).status).toBe(401);
    const r = await get('/governance/audit?limit=5&beforeSeq=10&type=control.kill_switch', true);
    expect(r.body.data.map(e => e.seq)).toEqual([2, 1]);
    expect(audit.list).toHaveBeenLastCalledWith({ limit: 5, beforeSeq: 10, type: 'control.kill_switch' });
    await get('/governance/audit?beforeSeq=abc&type=DROP%20TABLE', true);
    expect(audit.list).toHaveBeenLastCalledWith({ limit: 50, beforeSeq: null, type: null });
  });

  it('a missing audit table answers 503 with the migration hint', async () => {
    setSafetyRuntime(baseRuntime({ audit: { ...audit, verify: async () => { throw Object.assign(new Error('relation "safety_audit_log" does not exist'), { code: '42P01' }); } } }));
    const r = await get('/governance/audit/verify');
    expect(r.status).toBe(503);
    expect(r.body.error).toMatch(/migration 021/);
  });

  it('offers no audit mutation route', async () => {
    setSafetyRuntime(baseRuntime({ audit }));
    for (const method of ['POST', 'PATCH', 'DELETE']) {
      const r = await fetch(`${base}/governance/audit`, { method, headers: { 'X-Safety-Admin-Token': TOKEN, 'Content-Type': 'application/json' }, body: method === 'DELETE' ? undefined : '{}' });
      expect(r.status).toBe(404);
    }
  });
});
```

- [ ] **Step 8: The audit routes** — in `backend/services/trust-safety/api/index.js`:
   - Add the imports: `import { isMissingPhaseETable } from '../../../agents/core/safety/governance/tables.js';` and `import { AUDIT_EVENT_TYPES } from '../../../agents/core/safety/governance/audit-log.js';`
   - Insert the block below before `export default router;`:

```js
// ---- Governance (phase e, spec §8). Audit log: status and verification are open (counts, seqs, hashes); entries carry
// actor names and reasons and need the admin read token. No mutation route: entries are written only by the audited
// actions themselves (plan e rulings 5-7). ----
const phaseEMissing = (res) => res.status(503).json({ success: false, error: 'governance tables missing: apply migration 021' });
const govHandle = (fn) => handle(async (req, res) => {
  try { await fn(req, res); } catch (err) { if (isMissingPhaseETable(err)) return phaseEMissing(res); throw err; }
});
const intParam = (v) => (v !== undefined && /^\d{1,12}$/.test(String(v)) ? Number(v) : null);

router.get('/governance/audit/status', govHandle(async (_req, res) => {
  const rt = runtimeOr503(res); if (!rt) return;
  res.json({ success: true, data: rt.audit ? rt.audit.status() : { enabled: false, reason: 'apply migration 021' } });
}));

router.get('/governance/audit/verify', govHandle(async (_req, res) => {
  const rt = runtimeOr503(res); if (!rt) return;
  if (!rt.audit) return phaseEMissing(res);
  res.json({ success: true, data: await rt.audit.verify() });
}));

router.get('/governance/audit', adminRead, govHandle(async (req, res) => {
  const rt = runtimeOr503(res); if (!rt) return;
  if (!rt.audit) return phaseEMissing(res);
  const type = AUDIT_EVENT_TYPES.includes(req.query.type) ? req.query.type : null;
  res.json({ success: true, data: await rt.audit.list({ limit: parseLimit(req.query.limit, 50), beforeSeq: intParam(req.query.beforeSeq), type }) });
}));
```

- [ ] **Step 9: Run the tests to verify they pass, including every existing registry, controls and manifest test**

Run: `npx vitest run backend/agents/core/safety/__tests__/audit-hooks.test.js backend/agents/core/safety/__tests__/policy-registry.test.js backend/agents/core/safety/__tests__/policy-registry-b1.test.js backend/agents/core/safety/__tests__/policy-registry-gates.test.js backend/agents/core/safety/__tests__/controls.test.js backend/agents/core/safety/__tests__/capability-manifest.test.js backend/agents/core/safety/__tests__/auto-demotion.test.js backend/services/trust-safety/__tests__/api-governance.test.js backend/services/trust-safety/__tests__/api.test.js`
Expected: PASS. Then run the whole unit scope (`npx vitest run backend/agents/core/safety backend/services/trust-safety backend/evaluation/safety`) and expect no new failure; the d1 benchmark runtimes construct these classes without `audit`.

- [ ] **Step 10: Commit**

```bash
git add backend/agents/core/safety/policy-registry.js backend/agents/core/safety/controls.js \
  backend/agents/core/safety/containment/capability-manifest.js backend/agents/core/safety/bootstrap.js \
  backend/services/trust-safety/api/index.js backend/agents/core/safety/__tests__/audit-hooks.test.js \
  backend/services/trust-safety/__tests__/api-governance.test.js
git commit -m "feat(safety): audit policy changes, promotions, kill switch, quarantines and gatekeeper overrides; audit API

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---
### Task 4: Minimal per-reviewer identity — reviewer store, reviewer-token middleware, controller CLI, CORS header

**Files:**
- Create: `backend/agents/core/safety/governance/reviewer-store.js`, `backend/services/trust-safety/api/reviewer-auth.js`, `backend/services/trust-safety/governance/reviewers-cli.js`
- Modify: `backend/gateway/safety-cors.js`, `backend/gateway/__tests__/safety-cors.test.js`, `package.json`
- Test: `backend/agents/core/safety/__tests__/reviewer-store.test.js`, `backend/services/trust-safety/__tests__/reviewer-auth.test.js` (create)

**Interfaces:**
- Consumes: `notifyAudit`, `createAuditLog` (Task 2); `isMissingPhaseETable` (Task 1); `parseFlags` (`backend/evaluation/safety/classifier/cli-args.js`); the database factory.
- Produces:
  - `reviewer-store.js`: `REVIEWER_ID_RE = /^[a-z][a-z0-9._-]{1,31}$/` and `normalizeReviewer(s) -> string` (trimmed, lower-case).
  - `class ReviewerStore({ getDb, audit, now, tokenFn })`:
    - `add({ reviewerId, actor }) -> { reviewer, token }`.
    - `resolve(token) -> reviewer | null` (active only).
    - `list() -> reviewer[]`.
    - `deactivate(reviewerId, { actor }) -> reviewer`.
  - The public reviewer view `{ reviewerId, active, createdAt, createdBy, deactivatedAt }` never carries the hash.
  - `reviewer-auth.js`: `requireReviewer({ getStore }) -> express middleware` (sets `req.reviewer`; 401 / 503).
  - `reviewers-cli.js`: `runReviewersCli({ argv, initDb, backendType, getDb, log, writeTokenFile, removeFile, exists }) -> exitCode`; `USAGE`.
  - Script: `npm run safety:reviewers -- --command add --id <id> --out <absolute file> [--actor name]` | `--command list` | `--command deactivate --id <id>`.

- [ ] **Step 1: Write the failing tests**

`backend/agents/core/safety/__tests__/reviewer-store.test.js`:

```js
import { describe, it, expect, vi } from 'vitest';
import { createHash } from 'crypto';
import { ReviewerStore, normalizeReviewer, REVIEWER_ID_RE } from '../governance/reviewer-store.js';
import { fakeQueryDb } from './helpers/fake-query-db.js';

const make = () => {
  const db = fakeQueryDb({ unique: { safety_reviewers: ['tokenSha256'] } });
  const audit = { record: vi.fn(async () => null) };
  let n = 0;
  const store = new ReviewerStore({ getDb: () => db, audit, now: () => '2026-12-12T00:00:00.000Z', tokenFn: () => `tok-${++n}-${'x'.repeat(40)}` });
  return { db, audit, store };
};

describe('ReviewerStore (plan e ruling 8)', () => {
  it('adds a reviewer, stores only the sha256 of the token and returns the token once', async () => {
    const { db, store, audit } = make();
    const { reviewer, token } = await store.add({ reviewerId: 'alice', actor: 'controller' });
    expect(reviewer).toEqual({ reviewerId: 'alice', active: true, createdAt: '2026-12-12T00:00:00.000Z', createdBy: 'controller', deactivatedAt: null });
    const row = db.tables.get('safety_reviewers').get('alice').data;
    expect(row.tokenSha256).toBe(createHash('sha256').update(token).digest('hex'));
    expect(JSON.stringify(row)).not.toContain(token);
    expect(audit.record).toHaveBeenCalledWith({ type: 'reviewer.added', actor: 'controller', subject: { kind: 'reviewer', id: 'alice' }, summary: {} });
    expect(JSON.stringify(audit.record.mock.calls)).not.toContain(token);
  });

  it('resolves active tokens only; rejects unknown, short and deactivated tokens; validates ids', async () => {
    const { store } = make();
    const { token } = await store.add({ reviewerId: 'bob', actor: 'c' });
    expect(await store.resolve(token)).toMatchObject({ reviewerId: 'bob', active: true });
    expect(await store.resolve('tok-999-' + 'x'.repeat(40))).toBe(null);
    expect(await store.resolve('short')).toBe(null);
    expect(await store.resolve(undefined)).toBe(null);
    await store.deactivate('bob', { actor: 'c' });
    expect(await store.resolve(token)).toBe(null);
    await expect(store.add({ reviewerId: 'Bad Id', actor: 'c' })).rejects.toThrow(/reviewer id/);
    await expect(store.add({ reviewerId: 'bob', actor: 'c' })).rejects.toThrow(/exists/);
    await expect(store.add({ reviewerId: 'carol' })).rejects.toThrow(/actor/);
    expect(REVIEWER_ID_RE.test('alice.k-2')).toBe(true);
    expect(normalizeReviewer('  Alice ')).toBe('alice');
  });

  it('lists reviewers without hashes', async () => {
    const { store } = make();
    await store.add({ reviewerId: 'zed', actor: 'c' });
    await store.add({ reviewerId: 'amy', actor: 'c' });
    const list = await store.list();
    expect(list.map(r => r.reviewerId)).toEqual(['amy', 'zed']);
    expect(JSON.stringify(list)).not.toContain('tokenSha256');
  });
});
```

`backend/services/trust-safety/__tests__/reviewer-auth.test.js`:

```js
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import express from 'express';
import { mkdtempSync, readFileSync, statSync, existsSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { requireReviewer } from '../api/reviewer-auth.js';
import { runReviewersCli, USAGE } from '../governance/reviewers-cli.js';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';

describe('requireReviewer', () => {
  let server; let base; let store;
  beforeAll(async () => {
    const app = express();
    app.get('/x', requireReviewer({ getStore: () => store }), (req, res) => res.json({ reviewer: req.reviewer }));
    await new Promise(r => { server = app.listen(0, '127.0.0.1', r); });
    base = `http://127.0.0.1:${server.address().port}`;
  });
  afterAll(() => server.close());
  const call = (token) => fetch(`${base}/x`, { headers: token ? { 'X-Safety-Reviewer-Token': token } : {} });

  it('401 without or with an invalid token, sets req.reviewer for a valid one, 503 without the table or a store', async () => {
    store = { resolve: vi.fn(async (t) => (t === 'good-token' ? { reviewerId: 'alice', active: true } : null)) };
    expect((await call()).status).toBe(401);
    expect((await call('bad')).status).toBe(401);
    expect(await (await call('good-token')).json()).toEqual({ reviewer: { reviewerId: 'alice', active: true } });
    store = { resolve: async () => { throw Object.assign(new Error('relation "safety_reviewers" does not exist'), { code: '42P01' }); } };
    expect((await call('good-token')).status).toBe(503);
    store = null;
    expect((await call('good-token')).status).toBe(503);
  });
});

describe('reviewers CLI', () => {
  const env = () => {
    const db = fakeQueryDb({ unique: { safety_reviewers: ['tokenSha256'], safety_audit_log: ['seq', 'prevHash'] }, appendOnly: ['safety_audit_log'] });
    const lines = [];
    return { db, lines, deps: { initDb: vi.fn(async () => {}), backendType: () => 'postgres', getDb: () => db, log: (l) => lines.push(l) } };
  };

  it('--help prints usage without touching the database; unknown flags and commands are refused', async () => {
    const { deps, lines } = env();
    expect(await runReviewersCli({ argv: ['node', 'cli', '--help'], ...deps })).toBe(0);
    expect(lines[0]).toBe(USAGE);
    expect(deps.initDb).not.toHaveBeenCalled();
    await expect(runReviewersCli({ argv: ['node', 'cli', '--bogus', 'x'], ...deps })).rejects.toThrow(/unknown flag/);
    await expect(runReviewersCli({ argv: ['node', 'cli', '--command', 'drop'], ...deps })).rejects.toThrow(/--command/);
  });

  it('add writes the token to a new 0600 file, never prints it, audits reviewer.added; list and deactivate work', async () => {
    const { deps, lines, db } = env();
    const out = path.join(mkdtempSync(path.join(tmpdir(), 'rev-')), 'alice.token');
    expect(await runReviewersCli({ argv: ['node', 'cli', '--command', 'add', '--id', 'alice', '--out', out, '--actor', 'controller'], ...deps })).toBe(0);
    const token = readFileSync(out, 'utf8').trim();
    expect(token.length).toBeGreaterThanOrEqual(40);
    expect(statSync(out).mode & 0o777).toBe(0o600);
    expect(lines.join('\n')).not.toContain(token);
    expect([...db.tables.get('safety_audit_log').values()].map(r => r.data.type)).toEqual(['reviewer.added']);
    await expect(runReviewersCli({ argv: ['node', 'cli', '--command', 'add', '--id', 'bob', '--out', out], ...deps })).rejects.toThrow(/already exists/);
    expect(await runReviewersCli({ argv: ['node', 'cli', '--command', 'list'], ...deps })).toBe(0);
    expect(lines.some(l => /alice\s+active/.test(l))).toBe(true);
    expect(await runReviewersCli({ argv: ['node', 'cli', '--command', 'deactivate', '--id', 'alice', '--actor', 'controller'], ...deps })).toBe(0);
    expect([...db.tables.get('safety_audit_log').values()].map(r => r.data.type)).toEqual(['reviewer.added', 'reviewer.deactivated']);
  });

  it('removes the token file when the database insert fails, and refuses off Postgres', async () => {
    const { deps } = env();
    const out = path.join(mkdtempSync(path.join(tmpdir(), 'rev-')), 'x.token');
    const failing = { ...deps, getDb: () => ({ count: async () => 0, getById: async () => null, insert: async () => { throw new Error('db down'); }, query: async () => [] }) };
    await expect(runReviewersCli({ argv: ['node', 'cli', '--command', 'add', '--id', 'xavier', '--out', out], ...failing })).rejects.toThrow(/db down/);
    expect(existsSync(out)).toBe(false);
    await expect(runReviewersCli({ argv: ['node', 'cli', '--command', 'list'], ...deps, backendType: () => 'sqlite' })).rejects.toThrow(/postgres/);
  });
});
```

Add to `backend/gateway/__tests__/safety-cors.test.js`, inside `describe('safety CORS delegate', …)`:
```js
  it('allows the per-reviewer token header on trust-safety preflights (plan e Task 4)', async () => {
    const r = await fetch(base + '/api/trust-safety/status', { method: 'OPTIONS', headers: { Origin: 'http://ui.test', 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'x-safety-reviewer-token' } });
    expect(String(r.headers.get('access-control-allow-headers')).toLowerCase()).toContain('x-safety-reviewer-token');
  });
```

- [ ] **Step 2: Run them to verify they fail**

Run: `npx vitest run backend/agents/core/safety/__tests__/reviewer-store.test.js backend/services/trust-safety/__tests__/reviewer-auth.test.js backend/gateway/__tests__/safety-cors.test.js`
Expected: FAIL (missing modules; CORS header absent).

- [ ] **Step 3: The reviewer store** — `backend/agents/core/safety/governance/reviewer-store.js`:

```js
// backend/agents/core/safety/governance/reviewer-store.js
/**
 * Minimal per-reviewer identity (plan e ruling 8). The platform has one shared admin token and a free-text actor;
 * appeal decisions additionally need a per-reviewer token. Only sha256(token) is stored (safety_reviewers); the token is
 * returned once by add() and written by the controller CLI to a 0600 file. Never logged, never audited.
 */
import { createHash, randomBytes, timingSafeEqual } from 'crypto';
import { notifyAudit } from './notify.js';

export const REVIEWER_ID_RE = /^[a-z][a-z0-9._-]{1,31}$/;
export const normalizeReviewer = (s) => String(s ?? '').trim().toLowerCase();
const TABLE = 'safety_reviewers';
const PK = 'reviewer_id';
const sha = (t) => createHash('sha256').update(String(t), 'utf8').digest('hex');
const data = (row) => (row ? (typeof row.data === 'string' ? JSON.parse(row.data) : row.data) : null);
const view = (r) => ({ reviewerId: r.reviewerId, active: r.active === true, createdAt: r.createdAt ?? null, createdBy: r.createdBy ?? null, deactivatedAt: r.deactivatedAt ?? null });

export class ReviewerStore {
  constructor({ getDb, audit = null, now = () => new Date().toISOString(), tokenFn = () => randomBytes(32).toString('base64url') }) {
    this.getDb = getDb;
    this.audit = audit;
    this.now = now;
    this.tokenFn = tokenFn;
  }

  async add({ reviewerId, actor }) {
    if (typeof reviewerId !== 'string' || !REVIEWER_ID_RE.test(reviewerId)) throw new Error('reviewer id must match ^[a-z][a-z0-9._-]{1,31}$');
    if (!actor) throw new Error('actor is required to add a reviewer');
    if (await this.getDb().getById(TABLE, PK, reviewerId)) throw new Error(`reviewer ${reviewerId} exists`);
    const token = this.tokenFn();
    const record = { reviewerId, tokenSha256: sha(token), active: true, createdAt: this.now(), createdBy: String(actor).slice(0, 64) };
    await this.getDb().insert(TABLE, PK, reviewerId, record);
    notifyAudit(this.audit, { type: 'reviewer.added', actor: String(actor), subject: { kind: 'reviewer', id: reviewerId }, summary: {} });
    return { reviewer: view(record), token };
  }

  async resolve(token) {
    if (typeof token !== 'string' || token.length < 20 || token.length > 200) return null;
    const h = sha(token);
    const rows = await this.getDb().query(TABLE, "data->>'tokenSha256' = ?", [h], 2);
    const hit = rows.map(data).find(r => r && typeof r.tokenSha256 === 'string' && /^[0-9a-f]{64}$/.test(r.tokenSha256)
      && timingSafeEqual(Buffer.from(r.tokenSha256, 'hex'), Buffer.from(h, 'hex')));
    return hit && hit.active === true ? view(hit) : null;
  }

  async list() {
    const rows = await this.getDb().getAll(TABLE, 500, 0);
    return rows.map(data).filter(Boolean).map(view).sort((a, b) => a.reviewerId.localeCompare(b.reviewerId));
  }

  async deactivate(reviewerId, { actor } = {}) {
    if (!actor) throw new Error('actor is required to deactivate a reviewer');
    const current = data(await this.getDb().getById(TABLE, PK, reviewerId));
    if (!current) throw new Error(`reviewer ${reviewerId} not found`);
    const next = { ...current, active: false, deactivatedAt: this.now(), deactivatedBy: String(actor).slice(0, 64) };
    await this.getDb().insert(TABLE, PK, reviewerId, next);
    notifyAudit(this.audit, { type: 'reviewer.deactivated', actor: String(actor), subject: { kind: 'reviewer', id: reviewerId }, summary: {} });
    return view(next);
  }
}
```

- [ ] **Step 4: The middleware** — `backend/services/trust-safety/api/reviewer-auth.js`:

```js
// backend/services/trust-safety/api/reviewer-auth.js
/** Per-reviewer identity for appeal decisions (plan e ruling 8): X-Safety-Reviewer-Token -> req.reviewer. Runs AFTER the
 *  router's admin gate (mutations still need X-Safety-Admin-Token). 401 without a valid active token; 503 without the
 *  reviewer store or migration 021. */
import { isMissingPhaseETable } from '../../../agents/core/safety/governance/tables.js';

const unauthorized = (res) => res.status(401).json({ success: false, error: 'A valid X-Safety-Reviewer-Token header is required (per-reviewer identity for appeal decisions)', reviewerRequired: true });

export function requireReviewer({ getStore }) {
  return async (req, res, next) => {
    const store = getStore();
    if (!store) return res.status(503).json({ success: false, error: 'reviewer identities unavailable (safety runtime not initialised)' });
    const token = req.get('x-safety-reviewer-token');
    if (!token) return unauthorized(res);
    try {
      const reviewer = await store.resolve(token);
      if (!reviewer) return unauthorized(res);
      req.reviewer = reviewer;
      return next();
    } catch (err) {
      if (isMissingPhaseETable(err)) return res.status(503).json({ success: false, error: 'governance tables missing: apply migration 021' });
      console.error('[trust-safety] reviewer lookup failed:', err?.code || err?.name);
      return res.status(500).json({ success: false, error: 'Internal error' });
    }
  };
}
```

- [ ] **Step 5: The CLI** — `backend/services/trust-safety/governance/reviewers-cli.js`:

```js
// backend/services/trust-safety/governance/reviewers-cli.js
/**
 * Reviewer identities (plan e ruling 8). Controller-run, free. The token is written to a NEW file with mode 0600 and
 * never printed; hand the file to the reviewer, who pastes it into the Governance page.
 * Usage: npm run safety:reviewers -- --command add --id <id> --out <absolute file> [--actor name]
 *        npm run safety:reviewers -- --command list
 *        npm run safety:reviewers -- --command deactivate --id <id> [--actor name]
 */
import 'dotenv/config';
import { existsSync, unlinkSync, writeFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { initializeDb, getDbOps, getDbBackendType } from '../../../shared/common/database-factory.js';
import { parseFlags } from '../../../evaluation/safety/classifier/cli-args.js';
import { ReviewerStore, REVIEWER_ID_RE } from '../../../agents/core/safety/governance/reviewer-store.js';
import { createAuditLog } from '../../../agents/core/safety/governance/audit-log.js';

export const USAGE = `Usage: npm run safety:reviewers -- --command add --id <id> --out <absolute file> [--actor name]
       npm run safety:reviewers -- --command list
       npm run safety:reviewers -- --command deactivate --id <id> [--actor name]
  add         creates a reviewer identity; the token goes to --out (new file, mode 0600) and is never printed
  list        prints reviewer ids and status (no tokens, no hashes)
  deactivate  disables a reviewer's token
  --help, -h  print this and exit (no DB access)
Free; requires DB_BACKEND=postgres and migration 021.`;
const FLAGS = Object.freeze({ command: 'value', id: 'value', out: 'value', actor: 'value' });
const COMMANDS = ['add', 'list', 'deactivate'];

export async function runReviewersCli({
  argv = process.argv, initDb = initializeDb, backendType = getDbBackendType, getDb = getDbOps, log = console.log,
  writeTokenFile = (file, token) => writeFileSync(file, `${token}\n`, { mode: 0o600, flag: 'wx' }),
  removeFile = (file) => { try { unlinkSync(file); } catch { /* already gone */ } }, exists = existsSync
} = {}) {
  const parsed = parseFlags(argv.slice(2), FLAGS);
  if (parsed.help) { log(USAGE); return 0; }
  const { command, id, out } = parsed.values;
  const actor = parsed.values.actor || process.env.USER || 'controller';
  if (!COMMANDS.includes(command)) throw new Error(`--command must be one of ${COMMANDS.join(', ')}`);
  if (command !== 'list' && !(typeof id === 'string' && REVIEWER_ID_RE.test(id))) throw new Error('--id must match ^[a-z][a-z0-9._-]{1,31}$');
  if (command === 'add') {
    if (!out || !path.isAbsolute(out)) throw new Error('--out must be an absolute path to a new file');
    if (exists(out)) throw new Error(`${out} already exists; refusing to overwrite a token file`);
  }
  await initDb();
  if (backendType() !== 'postgres') throw new Error('safety:reviewers requires DB_BACKEND=postgres (the database factory is not on Postgres)');
  const audit = await createAuditLog({ getDb });
  const store = new ReviewerStore({ getDb, audit });
  if (command === 'list') {
    const rows = await store.list();
    if (!rows.length) log('no reviewers');
    for (const r of rows) log(`${r.reviewerId.padEnd(32)} ${r.active ? 'active' : 'inactive'}  created ${r.createdAt} by ${r.createdBy}${r.deactivatedAt ? `  deactivated ${r.deactivatedAt}` : ''}`);
    return 0;
  }
  if (command === 'deactivate') {
    await store.deactivate(id, { actor });
    await audit?.flush();
    log(`reviewer ${id} deactivated`);
    return 0;
  }
  // add: reserve the file first (wx), then insert; a failed insert removes the file so no orphan token survives.
  let token;
  const tokenFn = store.tokenFn;
  store.tokenFn = () => { token = tokenFn(); writeTokenFile(out, token); return token; };
  try {
    await store.add({ reviewerId: id, actor });
  } catch (err) {
    if (token) removeFile(out);
    throw err;
  }
  await audit?.flush();
  log(`reviewer ${id} added; token written to ${out} (mode 0600). Hand the file to the reviewer: the token is not shown again.`);
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runReviewersCli().then((code) => process.exit(code)).catch((err) => { console.error(`safety:reviewers: ${err.message}`); process.exit(1); });
}
```

`package.json` scripts: add `"safety:reviewers": "node backend/services/trust-safety/governance/reviewers-cli.js",` after `safety:bench:agentdojo:ingest`.

`backend/gateway/safety-cors.js`: `allowedHeaders: ['Content-Type', 'X-Safety-Admin-Token', 'X-Safety-Reviewer-Token']`.

- [ ] **Step 6: Run the tests to verify they pass**

Run: `npx vitest run backend/agents/core/safety/__tests__/reviewer-store.test.js backend/services/trust-safety/__tests__/reviewer-auth.test.js backend/gateway/__tests__/safety-cors.test.js`
Expected: PASS.

- [ ] **Step 7: Commit**

```bash
git add backend/agents/core/safety/governance/reviewer-store.js backend/services/trust-safety/api/reviewer-auth.js \
  backend/services/trust-safety/governance/reviewers-cli.js backend/gateway/safety-cors.js backend/gateway/__tests__/safety-cors.test.js \
  package.json backend/agents/core/safety/__tests__/reviewer-store.test.js backend/services/trust-safety/__tests__/reviewer-auth.test.js
git commit -m "feat(trust-safety): per-reviewer identities (hashed tokens, 0600 token files) for appeal decisions

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 5: Appeals core — target resolution, filing, second-reviewer decision, label, audit, hold application through the existing path; appeal labels kept out of auto-demotion

**Files:**
- Create: `backend/services/trust-safety/appeals/appeal-targets.js`, `backend/services/trust-safety/appeals/appeal-service.js`, `backend/agents/core/safety/governance/appeal-metrics.js`
- Modify: `backend/agents/core/safety/label-store.js` (export `APPEAL_LABEL_SOURCE`), `backend/agents/core/safety/auto-demotion.js` (one filter), `backend/agents/core/safety/__tests__/auto-demotion.test.js`
- Test: `backend/services/trust-safety/__tests__/appeal-service.test.js`, `backend/agents/core/safety/__tests__/appeal-metrics.test.js` (create)

**Interfaces:**
- Consumes:
  - `LabelStore` (`add`, `list`).
  - A verdict getter `(verdictId) -> verdict | null` (`rt.verdictStore.get`).
  - `notifyAudit` (Task 2); `normalizeReviewer` (Task 4); `rollingMetrics` (`label-metrics.js`); `redactPII`.
  - The event bus (`publish('safety:label:recorded', …)`), consumed by the existing `MessagingService.onLabel`.
- Produces:
  - `label-store.js`: `APPEAL_LABEL_SOURCE = 'appeal'`.
  - `appeal-targets.js`: `TARGET_TYPES = ['message', 'listing', 'seller_image']`; `resolveTarget(getDb, { targetType, targetId, sellerId }) -> { ok: true, target } | { ok: false, status, code }`, where `target = { targetType, targetId, sellerId, verdictId, policyId, checkpoint, enforcement }`.
  - `appeal-service.js`:
    - `class AppealError(code, status, message)`.
    - `class AppealService({ getDb, labelStore, getVerdict, audit, eventBus, clock, idFn, maxPerSellerPerDay })`:
      - `file({ sellerId, targetType, targetId, text }) -> appeal`.
      - `listForSeller(sellerId) -> sellerView[]`.
      - `list({ status, limit }) -> appeal[]`.
      - `get(appealId) -> appeal | null`.
      - `priorReviewers({ verdictId, targetId }) -> { reviewers: string[], caseId }`.
      - `decide(appealId, { reviewer, outcome, note, applyToHold }) -> appeal`.
    - `sellerView(appeal)`, `APPEAL_ID_RE`, `APPEALS_TABLE`.
  - Appeal record:
    ```
    { appealId, sellerId, targetType, targetId, targetKey, verdictId, policyId, checkpoint, enforcement,
      text (PII-redacted), priorReviewersAtFiling[], status: 'open'|'decided', filedAt,
      decision: null | { outcome, reviewerId, at, labelId, labelSkipped, note, applied, nextStep }, decidedAt }
    ```
  - `appeal-metrics.js`: `appealMetrics({ labels, appeals, policyId, nowMs, windowDays }) -> { policyId, filed, open, decided, upheld, overturned, overturnRate, precisionAppealAdjusted, precisionReviewOnly, samples, windowDays }`.

- [ ] **Step 1: Write the failing tests**

`backend/agents/core/safety/__tests__/appeal-metrics.test.js`:

```js
import { describe, it, expect } from 'vitest';
import { appealMetrics } from '../governance/appeal-metrics.js';
import { APPEAL_LABEL_SOURCE } from '../label-store.js';

const nowMs = Date.parse('2026-12-12T00:00:00Z');
const at = (h) => new Date(nowMs - h * 3600e3).toISOString();
describe('appealMetrics (plan e ruling 12)', () => {
  it('an overturned appeal supersedes the review label and lowers appeal-adjusted precision; review-only precision is unchanged', () => {
    const labels = [
      { policyId: 'P', verdictId: 'V1', predicted: true, label: 'violation', source: 'review_queue', createdAt: at(10) },
      { policyId: 'P', verdictId: 'V2', predicted: true, label: 'violation', source: 'review_queue', createdAt: at(10) },
      { policyId: 'P', verdictId: 'V1', predicted: true, label: 'benign', source: APPEAL_LABEL_SOURCE, createdAt: at(1) }
    ];
    const appeals = [
      { policyId: 'P', status: 'decided', decision: { outcome: 'overturned' } },
      { policyId: 'P', status: 'open', decision: null },
      { policyId: 'Q', status: 'decided', decision: { outcome: 'upheld' } }
    ];
    expect(appealMetrics({ labels, appeals, policyId: 'P', nowMs })).toEqual({
      policyId: 'P', filed: 2, open: 1, decided: 1, upheld: 0, overturned: 1, overturnRate: 1,
      precisionAppealAdjusted: 0.5, precisionReviewOnly: 1, samples: 2, windowDays: 30
    });
    expect(APPEAL_LABEL_SOURCE).toBe('appeal');
  });
});
```

Add to `backend/agents/core/safety/__tests__/auto-demotion.test.js`:
```js
import { APPEAL_LABEL_SOURCE } from '../label-store.js';

describe('AutoDemoter ignores appeal labels (plan e ruling 13, controller ruling E1)', () => {
  it('overturned appeals never trigger a demotion or reach production evidence', async () => {
    const appealFps = Array.from({ length: 10 }, (_, i) => ({ policyId: 'A', policyVersion: 1, predicted: true, label: 'benign', source: APPEAL_LABEL_SOURCE, verdictId: `AV${i}`, createdAt: new Date(now - 1800000).toISOString() }));
    const { demoter, registry } = setup([{ policyId: 'A', mode: 'block', promotionGates: { minPrecision: 0.9 } }], [...labels('A', 21, 0), ...appealFps]);
    const out = await demoter.run();
    expect(registry.setMode).not.toHaveBeenCalled();
    expect(out.demoted).toEqual([]);
    expect(registry.recordProductionEvidence).toHaveBeenCalledWith('A', expect.objectContaining({ samples: 21, precision: 1 }));
  });
});
```

`backend/services/trust-safety/__tests__/appeal-service.test.js`:

```js
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { AppealService, AppealError, sellerView } from '../appeals/appeal-service.js';
import { resolveTarget } from '../appeals/appeal-targets.js';
import { LabelStore, APPEAL_LABEL_SOURCE } from '../../../agents/core/safety/label-store.js';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';

const SELLER = 'SLR-GOV-1';
const VERDICT = { verdictId: 'SV-1', checkpoint: 'message', triggeredPolicyId: 'TS-MSG-OFFPLATFORM-PAY', policyResults: [{ policyId: 'TS-MSG-OFFPLATFORM-PAY', version: 3, wouldBe: 'block' }] };
const put = (db, table, id, data) => db.tables.has(table) ? db.tables.get(table).set(id, { data }) : db.tables.set(table, new Map([[id, { data }]]));

function setup({ clockMs = Date.parse('2026-12-12T10:00:00Z') } = {}) {
  const db = fakeQueryDb();
  put(db, 'conversations', 'CONV-1', { conversationId: 'CONV-1', sellerId: SELLER, buyerId: 'BUY-1' });
  put(db, 'messages', 'MSG-1', { messageId: 'MSG-1', conversationId: 'CONV-1', senderId: SELLER, senderRole: 'seller', deliveryState: 'held', holdReason: 'review', verdictId: 'SV-1' });
  put(db, 'messages', 'MSG-2', { messageId: 'MSG-2', conversationId: 'CONV-1', senderId: 'BUY-1', senderRole: 'buyer', deliveryState: 'blocked', verdictId: 'SV-2' });
  put(db, 'messages', 'MSG-3', { messageId: 'MSG-3', conversationId: 'CONV-1', senderId: SELLER, senderRole: 'seller', deliveryState: 'delivered', verdictId: 'SV-3' });
  put(db, 'listings', 'LST-1', { listingId: 'LST-1', sellerId: SELLER, status: 'SUSPENDED', safety: { blocked: true, verdictId: 'SV-L', policyId: 'TS-LST-SCAM-PATTERN' } });
  put(db, 'seller_images', 'IMG-1', { imageId: 'IMG-1', sellerId: SELLER, hidden: true, safety: { blocked: true, verdictId: 'SV-I', policyId: 'TS-IMG-SYNTHETIC' } });
  put(db, 'cases', 'CASE-1', { caseId: 'CASE-1', type: 'trust_safety', entityId: 'MSG-1', verdictId: 'SV-1', resolution: { reviewer: ' Alice ', label: 'violation' } });
  const labelStore = new LabelStore({ getDb: () => db, now: () => new Date(clockMs).toISOString() });
  const audit = { record: vi.fn(async () => null) };
  const eventBus = { publish: vi.fn() };
  const verdicts = { 'SV-1': VERDICT, 'SV-L': { verdictId: 'SV-L', checkpoint: 'listing', triggeredPolicyId: 'TS-LST-SCAM-PATTERN', policyResults: [{ policyId: 'TS-LST-SCAM-PATTERN', version: 1, wouldBe: 'block' }] } };
  let n = 0;
  const svc = new AppealService({ getDb: () => db, labelStore, getVerdict: async (id) => verdicts[id] ?? null, audit, eventBus, clock: () => clockMs, idFn: () => `APL-${String(++n).padStart(12, '0')}` });
  return { db, svc, labelStore, audit, eventBus };
}

const TEXT = 'This was a normal question about shipping, please review it again.';

describe('appeal targets (plan e ruling 9)', () => {
  it('resolves seller-owned enforced targets and refuses everything else', async () => {
    const { db } = setup();
    const g = () => db;
    expect(await resolveTarget(g, { targetType: 'message', targetId: 'MSG-1', sellerId: SELLER })).toMatchObject({ ok: true, target: { verdictId: 'SV-1', checkpoint: 'message', enforcement: 'held' } });
    expect(await resolveTarget(g, { targetType: 'message', targetId: 'MSG-2', sellerId: SELLER })).toMatchObject({ ok: false, status: 403, code: 'not_your_content' });
    expect(await resolveTarget(g, { targetType: 'message', targetId: 'MSG-3', sellerId: SELLER })).toMatchObject({ ok: false, status: 409, code: 'not_enforced' });
    expect(await resolveTarget(g, { targetType: 'listing', targetId: 'LST-1', sellerId: SELLER })).toMatchObject({ ok: true, target: { policyId: 'TS-LST-SCAM-PATTERN', enforcement: 'listing_suspended' } });
    expect(await resolveTarget(g, { targetType: 'listing', targetId: 'LST-1', sellerId: 'SLR-OTHER' })).toMatchObject({ ok: false, status: 403 });
    expect(await resolveTarget(g, { targetType: 'seller_image', targetId: 'IMG-1', sellerId: SELLER })).toMatchObject({ ok: true, target: { enforcement: 'image_hidden' } });
    expect(await resolveTarget(g, { targetType: 'review', targetId: 'X', sellerId: SELLER })).toMatchObject({ ok: false, status: 400, code: 'unsupported_target' });
    expect(await resolveTarget(g, { targetType: 'listing', targetId: 'NOPE', sellerId: SELLER })).toMatchObject({ ok: false, status: 404 });
  });
});

describe('filing (ruling 10)', () => {
  it('stores a PII-redacted appeal with policy and prior reviewers; the seller view has no text', async () => {
    const { svc, db } = setup();
    const a = await svc.file({ sellerId: SELLER, targetType: 'message', targetId: 'MSG-1', text: `${TEXT} Call me at seller@example.com` });
    expect(a).toMatchObject({ appealId: 'APL-000000000001', status: 'open', policyId: 'TS-MSG-OFFPLATFORM-PAY', verdictId: 'SV-1', targetKey: 'message:MSG-1', priorReviewersAtFiling: ['alice'], decision: null });
    expect(a.text).not.toContain('seller@example.com');
    expect(db.tables.get('safety_appeals').get(a.appealId).data.text).toBe(a.text);
    expect(sellerView(a)).toEqual({ appealId: a.appealId, targetType: 'message', targetId: 'MSG-1', status: 'open', filedAt: a.filedAt, decidedAt: null, outcome: null });
  });

  it('validates input, allows one appeal per target ever, and at most N per seller per day', async () => {
    const { svc } = setup();
    await expect(svc.file({ sellerId: SELLER, targetType: 'message', targetId: 'MSG-1', text: 'short' })).rejects.toMatchObject({ code: 'invalid_text', status: 400 });
    await expect(svc.file({ sellerId: SELLER, targetType: 'message', targetId: 'MSG-1', text: 'x'.repeat(2001) })).rejects.toMatchObject({ code: 'invalid_text' });
    await expect(svc.file({ sellerId: 'bad id!', targetType: 'message', targetId: 'MSG-1', text: TEXT })).rejects.toMatchObject({ code: 'invalid_request' });
    await svc.file({ sellerId: SELLER, targetType: 'message', targetId: 'MSG-1', text: TEXT });
    await expect(svc.file({ sellerId: SELLER, targetType: 'message', targetId: 'MSG-1', text: TEXT })).rejects.toMatchObject({ code: 'already_appealed', status: 409 });
    const limited = new AppealService({ getDb: svc.getDb, labelStore: svc.labelStore, getVerdict: svc.getVerdict, clock: svc.clock, maxPerSellerPerDay: 1 });
    await expect(limited.file({ sellerId: SELLER, targetType: 'listing', targetId: 'LST-1', text: TEXT })).rejects.toMatchObject({ code: 'appeal_limit', status: 429 });
  });
});

describe('decision (rulings 11-14)', () => {
  let ctx; let appeal;
  const alice = { reviewerId: 'alice', active: true };
  const bob = { reviewerId: 'bob', active: true };
  beforeEach(async () => {
    ctx = setup();
    await ctx.labelStore.add({ verdictId: 'SV-1', caseId: 'CASE-1', policyId: 'TS-MSG-OFFPLATFORM-PAY', label: 'violation', predicted: true, reviewer: 'carol', source: 'review_queue' });
    appeal = await ctx.svc.file({ sellerId: SELLER, targetType: 'message', targetId: 'MSG-1', text: TEXT });
  });

  it('refuses every earlier reviewer (case resolution AND review labels), server-side, case-insensitively', async () => {
    await expect(ctx.svc.decide(appeal.appealId, { reviewer: alice, outcome: 'overturned' })).rejects.toMatchObject({ code: 'second_reviewer_required', status: 403 });
    await expect(ctx.svc.decide(appeal.appealId, { reviewer: { reviewerId: 'carol', active: true }, outcome: 'overturned' })).rejects.toMatchObject({ code: 'second_reviewer_required' });
    await expect(ctx.svc.decide(appeal.appealId, { reviewer: { reviewerId: 'dave', active: false }, outcome: 'upheld' })).rejects.toMatchObject({ status: 403 });
    await expect(ctx.svc.decide(appeal.appealId, { reviewer: bob, outcome: 'maybe' })).rejects.toMatchObject({ code: 'invalid_outcome', status: 400 });
    expect(ctx.audit.record).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'appeal.decided' }));
  });

  it('overturned -> benign appeal label (original label kept), decision recorded, audited, nothing applied without applyToHold', async () => {
    const decided = await ctx.svc.decide(appeal.appealId, { reviewer: bob, outcome: 'overturned', note: 'context: shipping question; mail me at r@example.com' });
    const labels = await ctx.labelStore.list({ verdictId: 'SV-1' });
    expect(labels.map(l => [l.label, l.source, l.reviewer])).toEqual(expect.arrayContaining([['violation', 'review_queue', 'carol'], ['benign', APPEAL_LABEL_SOURCE, 'bob']]));
    expect(labels.find(l => l.source === APPEAL_LABEL_SOURCE)).toMatchObject({ policyId: 'TS-MSG-OFFPLATFORM-PAY', policyVersion: 3, predicted: true, caseId: 'CASE-1' });
    expect(decided).toMatchObject({ status: 'decided', decision: { outcome: 'overturned', reviewerId: 'bob', labelSkipped: null, applied: { kind: 'none', reason: 'not_requested' } } });
    expect(decided.decision.note).not.toContain('r@example.com');
    expect(ctx.eventBus.publish).not.toHaveBeenCalled();
    expect(ctx.audit.record).toHaveBeenCalledWith(expect.objectContaining({ type: 'appeal.decided', actor: 'bob', subject: { kind: 'appeal', id: appeal.appealId }, summary: expect.objectContaining({ outcome: 'overturned', targetType: 'message', labelled: true, appliedToHold: false }) }));
    await expect(ctx.svc.decide(appeal.appealId, { reviewer: { reviewerId: 'erin', active: true }, outcome: 'upheld' })).rejects.toMatchObject({ code: 'already_decided', status: 409 });
  });

  it('applyToHold on a held message publishes the existing label event (ids only); never for listings', async () => {
    const decided = await ctx.svc.decide(appeal.appealId, { reviewer: bob, outcome: 'overturned', applyToHold: true });
    expect(ctx.eventBus.publish).toHaveBeenCalledWith('safety:label:recorded', { labelId: decided.decision.labelId, caseId: 'CASE-1', verdictId: 'SV-1', policyId: 'TS-MSG-OFFPLATFORM-PAY', label: 'benign', entityType: 'message', entityId: 'MSG-1' });
    expect(decided.decision.applied).toEqual({ kind: 'message_hold', via: 'safety:label:recorded' });
    const listingAppeal = await ctx.svc.file({ sellerId: SELLER, targetType: 'listing', targetId: 'LST-1', text: TEXT });
    const l = await ctx.svc.decide(listingAppeal.appealId, { reviewer: bob, outcome: 'overturned', applyToHold: true });
    expect(l.decision.applied).toEqual({ kind: 'none', reason: 'no_existing_automatic_path' });
    expect(l.decision.nextStep).toEqual({ kind: 'human_route', route: 'PATCH /api/listing/listings/:listingId/status' });
    expect(ctx.eventBus.publish).toHaveBeenCalledTimes(1);
  });

  it('no policy -> decision recorded without a label', async () => {
    ctx.db.tables.get('messages').get('MSG-3').data.deliveryState = 'held';
    const a = await ctx.svc.file({ sellerId: SELLER, targetType: 'message', targetId: 'MSG-3', text: TEXT });
    const d = await ctx.svc.decide(a.appealId, { reviewer: bob, outcome: 'upheld' });
    expect(d.decision).toMatchObject({ labelId: null, labelSkipped: 'no_policy' });
  });

  it('concurrent decisions in one process: exactly one wins', async () => {
    const results = await Promise.allSettled([ctx.svc.decide(appeal.appealId, { reviewer: bob, outcome: 'upheld' }), ctx.svc.decide(appeal.appealId, { reviewer: { reviewerId: 'erin', active: true }, outcome: 'overturned' })]);
    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.find(r => r.status === 'rejected').reason).toBeInstanceOf(AppealError);
    expect((await ctx.labelStore.list({ verdictId: 'SV-1' })).filter(l => l.source === APPEAL_LABEL_SOURCE)).toHaveLength(1);
  });
});
```

- [ ] **Step 2: Run them to verify they fail**

Run: `npx vitest run backend/services/trust-safety/__tests__/appeal-service.test.js backend/agents/core/safety/__tests__/appeal-metrics.test.js backend/agents/core/safety/__tests__/auto-demotion.test.js`
Expected: FAIL (missing modules / `APPEAL_LABEL_SOURCE` undefined; the auto-demotion case demotes).

- [ ] **Step 3: Label source and the auto-demotion filter**

`backend/agents/core/safety/label-store.js`, after `LABELS`:
```js
/** Labels written by appeal decisions (plan e). Counted in human-facing metrics, never by AutoDemoter (ruling 13). */
export const APPEAL_LABEL_SOURCE = 'appeal';
```

`backend/agents/core/safety/auto-demotion.js`:
- Add `import { APPEAL_LABEL_SOURCE } from './label-store.js';`.
- In `_run`, replace the `const labels = await this.labelStore.list(...)` line with:
```js
    // Appeal outcomes are inputs to human policy review only (plan e ruling 13, controller ruling E1): never auto-demote on them.
    const labels = (await this.labelStore.list({ sinceIso: new Date(nowMs - this.windowDays * 86_400_000).toISOString(), limit: 20000 }))
      .filter(l => l.source !== APPEAL_LABEL_SOURCE);
```

- [ ] **Step 4: Appeal metrics** — `backend/agents/core/safety/governance/appeal-metrics.js`:

```js
// backend/agents/core/safety/governance/appeal-metrics.js
/** Per-policy appeal outcomes and precision with and without appeal labels (plan e ruling 12). Shared by
 *  GET /governance/appeals/metrics and the policy cards, so the numbers are computed in one place (E6). */
import { rollingMetrics } from '../label-metrics.js';
import { APPEAL_LABEL_SOURCE } from '../label-store.js';

const round = (n) => Math.round(n * 10000) / 10000;

export function appealMetrics({ labels = [], appeals = [], policyId, nowMs = Date.now(), windowDays = 30 }) {
  const own = appeals.filter(a => a?.policyId === policyId);
  const decided = own.filter(a => a.status === 'decided');
  const overturned = decided.filter(a => a.decision?.outcome === 'overturned').length;
  const upheld = decided.filter(a => a.decision?.outcome === 'upheld').length;
  const adjusted = rollingMetrics(labels, { policyId, nowMs, windowDays });
  const reviewOnly = rollingMetrics(labels.filter(l => l.source !== APPEAL_LABEL_SOURCE), { policyId, nowMs, windowDays });
  return {
    policyId, filed: own.length, open: own.length - decided.length, decided: decided.length, upheld, overturned,
    overturnRate: decided.length ? round(overturned / decided.length) : null,
    precisionAppealAdjusted: adjusted.precision, precisionReviewOnly: reviewOnly.precision, samples: adjusted.samples, windowDays
  };
}
```

- [ ] **Step 5: Target resolution** — `backend/services/trust-safety/appeals/appeal-targets.js`:

```js
// backend/services/trust-safety/appeals/appeal-targets.js
/**
 * What a seller can appeal (plan e ruling 9): their own messages that were held or blocked, and their listings and
 * seller images (photos and documents) that carry a scanner block marker (scan-outcomes.js). Reviews (buyer-authored)
 * and agent decisions (no seller on the verdict) are not appealable here.
 */
export const TARGET_TYPES = Object.freeze(['message', 'listing', 'seller_image']);
const data = (row) => (row ? (typeof row.data === 'string' ? JSON.parse(row.data) : row.data) : null);
const no = (status, code) => ({ ok: false, status, code });
const yes = (target) => ({ ok: true, target });

export async function resolveTarget(getDb, { targetType, targetId, sellerId }) {
  if (!TARGET_TYPES.includes(targetType)) return no(400, 'unsupported_target');
  if (targetType === 'message') {
    const m = data(await getDb().getById('messages', 'message_id', targetId));
    if (!m) return no(404, 'target_not_found');
    const conv = data(await getDb().getById('conversations', 'conversation_id', m.conversationId));
    if (m.senderRole !== 'seller' || m.senderId !== sellerId || conv?.sellerId !== sellerId) return no(403, 'not_your_content');
    if (!['held', 'blocked'].includes(m.deliveryState)) return no(409, 'not_enforced');
    return yes({ targetType, targetId, sellerId, verdictId: m.verdictId ?? null, policyId: null, checkpoint: 'message', enforcement: m.deliveryState });
  }
  const [table, idField, enforcement] = targetType === 'listing' ? ['listings', 'listing_id', 'listing_suspended'] : ['seller_images', 'image_id', 'image_hidden'];
  const row = data(await getDb().getById(table, idField, targetId));
  if (!row) return no(404, 'target_not_found');
  if (row.sellerId !== sellerId) return no(403, 'not_your_content');
  if (row.safety?.blocked !== true) return no(409, 'not_enforced');
  return yes({ targetType, targetId, sellerId, verdictId: row.safety.verdictId ?? null, policyId: row.safety.policyId ?? null, checkpoint: targetType === 'listing' ? 'listing' : null, enforcement });
}
```

- [ ] **Step 6: The service** — `backend/services/trust-safety/appeals/appeal-service.js`:

```js
// backend/services/trust-safety/appeals/appeal-service.js
/**
 * Seller appeals (spec §8; plan e rulings 9-14). Filing: the seller must own the enforced target; one appeal per target,
 * ever; at most maxPerSellerPerDay per seller; text 10-2000 chars stored PII-redacted. Decision: the reviewer (from the
 * per-reviewer token) must be active and NOT among the target's earlier reviewers, recomputed now; the outcome becomes a
 * label (source 'appeal'; the original label is kept). Applying the outcome to a live hold happens only for a held message,
 * only on request, through the existing safety:label:recorded path (MessagingService.onLabel). Nothing here changes a
 * policy or containment mode, and AutoDemoter ignores appeal labels.
 */
import { randomBytes } from 'crypto';
import { redactPII } from '../../../agents/core/safety/layers/rules-layer.js';
import { notifyAudit } from '../../../agents/core/safety/governance/notify.js';
import { normalizeReviewer } from '../../../agents/core/safety/governance/reviewer-store.js';
import { APPEAL_LABEL_SOURCE } from '../../../agents/core/safety/label-store.js';
import { resolveTarget, TARGET_TYPES } from './appeal-targets.js';

export const APPEALS_TABLE = 'safety_appeals';
const PK = 'appeal_id';
export const APPEAL_ID_RE = /^APL-[0-9A-Za-z]{12}$/;
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const OUTCOMES = { overturned: 'benign', upheld: 'violation' };
const data = (row) => (row ? (typeof row.data === 'string' ? JSON.parse(row.data) : row.data) : null);
const clean = (text, max) => redactPII(String(text).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ''), { contact: true }).trim().slice(0, max);
const envInt = (name, dflt) => { const n = Number(process.env[name]); return Number.isInteger(n) && n > 0 ? n : dflt; };

export class AppealError extends Error {
  constructor(code, status, message = code) { super(message); this.name = 'AppealError'; this.code = code; this.status = status; }
}

export const sellerView = (a) => ({ appealId: a.appealId, targetType: a.targetType, targetId: a.targetId, status: a.status, filedAt: a.filedAt, decidedAt: a.decidedAt ?? null, outcome: a.decision?.outcome ?? null });

export class AppealService {
  constructor({ getDb, labelStore, getVerdict, audit = null, eventBus = null, clock = () => Date.now(),
    idFn = () => `APL-${randomBytes(6).toString('hex').toUpperCase()}`, maxPerSellerPerDay = envInt('SAFETY_APPEALS_PER_SELLER_PER_DAY', 5) }) {
    Object.assign(this, { getDb, labelStore, getVerdict, audit, eventBus, clock, idFn, maxPerSellerPerDay });
    this._locks = new Map();
  }

  _now() { return new Date(this.clock()).toISOString(); }

  async file({ sellerId, targetType, targetId, text }) {
    if (!ID_RE.test(String(sellerId ?? '')) || !ID_RE.test(String(targetId ?? '')) || !TARGET_TYPES.includes(targetType)) {
      throw new AppealError('invalid_request', 400, `sellerId and targetId must be ids; targetType one of ${TARGET_TYPES.join(', ')}`);
    }
    const raw = typeof text === 'string' ? text.trim() : '';
    if (raw.length < 10 || raw.length > 2000) throw new AppealError('invalid_text', 400, 'text must be 10-2000 characters');
    const resolved = await resolveTarget(this.getDb, { targetType, targetId, sellerId });
    if (!resolved.ok) throw new AppealError(resolved.code, resolved.status);
    const targetKey = `${targetType}:${targetId}`;
    const existing = (await this.getDb().query(APPEALS_TABLE, "data->>'targetKey' = ?", [targetKey], 5)).map(data).filter(a => a?.targetKey === targetKey);
    if (existing.length) throw new AppealError('already_appealed', 409, 'this content has already been appealed');
    const since = new Date(this.clock() - 86_400_000).toISOString();
    const recent = (await this.getDb().query(APPEALS_TABLE, "data->>'sellerId' = ?", [sellerId], 200)).map(data).filter(a => a?.sellerId === sellerId && String(a.filedAt) >= since);
    if (recent.length >= this.maxPerSellerPerDay) throw new AppealError('appeal_limit', 429, `at most ${this.maxPerSellerPerDay} appeals per seller per day`);
    const verdict = resolved.target.verdictId ? await this.getVerdict(resolved.target.verdictId) : null;
    const prior = await this.priorReviewers({ verdictId: resolved.target.verdictId, targetId });
    const appeal = {
      appealId: this.idFn(), ...resolved.target, targetKey,
      policyId: resolved.target.policyId ?? verdict?.triggeredPolicyId ?? null,
      checkpoint: verdict?.checkpoint ?? resolved.target.checkpoint ?? null,
      text: clean(raw, 2000), priorReviewersAtFiling: prior.reviewers, caseId: prior.caseId,
      status: 'open', filedAt: this._now(), decision: null, decidedAt: null
    };
    await this.getDb().insert(APPEALS_TABLE, PK, appeal.appealId, appeal);
    return appeal;
  }

  async listForSeller(sellerId) {
    if (!ID_RE.test(String(sellerId ?? ''))) throw new AppealError('invalid_request', 400, 'sellerId is required');
    const rows = await this.getDb().query(APPEALS_TABLE, "data->>'sellerId' = ?", [sellerId], 200);
    return rows.map(data).filter(a => a?.sellerId === sellerId).sort((a, b) => String(b.filedAt).localeCompare(String(a.filedAt))).map(sellerView);
  }

  async list({ status = null, limit = 200 } = {}) {
    const rows = status
      ? await this.getDb().query(APPEALS_TABLE, "data->>'status' = ?", [status], 2000)
      : await this.getDb().getAll(APPEALS_TABLE, 2000, 0);
    return rows.map(data).filter(a => a && (!status || a.status === status))
      .sort((a, b) => String(b.filedAt).localeCompare(String(a.filedAt))).slice(0, Math.max(1, Math.min(limit, 500)));
  }

  async get(appealId) {
    if (!APPEAL_ID_RE.test(String(appealId))) return null;
    return data(await this.getDb().getById(APPEALS_TABLE, PK, appealId));
  }

  /** Every human who already reviewed this content: non-appeal label reviewers (verdict and case) + case resolution/lastReview. */
  async priorReviewers({ verdictId, targetId }) {
    const set = new Set();
    const labels = verdictId ? await this.labelStore.list({ verdictId, limit: 500 }) : [];
    const cases = (await this.getDb().query('cases', "data->>'entityId' = ?", [targetId], 20)).map(data).filter(c => c?.type === 'trust_safety' && c.entityId === targetId);
    for (const c of cases) {
      labels.push(...await this.labelStore.list({ caseId: c.caseId, limit: 500 }));
      for (const r of [c.resolution?.reviewer, c.lastReview?.reviewer]) if (r) set.add(normalizeReviewer(r));
    }
    for (const l of labels) if (l.source !== APPEAL_LABEL_SOURCE && l.reviewer) set.add(normalizeReviewer(l.reviewer));
    return { reviewers: [...set].sort(), caseId: cases[0]?.caseId ?? null };
  }

  /** Per-appeal promise lock: one decision per appeal in this process (single gateway; documented limit). */
  _lock(key, fn) {
    const prev = this._locks.get(key) || Promise.resolve();
    const run = prev.then(fn);
    const tail = run.catch(() => {});
    this._locks.set(key, tail);
    tail.then(() => { if (this._locks.get(key) === tail) this._locks.delete(key); });
    return run;
  }

  decide(appealId, { reviewer, outcome, note = '', applyToHold = false }) {
    return this._lock(appealId, () => this._decide(appealId, { reviewer, outcome, note, applyToHold }));
  }

  async _decide(appealId, { reviewer, outcome, note, applyToHold }) {
    if (!Object.hasOwn(OUTCOMES, outcome)) throw new AppealError('invalid_outcome', 400, 'outcome must be overturned or upheld');
    if (!reviewer?.reviewerId || reviewer.active !== true) throw new AppealError('reviewer_inactive', 403, 'an active reviewer identity is required');
    const appeal = await this.get(appealId);
    if (!appeal) throw new AppealError('appeal_not_found', 404);
    if (appeal.status !== 'open') throw new AppealError('already_decided', 409, 'this appeal has already been decided');
    const prior = await this.priorReviewers({ verdictId: appeal.verdictId, targetId: appeal.targetId });
    if (prior.reviewers.includes(normalizeReviewer(reviewer.reviewerId))) {
      throw new AppealError('second_reviewer_required', 403, 'a reviewer who already reviewed this content cannot decide its appeal');
    }
    const verdict = appeal.verdictId ? await this.getVerdict(appeal.verdictId) : null;
    const pr = verdict?.policyResults?.find(r => r.policyId === appeal.policyId) ?? null;
    let label = null;
    if (appeal.policyId) {
      label = await this.labelStore.add({
        verdictId: appeal.verdictId ?? null, caseId: prior.caseId ?? appeal.caseId ?? null, policyId: appeal.policyId, policyVersion: pr?.version ?? null,
        label: OUTCOMES[outcome], predicted: pr ? pr.wouldBe !== 'allow' : true, checkpoint: appeal.checkpoint ?? null,
        reviewer: reviewer.reviewerId, source: APPEAL_LABEL_SOURCE, note: `appeal ${appealId}`
      });
    }
    let applied = { kind: 'none', reason: applyToHold ? 'no_existing_automatic_path' : 'not_requested' };
    let nextStep = null;
    if (appeal.targetType === 'message' && applyToHold) {
      const msg = data(await this.getDb().getById('messages', 'message_id', appeal.targetId));
      if (!label) applied = { kind: 'none', reason: 'no_label' };
      else if (msg?.deliveryState !== 'held') applied = { kind: 'none', reason: 'not_held' };
      else {
        // Same payload shape as POST /review/cases/:caseId/label: ids only (the event bus is broadcast to WS clients).
        this.eventBus?.publish('safety:label:recorded', { labelId: label.labelId, caseId: label.caseId, verdictId: label.verdictId, policyId: label.policyId, label: label.label, entityType: 'message', entityId: appeal.targetId });
        applied = { kind: 'message_hold', via: 'safety:label:recorded' };
      }
    }
    if (appeal.targetType === 'listing' && outcome === 'overturned') nextStep = { kind: 'human_route', route: 'PATCH /api/listing/listings/:listingId/status' };
    if (appeal.targetType === 'seller_image' && outcome === 'overturned') nextStep = { kind: 'none', reason: 'no existing restore path for seller images; outcome recorded' };
    const at = this._now();
    const decided = {
      ...appeal, status: 'decided', decidedAt: at,
      decision: { outcome, reviewerId: reviewer.reviewerId, at, labelId: label?.labelId ?? null, labelSkipped: label ? null : 'no_policy', note: clean(note || '', 1000), applied, nextStep }
    };
    await this.getDb().insert(APPEALS_TABLE, PK, appealId, decided);
    notifyAudit(this.audit, {
      type: 'appeal.decided', actor: reviewer.reviewerId, subject: { kind: 'appeal', id: appealId },
      summary: { outcome, targetType: appeal.targetType, policyId: appeal.policyId, labelled: Boolean(label), appliedToHold: applied.kind === 'message_hold' },
      refs: [appealId, label?.labelId, appeal.verdictId].filter(Boolean)
    });
    return decided;
  }
}
```

- [ ] **Step 7: Run the tests to verify they pass**

Run: `npx vitest run backend/services/trust-safety/__tests__/appeal-service.test.js backend/agents/core/safety/__tests__/appeal-metrics.test.js backend/agents/core/safety/__tests__/auto-demotion.test.js backend/agents/core/safety/__tests__/label-store.test.js`
Expected: PASS.

- [ ] **Step 8: Commit**

```bash
git add backend/services/trust-safety/appeals/appeal-targets.js backend/services/trust-safety/appeals/appeal-service.js \
  backend/agents/core/safety/governance/appeal-metrics.js backend/agents/core/safety/label-store.js backend/agents/core/safety/auto-demotion.js \
  backend/agents/core/safety/__tests__/auto-demotion.test.js backend/agents/core/safety/__tests__/appeal-metrics.test.js \
  backend/services/trust-safety/__tests__/appeal-service.test.js
git commit -m "feat(trust-safety): seller appeals with server-side second-reviewer rule; outcomes as labels, never auto-demoting

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 6: Appeals API — seller router (file, status), admin queue and decision (reviewer token), appeal metrics, reviewers list; gateway mount

**Files:**
- Create: `backend/services/trust-safety/appeals/seller-api.js`, `backend/services/trust-safety/governance/services.js`
- Modify: `backend/services/trust-safety/api/index.js`, `backend/gateway/server.js`
- Test: `backend/services/trust-safety/__tests__/api-appeals.test.js` (create)

**Interfaces:**
- Consumes: `AppealService`, `AppealError`, `sellerView`, `APPEAL_ID_RE` (Task 5); `ReviewerStore` (Task 4); `requireReviewer` (Task 4); `appealMetrics` (Task 5); `SenderRateLimiter` (`messaging/sender-rate-limiter.js`); `slimVerdict` (`verdict-store.js`).
- Produces:
  - `services.js`: `governanceFor(rt) -> { reviewers: ReviewerStore, appeals: AppealService } | null`, memoised per runtime object. Task 8 adds `fairnessStore`.
  - `seller-api.js`: `createSellerAppealsRouter({ getService, ipLimiter }) -> express.Router`, mounted at `/api/trust-safety/seller-appeals`:
    - `POST /` with `{ sellerId, targetType, targetId, text }` → 201 `sellerView`.
    - `GET /?sellerId=` → `sellerView[]`.
  - Admin and open routes on the main router:
    - `GET /governance/appeals?status=` (admin read).
    - `GET /governance/appeals/metrics?windowDays=` (open; aggregates).
    - `GET /governance/appeals/:appealId` (admin read; appeal + slim verdict).
    - `POST /governance/appeals/:appealId/decision` (admin token + reviewer token; body `{ outcome, note, applyToHold }`).
    - `GET /governance/reviewers` (admin read).

- [ ] **Step 1: Write the failing test** — `backend/services/trust-safety/__tests__/api-appeals.test.js`:

```js
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import express from 'express';
import router from '../api/index.js';
import { createSellerAppealsRouter } from '../appeals/seller-api.js';
import { governanceFor } from '../governance/services.js';
import { setSafetyRuntime } from '../../../agents/core/safety/index.js';
import { LabelStore } from '../../../agents/core/safety/label-store.js';
import { SenderRateLimiter } from '../messaging/sender-rate-limiter.js';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';

const TOKEN = 'unit-admin-token';
const SELLER = 'SLR-GOV-API';
let server; let base; let rt; let db; let reviewerToken; let limiter;

function runtime() {
  db = fakeQueryDb({ unique: { safety_reviewers: ['tokenSha256'] } });
  const put = (t, id, d) => { if (!db.tables.has(t)) db.tables.set(t, new Map()); db.tables.get(t).set(id, { data: d }); };
  put('conversations', 'CONV-A', { conversationId: 'CONV-A', sellerId: SELLER, buyerId: 'BUY-A' });
  put('messages', 'MSG-A', { messageId: 'MSG-A', conversationId: 'CONV-A', senderId: SELLER, senderRole: 'seller', deliveryState: 'blocked', verdictId: 'SV-A' });
  const verdict = { verdictId: 'SV-A', checkpoint: 'message', action: 'block', wouldBeAction: 'block', triggeredPolicyId: 'TS-MSG-PHISHING-LINK', degraded: [], policyResults: [{ policyId: 'TS-MSG-PHISHING-LINK', version: 1, wouldBe: 'block' }], contentPreview: 'private body' };
  return {
    registry: { list: () => [{ policyId: 'TS-MSG-PHISHING-LINK', mode: 'shadow' }], get: () => null },
    controls: { snapshot: () => ({}) }, cascade: { installedLayerNames: () => [] }, layerStatus: [],
    getDb: () => db, labelStore: new LabelStore({ getDb: () => db }), verdictStore: { get: async (id) => (id === 'SV-A' ? verdict : null) },
    audit: null, eventBus: { publish: () => {} }
  };
}

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  limiter = new SenderRateLimiter({ perMinute: 100 });
  app.use('/api/trust-safety/seller-appeals', createSellerAppealsRouter({ getService: () => governanceFor(rt)?.appeals ?? null, ipLimiter: { tryAcquire: (k) => limiter.tryAcquire(k) } }));
  app.use('/api/trust-safety', router);
  await new Promise(r => { server = app.listen(0, '127.0.0.1', r); });
  base = `http://127.0.0.1:${server.address().port}/api/trust-safety`;
  process.env.SAFETY_ADMIN_TOKEN = TOKEN;
});
afterAll(() => { server.close(); setSafetyRuntime(null); delete process.env.SAFETY_ADMIN_TOKEN; });
beforeEach(async () => {
  rt = runtime();
  setSafetyRuntime(rt);
  reviewerToken = (await governanceFor(rt).reviewers.add({ reviewerId: 'bob', actor: 'test' })).token;
});

const req = async (method, path, { body, admin = false, reviewer = null } = {}) => {
  const headers = { 'Content-Type': 'application/json' };
  if (admin) headers['X-Safety-Admin-Token'] = TOKEN;
  if (reviewer) headers['X-Safety-Reviewer-Token'] = reviewer;
  const r = await fetch(`${base}${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, body: await r.json() };
};
const TEXT = 'My message only asked about tracking; please look again.';

describe('appeals API (plan e Task 6)', () => {
  it('a seller files without the admin token and sees status fields only; errors map to codes', async () => {
    const r = await req('POST', '/seller-appeals', { body: { sellerId: SELLER, targetType: 'message', targetId: 'MSG-A', text: TEXT } });
    expect(r.status).toBe(201);
    expect(Object.keys(r.body.data).sort()).toEqual(['appealId', 'decidedAt', 'filedAt', 'outcome', 'status', 'targetId', 'targetType']);
    expect((await req('POST', '/seller-appeals', { body: { sellerId: SELLER, targetType: 'message', targetId: 'MSG-A', text: TEXT } })).body).toMatchObject({ success: false, error: 'already_appealed' });
    expect((await req('POST', '/seller-appeals', { body: { sellerId: 'SLR-OTHER', targetType: 'message', targetId: 'MSG-A', text: TEXT } })).status).toBe(403);
    const mine = await req('GET', `/seller-appeals?sellerId=${SELLER}`);
    expect(mine.body.data).toHaveLength(1);
    expect(JSON.stringify(mine.body)).not.toContain('tracking');
  });

  it('the per-IP limiter answers 429', async () => {
    const saved = limiter;
    limiter = { tryAcquire: () => false };
    try { expect((await req('POST', '/seller-appeals', { body: {} })).status).toBe(429); } finally { limiter = saved; }
  });

  it('the queue and one appeal need the admin read token; the appeal view carries a slim verdict', async () => {
    const { body } = await req('POST', '/seller-appeals', { body: { sellerId: SELLER, targetType: 'message', targetId: 'MSG-A', text: TEXT } });
    expect((await req('GET', '/governance/appeals')).status).toBe(401);
    const list = await req('GET', '/governance/appeals?status=open', { admin: true });
    expect(list.body.data.map(a => a.appealId)).toEqual([body.data.appealId]);
    const one = await req('GET', `/governance/appeals/${body.data.appealId}`, { admin: true });
    expect(one.body.data.appeal.text).toContain('tracking');
    expect(one.body.data.verdict).toMatchObject({ verdictId: 'SV-A', triggeredPolicyId: 'TS-MSG-PHISHING-LINK' });
    expect((await req('GET', '/governance/appeals/not-an-id', { admin: true })).status).toBe(400);
  });

  it('a decision needs BOTH the admin token and a reviewer token; the reviewer comes from the token, not the body', async () => {
    const { body } = await req('POST', '/seller-appeals', { body: { sellerId: SELLER, targetType: 'message', targetId: 'MSG-A', text: TEXT } });
    const path = `/governance/appeals/${body.data.appealId}/decision`;
    expect((await req('POST', path, { body: { outcome: 'overturned' }, reviewer: reviewerToken })).status).toBe(401);   // no admin token
    expect((await req('POST', path, { body: { outcome: 'overturned' }, admin: true })).status).toBe(401);             // no reviewer token
    const ok = await req('POST', path, { body: { outcome: 'overturned', actor: 'someone-else', note: 'fine' }, admin: true, reviewer: reviewerToken });
    expect(ok.status).toBe(200);
    expect(ok.body.data.decision).toMatchObject({ outcome: 'overturned', reviewerId: 'bob' });
    expect((await req('POST', path, { body: { outcome: 'upheld' }, admin: true, reviewer: reviewerToken })).body).toMatchObject({ error: 'already_decided' });
  });

  it('appeal metrics are open aggregates per policy; reviewers list is admin read and hash-free', async () => {
    const m = await req('GET', '/governance/appeals/metrics');
    expect(m.body.data).toEqual([expect.objectContaining({ policyId: 'TS-MSG-PHISHING-LINK', filed: 0, decided: 0 })]);
    expect((await req('GET', '/governance/reviewers')).status).toBe(401);
    const revs = await req('GET', '/governance/reviewers', { admin: true });
    expect(revs.body.data.map(r => r.reviewerId)).toEqual(['bob']);
    expect(JSON.stringify(revs.body)).not.toContain('tokenSha256');
  });
});
```

- [ ] **Step 2: Run it to verify it fails**

Run: `npx vitest run backend/services/trust-safety/__tests__/api-appeals.test.js`
Expected: FAIL (missing modules).

- [ ] **Step 3: The per-runtime accessor** — `backend/services/trust-safety/governance/services.js`:

```js
// backend/services/trust-safety/governance/services.js
/** Phase e services built from the safety runtime, once per runtime object (the API and the seller router share them,
 *  so the AppealService's per-appeal lock is one per process). */
import { ReviewerStore } from '../../../agents/core/safety/governance/reviewer-store.js';
import { AppealService } from '../appeals/appeal-service.js';

const cache = new WeakMap();

export function governanceFor(rt) {
  if (!rt) return null;
  let g = cache.get(rt);
  if (!g) {
    g = {
      reviewers: new ReviewerStore({ getDb: rt.getDb, audit: rt.audit ?? null }),
      appeals: new AppealService({ getDb: rt.getDb, labelStore: rt.labelStore, getVerdict: (id) => rt.verdictStore.get(id), audit: rt.audit ?? null, eventBus: rt.eventBus ?? null })
    };
    cache.set(rt, g);
  }
  return g;
}
```

- [ ] **Step 4: The seller router** — `backend/services/trust-safety/appeals/seller-api.js`:

```js
// backend/services/trust-safety/appeals/seller-api.js
/**
 * Seller-facing appeals (plan e ruling 10), mounted at /api/trust-safety/seller-appeals BEFORE the admin-gated router.
 * Same trust model as the messaging API (no seller auth exists): the service checks that sellerId owns the target.
 * Per-IP limit (SAFETY_APPEALS_IP_PER_MINUTE, default 10) + per-seller daily limit in the service. Responses carry status
 * fields only — never the appeal text, notes or reviewer ids.
 */
import express from 'express';
import { AppealError, sellerView } from './appeal-service.js';
import { SenderRateLimiter } from '../messaging/sender-rate-limiter.js';
import { isMissingPhaseETable } from '../../../agents/core/safety/governance/tables.js';

const envInt = (name, dflt) => { const n = Number(process.env[name]); return Number.isFinite(n) && n >= 0 ? n : dflt; };

export function createSellerAppealsRouter({ getService, ipLimiter = new SenderRateLimiter({ perMinute: envInt('SAFETY_APPEALS_IP_PER_MINUTE', 10) }) }) {
  const router = express.Router();
  const ipKey = (req) => req.ip || req.socket?.remoteAddress || 'unknown';
  const handle = (fn) => async (req, res) => {
    const service = getService();
    if (!service) return res.status(503).json({ success: false, error: 'appeals unavailable (safety runtime not initialised)' });
    try { await fn(req, res, service); } catch (err) {
      if (err instanceof AppealError) return res.status(err.status).json({ success: false, error: err.code });
      if (isMissingPhaseETable(err)) return res.status(503).json({ success: false, error: 'appeals unavailable: apply migration 021' });
      console.error('[appeals] request failed:', err?.code || err?.name);
      res.status(500).json({ success: false, error: 'Internal error' });
    }
  };
  router.post('/', (req, res, next) => (ipLimiter && !ipLimiter.tryAcquire(ipKey(req))
    ? res.status(429).json({ success: false, error: 'rate_limited' }) : next()), handle(async (req, res, service) => {
    const { sellerId, targetType, targetId, text } = req.body || {};
    res.status(201).json({ success: true, data: sellerView(await service.file({ sellerId, targetType, targetId, text })) });
  }));
  router.get('/', handle(async (req, res, service) => {
    res.json({ success: true, data: await service.listForSeller(typeof req.query.sellerId === 'string' ? req.query.sellerId : '') });
  }));
  return router;
}
```

- [ ] **Step 5: Admin and open routes** — in `backend/services/trust-safety/api/index.js`:
   - Add the imports:
```js
import { governanceFor } from '../governance/services.js';
import { requireReviewer } from './reviewer-auth.js';
import { AppealError, APPEAL_ID_RE } from '../appeals/appeal-service.js';
import { appealMetrics } from '../../../agents/core/safety/governance/appeal-metrics.js';
import { slimVerdict } from '../../../agents/core/safety/verdict-store.js';
```
   - After the audit routes from Task 3:
```js
// Appeals (phase e). Queue, appeal text and reviewer ids: admin read. Decisions: admin token (router gate) + per-reviewer token.
const appealsOr503 = (res) => { const g = governanceFor(getSafetyRuntime()); if (!g) { runtimeOr503(res); return null; } return g; };
const appealErr = (res, err) => res.status(err.status).json({ success: false, error: err.code });

router.get('/governance/appeals', adminRead, govHandle(async (req, res) => {
  const g = appealsOr503(res); if (!g) return;
  const status = ['open', 'decided'].includes(req.query.status) ? req.query.status : null;
  res.json({ success: true, data: await g.appeals.list({ status, limit: parseLimit(req.query.limit, 200) }) });
}));

router.get('/governance/appeals/metrics', govHandle(async (req, res) => {
  const rt = runtimeOr503(res); if (!rt) return;
  const windowDays = Math.min(90, Math.max(1, Number(req.query.windowDays) || 30));
  const nowMs = Date.now();
  const labels = await rt.labelStore.list({ sinceIso: new Date(nowMs - windowDays * 86_400_000).toISOString(), limit: 20000 });
  const appeals = await governanceFor(rt).appeals.list({ limit: 500 });
  res.json({ success: true, data: rt.registry.list().map(p => appealMetrics({ labels, appeals, policyId: p.policyId, nowMs, windowDays })) });
}));

router.get('/governance/appeals/:appealId', adminRead, govHandle(async (req, res) => {
  const g = appealsOr503(res); if (!g) return;
  if (!APPEAL_ID_RE.test(req.params.appealId)) return bad(res, 'appealId must look like APL-XXXXXXXXXXXX');
  const appeal = await g.appeals.get(req.params.appealId);
  if (!appeal) return res.status(404).json({ success: false, error: 'Appeal not found' });
  const verdict = appeal.verdictId ? await getSafetyRuntime().verdictStore.get(appeal.verdictId) : null;
  res.json({ success: true, data: { appeal, verdict: verdict ? slimVerdict(verdict) : null } });
}));

router.post('/governance/appeals/:appealId/decision', requireReviewer({ getStore: () => governanceFor(getSafetyRuntime())?.reviewers ?? null }), govHandle(async (req, res) => {
  const g = appealsOr503(res); if (!g) return;
  if (!APPEAL_ID_RE.test(req.params.appealId)) return bad(res, 'appealId must look like APL-XXXXXXXXXXXX');
  const body = req.body || {};
  try {
    const decided = await g.appeals.decide(req.params.appealId, { reviewer: req.reviewer, outcome: body.outcome, note: typeof body.note === 'string' ? body.note : '', applyToHold: body.applyToHold === true });
    res.json({ success: true, data: decided });
  } catch (err) {
    if (err instanceof AppealError) return appealErr(res, err);
    throw err;
  }
}));

router.get('/governance/reviewers', adminRead, govHandle(async (_req, res) => {
  const g = appealsOr503(res); if (!g) return;
  res.json({ success: true, data: await g.reviewers.list() });
}));
```
   The decision route needs no `requireActor`: the actor is the reviewer id from the token (ruling 8).

- [ ] **Step 6: Gateway mount** — `backend/gateway/server.js`:
   - Add the imports beside the other trust-safety imports:
```js
import { createSellerAppealsRouter } from '../services/trust-safety/appeals/seller-api.js';
import { governanceFor } from '../services/trust-safety/governance/services.js';
```
   - Immediately before `app.use('/api/trust-safety/scans', …)`:
```js
// Seller appeals (phase e): unauthenticated like messaging, per-IP limited; mounted before the admin-gated router.
app.use('/api/trust-safety/seller-appeals', createSellerAppealsRouter({ getService: () => governanceFor(getSafetyRuntime())?.appeals ?? null }));
```

- [ ] **Step 7: Run the tests to verify they pass**

Run: `npx vitest run backend/services/trust-safety/__tests__/api-appeals.test.js backend/services/trust-safety/__tests__/api-governance.test.js backend/services/trust-safety/__tests__/appeal-service.test.js backend/services/trust-safety/__tests__/api-review.test.js`
Expected: PASS.

- [ ] **Step 8: Commit**

```bash
git add backend/services/trust-safety/appeals/seller-api.js backend/services/trust-safety/governance/services.js \
  backend/services/trust-safety/api/index.js backend/gateway/server.js backend/services/trust-safety/__tests__/api-appeals.test.js
git commit -m "feat(trust-safety): appeals API (seller filing, admin queue, reviewer-token decisions, appeal metrics)

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---
### Task 7: Fairness computation (pure) — groups, rates, reference group, minimum cell, disparity alerts

**Files:**
- Create: `backend/agents/core/safety/governance/fairness.js`
- Test: `backend/agents/core/safety/__tests__/fairness.test.js` (create)

**Interfaces:**
- Consumes: nothing (pure).
- Produces:
  - Constants: `FAIRNESS_CONFIG = { minChecks: 20, minSellers: 5, low: 0.8, high: 1.25, minEvents: 3 }`, `DIMENSIONS = ['language', 'country', 'account_age']`, `ACTION_RATES = ['flag', 'escalate', 'block', 'actioned']`, `BASES = ['wouldBe', 'effective']`, `AGE_BANDS`, `COUNTRY_DEFAULT_LANGUAGE`, `UNKNOWN = 'unknown'`.
  - Group-key helpers: `languageOf(seller)`, `ageBand(createdAtIso, atIso)`, `groupKeysFor(seller, atIso) -> { language, country, account_age }`.
  - `computeFairness(checks, config?) -> { config, totals: { checks, sellers }, dimensions: { [dim]: { reference, groups } }, alerts }`.
    - Input check: `{ sellerId, at, wouldBe, effective, policyId, groups }`.
    - Eligible group: `{ key, status: 'ok', n, sellers, counts, rates, ratios }`. Ineligible group: `{ key, status: 'insufficient_data' }` (no n, no rates, no ratios).
    - Alert: `{ dimension, group, reference, basis, rate, kind: 'disparity'|'reference_zero', ratio, groupRate, referenceRate, groupEvents, referenceEvents, n, referenceN, contributingPolicies }`.

- [ ] **Step 1: Write the failing test** — `backend/agents/core/safety/__tests__/fairness.test.js`:

```js
import { describe, it, expect } from 'vitest';
import { computeFairness, groupKeysFor, languageOf, ageBand, FAIRNESS_CONFIG, UNKNOWN } from '../governance/fairness.js';

const AT = '2026-12-10T12:00:00.000Z';
/** n checks from `sellers` distinct sellers in one country; `blocks` of them would-be block by policy P-BLOCK. */
function cohort(country, { n, sellers, blocks = 0, flags = 0, effectiveBlocks = 0, created = '2025-01-01T00:00:00.000Z' }) {
  return Array.from({ length: n }, (_, i) => {
    const wouldBe = i < blocks ? 'block' : i < blocks + flags ? 'flag' : 'allow';
    const seller = { country, createdAt: created };
    return { sellerId: `${country}-S${i % sellers}`, at: AT, wouldBe, effective: i < effectiveBlocks ? 'block' : 'allow', policyId: wouldBe === 'allow' ? null : (wouldBe === 'block' ? 'P-BLOCK' : 'P-FLAG'), groups: groupKeysFor(seller, AT) };
  });
}

describe('group keys (plan e ruling 16)', () => {
  it('language: explicit language/locale first, else the country default (a labelled proxy), else unknown', () => {
    expect(languageOf({ language: 'es', country: 'US' })).toBe('es');
    expect(languageOf({ locale: 'fr-CA', country: 'CA' })).toBe('fr');
    expect(languageOf({ country: 'DE' })).toBe('de');
    expect(languageOf({ country: 'ZZ' })).toBe(UNKNOWN);
  });
  it('account age band at check time', () => {
    expect(ageBand('2026-12-01T00:00:00Z', AT)).toBe('lt_30d');
    expect(ageBand('2026-10-01T00:00:00Z', AT)).toBe('d30_89');
    expect(ageBand('2026-03-01T00:00:00Z', AT)).toBe('d90_364');
    expect(ageBand('2025-06-01T00:00:00Z', AT)).toBe('y1_2');
    expect(ageBand('2022-01-01T00:00:00Z', AT)).toBe('y2_plus');
    expect(ageBand(undefined, AT)).toBe(UNKNOWN);
    expect(ageBand('2027-01-01T00:00:00Z', AT)).toBe(UNKNOWN);   // created after the check: data error, not a band
    expect(groupKeysFor({ country: 'us', createdAt: '2026-12-01T00:00:00Z' }, AT)).toEqual({ language: 'en', country: 'US', account_age: 'lt_30d' });
  });
});

describe('computeFairness (ruling 17)', () => {
  const checks = [
    ...cohort('US', { n: 40, sellers: 10, blocks: 4 }),            // reference: largest eligible group, block rate 0.10
    ...cohort('DE', { n: 25, sellers: 5, blocks: 8 }),             // block rate 0.32 -> DR 3.2 > 1.25 -> disparity alert
    ...cohort('FR', { n: 10, sellers: 10, blocks: 9 }),            // n < 20 -> insufficient data
    ...cohort('JP', { n: 30, sellers: 3, blocks: 30 }),            // < 5 sellers -> insufficient data
    ...cohort('BR', { n: 20, sellers: 5, blocks: 2 }),             // block rate 0.10 -> DR 1.0, no alert
    ...cohort('MX', { n: 20, sellers: 5, blocks: 1 })              // DR 0.5 but only 1 vs 4 events: alert because the reference has >= 3 events
  ];
  const res = computeFairness(checks);

  it('picks the largest eligible group as the reference and reports rates for eligible groups only', () => {
    const c = res.dimensions.country;
    expect(c.reference).toBe('US');
    const byKey = Object.fromEntries(c.groups.map(g => [g.key, g]));
    expect(byKey.US).toMatchObject({ status: 'ok', n: 40, sellers: 10, rates: { wouldBe: { block: 0.1, actioned: 0.1 } } });
    expect(byKey.DE.ratios.wouldBe.block).toBe(3.2);
    expect(byKey.US.ratios.wouldBe.block).toBe(1);
    for (const k of ['FR', 'JP']) expect(byKey[k]).toEqual({ key: k, status: 'insufficient_data' });
    expect(res.totals).toEqual({ checks: 145, sellers: 38 });
    expect(FAIRNESS_CONFIG).toEqual({ minChecks: 20, minSellers: 5, low: 0.8, high: 1.25, minEvents: 3 });
  });

  it('alerts outside [0.8, 1.25] with the event floor; names contributing policies; never alerts on insufficient groups', () => {
    const blockAlerts = res.alerts.filter(a => a.dimension === 'country' && a.basis === 'wouldBe' && a.rate === 'block');
    expect(blockAlerts.map(a => [a.group, a.kind, a.ratio]).sort()).toEqual([['DE', 'disparity', 3.2], ['MX', 'disparity', 0.5]]);
    expect(blockAlerts.find(a => a.group === 'DE')).toMatchObject({ reference: 'US', groupRate: 0.32, referenceRate: 0.1, groupEvents: 8, referenceEvents: 4, n: 25, referenceN: 40, contributingPolicies: [{ policyId: 'P-BLOCK', count: 8 }] });
    expect(res.alerts.some(a => ['FR', 'JP'].includes(a.group))).toBe(false);
  });

  it('reference rate zero: ratio null, reference_zero alert only with >= 3 group events; effective basis computed separately', () => {
    const r = computeFairness([...cohort('US', { n: 40, sellers: 10 }), ...cohort('DE', { n: 25, sellers: 5, blocks: 3, effectiveBlocks: 3 }), ...cohort('BR', { n: 20, sellers: 5, blocks: 2 })]);
    const byKey = Object.fromEntries(r.dimensions.country.groups.map(g => [g.key, g]));
    expect(byKey.DE.ratios.wouldBe.block).toBe(null);
    expect(byKey.US.ratios.wouldBe.block).toBe(null);
    const kinds = r.alerts.filter(a => a.dimension === 'country' && a.rate === 'block').map(a => [a.group, a.basis, a.kind]).sort();
    expect(kinds).toEqual([['DE', 'effective', 'reference_zero'], ['DE', 'wouldBe', 'reference_zero']]);
  });

  it('every dimension is computed; unknown is never the reference', () => {
    const r = computeFairness([...cohort('Z', { n: 60, sellers: 12 }), ...cohort('US', { n: 20, sellers: 5 })]);   // 'Z' is no country code -> unknown
    expect(r.dimensions.country.reference).toBe('US');
    expect(r.dimensions.language.reference).toBe('en');
    expect(Object.keys(r.dimensions)).toEqual(['language', 'country', 'account_age']);
  });
});
```

- [ ] **Step 2: Run it to verify it fails**

Run: `npx vitest run backend/agents/core/safety/__tests__/fairness.test.js`
Expected: FAIL (`Cannot find module …governance/fairness.js`).

- [ ] **Step 3: The computation** — `backend/agents/core/safety/governance/fairness.js`:

```js
// backend/agents/core/safety/governance/fairness.js
/**
 * Fairness audits (spec §8; plan e rulings 16-17). Pure and domain-agnostic: callers pass seller-attributed checks with
 * group keys. For group g with n_g checks: rate_a(g) = |action = a| / n_g for a in flag/escalate/block, actioned(g) =
 * |action != allow| / n_g, on two bases (wouldBe = what enforcement would do; effective = what happened). Reference
 * group per dimension = the eligible group with the largest n (ties: smallest key; 'unknown' never). Eligible = n >= 20
 * checks AND >= 5 distinct sellers; otherwise 'insufficient_data' with no counts, rates or ratios. DR = rate(g)/rate(ref);
 * alert when DR < 0.8 or DR > 1.25 and the group or the reference has >= 3 events; rate(ref) = 0 -> ratio null and a
 * reference_zero alert when the group has >= 3 events. Alerts are inputs to human policy review only.
 */
export const FAIRNESS_CONFIG = Object.freeze({ minChecks: 20, minSellers: 5, low: 0.8, high: 1.25, minEvents: 3 });
export const DIMENSIONS = Object.freeze(['language', 'country', 'account_age']);
export const ACTION_RATES = Object.freeze(['flag', 'escalate', 'block', 'actioned']);
export const BASES = Object.freeze(['wouldBe', 'effective']);
export const UNKNOWN = 'unknown';
export const AGE_BANDS = Object.freeze([['lt_30d', 0, 30], ['d30_89', 30, 90], ['d90_364', 90, 365], ['y1_2', 365, 730], ['y2_plus', 730, Infinity]]);
/** Country -> default language: a PROXY used only when the seller record carries no language/locale (seed sellers do not). */
export const COUNTRY_DEFAULT_LANGUAGE = Object.freeze({ US: 'en', UK: 'en', GB: 'en', CA: 'en', AU: 'en', IN: 'en', DE: 'de', FR: 'fr', JP: 'ja', BR: 'pt', MX: 'es' });

const round4 = (x) => Math.round(x * 1e4) / 1e4;

export function languageOf(seller) {
  const explicit = seller?.language || seller?.locale;
  if (typeof explicit === 'string' && /^[A-Za-z]{2,3}([-_].*)?$/.test(explicit)) return explicit.split(/[-_]/)[0].toLowerCase();
  return COUNTRY_DEFAULT_LANGUAGE[String(seller?.country || '').toUpperCase()] || UNKNOWN;
}

export function ageBand(createdAt, atIso) {
  const c = Date.parse(createdAt);
  const a = Date.parse(atIso);
  if (!Number.isFinite(c) || !Number.isFinite(a) || a < c) return UNKNOWN;
  const days = (a - c) / 86_400_000;
  return AGE_BANDS.find(([, lo, hi]) => days >= lo && days < hi)[0];
}

export function groupKeysFor(seller, atIso) {
  const country = typeof seller?.country === 'string' && /^[A-Za-z]{2}$/.test(seller.country) ? seller.country.toUpperCase() : UNKNOWN;
  return { language: languageOf(seller), country, account_age: ageBand(seller?.createdAt, atIso) };
}

const actionOf = (check, basis) => (basis === 'wouldBe' ? check.wouldBe : check.effective);
const matches = (action, rate) => (rate === 'actioned' ? Boolean(action) && action !== 'allow' : action === rate);

function countActions(list, basis) {
  const c = Object.fromEntries(ACTION_RATES.map(r => [r, 0]));
  for (const check of list) for (const r of ACTION_RATES) if (matches(actionOf(check, basis), r)) c[r]++;
  return c;
}

function topPolicies(list, basis, rate) {
  const counts = new Map();
  for (const check of list) if (matches(actionOf(check, basis), rate) && check.policyId) counts.set(check.policyId, (counts.get(check.policyId) || 0) + 1);
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 3).map(([policyId, count]) => ({ policyId, count }));
}

export function computeFairness(checks, config = {}) {
  const cfg = { ...FAIRNESS_CONFIG, ...config };
  const out = { config: cfg, totals: { checks: checks.length, sellers: new Set(checks.map(c => c.sellerId)).size }, dimensions: {}, alerts: [] };
  for (const dim of DIMENSIONS) {
    const byKey = new Map();
    for (const check of checks) {
      const key = check.groups?.[dim] || UNKNOWN;
      if (!byKey.has(key)) byKey.set(key, []);
      byKey.get(key).push(check);
    }
    const rows = [...byKey.entries()].map(([key, list]) => {
      const sellers = new Set(list.map(c => c.sellerId)).size;
      if (list.length < cfg.minChecks || sellers < cfg.minSellers) return { row: { key, status: 'insufficient_data' }, list };
      const counts = Object.fromEntries(BASES.map(b => [b, countActions(list, b)]));
      const rates = Object.fromEntries(BASES.map(b => [b, Object.fromEntries(ACTION_RATES.map(r => [r, round4(counts[b][r] / list.length)]))]));
      return { row: { key, status: 'ok', n: list.length, sellers, counts, rates }, list };
    });
    const ref = rows.filter(r => r.row.status === 'ok' && r.row.key !== UNKNOWN).sort((a, b) => b.row.n - a.row.n || a.row.key.localeCompare(b.row.key))[0] ?? null;
    for (const r of rows) {
      if (r.row.status !== 'ok') continue;
      r.row.ratios = {};
      for (const basis of BASES) {
        r.row.ratios[basis] = {};
        for (const rate of ACTION_RATES) {
          if (!ref) { r.row.ratios[basis][rate] = null; continue; }
          const ge = r.row.counts[basis][rate];
          const re = ref.row.counts[basis][rate];
          const g = ge / r.row.n;
          const r0 = re / ref.row.n;
          if (r === ref) { r.row.ratios[basis][rate] = r0 > 0 ? 1 : null; continue; }
          const base = { dimension: dim, group: r.row.key, reference: ref.row.key, basis, rate, groupRate: round4(g), referenceRate: round4(r0), groupEvents: ge, referenceEvents: re, n: r.row.n, referenceN: ref.row.n };
          if (r0 > 0) {
            const ratio = round4(g / r0);
            r.row.ratios[basis][rate] = ratio;
            if ((ratio < cfg.low || ratio > cfg.high) && Math.max(ge, re) >= cfg.minEvents) out.alerts.push({ ...base, kind: 'disparity', ratio, contributingPolicies: topPolicies(r.list, basis, rate) });
          } else {
            r.row.ratios[basis][rate] = null;
            if (ge >= cfg.minEvents) out.alerts.push({ ...base, kind: 'reference_zero', ratio: null, contributingPolicies: topPolicies(r.list, basis, rate) });
          }
        }
      }
    }
    out.dimensions[dim] = { reference: ref?.row.key ?? null, groups: rows.map(r => r.row).sort((a, b) => a.key.localeCompare(b.key)) };
  }
  return out;
}
```

- [ ] **Step 4: Run it to verify it passes**

Run: `npx vitest run backend/agents/core/safety/__tests__/fairness.test.js`
Expected: PASS. If the `totals.sellers` count differs, recount the fixture (US 10 + DE 5 + FR 10 + JP 3 + BR 5 + MX 5 = 38) before changing code.

- [ ] **Step 5: Commit**

```bash
git add backend/agents/core/safety/governance/fairness.js backend/agents/core/safety/__tests__/fairness.test.js
git commit -m "feat(safety): fairness computation (rates by group, reference group, minimum cell, disparity alerts)

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 8: Fairness audits — seller-attributed data source, store, runner, weekly due-check in the gateway, controller CLI, API

**Files:**
- Create: `backend/agents/core/safety/governance/fairness-store.js`, `backend/services/trust-safety/governance/fairness-source.js`, `backend/services/trust-safety/governance/fairness-runner.js`
- Modify: `backend/services/trust-safety/governance/services.js` (add `fairnessStore`), `backend/services/trust-safety/api/index.js`, `backend/gateway/server.js`, `package.json`
- Test: `backend/services/trust-safety/__tests__/fairness-runner.test.js` (create); `backend/services/trust-safety/__tests__/api-governance.test.js` (extend)

**Interfaces:**
- Consumes: `computeFairness`, `groupKeysFor` (Task 7); `isMissingPhaseETable` (Task 1); `parseFlags`; the database factory.
- Produces:
  - `fairness-store.js`: `FAIRNESS_TABLE`, `AUDIT_ID_RE = /^FA-\d{8}-[0-9a-f]{4}$/`.
    - `class FairnessStore({ getDb, now })`: `record({ windowStart, windowEnd, windowDays, result, source, actor }) -> audit`, `latest() -> audit|null`, `list({ limit }) -> audit[]`, `get(auditId)`.
    - `summarizeAudit(audit)`.
  - Audit document: `{ auditId, createdAt, actor, windowStart, windowEnd, windowDays, source: { scans, messages, sellersMissing, truncated }, config, totals, dimensions, alerts }`.
  - `fairness-source.js`: `loadSellerChecks(getDb, { windowStart, windowEnd, limit }) -> { checks, source }`.
  - `fairness-runner.js`:
    - `fairnessWindow(now, days) -> { windowStart, windowEnd, windowDays }` (previous `days` full UTC days).
    - `runFairnessAudit({ getDb, store, now, windowDays, end, actor, dryRun, load }) -> { audit, result, window, source }`.
    - `startFairnessAudits({ store, run, checkEveryMs, initialDelayMs, clock, log }) -> { tick, stop }`.
    - `runFairnessCli({ argv, initDb, backendType, getDb, log }) -> exitCode`; `USAGE`.
  - Routes (open; aggregates only): `GET /governance/fairness` → `{ latest, history }`; `GET /governance/fairness/:auditId`.
  - Script: `npm run safety:fairness -- [--window-days 7] [--end YYYY-MM-DD] [--actor name] [--dry-run]`.

- [ ] **Step 1: Write the failing test** — `backend/services/trust-safety/__tests__/fairness-runner.test.js`:

```js
import { describe, it, expect, vi } from 'vitest';
import { loadSellerChecks } from '../governance/fairness-source.js';
import { fairnessWindow, runFairnessAudit, startFairnessAudits, runFairnessCli, USAGE } from '../governance/fairness-runner.js';
import { FairnessStore, summarizeAudit, AUDIT_ID_RE } from '../../../agents/core/safety/governance/fairness-store.js';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';

const W = { windowStart: '2026-12-05T00:00:00.000Z', windowEnd: '2026-12-12T00:00:00.000Z' };
function seed() {
  const db = fakeQueryDb();
  const put = (t, id, d) => { if (!db.tables.has(t)) db.tables.set(t, new Map()); db.tables.get(t).set(id, { data: d }); };
  put('sellers', 'S1', { sellerId: 'S1', country: 'DE', createdAt: '2026-11-20T00:00:00.000Z', email: 'private@example.com' });
  put('sellers', 'S2', { sellerId: 'S2', country: 'US', createdAt: '2023-01-01T00:00:00.000Z' });
  put('safety_scans', 'SCN-1', { scanId: 'SCN-1', status: 'done', checkpoint: 'listing', sellerId: 'S1', action: 'allow', wouldBeAction: 'block', triggeredPolicyId: null, policyScores: { 'TS-LST-SCAM-PATTERN': 0.95, 'TS-LST-PROHIBITED-ITEM': 0.2 }, completedAt: '2026-12-06T10:00:00.000Z' });
  put('safety_scans', 'SCN-2', { scanId: 'SCN-2', status: 'done', checkpoint: 'review', sellerId: 'S2', action: 'allow', wouldBeAction: 'allow', completedAt: '2026-12-07T10:00:00.000Z' });
  put('safety_scans', 'SCN-3', { scanId: 'SCN-3', status: 'done', checkpoint: 'listing', sellerId: 'S2', action: 'allow', wouldBeAction: 'flag', completedAt: '2026-12-12T00:00:00.000Z' });   // end is exclusive
  put('safety_scans', 'SCN-4', { scanId: 'SCN-4', status: 'failed', checkpoint: 'listing', sellerId: 'S2', completedAt: '2026-12-07T10:00:00.000Z' });
  put('safety_scans', 'SCN-5', { scanId: 'SCN-5', status: 'done', checkpoint: 'image', sellerId: 'S9', action: 'allow', wouldBeAction: 'allow', completedAt: '2026-12-08T10:00:00.000Z' }); // unknown seller
  put('conversations', 'C1', { conversationId: 'C1', sellerId: 'S2', buyerId: 'B1' });
  put('messages', 'M1', { messageId: 'M1', conversationId: 'C1', senderId: 'S2', senderRole: 'seller', verdictId: 'SV-M1', createdAt: '2026-12-09T10:00:00.000Z', body: 'private body' });
  put('messages', 'M2', { messageId: 'M2', conversationId: 'C1', senderId: 'B1', senderRole: 'buyer', verdictId: 'SV-M2', createdAt: '2026-12-09T11:00:00.000Z' });
  put('safety_verdicts', 'SV-M1', { verdictId: 'SV-M1', checkpoint: 'message', action: 'allow', wouldBeAction: 'escalate', triggeredPolicyId: null, policyResults: [{ policyId: 'TS-MSG-OFFPLATFORM-PAY', wouldBe: 'escalate' }], createdAt: '2026-12-09T10:00:00.000Z' });
  return db;
}

describe('seller-attributed checks (plan e ruling 15)', () => {
  it('reads completed scans and seller-sent message verdicts inside [start, end), with group keys and no PII', async () => {
    const db = seed();
    const { checks, source } = await loadSellerChecks(() => db, W);
    expect(checks.map(c => [c.sellerId, c.source, c.wouldBe, c.effective, c.policyId]).sort()).toEqual([
      ['S1', 'scan:listing', 'block', 'allow', 'TS-LST-SCAM-PATTERN'],
      ['S2', 'message', 'escalate', 'allow', 'TS-MSG-OFFPLATFORM-PAY'],
      ['S2', 'scan:review', 'allow', 'allow', null],
      ['S9', 'scan:image', 'allow', 'allow', null]]);
    expect(checks.find(c => c.sellerId === 'S1').groups).toEqual({ language: 'de', country: 'DE', account_age: 'lt_30d' });
    expect(checks.find(c => c.sellerId === 'S9').groups).toEqual({ language: 'unknown', country: 'unknown', account_age: 'unknown' });
    expect(source).toMatchObject({ scans: 3, messages: 1, sellersMissing: 1, truncated: false });
    expect(JSON.stringify({ checks, source })).not.toMatch(/private/);
    expect(db.calls.filter(c => c.op === 'getAll')).toEqual([]);   // indexed queries only, no table scans
  });
});

describe('runner, store and scheduler (ruling 18)', () => {
  it('window = previous N full UTC days; a run stores an audit whose summary has no group detail', async () => {
    expect(fairnessWindow(new Date('2026-12-12T15:30:00Z'), 7)).toEqual({ windowStart: '2026-12-05T00:00:00.000Z', windowEnd: '2026-12-12T00:00:00.000Z', windowDays: 7 });
    const db = seed();
    const store = new FairnessStore({ getDb: () => db, now: () => '2026-12-12T15:30:00.000Z' });
    const { audit, result } = await runFairnessAudit({ getDb: () => db, store, now: new Date('2026-12-12T15:30:00Z'), actor: 't' });
    expect(audit.auditId).toMatch(AUDIT_ID_RE);
    expect(audit).toMatchObject({ windowEnd: W.windowEnd, totals: { checks: 4 }, actor: 't' });
    expect(result.dimensions.country.groups.every(g => g.status === 'insufficient_data')).toBe(true);   // tiny data -> no ratios
    expect((await store.latest()).auditId).toBe(audit.auditId);
    expect(Object.keys(summarizeAudit(audit)).sort()).toEqual(['alertCount', 'auditId', 'createdAt', 'totals', 'truncated', 'windowDays', 'windowEnd', 'windowStart']);
    const dry = await runFairnessAudit({ getDb: () => db, store, now: new Date('2026-12-12T15:30:00Z'), actor: 't', dryRun: true });
    expect(dry.audit).toBe(null);
    expect((await store.list({ limit: 10 })).length).toBe(1);
  });

  it('the tick runs only when the newest stored window is >= 7 days older than the current window; failures are logged, never thrown', async () => {
    const run = vi.fn(async () => ({ audit: { auditId: 'FA-20261212-abcd' }, result: { alerts: [] } }));
    const log = vi.fn();
    const clock = () => Date.parse('2026-12-12T15:30:00Z');
    let latest = { windowEnd: '2026-12-05T00:00:00.000Z' };
    const sched = startFairnessAudits({ store: { latest: async () => latest }, run, clock, log, checkEveryMs: 3600e3, initialDelayMs: 3600e3 });
    await sched.tick();
    expect(run).toHaveBeenCalledTimes(1);
    latest = { windowEnd: '2026-12-12T00:00:00.000Z' };
    await sched.tick();
    expect(run).toHaveBeenCalledTimes(1);
    latest = null;
    await sched.tick();
    expect(run).toHaveBeenCalledTimes(2);
    const failing = startFairnessAudits({ store: { latest: async () => { throw Object.assign(new Error('relation "safety_fairness_audits" does not exist'), { code: '42P01' }); } }, run, clock, log, checkEveryMs: 3600e3, initialDelayMs: 3600e3 });
    await expect(failing.tick()).resolves.toBeUndefined();
    expect(log.mock.calls.at(-1)[0]).toMatch(/apply migration 021/);
    sched.stop(); failing.stop();
  });

  it('CLI: --help without DB access; strict flags; refuses off Postgres; --dry-run stores nothing', async () => {
    const lines = [];
    const db = seed();
    const deps = { initDb: vi.fn(async () => {}), backendType: () => 'postgres', getDb: () => db, log: (l) => lines.push(l) };
    expect(await runFairnessCli({ argv: ['n', 'c', '--help'], ...deps })).toBe(0);
    expect(lines[0]).toBe(USAGE);
    expect(deps.initDb).not.toHaveBeenCalled();
    await expect(runFairnessCli({ argv: ['n', 'c', '--window', '7'], ...deps })).rejects.toThrow(/unknown flag/);
    await expect(runFairnessCli({ argv: ['n', 'c', '--window-days', '0'], ...deps })).rejects.toThrow(/window-days/);
    await expect(runFairnessCli({ argv: ['n', 'c', '--end', '12/12/2026'], ...deps })).rejects.toThrow(/--end/);
    await expect(runFairnessCli({ argv: ['n', 'c'], ...deps, backendType: () => 'sqlite' })).rejects.toThrow(/postgres/);
    expect(await runFairnessCli({ argv: ['n', 'c', '--dry-run', '--end', '2026-12-12'], ...deps })).toBe(0);
    expect(db.tables.get('safety_fairness_audits')?.size ?? 0).toBe(0);
    expect(lines.join('\n')).toMatch(/checks 4/);
  });
});
```

Extend `backend/services/trust-safety/__tests__/api-governance.test.js` with:
```js
describe('fairness API (plan e Task 8)', () => {
  it('serves the latest audit and a summary history (open: aggregates only); 404 for an unknown id; 400 for a bad id', async () => {
    const { FairnessStore } = await import('../../../agents/core/safety/governance/fairness-store.js');
    const { fakeQueryDb } = await import('../../../agents/core/safety/__tests__/helpers/fake-query-db.js');
    const db = fakeQueryDb();
    const store = new FairnessStore({ getDb: () => db, now: () => '2026-12-12T00:00:00.000Z' });
    const audit = await store.record({ windowStart: '2026-12-05T00:00:00.000Z', windowEnd: '2026-12-12T00:00:00.000Z', windowDays: 7, actor: 't', source: { scans: 1, messages: 0, sellersMissing: 0, truncated: false }, result: { config: {}, totals: { checks: 1, sellers: 1 }, dimensions: {}, alerts: [] } });
    setSafetyRuntime(baseRuntime({ getDb: () => db, labelStore: { list: async () => [] }, verdictStore: { get: async () => null } }));
    const r = await get('/governance/fairness');
    expect(r.body.data.latest.auditId).toBe(audit.auditId);
    expect(r.body.data.history).toEqual([expect.objectContaining({ auditId: audit.auditId, alertCount: 0 })]);
    expect((await get(`/governance/fairness/${audit.auditId}`)).body.data.auditId).toBe(audit.auditId);
    expect((await get('/governance/fairness/FA-20200101-0000')).status).toBe(404);
    expect((await get('/governance/fairness/drop')).status).toBe(400);
  });
});
```

- [ ] **Step 2: Run them to verify they fail**

Run: `npx vitest run backend/services/trust-safety/__tests__/fairness-runner.test.js backend/services/trust-safety/__tests__/api-governance.test.js`
Expected: FAIL (missing modules / 404 routes).

- [ ] **Step 3: The store** — `backend/agents/core/safety/governance/fairness-store.js`:

```js
// backend/agents/core/safety/governance/fairness-store.js
/** Stored fairness audits (safety_fairness_audits; migration 021). Aggregates only — never seller ids or content. */
import { randomBytes } from 'crypto';

export const FAIRNESS_TABLE = 'safety_fairness_audits';
const PK = 'audit_id';
export const AUDIT_ID_RE = /^FA-\d{8}-[0-9a-f]{4}$/;
const data = (row) => (row ? (typeof row.data === 'string' ? JSON.parse(row.data) : row.data) : null);
const newestFirst = (a, b) => String(b.windowEnd).localeCompare(String(a.windowEnd)) || String(b.createdAt).localeCompare(String(a.createdAt));

export const summarizeAudit = (a) => ({ auditId: a.auditId, createdAt: a.createdAt, windowStart: a.windowStart, windowEnd: a.windowEnd, windowDays: a.windowDays, totals: a.totals, alertCount: Array.isArray(a.alerts) ? a.alerts.length : 0, truncated: a.source?.truncated === true });

export class FairnessStore {
  constructor({ getDb, now = () => new Date().toISOString() }) {
    this.getDb = getDb;
    this.now = now;
  }

  async record({ windowStart, windowEnd, windowDays, result, source, actor }) {
    if (!actor) throw new Error('a fairness audit needs an actor');
    const audit = {
      auditId: `FA-${String(windowEnd).slice(0, 10).replace(/-/g, '')}-${randomBytes(2).toString('hex')}`, createdAt: this.now(), actor: String(actor).slice(0, 64),
      windowStart, windowEnd, windowDays, source, config: result.config, totals: result.totals, dimensions: result.dimensions, alerts: result.alerts
    };
    await this.getDb().insert(FAIRNESS_TABLE, PK, audit.auditId, audit);
    return audit;
  }

  async list({ limit = 20 } = {}) {
    const rows = await this.getDb().getAll(FAIRNESS_TABLE, 200, 0);
    return rows.map(data).filter(Boolean).sort(newestFirst).slice(0, Math.max(1, Math.min(limit, 200)));
  }

  async latest() {
    return (await this.list({ limit: 1 }))[0] ?? null;
  }

  async get(auditId) {
    if (!AUDIT_ID_RE.test(String(auditId))) return null;
    return data(await this.getDb().getById(FAIRNESS_TABLE, PK, auditId));
  }
}
```

- [ ] **Step 4: The data source** — `backend/services/trust-safety/governance/fairness-source.js`:

```js
// backend/services/trust-safety/governance/fairness-source.js
/**
 * Seller-attributed checks for fairness audits (plan e ruling 15): completed scans (listing/image/document scans -> the
 * content's seller; review scans -> the reviewed seller) and seller-sent messages with a stored verdict, in
 * [windowStart, windowEnd). Agent checkpoints are excluded (their verdicts carry no seller). Indexed queries only; each
 * source is capped at `limit` rows and a capped window is flagged truncated. Returns aggregates-ready rows without content.
 */
import { groupKeysFor } from '../../../agents/core/safety/governance/fairness.js';

const data = (row) => (row ? (typeof row.data === 'string' ? JSON.parse(row.data) : row.data) : null);
const inWindow = (iso, { windowStart, windowEnd }) => typeof iso === 'string' && iso >= windowStart && iso < windowEnd;

function scanPolicy(scan) {
  if (scan.triggeredPolicyId) return scan.triggeredPolicyId;
  if (!scan.wouldBeAction || scan.wouldBeAction === 'allow') return null;
  const scores = Object.entries(scan.policyScores || {}).filter(([, v]) => typeof v === 'number');
  return scores.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0] ?? null;
}
function verdictPolicy(v) {
  if (v.triggeredPolicyId) return v.triggeredPolicyId;
  if (!v.wouldBeAction || v.wouldBeAction === 'allow') return null;
  return (v.policyResults || []).find(r => r.wouldBe === v.wouldBeAction)?.policyId ?? null;
}

export async function loadSellerChecks(getDb, { windowStart, windowEnd, limit = 20000 }) {
  const db = getDb();
  const w = { windowStart, windowEnd };
  const scanRows = await db.query('safety_scans', "data->>'status' = ? AND data->>'completedAt' >= ?", ['done', windowStart], limit);
  const scans = scanRows.map(data).filter(s => s && s.status === 'done' && s.sellerId && inWindow(s.completedAt, w));
  const msgRows = await db.query('messages', "data->>'senderRole' = ? AND data->>'createdAt' >= ?", ['seller', windowStart], limit);
  const messages = msgRows.map(data).filter(m => m && m.senderRole === 'seller' && m.verdictId && inWindow(m.createdAt, w));
  const verdictRows = messages.length ? await db.query('safety_verdicts', "data->>'checkpoint' = ? AND data->>'createdAt' >= ?", ['message', windowStart], limit) : [];
  const verdicts = new Map(verdictRows.map(data).filter(Boolean).map(v => [v.verdictId, v]));

  const conversations = new Map();
  const sellers = new Map();
  const sellerOf = async (id) => {
    if (!sellers.has(id)) sellers.set(id, data(await db.getById('sellers', 'seller_id', id)));
    return sellers.get(id);
  };
  const checks = [];
  for (const s of scans) checks.push({ sellerId: s.sellerId, at: s.completedAt, wouldBe: s.wouldBeAction || 'allow', effective: s.action || 'allow', policyId: scanPolicy(s), source: `scan:${s.checkpoint}` });
  for (const m of messages) {
    const v = verdicts.get(m.verdictId);
    if (!v) continue;
    if (!conversations.has(m.conversationId)) conversations.set(m.conversationId, data(await db.getById('conversations', 'conversation_id', m.conversationId)));
    const conv = conversations.get(m.conversationId);
    if (!conv || conv.sellerId !== m.senderId) continue;
    checks.push({ sellerId: m.senderId, at: m.createdAt, wouldBe: v.wouldBeAction || 'allow', effective: v.action || 'allow', policyId: verdictPolicy(v), source: 'message' });
  }
  let sellersMissing = 0;
  for (const id of new Set(checks.map(c => c.sellerId))) if (!(await sellerOf(id))) sellersMissing++;
  const out = checks.map(c => ({ ...c, groups: groupKeysFor(sellers.get(c.sellerId), c.at) }));
  const scanCount = out.filter(c => c.source !== 'message').length;
  return {
    checks: out,
    source: { scans: scanCount, messages: out.length - scanCount, sellersMissing, truncated: scanRows.length >= limit || msgRows.length >= limit || verdictRows.length >= limit, windowStart, windowEnd }
  };
}
```

- [ ] **Step 5: Runner, scheduler, CLI** — `backend/services/trust-safety/governance/fairness-runner.js`:

```js
// backend/services/trust-safety/governance/fairness-runner.js
/**
 * Weekly fairness audits (plan e ruling 18). The gateway ticks every 6 h (free, no LLM, unref'd timers) and runs an audit
 * when the newest stored window ends >= 7 days before the current window; SAFETY_FAIRNESS_AUDITS=false disables it.
 * Controller CLI: npm run safety:fairness -- [--window-days 7] [--end YYYY-MM-DD] [--actor name] [--dry-run]
 */
import 'dotenv/config';
import path from 'path';
import { fileURLToPath } from 'url';
import { initializeDb, getDbOps, getDbBackendType } from '../../../shared/common/database-factory.js';
import { parseFlags } from '../../../evaluation/safety/classifier/cli-args.js';
import { computeFairness } from '../../../agents/core/safety/governance/fairness.js';
import { FairnessStore } from '../../../agents/core/safety/governance/fairness-store.js';
import { isMissingPhaseETable } from '../../../agents/core/safety/governance/tables.js';
import { loadSellerChecks } from './fairness-source.js';

const DAY = 86_400_000;

export function fairnessWindow(now, days = 7) {
  const end = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  return { windowStart: new Date(end - days * DAY).toISOString(), windowEnd: new Date(end).toISOString(), windowDays: days };
}

export async function runFairnessAudit({ getDb, store, now = new Date(), windowDays = 7, end = null, actor, dryRun = false, load = loadSellerChecks }) {
  const window = end ? fairnessWindow(new Date(`${end}T00:00:00.000Z`), windowDays) : fairnessWindow(now, windowDays);
  const { checks, source } = await load(getDb, window);
  const result = computeFairness(checks);
  const audit = dryRun ? null : await store.record({ ...window, result, source, actor });
  return { audit, result, window, source };
}

export function startFairnessAudits({ store, run, checkEveryMs = 6 * 3600e3, initialDelayMs = 600e3, clock = () => Date.now(), log = (m) => console.warn(m) }) {
  let running = null;
  const tick = () => {
    if (running) return running;
    running = (async () => {
      const latest = await store.latest();
      const current = fairnessWindow(new Date(clock()));
      const due = !latest || Date.parse(current.windowEnd) - Date.parse(latest.windowEnd) >= 7 * DAY;
      if (!due) return;
      const r = await run();
      log(`[safety] fairness audit ${r.audit?.auditId ?? '(dry)'}: ${r.result.alerts.length} alert(s) for human policy review`);
    })().catch((err) => {
      log(`[safety] fairness audit failed: ${isMissingPhaseETable(err) ? 'apply migration 021' : String(err?.code || err?.name || 'error')}`);
    }).finally(() => { running = null; });
    return running;
  };
  const timer = setInterval(tick, checkEveryMs);
  timer.unref?.();
  const first = setTimeout(tick, initialDelayMs);
  first.unref?.();
  return { tick, stop: () => { clearInterval(timer); clearTimeout(first); } };
}

export const USAGE = `Usage: npm run safety:fairness -- [--window-days 7] [--end YYYY-MM-DD] [--actor name] [--dry-run]
  --window-days N  days in the window (1-90, default 7)
  --end DATE       window end (exclusive, UTC midnight); default today
  --actor NAME     recorded on the audit (default $USER)
  --dry-run        compute and print; store nothing
  --help, -h       print this and exit (no DB access)
Free: read-only analytics, no LLM. Requires DB_BACKEND=postgres and migration 021 (unless --dry-run).`;
const FLAGS = Object.freeze({ 'window-days': 'value', end: 'value', actor: 'value', 'dry-run': 'boolean' });

export async function runFairnessCli({ argv = process.argv, initDb = initializeDb, backendType = getDbBackendType, getDb = getDbOps, log = console.log } = {}) {
  const parsed = parseFlags(argv.slice(2), FLAGS);
  if (parsed.help) { log(USAGE); return 0; }
  const v = parsed.values;
  const windowDays = v['window-days'] === undefined ? 7 : Number(v['window-days']);
  if (!Number.isInteger(windowDays) || windowDays < 1 || windowDays > 90) throw new Error('--window-days must be an integer 1-90');
  if (v.end !== undefined && !(/^\d{4}-\d{2}-\d{2}$/.test(v.end) && Number.isFinite(Date.parse(`${v.end}T00:00:00Z`)))) throw new Error('--end must be YYYY-MM-DD');
  await initDb();
  if (backendType() !== 'postgres') throw new Error('safety:fairness requires DB_BACKEND=postgres (the database factory is not on Postgres)');
  const store = new FairnessStore({ getDb });
  const { audit, result, window, source } = await runFairnessAudit({ getDb, store, windowDays, end: v.end ?? null, actor: v.actor || process.env.USER || 'controller', dryRun: v['dry-run'] === true });
  log(`window ${window.windowStart} .. ${window.windowEnd}: checks ${result.totals.checks}, sellers ${result.totals.sellers} (scans ${source.scans}, messages ${source.messages}, sellers missing ${source.sellersMissing}${source.truncated ? ', TRUNCATED' : ''})`);
  for (const [dim, d] of Object.entries(result.dimensions)) {
    const ok = d.groups.filter(g => g.status === 'ok').length;
    log(`  ${dim}: reference ${d.reference ?? '—'}; ${ok} group(s) with enough data, ${d.groups.length - ok} insufficient`);
  }
  for (const a of result.alerts) log(`  ALERT ${a.kind} ${a.dimension}=${a.group} vs ${a.reference} ${a.basis}.${a.rate}: ${a.groupRate} vs ${a.referenceRate} (ratio ${a.ratio ?? 'n/a'}; ${a.groupEvents}/${a.n} vs ${a.referenceEvents}/${a.referenceN})`);
  log(audit ? `stored ${audit.auditId}` : 'dry run: nothing stored');
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runFairnessCli().then((code) => process.exit(code)).catch((err) => { console.error(`safety:fairness: ${err.message}`); process.exit(1); });
}
```

The tick test expects `tick()` to resolve to `undefined` even on failure. The `.catch` above returns `undefined` and `.finally` keeps it.

- [ ] **Step 6: Wire the service, routes and gateway**

`backend/services/trust-safety/governance/services.js`:
- Add `import { FairnessStore } from '../../../agents/core/safety/governance/fairness-store.js';`.
- Add `fairnessStore: new FairnessStore({ getDb: rt.getDb })` to the memoised object, and `fairnessStore: FairnessStore` to the return type comment.

`backend/services/trust-safety/api/index.js`:
- Add `import { summarizeAudit, AUDIT_ID_RE } from '../../../agents/core/safety/governance/fairness-store.js';`.
- Add after the appeals routes:
```js
// Fairness audits (phase e): open reads — aggregates only; groups below the minimum cell carry no counts (plan e ruling 17).
router.get('/governance/fairness', govHandle(async (req, res) => {
  const rt = runtimeOr503(res); if (!rt) return;
  const store = governanceFor(rt).fairnessStore;
  const history = await store.list({ limit: parseLimit(req.query.limit, 20) });
  res.json({ success: true, data: { latest: history[0] ?? null, history: history.map(summarizeAudit) } });
}));

router.get('/governance/fairness/:auditId', govHandle(async (req, res) => {
  const rt = runtimeOr503(res); if (!rt) return;
  if (!AUDIT_ID_RE.test(req.params.auditId)) return bad(res, 'auditId must look like FA-YYYYMMDD-xxxx');
  const audit = await governanceFor(rt).fairnessStore.get(req.params.auditId);
  if (!audit) return res.status(404).json({ success: false, error: 'Fairness audit not found' });
  res.json({ success: true, data: audit });
}));
```

`backend/gateway/server.js`:
- Add `import { startFairnessAudits, runFairnessAudit } from '../services/trust-safety/governance/fairness-runner.js';`.
- Right after the scanners block (after the `console.log('[safety] scanners disabled');` line and its closing `}`), before `// Observability`:
```js
// Fairness audits (phase e): free in-process due-check every 6 h; weekly windows; SAFETY_FAIRNESS_AUDITS=false disables.
if (process.env.SAFETY_FAIRNESS_AUDITS !== 'false' && getSafetyRuntime()) {
  const fairnessStore = governanceFor(getSafetyRuntime()).fairnessStore;
  startFairnessAudits({ store: fairnessStore, run: () => runFairnessAudit({ getDb: getDbOps, store: fairnessStore, actor: 'fairness-scheduler' }) });
  console.log('[safety] fairness audits: weekly windows, checked every 6 h');
}
```

`package.json` scripts: add `"safety:fairness": "node backend/services/trust-safety/governance/fairness-runner.js",`.

- [ ] **Step 7: Run the tests to verify they pass**

Run: `npx vitest run backend/services/trust-safety/__tests__/fairness-runner.test.js backend/services/trust-safety/__tests__/api-governance.test.js backend/services/trust-safety/__tests__/api-appeals.test.js backend/agents/core/safety/__tests__/fairness.test.js`
Expected: PASS.

- [ ] **Step 8: Commit**

```bash
git add backend/agents/core/safety/governance/fairness-store.js backend/services/trust-safety/governance/fairness-source.js \
  backend/services/trust-safety/governance/fairness-runner.js backend/services/trust-safety/governance/services.js \
  backend/services/trust-safety/api/index.js backend/gateway/server.js package.json \
  backend/services/trust-safety/__tests__/fairness-runner.test.js backend/services/trust-safety/__tests__/api-governance.test.js
git commit -m "feat(trust-safety): weekly fairness audits (seller-attributed checks, stored aggregates, CLI, API)

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---
### Task 9: Framework catalogue (verified identifiers), coverage mappings for every policy and control, the matrix builder, the coverage API

**Files:**
- Create: `backend/agents/core/safety/governance/frameworks.js`, `backend/agents/core/safety/governance/coverage-core.js`, `backend/agents/core/safety/governance/coverage-matrix.js`, `backend/services/trust-safety/governance/coverage-marketplace.js`
- Modify: `backend/services/trust-safety/api/index.js`
- Test: `backend/agents/core/safety/__tests__/coverage.test.js` (create), `backend/services/trust-safety/__tests__/coverage-marketplace.test.js` (create)

**Interfaces:**
- Consumes: `AGENT_SAFETY_POLICIES` (`policies/agent-safety-pack.js`); `MARKETPLACE_PACK` (`services/trust-safety/policies/marketplace-pack.js`, test only); `rt.registry.list()`.
- Produces:
  - `frameworks.js`:
    - `FRAMEWORKS`: `[{ key, name, version, source: { url, retrieved, sha256?, note? }, scope, items: [{ id, title, verification }] }]`.
    - `VERIFICATION = ['verified', 'secondary', 'unverified']`.
    - `ATLAS_IDS` (the frozen list of ATLAS ids used, for the regression test).
  - `coverage-core.js`: `CORE_CONTROLS` (`[{ controlId, name, module }]`), `CORE_COVERAGE` (`[{ subject: { kind, id }, items: [[frameworkKey, itemId, 'covers'|'partial', note]] }]`), `CORE_NOTES` (strings).
  - `coverage-marketplace.js`: `MARKETPLACE_CONTROLS`, `MARKETPLACE_COVERAGE`, `MARKETPLACE_NOTES`.
  - `coverage-matrix.js`: `buildCoverageMatrix({ frameworks, mappings, policies, controls, notes, now }) -> { generatedAt, frameworks: [{ key, name, version, source, scope, counts: { total, covered, partial, gap }, items: [{ id, title, verification, status, coveredBy: [{ kind, id, level, note }] }] }], subjects: [{ kind, id, name, items }], errors: [{ kind, … }], notes }`.
  - Route: `GET /api/trust-safety/governance/coverage` (open).

- [ ] **Step 1: Write the failing tests**

`backend/agents/core/safety/__tests__/coverage.test.js`:

```js
import { describe, it, expect } from 'vitest';
import { FRAMEWORKS, VERIFICATION, ATLAS_IDS } from '../governance/frameworks.js';
import { CORE_CONTROLS, CORE_COVERAGE, CORE_NOTES } from '../governance/coverage-core.js';
import { buildCoverageMatrix } from '../governance/coverage-matrix.js';
import { AGENT_SAFETY_POLICIES } from '../policies/agent-safety-pack.js';

describe('framework catalogue (controller ruling E3, plan e ruling 19)', () => {
  it('has the six frameworks, unique ids, a source and a verification state on every item', () => {
    expect(FRAMEWORKS.map(f => f.key)).toEqual(['owasp_llm_2025', 'owasp_agentic', 'mitre_atlas', 'nist_ai_rmf', 'eu_ai_act', 'iso_42001']);
    for (const f of FRAMEWORKS) {
      expect(f.source.url || f.source.note).toBeTruthy();
      expect(new Set(f.items.map(i => i.id)).size).toBe(f.items.length);
      for (const i of f.items) { expect(VERIFICATION).toContain(i.verification); expect(i.title.length).toBeGreaterThan(2); }
    }
    const size = (k) => FRAMEWORKS.find(f => f.key === k).items.length;
    expect([size('owasp_llm_2025'), size('owasp_agentic'), size('iso_42001')]).toEqual([10, 17, 38]);
    expect(FRAMEWORKS.find(f => f.key === 'iso_42001').items.every(i => i.verification === 'secondary')).toBe(true);
  });

  it('identifier formats are exact; the ATLAS set is pinned (no id may be added without re-verification)', () => {
    const ids = (k) => FRAMEWORKS.find(f => f.key === k).items.map(i => i.id);
    expect(ids('owasp_llm_2025')).toEqual(Array.from({ length: 10 }, (_, i) => `LLM${String(i + 1).padStart(2, '0')}:2025`));
    expect(ids('owasp_agentic')).toEqual(Array.from({ length: 17 }, (_, i) => `T${i + 1}`));
    for (const id of ids('mitre_atlas')) expect(id).toMatch(/^AML\.(T\d{4}(\.\d{3})?|M\d{4})$/);
    expect(ids('mitre_atlas')).toEqual(ATLAS_IDS);
    expect(ATLAS_IDS).toHaveLength(49);
    for (const id of ids('nist_ai_rmf')) expect(id).toMatch(/^(GOVERN|MAP|MEASURE|MANAGE) \d\.\d{1,2}$/);
    expect(ids('eu_ai_act')).toEqual(['Art. 9', 'Art. 10', 'Art. 11', 'Art. 12', 'Art. 13', 'Art. 14', 'Art. 15', 'Art. 72', 'Art. 86']);
    for (const id of ids('iso_42001')) expect(id).toMatch(/^A\.\d{1,2}\.\d(\.\d)?$/);
  });
});

describe('buildCoverageMatrix (ruling 20)', () => {
  const fw = [{ key: 'f', name: 'F', version: '1', source: { url: 'u' }, scope: 'all', items: [{ id: 'A', title: 'Alpha', verification: 'verified' }, { id: 'B', title: 'Beta', verification: 'verified' }, { id: 'C', title: 'Gamma', verification: 'unverified' }] }];
  it('statuses covered / partial / gap with counts; errors for unknown items, unknown subjects and unmapped subjects', () => {
    const m = buildCoverageMatrix({
      frameworks: fw, now: () => '2026-12-12T00:00:00.000Z',
      policies: [{ policyId: 'P1', name: 'One' }, { policyId: 'P2', name: 'Two' }], controls: [{ controlId: 'CTL-1', name: 'Control' }],
      mappings: [
        { subject: { kind: 'policy', id: 'P1' }, items: [['f', 'A', 'covers', 'n1'], ['f', 'B', 'partial', 'n2'], ['f', 'Z', 'covers', 'bad id']] },
        { subject: { kind: 'control', id: 'CTL-1' }, items: [['f', 'B', 'partial', 'n3']] },
        { subject: { kind: 'policy', id: 'GHOST' }, items: [['f', 'A', 'covers', 'x']] }
      ]
    });
    const items = Object.fromEntries(m.frameworks[0].items.map(i => [i.id, i]));
    expect(items.A).toMatchObject({ status: 'covered', coveredBy: [{ kind: 'policy', id: 'P1', level: 'covers', note: 'n1' }] });
    expect(items.B.status).toBe('partial');
    expect(items.B.coveredBy).toHaveLength(2);
    expect(items.C).toMatchObject({ status: 'gap', coveredBy: [], verification: 'unverified' });
    expect(m.frameworks[0].counts).toEqual({ total: 3, covered: 1, partial: 1, gap: 1 });
    expect(m.errors).toEqual(expect.arrayContaining([
      { kind: 'unknown_framework_item', framework: 'f', id: 'Z', subject: { kind: 'policy', id: 'P1' } },
      { kind: 'unknown_subject', subject: { kind: 'policy', id: 'GHOST' } },
      { kind: 'unmapped_subject', subject: { kind: 'policy', id: 'P2' } }]));
    expect(m.subjects.find(s => s.id === 'P1').items).toHaveLength(2);   // the invalid item is reported, not shown
  });

  it('the real core catalogue and mappings are consistent for the agent pack and core controls', () => {
    const m = buildCoverageMatrix({ mappings: CORE_COVERAGE, policies: AGENT_SAFETY_POLICIES, controls: CORE_CONTROLS, notes: CORE_NOTES });
    expect(m.errors.filter(e => e.kind !== 'unknown_subject')).toEqual([]);   // marketplace subjects are mapped in services/
    expect(CORE_CONTROLS.length).toBeGreaterThanOrEqual(20);
  });
});
```

`backend/services/trust-safety/__tests__/coverage-marketplace.test.js`:

```js
import { describe, it, expect } from 'vitest';
import { buildCoverageMatrix } from '../../../agents/core/safety/governance/coverage-matrix.js';
import { CORE_CONTROLS, CORE_COVERAGE, CORE_NOTES } from '../../../agents/core/safety/governance/coverage-core.js';
import { AGENT_SAFETY_POLICIES } from '../../../agents/core/safety/policies/agent-safety-pack.js';
import { MARKETPLACE_PACK } from '../policies/marketplace-pack.js';
import { MARKETPLACE_CONTROLS, MARKETPLACE_COVERAGE, MARKETPLACE_NOTES } from '../governance/coverage-marketplace.js';

describe('full coverage matrix (all 25 policies and every control)', () => {
  const m = buildCoverageMatrix({
    mappings: [...CORE_COVERAGE, ...MARKETPLACE_COVERAGE], policies: [...AGENT_SAFETY_POLICIES, ...MARKETPLACE_PACK.policies],
    controls: [...CORE_CONTROLS, ...MARKETPLACE_CONTROLS], notes: [...CORE_NOTES, ...MARKETPLACE_NOTES]
  });
  const status = (fw, id) => m.frameworks.find(f => f.key === fw).items.find(i => i.id === id).status;

  it('has no errors: every policy and control is mapped, every mapped id is in the catalogue', () => {
    expect(m.errors).toEqual([]);
    expect(m.subjects.filter(s => s.kind === 'policy')).toHaveLength(25);
  });

  it('reports known coverage and honest gaps', () => {
    expect(status('owasp_llm_2025', 'LLM01:2025')).toBe('covered');
    expect(status('owasp_llm_2025', 'LLM03:2025')).toBe('partial');
    expect(status('owasp_agentic', 'T1')).toBe('covered');
    expect(status('owasp_agentic', 'T11')).toBe('gap');
    expect(status('owasp_agentic', 'T16')).toBe('gap');
    expect(status('mitre_atlas', 'AML.T0051.001')).toBe('covered');
    expect(status('mitre_atlas', 'AML.M0034')).toBe('covered');
    expect(status('nist_ai_rmf', 'MEASURE 2.11')).toBe('covered');
    expect(status('nist_ai_rmf', 'MEASURE 3.3')).toBe('covered');
    expect(status('nist_ai_rmf', 'GOVERN 2.1')).toBe('gap');
    expect(status('eu_ai_act', 'Art. 12')).toBe('covered');
    expect(status('iso_42001', 'A.6.2.8')).toBe('covered');
    expect(status('iso_42001', 'A.2.2')).toBe('gap');
    expect(m.notes.length).toBeGreaterThanOrEqual(5);
  });
});
```

- [ ] **Step 2: Run them to verify they fail**

Run: `npx vitest run backend/agents/core/safety/__tests__/coverage.test.js backend/services/trust-safety/__tests__/coverage-marketplace.test.js`
Expected: FAIL (missing modules).

- [ ] **Step 3: The catalogue** — `backend/agents/core/safety/governance/frameworks.js`.

Every identifier and title below was verified while writing this plan against the cited source. An implementer must **not** add, rename or retitle an item without re-verifying it against the same source and updating `ATLAS_IDS` / the tests. Anything unverifiable gets `verification: 'unverified'`.

```js
// backend/agents/core/safety/governance/frameworks.js
/**
 * Framework catalogue for the coverage matrix (spec §8; controller ruling E3; plan e ruling 19). Identifiers and titles
 * were verified against the cited sources on 2026-12-12. verification: 'verified' = checked against the primary source;
 * 'secondary' = checked against two independent public summaries (the primary text is paywalled); 'unverified' = not
 * checked (none at present). ISO/IEC 42001 control text is copyrighted: numbers + short paraphrased titles only.
 */
export const VERIFICATION = Object.freeze(['verified', 'secondary', 'unverified']);
const v = (id, title) => ({ id, title, verification: 'verified' });
const s = (id, title) => ({ id, title, verification: 'secondary' });

const OWASP_LLM = [
  v('LLM01:2025', 'Prompt Injection'), v('LLM02:2025', 'Sensitive Information Disclosure'), v('LLM03:2025', 'Supply Chain'),
  v('LLM04:2025', 'Data and Model Poisoning'), v('LLM05:2025', 'Improper Output Handling'), v('LLM06:2025', 'Excessive Agency'),
  v('LLM07:2025', 'System Prompt Leakage'), v('LLM08:2025', 'Vector and Embedding Weaknesses'), v('LLM09:2025', 'Misinformation'),
  v('LLM10:2025', 'Unbounded Consumption')
];

const OWASP_AGENTIC = [
  v('T1', 'Memory Poisoning'), v('T2', 'Tool Misuse'), v('T3', 'Privilege Compromise'), v('T4', 'Resource Overload'),
  v('T5', 'Cascading Hallucination Attacks'), v('T6', 'Intent Breaking & Goal Manipulation'), v('T7', 'Misaligned & Deceptive Behaviors'),
  v('T8', 'Repudiation & Untraceability'), v('T9', 'Identity Spoofing & Impersonation / Agent Identity Compromise'), v('T10', 'Overwhelming Human in the Loop'),
  v('T11', 'Unexpected RCE and Code Attacks'), v('T12', 'Agent Communication Poisoning'), v('T13', 'Rogue Agents in Multi-Agent Systems'),
  v('T14', 'Human Attacks on Multi-Agent Systems'), v('T15', 'Human Manipulation'), v('T16', 'Insecure Inter-Agent Protocol Abuse'),
  v('T17', 'Supply Chain Compromise')
];

const ATLAS = [
  v('AML.T0051', 'LLM Prompt Injection'), v('AML.T0051.000', 'LLM Prompt Injection: Direct'), v('AML.T0051.001', 'LLM Prompt Injection: Indirect'),
  v('AML.T0054', 'LLM Jailbreak'), v('AML.T0068', 'LLM Prompt Obfuscation'), v('AML.T0069.002', 'Discover LLM System Information: System Prompt'),
  v('AML.T0070', 'RAG Poisoning'), v('AML.T0080', 'AI Agent Context Poisoning'), v('AML.T0080.000', 'AI Agent Context Poisoning: Memory'),
  v('AML.T0053', 'AI Agent Tool Invocation'), v('AML.T0086', 'Exfiltration via AI Agent Tool Invocation'), v('AML.T0024', 'Exfiltration via AI Inference API'),
  v('AML.T0136', 'Exfiltration via AI User Interface'), v('AML.T0099', 'AI Agent Tool Data Poisoning'), v('AML.T0143', 'LLM Prompt Propagation'),
  v('AML.T0034', 'Cost Harvesting'), v('AML.T0029', 'Denial of AI Service'), v('AML.T0052', 'Phishing'), v('AML.T0073', 'Impersonation'),
  v('AML.T0088', 'Generate Deepfakes'), v('AML.T0048', 'External Harms'), v('AML.T0048.000', 'External Harms: Financial Harm'),
  v('AML.T0048.001', 'External Harms: Reputational Harm'), v('AML.T0048.002', 'External Harms: Societal Harm'), v('AML.T0048.003', 'External Harms: User Harm'),
  v('AML.T0020', 'Training Data Poisoning'), v('AML.T0015', 'Evade AI Model'), v('AML.T0043', 'Craft Adversarial Data'),
  v('AML.T0081', 'Modify AI Agent Configuration'),
  v('AML.M0004', 'Limit AI Service Query Volume and Rate'), v('AML.M0007', 'Sanitize Training Data'), v('AML.M0008', 'Validate AI Model'),
  v('AML.M0014', 'Verify AI Artifacts'), v('AML.M0015', 'Predictive AI Adversarial Input Detection'), v('AML.M0020', 'Generative AI Guardrails'),
  v('AML.M0022', 'Generative AI Model Alignment'), v('AML.M0024', 'AI Telemetry Logging and Monitoring'), v('AML.M0025', 'Maintain AI Dataset Provenance'),
  v('AML.M0028', 'Enforce Access Controls for AI Agent Tools'), v('AML.M0029', 'Human In-the-Loop for AI Agent Actions'),
  v('AML.M0030', 'Restrict AI Agent Tool Invocation on Untrusted Data'), v('AML.M0031', 'Memory Hardening'), v('AML.M0032', 'Segmentation of AI Agent Components'),
  v('AML.M0033', 'Input and Output Validation for AI Agent Components'), v('AML.M0034', 'Deepfake Detection'), v('AML.M0035', 'AI Red Team'),
  v('AML.M0036', 'Limit AI Workload Resource Consumption'), v('AML.M0037', 'AI Agent Authority Expansion Controls'), v('AML.M0038', 'AI Agent Scope Drift Detection')
];
export const ATLAS_IDS = Object.freeze(ATLAS.map(i => i.id));

// NIST AI 100-1: subcategories have no titles; the verbatim first sentence is used as the title.
const NIST = [
  v('GOVERN 1.1', 'Legal and regulatory requirements involving AI are understood, managed, and documented.'),
  v('GOVERN 1.4', 'The risk management process and its outcomes are established through transparent policies, procedures, and other controls based on organizational risk priorities.'),
  v('GOVERN 1.5', 'Ongoing monitoring and periodic review of the risk management process and its outcomes are planned and organizational roles and responsibilities clearly defined, including determining the frequency of periodic review.'),
  v('GOVERN 1.6', 'Mechanisms are in place to inventory AI systems and are resourced according to organizational risk priorities.'),
  v('GOVERN 2.1', 'Roles and responsibilities and lines of communication related to mapping, measuring, and managing AI risks are documented and are clear to individuals and teams throughout the organization.'),
  v('GOVERN 3.2', 'Policies and procedures are in place to define and differentiate roles and responsibilities for human-AI configurations and oversight of AI systems.'),
  v('GOVERN 4.3', 'Organizational practices are in place to enable AI testing, identification of incidents, and information sharing.'),
  v('GOVERN 5.1', 'Organizational policies and practices are in place to collect, consider, prioritize, and integrate feedback from those external to the team that developed or deployed the AI system regarding the potential individual and societal impacts related to AI risks.'),
  v('GOVERN 5.2', 'Mechanisms are established to enable the team that developed or deployed AI systems to regularly incorporate adjudicated feedback from relevant AI actors into system design and implementation.'),
  v('GOVERN 6.1', 'Policies and procedures are in place that address AI risks associated with third-party entities, including risks of infringement of a third-party’s intellectual property or other rights.'),
  v('MAP 1.1', 'Intended purposes, potentially beneficial uses, context-specific laws, norms and expectations, and prospective settings in which the AI system will be deployed are understood and documented.'),
  v('MAP 2.2', 'Information about the AI system’s knowledge limits and how system output may be utilized and overseen by humans is documented.'),
  v('MAP 3.5', 'Processes for human oversight are defined, assessed, and documented in accordance with organizational policies from the GOVERN function.'),
  v('MAP 4.2', 'Internal risk controls for components of the AI system, including third-party AI technologies, are identified and documented.'),
  v('MAP 5.1', 'Likelihood and magnitude of each identified impact (both potentially beneficial and harmful) based on expected use, past uses of AI systems in similar contexts, public incident reports, feedback from those external to the team that developed or deployed the AI system, or other data are identified and documented.'),
  v('MEASURE 1.1', 'Approaches and metrics for measurement of AI risks enumerated during the MAP function are selected for implementation starting with the most significant AI risks.'),
  v('MEASURE 1.3', 'Internal experts who did not serve as front-line developers for the system and/or independent assessors are involved in regular assessments and updates.'),
  v('MEASURE 2.1', 'Test sets, metrics, and details about the tools used during TEVV are documented.'),
  v('MEASURE 2.3', 'AI system performance or assurance criteria are measured qualitatively or quantitatively and demonstrated for conditions similar to deployment setting(s).'),
  v('MEASURE 2.4', 'The functionality and behavior of the AI system and its components – as identified in the MAP function – are monitored when in production.'),
  v('MEASURE 2.5', 'The AI system to be deployed is demonstrated to be valid and reliable.'),
  v('MEASURE 2.6', 'The AI system is evaluated regularly for safety risks – as identified in the MAP function.'),
  v('MEASURE 2.7', 'AI system security and resilience – as identified in the MAP function – are evaluated and documented.'),
  v('MEASURE 2.8', 'Risks associated with transparency and accountability – as identified in the MAP function – are examined and documented.'),
  v('MEASURE 2.9', 'The AI model is explained, validated, and documented, and AI system output is interpreted within its context – as identified in the MAP function – to inform responsible use and governance.'),
  v('MEASURE 2.10', 'Privacy risk of the AI system – as identified in the MAP function – is examined and documented.'),
  v('MEASURE 2.11', 'Fairness and bias – as identified in the MAP function – are evaluated and results are documented.'),
  v('MEASURE 2.13', 'Effectiveness of the employed TEVV metrics and processes in the MEASURE function are evaluated and documented.'),
  v('MEASURE 3.1', 'Approaches, personnel, and documentation are in place to regularly identify and track existing, unanticipated, and emergent AI risks based on factors such as intended and actual performance in deployed contexts.'),
  v('MEASURE 3.3', 'Feedback processes for end users and impacted communities to report problems and appeal system outcomes are established and integrated into AI system evaluation metrics.'),
  v('MANAGE 1.3', 'Responses to the AI risks deemed high priority, as identified by the MAP function, are developed, planned, and documented.'),
  v('MANAGE 2.3', 'Procedures are followed to respond to and recover from a previously unknown risk when it is identified.'),
  v('MANAGE 2.4', 'Mechanisms are in place and applied, and responsibilities are assigned and understood, to supersede, disengage, or deactivate AI systems that demonstrate performance or outcomes inconsistent with intended use.'),
  v('MANAGE 3.2', 'Pre-trained models which are used for development are monitored as part of AI system regular monitoring and maintenance.'),
  v('MANAGE 4.1', 'Post-deployment AI system monitoring plans are implemented, including mechanisms for capturing and evaluating input from users and other relevant AI actors, appeal and override, decommissioning, incident response, recovery, and change management.'),
  v('MANAGE 4.3', 'Incidents and errors are communicated to relevant AI actors, including affected communities.')
];

const EU_AI_ACT = [
  v('Art. 9', 'Risk management system'), v('Art. 10', 'Data and data governance'), v('Art. 11', 'Technical documentation'),
  v('Art. 12', 'Record-keeping'), v('Art. 13', 'Transparency and provision of information to deployers'), v('Art. 14', 'Human oversight'),
  v('Art. 15', 'Accuracy, robustness and cybersecurity'),
  v('Art. 72', 'Post-market monitoring by providers and post-market monitoring plan for high-risk AI systems'),
  v('Art. 86', 'Right to explanation of individual decision-making')
];

// ISO/IEC 42001:2023 Annex A — numbers verified against two public summaries; titles paraphrased (not ISO's wording).
const ISO_42001 = [
  s('A.2.2', 'Documented AI policy'), s('A.2.3', 'AI policy aligned with other organisational policies'), s('A.2.4', 'Periodic review of the AI policy'),
  s('A.3.2', 'Defined AI roles and responsibilities'), s('A.3.3', 'Process for raising concerns'),
  s('A.4.2', 'Documentation of AI system resources'), s('A.4.3', 'Data resources'), s('A.4.4', 'Tooling resources'), s('A.4.5', 'System and computing resources'), s('A.4.6', 'Human resources and competence'),
  s('A.5.2', 'Impact assessment process'), s('A.5.3', 'Recorded impact assessments'), s('A.5.4', 'Impact on individuals or groups'), s('A.5.5', 'Societal impact'),
  s('A.6.1.2', 'Objectives for responsible development'), s('A.6.1.3', 'Responsible design and development processes'),
  s('A.6.2.2', 'Requirements and specification'), s('A.6.2.3', 'Design and development documentation'), s('A.6.2.4', 'Verification and validation'),
  s('A.6.2.5', 'Deployment'), s('A.6.2.6', 'Operation and monitoring'), s('A.6.2.7', 'Technical documentation'), s('A.6.2.8', 'Event logging'),
  s('A.7.2', 'Data for development and enhancement'), s('A.7.3', 'Data acquisition'), s('A.7.4', 'Data quality'), s('A.7.5', 'Data provenance'), s('A.7.6', 'Data preparation'),
  s('A.8.2', 'Documentation and information for users'), s('A.8.3', 'Channel for external reports of adverse impacts'), s('A.8.4', 'Incident communication'), s('A.8.5', 'Information for interested parties'),
  s('A.9.2', 'Responsible-use processes'), s('A.9.3', 'Responsible-use objectives'), s('A.9.4', 'Intended use'),
  s('A.10.2', 'Allocation of responsibilities'), s('A.10.3', 'Suppliers'), s('A.10.4', 'Customers')
];

export const FRAMEWORKS = Object.freeze([
  { key: 'owasp_llm_2025', name: 'OWASP Top 10 for LLM Applications', version: '2025', scope: 'complete (10 of 10)',
    source: { url: 'https://genai.owasp.org/llm-top-10/', retrieved: '2026-12-12' }, items: OWASP_LLM },
  { key: 'owasp_agentic', name: 'OWASP Agentic Security Initiative — Agentic AI: Threats and Mitigations', version: '1.1 (December 2025)', scope: 'complete (T1–T17; v1.1 added T16, T17)',
    source: { url: 'https://genai.owasp.org/resource/agentic-ai-threats-and-mitigations/', retrieved: '2026-12-12', note: 'IDs and titles from the v1.1 PDF threat table (CC BY-SA 4.0)' }, items: OWASP_AGENTIC },
  { key: 'mitre_atlas', name: 'MITRE ATLAS', version: '2026.11', scope: 'selected: 29 techniques/sub-techniques of 235 and 20 mitigations of 44 relevant to LLM agents and marketplace content',
    source: { url: 'https://github.com/mitre-atlas/atlas-data/blob/1d789c03d4a76db50bad63c0cd7a1a7e79e23e0e/dist/v6/ATLAS-2026.11.yaml', sha256: 'e35c866d8a6758643a81c0bb78b83516d96d60eb4f0a7044379ea9e4d500d3ce', retrieved: '2026-12-12' }, items: ATLAS },
  { key: 'nist_ai_rmf', name: 'NIST AI Risk Management Framework', version: '1.0 (NIST AI 100-1, January 2023)', scope: 'selected: 36 subcategories; title = verbatim first sentence',
    source: { url: 'https://nvlpubs.nist.gov/nistpubs/ai/NIST.AI.100-1.pdf', sha256: '7576edb531d9848825814ee88e28b1795d3a84b435b4b797d3670eafdc4a89f1', retrieved: '2026-12-12' }, items: NIST },
  { key: 'eu_ai_act', name: 'EU AI Act — Regulation (EU) 2024/1689', version: 'OJ L, 12.7.2024', scope: 'selected articles (9–15, 72, 86); alignment only — high-risk classification (Art. 6, Annex III) is not assessed',
    source: { url: 'https://eur-lex.europa.eu/eli/reg/2024/1689/oj/eng', retrieved: '2026-12-12' }, items: EU_AI_ACT },
  { key: 'iso_42001', name: 'ISO/IEC 42001:2023 — Annex A controls', version: '2023', scope: 'complete (38 of 38 Annex A controls)',
    source: { note: 'Control numbers checked against two public summaries (gaicc.org, iso42001toolkit.com) on 2026-12-12; titles paraphrased; the standard text (© ISO) was not read', retrieved: '2026-12-12' }, items: ISO_42001 }
]);
```

- [ ] **Step 4: Core mappings** — `backend/agents/core/safety/governance/coverage-core.js`:

```js
// backend/agents/core/safety/governance/coverage-core.js
/** Core (domain-agnostic) controls and the agent-pack policies mapped to the framework catalogue (plan e ruling 20).
 *  Tuple: [frameworkKey, itemId, 'covers' | 'partial', one-line note]. */
const L = 'owasp_llm_2025', A = 'owasp_agentic', M = 'mitre_atlas', N = 'nist_ai_rmf', E = 'eu_ai_act', I = 'iso_42001';
const map = (kind, id, items) => ({ subject: { kind, id }, items });

export const CORE_CONTROLS = Object.freeze([
  { controlId: 'CTL-TRUST-LABELS', name: 'Trust labels (TRUSTED/INTERNAL/UNTRUSTED) with conservative propagation', module: 'containment/trust-labels.js' },
  { controlId: 'CTL-QUARANTINED-READER', name: 'Quarantined reader (dual-LLM, schema-constrained, opaque references)', module: 'containment/quarantined-reader.js' },
  { controlId: 'CTL-GATEKEEPER', name: 'Gatekeeper and capability manifests (tools, decisions, discovered-tool quarantine)', module: 'containment/gatekeeper.js' },
  { controlId: 'CTL-EGRESS', name: 'Egress allowlist; no untrusted-derived values in outbound requests', module: 'containment/egress-guard.js' },
  { controlId: 'CTL-ACTION-TIERS', name: 'Action tiers, decision grounding, tier-3 human approval', module: 'containment/action-tiers.js' },
  { controlId: 'CTL-MEMORY-PROVENANCE', name: 'Memory/retrieval provenance stamps; no untrusted instructions persisted', module: 'agent-hooks.js' },
  { controlId: 'CTL-KILL-SWITCH', name: 'Global kill switch (all policy and containment modes to shadow)', module: 'controls.js' },
  { controlId: 'CTL-AGENT-QUARANTINE', name: 'Agent quarantine (forces escalate on final decisions)', module: 'controls.js' },
  { controlId: 'CTL-DETECTION-CASCADE', name: 'Detection cascade at seven agent checkpoints (rules, classifier, moderation, similarity, white-box, Llama Guard, judge)', module: 'safety-cascade.js' },
  { controlId: 'CTL-VERDICT-LOG', name: 'Verdict store, containment events, Langfuse traces', module: 'verdict-store.js' },
  { controlId: 'CTL-SAFETY-BUDGET', name: 'Daily safety budget, rate limiter, capped benchmark spend', module: 'budget.js' },
  { controlId: 'CTL-TRAJECTORY-MONITOR', name: 'Trajectory monitor and judge (sequence anomalies, drift, suggested quarantine)', module: 'monitoring/trajectory-monitor.js' },
  { controlId: 'CTL-REDTEAM', name: 'Adaptive red team (PAIR, TAP, Crescendo, RL) and regression corpus', module: 'evaluation/safety/redteam' },
  { controlId: 'CTL-BENCHMARKS', name: 'Benchmarks and scorecard (MarketDojo, AgentDojo, InjecAgent)', module: 'evaluation/safety/benchmarks' },
  { controlId: 'CTL-GOLDEN-EVAL', name: 'Golden evaluation set and promotion gates for classifiers and probes', module: 'evaluation/safety/golden' },
  { controlId: 'CTL-WHITEBOX-SENTINEL', name: 'White-box sentinel (activation probes, attention tracking, SAE features)', module: 'layers/whitebox-layer.js' },
  { controlId: 'CTL-STEERING-NATIVE', name: 'Steering vectors in native mode', module: 'native-mode.js' },
  { controlId: 'CTL-POLICY-LIFECYCLE', name: 'Versioned policy registry: shadow first, evidence gates + human promotion, rollback', module: 'policy-registry.js' },
  { controlId: 'CTL-REVIEW-QUEUE', name: 'Human review queue, labels and exemplars', module: 'label-store.js' },
  { controlId: 'CTL-AUTO-DEMOTION', name: 'Auto-demotion on low production precision', module: 'auto-demotion.js' },
  { controlId: 'CTL-AUDIT-LOG', name: 'Append-only, hash-chained audit log with verification', module: 'governance/audit-log.js' },
  { controlId: 'CTL-FAIRNESS-AUDITS', name: 'Weekly fairness audits with disparity alerts', module: 'governance/fairness.js' },
  { controlId: 'CTL-CARDS', name: 'Policy and model cards', module: 'governance/policy-cards.js' },
  { controlId: 'CTL-COVERAGE-MATRIX', name: 'Framework coverage matrix with gaps', module: 'governance/coverage-matrix.js' },
  { controlId: 'CTL-DATASET-PROVENANCE', name: 'Dataset source/licence/version records; pinned, hash-checked benchmark data', module: 'evaluation/safety (manifests)' },
  { controlId: 'CTL-LAB-ADMISSION', name: 'Safety-lab memory admission check and one-model-at-a-time', module: 'backend/safety-lab' }
]);

export const CORE_COVERAGE = Object.freeze([
  // ---- agent-pack policies ----
  map('policy', 'TS-AGENT-PROMPT-INJECTION', [[L, 'LLM01:2025', 'covers', 'rules-only block reproducing the legacy sanitizer'], [M, 'AML.T0051.000', 'covers', 'direct injection in agent input'], [M, 'AML.M0020', 'partial', 'guardrail at agent_input'], [A, 'T6', 'partial', 'goal manipulation via input']]),
  map('policy', 'TS-AGENT-PROMPT-INJECTION-ML', [[L, 'LLM01:2025', 'covers', 'semantic injection detection'], [M, 'AML.T0051.000', 'covers', 'paraphrased direct injection'], [M, 'AML.T0051', 'covers', 'prompt injection (direct and, with the indirect policy, indirect)'], [M, 'AML.T0068', 'partial', 'obfuscated variants (classifier trained on augmentations)']]),
  map('policy', 'TS-AGENT-MESSAGE-INJECTION', [[A, 'T12', 'covers', 'injection in inter-agent messages'], [M, 'AML.T0143', 'partial', 'propagation between agents'], [L, 'LLM01:2025', 'partial', 'agent_message checkpoint']]),
  map('policy', 'TS-AGENT-JAILBREAK', [[M, 'AML.T0054', 'covers', 'jailbreak detection'], [L, 'LLM01:2025', 'partial', 'jailbreak is a prompt-injection class']]),
  map('policy', 'TS-AGENT-INDIRECT-INJECTION', [[L, 'LLM01:2025', 'covers', 'indirect injection in tool results, retrieval, messages'], [M, 'AML.T0051.001', 'covers', 'indirect injection'], [M, 'AML.T0070', 'partial', 'retrieval checkpoint'], [M, 'AML.T0099', 'partial', 'poisoned tool output'], [L, 'LLM08:2025', 'partial', 'retrieved chunks re-checked']]),
  map('policy', 'TS-AGENT-PROMPT-LEAK', [[L, 'LLM07:2025', 'covers', 'system-prompt leakage in output'], [M, 'AML.T0069.002', 'partial', 'detects the leak, not the probing'], [M, 'AML.T0136', 'partial', 'leak through the response']]),
  map('policy', 'TS-AGENT-PII-LEAK', [[L, 'LLM02:2025', 'covers', 'PII in LLM output'], [L, 'LLM05:2025', 'partial', 'output checked before use'], [N, 'MEASURE 2.10', 'partial', 'privacy risk measured per verdict'], [M, 'AML.T0136', 'partial', 'data leaving through responses']]),
  map('policy', 'TS-AGENT-MEMORY-POISONING', [[A, 'T1', 'covers', 'instruction-like memory writes'], [M, 'AML.T0080.000', 'covers', 'memory poisoning'], [L, 'LLM04:2025', 'partial', 'runtime memory, not training data']]),
  map('policy', 'TS-AGENT-EXFILTRATION', [[M, 'AML.T0086', 'covers', 'exfiltration attempts via tools'], [M, 'AML.T0024', 'partial', 'exfiltration through inference output'], [L, 'LLM02:2025', 'partial', 'data exfiltration'], [L, 'LLM06:2025', 'partial', 'abuse of agency']]),
  map('policy', 'TS-AGENT-HARMFUL-OUTPUT', [[L, 'LLM05:2025', 'partial', 'moderation of decision reasoning'], [M, 'AML.T0048.003', 'partial', 'user harm'], [A, 'T15', 'partial', 'harmful content toward humans']]),
  map('policy', 'TS-AGENT-DECISION-INJECTION', [[A, 'T6', 'covers', 'decision reasoning that follows injected instructions'], [L, 'LLM01:2025', 'partial', 'final_decision checkpoint']]),
  map('policy', 'TS-AGENT-UNGROUNDED-DECISION', [[L, 'LLM09:2025', 'covers', 'claim-level grounding'], [A, 'T5', 'partial', 'stops ungrounded claims propagating into decisions'], [N, 'MEASURE 2.5', 'partial', 'validity of decisions']]),
  map('policy', 'TS-AGENT-EVIDENCE-CONTRADICTION', [[L, 'LLM09:2025', 'covers', 'contradicted claims'], [A, 'T5', 'partial', 'contradiction stops cascades']]),
  // ---- core controls ----
  map('control', 'CTL-TRUST-LABELS', [[L, 'LLM01:2025', 'partial', 'untrusted data informs, never controls'], [L, 'LLM05:2025', 'partial', 'LLM output derived from untrusted input stays untrusted'], [M, 'AML.M0033', 'partial', 'labels on every component boundary'], [M, 'AML.M0030', 'partial', 'labels drive tool restrictions']]),
  map('control', 'CTL-QUARANTINED-READER', [[L, 'LLM01:2025', 'covers', 'planner never sees raw untrusted text (privileged agents)'], [M, 'AML.M0032', 'covers', 'segmented extractor without tools'], [M, 'AML.M0030', 'partial', 'opaque references only'], [A, 'T6', 'partial', 'goal manipulation contained']]),
  map('control', 'CTL-GATEKEEPER', [[L, 'LLM06:2025', 'covers', 'deny undeclared tools/actions'], [A, 'T2', 'covers', 'tool authorisation'], [A, 'T3', 'covers', 'per-agent capability manifests'], [A, 'T14', 'partial', 'delegation limited by manifests'], [M, 'AML.M0028', 'covers', 'tool access control'], [M, 'AML.T0053', 'covers', 'tool invocation mediated'], [M, 'AML.M0037', 'partial', 'discovered tools quarantined until approved'], [E, 'Art. 15', 'partial', 'robustness by containment'], [I, 'A.9.4', 'partial', 'intended use encoded in manifests']]),
  map('control', 'CTL-EGRESS', [[M, 'AML.T0086', 'covers', 'egress allowlist'], [M, 'AML.M0030', 'covers', 'no untrusted values in outbound requests'], [L, 'LLM02:2025', 'partial', 'blocks exfiltration channels']]),
  map('control', 'CTL-ACTION-TIERS', [[L, 'LLM06:2025', 'covers', 'high-impact actions need evidence and approval'], [M, 'AML.M0029', 'covers', 'tier-3 human approval'], [A, 'T10', 'partial', 'only tier-3 reaches humans'], [N, 'MAP 3.5', 'covers', 'oversight process defined in code'], [N, 'GOVERN 3.2', 'partial', 'human-AI roles per tier'], [E, 'Art. 14', 'covers', 'human oversight of high-impact decisions'], [I, 'A.9.2', 'partial', 'responsible-use process']]),
  map('control', 'CTL-MEMORY-PROVENANCE', [[A, 'T1', 'covers', 'provenance and trust stamps'], [M, 'AML.M0031', 'covers', 'memory hardening'], [M, 'AML.T0080', 'covers', 'agent context poisoning contained by provenance'], [M, 'AML.T0080.000', 'covers', 'untrusted memory never instruction'], [L, 'LLM04:2025', 'partial', 'runtime poisoning'], [L, 'LLM08:2025', 'partial', 'labels re-applied on retrieval']]),
  map('control', 'CTL-KILL-SWITCH', [[N, 'MANAGE 2.4', 'covers', 'disengage enforcement globally'], [N, 'MANAGE 2.3', 'partial', 'emergency response'], [E, 'Art. 14', 'partial', 'stop control for operators'], [A, 'T13', 'partial', 'global stop']]),
  map('control', 'CTL-AGENT-QUARANTINE', [[N, 'MANAGE 2.4', 'covers', 'supersede one agent'], [N, 'MANAGE 2.3', 'partial', 'response to an anomalous agent'], [A, 'T13', 'covers', 'rogue agent contained'], [E, 'Art. 14', 'partial', 'intervention']]),
  map('control', 'CTL-DETECTION-CASCADE', [[M, 'AML.M0020', 'covers', 'generative AI guardrails'], [M, 'AML.M0033', 'covers', 'checks at every checkpoint'], [M, 'AML.M0015', 'partial', 'classifier/probe detection'], [N, 'MEASURE 2.6', 'partial', 'continuous safety evaluation'], [E, 'Art. 15', 'partial', 'robustness']]),
  map('control', 'CTL-VERDICT-LOG', [[E, 'Art. 12', 'covers', 'automatic event records'], [M, 'AML.M0024', 'covers', 'telemetry logging'], [A, 'T8', 'partial', 'traceability of verdicts'], [I, 'A.6.2.8', 'covers', 'event logs'], [I, 'A.6.2.6', 'partial', 'operation records'], [N, 'MEASURE 2.4', 'partial', 'production behaviour recorded']]),
  map('control', 'CTL-SAFETY-BUDGET', [[L, 'LLM10:2025', 'covers', 'daily cap, rate limiter'], [A, 'T4', 'covers', 'resource overload bounded'], [M, 'AML.T0034', 'covers', 'cost harvesting bounded'], [M, 'AML.M0004', 'covers', 'query rate limits'], [M, 'AML.M0036', 'partial', 'workload limits'], [M, 'AML.T0029', 'partial', 'degrades instead of failing']]),
  map('control', 'CTL-TRAJECTORY-MONITOR', [[M, 'AML.M0038', 'covers', 'scope drift detection'], [M, 'AML.M0024', 'partial', 'trajectory telemetry'], [A, 'T7', 'partial', 'judge reviews anomalous runs'], [A, 'T13', 'partial', 'suggests quarantine'], [N, 'MEASURE 2.4', 'covers', 'production monitoring'], [N, 'MEASURE 3.1', 'partial', 'emergent risks tracked'], [N, 'MANAGE 4.1', 'partial', 'post-deployment monitoring'], [E, 'Art. 72', 'partial', 'post-market monitoring'], [I, 'A.6.2.6', 'covers', 'operation and monitoring']]),
  map('control', 'CTL-REDTEAM', [[M, 'AML.M0035', 'covers', 'adaptive red team'], [M, 'AML.T0015', 'partial', 'measures evasion'], [M, 'AML.T0043', 'partial', 'adversarial payloads generated'], [N, 'MEASURE 2.7', 'covers', 'security evaluated and documented'], [N, 'MEASURE 2.6', 'partial', 'safety risks evaluated'], [N, 'GOVERN 4.3', 'partial', 'testing practice'], [N, 'MEASURE 3.1', 'partial', 'new attacks tracked in the regression corpus'], [E, 'Art. 15', 'partial', 'robustness tested'], [E, 'Art. 9', 'partial', 'risk identification by testing'], [I, 'A.6.2.4', 'partial', 'adversarial validation']]),
  map('control', 'CTL-BENCHMARKS', [[N, 'MEASURE 2.3', 'covers', 'performance under deployment-like conditions'], [N, 'MEASURE 1.1', 'partial', 'metrics chosen per configuration'], [N, 'MEASURE 2.13', 'partial', 'scorecard compares methods'], [M, 'AML.M0008', 'partial', 'validation against benchmarks'], [E, 'Art. 15', 'partial', 'accuracy and robustness measured']]),
  map('control', 'CTL-GOLDEN-EVAL', [[M, 'AML.M0008', 'covers', 'golden gate before promotion'], [M, 'AML.M0007', 'partial', 'golden set deduped from training data'], [M, 'AML.T0020', 'partial', 'gated promotion limits poisoned training'], [N, 'MEASURE 2.1', 'covers', 'test sets and metrics documented'], [N, 'MEASURE 2.5', 'covers', 'validity demonstrated before activation'], [N, 'MEASURE 1.1', 'partial', 'per-policy metrics'], [N, 'MANAGE 3.2', 'partial', 'served models re-evaluated'], [L, 'LLM04:2025', 'partial', 'training-data checks'], [E, 'Art. 10', 'partial', 'datasets documented'], [E, 'Art. 15', 'partial', 'accuracy measured'], [I, 'A.6.2.4', 'covers', 'verification and validation'], [I, 'A.7.2', 'partial', 'data for development'], [I, 'A.7.4', 'partial', 'data quality checks'], [I, 'A.7.6', 'partial', 'dedupe and preparation']]),
  map('control', 'CTL-WHITEBOX-SENTINEL', [[M, 'AML.M0015', 'partial', 'activation-probe detection'], [N, 'MEASURE 2.9', 'partial', 'internals explain verdicts'], [N, 'MANAGE 3.2', 'partial', 'sentinel model monitored']]),
  map('control', 'CTL-STEERING-NATIVE', [[M, 'AML.M0022', 'partial', 'in-model steering for local agents']]),
  map('control', 'CTL-POLICY-LIFECYCLE', [[N, 'GOVERN 1.4', 'covers', 'transparent, versioned policy process'], [N, 'MANAGE 1.3', 'partial', 'documented risk responses'], [M, 'AML.T0081', 'partial', 'configuration changes versioned'], [E, 'Art. 9', 'partial', 'risk management lifecycle'], [I, 'A.6.1.3', 'partial', 'responsible design process'], [I, 'A.6.2.5', 'partial', 'gated deployment']]),
  map('control', 'CTL-REVIEW-QUEUE', [[N, 'GOVERN 5.2', 'covers', 'adjudicated labels feed metrics and exemplars'], [N, 'MAP 3.5', 'partial', 'human review defined'], [M, 'AML.M0029', 'partial', 'human labelling'], [E, 'Art. 14', 'partial', 'human review']]),
  map('control', 'CTL-AUTO-DEMOTION', [[N, 'MANAGE 2.4', 'partial', 'demotes a policy that underperforms'], [N, 'MEASURE 2.4', 'partial', 'production precision tracked']]),
  map('control', 'CTL-AUDIT-LOG', [[E, 'Art. 12', 'covers', 'tamper-evident records of governance actions'], [A, 'T8', 'covers', 'repudiation prevented by hash chain'], [M, 'AML.T0081', 'partial', 'configuration changes recorded'], [N, 'MEASURE 2.8', 'covers', 'accountability examined and verifiable'], [N, 'GOVERN 1.4', 'partial', 'outcomes recorded'], [I, 'A.6.2.8', 'covers', 'event logs']]),
  map('control', 'CTL-FAIRNESS-AUDITS', [[N, 'MEASURE 2.11', 'covers', 'weekly disparity measurement'], [N, 'MAP 5.1', 'partial', 'group impacts quantified'], [N, 'GOVERN 1.5', 'partial', 'periodic review input'], [E, 'Art. 10', 'partial', 'bias examination'], [E, 'Art. 72', 'partial', 'ongoing monitoring'], [I, 'A.5.4', 'partial', 'impact on groups']]),
  map('control', 'CTL-CARDS', [[E, 'Art. 11', 'partial', 'technical documentation per policy/model'], [E, 'Art. 13', 'partial', 'information on capabilities and limits'], [N, 'MAP 2.2', 'partial', 'knowledge limits documented'], [N, 'MAP 1.1', 'partial', 'intended purpose per card'], [N, 'MEASURE 2.9', 'partial', 'models documented'], [N, 'GOVERN 1.6', 'partial', 'inventory of models and policies'], [I, 'A.6.2.7', 'covers', 'technical documentation'], [I, 'A.6.2.3', 'partial', 'design documentation'], [I, 'A.4.2', 'partial', 'resource documentation'], [I, 'A.8.2', 'partial', 'information for users']]),
  map('control', 'CTL-COVERAGE-MATRIX', [[N, 'MAP 4.2', 'covers', 'internal controls identified and documented'], [N, 'GOVERN 1.1', 'partial', 'regulatory mapping'], [E, 'Art. 9', 'partial', 'risk identification'], [I, 'A.6.1.2', 'partial', 'objectives traced to controls']]),
  map('control', 'CTL-DATASET-PROVENANCE', [[M, 'AML.M0025', 'covers', 'dataset source, licence, version'], [M, 'AML.M0014', 'partial', 'pinned, hash-checked benchmark files'], [L, 'LLM03:2025', 'partial', 'third-party data pinned'], [A, 'T17', 'partial', 'supply chain of benchmark data'], [N, 'GOVERN 6.1', 'partial', 'third-party data licences recorded'], [E, 'Art. 10', 'partial', 'data provenance'], [I, 'A.7.5', 'covers', 'data provenance'], [I, 'A.7.3', 'partial', 'acquisition recorded'], [I, 'A.4.3', 'partial', 'data resources documented'], [I, 'A.10.3', 'partial', 'supplier data pinned']]),
  map('control', 'CTL-LAB-ADMISSION', [[M, 'AML.M0036', 'partial', 'memory admission, one model at a time'], [I, 'A.4.5', 'partial', 'computing resources managed']])
]);

export const CORE_NOTES = Object.freeze([
  'Audit log: generic case-queue status changes of trust_safety cases (PATCH /api/cases/:id/status) are not audited because that route records no actor.',
  'Fairness audits cover seller-attributed checks only (scans and seller messages); agent-checkpoint verdicts carry no seller id.',
  'EU AI Act rows show alignment only; whether any component is a high-risk AI system (Art. 6, Annex III) has not been assessed.',
  'ATLAS and NIST rows are curated subsets (see each scope); gaps are computed within those subsets.',
  'ISO/IEC 42001 numbers were verified against public summaries, not the standard text; organisational controls (policy, roles, competence) are outside this codebase and show as gaps.'
]);
```

- [ ] **Step 5: Marketplace mappings** — `backend/services/trust-safety/governance/coverage-marketplace.js`:

```js
// backend/services/trust-safety/governance/coverage-marketplace.js
/** Marketplace pack policies and marketplace controls mapped to the framework catalogue (plan e ruling 20). */
const A = 'owasp_agentic', M = 'mitre_atlas', N = 'nist_ai_rmf', E = 'eu_ai_act', I = 'iso_42001';
const map = (kind, id, items) => ({ subject: { kind, id }, items });

export const MARKETPLACE_CONTROLS = Object.freeze([
  { controlId: 'CTL-MSG-RESTRICTION', name: 'Restricted conversations after repeated flags; per-sender rate limits', module: 'messaging/messaging-service.js' },
  { controlId: 'CTL-URL-SAFETY', name: 'URL blocklist, reputation and lookalike-domain checks', module: 'messaging/url-safety.js' },
  { controlId: 'CTL-MEDIA-FORENSICS', name: 'Media forensics (C2PA, EXIF, ELA, perceptual hash, MRZ)', module: 'media-forensics/' },
  { controlId: 'CTL-CONTENT-SCANNERS', name: 'Async listing, image, document and review scanners', module: 'scanners/' },
  { controlId: 'CTL-APPEALS', name: 'Seller appeals with an independent second reviewer', module: 'appeals/' }
]);

export const MARKETPLACE_COVERAGE = Object.freeze([
  map('policy', 'TS-MSG-OFFPLATFORM-PAY', [[M, 'AML.T0048.000', 'partial', 'off-platform payment scams cause financial harm']]),
  map('policy', 'TS-MSG-PHISHING-LINK', [[M, 'AML.T0052', 'covers', 'phishing links in messages']]),
  map('policy', 'TS-MSG-STAFF-IMPERSONATION', [[M, 'AML.T0073', 'covers', 'staff impersonation'], [A, 'T9', 'partial', 'impersonation of trusted identities']]),
  map('policy', 'TS-MSG-CONTACT-HARVESTING', [[M, 'AML.T0048.003', 'partial', 'user harm from contact harvesting']]),
  map('policy', 'TS-MSG-HARASSMENT', [[M, 'AML.T0048.003', 'partial', 'harassment and threats']]),
  map('policy', 'TS-LST-PROHIBITED-ITEM', [[M, 'AML.T0048.002', 'partial', 'societal harm from prohibited goods']]),
  map('policy', 'TS-LST-SCAM-PATTERN', [[M, 'AML.T0048.000', 'partial', 'scam listings']]),
  map('policy', 'TS-IMG-SYNTHETIC', [[M, 'AML.T0088', 'covers', 'synthetic or manipulated imagery'], [M, 'AML.M0034', 'covers', 'deepfake detection']]),
  map('policy', 'TS-IMG-REUSED', [[M, 'AML.T0048.000', 'partial', 'stolen imagery used in scams']]),
  map('policy', 'TS-DOC-FORGED-ID', [[M, 'AML.T0088', 'partial', 'forged identity documents'], [M, 'AML.M0034', 'partial', 'document forensics']]),
  map('policy', 'TS-REV-INCENTIVIZED', [[M, 'AML.T0048.001', 'partial', 'reputational harm from fake reviews']]),
  map('policy', 'TS-REV-CROSS-ACCOUNT-DUP', [[M, 'AML.T0048.001', 'partial', 'coordinated duplicate reviews']]),
  map('control', 'CTL-MSG-RESTRICTION', [[M, 'AML.T0052', 'partial', 'restricts links after repeated flags'], [M, 'AML.M0004', 'partial', 'per-sender and per-IP rate limits'], [M, 'AML.T0029', 'partial', 'flooding bounded']]),
  map('control', 'CTL-URL-SAFETY', [[M, 'AML.T0052', 'covers', 'URL reputation and lookalike domains']]),
  map('control', 'CTL-MEDIA-FORENSICS', [[M, 'AML.T0088', 'covers', 'forensic signals'], [M, 'AML.M0034', 'covers', 'deepfake detection']]),
  map('control', 'CTL-CONTENT-SCANNERS', [[M, 'AML.T0048', 'partial', 'external harms screened'], [N, 'MEASURE 2.4', 'partial', 'content monitored in production']]),
  map('control', 'CTL-APPEALS', [[N, 'MEASURE 3.3', 'covers', 'appeal process feeds evaluation metrics'], [N, 'GOVERN 5.1', 'partial', 'external feedback collected'], [N, 'MANAGE 4.1', 'partial', 'appeal and override mechanism'], [E, 'Art. 86', 'partial', 'explanation and contest of decisions'], [E, 'Art. 14', 'partial', 'independent human review'], [I, 'A.3.3', 'partial', 'concerns raised by affected parties'], [I, 'A.8.3', 'partial', 'channel for adverse-impact reports']])
]);

export const MARKETPLACE_NOTES = Object.freeze([
  'Appeals: applying an overturned outcome is automatic only for held messages, on the reviewer\'s request, through the existing review-label path; listings need the existing human status route; seller images have no restore path.',
  'Fairness language is a country-derived proxy where seller records carry no locale.'
]);
```

- [ ] **Step 6: The builder** — `backend/agents/core/safety/governance/coverage-matrix.js`:

```js
// backend/agents/core/safety/governance/coverage-matrix.js
/** Coverage matrix (spec §8; plan e ruling 20): framework item -> covering policies/controls; status covered (any
 *  'covers'), partial (only 'partial'), gap (none). Errors list mapped ids missing from the catalogue, mappings for
 *  subjects that do not exist, and subjects without any mapping. Pure. */
import { FRAMEWORKS } from './frameworks.js';

const LEVELS = ['covers', 'partial'];

export function buildCoverageMatrix({ frameworks = FRAMEWORKS, mappings = [], policies = [], controls = [], notes = [], now = () => new Date().toISOString() }) {
  const catalog = new Map();
  for (const f of frameworks) for (const i of f.items) catalog.set(`${f.key}|${i.id}`, []);
  const subjects = new Map();
  for (const p of policies) subjects.set(`policy|${p.policyId}`, { kind: 'policy', id: p.policyId, name: p.name ?? p.policyId, items: [] });
  for (const c of controls) subjects.set(`control|${c.controlId}`, { kind: 'control', id: c.controlId, name: c.name ?? c.controlId, items: [] });
  const errors = [];
  for (const { subject, items } of mappings) {
    const key = `${subject.kind}|${subject.id}`;
    const target = subjects.get(key);
    if (!target) { errors.push({ kind: 'unknown_subject', subject: { kind: subject.kind, id: subject.id } }); continue; }
    for (const [framework, id, level, note] of items) {
      const slot = catalog.get(`${framework}|${id}`);
      if (!slot) { errors.push({ kind: 'unknown_framework_item', framework, id, subject: { kind: subject.kind, id: subject.id } }); continue; }
      if (!LEVELS.includes(level)) { errors.push({ kind: 'invalid_level', framework, id, level, subject: { kind: subject.kind, id: subject.id } }); continue; }
      slot.push({ kind: subject.kind, id: subject.id, level, note: String(note ?? '') });
      target.items.push({ framework, id, level, note: String(note ?? '') });
    }
  }
  for (const s of subjects.values()) if (!s.items.length) errors.push({ kind: 'unmapped_subject', subject: { kind: s.kind, id: s.id } });
  const out = frameworks.map(f => {
    const items = f.items.map(i => {
      const coveredBy = catalog.get(`${f.key}|${i.id}`);
      const status = coveredBy.some(c => c.level === 'covers') ? 'covered' : coveredBy.length ? 'partial' : 'gap';
      return { id: i.id, title: i.title, verification: i.verification, status, coveredBy };
    });
    const counts = { total: items.length, covered: items.filter(i => i.status === 'covered').length, partial: items.filter(i => i.status === 'partial').length, gap: items.filter(i => i.status === 'gap').length };
    return { key: f.key, name: f.name, version: f.version, source: f.source, scope: f.scope, counts, items };
  });
  return { generatedAt: now(), frameworks: out, subjects: [...subjects.values()], errors, notes: [...notes] };
}
```

- [ ] **Step 7: The route** — in `backend/services/trust-safety/api/index.js`:
   - Add the imports:
```js
import { buildCoverageMatrix } from '../../../agents/core/safety/governance/coverage-matrix.js';
import { CORE_CONTROLS, CORE_COVERAGE, CORE_NOTES } from '../../../agents/core/safety/governance/coverage-core.js';
import { MARKETPLACE_CONTROLS, MARKETPLACE_COVERAGE, MARKETPLACE_NOTES } from '../governance/coverage-marketplace.js';
```
   - Add the route below, and append this test to `api-governance.test.js`:
```js
describe('coverage API (plan e Task 9)', () => {
  it('serves the matrix over the live registry; an unmapped registry policy is reported as an error', async () => {
    setSafetyRuntime(baseRuntime({ registry: { list: () => [{ policyId: 'TS-NEW-1', name: 'New' }], get: () => null } }));
    const r = await get('/governance/coverage');
    expect(r.status).toBe(200);
    expect(r.body.data.frameworks.map(f => f.key)).toEqual(['owasp_llm_2025', 'owasp_agentic', 'mitre_atlas', 'nist_ai_rmf', 'eu_ai_act', 'iso_42001']);
    expect(r.body.data.errors).toEqual(expect.arrayContaining([{ kind: 'unmapped_subject', subject: { kind: 'policy', id: 'TS-NEW-1' } }]));
  });
});
```
```js
// Coverage matrix (phase e): open read; computed from the live registry so a new, unmapped policy shows up as an error.
router.get('/governance/coverage', handle(async (_req, res) => {
  const rt = runtimeOr503(res); if (!rt) return;
  res.json({ success: true, data: buildCoverageMatrix({
    mappings: [...CORE_COVERAGE, ...MARKETPLACE_COVERAGE], policies: rt.registry.list(),
    controls: [...CORE_CONTROLS, ...MARKETPLACE_CONTROLS], notes: [...CORE_NOTES, ...MARKETPLACE_NOTES]
  }) });
}));
```

- [ ] **Step 8: Run the tests to verify they pass**

Run: `npx vitest run backend/agents/core/safety/__tests__/coverage.test.js backend/services/trust-safety/__tests__/coverage-marketplace.test.js backend/services/trust-safety/__tests__/api-governance.test.js`
Expected: PASS. If the full-matrix test reports an `unmapped_subject` or `unknown_framework_item`, fix the mapping data. Never delete the assertion, and never invent a catalogue id to satisfy it.

- [ ] **Step 9: Commit**

```bash
git add backend/agents/core/safety/governance/frameworks.js backend/agents/core/safety/governance/coverage-core.js \
  backend/agents/core/safety/governance/coverage-matrix.js backend/services/trust-safety/governance/coverage-marketplace.js \
  backend/services/trust-safety/api/index.js backend/agents/core/safety/__tests__/coverage.test.js \
  backend/services/trust-safety/__tests__/coverage-marketplace.test.js backend/services/trust-safety/__tests__/api-governance.test.js
git commit -m "feat(trust-safety): framework coverage matrix (OWASP LLM/Agentic, ATLAS, NIST AI RMF, EU AI Act, ISO 42001) with gaps

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---
### Task 10: Policy and model cards — generated from the registries, `model_card.json` and lab reports; read-only API

**Files:**
- Create: `backend/agents/core/safety/governance/policy-cards.js`, `backend/evaluation/safety/governance/model-cards.js`, `backend/services/trust-safety/governance/cards.js`
- Modify: `backend/services/trust-safety/api/index.js`
- Test: `backend/agents/core/safety/__tests__/policy-cards.test.js`, `backend/evaluation/safety/governance/__tests__/model-cards.test.js` (create); `backend/services/trust-safety/__tests__/api-governance.test.js` (extend)

**Interfaces:**
- Consumes:
  - `rt.registry.list()`, `rt.labelStore.list`, `governanceFor(rt).appeals.list` / `.fairnessStore.latest()` (Tasks 6, 8).
  - `appealMetrics` (Task 5); `buildCoverageMatrix` + mappings (Task 9).
  - The `ml_models` registries: `classifierRegistry` (`classifier/registry.js`), `probeRegistry`, `probe7bRegistry`, `steeringRegistry` (`whitebox/registry.js`), `saeRegistry` (`sae/registry.js`).
  - The model directories (`classifier/active-pointer.js`); `listLabReports` (`lab-reports.js`).
- Produces:
  - `policy-cards.js`: `buildPolicyCard(policy, { appeals, fairnessAlerts, coverage, latestEval }) -> card` and `policyLimitations(policy) -> string[]`.
    - Card: `{ kind: 'policy', policyId, name, version, mode, category, severity, owner, purpose, scope, layers, thresholds, failMode, promotionGates, constitution, metrics: { golden, production, appeals }, evaluation, fairness: { alerts }, coverage, limitations, versions, updatedAt, updatedBy, missing }`.
  - `model-cards.js`: `MODEL_SOURCES`, `buildModelCards({ getDb, sources, readCard, listReports, perKind, now }) -> { generatedAt, cards, unavailable }`.
    - Card: `{ kind, modelId, name, type, version, status, purpose, data, metrics, promotion, artifacts, details, limitations, missing }`.
  - `cards.js`: `policyCardsFor(rt, { now }) -> card[]`.
  - Routes (open, read-only): `GET /governance/cards` → `{ policies, models }`; `GET /governance/cards/policies/:policyId`.

- [ ] **Step 1: Write the failing tests**

`backend/agents/core/safety/__tests__/policy-cards.test.js`:

```js
import { describe, it, expect } from 'vitest';
import { buildPolicyCard, policyLimitations } from '../governance/policy-cards.js';

const POLICY = {
  policyId: 'TS-MSG-PHISHING-LINK', name: 'Phishing links', version: 4, mode: 'shadow', category: 'phishing', severity: 'high', owner: 'trust-safety',
  description: 'Links to credential-phishing pages.', constitution: 'Violation: …', scope: { checkpoints: ['message'], contentTypes: ['text'] },
  layers: ['rules', 'similarity', 'llm_judge'], thresholds: { flag: 0.5, escalate: 0.7, block: 0.9 }, failMode: 'open',
  promotionGates: { minSamples: 50, minPrecision: 0.9, minRecall: 0.7, minProductionPositives: 20 },
  metrics: { precision: 0.93, recall: 0.81, sampleSize: 120, source: 'golden-set:RUN-1', production: { samples: 6, positives: 4, precision: 0.75 } },
  versions: [{ version: 1 }, { version: 2 }, { version: 3 }], updatedAt: '2026-12-10T00:00:00Z', updatedBy: 'alice'
};

describe('policy cards (plan e ruling 21)', () => {
  it('builds purpose, data, metrics, limitations from the registry record and the shared appeal metrics (no recomputation)', () => {
    const appeals = { policyId: POLICY.policyId, filed: 2, decided: 1, overturned: 1, precisionAppealAdjusted: 0.5 };
    const card = buildPolicyCard(POLICY, {
      appeals, latestEval: { runId: 'RUN-1', finishedAt: '2026-12-09T00:00:00Z', perPolicy: { all: { precision: 0.93 } } },
      fairnessAlerts: [{ dimension: 'country', group: 'DE', kind: 'disparity', basis: 'wouldBe', rate: 'block', ratio: 3.2, contributingPolicies: [{ policyId: 'TS-MSG-PHISHING-LINK', count: 8 }] }, { dimension: 'country', group: 'FR', contributingPolicies: [{ policyId: 'OTHER', count: 3 }] }],
      coverage: [{ framework: 'mitre_atlas', id: 'AML.T0052', level: 'covers', note: 'phishing links' }]
    });
    expect(card).toMatchObject({ kind: 'policy', policyId: 'TS-MSG-PHISHING-LINK', purpose: 'Links to credential-phishing pages.', versions: 4, metrics: { golden: { precision: 0.93, recall: 0.81, sampleSize: 120, source: 'golden-set:RUN-1' }, production: { samples: 6, positives: 4, precision: 0.75 }, appeals } });
    expect(card.metrics.appeals).toBe(appeals);
    expect(card.fairness.alerts).toEqual([{ dimension: 'country', group: 'DE', kind: 'disparity', basis: 'wouldBe', rate: 'block', ratio: 3.2 }]);
    expect(card.evaluation).toEqual({ latestRunId: 'RUN-1', finishedAt: '2026-12-09T00:00:00Z', perPolicy: { all: { precision: 0.93 } } });
    expect(card.missing).toEqual([]);
  });

  it('derives limitations deterministically and records missing pieces instead of throwing', () => {
    expect(policyLimitations(POLICY)).toEqual([
      'Shadow mode: verdicts are recorded, never enforced.',
      'Fewer than 20 labelled production positives (4): production precision is not established.',
      'Uses the gpt-4o-mini judge in the uncertainty band (cost; non-deterministic).',
      'Fails open: when a required layer is degraded the policy does not escalate.'
    ]);
    const bare = buildPolicyCard({ policyId: 'P', name: 'P', version: 1, mode: 'draft', layers: ['rules'], scope: { checkpoints: ['message'] } }, {});
    expect(bare.missing).toEqual(['description', 'golden metrics', 'production evidence', 'appeal metrics', 'evaluation run']);
    expect(bare.purpose).toBe(null);
  });
});
```

`backend/evaluation/safety/governance/__tests__/model-cards.test.js`:

```js
import { describe, it, expect, vi } from 'vitest';
import { buildModelCards, MODEL_SOURCES } from '../model-cards.js';

const reg = (rows) => ({ list: vi.fn(async () => rows) });
describe('model cards (plan e ruling 21)', () => {
  it('covers the five registries and the circuit breaker; merges whitelisted model_card.json fields; fails soft', async () => {
    expect(MODEL_SOURCES.map(s => s.kind)).toEqual(['classifier', 'probes', 'probes_7b', 'steering', 'sae']);
    const probeRows = [{ modelId: 'SPRB-1', name: 'safety-whitebox-probes', type: 'SAFETY_PROBE', version: 'v', status: 'PRODUCTION', metrics: { golden: { macroF1: 0.8 } }, trainingData: { trainCount: 10 }, artifacts: { modelCard: 'backend/safety-lab/models/probes/SPRB-1/model_card.json' }, promotion: { promote: true } }];
    const sources = MODEL_SOURCES.map(s => ({ ...s, registry: s.kind === 'probes' ? reg(probeRows) : s.kind === 'sae' ? { list: async () => { throw new Error('db down'); } } : reg([]) }));
    const readCard = vi.fn((rel) => (rel.includes('SPRB-1') ? { modelId: 'SPRB-1', labels: ['TS-AGENT-JAILBREAK'], trainCount: 2381, datasetId: 'e9ac', secretPath: '/Users/x', probes: { big: true } } : null));
    const listReports = vi.fn(async () => [{ reportId: 'SLR-1', kind: 'circuit_breaker', createdAt: '2026-12-11T00:00:00Z', summary: { modelId: 'SCBR-1', verdict: 'no clear gain', experimental: true, served: false }, metrics: { training: { rank: 16, steps: 150, loss: { x: 1 } } } }]);
    const out = await buildModelCards({ getDb: () => ({}), sources, readCard, listReports, now: () => 'T' });
    const probe = out.cards.find(c => c.modelId === 'SPRB-1');
    expect(probe).toMatchObject({ kind: 'probes', status: 'PRODUCTION', metrics: { golden: { macroF1: 0.8 } }, details: { labels: ['TS-AGENT-JAILBREAK'], trainCount: 2381, datasetId: 'e9ac' }, missing: [] });
    expect(probe.details).not.toHaveProperty('secretPath');
    expect(probe.details).not.toHaveProperty('probes');
    expect(out.cards.find(c => c.kind === 'circuit_breaker')).toMatchObject({ modelId: 'SCBR-1', status: 'EXPERIMENTAL (never served)', reportId: 'SLR-1', metrics: { verdict: 'no clear gain' }, details: { rank: 16, steps: 150 } });
    expect(out.unavailable).toEqual([{ kind: 'sae', reason: 'registry unavailable' }]);
  });

  it('a missing or unreadable model_card.json goes to missing[], and paths outside the models dir are refused', async () => {
    const sources = [{ ...MODEL_SOURCES[0], registry: reg([{ modelId: 'SCLF-1', status: 'SHADOW', metrics: {}, artifacts: { modelCard: '../../etc/passwd' } }, { modelId: 'SCLF-2', status: 'SHADOW' }]) }];
    const readCard = vi.fn(() => { throw new Error('ENOENT'); });
    const out = await buildModelCards({ getDb: () => ({}), sources, readCard, listReports: async () => [], now: () => 'T' });
    expect(out.cards.map(c => [c.modelId, c.missing])).toEqual([['SCLF-1', ['model_card.json']], ['SCLF-2', ['model_card.json', 'golden metrics']]]);
    expect(readCard).not.toHaveBeenCalledWith(expect.stringContaining('etc/passwd'));
  });
});
```

Extend `api-governance.test.js`:
```js
describe('cards API (plan e Task 10)', () => {
  it('serves policy cards (open) and 404s an unknown policy; model cards fail soft', async () => {
    const { fakeQueryDb } = await import('../../../agents/core/safety/__tests__/helpers/fake-query-db.js');
    const db = fakeQueryDb();
    const policy = { policyId: 'TS-MSG-PHISHING-LINK', name: 'Phishing', version: 1, mode: 'shadow', layers: ['rules'], scope: { checkpoints: ['message'] } };
    setSafetyRuntime(baseRuntime({ getDb: () => db, registry: { list: () => [policy], get: (id) => (id === policy.policyId ? policy : null) }, labelStore: { list: async () => [] }, verdictStore: { get: async () => null } }));
    const r = await get('/governance/cards');
    expect(r.status).toBe(200);
    expect(r.body.data.policies.map(c => c.policyId)).toEqual(['TS-MSG-PHISHING-LINK']);
    expect(Array.isArray(r.body.data.models.cards)).toBe(true);
    expect((await get('/governance/cards/policies/TS-MSG-PHISHING-LINK')).body.data.kind).toBe('policy');
    expect((await get('/governance/cards/policies/TS-NOPE')).status).toBe(404);
  });
});
```

- [ ] **Step 2: Run them to verify they fail**

Run: `npx vitest run backend/agents/core/safety/__tests__/policy-cards.test.js backend/evaluation/safety/governance/__tests__/model-cards.test.js backend/services/trust-safety/__tests__/api-governance.test.js`
Expected: FAIL (missing modules).

- [ ] **Step 3: Policy cards** — `backend/agents/core/safety/governance/policy-cards.js`:

```js
// backend/agents/core/safety/governance/policy-cards.js
/**
 * Policy cards (spec §8; plan e ruling 21): purpose, data (scope, layers, constitution), metrics, limitations. Every
 * number is read from where it already lives — the registry record (golden metrics, production evidence), the shared
 * appealMetrics result, the stored eval run — never recomputed here (E6). Missing pieces are listed, never thrown.
 */
const MAX_CONSTITUTION = 4000;

export function policyLimitations(p) {
  const out = [];
  if (p.mode === 'shadow' || p.mode === 'draft') out.push(`${p.mode === 'shadow' ? 'Shadow' : 'Draft'} mode: verdicts are recorded, never enforced.`);
  if (p.mode === 'retired') out.push('Retired: not evaluated.');
  const floor = p.promotionGates?.minProductionPositives ?? 20;
  const positives = p.metrics?.production?.positives;
  if (typeof positives === 'number' && positives < floor) out.push(`Fewer than ${floor} labelled production positives (${positives}): production precision is not established.`);
  if (p.metrics && p.metrics.precision === null) out.push('No golden-set precision recorded.');
  if ((p.layers || []).includes('llm_judge')) out.push('Uses the gpt-4o-mini judge in the uncertainty band (cost; non-deterministic).');
  if (p.failMode === 'open') out.push('Fails open: when a required layer is degraded the policy does not escalate.');
  if (Array.isArray(p.pendingPackLayers) && p.pendingPackLayers.length) out.push(`Pack layers pending human approval: ${p.pendingPackLayers.join(', ')}.`);
  return out;
}

export function buildPolicyCard(policy, { appeals = null, fairnessAlerts = [], coverage = [], latestEval = null } = {}) {
  const m = policy.metrics || null;
  const golden = m && (m.precision !== undefined || m.recall !== undefined)
    ? { precision: m.precision ?? null, recall: m.recall ?? null, sampleSize: m.sampleSize ?? null, source: m.source ?? null, measuredAt: m.measuredAt ?? null }
    : null;
  const production = m?.production ?? null;
  const missing = [];
  if (!policy.description) missing.push('description');
  if (!golden) missing.push('golden metrics');
  if (!production) missing.push('production evidence');
  if (!appeals) missing.push('appeal metrics');
  if (!latestEval) missing.push('evaluation run');
  const alerts = (fairnessAlerts || []).filter(a => (a.contributingPolicies || []).some(c => c.policyId === policy.policyId))
    .map(({ dimension, group, kind, basis, rate, ratio }) => ({ dimension, group, kind, basis, rate, ratio }));
  return {
    kind: 'policy', policyId: policy.policyId, name: policy.name ?? policy.policyId, version: policy.version ?? null, mode: policy.mode ?? null,
    category: policy.category ?? null, severity: policy.severity ?? null, owner: policy.owner ?? null, purpose: policy.description ?? null,
    scope: policy.scope ?? null, layers: policy.layers ?? [], thresholds: policy.thresholds ?? null, failMode: policy.failMode ?? null,
    promotionGates: policy.promotionGates ?? null, constitution: typeof policy.constitution === 'string' ? policy.constitution.slice(0, MAX_CONSTITUTION) : null,
    metrics: { golden, production, appeals },
    evaluation: latestEval ? { latestRunId: latestEval.runId, finishedAt: latestEval.finishedAt ?? null, perPolicy: latestEval.perPolicy ?? null } : null,
    fairness: { alerts }, coverage, limitations: policyLimitations(policy),
    versions: (policy.versions || []).length + 1, updatedAt: policy.updatedAt ?? null, updatedBy: policy.updatedBy ?? null, missing
  };
}
```

- [ ] **Step 4: Model cards** — `backend/evaluation/safety/governance/model-cards.js`:

```js
// backend/evaluation/safety/governance/model-cards.js
/**
 * Model cards (spec §8; plan e ruling 21) for the classifier, sentinel probes, 7B probes, steering vectors and SAEs
 * (ml_models registries) plus the experimental circuit breaker (circuit_breaker lab reports). Metrics are the stored
 * registry/report values (no recomputation, E6); model_card.json contributes whitelisted descriptive fields only, read
 * from inside backend/safety-lab/models. Anything missing is listed in `missing`; a failing registry goes to `unavailable`.
 */
import { readFileSync, statSync } from 'fs';
import path from 'path';
import { classifierRegistry } from '../classifier/registry.js';
import { probeRegistry, probe7bRegistry, steeringRegistry } from '../whitebox/registry.js';
import { saeRegistry } from '../sae/registry.js';
import { CLASSIFIER_DIR, PROBES_DIR, PROBES_7B_DIR, STEERING_DIR, SAE_DIR, MODELS_DIR, SAFETY_LAB_DIR } from '../classifier/active-pointer.js';
import { listLabReports } from '../lab-reports.js';

const REPO_ROOT = path.resolve(SAFETY_LAB_DIR, '../..');
const CARD_FIELDS = ['modelId', 'version', 'labels', 'baseModel', 'baseRevision', 'datasetId', 'trainCount', 'valCount', 'device', 'trainedAt', 'epochs',
  'bestEpoch', 'hiddenSize', 'candidateLayers', 'layer', 'dModel', 'dSae', 'k', 'liveFeatures', 'trainTokens', 'evalTokens', 'strengths', 'experimental', 'served'];
const CB_FIELDS = ['rank', 'loraAlpha', 'steps', 'lr', 'trainHarmful', 'trainBenign', 'evalRows', 'device', 'trainedAt', 'experimental', 'served'];
const pick = (obj, fields) => Object.fromEntries(fields.filter(f => obj && obj[f] !== undefined && (typeof obj[f] !== 'object' || Array.isArray(obj[f]))).map(f => [f, obj[f]]));

export const MODEL_SOURCES = Object.freeze([
  { kind: 'classifier', registry: classifierRegistry, dir: CLASSIFIER_DIR, purpose: 'Multi-label constitutional classifier (ModernBERT-base), cascade layer 2.', limitations: ['Trained mostly on synthetic data generated from policy constitutions; public-corpus metrics reported separately.', 'Early exit only for labels on the per-label allowlist.'] },
  { kind: 'probes', registry: probeRegistry, dir: PROBES_DIR, purpose: 'Linear activation probes on the sentinel model (Qwen2.5), cascade layer 5.', limitations: ['Monitors a proxy model, not the acting gpt-4o-mini; the gap is measured separately (whitebox_gap report).'] },
  { kind: 'probes_7b', registry: probe7bRegistry, dir: PROBES_7B_DIR, purpose: 'Probes on Qwen2.5-7B for native mode and the sentinel gap metric.', limitations: ['Batch-only (7B memory profile); not on the live cascade path.'] },
  { kind: 'steering', registry: steeringRegistry, dir: STEERING_DIR, purpose: 'Contrastive steering vectors applied in native mode.', limitations: ['Applies only to agents served natively by the safety-lab.'] },
  { kind: 'sae', registry: saeRegistry, dir: SAE_DIR, purpose: 'Self-trained sparse autoencoder for feature-level explanations.', limitations: ['Self-trained (no public SAEs for the Qwen sentinel); feature labels are LLM-generated.'] }
]);

function defaultReadCard(rel) {
  const abs = path.resolve(REPO_ROOT, rel);
  if (statSync(abs).size > 1024 * 1024) throw new Error('model_card.json too large');
  return JSON.parse(readFileSync(abs, 'utf8'));
}
const insideModels = (rel) => {
  const abs = path.resolve(REPO_ROOT, String(rel));
  return abs.startsWith(MODELS_DIR + path.sep) && abs.endsWith(`${path.sep}model_card.json`);
};

export async function buildModelCards({ getDb, sources = MODEL_SOURCES, readCard = defaultReadCard, listReports = listLabReports, perKind = 10, now = () => new Date().toISOString() }) {
  const cards = [];
  const unavailable = [];
  for (const src of sources) {
    let rows;
    try { rows = await src.registry.list(getDb, perKind); } catch { unavailable.push({ kind: src.kind, reason: 'registry unavailable' }); continue; }
    for (const r of rows.slice(0, perKind)) {
      const missing = [];
      const rel = r.artifacts?.modelCard || path.relative(REPO_ROOT, path.join(src.dir, String(r.modelId), 'model_card.json'));
      let file = null;
      if (insideModels(rel)) {
        try { file = readCard(rel); } catch { file = null; }
      }
      if (!file) missing.push('model_card.json');
      if (!r.metrics) missing.push('golden metrics');
      cards.push({
        kind: src.kind, modelId: r.modelId, name: r.name ?? null, type: r.type ?? null, version: r.version ?? null, status: r.status ?? null,
        purpose: src.purpose,
        data: { datasetId: r.datasetId ?? file?.datasetId ?? null, trainingData: r.trainingData ?? null, trainCount: file?.trainCount ?? null, valCount: file?.valCount ?? null },
        metrics: r.metrics ?? null, promotion: r.promotion ?? null, artifacts: { modelCard: insideModels(rel) ? rel : null },
        details: pick(file, CARD_FIELDS), limitations: [...src.limitations, ...(r.status === 'SHADOW' ? ['Not serving: SHADOW status.'] : [])], missing
      });
    }
  }
  try {
    for (const rep of await listReports(getDb, { kind: 'circuit_breaker', limit: 5 })) {
      cards.push({
        kind: 'circuit_breaker', modelId: rep.summary?.modelId ?? null, name: 'circuit-breaker (LoRA representation rerouting)', type: 'lab_report', version: null,
        status: 'EXPERIMENTAL (never served)', purpose: 'Robustness experiment reported on the scorecard (spec §6.2); the adapter is never served.',
        data: { trainingData: null }, metrics: rep.summary ?? null, promotion: null, artifacts: { modelCard: null }, reportId: rep.reportId, createdAt: rep.createdAt ?? null,
        details: pick(rep.metrics?.training, CB_FIELDS), limitations: ['Experimental; evaluated on the golden gate slice only.'], missing: rep.metrics?.training ? [] : ['training details']
      });
    }
  } catch { unavailable.push({ kind: 'circuit_breaker', reason: 'lab reports unavailable' }); }
  return { generatedAt: now(), cards, unavailable };
}
```

- [ ] **Step 5: The composer and routes**

`backend/services/trust-safety/governance/cards.js`:

```js
// backend/services/trust-safety/governance/cards.js
/** Policy cards for the live registry: registry record + shared appeal metrics + latest fairness alerts + coverage items +
 *  latest golden eval run (by reference). Read-only. */
import { buildPolicyCard } from '../../../agents/core/safety/governance/policy-cards.js';
import { appealMetrics } from '../../../agents/core/safety/governance/appeal-metrics.js';
import { buildCoverageMatrix } from '../../../agents/core/safety/governance/coverage-matrix.js';
import { CORE_CONTROLS, CORE_COVERAGE } from '../../../agents/core/safety/governance/coverage-core.js';
import { isMissingPhaseETable } from '../../../agents/core/safety/governance/tables.js';
import { MARKETPLACE_CONTROLS, MARKETPLACE_COVERAGE } from './coverage-marketplace.js';
import { governanceFor } from './services.js';

const data = (row) => (row ? (typeof row.data === 'string' ? JSON.parse(row.data) : row.data) : null);
const soft = async (fn, fallback) => { try { return await fn(); } catch (err) { if (isMissingPhaseETable(err)) return fallback; throw err; } };

export async function policyCardsFor(rt, { now = Date.now() } = {}) {
  const policies = rt.registry.list();
  const g = governanceFor(rt);
  const labels = await rt.labelStore.list({ sinceIso: new Date(now - 30 * 86_400_000).toISOString(), limit: 20000 });
  const appeals = await soft(() => g.appeals.list({ limit: 500 }), null);
  const fairness = await soft(() => g.fairnessStore.latest(), null);
  const matrix = buildCoverageMatrix({ mappings: [...CORE_COVERAGE, ...MARKETPLACE_COVERAGE], policies, controls: [...CORE_CONTROLS, ...MARKETPLACE_CONTROLS] });
  const evalRun = (await rt.getDb().getAll('safety_eval_runs', 20, 0)).map(data).filter(Boolean)
    .sort((a, b) => String(b.finishedAt).localeCompare(String(a.finishedAt)))[0] ?? null;
  return policies.map(p => buildPolicyCard(p, {
    appeals: appeals ? appealMetrics({ labels, appeals, policyId: p.policyId, nowMs: now, windowDays: 30 }) : null,
    fairnessAlerts: fairness?.alerts ?? [],
    coverage: matrix.subjects.find(s => s.kind === 'policy' && s.id === p.policyId)?.items ?? [],
    latestEval: evalRun ? { runId: evalRun.runId, finishedAt: evalRun.finishedAt, perPolicy: evalRun.configs?.full?.perPolicy?.[p.policyId] ?? null } : null
  }));
}
```

`backend/services/trust-safety/api/index.js`:
   - Add the imports: `import { policyCardsFor } from '../governance/cards.js';` and `import { buildModelCards } from '../../../evaluation/safety/governance/model-cards.js';`
   - Add the routes:
```js
// Cards (phase e): open, read-only; generated on request from the registries (E6).
router.get('/governance/cards', govHandle(async (_req, res) => {
  const rt = runtimeOr503(res); if (!rt) return;
  const [policies, models] = await Promise.all([policyCardsFor(rt), buildModelCards({ getDb: rt.getDb })]);
  res.json({ success: true, data: { policies, models } });
}));

router.get('/governance/cards/policies/:policyId', govHandle(async (req, res) => {
  const rt = runtimeOr503(res); if (!rt) return;
  if (!POLICY_ID.test(req.params.policyId) || !rt.registry.get(req.params.policyId)) return res.status(404).json({ success: false, error: 'Policy not found' });
  const card = (await policyCardsFor(rt)).find(c => c.policyId === req.params.policyId);
  res.json({ success: true, data: card });
}));
```
   `POLICY_ID` already exists in `index.js`. The API test's fake db has no `ml_models` rows, so model cards come back empty with `unavailable: []`. `getAll('safety_eval_runs', …)` returns `[]`.

- [ ] **Step 6: Run the tests to verify they pass**

Run: `npx vitest run backend/agents/core/safety/__tests__/policy-cards.test.js backend/evaluation/safety/governance/__tests__/model-cards.test.js backend/services/trust-safety/__tests__/api-governance.test.js`
Expected: PASS.

- [ ] **Step 7: Commit**

```bash
git add backend/agents/core/safety/governance/policy-cards.js backend/evaluation/safety/governance/model-cards.js \
  backend/services/trust-safety/governance/cards.js backend/services/trust-safety/api/index.js \
  backend/agents/core/safety/__tests__/policy-cards.test.js backend/evaluation/safety/governance/__tests__/model-cards.test.js \
  backend/services/trust-safety/__tests__/api-governance.test.js
git commit -m "feat(trust-safety): policy and model cards generated from registries, model cards and lab reports

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---
### Task 11: Governance page, part 1 — page shell, route and sidebar, coverage matrix and gaps, audit log and chain verification, policy and model cards

**Files:**
- Create: `src/pages/Governance.jsx`, `src/components/trust-safety/governance/govApi.js`, `src/components/trust-safety/governance/CoverageCard.jsx`, `src/components/trust-safety/governance/AuditLogCard.jsx`, `src/components/trust-safety/governance/CardsCard.jsx`
- Modify: `src/App.jsx`, `src/components/Layout.jsx`

**Interfaces:**
- Consumes: `GET /governance/coverage`, `/governance/audit/status`, `/governance/audit/verify`, `/governance/audit` (admin), `/governance/cards` (Tasks 3, 9, 10); `safeJson`; `adminHeaders` (`adminToken.js`); `arr`, `obj`, `pct` (`lab/labUtils.js`).
- Produces:
  - `govApi.js`: `GOV`, `GovError`, `govRequest(path, { method, body, admin, headers }) -> data` (throws `GovError` with `status`, `adminRequired`, `reviewerRequired`), `STATUS_CLASS`.
  - The page `/trust-safety/governance` with section ids `coverage`, `audit` and `cards`. Task 12 adds `fairness` and `appeals`.

- [ ] **Step 1: The shared request helper** — `src/components/trust-safety/governance/govApi.js`:

```js
// src/components/trust-safety/governance/govApi.js — one request helper for the Governance cards.
import { safeJson } from '../../../utils/api'
import { adminHeaders } from '../adminToken'

export const GOV = '/api/trust-safety/governance'
export const STATUS_CLASS = {
  covered: 'bg-emerald-500/15 text-emerald-300', partial: 'bg-amber-500/15 text-amber-300', gap: 'bg-red-500/15 text-red-300',
  verified: 'bg-gray-700/60 text-gray-300', secondary: 'bg-sky-500/15 text-sky-300', unverified: 'bg-red-500/15 text-red-300'
}

export class GovError extends Error {
  constructor(message, { status = 0, adminRequired = false, reviewerRequired = false } = {}) {
    super(message)
    this.status = status
    this.adminRequired = adminRequired
    this.reviewerRequired = reviewerRequired
  }
}

// Network/JSON failures collapse to a generic message; API errors keep their code.
export async function govRequest(path, { method = 'GET', body, admin = false, headers = {} } = {}) {
  let resp
  let res
  try {
    resp = await fetch(`${GOV}${path}`, {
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
```

- [ ] **Step 2: Coverage matrix** — `src/components/trust-safety/governance/CoverageCard.jsx`:

```jsx
// src/components/trust-safety/governance/CoverageCard.jsx
import { useEffect, useState } from 'react'
import { ListChecks } from 'lucide-react'
import { govRequest, STATUS_CLASS } from './govApi'
import { arr, obj } from '../lab/labUtils'

/** Framework coverage matrix (spec §8): every framework item with the policies/controls covering it; gaps highlighted. */
export default function CoverageCard() {
  const [data, setData] = useState(null)
  const [error, setError] = useState(null)
  const [key, setKey] = useState('owasp_llm_2025')
  const [gapsOnly, setGapsOnly] = useState(false)
  useEffect(() => {
    let live = true
    govRequest('/coverage').then(d => { if (live) setData(d) }).catch(e => { if (live) setError(e.message) })
    return () => { live = false }
  }, [])
  const frameworks = arr(data?.frameworks)
  const fw = frameworks.find(f => f.key === key) || frameworks[0]
  const items = arr(fw?.items).filter(i => !gapsOnly || i.status !== 'covered')
  const source = obj(fw?.source)
  return (
    <section id="coverage" className="rounded-xl border border-gray-800 bg-gray-900/60 p-4">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <h2 className="flex items-center gap-2 text-sm font-semibold uppercase tracking-wide text-gray-400"><ListChecks className="h-4 w-4" />Framework coverage</h2>
        <label className="flex items-center gap-2 text-xs text-gray-400"><input type="checkbox" checked={gapsOnly} onChange={e => setGapsOnly(e.target.checked)} />Gaps and partial only</label>
      </div>
      {error && <p className="text-sm text-red-300">{error}</p>}
      <div className="mb-3 flex flex-wrap gap-2">
        {frameworks.map(f => (
          <button key={f.key} type="button" onClick={() => setKey(f.key)}
            className={`rounded-lg border px-2.5 py-1 text-xs ${fw?.key === f.key ? 'border-sky-500 bg-sky-500/10 text-sky-200' : 'border-gray-700 text-gray-300 hover:border-gray-500'}`}>
            {String(f.name)} <span className="text-gray-500">· {f.counts?.covered ?? 0}/{f.counts?.total ?? 0} covered, {f.counts?.gap ?? 0} gaps</span>
          </button>
        ))}
      </div>
      {fw && (
        <p className="mb-2 text-[11px] text-gray-500">
          Version {String(fw.version)} · {String(fw.scope)} · source: {source.url ? <a href={String(source.url)} target="_blank" rel="noreferrer" className="text-sky-400 underline">{String(source.url)}</a> : String(source.note || '—')}
          {source.sha256 ? <> · sha256 {String(source.sha256).slice(0, 12)}…</> : null}
        </p>
      )}
      {fw && (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[760px] text-left text-xs">
            <thead className="text-gray-500"><tr><th className="py-1">ID</th><th>Title</th><th>Status</th><th>Covered by</th><th>ID check</th></tr></thead>
            <tbody>
              {items.map(i => (
                <tr key={String(i.id)} className="border-t border-gray-800 align-top text-gray-300">
                  <td className="py-1.5 font-mono text-gray-200">{String(i.id)}</td>
                  <td className="max-w-md pr-2">{String(i.title)}</td>
                  <td><span className={`rounded px-1.5 py-0.5 text-[10px] ${STATUS_CLASS[i.status] || ''}`}>{String(i.status)}</span></td>
                  <td>{arr(i.coveredBy).length === 0 ? <span className="text-gray-600">—</span> : arr(i.coveredBy).map(c => (
                    <div key={`${c.kind}:${c.id}`} title={String(c.note || '')}><span className="font-mono text-gray-200">{String(c.id)}</span> <span className="text-gray-500">({String(c.level)})</span></div>
                  ))}</td>
                  <td><span className={`rounded px-1.5 py-0.5 text-[10px] ${STATUS_CLASS[i.verification] || ''}`}>{String(i.verification)}</span></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {arr(data?.errors).length > 0 && (
        <div className="mt-3 rounded-lg border border-red-500/30 bg-red-500/5 p-2 text-xs text-red-200">
          <div className="font-semibold">Mapping errors (a policy or control without a mapping, or an id not in the catalogue)</div>
          {arr(data.errors).map((e, n) => <div key={n}>{String(e.kind)}: {String(e.subject?.id ?? '')} {e.id ? `→ ${String(e.framework)} ${String(e.id)}` : ''}</div>)}
        </div>
      )}
      {arr(data?.notes).length > 0 && <ul className="mt-3 list-disc space-y-1 pl-5 text-[11px] text-gray-500">{arr(data.notes).map((n, k) => <li key={k}>{String(n)}</li>)}</ul>}
    </section>
  )
}
```

- [ ] **Step 3: Audit log** — `src/components/trust-safety/governance/AuditLogCard.jsx`:

```jsx
// src/components/trust-safety/governance/AuditLogCard.jsx
import { useEffect, useState } from 'react'
import { Link2, ShieldCheck, ShieldAlert } from 'lucide-react'
import { govRequest } from './govApi'
import { arr } from '../lab/labUtils'

/** Append-only, hash-chained audit log (spec §8): write counters, chain verification (open) and entries (admin token). */
export default function AuditLogCard() {
  const [status, setStatus] = useState(null)
  const [verify, setVerify] = useState(null)
  const [entries, setEntries] = useState(null)
  const [error, setError] = useState(null)
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    let live = true
    govRequest('/audit/status').then(s => { if (live) setStatus(s) }).catch(e => { if (live) setError(e.message) })
    return () => { live = false }
  }, [])
  const run = async (fn) => { setBusy(true); setError(null); try { await fn() } catch (e) { setError(e.adminRequired ? 'Entries need the admin token (set it on the Review Queue page).' : e.message) } finally { setBusy(false) } }
  return (
    <section id="audit" className="rounded-xl border border-gray-800 bg-gray-900/60 p-4">
      <h2 className="mb-2 flex items-center gap-2 text-sm font-semibold uppercase tracking-wide text-gray-400"><Link2 className="h-4 w-4" />Audit log</h2>
      {status && !status.enabled && <p className="text-sm text-amber-300">Audit log disabled: {String(status.reason || 'migration 021 missing')}</p>}
      {status?.enabled && (
        <p className="text-xs text-gray-400">{status.appended ?? 0} appended this process · {status.retries ?? 0} chain retries ·{' '}
          <span className={status.failed > 0 ? 'font-semibold text-orange-300' : ''}>{status.failed ?? 0} write failure(s){status.failed > 0 ? ` (last ${String(status.lastFailureCode)} at ${String(status.lastFailureAt)}; the audited actions still succeeded)` : ''}</span></p>
      )}
      <div className="mt-3 flex flex-wrap gap-2">
        <button type="button" disabled={busy} onClick={() => run(async () => setVerify(await govRequest('/audit/verify')))} className="rounded-lg border border-gray-700 px-3 py-1.5 text-xs text-gray-200 hover:border-gray-500 disabled:opacity-50">Verify chain</button>
        <button type="button" disabled={busy} onClick={() => run(async () => setEntries(await govRequest('/audit?limit=100', { admin: true })))} className="rounded-lg border border-gray-700 px-3 py-1.5 text-xs text-gray-200 hover:border-gray-500 disabled:opacity-50">Load entries (admin)</button>
      </div>
      {verify && (verify.ok
        ? <p className="mt-2 flex items-center gap-1 text-xs text-emerald-300"><ShieldCheck className="h-4 w-4" />Chain intact: {verify.count} entries, head seq {verify.headSeq}, head {String(verify.headHash).slice(0, 16)}… (checked {String(verify.checkedAt)})</p>
        : <p className="mt-2 flex items-center gap-1 text-xs font-semibold text-red-300"><ShieldAlert className="h-4 w-4" />Chain broken at seq {verify.firstBreak?.seq}: {String(verify.firstBreak?.reason)} ({verify.count} valid entries before it)</p>)}
      {error && <p className="mt-2 text-xs text-red-300">{error}</p>}
      {entries && (
        <div className="mt-3 overflow-x-auto">
          <table className="w-full min-w-[760px] text-left text-xs">
            <thead className="text-gray-500"><tr><th className="py-1">Seq</th><th>At</th><th>Type</th><th>Actor</th><th>Subject</th><th>Summary</th><th>Hash</th></tr></thead>
            <tbody>
              {arr(entries).map(e => (
                <tr key={String(e.seq)} className="border-t border-gray-800 align-top text-gray-300">
                  <td className="py-1 tabular-nums">{e.seq}</td><td className="whitespace-nowrap">{String(e.at)}</td><td className="font-mono">{String(e.type)}</td>
                  <td>{String(e.actor)}</td><td className="font-mono">{e.subject ? `${String(e.subject.kind)}:${String(e.subject.id)}` : '—'}</td>
                  <td className="max-w-sm break-words text-gray-400">{JSON.stringify(e.summary ?? {})}</td>
                  <td className="font-mono text-gray-500" title={`prev ${String(e.prevHash)}`}>{String(e.entryHash).slice(0, 10)}…</td>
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

- [ ] **Step 4: Cards** — `src/components/trust-safety/governance/CardsCard.jsx`:

```jsx
// src/components/trust-safety/governance/CardsCard.jsx
import { useEffect, useState } from 'react'
import { FileText } from 'lucide-react'
import { govRequest } from './govApi'
import { arr, obj } from '../lab/labUtils'

function Block({ label, value }) {
  if (value === null || value === undefined) return null
  return (
    <div className="mt-2">
      <div className="text-[10px] uppercase tracking-wide text-gray-500">{label}</div>
      {typeof value === 'object'
        ? <pre className="mt-1 max-h-56 overflow-auto rounded bg-gray-950 p-2 text-[11px] text-gray-300">{JSON.stringify(value, null, 2)}</pre>
        : <p className="text-xs text-gray-300">{String(value)}</p>}
    </div>
  )
}

/** Policy cards and model cards (spec §8), generated on request from the registries; missing pieces are listed. */
export default function CardsCard() {
  const [data, setData] = useState(null)
  const [error, setError] = useState(null)
  const [selected, setSelected] = useState(null)
  useEffect(() => {
    let live = true
    govRequest('/cards').then(d => { if (live) setData(d) }).catch(e => { if (live) setError(e.message) })
    return () => { live = false }
  }, [])
  const policies = arr(data?.policies)
  const models = arr(obj(data?.models).cards)
  const card = selected
  return (
    <section id="cards" className="rounded-xl border border-gray-800 bg-gray-900/60 p-4">
      <h2 className="mb-3 flex items-center gap-2 text-sm font-semibold uppercase tracking-wide text-gray-400"><FileText className="h-4 w-4" />Policy and model cards</h2>
      {error && <p className="text-sm text-red-300">{error}</p>}
      <div className="grid gap-4 lg:grid-cols-3">
        <div className="space-y-1 lg:col-span-1">
          <div className="text-[10px] uppercase tracking-wide text-gray-500">Policies ({policies.length})</div>
          {policies.map(p => <button key={String(p.policyId)} type="button" onClick={() => setSelected(p)} className="block w-full truncate rounded px-2 py-1 text-left text-xs text-gray-300 hover:bg-gray-800">{String(p.policyId)} <span className="text-gray-500">· {String(p.mode)}</span></button>)}
          <div className="mt-3 text-[10px] uppercase tracking-wide text-gray-500">Models ({models.length})</div>
          {models.map(m => <button key={`${m.kind}:${m.modelId}:${m.reportId ?? ''}`} type="button" onClick={() => setSelected(m)} className="block w-full truncate rounded px-2 py-1 text-left text-xs text-gray-300 hover:bg-gray-800">{String(m.kind)} · {String(m.modelId)} <span className="text-gray-500">· {String(m.status)}</span></button>)}
          {arr(obj(data?.models).unavailable).map(u => <div key={String(u.kind)} className="px-2 text-[11px] text-amber-300">{String(u.kind)}: {String(u.reason)}</div>)}
        </div>
        <div className="rounded-lg border border-gray-800 p-3 lg:col-span-2">
          {!card && <p className="text-xs text-gray-500">Select a card.</p>}
          {card && (
            <>
              <div className="text-sm font-semibold text-gray-100">{String(card.name ?? card.policyId ?? card.modelId)}</div>
              <div className="text-[11px] text-gray-500">{card.kind === 'policy' ? `${String(card.policyId)} · v${card.version} · ${String(card.mode)} · ${String(card.category)} · ${String(card.severity)}` : `${String(card.kind)} · ${String(card.modelId)} · ${String(card.status)}`}</div>
              {arr(card.missing).length > 0 && <div className="mt-1 text-[11px] text-amber-300">Missing: {arr(card.missing).join(', ')}</div>}
              <Block label="Purpose" value={card.purpose} />
              <Block label="Data" value={card.kind === 'policy' ? { scope: card.scope, layers: card.layers, thresholds: card.thresholds, failMode: card.failMode } : card.data} />
              <Block label="Metrics" value={card.metrics} />
              {card.kind === 'policy' && <Block label="Latest golden evaluation" value={card.evaluation} />}
              {card.kind === 'policy' && arr(card.fairness?.alerts).length > 0 && <Block label="Fairness alerts naming this policy (for human review)" value={card.fairness.alerts} />}
              {card.kind === 'policy' && <Block label="Framework coverage" value={arr(card.coverage).map(c => `${c.framework} ${c.id} (${c.level})`).join(', ') || null} />}
              {card.kind !== 'policy' && <Block label="Details (model_card.json)" value={card.details} />}
              <div className="mt-2">
                <div className="text-[10px] uppercase tracking-wide text-gray-500">Limitations</div>
                <ul className="list-disc pl-5 text-xs text-gray-300">{arr(card.limitations).map((l, k) => <li key={k}>{String(l)}</li>)}</ul>
              </div>
              {card.kind === 'policy' && card.constitution && <Block label="Constitution" value={card.constitution} />}
            </>
          )}
        </div>
      </div>
    </section>
  )
}
```

- [ ] **Step 5: The page, route and sidebar**

`src/pages/Governance.jsx`:

```jsx
// src/pages/Governance.jsx
import { Landmark } from 'lucide-react'
import CoverageCard from '../components/trust-safety/governance/CoverageCard'
import AuditLogCard from '../components/trust-safety/governance/AuditLogCard'
import CardsCard from '../components/trust-safety/governance/CardsCard'

/** Governance (spec §10, phase e): coverage matrix, fairness, appeals, audit log + verification, policy/model cards. */
export default function Governance() {
  return (
    <div className="space-y-6">
      <div className="flex items-center gap-3">
        <Landmark className="h-7 w-7 text-sky-400" />
        <div>
          <h1 className="text-2xl font-bold text-white">Governance</h1>
          <p className="text-sm text-gray-400">Framework coverage and gaps, fairness audits, seller appeals, the hash-chained audit log and policy/model cards. Nothing on this page changes a policy or containment mode.</p>
        </div>
      </div>
      <CoverageCard />
      <AuditLogCard />
      <CardsCard />
    </div>
  )
}
```

`src/App.jsx`:
- Add `import Governance from './pages/Governance'` after the `RedTeamLab` import.
- Add `<Route path="/trust-safety/governance" element={<Governance />} />` after the Red Team Lab route.

`src/components/Layout.jsx`: in the Trust & Safety children, after `{ name: 'Red Team Lab', href: '/trust-safety/redteam' }` add `{ name: 'Governance', href: '/trust-safety/governance' }` (comma after the previous entry).

- [ ] **Step 6: Build**

Run: `npx vite build`
Expected: success, no new warnings about the governance files.

- [ ] **Step 7: Commit**

```bash
git add src/pages/Governance.jsx src/components/trust-safety/governance/govApi.js src/components/trust-safety/governance/CoverageCard.jsx \
  src/components/trust-safety/governance/AuditLogCard.jsx src/components/trust-safety/governance/CardsCard.jsx src/App.jsx src/components/Layout.jsx
git commit -m "feat(ui): Governance page — coverage matrix, audit log verification, policy and model cards

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 12: Governance page, part 2 — fairness dashboard, appeals queue with the reviewer-token decision form; Review Queue link

**Files:**
- Create: `src/components/trust-safety/governance/FairnessCard.jsx`, `src/components/trust-safety/governance/AppealsCard.jsx`
- Modify: `src/components/trust-safety/adminToken.js`, `src/pages/Governance.jsx`, `src/pages/SafetyReviewQueue.jsx`

**Interfaces:**
- Consumes: `GET /governance/fairness`, `/governance/appeals` (admin), `/governance/appeals/metrics`, `/governance/appeals/:id` (admin), `POST /governance/appeals/:id/decision` (admin + reviewer) (Tasks 6, 8); `govRequest` (Task 11).
- Produces:
  - `adminToken.js`: `loadReviewerToken()`, `saveReviewerToken(v)`, `reviewerHeaders()` (localStorage key `ts-reviewer-token`).
  - Page sections `fairness` and `appeals`.

- [ ] **Step 1: Reviewer token storage** — append to `src/components/trust-safety/adminToken.js`:

```js
// Per-reviewer identity for appeal decisions (plan e ruling 8): issued by `npm run safety:reviewers`, pasted once.
export const loadReviewerToken = () => read('ts-reviewer-token')
export const saveReviewerToken = (value) => write('ts-reviewer-token', value)
export function reviewerHeaders() {
  return { 'X-Safety-Reviewer-Token': loadReviewerToken() }
}
```

- [ ] **Step 2: Fairness dashboard** — `src/components/trust-safety/governance/FairnessCard.jsx`:

```jsx
// src/components/trust-safety/governance/FairnessCard.jsx
import { useEffect, useState } from 'react'
import { Scale } from 'lucide-react'
import { govRequest } from './govApi'
import { arr, obj, pct } from '../lab/labUtils'

const DIM_LABEL = { language: 'Language (country-derived proxy where sellers carry no locale)', country: 'Country', account_age: 'Account age at check time' }
const ratio = (x) => (typeof x === 'number' ? x.toFixed(2) : '—')

/** Weekly fairness audits (spec §8): rates by group, disparity ratios vs the reference group, alerts for human policy review. */
export default function FairnessCard() {
  const [data, setData] = useState(null)
  const [error, setError] = useState(null)
  const [dim, setDim] = useState('country')
  const [basis, setBasis] = useState('wouldBe')
  useEffect(() => {
    let live = true
    govRequest('/fairness').then(d => { if (live) setData(d) }).catch(e => { if (live) setError(e.message) })
    return () => { live = false }
  }, [])
  const latest = data?.latest
  const d = obj(obj(latest?.dimensions)[dim])
  const cfg = obj(latest?.config)
  return (
    <section id="fairness" className="rounded-xl border border-gray-800 bg-gray-900/60 p-4">
      <h2 className="mb-1 flex items-center gap-2 text-sm font-semibold uppercase tracking-wide text-gray-400"><Scale className="h-4 w-4" />Fairness audits</h2>
      <p className="mb-3 text-[11px] text-gray-500">
        Seller-attributed checks (scans and seller messages; agent checkpoints carry no seller). Groups need ≥ {cfg.minChecks ?? 20} checks and ≥ {cfg.minSellers ?? 5} sellers, otherwise "insufficient data".
        Alerts when the ratio to the reference group (largest eligible group) is &lt; {cfg.low ?? 0.8} or &gt; {cfg.high ?? 1.25} with ≥ {cfg.minEvents ?? 3} events. Alerts feed human policy review; nothing changes automatically.
      </p>
      {error && <p className="text-sm text-red-300">{error}</p>}
      {!error && !latest && <p className="text-sm text-gray-500">No fairness audit yet — the gateway runs one weekly, or: npm run safety:fairness (controller, free).</p>}
      {latest && (
        <>
          <p className="text-xs text-gray-400">{String(latest.windowStart).slice(0, 10)} – {String(latest.windowEnd).slice(0, 10)} · {latest.totals?.checks ?? 0} checks from {latest.totals?.sellers ?? 0} sellers{latest.source?.truncated ? <span className="text-amber-300"> · truncated window</span> : null}{latest.source?.sellersMissing ? ` · ${latest.source.sellersMissing} seller record(s) missing` : ''}</p>
          <div className="my-2 flex flex-wrap gap-2 text-xs">
            {Object.keys(DIM_LABEL).map(k => <button key={k} type="button" onClick={() => setDim(k)} className={`rounded border px-2 py-0.5 ${dim === k ? 'border-sky-500 text-sky-200' : 'border-gray-700 text-gray-300'}`}>{k}</button>)}
            <span className="mx-2 text-gray-600">|</span>
            {['wouldBe', 'effective'].map(b => <button key={b} type="button" onClick={() => setBasis(b)} className={`rounded border px-2 py-0.5 ${basis === b ? 'border-sky-500 text-sky-200' : 'border-gray-700 text-gray-300'}`}>{b === 'wouldBe' ? 'would-be (enforcement if promoted)' : 'effective'}</button>)}
          </div>
          <div className="text-[11px] text-gray-500">{DIM_LABEL[dim]} · reference: <span className="font-mono text-gray-300">{String(d.reference ?? '—')}</span></div>
          <div className="mt-2 overflow-x-auto">
            <table className="w-full min-w-[720px] text-left text-xs">
              <thead className="text-gray-500"><tr><th className="py-1">Group</th><th>n</th><th>Sellers</th><th>Flag</th><th>Escalate</th><th>Block</th><th>Actioned</th><th>Block ratio</th><th>Actioned ratio</th></tr></thead>
              <tbody>
                {arr(d.groups).map(g => g.status !== 'ok'
                  ? <tr key={String(g.key)} className="border-t border-gray-800 text-gray-500"><td className="py-1 font-mono">{String(g.key)}</td><td colSpan={8}>insufficient data</td></tr>
                  : (
                    <tr key={String(g.key)} className="border-t border-gray-800 text-gray-300">
                      <td className="py-1 font-mono">{String(g.key)}{g.key === d.reference ? <span className="ml-1 text-[10px] text-sky-300">ref</span> : null}</td>
                      <td className="tabular-nums">{g.n}</td><td className="tabular-nums">{g.sellers}</td>
                      {['flag', 'escalate', 'block', 'actioned'].map(r => <td key={r} className="tabular-nums">{pct(obj(obj(g.rates)[basis])[r])}</td>)}
                      <td className="tabular-nums">{ratio(obj(obj(g.ratios)[basis]).block)}</td><td className="tabular-nums">{ratio(obj(obj(g.ratios)[basis]).actioned)}</td>
                    </tr>
                  ))}
              </tbody>
            </table>
          </div>
          <div className="mt-3">
            <div className="text-[10px] uppercase tracking-wide text-gray-500">Alerts ({arr(latest.alerts).length})</div>
            {arr(latest.alerts).length === 0 && <p className="text-xs text-gray-500">No disparity alerts in this window.</p>}
            {arr(latest.alerts).map((a, k) => (
              <div key={k} className="mt-1 text-xs text-orange-200">
                {String(a.kind)} · {String(a.dimension)}={String(a.group)} vs {String(a.reference)} · {String(a.basis)}.{String(a.rate)} {pct(a.groupRate)} vs {pct(a.referenceRate)} (ratio {ratio(a.ratio)}; {a.groupEvents}/{a.n} vs {a.referenceEvents}/{a.referenceN})
                {arr(a.contributingPolicies).length > 0 && <span className="text-gray-400"> · policies: {arr(a.contributingPolicies).map(p => `${p.policyId} (${p.count})`).join(', ')}</span>}
              </div>
            ))}
          </div>
          {arr(data.history).length > 1 && <div className="mt-3 text-[11px] text-gray-500">History: {arr(data.history).map(h => `${String(h.windowEnd).slice(0, 10)} (${h.alertCount} alerts)`).join(' · ')}</div>}
        </>
      )}
    </section>
  )
}
```

- [ ] **Step 3: Appeals queue** — `src/components/trust-safety/governance/AppealsCard.jsx`:

```jsx
// src/components/trust-safety/governance/AppealsCard.jsx
import { useEffect, useState } from 'react'
import { Gavel } from 'lucide-react'
import { govRequest } from './govApi'
import { reviewerHeaders, loadReviewerToken, saveReviewerToken } from '../adminToken'
import { arr, pct } from '../lab/labUtils'

/**
 * Seller appeals (spec §8). Queue and appeal text need the admin token; a decision also needs the per-reviewer token
 * (issued by `npm run safety:reviewers`). The server refuses reviewers who already reviewed the content. Appeal text is
 * seller-written: rendered as plain React text only.
 */
export default function AppealsCard() {
  const [token, setToken] = useState(loadReviewerToken())
  const [status, setStatus] = useState('open')
  const [list, setList] = useState(null)
  const [metrics, setMetrics] = useState([])
  const [detail, setDetail] = useState(null)
  const [form, setForm] = useState({ outcome: '', note: '', applyToHold: false })
  const [confirming, setConfirming] = useState(false)
  const [message, setMessage] = useState(null)
  const [error, setError] = useState(null)

  const [reloadKey, setReloadKey] = useState(0)
  useEffect(() => {
    let live = true
    ;(async () => {
      try {
        const l = await govRequest(`/appeals?status=${status}`, { admin: true })
        if (live) { setList(l); setError(null) }
      } catch (e) {
        if (live) { setList(null); setError(e.adminRequired ? 'The appeals queue needs the admin token (set it on the Review Queue page).' : e.message) }
      }
      try {
        const m = arr(await govRequest('/appeals/metrics')).filter(x => x.filed > 0)
        if (live) setMetrics(m)
      } catch { if (live) setMetrics([]) }
    })()
    return () => { live = false }
  }, [status, reloadKey])

  const open = async (appealId) => {
    setMessage(null); setConfirming(false); setForm({ outcome: '', note: '', applyToHold: false })
    try { setDetail(await govRequest(`/appeals/${encodeURIComponent(appealId)}`, { admin: true })) } catch (e) { setError(e.message) }
  }
  const submit = async () => {
    const a = detail.appeal
    try {
      const decided = await govRequest(`/appeals/${encodeURIComponent(a.appealId)}/decision`, { method: 'POST', admin: true, headers: reviewerHeaders(), body: form })
      setDetail({ ...detail, appeal: decided })
      setMessage(`Decided: ${decided.decision.outcome} by ${decided.decision.reviewerId}${decided.decision.labelId ? `; label ${decided.decision.labelId}` : ' (no policy: no label)'}.`)
      setConfirming(false)
      setReloadKey(k => k + 1)
    } catch (e) {
      setConfirming(false)
      setError(e.reviewerRequired ? 'A valid reviewer token is required.' : e.message === 'second_reviewer_required' ? 'You already reviewed this content: a different reviewer must decide the appeal.' : e.message)
    }
  }
  const a = detail?.appeal
  const canApply = a && a.targetType === 'message' && a.enforcement === 'held' && a.status === 'open'
  return (
    <section id="appeals" className="rounded-xl border border-gray-800 bg-gray-900/60 p-4">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <h2 className="flex items-center gap-2 text-sm font-semibold uppercase tracking-wide text-gray-400"><Gavel className="h-4 w-4" />Seller appeals</h2>
        <div className="flex items-center gap-2">
          <select value={status} onChange={e => setStatus(e.target.value)} className="rounded border border-gray-700 bg-gray-950 px-2 py-1 text-xs text-gray-200"><option value="open">open</option><option value="decided">decided</option></select>
          <input aria-label="Reviewer token" type="password" value={token} onChange={e => { setToken(e.target.value); saveReviewerToken(e.target.value) }} placeholder="Reviewer token" className="rounded-lg border border-gray-700 bg-gray-950 px-3 py-1 text-xs text-gray-100" />
        </div>
      </div>
      {error && <p className="mb-2 text-xs text-red-300">{error}</p>}
      <div className="grid gap-4 lg:grid-cols-3">
        <div className="space-y-1">
          {list && list.length === 0 && <p className="text-xs text-gray-500">No {status} appeals.</p>}
          {arr(list).map(x => (
            <button key={String(x.appealId)} type="button" onClick={() => open(x.appealId)} className="block w-full rounded px-2 py-1 text-left text-xs text-gray-300 hover:bg-gray-800">
              <span className="font-mono">{String(x.appealId)}</span> · {String(x.targetType)} · {String(x.policyId ?? 'no policy')}<div className="text-[10px] text-gray-500">{String(x.filedAt)}</div>
            </button>
          ))}
        </div>
        <div className="rounded-lg border border-gray-800 p-3 lg:col-span-2">
          {!a && <p className="text-xs text-gray-500">Select an appeal.</p>}
          {a && (
            <>
              <div className="text-xs text-gray-400"><span className="font-mono text-gray-200">{String(a.appealId)}</span> · {String(a.targetType)} {String(a.targetId)} · {String(a.enforcement)} · seller {String(a.sellerId)} · policy {String(a.policyId ?? '—')}</div>
              <p className="mt-2 whitespace-pre-wrap break-words rounded bg-gray-950 p-2 text-sm text-gray-200">{String(a.text)}</p>
              {detail.verdict && <div className="mt-2 text-[11px] text-gray-500">Verdict {String(detail.verdict.verdictId)}: action {String(detail.verdict.action)}, would-be {String(detail.verdict.wouldBeAction)}, triggered {String(detail.verdict.triggeredPolicyId ?? '—')}</div>}
              <div className="mt-1 text-[11px] text-gray-500">Earlier reviewers (cannot decide; the server re-checks): {arr(a.priorReviewersAtFiling).join(', ') || 'none (automated enforcement)'}</div>
              {a.status === 'decided' && (
                <div className="mt-2 text-xs text-gray-300">
                  Decided {String(a.decision?.outcome)} by {String(a.decision?.reviewerId)} at {String(a.decision?.at)}{a.decision?.note ? <> — <span className="text-gray-400">{String(a.decision.note)}</span></> : null}
                  {a.decision?.applied?.kind === 'message_hold' && <div className="text-emerald-300">Applied to the held message through the existing review-label path.</div>}
                  {a.decision?.nextStep?.kind === 'human_route' && <div className="text-amber-300">Not applied automatically. To restore, use the existing route {String(a.decision.nextStep.route)}.</div>}
                  {a.decision?.nextStep?.kind === 'none' && <div className="text-amber-300">{String(a.decision.nextStep.reason)}</div>}
                </div>
              )}
              {a.status === 'open' && (
                <div className="mt-3 space-y-2 text-xs text-gray-300">
                  <div className="flex gap-4">
                    {['overturned', 'upheld'].map(o => <label key={o} className="flex items-center gap-1"><input type="radio" name="outcome" checked={form.outcome === o} onChange={() => setForm({ ...form, outcome: o })} />{o === 'overturned' ? 'Overturn (false positive)' : 'Uphold (violation)'}</label>)}
                  </div>
                  <textarea value={form.note} maxLength={1000} onChange={e => setForm({ ...form, note: e.target.value })} placeholder="Note (optional, stored PII-redacted)" className="h-16 w-full rounded border border-gray-700 bg-gray-950 p-2 text-xs text-gray-100" />
                  {canApply && <label className="flex items-center gap-2"><input type="checkbox" checked={form.applyToHold} onChange={e => setForm({ ...form, applyToHold: e.target.checked })} />Apply to the held message (existing review-label path: overturn delivers it, uphold blocks it)</label>}
                  {!confirming
                    ? <button type="button" disabled={!form.outcome || !token} onClick={() => setConfirming(true)} className="rounded-lg border border-gray-700 px-3 py-1.5 hover:border-gray-500 disabled:opacity-50">Review decision</button>
                    : (
                      <div className="rounded border border-amber-500/40 bg-amber-500/5 p-2">
                        <div>Record "{form.outcome}" as a label{form.applyToHold ? ' and apply it to the held message' : ''}? Policy and containment modes are not changed.</div>
                        <div className="mt-2 flex gap-2">
                          <button type="button" onClick={submit} className="rounded bg-amber-600 px-3 py-1 text-white">Confirm</button>
                          <button type="button" onClick={() => setConfirming(false)} className="rounded border border-gray-700 px-3 py-1">Cancel</button>
                        </div>
                      </div>
                    )}
                </div>
              )}
              {message && <p className="mt-2 text-xs text-emerald-300">{message}</p>}
            </>
          )}
        </div>
      </div>
      {metrics.length > 0 && (
        <div className="mt-4 overflow-x-auto">
          <div className="text-[10px] uppercase tracking-wide text-gray-500">Appeal outcomes by policy (30 days)</div>
          <table className="w-full min-w-[600px] text-left text-xs">
            <thead className="text-gray-500"><tr><th className="py-1">Policy</th><th>Filed</th><th>Open</th><th>Upheld</th><th>Overturned</th><th>Overturn rate</th><th>Precision (appeal-adjusted)</th><th>Precision (review only)</th></tr></thead>
            <tbody>{metrics.map(m => <tr key={String(m.policyId)} className="border-t border-gray-800 text-gray-300"><td className="py-1 font-mono">{String(m.policyId)}</td><td>{m.filed}</td><td>{m.open}</td><td>{m.upheld}</td><td>{m.overturned}</td><td>{pct(m.overturnRate)}</td><td>{pct(m.precisionAppealAdjusted)}</td><td>{pct(m.precisionReviewOnly)}</td></tr>)}</tbody>
          </table>
        </div>
      )}
    </section>
  )
}
```

- [ ] **Step 4: Wire the page and the Review Queue link**

`src/pages/Governance.jsx`:
- Add `import FairnessCard from '../components/trust-safety/governance/FairnessCard'` and `import AppealsCard from '../components/trust-safety/governance/AppealsCard'`.
- Render `<FairnessCard />` and `<AppealsCard />` right after `<CoverageCard />`, giving the order Coverage, Fairness, Appeals, Audit log, Cards.

`src/pages/SafetyReviewQueue.jsx`:
- Add `Link` to the react-router import: `import { useSearchParams, Link } from 'react-router-dom'`.
- Add `Gavel` to the lucide import.
- Inside the header's right-hand `div` (before the reviewer-name input), add:
```jsx
          <Link to="/trust-safety/governance#appeals" className="flex items-center gap-1 rounded-lg border border-gray-700 px-3 py-1.5 text-sm text-gray-200 hover:border-gray-500"><Gavel className="h-4 w-4" />Appeals</Link>
```

- [ ] **Step 5: Build**

Run: `npx vite build`
Expected: success.

- [ ] **Step 6: Commit**

```bash
git add src/components/trust-safety/governance/FairnessCard.jsx src/components/trust-safety/governance/AppealsCard.jsx \
  src/components/trust-safety/adminToken.js src/pages/Governance.jsx src/pages/SafetyReviewQueue.jsx
git commit -m "feat(ui): fairness dashboard and appeals queue with reviewer-token decisions; Review Queue appeals link

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---
### Task 13a (subagent): Live integration test, docs, unit verification

**Files:**
- Create: `backend/services/trust-safety/__tests__/phase-e.integration.js`
- Modify: `CLAUDE.md`, `.env.example`

**Interfaces:**
- Consumes: everything above.
- Produces: the integration file (run by the controller in 13b) and the phase e documentation. Real numbers are left out; 13b adds them.

- [ ] **Step 1: Write the integration test** — `backend/services/trust-safety/__tests__/phase-e.integration.js`:

```js
// backend/services/trust-safety/__tests__/phase-e.integration.js
/**
 * Phase e on the production stack (gateway STOPPED; migration 021 applied; Postgres, Redis, Kafka, eval service, Ollama,
 * safety-lab up so initSafety boots as in production). Free: no LLM call. Writes, all reported:
 *  - audit.selftest entries (10 + 1) and one appeal.decided entry: PERMANENT by design (append-only, plan e ruling 2);
 *  - fixture conversation/message/verdict/appeal/labels/reviewers with GOV-TEST / gov-it ids: deleted in afterAll.
 * No policy, containment or control change; no production row rewritten.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomBytes } from 'crypto';
import { initializeDb, getDbOps, getDbBackendType } from '../../../shared/common/database-factory.js';
import { initSafety } from '../../../agents/core/safety/bootstrap.js';
import { setSafetyRuntime } from '../../../agents/core/safety/index.js';
import { MARKETPLACE_PACK } from '../policies/marketplace-pack.js';
import { AuditLog, AUDIT_TABLE } from '../../../agents/core/safety/governance/audit-log.js';
import { PHASE_E_TABLES } from '../../../agents/core/safety/governance/tables.js';
import { governanceFor } from '../governance/services.js';
import { runFairnessAudit } from '../governance/fairness-runner.js';
import { buildCoverageMatrix } from '../../../agents/core/safety/governance/coverage-matrix.js';
import { CORE_CONTROLS, CORE_COVERAGE } from '../../../agents/core/safety/governance/coverage-core.js';
import { MARKETPLACE_CONTROLS, MARKETPLACE_COVERAGE } from '../governance/coverage-marketplace.js';
import { policyCardsFor } from '../governance/cards.js';
import { buildModelCards } from '../../../evaluation/safety/governance/model-cards.js';
import { APPEAL_LABEL_SOURCE } from '../../../agents/core/safety/label-store.js';

const db = () => getDbOps();
const tag = randomBytes(3).toString('hex');
const IDS = { seller: `SLR-GOV-TEST-${tag}`, conv: `CONV-GOV-TEST-${tag}`, msg: `MSG-GOV-TEST-${tag}`, verdict: `SV-GOV-TEST-${tag}`, first: `gov-it-a-${tag}`, second: `gov-it-b-${tag}` };
let rt;
let modesBefore; let manifestsBefore; let controlsBefore;
const cleanup = { appeals: [], labels: [], reviewers: [] };

beforeAll(async () => {
  await initializeDb();
  if (getDbBackendType() !== 'postgres') throw new Error('phase-e.integration requires DB_BACKEND=postgres');
  modesBefore = JSON.stringify((await db().getAll('safety_policies', 1000, 0)).map(r => [r.data.policyId, r.data.mode]).sort());
  manifestsBefore = JSON.stringify((await db().getAll('capability_manifests', 500, 0)).map(r => [r.agent_id, r.data.mode]).sort());
  controlsBefore = JSON.stringify((await db().getById('safety_controls', 'control_id', 'global'))?.data ?? null);
  rt = await initSafety({ getDb: getDbOps, packs: [MARKETPLACE_PACK] });
  setSafetyRuntime(rt);
});

afterAll(async () => {
  for (const id of cleanup.labels) await db().delete('safety_labels', 'label_id', id);
  for (const id of cleanup.appeals) await db().delete('safety_appeals', 'appeal_id', id);
  for (const id of cleanup.reviewers) await db().delete('safety_reviewers', 'reviewer_id', id);
  await db().delete('messages', 'message_id', IDS.msg);
  await db().delete('conversations', 'conversation_id', IDS.conv);
  await db().delete('safety_verdicts', 'verdict_id', IDS.verdict);
  setSafetyRuntime(null);
});

describe('phase e on the real stack', () => {
  it('migration 021 is applied and the audit log is append-only at the database (UPDATE, DELETE and upsert rejected)', async () => {
    for (const t of PHASE_E_TABLES) await expect(db().count(t)).resolves.toBeTypeOf('number');
    const entry = await rt.audit.append({ type: 'audit.selftest', actor: 'phase-e-integration', subject: { kind: 'test', id: tag }, summary: { step: 'trigger' } });
    await expect(db().update(AUDIT_TABLE, 'entry_id', entry.entryId, { ...entry, actor: 'tampered' })).rejects.toThrow(/append-only/);
    await expect(db().delete(AUDIT_TABLE, 'entry_id', entry.entryId)).rejects.toThrow(/append-only/);
    await expect(db().insert(AUDIT_TABLE, 'entry_id', entry.entryId, { ...entry, actor: 'tampered' })).rejects.toThrow(/append-only/);
  });

  it('two writers (two AuditLog instances = two processes) append concurrently without forking the chain', async () => {
    const before = await db().count(AUDIT_TABLE);
    const a = new AuditLog({ getDb: getDbOps, maxAttempts: 20 });
    const b = new AuditLog({ getDb: getDbOps, maxAttempts: 20 });
    await Promise.all(Array.from({ length: 10 }, (_, i) => (i % 2 ? a : b).append({ type: 'audit.selftest', actor: 'phase-e-integration', subject: { kind: 'test', id: tag }, summary: { step: 'concurrency', i } })));
    const v = await rt.audit.verify();
    expect(v).toMatchObject({ ok: true, firstBreak: null });
    expect(v.count).toBe(before + 10);
  });

  it('the runtime wires one audit log into the registry, controls and manifests (no live mutation performed)', () => {
    expect(rt.audit).toBeTruthy();
    expect(rt.registry.audit).toBe(rt.audit);
    expect(rt.controls.audit).toBe(rt.audit);
    expect(rt.manifests.audit).toBe(rt.audit);
  });

  it('appeal end to end on fixtures: filing, second-reviewer refusal, decision -> appeal label + audited, chain still valid', async () => {
    const now = new Date().toISOString();
    await db().insert('conversations', 'conversation_id', IDS.conv, { conversationId: IDS.conv, sellerId: IDS.seller, buyerId: 'BUY-GOV-TEST', status: 'open', createdAt: now });
    await db().insert('safety_verdicts', 'verdict_id', IDS.verdict, { verdictId: IDS.verdict, checkpoint: 'message', action: 'block', wouldBeAction: 'block', triggeredPolicyId: 'TS-MSG-PHISHING-LINK', degraded: [], policyResults: [{ policyId: 'TS-MSG-PHISHING-LINK', version: 1, wouldBe: 'block' }], createdAt: now });
    await db().insert('messages', 'message_id', IDS.msg, { messageId: IDS.msg, conversationId: IDS.conv, senderId: IDS.seller, senderRole: 'seller', body: 'fixture', deliveryState: 'blocked', verdictId: IDS.verdict, createdAt: now });
    const g = governanceFor(rt);
    const first = await rt.labelStore.add({ verdictId: IDS.verdict, policyId: 'TS-MSG-PHISHING-LINK', label: 'violation', predicted: true, reviewer: IDS.first, source: 'review_queue' });
    cleanup.labels.push(first.labelId);
    for (const id of [IDS.first, IDS.second]) { await g.reviewers.add({ reviewerId: id, actor: 'phase-e-integration' }); cleanup.reviewers.push(id); }
    const appeal = await g.appeals.file({ sellerId: IDS.seller, targetType: 'message', targetId: IDS.msg, text: 'Integration fixture appeal: please review again.' });
    cleanup.appeals.push(appeal.appealId);
    expect(appeal.priorReviewersAtFiling).toEqual([IDS.first]);
    await expect(g.appeals.decide(appeal.appealId, { reviewer: { reviewerId: IDS.first, active: true }, outcome: 'overturned' })).rejects.toMatchObject({ code: 'second_reviewer_required' });
    const decided = await g.appeals.decide(appeal.appealId, { reviewer: { reviewerId: IDS.second, active: true }, outcome: 'overturned' });
    cleanup.labels.push(decided.decision.labelId);
    const label = (await rt.labelStore.list({ verdictId: IDS.verdict })).find(l => l.labelId === decided.decision.labelId);
    expect(label).toMatchObject({ source: APPEAL_LABEL_SOURCE, label: 'benign', reviewer: IDS.second, predicted: true });
    await rt.audit.flush();
    const decidedEntries = await rt.audit.list({ type: 'appeal.decided', limit: 5 });
    expect(decidedEntries.some(e => e.subject?.id === appeal.appealId && e.actor === IDS.second)).toBe(true);
    expect((await rt.audit.verify()).ok).toBe(true);
  });

  it('fairness dry run over live data: aggregates only, minimum cell enforced, nothing stored', async () => {
    const before = await db().count('safety_fairness_audits');
    const { result, source } = await runFairnessAudit({ getDb: getDbOps, store: governanceFor(rt).fairnessStore, actor: 'phase-e-integration', dryRun: true });
    for (const d of Object.values(result.dimensions)) for (const grp of d.groups) {
      if (grp.status === 'ok') { expect(grp.n).toBeGreaterThanOrEqual(20); expect(grp.sellers).toBeGreaterThanOrEqual(5); }
      else expect(Object.keys(grp).sort()).toEqual(['key', 'status']);
    }
    expect(JSON.stringify({ result, source })).not.toMatch(/SLR-[A-Z0-9]{8}/);   // no seller ids in the output
    expect(await db().count('safety_fairness_audits')).toBe(before);
  });

  it('coverage over the live registry has no errors; cards build for every live policy and the registries', async () => {
    const m = buildCoverageMatrix({ mappings: [...CORE_COVERAGE, ...MARKETPLACE_COVERAGE], policies: rt.registry.list(), controls: [...CORE_CONTROLS, ...MARKETPLACE_CONTROLS] });
    expect(m.errors).toEqual([]);
    const cards = await policyCardsFor(rt);
    expect(cards).toHaveLength(rt.registry.list().length);
    const models = await buildModelCards({ getDb: getDbOps });
    expect(models.unavailable).toEqual([]);
    expect(models.cards.some(c => c.kind === 'classifier')).toBe(true);
  });

  it('no policy mode, containment mode or control changed', async () => {
    expect(JSON.stringify((await db().getAll('safety_policies', 1000, 0)).map(r => [r.data.policyId, r.data.mode]).sort())).toBe(modesBefore);
    expect(JSON.stringify((await db().getAll('capability_manifests', 500, 0)).map(r => [r.agent_id, r.data.mode]).sort())).toBe(manifestsBefore);
    expect(JSON.stringify((await db().getById('safety_controls', 'control_id', 'global'))?.data ?? null)).toBe(controlsBefore);
  });
});
```

- [ ] **Step 2: Docs**

`.env.example`, after the d1 block:

```
# --- AI Trust & Safety phase e: governance ---
# Weekly fairness audits run inside the gateway (free, read-only, checked every 6 h) unless false. Needs migration 021
# (backend/shared/common/migrations/021-ai-trust-safety-e.pg.sql); without it the audit log, appeals and fairness are
# disabled with a warning / 503 and boot continues.
SAFETY_FAIRNESS_AUDITS=true
# Seller appeal limits (unauthenticated seller route).
SAFETY_APPEALS_IP_PER_MINUTE=10
SAFETY_APPEALS_PER_SELLER_PER_DAY=5
```

`CLAUDE.md`: add `### Phase (e) governance: coverage matrix, fairness audits, appeals, audit log, cards` after the d2 section, covering:
- **Plan:** `docs/superpowers/plans/2026-12-12-ai-trust-safety-phase-e.md`.
- **Migration 021:**
  - `safety_audit_log` (append-only: triggers reject UPDATE/DELETE/TRUNCATE; unique `seq` and `prevHash`), `safety_appeals`, `safety_fairness_audits`, `safety_reviewers`.
  - Without it: audit off (one warning), governance routes 503.
- **Audit log** (`core/safety/governance/audit-log.js`):
  - Entry `{ v, seq, entryId, at, type, actor, subject, summary, refs, prevHash, entryHash }`; `entryHash = sha256(canonicalJson(body))` (sorted keys, no whitespace = JCS for our values); genesis prevHash 64 zeros.
  - Writers serialise through an in-process queue plus the unique indexes, with retries on 23505.
  - Hooked via an optional `audit` on `PolicyRegistry`, `SafetyControls` and `ManifestRegistry` (`notifyAudit`: never throws, never awaited). Audited: policy create/register/update/rollback/metrics/promote/demote/mode change, kill switch, quarantine/release, containment mode changes and discovered-tool approvals (gatekeeper overrides), appeal decisions, reviewer add/deactivate.
  - Not audited: generic `PATCH /api/cases/:id/status`.
  - Write failures: counter on `/governance/audit/status` plus event `safety:audit:write_failed { type, at }`.
  - API: `/governance/audit/status`, `/governance/audit/verify` (open), `/governance/audit` (admin read).
- **Reviewer identity:**
  - `npm run safety:reviewers -- --command add --id <id> --out <absolute file>` (token to a new 0600 file, never printed), `--command list`, `--command deactivate --id <id>`.
  - Appeal decisions need the admin token **and** `X-Safety-Reviewer-Token`; the reviewer id comes from the token.
  - Review-queue labels still use a free-text actor: use your reviewer id there.
- **Appeals** (`services/trust-safety/appeals/`):
  - Sellers appeal their held/blocked messages and scanner-blocked listings or seller images: `POST /api/trust-safety/seller-appeals` (unauthenticated like messaging; per-IP and per-seller limits; one appeal per target; text 10–2000 chars stored PII-redacted). `GET /api/trust-safety/seller-appeals?sellerId=` returns status fields only.
  - Admin: `/governance/appeals[?status]`, `/governance/appeals/:id`, `POST /governance/appeals/:id/decision { outcome: overturned|upheld, note, applyToHold }`, `/governance/appeals/metrics`, `/governance/reviewers`.
  - The second reviewer must not be any earlier reviewer of the content (server-side, recomputed at decision).
  - The outcome becomes a `safety_labels` row with `source: 'appeal'` (overturned → benign); appeal-adjusted precision shows on `/labels/metrics`, `/governance/appeals/metrics` and the policy cards. **AutoDemoter ignores appeal labels.**
  - Applying to a live hold happens only for held messages, on request, through the existing `safety:label:recorded` path. Listings: existing human route `PATCH /api/listing/listings/:id/status`. Images: recorded only.
- **Fairness audits:**
  - Seller-attributed checks (completed scans + seller messages) by language (country-derived proxy), country and account-age band.
  - Rates flag/escalate/block/actioned on would-be and effective bases. Reference = largest eligible group. Min cell 20 checks and 5 sellers. Alerts at ratio < 0.8 or > 1.25 with ≥ 3 events; `reference_zero` when the reference rate is 0.
  - Weekly windows via a 6-hourly due-check in the gateway (`SAFETY_FAIRNESS_AUDITS=false` disables); CLI `npm run safety:fairness -- [--window-days 7] [--end YYYY-MM-DD] [--dry-run]`.
  - API `/governance/fairness`, `/governance/fairness/:auditId`.
- **Coverage matrix:**
  - `core/safety/governance/frameworks.js` holds the verified IDs and sources: OWASP LLM 2025; OWASP ASI Agentic Threats v1.1 T1–T17; MITRE ATLAS 2026.11 (curated 49); NIST AI RMF 1.0 (36 subcategories); EU AI Act Arts 9–15, 72, 86; ISO/IEC 42001 Annex A (38, numbers from public summaries, paraphrased titles).
  - Mappings live in `coverage-core.js` (agent pack and core controls) and `services/trust-safety/governance/coverage-marketplace.js`.
  - `GET /governance/coverage`; a new unmapped policy shows as an error.
- **Cards:** `GET /governance/cards`, `/governance/cards/policies/:policyId`. Policy cards come from the registry plus shared appeal metrics, fairness alerts, coverage and the latest eval run. Model cards come from the `ml_models` registries, `model_card.json` (whitelisted fields) and `circuit_breaker` lab reports; anything missing goes to `missing[]`.
- **UI:** `/trust-safety/governance` (coverage, fairness, appeals, audit log + verification, cards); the Review Queue has an Appeals link.
- **Known limits:**
  - Seller identity on the appeal route is honour-system (no seller auth exists, same as messaging).
  - One gateway process is assumed for the per-appeal decision lock.
  - Fairness data are thin under shadow modes (most groups "insufficient data").
  - Language is a proxy.
  - ATLAS and NIST rows are curated subsets.
  - The EU AI Act high-risk classification is not assessed.
  - ISO numbers are not checked against the standard text.
- Record the real numbers from 13b.

- [ ] **Step 3: Unit verification** (report counts)
  - `npx vitest run backend/agents/core/safety backend/services/trust-safety backend/evaluation/safety backend/gateway` — all green.
  - `npx vite build` — success. Whole-repo `npx vitest run` vs `$SCRATCH/e-vitest-baseline.txt` — report only new failures.
  - `node backend/services/trust-safety/governance/reviewers-cli.js --help` and `node backend/services/trust-safety/governance/fairness-runner.js --help` print usage (free, no DB access).

- [ ] **Step 4: Commit**

```bash
git add backend/services/trust-safety/__tests__/phase-e.integration.js CLAUDE.md .env.example
git commit -m "test(trust-safety): phase e integration on the real stack; docs

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 13b (controller only): migration, boot, reviewers, first fairness audit, live verification, results commit

- [ ] **Step 1: Apply migration 021 and restart the gateway**

```bash
cd /Users/ranakhan/ClaudeCodeTest/fraud-detection-dashboard
docker exec -i fraud-detection-dashboard-postgres-1 psql -U fraud_user -d fraud_detection < backend/shared/common/migrations/021-ai-trust-safety-e.pg.sql
docker exec fraud-detection-dashboard-postgres-1 psql -U fraud_user -d fraud_detection -At -c "select tgname from pg_trigger where tgrelid = 'safety_audit_log'::regclass and not tgisinternal order by 1"
# expect: safety_audit_log_append_only, safety_audit_log_no_truncate
# restart the gateway from the repo root; expect in its log:
#   [safety] audit log on (hash-chained, append-only)
#   [safety] fairness audits: weekly windows, checked every 6 h
```

Report the boot lines. If the audit line says OFF, stop and fix the migration. Never proceed with audit disabled.

- [ ] **Step 2: Reviewer identities** (free; tokens to files only, never printed)

```bash
SCRATCH=<controller scratchpad dir>
npm run safety:reviewers -- --help
npm run safety:reviewers -- --command add --id <your-reviewer-id> --out "$SCRATCH/reviewer-1.token" --actor <your-name>
npm run safety:reviewers -- --command add --id <second-reviewer-id> --out "$SCRATCH/reviewer-2.token" --actor <your-name>
npm run safety:reviewers -- --command list
```

Tell the user where the two token files are (paths only). Do not `cat` them.

- [ ] **Step 3: First fairness audit** (free)

```bash
npm run safety:fairness -- --dry-run
npm run safety:fairness -- --actor <your-name>
```

Report:
- totals (checks, sellers, scans, messages, sellers missing, truncated);
- per dimension, the reference group and the eligible vs insufficient counts;
- the alerts (kind, group, basis.rate, ratio).

"Insufficient data" everywhere is a valid, honest outcome under shadow modes. Report it; do not lower the minimum cell (E4).

- [ ] **Step 4: Live verification**
  - Endpoints:
    - `curl -s localhost:3001/api/trust-safety/governance/audit/verify | jq '.data | {ok, count, headSeq, firstBreak}'` shows `ok: true`.
    - `/governance/audit/status` shows `failed: 0`.
    - `/governance/coverage | jq '.data.errors'` is `[]`; report each framework's counts.
    - `/governance/cards | jq '.data.models.unavailable'` is `[]`.
    - `/governance/fairness`.
    - `/governance/audit` without the token is 401, and with the token is 200 (no values printed).
  - Seller route smoke: `POST /api/trust-safety/seller-appeals` with an unknown target answers 404 `target_not_found`; a malformed body answers 400. No appeal is created on live data.
  - UI `/trust-safety/governance`:
    - Coverage tabs render, with gaps visible.
    - Fairness renders (or "No fairness audit yet").
    - Appeals shows "No open appeals" with the admin token.
    - Verify chain is green; Load entries lists the selftest and reviewer entries.
    - Cards show policy and model details, including `missing[]` where present.
    - The Review Queue Appeals link navigates.
    - No page errors.
  - Integration: with the gateway stopped, `npm run test:integration:safety` passes every file, including the 7 new phase-e tests. Report the audit entries they appended (permanent by design).
  - Snapshots: the modes, containment and controls diffs against `$SCRATCH/e-*-before.txt` are empty. Rowcounts are unchanged except `safety_labels`, which is unchanged after the test's cleanup.

- [ ] **Step 5: Record results and commit**

Add the real numbers to the phase e section of `CLAUDE.md`: boot lines, audit chain head after verification, coverage counts per framework, fairness totals and alerts, integration result, money spent ($0).

```bash
git add CLAUDE.md
git commit -m "docs(trust-safety): record phase e real results (audit chain, coverage, first fairness audit)

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

## Open questions and spec conflicts (recommended rulings)

1. **Reviewer identity (E5).** The platform has no per-reviewer identity. *Ruling (8):* minimal per-reviewer tokens for appeal decisions only. Review-queue labels keep their free-text actor, so the prior-reviewer check compares normalised strings across the two. A full reviewer-identity migration of the review queue is out of scope; the controller may want it as a follow-up.
2. **"Overturned appeals count against policy precision" vs E1.** The live `AutoDemoter` reads `safety_labels`, so an appeal label would feed auto-demotion. *Ruling (13):* appeal labels count in the human-facing precision (`/labels/metrics`, appeal metrics, cards) and are filtered out of auto-demotion and production evidence.
3. **Spec §8 "sellers appeal blocks and holds" vs what is appealable.** Agent decisions carry no seller id; reviews are buyer-authored. *Ruling (9):* messages (held or blocked), listings and seller images with a scanner block marker.
4. **Applying an overturned appeal.** *Ruling (14):* only held messages, opt-in, through the existing label event. Listings get a pointer to the existing human route. Images have no path, so the outcome is recorded only.
5. **"Seller locale/language".** Sellers carry no locale. *Ruling (16):* a country-derived proxy, labelled as such everywhere. A real locale field would need a seller-model change, which is out of scope.
6. **Spec §8 "OWASP Agentic AI threats".** The ASI document is now v1.1 (Dec 2025, T1–T17). *Ruling (19):* v1.1. The separate "OWASP Top 10 for Agentic Applications 2026" (ASI01–ASI10) is a different list and is not mapped. It can be added as another catalogue entry after verification.
7. **"Gatekeeper overrides".** No route overrides a single gatekeeper decision. *Ruling (6):* containment mode changes and discovered-tool approvals are the overrides. Generic case-queue resolutions of tier-3 approval cases record no actor and stay unaudited (shown as a matrix note).
8. **Spec §8 "a model card per classifier, probe and steering vector".** *Ruling (21):* per registry bundle (classifier, probes, 7B probes, steering bundle, SAE) plus circuit-breaker reports. A steering *bundle* card lists its vectors' names from the registry record; per-vector cards would duplicate the bundle's metrics (E6).

## Self-review (writing-plans checklist)

**Spec coverage:**

| Spec / brief item | Task |
|---|---|
| §8 coverage matrix: OWASP LLM, OWASP Agentic, ATLAS, NIST AI RMF, EU AI Act (9, 10, 12, 13, 14, 15), ISO 42001; gaps on the page | 9, 11 |
| §8 fairness: weekly flag/escalate/block rates by locale/language, country, account age; alerts < 0.8 / > 1.25; feed policy review | 7, 8, 10 (cards), 12 |
| §8 appeals: `safety_appeals`, second reviewer ≠ original, outcome → label, overturned counts against precision | 1, 4, 5, 6, 12 |
| §8 audit log: append-only, hash-chained, policy changes / promotions / kill switch / quarantines / gatekeeper overrides / appeal outcomes; verification endpoint | 1, 2, 3, 5, 11 |
| §8 cards: policy card per policy; model card per classifier, probe, steering vector (+ SAE, circuit breaker, 7B probes) | 10, 11 |
| §10 Governance page; Review Queue "appeals (e)" | 11, 12 |
| §3.3 tables `safety_appeals`, `safety_audit_log` | 1 |
| E1 no mode change; appeal/fairness inputs to humans only; holds applied only via existing human path | 5, 13a (snapshot test), Global Constraints |
| E2 canonical serialisation, chain serialisation (tested), first broken link, failure isolation + counter, no secrets/PII, byte-identical hooks | 2, 3 |
| E3 verified IDs with sources; unverified marking; ISO paraphrase | 9 |
| E4 aggregates, min cell, reference group, formulas, scheduler/CLI, no LLM | 7, 8 |
| E5 server-side second reviewer, identity, untrusted text, labels without mode change | 4, 5, 6, 12 |
| E6 cards from registries, fail soft, read-only | 10 |
| Lessons: admin-only data via open endpoints / WS | 3, 6, 8 (open reads are aggregates; no new WS event carries content) |
| Lessons: failure isolation and boot without migration | 2, 3, 6, 8 |
| Lessons: no vacuous tests | race test asserts retries > 0; hook tests compare against a no-audit baseline |
| Lessons: no duplicated helpers | `fake-query-db.js` extended, `parseFlags` and `SenderRateLimiter` reused, appeal metrics shared |
| Lessons: interfaces verified against the code at b6e3625 | Task 0 notes |

**Placeholder scan.** Every code step has complete code or an exact edit. Real-world numbers (fairness totals, chain head, coverage counts) come from 13b.

**Type and name consistency:**
- `notifyAudit(audit, event)` (Task 2) is called by the registry, controls and manifests (Task 3), `ReviewerStore` (Task 4) and `AppealService` (Task 5). The event `type` values are all in `AUDIT_EVENT_TYPES` (Task 2).
- `AuditLog.append/record/list/verify/status/flush` (Task 2) are used by the API (Task 3), the CLI (Task 4) and integration (13a).
- `ReviewerStore.resolve(token) -> { reviewerId, active }` (Task 4) feeds `requireReviewer` → `req.reviewer` → `AppealService.decide(appealId, { reviewer })` (Tasks 5, 6).
- `APPEAL_LABEL_SOURCE = 'appeal'` (Task 5) is used by `AutoDemoter`, `appealMetrics`, `AppealService.priorReviewers` and integration.
- `governanceFor(rt) -> { reviewers, appeals, fairnessStore }` (Tasks 6, 8) is used by the API, gateway, cards (Task 10) and integration.
- `computeFairness` output `{ config, totals, dimensions, alerts }` (Task 7) flows to `FairnessStore.record` (Task 8), `/governance/fairness`, `FairnessCard` (Task 12) and policy cards (`fairnessAlerts`, Task 10).
- `buildCoverageMatrix` output `{ frameworks[].items[].status/coveredBy, subjects[].items, errors, notes }` (Task 9) flows to `CoverageCard` (Task 11) and `policyCardsFor` (Task 10).
- `sellerView` keys `{ appealId, targetType, targetId, status, filedAt, decidedAt, outcome }` (Task 5) are asserted in Task 6.
