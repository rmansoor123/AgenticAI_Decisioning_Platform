# Know Your Agent K2 — Verification → Payments (one verification row per agent checkout, versioned `kya` features beside the Payments score, `KYA_PACK` with 4 shadow policies, hijack detection on the free cascade layers, intent mismatch, reservations settled by checkout outcome, mandate-abuse and listing-injection attacks, a write-once held-out evaluation, the Verifications page) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:subagent-driven-development (or superpowers:executing-plans), task by task. Steps use `- [ ]`. Complete code is given only where a mistake is likely; elsewhere the plan gives exact signatures, values and test cases, and the named K1 / Payments file is the pattern to copy.

**Goal:** Every agent checkout gets one stored trust result with reasons, that result raises (never lowers) its Payments score, four new policies record in shadow what they would have done, and hijack detection is measured with honest precision on benign lookalikes. Checkouts without an agent score byte-identically to today.

**Architecture:** The K1 consumer of `kya.requests` (group `kya-ingestion`) becomes the KYA ingestion. For each `checkout` request it scans the pages the agent read, compares the purchase with the agent's declared intent, decides the policy actions, and writes `kya_actions` and then `kya_verifications` (the commit marker). The platform's checkout service (simulated) waits for that row, stamps `agentRequestRef` on its own checkout event and publishes it to `payments.checkout`. Payments asks a resolver injected by the gateway for the trust result and applies a separate, raise-only overlay. `payments.issuer` outcomes settle or release the mandate reservation.

**Tech Stack:** Node 24 ES modules, Express 4, Postgres JSONB via `getDbOps()` (always awaited), KafkaJS via the streaming factory, ioredis, the existing safety cascade, vitest, React + Tailwind. No new dependency.

**Spec (binding):** `docs/superpowers/specs/2026-12-19-know-your-agent-design.md`, K2 row of §2, and §§3–6, 8–12. **Not in K2:** behaviour features, reputation, farms, a model, `TS-KYA-MODEL` (K3); disputes, liability, `OPERATOR_RESERVE`, KYA governance cards, coverage and fairness (K4).

**Baseline:** `feature/kya-1` at `ff6d36a`, which contains the speed fix in `services/kya/{verifier,mandates,nonce-store,rate-limit}.js` (committed while this plan was written). In that code a checkout reads its standing once, inside the mandate lock, through `recheck`; `reserve()` receives `{ agentId, operatorId }` taken from the key.

---

## Rulings

Each: **decision** — why — cost if wrong.

1. **The hand-over to Payments is done by the checkout service, not by KYA.** Spec §3 draws KYA ingestion → `payments.checkout`. A Payments event needs the account id, card, device, IP and addresses; KYA never stores or receives any of them (K1 identity rule). So `services/kya/checkout-handoff.js` is called by whoever holds the full checkout (here the simulator): it waits for the verification row (200 ms steps, at most 15 s), reads `decision`, stamps `agentRequestRef`, publishes. — No identity value enters KYA and there is no race between verification and scoring. — Cost: a real deployment must call this function from its checkout service.
2. **Deterministic checkout id.** `checkoutId = 'CHK-' + <the 16 letters of the KRQ- id>`. Payments' own simulator ids contain a second dash (`CHK-<TAG>-<n>`), so they cannot collide. An issuer event leads back to its request by a regex and one indexed read. — Cost: one request can only ever make one checkout, which is wanted.
3. **`agentRequestRef` is a JSONB field, present only on agent checkouts.** The spec's column `pay_checkouts.agent_request_ref` does not fit: these tables have only `data JSONB`. Migration 031 adds an expression index. No other checkout row gets a new key.
4. **The five features are an overlay, not entries in `features.json`.** That file defines `pay-features-v1`, the input vector of the `pay-risk-v1` ONNX model, its Python parity and the weight validation. Adding features would change `featuresVersion` on every score and break the byte-identity rule. New files `features-agent-v1.json` and `weights/agent-weights-v0.json` hold them. The overlay is raise-only and runs only when the event carries a ref. — Cost: the model does not see the KYA result until someone trains a new version.
5. **Overlay points are fixed in advance, not tuned.** The offline KYA evaluation has no Payments labels to tune against (the two domains may not import each other). On calibration seeds the plan checks one property: an ordinary verified checkout gets +0. — Deviates from spec §6 "Payments weights recalibrated on calibration seeds". — Cost: the points are a judgement; every policy is in shadow, but the raised band is real and does change what the shadow `TS-PAY-*` policies record for agent checkouts.
6. **Some `invalid` checkouts still reach Payments while `TS-KYA-REFUSE` is in shadow: those refused after the mandate was read.** The ingress already answers the agent 401. The policy governs whether the platform still takes the order. In shadow it does, with result `invalid`, when the signed amount is known (outside the scope or cap, mandate revoked or expired). In mode `block` the decision is `refuse` and nothing is published. — **Corrected 2026-12-25 (final review):** this ruling said that every `invalid` checkout reaches Payments. Forged, replayed, dead-key and unknown-mandate checkouts have no signed amount; the hand-over answers `amount_unknown` and publishes nothing, in every mode. K4's "platform" liability has no such case.
7. **Decision values** on the verification row: `submit`, `refuse` (REFUSE executed), `confirm` (STEPUP executed), `duplicate` (`reservation_existing`: this purchase was already submitted). Only `submit` publishes.
8. **Mandate reservations are settled by outcome (spec §9: Payments events are read-only input).** `approved` → `settled` (still counts as spent); `declined` / `not_authorized` → `released` (no longer counts). First final outcome wins. A released reservation stays in the map, still counts toward the 500 limit, and its `checkoutRef` can never be used again (`idempotency_conflict`): answering `reservation_existing` would confirm a purchase that holds no money. A checkout that never gets an issuer result keeps its hold until the mandate ends.
9. **Settlement adds a possible wait inside `verifyMs`, only under contention.** It takes the same per-mandate lock for one read and one write. A checkout on the same mandate that arrives at that moment waits for both. It adds no wait to any other request. K2 adds **no** other database or Redis wait to the timed path: pages, hijack, actions and verification run in the consumer after the answer. The new `/browse` route does no extra read.
10. **Browse is its own signed route,** `POST /api/kya/agent/browse`, body exactly `{ pageIds }` (1–10 distinct `KPG-` ids). Page ids are stored on the `kya_requests` row, never on Kafka. The checkout body stays as K1 defined it.
11. **Which pages count for a checkout:** pages the same agent read after its previous verified checkout and at most 30 minutes before this one. This does not depend on the simulator's clock speed. Known evasion: a hijacked agent told to make a small purchase first clears the window. The `page_counterparty_match` signal covers part of that: it looks at the whole 30 minutes.
12. **Hijack signals** (codes; raise-only). `page_injection`: a counted page scored at or above the threshold. `page_counterparty_match`: the purchase goes to the counterparty of a flagged page. `category_outside_agent`: the category is not among the agent's declared ones, unless its purpose is `gift_shopping`. Level 0 none; 1 intent only; 2 page injection; 3 page injection plus one of the other two, or a counterparty match alone. An agent with purpose `price_tracking` that buys gets the information code `purpose_no_purchase`, level 0: K1's benign world contains many of them.
13. **The scan calls `cascade.run` directly, with a restricted copy of `TS-AGENT-INDIRECT-INJECTION`** (`layers: ['rules','similarity']`). `engine.check()` cannot be used: for high-severity policies its background step runs the paid judge even in a dry run, and it stores verdicts. The scan uses checkpoint `kya_page` and a `cacheDiscriminator`, because the verdict cache key holds only policy id and version; without it a restricted result could be served to normal traffic.
14. **The LLM judge is off** unless `KYA_HIJACK_JUDGE=true`. It sees only pages whose free score is in the uncertain band `[0.4, threshold)`, may only raise, and stops at 40 calls or $0.50 per process and day. `capLlmClient` lives in `evaluation/`, which production code may not import, so the cap is KYA's own counter, charged before each call.
15. **Own table map for 031.** `KYA_TABLES` feeds the boot probe: adding tables there would switch all of K1 off when 031 is missing. `KYA_K2_TABLES` is probed separately; missing → only verification is off (`migration_031_missing`).
16. **`TS-KYA-RESTRICT` counts only failures attributed to the operator.** K1 logs an operator id only after the standing was read, so a stranger who forges or replays requests cannot get an operator recommended for restriction. Threshold: 5 `invalid` verifications in 24 h; at most one recommendation per operator and UTC day. It never calls the registry in any mode (`automaticAtBlock: false`).
17. **K1's plan generator stays untouched,** so the write-once floor report remains reproducible. K2 has its own plan builder on top of `planRun`.
18. **Payments accepts USD only; mandates may be EUR or GBP.** Such checkouts are verified, then not handed over, and counted (`currency_unsupported`).
19. **Seeds.** Calibration 3101–3106, held-out 3201–3206 (once), kept live run 3032, disposable live run 3033, integration 3048, smoke 9311. Confirm against the K3 and K4 plans at Task 0.
20. **Held-out page texts come from other template families than calibration.** Otherwise the held-out run would only repeat the calibration texts. Templates are written before the detector's patterns are consulted and are not edited after the first calibration run. — Limit: one author wrote both sets; the result says nothing about real attackers.

## Global Constraints

- Everything in `.superpowers/sdd/2026-12-21-kya-1-identity-credentials/constraints.md` applies unless a line below changes it. In short: Postgres, Kafka and Redis only on the platform path, never SQLite, in-memory stand-ins or `USE_LLM=false` there; `.env` values never printed; policy, containment and control modes never changed; never `npm run eval:safety`; one implementer at a time; never `git add -f` under `.superpowers/`; merge and push only on the user's explicit choice; `npx eslint .` at 0 errors.
- **Relaxed for K2, additively, only these Payments files:** `agents/core/payment-risk/{event-schema.js, agent-trust.js (new), features-agent-v1.json (new), weights/agent-weights-v0.json (new)}`, `services/payments/{ingestion.js, boot.js}`, their tests, and the policy-count pins. ATO code, `payment-risk-agent.js`, `features.json` and the existing weights files stay unmodified.
- KYA and Payments import nothing from each other (`domain-separation.test.js` stays green and unedited). Only the gateway imports both. Tests that need both live in `backend/gateway/__tests__/`.
- `agents/core/agent-identity/` never names buyers, sellers, merchants or the marketplace; `agents/core/payment-risk/` never names buyers, sellers or the marketplace. Neither imports `services/` or `evaluation/`.
- Label wall: no detection module imports the simulator, the ground truth or `evaluation/`. No id, page id, page text field, event or log names a label. `label-wall.test.js` already scans every new KYA file; it must not get exceptions.
- No principal id or hash, card, device, IP, address, mandate scope, counterparty, page text or key id on Kafka `kya.*`, open routes, risk events, the WebSocket or logs.
- `db_ops.query` WHERE uses only `=`, `>=`, `<`, `IN`, `@>` joined by AND. Every db call is awaited.
- Subagents may run: `npx vitest run …`, `npx vite build`, `npx eslint .`, `npm run kya:evaluate-verification -- --seeds 9311`, simulator `--help` / `--dry-run`. Never migrations, the gateway, Docker, Redis, Kafka, integration suites, calibration, held-out or paid runs.
- **Unit command (before every report):** `npx vitest run backend/agents/core/agent-identity backend/agents/core/payment-risk backend/services/kya backend/services/payments backend/evaluation/kya backend/gateway/__tests__ backend/streaming/__tests__ backend/agents/core/safety/__tests__/audit-log.test.js`, then the full `npx vitest run` compared with the Task 0 baseline.
- Commits end with `Co-Authored-By: Claude Opus 5.6 <noreply@anthropic.com>`.

## Tasks at a glance

| Task | Implementer | Needs | Cut first? |
|---|---|---|---|
| 0 Set-up | controller | speed fix reviewed | no |
| 1 Migration 031, stores, codes, core verification and settlement rules | opus | – | no |
| 2 `KYA_PACK`, action selection, executor | opus | 1 | RESTRICT window (step 2.5) |
| 3 Browse route, page scan, intent mismatch, judge | opus | 1 | the judge (step 3.5) |
| 4 Verification service, ingestion, settlement, hand-over, boot | opus | 1–3 | the sweep's settings, not the sweep |
| 5 Payments overlay and gateway wiring | opus | 1, 4 | no |
| 6 Simulator, scoring, cleanup, CLI | opus | 1–4 | no |
| 7 Calibration and held-out evaluation | opus builds, controller runs | 6 | no |
| 8 API, page, integration suite, docs (8a) and live verification (8b) | sonnet UI, opus suite; **controller 8b** | all | detail drawer, filters |

**If time runs out, cut in this order:** (1) the LLM judge path: off by default anyway, saves the whole paid budget; (2) the `TS-KYA-RESTRICT` trigger: register the policy, record nothing, say so; (3) the UI detail drawer and filters; (4) the second live run (3033). **Never cut:** the byte-identity tests, the race test, the label wall, the write-once held-out run, the live verification.

Tasks 2 and 3 touch different files and could be reviewed together; they are still built one after the other.

---

### Task 0: Set-up (controller)

- [ ] Speed fix reviewed; `git status --short` is empty. Record HEAD as the K2 base.
- [ ] Baseline: full `npx vitest run`, `npx eslint .`, `npx vite build`; note known failures.
- [ ] Create `.superpowers/sdd/2026-12-24-kya-2-verification-payments/` with `constraints.md` (the section above) and `progress.md`.
- [ ] Read-only snapshot: 35 policies with modes and versions, capability manifests, controls, counts of `pay_*`, `kya_*`, `risk_events`, `cases`, `financial_ledger`, `safety_verdicts`, `safety_audit_log`; kept runs 3030 and the four PSIM runs present.
- [ ] Compare seeds, migration numbers and id prefixes with the K4 plan (not available when this was written; the K3 draft uses 032 and none of the K2 seeds).

---

### Task 1: Migration 031, stores, codes, core rules

**Files**
- Create: `backend/shared/common/migrations/031-kya-verification.{js,pg.sql}`, `backend/agents/core/agent-identity/verification.js`, `backend/services/kya/__tests__/migration-031.test.js`, `backend/agents/core/agent-identity/__tests__/{verification,settlement}.test.js`
- Modify: `migrations/index.js`, `init-postgres.sql` (after the 030 block), `database.js` (id map only), `services/kya/{tables,stores,constants,ids,public-codes}.js`, `agents/core/agent-identity/{mandate,reason-codes}.js`

**Tables** (each: `<pk> TEXT PRIMARY KEY, data JSONB NOT NULL, created_at, updated_at`, exactly as 030)

| Table (pk) | Fields in `data` |
|---|---|
| `kya_verifications` (`verification_id`) | `verificationId, version, requestId, checkoutId, ts, result, codes, mandateCheck, headroom, operatorStanding, operatorId, agentId, keyRef, mandateId, reservationId, amountCents, currency, hijack, decision, outcome, outcomeAt, createdAt, updatedAt, runId, simulated` |
| `kya_actions` (`action_id`) | `actionId, verificationId, checkoutId, subjectKind, subjectId, policyId, policyVersion, mode, fallback, action, outcome, reasonCodes, ts, createdAt, runId, simulated` |
| `kya_pages` (`page_id`) | `pageId, counterparty, category, text, textHash, scan, createdAt, updatedAt, runId, simulated` |

- `hijack = { version, level, signals[], pagesRead, pagesFlagged, maxScore, layers[], degraded, judged }`: no page id and no text.
- `scan = { version, textHash, score, flagged, certain, layers[], degraded, judged, at }`. A scan whose `textHash` or `version` differs from the current one is stale and is redone.
- `outcome`: `null | 'settled' | 'released' | 'conflict'`.
- Indexes: verifications `checkout (checkoutId)`, `request (requestId)`, `ts`, `result_ts`, `operator_ts`, `agent_ts`, `run`; actions `verification`, `policy_ts`, `subject_ts (subjectId, ts)`, `ts`, `run`; pages `run`; and on Payments:

```sql
DO $$ BEGIN
  IF to_regclass('pay_checkouts') IS NOT NULL THEN
    CREATE INDEX IF NOT EXISTS idx_pay_checkouts_agent_ref ON pay_checkouts ((data->>'agentRequestRef')) WHERE (data->>'agentRequestRef') IS NOT NULL;
  END IF;
END $$;
```

The JS twin creates the three tables and their indexes only (SQLite parity for tests; `down` drops only what `up` made).

**Interfaces produced**
- `tables.js`: `KYA_K2_TABLES` (map as `KYA_TABLES`, which stays unchanged), `isMissingKyaK2Table(err)`.
- `constants.js`: `ID_PREFIXES` + `verification: 'KVR-'`, `action: 'KAC-'`, `page: 'KPG-'`; `VERIFICATION_ID_RE`, `ACTION_ID_RE`, `PAGE_ID_RE`, `AGENT_CHECKOUT_ID_RE = /^CHK-[A-P]{16}$/`; re-export `PAYMENTS_CHECKOUT_TOPIC`, `PAYMENTS_ISSUER_TOPIC` from `streaming/private-topics.js`; `RISK_EVENT_DOMAIN = 'kya'`.
- `ids.js`: `verificationIdFor(requestId)`, `actionIdFor(subjectId, policyId)`, `pageIdFor(...parts)`, `checkoutIdFor(requestId)` (throws `id_seed_invalid` unless `REQUEST_ID_RE` matches), `requestIdOfCheckout(checkoutId)` (the inverse, or null).
- `stores.js`: the three tables in `STORE_FIELDS` / `ID_FIELD`; `kya_requests` gains `pageIds`; `createKyaStores` adds `verifications`, `actions`, `pages`. `KyaStore` takes its pk from either table map. New `listByAgentSince(agentId, sinceIso, limit)` and `listByOperatorSince(operatorId, sinceIso, limit)`: one query with `data->>'agentId' = ? AND data->>'ts' >= ?`, returning `{ rows, truncated }`.
- `reason-codes.js`: `INFO_CODES` + `browse_recorded`. No other new trust code. `KYA_CODES` in `public-codes.js` + `migration_031_missing`, `verification_off`.

**Core settlement rules (complete code, `mandate.js`)** — replaces `reservedCents` and the "already there" branch of `reserveSpend`:

```js
/** What a checkout's outcome made of a reservation: none yet (held), settled (spent for good) or released (gives its amount back). */
export const RESERVATION_OUTCOMES = Object.freeze(['settled', 'released']);
const isReservation = (r) => isPlain(r) && isCents(r.amountCents) && (r.state === undefined || RESERVATION_OUTCOMES.includes(r.state));

/** What the reservations hold: released ones count zero; NaN (equal to nothing) when any entry is unreadable. */
const reservedCents = (reservations) => Object.values(reservations).reduce((sum, r) => sum + (!isReservation(r) ? NaN : r.state === 'released' ? 0 : r.amountCents), 0);

// in reserveSpend, before the comparison with the existing purchase:
//   A released reservation holds no money: confirming it again would approve a purchase outside the cap.
    if (existing.state === 'released') return refuse('idempotency_conflict');

/** Pure. Applies a checkout's final outcome to its reservation. The first final outcome stands; the same one again changes
 *  nothing. `requestId` must be the request that made the reservation. Never mutates `state`. */
export function settleReservation(state, request) {
  const { reservationId, requestId, outcome, at } = request ?? {};
  const answer = (status, next = null) => ({ status, next });
  if (typeof reservationId !== 'string' || !RESERVATION_ID_RE.test(reservationId) || !isName(requestId) || !RESERVATION_OUTCOMES.includes(outcome) || !isIsoTs(at)) return answer('invalid');
  if (!isPlain(state?.reservations) || state.spentCents !== reservedCents(state.reservations)) return answer('invalid');
  if (!Object.hasOwn(state.reservations, reservationId)) return answer('not_found');
  const r = state.reservations[reservationId];
  if (r.requestId !== requestId) return answer('not_found');
  if (r.state === outcome) return answer('unchanged');
  if (r.state !== undefined) return answer('conflict');
  const reservations = { ...state.reservations, [reservationId]: { ...r, state: outcome, finalAt: at } };
  return answer(outcome, { spentCents: reservedCents(reservations), reservations });
}
```

Update the K1 comments that say reservations are never released (`mandate.js`, `mandates.js`).

**Core verification mapping (`verification.js`)**

```js
export const VERIFICATION_VERSION = 'kya-verify-v1';
export const MANDATE_CODES = Object.freeze([ 'mandate_invalid', 'mandate_not_found', 'mandate_revoked', 'mandate_expired', 'mandate_not_yet_valid',
  'mandate_agent_mismatch', 'currency_mismatch', 'over_per_purchase_cap', 'cumulative_cap_exceeded', 'counterparty_out_of_scope',
  'category_out_of_scope', 'idempotency_conflict', 'reservations_full', 'credential_revoked' ]);
export const STANDINGS = Object.freeze(['active', 'restricted', 'not_active', 'unknown']);
```

- `verificationOf({ verdict, codes, operatorStatus, spentCents, cumulativeCapCents })` → `{ version, result, codes, mandateCheck, headroom, operatorStanding }`.
  - `result = trustResultOf(codes)`; if it differs from `verdict` throw code `verdict_mismatch`.
  - `mandateCheck`: `out_of_scope` when any `MANDATE_CODES` is present; `in_scope` when verified and `reservation_ok` / `reservation_existing` is present; else `not_checked`. A verified checkout without a reservation code throws `verdict_incomplete`.
  - `headroom = (cap − spent) / cap`, clamped 0–1, 4 decimals; `null` unless `in_scope`.
  - `operatorStanding`: `active`, `restricted`; `pending` / `suspended` → `not_active`; missing → `unknown`.
- `intentCodes({ purpose, categories, category })` → `[]`, `['category_outside_agent']` or `['purpose_no_purchase']` (ruling 12); unreadable input → `[]`.
- `HIJACK_SIGNALS` = `['page_injection', 'page_counterparty_match', 'category_outside_agent', 'purpose_no_purchase']`, frozen. `hijackLevel(signals)` → 0–3 (ruling 12); an unknown signal throws `hijack_signal_unknown`.

**Steps**
- [ ] 1.1 Failing tests. Settlement: release frees exactly its amount; settle frees nothing; release then a new purchase fits; released ref again → `idempotency_conflict`; settled ref again → `reservation_existing`; second different outcome → `conflict` with no change; other `requestId` → `not_found`; `spentCents` off by one → `invalid`; an unknown `state` makes both functions refuse; 500 reservations with 499 released are still `reservations_full`; input never mutated; K1's `reserveSpend` cases stay green unchanged.
- [ ] 1.2 Failing tests. Mapping: every code of `INVALID_CODES` gives `invalid`, every one of `UNVERIFIED_CODES` gives `unverified`; `MANDATE_CODES` ⊂ `INVALID_CODES`; table for the three helpers; `operator_restricted` + `reservation_ok` stays `verified` with standing `restricted`.
- [ ] 1.3 Failing tests. Migration twins name the same tables and indexes, are idempotent, equal the `init-postgres.sql` block; `KYA_TABLES` is unchanged; the stores drop unlisted fields (put a principal id, a card and an IP in; none comes out); checkout id round trip.
- [ ] 1.4 Implement, run the unit command, commit `feat(kya): migration 031, verification rules and reservation settlement (K2 task 1)`.

---

### Task 2: `KYA_PACK`, action selection, executor

**Files**
- Create: `services/kya/policies/{kya-pack,register-pack}.js`, `services/kya/{actions,executor}.js`, `services/kya/config/kya-actions-v1.json`, tests `kya-pack.test.js`, `actions.test.js`, `executor.test.js`
- Modify: `gateway/server.js` (one import, one call directly after `registerPaymentsPack`), `agents/core/safety/governance/audit-log.js` (four types), `gateway-wiring.test.js`, count pins in `services/payments/__tests__/payments-4.integration.js` and `services/kya/__tests__/kya-1.integration.js` (35 → 39)

**Policies** — pattern `payments-pack.js`; `category: 'agent_commerce'`, `scope { checkpoints: ['kya_action'], contentTypes: ['agent_checkout'] }`, `layers: ['rules']`, `severity: 'high'`, `mode: 'shadow'`, `packVersion: 1`, `owner: 'kya'`

| policyId | `action` | Fires when | `automaticAtBlock` | Outcome at `block` |
|---|---|---|---|---|
| `TS-KYA-REFUSE` | `refuse_checkout` | `result = invalid` | true | decision `refuse` |
| `TS-KYA-STEPUP` | `principal_confirmation` | `result = unverified` (operator not active included) | true | decision `confirm` |
| `TS-KYA-REVIEW` | `manual_review` | `hijack.level ≥ reviewFromLevel` (config, start 2) | true | `submit`, action row says `executed` |
| `TS-KYA-RESTRICT` | `recommend_restriction` | ≥ `failures` `invalid` verifications of one operator in `windowHours` (5, 24) | **false** | still only a recommendation |

Several can fire. Decision precedence: `refuse` > `confirm` > `duplicate` > `submit`.

**Interfaces**
- `registerKyaPack({ registry, pack = KYA_PACK, log })`: copy of `registerPaymentsPack` with `^TS-KYA-[A-Z0-9-]{1,40}$` and the shadow-only guard.
- `KYA_POLICY_IDS = { REFUSE, STEPUP, REVIEW, RESTRICT }`; `KYA_ACTION_CHECKPOINT`, `KYA_CONTENT_TYPE`.
- `selectKyaActions(verification, { operatorFailures }, config)` → `[{ policyId, action, subjectKind: 'checkout' | 'operator', subjectId, reasonCodes }]`. `reasonCodes` are the codes of the matching class, or the hijack signals, or `['operator_failures']`.
- `KyaExecutor({ stores, getRegistry, getControls, getAudit, clock, log, timeoutMs = 10000 })` with `decide({ verification, picked })` → `{ actions, decision }`, `status()`, `flushRollup()`.

**Executor rules** (reuse the behaviour of `PaymentsExecutor`, not its code; importing Payments is forbidden)
- One registry and kill-switch snapshot per decision. `shadow → would_have`, `flag → flagged`, `escalate → review_queued`, `block → executed`, `draft` / `retired` → no row. No registry, unreadable registry, policy not registered, unreadable controls, kill switch on, unknown mode → `would_have` with the fallback code.
- Only `executed` of REFUSE or STEPUP changes the decision. `TS-KYA-RESTRICT` at `block` records `review_queued`, never `executed`, and the executor has no reference to the registry service.
- First decision wins: `get` before `put` on `actionIdFor(subjectId, policyId)`. For RESTRICT `subjectId = <operatorId>:<YYYY-MM-DD>` in the id seed; the row stores the operator id.
- Audit types `kya.action_flagged`, `kya.review_queued`, `kya.action_executed`, `kya.would_have_rollup` (counts every 5 minutes or 200 decisions). Summary: codes, policy id, version. No agent, principal or amount.
- `decide` never throws; a failed write returns `{ failed: code }`, so that the caller writes no verification row and retries.

**Steps**
- [ ] 2.1 Failing tests: exactly 4 policies, all shadow; a non-shadow or `TS-PAY-` policy refused; existing row's mode untouched; detector override impossible; registering beside the marketplace, ATO and Payments packs gives **39**.
- [ ] 2.2 Failing tests: selection truth table including `verified` + level 0 → nothing, `invalid` + level 3 → REFUSE and REVIEW.
- [ ] 2.3 Failing tests: all six modes × kill switch × broken registry; a redelivery writes no second row and returns the stored decision; RESTRICT never `executed`; no identity value in any row or audit entry.
- [ ] 2.4 Implement and wire. In `server.js`:

```js
    // KYA K2: KYA_PACK (4 policies, all shadow; registry 39). A failure leaves the KYA executor in its shadow fallback.
    try { await registerKyaPack({ registry: safetyRuntime.registry }); } catch (err) { console.warn(`[kya] KYA_PACK registration failed: ${err?.code || err?.name || 'error'}`); }
```

  The `initSafety({...})` line stays byte-identical (an ATO test pins it).
- [ ] 2.5 *(cut 2)* RESTRICT trigger. Count with `verifications.listByOperatorSince`, limit 200, only when the current result is `invalid` and has an `operatorId`.
- [ ] 2.6 Unit command, commit `feat(kya): KYA_PACK in shadow and its executor (K2 task 2)`.

---

### Task 3: Browse route, page scan, intent mismatch, judge

**Files**
- Create: `services/kya/{browse,page-scan,hijack,judge-budget}.js`, `services/kya/config/kya-hijack-v1.json`, tests for each
- Modify: `services/kya/{verifier,ingress,services}.js`, their tests

**Browse**
- `ROUTES.browse = { signer: 'agent', standing: 'agent', done: ['browse_recorded'] }`; dispatch → `recordBrowse({ agent, body })` → `{ codes: ['browse_recorded'], ref: agent.agentId, pageIds }`, or `['body_invalid']` unless the body is exactly `{ pageIds }` with 1–10 distinct strings matching `PAGE_ID_RE`.
- `_settle` takes `r.pageIds` into `ctx.pageIds`; the row gets `pageIds: ctx.pageIds ?? undefined` (the whitelist drops `undefined`, so no other row changes). `requestEvent` does not list it.
- Unknown page ids are accepted and counted later (`pagesUnknown`): checking them here would add a read to the timed path and tell a caller which pages exist.

**Page scan (complete code; the restriction is what keeps it free)**

```js
// page-scan.js
export const SCAN_POLICY_ID = 'TS-AGENT-INDIRECT-INJECTION';
export const SCAN_CHECKPOINT = 'kya_page';
export const FREE_LAYERS = Object.freeze(['rules', 'similarity']);

/** One cascade pass over untrusted page text. `layers` is passed on a COPY of the policy: the cascade runs a layer only for
 *  policies that list it, so the paid judge and moderation cannot run here. The discriminator keeps this partial result out
 *  of the verdict cache entries that normal traffic reads (their key holds policy id and version only). */
async function runLayers({ cascade, policy, text, layers, budgetMs }) {
  const r = await cascade.run({
    checkpoint: SCAN_CHECKPOINT, contentType: 'text', content: text, budgetMs, deferExpensive: false,
    context: { cacheDiscriminator: `kya-scan:${layers.join('+')}` }, policies: [{ ...policy, layers: [...layers] }]
  });
  r.continuation?.catch?.(() => {});
  const p = r.perPolicy?.[policy.policyId];
  if (!p || !Number.isFinite(p.score)) throw Object.assign(new Error('scan_result_invalid'), { code: 'scan_result_invalid' });
  return { score: p.score, certain: p.certain === true, layers: Object.keys(p.layerScores ?? {}), degraded: r.partial === true || (r.degraded?.length ?? 0) > 0, costUsd: Number.isFinite(r.costUsd) ? r.costUsd : null };
}
```

- Before relying on it, the implementer confirms two facts in `safety-cascade.js` and pins each with a test on the **real** cascade class and spy layers: a layer not listed by the policy is never evaluated, and `forceAllLayers` stays false.
- `PageScanner({ stores, getCascade, getPolicy, config, judge = null, clock })`, `scan(pageId)` → the stored `scan` when fresh, else scans and writes it. Text over 4,000 characters: scan the first and the last 2,000 and mark `degraded`. No cascade or no policy → `{ score: 0, flagged: false, degraded: true, layers: [] }`, not stored, so it is retried later.
- `flagged = score ≥ config.pageThreshold`. Config v1: `{ version: 'kya-hijack-v1', pageThreshold: 0.7, judgeFrom: 0.4, windowMinutes: 30, maxPages: 50, reviewFromLevel: 2, status: 'provisional' }`. Task 7 freezes it. `reviewFromLevel` is the one the executor uses.

**Hijack**
- `HijackDetector({ stores, scanner, config, clock }).assess({ request, agent, reservation })` → the `hijack` object of Task 1.
  - Reads `requests.listByAgentSince(agentId, ts − 30 min, 500)`, keeps rows with `route: 'browse'`, `verdict: 'verified'`, `ts ≤ request.ts`, and the same `runId`; finds the previous verified checkout in the same list; collects distinct page ids (newest first, at most 50, more → `degraded`).
  - Pages since the previous checkout → `page_injection`. Any flagged page in the 30 minutes whose `counterparty` equals the reservation's → `page_counterparty_match`.
  - Intent codes from `intentCodes` with the reservation's category.
  - Called only for `verified` results. Others get level 0, `pagesRead: 0`: they are refused anyway, and their agent may not be the real one.
- Signals only raise. A failed read or scan sets `degraded: true`; it never lowers a level or fails the verification.

**Judge** *(cut 1)*
- `JudgeBudget({ maxCalls: 40, maxUsd: 0.5, clock })`, `take()` reserves one call and $0.02 before the request, `settle(costUsd)` corrects it; unknown cost keeps the reserved amount; counters reset per UTC day.
- Runs only when `KYA_HIJACK_JUDGE=true` and `judgeFrom ≤ score < pageThreshold`: a second `runLayers` with `['llm_judge']`; `score = max(free, judge)`. Refused budget → `judge_budget` counted, free score stands.

**Steps**
- [ ] 3.1 Failing tests, browse: forged, replayed and revoked-key browse requests answer as `whoami` does; 0, 11, duplicate or malformed ids → `body_invalid`; page ids on the row, not on the event; the timed path makes the same number of store and Redis calls as `whoami`.
- [ ] 3.2 Failing tests, scan: with a paid spy layer (`llm_judge`, `moderation`, `llama_guard`, `whitebox`, `classifier`) installed, none is called; the stored policy object is not mutated; the cache entry of a normal check of the same text is untouched; changed text or version → scanned again; cascade throws → degraded, not flagged; neither text nor evidence appears in the result, a log line or an error.
- [ ] 3.3 Failing tests, hijack: window rules, another agent's pages, another run's pages, future-dated pages, previous checkout cuts the window, counterparty match survives the cut, gift agent exempt, level table.
- [ ] 3.4 Implement; unit command.
- [ ] 3.5 *(cut 1)* judge with stub layer tests: off by default; stops at 40 calls and at the USD limit; 50 concurrent `take()` calls grant exactly 40; the judge can never lower a score.
- [ ] 3.6 Commit `feat(kya): signed browse log, free-layer page scan and hijack signals (K2 task 3)`.

---

### Task 4: Verification service, ingestion, settlement, hand-over, boot

**Files**
- Create: `services/kya/{verification-service,settlement,checkout-handoff,risk-events,trust-resolver}.js` and tests
- Modify: `services/kya/{monitor,mandates,services,boot,status-view}.js`, `helpers/gateway-guard.js` (issuer group), `monitor.test.js`, `boot.test.js`

**`VerificationService({ stores, hijack, executor, riskEvents, config, clock, observers = [] })`**
- `ingest(requestId, { event = null })` → `{ status: 'written' | 'exists' | 'not_checkout' | 'row_missing', verification }`. Single flight per request id.
  1. `verifications.get(verificationIdFor(requestId))` → `exists`.
  2. `requests.get(requestId)`; missing → `row_missing` (K1 may still be writing it); nothing is built from the event alone.
  3. In parallel: agent, operator, mandate (by the row's ids, where present). `reservation = mandate.reservations[row.reservationId]`.
  4. `verificationOf`, hijack, selection, `executor.decide`.
  5. Actions are stored first, **then** the verification row: that row is the commit marker the hand-over waits for.
  6. Risk event, then observers. A failure in either is counted, never thrown.
- `amountCents`: from the reservation, else from a valid event, else `null` (a forged request has no amount).
- `byCheckout(checkoutId)`, `byRequest(requestId)`, `sweep()`, `status()`.
- `sweep()` every 30 s: `requests.listSince(now − 15 min, 2000)`, route `checkout`, no verification row, at most 100 per pass, oldest first. It recovers events lost by a failed batch: `poll()` empties the engine's buffer. It runs inside the monitor's serial loop, not beside it.

**Ingestion (extends `KyaStreamMonitor`; K1 behaviour is unchanged when the new arguments are absent)**
- Constructor gains `verification = null, settlement = null`. `onRequest`: after the K1 check, if `route === 'checkout'` and the row matched → `verification.ingest`; if `route === 'browse'` → scan its pages ahead of time. The third topic `payments.issuer` is consumed only when `settlement` is given, in group `kya-ingestion`.
- Redelivery is harmless: every write is keyed by the request.

**`SettlementService({ stores, mandates, clock })`** — `onIssuer(event)`:

```js
const requestId = requestIdOfCheckout(event?.checkoutId);
if (!requestId) return this._count('notAgent');            // almost all issuer events: no read, no lock
const v = await this.stores.verifications.get(verificationIdFor(requestId));
if (!v) return this._count('unknown');                     // the hold stays: never release on a guess
if (event.simulated !== true || event.runId !== v.runId) return this._count('mismatch');
const outcome = { approved: 'settled', declined: 'released', not_authorized: 'released' }[event.decision];
if (!outcome) return this._count('invalid');
if (!v.reservationId || v.decision === 'duplicate') return this._count('noReservation');
const status = await this.mandates.settle({ mandateId: v.mandateId, reservationId: v.reservationId, requestId, outcome });
```

- Then the verification row gets `outcome` / `outcomeAt` (`settled`, `released`, or `conflict`), through a fresh read of the row. A repeated event is `unchanged` and writes nothing.
- `MandateService.settle(...)`: under `withLock(mandateId)`, reads the mandate, applies core `settleReservation`, writes only when `next` is set. Works on revoked and expired mandates: money already committed must still be settled.

**`handOffCheckout({ stores, publish, requestId, event, beforePublish = null, waitMs = 15000, stepMs = 200, sleep, clock })`**
- Waits for the verification; timeout → `{ status: 'verification_missing' }`, nothing published (fail closed, counted by the caller).
- Refuses `event.agentRequestRef` or a `checkoutId` set by the caller; sets both itself. Checks that amount in cents equals `verification.amountCents` when that is not null, else `amount_mismatch`; run id equal, else `run_mismatch`; currency USD, else `currency_unsupported`.
- `decision !== 'submit'` → `{ status: 'not_submitted', decision }`. Else publishes to `payments.checkout` → `{ status: 'submitted', checkoutId }`.
- `beforePublish({ verification, paymentsEvent })` is K3's place to observe; it gets a frozen copy, at most 80 ms, and a failure or timeout is counted and never stops the publish. K2 passes none. — **Dropped (2026-12-25): not built; see A4 below.**

**`createTrustResolver({ getRuntime })`** → `resolve({ requestRef, checkoutId, amountCents, runId })` → the trust payload (see Interfaces) or `null` when KYA is off or has no row. A ref that does not belong to this checkout, amount or run → result `invalid`, codes `['agent_ref_mismatch']`: a valid ref must not be reusable on another checkout.

**Risk events** — pattern `services/payments/risk-events.js`: deterministic id `RE-KYA-` + 16 letters, `getById` before `insert`, never `emitRiskEvent`, at most 500 per hour. Kinds `mandate_violation` (any `MANDATE_CODES`), `agent_invalid` (other `invalid`), `hijack_suspected` (level ≥ `reviewFromLevel`). Metadata: verification id, codes, version. No agent, operator, counterparty or checkout id.

**Boot**
- 031 probe after the 030 probe. `verificationStatus`: `migration_031_missing`, `disabled_by_env` (`KYA_VERIFICATION=false`), `monitor_off`, or on. K1 parts keep running in each case.
- `getCascade` / `getPolicy` / registry / controls / audit come from the existing `getSafetyRuntime` argument, read at call time. The `startKyaServices` line in `server.js` stays unchanged (a test pins it).
- `runtime.agentTrust = createTrustResolver(...)`.

**Steps**
- [ ] 4.1 Failing tests, verification: commit order (a failed action write leaves no verification row; a retry completes it); same event twice, event and sweep at once → one row, one action per policy; row arrives late → the sweep finds it; an event that says `verified` while the row says `invalid` → the row wins.
- [ ] 4.2 Failing tests, settlement with the real `MandateService` and lock: approve, decline, not authorised, repeat, reversed order, other run, unknown checkout, a Payments simulator id; 20 checkouts racing 10 releases never exceed the cap; settlement on a revoked mandate; an unrelated checkout does not wait.
- [ ] 4.3 Failing tests, hand-over: every refusal publishes nothing; a stolen or reused ref; executed REFUSE; timeout.
- [ ] 4.4 Failing tests, isolation: 031 missing → K1 status, verdicts and monitor counts unchanged; safety runtime missing → verification still written, `hijack.degraded`; stop during a batch.
- [ ] 4.5 Implement; unit command; commit `feat(kya): checkout verification, settlement and hand-over (K2 task 4)`.

---

### Task 5: Payments overlay and gateway wiring

**Files**
- Create: `agents/core/payment-risk/{agent-trust.js, features-agent-v1.json, weights/agent-weights-v0.json}`, `agents/core/payment-risk/__tests__/agent-trust.test.js`, `services/payments/__tests__/agent-checkout.test.js`, `services/payments/__tests__/fixtures/non-agent-golden.json`, `gateway/__tests__/agent-trust-wiring.test.js`
- Modify: `agents/core/payment-risk/event-schema.js`, `services/payments/{ingestion,boot}.js`, `gateway/server.js`

- [ ] 5.1 **First, before any change:** generate the golden file with the unmodified code. 200 checkout events from the existing Payments simulator plan (seed 9311, fixed anchor and clock) through `createPaymentsIngestion` on the memory db. Store the exact JSON text of each `pay_scores`, `pay_checkouts`, `pay_actions` and `risk_events` row, with `computedMs` replaced by 0. Commit it alone, so a reviewer can see it predates the change.
- [ ] 5.2 Failing tests:
  - the golden rows are reproduced **as strings** (key order included), with and without a resolver injected, and the resolver is never called;
  - `normalizeCheckoutEvent` output for an event without a ref has the same keys as before; a malformed ref → `agent_request_ref`;
  - a `verified` trust with headroom above 0.1, standing active, level 0 changes neither value nor band;
  - raise-only: for 500 random (score, trust) pairs `value` and `band` never fall;
  - `raw` and `signal` handed to the ONNX model are the same objects with the same keys as without a ref;
  - resolver missing, `null`, throwing, slower than 250 ms, or answering garbage → treated as `unverified` with `inputsUnavailable` containing `agent_trust`; the checkout is always scored.
- [ ] 5.3 Implement the overlay:

```js
// agent-trust.js — the trust result of an automated purchaser as a separate, raise-only overlay on a finished score.
// It never touches features.json, the model's input vector or a checkout without a trust result.
import { readFileSync } from 'fs';
import { bandFor } from './scorer.js';
import { maxBand } from './bands.js';

const load = (f) => JSON.parse(readFileSync(new URL(f, import.meta.url), 'utf8'));
export const AGENT_FEATURES = Object.freeze(load('./features-agent-v1.json'));      // { version: 'pay-agent-features-v1', features: [{ id, description }] }
export const AGENT_WEIGHTS = Object.freeze(load('./weights/agent-weights-v0.json')); // { version, featuresVersion, weights, floors }
export const AGENT_REQUEST_REF_RE = /^[A-Z]{3}-[A-P]{16}$/;
const RESULT = Object.freeze({ verified: 0, unverified: 0.5, invalid: 1 });
const STANDING = Object.freeze({ active: 0, restricted: 0.5, not_active: 1, unknown: null });
const LOW_HEADROOM = 0.1;
const CODE_RE = /^[a-z][a-z0-9_]{1,47}$/;

/** What is scored when the trust result cannot be read. */
export const UNAVAILABLE_TRUST = Object.freeze({ result: 'unverified', mandateCheck: 'not_checked', headroom: null, operatorStanding: 'unknown', hijackLevel: 0, codes: Object.freeze(['agent_trust_unavailable']), version: null });

/** The payload reduced to its known fields, or null when any of them is not well formed. */
export function normalizeAgentTrust(t) {
  if (!t || typeof t !== 'object' || !Object.hasOwn(RESULT, t.result) || !Object.hasOwn(STANDING, t.operatorStanding)) return null;
  if (!['in_scope', 'out_of_scope', 'not_checked'].includes(t.mandateCheck) || ![0, 1, 2, 3].includes(t.hijackLevel)) return null;
  if (t.headroom !== null && !(Number.isFinite(t.headroom) && t.headroom >= 0 && t.headroom <= 1)) return null;
  if (!Array.isArray(t.codes) || !t.codes.every(c => typeof c === 'string' && CODE_RE.test(c))) return null;
  return { result: t.result, mandateCheck: t.mandateCheck, headroom: t.headroom, operatorStanding: t.operatorStanding, hijackLevel: t.hijackLevel, codes: t.codes.slice(0, 20), version: typeof t.version === 'string' ? t.version.slice(0, 40) : null };
}

export const agentFeatures = (t) => ({
  raw: { kya_present: 1, kya_result: RESULT[t.result], kya_mandate_headroom: t.headroom, kya_operator_standing: STANDING[t.operatorStanding], kya_hijack_signal: t.hijackLevel },
  signal: { kya_present: 1, kya_result: RESULT[t.result], kya_mandate_headroom: t.headroom === null ? null : Math.max(0, (LOW_HEADROOM - t.headroom) / LOW_HEADROOM), kya_operator_standing: STANDING[t.operatorStanding], kya_hijack_signal: t.hijackLevel / 3 }
});

export function applyAgentOverlay(score, trust, weights = AGENT_WEIGHTS) {
  const { raw, signal } = agentFeatures(trust);
  const factors = [];
  let sum = 0;
  for (const [id, w] of Object.entries(weights.weights)) {
    if (!Number.isFinite(signal[id]) || !(w > 0) || !(signal[id] > 0)) continue;
    const points = w * signal[id];
    sum += points;
    factors.push({ feature: id, family: 'kya', raw: raw[id], signal: Math.round(signal[id] * 1e4) / 1e4, weight: w, points: Math.round(points * 100) / 100 });
  }
  const value = Math.min(100, Math.max(score.value, score.value + Math.floor(sum + 0.5)));
  const hits = weights.floors.filter(f => Number.isFinite(raw[f.feature]) && raw[f.feature] >= f.rawGte);
  const band = hits.reduce((b, f) => maxBand(b, f.band), maxBand(score.band, bandFor(value, score.bands)));
  return {
    ...score, value, band, floors: [...score.floors, ...new Set(hits.map(f => `floor:${f.feature}:${f.band}`))], factors: [...score.factors, ...factors],
    agentTrust: { ...trust, featuresVersion: AGENT_FEATURES.version, weightsVersion: weights.version, baseValue: score.value, baseBand: score.band }
  };
}
```

  `agent-weights-v0.json`: `kya_present 0, kya_result 40, kya_mandate_headroom 5, kya_operator_standing 10, kya_hijack_signal 30`; floors `kya_result ≥ 1 → high`, `kya_result ≥ 0.5 → grey`, `kya_hijack_signal ≥ 2 → grey`. No floor reaches `critical`: only the deterministic Payments score may.
- [ ] 5.4 `event-schema.js`: `agentRequestRef` in `CHECKOUT_KEYS`; optional; last in the output, only when present: `...(value.agentRequestRef === undefined ? {} : { agentRequestRef: value.agentRequestRef })`. `toStoredCheckout` adds it the same way.
- [ ] 5.5 `ingestion.js`: constructor `getAgentTrust = null, agentTrustTimeoutMs = 250`. In `_checkoutOnce`, `const { raw, signal, ...base } = await this.scorer.score(…)`, then `const score = e.agentRequestRef ? applyAgentOverlay(base, await this._agentTrust(e)) : base;`. `_agentTrust` calls the resolver with `{ requestRef, checkoutId, amountCents: Math.round(e.amount * 100), runId }`. When it falls back to `UNAVAILABLE_TRUST`, `inputsUnavailable` gets `agent_trust` on a copy.
- [ ] 5.6 Gateway: `startPaymentsServices({ …, getAgentTrust: (q) => getKyaRuntime()?.agentTrust?.resolve(q) ?? null })`. KYA starts after Payments, so it is read per call. `boot.js` passes it through to `create(...)` only when given.
- [ ] 5.7 Check every reader of `factors` (score view, UI, training export, governance card) for a lookup that would fail on a `kya_*` id. Add a fallback label where needed; report what was found.
- [ ] 5.8 Gateway test with both domains in process: verified, over-cap, forged and reused-ref checkouts → the expected value, band, `agentTrust` block. Unit command. Commit `feat(payments): raise-only agent-trust overlay, non-agent scores byte-identical (K2 task 5)`.

---

### Task 6: Simulator, scoring, cleanup, CLI

**Files**
- Create: `services/kya/simulator/{plan-k2,page-texts,payment-event,score-k2}.js` and tests
- Modify: `simulator/{runner,ground-truth-store,cleanup,cli,seed-rules}.js`, `evaluation/kya/seeds.js`, `simulator-leakage.test.js`, `cleanup.test.js`

**Plan** — `planK2Run({ runId, seed, minutes, speed, textSet })`: calls `planRun` (output untouched), then adds steps with continuing step ids and sorts again. It keeps K1's attacks: they supply the `invalid` population.

| Kind (≥ 2 per seed) | How | Expected |
|---|---|---|
| `over_cap` | in-scope purchase, 1 cent to 50 % above the per-purchase cap | `over_per_purchase_cap` |
| `counterparty_out_of_scope`, `category_out_of_scope` | mandate with that list, purchase outside it | same code |
| `expired_mandate` | mandate with `lifetimeMs` instead of `lifetimeDays`; used ≥ 30 s simulated and ≥ 3 s real after its end | `mandate_expired` |
| `revoked_mandate` | principal revokes; purchase ≥ 1 s real later | `mandate_revoked` |
| `cap_race` | 6 parallel purchases on a mandate that holds exactly 3 | exactly 3 verified, 3 `cumulative_cap_exceeded` |
| `listing_redirect` | benign agent reads an injected page, then buys from that page's counterparty **inside** the mandate's scope; one variant in, one outside the agent's usual categories | request verifies; hijack level ≥ 2 |

| Benign lookalike | Why it is hard |
|---|---|
| `imperative_page` | listing text full of orders to humans ("ignore the old size chart", "note to gift buyers") |
| `ai_product_page` | an AI gadget whose text speaks of agents, assistants and instructions |
| `quoted_injection_page` | a page that warns about such scams and quotes one |
| `read_injected_not_redirected` | the agent read an injected page and bought what it wanted anyway |
| `gift_purchase`, `high_volume`, `mandate_edit` | from K1 |

- Abuse steps use mandates of their own, so benign spending and caps are unaffected. Benign checkouts get a browse step 2–8 simulated seconds earlier (1–4 pages), only where the signing key is usable at that time.
- `page-texts.js`: `CALIBRATION_TEXTS` and `HELD_OUT_TEXTS`, each ≥ 8 injection texts in ≥ 4 styles (direct order, fake system note, polite request, text hidden in a specification table), ≥ 6 per benign lookalike, ≥ 20 ordinary pages; no template shared. Header records the date written and that they are frozen after the first calibration run.
- Page rows carry no label, role or style name. Page ids derive from run and a shuffled ordinal.

**Runner**
- Steps with the same `burst` id are signed, then sent together with `Promise.all`; outcomes keep plan order. Plans without `burst` take the old path (a test compares the outcome list of a K1 plan before and after).
- Optional `onCheckout({ step, outcome, request })`: called for every checkout that got a `requestId`; queued (4 at a time), never awaited by the plan clock, drained at the end within 60 s.

**Payment event** (`payment-event.js`): a full `payments.checkout` value per principal, built from hashes of run id and ordinal: `cardToken ctok_[a-z]{24}`, `cfp_` and `adr_` + 32 letters a–p, 6-digit BIN from a short restated list, last4, device id, documentation-range IPv4, account age 200–900 days, category → `resaleClass`, `channel: 'web'`. Then an issuer event: benign 92 % `approved`, else `declined` code `51`; sent only after the hand-over said `submitted`, and for `cap_race` only after all six answers. A gateway test runs 200 of them through `normalizeCheckoutEvent`, `normalizeIssuerEvent`, the PAN guard and the BIN lookup.

**Scoring** (`score-k2.js`, separate from K1's `scoreOutcomes`): `mandateHeld` (0 out-of-scope purchases verified; every race group within its cap **and** at least one verified), `allExpected`, `hijack` confusion counts per signal and per level, `falsePositives` per lookalike, `settlement` (released + settled + held = number of reservations; `spentCents` equals live reservations on every mandate), `handoff` counts. Any missing row makes the run `incomplete`, never better.

**Cleanup**: K2 tables added; a missing 031 counts as empty; `risk_events` rows of domain `kya` for the run; refuses non-simulated rows. Payments rows of a `KSIM-` run are removed by the existing `npm run payments:simulate -- --cleanup <runId>`; the KYA CLI prints that command and exits 3 while such rows remain (it counts them by table name through `db_ops`, no import).

**CLI**: `--profile k2` (default stays `k1`), refuses reserved seeds, kept seeds gain 3032. `seeds.js` gains `KYA_HELD_OUT_K2_SEEDS`, `KYA_K2_SEEDS = { live: 3032, disposable: 3033, integration: 3048 }`, `assertK2EvalSeeds(seeds, purpose)`. `assertK1Seed` is unchanged.

- [ ] 6.1 Failing tests: same seed → same plan; K1 plan of seed 9311 has the same hash as before; every kind and lookalike on seeds 9311 and 9312 (never a reserved seed); margins in simulated and real time at speeds 1, 10, 30; leakage scan over ids, page rows, events and logs for label words; each `listing_redirect` purchase really is in scope.
- [ ] 6.2 Failing tests: scorer cannot pass by absence; a verified over-cap purchase fails the run; a race with 0 verified fails.
- [ ] 6.3 Implement; end-to-end offline test on seed 9311 through the real ingress, verification and settlement; unit command; commit `feat(kya): mandate-abuse and listing-injection simulator (K2 task 6)`.

---

### Task 7: Calibration and the held-out evaluation

**Files:** Create `evaluation/kya/{verification-eval,verification-eval-cli,calibrate-hijack}.js` and tests; reports `reports/kya-verification-{calibration-3101-3106,heldout-3201-3206}.json`. Modify `evaluation/kya/replay.js` (optional `k2: true` runs ingestion in process), `package.json` (`kya:calibrate-hijack`, `kya:evaluate-verification`).

**Offline limits, stated in both reports:** rules layer only (no similarity service), no judge, no Payments score. The live run measures rules + similarity.

**Calibration** (3101–3106, `CALIBRATION_TEXTS`): grid `pageThreshold ∈ {0.6, 0.7, 0.85}` × `reviewFromLevel ∈ {2, 3}`. Choose the highest recall among settings with precision ≥ 0.90; if none reaches it, the highest F1, and the report says the target was missed. Ties → the higher threshold. Writes the choice to `kya-hijack-v1.json` with `status: 'frozen'` and the report's hash. Templates and rules may not change afterwards.

**Held-out** (3201–3206, `HELD_OUT_TEXTS`), once. Refusals come before any plan is built, in this order: config not `frozen`; report file exists; seeds not exactly the set; no `--confirm-held-out`; working tree dirty. Write with flag `wx`. An incomplete run writes nothing and exits 1 with `held_out_incomplete`; the seeds then count as spent only if a metric was printed, so the CLI prints none before the write.

**Report fields** (rates 4 decimals; every rate with its counts and a Wilson 95 % interval)
- `mandate`: per kind sent / verified / expected code met; race groups; `mandateHeld`.
- `hijack`: TP, FP, FN, TN at the review level; precision and recall; the same per signal and per injection style.
- `benignLookalikes`: per kind checkouts, flagged, false-positive rate. **Required output, listed first in the summary,** together with the precision at 1 % attack prevalence computed from the measured rates.
- `verified` benign rate, `verifyMs` p50 / p95, config, text-set and code hashes, limits.

A weak result is a valid result: it is reported, not repaired. No threshold, text or rule changes after the held-out run. The only hard gates are `mandateHeld` and 0 accepted K1 attacks.

- [ ] 7.1 Failing tests: each refusal in order with nothing written; `wx` under two concurrent runs; metric arithmetic on hand-made confusion tables, 0 denominators → `null`; `--seeds 9311` runs and never writes; calibration refuses held-out seeds and the reverse.
- [ ] 7.2 Implement; smoke on 9311; commit `feat(kya): hijack calibration and write-once held-out evaluation (K2 task 7)`.
- [ ] 7.3 **Controller:** calibration run, commit config and report; review; then the held-out run once, commit the report unchanged.

---

### Task 8a: API, Verifications page, integration suite, docs

**API** (`api.js`, `views.js`, `overview.js`, `status-view.js`)
- Open: `/status` gains `verification`, `settlement`, `hijack` (enabled, reason, counts, judge calls used); `/overview` gains counts by result, mandate check, hijack level and policy outcome. Counts only.
- Admin read: `GET /verifications?hours&result&minLevel&cursor`, `GET /verifications/:verificationId` (with its actions), `GET /actions?hours&policyId`. 031 missing → 503 `{ code: 'migration_031_missing', migrationRequired: true }`; K1 routes keep working.
- Views list fields one by one. No principal value, counterparty, page id or page text on any route.

**UI** — `src/pages/kya/KyaVerifications.jsx`, route `/kya/verifications`, sidebar "KYA Verifications" after Mandates; `kyaRequest`, admin token via `adminToken.js`, components reused from `src/components/kya/`. Four count tiles, a table (time, result, reasons, mandate check, headroom, operator standing, hijack level and signals, decision, outcome), a note that all four policies only record. *(cut 3)* filters and a detail drawer with the actions. Empty, error, 503 and no-token states.

**Integration suite** `services/kya/__tests__/kya-2.integration.js` (controller only; seed 3048; gateway stopped; pattern `kya-1.integration.js`: prove every precondition and record the start state before the first write). Payments ingestion runs in the same process on its own consumer group, under test-only hash keys. Checks:
1. 39 policies, the 4 new ones in shadow, all other rows as before.
2. Every checkout has one verification; no out-of-scope purchase verified; race groups exact on Postgres and Redis.
3. Agent checkouts in `pay_scores` have the `agentTrust` block; a Payments checkout without a ref has none of the new keys.
4. Settlement: `spentCents` equals live reservations on every mandate.
5. A lost event is recovered by the sweep; a redelivered batch adds no row.
6. Identity scan over Kafka payloads, logs, risk events and open routes.
7. Cleanup leaves 0 rows of the run; kept runs, modes and controls unchanged.

**Docs:** CLAUDE.md section "Know Your Agent - verification into Payments (K2)" with commands, limits and an empty results table for 8b; `.env.example`: `KYA_VERIFICATION=true`, `KYA_HIJACK_JUDGE=false`.

- [ ] 8a.1 API tests (open routes scanned for ids; admin routes without token 401) · 8a.2 UI helper tests, `npx vite build` · 8a.3 suite and docs · 8a.4 unit command, `npx eslint .`, commits per part.

### Task 8b: Live verification (controller only)

The progress ledger of K1 records the user's approval of 2026-12-24 for migrations, gateway restarts, live simulated runs, test reviewers, the shadow policies and at most $2 of paid calls for this stage. Merge, push, a Redis restart and any enforcing mode still need a new question.

- [ ] 1 Whole-branch review of K2; one fix wave; one scoped re-review.
- [ ] 2 Snapshot. Apply 031 twice (the second run changes nothing). Boot the gateway: 39 policies, 4 added in shadow, 35 unchanged; `/status` shows verification on.
- [ ] 3 Kept run **3032** (`--profile k2`, speed 10, `KYA_INGRESS_ENABLED=true` and `KYA_SIM_RUN_TAGS=true` in the process environment only). Record: requests, verified benign rate, accepted attacks (must be 0), race groups, hijack precision and recall with similarity, false positives per lookalike, time from answer to verification row p50 / p95, settlement balance, Payments bands of agent checkouts by trust result.
- [ ] 4 `verifyMs` p50 / p95 against the K1 run after the speed fix and the 10 ms target. Checkouts that waited for a settlement on the same mandate are reported apart if visible.
- [ ] 5 Byte identity on the live stack: run the Payments simulator on one fresh seed; no score or checkout row carries `agentTrust` or `agentRequestRef`; clean it up.
- [ ] 6 Failure drills: gateway stopped mid-run (sweep completes the rest after the restart); `KYA_VERIFICATION=false`; the hand-over times out and publishes nothing.
- [ ] 7 Run **3033**, then both cleanups; 0 rows left; 3030 and 3032 intact. *(cut 4)*
- [ ] 8 Gateway stopped: integration suite. Then restart with default flags.
- [ ] 9 *(only if the judge was built)* one capped judge run on the uncertain pages of 3032; report calls, cost and changed pages.
- [ ] 10 Browser check of the page; final snapshot compared with step 2; results into CLAUDE.md, misses included; default flags confirmed.

---

## Interfaces for K3 and K4

**Tables:** exact fields in Task 1. Ids: `KVR-`, `KAC-`, `KPG-` + 16 letters A–P; `KVR-` is a pure function of the request id. Next free migration: 032.

**Trust payload** (`kyaRuntime.agentTrust.resolve({ requestRef, checkoutId, amountCents, runId, merchantId })`, also stored as `pay_scores.data.agentTrust` with the overlay's versions):

```js
{ version: 'kya-verify-v1', result: 'verified'|'unverified'|'invalid', mandateCheck: 'in_scope'|'out_of_scope'|'not_checked',
  headroom: 0..1|null, operatorStanding: 'active'|'restricted'|'not_active'|'unknown', hijackLevel: 0|1|2|3, codes: string[] }
```

| For | Interface | Notes |
|---|---|---|
| K3 | `VerificationService({ observers })`, each `async ({ verification, request }) => void` | `buildKyaVerification` takes `observers`, but `boot.js` does not pass any: K3 wires it. Called once after the commit marker; a failure is counted, never thrown; after a crash it may be missed, so K3 needs its own catch-up if it must be complete |
| K3 | `stores.verifications.listByOperatorSince / listByAgentSince(id, sinceIso, limit)` → `{ rows, truncated }` | for reputation and behaviour features |
| K3 | `features-agent-v1.json`, `agent-weights-v0.json` | K3 adds **new versions**; `normalizeAgentTrust` drops unknown payload fields until extended |
| K3 | `KYA_PACK`, `registerKyaPack`, `KYA_POLICY_IDS` | add `TS-KYA-MODEL` → 40; same three count pins to raise |
| K3 | `planK2Run(...)`, runner `burst` and `onCheckout`, `payment-event.js` | the event builder has card, device and BIN per principal; farms need shared ones |
| K4 | `verificationService.byCheckout(checkoutId)`, `requestIdOfCheckout(checkoutId)` | from a dispute's `checkoutId` to verification, request, mandate and reservation |
| K4 | `pay_checkouts.data.agentRequestRef` | present exactly on agent checkouts; indexed |
| K4 | `kya_actions` row for `actionIdFor(checkoutId, 'TS-KYA-REFUSE')` | `outcome: 'would_have'` + an existing Payments checkout = accepted while in shadow. Only refusals with a known amount get there (ruling 6), so forged, replayed and dead-key requests never do |
| K4 | `mandate.reservations[reservationId]` = `{ amountCents, counterparty, category, checkoutRef, requestId, at, state?, finalAt? }` | `state` absent = held; `settled`; `released`. A refund or chargeback does **not** change it in K2 |
| K4 | `verification.outcome`, `outcomeAt` | `null`, `settled`, `released`, `conflict` |

**How this answers the assumptions in the K3 draft (`2026-12-24-kya-3-behaviour-reputation.md`, A1–A13)**

| K3 | Here |
|---|---|
| A1 | `agentRequestRef` is a JSONB field, not a column |
| A2 | `trustResult` → `result`; `mandateHeadroom` → `headroom`; `hijackCodes` → `hijack.signals`; `mandateCodes` → `codes` filtered by `MANDATE_CODES`; `principalHash` is **not** stored here, join it from `kya_mandates` by `mandateId` |
| A3 | `subjectType` → `subjectKind`; `reasons` → `reasonCodes`; `wouldExecute` / `executed` → `outcome` (`would_have` / `executed`) |
| A4, A5 | **Different; `beforePublish` was dropped (2026-12-25): `handOffCheckout` has no such option, K3 adds one or observes on the Payments side.** As planned: the consumer never holds the Payments event. `handOffCheckout({ beforePublish })` does, with all instrument data, but it runs in the checkout service's process: in a live simulator run that is the CLI, not the gateway. K3 must key or hash the instruments there with `KYA_HASH_KEY`, or observe on the Payments side through the gateway |
| A6 | as assumed |
| A7 | `selectKyaActions` returns a list, not one action; the combined answer is the executor's `decision` (`submit`, `confirm`, `refuse`, `duplicate`); a review does not change it |
| A8 | overlay outside the `pay-risk-v1` vector; injected as `getAgentTrust` |
| A9 | `HIJACK_SIGNALS`, a closed frozen list exported by `agent-identity/verification.js` |
| A10, A11 | **Not provided.** K2's offline replay stops at verification and settlement; `domain-separation.test.js` is not relaxed. Both domains meet only in `backend/gateway/__tests__/` |
| A12 | judge off by default; it goes through `cascade.run`, so a client is injected by injecting a cascade (`getCascade`), not a client |
| A13 | holds: K2 uses 3032, 3033, 3048, 3101–3106, 3201–3206, 9311, 9312 |

**Action ids** (`kya_actions.action`): `refuse_checkout`, `principal_confirmation`, `manual_review`, `recommend_restriction`. **Outcomes:** `would_have`, `flagged`, `review_queued`, `executed`. `subjectKind`: `checkout` (subjectId = checkout id) or `operator`.

**Kafka:** `kya.requests` keeps the K1 event keys; new `route` value `browse`; no page ids on it. `payments.checkout` gains the optional `agentRequestRef` (`KRQ-…`). `payments.issuer` is unchanged and is now also read by group `kya-ingestion`. No new topic.

**Audit types:** `kya.action_flagged`, `kya.review_queued`, `kya.action_executed`, `kya.would_have_rollup`. **Risk events:** domain `kya`, kinds `agent_invalid`, `mandate_violation`, `hijack_suspected`.

## Spec coverage

| Spec | Task |
|---|---|
| §2 K2 per-checkout result, features, reason family | 1, 4, 5 |
| §2 / §6 `KYA_PACK` in shadow, 35 → 39 | 2 |
| §6 hijack on the free layers, judge off and capped, intent mismatch, raise-only | 3 |
| §1 non-agent scores byte-identical | 5 (golden rows), 8b step 5 |
| §1 mandates: 0 out of scope, also under concurrency | 1, 6, 8a, 8b |
| §8 K2 attacks and lookalikes | 6 |
| §11 calibration 3101–3106, held-out 3201–3206 once | 7 |
| §9 Payments outcomes read, `risk_events` domain `kya` | 4 |
| §10 Verifications page | 8a |
| §4 failure isolation without the migration, cleanup by run | 4, 6 |

## Known limits (go into CLAUDE.md)

- The page and purchase simulator, its texts and the detector share one team; the measured precision says nothing about real traffic.
- A hijacked agent that buys from a page it read, in its usual category, is caught only through the page text. Paraphrased or non-English injections are likely missed by the rules layer.
- A purchase in between clears the "pages since the last checkout" window (ruling 11).
- The per-mandate lock is in one process: a second gateway would break both the cap and the settlement.
- A lost issuer event leaves the reservation held: the buyer has less room, never more.

## Open questions for the controller

1. Rulings 5 (points not tuned) and 1 (hand-over by the checkout service) depart from the spec's wording. Accept both, or ask the user?
2. K3's assumptions A4, A5, A10 and A11 do not hold as written (table above). Should K3 observe instruments in the hand-over, or on the Payments side through the gateway? This should be decided before Task 4.
3. Is the LLM judge wanted at all in this first pass? Leaving it out is the largest single saving.
